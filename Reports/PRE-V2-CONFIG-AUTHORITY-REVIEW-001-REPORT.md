# PRE-V2-CONFIG-AUTHORITY-REVIEW-001 独立复审

日期 2026-11-28（Asia/Shanghai）。**裁决 HOLD。候选的迁移和核心配置保存尚未达到上线基线。** 普通保存可先移除待迁移数据的磁盘来源，Core 可确认成功却保留用户删除的配置，部分现役写入口未转到 Core。本轮无现役泄漏或数据丢失证据。

## 1. Git 基线与交付

| 仓库 | baseline → dev HEAD | HEAD Tree | 候选 annotated Tag 对象 | Bundle SHA256 |
|---|---|---|---|---|
| Core | 896bc457627a51b3d8e3e7d2fe5e08b9f962bd42 → ea7fdaf781e43fc3c2e559e8c45cf50afa6daee9 | 9c343717d09061f32db9d4184b8b4f2460dd3e96 | 702309897c269743e1cdf0342d7aeb12d5da7034 | 6df3fe25f1cccb29d1bbdfa4111d3ca29fcf396aa38a0f7e0e72d808151316b0 |
| Plugin | 5f318e1ac06abb2eb0e1b9075beb5966948f314c → 3ba3d6d0ba6f6c8b65d5b36e434b1725f3ddc3d9 | 7934377d29de8f7ae0770392a1329ffaf0092aa5 | f61a9cf60e1a71912667afba6f822a08f9151db1 | 0ffafe7014d9cdff99bf1aafe48fde7359f81ee89d532bcefccf032d983b3c33 |

两个命名候选 Tag 解引用均与任务书匹配。Baseline Tag 解引用亦匹配。main 为 Core 74359b0 和 Plugin 64fb7c2。Git diff --check 通过。两个 Bundle 含完整历史和 dev/main/正式 Tag，核验与 Manifest 的独立候选段吻合，无 stash/worktree 引用。指定 Backups 目录内已有 restore-verification 两仓 HEAD 与 Tree 一致，git fsck --full 通过，工作树干净。未创建新 clone 或工作区。候选仍标为 SANDBOX_VERIFIED_CANDIDATE，生产段独立保留。

## 2. 配置权威与策略

- **DSH Host。** lifecycle、Profile、连接和 Desktop UI-only 代理独立。Plugin 的 cordis.patch.yml:20-23,78-81,141-144 移除竞争人格前导，仍调用 Plugin 人格变量。Host src/host.js:101-154 保留 Desktop 代理鉴权。通过代理读取的配置权威页主要反映 Web 侧状态。
- **Plugin。** src/core/config-authority.js:1-48,93-105 将 Core 策略与技术参数拆开，标准 Host 磁盘保存剥离 ownerQQ 和 Core 域。完整快照合并时保留 memory 技术字段。内部写入口和迁移收尾仍有缺口。
- **Core。** src/main.js:34-43 在 Store/API 前建立策略。src/api.js:11-28 要求读写权限和写入 revision，并显式拒绝 external。src/config-policy.js:169-269 对业务字段和类型做严格校验，坏 JSON 停止启动。335-347 临时文件同目录 rename，读回核对 policy、touched 和时间戳。单进程同步更新具备基础并发保护。重复迁移会跳过已 touched 叶子，但空对象清空、元数据和部分提交需单独处理。
- **Secrets。** Plugin src/core/config.js:431-436,519-545 的公共投影清空已注册的凭据值，仅标记存在。src/host.js:1065-1068,1310-1311 的 SnowLuma 密码及 Bridge Token 路由返回状态，Bilibili 凭据末尾提示已移除。平台凭据存储和 Core DPAPI 保持原方案。Core src/policy.js:371 默认关系白名单取 owner，无源码默认个人关系账户。本轮未读取配置中的真实凭据或日志正文。

## 3. 新发现

行号以候选 HEAD 为准。静态可重现表示由正常调用链确定，本轮未对生产执行。未确认 P0，以下 P1 涉及候选核心配置路径。

