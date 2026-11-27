// Unified project launch entry. Runs the fail-closed external dependency
// preflight first; any failure exits before the target program is spawned.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { verifyExternalRuntime, PreflightError } from './verify-external-runtime.mjs';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_LAUNCH_CONFIG = path.join(SCRIPT_DIR, '..', 'config', 'launch-targets.json');

function die(code, message, exitCode = 1) {
  console.error(JSON.stringify({ status: 'FAIL', code, message }, null, 2));
  process.exit(exitCode);
}

function parseArgs(argv) {
  const opts = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const key = argv[i];
    if (key === '--check-only' || key === '--dry-run') {
      opts[key.slice(2)] = true;
    } else if (['--target', '--root', '--baseline', '--home', '--launch-config'].includes(key)) {
      opts[key.slice(2)] = argv[++i];
    } else {
      die('BAD_ARGUMENT', `unknown argument ${key}`);
    }
  }
  return opts;
}

function expand(value, ctx) {
  return value.replace(/\{(ROOT|DSH_CLI|SNOWLUMA_DIR|SNOWLUMA_NODE|NODE)\}/g, (_, key) => {
    if (!(key in ctx)) die('LAUNCH_PLACEHOLDER_UNKNOWN', `unknown placeholder ${key}`);
    return ctx[key];
  });
}

const args = parseArgs(process.argv.slice(2));
const rootDir = args.root || process.env.DAFEIYU_ROOT;
if (!rootDir) die('DAFEIYU_ROOT_MISSING', 'DAFEIYU_ROOT is required; no fallback root is allowed');

let verified;
try {
  verified = verifyExternalRuntime({ rootDir, baselinePath: args.baseline, homeDir: args.home });
} catch (err) {
  die(err.code || 'PREFLIGHT_FAILED', err.message);
}
console.log(JSON.stringify({ stage: 'PREFLIGHT', status: 'PASS', baselineId: verified.baselineId, dshCli: verified.dsh.cli, snowlumaDir: verified.snowluma.dir }));

if (args['check-only']) {
  console.log(JSON.stringify({ stage: 'CHECK_ONLY', status: 'PASS' }));
  process.exit(0);
}

if (!args.target) die('TARGET_REQUIRED', 'pass --target <name> or --check-only');

const launchConfigPath = args['launch-config'] || DEFAULT_LAUNCH_CONFIG;
if (!fs.existsSync(launchConfigPath)) die('LAUNCH_CONFIG_MISSING', launchConfigPath);
const launchConfig = JSON.parse(fs.readFileSync(launchConfigPath, 'utf8'));
const target = launchConfig.targets && launchConfig.targets[args.target];
if (!target) die('LAUNCH_TARGET_UNKNOWN', `target not registered: ${args.target}`);

if (target.requiresProductionAuthorization && process.env.AURABOT_PRODUCTION_LAUNCH_AUTHORIZED !== '1') {
  die('PRODUCTION_LAUNCH_NOT_AUTHORIZED', `target ${args.target} requires explicit production authorization (AURABOT_PRODUCTION_LAUNCH_AUTHORIZED=1)`, 2);
}

const ctx = {
  ROOT: path.resolve(rootDir),
  DSH_CLI: verified.dsh.cli,
  SNOWLUMA_DIR: verified.snowluma.dir,
  SNOWLUMA_NODE: verified.snowluma.nodeExe,
  NODE: process.execPath
};

for (const dir of target.ensureDirs || []) {
  fs.mkdirSync(expand(dir, ctx), { recursive: true });
}

const env = { ...process.env, DAFEIYU_ROOT: ctx.ROOT };
for (const [k, v] of Object.entries(target.env || {})) env[k] = expand(v, ctx);
const program = expand(target.program, ctx);
const argv = (target.args || []).map((a) => expand(a, ctx));
const runner = target.programRunner ? expand(target.programRunner, ctx) : null;
const command = runner ? runner : program;
const commandArgs = runner ? [program, ...argv] : argv;
const cwd = target.cwd ? expand(target.cwd, ctx) : ctx.ROOT;

if (args['dry-run']) {
  console.log(JSON.stringify({ stage: 'DRY_RUN', status: 'PASS', command, args: commandArgs, cwd }, null, 2));
  process.exit(0);
}

const child = spawnSync(command, commandArgs, { cwd, env, stdio: 'inherit' });
if (child.error) die('LAUNCH_SPAWN_FAILED', child.error.message);
process.exit(child.status === null ? 1 : child.status);