# PRE-V2-CONFIG-AUTHORITY-FIX-REVIEW-003 独立复审

日期 2026-11-29（Asia/Shanghai）。

**总裁决 HOLD。** C01-A 的旧快照启动阻断已关闭。C10-A 已修复受测冷启动形态下的孤儿配置回传，但运行中的公开字段集合并非只来自有效静态声明，且名单不随扩展移除、停用和声明失效收敛。该直接路径仍可能把历史设置送入普通管理响应。未访问生产迁移快照、用户配置或凭据，未确认现役泄露。

## 1. Git 基线与范围

| 仓库 | 分支 | HEAD | Tree | 直接父提交 |
|---|---|---|---|---|
| QQ Plugin | dev | 3029c3263823ca13b50ecf1c284359949dd2eaee | 8b50b7d5b32b6e91f0d30c15f0832d2a3d45efa6 | d96cb52ecbc37f322447d44cc517e378391d47ba |
| Memory Core | dev | 75a0dc3a0cf9cdf431f2c20fdec32f5b71ef8dd4 | 2deee000e2813cdfea981faba6e8364215614bb1 | ea7fdaf781e43fc3c2e559e8c45cf50afa6daee9 |

两仓基线匹配，起始工作树干净。Plugin 区间仅 4 文件、229 行新增、25 行删除。Core 与上轮相同。已对齐根 AGENTS.md 和上一轮复审。没有创建 Worktree、第二套源码工作区或新 Git 引用。复审范围仅为 C01-A、C10-A 及直接回归，任务书列出的 Backlog 未重新裁决。

## 2. 裁决矩阵

| 项目 | 裁决 | 说明 |
|---|---|---|
| C01-A 旧迁移快照兼容 | PASS | 历史摘要和真实字段次序核对，旧源升级后可复读，新格式与坏摘要均有证据。 |
| C10-A 扩展配置默认隐藏 | PARTIAL | 常规冷启动隐藏已通过，运行注册、名单失效和声明验证仍有直接缺口。 |
| 安全模式代码执行隔离 | PASS | 冷启动停止用户扩展导入，静态扫描不执行用户入口；隔离标记验证通过。 |
| Secret 公开边界 | FAIL | 公开集合允许来自运行时定义和过期声明的字段，使用方可能得到原值。此为静态数据流结论。 |
| FIX-003 回归情况 | FAIL | 全量测试通过，严格默认隐藏合同尚未成立，且公共 helper 默认回传未登记扩展值。 |
| Git 工作树 | CLEAN | 两 canonical 仓库前后 git status --porcelain 皆为空。 |

## 3. C01-A 独立验证

- **历史来源。** FIX-002（d96cb52）的 src/host.js:168-189 已使用按键排序的 Canonical JSON。触发上一轮故障的原始格式来自其直接父提交 62415eb，src/host.js:168,181,192 使用 SHA256(JSON.stringify(policy))。同提交 src/core/config-authority.js:1-5,51-71 按 CORE_POLICY_KEYS 和旧配置形状提取数据。FIX-003 src/host.js:167-200 的兼容算法与该历史源码一致。
- **实际运行。** 既有定向测试 test/test-config-authority.mjs:765-847 经真实候选 apply 和合成 Core 检查旧摘要升级、迁移、删除快照以及坏摘要被拒绝。该测试手工设置非排序顶层顺序，未模拟历史提取器的实际顺序。本轮补用 Git 读出的旧摘要表达式、现有提取函数及候选 Host 的加载函数片段，在独立临时合成数据中运行。实际提取顺序有 ownerName、ownerLevel、group。该旧快照被升级，policy、schemaVersion、sourceVersion、状态、createdAt 保持；updatedAt 按实现更新为升级时间。另一个实际提取顺序恰好使两种摘要相等，直接读取且无需重写。第二次调用加载函数读取升级后的 Canonical 快照，字节不变。补充实验核实加载路径，未另起完整生产进程。
- **写入与失败边界。** src/host.js:170-196 在验证原始摘要后用原对象展开，只替换 sha256 与 updatedAt。src/core/store.js:51-68 先写同目录独占临时文件再 rename，写入或替换失败抛出并清临时文件，替换前原文件保留。已替换但读回失败时初始化抛错，未进入迁移清除。未做磁盘异常或断电注入，不能据此宣称断电耐久性。旧、新格式仍同为 schemaVersion 1，按摘要计算结果区分，无单独算法字段；当摘要相同，两种解释等价。错误摘要在两种算法都不匹配时仍 Fail-Closed。迁移完成清理状态语义按任务书留在 Backlog。

## 4. C10-A 通过范围

