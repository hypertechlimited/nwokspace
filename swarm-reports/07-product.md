# Afno Workspace — Product Quality and Expansion Order Review

**Lane:** Product quality and expansion order  
**Review date:** 28 December 2026  
**Repository:** `C:\Users\user\Downloads\nwokspace`  
**Scope:** Compare the current implementation plan with checked-in product surfaces, tests, manifests, deployment files, and audit evidence. This review does not modify application source files.

## Executive assessment

Afno Workspace has a credible local-first product direction and a substantial set of implemented surfaces: Home, Docs, Drive, Capture, Inbox, Calendar, Contacts, Boards, Sheets, Talk, Photos, Wallet, Vault, Activity, Trash, Settings, and optional Harness/plugins. The implementation plan is explicit about a calm Home landing view, mounted folders, native capture utilities, lifecycle hardening, and a Settings Health Check (`.aistudio/artifacts/brain/v1/default/aistudio_build/221282e0-7432-4f44-8626-710426d82557/implementation_plan.md:1-15`).

The main product risk is not lack of ideas; it is expansion breadth exceeding verified product foundations. The checked-in shell presents 15+ modules and multiple identity/mode concepts before the release contract, offline behavior, accessibility behavior, self-host path, and high-risk sync flows are proven. The correct order remains stabilization first, but the stabilization plan should explicitly include product coherence: a supported-surface matrix, reliable recovery states, permission education, focus management, and a narrower first-run path. Several findings below are confirmed from static inspection; runtime behavior still requires a corrected install and browser/container review.

## Confirmed/reproducible findings

### P-01 — The product surface is broader than the verified user journey

**Evidence:** The shell exposes Mail, Calendar, Docs, Sheets, Boards, Talk, Drive, Photos, Capture, Wallet, Trash, Contacts, Activity, Vault, Settings, and conditional Harness (`src/components/WorkspaceShell.tsx:83-132`). The root app lazy-loads all of these modules (`src/App.tsx:80-131`) and routes Home quick actions into several of them (`src/App.tsx:936-997`). Existing E2E coverage verifies entry/health/share-link, responsive navigation, and authenticator flows, but not the majority of module-level create/edit/recover journeys (`e2e/afno.spec.ts:3-17`; `e2e/responsive-and-authenticator.spec.ts:3-107,109-172`; `project-audit-evidence.md:18`).

**Product impact:** A new user is asked to understand a large information architecture and several privacy/identity concepts before the product has demonstrated a dependable core loop. A green responsive-navigation test can coexist with broken or incomplete module workflows. The expansion plan's Home-first intent is diluted by exposing a broad rail immediately.

**Required outcome:** Define a supported-surface matrix for the next release: core (Home, Docs, Drive, Vault/Lock, Settings), beta (Capture, Contacts, Inbox, Calendar), and experimental/disabled-by-default (Harness, Talk, Wallet, Boards, Sheets, Photos as applicable). Each visible module needs a tested entry, loading, empty, error, offline, and recovery state before being promoted in navigation.

### P-02 — Home contains a navigation path to Harness even when Harness is disabled

**Evidence:** The Home "MCP & Recipes" card always calls `onNavigate('harness')` (`src/modules/home/HomeModule.tsx:545-557`). The shell adds Harness to navigation only when `isHarnessEnabled(prefs.enabledPlugins)` is true (`src/components/WorkspaceShell.tsx:119-132,216-218`). The App renders the Harness module by active-module value (`src/App.tsx:126-128` and the module switch later in the file), but there is no visible guard at the Home card boundary.

**Product impact:** A user can click a Home card whose destination is absent from the navigation and whose availability is conditional. Depending on the current route/render behavior, this can produce an unexpected hidden module, an inaccessible way back, or a misleading "connectors active" affordance. It violates the plan's promise of calm, predictable orientation.

**Required outcome:** Hide or replace the card when Harness is disabled; if shown as an upsell, label it as unavailable and open the plugin marketplace instead. Add an E2E test for both enabled and disabled states and assert that every Home CTA lands on a visible, recoverable destination.

### P-03 — Modal and drawer primitives do not implement focus containment or focus restoration

**Evidence:** `ModalFrame` adds `role="dialog"`, `aria-modal`, Escape handling, and click-away close, but does not move focus into the dialog, trap Tab/Shift+Tab, restore focus to the invoking control, or inert the background (`src/components/ui/primitives.tsx:360-405`). `AdaptiveInspector` has the same pattern for its mobile dialog (`src/components/ui/primitives.tsx:469-527`). The mobile navigation drawer also declares a dialog but only closes on Escape/backdrop (`src/components/WorkspaceShell.tsx:596-615,194-200`).

