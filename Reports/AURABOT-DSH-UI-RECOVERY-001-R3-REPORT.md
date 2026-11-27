# AURABOT-DSH-UI-RECOVERY-001-R3 收敛报告

日期：2026-11-27（Asia/Shanghai）  
范围：Codex 对 R2 的五项复审发现；个人单机、单用户、现有 canonical 仓库。  
当前总裁决：**PASS_WITH_BACKLOG。** 五项代码/配置收敛全部通过；SnowLuma 已按明确授权由现有计划任务恢复，OneBot 单连接、Web R3 认证、真实 Desktop UI-only 代理和刷新持久性均已通过。Core 无人值守恢复、Continuity 独立页面和上游 provenance 仍按任务书留在 Backlog，不阻断 R3。

## 一、五项裁决

| # | 原发现 | R3 裁决 | 实际处理 |
|---|---|---|---|
| 1 | P0 完整 Web 管理 API 缺少身份门禁 | **PASS** | 精确路由和模块前缀路由统一先调用 DSH 现有 `connection.requestRejection`；Desktop UI-only 代理使用受限 Web launch 文件换取上游服务 Cookie，不另建身份系统。 |
| 2 | P1 Mood 页面混用插件状态与 Core 四维 | **PASS** | 页面分开显示“插件心情 / Core 四维 / 表达投影”；Core 只读投影不写回 `mood.json`，未改 Mood 状态机或数据库。 |
| 3 | P1 Core 无人值守恢复缺口 | **PASS_WITH_BACKLOG（按任务书降级）** | 只读核对现有任务、触发器、重试和单实例策略；未做 Supervisor 重构，未修改生产服务启动状态。最小后续方案见第四节。 |
| 4 | P2 历史 Token 归档 ACL 与描述不符 | **PASS** | 归档目录及两个文件改为显式 DACL，仅当前用户和 SYSTEM 有 FullControl，无继承；保留 `INVALIDATED.txt`。11 个历史值对现役 Web 全部返回 401。 |
| 5 | Backlog：Continuity、provenance、前版部署留档 | **PASS_WITH_BACKLOG** | 保留 R2/compaction 历史；Desktop 旧部署保留为 `.previous-ui-recovery-1`。Continuity 独立页面和上游 provenance 仍未解决，不提升为阻断项。 |

## 二、P0 管理 API：真实风险与最小修复

### 风险复现（R2 隔离 Profile，合成数据）

- 未认证读取人格、模块等精确路由：200。
- 伪造外部 Host/Origin 读取：200。
- 未认证精确写路由和模块前缀写路由：200，合成配置确实被修改。
- 浏览器 `mode:no-cors` + `text/plain` 简单 POST 可触发无认证写操作。

### R3 修复

- `src/host.js` 新增 `managementRequestRejection(ctx, req)`，直接复用 DSH 的 Host/Origin 围栏和认证判定。
- 所有 `/aurabot/api/*` 精确路由先过门禁；模块前缀路由同样先过门禁。
- Desktop `uiOnly` 必须显式提供 `authFile`；代理读取固定 `127.0.0.1` Web launch URL，调用 `/connect` 换取上游 Cookie，并在 Web Token 轮换后自动重新换取。
- 浏览器 Cookie、Authorization、Origin 不转发到上游；不跟随重定向；继续保留 gzip/二进制响应修正。

### 隔离验收矩阵

| 用例 | R2 | R3 |
|---|---:|---:|
| 未认证精确路由读 | 200 | 401 |
| 未认证前缀路由读 | 200 | 401 |
| 跨 Origin 精确路由读 | 200 | 403 |
| 跨 Origin 精确路由写 | 200 | 403，配置未变 |
| 跨 Origin 前缀路由写 | 200 | 403，配置未变 |
| 浏览器 `no-cors` 简单 POST | 写入 | 拒绝 |
| launch token 换取 Cookie | 可用 | 可用，302/303 均覆盖 |
| 合法 Cookie 精确/前缀读 | — | 200 |
| 错误 Cookie | — | 401 |
| Desktop 代理认证读写 | — | 读 200、写 200，上游实际更新 |
| Desktop 代理跨 Origin | — | 403 |

生产只读复验（未执行生产写操作）：

- Web `127.0.0.1:43121` 和 Desktop `127.0.0.1:43120` 的精确/前缀路由：未认证均 401，跨 Origin 均 403。
- Web 进程唯一监听 `127.0.0.1:43121`；未发现 43120/43121 的公网或局域网监听，也未发现对应防火墙放行规则或 `trustedHosts` 放行配置。
- 现役 Web Token：缺失 401、错误 401、正确 302；签发 Cookie 为 HttpOnly、SameSite=Strict。

