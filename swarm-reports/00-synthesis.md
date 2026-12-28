# Afno Workspace — Consolidated Remediation Backlog

**Review date:** 28 December 2026  
**Inputs:** seven independent challenge reports (`01-architecture` through `07-product`) plus `PROJECT_AUDIT_AND_GITHUB_DELIVERY_PLAN.md`  
**Scope:** engineering synthesis only; no application source edits or GitHub push performed

## Executive judgment

Afno Workspace is not release-ready through its current repository and deployment paths. The most urgent failures are reproducibility and safety failures that can invalidate every later test: CI installs with `npm ci` despite only `bun.lock` being present; the checked-in self-host Compose bundle requires a missing Dockerfile; an obsolete PocketBase deployment path conflicts with the Express/SQLite architecture; tests are not wired into package scripts or CI; and `server.ts` and `self-host/server.mjs` have materially different route, authentication, WebSocket, storage, and retention behavior.

The security consequence is more serious than ordinary technical debt. Production authentication can fail open, bearer validation is not yet proven to enforce resource-level authorization, the integrated MCP proxy lacks the same authentication boundary as other sensitive routes, and WebSocket isolation has not been demonstrated across both entry points. Separately, the advertised database-only backup does not cover encrypted blobs and has no restore verification. Product expansion should therefore pause until a reproducible, security-tested stabilization release exists.

**Recommended target state:** make the TypeScript backend and shared `src/server/*` modules authoritative; use one supported Express/SQLite deployment architecture; retain the standalone entry point only as a temporary compatibility adapter; fail closed in public production; define a versioned route/capability and authorization contract; implement coordinated SQLite-plus-blob recovery; and require CI and runtime evidence before promoting additional modules.

## Ranked remediation backlog

Priority meanings: **P0** blocks any public release or GitHub push of implementation changes; **P1** is required before a professional production release; **P2** is hardening, cleanup, or expansion work after the stabilization release.

### P0 — release and safety blockers

| Rank | ID | Remediation | Why it is P0 | Acceptance evidence |
|---:|---|---|---|---|
| 1 | P0-01 | **Choose and record one reproducible package contract.** Prefer Bun because `bun.lock` already exists, unless a deliberate npm decision is approved; then generate and commit the matching lockfile. Align local scripts, CI, self-host build, Node/Bun version, and documentation. | Current `npm ci` fails cleanly and prevents trustworthy verification. | Fresh checkout installs with one documented frozen-install command; lockfile is used by CI and self-host; dependency tree is reproducible. |
| 2 | P0-02 | **Add a runnable verification baseline.** Add explicit `typecheck`, `test`, `test:e2e`, `build`, `audit`, and `verify` commands; include tests in the test TypeScript project; make Playwright start a controlled production-like server with disposable data and auth. | Today `npm test` is undefined, direct Node test discovery fails on TS imports, and CI only builds. | All test files execute; typecheck includes intended tests; E2E has deterministic startup and artifacts; `verify` has a nonzero failure path. |
| 3 | P0-03 | **Fail closed for public production authentication.** Refuse startup and WebSocket service when production auth is absent, except for an explicitly named local-only/development mode. Remove ambiguous defaults and test both HTTP and WebSocket startup behavior. | A deployment mistake can expose sync routes and sockets without authentication. | Production-without-auth startup test fails; local-only mode is explicit, documented, and cannot be mistaken for public mode. |
| 4 | P0-04 | **Define and enforce the authorization contract.** Model token principal, scopes, vault/device/resource binding, revocation, expiry, and audit events. Build a route matrix covering every HTTP and WebSocket route, including public handle/share routes. Add negative cross-vault, revoked-device, expired-share, replay, and unauthorized-subscription tests. | Boolean bearer verification is not proof of resource authorization in a multi-vault service. | Every protected route has documented auth/scope/status/input limits; cross-vault and revoked/replayed operations are rejected in both backends. |
| 5 | P0-05 | **Secure sensitive outbound and realtime paths.** Require authentication and explicit capability/allowlisting for `/v1/mcp/proxy`; constrain upstream credentials and redirects. Port integrated rate, room, socket, unsubscribe, duplicate-peer, frame-size, and isolation protections to self-host or route both through shared code. | MCP is an outbound SSRF-sensitive relay; WebSocket drift creates an abuse and isolation bypass. | SSRF adversarial tests cover rebinding, IPv4-mapped IPv6, redirects, TLS hostname validation, ports, truncation, and proxy behavior; first-frame auth and room isolation pass for both entry points. |
| 6 | P0-06 | **Make self-host buildable from a clean checkout.** Check in a reviewed Dockerfile or declare an explicit maintained build context/file; make Compose config valid; remove generated-only build assumptions. | `self-host/docker-compose.yml` references a Dockerfile that is absent. | `docker compose config` and clean image build pass from the repository checkout; startup and health smoke tests pass on a Docker host. |
| 7 | P0-07 | **Select one supported deployment architecture.** Retire or clearly archive the PocketBase Compose stack and identify Express/SQLite as the supported path in root and self-host documentation. | Two contradictory architectures invite operators to deploy the wrong system. | One documented topology, no ambiguous default, migration/archive note for the old stack, and CI validation for the supported bundle. |
| 8 | P0-08 | **Define the recovery contract and stop advertising DB-only backup as complete.** Implement a coordinated SQLite-plus-blob snapshot with manifest, hashes, counts, schema/build ID, generation publication, and restore verification. | SQLite metadata without `/data/blobs` can restore successfully while losing payloads. | Clean-host restore verifies SQLite integrity, manifest/blob reconciliation, authenticated functional reads, and measured RPO/RTO. |
| 9 | P0-09 | **Freeze feature expansion and define the supported product surface.** Hide or label disabled/experimental modules; fix the Home-to-Harness path; establish an acceptance matrix for Entry/Lock, Home, Docs/Drive, backup/recovery, and health claims. | The visible surface is broader than the verified user journey, and the disabled Harness path misleads users. | Supported-surface matrix is published; disabled routes/cards cannot be entered accidentally; core journey has browser tests and recovery states. |

