/**
 * @file server.ts
 * @description Modular Zero-Knowledge Afno Workspace Express + SQLite + WebSocket Sync Server.
 *
 * Security & privacy model:
 * - Server handles strictly client-encrypted ciphertexts, opaque SHA-256 tags,
 *   encrypted Drive blob chunks, monotonic SQLite-backed sync deltas, share
 *   revocation ledgers, and paired device status/revocation records.
 * - Bearer auth verified via constant-time compare against AFNO_SYNC_TOKEN or
 *   SHA-256 hashed revocable api_tokens in SQLite (first-frame WS handshake).
 * - All SQL queries are parameterized; blob files stay strictly confined inside AFNO_DATA_DIR/blobs.
 */

import crypto from 'node:crypto';
import dns from 'node:dns/promises';
import http from 'node:http';
import path from 'node:path';
import dotenv from 'dotenv';
import express, { type NextFunction, type Request, type Response } from 'express';
import {
  assertSafeStartupAuth,
  createRequireSyncAuth,
  getAuthMode,
  isAuthEnforced,
  type AuthConfig,
} from './src/server/auth';
import { API_ROUTE_MATRIX, buildHealthPayload, PROTOCOL_VERSION, RETENTION_LIMITS } from './src/server/contract';
import {
  createRateLimiter,
  isAllowedCorsOrigin,
  isValidB64String,
  isValidPublicDomain,
  LOCAL_DOMAIN,
  pinnedHttpsGetText,
  pinnedHttpsOptionsProbe,
  pinnedHttpsPostJson,
  PLATFORM_DOMAIN,
  resolvePublicHttpsTarget,
  SAFE_DELTA_ID_RE,
  SAFE_KIND_RE,
  SAFE_TAG_RE,
  sanitizeSegment,
  stripForbiddenKeys,
  validateServerHandle,
  withTimeout,
} from './src/server/security';
import { AfnoSqliteStore, type StoredHandleClaim, type StoredShareRecord } from './src/server/sqliteStore';
import { AfnoWsHub } from './src/server/wsHub';

dotenv.config();

const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || '0.0.0.0';
const DATA_ROOT = path.resolve(process.env.AFNO_DATA_DIR || './.afno-server-data');
const DB_PATH = process.env.AFNO_DB_PATH ? path.resolve(process.env.AFNO_DB_PATH) : undefined;
const SYNC_TOKEN = (process.env.AFNO_SYNC_TOKEN || '').trim();
const REQUIRE_AUTH_ENV = String(process.env.AFNO_REQUIRE_AUTH || '').toLowerCase() === 'true';
const LOCAL_ONLY = String(process.env.AFNO_LOCAL_ONLY || '').toLowerCase() === 'true';
const DEPLOY_MODE = (process.env.AFNO_DEPLOY_MODE || (process.env.NODE_ENV === 'production' ? 'production' : 'preview')).toLowerCase();
const MCP_ALLOWLIST = new Set(
  (process.env.AFNO_MCP_ALLOWLIST || '')
    .split(',')
    .map((h) => h.trim().toLowerCase())
    .filter(Boolean)
);

const CONFIGURED_APP_ORIGIN = (() => {
  const raw = (process.env.APP_URL || '').trim();
  if (!raw) return '';
  try {
    return new URL(raw).origin;
  } catch {
    return '';
  }
})();

const BRIDGE_TIMEOUT_MS = Math.min(
  20_000,
  Math.max(2_000, Number(process.env.IMAP_BRIDGE_DEFAULT_TIMEOUT_MS) || 8_000)
);

