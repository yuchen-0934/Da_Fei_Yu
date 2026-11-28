# PRE-V2-CONFIG-AUTHORITY-FIX-REVIEW-001 独立复审

日期 2026-11-29（Asia/Shanghai）。

**裁决 HOLD。** 不建议确立正式候选基线或进入生产部署。配置权威主流程仍有确定回归：正常在线时，QQ 配置命令、联系人白名单和人格切换到达 Host 后因缺失 revision 被拒绝；迁移路径还可能在未核对本次提交状态时清除本地迁移源。未发现已确认的 P0 或现役泄漏。本报告的静态结果与合成复跑分列。

## 1. Git 固定基线

| 仓库 | 分支 | HEAD | Tree | 直接父提交 |
|---|---|---|---|---|
| Memory Core | dev | 75a0dc3a0cf9cdf431f2c20fdec32f5b71ef8dd4 | 2deee000e2813cdfea981faba6e8364215614bb1 | ea7fdaf781e43fc3c2e559e8c45cf50afa6daee9 |
| QQ Plugin | dev | 62415ebb84cce702b4698c57585fbe7c2f02a45d | e7524d0fd0ce5fdf6cb61686a467435b4ae6149e | 3ba3d6d0ba6f6c8b65d5b36e434b1725f3ddc3d9 |

现场 HEAD、Tree、直接父提交与任务一致。两仓起始 git status --porcelain 空。Core 范围为 2 文件，Plugin 范围为 9 文件。两仓 git diff HEAD^ HEAD --check 及 11 个修改文件的 node --check 通过。已读取根 AGENTS.md、集中修复报告和前次复审上下文，未发现当前两仓内另有适用的同名项目状态/架构任务文档。本轮未创建任何正式引用或交付 Bundle。

## 2. C01–C11 独立复审矩阵

路径为相应 canonical 仓库内路径。静态确定表示可从正常调用直接推出，未发送真实 QQ 或触碰生产。

