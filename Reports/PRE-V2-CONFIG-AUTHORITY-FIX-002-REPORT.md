# PRE-V2-CONFIG-AUTHORITY-FIX-002 收敛修复交付报告

**日期：** 2026-11-29（Asia/Shanghai）  
**任务：** 配置权威关键问题收敛与修复（C01、C03、C10）  
**状态：** `FIX_COMPLETE` / `TEST_VERIFIED` / `GIT_COMMITTED` / `GIT_WORKTREES_CLEAN` / `NO_PRODUCTION_CHANGES` / `INDEPENDENT_REVIEW_READY`

---

## 1. 修复前后根因

| 编号 | 修复前根因 | 修复后机制 |
|---|---|---|
| **C01** | `loadOrCreateMigrationSource` 在存在 `config.json` 键时覆盖已有快照；`/config/migrate` 未严格关联 `POST` 与 `GET` 的 `revision`、`policy`、`touched`，并发写入可能导致误删迁移来源 | 先校验并保留已有未完成迁移快照（`schemaVersion`、`sourceVersion`、`status`、`sha256` 校验，损坏即 Fail-Closed）；`/config/migrate` 严格执行 `Core GET(pre) → Core POST(expectedRevision) → POST 回执核验 → Core GET 关联(revision/policy/touched 一致) → Plugin 持久化 → 磁盘读回 → 清除来源` |
| **C03** | `runCommand`（`/quiet`、`/chatty`、`/normal`、`/model`）、`contacts`（`qq_whitelist`）与 `/persona/use` 调用 `updateCorePolicy` 时未传 `expectedRevision`，在 `merge` 分支直接触发 `422 CONFIG_POLICY_REVISION_REQUIRED`；`runCommand` 自身缺少直接调用的主人校验 | 新增统一内部业务写入入口 `updateCoreBusinessConfig(patchOrBuilder)`：先强制 GET 最新 Core 配置与 `revision`，基于同一快照构造最小补丁并携带 `expectedRevision` 提交，读回核验目标字段及并发变更；`runCommand` 对配置修改命令增加主人守卫 |
| **C10** | `registerAllSecrets` 通过 `importUser()` 动态导入用户扩展，导致安全模式或停用扩展仍执行模块顶层代码并生成 `.snapshot` | `registerAllSecrets()` 改为纯同步静态元数据读取（仅读取 `aurabot.manifest.json` / `manifest.json`），零 `importUser()`、零顶层代码执行、零 `.snapshot` 写入；在路由就绪前同步执行；未声明静态清单的扩展由 `publicConfig` 隐藏 |

---

## 2. C01、C03、C10 分项修复结果

- **C01（迁移结果确认与来源保护）**：**PASS**。覆盖并发新 revision（409 `CORE_MIGRATE_REVISION_CHANGED`）、`touched` 不一致（502 `CORE_MIGRATE_READBACK_MISMATCH`）、GET 读回失败（503 `CORE_MIGRATE_READBACK_FAILED`）、损坏快照 Fail-Closed（`AURABOT_MIGRATION_SOURCE_CORRUPT`）以及正常迁移后幂等重入。
- **C03（内部业务写入口统一使用 Core Revision）**：**PASS**。覆盖 `/quiet`、`/chatty`、`/normal`、`/model`、`qq_whitelist`、`/persona/use` 全部携带有效 `expectedRevision` 并读回核验，非主人命令被拒，409 冲突不覆盖，Core 离线不改本地内存。
- **C10（Secret 登记不得执行用户扩展）**：**PASS**。覆盖安全模式与停用扩展入口零执行、无 `.snapshot` 生成、`manifest.json` 密码字段在 `publicConfig` 置空并标记 `*Set: true` 且纳入 `redact()` 脱敏、无声明扩展在 `publicConfig` 中不公开。

---

## 3. 修改文件及关键代码位置