| 编号 | 级别 | 证据、影响与根因 | 复现状态和最小修复 |
|---|---|---|---|
| C01 | P1 | Plugin src/host.js:163-188,982-1007,1022-1028 将旧策略仅留在内存变量。普通技术保存通过 src/core/config-authority.js:93-105 先剥掉磁盘旧字段，保存后、迁移前重启会失去迁移来源。迁移收尾还在 Plugin 写盘前清空该变量。 | 合成投影验证旧 idle 值可提取且普通保存投影丢弃它。重启影响由读盘路径确定。保留待迁移的持久来源，直到 Core 与 Plugin 均核验后再清理。 |
| C02 | P1 | Core src/config-policy.js:272-285,363-390 递归合并映射。Plugin src/host.js:987-1000 提前拆走 Core 域，原 src/core/config.js:547-550 的整表替换到不了 Core。群覆盖或聊天模型删除会返回成功却保留旧项。 | 合成 Core 策略实测清空有一项的聊天模型映射，结果 ok、仍有一项、revision 不变、父路径已 touched。明确映射采用整表替换并覆盖部分删除、清空、重启和迁移。 |
| C03 | P1 | Plugin src/chat/commands.js:129-132,206-214 写群策略和模型，src/modules/contacts/index.js:148-151 写白名单，皆走 src/host.js:179-194 的本地 setter。运行态更新，磁盘剥离，Core 不更新。下次快照覆盖其结果，Core stale 时内存仍可偏离。 | 静态可重现，未发送 QQ。将已知业务写入口接入 Core 的 revision 校验和读回，技术 setter 拒绝 Core 字段变更，更新 SDK 写入契约。 |
| C04 | P1 | Plugin client/client.js:2677-2684,2702-2717 保存整个草稿；src/host.js:835-859,989-994 采用服务器当前 revision，未关联草稿来源。旧草稿可覆盖其他会话已提交的 Core 设置。POST 后只判断 GET 在线，未核对是否读回本次提交。 | 静态可重现，单会话用例未覆盖。草稿携带来源 revision，只提交实际编辑字段，成功响应核对本次写入。冲突时返回最新权威状态。 |
| C05 | P2 | Core src/config-policy.js:135-159 将稀疏单群覆盖扩充为完整系统默认值。Plugin src/chat/group-policy.js:41-46 将覆盖展开在全局设置之后。未编辑的群字段因此失去全局继承。 | 静态可重现。保留稀疏覆盖，增加非默认全局值加单叶覆盖的迁移断言。 |
| C06 | P2 | Plugin src/core/config-authority.js:73-91 接受缺域快照并保留旧 cfg；src/host.js:786-829 仍能标为 core 或 stale。src/modules/memory/index.js:69-74 接受环境变量启用，而 Host 启动和看门狗按 cfg.memory.useCore 判断是否刷新。 | 合成快照实测空 policy 可接受并保留旧设置。环境分支为静态证据。统一启用判定、校验完整快照并绑定缓存与目标 Core，标明最后成功读取时间。 |
| C07 | P2 | Core src/config-policy.js:314-347,363-389 对无效 touched 可降为无记录，revision 只覆盖 policy，未覆盖影响未来迁移的触碰状态。无变化迁移仍可能更新时间戳。 | 实测空映射改变 touched 而 revision 不变。为完整迁移元数据做校验，版本应反映可影响下一次更新的状态。进程中断及写后读回失败未复验。 |
| C08 | P2 | Core src/config-policy.js:291-311,350-360 的公开快照为持久策略，但 cfg.autoMem 另应用环境覆盖。Plugin config-authority.js:124-154 把投影当有效值，并批量标热更新；src/modules/memory/index.js:14-29,69-74 的连接在 setup 时绑定。 | 静态可重现。环境覆盖未错误持久化，但应给出真正有效值和来源，按字段标出重载或重启。 |
| C09 | P2 | Plugin client/client.js:634-650,2677-2684,2702-2707 失败时仅 toast，丢弃返回的 authority/saveVerification；重新读取按钮走 /state，而 src/host.js:941-980,1021 只返回当前内存状态。 | 静态可重现。应用失败响应状态并保留草稿；手动按钮强制读取 Core。分别显示全部失败、Core 已保存和读回未知。 |
| C10 | P2 | Plugin src/core/modules.js:312-321 的动态 Secret 登记依附模块启动，src/core/config.js:431-436,519-527 公共投影依赖该登记，src/host.js:178-194 的日志脱敏注册只覆盖固定子集。 | 静态发现屏蔽边界不齐，未确认真实泄露。凭据元数据应独立于启用状态，统一公开投影、写入与日志注册，覆盖停用扩展。 |
| C11 | P2 | Plugin src/core/config.js:487-505 在 JSON 损坏时重命名原件并抛错。守护再次启动会遇到文件缺失，与新安装共用默认分支。 | 静态可重现，未证明生产可继续运行。对已有隔离记录的缺失状态保持 fail-closed，直到维护人员恢复；和 C01 一起验证恢复链。 |

