# AURABOT-IMPLEMENTED-CAPABILITY-RESTORE-001 恢复报告

日期：2026-11-28（Asia/Shanghai）  
基线：R3 + compaction.2 `5bba6db94af89aeeb0d032f703c110380ff455a5`  
恢复版本：`1.1.28-capability-restore.2` / `f7349b53659767c1573483bac2870fc023a1ae62`  
总裁决：**PASS_WITH_BACKLOG。**

## 一、最终状态

| 目标状态 | 结果 |
|---|---|
| `EXISTING_CAPABILITIES_RESTORED` | PASS |
| `OWNER_PROACTIVE_MESSAGING_ENABLED` | PASS |
| `SPEAKUP_RESTORED` | PASS |
| `DIARY_RESTORED` | PASS |
| `PLATFORM_CAPABILITIES_VERIFIED` | PASS（Bilibili 匿名只读） |
| `SECURITY_BOUNDARIES_PRESERVED` | PASS |
| `PRODUCTION_DEPLOYED` | PASS |

## 二、十项能力矩阵

| 能力 | 最终分类 | 结果 |
|---|---|---|
| QQ 主动消息与 companion | `IMPLEMENTED_READY` | 仅主人私聊；显式开关、最终正文过闸、真实回执记账 |
| SpeakUp | `IMPLEMENTED_READY` | 已恢复；保留安静时段、冷却、每日 <=4、去重和压力熔断 |
| Diary | `IMPLEMENTED_READY` | 已恢复；生产 `self` 可见、无配图、发布占位和不确定结果不重发 |
| Purpose / Pet | `PARTIAL` | 保持关闭/未宣称完整恢复 |
| behavior-gate.js | `IMPLEMENTED_READY` | 复用现有 reservation/commit；系统日上限钳制为 4 |
| behavior-context.js | `IMPLEMENTED_READY` | 无 Core client 时明确 `coreOffline` 并推荐 `NO_ACTION` |
| bridge.js | `IMPLEMENTED_DISABLED` | 保持关闭，不扩大白名单 |
| group-policy.js | `IMPLEMENTED_BLOCKED` | 群聊出站继续禁止；修复未注入 `core` 的接线错误 |
| Bilibili | `IMPLEMENTED_READY`（匿名只读） | 写操作因无 `bili_jct` 保持阻断 |
| Douyin | `IMPLEMENTED_BLOCKED` | 无完整登录会话和主人绑定，保持关闭 |

## 三、代码收敛

- 主动消息使用模块私有 Symbol 授权，raw OneBot 无内部 scope 仍拒绝。
- `deliverProactive` 只允许主人私聊，最终正文过 BehaviorGate；主动发送 `retries=0`，必须有真实 `message_id`。
- 主动消息合并为单条纯文本，避免多段部分成功、重复发送和漏记账。
- companion 改用 `runSystemTurn` 生成正文，不再以“提示词入队”冒充“消息送达”。
- Diary 只读取已经公开的群聊机器人回复，不读取主人/他人私聊用户正文。
- Diary 发布前写 `pending` 占位，发布后原子结算 history/plan；超时、缺 tid 或结算写盘失败均禁止自动重发。
- 确定失败 5 分钟后重试；图片回退只在确定失败时发生。
- 日记记忆回写传主人私聊 `chatId`，避免 `INVALID_IDENTITY`。

## 四、隔离验证

- 候选工作树：**178 PASS，0 FAIL，0 SKIP，0 CANCELLED**。
- 最终 Bundle 独立恢复：Commit 一致、`git fsck --full` 通过、**178 PASS，0 FAIL**。
- 新增 15 项恢复测试覆盖：默认拒绝、目标边界、真实回执、无 ID 回执、单条文本、每日 4 次硬上限、压力熔断、raw OneBot、Core 离线、日记公私域过滤、成功才 done、确定失败重试、占位防重发和不确定结果不重试。

## 五、生产证据