- test/test-config-authority.mjs:849-925 使用合成模块与凭据。有效声明的公开标量保留，声明的密码只有已设置状态；同 ID 未声明的字段、空声明、JSON 损坏声明、孤儿配置均隐藏。/state 和 /config/authority 的 JSON 中没有测试凭据，已登记值进入 redact，合成日志通过。
- src/host.js:1046-1064,1086,1136-1142 的普通状态、权威元数据及复用 overview 的保存/刷新接口使用同一裁剪结果。内置凭据仍经 src/core/config.js:433,462-477,573-579 的路径表脱敏。
- src/core/modules.js:85-133,753-756 的同步 Secret 发现只读固定文件名，没调用 importUser。读取和 JSON 解析异常走拒绝，未单独注入 ACL 读失败。目录来自 scanUser，未从 manifest 接受自定义路径。既有 Task 的 Windows 链接对抗不在本轮要求。
- src/core/modules.js:213,462-513 的 boot、wanted、sync 在安全模式及禁用状态不会选择用户入口，加载内置代码的 loadLib 也不扫用户模块。隔离测试通过顶层标记核对零执行。延续上一版测试的目录断言用了 .snapshot，实际目录常量为 .aurabot-cache（modules.js:61）；因此“无缓存副作用”的判定来自静态调用链和顶层标记，未把目录断言当成实际缓存目录证据。

## 5. C10-A 仍开放的发现

| 编号 | 优先级 | 代码位置、因果与实际影响 | 验证边界及最小修复 |
|---|---|---|---|
| C10-A1 | P1 | src/core/modules.js:350-361,433-441,483-523 的运行加载仍调用 registerModuleSecrets。src/core/config.js:438-460 让运行定义的 settings/defaults 扩充和累加公开名单。名单只在 registerAllSecrets 清空（modules.js:753-756，Host :584、963 调用），模块停止、移除和常规重扫未撤销。这样冷启动后的正常热加载可向 /state 和 /config/authority 加入没有有效静态声明的历史字段，移除扩展也不能立即撤回原有公开授权。 | 静态对账，未执行扩展或生产数据流来验证泄露。只由已验证的静态声明构建公开集合，运行元数据用于注册敏感值和模块自身设置；在生命周期变化时原子重建该集合。 |
| C10-A2 | P1 | src/core/modules.js:102-127 接受有 key 但缺少敏感性分类的 settings，以及 defaults 的所有键作为公开授权。src/core/config.js:559-579 仅剪裁第一层键，允许的对象值整体复制。历史凭据如果落在未分类字段或者公开对象的未声明子字段，可绕过要求的明确声明。 | 静态数据流结论，既有测试只覆盖有效标量和全空/坏 JSON。验证声明结构，公开值限于明确批准的字段和值形状，存在歧义时隐藏。 |
| C10-A3 | P2 | src/core/config.js:559 的 publicConfig 默认 declaredExtOnly=false。现存 Host 调用显式启用，现场搜索未见其他内置管理响应漏传该选项，但 helper 本身仍不默认隐藏，且与上一版对已知无声明模块的默认行为不同。 | 静态调用点核对。使公开投影默认收紧，内部需要原始配置的场景保持独立调用路径。 |

日志脱敏依赖登记的实际 Secret 值（src/core/config.js:473-478、src/core/redact.js:19-30）。已登记值有合成测试，隐藏未分类字段不等于为其值建立日志注册。上述发现未证实现役日志已经泄露，不作生产扩展操作。

## 6. 测试与交付

| 类型 | 独立结果 |
|---|---|
| node --test --test-reporter=tap test/test-config-authority.mjs | 13/13，0 失败、0 跳过 |
| npm run test:unit | 222/222，0 失败、0 跳过 |
| node --check | 4 个改动文件通过 |
| git diff d96cb52..HEAD --check | 通过 |
| 合成旧源补充验证 | 历史算法和提取顺序、摘要升级、元数据范围、再读取不重写，见第 3 节 |
| 未执行 | 生产预检、DSH 全量、数据库恢复、真实管理界面、生产快照或凭据读取。按任务范围保留。 |

建议补齐 C10-A 的静态声明与生命周期授权缺口，再做 focused audit。C01-A 无需重开历史摘要阻断。待项目负责人确认后才进入正式封存，本轮未开展封存。

仅新增本报告。Runtime、allocation、risk、scheduler、DB / ledger / confirmation 行为变化均为 **No**。已知验证限制包括未注入原子写失败或断电，以及 C10-A1/A2 为静态证据。Follow-up risks 为运行时公共授权偏离静态声明及其对设置与凭据投影的影响。**Safe for focused audit: Yes**，候选准入仍为 HOLD。

INDEPENDENT_REVIEW_COMPLETE  
NO_SOURCE_CHANGES  
NO_PRODUCTION_CHANGES  
GIT_WORKTREES_CLEAN
