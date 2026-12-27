# nWokspace Flagship Engineering Blueprint

**Date:** 2026-12-27  
**Purpose:** A code-grounded plan to make nWokspace dependable, private, easy to share with, and ready for a premium public launch.

## Executive direction

nWokspace already has a strong local-first base: React and Vite, versioned Dexie storage, OPFS with an IndexedDB fallback, Web Crypto, worker-backed expensive crypto, a sealed Inbox envelope, Yjs Docs, P2P transports, encrypted backup snapshots, and a PWA shell.

The next release should put **security claims, recovery, and release repeatability ahead of feature count**. Today, several important flows look more complete in the UI than they are in their security or delivery semantics:

1. Drive file keys are stored on the same local Drive node as the ciphertext, so local storage encryption does not protect a copied browser profile.
2. Yjs document updates are sent as raw update bytes through the transport. The document epoch key is rotated in metadata but is not used to encrypt those live updates.
3. Backup snapshots include records for Drive and Docs, but omit Drive blob bytes and the persisted Yjs update log.
4. Inbox attachment selection stores local references. The sealed message payload contains the subject and body, so another device cannot receive the selected files.
5. P2P transfer uses 64 KB frames, but still buffers the full file in memory and trusts incoming transfer sizes too far.
6. At the start of this review, CI ran `npm ci` while the repository contained only `bun.lock`; that clean-runner blocker has now been fixed below.

These are solvable design issues. They should be measured and closed before making broad “zero knowledge” or “secure sharing” promises.

## Product promise

**North star:** a private workspace that works offline, lets people verify who they are sharing with, makes sync and delivery status visible, and can restore a complete workspace after device loss.

The product should use precise language:

- **Encrypted at rest** means a key not stored beside the ciphertext is needed to decrypt the data.
- **End-to-end encrypted** means only the intended, authorized devices can decrypt the payload, with the authorization and key distribution enforced by the application protocol.
- **Transport encrypted** protects a network connection, but does not itself define who is allowed into a document or make revocation effective.
- **Backed up** means the user can restore all required content, blobs, keys, and document state into a clean profile and verify that it works.

## Current architecture

```mermaid
flowchart LR
  UI[React modules] --> Services[Core app services]
  Services --> DB[Dexie / IndexedDB]
  Services --> OPFS[OPFS encrypted blob store]
  Services --> Crypto[Web Crypto + crypto worker]
  Services --> P2P[Trystero / WebRTC transports]
  Services --> BYO[Optional BYO HTTPS dropbox]
  PWA[PWA service worker] --> Shell[Cached app shell]
  UI --> PWA
```

The code already has natural boundaries in `src/modules`, `src/core`, and `src/transport`. Preserve them and move larger workflows behind typed core services so the React components do not become the place where storage, crypto, policy, and transport are all decided.

### Work completed while preparing this blueprint

- Installed Node.js 26.15.1 LTS for this environment.
- Standardized the project on npm: added `package-lock.json`, pinned npm 11.21.3, added the Node 26 `.nvmrc`, and removed the competing Bun lockfile.
- Updated esbuild to 0.28.2 after npm exposed a peer dependency conflict with the current Vite 8 release.
- Updated GitHub Actions to Node 26 and added a typecheck stage. Replaced the starter README with project setup and security-status guidance.
- `npm run typecheck` and `npm run build` pass after the current security and sync changes. The Vite `__dirname` warning is fixed; the main bundle still triggers the 500 kB warning. The most recent successful `npm audit` reported four moderate build-tool advisories through `vite-plugin-pwa` → Workbox → `glob`/`minimatch`; a fresh audit attempt could not reach the npm registry, so that result has not been refreshed.

## Implementation checkpoint — 2026-12-27

### Closed in this implementation pass

