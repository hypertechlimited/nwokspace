/**
 * @file security.ts
 * @description Shared security primitives for the Afno E2EE sync server:
 * input sanitization, prototype-pollution stripping, constant-time comparison,
 * rate limiting, CORS verification, and DNS-pinned SSRF-hardened HTTPS probes.
 */

import crypto from 'node:crypto';
import dns from 'node:dns/promises';
import https from 'node:https';
import net from 'node:net';
import type { NextFunction, Request, Response } from 'express';

export const SAFE_ID_RE = /^[a-zA-Z0-9._-]{2,96}$/;
export const SAFE_TAG_RE = /^[a-f0-9]{16,64}$/i;
export const SAFE_B64_RE = /^[A-Za-z0-9+/=_-]+$/;
export const SAFE_DELTA_ID_RE = /^[a-zA-Z0-9._:-]{1,128}$/;
export const SAFE_KIND_RE = /^[a-zA-Z]{2,32}$/;

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export const PLATFORM_DOMAIN = 'afno.me';
export const LOCAL_DOMAIN = 'local.afno.me';
export const SERVER_RESERVED_HANDLES = new Set([
  'postmaster', 'abuse', 'hostmaster', 'webmaster', 'mailerdaemon', 'noreply', 'noreplymail',
  'donotreply', 'bounce', 'bounces', 'admin', 'administrator', 'root', 'sysadmin', 'support',
  'help', 'security', 'billing', 'hello', 'info', 'contact', 'team', 'staff', 'afno', 'aafai',
  'demo', 'official', 'verified', 'mail', 'smtp', 'imap', 'pop', 'relay', 'drive', 'docs',
  'photos', 'mcp', 'api', 'cdn', 'www', 'ftp', 'dns', 'ssh', '_',
]);

export function sanitizeSegment(raw: unknown, re = SAFE_ID_RE): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.includes('..') || trimmed.includes('/') || trimmed.includes('\\')) {
    return null;
  }
  return re.test(trimmed) ? trimmed : null;
}

export function isValidB64String(raw: unknown, maxLen: number): raw is string {
  return (
    typeof raw === 'string' &&
    raw.length > 0 &&
    raw.length <= maxLen &&
    SAFE_B64_RE.test(raw)
  );
}

export function stripForbiddenKeys(value: unknown, depth = 0): unknown {
  if (depth > 8 || value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) {
    return value.map((item) => stripForbiddenKeys(item, depth + 1));
  }
  const clean: Record<string, unknown> = Object.create(null);
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (FORBIDDEN_KEYS.has(k)) continue;
    clean[k] = stripForbiddenKeys(v, depth + 1);
  }
  return clean;
}