| 编号 | 裁决 / 优先级 | 现场证据、影响及最小修复 |
|---|---|---|
| C01 | PARTIAL / P1 | Plugin src/host.js:167-198,919-924,1109-1123。已用合成 Host 测试验证普通技术保存后快照存在、重启后可迁移。Core POST 失败或 GET 失败会在删除前退出，Plugin 写盘抛错也位于删除之前。剩余缺口是 migrate 跳过读回内容验证；只要 GET 可用，便继续清理本地迁移源。POST 成功后 GET 来自不同 revision 的正常并发窗口即可出现该差异，未注入实际故障。读取旧快照只验证 schemaVersion、policy 类型和内容哈希，sourceVersion 与状态枚举未校验，且有旧 config 时先覆盖已有快照。应先验证已有来源及其状态，把 GET 与本次 POST 返回的 revision / policy / touched 关联；需要继续对账时保留来源。 |
| C02 | PASS | Core src/config-policy.js:273,313-348,448-493；tests/test-config-authority.mjs:195-247。映射根整表替换，删除单项、空表、重启、后续迁移不复活均覆盖，普通对象仍递归补丁。Plugin src/core/config-authority.js:110-129 与 client/client.js:2731-2745 对三个映射根使用相同语义。 |
| C03 | FAIL / P1 | Plugin src/chat/commands.js:124-134,216-230、src/modules/contacts/index.js:148-153、src/host.js:465,569-571,897-905,1241-1247。群策略、模型命令、联系人/qq_whitelist 与人格切换走 Core wrapper，但所有这些调用遗漏 expectedRevision。merge 分支无条件在 POST 之前返回 422，即使 Core 在线。曾经本地写入不再发生，业务动作也无法完成。test/test-config-authority.mjs:417-422 注入返回 null 的假入口，仅验证失败。应为受信任内部命令从同一次策略读取派生版本与补丁，并加入在线成功、冲突、回写验证。面板草稿仍需显式携带来源版本。 |
| C04 | PARTIAL / P2 | Plugin client/client.js:2677-2718,2731-2765 不再整份直传，保留 draftRevision，Host 1062-1075 拒绝缺版本。路由合成测试通过 422/409。前端 diff 基线却是随轮询更新的 st.config，草稿保持旧值时，别的会话改过但本用户没改的字段会进入补丁。旧 revision 会阻止 Core 覆盖，但产生额外冲突；Plugin 技术字段没有 Core revision 保护。src/host.js:919-924 对正常 merge 检查结果叶子，却未绑定返回 revision，规范化后的等价值也可能与原始补丁不同。保留不可变草稿基底，显式跟踪编辑字段和版本，把读回与 POST 成果关联。 |
| C05 | PASS | Core src/config-policy.js:135-163 和既有 Plugin src/chat/group-policy.js:41-46。稀疏单群对象不再填系统默认值，代码按全局后叠加；Core 定向套件覆盖单叶、重启和清空。已被前版物化为完整对象的历史覆盖缺少原始所有权信息，本轮未读取生产数据。 |
| C06 | PARTIAL / P2 | Plugin src/core/config-authority.js:77-104 检查 15 个域和 memory 部分叶子。以真实 Core 默认策略为模板的合成检查证实删掉 memory.search 仍被接受，memory.autoMem 同样未在必需列表。Host src/host.js:849-891 会拒绝地址不同的缓存，但是成功请求用当前 cfg 地址给缓存打标，实际客户端由 src/modules/memory/index.js:14-30,69-76 在 setup 绑定。若地址修改后未重载，旧连接结果可被标成新地址。缓存 identityId 记录未用来比较身份。统一连接生效边界，按实际客户端端点及已验证身份绑定快照。 |
| C07 | PASS（正常链路） | Core src/config-policy.js:275-311,344-350,390-429,478-499。严格检查已存在的 touched，revision 覆盖三个维度，空操作不重写；失败清理临时文件。定向套件覆盖非法路径、仅 touched 改变、幂等时间戳。兼容早期策略缺 touched 不等同于损坏。未复验进程硬中止和 rename 后读回失败，现行失败处理中可能需重启读取已落盘结果。 |
| C08 | PARTIAL / P2 | Core src/config-policy.js:375-388,431-445 表达 policy、effectivePolicy、envOverrides，合成测试通过环境变量只改有效值。Plugin src/core/config-authority.js:164-185 以 cfg 作为 runtimeValue，memory 客户端实际仍绑定模块启动参数；同组同时标 reload/restart，client/client.js:616 优先显示 restart。采用字段粒度并由运行实例报告实际连接，区分热应用、重载和重启。 |
| C09 | PARTIAL / P2 | Plugin src/host.js:1052-1107、client/client.js:2705-2718,2750-2763。/config/refresh 强制发 GET 已由计数测试证实；草稿在失败时保留。POST 超时或响应丢失时，在强制 GET 后仍可返回“未保存任何设置”，即使 Core 先提交。Core 成功后 Plugin 保存前抛错则走单独阶段。将网络不确定标记为未知或按同次提交精确对账；保留失败结果供用户查看。真实冲突刷新后重编辑路径仍待浏览器验证。 |
| C10 | PARTIAL / P1 | Plugin src/core/modules.js:176,380-394,429-442,716-724 和 src/host.js:528-533,572,928-930。内置 Secret 注册与输出脱敏改善；但读取扩展 Secret 元数据直接 importUser。安全模式的 boot 会跳过用户模块，而无条件的 registerAllSecrets 仍导入其入口，执行顶层逻辑并产生模块快照写入。已停用也如此。配置路由注册不等待异步扫描完成，既有合成测试在手工登记后才取投影，未覆盖启动窗口和模块不可加载时的响应。静态确认安全模式执行边界回归；未尝试触发泄露或打开真实凭据。应使用无需执行扩展的元数据，未完成声明时避免公开未确认的扩展配置。 |
| C11 | PASS | Plugin src/core/config.js:498-525 与 test/test-config-authority.mjs:312-334。首次隔离、第二和第三次拒绝默认配置、人工恢复后正常读取均通过合成文件用例。损坏原件作为现场存在，恢复没有主动清理。 |

## 3. 跨仓契约与额外回归

