# PRE-V2-CONFIG-AUTHORITY-FIX-001 集中修复交付报告

**日期：** 2026-11-28（Asia/Shanghai）  
**任务：** 大肥鱼配置权威缺陷集中修复（C01–C11）  
**状态：** `CONFIG_AUTHORITY_FIX_COMPLETE` / `READY_FOR_INDEPENDENT_REVIEW`

---

## 1. Git 状态

| 仓库 | 分支 | 起始 HEAD | 最终 HEAD | 最终 Tree | 工作树状态 |
|---|---|---|---|---|---|
| Memory Core (`memory-core-r3`) | `dev` | `ea7fdaf781e43fc3c2e559e8c45cf50afa6daee9` | `75a0dc3a0cf9cdf431f2c20fdec32f5b71ef8dd4` | `2deee000e2813cdfea981faba6e8364215614bb1` | 干净（`git status --porcelain` 空） |
| QQ Plugin (`dsh-aurabot-qq`) | `dev` | `3ba3d6d0ba6f6c8b65d5b36e434b1725f3ddc3d9` | `62415ebb84cce702b4698c57585fbe7c2f02a45d` | `e7524d0fd0ce5fdf6cb61686a467435b4ae6149e` | 干净（`git status --porcelain` 空） |

### 提交记录与修改文件

- **Memory Core**：`75a0dc3 fix(config): enforce authoritative policy semantics`
  - `src/config-policy.js`
  - `tests/test-config-authority.mjs`
- **QQ Plugin**：`62415eb fix(config): close authority migration and write gaps`
  - `src/core/config-authority.js`
  - `src/core/config.js`
  - `src/core/modules.js`
  - `src/modules/memory/index.js`
  - `src/modules/contacts/index.js`
  - `src/chat/commands.js`
  - `src/host.js`
  - `client/client.js`
  - `test/test-config-authority.mjs`

两仓均未触碰 `main`、未移动已有 Authority Tag、未清理现有 `stash@{0}` 或并行 worktree、未发现未处理的用户或并发修改。

---

## 2. C01–C11 修复矩阵

