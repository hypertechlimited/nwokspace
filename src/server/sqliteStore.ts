/**
 * @file sqliteStore.ts
 * @description Durable SQLite (WAL mode) persistence layer for the Afno E2EE sync server.
 *
 * Security invariants:
 * - Strictly parameterized prepared statements (`?` bindings) everywhere.
 * - WAL journal mode + busy timeout + foreign keys for concurrent durability.
 * - Encrypted blob payloads stay strictly confined inside AFNO_DATA_DIR/blobs
 *   via canonical realpath + symlink escape guards.
 * - Automatic one-time migration of legacy flat JSON files if present.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import Database from 'better-sqlite3';

export interface StoredHandleClaim {
  canonical: string;
  display: string;
  domain: string;
  handle: string;
  fingerprint: string;
  keySuite: 'ed25519-x25519' | 'ecdsa-ecdh-p256';
  powNonce: number;
  powHash: string;
  claimedAt: number;
  discoverable?: boolean;
  signingPublicJwk?: JsonWebKey;
  exchangePublicJwk?: JsonWebKey;
}

export interface StoredDeltaRecord {
  seq: number;
  id: string;
  kind: string;
  deviceId: string;
  ivB64: string;
  ciphertextB64: string;
  updatedAt: number;
  baseSeq?: number;
}

export interface DeltaConflictRecord {
  id: string;
  kind: string;
  clientBaseSeq: number;
  serverSeq: number;
  serverDeviceId: string;
  serverUpdatedAt: number;
  serverDelta: StoredDeltaRecord;
}

export interface StoredShareRecord {
  id: string;
  resourceKind: 'doc' | 'drive' | 'sheet' | 'album' | 'file';
  resourceId: string;
  role: 'view' | 'comment' | 'edit';
  expiresAt?: number;
  revoked: boolean;
  ivB64: string;
  ciphertextB64: string;
  name?: string;
  mimeType?: string;
  size?: number;
  createdAt: number;
}

export interface StoredDeviceRecord {
  vaultId: string;
  deviceId: string;
  label: string;
  platform: string;
  status: 'pending' | 'active' | 'revoked';
  pairedAt: number;
  lastSeenAt: number;
  revokedAt?: number;
}

export interface StoredApiTokenMeta {
  id: string;
  label: string;
  prefix: string;
  scope: string;
  vaultIds: string[];
  deviceId?: string;
  expiresAt?: number;
  createdAt: number;
  lastUsedAt?: number;
  revokedAt?: number;
}

export interface LegacyMigrationReport {
  completed: boolean;
  imported: number;
  errors: Array<{ file: string; reason: string }>;
}

export interface BlobReconciliationReport {
  ok: boolean;
  checkedRows: number;
  missingBlobs: string[];
  orphanFiles: string[];
  mismatchedHashes: string[];
}

export interface SqliteStoreOptions {
  synchronousMode?: 'FULL' | 'NORMAL';
  allowIncompleteLegacyMigration?: boolean;
}

export interface StoredDropboxItem {
  id: string;
  envelope: unknown;
  createdAt: number;
  storedAt: number;
}

export class AfnoSqliteStore {
  public readonly db: Database.Database;
  public readonly dataRoot: string;
  public readonly dbPath: string;
  public readonly synchronousMode: 'FULL' | 'NORMAL';
  public schemaVersion = 0;
  public legacyMigrationReport: LegacyMigrationReport = { completed: true, imported: 0, errors: [] };
  private readonly blobsDir: string;

  constructor(dataRoot: string, explicitDbPath?: string, opts?: SqliteStoreOptions) {
    this.dataRoot = path.resolve(dataRoot);
    fs.mkdirSync(this.dataRoot, { recursive: true, mode: 0o700 });
    this.blobsDir = path.join(this.dataRoot, 'blobs');
    fs.mkdirSync(this.blobsDir, { recursive: true, mode: 0o700 });

    this.dbPath = explicitDbPath ? path.resolve(explicitDbPath) : path.join(this.dataRoot, 'afno.sqlite');
    fs.mkdirSync(path.dirname(this.dbPath), { recursive: true, mode: 0o700 });

    const envSync = String(process.env.AFNO_SQLITE_SYNC || '').toUpperCase();
    const defaultSync: 'FULL' | 'NORMAL' = process.env.NODE_ENV === 'production' ? 'FULL' : 'NORMAL';
    this.synchronousMode =
      opts?.synchronousMode ?? (envSync === 'FULL' || envSync === 'NORMAL' ? envSync : defaultSync);

    this.db = new Database(this.dbPath);
    this.db.pragma('journal_mode = WAL');
    this.db.pragma('foreign_keys = ON');
    this.db.pragma('busy_timeout = 5000');
    this.db.pragma(`synchronous = ${this.synchronousMode}`);

    this.initSchema();
    this.legacyMigrationReport = this.migrateLegacyJsonIfNeeded();
  }

  private initSchema(): void {
    this.db.exec(`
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
        claimed_at INTEGER NOT NULL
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
      CREATE INDEX IF NOT EXISTS idx_blind_drops_tag_stored ON blind_drops (tag, stored_at DESC);

      CREATE TABLE IF NOT EXISTS meta_blobs (
        vault_id TEXT NOT NULL,
        blob_id TEXT NOT NULL,
        sha256 TEXT NOT NULL,
        size_bytes INTEGER NOT NULL,
        stored_at INTEGER NOT NULL,
        PRIMARY KEY (vault_id, blob_id)
      );

      CREATE TABLE IF NOT EXISTS schema_flags (
        flag TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS schema_migrations (
        version INTEGER PRIMARY KEY,
        name TEXT NOT NULL,
        checksum TEXT NOT NULL,
        applied_at INTEGER NOT NULL
      );
    `);

    const applyMigration = (version: number, name: string, sql: string, fn?: () => void) => {
      const existing = this.db
        .prepare('SELECT version FROM schema_migrations WHERE version = ?')
        .get(version) as { version: number } | undefined;
      if (existing) return;

      const checksum = crypto.createHash('sha256').update(`${version}:${name}:${sql}`).digest('hex').slice(0, 16);
      const tx = this.db.transaction(() => {
        if (fn) {
          fn();
        } else if (sql.trim()) {
          this.db.exec(sql);
        }
        this.db
          .prepare('INSERT INTO schema_migrations (version, name, checksum, applied_at) VALUES (?, ?, ?, ?)')
          .run(version, name, checksum, Date.now());
      });
      tx();
    };

    const hasColumn = (table: string, col: string): boolean => {
      const cols = this.db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
      return cols.some((c) => c.name === col);
    };

    applyMigration(1, 'base_schema_v1', '');
    applyMigration(2, 'handle_discovery_columns', 'claimed_handles discovery', () => {
      if (!hasColumn('claimed_handles', 'discoverable')) {
        this.db.exec('ALTER TABLE claimed_handles ADD COLUMN discoverable INTEGER NOT NULL DEFAULT 0');
      }
      if (!hasColumn('claimed_handles', 'signing_public_jwk')) {
        this.db.exec('ALTER TABLE claimed_handles ADD COLUMN signing_public_jwk TEXT');
      }
      if (!hasColumn('claimed_handles', 'exchange_public_jwk')) {
        this.db.exec('ALTER TABLE claimed_handles ADD COLUMN exchange_public_jwk TEXT');
      }
    });
    applyMigration(3, 'api_token_principal_scoping', 'api_tokens scoping', () => {
      if (!hasColumn('api_tokens', 'vault_ids_json')) {
        this.db.exec(`ALTER TABLE api_tokens ADD COLUMN vault_ids_json TEXT NOT NULL DEFAULT '["*"]'`);
      }
      if (!hasColumn('api_tokens', 'device_id')) {
        this.db.exec('ALTER TABLE api_tokens ADD COLUMN device_id TEXT');
      }
      if (!hasColumn('api_tokens', 'expires_at')) {
        this.db.exec('ALTER TABLE api_tokens ADD COLUMN expires_at INTEGER');
      }
    });
    applyMigration(4, 'meta_blobs_state', 'meta_blobs state', () => {
      if (!hasColumn('meta_blobs', 'state')) {
        this.db.exec(`ALTER TABLE meta_blobs ADD COLUMN state TEXT NOT NULL DEFAULT 'committed'`);
      }
    });

    const maxVer = this.db
      .prepare('SELECT MAX(version) as v FROM schema_migrations')
      .get() as { v: number | null } | undefined;
    this.schemaVersion = maxVer?.v ?? 0;
  }

  private migrateLegacyJsonIfNeeded(): LegacyMigrationReport {
    const done = this.db
      .prepare('SELECT value FROM schema_flags WHERE flag = ?')
      .get('legacy_json_migrated') as { value: string } | undefined;
    if (done) {
      return { completed: true, imported: 0, errors: [] };
    }

    const errors: Array<{ file: string; reason: string }> = [];
    let imported = 0;

    const tx = this.db.transaction(() => {
      // 1. handles.json
      const handlesPath = path.join(this.dataRoot, 'handles.json');
      if (fs.existsSync(handlesPath)) {
        try {
          const parsed = JSON.parse(fs.readFileSync(handlesPath, 'utf8')) as Record<string, StoredHandleClaim>;
          const stmt = this.db.prepare(`
            INSERT OR IGNORE INTO claimed_handles
              (composite_key, canonical, display, domain, handle, fingerprint, key_suite, pow_nonce, pow_hash, claimed_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          `);
          for (const [key, claim] of Object.entries(parsed)) {
            if (!claim || typeof claim.handle !== 'string') {
              errors.push({ file: 'handles.json', reason: `Invalid claim entry for key ${key}` });
              continue;
            }
            stmt.run(
              key,
              claim.canonical,
              claim.display,
              claim.domain,
              claim.handle,
              claim.fingerprint,
              claim.keySuite || 'ed25519-x25519',
              claim.powNonce || 0,
              claim.powHash || '',
              claim.claimedAt || Date.now()
            );
            imported += 1;
          }
        } catch (err) {
          errors.push({ file: 'handles.json', reason: err instanceof Error ? err.message : 'Parse error' });
        }
      }

      // 2. shares/*.json
      const sharesDir = path.join(this.dataRoot, 'shares');
      if (fs.existsSync(sharesDir)) {
        const stmt = this.db.prepare(`
          INSERT OR IGNORE INTO share_capabilities
            (id, resource_kind, resource_id, role, expires_at, revoked, iv_b64, ciphertext_b64, name, mime_type, size, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `);
        for (const f of fs.readdirSync(sharesDir)) {
          if (!f.endsWith('.json')) continue;
          try {
            const s = JSON.parse(fs.readFileSync(path.join(sharesDir, f), 'utf8')) as StoredShareRecord;
            if (!s?.id || !s?.ivB64 || !s?.ciphertextB64) {
              errors.push({ file: `shares/${f}`, reason: 'Missing required share fields' });
              continue;
            }
            stmt.run(
              s.id,
              s.resourceKind || 'drive',
              s.resourceId || s.id,
              s.role || 'view',
              s.expiresAt ?? null,
              s.revoked ? 1 : 0,
              s.ivB64,
              s.ciphertextB64,
              s.name ?? null,
              s.mimeType ?? null,
              s.size ?? null,
              s.createdAt || Date.now()
            );
            imported += 1;
          } catch (err) {
            errors.push({ file: `shares/${f}`, reason: err instanceof Error ? err.message : 'Parse error' });
          }
        }
      }

      // 3. backups/*.json
      const backupsDir = path.join(this.dataRoot, 'backups');
      if (fs.existsSync(backupsDir)) {
        const stmt = this.db.prepare(`
          INSERT OR IGNORE INTO encrypted_backups (vault_id, payload_json, updated_at)
          VALUES (?, ?, ?)
        `);
        for (const f of fs.readdirSync(backupsDir)) {
          if (!f.endsWith('.json')) continue;
          const vaultId = f.slice(0, -5);
          try {
            const raw = fs.readFileSync(path.join(backupsDir, f), 'utf8');
            JSON.parse(raw);
            stmt.run(vaultId, raw, Date.now());
            imported += 1;
          } catch (err) {
            errors.push({ file: `backups/${f}`, reason: err instanceof Error ? err.message : 'Parse error' });
          }
        }
      }

      // 4. sync/*.json
      const syncDir = path.join(this.dataRoot, 'sync');
      if (fs.existsSync(syncDir)) {
        const ctrStmt = this.db.prepare('INSERT OR REPLACE INTO sync_counters (vault_id, next_seq) VALUES (?, ?)');
        const insStmt = this.db.prepare(`
          INSERT OR IGNORE INTO sync_deltas
            (vault_id, seq, id, kind, device_id, iv_b64, ciphertext_b64, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        `);
        for (const f of fs.readdirSync(syncDir)) {
          if (!f.endsWith('.json')) continue;
          const vaultId = f.slice(0, -5);
          try {
            const ledger = JSON.parse(fs.readFileSync(path.join(syncDir, f), 'utf8')) as {
              nextSeq?: number;
              deltas?: StoredDeltaRecord[];
            };
            const maxSeq = Math.max(
              Number(ledger.nextSeq) || 1,
              ...(Array.isArray(ledger.deltas) ? ledger.deltas.map((d) => (d.seq || 0) + 1) : [1])
            );
            ctrStmt.run(vaultId, maxSeq);
            if (Array.isArray(ledger.deltas)) {
              for (const d of ledger.deltas) {
                if (!d?.id || !d?.ivB64 || !d?.ciphertextB64) {
                  errors.push({ file: `sync/${f}`, reason: 'Invalid delta record' });
                  continue;
                }
                insStmt.run(
                  vaultId,
                  d.seq || 1,
                  d.id,
                  d.kind || 'doc',
                  d.deviceId || 'unknown',
                  d.ivB64,
                  d.ciphertextB64,
                  d.updatedAt || Date.now()
                );
                imported += 1;
              }
            }
          } catch (err) {
            errors.push({ file: `sync/${f}`, reason: err instanceof Error ? err.message : 'Parse error' });
          }
        }
      }

      // 5. dropbox/*.json
      const dropDir = path.join(this.dataRoot, 'dropbox');
      if (fs.existsSync(dropDir)) {
        const stmt = this.db.prepare(`
          INSERT OR IGNORE INTO blind_drops (tag, id, envelope_json, created_at, stored_at)
          VALUES (?, ?, ?, ?, ?)
        `);
        for (const f of fs.readdirSync(dropDir)) {
          if (!f.endsWith('.json')) continue;
          const tag = f.slice(0, -5);
          try {
            const list = JSON.parse(fs.readFileSync(path.join(dropDir, f), 'utf8')) as StoredDropboxItem[];
            if (Array.isArray(list)) {
              for (const item of list) {
                if (!item?.id) {
                  errors.push({ file: `dropbox/${f}`, reason: 'Missing dropbox item id' });
                  continue;
                }
                stmt.run(
                  tag,
                  item.id,
                  JSON.stringify(item.envelope ?? {}),
                  item.createdAt || Date.now(),
                  item.storedAt || Date.now()
                );
                imported += 1;
              }
            }
          } catch (err) {
            errors.push({ file: `dropbox/${f}`, reason: err instanceof Error ? err.message : 'Parse error' });
          }
        }
      }

      // Never mark migration complete when any legacy record failed to parse/import
      if (errors.length === 0) {
        this.db
          .prepare('INSERT OR REPLACE INTO schema_flags (flag, value) VALUES (?, ?)')
          .run('legacy_json_migrated', JSON.stringify({ completedAt: Date.now(), imported }));
      } else {
        this.db
          .prepare('INSERT OR REPLACE INTO schema_flags (flag, value) VALUES (?, ?)')
          .run('legacy_json_migration_errors', JSON.stringify({ at: Date.now(), imported, errors }));
      }
    });

    tx();
    return { completed: errors.length === 0, imported, errors };
  }

  public async safeResolveBlobPath(vaultId: string, blobId: string): Promise<string> {
    const realRoot = await fsp.realpath(this.blobsDir);
    const target = path.resolve(realRoot, vaultId, `${blobId}.json`);
    const boundary = realRoot.endsWith(path.sep) ? realRoot : `${realRoot}${path.sep}`;
    if (!target.startsWith(boundary)) {
      throw new Error('Blob path traversal blocked.');
    }
    const parent = path.dirname(target);
    try {
      const realParent = await fsp.realpath(parent);
      if (realParent !== realRoot && !realParent.startsWith(boundary)) {
        throw new Error('Blob symlink escape blocked.');
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
        throw err;
      }
    }
    return target;
  }

  public async writeEncryptedBlob(
    vaultId: string,
    blobId: string,
    dataB64: string,
    sha256: string
  ): Promise<void> {
    const blobFile = await this.safeResolveBlobPath(vaultId, blobId);
    await fsp.mkdir(path.dirname(blobFile), { recursive: true, mode: 0o700 });
    const tmp = `${blobFile}.${crypto.randomBytes(6).toString('hex')}.tmp`;
    const now = Date.now();
    const sizeBytes = Buffer.byteLength(dataB64, 'utf8');

    // Journal pending metadata state before writing file so interrupted writes are detectable
    this.db
      .prepare(`
        INSERT INTO meta_blobs (vault_id, blob_id, sha256, size_bytes, stored_at, state)
        VALUES (?, ?, ?, ?, ?, 'pending')
        ON CONFLICT(vault_id, blob_id) DO UPDATE SET
          sha256 = excluded.sha256,
          size_bytes = excluded.size_bytes,
          stored_at = excluded.stored_at,
          state = 'pending'
      `)
      .run(vaultId, blobId, sha256, sizeBytes, now);

    const payload = JSON.stringify({ blobId, sha256, dataB64, storedAt: now });
    const fh = await fsp.open(tmp, 'w', 0o600);
    try {
      await fh.writeFile(payload, 'utf8');
      await fh.sync();
    } finally {
      await fh.close();
    }
    await fsp.rename(tmp, blobFile);

    this.db
      .prepare(`UPDATE meta_blobs SET state = 'committed', stored_at = ? WHERE vault_id = ? AND blob_id = ?`)
      .run(now, vaultId, blobId);
  }

  public async readEncryptedBlob(vaultId: string, blobId: string): Promise<string | null> {
    try {
      const row = this.db
        .prepare(`SELECT state FROM meta_blobs WHERE vault_id = ? AND blob_id = ?`)
        .get(vaultId, blobId) as { state?: string } | undefined;
      if (row && row.state === 'tombstoned') return null;
      const blobFile = await this.safeResolveBlobPath(vaultId, blobId);
      return await fsp.readFile(blobFile, 'utf8');
    } catch {
      return null;
    }
  }

  public async deleteEncryptedBlob(vaultId: string, blobId: string): Promise<void> {
    const blobFile = await this.safeResolveBlobPath(vaultId, blobId);
    this.db
      .prepare(`UPDATE meta_blobs SET state = 'tombstoned' WHERE vault_id = ? AND blob_id = ?`)
      .run(vaultId, blobId);
    await fsp.rm(blobFile, { force: true });
    this.db.prepare('DELETE FROM meta_blobs WHERE vault_id = ? AND blob_id = ?').run(vaultId, blobId);
  }

  public async reconcileBlobs(): Promise<BlobReconciliationReport> {
    const rows = this.db
      .prepare(`SELECT vault_id, blob_id, sha256, state FROM meta_blobs`)
      .all() as Array<{ vault_id: string; blob_id: string; sha256: string; state: string }>;

    const expectedPaths = new Set<string>();
    const missingBlobs: string[] = [];
    const mismatchedHashes: string[] = [];

    for (const row of rows) {
      if (row.state === 'tombstoned') continue;
      const rel = `${row.vault_id}/${row.blob_id}.json`;
      expectedPaths.add(rel);
      try {
        const p = await this.safeResolveBlobPath(row.vault_id, row.blob_id);
        if (!fs.existsSync(p)) {
          missingBlobs.push(rel);
          continue;
        }
        if (row.sha256) {
          const parsed = JSON.parse(await fsp.readFile(p, 'utf8')) as { sha256?: string };
          if (parsed.sha256 && parsed.sha256 !== row.sha256) {
            mismatchedHashes.push(rel);
          }
        }
      } catch {
        missingBlobs.push(rel);
      }
    }

    const orphanFiles: string[] = [];
    if (fs.existsSync(this.blobsDir)) {
      const walk = (dir: string) => {
        for (const item of fs.readdirSync(dir, { withFileTypes: true })) {
          const full = path.join(dir, item.name);
          if (item.isDirectory()) {
            walk(full);
          } else if (item.isFile()) {
            const rel = path.relative(this.blobsDir, full).replace(/\\/g, '/');
            if (!expectedPaths.has(rel)) {
              orphanFiles.push(rel);
            }
          }
        }
      };
      walk(this.blobsDir);
    }

    return {
      ok: missingBlobs.length === 0 && mismatchedHashes.length === 0 && orphanFiles.length === 0,
      checkedRows: rows.length,
      missingBlobs,
      orphanFiles,
      mismatchedHashes,
    };
  }

  // ---- API Tokens (SHA-256 hashed, revocable, optionally scoped/expiring) ----
  public hasActiveTokens(): boolean {
    const now = Date.now();
    const row = this.db
      .prepare('SELECT COUNT(1) as cnt FROM api_tokens WHERE revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?)')
      .get(now) as { cnt: number };
    return row.cnt > 0;
  }

  public createApiToken(
    label: string,
    scope = 'sync',
    opts?: { vaultIds?: string[]; deviceId?: string; expiresAt?: number }
  ): { meta: StoredApiTokenMeta; token: string } {
    const raw = `afno_${crypto.randomBytes(24).toString('base64url')}`;
    const tokenHash = crypto.createHash('sha256').update(raw, 'utf8').digest('hex');
    const id = `tok_${crypto.randomBytes(8).toString('hex')}`;
    const prefix = raw.slice(0, 11);
    const now = Date.now();
    const vaultIds = opts?.vaultIds && opts.vaultIds.length > 0 ? opts.vaultIds : ['*'];
    const deviceId = opts?.deviceId?.trim() || undefined;
    const expiresAt = typeof opts?.expiresAt === 'number' && Number.isFinite(opts.expiresAt) ? opts.expiresAt : undefined;
    const cleanLabel = label.slice(0, 80) || 'Device Token';
    const cleanScope = scope.slice(0, 80) || 'sync';
    this.db
      .prepare(`
        INSERT INTO api_tokens (id, label, prefix, token_hash, scope, vault_ids_json, device_id, expires_at, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(id, cleanLabel, prefix, tokenHash, cleanScope, JSON.stringify(vaultIds), deviceId ?? null, expiresAt ?? null, now);
    return {
      token: raw,
      meta: { id, label: cleanLabel, prefix, scope: cleanScope, vaultIds, deviceId, expiresAt, createdAt: now },
    };
  }

  public listApiTokens(): StoredApiTokenMeta[] {
    const rows = this.db
      .prepare(`
        SELECT id, label, prefix, scope, vault_ids_json, device_id, expires_at, created_at, last_used_at, revoked_at
        FROM api_tokens
        ORDER BY created_at DESC
        LIMIT 100
      `)
      .all() as Array<{
      id: string;
      label: string;
      prefix: string;
      scope: string;
      vault_ids_json: string;
      device_id: string | null;
      expires_at: number | null;
      created_at: number;
      last_used_at: number | null;
      revoked_at: number | null;
    }>;
    return rows.map((r) => {
      let vaultIds: string[] = ['*'];
      try {
        const parsed = JSON.parse(r.vault_ids_json);
        if (Array.isArray(parsed)) vaultIds = parsed.filter((v): v is string => typeof v === 'string');
      } catch {
        vaultIds = ['*'];
      }
      return {
        id: r.id,
        label: r.label,
        prefix: r.prefix,
        scope: r.scope,
        vaultIds,
        deviceId: r.device_id ?? undefined,
        expiresAt: r.expires_at ?? undefined,
        createdAt: r.created_at,
        lastUsedAt: r.last_used_at ?? undefined,
        revokedAt: r.revoked_at ?? undefined,
      };
    });
  }

  public verifyApiTokenPrincipal(presentedToken: string): StoredApiTokenMeta | null {
    const digest = crypto.createHash('sha256').update(presentedToken, 'utf8').digest('hex');
    const row = this.db
      .prepare(`
        SELECT id, label, prefix, scope, vault_ids_json, device_id, expires_at, created_at, last_used_at, revoked_at, token_hash
        FROM api_tokens
        WHERE token_hash = ? AND revoked_at IS NULL
      `)
      .get(digest) as
      | {
          id: string;
          label: string;
          prefix: string;
          scope: string;
          vault_ids_json: string;
          device_id: string | null;
          expires_at: number | null;
          created_at: number;
          last_used_at: number | null;
          revoked_at: number | null;
          token_hash: string;
        }
      | undefined;
    if (!row) return null;
    if (row.expires_at && row.expires_at <= Date.now()) return null;
    const a = Buffer.from(row.token_hash, 'hex');
    const b = Buffer.from(digest, 'hex');
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
    const now = Date.now();
    this.db.prepare('UPDATE api_tokens SET last_used_at = ? WHERE id = ?').run(now, row.id);
    let vaultIds: string[] = ['*'];
    try {
      const parsed = JSON.parse(row.vault_ids_json);
      if (Array.isArray(parsed)) vaultIds = parsed.filter((v): v is string => typeof v === 'string');
    } catch {
      vaultIds = ['*'];
    }
    return {
      id: row.id,
      label: row.label,
      prefix: row.prefix,
      scope: row.scope,
      vaultIds,
      deviceId: row.device_id ?? undefined,
      expiresAt: row.expires_at ?? undefined,
      createdAt: row.created_at,
      lastUsedAt: now,
    };
  }

  public verifyApiToken(presentedToken: string): boolean {
    return this.verifyApiTokenPrincipal(presentedToken) !== null;
  }

  public revokeApiToken(id: string): boolean {
    const info = this.db
      .prepare('UPDATE api_tokens SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL')
      .run(Date.now(), id);
    return info.changes > 0;
  }

  // ---- Claimed Handles & Opt-In Exact-Match Discovery ----
  public getHandleClaim(canonical: string, domain: string): StoredHandleClaim | null {
    const row = this.db
      .prepare('SELECT * FROM claimed_handles WHERE composite_key = ?')
      .get(`${canonical}@${domain}`) as
      | {
          canonical: string;
          display: string;
          domain: string;
          handle: string;
          fingerprint: string;
          key_suite: 'ed25519-x25519' | 'ecdsa-ecdh-p256';
          pow_nonce: number;
          pow_hash: string;
          claimed_at: number;
          discoverable?: number;
          signing_public_jwk?: string | null;
          exchange_public_jwk?: string | null;
        }
      | undefined;
    if (!row) return null;
    let signingPublicJwk: JsonWebKey | undefined;
    let exchangePublicJwk: JsonWebKey | undefined;
    try {
      if (row.signing_public_jwk) signingPublicJwk = JSON.parse(row.signing_public_jwk) as JsonWebKey;
    } catch {
      signingPublicJwk = undefined;
    }
    try {
      if (row.exchange_public_jwk) exchangePublicJwk = JSON.parse(row.exchange_public_jwk) as JsonWebKey;
    } catch {
      exchangePublicJwk = undefined;
    }
    return {
      canonical: row.canonical,
      display: row.display,
      domain: row.domain,
      handle: row.handle,
      fingerprint: row.fingerprint,
      keySuite: row.key_suite,
      powNonce: row.pow_nonce,
      powHash: row.pow_hash,
      claimedAt: row.claimed_at,
      discoverable: row.discoverable === 1,
      signingPublicJwk,
      exchangePublicJwk,
    };
  }

  public getDiscoverableHandle(canonical: string, domain: string): StoredHandleClaim | null {
    const claim = this.getHandleClaim(canonical, domain);
    if (!claim || !claim.discoverable || !claim.signingPublicJwk) return null;
    return claim;
  }

  public upsertHandleClaim(claim: StoredHandleClaim): void {
    this.db
      .prepare(`
        INSERT INTO claimed_handles
          (composite_key, canonical, display, domain, handle, fingerprint, key_suite, pow_nonce, pow_hash, claimed_at, discoverable, signing_public_jwk, exchange_public_jwk)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(composite_key) DO UPDATE SET
          display = excluded.display,
          handle = excluded.handle,
          pow_nonce = excluded.pow_nonce,
          pow_hash = excluded.pow_hash,
          claimed_at = excluded.claimed_at,
          discoverable = excluded.discoverable,
          signing_public_jwk = COALESCE(excluded.signing_public_jwk, claimed_handles.signing_public_jwk),
          exchange_public_jwk = COALESCE(excluded.exchange_public_jwk, claimed_handles.exchange_public_jwk)
      `)
      .run(
        `${claim.canonical}@${claim.domain}`,
        claim.canonical,
        claim.display,
        claim.domain,
        claim.handle,
        claim.fingerprint,
        claim.keySuite,
        claim.powNonce,
        claim.powHash,
        claim.claimedAt,
        claim.discoverable ? 1 : 0,
        claim.signingPublicJwk ? JSON.stringify(claim.signingPublicJwk) : null,
        claim.exchangePublicJwk ? JSON.stringify(claim.exchangePublicJwk) : null
      );
  }

  public updateHandleDiscoverability(
    canonical: string,
    domain: string,
    fingerprint: string,
    discoverable: boolean,
    signingPublicJwk?: JsonWebKey,
    exchangePublicJwk?: JsonWebKey
  ): boolean {
    const existing = this.getHandleClaim(canonical, domain);
    if (!existing || existing.fingerprint.toUpperCase() !== fingerprint.toUpperCase()) {
      return false;
    }
    this.db
      .prepare(`
        UPDATE claimed_handles
        SET discoverable = ?,
            signing_public_jwk = COALESCE(?, signing_public_jwk),
            exchange_public_jwk = COALESCE(?, exchange_public_jwk)
        WHERE composite_key = ?
      `)
      .run(
        discoverable ? 1 : 0,
        signingPublicJwk ? JSON.stringify(signingPublicJwk) : null,
        exchangePublicJwk ? JSON.stringify(exchangePublicJwk) : null,
        `${canonical}@${domain}`
      );
    return true;
  }

  // ---- Blind Dropbox ----
  public putDropboxItem(tag: string, item: StoredDropboxItem): void {
    const tx = this.db.transaction(() => {
      this.db
        .prepare(`
          INSERT INTO blind_drops (tag, id, envelope_json, created_at, stored_at)
          VALUES (?, ?, ?, ?, ?)
          ON CONFLICT(tag, id) DO UPDATE SET
            envelope_json = excluded.envelope_json,
            created_at = excluded.created_at,
            stored_at = excluded.stored_at
        `)
        .run(tag, item.id, JSON.stringify(item.envelope), item.createdAt, item.storedAt);
      // Trim oldest beyond 200 per tag
      this.db
        .prepare(`
          DELETE FROM blind_drops
          WHERE tag = ? AND id NOT IN (
            SELECT id FROM blind_drops WHERE tag = ? ORDER BY stored_at DESC LIMIT 200
          )
        `)
        .run(tag, tag);
    });
    tx();
  }

  public getDropboxItems(tag: string): StoredDropboxItem[] {
    const rows = this.db
      .prepare('SELECT id, envelope_json, created_at, stored_at FROM blind_drops WHERE tag = ? ORDER BY stored_at ASC')
      .all(tag) as Array<{ id: string; envelope_json: string; created_at: number; stored_at: number }>;
    return rows.map((r) => ({
      id: r.id,
      envelope: JSON.parse(r.envelope_json),
      createdAt: r.created_at,
      storedAt: r.stored_at,
    }));
  }

  public deleteDropboxItem(tag: string, id: string): void {
    this.db.prepare('DELETE FROM blind_drops WHERE tag = ? AND id = ?').run(tag, id);
  }

  // ---- Encrypted Backups ----
  public putBackup(vaultId: string, payloadJson: string): number {
    const now = Date.now();
    this.db
      .prepare(`
        INSERT INTO encrypted_backups (vault_id, payload_json, updated_at)
        VALUES (?, ?, ?)
        ON CONFLICT(vault_id) DO UPDATE SET
          payload_json = excluded.payload_json,
          updated_at = excluded.updated_at
      `)
      .run(vaultId, payloadJson, now);
    return now;
  }

  public getBackup(vaultId: string): string | null {
    const row = this.db
      .prepare('SELECT payload_json FROM encrypted_backups WHERE vault_id = ?')
      .get(vaultId) as { payload_json: string } | undefined;
    return row?.payload_json ?? null;
  }

  // ---- Encrypted Delta Sync with baseSeq Conflict Detection ----
  public appendDeltas(
    vaultId: string,
    incoming: Array<Omit<StoredDeltaRecord, 'seq'>>
  ): {
    latestSeq: number;
    accepted: StoredDeltaRecord[];
    conflicts: DeltaConflictRecord[];
  } {
    const tx = this.db.transaction(() => {
      const ctrRow = this.db
        .prepare('SELECT next_seq FROM sync_counters WHERE vault_id = ?')
        .get(vaultId) as { next_seq: number } | undefined;
      let nextSeq = ctrRow?.next_seq ?? 1;

      const latestByEntity = this.db.prepare(`
        SELECT seq, id, kind, device_id, iv_b64, ciphertext_b64, updated_at
        FROM sync_deltas
        WHERE vault_id = ? AND id = ?
        ORDER BY seq DESC
        LIMIT 1
      `);
      const insertStmt = this.db.prepare(`
        INSERT INTO sync_deltas
          (vault_id, seq, id, kind, device_id, iv_b64, ciphertext_b64, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `);

      const accepted: StoredDeltaRecord[] = [];
      const conflicts: DeltaConflictRecord[] = [];

      for (const d of incoming) {
        if (typeof d.baseSeq === 'number' && Number.isFinite(d.baseSeq) && d.baseSeq >= 0) {
          const latest = latestByEntity.get(vaultId, d.id) as
            | {
                seq: number;
                id: string;
                kind: string;
                device_id: string;
                iv_b64: string;
                ciphertext_b64: string;
                updated_at: number;
              }
            | undefined;
          if (latest && latest.seq > d.baseSeq && latest.device_id !== d.deviceId) {
            conflicts.push({
              id: d.id,
              kind: d.kind,
              clientBaseSeq: d.baseSeq,
              serverSeq: latest.seq,
              serverDeviceId: latest.device_id,
              serverUpdatedAt: latest.updated_at,
              serverDelta: {
                seq: latest.seq,
                id: latest.id,
                kind: latest.kind,
                deviceId: latest.device_id,
                ivB64: latest.iv_b64,
                ciphertextB64: latest.ciphertext_b64,
                updatedAt: latest.updated_at,
              },
            });
            continue;
          }
        }

        const seq = nextSeq++;
        insertStmt.run(vaultId, seq, d.id, d.kind, d.deviceId, d.ivB64, d.ciphertextB64, d.updatedAt);
        accepted.push({
          seq,
          id: d.id,
          kind: d.kind,
          deviceId: d.deviceId,
          ivB64: d.ivB64,
          ciphertextB64: d.ciphertextB64,
          updatedAt: d.updatedAt,
        });
      }

      this.db
        .prepare('INSERT OR REPLACE INTO sync_counters (vault_id, next_seq) VALUES (?, ?)')
        .run(vaultId, nextSeq);

      // Keep rolling cap of 5,000 deltas per vault
      if (accepted.length > 0) {
        this.db
          .prepare(`
            DELETE FROM sync_deltas
            WHERE vault_id = ? AND seq < ?
          `)
          .run(vaultId, Math.max(0, nextSeq - 5_000));
      }

      return { latestSeq: nextSeq - 1, accepted, conflicts };
    });

    return tx();
  }

  public getDeltasSince(vaultId: string, sinceSeq: number, limit = 500): {
    latestSeq: number;
    deltas: StoredDeltaRecord[];
  } {
    const ctrRow = this.db
      .prepare('SELECT next_seq FROM sync_counters WHERE vault_id = ?')
      .get(vaultId) as { next_seq: number } | undefined;
    const latestSeq = ctrRow ? ctrRow.next_seq - 1 : 0;

    const rows = this.db
      .prepare(`
        SELECT seq, id, kind, device_id, iv_b64, ciphertext_b64, updated_at
        FROM sync_deltas
        WHERE vault_id = ? AND seq > ?
        ORDER BY seq ASC
        LIMIT ?
      `)
      .all(vaultId, sinceSeq, Math.min(1000, Math.max(1, limit))) as Array<{
      seq: number;
      id: string;
      kind: string;
      device_id: string;
      iv_b64: string;
      ciphertext_b64: string;
      updated_at: number;
    }>;

    return {
      latestSeq,
      deltas: rows.map((r) => ({
        seq: r.seq,
        id: r.id,
        kind: r.kind,
        deviceId: r.device_id,
        ivB64: r.iv_b64,
        ciphertextB64: r.ciphertext_b64,
        updatedAt: r.updated_at,
      })),
    };
  }

  // ---- Share Capabilities ----
  public putShare(record: StoredShareRecord): void {
    this.db
      .prepare(`
        INSERT INTO share_capabilities
          (id, resource_kind, resource_id, role, expires_at, revoked, iv_b64, ciphertext_b64, name, mime_type, size, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          role = excluded.role,
          expires_at = excluded.expires_at,
          revoked = excluded.revoked,
          iv_b64 = excluded.iv_b64,
          ciphertext_b64 = excluded.ciphertext_b64,
          name = excluded.name,
          mime_type = excluded.mime_type,
          size = excluded.size
      `)
      .run(
        record.id,
        record.resourceKind,
        record.resourceId,
        record.role,
        record.expiresAt ?? null,
        record.revoked ? 1 : 0,
        record.ivB64,
        record.ciphertextB64,
        record.name ?? null,
        record.mimeType ?? null,
        record.size ?? null,
        record.createdAt
      );
  }

  public getShare(shareId: string): StoredShareRecord | null {
    const row = this.db
      .prepare('SELECT * FROM share_capabilities WHERE id = ?')
      .get(shareId) as
      | {
          id: string;
          resource_kind: StoredShareRecord['resourceKind'];
          resource_id: string;
          role: StoredShareRecord['role'];
          expires_at: number | null;
          revoked: number;
          iv_b64: string;
          ciphertext_b64: string;
          name: string | null;
          mime_type: string | null;
          size: number | null;
          created_at: number;
        }
      | undefined;
    if (!row) return null;
    return {
      id: row.id,
      resourceKind: row.resource_kind,
      resourceId: row.resource_id,
      role: row.role,
      expiresAt: row.expires_at ?? undefined,
      revoked: row.revoked === 1,
      ivB64: row.iv_b64,
      ciphertextB64: row.ciphertext_b64,
      name: row.name ?? undefined,
      mimeType: row.mime_type ?? undefined,
      size: row.size ?? undefined,
      createdAt: row.created_at,
    };
  }

  public revokeShare(shareId: string): void {
    this.db.prepare('UPDATE share_capabilities SET revoked = 1 WHERE id = ?').run(shareId);
  }

  // ---- Paired Devices & Remote Revocation ----
  public upsertDevice(device: StoredDeviceRecord): StoredDeviceRecord {
    const existing = this.db
      .prepare('SELECT status, paired_at, revoked_at FROM paired_devices WHERE vault_id = ? AND device_id = ?')
      .get(device.vaultId, device.deviceId) as
      | { status: StoredDeviceRecord['status']; paired_at: number; revoked_at: number | null }
      | undefined;

    // Never allow a revoked device to resurrect itself silently
    const finalStatus: StoredDeviceRecord['status'] =
      existing?.status === 'revoked' ? 'revoked' : device.status;
    const pairedAt = existing?.paired_at ?? device.pairedAt;
    const revokedAt = existing?.revoked_at ?? device.revokedAt ?? null;

    this.db
      .prepare(`
        INSERT INTO paired_devices
          (vault_id, device_id, label, platform, status, paired_at, last_seen_at, revoked_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(vault_id, device_id) DO UPDATE SET
          label = excluded.label,
          platform = excluded.platform,
          status = excluded.status,
          last_seen_at = excluded.last_seen_at,
          revoked_at = excluded.revoked_at
      `)
      .run(
        device.vaultId,
        device.deviceId,
        device.label.slice(0, 80),
        device.platform.slice(0, 48),
        finalStatus,
        pairedAt,
        device.lastSeenAt,
        revokedAt
      );

    return {
      ...device,
      status: finalStatus,
      pairedAt,
      revokedAt: revokedAt ?? undefined,
    };
  }

  public listDevices(vaultId: string): StoredDeviceRecord[] {
    const rows = this.db
      .prepare(`
        SELECT vault_id, device_id, label, platform, status, paired_at, last_seen_at, revoked_at
        FROM paired_devices
        WHERE vault_id = ?
        ORDER BY last_seen_at DESC
      `)
      .all(vaultId) as Array<{
      vault_id: string;
      device_id: string;
      label: string;
      platform: string;
      status: StoredDeviceRecord['status'];
      paired_at: number;
      last_seen_at: number;
      revoked_at: number | null;
    }>;
    return rows.map((r) => ({
      vaultId: r.vault_id,
      deviceId: r.device_id,
      label: r.label,
      platform: r.platform,
      status: r.status,
      pairedAt: r.paired_at,
      lastSeenAt: r.last_seen_at,
      revokedAt: r.revoked_at ?? undefined,
    }));
  }

  public revokeDevice(vaultId: string, deviceId: string): StoredDeviceRecord | null {
    const now = Date.now();
    this.db
      .prepare(`
        UPDATE paired_devices
        SET status = 'revoked', revoked_at = ?
        WHERE vault_id = ? AND device_id = ?
      `)
      .run(now, vaultId, deviceId);
    const row = this.db
      .prepare(`
        SELECT vault_id, device_id, label, platform, status, paired_at, last_seen_at, revoked_at
        FROM paired_devices
        WHERE vault_id = ? AND device_id = ?
      `)
      .get(vaultId, deviceId) as
      | {
          vault_id: string;
          device_id: string;
          label: string;
          platform: string;
          status: StoredDeviceRecord['status'];
          paired_at: number;
          last_seen_at: number;
          revoked_at: number | null;
        }
      | undefined;
    if (!row) return null;
    return {
      vaultId: row.vault_id,
      deviceId: row.device_id,
      label: row.label,
      platform: row.platform,
      status: row.status,
      pairedAt: row.paired_at,
      lastSeenAt: row.last_seen_at,
      revokedAt: row.revoked_at ?? undefined,
    };
  }

  public backupDatabase(destPath: string): void {
    const resolved = path.resolve(destPath);
    if (fs.existsSync(resolved)) {
      fs.unlinkSync(resolved);
    }
    const escaped = resolved.replace(/'/g, "''");
    this.db.exec(`VACUUM INTO '${escaped}'`);
  }

  public close(): void {
    try {
      this.db.close();
    } catch {
      // Already closed
    }
  }
}
