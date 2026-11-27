# AURABOT-DSH-UI-RECOVERY-001-R2 最终报告

- 日期：2026-11-27
- 裁决：**PASS_WITH_BACKLOG**
- Authority Version：`AURABOT-DSH-UI-RECOVERY-001-R2`
- 实施范围：仅现有 canonical QQ Plugin、Desktop/Web 两个现有 Profile、Web 启动脚本与明确授权的 Web Token 轮换。
- 未新建开发工作区或运行工作区；未从插件商店覆盖升级；未改 Memory Core 数据结构、生产数据库结构或 DPAPI 凭据。

## 1. 最终声明

| 声明 | 结果 | 证据 |
|---|---|---|
| `DUAL_PROFILE_UI_VERIFIED` | 成立 | Desktop 与 Web 均真实打开 Aurabot 管理面板，逐项检查现有页面并完成重启后复验 |
| `SINGLE_AURABOT_RUNTIME_CONFIRMED` | 成立 | Desktop 为 UI-only；Web 为唯一完整后端；OneBot 3001 仅一条 Established，归属 Web Host |
| `TOKEN_ROTATED` | 成立 | 新 launch token 303 换取 Cookie；缺失/错误 token 401；11 个历史 token 全部 401 |
| `TEST_VERIFIED` | 成立 | canonical 与 Bundle 独立恢复副本均为 151 PASS / 0 FAIL / 0 SKIP |
| `GIT_SEALED` | 成立 | commit `d8855175090b70403aae0edc295b25e92dd15583`；Tag `aurabot-qq-ui-recovery-001-r2`；工作区干净 |
| `AUTHORITY_MANIFEST_UPDATED` | 成立 | `D:\DaFeiYu\AURABOT-AUTHORITY-MANIFEST.json` 已更新 |

## 2. 双 Profile 真实拓扑

| 项目 | Desktop | Web |
|---|---|---|
| DSH Home | `D:\DSH\DSH-Home` | `D:\DaFeiYu\Runtime\DSH-Prod\dsh-home` |
| Profile | `desktop` | `web` |
| Host | `127.0.0.1:43120` | `127.0.0.1:43121` |
| 插件部署 | Profile `node_modules` 内 NTFS 硬链接树 | 指向正式 release 的 Junction |
| 正式 release | `D:\DaFeiYu\Runtime\releases\dsh-aurabot-qq-1.1.28-ui-recovery.1` | 同一正式 release |
| Aurabot 运行模式 | `uiOnly: true`，同源代理到 Web | 唯一完整 Aurabot 后端 |
| OneBot / Hub / 模块调度 / Memory 定时器 | 不创建 | 唯一实例 |
| 前端 | 同一 `client/client.js` | 同一 `client/client.js` |

Desktop 的 193 个正式发布文件逐一校验 `dev + ino` 与 release 一致，字节哈希一致。Web Junction 的真实目标为同一正式 release。

## 3. UI 消失根因

1. 实际 Desktop 用户 Home 的 Profile 未声明 Aurabot bundle/dependency；上一轮修改的是另一个 desktop Profile。
2. Desktop package overlay 只接受 Profile `node_modules` 字面路径内的 package manifest，外部 Junction 无法用于 Desktop。
3. 若 Desktop 直接加载完整插件，会重复创建 QQ、Hub、调度和 Memory 写入，因此必须使用 UI-only 模式。
4. UI-only 同源代理最初将认证成功返回的 `undefined` 错当 401，已修复为显式函数存在性判断。
5. `fetch()` 自动解压后仍转发 `content-encoding: gzip`，导致 Desktop `ERR_CONTENT_DECODING_FAILED`；现在剥离该响应头并加入二进制回归测试。
6. Memory Core 新统计形状为 `counts.memories/counts.episodes`，旧前端读取 `count/auto`，导致 19/70 显示为空。
7. 真实日志发现 `/insights`、`/profiles` 引用未定义的 `cachedContextPack`；已改为无身份面板返回空投影，绝不读取主人私聊缓存。

## 4. canonical 变更

提交包含以下 5 个文件：

