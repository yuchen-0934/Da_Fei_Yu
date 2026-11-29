# PRE-V2-COMMAND-001 QQ 命令体系收敛与验证报告

**日期：** 2026-11-29（Asia/Shanghai）
**任务性质：** `PLUGIN_ONLY_CANDIDATE_CHANGE`
**当前裁决：** `PASS`
**目标终态：** `COMMAND_SYSTEM_CLEANED_AND_VERIFIED`
**生产部署状态：** `UNCHANGED`

> 本任务只收敛 Plugin 命令体系，不代表 V1 最终封存、生产部署验收或 V2 启动。

## 1. 基线与边界

| 组件 | 分支 | 起始 HEAD | 结束 HEAD | 说明 |
|---|---|---|---|---|
| QQ Plugin | `dev` | `0ea4b6f7869ae77fba26dae2a11d272fdebef906` | `6b60732d683a901e1911f39ff4f31df4f0c22d02` | 仅 Plugin 业务源码、测试和文档变更 |
| Memory Core | `dev` | `75a0dc3a0cf9cdf431f2c20fdec32f5b71ef8dd4` | `75a0dc3a0cf9cdf431f2c20fdec32f5b71ef8dd4` | 无 Core 修改 |
| DaFeiYu-Monorepo | `main` | `490d39c6e7a740cba811dce8ee0552fdb30f64e7` | 待回填 | 仅备份与证据更新 |

Plugin `main` 保持 `64fb7c23a7ad9b4c3f166333a3b2d104bef18834` 未移动。未新建 Worktree、第二套 canonical 仓库或长期开发目录。

## 2. 只读盘点结论

盘点覆盖真实源码中的命令定义、解析器、别名、帮助、Hub 入站顺序、安全网关 ACL、Core 身份投影、Core 配置写回、模型列表、预算账本、四维情绪、L1 事件、提案、遗忘、双轨任务和探索草稿。

| 原命令 | 真实实现 | 处理 |
|---|---|---|
| `/help` `/status` `/on` `/off` `/silent` `/active` | 内置命令；`/silent` 使用 `mutes.json` | 保留并纳入统一注册表 |
| `/quiet` `/chatty` `/normal` | Core 写入口后存在 Plugin 本地回退 | 保留为仅群命令，删除本地回退，强制读回 |
| `/model` | Core 写入口后存在本地回退和子串匹配 | 保留，改为精确名称/序号/默认，无本地回退 |
| `/budget` `/unlock-budget` | 真实预算账本；上限硬编码错误；解锁不限原因 | 保留，只读展示真实上限，仅解锁滚动预算锁 |
| `/mood` | 读取旧 Plugin Mood | 改读 Core 四维 `peek()`，无可靠快照显示未知 |
| `/remember` | 调用 `memory.add()`，可能直接 auto-confirm L3 | 改走现有 `addEvent()` L1 经历路径 |
| `/forget` `/forget-status` `/forget-cancel` `/forget-retry` | 真实 Core/Outbox/屏障/墓碑链路 | 完整保留，仅主人私聊 |
| `/track` `/drafts` `/draft` | 真实 Core 双轨任务与探索草稿 API | 完整保留，仅主人私聊 |
| `/proposals` `/proposal` `/approve` `/merge` `/keep` `/reject` | 手动提案审批 | 公共命令退役，仅返回退役提示；Core API/Schema/历史不动 |
| `/reset` | 重置当前会话 | 从 QQ 公共命令退役；会话历史不删除 |
| `/health` | 不存在 | 新增轻量只读快照 |
| 扩展命令 | 模块动态注册 | 纳入别名冲突校验，仍仅主人可用 |

## 3. 实施结果

### 3.1 唯一命令注册表

`src/chat/commands.js` 现在统一维护：

- canonical name 与 aliases；
- usage、description、category；
- permission、session scope、availability、handler；
- active 与 retired 定义。

