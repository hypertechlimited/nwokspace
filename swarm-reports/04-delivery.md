# Afno Workspace — CI/CD and GitHub Delivery Hardening Review

**Lane:** CI/CD and GitHub delivery  
**Review date:** 28 December 2026  
**Repository:** `C:\Users\user\Downloads\nwokspace`  
**Scope:** package-manager consistency, lockfiles, GitHub Actions permissions and pinning, Pages deployment, release provenance, branch protections, secret hygiene, and pull-request gates.  
**Change policy:** no application source files were modified; this report is the only artifact written by this lane.

## Executive assessment

The repository is not presently releasable through its checked-in GitHub delivery path. The primary blocker is reproducible: the only workflow invokes `npm ci`, while the repository contains `bun.lock` and no npm lockfile. A clean npm install therefore fails before the Pages build. The workflow also deploys from a build-only job, uses floating major-version action tags, grants Pages/OIDC write permissions at workflow scope, and has no pull-request verification workflow or dependency-review gate.

The repository has useful local intent—`.env*` is ignored, the self-host setup script generates high-entropy secrets, and Pages deployment is serialized with concurrency—but these controls do not establish a hardened release process. There is no checked-in CODEOWNERS policy for workflow ownership, no Dependabot/Renovate configuration, no release/attestation workflow, no documented required-check contract, and no evidence in this checkout of branch protection or GitHub environment rules. Branch protection, repository settings, secrets, and actual GitHub Actions history require runtime/security review in GitHub; they are not inferable from local files.

## Severity summary

| ID | Severity | Status | Finding |
|---|---|---|---|
| D-01 | P0 | Confirmed/reproducible | Pages CI uses npm with a Bun-only lockfile and cannot clean-install |
| D-02 | P0 | Confirmed/reproducible | Pages deployment has no pre-deployment verification gates |
| D-03 | P1 | Confirmed | Third-party Actions are pinned only to floating major tags |
| D-04 | P1 | Confirmed | `GITHUB_TOKEN` write permissions are broader than the build job needs |
| D-05 | P1 | Confirmed | No PR workflow, dependency review, test gate, or required-check contract is present |
| D-06 | P1 | Confirmed/high risk | Self-host deployment is not reproducible from checkout; required Dockerfile is absent |
| D-07 | P1 | Confirmed/high risk | Two contradictory deployment stacks and two backend package contexts create release ambiguity |
| D-08 | P1 | Confirmed/high risk | Release provenance and artifact attestation are absent |
| D-09 | P1 | Confirmed/high risk | Secret hygiene is incomplete for generated/runtime artifacts and workflow review |
| D-10 | P1 | Unverifiable locally / runtime review | Branch protection, environment approvals, secret scanning, and Pages settings are not evidenced |

## Confirmed and reproducible findings

### D-01 — Clean Pages install is broken (P0)

**Evidence:** `.github/workflows/deploy-pages.yml:24-31` configures Node/npm caching and runs `npm ci`. The repository root has `bun.lock` (`bun.lock:1-4`) and no `package-lock.json`, `npm-shrinkwrap.json`, `pnpm-lock.yaml`, or `yarn.lock`. Root `package.json:6-12` contains npm-compatible scripts but does not establish npm as the package-manager contract.

**Reproduction:** The existing audit records `npm.cmd ci --ignore-scripts`/dry-run exiting with npm `EUSAGE`, because `npm ci` requires an npm lockfile. This failure occurs before `npm run build`.

**Impact:** The production Pages workflow cannot deploy from a clean checkout. Local and CI dependency trees are not guaranteed to be the same, and a successful local Bun install would not validate the actual workflow.

**Required fix:** Choose one package manager. The lowest-change option is Bun: use a pinned Bun version, `bun install --frozen-lockfile`, Bun cache/setup, and explicitly document the version. The alternative is to generate and commit `package-lock.json`, remove or deliberately deprecate `bun.lock`, and keep npm commands everywhere. Do not retain a Bun lockfile while treating npm as authoritative.

### D-02 — Pages can deploy a build without product verification (P0/P1)

**Evidence:** The only workflow (`.github/workflows/deploy-pages.yml:17-53`) checks out code, installs dependencies, runs `npm run build`, uploads `dist`, and deploys Pages. It does not run the repository’s test files, typecheck under a named `typecheck` contract, E2E tests, dependency review, `npm audit`/equivalent, artifact validation, or Compose validation. Root `package.json:6-12` has no `test`, `typecheck`, `test:e2e`, `audit`, `verify`, or deployment-validation script. The quality review also records that direct test discovery fails before assertions and that Playwright has no managed server startup.

**Impact:** A Pages deployment can be marked successful while tests are not runnable, server/API behavior is unverified, or an invalid artifact is published. Build success is not a release gate for this application’s security-sensitive sync and self-hosting surfaces.

