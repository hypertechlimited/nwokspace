import { rm } from 'node:fs/promises';
import { resolve } from 'node:path';

const workspace = process.cwd();
await rm(resolve(workspace, 'dist'), { recursive: true, force: true });