`parseCommand()`、`commandList()`、`helpText()`、命令执行 ACL 和安全网关 ACL 均消费同一注册表。畸形斜杠输入（如 `/!!!`）也会被识别为未知命令，非主人被拒绝，不会落入普通模型链路。

### 3.2 身份与权限

- 主人身份继续使用 `applyCoreSnapshot()` 投影后的运行时 `cfg.ownerQQ`，没有引入第二身份权威。
- 非主人不能执行命令，也不能通过未知斜杠命令取得主人权限。
- 主人命令可在主人私聊或群白名单执行。
- `/quiet` `/chatty` `/normal` 仅群；`/forget*` `/track` `/drafts` `/draft` 仅主人私聊。
- Hub 顺序为：身份边界 → 白名单 → 命令 ACL → 限流/截断 → 主人命令 → 普通消息过滤/预算静默/总开关/静音。
- `/off` 只关闭普通聊天和主动行为，主人管理命令仍可用。
- `/silent` 只控制当前聊天静音；无参数保持历史“直到 `/active`”语义，非法时长拒绝。
- `/active` 只清静音；`/on` 只开总开关，二者互不代替。

### 3.3 Core 权威写入

- `/quiet`、`/chatty`、`/normal`、`/model` 只调用 `updateCoreConfig()`。
- 真实 Host 写入口强制最新 Core 读取、`expectedRevision`、写后读回和内容一致性校验。
- 命令不再调用 `setConfig()` 伪造 Core 策略成功。
- `/chatty` 同时写入并核对 `interjectChance: 0.4` 与 `minRelevance: 0.1`。
- `/model` 支持当前查看、`/model 看列表`、序号、精确注册名称/模型 ID、`/model 默认`。

### 3.4 只读状态与安全恢复

- `/health` 只读取已有 Core 状态、QQ 登录状态、总开关、静音、模型和预算账本快照，不额外请求 Core、LLM 或外部平台。
- 无可靠数据显示“未知”，不伪装健康。
- `/mood` 显示 Core 的好奇、烦躁、依恋、资源压力四维状态。
- `/budget` 使用预算账本真实上限（默认 3,000,000 / 12,000,000 tokens）。
- `/unlock-budget` 只解除 `ROLLING_10_MIN_EXCEEDED` 或 `ROLLING_24_HR_EXCEEDED` 来源的只读锁，其他熔断不动。

### 3.5 记忆与保留能力

- `/remember` 调用 `memory.addEvent()`，提交 `kind: episode`、`layer: L1` 的经历事件。
- 回复明确说明不会自动批准或直接写入长期记忆。
- 手动提案审批命令退役不删除 Core API、Schema、历史提案，也不批量处理现存提案。
- `/forget*` 的 Outbox、隐私屏障、幂等重试和墓碑回执语义保留。
- `/track`、`/drafts`、`/draft` 保留真实调用签名和私聊范围。

## 4. 测试结果

| 测试层 | 结果 |
|---|---:|
| Plugin 全量合成单元测试 | **230/230 PASS** |
| DSH 集成测试 | **12/12 PASS** |
| 外部运行预检 | **21/21 PASS** |
| 命令体系新增定向测试 | **8/8 PASS** |
| M1-006 forget-retry | **12/12 PASS** |
| M1-007 command entry | **10/10 PASS** |
| M1-007 真实隔离 Core E2E | **7/7 PASS** |
| Bundle 恢复树定向测试 | **8/8 PASS** |

完整命令：`DAFEIYU_ROOT=D:/DaFeiYu npm test`。测试仅使用合成身份和隔离临时数据，不连接真实 QQ。

## 5. 独立复审与修复

独立只读复审共进行三轮：

1. 首轮发现畸形斜杠命令 ACL 绕过、无限静音语义丢失、`/status` 读数错误、`/chatty` 策略不完整和旧别名遗漏。
2. 第二轮确认上述五项已修复，但发现 `createMutes` 绕过既有 `dataDir/readJson/writeJson`，仅设置 `DSH_HOME` 时会丢失历史静音状态并失去原子写。
3. 第三轮 **PASS**，确认无剩余阻断问题。