| 编号 | 原始问题与根因 | 修改文件 | 修复方法 | 新增/覆盖测试与结果 | 裁决 |
|---|---|---|---|---|---|
| **C01** | `legacyCorePolicy` 仅存于内存变量；普通技术保存剥离 Core 字段且 `/config/migrate` 在 `setConfig` 前清空变量 | `src/host.js`, `src/core/config-authority.js` | 引入版本化持久迁移快照 `config-migration-snapshot.json`（含 `schemaVersion`、`sourceVersion`、`status`、`sha256` 校验）；空 `policy.memory` 时从提取结果剔除；仅在 Core 读回验证 + Plugin 磁盘写回验证均成功后清理快照 | `test/test-config-authority.mjs`（技术保存后重启恢复并完成迁移，验证快照清理）**PASS** | 已修复 |
| **C02** | Core `merge()` 对所有对象递归合并，导致 `chatModels.privates`、`chatModels.groups`、`group.overrides` 删除项/清空 `{}` 仍保留旧项 | `src/config-policy.js` | 明确 `MAP_PATHS`（`chatModels.privates`、`chatModels.groups`、`group.overrides`）使用整表替换语义，更新 `touched` 时清理旧子路径并标记映射根路径防止后续迁移复活；普通嵌套对象保持递归合并 | `tests/test-config-authority.mjs`（单项删除、空对象清空、重启持久、防迁移复活、409 冲突）**PASS** | 已修复 |
| **C03** | `/quiet`、`/chatty`、`/normal`、`/model` 与 `qq_whitelist` 走本地 `setConfig`，未更新 Core | `src/host.js`, `src/core/modules.js`, `src/chat/commands.js`, `src/modules/contacts/index.js` | 统一通过 `updateCorePolicy` / `api.updateCoreConfig` 写入 Core 并强制读回；`setConfig` 拒绝修改任何 `CORE_POLICY_KEYS` 或 `ownerQQ`（抛 `CORE_POLICY_WRITE_FORBIDDEN`） | `test/test-config-authority.mjs`（`setConfig` 修改 `ownerName` 被拒；命令走 `updateCoreConfig` 离线失败不改内存）**PASS** | 已修复 |
| **C04** | UI 提交完整草稿且 Host 采用服务器当前 `revision`，未核对写后读回内容 | `src/host.js`, `src/core/config-authority.js`, `client/client.js` | 客户端记录 `draftRevision` 并通过 `diffPatch` 只提交修改字段；Host 强制要求 `expectedRevision`，严禁替换为最新 revision，写后读回通过 `corePolicyLeavesMatch` 校验；409 冲突保留草稿并回传最新权威状态 | `test/test-config-authority.mjs`（缺 revision 422、并发 409 冲突、读回匹配校验）**PASS** | 已修复 |
| **C05** | Core `group()` 对 `overrides[id]` 展开 `...GROUP()` 补齐系统默认值，破坏群级继承 | `src/config-policy.js` | `group(..., { sparse: true })` 仅校验并保留 `override` 实际存在的键，不再填充默认值 | `tests/test-config-authority.mjs`（稀疏单叶 `{ cooldownSec: 45 }` 重启后保持稀疏、清空恢复）**PASS** | 已修复 |
| **C06** | `applyCoreSnapshot` 跳过缺失域；`host.js` 仅检查 `cfg.memory.useCore` 而忽略环境变量；缓存未绑定 `coreUrl` | `src/core/config-authority.js`, `src/modules/memory/index.js`, `src/host.js` | 统一 `isCoreEnabled(cfg)`；`applyCoreSnapshot` 校验所有 `CORE_POLICY_KEYS` 及必要 `memory` 字段（缺域抛 `CORE_CONFIG_SNAPSHOT_INCOMPLETE`）；缓存记录 `_cacheMeta.coreUrl` 与 `cachedAt`，地址变化时拒绝复用 | `test/test-config-authority.mjs`（缺域快照拒绝、环境变量启用一致）**PASS** | 已修复 |
| **C07** | 加载时静默丢弃无效 `touched`；`revisionOf` 未覆盖 `touched`；无变化迁移仍更新 `updatedAt` | `src/config-policy.js` | 新增 `validateTouchedPath` 与 `canonicalJson` 确定性序列化；非法 `touched` 直接拒绝；`revisionOf` 覆盖 `schemaVersion + policy + touched`；幂等无变化更新不修改 `updatedAt` 或重写磁盘；原子写入失败清理 `.tmp` | `tests/test-config-authority.mjs`（非法 `touched` 拒绝、仅改 `touched` 变 revision、重复迁移不改 `updatedAt`）**PASS** | 已修复 |
| **C08** | Core 快照未暴露环境变量覆盖后有效值；Plugin 将持久值当有效值且批量标热更新 | `src/config-policy.js`, `src/core/config-authority.js`, `client/client.js` | Core `snapshot()` 增加 `effectivePolicy` 与 `envOverrides`；Plugin `configAuthorityMetadata` 区分 `persistedValue`、`effectiveValue`、`runtimeValue`，为 `memory` 标出 `requiresReload`/`requiresRestart`；客户端完整展示三值及环境变量来源 | Core `tests/test-config-authority.mjs`（`MC_AUTO_MEM_SHADOW=true` 下 `policy` vs `effectivePolicy` vs `envOverrides`）**PASS** | 已修复 |
| **C09** | 客户端失败仅 Toast 并丢弃 `saveVerification`；重新读取按钮走 `/state` 缓存 | `src/host.js`, `client/client.js` | 新增 `/config/refresh` 强制调用 `refreshCorePolicy({ force: true })`；`/save` 返回细粒度 `saveVerification.stage`；客户端失败保留草稿并更新 `saveVerification`/`configAuthority`，重新读取按钮调用 `/config/refresh` | `test/test-config-authority.mjs`（`/config/refresh` 强制增加 Core GET 计数并返回最新权威状态）**PASS** | 已修复 |
| **C10** | 扩展模块 Secret 仅在 `start()` 时登记，且 `host.js` 日志脱敏只覆盖固定子集 | `src/core/config.js`, `src/core/modules.js`, `src/host.js` | 模块发现阶段即调用 `registerModuleSecrets`（不依赖启用状态）；`registerAllSecretsFromConfig` 统一将全部内置与扩展 Secret 注册到 `redact` 与 `publicConfig` | `test/test-config-authority.mjs`（未启动扩展模块 Secret 在 `publicConfig` 置空且在 `redact` 脱敏）**PASS** | 已修复 |
| **C11** | `config.json` 损坏重命名为 `.corrupt-*` 后，下次重启因文件缺失误判为首次安装 | `src/core/config.js` | `loadConfigWithLegacy()` 在 `config.json` 缺失时检查同目录是否存在 `config.json.corrupt-*`；存在则抛 `AURABOT_CONFIG_CORRUPT_LOCKED` 拒绝生成默认配置，直到人工恢复有效 `config.json` | `test/test-config-authority.mjs`（第 1 次损坏隔离，第 2/3 次连续重启阻断，恢复有效文件后正常启动）**PASS** | 已修复 |

