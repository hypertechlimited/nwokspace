import path from 'node:path';
import { AfnoSqliteStore } from '../src/server/sqliteStore';
import { createCoordinatedBackup } from '../src/server/backupUtils';

const args = process.argv.slice(2);
const outIdx = args.indexOf('--output');
const outputDir = outIdx >= 0 && args[outIdx + 1]
  ? path.resolve(args[outIdx + 1])
  : path.resolve(process.cwd(), '.tmp', `afno-backup-${Date.now()}`);

const dataRoot = path.resolve(process.env.AFNO_DATA_DIR || './.afno-server-data');
const dbPath = process.env.AFNO_DB_PATH ? path.resolve(process.env.AFNO_DB_PATH) : undefined;

const store = new AfnoSqliteStore(dataRoot, dbPath);
try {
  const result = await createCoordinatedBackup(store, outputDir);
  console.log(JSON.stringify({ ok: true, ...result }, null, 2));
} finally {
  store.close();
}
