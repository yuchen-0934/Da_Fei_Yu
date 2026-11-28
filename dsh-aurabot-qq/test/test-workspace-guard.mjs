// G-02: 锁死插件 workspace_dir 单元测试套件
// 验证规则：
// 1. 缺省未配置时 Fail-Closed 阻断（无论通过环境变量还是直接校验）
// 2. 指向 C:\Users\synthetic-user\... 或外部旧目录时 Fail-Closed 阻断
// 3. 指向外部盘符/非法路径时 Fail-Closed 阻断
// 4. 显式设置 DAFEIYU_ROOT 下的 Runtime\... 时正常加载，且 [FINGERPRINT] 打印正确的 workspace_dir
// 5. 系统临时测试目录（tmpdir）合规豁免

import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join, resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createHash } from 'node:crypto'
import { workspaceDirOf, assertWorkspaceDirValid } from '../src/chat/hub.js'
import { apply } from '../src/host.js'
import { STAGING_PERSONA_SHA256 } from '../src/security/core-integrity.js'

// 始终使用系统临时目录中的合成规范根，禁止读取或依赖生产根。
const originalRoot = process.env.DAFEIYU_ROOT
const DAFEIYU_ROOT = mkdtempSync(join(tmpdir(), 'aurabot-workspace-root-'))
process.env.DAFEIYU_ROOT = DAFEIYU_ROOT
after(() => {
  if (originalRoot === undefined) delete process.env.DAFEIYU_ROOT
  else process.env.DAFEIYU_ROOT = originalRoot
  rmSync(DAFEIYU_ROOT, { recursive: true, force: true })
})
const VALID_WORKSPACE = join(DAFEIYU_ROOT, 'Runtime', 'qq-chats')

const __dirname = dirname(fileURLToPath(import.meta.url))

// AURABOT-REV3.1.2 / TASK-04 (DSH 全量测试隔离)：
// 测试人格必须完全脱离生产目录（不得读取 D:\DaFeiYu\Memory\Personality 或任何生产资产）。
// host.apply 的启动前核心人格校验只接受固定字节/哈希的权威人格；这里使用仓内合成 staging 人格夹具
// test/fixtures/rev312-staging-persona.md（以合成 staging 真源 SHA256 为权威），
// 并在调用 apply 时把校验目标显式切到 staging，从而在没有生产人格文件的环境同样可复现。
const SYNTHETIC_STAGING_PERSONA = join(__dirname, 'fixtures', 'rev312-staging-persona.md')

/** 选一个与合法根不同盘符的“体系外”路径，用于断言 Fail-Closed。 */
function outsidePath() {
  const rootDrive = DAFEIYU_ROOT.slice(0, 2).toLowerCase()
  const drive = ['e', 'f', 'g', 'z'].find((d) => d + ':' !== rootDrive) || 'z'
  return `${drive.toUpperCase()}:\\ExternalProject\\qq-chats`
}

function setupTestEnvironment(tempDir) {
  const pDir = join(tempDir, 'plugins-data', 'aurabot', 'personas')
  mkdirSync(pDir, { recursive: true })
  assert.ok(existsSync(SYNTHETIC_STAGING_PERSONA), `缺少合成 staging 人格夹具：${SYNTHETIC_STAGING_PERSONA}`)
  const personaBytes = readFileSync(SYNTHETIC_STAGING_PERSONA)
  assert.equal(createHash('sha256').update(personaBytes).digest('hex'), STAGING_PERSONA_SHA256,
    '合成 staging 人格必须匹配权威 SHA256（避免读取生产人格）')
  writeFileSync(join(pDir, 'dafeiyu.md'), personaBytes)
}

/** apply 的启动前人格校验按 AURABOT_PERSONA_TARGET 选择字节/哈希基线；夹具是 staging 人格，故显式切到 staging。 */
function withStagingPersonaTarget(fn) {
  const originalTarget = process.env.AURABOT_PERSONA_TARGET
  process.env.AURABOT_PERSONA_TARGET = 'staging'
  try {
    return fn()
  } finally {
    if (originalTarget !== undefined) process.env.AURABOT_PERSONA_TARGET = originalTarget
    else delete process.env.AURABOT_PERSONA_TARGET
  }
}