**Required fix:** Add a pull-request verification workflow and make Pages deployment depend on a successful verification job. The gate should install from the selected lockfile, typecheck application and tests, execute all unit/integration tests with a supported runner, build, validate `dist`, start a controlled test server, run Playwright, and retain failure artifacts. Add a separate self-host job for `docker compose config` and clean-image validation after the missing Dockerfile is resolved.

### D-03 — Actions are not pinned to immutable revisions (P1)

**Evidence:** `.github/workflows/deploy-pages.yml:21-25`, `:38-40`, and `:50-52` use `actions/checkout@v4`, `actions/setup-node@v4`, `actions/upload-pages-artifact@v3`, and `actions/deploy-pages@v4`. These are floating major tags, not full commit SHAs.

**Impact:** A tag move or compromised upstream release can change the code executed with repository write and OIDC permissions without a source change in this repository. This weakens release reproducibility and supply-chain review.

**Required fix:** Pin every third-party action to a reviewed full commit SHA and record the human-readable version in a comment. Renovate/Dependabot may be used to propose SHA updates, but updates must be reviewed. Add CODEOWNERS coverage for `.github/workflows/` and action pin changes.

### D-04 — Workflow permissions are broader than necessary (P1)

**Evidence:** `.github/workflows/deploy-pages.yml:8-11` grants `contents: read`, `pages: write`, and `id-token: write` at workflow scope. The build job (`:18-41`) only checks out source, installs dependencies, builds, and uploads an artifact; it does not need Pages write or OIDC token permissions. The deploy job needs the Pages deployment permissions.

**Impact:** Any compromise in the dependency-install/build/upload phase receives the same write-capable token and OIDC capability as deployment. The workflow does not follow least privilege at job granularity.

**Required fix:** Set workflow-level `permissions: { contents: read }` (or `permissions: {}` plus explicit read permission where needed). Grant `pages: write` and `id-token: write` only on the deploy job. Keep deployment in the protected `github-pages` environment and require environment approval if organizational policy requires it. Review whether Pages artifact upload needs any additional permission in the selected GitHub Pages configuration.

### D-05 — No pull-request gates or dependency review are checked in (P1)

**Evidence:** Repository inventory found only `.github/workflows/deploy-pages.yml`; no PR validation workflow, `.github/CODEOWNERS`, `CODEOWNERS`, `.github/dependabot.yml`, `.github/renovate.json`, PR template, or issue workflow was present. The Pages workflow triggers on `push` to `main` and `workflow_dispatch` (`:3-6`), not on `pull_request`.

**Impact:** Changes can reach the default branch without a checked-in CI contract covering tests, dependency changes, workflow changes, or deployment configuration. Dependency vulnerabilities and license-policy violations are not automatically reviewed. A build on `main` is too late to function as a merge gate.

**Required fix:** Add a PR workflow that runs on `pull_request` and `merge_group` if merge queue is used. Add dependency review on PRs with explicit severity/license policy, plus lockfile consistency checks. Define required checks in repository settings and require them before merge. Add CODEOWNERS entries for workflow files, deployment manifests, security-sensitive server code, and lockfiles.

### D-06 — Self-host Compose cannot build from the checked-out repository (P1)

**Evidence:** `self-host/docker-compose.yml:6-8` uses `build: .`, with the Compose file located under `self-host/`. Inventory found no `self-host/Dockerfile` and no root `Dockerfile`. `self-host/setup.sh:51-52` immediately runs `docker compose up -d --build`; `self-host/README.md:14-18` states that setup builds and starts a non-root Node 22 image. The existing audit notes that a Dockerfile is only generated as a string by application code, not checked in as the build input.

**Impact:** A clean checkout cannot reproduce the documented self-host image build. The setup script’s success path is therefore unverified and deployment depends on a runtime generator or unstated external file.

**Required fix:** Check in a reviewed Dockerfile at the Compose build context, or declare an explicit `context`/`dockerfile` path to a maintained build input. Validate with `docker compose -f self-host/docker-compose.yml config` and a clean `docker compose build --no-cache` in CI. Pin the Node base image by digest for production and verify non-root startup, healthcheck behavior, writable paths, and WebSocket proxying.

### D-07 — Deployment architecture is contradictory and package contexts drift (P1)

**Evidence:** The current self-host stack is Express + SQLite + Caddy (`self-host/docker-compose.yml:1-4`, `:6-24`), while `docker/docker-compose.yml:1-2`, `:20-29` defines a separate PocketBase stack and uses floating `ghcr.io/muchobien/pocketbase:latest` and `coturn/coturn:latest` (`:21`, `:28`). `self-host/package.json:1-15` is a separate backend package with versions that differ from the root package (`package.json:33`, `:35`, `:47` versus `self-host/package.json:11-14`). Neither package context has its own lockfile.

