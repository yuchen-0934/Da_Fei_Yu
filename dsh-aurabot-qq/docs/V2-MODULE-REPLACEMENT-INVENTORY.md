# V2 模块替换清单

**基线：** V1-R1
**范围：** Plugin 内置模块与首期 V2 治理边界
**原则：** 先确认接口、权限、副作用和回滚入口，再替换；首期不批量改写 V1 模块。

| 模块 | 入口 / 主要文件 | 现有职责与副作用 | 权限 / 配置权威 | V2 映射 | 回滚 |
|---|---|---|---|---|---|
| `stickers` | `src/modules/stickers/index.js`；`features/stickers.js` | 表情库、发送表情、导入/整理 | Plugin 模块配置；QQ 出站受 Hub 门禁 | 保留为表达适配器；未来发送动作经 Intent Bus + BehaviorGate | 关闭用户版，使用内置版 |
| `voice` | `src/modules/voice/index.js`；`voice/tts.js`、`voice/rvc.js` | TTS/语音识别、语音条 | Plugin 配置与 Secret；QQ 出站 | 保留为语音适配器；不首期替换 | 使用内置版 |
| `mood` | `src/modules/mood/index.js`；`features/companion.js` | 心情状态、只读 Core 投影、上下文 | Core 策略 + Plugin 运行时 | 成为第一人称内核的只读观察输入；不直接决策行动 | 使用内置版 |
| `memory` | `src/modules/memory/index.js`；`features/memory-core-adapter.js` | Core 记忆检索、事件、遗忘、连续性 | Memory Core R3 单一真源 | 长期记忆仍归 Core；Intent Bus 不直接写记忆 | 使用内置版 |
| `qq-tools` | `src/modules/qq-tools/index.js` | 历史读取、消息/文件发送 | Core 身份 + Plugin 权限 + OneBot | 所有发送能力保留在 V1 适配层，首期不接入总线 | 使用内置版 |
| `imagegen` | `src/modules/imagegen/index.js`；`features/imagegen.js` 等 | 生图、图片发送、本地/在线服务 | Plugin 配置与 Secret | 未来作为受限适配器；首期不替换 | 使用内置版 |
| `diary` | `src/modules/diary/index.js`；`features/qzone.js` 等 | 日记生成与 QQ 空间发布 | Core 策略 + BehaviorGate + 外部平台 | 未来出站必须经 Intent authority + BehaviorGate；首期不替换 | 使用内置版 |
| `speakup` | `src/modules/speakup/index.js`；`features/companion.js`、`nudge-intent.js` | 主人私聊主动搭话、配额、连续性 | Core 策略 + BehaviorGate + 持久回执 | 未来由第一人称内核提出意图，现有发送门禁与回执保留 | 使用内置版 |
| `bili` | `src/modules/bili/index.js`；`bili/duty.js`、`api.js`、`vision.js`、`shots.js` | 视频阅读、定时浏览、评论、截图/视觉、账号动作 | Plugin 权限与 Secret；部分外部写入 | 首期仅新增匿名只读 `bili.read` 适配器；V1 模块其余能力不接入总线 | 关闭治理授权即拒绝 V2 读取；V1 模块不受影响 |
| `song` | `src/modules/song/index.js`；`song/studio.js` | 下载、分离、翻唱、语音发送 | Plugin 配置与本地推理 | 保留为高成本外部动作适配器；首期不替换 | 使用内置版 |
| `profile` | `src/modules/profile/index.js`；`features/qq-profile.js` | 查询/修改 QQ 资料 | Core `profilePerms` + OneBot | 写操作首期不接入总线 | 使用内置版 |
| `contacts` | `src/modules/contacts/index.js` | 好友申请、白名单写入 | Core 权限/白名单 + OneBot | 白名单是授权边界输入；首期不自动变更 | 使用内置版 |
| `douyin` | `src/modules/douyin/index.js`；`douyin/duty.js`、`site.js`、`browser.js` | 登录浏览、点赞、评论、分享 | Plugin 权限与浏览器 Secret | 首期非目标；登录、风控、多模态不作为阻断 | 使用内置版 |
| `governance` | `src/modules/governance/index.js`；`core/intent-bus.js`、`v2/bili-read.js` | 状态、权限投影、行为审计、限时授权、撤销、意图分发 | Plugin 本地 V2 状态；Core 策略仍只读投影 | 首期新增；唯一接入总线的行动为 `bili.read` | 禁用模块即释放总线并 Fail-Closed |

## 替换检查清单

1. 明确模块导出、工具、命令、路由、定时器、上下文注入与 `onDispose`。
2. 明确配置真源、Secret 边界、Core 权限与私聊/群聊 ACL。
3. 明确外部读取、文件写入、记忆写入、QQ/平台发布等副作用。
4. 未来写行动必须同时具备 Intent grant、现有业务 ACL 和出站门禁。
5. 替换版加载失败时沿用现有 `useBuiltin` 回退；V2 授权默认拒绝。
6. 不在 Runtime 中保存唯一资产，不新增第二套 canonical 源码或配置数据库。
