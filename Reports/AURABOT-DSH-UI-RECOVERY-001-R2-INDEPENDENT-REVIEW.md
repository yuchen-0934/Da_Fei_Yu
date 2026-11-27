# AURABOT-DSH-UI-RECOVERY-001-R2 独立复审

复审日期 2026-11-27（Asia/Shanghai）

## 总体裁决

**HOLD，暂缓正式封存及纳入唯一权威基线。** 完整 Web Runtime 的管理 API 缺少与 Desktop 代理等效的认证检查，已从发布源码和实际启动入口指向的 DSH 宿主实现确认。当前单 Runtime 拓扑、Git 与发布内容可追溯性、两份隔离全量测试均通过。四进程退出的触发者无法从现存证据确定。

| 级别 | 发现 | 证据与封存条件 |
|---|---|---|
| P0 | 完整 Web 的管理 API 缺少身份门禁 | Release 的 `src/host.js:438–449` 直接把精确路由及模块前缀注册给原始 Web Server。实际 DSH `dsh-host-webserver/lib/index.js:379–391` 先调用命中的 handler，再考虑首页 fallback。启动 Token/Cookie 的首页门禁及 Desktop 的 `requestRejection` 没有覆盖此路径。已注册的管理读写处理器含日志、人格及控制操作。源码足以确认门禁缺失，本轮未调用生产管理处理器复现或读取内容。修复需让 Web 管理请求统一先经过身份与来源校验，并为已验证的 Desktop 代理提供作用域有限的服务间信任。验收应覆盖 Web 两类路由、Desktop 双向成功链路、缺少及错误认证的拒绝和 Core 私有数据隔离。 |
| P1 | Mood 数据源与要求不符 | `src/host.js:686`、`src/modules/mood/index.js` 和 `src/features/companion.js:91–105` 显示面板读取插件本地 `mood.json`，缺失时有默认值。转发情绪变化及行为上下文里的 Core 内分泌投影没有变更该面板数据源。用 Core 权威只读投影驱动页面，或由项目负责人明确批准并标注两类状态的不同含义。验收使用分歧夹具，分别验证 Core 值、刷新和 Core 不可用时的显式状态。 |
| P1 | 当前 Memory Core 的无人值守恢复缺口 | Core 服务、Stack Supervisor、Core Watchdog 均为 Disabled，现役 Core 由独立 PowerShell 父进程启动。Web 与 SnowLuma 有任务重试，现存配置未提供同等的 Core 自动恢复证据。修复以指定唯一 Core 启动所有者为限，在隔离等价环境验证退出后恢复、仍只有一个监听实例，以及 Desktop 从上游故障恢复。 |
| P2 | 历史 Token 归档 ACL 与交付描述不符 | `Backups/AURABOT-DSH-UI-RECOVERY-001-R2-20261127/token-rollback/dsh-web.service.out.invalidated.log` 解析出 11 个唯一历史值，文件存在继承的 Everyone ReadAndExecute。未观察到历史值在现役进程中的认证结果，当前 Launch 文件 ACL 已确认受限。按已有凭据归档规则收紧归档 ACL，并用隔离认证流程与脱敏证据验证轮换矩阵。 |
| Backlog | Continuity 独立页面、上游 provenance、前版部署留档 | 本轮没有发现足以提升这些事项级别的新证据。退出的确切触发者随事件记录补证。 |

## 六项核心复审

### 1. Git、Bundle、Manifest 与发布文件

canonical HEAD 和 Tag 均解析到 `d8855175090b70403aae0edc295b25e92dd15583`，`git --no-optional-locks status --porcelain` 为空。Manifest 的 Authority Version 为 `AURABOT-DSH-UI-RECOVERY-001-R2`，插件版本为 `1.1.28-ui-recovery.1`，buildId 为 `aurabot-qq-ui-recovery-001-r2`。Manifest、canonical 包版本、发布目录及 Web 启动指纹一致。

使用 `git clone --no-checkout <bundle>` 独立恢复，再检出目标 Commit。 `git bundle verify` 确认 Bundle 包含完整历史和目标 Tag。Bundle 恢复树和正式 Release 各 193 个文件。按路径逐项比较，73 个 SHA256 对应的字节一致，120 个仅匹配 CRLF/LF 转换，归一后无内容差异。Desktop 对应全部 193 个文件的字节与 Release 一致，且设备号及文件 ID 均一致。Web 生效 Junction 直达正式 Release。两处均有 `.previous-ui-recovery-rc1` 留档，现役包名解析到上述目标，本轮证据没有显示旧 Junction 被加载。

