# Afno Workspace — SQLite Backup and Data Durability Review

**Lane:** SQLite backup and data durability  
**Review date:** 2026-12-28  
**Repository:** `C:\Users\user\Downloads\nwokspace`  
**Scope:** SQLite configuration and WAL behavior, migrations, database/blob consistency, backup and restore guidance, retention, corruption recovery, and disaster-recovery tests. Application source was not modified.

## Executive assessment

The project has a sound baseline for a single-process SQLite service: it uses `better-sqlite3`, parameterized statements, WAL mode, foreign keys, a busy timeout, atomic temporary-file-to-rename blob writes, and a working `VACUUM INTO` primitive. The current implementation is not yet a production-grade backup or disaster-recovery system, however. The documented “safe hot backup” copies only the SQLite database while the application’s encrypted blob payloads live in a separate directory. There is no coordinated database/blob snapshot, manifest, retention policy, off-host copy, restore verification, corruption drill, or scheduled backup mechanism.

The most important confirmed gap is that a successful `VACUUM INTO` database backup is not a complete server backup. A restore from the documented procedure can lose every encrypted Drive/blob object even though `meta_blobs` rows are present. A second confirmed gap is that the file and `meta_blobs` updates are separate operations; process termination or disk failure between them leaves orphan files or metadata pointing to missing files. Client-side backup is stronger than the server runbook because it packages encrypted application data and some blobs, but it explicitly skips unreadable blobs and then proceeds, and restore reports success even when individual blob writes failed.

**Release disposition:** Do not claim tested disaster recovery or complete backup coverage until a coordinated snapshot/manifest/restore test exists. Treat the current server backup command as database-only maintenance, not a restorable system backup.

## Confirmed / reproducible findings

### DATA-01 — Documented SQLite backup excludes encrypted server blobs (P0/P1, reproducible from source)

**Evidence:** `self-host/README.md:48-60` states that metadata is in `/data/afno.sqlite` and encrypted blobs are in `/data/blobs`, but the only documented command runs `VACUUM INTO` for `/data/afno.sqlite` and writes a `backup-*.sqlite` file. `src/server/sqliteStore.ts:105-117` creates the separate `blobs` directory and configures the database. `src/server/sqliteStore.ts:210-217` stores only blob metadata (`sha256`, size, timestamps) in `meta_blobs`; the ciphertext file itself is outside SQLite at `src/server/sqliteStore.ts:433-458`.

**Impact:** Restoring the documented SQLite file without a matching `/data/blobs` snapshot yields rows that reference absent encrypted content. This is silent data loss for Drive/file payloads and photos that use the server blob path. WAL handling does not fix this: the database snapshot can be transactionally consistent while the independent filesystem tree is from a different point in time or absent.

**Recommendation:** Replace the one-line `VACUUM INTO` runbook with an application-aware backup command that creates a timestamped staging directory, performs a live SQLite backup, snapshots/copies the blob tree, emits a manifest containing database hash, blob count/bytes, and per-blob hashes, atomically publishes the generation, and verifies that every `meta_blobs` row has exactly one matching blob file. Prefer filesystem snapshots or a brief write quiescence protocol when strict cross-resource point-in-time consistency is required.

### DATA-02 — Blob file and database metadata are not one atomic commit (P1, reproducible from source)

**Evidence:** `src/server/sqliteStore.ts:433-458` writes a temporary blob file, renames it into place at lines 441-447, and only then inserts/upserts `meta_blobs` at lines 448-457. Deletion reverses the order: it removes the file at `src/server/sqliteStore.ts:469-472` and then deletes the row. The standalone duplicate implementation has the same sequence at `self-host/server.mjs:614-628` and `642-648`.

**Impact:** A crash, process kill, power loss, or full disk after the rename but before the SQL statement leaves an orphan file; a failure after deletion but before SQL cleanup leaves stale metadata. Conversely, a database commit followed by a later filesystem failure is not handled as a durable state transition. The current read path (`sqliteStore.ts:460-466`) can return a file independently of metadata, so the inconsistency is not automatically surfaced.