**Product impact:** Keyboard and screen-reader users can tab behind an open modal/drawer, lose their place after close, or interact with background controls despite `aria-modal="true"`. This is especially risky for vault creation, recovery phrase/PIN flows, plugin management, share links, conflict review, and capture permission prompts.

**Required outcome:** Add a shared dialog/drawer controller with initial-focus selection, focus trap, return-focus, background inerting, and nested-dialog handling. Test all modal families at desktop and mobile widths, including Escape and focus restoration. Do not treat the presence of `role="dialog"` as sufficient accessibility conformance.

### P-04 — Segmented controls expose visual state without a selected/pressed contract

**Evidence:** `SegmentedControl` renders a labelled `role="group"` containing ordinary buttons and a `data-active` attribute, but does not expose `aria-pressed`, `aria-selected` with a tablist, or a roving keyboard model (`src/components/ui/primitives.tsx:219-255`). It is used for workspace mode, activity filters, camera mode, and Capture tabs (`src/components/WorkspaceShell.tsx:275-289,659-669`; `src/modules/home/HomeModule.tsx:808-833`; `src/modules/capture/CaptureModule.tsx:831-840,852-862`).

**Product impact:** Assistive technology may not announce which option is active or that a click changed a mode/tab. The same primitive represents both filters and page-like tabs, so semantics are ambiguous. This creates a cross-product accessibility defect, not an isolated component issue.

**Required outcome:** Split the primitive into a button-toggle group and a true tablist/tab/tabpanel pattern, or provide an explicit semantic mode. Add keyboard arrow/Home/End behavior where appropriate, selected/pressed state, and tests for announcements and focus visibility.

### P-05 — Error/recovery UI can expose raw implementation messages and does not consistently announce failure

**Evidence:** Home renders `loadError` directly (`src/modules/home/HomeModule.tsx:446-460`), while its loader sets the value from `err.message` (`src/modules/home/HomeModule.tsx:171-175`). Capture similarly presents exception messages for camera and microphone permission failures (`src/modules/capture/CaptureModule.tsx:182-190,478-485`). The existing quality report confirms the same general risk in `ErrorBoundary` (`swarm-reports/03-quality.md:88-94`). Home's error banner has no `role="alert"` or live-region semantics (`src/modules/home/HomeModule.tsx:447-460`).

**Product impact:** Users may see browser/DOM/storage details, paths, or backend text that is not actionable and may be sensitive. Screen-reader users may not hear that the current workspace failed to load. A retry button without a stable error category leaves users unable to choose between retry, permission repair, export, or support.

**Required outcome:** Map failures to stable, user-safe error codes and contextual recovery actions: retry, re-authorize, free storage, export/recover, or contact operator. Add `role="alert"`/status semantics where appropriate, preserve diagnostic details only behind an explicit developer/Health Check view, and test redaction and focus movement.

### P-06 — Native Capture implementation is permission-aware but not yet product-complete as a cross-browser contract

**Evidence:** The plan promises clean fallbacks for camera, microphone, GPS, clipboard, notifications, and wake lock (`implementation_plan.md:15,47-53`). Capture checks feature presence and stops resources on tab changes/unmount (`src/modules/capture/CaptureModule.tsx:124-149,773-793`), but the checked-in UI primarily displays capability/error text and does not establish a uniform permission-state model or a consistent fallback action. For example, camera/mic errors surface raw messages (`:182-190,478-485`), while clipboard failure asks the user to paste manually (`:679-701`).

**Product impact:** Permission denial, insecure context, embedded preview restrictions, device busy states, and browser-specific recording formats are materially different user situations. Without a shared capability/permission model, users cannot tell whether to re-authorize, switch browser, use a picker, or continue manually. Captured video/audio format support and persistence also need product-level compatibility guarantees, not only API checks.

**Required outcome:** Implement a capability matrix with states such as supported, permission-needed, denied, blocked-by-context, unavailable, and active. Give each state a documented next action and a non-hardware fallback. Verify recorded media can be reopened/exported on supported browsers and that failed saves do not lose the capture.

### P-07 — The implementation plan's Health Check is not yet a release contract