### Web / Desktop / OneBot

- Web PID `24444`，监听 `127.0.0.1:43121`，版本 `1.1.28-capability-restore.2`。
- Desktop PID `22800`，监听 `127.0.0.1:43120`；部署保持 R3 UI-only，不运行第二份 Aurabot Runtime。
- Desktop 真实 Aurabot 面板显示新版本、在线、Mood 60/100、Core 四维、下一日记 17:59。
- Web/Desktop 未认证均 401，跨 Origin 均 403；Web 认证 API 读写与 Desktop 代理面板正常。
- OneBot 3001 仅 1 条 Established，唯一客户端 PID `24444`；Desktop→OneBot/Core 均为 0。
- SnowLuma PID `10748`、Memory Core PID `6820` 未重启。

### 主人主动消息

- 手动触发 `/speakup/fire` 返回成功。
- OneBot `sent=1`，BehaviorGate `totalCount=1`、`sourceCounts.speakup=1`、无 active reservation、无错误。
- 审计链完整：生成预留 → 最终正文复核 → 真实投递核销。

### Diary

- 生产可见范围：`self` / `ugc_right=64`；`attachImage=false`。
- 真实发布 3 条：2 条为启用时补跑的当日定时槽，1 条为手动验收；全部 `self`、无配图、远端对账成功、`uncertain=0`。
- 记忆回写以主人私聊身份进入 Core 提案队列，未出现 `INVALID_IDENTITY`；Core 只读计数为 memories 20、episodes 70。

### Bilibili

- 匿名 `nav/search/view/comments` 真实通过：搜索 20 条，成功读取视频详情与 3 条评论。
- 无 Cookie 评论在联网前被拒绝：`没登录 B 站（Cookie 里要有 bili_jct）`。
- `autoBrowse/comment/reply/like/shareToOwner` 均为 false。

### 重启持久性

- Web 二次重启后版本、OneBot、SpeakUp、Diary、Bilibili 开关和模块均保持。
- 人格“大肥鱼”、Mood 60/60、错误计数 0 保持。
- 未改数据库/Spool 结构、DPAPI、人格或 Mood 状态机；Diary 按既有链路新增记忆提案。

## 六、Backlog

- Purpose：记忆素材异步读取和投递语义仍有 PARTIAL 缺口，保持关闭。
- Pet：桌宠宿主未运行，事件投递确认不完整，不宣称完整恢复。
- bridge：保持关闭；未来启用前需改为真实回执后才记账。
- Douyin：无完整登录会话、主人绑定和确认入参，保持关闭。
- Bilibili 写操作：无 `bili_jct`，保持关闭。
- 上游 provenance 与 Core 无人值守恢复仍沿用 R3 Backlog。

## 七、封存产物

- Release：`D:\DaFeiYu\Runtime\releases\dsh-aurabot-qq-1.1.28-capability-restore.2`
- Release Manifest：`D:\DaFeiYu\Runtime\releases\dsh-aurabot-qq-1.1.28-capability-restore.2\RELEASE-MANIFEST.json`
- Bundle：`D:\DaFeiYu\Manifests\authority-2026-11-27\bundles\dsh-aurabot-qq-capability-restore-001-r2.bundle`
- Bundle SHA256：`09016c62e1b7c39f6067b3a2a469533810560ca577b754482445e5aa68a0b723`
- Authority Manifest：`D:\DaFeiYu\AURABOT-AUTHORITY-MANIFEST.json`
- 回滚包：`D:\DaFeiYu\Backups\AURABOT-IMPLEMENTED-CAPABILITY-RESTORE-001-20261127`
- 生产配置最终 SHA256：`a65e514259c3ddf7dfae773792d0fd2fcebbeb81e562fffcb9bc11c50101e459`

R3、compaction.2 的 Commit/Tag/Bundle 均保留；canonical `main` 未移动，原并发未提交 compaction 工作区未覆盖。
