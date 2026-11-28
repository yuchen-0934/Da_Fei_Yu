# PRE-V2-CONFIG-AUTHORITY-FIX-REVIEW-004 独立复审

日期 2026-11-29（Asia/Shanghai）。

**裁决 HOLD。C10-A 部分关闭，Secret 公开边界尚未通过。** 两层授权关闭了运行定义追加公开字段的旧路径，安全模式冷启动和停止、删除后的常规投影已验证。仍有直接管理响应绕过 Secret 值遮蔽。结论来自静态调用链，未读取真实配置、凭据或用户扩展。

## 1. 固定基线

| 仓库 | 分支 | HEAD | Tree | 直接父提交 |
|---|---|---|---|---|
| QQ Plugin | dev | 0728b48a74bc7378afeea63d6a44c3ae2726aedd | c1e8ea7f2d0013d354b111a7fb3edcb74f3b2957 | 3029c3263823ca13b50ecf1c284359949dd2eaee |
| Memory Core | dev | 75a0dc3a0cf9cdf431f2c20fdec32f5b71ef8dd4 | 2deee000e2813cdfea981faba6e8364215614bb1 | ea7fdaf781e43fc3c2e559e8c45cf50afa6daee9 |

两仓基线匹配，两端工作树起始干净。Plugin 差异限 config.js、modules.js 和配置权威测试 3 文件，325 行新增、99 行删除。已核对 AGENTS.md、FIX-004 交付报告和 FIX-003 独立复审。未创建任何新源码工作区、Git 引用或 Bundle。

## 2. 已通过的链路

- **公开字段授权。** Plugin src/core/config.js:434-499 的静态集合与激活集合交集约束根字段。普通运行定义和 registerSecretField 不再扩充两层公开集合。src/core/modules.js:367-391 的用户模块启动只使用磁盘声明设授权，持久化默认值也受其键集合约束。
- **常规撤销。** src/core/modules.js:429-439,519-558,568-583 的停止、重载、重扫和卸载有撤销入口。定向测试 test/test-config-authority.mjs:925-978 证实合成模块停止后 /state 和 /config/authority 同时隐藏，重载正常恢复，目录删除并重扫后不再公开。
- **安全模式。** src/core/modules.js:496-521,811-825 的启动选择和 Secret 静态登记不会在冷启动安全模式导入用户模块。合成测试的入口标记与实际 .aurabot-cache 目录断言均通过。已登记的合成 Secret 日志遮蔽通过。
- **标准配置出口。** src/host.js:1050-1064、src/core/config.js:636-655 对配置值和权威元数据主动启用裁剪。现有测试覆盖已声明密码的 Set 状态、未授权字段、孤儿记录、空/坏 JSON 和无效 ID。一般的非敏感标量读取仍工作。

## 3. 剩余发现

| 编号 | 优先级 | 证据及实际影响 | 最小修复和验证边界 |
|---|---|---|---|
| C10-A4 | P1 | src/core/modules.js:703-713 的 status() 仅用 eff.fields 筛选模块定义的 defaults 和 settings，未根据 eff.secrets 对这些返回值做遮蔽。src/host.js:1079 附近的 overview 和 :1407 的 /modules 均返回 mods.status()；client/client.js:2172-2173 实际消费 defaults。有效 Manifest 已分类为密码的字段若同时存在于扩展默认值，配置投影可以正确给 Set，而模块列表仍返回原默认值。同一管理响应内存在两套输出边界。 | 静态可确认调用链，未构造泄露测试或读取真实数据。Secret 字段的 defaults 不应进入管理响应，settings 应只投影经校验的展示元数据。让 /modules 与 overview 的模块元数据一同接受统一秘密分类。 |
| C10-A5 | P1 | src/core/modules.js:111-129 仍接受未分类或任意非空类型的 settings，并把 defaults 键直接纳入公开字段。src/core/config.js:636-655 以一级键裁剪，允许的对象值原样保留。有效设置中仅根字段被声明时，未声明的子字段仍被序列化；无明确公开分类的历史字段也可进入投影。FIX-003 的声明验证和对象粒度缺口尚未关闭。 | 静态数据流，当前测试验证非敏感标量、密码标量和错误声明，未覆盖此类输出形状。只允许明确分类的公开标量，或按显式子字段 Schema 投影。默认值和写入授权可以独立于公开授权。 |
| C10-A6 | P2 | src/core/modules.js:522-547 先更新全部静态声明，再逐个异步重载模块；src/core/config.js:488-496 的 Secret 集合取两代分类交集。两代都允许的字段在分类变动期间可能失去遮蔽，因为激活记录仍属于前一代。 | 静态时序，未注入并发运行。声明版本变化先撤销旧激活，再以同版本提交新授权；过渡期保守隐藏或保持更严格的分类。 |
| C10-A3 | P2 | src/core/config.js:636 的 publicConfig 默认仍关闭两层裁剪。现有 Host 的常规配置调用都显式打开，此处未发现额外管理调用点。 | 延续既有 helper 合同风险，建议公开 helper 默认使用严格投影。 |

没有证据证明生产 Secret 已泄露。上述 P1 来自当前正常管理响应的直达数据路径，无需依赖恶意模块或文件系统对抗场景。未将独立的历史 Backlog 重新纳入本次裁决。

## 4. 测试与证据边界

| 独立核验 | 结果 |
|---|---|
| node --test --test-reporter=tap test/test-config-authority.mjs | 13/13，0 失败、0 跳过 |
| npm run test:unit | 222/222，0 失败、0 跳过 |
| node --check | 3 个改动文件均通过 |
| git diff HEAD^ HEAD --check | 通过 |
| Core、外部预检、真实部署 | Core 无改动未复跑。外部预检 21/21 来自交付报告，本轮未重跑。未开真实管理页或生产链路。 |

既有断言覆盖一般撤销及 /state、/config/authority 的基础配置对象。未对 Secret 分类后的模块默认值、未声明子字段和热重载分类过渡作独立动态验证。C01-A 未重开，Host 快照代码与 FIX-003 相同。

## 5. 交付和准入

C10-A 为 PARTIAL，安全模式代码执行隔离为 PASS，Secret 公开边界为 FAIL。优先把模块元数据也纳入秘密遮蔽，并关闭未分类字段和复合值的默认公开，再做 focused audit。候选维持 HOLD，未进入正式封存或部署。

仅新增本报告。Runtime、allocation、risk、scheduler、DB / ledger / confirmation 行为变化均为 **No**。无源码、测试、配置、凭据、Git 引用或生产变更。Known deviations 和 follow-up risks 见第 3、4 节。**Safe for focused audit: Yes。**

INDEPENDENT_REVIEW_COMPLETE  
NO_SOURCE_CHANGES  
NO_PRODUCTION_CHANGES  
GIT_WORKTREES_CLEAN