**Evidence:** The plan calls for live schema/table counts, storage/quota/persistence, OPFS, Web Crypto, native API support, and maintenance actions (`implementation_plan.md:55-57,153-156`). The current Settings/Health Check surfaces are not covered by the checked-in E2E suite; the audit explicitly records no offline/PWA, backup/restore, self-host startup, or authenticated API matrix coverage (`project-audit-evidence.md:18`; `swarm-reports/03-quality.md:82-86,96-110`).

**Product impact:** A diagnostic panel can create false reassurance if it reports browser capability but not whether the actual workspace can read/write, sync, recover, or restore. Users need a clear distinction between local browser health, server connectivity, data integrity, and security claims.

**Required outcome:** Define Health Check statuses and acceptance criteria before expanding it: pass/warn/fail/unknown, timestamp, scope, remediation, and whether a check is destructive. Include a small synthetic read/write probe for local storage where safe, explicit server/auth status, and links to export/backup/recovery. Do not show a single health score or imply that `zeroKnowledge` proves the product boundary.

## High-risk design gaps requiring runtime or security review

1. **Offline and update behavior may undermine the core local-first promise.** Vite PWA configuration exists, but registration, base-path scope, update activation, offline create/edit/read, queued sync, and recovery after worker update are not verified (`swarm-reports/03-quality.md:96-102`). This must be tested before positioning Home and Capture as dependable offline entry points.
2. **Home data freshness and cross-module consistency are unproven.** Home performs parallel reads across docs, drive nodes, messages, contacts, linked folders, calendar, wallet, vault, and MCP records (`src/modules/home/HomeModule.tsx:112-177`). It loads on mount but no checked-in product test proves that edits made in another module invalidate/refresh Home, that stale recent-item references are handled, or that partial query failures are explained. Runtime testing should cover quota errors, corrupted records, concurrent writes, and returning to Home after a mutation.
3. **Mounted-folder semantics need a user-facing conflict and data-loss review.** The plan promises full read/write operations and re-authorization (`implementation_plan.md:41-45,145-148`), but the audit records no sync-conflict, backup/restore, or self-host runtime coverage (`project-audit-evidence.md:16-18`). Test external edits, rename/delete races, permission revocation, unsupported file types, interrupted writes, duplicate names, disk-full errors, and encrypted-Drive versus disk copy semantics before calling the feature complete.
4. **Identity/vault/mode complexity needs an explicit onboarding model.** Entry, guest preview, multiple vaults, Self/Work modes, lock-on-hidden, recovery phrase, PIN, WebAuthn/PRF, and remote revocation are all present (`src/App.tsx:142-181,317-357,422-477`; `src/components/WorkspaceShell.tsx:739-773`). The current E2E covers one create/unlock path but not guest-to-vault upgrade, switching vaults/modes, interrupted onboarding, recovery, revocation, or accidental data-context switching. Product copy and runtime tests must make the active identity and data scope unmistakable.
5. **The `/v1/health` security assertion is a product-trust risk.** Existing E2E expects `zeroKnowledge: true` (`e2e/afno.spec.ts:3-9`), while the audit says this is an assertion, not proof (`PROJECT_AUDIT_AND_GITHUB_DELIVERY_PLAN.md:50-54`). Replace trust-signalling UI with operational facts and link the threat model/limitations. Require route, WebSocket, metadata, plugin, and persistence review before marketing zero-knowledge as a product property.
6. **Plugin and MCP expansion is ahead of a stable trust UX.** Home advertises MCP connectors (`src/modules/home/HomeModule.tsx:545-557`), and the shell exposes Plugins/Harness conditionally (`src/components/WorkspaceShell.tsx:345-371`). The audit identifies a regex denylist/plugin sanitizer boundary needing adversarial tests (`project-audit-evidence.md:17`; `PROJECT_AUDIT_AND_GITHUB_DELIVERY_PLAN.md:74-78`). Runtime review must establish install consent, capabilities, origin/data scope, revocation, failure isolation, and visible provenance before broadening the marketplace.
7. **Deployment readiness is a prerequisite to product expansion.** The Pages workflow uses `npm ci` despite only `bun.lock`, runs only a build, and the self-host Compose path expects a missing Dockerfile (`.github/workflows/deploy-pages.yml:17-41`; `project-audit-evidence.md:7-12`). A broken install/deploy path means product acceptance cannot be reproduced by operators or testers. Resolve the package manager, CI gates, one backend architecture, and self-host smoke path first.

## Recommended fixes

