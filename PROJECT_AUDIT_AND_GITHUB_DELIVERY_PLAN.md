# Afno Workspace project audit and GitHub delivery plan

**Review date:** 28 December 2026  
**Repository reviewed:** `C:\Users\user\Downloads\nwokspace`  
**Review type:** architecture, security posture, tests, deployment readiness, and delivery-process audit

## Executive judgment

Afno Workspace is a substantial local-first TypeScript application rather than a small demo. It combines a React/Vite PWA, IndexedDB and OPFS storage, Web Crypto, encrypted sync, SQLite persistence, WebSocket relay, optional WebRTC signaling, username discovery, vault features, wallet features, MCP-style integrations, and self-hosting files.

The project has good security intent. It uses AES-GCM with additional authenticated data, non-extractable identity keys, PBKDF2/Argon2id paths, prototype-key filtering, parameterized SQLite statements, bearer-token authentication, WebSocket first-frame authentication, rate limits, SSRF-oriented DNS pinning, and a growing unit/E2E test suite.

It is not ready for a professional public release yet. The most urgent blockers are reproducible rather than theoretical:

1. The GitHub Pages workflow runs `npm ci`, but the repository has `bun.lock` and no `package-lock.json`.
2. A clean local run has no installed dependencies, so `lint` and `build` cannot execute.
3. `self-host/docker-compose.yml` uses `build: .`, but there is no checked-in `self-host/Dockerfile`; the Dockerfile exists only as a client-side generator function.
4. The repository contains two deployment architectures: the current Express/SQLite backend and an older PocketBase Compose stack.
5. CI runs only a build. It does not run TypeScript, unit tests, E2E tests, dependency review, or a security gate.
6. The project has two backend implementations, `server.ts` and `self-host/server.mjs`, which creates a long-term parity and regression risk.

The correct next move is a stabilization release. Do not add more product surface until the repository has one authoritative architecture, one reproducible install path, a passing CI pipeline, a working self-host bundle, and documented security claims that are tested rather than merely reported by `/v1/health`.

## How I understand the product

The intended product is a private workspace that keeps user data local and encrypts data before sync. The browser owns the vault and session keys. The remote service stores opaque ciphertexts, routing tags, encrypted blobs, sync deltas, revocation records, and limited directory metadata. The server is intended to coordinate sync and discovery without learning document, mail, vault, wallet, or drive plaintext.

The UI is organized as a multi-module workspace. The current source includes Home, Inbox, Docs, Drive, Calendar, Contacts, Boards, Sheets, Photos, Capture, Talk, Vault, Wallet, Harness, Settings, Activity, and Trash surfaces. Existing design work targets phone, tablet, laptop, and ultrawide layouts. The prior implementation plan also identifies the intended product pillars: responsive shell, vault autofill, username discovery, wallet/pass support, MCP-style plugins, and a unified Home view.

The architecture is therefore a privacy-sensitive client application plus a coordination backend. It should be reviewed as a security product, not only as a front-end application. The most important engineering questions are whether cryptographic boundaries are real, whether every mutation is authenticated and authorized, whether data loss is recoverable, whether self-host deployment works from a clean checkout, and whether every public security claim has an automated test or a clearly stated limitation.

## Verified release blockers

| ID | Severity | Finding | Evidence | Required outcome |
|---|---|---|---|---|
| B-01 | P0 | Clean CI install is broken | `.github/workflows/deploy-pages.yml` uses `npm ci`; no `package-lock.json` exists. Running `npm.cmd ci --ignore-scripts` exits with npm `EUSAGE`. | Choose Bun or npm. Commit the matching lockfile and use the same package manager locally, in CI, and in the self-host build. |
| B-02 | P0 | Self-host Compose build is incomplete | `self-host/docker-compose.yml` says `build: .`; `self-host/` has no `Dockerfile`. `src/core/selfHost.ts` only generates a Dockerfile string at runtime. | Check in a reviewed `self-host/Dockerfile`, or change Compose to build from a declared context and file. Test `docker compose config` and a clean image build. |
| B-03 | P0 | Deployment architecture is contradictory | `docker/docker-compose.yml` uses PocketBase and `latest` images. Current server, self-host bundle, and tests use Express + SQLite. | Retire or clearly archive the old stack. Keep one supported deployment path. |
| B-04 | P1 | CI does not verify the product | The only workflow builds the Pages bundle. `package.json` has no `test` script. Unit tests are present but are not wired into CI. | Add typecheck, unit/integration, E2E, dependency review, and artifact checks as required gates. |
| B-05 | P1 | Backend parity can silently drift | `server.ts` and `self-host/server.mjs` implement overlapping server behavior. The standalone implementation has a different route set and separate security code. | Make one implementation authoritative, generate the other only if parity tests are exhaustive, or remove the duplicate. |

