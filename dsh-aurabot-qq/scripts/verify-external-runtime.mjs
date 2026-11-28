// Fail-closed external dependency preflight for DSH and SnowLuma.
// Trusted baseline lives in Git (config/external-dependencies.json), never next
// to the files being verified. Any mismatch terminates before target launch.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_BASELINE_PATH = path.join(SCRIPT_DIR, '..', 'config', 'external-dependencies.json');

export class PreflightError extends Error {
  constructor(code, message) {
    super(`[${code}] ${message}`);
    this.code = code;
  }
}

function fail(code, message) {
  throw new PreflightError(code, message);
}

function norm(p) {
  return path.resolve(p).toLowerCase();
}

function sha256File(filePath) {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

// Rejects symlinks/junctions: the fully resolved real path must equal the
// approved lexical path, so no reparse point may redirect to another install.
function assertRealPath(filePath, approvedPath, code) {
  let real;
  try {
    real = fs.realpathSync.native(filePath);
  } catch {
    fail(code, `path not resolvable: ${filePath}`);
  }
  if (norm(real) !== norm(approvedPath)) {
    fail(code, `path resolves outside approved location: ${filePath} -> ${real}`);
  }
  const st = fs.lstatSync(filePath);
  if (st.isSymbolicLink()) {
    fail(code, `symbolic link or junction not allowed: ${filePath}`);
  }
  return st;
}

function assertRegularFile(filePath, code) {
  let st;
  try {
    st = fs.lstatSync(filePath);
  } catch {
    fail(code, `file missing: ${filePath}`);
  }
  if (st.isSymbolicLink() || !st.isFile()) {
    fail(code, `not a regular file: ${filePath}`);
  }
  return st;
}

function assertPinnedFile(filePath, pin, codePrefix) {
  const st = assertRegularFile(filePath, `${codePrefix}_MISSING`);
  assertRealPath(filePath, filePath, `${codePrefix}_REDIRECTED`);
  if (st.size !== pin.sizeBytes) {
    fail(`${codePrefix}_SIZE_MISMATCH`, `${filePath}: expected ${pin.sizeBytes} bytes, got ${st.size}`);
  }
  const actual = sha256File(filePath);
  if (actual !== pin.sha256) {
    fail(`${codePrefix}_SHA256_MISMATCH`, `${filePath}: expected ${pin.sha256}, got ${actual}`);
  }
  return actual;
}

function assertPeStructure(filePath, expectedMachine, expectedMagic, codePrefix) {
  const fd = fs.openSync(filePath, 'r');
  try {
    const head = Buffer.alloc(64);
    if (fs.readSync(fd, head, 0, 64, 0) < 64 || head.toString('latin1', 0, 2) !== 'MZ') {
      fail(`${codePrefix}_NOT_PE`, `${filePath}: missing MZ header`);
    }
    const peOff = head.readUInt32LE(0x3c);
    if (peOff < 64 || peOff > 1024) {
      fail(`${codePrefix}_NOT_PE`, `${filePath}: invalid e_lfanew ${peOff}`);
    }
    const peHead = Buffer.alloc(26);
    if (fs.readSync(fd, peHead, 0, 26, peOff) < 26) {
      fail(`${codePrefix}_NOT_PE`, `${filePath}: truncated PE header`);
    }
    if (peHead.toString('latin1', 0, 4) !== 'PE\0\0') {
      fail(`${codePrefix}_NOT_PE`, `${filePath}: missing PE signature`);
    }
    const machine = peHead.readUInt16LE(4);
    const magic = peHead.readUInt16LE(24);
    if (machine !== expectedMachine || magic !== expectedMagic) {
      fail(`${codePrefix}_PE_MISMATCH`, `${filePath}: machine=0x${machine.toString(16)} magic=0x${magic.toString(16)}`);
    }
  } finally {
    fs.closeSync(fd);
  }
}

function readJson(filePath, code) {
  if (!fs.existsSync(filePath)) fail(code, `missing: ${filePath}`);
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch (err) {
    fail(code, `unreadable JSON: ${filePath}: ${err.message}`);
  }
}

export function loadBaseline(baselinePath = DEFAULT_BASELINE_PATH) {
  const baseline = readJson(baselinePath, 'BASELINE_MISSING');
  if (baseline.schema !== 'aurabot.external-dependencies.v1') {
    fail('BASELINE_SCHEMA', `unexpected baseline schema in ${baselinePath}`);
  }
  return baseline;
}

function verifyDsh(baseline) {
  const pin = baseline.dsh;
  const cli = pin.approvedCliPath;
  assertRegularFile(cli, 'DSH_CLI_MISSING');
  assertRealPath(cli, cli, 'DSH_CLI_REDIRECTED');
  const pkgPath = path.join(path.dirname(cli), '..', 'package.json');
  const pkg = readJson(pkgPath, 'DSH_PKG_MISSING');
  if (pkg.name !== pin.packageName || pkg.version !== pin.version) {
    fail('DSH_VERSION_MISMATCH', `expected ${pin.packageName}@${pin.version}, got ${pkg.name}@${pkg.version}`);
  }
  if (fs.statSync(cli).size !== pin.cliSizeBytes) {
    fail('DSH_SIZE_MISMATCH', `${cli}: expected ${pin.cliSizeBytes} bytes`);
  }
  const actual = sha256File(cli);
  if (actual !== pin.cliSha256) {
    fail('DSH_SHA256_MISMATCH', `${cli}: expected ${pin.cliSha256}, got ${actual}`);
  }
  return { cli, version: pkg.version, sha256: actual };
}

function verifySnowLuma(baseline, rootDir, homeDir) {
  const pin = baseline.snowluma;
  const approvedDir = path.resolve(pin.approvedDir.replace('{HOME}', homeDir));
  const cfgPath = path.join(rootDir, pin.projectConfigRelPath);
  const cfg = readJson(cfgPath, 'SNOWLUMA_CONFIG_MISSING');
  if (!cfg.dir || norm(cfg.dir) !== norm(approvedDir)) {
    fail('SNOWLUMA_DIR_NOT_APPROVED', `config dir ${cfg.dir} != approved ${approvedDir}`);
  }
  const pluginCfgPath = path.join(rootDir, pin.pluginConfigRelPath);
  const pluginCfg = readJson(pluginCfgPath, 'SNOWLUMA_PLUGIN_CONFIG_MISSING');
  if (!pluginCfg.snowluma || norm(String(pluginCfg.snowluma.dir || '')) !== norm(approvedDir)) {
    fail('SNOWLUMA_PLUGIN_DIR_MISMATCH', `plugin snowluma.dir does not match approved ${approvedDir}`);
  }
  const dirSt = assertRegularDir(approvedDir);
  assertRealPath(approvedDir, approvedDir, 'SNOWLUMA_DIR_REDIRECTED');
  const pkg = readJson(path.join(approvedDir, 'package.json'), 'SNOWLUMA_PKG_MISSING');
  if (pkg.version !== pin.version) {
    fail('SNOWLUMA_VERSION_MISMATCH', `expected ${pin.version}, got ${pkg.version}`);
  }
  const release = readJson(path.join(approvedDir, 'release.json'), 'SNOWLUMA_RELEASE_MISSING');
  if (release.version !== pin.version) {
    fail('SNOWLUMA_RELEASE_VERSION_MISMATCH', `release.json expected ${pin.version}, got ${release.version}`);
  }
  const indexMjs = path.join(approvedDir, 'index.mjs');
  assertPinnedFile(indexMjs, pin.indexMjs, 'SNOWLUMA_INDEX');
  const fd = fs.openSync(indexMjs, 'r');
  try {
    const prefixLen = Buffer.byteLength(pin.indexMjs.requiredPrefix);
    const head = Buffer.alloc(prefixLen);
    fs.readSync(fd, head, 0, prefixLen, 0);
    if (head.toString('utf8') !== pin.indexMjs.requiredPrefix) {
      fail('SNOWLUMA_INDEX_STRUCTURE', `${indexMjs}: entry module structure mismatch`);
    }
  } finally {
    fs.closeSync(fd);
  }
  const nodeExe = path.join(approvedDir, 'node.exe');
  assertPinnedFile(nodeExe, pin.nodeExe, 'SNOWLUMA_NODE');
  assertPeStructure(nodeExe, pin.nodeExe.peMachine, pin.nodeExe.peOptionalMagic, 'SNOWLUMA_NODE');
  for (const rel of pin.requiredNativeModules) {
    const nativePath = path.join(approvedDir, rel);
    const st = assertRegularFile(nativePath, 'SNOWLUMA_NATIVE_MISSING');
    assertRealPath(nativePath, nativePath, 'SNOWLUMA_NATIVE_REDIRECTED');
    if (st.size === 0) fail('SNOWLUMA_NATIVE_MISSING', `${nativePath}: empty`);
    assertPeStructure(nativePath, pin.nodeExe.peMachine, pin.nodeExe.peOptionalMagic, 'SNOWLUMA_NATIVE');
  }
  return { dir: approvedDir, version: pkg.version, indexMjs, nodeExe, indexSha256: pin.indexMjs.sha256, nodeSha256: pin.nodeExe.sha256 };
}

function assertRegularDir(dir) {
  let st;
  try {
    st = fs.lstatSync(dir);
  } catch {
    fail('SNOWLUMA_DIR_MISSING', `approved dir missing: ${dir}`);
  }
  if (st.isSymbolicLink() || !st.isDirectory()) {
    fail('SNOWLUMA_DIR_REDIRECTED', `approved dir is not a real directory: ${dir}`);
  }
  return st;
}

export function verifyExternalRuntime(options = {}) {
  const rootDir = options.rootDir || process.env.DAFEIYU_ROOT;
  if (!rootDir) fail('DAFEIYU_ROOT_MISSING', 'DAFEIYU_ROOT is required; no fallback root is allowed');
  if (!fs.existsSync(rootDir)) fail('DAFEIYU_ROOT_MISSING', `root does not exist: ${rootDir}`);
  const components = options.components || ['dsh', 'snowluma'];
  if (!Array.isArray(components) || components.length === 0 || components.some((name) => !['dsh', 'snowluma'].includes(name))) {
    fail('COMPONENTS_INVALID', 'components must contain dsh and/or snowluma');
  }
  const homeDir = options.homeDir || os.homedir();
  const baseline = options.baseline || loadBaseline(options.baselinePath);
  return {
    dafeiyuRoot: path.resolve(rootDir),
    baselineId: baseline.baselineId,
    dsh: components.includes('dsh') ? verifyDsh(baseline) : undefined,
    snowluma: components.includes('snowluma') ? verifySnowLuma(baseline, path.resolve(rootDir), homeDir) : undefined,
    status: 'PASS'
  };
}

function parseArgs(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i += 2) {
    const key = argv[i];
    if (!['--root', '--baseline', '--home', '--component'].includes(key)) {
      throw new PreflightError('BAD_ARGUMENT', `unknown argument ${key}`);
    }
    opts[key.slice(2)] = argv[i + 1];
  }
  return opts;
}

export function main(argv = process.argv.slice(2)) {
  try {
    const args = parseArgs(argv);
    const components = args.component ? [args.component] : undefined;
    const result = verifyExternalRuntime({
      rootDir: args.root,
      baselinePath: args.baseline,
      homeDir: args.home,
      components
    });
    console.log(JSON.stringify(result, null, 2));
    return 0;
  } catch (err) {
    console.error(JSON.stringify({ status: 'FAIL', code: err.code || 'UNEXPECTED', message: err.message }, null, 2));
    return 1;
  }
}

if (process.argv[1] && norm(process.argv[1]) === norm(fileURLToPath(import.meta.url))) {
  process.exitCode = main();
}