/**
 * @file backupUtils.ts
 * @description Coordinated SQLite WAL + encrypted /data/blobs backup generation,
 * manifest hashing, reconciliation, and staged restore verification.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import Database from 'better-sqlite3';
import { SERVER_VERSION } from './contract';
import type { AfnoSqliteStore } from './sqliteStore';

export interface BackupBlobManifestEntry {
  vaultId: string;
  blobId: string;
  relativePath: string;
  fileSha256: string;
  declaredSha256: string;
  sizeBytes: number;
}

export interface BackupManifest {
  formatVersion: 1;
  createdAt: string;
  serverVersion: string;
  buildId: string;
  schemaVersion: number;
  sqliteFile: string;
  sqliteSha256: string;
  sqliteSizeBytes: number;
  blobCount: number;
  totalBlobBytes: number;
  blobs: BackupBlobManifestEntry[];
}

export interface CoordinatedBackupResult {
  generationDir: string;
  manifestPath: string;
  manifest: BackupManifest;
}

export interface RestoreVerifyResult {
  ok: boolean;
  generationDir: string;
  integrityCheck: string;
  sqliteSha256Match: boolean;
  blobCountExpected: number;
  blobCountVerified: number;
  missingBlobs: string[];
  mismatchedBlobs: string[];
  orphanBlobs: string[];
  restoredTo?: string;
}

async function sha256File(filePath: string): Promise<{ sha256: string; sizeBytes: number }> {
  const buf = await fsp.readFile(filePath);
  const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
  return { sha256, sizeBytes: buf.byteLength };
}

export async function createCoordinatedBackup(
  store: AfnoSqliteStore,
  outputDir: string
): Promise<CoordinatedBackupResult> {
  const finalDir = path.resolve(outputDir);
  if (fs.existsSync(finalDir) && fs.readdirSync(finalDir).length > 0) {
    throw new Error(`Backup target directory is not empty: ${finalDir}`);
  }

  const parentDir = path.dirname(finalDir);
  await fsp.mkdir(parentDir, { recursive: true, mode: 0o700 });
  const stageDir = path.join(
    parentDir,
    `.staging-${path.basename(finalDir)}-${crypto.randomBytes(6).toString('hex')}`
  );
  await fsp.mkdir(stageDir, { recursive: true, mode: 0o700 });

  try {
    // 1. Live consistent SQLite snapshot via VACUUM INTO
    const sqliteDest = path.join(stageDir, 'afno.sqlite');
    store.backupDatabase(sqliteDest);

    // 2. Read blob metadata from the consistent snapshot (NOT live racing table)
    const snapDb = new Database(sqliteDest, { readonly: true });
    let metaRows: Array<{ vault_id: string; blob_id: string; sha256: string; size_bytes: number }> = [];
    let schemaVersion = 0;
    try {
      metaRows = snapDb
        .prepare('SELECT vault_id, blob_id, sha256, size_bytes FROM meta_blobs ORDER BY vault_id, blob_id')
        .all() as Array<{ vault_id: string; blob_id: string; sha256: string; size_bytes: number }>;
      try {
        const sv = snapDb
          .prepare('SELECT MAX(version) as v FROM schema_migrations')
          .get() as { v: number | null } | undefined;
        schemaVersion = sv?.v ?? 0;
      } catch {
        schemaVersion = 0;
      }
    } finally {
      snapDb.close();
    }

    // 3. Copy matching encrypted blobs into stageDir/blobs and verify completeness
    const stageBlobsRoot = path.join(stageDir, 'blobs');
    await fsp.mkdir(stageBlobsRoot, { recursive: true, mode: 0o700 });

    const blobs: BackupBlobManifestEntry[] = [];
    let totalBlobBytes = 0;

    for (const row of metaRows) {
      const srcPath = await store.safeResolveBlobPath(row.vault_id, row.blob_id);
      if (!fs.existsSync(srcPath)) {
        throw new Error(
          `Coordinated backup aborted: meta_blobs references missing blob file (${row.vault_id}/${row.blob_id}).`
        );
      }
      const relPath = path.join('blobs', row.vault_id, `${row.blob_id}.json`).replace(/\\/g, '/');
      const dstPath = path.join(stageDir, relPath);
      await fsp.mkdir(path.dirname(dstPath), { recursive: true, mode: 0o700 });
      await fsp.copyFile(srcPath, dstPath);
      const { sha256, sizeBytes } = await sha256File(dstPath);
      totalBlobBytes += sizeBytes;
      blobs.push({
        vaultId: row.vault_id,
        blobId: row.blob_id,
        relativePath: relPath,
        fileSha256: sha256,
        declaredSha256: row.sha256,
        sizeBytes,
      });
    }

    // 4. Write manifest with SQLite + per-blob checksums
    const { sha256: sqliteSha256, sizeBytes: sqliteSizeBytes } = await sha256File(sqliteDest);
    const manifest: BackupManifest = {
      formatVersion: 1,
      createdAt: new Date().toISOString(),
      serverVersion: SERVER_VERSION,
      buildId: process.env.AFNO_BUILD_ID || 'dev-local',
      schemaVersion,
      sqliteFile: 'afno.sqlite',
      sqliteSha256,
      sqliteSizeBytes,
      blobCount: blobs.length,
      totalBlobBytes,
      blobs,
    };
    const manifestPath = path.join(stageDir, 'manifest.json');
    await fsp.writeFile(manifestPath, JSON.stringify(manifest, null, 2), { encoding: 'utf8', mode: 0o600 });

    // 5. Atomically publish the completed generation directory
    if (fs.existsSync(finalDir)) {
      await fsp.rm(finalDir, { recursive: true, force: true });
    }
    await fsp.rename(stageDir, finalDir);

    return {
      generationDir: finalDir,
      manifestPath: path.join(finalDir, 'manifest.json'),
      manifest,
    };
  } catch (err) {
    await fsp.rm(stageDir, { recursive: true, force: true }).catch(() => undefined);
    throw err;
  }
}

export async function verifyAndStageRestore(
  backupDir: string,
  restoreToDir?: string
): Promise<RestoreVerifyResult> {
  const genDir = path.resolve(backupDir);
  const manifestPath = path.join(genDir, 'manifest.json');
  if (!fs.existsSync(manifestPath)) {
    return {
      ok: false,
      generationDir: genDir,
      integrityCheck: 'missing-manifest',
      sqliteSha256Match: false,
      blobCountExpected: 0,
      blobCountVerified: 0,
      missingBlobs: ['manifest.json'],
      mismatchedBlobs: [],
      orphanBlobs: [],
    };
  }

  const manifest = JSON.parse(await fsp.readFile(manifestPath, 'utf8')) as BackupManifest;
  const sqliteSrc = path.join(genDir, manifest.sqliteFile || 'afno.sqlite');
  if (!fs.existsSync(sqliteSrc)) {
    return {
      ok: false,
      generationDir: genDir,
      integrityCheck: 'missing-sqlite',
      sqliteSha256Match: false,
      blobCountExpected: manifest.blobCount,
      blobCountVerified: 0,
      missingBlobs: [manifest.sqliteFile || 'afno.sqlite'],
      mismatchedBlobs: [],
      orphanBlobs: [],
    };
  }

  const sqliteHash = await sha256File(sqliteSrc);
  const sqliteSha256Match = sqliteHash.sha256 === manifest.sqliteSha256;

  // Verify SQLite PRAGMA integrity_check and compare meta_blobs rows
  let integrityCheck = 'error';
  const dbRows: Array<{ vault_id: string; blob_id: string }> = [];
  const checkDb = new Database(sqliteSrc, { readonly: true });
  try {
    const ic = checkDb.pragma('integrity_check', { simple: true });
    integrityCheck = typeof ic === 'string' ? ic : String(ic);
    const rows = checkDb
      .prepare('SELECT vault_id, blob_id FROM meta_blobs ORDER BY vault_id, blob_id')
      .all() as Array<{ vault_id: string; blob_id: string }>;
    dbRows.push(...rows);
  } finally {
    checkDb.close();
  }

  const expectedPaths = new Set<string>();
  const missingBlobs: string[] = [];
  const mismatchedBlobs: string[] = [];
  let blobCountVerified = 0;

  for (const entry of manifest.blobs) {
    expectedPaths.add(entry.relativePath.replace(/\\/g, '/'));
    const full = path.resolve(genDir, entry.relativePath);
    const genBoundary = genDir.endsWith(path.sep) ? genDir : `${genDir}${path.sep}`;
    if (!full.startsWith(genBoundary) || !fs.existsSync(full)) {
      missingBlobs.push(entry.relativePath);
      continue;
    }
    const { sha256 } = await sha256File(full);
    if (sha256 !== entry.fileSha256) {
      mismatchedBlobs.push(entry.relativePath);
      continue;
    }
    blobCountVerified += 1;
  }

  // Ensure every meta_blobs row in SQLite is accounted for in manifest
  for (const row of dbRows) {
    const rel = `blobs/${row.vault_id}/${row.blob_id}.json`;
    if (!expectedPaths.has(rel)) {
      missingBlobs.push(rel);
    }
  }

  // Detect unexpected orphan files under blobs/
  const orphanBlobs: string[] = [];
  const blobsRoot = path.join(genDir, 'blobs');
  if (fs.existsSync(blobsRoot)) {
    const walk = (dir: string) => {
      for (const item of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, item.name);
        if (item.isDirectory()) {
          walk(full);
        } else if (item.isFile()) {
          const rel = path.relative(genDir, full).replace(/\\/g, '/');
          if (!expectedPaths.has(rel)) {
            orphanBlobs.push(rel);
          }
        }
      }
    };
    walk(blobsRoot);
  }

  const ok =
    integrityCheck === 'ok' &&
    sqliteSha256Match &&
    missingBlobs.length === 0 &&
    mismatchedBlobs.length === 0 &&
    orphanBlobs.length === 0 &&
    blobCountVerified === manifest.blobCount;

  let restoredTo: string | undefined;
  if (ok && restoreToDir) {
    const dst = path.resolve(restoreToDir);
    await fsp.mkdir(dst, { recursive: true, mode: 0o700 });
    await fsp.copyFile(sqliteSrc, path.join(dst, 'afno.sqlite'));
    const dstBlobs = path.join(dst, 'blobs');
    await fsp.mkdir(dstBlobs, { recursive: true, mode: 0o700 });
    for (const entry of manifest.blobs) {
      const target = path.join(dst, entry.relativePath);
      await fsp.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
      await fsp.copyFile(path.join(genDir, entry.relativePath), target);
    }
    restoredTo = dst;
  }

  return {
    ok,
    generationDir: genDir,
    integrityCheck,
    sqliteSha256Match,
    blobCountExpected: manifest.blobCount,
    blobCountVerified,
    missingBlobs,
    mismatchedBlobs,
    orphanBlobs,
    restoredTo,
  };
}
