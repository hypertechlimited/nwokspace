/**
 * @file server.mjs
 * @description Standalone zero-build Afno Workspace E2EE Express + SQLite (WAL) + WebSocket Sync Server.
 *
 * Security invariants:
 * - Zero-knowledge: only stores client-encrypted ciphertexts, SHA-256 tags, and revocation flags.
 * - Constant-time Bearer token auth checking AFNO_SYNC_TOKEN or SHA-256 hashed SQLite api_tokens.
 * - WebSocket auth occurs strictly via first-frame JSON message (never query-string tokens).
 * - Parameterized SQLite queries (`?` bindings) + canonical path confinement inside AFNO_DATA_DIR/blobs.
 */

import crypto from 'node:crypto';
import dns from 'node:dns/promises';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import path from 'node:path';
import Database from 'better-sqlite3';
import dotenv from 'dotenv';
import express from 'express';
import { WebSocket, WebSocketServer } from 'ws';

dotenv.config();

const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || '0.0.0.0';
const DATA_ROOT = path.resolve(process.env.AFNO_DATA_DIR || './data');
const DB_PATH = process.env.AFNO_DB_PATH
  ? path.resolve(process.env.AFNO_DB_PATH)
  : path.join(DATA_ROOT, 'afno.sqlite');
const BLOBS_DIR = path.join(DATA_ROOT, 'blobs');
const ENV_SYNC_TOKEN = (process.env.AFNO_SYNC_TOKEN || '').trim();
const REQUIRE_AUTH_ENV = String(process.env.AFNO_REQUIRE_AUTH || '').toLowerCase() === 'true';
const LOCAL_ONLY = String(process.env.AFNO_LOCAL_ONLY || '').toLowerCase() === 'true';
const IS_PROD = process.env.NODE_ENV === 'production';
const ENV_SYNC_MODE = String(process.env.AFNO_SQLITE_SYNC || '').toUpperCase();
const SYNC_MODE = ENV_SYNC_MODE === 'FULL' || ENV_SYNC_MODE === 'NORMAL' ? ENV_SYNC_MODE : IS_PROD ? 'FULL' : 'NORMAL';
const RETENTION_LIMITS = {
  maxDropboxPerTag: 200,
  maxDeltasPerVault: 5000,
  maxRoomPeers: 32,
  maxRoomsPerSocket: 16,
  wsRateWindowMs: 5000,
  wsRateMaxMsgs: 80,
};
const CONFIGURED_ORIGIN = (() => {
  const raw = (process.env.APP_URL || '').trim();
  if (!raw) return '';
  try {
    return new URL(raw).origin;
  } catch {
    return '';
  }
})();

fs.mkdirSync(DATA_ROOT, { recursive: true, mode: 0o700 });
fs.mkdirSync(BLOBS_DIR, { recursive: true, mode: 0o700 });
fs.mkdirSync(path.dirname(DB_PATH), { recursive: true, mode: 0o700 });

const db = new Database(DB_PATH);
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');
db.pragma('busy_timeout = 5000');
db.pragma(`synchronous = ${SYNC_MODE}`);

db.exec(`
  CREATE TABLE IF NOT EXISTS api_tokens (
    id TEXT PRIMARY KEY,
    label TEXT NOT NULL,
    prefix TEXT NOT NULL,
    token_hash TEXT NOT NULL UNIQUE,
    scope TEXT NOT NULL DEFAULT 'sync',
    created_at INTEGER NOT NULL,
    last_used_at INTEGER,
    revoked_at INTEGER
  );
  CREATE TABLE IF NOT EXISTS claimed_handles (
    composite_key TEXT PRIMARY KEY,
    canonical TEXT NOT NULL,
    display TEXT NOT NULL,
    domain TEXT NOT NULL,
    handle TEXT NOT NULL,
    fingerprint TEXT NOT NULL,
    key_suite TEXT NOT NULL,
    pow_nonce INTEGER NOT NULL,
    pow_hash TEXT NOT NULL,
    claimed_at INTEGER NOT NULL,
    discoverable INTEGER NOT NULL DEFAULT 0,
    signing_public_jwk TEXT,
    exchange_public_jwk TEXT
  );
  CREATE TABLE IF NOT EXISTS sync_counters (
    vault_id TEXT PRIMARY KEY,
    next_seq INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS sync_deltas (
    vault_id TEXT NOT NULL,
    seq INTEGER NOT NULL,
    id TEXT NOT NULL,
    kind TEXT NOT NULL,
    device_id TEXT NOT NULL,
    iv_b64 TEXT NOT NULL,
    ciphertext_b64 TEXT NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (vault_id, seq)
  );
  CREATE INDEX IF NOT EXISTS idx_sync_deltas_vault_id ON sync_deltas (vault_id, id, seq DESC);
  CREATE TABLE IF NOT EXISTS encrypted_backups (
    vault_id TEXT PRIMARY KEY,
    payload_json TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS share_capabilities (
    id TEXT PRIMARY KEY,
    resource_kind TEXT NOT NULL,
    resource_id TEXT NOT NULL,
    role TEXT NOT NULL,
    expires_at INTEGER,
    revoked INTEGER NOT NULL DEFAULT 0,
    iv_b64 TEXT NOT NULL,
    ciphertext_b64 TEXT NOT NULL,
    name TEXT,
    mime_type TEXT,
    size INTEGER,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS paired_devices (
    vault_id TEXT NOT NULL,
    device_id TEXT NOT NULL,
    label TEXT NOT NULL,
    platform TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'active',
    paired_at INTEGER NOT NULL,
    last_seen_at INTEGER NOT NULL,
    revoked_at INTEGER,
    PRIMARY KEY (vault_id, device_id)
  );
  CREATE TABLE IF NOT EXISTS blind_drops (
    tag TEXT NOT NULL,
    id TEXT NOT NULL,
    envelope_json TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    stored_at INTEGER NOT NULL,
    PRIMARY KEY (tag, id)
  );
  CREATE TABLE IF NOT EXISTS meta_blobs (
    vault_id TEXT NOT NULL,
    blob_id TEXT NOT NULL,
    sha256 TEXT NOT NULL,
    size_bytes INTEGER NOT NULL,
    stored_at INTEGER NOT NULL,
    PRIMARY KEY (vault_id, blob_id)
  );
`);