Core 正常更新已有有效 expectedRevision 门槛，C04 是 UI/Host 对版本合同使用不完整。Core 快照保存值、环境有效值和 Plugin 模块实际绑定值需分别呈现。薄修复即可覆盖上述缺口，无需新建配置数据库。

## 4. Desktop/Web、迁移与上线边界

Desktop UI-only 代理和 Web 管理鉴权经现有合成测试验证，未发现新管理写入口绕开集中认证。Core external 配置写入显式拒绝。页面提供 revision、ownerQQ 只读、stale 状态和保存结果。C02、C04、C08、C09 分别限制删除、并发、运行生效和失败展示的正确性。

现有字段分拆盘点和策略 Schema 覆盖核心业务域、混合 memory、技术配置及退役旧键。迁移安全缺口集中于持久迁移来源、对象替换语义、稀疏覆盖和可靠的 touched 状态。已发现的三条业务写路径要与正常面板一起收敛。已删除的 DSH 人格前导、源码个人白名单和状态-only API 可保留。未接入真实 QQ、LLM 或平台写入。历史浏览器证据仅为真实浏览器使用合成后端，真实 Desktop 明确未启动。本轮未独立复跑浏览器，不把聚合的 DESKTOP_WEB_VERIFIED 当成两端现场验收。

## 5. 历史 Backlog

| 事项 | 本轮裁决 |
|---|---|
| P2-01 单测收集真实安装预检 | 已解决。package.json:15-19 与 scripts/run-unit-tests.mjs 分层，独立 test:unit 214/214。Manifest 的历史条目可在下次授权更新。 |
| P2-02 Bridge 共享回执/回滚 | 保留。未见三项专用测试回归，目前一般门禁测试与 Token 状态接口改动不能补足该项。 |
| P3-01 退役 ID 重复 | 当前 src/core/modules.js:28,90,646 共用一处运行集合，config.js:228-243 仍有按旧配置结构清字段。精确 ID 拒绝与旧键清洗的证据分开，无需另列运行问题。 |
| 既有 P2-03 / P2-04 | 保留已修复判定。modules.js:645-646 拒绝创建退役 ID；companion.js:309-325 在定时搭话的提前返回前处理追问。 |
| SnowLuma 密码漂移 | 仍在历史 Backlog。src/snowluma/manager.js:340,438-476 密码与接入流程未由状态-only API 修复，未检查真实密码。 |
| Bilibili 被动刷新结构 | 未见本轮修复，src/modules/bili/index.js:107-108 仍有两种响应层级，线上旧现场未重验。凭据尾片段问题单独关闭。 |
| agency:read | 仍在。Core src/api.js:251-315 要求该能力，src/policy.js:242 有兼容分支，本轮未新授予 qq-plugin 权限。现役权限沿用 Manifest 历史记录。 |
| 凭据轮换、QZone 暂时只读不可用 | 维持历史处置，未轮换、未重验外部业务。 |

## 6. 独立测试与限制

- Core canonical 执行 node --no-warnings tests/run-all.mjs，298 通过，失败、跳过、加载错误、泄漏均为 0，含配置权威 9 项。
- Plugin canonical 执行 npm run test:unit，214 通过，0 失败、0 跳过，含配置权威 5 项。
- 批准安装只读和合成预检，node --test --test-reporter=tap test/test-external-runtime-preflight.mjs，21 通过。初次尝试的 test:preflight 别名不存在，实际 npm 名称为 test:external-preflight。
- 本机实装 DSH 模块和合成模型适配器，node --test --test-reporter=tap test/test-compaction-e2e-dsh.mjs，12 通过。采用隔离会话，未调用真实 LLM 或 QQ。
- 定向合成检查确认待迁移字段被剥离、空映射保留旧项、partial snapshot 接受。其余标注为静态核对。
- 现有恢复副本重验 Git 树、状态和 fsck；历史验证记载恢复副本定向 9+5，本轮没有在副本复跑。浏览器证据来自备份内 evidence/VERIFICATION-SUMMARY.json 与原报告，未作单独现场复跑。

## 7. 交付

仅新增本报告。Runtime、allocation、risk、scheduler、DB、ledger、confirmation 行为变化均为 No。未修改源码、配置、Git 引用、生产状态或 Manifest。测试及限制见第 6 节。后续风险见 C01–C11，优先解决 C01–C04 并复核配置写入、重启和跨端显示。Safe for focused audit: Yes，候选裁决仍为 HOLD。

INDEPENDENT_REVIEW_COMPLETE  
NO_SOURCE_CHANGES  
NO_PRODUCTION_CHANGES  
GIT_WORKTREES_CLEAN