- **Drive keys:** new Drive writes require an unlocked vault and wrap each random file content key under the in-memory vault DEK with node-bound AES-GCM AAD. Legacy raw keys are removed when a file is opened with an unlocked vault. File writes and mounted-folder sync are capped at 64 MiB to match the current whole-buffer crypto path.
- **Mounted-folder sync:** eligible files are SHA-256 hashed on each scan, sync-created file/folder IDs are stable across retries, checkpoints are saved per file, simultaneous content edits offer local/Drive/keep-both choices, and the UI says auto sync only runs while Drive is open and the tab is visible. Missing local paths keep their Drive copies and are surfaced for manual review.
- **P2P transfer:** metadata is bounded and validated before allocation, chunks and completion messages are bound to the WebRTC peer ID, and exact byte/chunk counts plus final SHA-256 are required before a file is accepted. The peer ID is not the same as a verified contact identity. One inbound and one outbound transfer can run at once; inactivity cleanup is bounded.
- **Contact identity:** v3 cards carry a signing-key signature over the handle, key suite, signing key, exchange key, and fingerprint. Import verifies the signature, new cards remain unverified until a user confirms the safety number, changed keys stay blocked, restored legacy contacts without a valid card binding are downgraded, and replay nonce insertion is atomic.
- **Docs transport:** Yjs sync and awareness frames are AES-GCM encrypted with room/document/epoch/kind AAD. Current invite links carry the room ID, epoch, and key in the fragment; key rotation makes old-epoch frames fail. The UI states that anyone with the current invite can edit.
- **Workspace backup:** the encrypted snapshot includes active and trashed Drive ciphertext, passphrase-protected file keys, document update deltas, Trash, and per-blob hashes. Restore rewraps file keys under the destination vault DEK and merges CRDT deltas without duplicates. The pre-vault restore page now routes users through a vault before restore instead of writing metadata-only records.
- **Product claims:** Help, onboarding, and metadata now explain local plaintext boundaries, content-only restore limits, and visible-tab sync limits. Inbox file references are marked local-only and sending is blocked while they are selected, so they are not reported as delivered attachments.
- **GitHub Pages:** the deployment workflow now reads `configure-pages` metadata for its base path, uses current Pages artifact actions, and documents the required repository Pages source setting. Local production builds work at both `/` and a repository subpath; the actual Pages deployment still requires the repository admin setting and a successful hosted run.
- **Contact exchange:** Contacts and Inbox can show the signed v3 card as a QR code, copy it, use the device share menu, and paste a received card from the clipboard. Manual contact drafts remain available. Imported cards stay unverified until safety numbers are compared. In-app QR scanning and contact-card file import are still open usability improvements.
- **Cross-platform cleanup:** `npm run clean` uses Node’s file APIs instead of a Unix-only shell command and removes only the generated `dist/` directory.

### Still open release gates

- **Identity recovery:** backups do not include account signing or exchange private keys. A clean-profile restore creates a new identity; peers will see a key change even if the handle is reused. Non-extractable existing keys cannot be exported for recovery. A designed and tested key-recovery migration is still needed.
- **Docs membership:** current invites are bearer capabilities. Collaborator lists are local metadata, not cryptographically authenticated membership or device authorization. The old epoch cannot decrypt new frames, but verified member-specific key distribution and authenticated revocation are not implemented.
- **Inbox attachments:** a selected Drive file is still a local reference. Recipient-bound attachment manifests, encrypted chunk transfer, clean-device receipt, retry, and cancellation are not implemented; the send path now blocks selected references.
- **Sync file operations:** local/Drive deletions and renames are not propagated. Missing local paths retain the Drive copy and require manual review. “Keep both” leaves one copy at each endpoint rather than making a duplicate inside one endpoint.
- **At-rest coverage:** Inbox message rows and Docs CRDT update history are readable in the local browser database while present. This pass encrypts Docs network frames, not local update rows. XSS or code executing in the unlocked origin remains inside the browser trust boundary.
- **Crash safety and scale:** Drive replacement and backup restore can still leave a mixed blob/metadata state if the browser process is killed between filesystem and Dexie commits. Backups and P2P receive use whole-buffer/base64 paths; chunked resumable backup and transfer are not implemented. Files above 64 MiB are rejected for Drive writes, P2P, and mounted-folder sync.
- **Release validation:** no automated test suite or clean-profile recovery exercise has been run. Build output still has a large main-bundle warning. The latest audit attempt was blocked by npm registry connectivity; the last successful result listed four moderate build-tool advisories.

