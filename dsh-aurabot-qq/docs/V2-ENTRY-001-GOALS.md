# V2-ENTRY-001 目标与边界

**状态：** `V2_DEVELOPMENT_STARTED`
**基线：** V1-R1 生产权威 `AURABOT-V1-R1-PRODUCTION-2026-11-29`
**开发分支：** Plugin `dev`；Memory Core 保持 V1-R1，不在首期修改。

## 1. V1 冻结

- Plugin `main` 永久固定在 `fee243965d75cd40efe1d61e013ee22ede29aad8`，Tree `0b3f1e6a7f1562b8bd33b005ec3713a955444fad`，正式 Tag `aurabot-plugin-v1-final-2026-11-29-r1` 不得移动。
- Memory Core `main` 保持在 `75a0dc3a0cf9cdf431f2c20fdec32f5b71ef8dd4`，Tree `2deee000e2813cdfea981faba6e8364215614bb1`，正式 Tag 不得移动。
- V1-R1 Release、生产 Junction、生产数据库和生产服务不因 V2 开发改变。
- V2 只在现有 canonical Plugin `dev` 开发，不新建第二套长期 canonical 工作区、运行时或配置数据库。

## 2. 首期目标

1. 确认 V1 冻结与替换边界，形成模块替换清单。
2. 建立第一人称内核与 Intent Bus 的最小接口边界。
3. 建立有限行动授权、审计、撤销和 Fail-Closed 生命周期。
4. 提供最小治理控制台，展示状态、权限、行为、审计并执行授权/撤销。
5. 首期唯一外部行动能力为匿名只读 `bili.read`，复用现有 Bilibili API 的公开读能力。

## 3. 第一人称内核与有限行动权威

- 第一人称内核只能观察隐私最小化投影并提出意图，不能直接调用适配器、QQ、记忆或文件写接口。
- Intent Bus 是唯一行动分发者；actor 由服务端固定为 `self/aurabot`，调用方不能指定 handler、模块名或任意方法。
- 行动默认拒绝；只有显式、限时、可审计的 owner grant 才能执行。
- 撤销持久化后提升 epoch、中止在途请求，旧意图不会因重新授权而复活；持久化失败时运行时仍保持撤销并降级 Fail-Closed。
- 内核与总线默认共享严格递增的逻辑时钟，确保同一墙钟毫秒内先于撤销的旧意图仍被拒绝，而撤销后新建的意图可立即提交。
- 首期 `bili.read` 仅允许匿名 GET，禁止 Cookie、登录、评论、点赞、改资料、播放流、视觉、记忆写入和 QQ 发送。
- 所有外部返回内容视为不可信公开数据，不自动成为人格、长期记忆或行为指令。

## 4. 行为与治理边界

- V2 只读意图不消耗现有 BehaviorGate 的主动出站配额。
- 未来任何出站行动必须同时通过 Intent authority、BehaviorGate 和 OneBot 现有门禁。
- Core 继续拥有身份、记忆、配置策略和 agency 数据；Plugin 只拥有 V2 本地授权、epoch、撤销墓碑与元数据审计。
- 治理控制台不代理 Core admin 提权，不修改 Core agency，不显示 Token、Cookie、私人记忆或聊天正文。
- 首期审计环随授权/撤销快照持久化；普通意图裁决保留在当前进程，并在下一次授权变更时写入快照。意图输入与返回正文永不落盘。

## 5. 非目标

- 不实现新的消息系统、独立 daemon、消息 Broker 或多租户权限模型。
- 不在首期接入抖音登录、风控对抗、视频/音频多模态理解。
- 不自动让 LLM 调用 V2 工具，不把 V2 意图注入普通聊天，不改写 `host.js`/`hub.js` 主流程。
- 不执行生产部署、真实 QQ 测试、真实外部发布或生产记忆写入。

## 6. 首期验收门禁

- 默认拒绝、损坏状态 Fail-Closed、actor 伪造拒绝、未知行动拒绝。
- 授权期限、revision 冲突、撤销中止、旧意图不复活、并发上限与审计上限均有合成测试。
- Bilibili 适配器仅匿名 GET、主机白名单、拒绝重定向与写入能力。
- 治理模块禁用或替换时释放总线并拒绝新意图。
- V1 命令注册表、Core 配置权威、生产服务和正式 Tag 保持不变。

## 7. 后续里程碑方向

- V2.2：将第一人称内核的策略与长期意图状态迁向 Core，Plugin 仅保留宿主适配。
- V2.3：将行为决策与 Intent authority 统一，出站动作继续串联 BehaviorGate、OneBot 和回执。
- V2.4：逐步外置长期演化与自我反思，保持隐私分级、可撤销和单节点约束。
- 每步替换先通过模块清单中的接口/权限/副作用检查，不一次性改写 V1 主流程。