### P1 — required for the stabilization production release

| Rank | ID | Remediation | Acceptance evidence |
|---:|---|---|---|
| 10 | P1-01 | Consolidate backend auth, security, storage, and WebSocket logic behind a shared app factory. Keep both entry points only as adapters during migration. | One contract suite runs against both entry points with parity for routes, headers, auth, WebSockets, migrations, retention, and errors. |
| 11 | P1-02 | Replace ad hoc schema upgrades and silent legacy JSON skips with versioned, auditable, resumable migrations. Record checksums, counts, errors, and incomplete state; never mark partial migration complete. | Malformed/partial migration fixtures fail visibly and can be retried without loss; migration ledger is inspectable. |
| 12 | P1-03 | Make blob/database consistency recoverable: journal state transitions, fsync where supported, reconcile on startup, quarantine orphans, alert on missing blobs, and make deletion idempotent. | Crash/forced-stop, concurrent blob, full-disk, restart, and orphan-reconciliation tests pass. |
| 13 | P1-04 | Establish backup operations: retention generations, off-host immutable encrypted copy, filesystem/volume encryption guidance, WAL checkpoint/size monitoring, corruption procedure, and scheduled restore drills. | Runbook states RPO/RTO, retention, ownership, restore steps, and escalation; scheduled drill produces evidence. |
| 14 | P1-05 | Standardize production security headers and proxy policy. Deliver CSP as HTTP headers, define preview versus production policy, document trusted proxy topology, and assert CORS, framing, HSTS, forwarding, and request-size behavior. | HTTP/E2E assertions pass through the real supported proxy topology; no accidental shell/API policy split. |
| 15 | P1-06 | Close CI/CD gates: PR verification, typecheck, unit/integration, E2E, build/artifact checks, Compose validation, dependency review, secret scanning, and image scanning. Pin Actions to reviewed SHAs and narrow permissions. | Pages deployment depends on verification; workflow permissions are least-privilege; failed gates block deployment. |
| 16 | P1-07 | Harden containers and release supply chain: frozen install, pinned base/service image digests, multi-stage runtime image, non-root execution, dropped capabilities, no-new-privileges, explicit writable mounts, limits, SBOM, provenance, artifact/image digests, and rollback metadata. | Clean build scan has no unreviewed critical findings; release records source SHA, lockfile hash, artifact/image digests, and rollback target. |
| 17 | P1-08 | Add sync and client durability coverage: out-of-order/duplicate deltas, partial acknowledgment, conflict recovery, IndexedDB/OPFS corruption, quota/interrupted writes, service-worker scope/update, offline queue retry, and base-path deployment. | Deterministic browser fixtures cover offline and failure states; no silent data-loss path remains untested. |
| 18 | P1-09 | Add accessibility and user-safety primitives: focus containment/restoration and inert background for modal/drawer, correct tab/toggle semantics, announced errors, safe redacted error codes, keyboard/focus/reduced-motion/contrast checks. | Automated accessibility checks and keyboard journeys pass for major surfaces; raw exception messages are not user-facing. |
| 19 | P1-10 | Complete plugin and cryptographic protocol review. Use one authoritative sanitizer/sandbox boundary; test malformed markup, namespaces, URLs, CSS, `srcdoc`, replay, rotation, revocation, downgrade, KDF migration, identity binding, and `signatureVerified=false`. | Adversarial corpus and malformed-input suites pass; threat model documents browser-origin, recovery, metadata, and downgrade limits. |
| 20 | P1-11 | Align health/capability reporting and documentation with tested reality. Replace unsupported `zeroKnowledge` conclusions with operational facts and documented scope; align API spec, HelpDrawer, self-host README, route manifest, and health output. | Generated documentation and capability responses are produced from the tested manifest; every security claim has evidence or an explicit limitation. |

