# PRE-V2-SPEAKUP-CONTINUITY-FIX-001 报告

- 日期：2026-11-29
- 范围：仅 `dsh-aurabot-qq` Plugin `dev`
- 生产环境：只读核对，未部署
- 当前裁决：`PASS_WITH_BACKLOG`（无必须修复项）

## 1. 根因

`SpeakUp` 通过独立 `runSystemTurn('speakup')` 生成正文，再由 `deliverProactive()` 以 `own: true` 投递。原 `deliver()` 只在 `!opts.own` 时写入内存 `saidElsewhere`，因此主动消息虽然取得 OneBot 成功回执，却不会进入主人下一轮私聊上下文；内存队列也无法跨重启恢复。

同时，原提示词允许随机“想起记忆里关于对方的一件事”，但没有要求具体、可核验的记忆锚点。System 会话又显式跳过记忆 Prompt Hook，无法借助主私聊记忆上下文自动补足证据。

## 2. 最小修复

### 2.1 主动消息连续性

- 新增轻量 JSONL 账本 `src/chat/proactive-continuity.js`，不使用 SQLite 或第二记忆数据库。
- 仅保存主人私聊、带有效 `message_id`、且已取得真实成功回执的主动消息。
- 保存 hooks、脱敏和分段后的实际发送正文；同一 `message_id` 幂等。
- 串行追加并 `fsync`；支持 `pending → claimed → consumed`、失败释放、重启恢复和最近 100 条已消费记录压缩。
- 主人入站先等待在途主动投递及账本落盘，避免立即回复抢在连续性写入之前。
- 普通输入与 steer 在 `pushToSession()` 共用同一套 claim/注入/确认逻辑；`replyId` 优先匹配对应主动消息。
- 上下文通过 DSH `runtime-context` 快照提供，不伪造 assistant 历史，不写入正常用户消息历史。

### 2.2 回忆式搭话锚点

- 通过实时 `api.use('memory')` 获取记忆模块，避免持有热重载前的旧实例。
- 仅以主人真实近期私聊内容或当前具体事项为查询，使用 owner-private 边界、`limit: 1` 窄召回。
- 检索不到具体原文、只得到空泛占位文本、输出未提到锚点主题，或无锚点却使用回忆式措辞时，内部控制为沉默。
- 锚点检查是轻量词面覆盖检查，不调用第二次 LLM，不引入复杂语义评分。
- `[沉默]` 不发送 QQ、不写正常聊天正文、不产生成功回执；定时沉默按正常随机间隔退避，不进入五分钟无意义重试。
- nudge `promptOverride` 保持原样，不额外检索记忆。

## 3. 测试证据

| 项目 | 结果 |
|---|---|
| 连续性/记忆锚点定向测试 | `27 PASS, 0 FAIL` |
| Plugin 全量单测 | `257 PASS, 0 FAIL` |
| DSH 隔离集成/E2E | `13 PASS, 0 FAIL` |
| 外部运行预检 | `21 PASS, 0 FAIL` |
| Bundle 独立恢复定向测试 | `27 PASS, 0 FAIL` |
| `node --check` | PASS |
| `git diff --check` | PASS |

定向覆盖：有效/无效/UNKNOWN 回执、`message_id` 幂等、实际正文、分段与部分失败、主人私聊隔离、立即回复、普通输入、steer、引用匹配、并发 claim、DSH 接收失败释放、重启恢复、压缩、写盘失败、记忆锚点、隐含回忆、沉默与退避。

真实 DSH E2E 验证：`assistant_said_elsewhere` 只出现在 `source.kind = runtime-context` 的临时快照中；正常 `source.kind = aurabot` 用户消息和持久化会话文件均不含该提示或主动消息正文。

全量命令：`DAFEIYU_ROOT=D:/DaFeiYu npm test`。

## 4. 独立复审

复审范围严格限于：出站回执与正文、JSONL 账本、隐私与时序、下一轮消费、记忆锚点与沉默、范围与测试。

复审过程中发现并修复：

1. 无锚点阻断最初只覆盖显式“我记得”，遗漏“你上次…”等隐含回忆。
2. `[沉默]` 后原五分钟退避可能形成无意义重试。
3. 任意无关锚点会跳过输出校验。
4. 压缩后内存索引未同步裁剪。

最终独立裁决：`PASS_WITH_BACKLOG`，无必须修复项；随后补闭裸“上次/之前/还记得”和通用时间词误命中建议。未修改 Memory Core 检索算法、人格提示词整体结构、四维情绪算法、DSH 会话架构或 SpeakUp 正常频率策略。

## 5. Plugin Git 与 Bundle

