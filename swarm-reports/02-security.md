# Afno Workspace — Security and Threat-Model Challenge

**Lane:** Security and threat-model challenge  
**Review date:** 28 December 2026  
**Repository:** `C:\Users\user\Downloads\nwokspace`  
**Scope:** authentication, authorization, WebSocket isolation, SSRF defenses, plugin rendering, CSP/security headers, cryptography boundaries, secrets, and production fail-closed behavior.  
**Method:** static review of source, tests, manifests, deployment files, and the supplied audit reports. No application source files were modified. No live penetration test, clean dependency install, container build, or multi-client runtime test was available.

## Executive summary

The code demonstrates strong security intent: bearer-token checking uses constant-time comparison, SQL is parameterized, blob paths have canonical-path/symlink checks, WebSocket authentication uses a first frame rather than a query-string token, external HTTPS helpers pin DNS results and reject common private ranges, and plugin widgets are placed in a sandboxed iframe after sanitization.

The main risk is that these primitives do not yet form a complete security contract. The most important confirmed findings are:

1. **Production authentication fails open** in both backend implementations. With no environment token, no active API token, and `AFNO_REQUIRE_AUTH` unset/false, the service continues to serve protected routes and unauthenticated WebSocket sessions.
2. **Authorization is token-level rather than resource-level.** A valid bearer token is accepted for caller-selected `vaultId`, device, backup, blob, delta, dropbox, and share identifiers. Token `scope` is stored but never enforced. This is a confirmed missing enforcement boundary; exploitability depends on the intended multi-vault/device trust model.
3. **The integrated `/v1/mcp/proxy` route is not protected by `requireSyncAuth`.** It is a public, server-side outbound proxy that accepts a caller-supplied endpoint and optional upstream bearer token. Private IPs are blocked by the helper, but unauthenticated public proxying still creates abuse, egress, credential-forwarding, and cost risks.
4. **WebSocket isolation is incomplete and differs between backends.** The integrated hub authenticates the connection but does not authorize vault subscriptions or rooms against the token/device. The self-host hub omits the integrated hub's message, room, and per-socket limits.
5. **Security policy differs by deployment.** The integrated server intentionally omits framing protection globally and serves the application shell, while self-host Caddy is API-only and supplies a restrictive API CSP. CI also does not test security behavior.

Claims that require runtime/security review rather than being called confirmed vulnerabilities include DNS rebinding behavior through real resolvers/proxies, forwarded-header/CORS behavior behind the intended proxy topology, exact cross-vault impact of token use, and adversarial browser/parser behavior for plugin HTML.

## Confirmed and reproducible findings

### S-01 — Production auth is fail-open (high severity; confirmed)

**Evidence:**

- `server.ts:49-50` defaults `AFNO_SYNC_TOKEN` to empty and `AFNO_REQUIRE_AUTH` to false.
- `server.ts:67-80` logs a warning in production when no auth is enforced, but does not abort startup.
- `src/server/auth.ts:17-19` defines enforcement as `envSyncToken || requireAuthEnv || activeTokens`; `auth.ts:30-34` bypasses auth when false.
- `self-host/server.mjs:34-35`, `180-208` implements the same permissive behavior.
- `.env.example:11-16` documents an empty token and `AFNO_REQUIRE_AUTH="false"` as the default.
- `src/server/wsHub.ts:86-97` and `self-host/server.mjs:315-320` make WebSocket authentication optional when the same predicate is false.

This is not merely a missing test: a production deployment with omitted secrets is intentionally allowed to start and serve sync, device, backup, blob, and WebSocket paths. The warning is not a control.

**Impact:** a deployment mistake can expose all authenticated API routes and relay channels. Since the application binds to `0.0.0.0` (`server.ts:45-46`; self-host defaults similarly), this is especially unsafe when directly exposed or placed behind a permissive proxy.

**Fix:** in non-development mode, fail startup unless one of the following is explicit and tested: a valid configured auth mechanism, an explicit loopback/local-only mode, or a separately documented unauthenticated development profile. Add startup integration tests for production-without-auth and production-with-auth.

### S-02 — Bearer authentication is not resource authorization (high severity design gap; boundary is confirmed)

**Evidence:**

- `src/server/auth.ts:21-28` verifies only the presented token; it returns no identity, vault, device, or capability context.
- `src/server/sqliteStore.ts:125-134` stores token `scope`, but `verifyApiToken` (`:529-539`) returns only boolean and no caller scope.
- Main route examples accept caller-selected identifiers after bearer auth: devices (`server.ts:796-849`), backups (`:898-932`), blobs (`:934-980`), sync (`:982-1078`), and dropbox (`:851-895`).
- Standalone routes have the same pattern (`self-host/server.mjs:529-682`).
- The existing architecture report correctly notes that tests do not prove cross-vault authorization (`swarm-reports/01-architecture.md:128-135`).

