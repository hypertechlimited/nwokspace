# Afno Workspace — Testing and Verification Quality Review

**Lane:** Testing and verification quality  
**Review date:** 28 December 2026  
**Repository:** `C:\Users\user\Downloads\nwokspace`  
**Scope:** tests, scripts, TypeScript configuration, E2E coverage, error handling, accessibility, offline/PWA behavior, and missing regression cases. No application source files were modified.

## Executive assessment

The repository has meaningful unit and E2E intent, especially around cryptographic round trips, sanitization, recurrence, vault scoping, SQLite conflict handling, responsive layout, and authenticator flows. It is not yet a reproducible verification system. The most important defects are confirmed in the checkout: there is no `test` script, the workflow invokes `npm ci` despite only `bun.lock` being present, the TypeScript project explicitly excludes `tests/`, and plain Node test discovery fails all four suites before executing assertions because the test imports use extensionless `.ts` module paths. E2E tests also have no package entry point or `webServer` configuration, so a clean runner does not know how to build/start the application.

The current suite is predominantly happy-path/component-level. It does not establish route authorization, WebSocket authentication/isolation, sync replay behavior, service-worker update/offline recovery, IndexedDB/OPFS failure handling, backup/restore correctness, self-host image startup, or automated accessibility conformance. These are high-risk design gaps rather than proven vulnerabilities until exercised against a running build.

## Confirmed/reproducible findings

### Q-01 — There is no runnable unit-test command

**Evidence:** `package.json:6-12` defines `dev`, `start`, `build`, `preview`, `clean`, and `lint`, but no `test`, `typecheck`, `test:e2e`, `audit`, or `verify` script.

**Reproduction:** From the repository root:

```powershell
npm.cmd test
```

Observed result: `npm error Missing script: "test"` and exit code 1. The four test files under `tests/` therefore are not part of the documented or CI-executable contract.

**Impact:** Developers and CI can report a successful build without running the security-sensitive unit/integration tests that already exist.

### Q-02 — CI install command is incompatible with the repository lockfile

**Evidence:** `.github/workflows/deploy-pages.yml:24-34` configures Node/npm cache and runs `npm ci`; the repository has `bun.lock` and no `package-lock.json` or npm shrinkwrap. `project-audit-evidence.md:7-10` records the same observation.

**Reproduction:**

```powershell
npm.cmd ci --ignore-scripts --dry-run
```

Observed result: npm `EUSAGE`, requiring an existing `package-lock.json` or compatible shrinkwrap. The workflow cannot reach its build step from a clean checkout.

**Impact:** Pages deployment is a release-blocking false gate; local and CI dependency resolution are not the same process.

### Q-03 — Direct Node test discovery fails before test assertions

**Evidence:** `tests/*.test.ts` use TypeScript imports, while many imports omit the `.ts` extension (for example `tests/expansionSuite.test.ts:19`, `tests/sqliteAndWorkflowsSuite.test.ts:7-18`; source imports similarly omit extensions). `tsconfig.json:24` permits importing TS extensions, but `tsconfig.json:29` excludes `tests` from the project.

**Reproduction:**

```powershell
node --test tests
```

Observed result: all four discovered test files fail at module loading with `ERR_MODULE_NOT_FOUND` for extensionless imports such as `src/core/vaultAutofill`, `src/core/crypto`, `src/server/auth`, and `src/core/sessionDek`; zero tests pass.

This is not evidence that individual assertions are wrong; it proves there is no currently documented executable TypeScript test harness. Choose one supported runner (for example `tsx --test "tests/**/*.test.ts"`) and make all imports/configuration consistent, or compile tests as part of a deliberate Node test build.

### Q-04 — Type safety does not cover the test suites

**Evidence:** `tsconfig.json:27-30` enables `strict: true` but explicitly excludes `tests`. `package.json:12` calls the `tsc --noEmit` command `lint`, not `typecheck`.

**Impact:** Test-only type errors, invalid fixtures, stale API expectations, and bad test imports can evade the only TypeScript check. This is particularly risky because the current direct Node execution already fails at module resolution.