function makeMockCtx(logs = []) {
  return {
    on: () => (() => {}),
    interval: () => (() => {}),
    agents: { on: () => {} },
    sessions: { on: () => {} },
    webServer: { post: () => {}, get: () => {}, register: () => {} },
    timer: {
      setInterval: () => ({ unref: () => {} }),
      setTimeout: () => ({ unref: () => {} }),
    },
    workspaceRegistry: {
      list: () => [],
      create: async (path, title) => ({ path, title }),
    },
    attachments: {},
    systemPrompt: { variable: () => {} },
    llm: { listProviders: () => [] },
    effect: (fn) => fn(),
    provide: () => {},
    get: (_k) => null,
    logger: {
      info: (msg) => logs.push(String(msg)),
      warn: (msg) => logs.push(String(msg)),
      error: (msg) => logs.push(String(msg)),
      debug: () => {},
    },
  }
}

test('G-02-1: workspaceDirOf 解析逻辑（无隐式落盘或硬编码旧目录）', () => {
  const originalEnv = process.env.AURABOT_WORKSPACE
  try {
    delete process.env.AURABOT_WORKSPACE
    assert.equal(workspaceDirOf({}), '')
    assert.equal(workspaceDirOf({ workspaceDir: '' }), '')
    assert.equal(workspaceDirOf({ workspaceDir: '   ' }), '')
    assert.equal(workspaceDirOf({ workspaceDir: 'D:\\DaFeiYu\\Runtime\\qq-chats' }), 'D:\\DaFeiYu\\Runtime\\qq-chats')

    process.env.AURABOT_WORKSPACE = 'D:\\DaFeiYu\\Runtime\\env-ws'
    assert.equal(workspaceDirOf({}), 'D:\\DaFeiYu\\Runtime\\env-ws')
    assert.equal(workspaceDirOf({ workspaceDir: 'D:\\DaFeiYu\\Runtime\\cfg-ws' }), 'D:\\DaFeiYu\\Runtime\\cfg-ws')
  } finally {
    if (originalEnv !== undefined) {
      process.env.AURABOT_WORKSPACE = originalEnv
    } else {
      delete process.env.AURABOT_WORKSPACE
    }
  }
})

test('G-02-2: assertWorkspaceDirValid 路径拦截规则（Fail-Closed）', () => {
  // 1. 缺省未配置
  assert.throws(() => assertWorkspaceDirValid(''), /\[WORKSPACE_DIR_INVALID\]/)
  assert.throws(() => assertWorkspaceDirValid('   '), /\[WORKSPACE_DIR_INVALID\]/)
  assert.throws(() => assertWorkspaceDirValid(null), /\[WORKSPACE_DIR_INVALID\]/)

  // 2. 指向用户主目录、C:\Users\... 或旧目录
  assert.throws(
    () => assertWorkspaceDirValid(join(homedir(), 'Desktop')),
    /\[WORKSPACE_DIR_INVALID\] workspaceDir 严禁指向外部旧目录或个人主目录/
  )
  assert.throws(
    () => assertWorkspaceDirValid('C:\\Users\\synthetic-user\\Aurabot\\qq-chats'),
    /\[WORKSPACE_DIR_INVALID\] workspaceDir 严禁指向外部旧目录或个人主目录/
  )
  assert.throws(
    () => assertWorkspaceDirValid('C:\\Users\\synthetic-user\\Desktop'),
    /\[WORKSPACE_DIR_INVALID\] workspaceDir 严禁指向外部旧目录或个人主目录/
  )
  assert.throws(
    () => assertWorkspaceDirValid('C:\\Aurabot\\qq-chats'),
    /\[WORKSPACE_DIR_INVALID\] workspaceDir 严禁指向外部旧目录或个人主目录/
  )

  // 3. 不在合法体系内（取一个与 DAFEIYU_ROOT 不同盘符的外部路径，保证对任意合法根都成立）
  const outside = outsidePath()
  assert.throws(
    () => assertWorkspaceDirValid(outside),
    /\[WORKSPACE_DIR_INVALID\] workspaceDir 不在合法体系内/
  )

  // 4. 合法路径（以 DAFEIYU_ROOT 推导出的真实合法根）
  const validPath = VALID_WORKSPACE
  assert.equal(assertWorkspaceDirValid(validPath), resolve(validPath))

  // 5. 系统临时目录豁免（测试沙盒）
  const tempPath = join(tmpdir(), 'sandbox-ws-test')
  assert.equal(assertWorkspaceDirValid(tempPath), tempPath)
})

