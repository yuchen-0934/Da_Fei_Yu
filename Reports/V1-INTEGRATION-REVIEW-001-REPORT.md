# V1-INTEGRATION-REVIEW-001｜大肥鱼 V1 最终集成窄审计

审查日期为 2026-11-29（北京时间）。

**裁决为 PASS_WITH_BACKLOG，READY_FOR_V1_FINAL_SEAL 为 YES。** 当前开发基线同时包含配置权威、QQ 命令和 SpeakUp 连续性。现场定向测试通过 49/49，GitHub main 与双仓开发 Tree 一致。未发现 P0/P1。本裁决适用于开发基线封存。

## 实际基线

| 仓库（均位于 D:/DaFeiYu/Source-Code） | 分支 | HEAD | Tree |
|---|---|---|---|
| Aurabot-Core/canonical/dsh-aurabot-qq | dev | 97455ac2abaefe8778aaea578bcb8a9472141f2e | 68b561cfb4a0028cf4356bd761b8a0db8d683a00 |
| Aurabot-Core/canonical/memory-core-r3 | dev | 75a0dc3a0cf9cdf431f2c20fdec32f5b71ef8dd4 | 2deee000e2813cdfea981faba6e8364215614bb1 |
| DaFeiYu-Monorepo | main | e930e35f8a39874252648598c999a9aac0a90027 | e28bb7d544a8dd2e1f451d48b4c071d6c607236d |