## Security findings and engineering risks

### Authentication is optional by default in production

The main server warns when production has no configured sync token or active API token, but it continues to serve. `AFNO_REQUIRE_AUTH` defaults to false in the example environment. This is acceptable for local development but unsafe as a public default. A deployment mistake can expose sync routes without authentication.

Production should fail closed when the server is not explicitly in development mode. Require a token, require an explicit local-only bind mode, or refuse startup. Add an integration test that starts with `NODE_ENV=production` and no auth and expects a startup failure.

### The health endpoint reports a security conclusion

`/v1/health` returns `zeroKnowledge: true`. That value is an assertion made by the application. It does not prove that every route, migration, error path, blob path, directory endpoint, WebSocket frame, or future feature preserves the zero-knowledge boundary.

Replace the boolean with operational facts such as `storage: sqlite`, `authRequired`, protocol version, and server build ID. Document the actual threat model: the server can still observe IP addresses, request timing, sizes, tags, handles, device identifiers, and other metadata. Treat zero-knowledge as a tested design property and a documented scope, not as a health flag.

### Authorization needs a route-by-route contract

Bearer authentication is present on token, device, dropbox, backup, blob, sync, and share mutation paths. Some public routes intentionally support handle checks, claims, discovery, WebFinger, and NIP-05. The review did not find a complete authorization matrix proving that a valid token can access only the intended vault, device, share, and blob records.

Create an API contract table with each route, authentication requirement, resource scope, input limits, expected status codes, and audit event. Add negative tests for cross-vault reads and writes, revoked devices, expired shares, malformed identifiers, replayed deltas, and unauthorized WebSocket subscriptions. Authentication without resource authorization is not enough for a multi-vault sync service.

### Rate limiting is process-local

The rate limiter stores buckets in an in-memory `Map`. That is useful for a single process, but it resets on restart and does not coordinate across replicas. `trust proxy` is set to `1`, so the deployment must guarantee exactly one trusted proxy before client IP-based controls are relied on.

Document the proxy topology and add a deployment-safe forwarded-header policy. For public service, consider a reverse-proxy or shared rate-limit layer for expensive operations such as proof-of-work, directory lookup, bridge probing, and MCP proxying.

### CSP and framing policy vary by deployment

The HTML meta CSP allows `wasm-unsafe-eval`, inline styles, Google Fonts, broad `https:` connections, and localhost Ollama. The server intentionally omits `X-Frame-Options` for AI Studio preview compatibility. Self-host Caddy uses an API-style `default-src 'none'` policy and does not serve the application shell.

The deployment should have two deliberate policies: an AI Studio preview policy and a production policy. For production, deliver CSP as an HTTP header on all relevant responses, keep `frame-ancestors 'none'` unless embedding is a documented requirement, and use Report-Only while tuning changes before enforcement. OWASP notes that CSP is an additional layer and not a substitute for safe rendering and output encoding.

### Plugin HTML uses a denylist boundary

The plugin SDK accepts declarative HTML and rejects a list of dangerous tags and strings. A regex denylist is fragile against parser differences, malformed markup, namespace tricks, CSS-based abuse, and future renderer changes. The project already has an HTML sanitizer, but the plugin boundary needs to use one authoritative sanitizer or render inside a genuinely isolated sandbox with a strict message protocol.

Add adversarial tests for malformed tags, mixed case, entity encoding, SVG/MathML namespaces, URL attributes, CSS, event attributes, `srcdoc`, base tags, and parser repair behavior. Do not allow third-party plugin content to enter the main document without a tested sanitizer boundary.

