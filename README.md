# nWokspace / Afno Workspace

A **local-first, client-side encrypted `@username@domain` personal OS** — built for privacy-conscious power users and self-hosters who want portable identity, collaborative CRDT documents, encrypted storage, and human-gated local AI/MCP recipes without handing plaintext to a central server.

> **No cloud AI egress by default.** All vault keys, documents, and drafts live in your browser (IndexedDB + Web Crypto). Optional Harness/MCP recipes are **disabled by default** and require explicit human approval before reading unlocked snippets.

---

## Quick Start (Local Development)

**Prerequisites:** Node.js 22+ and npm

```bash
npm ci
npm run dev
```

Verify the workspace (typecheck app & tests, unit/security tests, and production build):

```bash
npm run verify
```

---

## One-Command Self-Host (Docker)

The supported production stack is **Express + SQLite WAL + Caddy TLS + optional Coturn TURN** (`self-host/docker-compose.yml`). The legacy PocketBase stack is archived under `docker/archive-pocketbase/` and is not maintained.

```bash
cd self-host
cp .env.example .env
# Set AFNO_SYNC_TOKEN and AFNO_DOMAIN in .env
docker compose up -d --build
```

Check operational health:

```bash
curl -fsS http://127.0.0.1:3000/v1/health
```

### Coordinated Backup & Restore Verification

Backups include **both** the SQLite WAL database and `/data/blobs` with a SHA-256 `manifest.json`:

```bash
npm run backup -- --output ./.backups/latest
npm run restore:verify -- ./.backups/latest
```

---

## Module Maturity Matrix

All 17 modules remain visible in the workspace shell so you can explore the full vision. Modules are labeled honestly with `Core`, `Beta`, or `Lab` badges in both the sidebar and **Settings → Health Check**:

| Tier | Modules | Expectations |
|---|---|---|
| **Core** | Home, Docs, Drive, Vault, Settings | Primary supported journey with E2E, error boundary, and local persistence coverage. |
| **Beta** | Mail (Inbox), Calendar, Contacts, Capture, Activity, Trash, Harness *(opt-in)* | Usable local-first modules; full E2E golden-path hardening in progress. |
| **Lab** | Sheets, Boards, Talk, Photos, Wallet | Experimental local-first surfaces hardened incrementally toward Beta. |

---

## Threat Model & Explicit Limitations

We prefer documented limits over marketing claims:

- **Browser-origin trust boundary:** Content confidentiality depends on client-side encryption and an uncompromised browser origin / JavaScript bundle served to your client.
- **Server metadata visibility:** The sync server observes client IP addresses, request timing, ciphertext sizes, routing tags, claimed handles, and device identifiers — never your decryption keys or plaintext payloads.
- **Public share links:** `GET /v1/shares/:shareId` is an unauthenticated bearer-link endpoint returning encrypted blobs only; secrecy depends on high-entropy share IDs and client-side URL fragment keys (`#key=...`).
- **Fail-closed production auth:** `NODE_ENV=production` refuses startup unless `AFNO_SYNC_TOKEN` or active SQLite `api_tokens` exist (or `AFNO_LOCAL_ONLY=true` is explicitly set with a loopback `HOST`).
- **Process-local rate limiting:** Built-in rate limiting in `server.ts` is per-process. Place public deployments behind one trusted reverse proxy (`AFNO_TRUST_PROXY_HOPS`) and add edge rate limiting.
- **MCP proxy:** `POST /v1/mcp/proxy` requires `mcp`-scoped Bearer authentication, applies DNS-pinned SSRF guards, and supports `AFNO_MCP_ALLOWLIST`.

See [`docs/STABILIZATION_DECISIONS.md`](docs/STABILIZATION_DECISIONS.md) for the full stabilization decision record and [`self-host/README.md`](self-host/README.md) for operator runbooks.

---

## Scripts

| Command | Purpose |
|---|---|
| `npm run dev` / `npm start` | Run authoritative TypeScript backend (`server.ts`) |
| `npm run build` | Build Vite client bundle (`dist/`) |
| `npm run build:server` | Build server bundle (`dist-server/server.mjs`) |
| `npm run typecheck` | Typecheck application source |
| `npm run typecheck:tests` | Typecheck test suite (`tsconfig.test.json`) |
| `npm test` | Run unit, security, parity, and recovery tests |
| `npm run test:e2e` | Run Playwright browser E2E suite |
| `npm run backup` | Create coordinated SQLite + blob backup with manifest |
| `npm run restore:verify` | Verify backup archive integrity and blob hashes |
| `npm run verify` | Run typecheck, test typecheck, tests, and client build |
