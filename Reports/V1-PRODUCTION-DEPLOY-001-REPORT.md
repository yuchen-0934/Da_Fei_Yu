# V1-PRODUCTION-DEPLOY-001 生产预检、切换、阻断与回滚报告

**任务编号：** `V1-FINALIZATION-AND-DEPLOYMENT-001`（阶段 C / 阶段 D）  
**日期：** 2026-11-29（Asia/Shanghai）  
**裁决：** `HOLD`（已在阶段 D 现场验证暴露 P0 缺陷后受控回滚至 `pre-v2-authority-20261128`）  
**生产最终状态：** `ROLLED_BACK_TO_PRE_V2_AUTHORITY_HEALTHY`

---

## 1. 阶段 C：部署前检查、全量备份与纯净发布包准备

### 1.1 生产运行态基线确认（切换前）
- **Memory Core**：原运行 PID `26728`（`127.0.0.1:7921`），代码目录 `D:/DaFeiYu/Runtime/MemoryCore-R3-Prod` 尚未包含 V1 Core（`75a0dc3a...`）新增的 `src/config-policy.js` 与 `/v1/config` 路由；确认需要升级 Core 代码。
- **DSH Web & Desktop**：Web Profile 节点 PID `6328`（`127.0.0.1:43121`），SnowLuma PID `27728/28432`（`127.0.0.1:3000/3001/5099`）；Web 与 Desktop Junction 均指向 `D:/DaFeiYu/Runtime/releases/dsh-aurabot-qq-pre-v2-authority-20261128`。
- **Preflight Checks**：
  - `verify-external-runtime.mjs --component dsh` -> `PASS`
  - `preflight-production.mjs`（V1 Core） -> `PASS`（`node=24.11.1`, `port=7921`, `foreignKeyViolations=0`）
  - 内存迁移仿真（基于真实脱敏生产 `plugins-data/aurabot/config.json` 与 V1 `config-policy.js`） -> `PASS`

### 1.2 切换前本地可信备份（严禁上传 GitHub）
备份目录：`D:/DaFeiYu/Backups/V1-FINAL-SEAL-20261129/prod-pre-deploy/`（含 ACL 保护与 `BACKUP-MANIFEST.json` 18 项关键文件 SHA256 记录）：
- SQLite 主库（`.db/.db-wal/.db-shm` 原始拷贝 + `VACUUM INTO` 一致性快照 `memory-core.pre-deploy-consistent.db`）：`PRAGMA integrity_check = ok`，`PRAGMA foreign_key_check = 0`，`memories = 20`（`active = 19`），`episodes = 70`，`proposalsPending = 10`，`persons = 2`，`evidence = 47`，`audit_log = 1456`。
- `Memory/Personality`、`Memory/Core-Identity`、`Memory/Continuity`。
- `Config/Secrets`（`robocopy /COPY:DATS` 保留 ACL + `icacls /save` 备份）。
- `Runtime/DSH-Prod/dsh-home/plugins-data/aurabot` 完整运行数据目录（含 Spool、Mood、Diary、SpeakUp、Config、Modules 等）。
- `Runtime/MemoryCore-R3-Prod` 完整切换前代码快照、`supervisor/` 与 Web/Desktop `cordis.patch.yml`。

### 1.3 纯净 V1 发布包构建与检查
直接从两个 V1 Annotated Tag Git 对象构建（零 `.git`、零测试/临时数据、零真实凭据）：
- **QQ Plugin Release**：`D:/DaFeiYu/Runtime/releases/dsh-aurabot-qq-v1-final-20261129`
  - `sourceFileCount = 170`，`releaseFileCount = 171`，`releaseSha256 = a461362e9aca3ca8fc9f4a59d97baad8e9cc06143c1d723e6b47ea2a5c9181d4`，`147` 个 JS/MJS 全部通过 `node --check`，ESM 模块加载通过。
- **Memory Core Release**：`D:/DaFeiYu/Runtime/releases/memory-core-r3-v1-final-20261129`
  - `sourceFileCount = 96`，`releaseFileCount = 97`，`releaseSha256 = a5d9efd981308f6077b18159a9649f754d2a81bf41f54c619f9848bf7d14e859`，`83` 个 JS/MJS 全部通过 `node --check`，ESM 模块加载通过。

---

## 2. 阶段 D：生产切换现象与 P0 阻断缺陷定位

### 2.1 Core V1 升级成功
- 停止旧 Core（PID `26728`）并从 `memory-core-r3-v1-final-20261129` 同步代码至 `D:/DaFeiYu/Runtime/MemoryCore-R3-Prod` 后启动 `AurabotMemoryCoreService`：
  - 新 Core PID `4036` 仅监听 `127.0.0.1:7921`；
  - `GET /health`：`ok`，`p0Integrity=true`，`migrated=true`，`memories=19`，`episodes=70`，`audit=1456`；
  - `GET /v1/config`（使用 `qq-plugin` Token 鉴权）：`HTTP 200`，`authority="memory-core"`，`schemaVersion=1`，`revision="105afa1a169acf17caa3e7ae3606022f034731935441c309f9fbfe71dbaa7c97"`，`touchedCount=0`。