## Security and durability blockers

The rows below record the review baseline before implementation. The checkpoint above is the current status; unresolved release gates remain listed there.

| Priority | Current evidence | Required design | Release gate |
|---|---|---|---|
| P0 | `DriveNode.fileKeyB64` is stored with Drive metadata (`src/core/types.ts`); `saveBlobToEncryptedDrive` writes the key and ciphertext separately but does not wrap the file key under the unlocked vault key (`src/core/nativeApis.ts`). | Give each file a random content key. Wrap that key with the in-memory vault DEK for local storage. Store only the wrapped key, key version, and authenticated metadata. Define migration and recovery for old records. | A copied profile database and blob directory cannot decrypt files without the vault secret. Old records migrate without data loss and can be restored.
| P0 | Docs provider sends Yjs sync updates without using `epochKeyB64` (`src/transport/yjsTrysteroProvider.ts`). Collaborator removal rotates the record key, but the live update protocol does not consume it (`src/modules/docs/DocsModule.tsx`). | Define a document protocol: verified member identity, per-document epoch key, authenticated/encrypted updates, epoch and sender binding, member-specific key wraps, stale-epoch rejection, and a revocation handshake. | A removed collaborator cannot read or write new-epoch updates; tampered, stale, or unauthorized updates are rejected. Offline edits still converge among authorized members.
| P0 | Backup snapshot selects contacts, messages, Docs records, Drive nodes, and devices (`src/modules/vault/VaultModule.tsx`) but not `driveBlobs`, OPFS payloads, or `docUpdates`. | Version a full backup manifest. Include all document state and encrypted file content with hashes, key versions, counts, and explicit merge/replace restore behavior. Stream large exports/imports. | A clean-profile restore reproduces documents and decryptable Drive files. Missing or corrupt content is reported before restore is declared successful.
| P1 | `InboxModule` stores selected `MessageAttachmentRef`s on the local message, while `sealSenderEnvelope` only seals subject and body (`src/core/crypto.ts`). | Extend the signed, versioned envelope with an attachment manifest. Wrap attachment content keys to the recipient, transfer ciphertext chunks, and provide authenticated download, retry, cancel, and receipt states. Never send local Drive node IDs or local Drive keys as access credentials. | A recipient on a clean device can receive and decrypt each attachment. Tamper, cancellation, partial transfer, retry, and unavailable-peer states are exercised.
| P1 | `driveTransfer` frames payloads but allocates a full receive buffer from peer-provided `totalBytes` and accepts weakly checked chunk metadata (`src/transport/driveTransfer.ts`). | Validate size/count/name/MIME metadata before allocation; cap concurrent work; bind transfer IDs to authenticated peers; verify chunk positions and final hash; stage to OPFS; make retries and resume explicit. | Invalid metadata cannot trigger unbounded allocations. Large, interrupted, duplicated, reordered, and cancelled transfers fail safely or resume from verified chunks.
| P1 | Imported public cards can be saved with `verified: true` without an out-of-band safety-number confirmation (`src/modules/contacts/ContactsModule.tsx`, `src/modules/inbox/InboxModule.tsx`). Replay detection uses a read-then-write sequence in `src/core/db.ts`. | Separate “card parsed” from “identity verified”. Recompute the fingerprint, show a compare/confirm step, preserve changed-key blocking, and perform replay insertion atomically. | A new card cannot silently present as a verified person. Two concurrent tabs cannot both accept one replay nonce.

## Target architecture

### 1. Domain services

Create a small service layer with explicit contracts:

- `IdentityService`: contact-card parsing, fingerprint validation, trust state, device identity, key change and revocation flow.
- `CryptoService`: key derivation, vault unlock, content-key wrapping, document epoch encryption, signatures, versioning, and test vectors.
- `DriveService`: encrypted file metadata, streamed/chunked file operations, transfer staging, sync manifest, conflict decisions, and Trash semantics.
- `MessageService`: sealed payloads, attachment manifests, delivery queue, receipts, replay protection, and retry policy.
- `DocumentService`: Yjs persistence, member authorization, encrypted update frames, epoch rotation, export/import, and convergence state.
- `BackupService`: complete manifest, streaming export/import, integrity validation, restore preview, and recovery journal.

Transport adapters should only deliver authenticated protocol frames. They should not decide document membership, trust a peer, or expose plaintext.

### 2. Durable jobs and operation journal

Represent long-running work as durable jobs in Dexie: ID, kind, item IDs, state, progress, retry count, timestamps, last safe checkpoint, and a content-free error code. Use idempotent jobs so a restart can safely continue or re-run them. Keep private content and key material out of job rows and logs.

The journal should cover:

- Drive imports and folder synchronization.
- Message and attachment delivery.
- P2P file receive staging.
- Backup creation and restoration.
- Document epoch changes and membership updates.

Use a two-step write for files: write staged ciphertext and metadata, verify the hash, then atomically mark the new version active. Keep the last good version until commit succeeds.

### 3. Threat model

Write and maintain a short threat model before changing protocols. Cover:

- Lost device, copied browser profile, and local disk access.
- XSS or compromised dependency running inside the app origin.
- Malicious or impersonated peer, revoked member, and stale device.
- Malicious relay/BYO server, metadata correlation, replay, oversized messages, and corrupt storage.
- Interrupted writes, quota exhaustion, migration failure, and incomplete restore.

Explicitly state what browser-only software cannot protect against: an attacker controlling the unlocked browser origin can usually ask the app to use its in-memory keys. Use CSP, dependency control, safe rendering, and narrow origins as defense in depth. Avoid implying that non-extractable Web Crypto keys make a compromised origin harmless.

## Domain blueprints

### Identity and Contacts

**Current strengths:** Contacts and Inbox can show a QR for a signed public card, copy it, share it through the operating system, or paste it from the clipboard. Manual contact drafts remain available. Changed safety numbers are surfaced and can be blocked.

**Target flow:** one “Share my card” action exposes QR, copy, and operating-system share options. The current Add flow accepts clipboard paste or manual text entry; add in-app QR scanning and card-file import to complete the planned entry options. Import validates shape and size, recomputes the fingerprint, and labels a new card **unconfirmed** until the user checks the safety number with the contact. A changed key stays blocked until the user explicitly confirms it.

**Acceptance:** malformed/oversized cards are rejected; import is idempotent; the same contact cannot be silently re-bound to a new fingerprint; keyboard users can finish every step; all copy/QR payloads contain only intended public fields.

### Inbox and attachments

Keep message text small and delivery resilient. Add an attachment manifest with opaque attachment ID, safe display name, size, media type, ciphertext hash, chunk layout, and a recipient-wrapped content key. The file itself should stay ciphertext during P2P or BYO delivery. Bind the manifest to the signed message and recipient, and do not use sender-local Drive references as the receiver's lookup mechanism.

Show per-attachment states: preparing, queued, sending, received, verified, failed, and cancelled. Offer retry without duplicating a message. Define a configurable product size ceiling and count ceiling only after measuring supported devices; reject excess before allocating memory.

### Docs and live collaboration

Room codes can be discovery/invitation material, but must not be the authorization secret. Bind collaboration to a contact/device identity. Wrap the current epoch key for each authorized member. Authenticate every update with document ID, epoch, sender/device, and monotonic sequence or equivalent replay protection. A removal must make the next epoch inaccessible to the removed member, including after the member reconnects from an old tab.

Keep Yjs CRDT merge semantics for concurrent edits. Persist updates locally first, then enqueue encrypted transport. Provide a visible state for local save, pending peer sync, synced, and conflict/recovery. Export a verified encrypted snapshot that includes the actual current Yjs state.