**Required regression:** Add a test-specific tsconfig or include `tests/**/*.ts` in a verified typecheck project, then run `npx tsc -p tsconfig.test.json --noEmit` (or the selected package-manager equivalent) in CI.

### Q-05 — Playwright has no managed application startup or package command

**Evidence:** `playwright.config.ts:9-21` sets `testDir`, base URL, timeout, trace, and one Chromium project, but has no `webServer` block. `package.json` has no E2E script. Existing specs assume an already-running server at `http://127.0.0.1:3000` (`playwright.config.ts:14`).

**Impact:** A clean CI worker cannot run `npx playwright test` deterministically. The runner depends on external process state and does not guarantee that the tested code is a production build.

**Recommended command contract:** Build, start a controlled server with a disposable data directory and test token, wait for `/v1/health`, run Playwright, then collect `playwright-report/` and `test-results/` on failure.

### Q-06 — The existing E2E health assertion encodes an unverified security claim

**Evidence:** `e2e/afno.spec.ts:3-9` expects `/v1/health` to return `zeroKnowledge: true`. The prior audit documents that this is an application assertion, not a proof (`project-audit-evidence.md:13-18`; current audit lines 50-54).

**Impact:** E2E currently rewards a boolean claim instead of checking observable boundaries: no plaintext persistence, route authorization, metadata limitations, or encrypted payload handling. If the API changes the field, the test also fails for the wrong reason.

**Regression:** Assert operational health fields (storage, auth mode, version/build ID) and place zero-knowledge claims in threat-model/contract tests that inspect persisted records and route behavior.

### Q-07 — E2E coverage is narrow and mostly UI happy paths

**Evidence:** `e2e/afno.spec.ts:3-17` covers entry/health and a nonexistent share-link error. `e2e/responsive-and-authenticator.spec.ts:3-107` covers mobile navigation/overflow and `:109-172` covers a desktop vault/authenticator flow. There are no E2E tests for authenticated route matrices, WebSocket behavior, sync replay/conflicts, offline persistence, service-worker lifecycle, backup/restore, or self-host Compose startup.

**Impact:** The highest-risk stateful and deployment paths can regress while the current suite remains green.

### Q-08 — Error boundary is not verified and exposes raw exception messages

**Evidence:** `src/components/ErrorBoundary.tsx:17-22` stores `error.message`; `:31-45` renders that message directly and only resets local boundary state. App-level usage is present in `src/App.tsx:938-1225`, but no unit/E2E test deliberately throws a module error, checks recovery, or checks sensitive-message redaction.

**Impact:** A thrown error can expose implementation details, identifiers, or backend text to users. Resetting the boundary does not reload corrupted state or repair a failed module dependency.

**Regression:** Mount a crashing child; assert a stable user-safe code/message, no token/path/secret leakage, focus moves to the recovery action, and clicking recovery either remounts successfully or presents a deterministic reset path. Add a test for an error thrown during asynchronous event handling, because React error boundaries do not catch every async error.

### Q-09 — Offline/PWA behavior has configuration but no behavioral verification

**Evidence:** `vite.config.ts:17-97` configures `vite-plugin-pwa`, `registerType: 'autoUpdate'`, precaching, and font runtime caches. `src/main.tsx:1-5` only mounts React; there is no explicit service-worker registration in the application entry point. `src/hooks/usePWAInstall.ts:13-50` handles install prompts but has no tests. `src/components/OfflineIndicator.tsx:5-19` only reports offline state. Search found no service-worker/update/offline E2E coverage.

**Impact:** A production build may generate a worker, but the repository does not verify registration, scope/base-path correctness on Pages, update activation, stale cache recovery, share-target behavior, or offline read/write semantics. `autoUpdate` can also change the active bundle while local state is being used; this needs an explicit reload/compatibility test.

**Regression:** Serve `dist` from both `/` and a repository subpath; assert manifest, worker scope, installability, cached shell, offline navigation, online transition, update notification/reload, and old/new cache cleanup. In a browser context, block network and verify local create/edit/read, failed sync queueing, retry after reconnect, and no data loss after worker update.

### Q-10 — Accessibility verification is manual/implicit, not automated