### Cryptographic code has good primitives but needs a threat-model review

The code uses AES-GCM, AAD, non-extractable private keys, random IVs, key separation labels, and a worker for expensive operations. The tests cover round trips and tamper rejection. That is a strong start.

The remaining work is protocol-level review. Define key lifecycle, recovery-phrase compromise, device revocation, replay protection, forward secrecy expectations, metadata leakage, backup confidentiality, share-link exposure, browser compromise limits, and downgrade behavior between Ed25519/X25519 and P-256. A browser application cannot guarantee secrecy from a compromised browser origin or a malicious future bundle, so the product documentation must state that boundary plainly.

Password parameters are close to current OWASP guidance: Argon2id is configured at 19 MiB, two iterations, one lane, and PBKDF2-SHA-256 is configured at 600,000 iterations. Keep benchmark tests and versioned KDF metadata so future upgrades do not break old vaults or silently weaken new ones.

### SQLite durability and backup operations are incomplete

SQLite is configured for WAL and `synchronous=NORMAL`. SQLite documents that the WAL file is part of persistent state and that `NORMAL` trades some post-power-loss durability for performance. The self-host guide documents `VACUUM INTO`, which is a valid live-backup technique, but it does not define backup retention, off-host copy, blob consistency, restore verification, or disaster recovery.

A real backup must cover both the database state and encrypted blob files. Add a backup command that creates a timestamped snapshot, records a manifest, copies the matching blob set, verifies hashes, retains a defined number of generations, and performs a restore test in CI or scheduled operations. Document that a backup is not complete until the database and blob manifest agree.

### Container hardening is not finished

The generated Dockerfile runs as the non-root `node` user, which is positive. The Compose files do not yet show a hardened capability set, read-only root filesystem, resource limits, image digest pinning, or image scanning. The old stack uses floating `latest` images.

Use pinned image digests for production, remove unnecessary capabilities, set `read_only: true` where compatible, mount only the writable data directory, define memory/CPU limits, and run an image vulnerability scan. Docker's security guidance recommends reducing capabilities and protecting access to the Docker daemon.

## Product and quality gaps

The prior product plan is broad. The main risk is expanding many modules before the foundation is verified. The source has more than one hundred source files and roughly two million source bytes, while current E2E coverage focuses on entry, share-link error handling, responsive navigation, and authenticator flows. High-risk sync and deployment paths have much less browser-level coverage.

The following gaps should be closed before new expansion:

| Area | Current state | Professional acceptance criterion |
|---|---|---|
| Install and build | Bun lockfile, npm-based CI, no installed dependencies in review environment | Fresh checkout installs with one documented command and produces the same lockfile-resolved tree in CI and local development |
| Type safety | Strict TypeScript is enabled, but `tsc` could not run without dependencies | CI runs typecheck with zero errors and no ignored project files except documented generated artifacts |
| Unit tests | Good crypto, parser, SQLite, namespace, photo, and workflow tests exist | Every test file runs in CI; test command is explicit; failures produce artifacts and clear exit codes |
| E2E tests | Good responsive/authenticator coverage | Add API auth matrix, WebSocket, sync conflict, offline/PWA, backup/restore, and self-host smoke tests |
| Data isolation | Vault scoping helpers and tests exist | Cross-vault tests cover every entity class and every sync/backup/share route |
| Offline behavior | PWA and local-first code exist | Test offline create/edit/read, service-worker update, quota failure, corrupted local record, and recovery export |
| Accessibility | Responsive tests check overflow and some semantic labels | Add automated axe-style checks, keyboard traversal, focus restoration, reduced-motion behavior, contrast, and screen-reader names |
| Documentation | Root README is still AI Studio starter text | Replace with architecture, threat model, setup, test, release, backup, restore, and support documentation |
| Runtime observability | Health endpoint is present | Add structured logs, request IDs, safe error codes, server version/build ID, metrics, and redaction rules |

## Recommended implementation sequence

### Phase 0: Freeze and establish the baseline