- **字段合同。** 用两仓导出的默认策略和字段清单只读比对，15 个主域和 6 个 memory 业务叶一致。三个映射根在 Core、Plugin 读回和 UI 相符。Core 执行严格类型、范围和枚举，Plugin 消费者及 UI 仍保留自己的归一化与读回比较，不能推定边界和默认值逐值完全等价。C06 的嵌套快照字段校验已证实遗漏。
- **身份与写入口。** Core 是 ownerQQ 的持久权威。Plugin 技术 setter 按业务投影和 owner 比较拒绝直接传入变更，磁盘剥离规则保留。当前核心失败来自遗漏 revision，不是旧本地双写仍兼容。Plugin 技术配置在已有 Core 快照的正常路径上可保存，技术参数变更需核对模块生效窗口。Core GET/POST 权限及 external 拒绝的 API 文件未在本轮修改，原合成用例仍通过。
- **部分提交。** C01、C04 与 C09 的共同根因为跨进程更新、读回和清理未始终共享同一结果身份。优先修确切 revision 传递及返回，不引入新事务框架。C06/C08 共用“界面配置值和实际运行实例”边界。没有重演生产回滚，因此配对状态未知。
- **额外 P2，快捷安全模式误报。** Plugin client/client.js:2128 的独立开关 POST 后不判断 r.ok 就提示成功，Host src/host.js:1057-1060 明确可拒绝技术保存。静态可复现；最小修复为以响应成功及读回为准，失败保留现值。与 C09 同属前端错误状态使用不完整。
- **历史 Backlog。** 单测与预检分离仍有效。Bridge 共享投递/回滚覆盖、SnowLuma 密码漂移、Bilibili 被动刷新响应、agency:read 及 QZone 历史项不在改动链路，没有新证据重列为候选问题。退役 ID 与独立追问既有修复未见逆转；安全模式额外导入问题另见 C10。

## 4. UI 与测试边界

候选隔离设施提供模拟宿主和 Core HTTP，未发现可直接复用的真实 Desktop/Web 启动脚手架。本轮未启动真实 Desktop 或打开候选浏览器界面。配置权威页三值、单字段草稿编辑、并发冲突后的交互、离线刷新和草稿恢复的**现场 UI 均 UNKNOWN**。Host 层的读写、缺 revision、冲突、强制读回及 UI-only 代理认证由测试核对。不能用这些结果替代现场 UI。

- Core：node --no-warnings tests/run-all.mjs，302 PASS，失败、跳过、加载错误、泄漏均为 0。
- Plugin：npm run test:unit，首轮 216 PASS / 1 FAIL，失败为 test/test-repair-diary.mjs 的 P2-DIARY-01。随后单独复跑该文件 2/2，再次完整执行 npm run test:unit 为 217/217、0 失败、0 跳过。该用例用实际 Date 生成过期槽，边界时刻可能产生重复槽，候选没有修改该文件或 qzone.js。单独复跑通过不足以确定首轮根因。
- 外部运行预检：npm run test:external-preflight，21/21。安装检查只读，其余使用合成数据。
- DSH：node --test --test-reporter=tap test/test-compaction-e2e-dsh.mjs，12/12。实装 DSH 模块、隔离会话及合成模型，未连接真实 QQ 或 LLM。
- 定向额外验证：15 域和 memory 键对账，以及合成快照缺 memory.search 被接受。未读取 Secret、私密记忆或进行外部写入。

## 5. 准入和交付

优先关闭 C03 的在线业务配置写入、C01 的迁移结果确认和 C10 的安全模式导入回归，再复验 C04/C09 的草稿、部分提交与现场 UI。正式 Tag、Bundle、独立恢复、Authority Manifest 和生产验收留给后续授权。本轮没有实施修复。

仅新增本报告。Runtime、allocation、risk、scheduler、DB / ledger / confirmation 行为变化均为 **No**。复审限制为真实 UI、强制中断、实际缓存切换及生产端未实跑，详见矩阵。后续风险为在线设置不可写、迁移收尾证据不足和关闭扩展时仍执行入口。Safe for focused audit: Yes，候选发布裁决 HOLD。

INDEPENDENT_REVIEW_COMPLETE  
NO_SOURCE_CHANGES  
NO_PRODUCTION_CHANGES  
GIT_WORKTREES_CLEAN