export function constantTimeTokenEqual(expected: string, actual: string): boolean {
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(actual, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

export function hashApiToken(token: string): string {
  return crypto.createHash('sha256').update(token, 'utf8').digest('hex');
}

interface RateBucket {
  count: number;
  resetAt: number;
}

export function createRateLimiter(maxRequests: number, windowMs: number) {
  const buckets = new Map<string, RateBucket>();
  let lastSweep = Date.now();

  return (req: Request, res: Response, next: NextFunction): void => {
    const now = Date.now();
    if (now - lastSweep > windowMs * 2) {
      lastSweep = now;
      for (const [k, b] of buckets) {
        if (b.resetAt <= now) buckets.delete(k);
      }
    }
    const key = req.ip || req.socket.remoteAddress || 'unknown';
    let bucket = buckets.get(key);
    if (!bucket || bucket.resetAt <= now) {
      bucket = { count: 0, resetAt: now + windowMs };
      buckets.set(key, bucket);
    }
    bucket.count += 1;
    if (bucket.count > maxRequests) {
      const retryAfterSec = Math.max(1, Math.ceil((bucket.resetAt - now) / 1000));
      res.setHeader('Retry-After', String(retryAfterSec));
      res.status(429).json({ error: 'Rate limit exceeded. Try again shortly.' });
      return;
    }
    next();
  };
}

export function isAllowedCorsOrigin(origin: string, req: Request, configuredOrigin: string): boolean {
  if (configuredOrigin && origin === configuredOrigin) return true;
  try {
    const parsedOrigin = new URL(origin);
    const reqHost =
      (req.headers['x-forwarded-host'] as string | undefined)?.split(',')[0]?.trim() ||
      req.headers.host ||
      '';
    if (reqHost && parsedOrigin.host === reqHost) return true;
  } catch {
    return false;
  }
  return false;
}

export function isPrivateOrBlockedIp(ip: string): boolean {
  if (net.isIPv4(ip)) {
    const parts = ip.split('.').map(Number);
    if (parts.length !== 4 || parts.some((p) => Number.isNaN(p) || p < 0 || p > 255)) return true;
    const [a, b] = parts;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    if (a === 198 && (b === 18 || b === 19)) return true;
    if (a >= 224) return true;
    return false;
  }
  if (net.isIPv6(ip)) {
    const norm = ip.toLowerCase();
    if (norm === '::' || norm === '::1') return true;
    if (norm.startsWith('fe80:') || norm.startsWith('fc') || norm.startsWith('fd')) return true;
    if (norm.startsWith('ff')) return true;
    if (norm.startsWith('::ffff:')) {
      return isPrivateOrBlockedIp(norm.slice(7));
    }
    return false;
  }
  return true;
}

export async function resolvePublicHttpsTarget(rawUrl: string): Promise<{
  url: URL;
  pinnedIp: string;
  family: 4 | 6;
}> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error('Enter a valid HTTPS URL.');
  }
  if (parsed.protocol !== 'https:') {
    throw new Error('External bridge endpoints must use https://.');
  }
  if (parsed.username || parsed.password) {
    throw new Error('Credentials in URLs are not permitted.');
  }
  const port = parsed.port ? Number(parsed.port) : 443;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('Invalid destination port.');
  }
  const host = parsed.hostname.toLowerCase();
  if (
    host === 'localhost' ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host === 'metadata.google.internal'
  ) {
    throw new Error('Blocked internal or local hostname.');
  }
  const ipKind = net.isIP(host);
  if (ipKind) {
    if (isPrivateOrBlockedIp(host)) {
      throw new Error('Blocked private or loopback IP address.');
    }
    return { url: parsed, pinnedIp: host, family: ipKind === 6 ? 6 : 4 };
  }
  const records = await dns.lookup(host, { all: true });
  if (!records || records.length === 0) {
    throw new Error('Hostname could not be resolved.');
  }
  for (const rec of records) {
    if (isPrivateOrBlockedIp(rec.address)) {
      throw new Error('Resolved IP falls inside a blocked private network range.');
    }
  }
  const primary = records[0];
  return {
    url: parsed,
    pinnedIp: primary.address,
    family: primary.family === 6 ? 6 : 4,
  };
}

export function pinnedHttpsOptionsProbe(
  target: { url: URL; pinnedIp: string; family: 4 | 6 },
  timeoutMs = 8_000
): Promise<{
  status: number;
  davHeader?: string;
  allowHeader?: string;
}> {
  return new Promise((resolve, reject) => {
    const req = https.request(
      {
        protocol: 'https:',
        hostname: target.url.hostname,
        port: target.url.port ? Number(target.url.port) : 443,
        path: `${target.url.pathname}${target.url.search}` || '/',
        method: 'OPTIONS',
        servername: target.url.hostname,
        rejectUnauthorized: true,
        timeout: timeoutMs,
        headers: {
          Host: target.url.host,
          'User-Agent': 'AfnoWorkspace-BridgeProbe/3.0',
        },
        lookup: (_hostname, _opts, cb) => {
          cb(null, target.pinnedIp, target.family);
        },
      },
      (res) => {
        res.resume();
        resolve({
          status: res.statusCode ?? 0,
          davHeader: typeof res.headers.dav === 'string' ? res.headers.dav : undefined,
          allowHeader: typeof res.headers.allow === 'string' ? res.headers.allow : undefined,
        });
      }
    );
    req.on('timeout', () => {
      req.destroy(new Error('Endpoint probe timed out.'));
    });
    req.on('error', reject);
    req.end();
  });
}

export function pinnedHttpsGetText(
  target: { url: URL; pinnedIp: string; family: 4 | 6 },
  maxBytes = 16_384
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = https.request(
      {
        protocol: 'https:',
        hostname: target.url.hostname,
        port: 443,
        path: `${target.url.pathname}${target.url.search}` || '/',
        method: 'GET',
        servername: target.url.hostname,
        rejectUnauthorized: true,
        timeout: 5_000,
        headers: {
          Host: target.url.host,
          Accept: 'text/plain, application/json, application/jrd+json',
          'User-Agent': 'AfnoWorkspace-DomainVerifier/3.0',
        },
        lookup: (_hostname, _opts, cb) => cb(null, target.pinnedIp, target.family),
      },
      (res) => {
        const chunks: Buffer[] = [];
        let total = 0;
        res.on('data', (chunk: Buffer) => {
          total += chunk.length;
          if (total > maxBytes) {
            res.destroy();
            reject(new Error('Response exceeded size limit.'));
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => {
          resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') });
        });
      }
    );
    req.on('timeout', () => req.destroy(new Error('TIMEOUT')));
    req.on('error', reject);
    req.end();
  });
}

