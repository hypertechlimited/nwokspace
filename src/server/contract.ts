/**
 * @file contract.ts
 * @description Single versioned contract manifest driving /v1/health,
 * /v1/capabilities, documentation, and backend parity verification.
 */

export const SERVICE_NAME = 'afno-sync-server';
export const SERVER_VERSION = '3.1.0';
export const PROTOCOL_VERSION = '3.1';

export const RETENTION_LIMITS = {
  maxDropboxPerTag: 200,
  maxDeltasPerVault: 5000,
  maxRoomPeers: 32,
  maxRoomsPerSocket: 16,
  wsRateWindowMs: 5000,
  wsRateMaxMsgs: 80,
  wsMaxPayloadBytes: 2 * 1024 * 1024,
  wsAuthTimeoutMs: 5000,
} as const;

export interface RouteContractEntry {
  method: 'GET' | 'POST' | 'PUT' | 'DELETE' | 'WS';
  path: string;
  auth: 'public' | 'bearer' | 'ws-first-frame';
  scope?: string;
  resourceBinding?: 'none' | 'vaultId' | 'deviceId' | 'tag' | 'shareId';
  group: 'core' | 'tokens' | 'handles' | 'directory' | 'domains' | 'devices' | 'dropbox' | 'backups' | 'blobs' | 'sync' | 'shares' | 'bridge' | 'mcp' | 'ws';
  notes: string;
}

export const API_ROUTE_MATRIX: readonly RouteContractEntry[] = [
  { method: 'GET', path: '/v1/health', auth: 'public', group: 'core', notes: 'Operational health facts only; no unproven zero-knowledge claim.' },
  { method: 'GET', path: '/v1/capabilities', auth: 'public', group: 'core', notes: 'Versioned route groups, retention limits, and auth mode.' },
  { method: 'GET', path: '/v1/tokens', auth: 'bearer', scope: 'admin', group: 'tokens', notes: 'List hashed revocable API tokens (metadata only).' },
  { method: 'POST', path: '/v1/tokens', auth: 'bearer', scope: 'admin', group: 'tokens', notes: 'Mint scoped revocable API token.' },
  { method: 'DELETE', path: '/v1/tokens/:tokenId', auth: 'bearer', scope: 'admin', group: 'tokens', notes: 'Revoke API token.' },
  { method: 'GET', path: '/v1/handles/check', auth: 'public', group: 'handles', notes: 'Handle availability & dot-collision check.' },
  { method: 'POST', path: '/v1/handles/claim', auth: 'public', group: 'handles', notes: 'PoW-gated handle registration.' },
  { method: 'GET', path: '/v1/handles/resolve', auth: 'public', group: 'handles', notes: 'Public claimed handle resolution.' },
  { method: 'POST', path: '/v1/handles/discoverability', auth: 'public', group: 'handles', notes: 'Signed discoverability update for handle.' },
  { method: 'GET', path: '/v1/directory/lookup', auth: 'public', group: 'directory', notes: 'SSRF-hardened exact-match directory lookup.' },
  { method: 'POST', path: '/v1/domains/verify', auth: 'public', group: 'domains', notes: 'Custom domain TXT / .well-known verifier.' },
  { method: 'GET', path: '/v1/devices', auth: 'bearer', scope: 'sync', resourceBinding: 'vaultId', group: 'devices', notes: 'List paired devices for authorized vault.' },
  { method: 'POST', path: '/v1/devices', auth: 'bearer', scope: 'sync', resourceBinding: 'vaultId', group: 'devices', notes: 'Register or heartbeat paired device.' },
  { method: 'POST', path: '/v1/devices/:deviceId/revoke', auth: 'bearer', scope: 'sync', resourceBinding: 'vaultId', group: 'devices', notes: 'Revoke paired device and broadcast event.' },
  { method: 'POST', path: '/v1/dropbox/:tag', auth: 'bearer', scope: 'sync', resourceBinding: 'tag', group: 'dropbox', notes: 'Store sealed-sender envelope (trimmed to 200 per tag).' },
  { method: 'GET', path: '/v1/dropbox/:tag', auth: 'bearer', scope: 'sync', resourceBinding: 'tag', group: 'dropbox', notes: 'Fetch queued sealed envelopes.' },
  { method: 'DELETE', path: '/v1/dropbox/:tag/:id', auth: 'bearer', scope: 'sync', resourceBinding: 'tag', group: 'dropbox', notes: 'Delete acknowledged sealed envelope.' },
  { method: 'PUT', path: '/v1/backups/:vaultId', auth: 'bearer', scope: 'backup', resourceBinding: 'vaultId', group: 'backups', notes: 'Store encrypted vault snapshot.' },
  { method: 'GET', path: '/v1/backups/:vaultId', auth: 'bearer', scope: 'backup', resourceBinding: 'vaultId', group: 'backups', notes: 'Fetch encrypted vault snapshot.' },
  { method: 'PUT', path: '/v1/blobs/:vaultId/:blobId', auth: 'bearer', scope: 'sync', resourceBinding: 'vaultId', group: 'blobs', notes: 'Store encrypted Drive blob (fsync + metadata commit).' },
  { method: 'GET', path: '/v1/blobs/:vaultId/:blobId', auth: 'bearer', scope: 'sync', resourceBinding: 'vaultId', group: 'blobs', notes: 'Fetch encrypted Drive blob.' },
  { method: 'DELETE', path: '/v1/blobs/:vaultId/:blobId', auth: 'bearer', scope: 'sync', resourceBinding: 'vaultId', group: 'blobs', notes: 'Idempotently delete encrypted Drive blob.' },
  { method: 'POST', path: '/v1/sync/:vaultId/deltas', auth: 'bearer', scope: 'sync', resourceBinding: 'vaultId', group: 'sync', notes: 'Append encrypted deltas with baseSeq conflict check (rolling 5,000).' },
  { method: 'GET', path: '/v1/sync/:vaultId/deltas', auth: 'bearer', scope: 'sync', resourceBinding: 'vaultId', group: 'sync', notes: 'Read encrypted deltas since cursor.' },
  { method: 'POST', path: '/v1/shares', auth: 'bearer', scope: 'share', group: 'shares', notes: 'Create encrypted share capability.' },
  { method: 'GET', path: '/v1/shares/:shareId', auth: 'public', resourceBinding: 'shareId', group: 'shares', notes: 'Public bearer-link retrieval (encrypted payload only; high-entropy ID).' },
  { method: 'POST', path: '/v1/shares/:shareId/revoke', auth: 'bearer', scope: 'share', resourceBinding: 'shareId', group: 'shares', notes: 'Revoke share capability and broadcast event.' },
  { method: 'POST', path: '/v1/bridge/probe', auth: 'bearer', scope: 'bridge', group: 'bridge', notes: 'SSRF-hardened HTTPS OPTIONS probe.' },
  { method: 'POST', path: '/v1/mcp/proxy', auth: 'bearer', scope: 'mcp', group: 'mcp', notes: 'Authenticated, SSRF-hardened MCP JSON-RPC 2.0 relay with optional host allowlist.' },
  { method: 'WS', path: '/v1/ws', auth: 'ws-first-frame', resourceBinding: 'vaultId', group: 'ws', notes: 'First-frame authenticated CRDT/Talk relay with rate, room, and vault authorization.' },
];

