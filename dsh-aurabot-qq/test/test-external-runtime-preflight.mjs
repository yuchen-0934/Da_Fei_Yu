// Adversarial preflight tests (AURABOT-WORKSPACE-CLOSEOUT-005).
// All tampering happens on synthetic temp copies; the real installs are only
// read (positive PASS case). Failure must occur before any target launch.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { verifyExternalRuntime, loadBaseline, DEFAULT_BASELINE_PATH } from '../scripts/verify-external-runtime.mjs';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const LAUNCHER = path.join(SCRIPT_DIR, '..', 'scripts', 'start-project.mjs');
const PREFIX = 'import { createRequire as __snowlumaCreateRequire } from "node:module";';

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function makePe(size) {
  const buf = Buffer.alloc(size, 0x90);
  buf.write('MZ', 0, 'latin1');
  buf.writeUInt32LE(64, 0x3c);
  buf.write('PE\0\0', 64, 'latin1');
  buf.writeUInt16LE(0x8664, 64 + 4);
  buf.writeUInt16LE(0x20b, 64 + 24);
  return buf;
}

function makeIndex(size) {
  const head = Buffer.from(PREFIX + '\n// synthetic snowluma entry\n');
  const buf = Buffer.alloc(size, 0x20);
  head.copy(buf, 0);
  return buf;
}