const SAFE_ID_RE = /^[a-zA-Z0-9._-]{2,96}$/;
const SAFE_TAG_RE = /^[a-f0-9]{16,64}$/i;
const SAFE_B64_RE = /^[A-Za-z0-9+/=_-]+$/;
const SAFE_DELTA_ID_RE = /^[a-zA-Z0-9._:-]{1,128}$/;
const SAFE_KIND_RE = /^[a-zA-Z]{2,32}$/;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

const sanitizeSegment = (raw, re = SAFE_ID_RE) => {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.includes('..') || trimmed.includes('/') || trimmed.includes('\\')) return null;
  return re.test(trimmed) ? trimmed : null;
};

const isValidB64 = (raw, maxLen) =>
  typeof raw === 'string' && raw.length > 0 && raw.length <= maxLen && SAFE_B64_RE.test(raw);

const stripForbiddenKeys = (val, depth = 0) => {
  if (depth > 8 || val === null || typeof val !== 'object') return val;
  if (Array.isArray(val)) return val.map((v) => stripForbiddenKeys(v, depth + 1));
  const clean = Object.create(null);
  for (const [k, v] of Object.entries(val)) {
    if (!FORBIDDEN_KEYS.has(k)) clean[k] = stripForbiddenKeys(v, depth + 1);
  }
  return clean;
};

const constantTimeEqual = (aStr, bStr) => {
  const a = Buffer.from(aStr, 'utf8');
  const b = Buffer.from(bStr, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
};

const isLoopbackHost = (h) => ['127.0.0.1', 'localhost', '::1'].includes(String(h || '').trim().toLowerCase());

const hasActiveTokens = () =>
  db.prepare('SELECT COUNT(1) AS cnt FROM api_tokens WHERE revoked_at IS NULL').get().cnt > 0;

const authEnforced = () => !LOCAL_ONLY && Boolean(ENV_SYNC_TOKEN || REQUIRE_AUTH_ENV || hasActiveTokens());

if (LOCAL_ONLY && !isLoopbackHost(HOST)) {
  db.close();
  console.error(`[Afno Security] AFNO_LOCAL_ONLY=true requires loopback HOST, got "${HOST}".`);
  process.exit(1);
}
if (IS_PROD && !LOCAL_ONLY && !authEnforced()) {
  db.close();
  console.error('[Afno Security] Refusing to start in production without authentication. Set AFNO_SYNC_TOKEN or explicit AFNO_LOCAL_ONLY=true with HOST=127.0.0.1.');
  process.exit(1);
}

const verifyToken = (presented) => {
  const token = (presented || '').trim();
  if (!token) return false;
  if (ENV_SYNC_TOKEN && constantTimeEqual(ENV_SYNC_TOKEN, token)) return true;
  const digest = crypto.createHash('sha256').update(token, 'utf8').digest('hex');
  const row = db
    .prepare('SELECT id, token_hash FROM api_tokens WHERE token_hash = ? AND revoked_at IS NULL')
    .get(digest);
  if (!row) return false;
  if (!crypto.timingSafeEqual(Buffer.from(row.token_hash, 'hex'), Buffer.from(digest, 'hex'))) {
    return false;
  }
  db.prepare('UPDATE api_tokens SET last_used_at = ? WHERE id = ?').run(Date.now(), row.id);
  return true;
};

const requireAuth = (req, res, next) => {
  if (!authEnforced()) return next();
  const match = (req.headers.authorization || '').match(/^Bearer\s+(.+)$/i);
  if (!match || !verifyToken(match[1])) {
    return res.status(401).json({ error: 'Unauthorized sync request. Provide a valid Bearer token.' });
  }
  next();
};

const createRateLimiter = (maxReq, windowMs) => {
  const buckets = new Map();
  let lastSweep = Date.now();
  return (req, res, next) => {
    const now = Date.now();
    if (now - lastSweep > windowMs * 2) {
      lastSweep = now;
      for (const [k, b] of buckets) if (b.resetAt <= now) buckets.delete(k);
    }
    const key = req.ip || req.socket.remoteAddress || 'unknown';
    let b = buckets.get(key);
    if (!b || b.resetAt <= now) {
      b = { count: 0, resetAt: now + windowMs };
      buckets.set(key, b);
    }
    if (++b.count > maxReq) {
      res.setHeader('Retry-After', String(Math.max(1, Math.ceil((b.resetAt - now) / 1000))));
      return res.status(429).json({ error: 'Rate limit exceeded.' });
    }
    next();
  };
};

async function safeBlobPath(vaultId, blobId) {
  const realRoot = await fsp.realpath(BLOBS_DIR);
  const target = path.resolve(realRoot, vaultId, `${blobId}.json`);
  const boundary = realRoot.endsWith(path.sep) ? realRoot : `${realRoot}${path.sep}`;
  if (!target.startsWith(boundary)) throw new Error('Path traversal blocked');
  try {
    const realParent = await fsp.realpath(path.dirname(target));
    if (realParent !== realRoot && !realParent.startsWith(boundary)) throw new Error('Symlink escape blocked');
  } catch (err) {
    if (err?.code !== 'ENOENT') throw err;
  }
  return target;
}

const isPrivateIp = (ip) => {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number);
    return (
      a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) ||
      (a === 100 && b >= 64 && b <= 127) || a >= 224
    );
  }
  if (net.isIPv6(ip)) {
    const n = ip.toLowerCase();
    if (n === '::' || n === '::1' || n.startsWith('fe80:') || n.startsWith('fc') || n.startsWith('fd') || n.startsWith('ff')) return true;
    if (n.startsWith('::ffff:')) return isPrivateIp(n.slice(7));
    return false;
  }
  return true;
};