**Evidence:** The E2E suite checks roles and labels and exercises Escape (`e2e/responsive-and-authenticator.spec.ts:58-64`), but there is no axe-style scan, keyboard traversal test, focus-return assertion, reduced-motion check, contrast check, or screen-reader-name contract. Components do include useful ARIA attributes (for example `WorkspaceShell.tsx:604-633`, `OfflineIndicator.tsx:11-17`), but presence is not conformance.

**Impact:** Modal focus traps, hidden drawer content, keyboard-only navigation, live-region behavior, contrast, and mobile touch target regressions can pass current E2E.

**Regression:** Add `@axe-core/playwright` scans for entry, workspace, each modal/drawer, Docs editor, Drive, Photos, Vault, Settings, and error fallback. Add tests for Tab order, Escape, focus restoration to the invoking control, `aria-modal` isolation, visible focus, reduced-motion media preference, and accessible names for icon-only controls. Fail on serious/critical axe violations with a documented exception list.

### Q-11 — Test isolation and determinism are not enforced

**Evidence:** Unit suites mutate module-level vault state (`tests/workspaceCore.test.ts:202-230`, `tests/namespaceAndPhotosSuite.test.ts:74-110`) and use wall-clock values (`tests/expansionSuite.test.ts:123-155`, `namespaceAndPhotosSuite.test.ts:234-283`). Playwright tests use the default browser context and no storage reset/fixture (`playwright.config.ts:9-21`).

**Impact:** Parallel execution or future tests can inherit state, and date/time behavior can vary by timezone/daylight-saving boundary. `fullyParallel: true` is configured even though no isolation contract is declared.

**Regression:** Use per-test contexts and disposable data directories, reset IndexedDB/localStorage/service workers, freeze time/timezone in calendar/password/photo tests, and run the suite twice with `--fully-parallel` plus a randomized order if supported.

## High-risk design gaps requiring runtime or security review

1. **API authorization matrix is absent.** Build integration tests for every route and entity class: unauthenticated, malformed bearer, expired/revoked token, wrong-vault token, cross-vault read/write, expired share, malformed IDs, oversized body, replayed delta, and expected status/error schema. Review both `server.ts` and `self-host/server.mjs` for parity.
2. **WebSocket security is not covered.** Add tests for first-frame authentication, invalid/late auth, room/vault isolation, revoked device disconnect, malformed frames, oversized frames, replay/duplicate sequence, rate limits, and clean reconnect/backoff. Include two clients and assert no cross-room ciphertext/tag delivery.
3. **Sync conflict/replay semantics need protocol tests.** Exercise concurrent updates, stale `baseSeq`, duplicate delta IDs, out-of-order deltas, reconnect after partial acknowledgement, local queue persistence, and idempotent retry. The existing SQLite test only covers one base-sequence conflict (`tests/sqliteAndWorkflowsSuite.test.ts:84-112`).
4. **Backup/restore is not a release-tested operation.** Existing test checks only that `VACUUM INTO` creates a file (`sqliteAndWorkflowsSuite.test.ts:117-121`). Add a database-plus-blob snapshot manifest, hash verification, restore into a fresh directory, missing/extra blob detection, interrupted backup, WAL checkpoint/reopen, and version migration drill.
5. **Self-host verification is generator-focused rather than deployment-focused.** `sqliteAndWorkflowsSuite.test.ts:169-185` validates generated text, while `self-host/docker-compose.yml:6-24` requires a missing checked-in Dockerfile and a `curl` healthcheck dependency. Add `docker compose config`, clean image build, non-root runtime, healthcheck, auth-required startup, persistent-volume restart, and Caddy-to-WebSocket smoke tests.
6. **Plugin/sanitizer boundary needs adversarial regression tests.** Existing sanitizer tests (`workspaceCore.test.ts:110-127`) cover basic URL/`onerror` cases. Add mixed case, entity encoding, malformed/parser-repaired HTML, SVG/MathML, `srcdoc`, `base`, CSS URLs, event attributes, dangerous protocols in every URL-bearing attribute, and plugin widget rendering in the actual DOM. Review whether plugin declarative HTML can bypass the sanitizer through a different renderer.
7. **Storage failure behavior is unverified.** Inject IndexedDB transaction failures, `QuotaExceededError`, OPFS unavailable/corrupt handles, interrupted writes, and malformed local records. Assert user-visible recovery/export behavior and that failed writes are not silently discarded; comments in `src/core/dexieYjsPersistence.ts:43` and `src/core/driveSync.ts:79-111` indicate quota/transaction errors are intentionally ignored in some paths.
8. **Cryptographic protocol lifecycle remains a security review item.** Existing tests cover round trips and tamper rejection, but not key rotation, revocation, downgrade, replay, recovery-phrase compromise, share-link expiry, metadata leakage, or backup confidentiality. Add property/fuzz tests for malformed ciphertext/JWK/IV/tag lengths and versioned KDF metadata migration.

