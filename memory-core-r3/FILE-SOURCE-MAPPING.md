# Memory Core R3 Production Artifact - File Source Mapping (RC3)

**任务基准**: `AURABOT-R3-RELEASE-CLOSURE-001`  
**基线来源 Commit**: `f47f8a1` / 研发分支 Commit `577c840` / 独立修复 Commit `0004ba2` (`fix/r3-review-002`)  
**目标目录**: `D:\DaFeiYu\Artifacts\memory-core-r3-prod-rc3\`  
**状态**: `RELEASE_READY`  

---

## 一、轻量发布收口与最终问题闭环总览

1. **简化数据库回滚方案 (P1-1)**：
   - 裁决拒绝引入企业级 CDC 或增量状态/墓碑重放引擎，坚持个人单机数字生命简洁可靠原则。
   - 采用一致性冷备份（带 `integrity_check` 校验）物理还原；故障现场完整保留至 `$INCIDENT_DIR`，严禁就地覆盖或销毁。
   - 严格落实安全红线：若无兼容且通过隐私验收的安全版本，保持停机等待，严禁拉起存在隐私违规的 `48000b5`。

2. **HTTP 隐私测试证据闭环 (P1-2)**：
   - 全面核对并直接复用正式 RC3 交付物内 214 项自包含回归测试证据。
   - C7 私密 Reflection Pool 群聊隔离：直接对应 `tests/test-privacy-r1-r10.mjs` 子测试 `B-03`，真实 HTTP 调用验证群聊命中私密反思数为 0。
   - C9 自然纠偏与 P0 防御：直接对应 `tests/test-natural-correction-http.mjs` 子测试 `E2E-1` 与 `E2E-2`，涵盖 P1 私聊纠偏成功（200 + `REVOKED_WITH_TOMBSTONE`）、P0 纠偏拒绝（409 + `PROTECTED_BLOCKED`）、墓碑持久化（`revoked_by=10000001`）、`memoryRevision` 递增及重启持久性。

3. **显式生产配置选择 (P1-3)**：
   - 确认 `src/config.js` 原生支持 `process.env.MC_CONFIG`。生产部署手册明确生产启动必须显式传入 `MC_CONFIG` 绝对路径。
   - 隔离沙盒实测验证：显式指定 `MC_CONFIG` 启动 RC3，精准绑定 17929 端口与独立数据目录，`/health` 探针返回 PID 与进程真实 PID 严格一致。

4. **降级非阻断项修正**：
   - SQLite 业务表数量以 `sqlite_master` 为唯一权威真源，将 `pending_deletes` 纳入业务表统计，口径修正为 26 张业务表（排除 `sqlite_sequence` 内部对象）。
   - Node.js 运行时明确记录宿主机实际环境 `C:\nvm4w\nodejs\node.exe` (v24.11.1)，不强行多版本考古。

---

## 二、受控交付文件来源与变换分类映射清单（共 67 项）

| 文件路径 | 源基线状态 | 变换与分类说明 |
|---|---|---|
| `.gitignore` | 精确匹配 `f47f8a1` | 原样移植，无修改 |
| `config/default.json` | 精确匹配 `f47f8a1` | 原样移植，无修改 |
| `config/dev.json` | 精确匹配 `f47f8a1` | 原样移植，无修改 |
| `config/dev.json.example` | 精确匹配 `f47f8a1` | 原样移植，无修改 |
| `fixtures/chatlog-archive/README.txt` | 精确匹配 `f47f8a1` | 原样移植，无修改 |
| `fixtures/chatlog/README.txt` | 精确匹配 `f47f8a1` | 原样移植，无修改 |
| `fixtures/memories.json` | 精确匹配 `f47f8a1` | 原样移植，无修改 |
| `mcore-tests/helpers.mjs` | 精确匹配 `f47f8a1` | 原样移植，无修改 |
| `mcore-tests/test-auto-mem-003-value-guard.mjs` | 精确匹配 `f47f8a1` | 原样移植，无修改 |
| `mcore-tests/test-chinese-search.mjs` | 精确匹配 `f47f8a1` | 原样移植，无修改 |
| `mcore-tests/test-privacy.mjs` | 精确匹配 `f47f8a1` | 原样移植，无修改 |
| `package.json` | 精确匹配 `f47f8a1` | 原样移植，无修改 |
| `src/api.js` | 精确匹配 `f47f8a1` | 原样移植，无修改 |
| `src/backup-v2.js` | 派生自 `f47f8a1` | 解耦 prod-guard.js 改用 runtime-safety.js；分离生产目标与原始冷备份保护 |
| `src/backup.js` | 派生自 `f47f8a1` | 解耦 prod-guard.js，改为引入 runtime-safety.js |
| `src/config.js` | 派生自 `f47f8a1` | 移除评审机个人路径污染，采用通用旧路径匹配与 runtime-safety 守卫，支持 MC_CONFIG |
| `src/continuity.js` | 精确匹配 `f47f8a1` | 原样移植，无修改 |
| `src/db.js` | 精确匹配 `f47f8a1` | 原样移植，无修改 |
| `src/dual-track.js` | 精确匹配 `f47f8a1` | 原样移植，无修改 |
| `src/endocrine.js` | 精确匹配 `f47f8a1` | 原样移植，无修改 |
| `src/evidence-id.js` | 精确匹配 `f47f8a1` | 原样移植，无修改 |
| `src/export-legacy.mjs` | 精确匹配 `f47f8a1` | 原样移植，无修改 |
| `src/extract-worker.mjs` | 派生自 `f47f8a1` | 解耦 prod-guard.js，改为引入 runtime-safety.js |
| `src/extract.js` | 精确匹配 `f47f8a1` | 原样移植，无修改 |
| `src/gates.js` | 精确匹配 `f47f8a1` | 原样移植，无修改 |
| `src/identity-assembly.js` | 精确匹配 `f47f8a1` | 原样移植，无修改 |
| `src/identity.js` | 精确匹配 `f47f8a1` | 原样移植，无修改 |
| `src/inquiry.js` | 精确匹配 `f47f8a1` | 原样移植，无修改 |
| `src/instance-lock.js` | 精确匹配 `f47f8a1` | 原样移植，无修改 |
| `src/lifecycle.js` | 精确匹配 `f47f8a1` | 原样移植，无修改 |
| `src/llm.js` | 精确匹配 `f47f8a1` | 原样移植，无修改 |
| `src/m4-snapshot.mjs` | 派生自 `f47f8a1` | 解耦 prod-guard.js，改为引入 runtime-safety.js |
| `src/main.js` | 派生自 `f47f8a1` | 解耦 prod-guard.js，改为引入 runtime-safety.js |
| `src/migrate.js` | 派生自 `f47f8a1` | 解耦 prod-guard.js，改为引入 runtime-safety.js |
| `src/migration-v2.js` | 派生自 `f47f8a1` (RC3 定点修复) | 统一前置安全守卫；匹配权威 P0 公理；细粒度判定变动，实现绝对幂等与 zero-update |
| `src/natural-correct.js` | 精确匹配 `f47f8a1` | 原样移植，无修改 |
| `src/pending-delete.js` | 精确匹配 `f47f8a1` | 原样移植，无修改 |
| `src/plugin-adapter/memory-core-adapter.js` | 精确匹配 `f47f8a1` | 原样移植，无修改 |
| `src/plugin-adapter/memory-core-client.js` | 精确匹配 `f47f8a1` | 原样移植，无修改 |
| `src/policy.js` | 精确匹配 `f47f8a1` | 原样移植，无修改 |
| `src/portable-audit.js` | 精确匹配 `f47f8a1` | 原样移植，无修改 |
| `src/portable-export.js` | 精确匹配 `f47f8a1` | 原样移植，无修改 |
| `src/portable-restore.js` | 派生自 `f47f8a1` | 解耦 prod-guard.js，改为引入 runtime-safety.js |
| `src/portable-sync.js` | 派生自 `f47f8a1` | 解耦 prod-guard.js，改为引入 runtime-safety.js |
| `src/portable-verify.js` | 精确匹配 `f47f8a1` | 原样移植，无修改 |
| `src/reflection.js` | 精确匹配 `f47f8a1` | 原样移植，无修改 |
| `src/runtime-safety.js` | 新增 (RC3 定点修复) | 生产安全守卫：无评审机污染、生产目标解耦、受控冷备份保护、符号链接与跨目录逃逸检查 |
| `src/search.js` | 精确匹配 `f47f8a1` | 原样移植，无修改 |
| `src/shadow.js` | 精确匹配 `f47f8a1` | 原样移植，无修改 |
| `src/slot.js` | 精确匹配 `f47f8a1` | 原样移植，无修改 |
| `src/store.js` | 精确匹配 `f47f8a1` | 原样移植，无修改 |
| `src/sync-ledger.js` | 精确匹配 `f47f8a1` | 原样移植，无修改 |
| `src/sync-prod.mjs` | 派生自 `f47f8a1` | 解耦 prod-guard.js，改为引入 runtime-safety.js |
| `src/token-budget.js` | 精确匹配 `f47f8a1` | 原样移植，无修改 |
| `src/traits.js` | 精确匹配 `f47f8a1` | 原样移植，无修改 |
| `src/value-guard.js` | 派生自 `f47f8a1` (RC3 定点修复) | initP0ValueAxioms 严格幂等不修改正确记录与 updated_at；verifyP0Integrity 覆盖 6 项权威属性 |
| `test-privacy-remediation.mjs` | 精确匹配 `f47f8a1` | 原样移植，无修改 |
| `tests/run-all.mjs` | 派生自 `f47f8a1` | 注册 test-runtime-safety 与 test-p0-migration-integrity 套件 |
| `tests/test-continuity-autocognition.mjs` | 精确匹配 `f47f8a1` | 原样移植，无修改 |
| `tests/test-groupchat-dualtrack.mjs` | 精确匹配 `f47f8a1` | 原样移植，无修改 |
| `tests/test-natural-correction-http.mjs` | 精确匹配 `f47f8a1` | 原样移植，无修改 |
| `tests/test-p0-migration-integrity.mjs` | 新增 (RC3 定点回归套件) | 增量迁移 P0 保护原因与标签保留、6 项权威属性防篡改断言、全字段（含 updated_at）真正幂等回归 (6 tests) |
| `tests/test-plugin-chain.mjs` | 精确匹配 `f47f8a1` | 原样移植，无修改 |
| `tests/test-privacy-r1-r10.mjs` | 精确匹配 `f47f8a1` | 原样移植，无修改 |
| `tests/test-runtime-safety.mjs` | 新增 (RC3 定点回归套件) | 生产运行安全配置校验套件、runMigrationV2 前置保护、符号链接逃逸防御 (15 tests) |
| `DEPLOYMENT-AND-ROLLBACK-MANUAL.md` | 交付文档 | 生产发布、中转核验、成对冷备份回滚（零 CDC）、26 业务表与前置自检操作手册 (RC3 最终收口版) |
| `FILE-SOURCE-MAPPING.md` | 交付文档与审计元数据 | 交付物文件来源、变更追踪与变换分类映射清单 (RC3 最终收口版) |

---

## 三、统计汇总与口径对账

- **Manifest 清册校验文件数**: 67 项（覆盖除 Manifest 自身外的所有交付代码、测试、配置与文档）
- **Git 跟踪总文件数**: 68 个（包含 `ARTIFACT-MANIFEST-SHA256.txt` 自身）
- **精确匹配源基线**: 49 项
- **安全解耦变换**: 10 项 (`backup-v2.js`, `backup.js`, `extract-worker.mjs`, `m4-snapshot.mjs`, `main.js`, `migrate.js`, `portable-restore.js`, `portable-sync.js`, `sync-prod.mjs`, `tests/run-all.mjs`)
- **定点核心修复**: 4 项 (`src/config.js`, `src/runtime-safety.js`, `src/migration-v2.js`, `src/value-guard.js`)
- **定向新增回归套件**: 2 项 (`tests/test-runtime-safety.mjs`, `tests/test-p0-migration-integrity.mjs`)
- **交付文档与元数据**: 2 项 (`DEPLOYMENT-AND-ROLLBACK-MANUAL.md`, `FILE-SOURCE-MAPPING.md`)
- **独立校验清册**: 1 项 (`ARTIFACT-MANIFEST-SHA256.txt`)
- **未提交 WIP 混入**: 0 (零混入)
- **prod-guard.js 依赖**: 0 (零引用)
- **评审机绝对路径污染**: 0 (零硬编码)
`