| 证据文件 | SHA256 |
|---|---|
| `D:\DaFeiYu\AURABOT-AUTHORITY-MANIFEST.json` | `DE7EBE8802C2AFB5AD1A3BA47A2A6E5325AA67B437DBD59CDAF09FF54722974A` |
| `D:\DaFeiYu\Manifests\authority-2026-11-27\bundles\dsh-aurabot-qq-ui-recovery-001-r2.bundle` | `CC51E2A2512000AA94D5D4DE84F17545C878CC1958D64518BCCBD31297746530` |
| Bundle 恢复树 `src/host.js` | `F0181A61D3476C0EFD89CD18A03D8898965357E88B303FE601730B441D7076E0` |
| 正式 Release `src/host.js` | `65595142A1F2F67108F100D5316334D3A240CA5D7408A61D0B3ED6D4CC227036` |
| 实际启动入口所用 DSH 安装的 `dsh-host-webserver/lib/index.js` | `08907285802F0EDD3AEB68C91FB443BE2804879AB3D41104C4600424BE06F3AB` |
| 同一 DSH 安装的 `dsh-client-connection/lib/index.js` | `0EBCCA7583E082716F79B0B55BC1749D48269CC8DB2989B043B321B57ABD3684` |

### 2. 双 Profile 与实际运行拓扑

| 角色 | 现役配置和直接观测 |
|---|---|
| Desktop | `D:\DSH\DSH-Home\profiles\desktop\cordis.patch.yml:5–8` 声明插件、`uiOnly: true`、Web 回环上游。DSH Desktop PID 10696，父进程 776，监听 `127.0.0.1:43120`。套接字快照中无其至 OneBot 的连接。 |
| Web | `D:\DaFeiYu\Runtime\DSH-Prod\dsh-home\profiles\web` 绑定正式 Release。node PID 19532，父进程 pwsh 13224，监听 `127.0.0.1:43121`。Web 插件日志在 18:31:04 记录 R2 指纹及 Core 目标。 |
| OneBot | PID 16420 监听 `127.0.0.1:3001`。唯一 Established 会话是 Web PID 19532 到 OneBot。监听端与发起端属于同一连接的两端。 |
| Memory Core | node PID 6820，父进程 PowerShell 4168，唯一监听 `127.0.0.1:7921`。 |

`apply` 的 UI-only 分支在完整后端初始化之前返回，只注册代理。隔离测试证实该分支无需人格、配置或后端服务即可装载，并验证 Desktop 请求经过认证判定后可达实际回环测试上游。配置、分支和生产套接字相互印证。生产观测没有逐笔归因 Core 写入，也没有重新打开现役 Desktop UI 捕获带身份请求。

### 3. 页面与数据

| 页面 | 独立核验结果 |
|---|---|
| Overview | 客户端读取 Web 后端状态，现役 Web 指纹及 OneBot 连接对应。线上页面渲染未独立复验。 |
| Identity | 面板人格读取通过插件人格路由，完整 Runtime 在初始化前校验权威人格。未展示人格内容，未独立核验选中人格与权威卡的实时 UI 绑定。 |
| Chat | 源码路径使用后端状态，当前 QQ 会话确属 Web。生产聊天界面与刷新行为未独立复验。 |
| Mood | 确认使用插件本地 Mood 状态。与 Core 权威 Mood 要求存在 P1 差异。 |
| Memory | `memory-core-adapter.js:943–951` 从 Core health 取统计，前端读取 `counts.memories`、`counts.episodes`，保留旧字段兼容并能显示零值。历史 19/70 来自 R2 报告，未独立取得同一时点的生产 Core 和面板计数。 |
| 系统连接、系统权限、系统日志 | 已核对两个宿主监听和 DSH 认证代码，并定位插件日志路由与实存日志。三页本轮未逐页打开，交付报告的视觉验收仅作历史线索。 |

`memory-core-adapter.js:953–956` 的 `profiles`、`insights`、`styles` 返回无身份空投影。模块路由从这些函数取值，Core 模式下原先的未定义 `cachedContextPack` 已无调用。隔离测试确认对面板空投影没有发起主人上下文读取。管理 UI 的客户端请求用 `cache: 'no-store'`，代理也返回 `no-store`。这两处源码不能替代对所有页面刷新、失败状态和控制台异常的真实浏览器验收。

### 4. 认证和代理

DSH 实装代码为进程所有者生成随机 Launch Token。首页匹配时签发有有效期、绑定请求 authority 的 Cookie，并返回 303 跳到干净路径，带 `no-store` 及 `no-referrer`。Cookie 为 `HttpOnly`、`SameSite=Strict`、`Path=/`，HTTPS listener 才加 `Secure`。当前 Launch 文件显式 ACL 只允许当前账户和 SYSTEM 完全访问。将现役文件中的值仅在内存中与 25 份常规日志及 Manifest、相关进程命令行和 193 个 Git 跟踪文件作精确比对，命中均为零。Git 比对范围为当前跟踪树。

两宿主首页对无认证的只读观察均为 401。该结果仅适用于首页。R2 报告记载当前 Token 303、错误 Token 401、11 个历史值 401。本轮独立核对实现和归档数量，未重新交换生产凭据或逐一验证历史值。现役完整 Web 管理路由的门禁缺口见 P0。