Plugin 一阶父提交依次为 0ea4b6f → 6b60732 → 97455ac。Core HEAD 和 Tree 与配置封存证据相同。三仓工作树及 Plugin 既有链接工作树均干净。Plugin 保留历史 stash 9e0a661（11 月 28 日，preserve-concurrent-compaction2-edits-20261128）及 scratch/AURABOT-IMPLEMENTED-CAPABILITY-RESTORE-001/candidate（f7349b5，候选分支）。Core 和 Monorepo 无 stash 或额外工作树。Plugin 14 个 Tag 对象与 SpeakUp Bundle 引用一致，Core 和 Plugin 配置封存 Tag 对象及剥离后提交与封存报告一致，Monorepo 两个远端 Tag 与本地一致。未对其他 Core 历史 Tag 做独立历史逐项比对。 [配置封存证据](PRE-V2-CONFIG-AUTHORITY-SEAL-001-REPORT.md#2-封存基线)

## 三系统接口核验

| 接缝 | 证据及结论 |
|---|---|
| 配置权威 × 命令 | **PASS**。/quiet、/chatty、/normal 与 /model 经 Host 的 updateCoreBusinessConfig，从 Core 快照取得 Revision，写入后读回核验。群覆盖删除和模型切换均通过 Core。联系人许可来自 Core allow，ownerQQ 取 Core identity，当前人格切换同走 Revision 写回。/health、/status 用运行快照，/mood 用 Core 情绪缓存，/budget 用 Hub 预算账本。命令入口在普通聊天总开关与静音之前，仍按身份及会话范围裁决。 |
| 配置权威 × SpeakUp | **PASS**。SpeakUp 通过 api.config 读取当前配置，通过 api.use 动态获取当前 memory 模块。定时入口查总开关及主人私聊静音，投递阶段重核当前主人、总开关和主动投递许可，系统回合及最终出站各经过现有预算和行为闸门。连续性 JSONL 只存投递回执对应的消息上下文。 |
| 命令 × SpeakUp | **PASS**。/off、/on 改 Plugin 技术总开关，/silent、/active 改会话静音。命令走独立回复路径。有效主动回执按会话及 message_id 去重，主人立即回复等待在途投递写盘。普通输入和 steer 共用 claim，引用优先匹配，DSH 派发失败释放 claim，重启可恢复未消费记录。已确认原文作为临时 runtime-context 注入，不伪造 assistant 历史。沉默提前返回，无 QQ 发送或账本记录。 |
| 共同边界 | **PASS**。Core 仍是业务策略权威，私聊身份同时核对通道、发送者和 chatId，SpeakUp 补充上下文仅限主人私聊。扩展 Secret 默认隐藏。/remember 仅登记 L1，既有 Core L2/L3 裁决仍在原路径，连续性 JSONL 无 L2/L3 或策略写入口。 |

源码定位以当前 HEAD 为准。

- [命令 ACL](../Source-Code/Aurabot-Core/canonical/dsh-aurabot-qq/src/chat/commands.js:149)、[群策略和模型命令](../Source-Code/Aurabot-Core/canonical/dsh-aurabot-qq/src/chat/commands.js:293)、[命令快照](../Source-Code/Aurabot-Core/canonical/dsh-aurabot-qq/src/host.js:447)、[Core 刷新与 Revision 写入](../Source-Code/Aurabot-Core/canonical/dsh-aurabot-qq/src/host.js:879)、[人格切换](../Source-Code/Aurabot-Core/canonical/dsh-aurabot-qq/src/host.js:1348)、[Core ownerQQ 投影](../Source-Code/Aurabot-Core/canonical/dsh-aurabot-qq/src/core/config-authority.js:98)
- [SpeakUp 配置与当前模块引用](../Source-Code/Aurabot-Core/canonical/dsh-aurabot-qq/src/modules/speakup/index.js:21)、[生成与沉默](../Source-Code/Aurabot-Core/canonical/dsh-aurabot-qq/src/features/companion.js:302)、[静音与定时入口](../Source-Code/Aurabot-Core/canonical/dsh-aurabot-qq/src/features/companion.js:363)、[回执落盘与在途登记](../Source-Code/Aurabot-Core/canonical/dsh-aurabot-qq/src/chat/hub.js:1309)
- [入口等待与命令鉴权](../Source-Code/Aurabot-Core/canonical/dsh-aurabot-qq/src/chat/hub.js:1748)、[临时上下文](../Source-Code/Aurabot-Core/canonical/dsh-aurabot-qq/src/chat/hub.js:618)、[领取与补充](../Source-Code/Aurabot-Core/canonical/dsh-aurabot-qq/src/chat/hub.js:2337)、[确认消费](../Source-Code/Aurabot-Core/canonical/dsh-aurabot-qq/src/chat/hub.js:2430)、[Core 检索隔离](../Source-Code/Aurabot-Core/canonical/memory-core-r3/src/search.js:122)

## 关键回归与测试

| 项目 | 结果与证据 |
|---|---|
| C01 迁移兼容 | PASS。Plugin 迁移测试现场通过，覆盖旧摘要兼容及 POST/GET 对账、失败保留来源。 |
| C02 映射整表替换 | PASS。Core 已验证 Tree 未变，现行测试第 195 行覆盖删除、清空和重启；现场命令测试验证 Core 写回。 |
| C03 Core Revision | PASS。现场配置测试覆盖拒绝缺少 Revision、冲突和写后读回。 |
| C05 稀疏覆盖 | PASS。Core 已验证 Tree 未变，现行测试第 249 行覆盖稀疏覆盖与删除恢复；Hub 通过 policyFor 应用默认值。 |
| C10 Secret | PASS。现场覆盖未声明、停用、授权撤销、Secret 默认值遮蔽。 |
| 安全模式 | PASS。现场测试核查启用安全模式后用户扩展入口零执行。 |
| 命令 ACL | PASS。现场命令测试覆盖身份、范围、未知及退役命令隔离。 |
| SpeakUp 连续性 | PASS。现场测试覆盖回执、隔离、并发 claim、重启、引用、steer、沉默与 DSH 临时快照。 |

测试文件均由当前 HEAD 跟踪。配置定向测试为命令提交补充并随现场复跑，命令测试及其 Host/注册表从 6b60732 到 97455ac 无变化。SpeakUp 提交修改共用 Hub，已复跑命令入口和实际 DSH Agent Loop 的接缝用例。Core 配置测试随 75a0dc3 封存。 [Plugin 配置测试](../Source-Code/Aurabot-Core/canonical/dsh-aurabot-qq/test/test-config-authority.mjs:477) · [Core 配置测试](../Source-Code/Aurabot-Core/canonical/memory-core-r3/tests/test-config-authority.mjs:195) · [隔离 DSH 测试](../Source-Code/Aurabot-Core/canonical/dsh-aurabot-qq/test/test-speakup-continuity-e2e-dsh.mjs:57)

在 canonical Plugin 目录现场执行一次，**49 通过，0 失败，0 跳过**。DSH 用例使用本机 DSH 模块、临时目录、合成模型适配器和模拟 OneBot 回执。

```powershell
node --test test/test-config-authority.mjs test/test-command-system-001.mjs test/test-speakup-continuity-fix-001.mjs test/test-speakup-memory-anchor-fix-001.mjs test/test-speakup-continuity-e2e-dsh.mjs
```

历史记录单列。SpeakUp 报告的 257 单测、13 隔离集成、21 预检及 27 定向对应 97455ac / 68b561c。命令 8/8 对应 6b60732，命令及配置定向已纳入现场 49 项。配置封存报告记录定向 13/13。Core HEAD/Tree 相同，沿用其封存证据。Plugin 全量、其余 DSH 用例、外部预检、Core 全量与 Bundle 独立恢复均沿用历史记录。 [SpeakUp 历史测试](PRE-V2-SPEAKUP-CONTINUITY-FIX-001-REPORT.md#3-测试证据) · [命令报告](PRE-V2-COMMAND-001-REPORT.md) · [配置封存报告](PRE-V2-CONFIG-AUTHORITY-SEAL-001-REPORT.md)

## GitHub 备份

现场用 git ls-remote 核对 GitHub main 为 e930e35，与本地 Monorepo main 一致。f1bd1bb 是其直接父提交，后续只更新报告、Manifest 与 GitHub 验证证据。HEAD:dsh-aurabot-qq 和 HEAD:memory-core-r3 分别等于上表两套 canonical Tree。三项任务报告均在 GitHub 对应提交中。SpeakUp Bundle 的 git bundle verify 确认完整历史与 26 个引用，dev 指向 97455ac，SHA256 为 8a1f801ac58c0f2686dcbaf6aa2071c79063920b182f2a5cc40fa5459ede393d。备份 Bundle 与本地原件同为 Git blob 3e99b675b7fe5bd6e88f7b66695f8bf6bdd13082。

两份 Manifest 的三个任务裁决、核心基线及当前 SpeakUp 开发基线一致，本地根目录 Manifest 与 GitHub 备份副本的 Git blob 各为 d105c358… 与 1c042718…。根副本含早期 configurationAuthorityCandidate 历史段，备份副本的 SpeakUp 段含更新的远端复核元数据。该差异记为 P2。 [根 Manifest](../AURABOT-AUTHORITY-MANIFEST.json) · [备份 Manifest](../Source-Code/DaFeiYu-Monorepo/AURABOT-AUTHORITY-MANIFEST.json)

## 生产保护与剩余风险

**NO_PRODUCTION_CHANGES**。现场 Web profile junction 仍指向 dsh-aurabot-qq-pre-v2-authority-20261128，发布 buildId 为 aurabot-pre-v2-authority-001，Release SHA256 为 6857340a5f55b18f49117dd29880231a60ca2a68045e9b254dd74fd113013816。Core 发布清单 SHA256 为 426ebb612d96ae7f8c1a44edca9e6a727ca3e0cb8ad0e4345f86c77fb5aef572。重复查询观察到 Node PID 26728、27728、28432 及创建时间 11-28 20:01:32、11-29 00:05:44、00:05:45 一致。现役标识通过文件元数据、发布清单和进程查询采证。生产私密数据、真实 QQ 收发和真实模型为范围外。 [Plugin Release](../Runtime/releases/dsh-aurabot-qq-pre-v2-authority-20261128/RELEASE-MANIFEST.json) · [Core Release](../Runtime/releases/memory-core-r3-pre-v2-authority-20261128/RELEASE-MANIFEST.json)

- **P0/P1 · 0。**
- **P2 · Manifest 副本差异。** 最终封存时择定一份最终快照并同步两处，保留历史候选记录和远端核验凭据。
- **P2 · 已有投递边界。** 确认 QQ 回执到 JSONL 成功写入之间若发生进程退出或文件写入失败，已发内容可能缺少后续上下文。代码明确提示未持久化。/silent 在 tick 入口判断，已经通过入口的生成不具备立即撤销语义。若需要严格即时静音，可在最终发送前再次检查。现场未模拟强杀进程或真实 OneBot 延迟。 [连续性写入失败处理](../Source-Code/Aurabot-Core/canonical/dsh-aurabot-qq/src/chat/hub.js:1324) · [定时静音检查](../Source-Code/Aurabot-Core/canonical/dsh-aurabot-qq/src/features/companion.js:363)
- 历史 stash 与额外链接工作树已定位并保持原状，均可与当前干净基线区分。封存可记录其为旁支保留资产。

唯一新增文件为本报告。行为变更无。Runtime / Allocation / Risk / Scheduler / DB / Ledger / Confirmation 均为 No。已知证据范围如上，Safe for focused audit 为 Yes。允许进入 V1 最终封存。

```text
V1_INTEGRATION_REVIEW_COMPLETE
VERDICT: PASS_WITH_BACKLOG
CORE_AUTHORITY_INTEGRATION: PASS
COMMAND_SYSTEM_INTEGRATION: PASS
SPEAKUP_CONTINUITY_INTEGRATION: PASS
CROSS_MODULE_COMPATIBILITY: PASS
GITHUB_BACKUP_VERIFIED
GIT_WORKTREES_CLEAN
NO_SOURCE_CHANGES
NO_PRODUCTION_CHANGES
READY_FOR_V1_FINAL_SEAL: YES
```
