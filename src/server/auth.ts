/**
 * @file auth.ts
 * @description Fail-closed Bearer token authentication and principal/scope
 * authorization supporting env AFNO_SYNC_TOKEN (admin principal) and SHA-256
 * hashed, revocable, expiring, optionally vault/device-scoped SQLite api_tokens.
 */

import type { NextFunction, Request, Response } from 'express';
import { constantTimeTokenEqual } from './security';
import type { AfnoSqliteStore } from './sqliteStore';

export interface AuthConfig {
  envSyncToken: string;
  requireAuthEnv: boolean;
  store: AfnoSqliteStore;
  localOnly?: boolean;
}

export interface AuthPrincipal {
  id: string;
  kind: 'env-admin' | 'api-token' | 'local-only';
  label: string;
  scopes: string[];
  vaultIds: string[]; // ['*'] means unrestricted admin access
  deviceId?: string;
  expiresAt?: number;
}

export interface AuthenticatedRequest extends Request {
  principal?: AuthPrincipal;
}

export function isLoopbackHost(host: string): boolean {
  const normalized = host.trim().toLowerCase();
  return normalized === '127.0.0.1' || normalized === 'localhost' || normalized === '::1';
}

export function isAuthEnforced(cfg: AuthConfig): boolean {
  if (cfg.localOnly) return false;
  return Boolean(cfg.envSyncToken || cfg.requireAuthEnv || cfg.store.hasActiveTokens());
}

export function getAuthMode(cfg: AuthConfig): 'token' | 'local-only' | 'dev-open' {
  if (cfg.localOnly) return 'local-only';
  if (isAuthEnforced(cfg)) return 'token';
  return 'dev-open';
}

/**
 * Fails closed in production unless authentication is configured OR an explicit
 * local-only loopback mode is requested.
 */
export function assertSafeStartupAuth(
  cfg: AuthConfig,
  opts: { nodeEnv?: string; host: string }
): void {
  const isProd = (opts.nodeEnv ?? process.env.NODE_ENV) === 'production';
  if (cfg.localOnly) {
    if (!isLoopbackHost(opts.host)) {
      throw new Error(
        `[Afno Security] AFNO_LOCAL_ONLY=true requires a loopback HOST (127.0.0.1, localhost, or ::1), got "${opts.host}".`
      );
    }
    return;
  }

  if (isProd && !isAuthEnforced(cfg)) {
    throw new Error(
      '[Afno Security] Refusing to start in production without authentication. Configure AFNO_SYNC_TOKEN, mint an active SQLite api_token, or explicitly set AFNO_LOCAL_ONLY=true with HOST=127.0.0.1 for local-only use.'
    );
  }
}

export function resolvePresentedPrincipal(cfg: AuthConfig, presented: string): AuthPrincipal | null {
  const token = presented.trim();
  if (!token) return null;

  if (cfg.envSyncToken && constantTimeTokenEqual(cfg.envSyncToken, token)) {
    return {
      id: 'env-admin',
      kind: 'env-admin',
      label: 'Bootstrap Env Token',
      scopes: ['*'],
      vaultIds: ['*'],
    };
  }

  const record = cfg.store.verifyApiTokenPrincipal(token);
  if (!record) return null;

  const scopes = record.scope
    .split(/[\s,]+/)
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  if (scopes.length === 0) {
    scopes.push('sync');
  }

  return {
    id: record.id,
    kind: 'api-token',
    label: record.label,
    scopes,
    vaultIds: record.vaultIds.length > 0 ? record.vaultIds : ['*'],
    deviceId: record.deviceId,
    expiresAt: record.expiresAt,
  };
}

export function verifyPresentedToken(cfg: AuthConfig, presented: string): boolean {
  return resolvePresentedPrincipal(cfg, presented) !== null;
}

export function principalHasScope(principal: AuthPrincipal, requiredScope?: string): boolean {
  if (!requiredScope) return true;
  const req = requiredScope.trim().toLowerCase();
  if (!req) return true;
  if (principal.scopes.includes('*') || principal.scopes.includes('admin')) {
    return true;
  }
  if (principal.scopes.includes(req)) {
    return true;
  }
  // Backward compatibility: legacy 'sync' tokens cover backup/share/bridge unless explicitly restricted
  if (principal.scopes.includes('sync') && (req === 'backup' || req === 'share')) {
    return true;
  }
  return false;
}

export function principalCanAccessVault(principal: AuthPrincipal, vaultId?: string): boolean {
  if (!vaultId) return true;
  if (principal.vaultIds.includes('*')) return true;
  return principal.vaultIds.includes(vaultId);
}

export function principalCanUseDevice(principal: AuthPrincipal, deviceId?: string): boolean {
  if (!deviceId || !principal.deviceId) return true;
  return principal.deviceId === deviceId;
}

export interface RequireAuthOptions {
  scope?: string;
  vaultIdFrom?: (req: Request) => string | undefined;
}

export function createRequireSyncAuth(cfg: AuthConfig, options?: RequireAuthOptions) {
  return (req: AuthenticatedRequest, res: Response, next: NextFunction): void => {
    if (!isAuthEnforced(cfg)) {
      req.principal = {
        id: cfg.localOnly ? 'local-only' : 'dev-open',
        kind: 'local-only',
        label: cfg.localOnly ? 'Local-Only Loopback' : 'Development Unauthenticated',
        scopes: ['*'],
        vaultIds: ['*'],
      };
      next();
      return;
    }

    const authHeader = req.headers.authorization || '';
    const match = authHeader.match(/^Bearer\s+(.+)$/i);
    const presented = match?.[1]?.trim() || '';
    const principal = presented ? resolvePresentedPrincipal(cfg, presented) : null;
    if (!principal) {
      res.status(401).json({ error: 'Unauthorized sync request. Provide a valid Bearer token.' });
      return;
    }

    if (options?.scope && !principalHasScope(principal, options.scope)) {
      res.status(403).json({ error: `Forbidden: token lacks required scope "${options.scope}".` });
      return;
    }

    const requestedVaultId = options?.vaultIdFrom?.(req);
    if (requestedVaultId && !principalCanAccessVault(principal, requestedVaultId)) {
      res.status(403).json({ error: 'Forbidden: token is not authorized for this vault.' });
      return;
    }

    req.principal = principal;
    next();
  };
}