**Recommendation:** Define an explicit blob state machine and reconciliation job. At minimum, write a pending metadata row or journal record, fsync the file and parent directory where supported, commit metadata only after durable file publication, and mark/delete through a recoverable tombstone workflow. Add startup/audit reconciliation that reports missing, mismatched, and orphan blobs rather than silently tolerating them. Use content-addressed immutable names where possible to make retries idempotent.

### DATA-03 — `synchronous=NORMAL` is an explicit durability trade-off, not a crash-proof setting (P1, confirmed configuration; runtime risk)

**Evidence:** `src/server/sqliteStore.ts:113-117` and `self-host/server.mjs:50-54` set `journal_mode = WAL` and `synchronous = NORMAL`. The project evidence ledger records the intended trade-off in `project-audit-evidence.md:32-35` and the current audit repeats it at `PROJECT_AUDIT_AND_GITHUB_DELIVERY_PLAN.md:88-92`.

**Impact:** WAL is appropriate for concurrency, but `NORMAL` prioritizes performance and permits loss of the most recent committed transactions after a power-loss scenario depending on the platform/filesystem. That may be acceptable for a relay cache, but it is not justified or documented against an RPO. Operators may infer that “WAL + hot backup” means zero-loss durability.

**Recommendation:** State the supported RPO and failure model. Use `synchronous=FULL` (or a documented per-backup durability mode) for deployments that promise committed-write survival across power loss, and verify the actual filesystem/container storage semantics. If `NORMAL` remains the default, document it as a deliberate performance trade-off and test crash recovery under the supported storage stack.

### DATA-04 — Legacy migration silently skips bad records and still marks migration complete (P1, reproducible from source)

**Evidence:** `src/server/sqliteStore.ts:241-247` checks only the single `legacy_json_migrated` flag. The transaction parses each legacy file and catches errors without recording them: handles `249-276`, shares `279-309`, backups `311-329`, sync ledgers `331-371`, and dropbox `374-401`. The completion flag is written at `src/server/sqliteStore.ts:404-409` regardless of skipped/malformed files.

**Impact:** A truncated or temporarily unreadable legacy file can be permanently omitted. On the next boot the completion flag prevents retry, so the data loss is durable and difficult to detect. The broad transaction protects SQL atomicity, but not source-file completeness or operator visibility.

**Recommendation:** Make migrations versioned and auditable. Record per-file status, counts, checksums, and errors; fail startup or leave the migration incomplete when any expected input cannot be parsed; preserve source files until verification; and provide a dry-run/report mode. Add tests for malformed JSON, partial writes, duplicate IDs, interrupted migration, retry, and post-migration count/hash reconciliation.

### DATA-05 — Schema changes are not a real versioned migration framework (P1/P2, confirmed design gap)

**Evidence:** `src/server/sqliteStore.ts:123-239` uses `CREATE TABLE IF NOT EXISTS` plus ad hoc `PRAGMA table_info` checks and `ALTER TABLE` for three columns. The standalone server repeats ad hoc `ALTER TABLE` attempts at `self-host/server.mjs:402-413`. There is no schema version table, ordered migration list, migration transaction, checksum, or downgrade/forward-compatibility policy. The `schema_flags` table is used only for the legacy JSON completion flag (`sqliteStore.ts:219-223`, `241-247`).

**Impact:** Two backend implementations can evolve differently, and partially applied upgrades are not represented. A migration that fails after one `ALTER TABLE` can leave a database in an intermediate shape; the next boot’s catch-all behavior hides the reason. Backups taken before/after an upgrade have no recorded schema/application compatibility metadata.

**Recommendation:** Consolidate the backend or share one migration module. Introduce a numbered schema migration table with transactional steps where SQLite permits, explicit compatibility checks, application build/schema IDs in backup manifests, and a tested upgrade path from every supported version. Never swallow unexpected migration errors as “column already exists.”