Create a release branch and stop feature expansion temporarily. Record the current source tree, package manager decision, intended deployment architecture, supported Node version, browser support matrix, and security claims. Install Git on the development machine or use the authorized GitHub connector so the baseline can be committed and reviewed.

### Phase 1: Make the repository reproducible

Choose Bun or npm. Because `bun.lock` is already present, the lowest-change path is to standardize on Bun and update CI to use Bun installation and a frozen lockfile. The alternative is to generate and commit `package-lock.json`, change CI to npm, and remove ambiguity. Do not keep a Bun lockfile while CI uses npm without a deliberate reason.

Add scripts such as `typecheck`, `test`, `test:e2e`, `build`, `audit`, and `verify`. Make the test script run all files under `tests/`. Make the E2E script start the app using a controlled test environment and run Playwright. Make `verify` run typecheck, unit tests, build, and deployment-config validation.

### Phase 2: Consolidate backend and deployment

Select `server.ts` or `self-host/server.mjs` as the source of truth. If the standalone server must remain, generate it from a shared backend library or enforce parity with contract tests against both implementations.

Check in the Dockerfile that the Compose file expects. Pin Node and operating-system package choices. Remove the obsolete PocketBase Compose stack or move it into a clearly marked archive directory with a migration note. Ensure the root README and self-host README describe the same supported architecture.

### Phase 3: Harden security boundaries

Fail closed for public production deployment without authentication. Add an authorization matrix and negative integration tests. Test forwarded headers, route-level CORS, request size limits, WebSocket room isolation, replay behavior, share expiry, device revocation, directory enumeration resistance, SSRF redirects, DNS rebinding, IPv4-mapped IPv6, and TLS hostname verification.

Replace plugin regex filtering with the authoritative sanitizer boundary. Add a production CSP header and a temporary Report-Only policy during rollout. Add security headers and CSP assertions to E2E or HTTP integration tests.

### Phase 4: Make data recovery real

Implement one backup command for SQLite and encrypted blobs. Produce a manifest with database hash, blob count, byte count, and per-blob hashes. Add restore verification and a documented recovery drill. Decide whether the server data directory itself requires filesystem encryption or encrypted volume guidance for self-host operators.

### Phase 5: Expand product capabilities safely

Only after the previous phases pass should new product work continue. Use vertical slices. Each slice must include its data model, migration, client encryption boundary, authorization contract, failure states, unit tests, E2E flow, responsive states, accessibility checks, and documentation. Do not call a feature complete because the happy-path UI is present.

## GitHub delivery plan

The push should happen through a reviewed branch and pull request, not by copying files directly to `main`.

### Before the first push

1. Install Git and verify the identity used for commits. Do not change global credentials or run `gh auth login` if an authorized GitHub connector is available.
2. Confirm the target repository, visibility, default branch, and whether the repository already contains code. Use a private repository by default if a new repository is required.
3. Inspect `git status`, remotes, ignored files, and the final file list. Confirm that `.env`, `.env.local`, data directories, SQLite files, WAL files, backup files, `node_modules`, Playwright artifacts, and secrets are excluded.
4. Decide on the package manager and make CI consistent before committing.
5. Replace the starter README before publishing. The repository should state what is supported and what is not.

### Commit and branch structure

Use a branch such as `hardening/reproducible-release-baseline`. Make small commits that can be reviewed or reverted independently:

- `chore: standardize package manager and lockfile`
- `test: add verification and integration scripts`
- `fix: make self-host compose build reproducible`
- `security: enforce production auth and route contracts`
- `ci: add typecheck tests e2e and dependency review`
- `docs: publish threat model backup and release runbook`

Do not mix a large visual redesign with security and deployment changes in the same commit. Each pull request should show the verification commands and their results.

### CI workflow to add

The required workflow should install the selected package manager from the lockfile, run typecheck, run unit/integration tests, build the app, start the test server, run Playwright, validate Compose configuration, and scan dependencies. A separate Pages deployment job should deploy only after the verification job passes.

