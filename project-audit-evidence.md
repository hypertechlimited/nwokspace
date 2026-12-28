# Project audit evidence ledger

This file records verified observations for the project review. It is working material for the final audit report.

## Repository observations

- Top level includes `src/`, `server.ts`, `tests/`, `e2e/`, `docker/`, `self-host/`, `.github/workflows/deploy-pages.yml`, `package.json`, `bun.lock`, and no `package-lock.json`.
- `package.json` defines `dev`, `start`, `build`, `preview`, `clean`, and `lint`; it does not define a test script, audit script, typecheck alias, or security scan script.
- `.github/workflows/deploy-pages.yml` runs `npm ci`, but the repository has `bun.lock` and no npm lockfile.
- `.github/workflows/deploy-pages.yml` uses floating major tags (`actions/checkout@v4`, `actions/setup-node@v4`, `actions/upload-pages-artifact@v3`, `actions/deploy-pages@v4`) and only runs a production build; it does not run typecheck, unit tests, E2E tests, dependency review, or audit.
- `self-host/docker-compose.yml` uses `build: .` from the `self-host/` directory, but the inspected repository has no `self-host/Dockerfile`.
- `docker/docker-compose.yml` is a stale-looking PocketBase stack while the current source, self-host files, and tests target Express + SQLite. It uses floating `latest` image tags for PocketBase and Coturn.
- The main server binds `0.0.0.0`, sets `trust proxy` to `1`, and warns rather than exits when production auth is not configured (`server.ts`, lines 76-79).
- The health endpoint reports `zeroKnowledge: true` (`server.ts`, lines 124-138). This is a product/security assertion, not a proof mechanism.
- The server applies `X-Content-Type-Options`, `Referrer-Policy: no-referrer`, `Cross-Origin-Resource-Policy`, and `Permissions-Policy`, but omits `X-Frame-Options` intentionally for AI Studio preview compatibility (`server.ts`, lines 86-92). Self-host Caddy supplies `frame-ancestors 'none'` but its policy is API-oriented and does not serve the app shell.
- SQLite is configured for WAL and `synchronous = NORMAL` (`src/server/sqliteStore.ts`, lines 113-117). The self-host README documents `VACUUM INTO` as a hot backup but does not document blob backup atomicity, restore tests, retention, encryption-at-rest for server files, or off-host backup storage.
- `src/core/pluginSdk.ts` validates declarative plugin HTML with a regex denylist and later renders plugin widgets through a separate component; this needs a focused adversarial test set and a DOM sanitizer boundary review.
- E2E coverage includes entry/health/share-link, mobile layout/navigation, and a desktop authenticator flow. It does not cover authenticated API contract matrices, WebSocket auth/room isolation/rate limits, sync conflict and replay cases over HTTP, backup/restore, PWA offline/update behavior, or self-host container startup.

## External sources collected

- OWASP ASVS 5.0.0: https://asvs.owasp.org/
  - ASVS is a framework for designing, developing, and testing modern web applications and web services. It provides testable requirements and versioned identifiers.
- OWASP HTTP Headers Cheat Sheet: https://cheatsheetseries.owasp.org/cheatsheets/HTTP_Headers_Cheat_Sheet.html
  - Recommends explicit security headers, `X-Content-Type-Options: nosniff`, explicit Referrer-Policy, HSTS where appropriate, and CSP with `frame-ancestors` for framing protection.
- OWASP CSP Cheat Sheet: https://cheatsheetseries.owasp.org/cheatsheets/Content_Security_Policy_Cheat_Sheet.html
  - CSP should be an additional layer, not the only XSS defense. Header delivery is preferred. Report-Only can precede enforcement. Strict nonce/hash policies are preferred over broad allowlists.
- GitHub Secure Use Reference: https://docs.github.com/en/actions/reference/security/secure-use
  - Use least-privilege `GITHUB_TOKEN` permissions, audit third-party actions, and pin actions to full commit SHAs when a workflow lockfile is unavailable. CODEOWNERS can protect workflow changes.
- GitHub Dependency Review: https://docs.github.com/en/code-security/how-tos/secure-your-supply-chain/manage-your-dependency-security/configure-dependency-review-action
  - Dependency Review can block pull requests that introduce vulnerable dependencies or disallowed licenses.
- SQLite WAL: https://www.sqlite.org/wal.html
  - WAL has a separate `-wal` file that is part of persistent state; separating it from the database can lose committed transactions or corrupt the copy. `synchronous=NORMAL` trades some post-power-loss durability for performance.
- SQLite Backup: https://www.sqlite.org/backup.html
  - Online Backup API and `VACUUM INTO` are supported live-backup techniques; restore correctness and operational handling still need to be tested.
- Docker Engine Security: https://docs.docker.com/engine/security/
  - Containers should run with reduced capabilities where possible; rootless/user namespaces and host-daemon protections reduce impact.
- SLSA Build Provenance: https://slsa.dev/spec/v1.2/build-provenance
  - Provenance records identify the build inputs, builder, and resulting artifact so consumers can verify where an artifact came from.
- npm package-lock: https://docs.npmjs.com/cli/v11/configuring-npm/package-lock-json
  - npm lockfiles capture the exact dependency tree for reproducible installs and are used by `npm ci`.
- GitHub Pages custom workflows: https://docs.github.com/en/pages/getting-started-with-github-pages/using-custom-workflows-with-github-pages
  - Pages deployments use build and deploy jobs with Pages permissions and uploaded artifacts.
- OWASP Password Storage Cheat Sheet: https://cheatsheetseries.owasp.org/cheatsheets/Password_Storage_Cheat_Sheet.html
  - Password hashing parameters should be selected against current guidance and hardware; Argon2id is preferred where available, with PBKDF2 as a FIPS-oriented alternative.