### P2 — post-stabilization cleanup and controlled expansion

| Rank | ID | Remediation | Acceptance evidence |
|---:|---|---|---|
| 21 | P2-01 | Remove the duplicate standalone implementation after at least two parity-verified releases, or permanently generate it from shared code if it must remain. | Release history shows two successful parity releases and an approved removal/migration plan. |
| 22 | P2-02 | Add governance and observability: CODEOWNERS, protected workflow/lockfile ownership, Dependabot/Renovate, release tags, structured redacted logs, request IDs, metrics, and incident/rollback runbooks. | Repository and GitHub settings are evidenced; operational drills produce actionable telemetry. |
| 23 | P2-03 | Promote secondary modules one vertical slice at a time—Capture, mounted Drive, Plugins/MCP/Harness, wallet and other expansion surfaces—only with data model, encryption boundary, authorization, failure states, accessibility, E2E, and documentation. | Each module has a signed acceptance record and does not expand the supported surface by implication. |

## Conflicting recommendations and resolution

### 1. Which backend is authoritative?

**Conflict:** architecture/product reports recommend `server.ts` and shared `src/server/*`; keeping both implementations temporarily reduces migration risk; other findings say the duplicate should be removed.

**Resolution:** declare the integrated TypeScript backend and shared modules provisional source of truth now. Do not delete `self-host/server.mjs` immediately. First route both entry points through a shared app factory or run the same contract suite against both. Remove the standalone implementation only after two parity-verified releases. This preserves operator compatibility without accepting permanent drift.

### 2. Bun or npm?

**Conflict:** the audit calls Bun the lowest-change path because `bun.lock` exists; the delivery workflow currently uses npm and some generated self-host content uses npm.

**Resolution:** make this a short, explicit decision gate. Default recommendation is Bun because the repository already has `bun.lock`; use frozen Bun installs everywhere and remove npm ambiguity. If maintainers prefer npm for deployment compatibility, generate and commit `package-lock.json`, remove/retire the Bun contract, and update every local, CI, and self-host instruction. The unacceptable state is keeping Bun lockfile plus `npm ci`.

### 3. Should the PocketBase stack be fixed or retained?

**Conflict:** one path might be useful historically, but it is unrelated to the current Express/SQLite code.

**Resolution:** do not invest in parity or hardening for PocketBase. Archive it with a clear historical/migration note or remove it in a separately approved change. The supported architecture is Express/SQLite plus the reviewed self-host reverse proxy.

### 4. Should security work precede test infrastructure?

**Conflict:** security reports prioritize immediate fail-closed auth; quality reports prioritize package/test wiring first.

**Resolution:** execute two parallel tracks after a brief package-manager decision: (a) immediately implement and test production fail-closed auth and MCP protection, and (b) make the verification harness runnable. No security fix is accepted without a runnable regression test, and no deployment is accepted until both tracks pass.

### 5. Should product accessibility and module fixes wait until backend work is complete?

**Conflict:** product review identifies immediate Home, focus, semantics, and error-safety defects, while architecture recommends freezing expansion.

**Resolution:** freeze new module expansion, but fix P0 user-safety defects in the existing supported shell in parallel. Accessibility and redacted errors are release requirements, not reasons to delay all stabilization work.

### 6. Is `zeroKnowledge: true` acceptable as a health capability?

**Conflict:** it may be useful as a product claim, but reports correctly note that a health endpoint cannot prove the full boundary.