**Impact:** Operators and release automation cannot tell which stack is supported. A stale stack may be deployed with vulnerable/mutable images, while the tested root server and self-host standalone server can drift in routes, versions, and security behavior. Separate unpinned package contexts also undermine reproducibility.

**Required fix:** Select one supported architecture, archive/remove the obsolete PocketBase stack with a migration note, and state the authoritative backend/build context. If `self-host/` remains independently installable, give it a lockfile and CI contract; otherwise share the root dependency graph or build a single authoritative image. Replace floating container tags with reviewed immutable digests.

### D-08 — Release provenance and attestations are absent (P1)

**Evidence:** The only workflow builds and deploys `dist`; there is no release workflow, tag trigger, artifact digest recording, SBOM generation, signed release metadata, or SLSA/in-toto attestation in the repository. `.github/workflows/deploy-pages.yml:33-41` uploads only the Pages artifact, with no provenance step.

**Impact:** Consumers and operators cannot cryptographically associate a deployed bundle or self-host image with a source commit, dependency lockfile, builder identity, or reviewed workflow. Rollback and incident investigation are consequently weaker.

**Required fix:** Add a release workflow triggered by protected tags or an approved release action. Record source commit, lockfile hash, build metadata, artifact digest, and container image digests. Generate an SBOM and sign/attest build outputs using GitHub artifact attestations or an equivalent approved provenance system. Make Pages deployment consume the verified artifact produced by the same commit rather than rebuilding in an unrelated path.

### D-09 — Secret hygiene has useful basics but lacks delivery controls (P1)

**Evidence:** `.gitignore:1-9` ignores `node_modules`, build output, logs, and `.env*` while allowing `.env.example`. Root `.env.example:11-16` documents an empty sync token and `AFNO_REQUIRE_AUTH="false"`, explicitly allowing an unsafe local/default posture if copied into a public deployment. Self-host `.env.example:4-15` correctly marks auth required but leaves secrets blank. `self-host/setup.sh:30-46` generates random secrets and sets mode 600, but line 46 prints the bootstrap `AFNO_SYNC_TOKEN` to terminal output. No secret-scanning workflow, push protection configuration, pre-commit secret scan, or workflow log redaction policy is checked in.

**Impact:** `.gitignore` is not a secret scanner and does not protect against force-added files, history leaks, copied secrets, or logs. Printing a bearer token is operationally risky if setup output is captured, shared, or retained. The root example can normalize fail-open production configuration.

**Required fix:** Add GitHub secret scanning/push protection where available and a PR secret scan (for example, an approved scanner with baseline handling). Review `.gitignore` for SQLite/WAL/blob/backup and Playwright artifact exclusions, then verify with a clean-tree check. Stop printing the token by default; display only a secure retrieval instruction or require an explicit opt-in. Make production auth fail closed in the application and mark root example values as development-only, with a separate production template.

### D-10 — Branch protections and GitHub settings are not evidenced (P1, runtime review)

**Evidence:** Git is unavailable in this review environment (`GIT_UNAVAILABLE`), so branch, remote, commit, and history state could not be verified. Local files contain no branch-protection policy, CODEOWNERS, release policy, or required-check declaration. Pages environment use is visible in the workflow (`:46-48`), but environment reviewers, deployment branch restrictions, and repository Pages source settings are external GitHub configuration.

**Impact:** It is unknown whether direct pushes to `main`, force pushes, deletion, administrator bypass, merge without checks, or unreviewed workflow changes are currently possible. It is also unknown whether Pages deploys only from the intended protected branch/environment.

**Required fix:** In GitHub, require pull requests, required status checks, conversation resolution, linear history or merge queue as appropriate, signed commits if policy requires them, and restrict force-push/delete. Require at least one CODEOWNER review for workflow/deployment/security-sensitive changes. Restrict the `github-pages` environment to the protected deployment branch and require reviewers for production releases where appropriate. Capture and review the repository settings as part of release readiness.

## High-risk design gaps requiring runtime or security review