## 三、Mood：只做展示分层

- 插件 Mood 基础值仍来自 `mood.json`。
- `effectiveValue` 仍是 Core 四维内分泌的只读表达投影。
- 页面明确显示插件心情、Core 四维（好奇、亲近、烦躁、资源压力）和表达投影；Core 不可用时显示“暂不可用（不改变插件心情）”。
- 分歧夹具验证：基础值保持 60，Core 投影可不同，`mood.json` 仍为 60。
- 未修改 Mood 状态机、`nudge/current/decayed` 或数据库结构。

生产快照：插件心情 60、表达投影 60；Core 四维当前投影为不可用，页面按设计显式提示，不回写基础值。

## 四、Core 自动恢复：检查结论与最小后续方案

只读核对结果：

- `AurabotMemoryCoreService`：Disabled；唯一触发器未启用；RestartCount=3、RestartInterval=1 分钟；MultipleInstances=IgnoreNew；ExecutionTimeLimit=365 天。
- `AurabotStackSupervisor`：Disabled。
- `MemoryCoreWatchdog`：Disabled。
- `AurabotWebWatchdog`：Disabled。
- 现役 Core 仍由独立 PowerShell 父进程启动；本轮未修改上述状态。

按任务书，本轮不把 Supervisor 缺口作为阻断项。最小后续方案（**未实施**）：

1. 指定 `AurabotMemoryCoreService` 为唯一启动所有者，启用任务和现有触发器。
2. 保留 IgnoreNew、3 次/1 分钟重试和维护锁，避免重复实例。
3. 人工维护时仍使用现有 `maintenance.lock`；停止或迁移旧手工父进程，避免双所有权。
4. 只在隔离等价环境验证异常退出后恢复、始终只有一个 7921 监听实例、DB/Spool 哈希不受恢复动作影响。

## 五、历史 Token 与生产保护