function makeSyntheticEnv(t) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'aurabot-preflight-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const home = path.join(base, 'home');
  const snowDir = path.join(home, 'SnowLuma');
  const root = path.join(base, 'root');
  const dshLib = path.join(base, 'dsh-install', 'lib');
  fs.mkdirSync(path.join(snowDir, 'native'), { recursive: true });
  fs.mkdirSync(path.join(root, 'Config'), { recursive: true });
  fs.mkdirSync(path.join(root, 'Runtime', 'DSH-Prod', 'dsh-home', 'plugins-data', 'aurabot'), { recursive: true });
  fs.mkdirSync(dshLib, { recursive: true });

  const indexBuf = makeIndex(4096);
  const nodeBuf = makePe(8192);
  const nativeBuf = makePe(2048);
  const cliBuf = Buffer.from('#!/usr/bin/env node\n// synthetic dsh cli\nconsole.log("dsh");\n');
  fs.writeFileSync(path.join(snowDir, 'index.mjs'), indexBuf);
  fs.writeFileSync(path.join(snowDir, 'node.exe'), nodeBuf);
  fs.writeFileSync(path.join(snowDir, 'native', 'snowluma-win32-x64.node'), nativeBuf);
  fs.writeFileSync(path.join(snowDir, 'native', 'websocket-win32-x64.node'), nativeBuf);
  fs.writeFileSync(path.join(snowDir, 'package.json'), JSON.stringify({ name: '@snowluma/runtime', version: '2.1.1' }));
  fs.writeFileSync(path.join(snowDir, 'release.json'), JSON.stringify({ version: '2.1.1', target: 'win32-x64' }));
  fs.writeFileSync(path.join(dshLib, 'bin.js'), cliBuf);
  fs.writeFileSync(path.join(base, 'dsh-install', 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh', version: '0.2.1-rc.2' }));
  fs.writeFileSync(path.join(root, 'Config', 'snowluma-prod.json'), JSON.stringify({ dir: snowDir }));
  fs.writeFileSync(
    path.join(root, 'Runtime', 'DSH-Prod', 'dsh-home', 'plugins-data', 'aurabot', 'config.json'),
    JSON.stringify({ snowluma: { dir: snowDir, autoStart: false, autoAttach: false } })
  );

  const baseline = loadBaseline(DEFAULT_BASELINE_PATH);
  baseline.baselineId = 'SYNTHETIC-TEST';
  baseline.dsh.approvedCliPath = path.join(dshLib, 'bin.js');
  baseline.dsh.cliSha256 = sha256(cliBuf);
  baseline.dsh.cliSizeBytes = cliBuf.length;
  baseline.snowluma.approvedDir = snowDir;
  baseline.snowluma.indexMjs.sha256 = sha256(indexBuf);
  baseline.snowluma.indexMjs.sizeBytes = indexBuf.length;
  baseline.snowluma.nodeExe.sha256 = sha256(nodeBuf);
  baseline.snowluma.nodeExe.sizeBytes = nodeBuf.length;
  const baselinePath = path.join(base, 'baseline.json');
  fs.writeFileSync(baselinePath, JSON.stringify(baseline));

  return { base, home, snowDir, root, dshLib, baselinePath, indexBuf, nodeBuf };
}

function verifyEnv(env) {
  return verifyExternalRuntime({ rootDir: env.root, baselinePath: env.baselinePath, homeDir: env.home });
}

function expectFail(env, codePart) {
  assert.throws(() => verifyEnv(env), (err) => {
    assert.ok(err.code && err.code.includes(codePart), `expected code containing ${codePart}, got ${err.code}: ${err.message}`);
    return true;
  });
}

test('preflight case 1: intact synthetic copy passes', (t) => {
  const env = makeSyntheticEnv(t);
  assert.equal(verifyEnv(env).status, 'PASS');
});

test('preflight case 1b: real approved installs pass (read-only)', () => {
  assert.ok(process.env.DAFEIYU_ROOT, 'DAFEIYU_ROOT must be set for the real-install check');
  const result = verifyExternalRuntime({ rootDir: process.env.DAFEIYU_ROOT });
  assert.equal(result.status, 'PASS');
  assert.equal(result.dsh.version, '0.2.1-rc.2');
  assert.equal(result.snowluma.version, '2.1.1');
});

test('preflight case 2: index.mjs replaced by plain text (same size) fails', (t) => {
  const env = makeSyntheticEnv(t);
  fs.writeFileSync(path.join(env.snowDir, 'index.mjs'), Buffer.alloc(env.indexBuf.length, 0x41));
  expectFail(env, 'SNOWLUMA_INDEX_SHA256_MISMATCH');
});

test('preflight case 3: node.exe replaced by plain text fails', (t) => {
  const env = makeSyntheticEnv(t);
  fs.writeFileSync(path.join(env.snowDir, 'node.exe'), Buffer.alloc(env.nodeBuf.length, 0x42));
  expectFail(env, 'SNOWLUMA_NODE_SHA256_MISMATCH');
});

test('preflight case 3b: node.exe replaced by short text fails on size', (t) => {
  const env = makeSyntheticEnv(t);
  fs.writeFileSync(path.join(env.snowDir, 'node.exe'), 'just text, not a binary');
  expectFail(env, 'SNOWLUMA_NODE_SIZE_MISMATCH');
});

test('preflight case 4: empty files fail', (t) => {
  const env = makeSyntheticEnv(t);
  fs.writeFileSync(path.join(env.snowDir, 'index.mjs'), Buffer.alloc(0));
  expectFail(env, 'SNOWLUMA_INDEX_SIZE_MISMATCH');
  const env2 = makeSyntheticEnv(t);
  fs.writeFileSync(path.join(env2.snowDir, 'node.exe'), Buffer.alloc(0));
  expectFail(env2, 'SNOWLUMA_NODE_SIZE_MISMATCH');
});

test('preflight case 5: truncated files fail', (t) => {
  const env = makeSyntheticEnv(t);
  fs.writeFileSync(path.join(env.snowDir, 'node.exe'), env.nodeBuf.subarray(0, env.nodeBuf.length / 2));
  expectFail(env, 'SNOWLUMA_NODE_SIZE_MISMATCH');
  const env2 = makeSyntheticEnv(t);
  fs.writeFileSync(path.join(env2.snowDir, 'index.mjs'), env2.indexBuf.subarray(0, 100));
  expectFail(env2, 'SNOWLUMA_INDEX_SIZE_MISMATCH');
});

test('preflight case 6: index.mjs and node.exe swapped fails', (t) => {
  const env = makeSyntheticEnv(t);
  fs.writeFileSync(path.join(env.snowDir, 'index.mjs'), env.nodeBuf);
  fs.writeFileSync(path.join(env.snowDir, 'node.exe'), env.indexBuf);
  expectFail(env, 'SNOWLUMA_INDEX_SIZE_MISMATCH');
});

test('preflight case 7: missing files fail', (t) => {
  const env = makeSyntheticEnv(t);
  fs.unlinkSync(path.join(env.snowDir, 'node.exe'));
  expectFail(env, 'SNOWLUMA_NODE_MISSING');
  const env2 = makeSyntheticEnv(t);
  fs.unlinkSync(path.join(env2.snowDir, 'index.mjs'));
  expectFail(env2, 'SNOWLUMA_INDEX_MISSING');
  const env3 = makeSyntheticEnv(t);
  fs.unlinkSync(path.join(env3.dshLib, 'bin.js'));
  expectFail(env3, 'DSH_CLI_MISSING');
});

test('preflight case 8: single-byte hash change (size preserved) fails', (t) => {
  const env = makeSyntheticEnv(t);
  const mutated = Buffer.from(env.nodeBuf);
  mutated[4096] ^= 0xff;
  fs.writeFileSync(path.join(env.snowDir, 'node.exe'), mutated);
  expectFail(env, 'SNOWLUMA_NODE_SHA256_MISMATCH');
  const env2 = makeSyntheticEnv(t);
  const cliPath = path.join(env2.dshLib, 'bin.js');
  const cli = fs.readFileSync(cliPath);
  cli[10] ^= 0xff;
  fs.writeFileSync(cliPath, cli);
  expectFail(env2, 'DSH_SHA256_MISMATCH');
});

test('preflight case 9: config redirected to another install dir fails', (t) => {
  const env = makeSyntheticEnv(t);
  const otherDir = path.join(env.base, 'other-install', 'SnowLuma');
  fs.cpSync(env.snowDir, otherDir, { recursive: true });
  fs.writeFileSync(path.join(env.root, 'Config', 'snowluma-prod.json'), JSON.stringify({ dir: otherDir }));
  expectFail(env, 'SNOWLUMA_DIR_NOT_APPROVED');
});

test('preflight case 9b: plugin config mapping mismatch fails', (t) => {
  const env = makeSyntheticEnv(t);
  const pluginCfgPath = path.join(env.root, 'Runtime', 'DSH-Prod', 'dsh-home', 'plugins-data', 'aurabot', 'config.json');
  fs.writeFileSync(pluginCfgPath, JSON.stringify({ snowluma: { dir: path.join(env.base, 'elsewhere') } }));
  expectFail(env, 'SNOWLUMA_PLUGIN_DIR_MISMATCH');
});

test('preflight case 10: junction redirecting approved dir fails', (t) => {
  const env = makeSyntheticEnv(t);
  const hidden = path.join(env.base, 'hidden-copy');
  fs.renameSync(env.snowDir, hidden);
  fs.symlinkSync(hidden, env.snowDir, 'junction');
  expectFail(env, 'SNOWLUMA_DIR_REDIRECTED');
});

test('preflight case 10b: junction redirecting DSH install fails', (t) => {
  const env = makeSyntheticEnv(t);
  const installDir = path.join(env.base, 'dsh-install');
  const hidden = path.join(env.base, 'hidden-dsh');
  fs.renameSync(installDir, hidden);
  fs.symlinkSync(hidden, installDir, 'junction');
  expectFail(env, 'DSH_CLI_REDIRECTED');
});

test('preflight: DSH version mismatch fails', (t) => {
  const env = makeSyntheticEnv(t);
  fs.writeFileSync(path.join(env.base, 'dsh-install', 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh', version: '0.0.0' }));
  expectFail(env, 'DSH_VERSION_MISMATCH');
});

test('preflight: SnowLuma version mismatch fails', (t) => {
  const env = makeSyntheticEnv(t);
  fs.writeFileSync(path.join(env.snowDir, 'package.json'), JSON.stringify({ name: '@snowluma/runtime', version: '0.0.0' }));
  expectFail(env, 'SNOWLUMA_VERSION_MISMATCH');
});

test('preflight: missing DAFEIYU_ROOT fails without fallback', () => {
  const saved = process.env.DAFEIYU_ROOT;
  delete process.env.DAFEIYU_ROOT;
  try {
    assert.throws(() => verifyExternalRuntime({}), (err) => err.code === 'DAFEIYU_ROOT_MISSING');
  } finally {
    if (saved !== undefined) process.env.DAFEIYU_ROOT = saved;
  }
});

function runLauncher(env, extraArgs, launchConfigPath) {
  return spawnSync(process.execPath, [
    LAUNCHER,
    '--root', env.root,
    '--baseline', env.baselinePath,
    '--home', env.home,
    '--launch-config', launchConfigPath,
    ...extraArgs
  ], { encoding: 'utf8', env: { ...process.env, AURABOT_PRODUCTION_LAUNCH_AUTHORIZED: '' } });
}

function makeMarkerLaunch(env) {
  const markerScript = path.join(env.base, 'marker.mjs');
  const markerOut = path.join(env.base, 'marker.out');
  fs.writeFileSync(markerScript, 'import fs from "node:fs"; fs.writeFileSync(process.argv[2], "TARGET_STARTED");');
  const launchConfigPath = path.join(env.base, 'launch-targets.json');
  fs.writeFileSync(launchConfigPath, JSON.stringify({
    schema: 'aurabot.launch-targets.v1',
    targets: {
      marker: { program: '{NODE}', args: [markerScript, markerOut], cwd: env.base, env: {}, requiresProductionAuthorization: false },
      'marker-prod': { program: '{NODE}', args: [markerScript, markerOut], cwd: env.base, env: {}, requiresProductionAuthorization: true }
    }
  }));
  return { launchConfigPath, markerOut };
}

test('launcher: preflight PASS then target starts', (t) => {
  const env = makeSyntheticEnv(t);
  const { launchConfigPath, markerOut } = makeMarkerLaunch(env);
  const res = runLauncher(env, ['--target', 'marker'], launchConfigPath);
  assert.equal(res.status, 0, res.stderr);
  assert.ok(fs.existsSync(markerOut), 'target must run after successful preflight');
});

test('launcher: tampered node.exe blocks target launch', (t) => {
  const env = makeSyntheticEnv(t);
  const { launchConfigPath, markerOut } = makeMarkerLaunch(env);
  fs.writeFileSync(path.join(env.snowDir, 'node.exe'), 'plain text attack');
  const res = runLauncher(env, ['--target', 'marker'], launchConfigPath);
  assert.equal(res.status, 1);
  assert.match(res.stderr, /SNOWLUMA_NODE/);
  assert.ok(!fs.existsSync(markerOut), 'target must NOT start when preflight fails');
});

test('launcher: tampered index.mjs blocks target launch', (t) => {
  const env = makeSyntheticEnv(t);
  const { launchConfigPath, markerOut } = makeMarkerLaunch(env);
  fs.writeFileSync(path.join(env.snowDir, 'index.mjs'), 'plain text attack');
  const res = runLauncher(env, ['--target', 'marker'], launchConfigPath);
  assert.equal(res.status, 1);
  assert.match(res.stderr, /SNOWLUMA_INDEX/);
  assert.ok(!fs.existsSync(markerOut), 'target must NOT start when preflight fails');
});

test('launcher: production target refused without explicit authorization', (t) => {
  const env = makeSyntheticEnv(t);
  const { launchConfigPath, markerOut } = makeMarkerLaunch(env);
  const res = runLauncher(env, ['--target', 'marker-prod'], launchConfigPath);
  assert.equal(res.status, 2);
  assert.match(res.stderr, /PRODUCTION_LAUNCH_NOT_AUTHORIZED/);
  assert.ok(!fs.existsSync(markerOut), 'production target must NOT start without authorization');
});