1. Establish a product release contract before adding modules: supported browsers/contexts, core workflows, offline guarantees, permission behavior, data recovery promise, and explicit non-goals.
2. Narrow the default navigation to verified core surfaces or clearly mark beta/experimental areas; make optional features opt-in and ensure Home cannot route to hidden destinations.
3. Add shared accessible interaction primitives for dialogs, drawers, tabs, toggles, menus, toasts, and error announcements. Include focus trap/restoration, Escape behavior, visible focus, reduced-motion behavior, and touch-target checks.
4. Replace raw error strings with safe, actionable error states and preserve technical diagnostics only in a controlled Health Check view.
5. Turn the implementation plan's Home, Capture, mounted Drive, and Health Check promises into vertical-slice acceptance tests covering happy path, permission denial, offline, quota failure, corruption, stale state, and recovery.
6. Add deterministic browser fixtures: isolated IndexedDB/localStorage/service-worker state, disposable server data, stable timezone/time, and seeded vault data. The existing quality report identifies missing test isolation and managed startup (`swarm-reports/03-quality.md:112-118`).
7. Correct the delivery foundation before feature expansion: choose Bun or npm consistently, add runnable typecheck/test/E2E/verify scripts, make CI execute them, and validate Pages base-path and self-host startup.
8. Make security claims operationally testable: replace the health boolean with version/auth/storage facts, document metadata leakage and browser-compromise boundaries, and require route/WebSocket/plugin/backup review before public release.

## Priority order for expansion

1. **P0 — Reproducible release baseline:** standardize package manager/lockfile; add test and E2E commands with managed startup; run typecheck including tests; make CI a real gate; choose one backend/deployment architecture.
2. **P0 — Core user safety:** implement dialog/drawer focus management, selected-control semantics, error redaction/announcements, and a clear active-vault/mode indicator. Fix the disabled-Harness Home route immediately.
3. **P1 — Core vertical slices:** prove Entry/Lock → Home → Docs/Drive → Lock/Unlock with local persistence, empty/loading/error/offline/quota recovery, Home refresh after mutations, and export/recovery behavior.
4. **P1 — Data recovery and sync:** test encrypted Drive/blob backup and restore, mounted-folder conflicts, sync replay/conflicts, WebSocket room isolation, device revocation, and cross-vault authorization before increasing collaboration surface.
5. **P1 — PWA/offline contract:** verify service-worker registration, Pages subpath scope, update UX, offline read/write, queued retry, and data safety across bundle updates.
6. **P1 — Native Capture and permissions:** ship camera/voice/location/utilities only with the capability matrix, non-hardware fallbacks, safe error copy, media-format compatibility, interrupted-save recovery, and cleanup tests.
7. **P2 — Secondary modules:** promote Inbox, Calendar, Contacts, Photos, Wallet, Boards, Sheets, and Talk one at a time, each with a complete vertical slice and accessibility/runtime evidence.
8. **P2 — Plugins/MCP/Harness:** after sanitizer, consent, capability, isolation, revocation, and marketplace trust UX are reviewed, enable the ecosystem behind an explicit opt-in.

## Items requiring runtime or security review

Static inspection cannot conclusively establish actual focus behavior, screen-reader announcements, color contrast, reduced-motion behavior, service-worker scope/update behavior, Home freshness under concurrent changes, mounted-folder data-loss semantics, native permission prompts, media compatibility, route authorization, WebSocket isolation, plugin DOM isolation, backup/restore correctness, or self-host startup. These require a corrected dependency install followed by browser, API, storage, and container tests. No application source files were edited for this review.

## Evidence index

- Implementation plan: `.aistudio/artifacts/brain/v1/default/aistudio_build/221282e0-7432-4f44-8626-710426d82557/implementation_plan.md`
- Existing audit: `PROJECT_AUDIT_AND_GITHUB_DELIVERY_PLAN.md`
- Evidence ledger: `project-audit-evidence.md`
- Existing quality review: `swarm-reports/03-quality.md`
- Product shell: `src/components/WorkspaceShell.tsx`
- Root orchestration: `src/App.tsx`
- Home: `src/modules/home/HomeModule.tsx`
- Capture: `src/modules/capture/CaptureModule.tsx`
- Shared primitives: `src/components/ui/primitives.tsx`
- E2E: `e2e/afno.spec.ts`, `e2e/responsive-and-authenticator.spec.ts`
- Delivery workflow: `.github/workflows/deploy-pages.yml`