A valid token can therefore make requests for arbitrary syntactically valid vault IDs and device IDs. There is no code-level check that the token belongs to that vault/device, and token scopes are not evaluated. If the intended model is a single operator token trusted for every vault, this may be an intentional administrative contract; if tokens represent devices or tenants, it is a direct cross-vault access-control failure. The missing contract is confirmed even though the intended deployment model needs clarification.

**Fix:** define an authorization matrix and return token metadata from verification. Bind tokens to an explicit principal and allowed vault/device/resource scope, enforce it on every route and WebSocket frame, and add negative HTTP tests for cross-vault reads/writes, revoked devices, token scopes, share mutation, and arbitrary resource IDs.

### S-03 — Integrated MCP relay is unauthenticated (high severity abuse/egress finding; confirmed)

**Evidence:** `server.ts:1142-1190` defines `POST /v1/mcp/proxy` with `probeLimiter` and `jsonMedium`, but unlike `/v1/bridge/probe` at `:1115-1140`, it does **not** include `requireSyncAuth`.

The endpoint accepts a caller-selected HTTPS endpoint (`:1151-1153`), a restricted method name (`:1155-1164`), and an optional caller-supplied bearer token (`:1166-1169`), then sends the request server-side (`:1171-1183`). `resolvePublicHttpsTarget` blocks many private/local destinations, but this remains an unauthenticated outbound proxy to arbitrary public HTTPS services.

**Impact:** anonymous egress/abuse, upstream credential forwarding, resource consumption, and possible disclosure of upstream responses. The process-local 20/minute limiter is not a sufficient authorization or anti-abuse boundary.

**Fix:** require authentication and an explicit capability for MCP proxying; preferably use an allowlist of configured endpoints rather than arbitrary URLs. Never accept arbitrary upstream bearer tokens without a documented trust model, and add destination, redirect, response-size, timeout, audit, and abuse controls. Make the self-host implementation either support the same secured route or explicitly feature-gate it.

### S-04 — Main and self-host WebSocket security controls diverge (medium/high; confirmed)

**Evidence:**

- Integrated `src/server/wsHub.ts:14-18`, `:126-145`, and `:206-239` enforce 80 messages/5 seconds, 16 rooms per socket, 32 peers per room, and duplicate-peer handling.
- Self-host `server.mjs:303-385` has the same 2 MiB payload cap but no message rate limiter, no room/socket limits, no explicit leave/unsubscribe handling, and no duplicate-peer protection.
- Both implementations permit authenticated clients to subscribe to any caller-supplied vault ID (`wsHub.ts:181-194`; self-host `:337-343`) and join any caller-supplied room ID (`wsHub.ts:203-239`; self-host `:345-357`) without token-to-vault/device authorization.

The self-host deployment therefore has a reproducible weaker DoS/resource boundary, while both deployments have an unproven isolation boundary. The first-frame auth mechanism is positive but authenticating a socket does not authorize every room/vault requested by that socket.

**Fix:** share one hub implementation/protocol; enforce per-connection and per-principal quotas in both modes; authorize each vault subscription and room join against the authenticated principal and device status; reject subscriptions for revoked devices; test two-client cross-room/cross-vault isolation and cleanup through Caddy.

### S-05 — Public share retrieval is intentionally unauthenticated, but its threat model is not documented (confirmed behavior; review required)

**Evidence:** `server.ts:1082-1102` and `self-host/server.mjs:709-717` expose `GET /v1/shares/:shareId` without bearer auth and return encrypted share metadata/ciphertext until revoked/expired. Creation and revocation are authenticated.

This is likely intentional for bearer-style share links, and the payload is designed to be encrypted, but the route exposes existence/timing and metadata to anyone holding or guessing an ID. The code does not show a separate cryptographic capability check beyond the identifier.

**Fix:** document the share-link threat model, use high-entropy unguessable IDs, avoid sensitive metadata in the response, add cache-control/no-store assertions, and test enumeration resistance, expiration, revocation propagation, and replay expectations.

### S-06 — Deployment security headers and CSP are inconsistent (medium; confirmed)

**Evidence:**

- Integrated `server.ts:86-109` sets nosniff, referrer, CORP, and Permissions-Policy, but intentionally omits `X-Frame-Options`; API CSP is only set under `/v1/` (`:93-96`). The production app shell is served at `:1203-1208` without a server-delivered CSP in this file.
- `self-host/Caddyfile:4-10` applies HSTS and `default-src 'none'; frame-ancestors 'none'` globally, but it only proxies `/v1/ws` and `/v1/*` and returns 404 for the shell (`:12-24`).
- `index.html` uses a meta CSP with broad `https:` connections, `wasm-unsafe-eval`, inline style allowances, Google Fonts, and localhost Ollama per the supplied audit evidence.