**Resolution:** replace it with operational facts (`authRequired`, storage type, protocol/build identifiers, enabled capabilities) and publish the zero-knowledge threat-model claim separately with route, WebSocket, metadata, plugin, and persistence evidence.

## Exact implementation order

1. **Create a stabilization branch/work item and freeze new feature expansion.** Record supported Node/browser versions, deployment topology, security claims, data directories, and current limitations.
2. **Decide Bun versus npm and the authoritative backend/deployment path.** Write the decisions into the repository plan before code changes; default to Bun + Express/SQLite.
3. **Make installation reproducible.** Align lockfile, package manager, scripts, self-host install, and CI cache; verify a clean checkout install.
4. **Wire the verification harness.** Add typecheck/test/E2E/build/verify scripts, test TS configuration, deterministic Playwright startup, disposable auth/data, and failure artifacts.
5. **Apply the immediate safety gates.** Make public production fail closed; protect MCP proxy; define token principal/scope semantics; add route-level and cross-vault authorization tests.
6. **Create the shared backend app factory and versioned contract manifest.** Use it to drive routes, capabilities, health, generated API documentation, and contract tests.
7. **Bring both entry points to parity.** Port missing routes and WebSocket controls, centralize auth/security/storage where possible, and run the same HTTP/WebSocket/migration/retention tests against both.
8. **Materialize the supported self-host bundle.** Check in the Dockerfile, validate Compose, retire/archive PocketBase, pin build inputs, and make startup/health/persistence/restart smoke tests pass.
9. **Implement the recovery contract.** Build coordinated SQLite-plus-blob snapshots, manifests/hashes, staged restore, reconciliation, migration ledger, retention/off-host policy, and clean-host restore drills.
10. **Close operational security gaps.** Validate SSRF, proxy headers/CORS, CSP/HSTS/framing, container privileges, secrets/logs, image/dependency scanning, and backup encryption/permissions.
11. **Complete product safety and accessibility.** Fix Harness gating, modal/drawer focus, semantics, error redaction/announcements, offline/PWA failure states, and supported-surface acceptance journeys.
12. **Turn all gates into required CI and delivery policy.** Add PR verification, pinned Actions, least-privilege permissions, dependency review, secret scanning, Compose/image checks, SBOM/provenance, CODEOWNERS, and protected deployment environment.
13. **Run two parity-verified stabilization releases.** Record results, incidents, rollback evidence, and operator feedback.
14. **Only then remove the duplicate standalone implementation and promote secondary product modules.** Each promotion must be a complete vertical slice with security, recovery, accessibility, and documentation evidence.

## Validation commands

Run these from `C:\Users\user\Downloads\nwokspace` after the package-manager decision. Replace Bun commands with the approved npm equivalents only if npm is selected.

### Repository and install baseline

```powershell
Get-ChildItem -Force
bun --version
bun install --frozen-lockfile
bun run typecheck
bun run verify
```

The npm alternative, if explicitly approved, is:

```powershell
npm ci
npm run typecheck
npm run verify
```

### Unit, integration, build, and E2E

```powershell
bun test
bun run build
bun run test:e2e
bun run audit
```

The E2E harness must start a production-like build itself or use the documented equivalent; do not rely on an already-running developer server.

### Contract, authorization, and security checks

```powershell
bun run test:api
bun run test:websocket
bun run test:authz
bun run test:ssrf
bun run test:crypto
bun run test:plugins
```

These script names are required outcomes; if the implementation uses a single test runner, `bun test tests/api tests/ws tests/security` is acceptable provided it covers the same suites. Required cases include production no-auth startup failure, cross-vault rejection, revocation/expiry, MCP capability checks, first-frame WebSocket auth, room isolation, replay, DNS rebinding, redirects, mapped IPv6, TLS hostname validation, and sanitizer adversarial inputs.

### Self-host and Compose checks

```powershell
docker compose -f self-host/docker-compose.yml config
docker compose -f self-host/docker-compose.yml build --no-cache
docker compose -f self-host/docker-compose.yml up -d
docker compose -f self-host/docker-compose.yml ps
curl.exe -fsS http://localhost:8787/v1/health
docker compose -f self-host/docker-compose.yml down -v
```

Use the actual documented bind port if it differs. The smoke test must also verify authenticated HTTP, WebSocket upgrade/first-frame auth, persistence after restart, Caddy forwarding, and that no bootstrap secret is printed.

### Backup, restore, and integrity

```powershell
bun run backup -- --output .tmp\backup-generation
bun run restore:verify -- .tmp\backup-generation
sqlite3 .tmp\restored\afno.sqlite "PRAGMA integrity_check;"
Get-FileHash .tmp\backup-generation\manifest.json
bun run test:recovery
```