- `package.json`：版本 `1.1.28-ui-recovery.1`，buildId `aurabot-qq-ui-recovery-001-r2`。
- `src/host.js`：新增受 DSH Connection 认证的 loopback UI-only 流式代理；固定 `127.0.0.1` HTTP 上游；剥离 Cookie、Authorization、Origin、Set-Cookie、hop-by-hop 与 `content-encoding`；上游故障返回 502。
- `client/client.js`：兼容 Core 权威记忆计数，显示 19 条长期记忆、70 条相处经历与 `Core 独立接管`；回车检索；空列表显示真实 Core 总数。
- `src/features/memory-core-adapter.js`：修复面板未定义变量；无身份面板不读取主人私聊上下文缓存。
- `test/test-ui-only-profile.mjs`：覆盖 UI-only 早期隔离、上游边界、认证、POST/query/二进制/gzip、502、Core 计数与面板隐私。

生产 Profile 配置仅改为正式 release 链接；Desktop 保留 `uiOnly/upstream`，Web 不启用 UI-only。

## 5. 真实 UI 验收

### Desktop

通过真实截图、CDP DOM/网络断言与最终正常重启后的 UI Automation/截图验证：

- 侧栏真实出现 `Aurabot`，可打开管理面板。
- Overview：在线、SnowLuma 运行中、正式版本、Mood、最近动态。
- Identity：当前人格与分节编辑界面保留。
- Memory：19 条长期记忆、70 条相处经历、`Core 独立接管`。
- Mood：`平平常常`、`60 / 100` 在重启前后保持。
- 系统 → 连接：SnowLuma、QQ 网关与 HTTP/WebSocket 状态可见。
- 系统 → 权限：主人权限、白名单、群管、QQ 命令控件正常加载。
- 系统 → 日志：日志页加载，筛选与自动刷新控件存在。
- 页面刷新与多次重启后入口、人格、Mood、日志标签和数据保持。
- 最终 Desktop 以无附加参数启动，9222 不再监听。

### Web

通过 browser-use 真实点击、snapshot、network、console 与认证后 API 验证：

- DSH 首页与左侧 `Aurabot` 入口正常。
- Overview、Identity、聊天、Mood、Memory、连接、权限、日志均真实打开。
- Memory 显示 19/70；`/insights` 与 `/profiles` 均 `ok: true` 且返回空列表。
- QQ 网关 `connected`，SnowLuma `running: true`，运行错误计数为 0。
- 刷新后 Cookie 会话、Aurabot 客户端资源与面板恢复。
- 控制台无 Aurabot JS 异常；恢复后出现两条 DSH `deepseek-account` 的 `account read failed`，属于宿主账号读取，与 Aurabot 面板/代理无关。验收网络请求中的页面、插件客户端与 Aurabot API 均正常返回。
- SpeakUp、Diary、Bilibili、Douyin、purpose 等自主行为保持关闭。

### Continuity 与私有检索边界

- 当前前端**没有独立 Continuity 页面**；Core health 的 `continuity_status` 为 active。本报告不虚构页面或接口。
- 面板检索入口可操作，但 panel 请求没有可信主人私聊身份，Core 按隐私策略过滤私有记忆；未使用 Admin 或伪造 owner requester 绕过。
- `/profiles`、`/insights`、`/styles` 在无身份面板下返回空投影，避免把主人私聊缓存扩展到面板 API。

## 6. Web Token 轮换

真实机制来自 DSH Client Connection：每个 Host 进程生成 32 字节随机 launch token，通过 URL query 换取 HttpOnly、SameSite=Strict 的签名 Cookie。

已完成：

- launch token 不通过命令行明文参数传递。
- Web stdout 定向到 `D:\DaFeiYu\Config\Secrets\dsh-web-launch-url.txt`，普通 service 日志不接收 token。
- Token 文件 ACL 仅当前用户与 `NT AUTHORITY\SYSTEM` FullControl，无继承的广泛用户权限。
- 历史 token 日志移入受限回滚目录并标记 `INVALIDATED`。
- 最终验证：新 token 303、Cookie 签发、Cookie 首页 200、缺失 token 401、错误 token 401、11 个历史 token 全部 401。
- 当前 token 在普通 Web service 错误日志、canonical 交付文件、Manifest 与本报告中均无记录。

## 7. QQ 单实例与真实收发