async function resolvePublicHttps(rawUrl) {
  const url = new URL(rawUrl.trim());
  if (url.protocol !== 'https:' || url.username || url.password) throw new Error('HTTPS URL without credentials required.');
  const host = url.hostname.toLowerCase();
  if (host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal')) throw new Error('Blocked local hostname.');
  if (net.isIP(host)) {
    if (isPrivateIp(host)) throw new Error('Blocked private IP.');
    return { url, pinnedIp: host, family: net.isIP(host) === 6 ? 6 : 4 };
  }
  const recs = await dns.lookup(host, { all: true });
  for (const r of recs) if (isPrivateIp(r.address)) throw new Error('Blocked private resolved IP.');
  return { url, pinnedIp: recs[0].address, family: recs[0].family === 6 ? 6 : 4 };
}

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 1);

app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'");
  const origin = req.headers.origin;
  if (origin && (CONFIGURED_ORIGIN === origin || origin.startsWith('http://localhost:') || origin.startsWith('http://127.0.0.1:'))) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type');
  }
  if (req.method === 'OPTIONS') return res.status(204).end();
  next();
});

const readLimiter = createRateLimiter(300, 60_000);
const writeLimiter = createRateLimiter(120, 60_000);
const probeLimiter = createRateLimiter(20, 60_000);

const server = http.createServer(app);
const wss = new WebSocketServer({ server, path: '/v1/ws', maxPayload: 2 * 1024 * 1024 });
const rooms = new Map();
const vaultSubs = new Map();

const broadcastVault = (vaultId, event) => {
  const subs = vaultSubs.get(vaultId);
  if (!subs) return;
  const frame = JSON.stringify({ ...event, vaultId, ts: Date.now() });
  for (const s of subs) if (s.readyState === WebSocket.OPEN) s.send(frame);
};