### DATA-06 — Client backup builder silently omits unreadable blobs (P1, reproducible from source)

**Evidence:** `src/core/backupArchive.ts:164-180` loops through file nodes, catches every blob read error, and continues. The resulting archive stores only successfully read blobs (`backupArchive.ts:195-216`), while progress and the returned snapshot do not include a failure list or completeness flag. The archive count records the number included at `backupArchive.ts:227-249`.

**Impact:** A user can receive an encrypted archive that appears valid but cannot restore all Drive files. The omission is especially dangerous because no failure is surfaced to the caller and no comparison proves that every file node has a corresponding blob. This is a confirmed integrity/reporting gap even though the encryption itself is not being challenged here.

**Recommendation:** Default to fail-closed for full backup: compare file nodes with read blobs, abort on any missing/unreadable blob, or clearly label the result as partial and include a signed/hashed manifest of omissions. Verify each blob’s actual digest against the stored `sha256` before including it.

### DATA-07 — Client restore can partially restore blobs and still commit metadata (P1, reproducible from source)

**Evidence:** `src/core/backupArchive.ts:299-317` writes each blob before the metadata transaction, catches all blob-write errors, and increments only successful writes. The metadata transaction then bulk-writes Drive nodes at `backupArchive.ts:319-412`, using the original storage backend when a blob was not restored (`lines 362-367`). The summary reports `blobs: restoredBlobs` at `414-428`, but there is no invariant requiring blob count to equal file-node count and no rollback of already written blobs.

**Impact:** A restore interrupted by quota exhaustion, OPFS failure, malformed data, or a single write error can leave metadata pointing to missing content. The UI/API can report a successful summary with fewer blobs than expected. Since OPFS and IndexedDB are separate durability domains, browser eviction or partial availability can produce the same state.

**Recommendation:** Preflight all archive records and validate hashes/counts before mutation. Restore into a staging vault or temporary namespace, verify every blob, then atomically publish metadata and backend pointers. On failure, retain a resumable journal and expose failed IDs. Add a post-restore consistency scan and make partial restore explicit rather than silently successful.

### DATA-08 — No retention, off-host copy, encryption-at-rest, or restore verification policy (P1, confirmed documentation gap)

**Evidence:** `self-host/README.md:48-60` documents only a local generated SQLite file and gives no generation retention, pruning, off-host replication, backup encryption, permissions/ownership verification, storage monitoring, restore procedure, or test command. `self-host/docker-compose.yml:18-20,62-65` mounts one `afno_data` volume and defines no backup volume/job. The existing audit explicitly records the missing retention/off-host/blob/restore items at `project-audit-evidence.md:16-18` and `PROJECT_AUDIT_AND_GITHUB_DELIVERY_PLAN.md:88-92`.

**Impact:** A disk failure, accidental deletion, ransomware/host compromise, or unnoticed corruption can destroy both the live database and every local backup. Operators have no defined RPO/RTO or evidence that a backup is usable.

**Recommendation:** Specify retention tiers (for example daily/weekly/monthly generations), off-host immutable storage, encryption/key custody, least-privilege permissions, monitoring/alerting, and deletion/legal-hold rules. Document RPO/RTO and a recovery runbook that restores to a clean host, validates the manifest and SQLite integrity, starts the exact application build, and runs functional checks.

## High-risk design gaps requiring implementation