export function pinnedHttpsPostJson(
  target: { url: URL; pinnedIp: string; family: 4 | 6 },
  payload: string,
  options: { bearerToken?: string; timeoutMs?: number; maxBytes?: number } = {}
): Promise<{ status: number; body: string; contentType: string }> {
  const timeoutMs = options.timeoutMs ?? 12_000;
  const maxBytes = options.maxBytes ?? 512 * 1024;
  return new Promise((resolve, reject) => {
    const headers: Record<string, string | number> = {
      Host: target.url.host,
      Accept: 'application/json, text/event-stream',
      'Content-Type': 'application/json',
      'Content-Length': Buffer.byteLength(payload, 'utf8'),
      'User-Agent': 'AfnoWorkspace-McpBridge/1.0',
    };
    if (options.bearerToken) {
      headers.Authorization = `Bearer ${options.bearerToken}`;
    }
    const req = https.request(
      {
        protocol: 'https:',
        hostname: target.url.hostname,
        port: target.url.port ? Number(target.url.port) : 443,
        path: `${target.url.pathname}${target.url.search}` || '/',
        method: 'POST',
        servername: target.url.hostname,
        rejectUnauthorized: true,
        timeout: timeoutMs,
        headers,
        lookup: (_hostname, _opts, cb) => cb(null, target.pinnedIp, target.family),
      },
      (res) => {
        const chunks: Buffer[] = [];
        let total = 0;
        res.on('data', (chunk: Buffer) => {
          total += chunk.length;
          if (total > maxBytes) {
            res.destroy();
            reject(new Error('Upstream MCP response exceeded size limit.'));
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            body: Buffer.concat(chunks).toString('utf8'),
            contentType: typeof res.headers['content-type'] === 'string' ? res.headers['content-type'] : '',
          });
        });
      }
    );
    req.on('timeout', () => req.destroy(new Error('MCP endpoint timed out.')));
    req.on('error', reject);
    req.write(payload);
    req.end();
  });
}

export function isValidPublicDomain(raw: string): boolean {
  const d = raw.trim().toLowerCase();
  if (!d || d.length > 253) return false;
  if (d === 'localhost' || d.endsWith('.local') || d.endsWith('.internal') || d.endsWith('.localhost')) {
    return false;
  }
  if (net.isIP(d)) return false;
  return /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}$/.test(d);
}

export function validateServerHandle(rawHandle: string, rawDomain: string) {
  const domain = (rawDomain || PLATFORM_DOMAIN).trim().toLowerCase().replace(/^@+/, '');
  const clean = (rawHandle || '').trim().toLowerCase().replace(/^@+/, '');
  const local = clean.includes('@') ? clean.split('@')[0] : clean;
  const base = local.split('+')[0];
  const validFormat =
    /^[a-z0-9](?:[a-z0-9]|([._-])(?!\1)){0,28}[a-z0-9]$/.test(base) ||
    /^[a-z0-9]$/.test(base);
  if (!validFormat) {
    return {
      ok: false,
      display: base,
      canonical: base.replace(/[._-]/g, ''),
      domain,
      reason: 'Invalid handle syntax.',
    };
  }
  const canonical = base.replace(/[._-]/g, '');
  if (domain !== LOCAL_DOMAIN && !isValidPublicDomain(domain)) {
    return { ok: false, display: base, canonical, domain, reason: 'Invalid target domain.' };
  }
  if (domain === PLATFORM_DOMAIN) {
    if (SERVER_RESERVED_HANDLES.has(canonical) || SERVER_RESERVED_HANDLES.has(base)) {
      return {
        ok: false,
        display: base,
        canonical,
        domain,
        reason: `Reserved system or brand handle on ${domain}.`,
      };
    }
    if (/^(admin|afno|aafai|support|security)[._-]/.test(base)) {
      return {
        ok: false,
        display: base,
        canonical,
        domain,
        reason: `Protected prefix on ${domain}.`,
      };
    }
    if (canonical.length < 4) {
      return {
        ok: false,
        display: base,
        canonical,
        domain,
        reason: 'Short 1-3 character handles require linking to a verified brand handle.',
      };
    }
  }
  return { ok: true, display: base, canonical, domain };
}

export async function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_, reject) => {
        timer = setTimeout(() => reject(new Error('TIMEOUT')), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