wss.on('connection', (ws) => {
  const mustAuth = authEnforced();
  let authed = !mustAuth;
  const joinedRooms = new Map();
  const subVaults = new Set();
  let msgWindowStart = Date.now();
  let msgWindowCount = 0;
  const timer = mustAuth ? setTimeout(() => { if (!authed) ws.close(4401, 'Auth required'); }, 5000) : null;

  const leaveRoom = (roomId) => {
    const pid = joinedRooms.get(roomId);
    if (!pid) return;
    joinedRooms.delete(roomId);
    const r = rooms.get(roomId);
    if (!r) return;
    if (r.get(pid)?.ws === ws) r.delete(pid);
    if (r.size === 0) {
      rooms.delete(roomId);
    } else {
      const peers = Array.from(r.values()).map((p) => ({ peerId: p.peerId, handle: p.handle }));
      const frame = JSON.stringify({ type: 'peers', roomId, peers });
      for (const m of r.values()) if (m.ws.readyState === WebSocket.OPEN) m.ws.send(frame);
    }
  };

  ws.on('message', (raw) => {
    const now = Date.now();
    if (now - msgWindowStart > RETENTION_LIMITS.wsRateWindowMs) {
      msgWindowStart = now;
      msgWindowCount = 0;
    }
    if (++msgWindowCount > RETENTION_LIMITS.wsRateMaxMsgs) {
      ws.close(4429, 'Rate limit exceeded');
      return;
    }
    let msg;
    try { msg = JSON.parse(raw.toString()); } catch { return; }
    if (msg.type === 'auth') {
      if (!authEnforced() || verifyToken(msg.token)) {
        authed = true;
        if (timer) clearTimeout(timer);
        ws.send(JSON.stringify({ type: 'auth-ok' }));
      } else {
        ws.close(4403, 'Invalid token');
      }
      return;
    }
    if (msg.type === 'ping') return ws.send(JSON.stringify({ type: 'pong', ts: now }));
    if (!authed) return ws.send(JSON.stringify({ type: 'error', error: 'Authenticate first.' }));
    if (msg.type === 'vault:subscribe') {
      const vid = sanitizeSegment(msg.vaultId);
      if (!vid) return;
      if (!vaultSubs.has(vid)) vaultSubs.set(vid, new Set());
      vaultSubs.get(vid).add(ws);
      subVaults.add(vid);
      return ws.send(JSON.stringify({ type: 'vault:subscribed', vaultId: vid }));
    }
    if (msg.type === 'vault:unsubscribe') {
      const vid = sanitizeSegment(msg.vaultId);
      if (!vid) return;
      subVaults.delete(vid);
      const s = vaultSubs.get(vid);
      if (s) { s.delete(ws); if (s.size === 0) vaultSubs.delete(vid); }
      return;
    }
    const roomId = sanitizeSegment(msg.roomId);
    if (!roomId) return;
    if (msg.type === 'join') {
      if (!joinedRooms.has(roomId) && joinedRooms.size >= RETENTION_LIMITS.maxRoomsPerSocket) {
        return ws.send(JSON.stringify({ type: 'error', error: 'Room limit reached for connection.' }));
      }
      if (!rooms.has(roomId)) rooms.set(roomId, new Map());
      const room = rooms.get(roomId);
      if (!joinedRooms.has(roomId) && room.size >= RETENTION_LIMITS.maxRoomPeers) {
        return ws.send(JSON.stringify({ type: 'error', error: 'Room is full.' }));
      }
      const reqPid = sanitizeSegment(msg.peerId);
      const existing = reqPid ? room.get(reqPid) : undefined;
      const pid = reqPid && (!existing || existing.ws === ws)
        ? reqPid
        : `peer-${crypto.randomBytes(6).toString('hex')}`;
      room.set(pid, { ws, peerId: pid, handle: String(msg.handle || 'Anonymous').slice(0, 80) });
      joinedRooms.set(roomId, pid);
      ws.send(JSON.stringify({ type: 'joined', roomId, peerId: pid }));
      const peers = Array.from(room.values()).map((p) => ({ peerId: p.peerId, handle: p.handle }));
      const frame = JSON.stringify({ type: 'peers', roomId, peers });
      for (const m of room.values()) if (m.ws.readyState === WebSocket.OPEN) m.ws.send(frame);
      return;
    }
    if (msg.type === 'leave') {
      leaveRoom(roomId);
      return;
    }
    if (msg.type === 'relay' || msg.type === 'talk-signal') {
      const sender = joinedRooms.get(roomId);
      const room = rooms.get(roomId);
      if (!sender || !room) return;
      const out = JSON.stringify({
        type: msg.type,
        roomId,
        fromPeerId: sender,
        channel: typeof msg.channel === 'string' ? msg.channel.slice(0, 40) : undefined,
        payload: msg.payload,
        signal: msg.signal,
      });
      const target = sanitizeSegment(msg.targetPeerId);
      if (target && room.has(target)) {
        const dest = room.get(target);
        if (dest.ws.readyState === WebSocket.OPEN) dest.ws.send(out);
      } else {
        for (const [pid, m] of room) if (pid !== sender && m.ws.readyState === WebSocket.OPEN) m.ws.send(out);
      }
    }
  });

  ws.on('close', () => {
    if (timer) clearTimeout(timer);
    for (const rid of Array.from(joinedRooms.keys())) {
      leaveRoom(rid);
    }
    for (const vid of subVaults) {
      const s = vaultSubs.get(vid);
      if (s) { s.delete(ws); if (s.size === 0) vaultSubs.delete(vid); }
    }
  });
});

app.get('/v1/health', readLimiter, (_req, res) => {
  res.json({
    ok: true,
    service: 'afno-sync-server',
    version: '3.1.0',
    protocolVersion: '3.1',
    buildId: process.env.AFNO_BUILD_ID || 'standalone-compat',
    storage: 'sqlite',
    synchronousMode: SYNC_MODE,
    wsReady: true,
    devicesApi: true,
    tokensApi: true,
    authRequired: authEnforced(),
    authMode: LOCAL_ONLY ? 'local-only' : authEnforced() ? 'token' : 'dev-open',
    directoryApi: true,
    capabilities: {
      handlesApi: false,
      dnsVerifier: false,
      devicesApi: true,
      tokensApi: true,
      directoryApi: true,
      bridgeProbe: false,
      mcpProxy: false,
      wsRelay: true,
    },
    retentionLimits: RETENTION_LIMITS,
    compatibilityAdapter: true,
    threatModelNote:
      'Operational facts only. Use the authoritative TypeScript server (dist-server/server.mjs) for full route parity.',
  });
});

// Idempotent column migration for existing self-host SQLite DBs
for (const colSql of [
  'ALTER TABLE claimed_handles ADD COLUMN discoverable INTEGER NOT NULL DEFAULT 0',
  'ALTER TABLE claimed_handles ADD COLUMN signing_public_jwk TEXT',
  'ALTER TABLE claimed_handles ADD COLUMN exchange_public_jwk TEXT',
]) {
  try {
    db.exec(colSql);
  } catch {
    // Column already exists
  }
}

const getDiscoverableHandleRow = (rawHandle) => {
  const clean = String(rawHandle || '').trim().replace(/^@+/, '').toLowerCase();
  const [localPart, domainPart] = clean.split('@');
  if (!localPart) return null;
  const domain = domainPart || 'afno.me';
  const canonical = localPart.replace(/[._-]/g, '');
  const row = db
    .prepare(
      'SELECT canonical, display, domain, handle, fingerprint, key_suite, discoverable, signing_public_jwk, exchange_public_jwk FROM claimed_handles WHERE composite_key = ? AND discoverable = 1'
    )
    .get(`${canonical}@${domain}`);
  if (!row || !row.signing_public_jwk) return null;
  try {
    return {
      ...row,
      signingPublicJwk: JSON.parse(row.signing_public_jwk),
      exchangePublicJwk: row.exchange_public_jwk ? JSON.parse(row.exchange_public_jwk) : undefined,
    };
  } catch {
    return null;
  }
};

