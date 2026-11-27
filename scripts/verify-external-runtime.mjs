import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

if (!process.env.DAFEIYU_ROOT) {
  console.error(JSON.stringify({ status: 'FAIL', code: 'DAFEIYU_ROOT_MISSING', message: 'DAFEIYU_ROOT is required; no fallback root is allowed' }));
  process.exit(1);
}
const here = path.dirname(fileURLToPath(import.meta.url));
const localCandidate = path.resolve(here, '..', 'dsh-aurabot-qq', 'scripts', 'verify-external-runtime.mjs');
const target = fs.existsSync(localCandidate)
  ? localCandidate
  : path.join(process.env.DAFEIYU_ROOT, 'Source-Code', 'Aurabot-Core', 'canonical', 'dsh-aurabot-qq', 'scripts', 'verify-external-runtime.mjs');
const mod = await import(pathToFileURL(target).href);
process.exitCode = mod.main(process.argv.slice(2));