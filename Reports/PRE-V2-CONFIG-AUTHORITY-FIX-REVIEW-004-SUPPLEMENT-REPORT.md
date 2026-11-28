# FIX-004 C10-A 补充独立复审

日期 2026-11-29（Asia/Shanghai）。

**裁决 PASS_WITH_BACKLOG。** C10-A4、C10-A5、C10-A6 已通过本轮集中复审。前次两项 P1 已关闭，未发现新增 P0/P1。配置权威候选可提交负责人确认封存；本次没有实施封存或生产部署。

## 1. Git 与范围

| 仓库 | 分支 | HEAD | Tree | 直接父提交 |
|---|---|---|---|---|
| QQ Plugin | dev | 0ea4b6f7869ae77fba26dae2a11d272fdebef906 | 08a1833e3e913df381dc6301d878f1a568934282 | 0728b48a74bc7378afeea63d6a44c3ae2726aedd |
| Memory Core | dev | 75a0dc3a0cf9cdf431f2c20fdec32f5b71ef8dd4 | 2deee000e2813cdfea981faba6e8364215614bb1 | ea7fdaf781e43fc3c2e559e8c45cf50afa6daee9 |

基线与任务一致，Core 无变更。Plugin 差异为 3 文件、147 行新增、41 行删除。已对齐 AGENTS.md、前次独立复审和更新后的 FIX-004 报告。未扩大至既有历史 Backlog。

## 2. 三项复审

| 项目 | 裁决 | 证据 |
|---|---|---|
| C10-A4 模块元数据 | PASS | Plugin src/core/modules.js:712-750 的 status() 排除 Secret 和复合默认值，强制 Secret 控件类型为 password，过滤 hint、placeholder 和附加属性。src/host.js:1079,1407 的状态和模块列表仍共用这一投影。test/test-config-authority.mjs:936-957 用合成数据同时断言两个出口的模块元数据。前次指出的已分类默认值直返路径已关闭。 |
| C10-A5 显式分类与标量 | PASS | src/core/modules.js:97-145 按类型白名单验证静态 settings，defaults 不再授权，显式 secrets 优先。src/core/config.js:450-474,657-682 将普通公开值限制为标量，对 Secret 只显示状态和空占位。test/test-config-authority.mjs:947-970 覆盖未分类默认值拒绝、复合值拒绝、孤儿配置与两个配置展示出口。 |
| C10-A6 声明过渡 | PASS | src/core/config.js:450-488,508-521 在字段集合或敏感分类变化时先撤销旧激活、生成新声明版本，只允许相同版本投影。src/core/modules.js:528-568,846-866 的静态扫描不复用旧激活。test/test-config-authority.mjs:971 起验证公开改为密码时重载前隐藏，重载后仅返回密码状态。隔离测试没有验证真实进程中磁盘扫描之前的观察窗口。 |

原有运行时定义扩大公开授权的路径仍关闭。停止、删除与重扫后隐藏、安全模式冷启动、静态发现不执行扩展入口及已登记合成值的日志脱敏由定向套件保留。C01-A 的代码未变，本次不重开。未读生产凭据、配置或日志正文。

## 3. 非阻断 Backlog

- **P2，同安全分类下的控件类型。** src/core/config.js:464-470 的 sameDecl 仅比较公开键和 Secret 键集合。公开类型在白名单内变化且键不变时，保留旧 types，src/core/modules.js:720 的模块面板可继续显示旧控件。静态复核，未在浏览器重验。建议将类型纳入声明比较。当前公开标量范围和 Secret 优先规则保持有效。
- **P2，公开 helper 默认参数。** src/core/config.js:657 的 publicConfig 默认仍不启用扩展裁剪。Host 两个内置调用都显式启用，见 src/host.js:1058-1064。延续既有 helper 合同风险，未发现新增的未裁剪内置响应。建议日后让公开 helper 默认走严格投影。
- **P2，热扫描日志覆盖。** src/core/modules.js:528-568 的模块扫描更新静态分类，日志已知值登记仍由 src/host.js:223-224,247,585,849,964 的启动、保存和权威快照更新触发。合成测试覆盖已登记值，尚未独立覆盖热加载的新敏感分类在下一次登记前的日志。未见现役日志泄露证据。后续可在正常重载的合成用例一起验证登记顺序。

## 4. 独立测试与交付

- node --test --test-reporter=tap test/test-config-authority.mjs：13/13，0 失败、0 跳过。
- npm run test:unit：222/222，0 失败、0 跳过。
- npm run test:external-preflight：21/21，0 失败、0 跳过。真实安装仅只读，其他分支使用合成夹具。
- 3 个修改文件的 node --check 和 git diff HEAD^ HEAD --check 均通过。
- Core 未改，未重跑全量 Core 或 DSH 集成。未打开真实管理页、执行真实扩展业务或部署。复审依据为当前 Git 源码、隔离套件与调用链。

仅新增此补充报告。行为变更为无。Runtime、allocation、risk、scheduler、DB / ledger / confirmation 均为 **No**。已知验证限制和后续关注点见第 3、4 节。**Safe for focused audit: Yes。** 负责人确认前，保持现有 Git 引用、发布资产和运行环境。

INDEPENDENT_REVIEW_COMPLETE  
NO_SOURCE_CHANGES  
NO_PRODUCTION_CHANGES  
GIT_WORKTREES_CLEAN