app.get('/v1/handles/resolve', readLimiter, (req, res) => {
  const row = getDiscoverableHandleRow(req.query.handle);
  if (!row) return res.status(404).json({ found: false });
  res.json({
    found: true,
    person: {
      handle: row.handle,
      canonical: row.canonical,
      domain: row.domain,
      fingerprint: row.fingerprint,
      keySuite: row.key_suite,
      signingPublicJwk: row.signingPublicJwk,
      exchangePublicJwk: row.exchangePublicJwk,
      source: 'local-directory',
      verifiedDomain: true,
    },
  });
});

app.get('/.well-known/webfinger', readLimiter, (req, res) => {
  const resource = String(req.query.resource || '').trim().toLowerCase();
  if (!resource.startsWith('acct:')) return res.status(400).json({ error: 'Expected acct:user@domain.' });
  const row = getDiscoverableHandleRow(resource.slice(5));
  if (!row) return res.status(404).json({ error: 'Not found.' });
  res.setHeader('Content-Type', 'application/jrd+json; charset=utf-8');
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.json({
    subject: `acct:${row.handle}`,
    links: [
      {
        rel: 'https://afno.me/rel/identity',
        type: 'application/json',
        properties: {
          'https://afno.me/ns/fingerprint': row.fingerprint,
          'https://afno.me/ns/keySuite': row.key_suite,
          'https://afno.me/ns/signingPublicJwk': JSON.stringify(row.signingPublicJwk),
          ...(row.exchangePublicJwk
            ? { 'https://afno.me/ns/exchangePublicJwk': JSON.stringify(row.exchangePublicJwk) }
            : {}),
        },
      },
    ],
  });
});

app.get('/.well-known/nostr.json', readLimiter, (req, res) => {
  const name = String(req.query.name || '').trim().toLowerCase();
  const domain = String(req.query.domain || 'afno.me').trim().toLowerCase();
  if (!name) return res.status(404).json({ names: {} });
  const row = getDiscoverableHandleRow(`${name}@${domain}`);
  if (!row) return res.status(404).json({ names: {} });
  res.setHeader('Access-Control-Allow-Origin', '*');
  const hex = String(row.fingerprint || '').replace(/[^a-fA-F0-9]/g, '').toLowerCase().padEnd(64, '0').slice(0, 64);
  res.json({
    names: { [row.display]: hex },
    afno: {
      [row.display]: {
        handle: row.handle,
        fingerprint: row.fingerprint,
        keySuite: row.key_suite,
        signingPublicJwk: row.signingPublicJwk,
        exchangePublicJwk: row.exchangePublicJwk,
      },
    },
  });
});

app.get('/v1/tokens', readLimiter, requireAuth, (_req, res) => {
  const rows = db.prepare('SELECT id, label, prefix, scope, created_at, last_used_at, revoked_at FROM api_tokens ORDER BY created_at DESC LIMIT 100').all();
  res.json({ tokens: rows, envTokenActive: Boolean(ENV_SYNC_TOKEN) });
});