1. **No coordinated point-in-time snapshot across SQLite WAL state and blob files.** Copying `afno.sqlite` alone is incomplete; copying the tree independently can mix generations while writes continue. Define quiescence, filesystem snapshot, or application-level coordination semantics.
2. **No WAL checkpoint/backup lifecycle policy.** WAL is enabled, but there is no documented checkpoint schedule, WAL size monitoring, handling of long-lived readers, or operational guidance for backup of `-wal`/`-shm`. Never copy only the main database file while treating it as a raw file backup; use SQLite’s online backup/VACUUM method or include the complete WAL state under a controlled snapshot.
3. **No integrity verification.** Add `PRAGMA integrity_check`/`quick_check`, schema validation, blob hash/size verification, and manifest reconciliation to backup and restore. A successful file copy is not proof of logical recoverability.
4. **No corruption recovery path.** There is no documented response to `SQLITE_CORRUPT`, malformed JSON payloads, damaged WAL, failed migration, or a full disk. Define read-only salvage/export, quarantine of the damaged generation, last-known-good restore, and incident evidence preservation.
5. **Retention can conflict with encrypted-backup semantics.** Server `encrypted_backups` is one current snapshot per vault (`sqliteStore.ts:167-171,708-727`; standalone `server.mjs:98-102,595-612`), not a historical retention set. If clients overwrite the one row before an operator backup, earlier recovery points are gone.
6. **Blob ownership and garbage collection are undefined.** There is no job that finds orphan files or metadata rows, no safe deletion grace period, and no policy for blobs whose corresponding Drive node was deleted. Any cleanup must be manifest-aware and delayed until backup coverage is confirmed.
7. **Two implementations create durability drift.** `src/server/sqliteStore.ts` and `self-host/server.mjs` duplicate SQLite/blob behavior. Fixes to backup, migrations, or reconciliation can land in one path only. The current audit identifies this parity risk at `PROJECT_AUDIT_AND_GITHUB_DELIVERY_PLAN.md:19-22,39-40`.

## Tests: present coverage and missing disaster-recovery coverage

### Present and useful

- `tests/sqliteAndWorkflowsSuite.test.ts:24-125` creates a temporary SQLite store, exercises legacy handle migration, token/device/share/delta behavior, traversal rejection, and asserts that `backupDatabase()` creates a file (`117-121`).
- `src/server/sqliteStore.ts:113-117` and `self-host/server.mjs:50-54` make WAL/foreign-key/busy-timeout/NORMAL settings explicit.
- `src/server/sqliteStore.ts:439-447` and `self-host/server.mjs:621-625` use temporary files and rename for individual blob publication.
- `src/core/db.ts:113-422` contains a long sequence of Dexie schema versions and upgrade callbacks, including multi-vault backfills; this is a meaningful migration surface to test.

### Required tests not present in the reviewed durability suite

- A backup test that writes both SQLite rows and real blob files, runs the supported backup command, deletes the live data, restores, and verifies every row/blob/hash.
- A test proving that the documented `VACUUM INTO` artifact alone is intentionally insufficient, then replacing it with a complete server backup test.
- Cross-resource consistency tests under concurrent blob writes/deletes, including crash injection between file rename and SQL metadata commit and between file deletion and SQL cleanup.
- WAL crash/restart tests with forced process termination, unclean container stop, full/near-full disk simulation, and `PRAGMA integrity_check` after recovery.
- Migration failure/retry tests for malformed legacy JSON, partial legacy files, interruption after each migration step, duplicate records, and verification that completion flags are not set on partial migration.
- Schema upgrade matrix tests for old SQLite files against both `server.ts` and `self-host/server.mjs`, including backup restore followed by startup.
- Client backup completeness tests that deliberately make one OPFS/IndexedDB blob unreadable and require a failure or an explicit partial-backup result.
- Client restore atomicity tests that force one blob write/quota failure and require no metadata pointers to missing blobs, or a clearly staged partial-recovery state.
- Scheduled restore drill in CI or operations: restore a recent generation into a clean temporary directory/container, run schema and hash verification, start the server, perform authenticated reads, and record elapsed RTO.

The repository’s existing evidence notes the absence of backup/restore E2E coverage at `project-audit-evidence.md:18` and the current audit calls for restore verification at `PROJECT_AUDIT_AND_GITHUB_DELIVERY_PLAN.md:110-116,142-145`.

## Items requiring runtime, storage, or security review