- 归档路径：`D:\DaFeiYu\Backups\AURABOT-DSH-UI-RECOVERY-001-R2-20261127\token-rollback\`。
- 目录与文件均 `AreAccessRulesProtected=True`；仅 `XIAOMIBOOK-PRO1\Angel` 和 `NT AUTHORITY\SYSTEM` FullControl。
- `INVALIDATED.txt` 保留原说明。
- 11 个唯一历史 Token：现役 Web 接受 0、拒绝 11。
- 未重新生成或手工修改现役 Web Token；R3 激活通过 Web 进程自然轮换完成。
- 未读取或修改无关生产数据；未修改生产 DB、Spool 结构或 DPAPI 凭据。
- SpeakUp、Diary、Bilibili、Douyin、QZoneSocial、Purpose 开关保持关闭。

## 六、Git、Release 与 Bundle

### 保护基线

| 基线 | Commit / Tag | 状态 |
|---|---|---|
| R2 | `d8855175090b70403aae0edc295b25e92dd15583` / `aurabot-qq-ui-recovery-001-r2` | 未移动，Bundle SHA256 仍为 `cc51e2a2…46530` |
| compaction.2 | `409a89229f0f18e40cd3fc6e01c78bbada367a5e` / `v1.1.28-compaction.2` | 未移动，作为 R3 集成提交父提交 |
| R3 独立候选 | `dd73255218e8b70d161094e9f6eb25019c64e3f1` / `aurabot-qq-ui-recovery-001-r3` | 保留；预集成 Release/Bundle 移入 scratch，不用于生产 |
| R3 + compaction.2 | `5bba6db94af89aeeb0d032f703c110380ff455a5` / `aurabot-qq-ui-recovery-001-r3-compaction2` | 当前生产使用 |

生产 Web 在 R3 实施前已是 `1.1.28-compaction.2`，不是 R2。为避免回退并发修复，R3 认证/Mood 改动叠加到 `409a892` 之上，生成独立集成提交；未移动主分支，未 clean/reset，未提交当前工作区中的并发 compaction 修改。

### Git Diff

`409a892..5bba6db`：

| 文件 | 变更 |
|---|---:|
| `client/client.js` | 22 行 |
| `package.json` | 6 行 |
| `src/features/companion.js` | 2 行 |
| `src/host.js` | 63 行 |
| `test/test-ui-only-profile.mjs` | 112 行 |
| 合计 | 174 insertions / 31 deletions |

### 正式产物

- Release：`D:\DaFeiYu\Runtime\releases\dsh-aurabot-qq-1.1.28-ui-recovery.3-compaction.2`
- Bundle：`D:\DaFeiYu\Manifests\authority-2026-11-27\bundles\dsh-aurabot-qq-ui-recovery-001-r3-compaction2.bundle`
- Bundle SHA256：`07ac766b8aae420f290a031452930673d8401aab4d8c26ea2a43b29b45578a55`
- Release 文件数：195；Desktop 硬链接 Release 文件数：195，另有 1 个部署元数据文件。
- `src/host.js` SHA256：`4a0461229838d74b7b469d48ec5810231c5ceb2fd0ac2b17dc6222239339ee94`

## 七、测试

- R3 独立候选：154/154 PASS。
- R3 + compaction.2 正式 Release：**163/163 PASS，0 FAIL，0 SKIP，0 CANCELLED**。
- 从正式 Bundle 独立恢复：Commit 一致、`git fsck --full` 通过、**163/163 PASS**。
- 163 项包含原 151 项、R3 新增 3 项和 compaction 真实 DSH 端到端 9 项；未删除或降低原断言。
- 针对性覆盖：管理路由 401/403、Desktop 上游 Cookie 轮换、302/303、Mood 分歧夹具、`mood.json` 不写回、无身份面板不读主人私聊缓存、Core 19/70 与回车检索。

测试日志：

- `D:\DaFeiYu\scratch\AURABOT-DSH-UI-RECOVERY-001-R3\r3-integrated-test.tap`
- `D:\DaFeiYu\scratch\AURABOT-DSH-UI-RECOVERY-001-R3\r3-bundle-restore-test.tap`

## 八、生产激活结果

已完成：

- Web 依赖切到 R3 集成 Release，Junction 直达新 Release。
- Desktop 依赖切到同一 Release，保持 NTFS hardlink 部署；`cordis.patch.yml` 配置 `uiOnly: true`、`upstream: http://127.0.0.1:43121` 和受限 `authFile`。
- Web PID 15936 监听 `127.0.0.1:43121`，指纹为 `1.1.28-ui-recovery.3-compaction.2` / `aurabot-qq-ui-recovery-001-r3+compaction-rootcause-001`。
- Desktop 宿主 PID 22800 监听 `127.0.0.1:43120`；真实 Desktop 已认证界面显示 R3 版本、在线、SnowLuma 运行中，刷新后仍正常。
- 旧 Desktop 部署保留为 `D:\DSH\DSH-Home\profiles\desktop\node_modules\dsh-aurabot-qq.previous-ui-recovery-1`。
- QQ 重登后下线的 SnowLuma 已按明确授权仅启动现有 `AurabotSnowLumaService`；未新建服务、未修改任务/脚本/配置/凭据/设备绑定。
- SnowLuma 运行子进程 PID 10748 监听 `127.0.0.1:3000/3001/5099`；PID 24988 是其源码固定的更新监督父进程，不是第二个独立实例。
- OneBot 3001 仅一条 Established：客户端 Web PID 15936（本地端口 53094）→ SnowLuma PID 10748；Desktop 至 OneBot/Core 的 Established 连接为 0。
- 人格“大肥鱼”、Memory 19/70、Mood 60/60、错误计数 0 保持；SpeakUp、Diary、Bilibili、Douyin、QZoneSocial、Purpose 开关保持关闭。

## 九、封存条件与最终状态

代码与产物封存条件已满足：真实 P0 已修复、Mood 语义已分离、历史 Token ACL 已收紧、完整测试与 Bundle 恢复通过、保护基线未覆盖。

生产最终验收条件也已满足：

1. SnowLuma 现有服务已恢复，无重复独立实例。
2. OneBot 单连接已确认，连接唯一归属 Web Runtime。
3. Web/Desktop 认证围栏与真实 Desktop 已认证页面均通过。
4. 人格/Memory/Mood/QQ 状态和自主行为开关保持。

最终状态：**PASS_WITH_BACKLOG**。无需进一步生产重启或配置变更。

## 十、最终运行验收附录（AURABOT-DSH-UI-RECOVERY-001-R3-FINAL-VERIFY）

验收时间：2026-11-27 21:54–22:05（Asia/Shanghai）。本轮只启动现有 SnowLuma 服务并执行只读验证，未重启 Web/Desktop/Memory Core，未修改生产配置、数据库、Spool、DPAPI、人格、Mood、记忆或自主行为开关，未发送主动 QQ 消息。