The result is not one tested production policy: the integrated shell, API, and self-host paths have different framing/CSP behavior. `X-Frame-Options` omission may be required for AI Studio preview, but it is unsafe as an unqualified production default.

**Fix:** define explicit preview versus production policies; deliver production CSP as an HTTP header on the shell and API, retain `frame-ancestors 'none'` unless embedding is required, add HSTS only for HTTPS deployments, and test headers on every supported entry point.

### S-07 — CI is not a security gate and workflow actions are not immutable (medium; confirmed)

**Evidence:** `.github/workflows/deploy-pages.yml:8-11` grants pages/id-token permissions at workflow level; `:21-52` uses floating major action tags and runs only `npm ci` plus a production build. It does not run typecheck, unit/integration tests, E2E, dependency review/audit, container checks, or security-header/auth tests. The repository has `bun.lock` but no npm lockfile, so `npm ci` is not reproducible (`project-audit-evidence.md:7-10`).

**Impact:** security regressions and dependency/workflow compromise can reach deployment without required verification.

**Fix:** standardize the package manager and lockfile, use read-only default token permissions with job-local Pages/OIDC grants, pin third-party actions to full SHAs, add dependency review and vulnerability scanning, and make auth/WebSocket/SSRF/header tests required before deployment.

## High-risk design gaps requiring focused review

### Authorization and revocation semantics

The database preserves revoked device status (`sqliteStore.ts:943-985`), but HTTP and WebSocket authorization do not consult device status because bearer verification has no device principal. Determine whether revocation is cryptographic/client-side only or must terminate server access immediately. Test token revocation, device revocation, token rotation, and concurrent connections.

### SSRF defenses are promising but not proven against the full threat model

`src/server/security.ts:150-202` and self-host `server.mjs:265-277` reject HTTPS credentials, common local names, literal private IPs, and any private address returned by DNS, then pin the first resolved address in `:204-349`. They do not follow redirects, which is positive. However, runtime testing is still required for DNS rebinding, multiple A/AAAA answers, IPv4-mapped IPv6 forms, unusual resolver output, proxy behavior, TLS hostname verification, non-default ports, response truncation, and upstream redirects. The main bridge helper honors the URL port through `pinnedHttpsOptionsProbe`, while `pinnedHttpsGetText` hardcodes port 443 (`security.ts:255-260`); this should be made an explicit invariant rather than relying on current callers.

### Plugin rendering is isolated but validator coverage is insufficient

`src/core/pluginSdk.ts:177-206` uses a regex denylist, which is fragile as a validation boundary. However, actual rendering in `src/components/PluginWidgetFrame.tsx:13-42` passes content through `sanitizeHtml`, puts it in an iframe with `sandbox=""` (`:63-69`), and supplies a restrictive `srcdoc` CSP. Therefore no exploitable XSS was confirmed statically. The remaining risk is parser/sanitizer drift and future renderer changes. Add adversarial tests for entity encoding, malformed markup repair, SVG/MathML, URL attributes, CSS, `srcdoc`, `base`, mixed case, and nested namespaces; make one sanitizer/sandbox boundary authoritative.

### Cryptographic protocol boundaries need explicit assertions

`src/core/crypto.ts:98-150` generates non-extractable identity keys; `:304-322` uses HKDF domain separation; envelope encryption uses random IVs and AAD (`:518-531`); tests cover round trips and tampering (`tests/workspaceCore.test.ts:38-108`). These are good primitive-level controls, not proof of the product threat model. Review key lifecycle, recovery phrase compromise, device revocation, forward secrecy expectations, replay/deduplication, metadata leakage, browser-origin compromise, malicious future bundles, downgrade behavior between Ed25519/X25519 and P-256, and whether every caller refuses `signatureVerified === false` (`crypto.ts:559-617`). The signature canonicalization does not include `senderFingerprint` (`:385-420`), so fingerprint/display binding should be specified and tested rather than inferred.

### Secrets and at-rest boundaries

`.env.example:1-4` contains a placeholder Gemini secret, not a live credential; `.gitignore:7-9` ignores `.env*` while retaining `.env.example`. No committed secret was confirmed from the inspected files. Nevertheless, encrypted ciphertext at rest, SQLite WAL files, blob files, and backups are not themselves encrypted by the server (`sqliteStore.ts:113-117`; self-host `server.mjs:50-54`). Operators need explicit filesystem encryption, permissions, off-host backup, retention, and restore guidance. `synchronous=NORMAL` is a durability trade-off, not a cryptographic issue, but it matters for recovery guarantees.