- OneBot `3001` 最终仅一条 Established，连接进程为 Web Host。
- Desktop/Electron 无 OneBot socket，不创建第二个 QQ 网关。
- Web 启动日志真实输出 `[FINGERPRINT]`，插件路径为正式 release，版本与 buildId 一致，Memory Core 目标为 `127.0.0.1:7921`。
- 最终重启前观察到真实主人私聊运行计数：收到 10、发出 15、错误 0；日志存在真实私聊入站、steer 与回复链路事件，正文未写入本报告。
- 最终重启后计数归零，QQ 自动重连，符合进程级计数器行为。
- 点击“给主人发一条自测”时，既有 `CanaryOutboundGate` 以 `NO_ACTIVE_OWNER_REPLY_CONTEXT` 阻止主动出站；未绕过该隐私/安全门禁，也不将按钮点击伪装成发送成功。

## 8. 重启与资产保持

最终监听：

- Desktop `43120`
- Web `43121`
- Memory Core `7921`
- SnowLuma `3000 / 3001 / 5099`

最终集中复核时曾发现 Web、SnowLuma、Memory Core 与 Desktop 进程一并退出。已使用现有 `run-memory-core.ps1`、`AurabotSnowLumaService`、`AurabotDshWebService` 与现有 QQ 客户端入口恢复；未改配置、未新建服务工作区。恢复后 QQ 自动接入，3001 仍仅一条 Established，Web Token 终验再次通过。

保持结果：

- 人格名称与 517 字内容保持。
- Mood 60 保持。
- Memory Core 19 条长期记忆、70 条相处经历保持。
- QQ 自动重连，单连接保持。
- 未改生产数据库/Spool 数据结构、Memory Core 三方 DPAPI 凭据。
- 未启用 SpeakUp、Diary、Bilibili、Douyin 等自主行为。
- Manifest 中数据库/Spool 哈希保留为原始 baseline，并明确说明运行后仍有正常审计追加，不冒充当前活跃文件的字节封存。

## 9. 测试、Git 与 Bundle

### 测试

- canonical：`151 PASS / 0 FAIL / 0 SKIP`。
- Bundle 独立恢复副本：`151 PASS / 0 FAIL / 0 SKIP`。
- 直接在孤立 release 目录首跑时，两项既有 E2E 因测试固定寻找同级 `memory-core-r3` 而报模块缺失；在独立恢复布局装配 canonical Core 同级依赖后重跑全绿。该差异是测试布局要求，不是正式运行时代码缺失。

### Git

- Commit：`d8855175090b70403aae0edc295b25e92dd15583`
- Tag：`aurabot-qq-ui-recovery-001-r2`
- 提交后 `git status --short` 为空。

### Bundle

- 路径：`D:\DaFeiYu\Manifests\authority-2026-11-27\bundles\dsh-aurabot-qq-ui-recovery-001-r2.bundle`
- SHA256：`CC51E2A2512000AA94D5D4DE84F17545C878CC1958D64518BCCBD31297746530`
- 独立 clone、checkout Tag、`git fsck --full` 均通过，恢复 HEAD 与 canonical 一致。

## 10. 回滚资产

- Desktop 前一部署：`D:\DSH\DSH-Home\profiles\desktop\node_modules\dsh-aurabot-qq.previous-ui-recovery-rc1`
- Web 前一 Junction：`D:\DaFeiYu\Runtime\DSH-Prod\dsh-home\profiles\web\node_modules\dsh-aurabot-qq.previous-ui-recovery-rc1`
- 配置与失效 token 备份：`D:\DaFeiYu\Backups\AURABOT-DSH-UI-RECOVERY-001-R2-20261127`
- 旧 token 备份仅用于受限回滚，已明确失效，不是可用凭据副本。

## 11. Backlog / 非阻断项

1. 当前没有独立 Continuity 页面；Core 连续性状态 active。
2. 主动 QQ 自测被既有 Canary 门禁阻止；真实主人回复链路已有运行证据，但未伪造主动发送成功。
3. 无身份面板中的人物小档案、相处经验、说话方式保持空投影；写入仍由 Core 单写者模式控制。
4. 基线中的上游 provenance 状态仍为 `UPSTREAM_PROVENANCE_UNRESOLVED`；本任务未联网变更或覆盖安装插件。

## 12. 最终裁决

5 条红线均未违反：私密上下文未扩展到群聊或无身份面板；核心资产未覆写；验收基于真实源码、真实进程与真实 UI；交付无 Token/私聊正文/私密记忆；未越权修改现役 Core 数据结构或凭据。

因此判定 **PASS_WITH_BACKLOG**，可进入 Codex 一次性集中独立复审。
