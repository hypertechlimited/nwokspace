# Afno Workspace — Stabilization Decision Record

**Date:** 2026-12-28  
**Source:** `swarm-reports/00-synthesis.md` (`01-architecture` through `07-product`)

## Decisions Adopted for Stabilization

| Area | Decision | Rationale & Follow-Up |
|---|---|---|
| **Package Contract (P0-01)** | **npm + `package-lock.json`** | `node` (`v26.15.1`) and `npm` (`11.21.3`) are installed locally and already used by CI and `self-host/README.md`. Bumped `esbuild` from `^0.25.0` to `^0.28.0` to resolve the Vite 8 peer dependency conflict cleanly without `--legacy-peer-deps`. (`bun.lock` should be retired once maintainers confirm no Bun tooling remains.) |
| **Authoritative Backend (P0-07, P1-01)** | **`server.ts` + `src/server/*`** (`dist-server/server.mjs`) | Compiled with `npm run build:server`. `self-host/server.mjs` is retained temporarily as a hardened compatibility adapter (WS limits, retention caps, `deviceIds` event payload, fail-closed auth, operational `/v1/health`) until two parity-verified releases complete. |
| **Legacy PocketBase Stack (P0-07)** | **Archived to `docker/archive-pocketbase/`** | Removes architectural ambiguity while preserving history. Supported stack is `self-host/docker-compose.yml` (Express + SQLite WAL + Caddy TLS + optional Coturn). |
| **Production Auth (P0-03)** | **Fail-closed by default** | `NODE_ENV=production` refuses startup unless `AFNO_SYNC_TOKEN` or active SQLite `api_tokens` exist, OR `AFNO_LOCAL_ONLY=true` is set with a loopback `HOST` (`127.0.0.1`, `localhost`, `::1`). |
| **Authorization (P0-04)** | **Principal & scope model** | `AFNO_SYNC_TOKEN` acts as `env-admin` (`*` scopes, `*` vaults). SQLite `api_tokens` support `scope`, `vaultIds`, `deviceId`, and `expiresAt`. Enforced on HTTP routes and WS `vault:subscribe`. |
| **MCP Proxy (P0-05)** | **Authenticated + allowlistable** | `POST /v1/mcp/proxy` requires `requireSyncAuth` with `mcp` scope, keeps DNS-pinned SSRF guards, and enforces optional `AFNO_MCP_ALLOWLIST`. |
| **Health Endpoint (P1-11)** | **Operational facts only** | Replaced unproven `zeroKnowledge: true` assertion with `protocolVersion`, `buildId`, `storage`, `synchronousMode`, `schemaVersion`, `authRequired`, `authMode`, `capabilities`, `retentionLimits`, and `threatModelNote`. |
| **Durability & Backups (P0-08, P1-02..04)** | **`synchronous=FULL` in production + coordinated backups** | `AFNO_SQLITE_SYNC` defaults to `FULL` in production (`NORMAL` opt-in). Versioned `schema_migrations` ledger replaces ad hoc `ALTER TABLE`. Legacy JSON migration refuses to mark complete when errors occur. `npm run backup` and `npm run restore:verify` handle SQLite + `/data/blobs` + SHA-256 `manifest.json`. Client backup/restore fails closed on missing/corrupt Drive blobs. |
| **CI Action Pinning (P1-06)** | **Pending full-SHA pin & GitHub controls** | Workflows now enforce least-privilege `contents: read` at top level (`pages`/`id-token` scoped to `deploy` only) and gate deploy behind `verify`. Before merging to a public repo, replace `@v4`/`@v3` tags with reviewed full commit SHAs and pin container base image `@sha256` digests in `self-host/Dockerfile` and `self-host/docker-compose.yml`. |

## Supported Product Surface Matrix (Stabilization Release)

| Tier | Modules | Expectations |
|---|---|---|
| **Core** | Home, Docs, Drive, Vault / Lock, Settings | Supported default journey; tested entry, error boundary, recovery, and persistence states. |
| **Beta** | Capture, Contacts, Inbox, Calendar | Usable local-first modules; promote to Core once full module E2E suites pass. |
| **Experimental / Gated** | Harness (disabled by default), Talk, Wallet, Boards, Sheets, Photos | Not promoted in default Home CTAs when disabled; Home routes disabled Harness card to Settings plugin controls. |

## Threat-Model Boundaries (Explicit Limitations)

- The server observes client IP addresses, request timing, ciphertext sizes, routing tags, claimed handles, and device identifiers.
- Content confidentiality depends on client-side encryption and an uncompromised browser origin / JS bundle.
- Public `GET /v1/shares/:shareId` is an unauthenticated bearer-link endpoint serving encrypted payloads only; link secrecy depends on high-entropy IDs and client-side fragment keys (`#key=...`).
- Rate limiting in `server.ts` is process-local; deploy behind one trusted proxy (`AFNO_TRUST_PROXY_HOPS`) and add reverse-proxy/edge limiting for public deployments.