test('G-02-3: 启动自检（apply）：缺省未配置时阻断插件加载', () => {
  const originalEnv = process.env.AURABOT_WORKSPACE
  const originalDataDir = process.env.AURABOT_DATA_DIR
  const originalHome = process.env.DSH_HOME
  const tempDir = mkdtempSync(join(tmpdir(), 'g02-test-unconfigured-'))

  try {
    delete process.env.AURABOT_WORKSPACE
    setupTestEnvironment(tempDir)
    process.env.AURABOT_DATA_DIR = join(tempDir, 'plugins-data', 'aurabot')
    process.env.DSH_HOME = tempDir

    const logs = []
    const mockCtx = makeMockCtx(logs)

    assert.throws(
      () => withStagingPersonaTarget(() => apply(mockCtx)),
      /\[WORKSPACE_DIR_INVALID\] workspaceDir 未配置/
    )
  } finally {
    if (originalEnv !== undefined) process.env.AURABOT_WORKSPACE = originalEnv
    else delete process.env.AURABOT_WORKSPACE
    if (originalDataDir !== undefined) process.env.AURABOT_DATA_DIR = originalDataDir
    else delete process.env.AURABOT_DATA_DIR
    if (originalHome !== undefined) process.env.DSH_HOME = originalHome
    else delete process.env.DSH_HOME
    rmSync(tempDir, { recursive: true, force: true })
  }
})

test('G-02-4: 启动自检（apply）：指向 C:\\Users\\synthetic-user\\... 时阻断插件加载', () => {
  const originalEnv = process.env.AURABOT_WORKSPACE
  const originalDataDir = process.env.AURABOT_DATA_DIR
  const originalHome = process.env.DSH_HOME
  const tempDir = mkdtempSync(join(tmpdir(), 'g02-test-c-users-'))

  try {
    process.env.AURABOT_WORKSPACE = 'C:\\Users\\synthetic-user\\Aurabot\\qq-chats'
    setupTestEnvironment(tempDir)
    process.env.AURABOT_DATA_DIR = join(tempDir, 'plugins-data', 'aurabot')
    process.env.DSH_HOME = tempDir

    const logs = []
    const mockCtx = makeMockCtx(logs)

    assert.throws(
      () => withStagingPersonaTarget(() => apply(mockCtx)),
      /\[WORKSPACE_DIR_INVALID\] workspaceDir 严禁指向外部旧目录或个人主目录/
    )
  } finally {
    if (originalEnv !== undefined) process.env.AURABOT_WORKSPACE = originalEnv
    else delete process.env.AURABOT_WORKSPACE
    if (originalDataDir !== undefined) process.env.AURABOT_DATA_DIR = originalDataDir
    else delete process.env.AURABOT_DATA_DIR
    if (originalHome !== undefined) process.env.DSH_HOME = originalHome
    else delete process.env.DSH_HOME
    rmSync(tempDir, { recursive: true, force: true })
  }
})

test('G-02-5: 启动自检（apply）：显式设置 DAFEIYU_ROOT 下 Runtime\\... 正常加载且 [FINGERPRINT] 输出正确 workspace_dir', () => {
  const originalEnv = process.env.AURABOT_WORKSPACE
  const originalDataDir = process.env.AURABOT_DATA_DIR
  const originalHome = process.env.DSH_HOME
  const tempDir = mkdtempSync(join(tmpdir(), 'g02-test-success-'))

  try {
    const expectedWorkspace = VALID_WORKSPACE
    process.env.AURABOT_WORKSPACE = expectedWorkspace
    setupTestEnvironment(tempDir)
    process.env.AURABOT_DATA_DIR = join(tempDir, 'plugins-data', 'aurabot')
    process.env.DSH_HOME = tempDir

    const logs = []
    const mockCtx = makeMockCtx(logs)

    const instance = withStagingPersonaTarget(() => apply(mockCtx))
    assert.ok(instance, '插件实例必须加载成功')

    const fp = logs.find((l) => l.includes('[FINGERPRINT]'))
    assert.ok(fp, '必须输出 [FINGERPRINT] 日志行')
    assert.ok(
      fp.includes(`workspace_dir=${expectedWorkspace}`),
      `[FINGERPRINT] 必须包含 workspace_dir=${expectedWorkspace}，实际输出: ${fp}`
    )
  } finally {
    if (originalEnv !== undefined) process.env.AURABOT_WORKSPACE = originalEnv
    else delete process.env.AURABOT_WORKSPACE
    if (originalDataDir !== undefined) process.env.AURABOT_DATA_DIR = originalDataDir
    else delete process.env.AURABOT_DATA_DIR
    if (originalHome !== undefined) process.env.DSH_HOME = originalHome
    else delete process.env.DSH_HOME
    rmSync(tempDir, { recursive: true, force: true })
  }
})