app.post('/v1/tokens', writeLimiter, requireAuth, express.json({ limit: '16kb' }), (req, res) => {
  const body = stripForbiddenKeys(req.body) || {};
  const label = typeof body.label === 'string' && body.label.trim() ? body.label.trim().slice(0, 80) : 'Device Token';
  const scope = typeof body.scope === 'string' && body.scope.trim() ? body.scope.trim().slice(0, 40) : 'sync';
  const token = `afno_${crypto.randomBytes(24).toString('base64url')}`;
  const hash = crypto.createHash('sha256').update(token, 'utf8').digest('hex');
  const id = `tok_${crypto.randomBytes(8).toString('hex')}`;
  const now = Date.now();
  db.prepare('INSERT INTO api_tokens (id, label, prefix, token_hash, scope, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(id, label, token.slice(0, 11), hash, scope, now);
  res.status(201).json({ ok: true, token, meta: { id, label, prefix: token.slice(0, 11), scope, createdAt: now } });
});

app.delete('/v1/tokens/:id', writeLimiter, requireAuth, (req, res) => {
  const id = sanitizeSegment(req.params.id);
  if (!id) return res.status(400).json({ error: 'Invalid token ID.' });
  const info = db.prepare('UPDATE api_tokens SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL').run(Date.now(), id);
  res.json({ ok: true, id, revoked: info.changes > 0 });
});

app.get('/v1/devices', readLimiter, requireAuth, (req, res) => {
  const vaultId = sanitizeSegment(req.query.vaultId);
  if (!vaultId) return res.status(400).json({ error: 'Invalid vaultId.' });
  const rows = db.prepare('SELECT vault_id AS vaultId, device_id AS deviceId, label, platform, status, paired_at AS pairedAt, last_seen_at AS lastSeenAt, revoked_at AS revokedAt FROM paired_devices WHERE vault_id = ? ORDER BY last_seen_at DESC').all(vaultId);
  res.json({ devices: rows });
});

app.post('/v1/devices', writeLimiter, requireAuth, express.json({ limit: '16kb' }), (req, res) => {
  const body = stripForbiddenKeys(req.body) || {};
  const vaultId = sanitizeSegment(body.vaultId);
  const deviceId = sanitizeSegment(body.deviceId);
  if (!vaultId || !deviceId) return res.status(400).json({ error: 'Invalid vaultId or deviceId.' });
  const existing = db.prepare('SELECT status, paired_at, revoked_at FROM paired_devices WHERE vault_id = ? AND device_id = ?').get(vaultId, deviceId);
  const now = Date.now();
  const status = existing?.status === 'revoked' ? 'revoked' : (body.status === 'pending' ? 'pending' : 'active');
  const label = String(body.label || 'Afno Device').slice(0, 80);
  const platform = String(body.platform || 'Web').slice(0, 48);
  db.prepare(`
    INSERT INTO paired_devices (vault_id, device_id, label, platform, status, paired_at, last_seen_at, revoked_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(vault_id, device_id) DO UPDATE SET
      label = excluded.label, platform = excluded.platform, status = excluded.status, last_seen_at = excluded.last_seen_at
  `).run(vaultId, deviceId, label, platform, status, existing?.paired_at || now, now, existing?.revoked_at || null);
  res.status(201).json({ ok: true, device: { vaultId, deviceId, label, platform, status, pairedAt: existing?.paired_at || now, lastSeenAt: now } });
});

app.post('/v1/devices/:deviceId/revoke', writeLimiter, requireAuth, express.json({ limit: '16kb' }), (req, res) => {
  const deviceId = sanitizeSegment(req.params.deviceId);
  const vaultId = sanitizeSegment(req.body?.vaultId || req.query.vaultId);
  if (!vaultId || !deviceId) return res.status(400).json({ error: 'Invalid vaultId or deviceId.' });
  db.prepare("UPDATE paired_devices SET status = 'revoked', revoked_at = ? WHERE vault_id = ? AND device_id = ?").run(Date.now(), vaultId, deviceId);
  broadcastVault(vaultId, { type: 'device:revoked', deviceId });
  res.json({ ok: true, vaultId, deviceId, revoked: true });
});

app.post('/v1/dropbox/:tag', writeLimiter, requireAuth, express.json({ limit: '2mb' }), (req, res) => {
  const tag = sanitizeSegment(req.params.tag, SAFE_TAG_RE);
  const body = stripForbiddenKeys(req.body);
  const safeId = sanitizeSegment(body?.id || body?.envelope?.envelopeId);
  if (!tag || !safeId || !isValidB64(body?.envelope?.ciphertextB64, 1_500_000)) {
    return res.status(400).json({ error: 'Malformed envelope payload.' });
  }
  const now = Date.now();
  const tx = db.transaction(() => {
    db.prepare(`
      INSERT INTO blind_drops (tag, id, envelope_json, created_at, stored_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(tag, id) DO UPDATE SET envelope_json = excluded.envelope_json, stored_at = excluded.stored_at
    `).run(tag, safeId, JSON.stringify(body.envelope), Number(body.createdAt) || now, now);
    db.prepare(`
      DELETE FROM blind_drops
      WHERE tag = ? AND id NOT IN (
        SELECT id FROM blind_drops WHERE tag = ? ORDER BY stored_at DESC LIMIT ?
      )
    `).run(tag, tag, RETENTION_LIMITS.maxDropboxPerTag);
  });
  tx();
  res.status(201).json({ ok: true, id: safeId });
});

app.get('/v1/dropbox/:tag', readLimiter, requireAuth, (req, res) => {
  const tag = sanitizeSegment(req.params.tag, SAFE_TAG_RE);
  if (!tag) return res.status(400).json({ error: 'Invalid tag.' });
  const rows = db.prepare('SELECT id, envelope_json, created_at, stored_at FROM blind_drops WHERE tag = ? ORDER BY stored_at ASC').all(tag);
  res.json({ items: rows.map((r) => ({ id: r.id, envelope: JSON.parse(r.envelope_json), createdAt: r.created_at, storedAt: r.stored_at })) });
});

app.delete('/v1/dropbox/:tag/:id', writeLimiter, requireAuth, (req, res) => {
  const tag = sanitizeSegment(req.params.tag, SAFE_TAG_RE);
  const id = sanitizeSegment(req.params.id);
  if (!tag || !id) return res.status(400).json({ error: 'Invalid identifier.' });
  db.prepare('DELETE FROM blind_drops WHERE tag = ? AND id = ?').run(tag, id);
  res.status(204).end();
});

app.put('/v1/backups/:vaultId', writeLimiter, requireAuth, express.json({ limit: '35mb' }), (req, res) => {
  const vaultId = sanitizeSegment(req.params.vaultId);
  const body = stripForbiddenKeys(req.body);
  if (!vaultId || !isValidB64(body?.ciphertextB64, 34_000_000) || !isValidB64(body?.ivB64, 256) || !isValidB64(body?.saltB64, 256)) {
    return res.status(400).json({ error: 'Invalid encrypted backup snapshot.' });
  }
  const now = Date.now();
  db.prepare('INSERT INTO encrypted_backups (vault_id, payload_json, updated_at) VALUES (?, ?, ?) ON CONFLICT(vault_id) DO UPDATE SET payload_json = excluded.payload_json, updated_at = excluded.updated_at').run(vaultId, JSON.stringify(body), now);
  res.json({ ok: true, vaultId, storedAt: now });
});

app.get('/v1/backups/:vaultId', readLimiter, requireAuth, (req, res) => {
  const vaultId = sanitizeSegment(req.params.vaultId);
  if (!vaultId) return res.status(400).json({ error: 'Invalid vaultId.' });
  const row = db.prepare('SELECT payload_json FROM encrypted_backups WHERE vault_id = ?').get(vaultId);
  if (!row) return res.status(404).json({ error: 'No backup found.' });
  res.type('application/json').send(row.payload_json);
});

app.put('/v1/blobs/:vaultId/:blobId', writeLimiter, requireAuth, express.json({ limit: '35mb' }), async (req, res) => {
  const vaultId = sanitizeSegment(req.params.vaultId);
  const blobId = sanitizeSegment(req.params.blobId);
  if (!vaultId || !blobId || !isValidB64(req.body?.dataB64, 34_000_000)) {
    return res.status(400).json({ error: 'Invalid encrypted blob upload.' });
  }
  const sha256 = typeof req.body.sha256 === 'string' && /^[a-f0-9]{0,64}$/i.test(req.body.sha256) ? req.body.sha256 : '';
  const target = await safeBlobPath(vaultId, blobId);
  await fsp.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
  const tmp = `${target}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  await fsp.writeFile(tmp, JSON.stringify({ blobId, sha256, dataB64: req.body.dataB64, storedAt: Date.now() }), { mode: 0o600 });
  await fsp.rename(tmp, target);
  db.prepare('INSERT INTO meta_blobs (vault_id, blob_id, sha256, size_bytes, stored_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(vault_id, blob_id) DO UPDATE SET sha256 = excluded.sha256, size_bytes = excluded.size_bytes, stored_at = excluded.stored_at').run(vaultId, blobId, sha256, Buffer.byteLength(req.body.dataB64, 'utf8'), Date.now());
  res.status(201).json({ ok: true, blobId });
});

app.get('/v1/blobs/:vaultId/:blobId', readLimiter, requireAuth, async (req, res) => {
  const vaultId = sanitizeSegment(req.params.vaultId);
  const blobId = sanitizeSegment(req.params.blobId);
  if (!vaultId || !blobId) return res.status(400).json({ error: 'Invalid blob identifier.' });
  try {
    const raw = await fsp.readFile(await safeBlobPath(vaultId, blobId), 'utf8');
    res.type('application/json').send(raw);
  } catch {
    res.status(404).json({ error: 'Encrypted blob not found.' });
  }
});

app.delete('/v1/blobs/:vaultId/:blobId', writeLimiter, requireAuth, async (req, res) => {
  const vaultId = sanitizeSegment(req.params.vaultId);
  const blobId = sanitizeSegment(req.params.blobId);
  if (!vaultId || !blobId) return res.status(400).json({ error: 'Invalid blob identifier.' });
  await fsp.rm(await safeBlobPath(vaultId, blobId), { force: true });
  db.prepare('DELETE FROM meta_blobs WHERE vault_id = ? AND blob_id = ?').run(vaultId, blobId);
  res.status(204).end();
});

app.post('/v1/sync/:vaultId/deltas', writeLimiter, requireAuth, express.json({ limit: '12mb' }), (req, res) => {
  const vaultId = sanitizeSegment(req.params.vaultId);
  if (!vaultId || !Array.isArray(req.body?.deltas)) return res.status(400).json({ error: 'Expected deltas array.' });
  const tx = db.transaction(() => {
    const ctr = db.prepare('SELECT next_seq FROM sync_counters WHERE vault_id = ?').get(vaultId);
    let nextSeq = ctr ? ctr.next_seq : 1;
    const latestStmt = db.prepare('SELECT seq, id, kind, device_id AS deviceId, iv_b64 AS ivB64, ciphertext_b64 AS ciphertextB64, updated_at AS updatedAt FROM sync_deltas WHERE vault_id = ? AND id = ? ORDER BY seq DESC LIMIT 1');
    const insStmt = db.prepare('INSERT INTO sync_deltas (vault_id, seq, id, kind, device_id, iv_b64, ciphertext_b64, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
    let accepted = 0;
    const acceptedDeviceIds = new Set();
    const conflicts = [];
    for (const item of req.body.deltas.slice(0, 200)) {
      const id = sanitizeSegment(item?.id, SAFE_DELTA_ID_RE);
      const kind = sanitizeSegment(item?.kind, SAFE_KIND_RE);
      if (!id || !kind || !isValidB64(item?.ivB64, 128) || !isValidB64(item?.ciphertextB64, 2_000_000)) continue;
      const deviceId = typeof item.deviceId === 'string' ? item.deviceId.slice(0, 64) : 'unknown';
      if (typeof item.baseSeq === 'number' && Number.isFinite(item.baseSeq)) {
        const latest = latestStmt.get(vaultId, id);
        if (latest && latest.seq > item.baseSeq && latest.deviceId !== deviceId) {
          conflicts.push({ id, kind, clientBaseSeq: item.baseSeq, serverSeq: latest.seq, serverDeviceId: latest.deviceId, serverUpdatedAt: latest.updatedAt, serverDelta: latest });
          continue;
        }
      }
      insStmt.run(vaultId, nextSeq++, id, kind, deviceId, item.ivB64, item.ciphertextB64, Number(item.updatedAt) || Date.now());
      accepted++;
      acceptedDeviceIds.add(deviceId);
    }
    db.prepare('INSERT OR REPLACE INTO sync_counters (vault_id, next_seq) VALUES (?, ?)').run(vaultId, nextSeq);
    if (accepted > 0) {
      db.prepare('DELETE FROM sync_deltas WHERE vault_id = ? AND seq < ?').run(
        vaultId,
        Math.max(0, nextSeq - RETENTION_LIMITS.maxDeltasPerVault)
      );
    }
    return { latestSeq: nextSeq - 1, acceptedCount: accepted, deviceIds: Array.from(acceptedDeviceIds), conflicts };
  });
  const result = tx();
  if (result.acceptedCount > 0) {
    broadcastVault(vaultId, {
      type: 'sync:updated',
      latestSeq: result.latestSeq,
      acceptedCount: result.acceptedCount,
      deviceIds: result.deviceIds,
    });
  }
  res.status(201).json({ ok: true, latestSeq: result.latestSeq, acceptedCount: result.acceptedCount, conflicts: result.conflicts });
});

app.get('/v1/sync/:vaultId/deltas', readLimiter, requireAuth, (req, res) => {
  const vaultId = sanitizeSegment(req.params.vaultId);
  if (!vaultId) return res.status(400).json({ error: 'Invalid vaultId.' });
  const since = Math.max(0, Math.floor(Number(req.query.since) || 0));
  const ctr = db.prepare('SELECT next_seq FROM sync_counters WHERE vault_id = ?').get(vaultId);
  const rows = db.prepare('SELECT seq, id, kind, device_id AS deviceId, iv_b64 AS ivB64, ciphertext_b64 AS ciphertextB64, updated_at AS updatedAt FROM sync_deltas WHERE vault_id = ? AND seq > ? ORDER BY seq ASC LIMIT 500').all(vaultId, since);
  res.json({ latestSeq: ctr ? ctr.next_seq - 1 : 0, deltas: rows });
});

app.post('/v1/shares', writeLimiter, requireAuth, express.json({ limit: '2mb' }), (req, res) => {
  const b = req.body || {};
  const id = sanitizeSegment(b.id);
  if (!id || !isValidB64(b.ivB64, 128) || !isValidB64(b.ciphertextB64, 1_800_000)) {
    return res.status(400).json({ error: 'Invalid encrypted share payload.' });
  }
  const allowed = ['doc', 'drive', 'sheet', 'album', 'file'];
  const resourceKind = allowed.includes(b.resourceKind) ? b.resourceKind : 'drive';
  db.prepare(`
    INSERT INTO share_capabilities (id, resource_kind, resource_id, role, expires_at, revoked, iv_b64, ciphertext_b64, name, mime_type, size, created_at)
    VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET iv_b64 = excluded.iv_b64, ciphertext_b64 = excluded.ciphertext_b64, expires_at = excluded.expires_at, revoked = 0
  `).run(id, resourceKind, String(b.resourceId || id).slice(0, 128), b.role === 'edit' || b.role === 'comment' ? b.role : 'view', Number(b.expiresAt) || null, b.ivB64, b.ciphertextB64, b.name ? String(b.name).slice(0, 180) : null, b.mimeType ? String(b.mimeType).slice(0, 100) : null, typeof b.size === 'number' ? b.size : null, Date.now());
  res.status(201).json({ ok: true, id, revoked: false });
});

app.get('/v1/shares/:shareId', readLimiter, (req, res) => {
  const id = sanitizeSegment(req.params.shareId);
  if (!id) return res.status(400).json({ error: 'Invalid share ID.' });
  const r = db.prepare('SELECT id, resource_kind AS resourceKind, resource_id AS resourceId, role, expires_at AS expiresAt, revoked, iv_b64 AS ivB64, ciphertext_b64 AS ciphertextB64, name, mime_type AS mimeType, size, created_at AS createdAt FROM share_capabilities WHERE id = ?').get(id);
  if (!r) return res.status(404).json({ error: 'Share link not found.' });
  if (r.revoked) return res.status(410).json({ error: 'This share link has been revoked.', revoked: true });
  if (r.expiresAt && r.expiresAt <= Date.now()) return res.status(410).json({ error: 'This share link has expired.', expired: true });
  res.json({ ...r, revoked: false });
});

app.post('/v1/shares/:shareId/revoke', writeLimiter, requireAuth, (req, res) => {
  const id = sanitizeSegment(req.params.shareId);
  if (!id) return res.status(400).json({ error: 'Invalid share ID.' });
  db.prepare('UPDATE share_capabilities SET revoked = 1 WHERE id = ?').run(id);
  const frame = JSON.stringify({ type: 'share:revoked', shareId: id, ts: Date.now() });
  for (const c of wss.clients) if (c.readyState === WebSocket.OPEN) c.send(frame);
  res.json({ ok: true, id, revoked: true });
});

app.post('/v1/bridge/probe', probeLimiter, requireAuth, express.json({ limit: '16kb' }), async (req, res) => {
  try {
    const target = await resolvePublicHttps(String(req.body?.url || ''));
    const started = performance.now();
    await new Promise((resolve, reject) => {
      const rq = https.request({ protocol: 'https:', hostname: target.url.hostname, path: target.url.pathname, method: 'OPTIONS', servername: target.url.hostname, rejectUnauthorized: true, timeout: 8000, lookup: (_h, _o, cb) => cb(null, target.pinnedIp, target.family) }, (rs) => { rs.resume(); res.json({ ok: true, status: rs.statusCode || 0, latencyMs: Math.round(performance.now() - started) }); resolve(); });
      rq.on('timeout', () => rq.destroy(new Error('Timeout')));
      rq.on('error', reject);
      rq.end();
    });
  } catch (err) {
    res.status(400).json({ ok: false, error: err instanceof Error ? err.message : 'Probe failed.' });
  }
});

app.use('/v1', (_req, res) => res.status(404).json({ error: 'API endpoint not found.' }));

const shutdown = () => {
  wss.close();
  server.close(() => { db.close(); process.exit(0); });
  setTimeout(() => { db.close(); process.exit(0); }, 5000).unref();
};
process.once('SIGINT', shutdown);
process.once('SIGTERM', shutdown);

server.listen(PORT, HOST, () => {
  console.log(`Afno SQLite E2EE sync server listening on http://${HOST}:${PORT} (db: ${DB_PATH})`);
});