| 项目 | 值 |
|---|---|
| Plugin 分支 | `dev` |
| Plugin Commit | `97455ac2abaefe8778aaea578bcb8a9472141f2e` |
| Plugin Tree | `68b561cfb4a0028cf4356bd761b8a0db8d683a00` |
| Bundle | `D:/DaFeiYu/Backups/PRE-V2-SPEAKUP-CONTINUITY-FIX-001-20261129/bundles/dsh-aurabot-qq-pre-v2-speakup-continuity-fix-001-2026-11-29.bundle` |
| Bundle 字节数 | `1667723` |
| Bundle SHA256 | `8a1f801ac58c0f2686dcbaf6aa2071c79063920b182f2a5cc40fa5459ede393d` |
| Bundle 引用 | 26（12 heads + 14 tags；不含 stash/worktrees 伪引用） |
| dev 提交数 | 37 |
| main 提交数 | 19 |
| `git bundle verify` | PASS |
| 独立恢复 HEAD/Tree | PASS |
| `git fsck --full` | PASS |
| 恢复树工作树 | 干净 |
| 临时恢复仓清理 | PASS |

Core 保持 `75a0dc3a0cf9cdf431f2c20fdec32f5b71ef8dd4` / Tree `2deee000e2813cdfea981faba6e8364215614bb1`，未创建空提交。

## 6. 生产状态未变化

只读对账结果与封存基线一致：

| 进程 | PID | 创建时间（Unix ms） |
|---|---:|---:|
| DSH Web Node | 6328 | 1795867306269 |
| Memory Core Node | 26728 | 1795867292638 |
| SnowLuma 相关 Node | 27728 | 1795881944610 |
| SnowLuma 相关 Node | 28432 | 1795881945511 |
| QQ 主进程 | 13216 | 1795775749935 |

两个生产 Plugin Junction 仍为 `Junction`，目标均为：

`D:/DaFeiYu/Runtime/releases/dsh-aurabot-qq-pre-v2-authority-20261128`

未修改生产配置、Home、数据库、Spool、Mood、Diary、DPAPI、Release 或 Junction；未重启现役服务；未连接真实 QQ 执行写操作；未修改组件 `main`；未强推或重写历史。

证据：`D:/DaFeiYu/Backups/PRE-V2-SPEAKUP-CONTINUITY-FIX-001-20261129/evidence/PRODUCTION-NONCHANGE.json`。

## 7. Monorepo 与 GitHub 备份

本地 Monorepo 已同步 Plugin 子树、Bundle、验证证据、生产非变化证据、本报告与 Authority Manifest；Core 子树未改。

**GitHub 备份与独立验证：PASS。**

- Monorepo 内容备份提交：`f1bd1bb30a655153f7f475246909845dd5456541`。
- 内容备份父提交：`df7e9f721a29857c07b5e86d79dcb0e29c921024`。
- 推送方式：普通 Fast-forward，`df7e9f7..f1bd1bb main -> main`，未强推。
- Monorepo Plugin 子树 Tree：`68b561cfb4a0028cf4356bd761b8a0db8d683a00`，与 canonical Plugin Tree 完全一致。
- Monorepo Core 子树 Tree：`2deee000e2813cdfea981faba6e8364215614bb1`，与 canonical Core Tree 完全一致。
- 远端：`https://github.com/yuchen-0934/Da_Fei_Yu.git`。
- 独立 Clone HEAD：`f1bd1bb30a655153f7f475246909845dd5456541`。
- Authority Manifest、任务报告、Bundle 验证与生产非变化证据的 Git Blob 逐项一致。
- 远端 Clone 内 Bundle SHA256：`8a1f801ac58c0f2686dcbaf6aa2071c79063920b182f2a5cc40fa5459ede393d`，与本地一致。
- 远端 Clone 内 `git bundle verify`：PASS。
- 远端 Clone `git fsck --full`：PASS。
- 远端 Clone 定向测试：27/27 PASS。
- 未鉴权 GitHub API 返回 404，结合既有推送权限确认仓库保持 Private。

本报告所在的最终证据回填提交通过 Git 历史解析，不在文件内写入自身提交哈希，以避免自引用矛盾。

## 8. 状态

- `ROOT_CAUSE_CONFIRMED`
- `PROACTIVE_DELIVERY_CONTINUITY_FIXED`
- `MESSAGE_ID_IDEMPOTENCY_VERIFIED`
- `RESTART_RECOVERY_VERIFIED`
- `NORMAL_INPUT_VERIFIED`
- `STEER_INPUT_VERIFIED`
- `MEMORY_ANCHOR_GUARD_VERIFIED`
- `TEST_VERIFIED`
- `GIT_COMMITTED`
- `GITHUB_BACKUP_VERIFIED`
- `GIT_WORKTREES_CLEAN`
- `NO_PRODUCTION_CHANGES`