- [src/host.js](file:///D:/DaFeiYu/Source-Code/Aurabot-Core/canonical/dsh-aurabot-qq/src/host.js)
  - `loadOrCreateMigrationSource`：优先校验并保留未完成迁移快照（Fail-Closed）。
  - `updateCorePolicy` & `updateCoreBusinessConfig`：统一内部业务写入口（强制读新 `revision`、构造最小补丁、`expectedRevision` 提交、读回与并发核验）。
  - `/config/migrate`：POST/GET 关联核验（`revision`、`policy`、`touched`）与严格落盘顺序。
  - `/persona/use`：接入 `updateCoreBusinessConfig`。
  - `mods.registerAllSecrets?.()`：在初始化阶段同步完成。
- [src/core/config.js](file:///D:/DaFeiYu/Source-Code/Aurabot-Core/canonical/dsh-aurabot-qq/src/core/config.js)
  - `registerStaticExtId`、`registerUndeclaredExtId`、`publicConfig`：隐藏无安全静态声明的用户扩展配置。
- [src/core/modules.js](file:///D:/DaFeiYu/Source-Code/Aurabot-Core/canonical/dsh-aurabot-qq/src/core/modules.js)
  - `readStaticUserSecretMetadata` & `registerAllSecrets`：同步读取 `aurabot.manifest.json` / `manifest.json`，移除 `importUser()` 调用。
- [src/chat/commands.js](file:///D:/DaFeiYu/Source-Code/Aurabot-Core/canonical/dsh-aurabot-qq/src/chat/commands.js)
  - `runCommand`：配置类命令主人守卫；`setGroup` 使用基于最新快照的 builder 函数。
- [src/modules/contacts/index.js](file:///D:/DaFeiYu/Source-Code/Aurabot-Core/canonical/dsh-aurabot-qq/src/modules/contacts/index.js)
  - `qq_whitelist`：使用基于最新快照的 builder 函数调用 `api.updateCoreConfig`。
- [test/test-config-authority.mjs](file:///D:/DaFeiYu/Source-Code/Aurabot-Core/canonical/dsh-aurabot-qq/test/test-config-authority.mjs)
  - 新增 `FIX-002 C01`、`FIX-002 C03`、`FIX-002 C10` 专项测试。

---

## 4. 新增和既有测试结果

| 测试项 | 命令 | 结果 |
|---|---|---|
| 定向配置权威测试 | `node --test test/test-config-authority.mjs` | **11 PASS, 0 FAIL** |
| Plugin 全量单元测试（串行） | `npm run test:unit` | **220 PASS, 0 FAIL, 0 SKIP** |
| 外部运行环境预检 | `$env:DAFEIYU_ROOT='D:\DaFeiYu'; npm run test:external-preflight` | **21 PASS, 0 FAIL** |
| JS/ESM 语法与 Git 格式检查 | `node --check ... && git diff --check` | **PASS** |

*注：`test-compaction-e2e-dsh.mjs` 未受本轮 C01/C03/C10 改动影响；Memory Core 未修改。*

---

## 5. 迁移失败与并发冲突的处理证据

- `FIX-002 C01` 验证：
  - POST 成功但 GET 返回并发新 `revision` → 返回 `409 CORE_MIGRATE_REVISION_CHANGED`，保留 `config-migration-snapshot.json`，`core.postCount() === 1`（未自动二次 POST）。
  - GET 返回不一致 `touched` → 返回 `502 CORE_MIGRATE_READBACK_MISMATCH`，保留快照。
  - GET 返回 503 → 返回 `503 CORE_MIGRATE_READBACK_FAILED`，保留快照。
  - 损坏快照 → 启动直接抛出 `AURABOT_MIGRATION_SOURCE_CORRUPT`。
- `FIX-002 C03` 验证：
  - 内部每次写入 `core.posted()` 均携带非空 `expectedRevision`。
  - 模拟 409 冲突时 `/quiet` 返回冲突提示且不覆盖 Core 新值；Core 离线时 `/persona/use` 返回 `ok: false` 且 `api.getConfig().persona.current` 保持不变。

---

## 6. 安全模式零扩展执行的验证证据

- `FIX-002 C10` 验证：
  - 在 `safeMode: true` 且存在写文件副作用的 `static-ext/index.mjs` 与 `undeclared-ext/index.mjs`（均已禁用）下启动 `apply(...)`：
    - `executed-marker.txt` 未创建（**0 次执行**）。
    - `static-ext/.snapshot` 与 `undeclared-ext/.snapshot` 均未创建。
    - `static-ext` 通过 `manifest.json` 登记后，`/state` 返回 `apiSecret: ''`、`apiSecretSet: true`，且 `redact()` 脱敏生效。
    - `undeclared-ext` 在 `/state` 的 `config.ext` 中被完全隐藏。

---

## 7. Git 分支、提交哈希与修改文件统计

- **QQ Plugin (`dsh-aurabot-qq`)**
  - 分支：`dev`
  - 起始 HEAD：`62415ebb84cce702b4698c57585fbe7c2f02a45d`
  - 最终 HEAD：`d96cb52ecbc37f322447d44cc517e378391d47ba`
  - 提交：`d96cb52 fix(config): close migration, revision and safe-mode gaps`
  - 统计：`6 files changed, 481 insertions(+), 45 deletions(-)`
- **Memory Core (`memory-core-r3`)**
  - 分支：`dev`
  - HEAD：`75a0dc3a0cf9cdf431f2c20fdec32f5b71ef8dd4`（未修改）

---

## 8. Core 是否修改及原因

**Memory Core 未修改。** 现有 Core `/v1/config`（GET 与 POST `merge` / `migrate`）已完整返回 `revision`、`policy` 与 `touched`，并支持 `expectedRevision` 409 冲突检测，完全满足本轮 C01、C03、C10 修复契约。

---

## 9. 工作树最终状态

两仓 `git status --porcelain` 均为空，无未提交改动、无残留临时文件、未移动任何 Tag、未触碰生产目录或数据库。

---

## 10. 未解决 Backlog

保持第六节既定边界不变：C04 UI 草稿基线、C06 缓存身份及端点一致性、C08 环境有效值与运行态展示、C09 UI 保存结果未知状态、快捷安全模式开关错误提示及原有历史 Backlog（Bridge 投递回执、SnowLuma 密码漂移、Bilibili 被动刷新、`agency:read`、QZone 外部网关等）均未在本轮扩 scope。

---

## 11. 独立复审就绪声明

已具备 Codex 集中独立复审条件：

`FIX_COMPLETE`  
`TEST_VERIFIED`  
`GIT_COMMITTED`  
`GIT_WORKTREES_CLEAN`  
`NO_PRODUCTION_CHANGES`  
`INDEPENDENT_REVIEW_READY`