export interface HealthBuildOptions {
  authRequired: boolean;
  authMode: 'token' | 'local-only' | 'dev-open';
  synchronousMode: 'FULL' | 'NORMAL';
  schemaVersion: number;
  buildId?: string;
  capabilities?: Partial<Record<'handlesApi' | 'dnsVerifier' | 'devicesApi' | 'tokensApi' | 'directoryApi' | 'mcpProxy' | 'bridgeProbe' | 'wsRelay', boolean>>;
}

export function buildHealthPayload(opts: HealthBuildOptions) {
  const capabilities = {
    handlesApi: true,
    dnsVerifier: true,
    devicesApi: true,
    tokensApi: true,
    directoryApi: true,
    bridgeProbe: true,
    mcpProxy: true,
    wsRelay: true,
    ...opts.capabilities,
  };

  return {
    ok: true,
    service: SERVICE_NAME,
    version: SERVER_VERSION,
    protocolVersion: PROTOCOL_VERSION,
    buildId: opts.buildId || process.env.AFNO_BUILD_ID || 'dev-local',
    storage: 'sqlite' as const,
    synchronousMode: opts.synchronousMode,
    schemaVersion: opts.schemaVersion,
    authRequired: opts.authRequired,
    authMode: opts.authMode,
    wsReady: capabilities.wsRelay,
    // Keep legacy capability flags derived from one manifest for compatibility
    handlesApi: capabilities.handlesApi,
    dnsVerifier: capabilities.dnsVerifier,
    devicesApi: capabilities.devicesApi,
    tokensApi: capabilities.tokensApi,
    directoryApi: capabilities.directoryApi,
    capabilities,
    retentionLimits: RETENTION_LIMITS,
    threatModelNote:
      'Operational facts only. Server observes IP, timing, sizes, routing tags, handles, and device IDs. Content confidentiality relies on client-side encryption documented in the threat model.',
  };
}
