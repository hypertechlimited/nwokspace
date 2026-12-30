# Self-Hosting Afno Workspace Sync Backend

A minimal, zero-knowledge **Express + SQLite (WAL) + WebSocket** backend for Afno Workspace. It stores only client-encrypted ciphertexts, SHA-256 routing tags, encrypted Drive blobs, monotonic sync deltas, share revocation flags, and paired device statuses. Plaintext keys and `#fragment` secrets never leave the browser.

## 1. One-Command Automated Setup (Recommended)

On any Linux VPS with Docker Engine + Compose v2:

```bash
chmod +x setup.sh
./setup.sh sync.yourdomain.com https://workspace.yourdomain.com
```

What `setup.sh` does:
1. Verifies `docker` and `docker compose` v2.
2. Creates a `chmod 600` `.env` file with fresh 256-bit `AFNO_SYNC_TOKEN` and `TURN_STATIC_SECRET` secrets via `openssl rand -hex 32`.
3. Builds and starts `afno-sync` (non-root Node 22 slim) and `caddy` (automatic TLS).
4. Waits for `/v1/health` and prints the URL to paste into **Settings → Self-Hosted Sync Server**.

To also start the optional Coturn WebRTC TURN relay:

```bash
docker compose --profile turn up -d
```

## 2. Running Directly Without Docker

Requires Node.js 22+ and a build from the repository root (`dist-server/server.mjs` is the single authoritative server bundle compiled from `server.ts` + `src/server/*`; the legacy duplicate `self-host/server.mjs` has been retired):

```bash
# From the repository root:
npm ci
npm run build:server

export AFNO_SYNC_TOKEN="$(openssl rand -hex 32)"
export AFNO_REQUIRE_AUTH=true
export AFNO_DATA_DIR="./data"
node dist-server/server.mjs
```

## 3. Token Authentication & Rotation

- Set `AFNO_SYNC_TOKEN` in `.env` as the bootstrap admin Bearer token.
- All protected `/v1/*` routes validate `Authorization: Bearer <token>` using constant-time `crypto.timingSafeEqual` against `AFNO_SYNC_TOKEN` or SHA-256 hashed revocable device tokens stored in SQLite (`api_tokens`).
- WebSocket clients (`/v1/ws`) authenticate via a first-frame JSON handshake (`{"type":"auth","token":"..."}`) within 5 seconds—never via URL query strings.
- Create/list/revoke per-device tokens anytime via:
  - `POST /v1/tokens` `{ "label": "Phone" }`
  - `GET /v1/tokens`
  - `DELETE /v1/tokens/:id`

## 4. Coordinated Backup & Restore (SQLite + Encrypted Blobs)

All metadata resides in `/data/afno.sqlite` (WAL mode, `synchronous=FULL` by default in production) **and** encrypted Drive file payloads reside in `/data/blobs`. A database-only copy is **not** a complete backup.

Run the coordinated backup script (creates SQLite snapshot via `VACUUM INTO`, copies matching `/data/blobs`, computes per-file SHA-256 hashes, and atomically publishes `manifest.json`):

```bash
npm run backup -- --output ./backups/gen-$(date -u +%Y%m%dT%H%M%SZ)
```

Verify a backup generation (and optionally stage a clean restore):

```bash
npm run restore:verify -- ./backups/gen-<timestamp> --restore-to ./tmp-restored
```

Operational recommendations:
- Copy backup generations off-host to encrypted, immutable storage.
- Retain daily/weekly/monthly generations aligned to your RPO/RTO targets.
- Perform scheduled clean-host restore drills verifying SQLite integrity, blob hashes, and authenticated reads.
- Set `AFNO_SQLITE_SYNC=NORMAL` only if you explicitly accept the post-power-loss durability trade-off for higher write throughput.

## 5. Connecting From Afno Workspace

1. Open **Settings → Self-Hosted Sync & Backup**.
2. Enter your backend URL (e.g. `https://sync.yourdomain.com`).
3. Paste your `AFNO_SYNC_TOKEN` (or a per-device token from `POST /v1/tokens`).
4. Click **Test Connection**, then enable **Auto Sync** for live background delta sync and instant remote device revocation.