The recovery suite must verify database-plus-blob counts and hashes, authenticated reads after restore, missing/orphan blob handling, WAL recovery, interrupted writes, migration retry, and failure-closed partial backups.

### Delivery configuration and hygiene

```powershell
bun run verify:compose
bun run verify:artifacts
bun run secret-scan
bun run dependency-review
bun run image-scan
Get-ChildItem -Recurse -Force .github, self-host, docker
```

GitHub-side checks still require runtime review of branch protection, required status checks, Pages environment reviewers, repository secrets, action pinning, and deployment history. Git was unavailable in the audit environment, so do not treat local file inspection as proof of repository settings.

## Definition of done

The stabilization release is done only when all of the following are true:

- A clean machine installs dependencies with one documented frozen command, using the committed lockfile and the same tool in local development, CI, and self-host.
- `typecheck`, all unit/integration tests, E2E, build, audit, and `verify` run deterministically and pass; tests are not excluded accidentally from type checking.
- One versioned route/capability/authorization contract drives both entry points, health/capability output, documentation, and contract tests.
- Public production fails closed without explicit auth or an explicit local-only mode; token principals/scopes enforce resource and vault boundaries; revocation and expiry work.
- MCP proxy and WebSocket paths are authenticated, authorized, rate-limited, isolated, and covered by negative and abuse tests.
- The supported self-host Compose stack builds from a clean checkout, starts, proxies the documented routes, survives restart, and uses pinned/reproducible inputs with least privilege.
- The PocketBase path is removed or clearly archived and cannot be mistaken for the supported architecture.
- Backup covers SQLite WAL state and encrypted blobs through a manifest-verified generation; restore is staged, verified, tested on a clean host, and governed by documented RPO/RTO and retention policy.
- Schema and legacy migrations are versioned, auditable, resumable, and fail visibly rather than silently dropping records.
- CSP, CORS, proxy forwarding, framing, HSTS, request limits, plugin sanitization, cryptographic lifecycle, and SSRF behavior match documented threat-model limits.
- Core browser journeys, offline/PWA recovery, quota/corruption paths, error redaction, focus management, semantics, keyboard behavior, reduced motion, and accessibility checks pass.
- CI has required PR verification, least-privilege permissions, pinned Actions, dependency review, secret scanning, Compose/image checks, SBOM/provenance, and deployment gating.
- Release evidence records source commit, lockfile hash, artifact/image digests, test results, migration notes, rollback target, and backup/restore drill results.
- Two releases demonstrate backend parity before the duplicate standalone implementation is removed.

## Explicit approval required before any GitHub push

No GitHub push should occur until maintainers explicitly approve, in writing or in the tracked change record:

1. **Repository target and visibility:** correct owner/repository, default branch, private/public status, and authorized GitHub identity.
2. **Architecture:** Express/SQLite as the supported deployment; disposition of the PocketBase stack; authoritative backend; temporary standalone compatibility plan and eventual removal criteria.
3. **Package contract:** Bun or npm, exact runtime versions, lockfile policy, and CI/self-host install behavior.
4. **Security posture:** fail-closed production auth, token principal/scope model, route authorization matrix, MCP/SSRF policy, WebSocket isolation policy, proxy trust model, CSP/header policy, and accepted threat-model limitations.
5. **Data operations:** SQLite-plus-blob backup format, encryption-at-rest/off-host policy, retention, RPO/RTO, restore drill frequency, migration behavior, and corruption response.
6. **Product surface:** which modules are supported, beta, hidden, or disabled; acceptance criteria for core journeys; and whether any zero-knowledge wording is allowed in public UI or health output.
7. **CI and GitHub controls:** required checks, branch protection, CODEOWNERS, Pages environment reviewers, least-privilege workflow permissions, full-SHA Action pinning, dependency/secret scanning, and release approval rules.
8. **Release and rollback:** artifact/image provenance, digest recording, migration rollback/forward strategy, incident owner, rollback target, and post-deploy verification.
9. **Change contents:** final diff/file list has no secrets, `.env` files, SQLite/WAL/blob data, backup archives, Playwright traces with sensitive content, generated tokens, or unrelated source changes.

Approval is not approval to bypass failed gates. The push may proceed only after the approved plan is implemented, local verification is green, GitHub-side controls are evidenced, and a human reviewer signs off on security-sensitive files.
