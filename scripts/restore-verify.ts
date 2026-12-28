import path from 'node:path';
import { verifyAndStageRestore } from '../src/server/backupUtils';

const targetArg = process.argv.slice(2).find((a) => !a.startsWith('-'));
if (!targetArg) {
  console.error('Usage: npm run restore:verify -- <backup-generation-dir> [--restore-to <dir>]');
  process.exit(1);
}

const args = process.argv.slice(2);
const restoreIdx = args.indexOf('--restore-to');
const restoreTo = restoreIdx >= 0 && args[restoreIdx + 1] ? path.resolve(args[restoreIdx + 1]) : undefined;

const result = await verifyAndStageRestore(path.resolve(targetArg), restoreTo);
console.log(JSON.stringify(result, null, 2));
if (!result.ok) {
  process.exit(1);
}