- **Filesystem durability:** Verify whether the supported Docker volume, host filesystem, and cloud disk honor `fsync`, rename atomicity, and write barriers as assumed. `better-sqlite3` and Node behavior alone cannot establish this.
- **WAL behavior in production:** Measure WAL growth, checkpoint latency, long-reader behavior, backup duration, and recovery time under realistic blob/sync workloads. Confirm that operator tooling never copies only `afno.sqlite` while `afno.sqlite-wal` contains required committed state.
- **Container shutdown:** Test SIGTERM handling, forced kill, host reboot, and volume detach. The standalone shutdown closes the DB (`server.mjs:745-751`), but Compose/orchestrator behavior and timeouts need runtime verification.
- **Permissions and encryption at rest:** Confirm actual UID/GID and mode bits on `/data`, SQLite, WAL/SHM, blobs, and backup generations. The code requests restrictive modes, but mounted-volume ownership and host backups can override the intended boundary.
- **Off-host backup confidentiality:** Server data is described as client-encrypted, but metadata, routing tags, sizes, timestamps, and token/device records remain sensitive. Review backup transport, object-store ACLs, immutable retention, encryption keys, and secret rotation.
- **Browser storage durability:** Validate browser/OS eviction behavior for IndexedDB and OPFS, private browsing, quota exhaustion, service-worker updates, and whether `requestPersistentStorage()` (`src/core/db.ts:427-454`) is called and its `persisted` result is surfaced to users.
- **Recovery authorization:** Test that restored token/device/share state is scoped correctly and that a stolen backup does not become an authorization bypass. Verify key/passphrase recovery separately from server-side SQLite recovery.
- **Resource exhaustion:** Evaluate backup memory and request limits. Client backup base64 expansion and server JSON limits can cause failures for large archives/blobs; ensure failed backups do not overwrite the only known-good generation.

## Recommended fix plan, in priority order

1. **P0 — Define the recovery contract:** publish RPO/RTO, supported failure modes, what “complete backup” includes, and whether `synchronous=NORMAL` is acceptable.
2. **P0 — Implement one authoritative coordinated backup tool:** online SQLite backup plus blob snapshot, manifest, hashes, counts, schema/build ID, generation status, and atomic publication. Do not advertise database-only `VACUUM INTO` as a complete backup.
3. **P0 — Add restore verification and a clean-host drill:** integrity checks, manifest/blob reconciliation, authenticated functional reads, and automated/scheduled restore tests with recorded RTO.
4. **P1 — Make blob/database consistency recoverable:** journaling/state machine, fsync where supported, startup reconciliation, orphan quarantine, missing-blob alerts, and idempotent retries.
5. **P1 — Replace silent migration behavior:** versioned migrations, per-file audit records/checksums, fail-closed or resumable migration, and an old-version upgrade matrix.
6. **P1 — Fix client backup/restore semantics:** fail on missing blobs or label archives partial; validate hashes; stage restore; never commit metadata pointers for failed blob writes; add post-restore consistency checks.
7. **P1 — Establish retention and off-host policy:** daily/weekly/monthly generations as appropriate, encrypted off-host immutable copy, monitoring, capacity alerts, and safe pruning.
8. **P2 — Consolidate duplicate backend persistence paths:** share implementation or enforce parity tests for `src/server` and `self-host/server.mjs`.
9. **P2 — Add operational WAL/corruption tests:** checkpoint monitoring, crash injection, forced-stop recovery, full-disk behavior, salvage/last-known-good restore, and permission/volume tests.

## Overall conclusion

SQLite configuration is competent for a prototype or carefully operated single host, and the existing unit test is a useful smoke test. The data durability claim is nevertheless materially overstated by the current documentation: the documented backup is only a database snapshot, while the system’s durable payloads are split across SQLite and a filesystem tree. Until coordinated snapshots, manifests, retention, restore verification, migration error handling, and crash/reconciliation tests are implemented, backup/restore should be treated as an unverified high-risk release blocker rather than a completed operational capability.