### Drive and mounted-folder synchronization

The newly added mounted-folder sync is a good initial interaction: manual sync, opt-in auto sync, per-file checkpoints, two-way updates, and three conflict choices. It currently polls while the Drive view is open and visible; it is not an operating-system sync daemon. Periodic background sync is not a dependable one-minute mechanism: browser delivery is controlled by the user agent and the API is not broadly available. A service worker is also not a long-running process. [MDN documents these timing and availability limits](https://developer.mozilla.org/en-US/docs/Web/API/Web_Periodic_Background_Synchronization_API).

For a web-only product:

- Keep one-shot/manual sync and visible-view sync as the reliable baseline.
- Treat browser wakeups as opportunistic, never as a promise that a local folder syncs while the app is closed.
- Store a durable journal, resume from verified checkpoints, and require renewed permission when the browser revokes it.
- Add explicit policy for deletions, renames, ignore patterns, case collisions, symlinks/unsupported entries, and conflict copy retention.
- Offer a verification scan that rehashes all files. The fast scan may use size and modification time, but same-size content changes with preserved timestamps need a correctness fallback.
- Stream or chunk file encryption and hashing; current whole-buffer operations limit large-file reliability.

If users require continuous sync while the app is closed, evaluate a signed desktop companion with an explicit installation and trust boundary. Do not silently pretend the PWA can guarantee this. The directory picker itself requires secure context and a user activation, and access may require explicit permission again after a browser session. [MDN `showDirectoryPicker()` requirements](https://developer.mozilla.org/en-US/docs/Web/API/Window/showDirectoryPicker).

### Backup and recovery

Make backup a product promise, not a JSON export. Use a manifest containing schema version, app version, created time, KDF parameters, item counts, ciphertext sizes, and per-item integrity hashes. Encrypt before any server upload. Add:

1. Preview of what will be restored and what will be replaced/merged.
2. A restore journal and rollback path for interrupted restores.
3. Full Drive ciphertext and current Docs state.
4. A recovery exercise on a fresh browser profile as a release gate.
5. Explicit handling of mounted-folder handles, which may need to be remounted by the user and should not be treated as portable backup data.

## Quality bar and release gates

### Build and dependency hygiene

- Standardize package management. The repository currently has a Bun lockfile while CI uses npm. Do not keep two competing lockfiles without a tested policy.
- Use one supported Node.js LTS major locally and in CI. As of this blueprint date, the official Node release page lists Node 26 and Node 24 as LTS; test the selected baseline against this project's Vite and dependencies before pinning it. [Node.js release status](https://nodejs.org/en/about/previous-releases).
- Add CI steps for typecheck, unit tests, browser tests, production build, and artifact smoke check.
- Audit dependency updates and lockfile changes. Keep production secrets out of client-side environment variables and artifacts.

### Test strategy

- **Crypto unit tests:** wrong keys, changed AAD, tampered ciphertext, malformed envelopes, key rotation, and protocol compatibility.
- **Storage tests:** OPFS success/fallback, quota failures, staged-write interruption, orphaned blob detection, schema migrations from every supported version.
- **Protocol tests:** replay races across tabs, invalid sender/member, stale document epochs, malformed transfer frames, duplicate/out-of-order chunks.
- **End-to-end tests:** unlock/lock, contact import and trust, message delivery, real recipient-side attachment receipt, Docs offline convergence/revocation, sync conflicts, and full clean-profile restore.
- **Accessibility checks:** keyboard-only core flows, focus restoration, reduced motion, contrast, screen-reader labels, mobile layouts.
- **Performance budgets:** documented maximum memory for transfers; no unbounded allocation from untrusted metadata; p95 UI interaction remains responsive during crypto and sync.

### Privacy-preserving diagnostics

Keep diagnostics local and content-free by default. Separate loading failure from an empty state. Replace raw exception text in user-facing screens with a clear action and a local diagnostic reference. An explicit support export can include redacted error codes, app/browser version, storage status, and operation IDs, but never message bodies, file names unless opted in, file contents, private keys, or raw contact cards.

## Phased delivery plan

### Phase 0 — Make releases reproducible

1. Keep npm as the one package manager and keep its lockfile current.
2. Keep the same supported Node LTS baseline locally and in CI.
3. Add unit and browser smoke tests alongside the new typecheck.
4. Prove the GitHub Pages workflow from a clean runner.
5. Review the four moderate Workbox dependency advisories and upgrade only through a compatible PWA plugin path.

**Done when:** clean install, typecheck, tests, build, dependency review, and deployment artifact all pass in CI.

### Phase 1 — Close the security and recovery gaps

1. Publish the threat model and precise security claims.
2. Wrap local Drive content keys under the unlocked vault key and version the format.
3. Encrypt/authenticate Docs updates with real member/epoch authorization.
4. Make backup include blobs and Yjs state, then test clean-profile recovery.
5. Make replay protection atomic and imported contact trust explicit.

**Done when:** device-copy, revocation, replay, migration, and restore acceptance tests pass; old data has a tested migration.

### Phase 2 — Finish trusted sharing

1. Ship a single QR/copy/share contact entry point and safe import flow.
2. Implement recipient-bound message attachments over encrypted chunk transport.
3. Add transfer size policy, resume, cancellation, integrity status, and local job recovery.

**Done when:** recipients on clean devices can receive attachments; unverified or revoked peers cannot; UI state matches actual delivery state.

### Phase 3 — Make Drive sync dependable

1. Add durable sync journal and staged atomic commits.
2. Define delete, rename, duplicate-name, ignore, and keep-both behavior.
3. Add large-file streaming and periodic full-hash verification.
4. Add sync audit/history, pause/resume, and storage-quota checks.
5. Evaluate desktop companion only if closed-app sync is a proven user requirement.

**Done when:** interrupted sync resumes without duplicates or lost versions, and memory use stays within a published budget.

### Phase 4 — Premium product finish

1. Run accessibility and responsive-design audits over core workflows.
2. Improve error states and guided recovery for permission, quota, offline, and key-change events.
3. Add opt-in usage feedback only if it can remain content-free and privacy-preserving.
4. Split or defer the current 1.03 MB main bundle.
5. Publish security model, data portability guide, supported browser matrix, and recovery instructions.

**Done when:** users can explain who can read each item, what is local, what is shared, and how to recover it; core flows work with keyboard and on supported mobile layouts.

## First implementation order

1. Add tests for the existing crypto and storage paths before altering formats.
2. Review and resolve the four moderate PWA build-tool advisories.
3. Implement Drive key wrapping with a versioned migration.
4. Complete backup coverage and clean-profile restore.
5. Redesign Docs authorization/encrypted update frames.
6. Implement attachment delivery and bound/resumable transfers.
7. Refine contact verification and sync policy after the security foundations are testable.

This order intentionally protects existing user data before changing how it is encrypted or transported.

## Research notes

- The File System Access picker requires a secure context and transient user activation; this informs the reauthorization and foreground sync experience: [MDN `showDirectoryPicker()`](https://developer.mozilla.org/en-US/docs/Web/API/Window/showDirectoryPicker).
- Periodic Background Sync is limited availability and browser-controlled; it cannot promise a one-minute background run: [MDN Periodic Background Synchronization](https://developer.mozilla.org/en-US/docs/Web/API/Web_Periodic_Background_Synchronization_API).
- OWASP recommends authenticated encryption and treats key management/rotation as part of the design rather than an implementation detail: [OWASP Cryptographic Storage](https://cheatsheetseries.owasp.org/cheatsheets/Cryptographic_Storage_Cheat_Sheet.html), [OWASP Key Management](https://cheatsheetseries.owasp.org/cheatsheets/Key_Management_Cheat_Sheet.html).
- Node's official release page identifies the currently supported LTS lines; pin a supported line and keep local and CI versions aligned: [Node.js releases](https://nodejs.org/en/about/previous-releases).