1. **Action and dependency supply chain:** After SHA pinning, review transitive install scripts, Bun/npm provenance, lockfile changes, and whether `better-sqlite3`/native dependencies are built consistently on the runner. Run dependency review and vulnerability scanning against both root and self-host dependency contexts.
2. **Pages base path and artifact correctness:** The workflow sets `VITE_BASE_PATH` to `/${{ github.event.repository.name }}/` (`:33-36`) only during `push`/manual deployment. Validate repository-name casing, custom-domain behavior, SPA fallback, service-worker scope, manifest URLs, and whether the Pages artifact contains only intended static files. Add an artifact inspection step.
3. **Untrusted pull-request execution:** If PR workflows are added, do not expose repository secrets or write-capable tokens to forked PRs. Avoid checking out untrusted code in a privileged deployment job. Keep Pages deployment on protected branch pushes after verification.
4. **Release environment and rollback:** Confirm that the `github-pages` environment has branch restrictions, reviewers, and no unnecessary secrets. Define rollback to a previous artifact/commit and record deployed commit and artifact digest. Test failed deployment and concurrency behavior; `cancel-in-progress: false` (`:13-15`) avoids cancellation but may queue stale deployments.
5. **Container/runtime security:** Validate image digest pinning, non-root UID, read-only root filesystem where compatible, dropped capabilities, resource limits, writable volume boundaries, Caddy configuration, TLS, and host-network Coturn exposure. `docker/docker-compose.yml:21` and `:28` currently use mutable `latest` tags.
6. **Secret and data artifact review:** Inspect GitHub Actions logs, caches, artifacts, test traces, and Pages output for tokens, local database files, encrypted blobs, `.env` content, and user data. Confirm cache keys cannot be poisoned across trust boundaries and that failure artifacts are access-controlled.
7. **Backend parity and deployment contract:** Run route/auth/WebSocket contract tests against both `server.ts` and `self-host/server.mjs`, or remove the duplicate implementation. A green front-end Pages build does not validate the backend shipped to self-host operators.

## Recommended CI/CD target shape

1. **`verify.yml` on pull requests and merge queue:** read-only token; pinned actions; selected package-manager setup; frozen lockfile install; typecheck including tests; unit/integration tests; production build; `dist`/base-path checks; dependency review; secret scan; and failure artifact upload.
2. **`e2e.yml` as a required check:** build and start an isolated server with disposable data and test-only auth; wait for health; run Playwright with managed `webServer`; collect reports only on failure; never expose production secrets.
3. **`self-host.yml` as a required deployment check:** validate Compose, build the pinned image, run as non-root, check health and auth, exercise persistence/restart, and verify Caddy/WebSocket routing. Run only after a real Dockerfile is checked in.
4. **`deploy-pages.yml`:** deploy only from protected `main` or a protected release tag after `verify` succeeds; narrow permissions by job; use immutable action SHAs; upload one verified artifact; deploy through the protected Pages environment.
5. **`release.yml`:** tag-triggered, human-reviewed release; generate SBOM and provenance/attestation; publish checksums and metadata; record commit/lockfile/image/artifact digests; and provide rollback instructions.

## Priority order

1. **P0 — Make installation deterministic:** select Bun or npm, align lockfile and CI, and prove a clean install.
2. **P0 — Add a real verification gate:** create PR CI for typecheck, tests, build, artifact checks, and dependency/secret scanning; do not let Pages run as a build-only release path.
3. **P1 — Fix workflow privilege and supply chain:** pin action SHAs, narrow job permissions, protect workflow files with CODEOWNERS, and protect fork PRs from secrets.
4. **P1 — Make self-host reproducible:** check in the Dockerfile, choose one backend/deployment architecture, pin image digests, and run Compose smoke tests.
5. **P1 — Establish GitHub governance:** configure required checks, branch protections, Pages environment restrictions/approvals, dependency update ownership, and review rules.
6. **P1 — Add release provenance:** produce SBOMs, artifact/image digests, and attestations tied to protected commits/tags.
7. **P1 — Close secret/data hygiene gaps:** stop printing bootstrap tokens, add secret scanning/push protection, exclude data/WAL/blob/backup and test artifacts, and audit Actions logs/caches/artifacts.
8. **P2 — Expand runtime review:** validate Pages routing/PWA behavior, container hardening, rollback, backend parity, and production deployment observability.

## Verification limitations

This lane could inspect the checked-out files and reproduce the recorded npm lockfile mismatch, but it could not query GitHub repository settings or Actions history. Git was unavailable locally, so current branch, remote, commit provenance, and existing protection state were not verifiable. Docker, a full dependency install, the Pages runner, and live GitHub deployment were not executed in this review. Findings labeled runtime review therefore require confirmation in the target GitHub repository and a clean CI environment.

## Evidence reviewed

- `.github/workflows/deploy-pages.yml:1-53`
- `package.json:1-63`
- `bun.lock:1-20`
- `.gitignore:1-9`
- `.env.example:1-23`
- `self-host/docker-compose.yml:1-66`
- `self-host/package.json:1-16`
- `self-host/.env.example:1-20`
- `self-host/setup.sh:1-70`
- `docker/docker-compose.yml:1-45`
- `self-host/README.md:1-68`
- `project-audit-evidence.md:1-45`
- `PROJECT_AUDIT_AND_GITHUB_DELIVERY_PLAN.md:32-40, 150-201, 220-223`
- `swarm-reports/03-quality.md:8-18, 30-72, 120-177`