---

## 3. 跨仓一致性总结

- **Schema 与契约对齐**：Core `DEFAULT_POLICY` 的 15 个配置域与 Plugin `CORE_POLICY_KEYS` 完全对齐；`MAP_PATHS`（`chatModels.privates`、`chatModels.groups`、`group.overrides`）在 Core 合并、Core 读回校验与 UI `diffPatch` 中均采用一致的整表替换语义。
- **Revision 传递**：`GET /v1/config` → `GET /aurabot/api/state` → UI `draftRevision` → `POST /aurabot/api/save { patch, expectedRevision }` → `POST /v1/config { patch, expectedRevision }` 全链路传递且禁止 Host 擅自替换。
- **迁移与恢复**：`config-migration-snapshot.json` 保护未完成迁移的旧策略，不因技术保存或中途重启丢失；`config.json.corrupt-*` 阻断异常重启下的默认配置重建。
- **Secret 保护**：内置与扩展（含停用扩展）Secret 在 `publicConfig`、`configAuthorityMetadata` 与 `redact()` 共享统一路径表，无明文回传或日志泄漏。

---

## 4. 测试报告

| 测试项 | 执行方式 | 命令 | 结果 |
|---|---|---|---|
| Memory Core 全量门禁 | 真实执行（自包含合成环境） | `node --no-warnings tests/run-all.mjs` | **302 PASS, 0 FAIL, 0 SKIP, 0 LOAD_ERROR, 0 LEAK** |
| QQ Plugin 合成单元测试 | 真实执行（合成 Core / 模拟上下文） | `npm run test:unit` | **217 PASS, 0 FAIL, 0 SKIP** |
| 外部运行环境预检 | 真实执行（只读预检 + 合成校验） | `$env:DAFEIYU_ROOT='D:\DaFeiYu'; npm run test:external-preflight` | **21 PASS, 0 FAIL** |
| DSH 集成测试 | 真实执行（隔离 DSH + 合成适配器） | `node --test --test-reporter=tap test/test-compaction-e2e-dsh.mjs` | **12 PASS, 0 FAIL** |
| JS/ESM 语法检查 | 静态检查 | `node --check`（Core 2 文件、Plugin 9 文件） | **11/11 PASS** |
| Git 格式检查 | 静态检查 | `git diff HEAD^ --check`（两仓） | **PASS（无空白/冲突标记问题）** |

*注：UI 客户端并发与强制刷新行为已通过 Host `/save`、`/config/refresh`、`/config/migrate` HTTP 路由级合成测试及 `client/client.js` 静态语法/结构核对验证，未在真实 Desktop/浏览器现场启动。*

---

## 5. 未解决事项

- 本轮 C01–C11 全部关闭，无已知未完成修复或隐藏失败项。
- 历史 Backlog（`Bridge 共享回执/回滚`、`SnowLuma 密码漂移`、`Bilibili 被动刷新结构`、`agency:read` 等）按范围约束保持原状，未在本轮扩 scope。
- Git Bundle 与 Authority Tag 留待 Codex 集中独立复审通过后再行制作与确立。

---

## 6. 生产边界声明

- **零生产源码修改**（未修改 `Runtime/`、`Releases` 或任何生产目录）。
- **零生产配置修改**（未修改生产 Core/Plugin 配置或 DSH Profile）。
- **零数据库变更**（未触碰生产 SQLite、WAL、SHM、Spool、Diary、Mood）。
- **零服务重启与凭据操作**（未重启现役服务，未读取或轮换 SnowLuma/Core/OneBot 凭据）。
- **零真实 QQ 写操作与真实 LLM 调用**。

---

`CONFIG_AUTHORITY_FIX_COMPLETE`  
`C01_C11_VERIFIED`  
`CORE_PLUGIN_CONTRACT_ALIGNED`  
`MIGRATION_RECOVERY_VERIFIED`  
`CONCURRENT_WRITE_VERIFIED`  
`GIT_DEV_COMMITTED`  
`GIT_WORKTREES_CLEAN`  
`NO_PRODUCTION_CHANGES`  
`READY_FOR_INDEPENDENT_REVIEW`
