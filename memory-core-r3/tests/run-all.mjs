/**
 * AURABOT-B4.2-R2 全局测试门禁聚合执行器
 * 自包含、零外部兄弟目录依赖、全流程真实执行
 */

import { spawnSync } from 'node:child_process'
import { resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const __filename = fileURLToPath(import.meta.url)
const __dirname = dirname(__filename)
const rootDir = resolve(__dirname, '..')

const TEST_SUITES = [
  {
    name: 'mcore-tests/test-privacy.mjs',
    path: resolve(rootDir, 'mcore-tests/test-privacy.mjs'),
    desc: '记录级可见性、隐私降级防护、连续性便签与身份伪造防御 (40 tests)',
    type: 'custom',
  },
  {
    name: 'mcore-tests/test-chinese-search.mjs',
    path: resolve(rootDir, 'mcore-tests/test-chinese-search.mjs'),
    desc: '中文单字与多字检索 BM25 准确性验证 (11 tests)',
    type: 'custom',
  },
  {
    name: 'mcore-tests/test-auto-mem-003-value-guard.mjs',
    path: resolve(rootDir, 'mcore-tests/test-auto-mem-003-value-guard.mjs'),
    desc: 'P0 核心价值观公理、情绪禁写锁与 G7 反毒化闸门 (71 tests)',
    type: 'custom',
  },
  {
    name: 'test-privacy-remediation.mjs',
    path: resolve(rootDir, 'test-privacy-remediation.mjs'),
    desc: '27 条 PRIVATE_OWNER 合成记忆与多维度隐私隔离独立套件 (11 tests)',
    type: 'node-test',
  },
  {
    name: 'tests/test-privacy-r1-r10.mjs',
    path: resolve(rootDir, 'tests/test-privacy-r1-r10.mjs'),
    desc: 'R-01 ~ R-10 全局端点权限封堵与隐私防线综合攻击套件 + 正向验证 (16 tests)',
    type: 'node-test',
  },
  {
    name: 'tests/test-runtime-safety.mjs',
    path: resolve(rootDir, 'tests/test-runtime-safety.mjs'),
    desc: '生产运行安全配置检查：127.0.0.1 监听、external 禁用、dataDir 校验、冷备份隔离与 G1 生产预检 (23 tests)',
    type: 'node-test',
  },
  {
    name: 'tests/test-p0-migration-integrity.mjs',
    path: resolve(rootDir, 'tests/test-p0-migration-integrity.mjs'),
    desc: '增量迁移 P0 保护原因与标签保留、迁移回填、幂等性与完整性断言 (6 tests, 合成 legacy DB 零生产依赖)',
    type: 'node-test',
  },
  // AURABOT-MEMORY-CONTINUITY-FIX-001：连续性 / 群聊记忆 / Dual-track / 自然纠偏 定向回归
  {
    name: 'tests/test-continuity-autocognition.mjs',
    path: resolve(rootDir, 'tests/test-continuity-autocognition.mjs'),
    desc: 'Continuity Note 自主认知区块：真实 text 列 / 隐私隔离 / 重启持久 / SQL 故障显式降级 (4 tests)',
    type: 'node-test',
  },
  {
    name: 'tests/test-groupchat-dualtrack.mjs',
    path: resolve(rootDir, 'tests/test-groupchat-dualtrack.mjs'),
    desc: '群聊 PUBLIC / PRIVATE_OWNER 隔离矩阵 + Dual-track 身份传递与任务脱敏 (16 tests)',
    type: 'node-test',
  },
  {
    name: 'tests/test-natural-correction-http.mjs',
    path: resolve(rootDir, 'tests/test-natural-correction-http.mjs'),
    desc: '自然语言纠偏真实 HTTP E2E：墓碑 / revision / 重启持久 / 失败矩阵 (3 tests)',
    type: 'node-test',
  },
  {
    name: 'tests/test-config-authority.mjs',
    path: resolve(rootDir, 'tests/test-config-authority.mjs'),
    desc: 'Core 配置策略真源、Schema、迁移幂等、API 认证与读回、autoMem/反思契约',
    type: 'node-test',
  },
  {
    name: 'tests/test-plugin-chain.mjs',
    path: resolve(rootDir, 'tests/test-plugin-chain.mjs'),
    desc: '真实插件 MemoryCoreClient/Adapter → Core 调用链：连续性 / 群聊检索 / Track A / 纠偏 (8 tests)',
    type: 'node-test',
  },
  {
    name: 'tests/test-reflection-cursor-retry.mjs',
    path: resolve(rootDir, 'tests/test-reflection-cursor-retry.mjs'),
    desc: '反思游标推进、有限重试与毒丸隔离、认知边界校准 (6 tests)',
    type: 'node-test',
  },
  // AURABOT-REV3.1.1-MINIMAL-REPAIR-001：反思事务原子性 / 毒丸批次上界 / L3 代码级准入独立验证
  {
    name: 'tests/test-reflection-tx-atomicity-001.mjs',
    path: resolve(rootDir, 'tests/test-reflection-tx-atomicity-001.mjs'),
    desc: '反思持久化事务原子性五类 SQL 故障注入：整体回滚 / 游标不动 / 异常不吞 (6 tests)',
    type: 'node-test',
  },
  {
    name: 'tests/test-reflection-poison-batch-001.mjs',
    path: resolve(rootDir, 'tests/test-reflection-poison-batch-001.mjs'),
    desc: '毒丸批次上界锁定首次 maxSeq、新经历不被跳过、成功重试边界 (2 tests)',
    type: 'node-test',
  },
  {
    name: 'tests/test-reflection-l3-admission-001.mjs',
    path: resolve(rootDir, 'tests/test-reflection-l3-admission-001.mjs'),
    desc: 'L3 代码级语义准入：单次互动降级 reflection+L2 / 稳定事实保留 fact+L3 (3 tests)',
    type: 'node-test',
  },
  // AURABOT-REV3.1.2-MINIMAL-REPAIR-001：并发隔离 / 证据级 L3 / 副本遗忘屏障
  {
    name: 'tests/test-rev312-reflection-concurrency.mjs',
    path: resolve(rootDir, 'tests/test-rev312-reflection-concurrency.mjs'),
    desc: 'Reflection 并发重复隔离：同批只允许一次有效隔离、游标只推进一次、新经历不被跳过 (3 tests)',
    type: 'node-test',
  },
  {
    name: 'tests/test-rev312-reflection-l3-evidence.mjs',
    path: resolve(rootDir, 'tests/test-rev312-reflection-l3-evidence.mjs'),
    desc: 'fact+L3 证据正文准入：无关经历不可背书、正例保留、伪造引用丢弃 (4 tests)',
    type: 'node-test',
  },
  {
    name: 'tests/test-rev312-pending-delete-sync.mjs',
    path: resolve(rootDir, 'tests/test-rev312-pending-delete-sync.mjs'),
    desc: 'PENDING_DELETE 副本同步屏障：主副本一致、重启持久、取消/审批、旧 upsert 不复活、失序与故障回滚 (9 tests)',
    type: 'node-test',
  },
  {
    name: 'tests/test-f02-f06-closeout.mjs',
    path: resolve(rootDir, 'tests/test-f02-f06-closeout.mjs'),
    desc: '统一候选 F-02 ~ F-06 定向回归 (5 tests)',
    type: 'node-test',
  },
  {
    name: 'tests/test-f04-evidence-provenance.mjs',
    path: resolve(rootDir, 'tests/test-f04-evidence-provenance.mjs'),
    desc: 'F-04 真实证据来源、默认 dry-run、幂等回填与导出恢复一致性 (4 tests)',
    type: 'node-test',
  },
  {
    name: 'tests/test-f06-identity-cold-start.mjs',
    path: resolve(rootDir, 'tests/test-f06-identity-cold-start.mjs'),
    desc: 'F-06 永久身份与主人分离、冷启动前置校验、重启稳定与异身拒绝 (5 tests)',
    type: 'node-test',
  },
  {
    name: 'tests/test-core-failclosed-review.mjs',
    path: resolve(rootDir, 'tests/test-core-failclosed-review.mjs'),
    desc: '内部复核补强：非空库缺身份拒绝、主人改绑拒绝、配置/路径禁猜测、迁移零半迁移、health 真实化 (9 tests)',
    type: 'node-test',
  },
]

console.log('======================================================================')
console.log('AURABOT-B4.2-R2: 启动全量自包含测试门禁套件')
console.log('======================================================================\n')

let totalPass = 0
let totalFail = 0
let totalSkip = 0
let totalLoadError = 0
let totalLeak = 0

const suiteResults = []

for (const suite of TEST_SUITES) {
  process.stdout.write(`▶ 运行套件: ${suite.name} ... `)
  const startTime = Date.now()

  const res = spawnSync('node', ['--no-warnings', suite.path], {
    cwd: rootDir,
    encoding: 'utf8',
    env: { ...process.env, NODE_ENV: 'test' },
  })

  const duration = Date.now() - startTime
  const stdout = res.stdout || ''
  const stderr = res.stderr || ''
  const output = stdout + '\n' + stderr

  let pass = 0
  let fail = 0
  let skip = 0
  let loadError = 0

  if (res.error) {
    loadError = 1
  }

  if (suite.type === 'custom') {
    // 匹配 passed=X failed=Y 或 X 通过, Y 失败
    const mCustom1 = output.match(/passed=(\d+)\s+failed=(\d+)/)
    const mCustom2 = output.match(/(\d+)\s*通过[,\s]+(\d+)\s*失败/)
    if (mCustom1) {
      pass = parseInt(mCustom1[1], 10)
      fail = parseInt(mCustom1[2], 10)
    } else if (mCustom2) {
      pass = parseInt(mCustom2[1], 10)
      fail = parseInt(mCustom2[2], 10)
    } else {
      if (res.status === 0) pass = 1
      else {
        fail = 1
        loadError = 1
      }
    }

    // 修复 B-15: 若子进程退出码非 0，即使前面输出了 passed 统计，也必须判定为失败
    if (res.status !== 0 && fail === 0) {
      fail = 1
      loadError = 1
    }
  } else if (suite.type === 'node-test') {
    const mPass = output.match(/ℹ\s+pass\s+(\d+)/)
    const mFail = output.match(/ℹ\s+fail\s+(\d+)/)
    const mSkip = output.match(/ℹ\s+skipped\s+(\d+)/)
    if (mPass) pass = parseInt(mPass[1], 10)
    if (mFail) fail = parseInt(mFail[1], 10)
    if (mSkip) skip = parseInt(mSkip[1], 10)

    if (res.status !== 0 && fail === 0) {
      loadError = 1
      fail = 1
    }
  }

  // 检测输出中是否存在任何泄露关键字告警或泄露失败
  if (output.includes('LEAK_DETECTED') || output.includes('隐私泄漏')) {
    totalLeak++
  }

  const ok = res.status === 0 && fail === 0 && loadError === 0
  if (ok) {
    console.log(`[PASS] (${duration}ms, ${pass} 用例通过)`)
  } else {
    console.log(`[FAIL] (退出码: ${res.status}, 耗时: ${duration}ms)`)
    console.log(output)
  }

  totalPass += pass
  totalFail += fail
  totalSkip += skip
  totalLoadError += loadError

  suiteResults.push({
    name: suite.name,
    desc: suite.desc,
    status: ok ? 'PASS' : 'FAIL',
    exitCode: res.status,
    pass,
    fail,
    skip,
    durationMs: duration,
  })
}

console.log('\n======================================================================')
console.log('AURABOT-B4.2-R2 全局测试门禁汇总报告')
console.log('======================================================================')
console.log(`PASS:        ${totalPass}`)
console.log(`FAIL:        ${totalFail}`)
console.log(`SKIP:        ${totalSkip}`)
console.log(`LOAD_ERROR:  ${totalLoadError}`)
console.log(`LEAK:        ${totalLeak}`)
console.log('----------------------------------------------------------------------')
for (const s of suiteResults) {
  console.log(`- [${s.status}] ${s.name} (${s.pass} pass, ${s.fail} fail, ${s.durationMs}ms)`)
  console.log(`    ${s.desc}`)
}
console.log('======================================================================')

if (totalFail > 0 || totalLoadError > 0 || totalLeak > 0 || suiteResults.some((s) => s.status === 'FAIL')) {
  console.error('\n❌ 测试门禁未通过：存在失败或加载错误。')
  process.exit(1)
} else {
  console.log('\n✔ 全部测试套件 100% 独立执行通过，退出码 0。')
  process.exit(0)
}