async function startServer(): Promise<void> {
  const store = new AfnoSqliteStore(DATA_ROOT, DB_PATH);
  const authCfg: AuthConfig = {
    envSyncToken: SYNC_TOKEN,
    requireAuthEnv: REQUIRE_AUTH_ENV,
    store,
    localOnly: LOCAL_ONLY,
  };

  // Fail closed in production unless auth is configured or explicit loopback local-only mode is requested
  try {
    assertSafeStartupAuth(authCfg, { host: HOST });
  } catch (err) {
    store.close();
    throw err;
  }

  if (!store.legacyMigrationReport.completed) {
    console.warn(
      `[Afno Data] Legacy JSON migration completed with ${store.legacyMigrationReport.errors.length} error(s); flag was NOT marked complete so errors remain visible and retryable.`
    );
  }

  const requireSyncAuth = createRequireSyncAuth(authCfg);
  const requireAdminAuth = createRequireSyncAuth(authCfg, { scope: 'admin' });
  const requireMcpAuth = createRequireSyncAuth(authCfg, { scope: 'mcp' });
  const requireBridgeAuth = createRequireSyncAuth(authCfg, { scope: 'bridge' });
  const requireShareAuth = createRequireSyncAuth(authCfg, { scope: 'share' });
  const requireVaultQueryAuth = createRequireSyncAuth(authCfg, {
    scope: 'sync',
    vaultIdFrom: (req) => sanitizeSegment(req.query.vaultId) ?? undefined,
  });
  const requireVaultBodyAuth = createRequireSyncAuth(authCfg, {
    scope: 'sync',
    vaultIdFrom: (req) => sanitizeSegment((req.body as { vaultId?: unknown } | undefined)?.vaultId ?? req.query.vaultId) ?? undefined,
  });
  const requireVaultParamSyncAuth = createRequireSyncAuth(authCfg, {
    scope: 'sync',
    vaultIdFrom: (req) => sanitizeSegment(req.params.vaultId) ?? undefined,
  });
  const requireVaultParamBackupAuth = createRequireSyncAuth(authCfg, {
    scope: 'backup',
    vaultIdFrom: (req) => sanitizeSegment(req.params.vaultId) ?? undefined,
  });

  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', Number(process.env.AFNO_TRUST_PROXY_HOPS ?? 1));

  // Security headers: explicit preview vs production framing/CSP policy
  const SHELL_CSP =
    "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com data:; img-src 'self' data: blob: https:; connect-src 'self' https: wss: http://127.0.0.1:* http://localhost:*; worker-src 'self' blob:; object-src 'none'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'";

  app.use((req: Request, res: Response, next: NextFunction) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    res.setHeader('X-DNS-Prefetch-Control', 'off');
    res.setHeader('Permissions-Policy', 'geolocation=(self), camera=(self), microphone=(self)');

    const forwardedProto = String(req.headers['x-forwarded-proto'] ?? '')
      .split(',')[0]
      .trim()
      .toLowerCase();
    if (process.env.NODE_ENV === 'production' && (req.secure || forwardedProto === 'https')) {
      res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    }

    if (req.path.startsWith('/v1/')) {
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'");
      res.setHeader('X-Frame-Options', 'DENY');
      const origin = req.headers.origin;
      if (origin && isAllowedCorsOrigin(origin, req, CONFIGURED_APP_ORIGIN)) {
        res.setHeader('Access-Control-Allow-Origin', origin);
        res.setHeader('Vary', 'Origin');
        res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
        res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type');
      }
      if (req.method === 'OPTIONS') {
        res.status(204).end();
        return;
      }
    } else if (DEPLOY_MODE !== 'preview') {
      res.setHeader('X-Frame-Options', 'DENY');
      res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
      res.setHeader('Content-Security-Policy', SHELL_CSP);
    }
    next();
  });

  const probeLimiter = createRateLimiter(20, 60_000);
  const writeLimiter = createRateLimiter(120, 60_000);
  const readLimiter = createRateLimiter(300, 60_000);
  const handleLimiter = createRateLimiter(45, 60_000);

  const jsonTiny = express.json({ limit: '32kb' });
  const jsonMedium = express.json({ limit: '2mb' });
  const jsonSync = express.json({ limit: '12mb' });
  const jsonLarge = express.json({ limit: '35mb' });

  const server = http.createServer(app);
  const wsHub = new AfnoWsHub(server, authCfg);

  // Health Check & Versioned Capabilities Manifest (operational facts only)
  app.get('/v1/health', readLimiter, (_req: Request, res: Response) => {
    res.json(
      buildHealthPayload({
        authRequired: isAuthEnforced(authCfg),
        authMode: getAuthMode(authCfg),
        synchronousMode: store.synchronousMode,
        schemaVersion: store.schemaVersion,
      })
    );
  });

  app.get('/v1/capabilities', readLimiter, (_req: Request, res: Response) => {
    res.json({
      protocolVersion: PROTOCOL_VERSION,
      retentionLimits: RETENTION_LIMITS,
      authMode: getAuthMode(authCfg),
      mcpAllowlistActive: MCP_ALLOWLIST.size > 0,
      routes: API_ROUTE_MATRIX,
    });
  });

  // Revocable API Tokens (SHA-256 hashed in SQLite, admin scope required)
  app.get('/v1/tokens', readLimiter, requireAdminAuth, (_req: Request, res: Response) => {
    res.json({ tokens: store.listApiTokens(), envTokenActive: Boolean(SYNC_TOKEN) });
  });

  app.post('/v1/tokens', writeLimiter, requireAdminAuth, jsonTiny, (req: Request, res: Response) => {
    const body = stripForbiddenKeys(req.body) as {
      label?: unknown;
      scope?: unknown;
      vaultIds?: unknown;
      deviceId?: unknown;
      expiresAt?: unknown;
    } | null;
    const label = typeof body?.label === 'string' && body.label.trim() ? body.label.trim() : 'Device Sync Token';
    const scope = typeof body?.scope === 'string' && body.scope.trim() ? body.scope.trim() : 'sync';
    const vaultIds = Array.isArray(body?.vaultIds)
      ? body.vaultIds.filter((v): v is string => typeof v === 'string' && v.trim().length > 0).map((v) => v.trim())
      : undefined;
    const deviceId = typeof body?.deviceId === 'string' && body.deviceId.trim() ? body.deviceId.trim() : undefined;
    const expiresAt = typeof body?.expiresAt === 'number' && Number.isFinite(body.expiresAt) ? body.expiresAt : undefined;
    const created = store.createApiToken(label, scope, { vaultIds, deviceId, expiresAt });
    res.status(201).json({
      ok: true,
      token: created.token,
      meta: created.meta,
    });
  });

  app.delete('/v1/tokens/:tokenId', writeLimiter, requireAdminAuth, (req: Request, res: Response) => {
    const tokenId = sanitizeSegment(req.params.tokenId);
    if (!tokenId) {
      res.status(400).json({ error: 'Invalid token identifier.' });
      return;
    }
    const revoked = store.revokeApiToken(tokenId);
    res.json({ ok: true, id: tokenId, revoked });
  });

  // Handle Availability & Dot-Collision Check
  app.get('/v1/handles/check', handleLimiter, (req: Request, res: Response) => {
    const rawHandle = typeof req.query.handle === 'string' ? req.query.handle : '';
    const rawDomain = typeof req.query.domain === 'string' ? req.query.domain : PLATFORM_DOMAIN;
    const requesterFp = typeof req.query.fingerprint === 'string' ? req.query.fingerprint.trim().toUpperCase() : '';

    const parsed = validateServerHandle(rawHandle, rawDomain);
    if (!parsed.ok) {
      res.json({
        available: false,
        canonical: parsed.canonical,
        domain: parsed.domain,
        handle: `${parsed.display}@${parsed.domain}`,
        reason: parsed.reason,
      });
      return;
    }
    if (parsed.domain === LOCAL_DOMAIN) {
      res.json({
        available: true,
        canonical: parsed.canonical,
        domain: parsed.domain,
        handle: `${parsed.display}@${parsed.domain}`,
      });
      return;
    }

    try {
      const existing = store.getHandleClaim(parsed.canonical, parsed.domain);
      if (!existing) {
        res.json({
          available: true,
          canonical: parsed.canonical,
          domain: parsed.domain,
          handle: `${parsed.display}@${parsed.domain}`,
        });
        return;
      }
      const sameKey = Boolean(requesterFp && existing.fingerprint.toUpperCase() === requesterFp);
      res.json({
        available: sameKey,
        claimedBySameKey: sameKey,
        canonical: parsed.canonical,
        domain: parsed.domain,
        handle: `${parsed.display}@${parsed.domain}`,
        reason: sameKey
          ? 'Already claimed by this vault key.'
          : `Canonical handle "${parsed.canonical}" is already claimed on ${parsed.domain}.`,
      });
    } catch {
      res.status(500).json({ error: 'Handle registry unavailable.' });
    }
  });

  // Signed & PoW-Verified Handle Claim
  app.post('/v1/handles/claim', handleLimiter, jsonTiny, async (req: Request, res: Response) => {
    const body = stripForbiddenKeys(req.body) as {
      handle?: unknown;
      domain?: unknown;
      keySuite?: unknown;
      signingPublicJwk?: unknown;
      exchangePublicJwk?: unknown;
      discoverable?: unknown;
      fingerprint?: unknown;
      powNonce?: unknown;
      powHash?: unknown;
      powDifficulty?: unknown;
      timestamp?: unknown;
      signatureB64?: unknown;
    } | null;

    if (
      !body ||
      typeof body.handle !== 'string' ||
      typeof body.domain !== 'string' ||
      typeof body.fingerprint !== 'string' ||
      typeof body.powHash !== 'string' ||
      typeof body.powNonce !== 'number' ||
      !Number.isInteger(body.powNonce) ||
      body.powNonce < 0 ||
      typeof body.timestamp !== 'number' ||
      !Number.isFinite(body.timestamp) ||
      !isValidB64String(body.signatureB64, 2_048) ||
      !body.signingPublicJwk ||
      typeof body.signingPublicJwk !== 'object'
    ) {
      res.status(400).json({ error: 'Malformed handle claim payload.' });
      return;
    }

    if (Math.abs(Date.now() - body.timestamp) > 5 * 60_000) {
      res.status(400).json({ error: 'Claim timestamp expired. Retry signing.' });
      return;
    }

    const parsed = validateServerHandle(body.handle, body.domain);
    if (!parsed.ok || parsed.domain === LOCAL_DOMAIN) {
      res.status(400).json({ error: parsed.reason || 'Cannot claim a local-only handle.' });
      return;
    }

    const fullHandle = `${parsed.display}@${parsed.domain}`;
    const expectedDifficulty = Math.min(5, Math.max(2, Number(body.powDifficulty) || 3));
    const computedPowHash = crypto
      .createHash('sha256')
      .update(`${fullHandle}:${body.powNonce}`)
      .digest('hex');

    if (
      computedPowHash !== body.powHash.toLowerCase() ||
      !computedPowHash.startsWith('0'.repeat(expectedDifficulty))
    ) {
      res.status(400).json({ error: 'Proof-of-Work verification failed.' });
      return;
    }

    const keySuite = body.keySuite === 'ecdsa-ecdh-p256' ? 'ecdsa-ecdh-p256' : 'ed25519-x25519';
    const fp = body.fingerprint.trim().toUpperCase().slice(0, 64);
    const canonicalMsg = [
      'afno-handle-claim-v1',
      fullHandle,
      parsed.domain,
      fp,
      String(body.powNonce),
      computedPowHash,
      String(body.timestamp),
    ].join('|');

    try {
      const subtle = crypto.webcrypto.subtle;
      const sigBytes = Buffer.from(body.signatureB64, 'base64');
      let verified = false;
      if (keySuite === 'ed25519-x25519') {
        const pubKey = await subtle.importKey('jwk', body.signingPublicJwk as JsonWebKey, { name: 'Ed25519' }, false, ['verify']);
        verified = await subtle.verify({ name: 'Ed25519' }, pubKey, sigBytes, new TextEncoder().encode(canonicalMsg));
      } else {
        const pubKey = await subtle.importKey(
          'jwk',
          body.signingPublicJwk as JsonWebKey,
          { name: 'ECDSA', namedCurve: 'P-256' },
          false,
          ['verify']
        );
        verified = await subtle.verify(
          { name: 'ECDSA', hash: 'SHA-256' },
          pubKey,
          sigBytes,
          new TextEncoder().encode(canonicalMsg)
        );
      }
      if (!verified) {
        res.status(403).json({ error: 'Cryptographic signature verification failed.' });
        return;
      }
    } catch {
      res.status(400).json({ error: 'Unsupported or invalid signing public key.' });
      return;
    }

    try {
      const existing = store.getHandleClaim(parsed.canonical, parsed.domain);
      if (existing && existing.fingerprint.toUpperCase() !== fp) {
        res.status(409).json({
          error: `Handle "${parsed.canonical}" is already claimed on ${parsed.domain} by another key.`,
        });
        return;
      }
      const claim: StoredHandleClaim = {
        canonical: parsed.canonical,
        display: parsed.display,
        domain: parsed.domain,
        handle: fullHandle,
        fingerprint: fp,
        keySuite,
        powNonce: body.powNonce,
        powHash: computedPowHash,
        claimedAt: Date.now(),
        discoverable: Boolean(body.discoverable),
        signingPublicJwk: body.signingPublicJwk as JsonWebKey,
        exchangePublicJwk:
          body.exchangePublicJwk && typeof body.exchangePublicJwk === 'object'
            ? (body.exchangePublicJwk as JsonWebKey)
            : undefined,
      };
      store.upsertHandleClaim(claim);
      res.status(201).json({
        ok: true,
        handle: claim.handle,
        canonical: claim.canonical,
        domain: claim.domain,
        claimedAt: claim.claimedAt,
        discoverable: claim.discoverable,
      });
    } catch {
      res.status(500).json({ error: 'Could not persist handle claim.' });
    }
  });

  // Signature-Verified Directory Discoverability Opt-In Toggle
  app.post('/v1/handles/discoverability', handleLimiter, jsonTiny, async (req: Request, res: Response) => {
    const body = stripForbiddenKeys(req.body) as {
      handle?: unknown;
      domain?: unknown;
      fingerprint?: unknown;
      discoverable?: unknown;
      keySuite?: unknown;
      signingPublicJwk?: unknown;
      exchangePublicJwk?: unknown;
      timestamp?: unknown;
      signatureB64?: unknown;
    } | null;

    if (
      !body ||
      typeof body.handle !== 'string' ||
      typeof body.domain !== 'string' ||
      typeof body.fingerprint !== 'string' ||
      typeof body.discoverable !== 'boolean' ||
      typeof body.timestamp !== 'number' ||
      !Number.isFinite(body.timestamp) ||
      !isValidB64String(body.signatureB64, 2_048) ||
      !body.signingPublicJwk ||
      typeof body.signingPublicJwk !== 'object'
    ) {
      res.status(400).json({ error: 'Malformed discoverability payload.' });
      return;
    }
    if (Math.abs(Date.now() - body.timestamp) > 5 * 60_000) {
      res.status(400).json({ error: 'Signature timestamp expired. Try again.' });
      return;
    }
    const parsed = validateServerHandle(body.handle, body.domain);
    if (!parsed.ok || parsed.domain === LOCAL_DOMAIN) {
      res.status(400).json({ error: parsed.reason || 'Local-only handles cannot be published.' });
      return;
    }
    const fullHandle = `${parsed.display}@${parsed.domain}`;
    const fp = body.fingerprint.trim().toUpperCase().slice(0, 64);
    const keySuite = body.keySuite === 'ecdsa-ecdh-p256' ? 'ecdsa-ecdh-p256' : 'ed25519-x25519';
    const canonicalMsg = [
      'afno-discoverability-v1',
      fullHandle,
      parsed.domain,
      fp,
      body.discoverable ? '1' : '0',
      String(body.timestamp),
    ].join('|');

    try {
      const subtle = crypto.webcrypto.subtle;
      const sigBytes = Buffer.from(body.signatureB64, 'base64');
      let verified = false;
      if (keySuite === 'ed25519-x25519') {
        const pubKey = await subtle.importKey('jwk', body.signingPublicJwk as JsonWebKey, { name: 'Ed25519' }, false, ['verify']);
        verified = await subtle.verify({ name: 'Ed25519' }, pubKey, sigBytes, new TextEncoder().encode(canonicalMsg));
      } else {
        const pubKey = await subtle.importKey(
          'jwk',
          body.signingPublicJwk as JsonWebKey,
          { name: 'ECDSA', namedCurve: 'P-256' },
          false,
          ['verify']
        );
        verified = await subtle.verify(
          { name: 'ECDSA', hash: 'SHA-256' },
          pubKey,
          sigBytes,
          new TextEncoder().encode(canonicalMsg)
        );
      }
      if (!verified) {
        res.status(403).json({ error: 'Signature verification failed.' });
        return;
      }
    } catch {
      res.status(400).json({ error: 'Invalid signing public key.' });
      return;
    }

    const updated = store.updateHandleDiscoverability(
      parsed.canonical,
      parsed.domain,
      fp,
      body.discoverable,
      body.signingPublicJwk as JsonWebKey,
      body.exchangePublicJwk && typeof body.exchangePublicJwk === 'object'
        ? (body.exchangePublicJwk as JsonWebKey)
        : undefined
    );
    if (!updated) {
      res.status(404).json({ error: 'Handle claim not found for this vault key. Claim your handle first.' });
      return;
    }
    res.json({ ok: true, handle: fullHandle, discoverable: body.discoverable });
  });

  // Exact-Match Opt-In Handle Directory Resolve (No Enumeration)
  app.get('/v1/handles/resolve', handleLimiter, (req: Request, res: Response) => {
    const raw = typeof req.query.handle === 'string' ? req.query.handle.trim().replace(/^@+/, '').toLowerCase() : '';
    const [localPart, domainPart] = raw.split('@');
    const domain = domainPart || PLATFORM_DOMAIN;
    const parsed = validateServerHandle(localPart || '', domain);
    if (!parsed.ok || parsed.domain === LOCAL_DOMAIN) {
      res.status(404).json({ found: false });
      return;
    }
    const claim = store.getDiscoverableHandle(parsed.canonical, parsed.domain);
    if (!claim || !claim.signingPublicJwk) {
      res.status(404).json({ found: false });
      return;
    }
    res.json({
      found: true,
      person: {
        handle: claim.handle,
        canonical: claim.canonical,
        domain: claim.domain,
        fingerprint: claim.fingerprint,
        keySuite: claim.keySuite,
        signingPublicJwk: claim.signingPublicJwk,
        exchangePublicJwk: claim.exchangePublicJwk,
        source: 'local-directory',
        verifiedDomain: true,
      },
    });
  });

  // RFC 7033 WebFinger Endpoint (Exact-Match Opt-In Only)
  app.get('/.well-known/webfinger', handleLimiter, (req: Request, res: Response) => {
    const resource = typeof req.query.resource === 'string' ? req.query.resource.trim().toLowerCase() : '';
    if (!resource.startsWith('acct:')) {
      res.status(400).json({ error: 'Expected acct:user@domain resource parameter.' });
      return;
    }
    const addr = resource.slice(5).replace(/^@+/, '');
    const [localPart, domainPart] = addr.split('@');
    if (!localPart || !domainPart) {
      res.status(400).json({ error: 'Invalid acct resource.' });
      return;
    }
    const parsed = validateServerHandle(localPart, domainPart);
    if (!parsed.ok || parsed.domain === LOCAL_DOMAIN) {
      res.status(404).json({ error: 'Not found.' });
      return;
    }
    const claim = store.getDiscoverableHandle(parsed.canonical, parsed.domain);
    if (!claim || !claim.signingPublicJwk) {
      res.status(404).json({ error: 'Not found.' });
      return;
    }
    res.setHeader('Content-Type', 'application/jrd+json; charset=utf-8');
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.json({
      subject: `acct:${claim.handle}`,
      aliases: [`https://${claim.domain}/@${claim.display}`],
      links: [
        {
          rel: 'https://afno.me/rel/identity',
          type: 'application/json',
          properties: {
            'https://afno.me/ns/fingerprint': claim.fingerprint,
            'https://afno.me/ns/keySuite': claim.keySuite,
            'https://afno.me/ns/signingPublicJwk': JSON.stringify(claim.signingPublicJwk),
            ...(claim.exchangePublicJwk
              ? { 'https://afno.me/ns/exchangePublicJwk': JSON.stringify(claim.exchangePublicJwk) }
              : {}),
          },
        },
      ],
    });
  });

  // NIP-05 Exact-Match Endpoint (Opt-In Only)
  app.get('/.well-known/nostr.json', handleLimiter, (req: Request, res: Response) => {
    const rawName = typeof req.query.name === 'string' ? req.query.name.trim().toLowerCase() : '';
    const domain =
      typeof req.query.domain === 'string' && isValidPublicDomain(req.query.domain)
        ? req.query.domain.trim().toLowerCase()
        : PLATFORM_DOMAIN;
    if (!rawName) {
      res.status(404).json({ names: {} });
      return;
    }
    const parsed = validateServerHandle(rawName, domain);
    if (!parsed.ok || parsed.domain === LOCAL_DOMAIN) {
      res.status(404).json({ names: {} });
      return;
    }
    const claim = store.getDiscoverableHandle(parsed.canonical, parsed.domain);
    if (!claim || !claim.signingPublicJwk) {
      res.status(404).json({ names: {} });
      return;
    }
    res.setHeader('Access-Control-Allow-Origin', '*');
    const fpHex = claim.fingerprint.replace(/[^a-fA-F0-9]/g, '').toLowerCase().padEnd(64, '0').slice(0, 64);
    res.json({
      names: {
        [claim.display]: fpHex,
      },
      afno: {
        [claim.display]: {
          handle: claim.handle,
          fingerprint: claim.fingerprint,
          keySuite: claim.keySuite,
          signingPublicJwk: claim.signingPublicJwk,
          exchangePublicJwk: claim.exchangePublicJwk,
        },
      },
    });
  });

  // SSRF-Hardened Cross-Domain Username Directory Lookup (Local SQLite -> WebFinger -> NIP-05)
  app.get('/v1/directory/lookup', handleLimiter, async (req: Request, res: Response) => {
    const raw = typeof req.query.handle === 'string' ? req.query.handle.trim().replace(/^@+/, '').toLowerCase() : '';
    const [localPart, domainPart] = raw.split('@');
    const domain = domainPart || PLATFORM_DOMAIN;
    if (!localPart || !domain || domain === LOCAL_DOMAIN) {
      res.status(400).json({ found: false, error: 'Enter a valid username like alice@afno.me.' });
      return;
    }
    const parsed = validateServerHandle(localPart, domain);
    if (!parsed.ok) {
      // Allow arbitrary custom domain short handles like hi@example.com
      if (!isValidPublicDomain(domain) || !/^[a-z0-9._-]{1,32}$/.test(localPart)) {
        res.status(400).json({ found: false, error: parsed.reason || 'Invalid username format.' });
        return;
      }
    }
    const canonical = localPart.replace(/[._-]/g, '');
    const fullHandle = `${localPart}@${domain}`;

    // 1. Exact-match local SQLite opt-in directory
    const localClaim = store.getDiscoverableHandle(canonical, domain);
    if (localClaim && localClaim.signingPublicJwk) {
      res.json({
        found: true,
        person: {
          handle: localClaim.handle,
          canonical: localClaim.canonical,
          domain: localClaim.domain,
          fingerprint: localClaim.fingerprint,
          keySuite: localClaim.keySuite,
          signingPublicJwk: localClaim.signingPublicJwk,
          exchangePublicJwk: localClaim.exchangePublicJwk,
          source: 'local-directory',
          verifiedDomain: true,
        },
      });
      return;
    }

    if (!isValidPublicDomain(domain)) {
      res.status(404).json({ found: false, message: 'No discoverable public key found for this username.' });
      return;
    }

    // 2. Remote WebFinger (RFC 7033) over SSRF-hardened DNS-pinned HTTPS
    try {
      const wfUrl = `https://${domain}/.well-known/webfinger?resource=${encodeURIComponent(`acct:${fullHandle}`)}`;
      const target = await resolvePublicHttpsTarget(wfUrl);
      const resp = await pinnedHttpsGetText(target, 32_768);
      if (resp.status >= 200 && resp.status < 300) {
        const jrd = JSON.parse(resp.body) as {
          links?: Array<{ rel?: string; properties?: Record<string, string> }>;
        };
        const afnoLink = (jrd.links ?? []).find(
          (l) => l.rel === 'https://afno.me/rel/identity' || l.rel === 'afno-identity'
        );
        const props = afnoLink?.properties;
        const rawSign = props?.['https://afno.me/ns/signingPublicJwk'] || props?.signingPublicJwk;
        const rawEx = props?.['https://afno.me/ns/exchangePublicJwk'] || props?.exchangePublicJwk;
        const fp = props?.['https://afno.me/ns/fingerprint'] || props?.fingerprint;
        const ks = props?.['https://afno.me/ns/keySuite'] || props?.keySuite;
        if (rawSign && fp) {
          res.json({
            found: true,
            person: {
              handle: fullHandle,
              canonical,
              domain,
              fingerprint: String(fp).slice(0, 64),
              keySuite: ks === 'ecdsa-ecdh-p256' ? 'ecdsa-ecdh-p256' : 'ed25519-x25519',
              signingPublicJwk: JSON.parse(rawSign) as JsonWebKey,
              exchangePublicJwk: rawEx ? (JSON.parse(rawEx) as JsonWebKey) : undefined,
              source: 'webfinger',
              verifiedDomain: true,
            },
          });
          return;
        }
      }
    } catch {
      // Fall through to NIP-05 check
    }

    // 3. Remote NIP-05 (/.well-known/nostr.json) over SSRF-hardened DNS-pinned HTTPS
    try {
      const nipUrl = `https://${domain}/.well-known/nostr.json?name=${encodeURIComponent(localPart)}`;
      const target = await resolvePublicHttpsTarget(nipUrl);
      const resp = await pinnedHttpsGetText(target, 32_768);
      if (resp.status >= 200 && resp.status < 300) {
        const nip = JSON.parse(resp.body) as {
          names?: Record<string, string>;
          afno?: Record<string, {
            handle?: string;
            fingerprint?: string;
            keySuite?: string;
            signingPublicJwk?: JsonWebKey;
            exchangePublicJwk?: JsonWebKey;
          }>;
        };
        const afnoEntry = nip.afno?.[localPart];
        if (afnoEntry?.signingPublicJwk && afnoEntry.fingerprint) {
          res.json({
            found: true,
            person: {
              handle: afnoEntry.handle || fullHandle,
              canonical,
              domain,
              fingerprint: String(afnoEntry.fingerprint).slice(0, 64),
              keySuite: afnoEntry.keySuite === 'ecdsa-ecdh-p256' ? 'ecdsa-ecdh-p256' : 'ed25519-x25519',
              signingPublicJwk: afnoEntry.signingPublicJwk,
              exchangePublicJwk: afnoEntry.exchangePublicJwk,
              source: 'nip05',
              verifiedDomain: true,
            },
          });
          return;
        }
      }
    } catch {
      // Not found
    }

    res.status(404).json({
      found: false,
      message: 'No discoverable Afno identity found for this exact username.',
    });
  });

  // SSRF-Hardened Server-Side DNS TXT/CNAME/MX + .well-known Domain Ownership Verifier
  app.post('/v1/domains/verify', probeLimiter, jsonTiny, async (req: Request, res: Response) => {
    const body = stripForbiddenKeys(req.body) as {
      domain?: unknown;
      verifyToken?: unknown;
      expectedTarget?: unknown;
    } | null;

    const rawDomain = typeof body?.domain === 'string' ? body.domain.trim().toLowerCase() : '';
    const verifyToken = typeof body?.verifyToken === 'string' ? body.verifyToken.trim() : '';
    const expectedTarget =
      typeof body?.expectedTarget === 'string' && isValidPublicDomain(body.expectedTarget)
        ? body.expectedTarget.trim().toLowerCase()
        : PLATFORM_DOMAIN;

    if (!isValidPublicDomain(rawDomain) || rawDomain === PLATFORM_DOMAIN || rawDomain === LOCAL_DOMAIN) {
      res.status(400).json({ error: 'Provide a valid public custom domain name.' });
      return;
    }
    if (!verifyToken || verifyToken.length < 8 || verifyToken.length > 160) {
      res.status(400).json({ error: 'Invalid verification token.' });
      return;
    }

    type RecordStatus = 'verified' | 'missing' | 'mismatch' | 'timeout';
    const records: { txt: RecordStatus; cname: RecordStatus; mx: RecordStatus; wellKnown: RecordStatus } = {
      txt: 'missing',
      cname: 'missing',
      mx: 'missing',
      wellKnown: 'missing',
    };
    const details: { txtFound: string[]; cnameFound: string[]; mxFound: string[] } = {
      txtFound: [],
      cnameFound: [],
      mxFound: [],
    };

    try {
      const txtRows = await withTimeout(dns.resolveTxt(`_afno-verify.${rawDomain}`), 4_500);
      const flat = txtRows.map((parts) => parts.join('').trim());
      details.txtFound = flat.slice(0, 6);
      records.txt = flat.some((v) => v === verifyToken || v.includes(verifyToken)) ? 'verified' : 'mismatch';
    } catch (err) {
      records.txt = err instanceof Error && err.message === 'TIMEOUT' ? 'timeout' : 'missing';
    }

    try {
      const cnames = await withTimeout(dns.resolveCname(`drive.${rawDomain}`), 4_500);
      details.cnameFound = cnames.slice(0, 4);
      const targetSuffix = `custom.${expectedTarget}`.toLowerCase();
      records.cname = cnames.some((c) => c.toLowerCase().replace(/\.$/, '') === targetSuffix) ? 'verified' : 'mismatch';
    } catch (err) {
      records.cname = err instanceof Error && err.message === 'TIMEOUT' ? 'timeout' : 'missing';
    }

    try {
      const mxs = await withTimeout(dns.resolveMx(rawDomain), 4_500);
      details.mxFound = mxs.map((m) => m.exchange).slice(0, 4);
      const mxTarget = `mail.${expectedTarget}`.toLowerCase();
      records.mx = mxs.some((m) => m.exchange.toLowerCase().replace(/\.$/, '') === mxTarget) ? 'verified' : 'mismatch';
    } catch (err) {
      records.mx = err instanceof Error && err.message === 'TIMEOUT' ? 'timeout' : 'missing';
    }

    try {
      const target = await resolvePublicHttpsTarget(`https://${rawDomain}/.well-known/afno-identity`);
      const resp = await pinnedHttpsGetText(target);
      records.wellKnown =
        resp.status >= 200 && resp.status < 300
          ? resp.body.includes(verifyToken)
            ? 'verified'
            : 'mismatch'
          : 'missing';
    } catch (err) {
      records.wellKnown = err instanceof Error && err.message === 'TIMEOUT' ? 'timeout' : 'missing';
    }

    const verified = records.txt === 'verified' || records.wellKnown === 'verified';
    const routingReady = records.cname === 'verified' || records.mx === 'verified';
    const message = verified
      ? routingReady
        ? 'Domain ownership and mail/drive routing verified.'
        : 'Ownership verified via TXT or .well-known. Routing CNAME/MX optional for local mode.'
      : 'Ownership record not found yet. Publish _afno-verify TXT or /.well-known/afno-identity and retry.';

    res.json({ ok: true, verified, domain: rawDomain, checkedAt: Date.now(), message, records, details });
  });

  // Paired Devices & Live Remote Revocation
  app.get('/v1/devices', readLimiter, requireVaultQueryAuth, (req: Request, res: Response) => {
    const vaultId = sanitizeSegment(req.query.vaultId);
    if (!vaultId) {
      res.status(400).json({ error: 'Provide a valid vaultId query parameter.' });
      return;
    }
    res.json({ devices: store.listDevices(vaultId) });
  });

  app.post('/v1/devices', writeLimiter, jsonTiny, requireVaultBodyAuth, (req: Request, res: Response) => {
    const body = stripForbiddenKeys(req.body) as {
      vaultId?: unknown;
      deviceId?: unknown;
      label?: unknown;
      platform?: unknown;
      status?: unknown;
    } | null;
    const vaultId = sanitizeSegment(body?.vaultId);
    const deviceId = sanitizeSegment(body?.deviceId);
    if (!vaultId || !deviceId) {
      res.status(400).json({ error: 'Invalid vaultId or deviceId.' });
      return;
    }
    const status =
      body?.status === 'pending' || body?.status === 'revoked' ? body.status : 'active';
    const now = Date.now();
    const record = store.upsertDevice({
      vaultId,
      deviceId,
      label: typeof body?.label === 'string' && body.label.trim() ? body.label.trim() : 'Afno Device',
      platform: typeof body?.platform === 'string' && body.platform.trim() ? body.platform.trim() : 'Web',
      status,
      pairedAt: now,
      lastSeenAt: now,
    });
    res.status(201).json({ ok: true, device: record });
  });

  app.post('/v1/devices/:deviceId/revoke', writeLimiter, jsonTiny, requireVaultBodyAuth, (req: Request, res: Response) => {
    const deviceId = sanitizeSegment(req.params.deviceId);
    const body = stripForbiddenKeys(req.body) as { vaultId?: unknown } | null;
    const vaultId = sanitizeSegment(body?.vaultId ?? req.query.vaultId);
    if (!vaultId || !deviceId) {
      res.status(400).json({ error: 'Invalid vaultId or deviceId.' });
      return;
    }
    const updated = store.revokeDevice(vaultId, deviceId);
    wsHub.broadcastVaultEvent(vaultId, {
      type: 'device:revoked',
      deviceId,
    });
    res.json({ ok: true, deviceId, vaultId, revoked: true, device: updated });
  });

  // Blind Encrypted Dropbox (Async Sealed-Sender v3 Envelopes)
  app.post('/v1/dropbox/:tag', writeLimiter, requireSyncAuth, jsonMedium, (req: Request, res: Response) => {
    const tag = sanitizeSegment(req.params.tag, SAFE_TAG_RE);
    if (!tag) {
      res.status(400).json({ error: 'Invalid recipient routing tag.' });
      return;
    }
    const body = stripForbiddenKeys(req.body) as {
      id?: unknown;
      envelope?: Record<string, unknown>;
      createdAt?: unknown;
    } | null;
    const envelope = body?.envelope;
    const safeId = sanitizeSegment(typeof body?.id === 'string' ? body.id : envelope?.envelopeId);
    if (!safeId || !envelope || !isValidB64String(envelope.ciphertextB64, 1_500_000)) {
      res.status(400).json({ error: 'Malformed sealed envelope payload.' });
      return;
    }
    store.putDropboxItem(tag, {
      id: safeId,
      envelope,
      createdAt: typeof body?.createdAt === 'number' && Number.isFinite(body.createdAt) ? body.createdAt : Date.now(),
      storedAt: Date.now(),
    });
    res.status(201).json({ ok: true, id: safeId });
  });

  app.get('/v1/dropbox/:tag', readLimiter, requireSyncAuth, (req: Request, res: Response) => {
    const tag = sanitizeSegment(req.params.tag, SAFE_TAG_RE);
    if (!tag) {
      res.status(400).json({ error: 'Invalid recipient routing tag.' });
      return;
    }
    res.json({ items: store.getDropboxItems(tag) });
  });

  app.delete('/v1/dropbox/:tag/:id', writeLimiter, requireSyncAuth, (req: Request, res: Response) => {
    const tag = sanitizeSegment(req.params.tag, SAFE_TAG_RE);
    const id = sanitizeSegment(req.params.id);
    if (!tag || !id) {
      res.status(400).json({ error: 'Invalid dropbox item identifier.' });
      return;
    }
    store.deleteDropboxItem(tag, id);
    res.status(204).end();
  });

  // Encrypted Vault Snapshot Backup
  app.put('/v1/backups/:vaultId', writeLimiter, requireVaultParamBackupAuth, jsonLarge, (req: Request, res: Response) => {
    const vaultId = sanitizeSegment(req.params.vaultId);
    const body = stripForbiddenKeys(req.body) as {
      ciphertextB64?: unknown;
      ivB64?: unknown;
      saltB64?: unknown;
    } | null;
    if (
      !vaultId ||
      !body ||
      !isValidB64String(body.ciphertextB64, 34_000_000) ||
      !isValidB64String(body.ivB64, 256) ||
      !isValidB64String(body.saltB64, 256)
    ) {
      res.status(400).json({ error: 'Invalid encrypted backup snapshot.' });
      return;
    }
    const storedAt = store.putBackup(vaultId, JSON.stringify(body));
    res.json({ ok: true, vaultId, storedAt });
  });

  app.get('/v1/backups/:vaultId', readLimiter, requireVaultParamBackupAuth, (req: Request, res: Response) => {
    const vaultId = sanitizeSegment(req.params.vaultId);
    if (!vaultId) {
      res.status(400).json({ error: 'Invalid vault identifier.' });
      return;
    }
    const raw = store.getBackup(vaultId);
    if (!raw) {
      res.status(404).json({ error: 'No backup found for vault.' });
      return;
    }
    res.type('application/json').send(raw);
  });

  // Content-Addressed Encrypted Drive Blob Store
  app.put('/v1/blobs/:vaultId/:blobId', writeLimiter, requireVaultParamSyncAuth, jsonLarge, async (req: Request, res: Response) => {
    const vaultId = sanitizeSegment(req.params.vaultId);
    const blobId = sanitizeSegment(req.params.blobId);
    const body = (req.body ?? {}) as { dataB64?: unknown; sha256?: unknown };
    if (!vaultId || !blobId || !isValidB64String(body.dataB64, 34_000_000)) {
      res.status(400).json({ error: 'Invalid encrypted blob upload.' });
      return;
    }
    const sha256 = typeof body.sha256 === 'string' && /^[a-f0-9]{0,64}$/i.test(body.sha256) ? body.sha256 : '';
    try {
      await store.writeEncryptedBlob(vaultId, blobId, body.dataB64, sha256);
      res.status(201).json({ ok: true, blobId });
    } catch {
      res.status(400).json({ error: 'Invalid storage path.' });
    }
  });

  app.get('/v1/blobs/:vaultId/:blobId', readLimiter, requireVaultParamSyncAuth, async (req: Request, res: Response) => {
    const vaultId = sanitizeSegment(req.params.vaultId);
    const blobId = sanitizeSegment(req.params.blobId);
    if (!vaultId || !blobId) {
      res.status(400).json({ error: 'Invalid blob identifier.' });
      return;
    }
    const raw = await store.readEncryptedBlob(vaultId, blobId);
    if (!raw) {
      res.status(404).json({ error: 'Encrypted blob not found.' });
      return;
    }
    res.type('application/json').send(raw);
  });

  app.delete('/v1/blobs/:vaultId/:blobId', writeLimiter, requireVaultParamSyncAuth, async (req: Request, res: Response) => {
    const vaultId = sanitizeSegment(req.params.vaultId);
    const blobId = sanitizeSegment(req.params.blobId);
    if (!vaultId || !blobId) {
      res.status(400).json({ error: 'Invalid blob identifier.' });
      return;
    }
    try {
      await store.deleteEncryptedBlob(vaultId, blobId);
      res.status(204).end();
    } catch {
      res.status(400).json({ error: 'Invalid storage path.' });
    }
  });

  // Multi-Device Encrypted Delta Sync Ledger with baseSeq Conflict Detection & WS Broadcast
  app.post('/v1/sync/:vaultId/deltas', writeLimiter, requireVaultParamSyncAuth, jsonSync, (req: Request, res: Response) => {
    const vaultId = sanitizeSegment(req.params.vaultId);
    const body = req.body as { deltas?: unknown[] } | undefined;
    if (!vaultId || !body || !Array.isArray(body.deltas)) {
      res.status(400).json({ error: 'Expected deltas array.' });
      return;
    }
    const sanitized: Array<{
      id: string;
      kind: string;
      deviceId: string;
      ivB64: string;
      ciphertextB64: string;
      updatedAt: number;
      baseSeq?: number;
    }> = [];

    for (const item of body.deltas.slice(0, 200)) {
      if (!item || typeof item !== 'object') continue;
      const d = item as Record<string, unknown>;
      const deltaId = sanitizeSegment(d.id, SAFE_DELTA_ID_RE);
      const kind = sanitizeSegment(d.kind, SAFE_KIND_RE);
      if (!deltaId || !kind || !isValidB64String(d.ivB64, 128) || !isValidB64String(d.ciphertextB64, 2_000_000)) {
        continue;
      }
      sanitized.push({
        id: deltaId,
        kind,
        deviceId: typeof d.deviceId === 'string' ? d.deviceId.slice(0, 64) : 'unknown',
        ivB64: d.ivB64,
        ciphertextB64: d.ciphertextB64,
        updatedAt: typeof d.updatedAt === 'number' && Number.isFinite(d.updatedAt) ? d.updatedAt : Date.now(),
        baseSeq: typeof d.baseSeq === 'number' && Number.isFinite(d.baseSeq) ? d.baseSeq : undefined,
      });
    }

    const result = store.appendDeltas(vaultId, sanitized);
    if (result.accepted.length > 0) {
      wsHub.broadcastVaultEvent(vaultId, {
        type: 'sync:updated',
        latestSeq: result.latestSeq,
        acceptedCount: result.accepted.length,
        deviceIds: Array.from(new Set(result.accepted.map((a) => a.deviceId))),
      });
    }
    res.status(201).json({
      ok: true,
      latestSeq: result.latestSeq,
      acceptedCount: result.accepted.length,
      conflicts: result.conflicts,
    });
  });

  app.get('/v1/sync/:vaultId/deltas', readLimiter, requireVaultParamSyncAuth, (req: Request, res: Response) => {
    const vaultId = sanitizeSegment(req.params.vaultId);
    if (!vaultId) {
      res.status(400).json({ error: 'Invalid vault identifier.' });
      return;
    }
    const since = Math.max(0, Math.floor(Number(req.query.since) || 0));
    const result = store.getDeltasSince(vaultId, since);
    res.json(result);
  });

  // Share Capability Registry (Zero-Knowledge Expiry & Revocation)
  app.post('/v1/shares', writeLimiter, requireShareAuth, jsonMedium, (req: Request, res: Response) => {
    const body = req.body as Partial<StoredShareRecord> | undefined;
    const shareId = sanitizeSegment(body?.id);
    if (
      !shareId ||
      !body ||
      !isValidB64String(body.ivB64, 128) ||
      !isValidB64String(body.ciphertextB64, 1_800_000)
    ) {
      res.status(400).json({ error: 'Invalid encrypted share payload.' });
      return;
    }
    const allowedKinds: StoredShareRecord['resourceKind'][] = ['doc', 'drive', 'sheet', 'album', 'file'];
    const resourceKind = allowedKinds.includes(body.resourceKind as StoredShareRecord['resourceKind'])
      ? (body.resourceKind as StoredShareRecord['resourceKind'])
      : 'drive';
    const record: StoredShareRecord = {
      id: shareId,
      resourceKind,
      resourceId: typeof body.resourceId === 'string' ? body.resourceId.slice(0, 128) : shareId,
      role: body.role === 'comment' || body.role === 'edit' ? body.role : 'view',
      expiresAt: typeof body.expiresAt === 'number' && Number.isFinite(body.expiresAt) ? body.expiresAt : undefined,
      revoked: false,
      ivB64: body.ivB64,
      ciphertextB64: body.ciphertextB64,
      name: typeof body.name === 'string' ? body.name.slice(0, 180) : undefined,
      mimeType: typeof body.mimeType === 'string' ? body.mimeType.slice(0, 100) : undefined,
      size: typeof body.size === 'number' && Number.isFinite(body.size) && body.size >= 0 ? body.size : undefined,
      createdAt: Date.now(),
    };
    store.putShare(record);
    res.status(201).json({ ok: true, id: shareId, revoked: false, expiresAt: record.expiresAt });
  });

  app.get('/v1/shares/:shareId', readLimiter, (req: Request, res: Response) => {
    const shareId = sanitizeSegment(req.params.shareId);
    if (!shareId) {
      res.status(400).json({ error: 'Invalid share ID.' });
      return;
    }
    const record = store.getShare(shareId);
    if (!record) {
      res.status(404).json({ error: 'Share link not found.' });
      return;
    }
    if (record.revoked) {
      res.status(410).json({ error: 'This share link has been revoked by the owner.', revoked: true });
      return;
    }
    if (record.expiresAt && record.expiresAt <= Date.now()) {
      res.status(410).json({ error: 'This share link has expired.', expired: true });
      return;
    }
    res.json(record);
  });

  app.post('/v1/shares/:shareId/revoke', writeLimiter, requireShareAuth, (req: Request, res: Response) => {
    const shareId = sanitizeSegment(req.params.shareId);
    if (!shareId) {
      res.status(400).json({ error: 'Invalid share ID.' });
      return;
    }
    store.revokeShare(shareId);
    wsHub.broadcastGlobalEvent({ type: 'share:revoked', shareId });
    res.json({ ok: true, id: shareId, revoked: true });
  });

  // DNS-Pinned SSRF-Hardened External CalDAV / JMAP HTTPS Endpoint Probe
  app.post('/v1/bridge/probe', probeLimiter, requireBridgeAuth, jsonTiny, async (req: Request, res: Response) => {
    const { url } = (req.body ?? {}) as { url?: unknown };
    if (typeof url !== 'string' || !url.trim() || url.length > 512) {
      res.status(400).json({ ok: false, error: 'Provide a valid HTTPS endpoint URL.' });
      return;
    }
    const started = performance.now();
    try {
      const target = await resolvePublicHttpsTarget(url);
      const upstream = await pinnedHttpsOptionsProbe(target, BRIDGE_TIMEOUT_MS);
      res.json({
        ok: true,
        status: upstream.status,
        davHeader: upstream.davHeader,
        allowHeader: upstream.allowHeader,
        latencyMs: Math.round(performance.now() - started),
      });
    } catch (err) {
      res.status(400).json({
        ok: false,
        latencyMs: Math.round(performance.now() - started),
        error: err instanceof Error ? err.message : 'Endpoint probe failed.',
      });
    }
  });

  // Authenticated SSRF-Hardened MCP JSON-RPC 2.0 Relay Proxy
  const ALLOWED_MCP_METHODS = new Set(['initialize', 'notifications/initialized', 'tools/list', 'tools/call', 'resources/list', 'ping']);
  app.post('/v1/mcp/proxy', probeLimiter, requireMcpAuth, jsonMedium, async (req: Request, res: Response) => {
    const raw = stripForbiddenKeys(req.body) as {
      endpoint?: unknown;
      payload?: unknown;
      bearerToken?: unknown;
    } | null;

    if (!raw || typeof raw.endpoint !== 'string' || !raw.endpoint.trim() || raw.endpoint.length > 512) {
      res.status(400).json({ error: 'Provide a valid HTTPS MCP endpoint URL.' });
      return;
    }
    if (MCP_ALLOWLIST.size > 0) {
      let hostAllowed = false;
      try {
        const u = new URL(raw.endpoint.trim());
        hostAllowed = MCP_ALLOWLIST.has(u.hostname.toLowerCase());
      } catch {
        hostAllowed = false;
      }
      if (!hostAllowed) {
        res.status(403).json({ error: 'MCP endpoint host is not in AFNO_MCP_ALLOWLIST.' });
        return;
      }
    }
    const rpc = raw.payload as { jsonrpc?: unknown; method?: unknown; id?: unknown; params?: unknown } | undefined;
    if (
      !rpc ||
      typeof rpc !== 'object' ||
      rpc.jsonrpc !== '2.0' ||
      typeof rpc.method !== 'string' ||
      !ALLOWED_MCP_METHODS.has(rpc.method)
    ) {
      res.status(400).json({ error: 'Only standard MCP JSON-RPC 2.0 methods are permitted.' });
      return;
    }
    const bearerToken =
      typeof raw.bearerToken === 'string' && raw.bearerToken.trim().length > 0 && raw.bearerToken.length <= 2048
        ? raw.bearerToken.trim()
        : undefined;

    try {
      const target = await resolvePublicHttpsTarget(raw.endpoint);
      const upstream = await pinnedHttpsPostJson(target, JSON.stringify(rpc), {
        bearerToken,
        timeoutMs: 12_000,
        maxBytes: 512 * 1024,
      });
      res.status(upstream.status >= 100 && upstream.status < 600 ? upstream.status : 502).json({
        ok: upstream.status >= 200 && upstream.status < 300,
        status: upstream.status,
        contentType: upstream.contentType,
        body: upstream.body,
      });
    } catch (err) {
      res.status(400).json({
        ok: false,
        error: err instanceof Error ? err.message : 'MCP proxy request failed.',
      });
    }
  });

  app.use('/v1', (_req: Request, res: Response) => {
    res.status(404).json({ error: 'API endpoint not found.' });
  });

  if (process.env.NODE_ENV !== 'production') {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distDir, { index: 'index.html' }));
    app.get('*', (_req: Request, res: Response) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  const shutdown = () => {
    wsHub.close();
    server.close(() => {
      store.close();
      process.exit(0);
    });
    setTimeout(() => {
      store.close();
      process.exit(0);
    }, 5_000).unref();
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);

  server.listen(PORT, HOST, () => {
    console.log(`Afno Workspace SQLite sync & app server listening on http://${HOST}:${PORT}`);
  });
}

void startServer();