## Exact proposed verification commands

After selecting Bun or npm and fixing the install path, make these commands the documented contract (shown with npm syntax; translate consistently if Bun is selected):

```powershell
# Clean install and static checks
npm ci
npm run typecheck
npm run lint

# Unit/integration tests; must include every tests/**/*.test.ts file
npm run test -- --test-reporter=spec

# Production build and artifact checks
npm run build
node scripts/verify-dist.mjs

# Start production-like server with disposable data and auth
$env:NODE_ENV = 'test'
$env:AFNO_DATA_DIR = "$PWD\.tmp\e2e-data"
$env:AFNO_SYNC_TOKEN = 'test-only-token'
$env:AFNO_REQUIRE_AUTH = 'true'
# start the documented test server command in a separate process
Invoke-WebRequest http://127.0.0.1:3000/v1/health

# Browser regression, accessibility, and PWA suites
npx playwright test --project=chromium --reporter=line
npx playwright test e2e/accessibility.spec.ts e2e/offline-pwa.spec.ts --trace=retain-on-failure

# Self-host/deployment validation
 docker compose -f self-host/docker-compose.yml config
 docker compose -f self-host/docker-compose.yml build --no-cache
 docker compose -f self-host/docker-compose.yml up -d
 docker compose -f self-host/docker-compose.yml ps
 docker compose -f self-host/docker-compose.yml down -v

# Dependency/security gates
npm audit --omit=dev
```

The final `verify` script should run the non-interactive subset in order and fail on any command failure:

```json
{"verify":"npm run typecheck && npm run test && npm run build && npm run test:e2e && npm run verify:deploy"}
```

Do not add this script until each underlying command is real and deterministic; the key requirement is a single CI-visible release gate, not the exact name.

## Priority order

1. **P0:** Choose one package manager; commit/use its lockfile consistently; add a real test runner and test script; include tests in typecheck; make CI install and execute verification.
2. **P0:** Add Playwright `webServer` or an equivalent CI harness, build/start a production-like server, and collect failure artifacts.
3. **P1:** Add route authorization, WebSocket isolation, sync replay/conflict, and self-host startup/health tests before public release.
4. **P1:** Add offline/PWA lifecycle and storage-failure tests, including base-path deployment and service-worker update recovery.
5. **P1:** Add automated accessibility scans plus keyboard/focus/reduced-motion regression tests.
6. **P1:** Add backup/restore integration tests covering SQLite WAL state and encrypted blob manifests.
7. **P2:** Add sanitizer adversarial/property tests, cryptographic malformed-input/fuzz tests, deterministic clock/timezone fixtures, and test-state isolation.
8. **P2:** Replace raw error-message rendering with safe error codes/redacted diagnostics and test each ErrorBoundary recovery path.

## Items requiring runtime or security review

The following could not be conclusively established from static inspection because dependencies are absent and browser/container execution was not available in this review: whether a production build generates and registers the worker correctly; whether Pages subpath assets and service-worker scope work; actual accessibility tree/contrast/focus behavior; route-level authorization and WebSocket isolation under live clients; SQLite/blob restore correctness; Docker build/start behavior; and whether production exception messages contain secrets. These require a corrected install followed by the commands above and a separate security review of the resulting runtime behavior.

## Review limitations

`node_modules` is absent in the checkout. The review reproduced command/configuration failures but did not install dependencies, modify application source, run a browser, run Docker, or perform penetration testing. The report therefore distinguishes reproducible harness defects from high-risk untested behavior.