Set default `GITHUB_TOKEN` permissions to read-only and grant Pages write plus OIDC permissions only to the deployment job. Pin third-party actions to full commit SHAs or manage them with an approved workflow dependency lockfile. Protect `.github/workflows/` with `CODEOWNERS`. Add GitHub Dependency Review on pull requests. For release artifacts, add provenance or attestations so the deployed bundle can be tied to a source commit and build process.

### Push and release sequence

1. Create the hardening branch locally.
2. Apply the repository, CI, backend, and deployment fixes.
3. Run the full local verification command.
4. Inspect the diff and scan for secrets.
5. Commit the focused changes.
6. Push the branch to the confirmed GitHub repository.
7. Open a pull request with the audit findings, test output, migration notes, and rollback plan.
8. Review the GitHub Actions run and Pages preview. Test the self-host image separately.
9. Merge only after required checks pass and a human reviews security-sensitive files.
10. Tag a release after merge. Deploy Pages from the protected default branch and publish the self-host bundle from the same commit.
11. Record the commit SHA, dependency lockfile hash, image digests, artifact digest, and rollback target.

Do not push secrets, local database files, generated user data, browser exports, Playwright traces containing sensitive data, or an unreviewed `.env` file. If a secret is ever committed or printed in a workflow log, rotate it immediately and remove it from history.

## Definition of done for a professional release

A release is ready when a clean machine can install dependencies with the documented command, typecheck passes, all unit and integration tests pass, Playwright passes against a production-like build, the Pages workflow succeeds, the self-host Compose stack builds and starts from a clean checkout, health and auth checks behave as documented, backup and restore pass, and the security claims match the actual threat model.

The release should also have one supported backend, one supported deployment path, pinned or reproducibly locked dependencies, protected workflow files, dependency review, an incident and rollback plan, and documentation that a new operator can follow without reading the source code.

## Research basis

The recommendations use the following authoritative sources:

- [OWASP Application Security Verification Standard 5.0.0](https://asvs.owasp.org/) — a versioned framework for designing, developing, and testing modern web applications and services.
- [OWASP HTTP Headers Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/HTTP_Headers_Cheat_Sheet.html) — guidance for CSP, framing protection, MIME sniffing, referrer policy, HSTS, and cache behavior.
- [OWASP Content Security Policy Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/Content_Security_Policy_Cheat_Sheet.html) — recommends header delivery, Report-Only rollout, strict nonce/hash policies, and treating CSP as an additional layer.
- [OWASP Password Storage Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/Password_Storage_Cheat_Sheet.html) — current Argon2id and PBKDF2-SHA-256 parameter guidance.
- [GitHub Secure Use Reference](https://docs.github.com/en/actions/reference/security/secure-use) — least-privilege workflow permissions, action pinning, secret handling, CODEOWNERS, and trusted workflow design.
- [GitHub Dependency Review](https://docs.github.com/en/code-security/how-tos/secure-your-supply-chain/manage-your-dependency-security/configure-dependency-review-action) — pull-request dependency vulnerability and license enforcement.
- [GitHub Pages custom workflows](https://docs.github.com/en/pages/getting-started-with-github-pages/using-custom-workflows-with-github-pages) — Pages artifact and deployment requirements.
- [SQLite WAL documentation](https://www.sqlite.org/wal.html) — WAL persistence, checkpointing, and `synchronous=NORMAL` durability trade-offs.
- [SQLite Online Backup documentation](https://www.sqlite.org/backup.html) — online backup and `VACUUM INTO` approaches for live databases.
- [Docker Engine security](https://docs.docker.com/engine/security/) — daemon protection, reduced capabilities, rootless mode, and isolation guidance.
- [SLSA Build Provenance](https://slsa.dev/spec/v1.2/build-provenance) — verifiable information about where, when, and how artifacts were produced.
- [npm package-lock documentation](https://docs.npmjs.com/cli/v11/configuring-npm/package-lock-json) — reproducible dependency trees and lockfile use with `npm ci`.

## Review limitations

Git was not available on the review machine, so the current branch, commit SHA, remote URL, and uncommitted-change history could not be verified. Node was available, but dependencies were not installed. The clean-install failure was reproduced. A full typecheck, production build, Playwright run, Docker build, dependency vulnerability scan, and live penetration test remain required after the release blockers are corrected.