UI-only 代理把认证交给 Desktop 宿主的 `requestRejection`，先验证 Host、Origin 等同源属性和活动认证，再请求配置指定的 `http://127.0.0.1:43121`。宿主前缀匹配、代理的路径限制、固定配置和禁止跟随重定向共同约束目的地。Cookie、Authorization、Origin 及固定 hop-by-hop 头不会传给 Web，Set-Cookie、已由 Fetch 解压的 Content-Encoding 和旧 Content-Length 不会回传。隔离用例验证了拒绝、正常转发、gzip 和二进制字节完整性、上游下线 502。实现未按 Connection 动态列出的头名逐一过滤，建议在 P0 修复的代理测试中覆盖。现有代理移除浏览器身份头，P0 修复必须同步验证新的受限服务间授权，避免重现 Desktop 401。

### 5. 运行稳定性与退出调查

证据位置为 `Runtime\DSH-Prod\supervisor\run-dsh-web.ps1`、`run-snowluma.ps1`、`run-memory-core.ps1`、`aurabot-stack-supervisor.ps1`、同目录 `logs` 及 `Runtime\DSH-Prod\dsh-home\plugins-data\aurabot\logs\aurabot-2026-11-27.log`。Web 包装器等待 Node 退出并转发其退出码。Web 和 SnowLuma 当前任务均 Running，最近一次运行均为 18:30:30，设置重试 3 次。Core 进程创建于 18:30:24、OneBot 于 18:30:26、Web 于 18:30:55、Desktop 主监听进程于 18:37:49。上述证据支持分别恢复后的运行拓扑，与四者由同一现役 Supervisor 进程管理的解释不符。

**退出根因无法确定。** Windows Task Scheduler Operational 日志关闭，Application 中未检得匹配时段和进程的相应应用崩溃事件。Supervisor 日志最后写于 11-24，未记录这次恢复。现存记录缺少四个旧 PID 的退出码、终止发起者和完整共同时间线。无法归因给验收操作，也无法判定存在级联退出。已确认的恢复风险是 Core 缺少启用的托管任务。Desktop 双开、刷新、关闭与 Web 重启后自动恢复的完整生产序列仍待验收。没有停止或重启现役进程。

### 6. 测试与交付

Windows Node `v24.11.1`。对 canonical 独立克隆与 Bundle 独立恢复分别执行 `node --test --test-reporter=tap test/test-*.mjs`，每份 **151 PASS / 0 FAIL / 0 SKIP / 0 CANCELLED**。两边均检出目标 Commit，使用来自权威 Bundle 的同级 Memory Core 源码 `74359b052a24f359c5d8833b859c960cfa559b9a`，各自使用临时合成 `DAFEIYU_ROOT`。预检用例按原断言只读核验已批准的 DSH/SnowLuma 安装文件，合成配置只含路径字段。首次缺失同级 Core 和合成根目录导致失败，补齐后通过，测试及断言原样执行。全量覆盖 UI-only 初始化隔离、代理认证契约、gzip、二进制、502、Core 计数及私有上下文投影。代理测试的认证回调是测试替身，无法证明完整 Web 路由的生产认证边界。

## 十项历史问题回归

| # | 历史问题 | 本轮结论 |
|---|---|---|
| 1 | Desktop 缺少 Aurabot 入口 | 生效配置和正式包已确认，真实 UI 入口未重新打开验证。 |
| 2 | Desktop 误加载完整插件 | 已关闭。UI-only 提前返回、隔离测试及套接字相互印证。 |
| 3 | 代理认证成功后仍 401 | 隔离转发成功。真实已认证 Desktop 会话未重放，且 P0 修复需一起复验。 |
| 4 | Gzip 导致浏览器解码失败 | 隔离 gzip 和二进制用例通过，响应编码与旧长度已清理。 |
| 5 | Core 记忆计数为空 | 数据字段兼容通过。生产计数未与实时 UI 逐项比对。 |
| 6 | insights/profiles 未定义变量 | 已关闭。旧引用由明确空投影替代。 |
| 7 | 无身份面板读取主人私有上下文 | 三个投影的隔离测试通过。完整 Web 管理面的认证仍有 P0 缺口。 |
| 8 | 历史 Web Token 仍然有效 | 独立确认 11 个不同归档值及进程级轮换实现，逐个失效的生产结果尚未独立复核。 |
| 9 | 重启后插件入口丢失 | 现役配置、发布绑定和 Web 重启后指纹可核对。Desktop 入口跨重启恢复尚未独立复核。 |
| 10 | OneBot 重复连接 | 当前快照通过，唯一会话由 Web 持有。跨重启持续性仅有历史报告及日志线索。 |

## 交付与复核边界

- Changed files：仅本报告。临时隔离目录用于恢复与测试。
- Behavior changes：无。Runtime、allocation、risk、scheduler、DB、ledger、confirmation behavior changed 均为 **No**。
- Tests run：canonical 隔离克隆与 Bundle 恢复副本各 151 项通过。
- Known deviations from prompt：现役八页的完整交互、实时 Core 统计与 UI 的同步对照、生产 Token 正例与历史 11 个负例未独立复演。退出事件根因证据不足。未把历史报告的结果计为独立通过。
- Follow-up risks：Web 管理路由认证、Core 托管恢复、Mood 数据源和历史归档 ACL，见分级表。
- Safe for focused audit：**Yes**。正式封存：**No**。由 Antigravity 处理阻断，后续独立复核以等价隔离环境的认证和恢复证据为准。