### 2.2 QQ Plugin V1 启动与真实生产发现的 P0 阻断缺陷
- 切换 Web 与 Desktop Junction 至 `dsh-aurabot-qq-v1-final-20261129` 并重启 `AurabotDshWebService`（Web PID `6040` / SnowLuma PID `20060`）：
  - 日志 `[FINGERPRINT]` 打印 `plugin_path=D:\DaFeiYu\Runtime\releases\dsh-aurabot-qq-v1-final-20261129`，InboundSpool 压缩正常（110 条、10 条未知送达），OneBot WS 连接正常；
  - 鉴权校验 `/aurabot/api/state`（未鉴权返回 `401`，会话 Cookie 鉴权返回 `200`）暴露 **P0 阻断缺陷**：
    - `configAuthority.core.status = "unavailable"`
    - `configAuthority.core.blockedReason = "Memory Core 客户端不可用"`
    - 所有 Core 业务策略域进入 Fail-Closed 状态：`ownerQQ` 置空（`""`）、`ownerProactiveEnabled = false`、`diaryPublishEnabled = false`、`plugins-data/aurabot/config-migration-snapshot.json` 停留在 `pending`，无法执行 `/config/migrate`。
- **根因定位（已核对真实源码）：**
  1. `src/modules/memory/index.js` 在生产默认 `cfg.memory.resilient !== false` 时，通过 `createResilientClient()`（`src/features/offline/resilient-client.mjs`）包装 `MemoryCoreClient`。
  2. `src/features/offline/resilient-client.mjs` 第 964–975 行的 `passthrough` 集合列出了 `health`、`memoryRevision`、`search`、`forgetStatus` 等方法，**但遗漏了 `'getConfig'` 与 `'updateConfig'`**。
  3. 因此 `use('memory')?.client?.getConfig` 在生产中恒为 `undefined`，导致 `src/host.js` 第 883 行（`if (!client?.getConfig)`）直接判定 `Memory Core 客户端不可用` 并触发 Fail-Closed。
  4. 先前单元测试全部通过的原因是测试直接传入 mock client 或显式设置 `memory.resilient = false`，绕过了 `createResilientClient()` 包装层。

---

## 3. 受控回滚执行与现役恢复验证

为守住“不丢记忆、主流程真实可用、不让生产带病运行（`ownerQQ=""`）”底线，立即执行受控回滚：

1. 停止 `AurabotDshWebService`，将 Web 与 Desktop 两个 Junction 切回 `D:/DaFeiYu/Runtime/releases/dsh-aurabot-qq-pre-v2-authority-20261128`，清理本次中止启动生成的未完成 `config-migration-snapshot.json`。
2. 停止 Core（PID `4036`），从 `D:/DaFeiYu/Backups/V1-FINAL-SEAL-20261129/prod-pre-deploy/memory-core-r3-prod` 恢复 `D:/DaFeiYu/Runtime/MemoryCore-R3-Prod`（**未覆盖 `Memory/MemoryCore` 权威数据库**）。
3. 依次重启 `AurabotMemoryCoreService` 与 `AurabotDshWebService` 并完成现役验证：
   - **Memory Core**：PID `3684`，监听 `127.0.0.1:7921`，`/health` 返回 `ok`，`p0Integrity=true`，`memories=19`，`episodes=70`。
   - **DSH Web & SnowLuma**：Web PID `28056`（`127.0.0.1:43121`），SnowLuma PID `24444`（`127.0.0.1:3000/3001/5099`）。
   - **Plugin 状态检查**（`/aurabot/api/state`）：未鉴权 `401`、Cookie 鉴权 `200`，`version="1.1.28-pre-v2-authority.1"`，`onebotState="connected"`，`hasOwnerQQ=true`，`ownerProactiveEnabled=true`，`diaryPublishEnabled=true`，`diaryVisibility="self"`，`modulesCount=13`，`speakUpDayCount=2`，`moodValue=60`。
   - **生产零骚扰边界**：全程未向主人发送任何 QQ 测试消息，旧发布目录 `pre-v2-authority-20261128` 保留完好。

---

## 4. 解除 HOLD 所需最小修复与下一步

1. **定点修复**：在 `dsh-aurabot-qq` 的 `src/features/offline/resilient-client.mjs` `passthrough` 集合中添加 `'getConfig'` 与 `'updateConfig'`（绑定原始 `inner` 实例，避免受 `wrap.fetchWithTimeout` 聊天上下文拦截）。
2. **补充回归测试**：新增基于真实 `createResilientClient()`（`resilient: true` 默认路径）对接 Core `/v1/config` 读取、更新与 `/config/migrate` 的端到端测试。
3. **复核并重发 V1**：经独立复核通过后，以修正 commit 晋升 `main` 并签发修订 Tag（如 `aurabot-plugin-v1-final-2026-11-29-r1`），重新构建发布包并执行受控部署与生产 `/config/migrate` 验收。