### 状态清单

| 状态 | 结果 | 证据 |
|---|---|---|
| `SNOWLUMA_RESTORED` | PASS | 现有 `AurabotSnowLumaService` 从 Ready 启动为 Running；运行子进程 PID 10748，3000/3001/5099 均监听 `127.0.0.1`。 |
| `ONEBOT_SINGLE_CONNECTION_VERIFIED` | PASS | 3001 Established 服务端 1 条、客户端 1 条；唯一客户端 PID 15936（Web），本地端口 53094；Desktop 客户端连接 0。 |
| `WEB_R3_AUTH_VERIFIED` | PASS | 缺失 Token 401、错误 Token 401、正确 Token 302；精确/前缀未认证 401；跨 Origin 403；已认证状态 200。 |
| `DESKTOP_PROXY_AUTH_VERIFIED` | PASS | 真实 Desktop 已认证界面刷新后显示 R3 版本、在线、SnowLuma 运行中；未认证/错误 Cookie 401；跨 Origin 403；隔离认证读写与 Token 轮换回归通过。 |
| `DUAL_PROFILE_OPERATIONAL` | PASS | Desktop PID 22800 → 43120，Web PID 15936 → 43121；Desktop 至 OneBot/Core Established 为 0；唯一完整 Runtime 在 Web。 |

### SnowLuma 启动与进程归属

- 启动前：无 SnowLuma Node 进程，3000/3001/5099 均未监听，任务状态 Ready，未发现 Windows 服务定义。
- 启动定义未变：`C:\Program Files\PowerShell\7\pwsh.exe -ExecutionPolicy Bypass -WindowStyle Hidden -File D:\DaFeiYu\Runtime\DSH-Prod\supervisor\run-snowluma.ps1`；`MultipleInstances=IgnoreNew`，`RestartCount=3`。
- 启动后：计划任务 Running；PID 24988 为入口进程，PID 10748 为其唯一运行子进程。SnowLuma 源码 `index.mjs:282819` 明确以 `spawn(process.execPath, [...index.mjs...])` 启动子进程，因此父子两个 Node 不是重复实例。
- 3000/3001/5099 全部由 PID 10748 监听；无第二个端口组或独立运行实例。
- OneBot 日志：21:54:32 `connected`，Web 状态 `onebot=connected`。

### Web / Desktop 认证

| 请求 | Web 43121 | Desktop 43120 |
|---|---:|---:|
| 精确路由未认证 | 401 | 401 |
| 前缀路由未认证 | 401 | 401 |
| 错误认证 | 401 | 401 |
| 跨 Origin | 403 | 403 |
| 正确认证 | 状态 200 | 真实 UI 已认证会话可读 |

- Desktop `uiOnly: true`、固定回环上游和受限 `authFile` 均保持；`networkExposure: loopback`。
- 针对性代理回归验证：浏览器 Cookie/Authorization/Origin 不上游转发；上游只收到服务 Cookie；Set-Cookie 不回传；Web Token 轮换后重新换取 Cookie；gzip/二进制与 502 行为保持。
- 真实 Desktop 页面刷新后仍显示：`Aurabot v1.1.28-ui-recovery.3-compaction.2`、在线、SnowLuma 运行中；Mood 区域显示“插件心情 60 / 100”“Core 四维：暂不可用（不改变插件心情）”，人格为“大肥鱼”。

### 版本、Memory、Compaction 与开关

- 实际版本：`1.1.28-ui-recovery.3-compaction.2`。
- Build ID：`aurabot-qq-ui-recovery-001-r3+compaction-rootcause-001`。
- Memory Core：`127.0.0.1:7921` 健康，`status=ok`，记忆 19、经历 70。
- Mood：基础值 60、表达投影 60；Core 四维当前不可用，按设计显式提示且不写回。
- Compaction：保留 `compaction.2` 全部源码与配置；真实 DSH AgentLoop/TokenMeter/BasicCompactionEngine 针对性套件通过。
- 开关：SpeakUp、Diary、Bilibili、Douyin、QZoneSocial、Purpose 均保持关闭。
- 插件错误计数：0。

### 测试与失败项

- 本轮针对性回归：`test/test-ui-only-profile.mjs` + `test/test-compaction-e2e-dsh.mjs`，**18/18 PASS**。
- 此前完整 Release 与 Bundle 恢复：各 **163/163 PASS**，原 151 项未删除或降级。
- 失败项：**无**。

