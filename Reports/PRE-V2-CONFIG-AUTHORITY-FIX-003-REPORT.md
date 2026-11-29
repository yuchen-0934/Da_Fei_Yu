# PRE-V2-CONFIG-AUTHORITY-FIX-003 交付证据补录报告（非原始报告）

**补录日期：** 2026-11-29（Asia/Shanghai）
**补录任务：** PRE-V2-CONFIG-AUTHORITY-SEAL-001
**状态：** `RECONSTRUCTED_AT_SEAL` / `ORIGINAL_REPORT_MISSING` / `GIT_AND_REVIEW_EVIDENCE_ONLY`

> 原始 `PRE-V2-CONFIG-AUTHORITY-FIX-003-REPORT.md` 未在 `D:/DaFeiYu/Reports`、Monorepo、Backups 或可检索历史会话中找到。本文件经项目负责人授权，在正式封存前基于不可变 Git 提交与既有独立复审证据补录，不冒充原始交付报告，也不改写历史裁决。

## 1. 不可变 Git 证据

| 项目 | 证据 |
|---|---|
| 仓库 | `D:/DaFeiYu/Source-Code/Aurabot-Core/canonical/dsh-aurabot-qq` |
| 分支 | `dev` |
| FIX-003 提交 | `3029c3263823ca13b50ecf1c284359949dd2eaee` |
| 提交主题 | `fix(config): support legacy migration digest and default-deny ext projection` |
| 直接父提交 | `d96cb52ecbc37f322447d44cc517e378391d47ba` |
| Tree | `8b50b7d5b32b6e91f0d30c15f0832d2a3d45efa6` |
| 变更文件 | `src/core/config.js`、`src/core/modules.js`、`src/host.js`、`test/test-config-authority.mjs` |
| 变更规模 | 4 个文件，229 行新增，25 行删除 |
| Memory Core | `75a0dc3a0cf9cdf431f2c20fdec32f5b71ef8dd4`，Tree `2deee000e2813cdfea981faba6e8364215614bb1`，本项未修改 |

上述提交和 Tree 来自 canonical 仓库现场 Git 对象；本补录没有修改源码或创建新的组件提交。

## 2. 修复范围

依据提交主题、变更文件及 `PRE-V2-CONFIG-AUTHORITY-FIX-REVIEW-003-REPORT.md`，FIX-003 的范围为：

- **C01-A：旧迁移快照摘要兼容。** 兼容 FIX-002 父版本使用原始 `JSON.stringify(policy)` 计算 SHA256 的历史格式，同时保留新格式 Canonical JSON 校验；旧源可升级后复读，错误摘要仍 Fail-Closed。
- **C10-A：扩展配置默认隐藏。** 在受测冷启动形态下，未声明、空声明、损坏声明和孤儿扩展配置不进入公开投影；安全模式静态扫描不执行用户扩展入口。

本报告不把 FIX-003 当时的范围扩大为后续 FIX-004 的两层授权、生命周期撤销或 Secret 元数据收敛。

## 3. 当时独立复审结论

`PRE-V2-CONFIG-AUTHORITY-FIX-REVIEW-003-REPORT.md` 对 FIX-003 提交的**总裁决为 HOLD**，本补录保留该结论：

| 项目 | 当时裁决 |
|---|---|
| C01-A 旧迁移快照兼容 | PASS |
| C10-A 扩展配置默认隐藏 | PARTIAL |
| 安全模式代码执行隔离 | PASS |
| Secret 公开边界 | FAIL |
| FIX-003 回归情况 | FAIL |

当时仍开放的 C10-A1/A2/A3 涉及运行时公开字段集合、声明验证和公共 helper 默认参数，不能因本补录而删除或改写。

## 4. 可引用的测试证据

以下结果来自 FIX-REVIEW-003 的独立复审记录，本补录未重新执行大型测试：

- `node --test --test-reporter=tap test/test-config-authority.mjs`：13/13，0 失败、0 跳过。
- `npm run test:unit`：222/222，0 失败、0 跳过。
- 4 个变更文件 `node --check`：通过。
- `git diff d96cb52..HEAD --check`：通过。
- 历史摘要表达式、真实字段顺序、摘要升级、元数据范围和再读取不重写：合成补充验证通过。
- 未执行生产预检、DSH 全量、数据库恢复、真实管理界面、生产快照或凭据读取。

## 5. 后续关闭关系

FIX-003 后，Plugin 又产生以下不可变提交：

- `0728b48a74bc7378afeea63d6a44c3ae2726aedd`：两层扩展授权与生命周期撤销。
- `0ea4b6f7869ae77fba26dae2a11d272fdebef906`：模块状态 Secret 遮蔽、显式标量分类和声明过渡保护。

`PRE-V2-CONFIG-AUTHORITY-FIX-REVIEW-004-SUPPLEMENT-REPORT.md` 对当前最终 Plugin HEAD 给出 **PASS_WITH_BACKLOG**，确认 C10-A4/A5/A6 通过，并保留 3 项 P2 Backlog。该后续结论不追溯改写 FIX-REVIEW-003 当时的 HOLD。

## 6. 边界

- 本文件仅为封存所需的证据补录，不是新的开发、修复或独立复审。
- 未修改业务源码、生产配置、数据库、Spool、Mood、Diary、凭据或 DPAPI。
- 未重启 DSH、SnowLuma、Memory Core 或 QQ，未连接真实 QQ 执行写操作。
- 未删除历史 Backlog，未将 PASS_WITH_BACKLOG 改写为 PASS。

`RECONSTRUCTED_AT_SEAL`
`ORIGINAL_REPORT_MISSING`
`NO_SOURCE_CHANGES`
`NO_PRODUCTION_CHANGES`