## Items requiring runtime or security review (do not treat as confirmed vulnerabilities)

1. Start both backends with production settings and no auth; verify exact route and WebSocket exposure, then verify fail-closed behavior after remediation.
2. Run a two-principal authorization matrix across all vault/device/blob/backup/dropbox/delta/share routes, including tokens with different stored scopes and revoked devices.
3. Connect multiple authenticated WebSocket clients through the intended reverse proxy; test cross-vault subscriptions, room collisions, duplicate peer IDs, rate exhaustion, connection cleanup, and post-revocation behavior.
4. Exercise bridge and MCP endpoints against controlled HTTPS hosts with redirects, multiple DNS answers, IPv4-mapped IPv6, private/public transitions, slow bodies, oversized bodies, invalid certificates, and non-443 ports. Verify no `Authorization` header leaks to unintended destinations.
5. Validate forwarded-header/CORS behavior with the actual proxy topology. `trust proxy=1` (`server.ts:84`; self-host `:281`) is safe only when exactly one trusted proxy is guaranteed; `security.ts:108-120` uses forwarded host data in origin comparison.
6. Verify shell/API CSP, framing, HSTS, CORP, cache-control, and MIME headers on integrated production serving, self-host Caddy, and any Pages/AI Studio deployment.
7. Execute browser-level plugin adversarial tests and confirm no active content escapes the empty sandbox or sanitizer boundary.
8. Run crypto protocol tests for replay, stale timestamps, key-suite mismatch, fingerprint/key binding, revocation, and malformed JWKs; confirm all message consumers reject unverified signatures.
9. Perform dependency, secret, container, and clean-install scans after package-manager/Compose blockers are corrected.

## Recommended fix plan

1. **P0:** Make production startup fail closed without explicit auth or explicit local-only mode; add startup and WebSocket tests.
2. **P0:** Protect `/v1/mcp/proxy`; constrain it to configured/allowlisted endpoints and remove arbitrary upstream token forwarding unless explicitly required.
3. **P0/P1:** Publish a route authorization matrix. Return token principal/scope from auth, bind credentials to vault/device resources, enforce it on every HTTP and WebSocket operation, and add cross-vault negative tests.
4. **P1:** Consolidate `server.ts` and `self-host/server.mjs` around one auth/security/WebSocket implementation; immediately port rate/room limits to self-host.
5. **P1:** Define one production header/CSP policy and a separate preview policy; test headers and framing behavior through each deployment path.
6. **P1:** Harden SSRF with explicit redirect denial, resolver/address test fixtures, port invariants, egress/audit controls, and runtime DNS-rebinding tests.
7. **P1:** Replace plugin regex validation as the security boundary with the tested sanitizer plus empty iframe sandbox; add the adversarial parser corpus before accepting community HTML.
8. **P1:** Complete cryptographic protocol review and document browser-compromise, metadata, recovery, replay, revocation, and downgrade limits; bind identity metadata consistently and fail closed on unverified signatures.
9. **P1:** Make CI reproducible and security-gated: matching lockfile/package manager, typecheck, all tests, E2E, dependency review, secret scan, container/config validation, and immutable action pins.
10. **P2:** Add structured security logging with redaction, request IDs, safe error codes, rate-limit metrics, backup/restore drills, and operator guidance for filesystem encryption and WAL/blob consistency.

## Priority order

1. Fail closed in production and secure the unauthenticated MCP relay.
2. Establish token principal/scope semantics and enforce resource authorization across HTTP and WebSocket paths.
3. Eliminate backend security drift, especially self-host WebSocket resource limits and auth behavior.
4. Run SSRF, CORS/proxy, WebSocket isolation, revocation, and share-link runtime tests.
5. Standardize production CSP/security headers and add assertions to CI/E2E.
6. Complete plugin adversarial tests and cryptographic protocol/threat-model review.
7. Make dependency, secret, container, backup, and deployment verification required release gates.

## Sources reviewed

- `server.ts`
- `src/server/auth.ts`
- `src/server/security.ts`
- `src/server/wsHub.ts`
- `src/server/sqliteStore.ts`
- `self-host/server.mjs`
- `self-host/docker-compose.yml`
- `self-host/Caddyfile`
- `src/core/pluginSdk.ts`
- `src/components/PluginWidgetFrame.tsx`
- `src/core/htmlSanitizer.ts`
- `src/core/crypto.ts`
- `src/core/sessionDek.ts`
- `tests/workspaceCore.test.ts`
- `.env.example`, `.gitignore`, `package.json`, `.github/workflows/deploy-pages.yml`
- `project-audit-evidence.md`
- `PROJECT_AUDIT_AND_GITHUB_DELIVERY_PLAN.md`
- `swarm-reports/01-architecture.md`
