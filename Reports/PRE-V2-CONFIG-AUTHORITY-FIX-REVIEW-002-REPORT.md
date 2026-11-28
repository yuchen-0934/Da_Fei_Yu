# PRE-V2-CONFIG-AUTHORITY-FIX-REVIEW-002 独立复审

日期 2026-11-29（Asia/Shanghai）。

**总裁决 HOLD。暂不建议确立配置权威候选基线。** C01 的新格式迁移链已关联 Core 写入与读回，但新的哈希验证会拒绝上一版按当时契约生成的有效待迁移快照，阻断该状态下的 Plugin 启动。C03 正常在线写入已修复，失败语义仍需完善。C10 安全模式执行隔离已修复，公开投影的 Secret 边界仍有缺口。未确认生产事故或 P0。

## 1. Git 基线

| 仓库 | 分支 | HEAD | Tree | 直接父提交 |
|---|---|---|---|---|
| QQ Plugin | dev | d96cb52ecbc37f322447d44cc517e378391d47ba | fbbddb09f44a33600ee2b15c7564c5dc155555eb | 62415ebb84cce702b4698c57585fbe7c2f02a45d |
| Memory Core | dev | 75a0dc3a0cf9cdf431f2c20fdec32f5b71ef8dd4 | 2deee000e2813cdfea981faba6e8364215614bb1 | ea7fdaf781e43fc3c2e559e8c45cf50afa6daee9 |

两仓 HEAD、分支符合任务书，Core Tree 与上一轮记录一致。Plugin 审查区间为 62415eb..d96cb52，6 文件、481 行新增、45 行删除。git diff --check 通过。两仓审查前、测试后和报告落盘后均为空 git status --porcelain。已核对根 AGENTS.md、前次复审和本次交付报告。未修改任何 Git 引用。

## 2. C01 迁移可靠性 · PARTIAL

**已验证链路。** Plugin src/host.js:167-203 先检查已有未完成快照，校验 schema、来源版本非空、状态枚举及策略哈希。新源先持久化，普通技术保存剥离旧字段后仍可从快照重启并恢复。src/host.js:1136-1187 强制 GET，以该快照的 revision 提交，对 POST 逐项核验已 touched 叶保留、未 touched 叶写入，再比较后续 GET 与 POST 的 revision、policy 和 touched。静态可确认 Plugin 的 setConfig 和磁盘读回位于 unlink 之前。Core 并发、POST 后 GET 失败及 touched 不一致保留来源，既有新增定向测试独立通过。Core 的 no-op 迁移和 touched 规则保留，重试不会重新写入已触碰叶。

**C01-A · P1，上一版有效快照被视为损坏，阻断升级启动。** 62415eb:src/host.js:168,181,192 用原始 JSON.stringify 的序列计算并验证 SHA256，新版 src/host.js:168-189 改为排序键的 canonical JSON，两个版本仍使用 schemaVersion 1。旧源在新版比对时如果顺序不同，就在 Plugin 初始化中抛 AURABOT_MIGRATION_SOURCE_CORRUPT。独立用两项合成策略字段复算，两个哈希不同；旧版提取器按 CORE_POLICY_KEYS 顺序写入，这种顺序并非假设。影响是持有正常旧待迁移快照的部署无法启动 Plugin；未读取生产快照。最小修复是显式版本化摘要合同，兼容并验证旧格式后原子升级，再继续现有迁移路径。损坏源仍应停机保留。

**C01-B · P2，收尾错误未完全区分。** src/host.js:1191-1203 在 setConfig 之前把快照写为 core_verified，失败时保留来源。unlink 异常被吞掉，响应仍说完成，重启又将 core_verified 当作待迁移。Core 幂等能防止已有叶被覆盖，但本地清理未完成与完全成功难以区分。静态可确定，未做磁盘故障注入。清理失败应返回已核验但待清理，或在磁盘读回后持久记录完成状态。POST/GET 对账使用的 touched 默认空数组会接受协议异常时双方都缺字段的情况；Core 当前正常合同确实返回数组。严格校验类型即可。

未独立注入 Plugin 磁盘写失败或进程强制退出，涉及这些边界的结论来自调用顺序和现有重启测试。

## 3. C03 内部业务写入 · PARTIAL

Plugin src/host.js:942-951 先强制读 Core，刷新失败直接返回，其后同步截取 revision 并在同一 cfg 上构造补丁，再以 expectedRevision 发 POST。src/chat/commands.js:124-140,164-180,216-239 的 quiet/chatty/normal 使用 builder 对最新整表只改一个群，model 传入不依赖旧配置的最小补丁。src/modules/contacts/index.js:142-157 的 qq_whitelist 在 builder 内根据新快照重算列表。src/host.js:1323-1330 的人格切换接入统一写入口和既有管理路由认证。在线合成用例覆盖所有列举操作、版本携带、读回、部分冲突、非主人命令拒绝和离线人格拒绝。原来一律缺 revision 的故障已关闭。技术 setter 仍拒绝 Core 所属字段及 ownerQQ 的直接修改。