最终实现恢复既有持久化函数，并新增“仅设置 `DSH_HOME`、读取历史 `mutes.json`”回归测试。旧别名如 `/shutup`、`/mute`、`/安静`、`/少说`、`/开机`、`/关机`、`/点歌`、`/记一下`、`/双轨`、`/恢复预算` 均保留。

## 6. Plugin Git 与 Bundle

| 项目 | 值 |
|---|---|
| Plugin 分支 | `dev` |
| Plugin Commit | `6b60732d683a901e1911f39ff4f31df4f0c22d02` |
| Plugin Tree | `8c547bd321b187c18fc10e3688e3f43d2e13b4d8` |
| Bundle | `D:/DaFeiYu/Backups/PRE-V2-COMMAND-001-20261129/bundles/dsh-aurabot-qq-pre-v2-command-001-2026-11-29.bundle` |
| Bundle 字节数 | `1649492` |
| Bundle SHA256 | `0844cf915c8e5a20176a8fce5fecd38832af54c0593b5eb0216ac387943ac1b1` |
| Bundle 引用 | 26（12 heads + 14 tags；不含 stash/worktrees 伪引用） |
| dev 提交数 | 36 |
| main 提交数 | 19 |
| `git bundle verify` | PASS |
| 独立恢复 HEAD/Tree | PASS |
| `git fsck --full` | PASS |
| 恢复树工作树 | 干净 |

## 7. 生产状态未变化

只读对账结果与封存基线完全一致：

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

## 8. Monorepo 与 GitHub 备份

**结果：PASS。**

- Monorepo 内容备份提交：`008f632de040bfce14e72838b8e8d1db95d793ff`。
- 内容备份父提交：`490d39c6e7a740cba811dce8ee0552fdb30f64e7`。
- 推送方式：普通 Fast-forward，`490d39c..008f632 main -> main`，未强推。
- Monorepo Plugin 子树 Tree：`8c547bd321b187c18fc10e3688e3f43d2e13b4d8`，与 canonical Plugin Tree 完全一致。
- 远端：`https://github.com/yuchen-0934/Da_Fei_Yu.git`。
- 独立 Clone HEAD：`008f632de040bfce14e72838b8e8d1db95d793ff`。
- 独立 Clone Plugin 子树 Tree：`8c547bd321b187c18fc10e3688e3f43d2e13b4d8`。
- Authority Manifest、任务报告、Bundle 验证与生产非变化证据的 Git Blob 逐项一致。
- 远端 Clone 内 Bundle SHA256：`0844cf915c8e5a20176a8fce5fecd38832af54c0593b5eb0216ac387943ac1b1`，与本地一致。
- 远端 Clone 内 `git bundle verify`：PASS。
- 远端 Clone `git fsck --full`：PASS。
- 远端 Clone 定向命令测试：8/8 PASS。
- 未鉴权 GitHub API 返回 404，结合既有推送权限确认仓库保持 Private。

本报告所在的最终证据回填提交通过 Git 历史解析，不在文件内写入自身提交哈希，以避免自引用矛盾。

## 9. 最终状态

- Plugin 源码与测试：`GIT_COMMITTED`
- 命令注册与 ACL：`COMMAND_REGISTRY_UNIFIED`
- Core 配置写回：`CORE_AUTHORITY_ONLY`
- 测试：`TEST_VERIFIED`
- 独立复审：`PASS`
- Bundle：`BUNDLE_RESTORE_VERIFIED`
- GitHub 备份：`GITHUB_BACKUP_UPDATED`
- GitHub 独立验证：`GITHUB_BACKUP_VERIFIED`
- Authority Manifest：`AUTHORITY_MANIFEST_UPDATED`
- 三仓工作树：`GIT_WORKTREES_CLEAN`
- 生产状态：`NO_PRODUCTION_CHANGES`
- 最终状态：`COMMAND_SYSTEM_CLEANED_AND_VERIFIED`