权限需按两条实际入口理解。src/chat/hub.js:1769-1774 在 QQ 入口要求主人，commands.js:128-131 再比较当前 owner。联系人工具依据 src/modules/contacts/index.js:85-90 的 profilePermits，显式设置 whitelist=all 时可接受授权的非主人调用，属于既有配置授权，不能宣称无条件主人专用。权限在强制刷新前判断，最新快照上的权限撤回或 owner 变化未重新核验，属于该契约的未覆盖窗口。本轮未对真实身份或网关发请求。

**C03-A · P2，保留了旧状态短路与失败被包装成功的情况。** contacts/index.js:143-157 在刷新前根据旧列表对不变化操作直接返回。旧列表与 Core 不一致时可能忽略本应产生的动作。builder 返回 null 同时表示“不变化”和“不可修改”，Host :948-950 将两者都映射成 ok:true。应在最新快照上作最终判断，分开返回拒绝与 no-op，并在新快照上重核权限。

**C03-B · P2，POST 响应未知误报未保存。** src/host.js:909-923 在传输失败或 5xx 时会强制 GET，却不使用它判断本次是否已提交，仍可能输出“未保存任何设置”。同一 POST 可已提交而响应未达。已获成功回执但 GET 失败有独立错误，GET 中目标叶被并发覆盖也有 409。静态可确认分类缺口，未模拟已提交丢响应。最小修复为返回未知或按同次写入信息对账，命令层保留状态语义。

## 4. C10 安全模式与 Secret · PARTIAL

**执行边界已修复。** src/core/modules.js:97-123,743-747 的 Secret 发现只读取两个固定文件名的静态 JSON，没有 importUser。路径由 scanUser 的模块目录构造，目录扫描筛掉退役 ID，未使用 manifest 内提供的路径。src/core/modules.js:447-504 的 wanted、boot、sync 在安全模式不选择用户模块，关闭项也不进入 startUser；loadLib (34-48) 扫描内置 SRC，而非用户目录。独立合成测试以入口标记验证无顶层执行，在 /state 验证已声明字段的状态投影、日志脱敏及已扫描无声明模块隐藏。测试的目录断言查 .snapshot，实际快照目录常量为 .aurabot-cache（modules.js:61），目录断言需要更正，顶层标记与静态调用图仍支持零导入结论。未额外要求 Windows 对抗性链接测试。

**C10-A · P1，未登记扩展配置默认可见。** src/core/modules.js:85-95,743-747 只遍历仍有可识别入口的扩展。src/core/config.js:437-446,547-557 用已知未声明 ID 的拒绝集合过滤，而不是由有效静态声明决定公开集合。模块删除或只剩配置时，保存的 ext 项不会登记为隐藏；同一响应的 configAuthorityMetadata 也使用该公开投影（host.js:1050-1056）。另外 modules.js:104-115 只要求 manifest 是对象，空对象即视为静态声明完成，未声明的历史密码字段缺少裁剪。上述是静态可证明的数据流，未读取真实配置或重现凭据暴露。最小修复是默认隐藏未被有效声明明确列为可公开的扩展字段，覆盖孤儿记录、不完整声明和冷启动，已定义密码只输出状态。日志也应复用同一已验证元数据。

同步扫描不含 await，避免了上一版异步发现造成的启动暴露窗口。仍需由上述默认隐藏规则处理扫描遗漏，不能把同步完成当成所有扩展状态均已安全登记。

## 5. 直接回归、测试与限制

| 验证 | 独立结果 |
|---|---|
| node --test --test-reporter=tap test/test-config-authority.mjs | 11 通过，0 失败、0 跳过 |
| npm run test:unit | 220 通过，0 失败、0 跳过 |
| npm run test:external-preflight | 21 通过，0 失败、0 跳过。批准安装仅做只读检查，启动分支使用合成数据。 |
| Git 和附加核对 | 双仓 Git 基线、差异空白检查、旧/新快照摘要对比。 |
| Core 与生产 | Core 等于上轮已验基线，按任务未重复全量测试。未运行生产 QQ、LLM、平台写入、真实管理界面或部署恢复。 |

定向与全量套件对技术设置、Core 策略更新、状态投影、安全模式和主人命令提供隔离证据。保留的退役 ID 检查未在差异中放宽。当前覆盖缺少上一版真实格式快照的升级用例、Plugin 写入/清理失败注入、孤儿扩展配置投影和失败响应丢失后的对账。未修改测试。

## 6. 交付与准入

先关闭 C01-A 的升级启动阻断及 C10-A 的公开投影缺口，再对本报告三项做 focused audit。其余项已明确归属，可据实评估优先级。当前不建议做正式 Tag、生产切换或合并。

仅新增本报告。Runtime、allocation、risk、scheduler、DB / ledger / confirmation 行为变化均为 **No**。未修改源码、测试、配置、Secret、Git 引用或生产状态。Known deviations 与 Follow-up risks 已逐项记录。**Safe for focused audit: Yes**，候选总裁决仍为 HOLD。

INDEPENDENT_REVIEW_COMPLETE  
NO_SOURCE_CHANGES  
NO_PRODUCTION_CHANGES  
GIT_WORKTREES_CLEAN
