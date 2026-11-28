# PRE-V2-CONFIG-AUTHORITY-FIX-004 交付报告（C10-A 收敛）

**日期：** 2026-11-29（Asia/Shanghai）  
**任务：** C10-A 扩展配置公开授权与撤销机制收敛  
**状态：** `FIX_COMPLETE` / `TEST_VERIFIED` / `GIT_COMMITTED` / `GIT_WORKTREES_CLEAN` / `NO_CORE_CHANGES` / `NO_PRODUCTION_CHANGES` / `INDEPENDENT_REVIEW_READY`

---

## 1. 根因及实际修复

### 修复前根因

1. `src/core/config.js` 仅维护单一集合 `declaredExtFields`，且 `registerSecretField` 与 `registerModuleSecrets` 可在运行时直接向其追加字段。
2. `src/core/modules.js` 在 `start()` 与 `startUser()` 中调用 `registerModuleSecrets(def)`，导致运行时模块定义可绕过静态 Manifest 扩大公开字段；同时 `stop()`、`dispose()`、`sync()` 均未撤销已停止/卸载/删除扩展的公开授权及 Secret 展示授权。
3. 静态 Manifest 校验未严格校验 ID 一致性、字段名格式与结构完整性。

### 实际修复

- [src/core/config.js](file:///D:/DaFeiYu/Source-Code/Aurabot-Core/canonical/dsh-aurabot-qq/src/core/config.js)
  - 拆分为两层隔离注册表：`staticExtAuth`（Layer 1，唯一静态授权来源）与 `activeExtAuth`（Layer 2，运行时生命周期激活态）。
  - `registerSecretField` 与 `registerModuleSecrets` 不再向 `staticExtAuth` / `activeExtAuth` 追加授权。
  - `getEffectiveExtAuth(id)` 取 `staticExtAuth ∩ activeExtAuth`；`publicConfig(cfg, { declaredExtOnly: true })` 与 `secretConfigPaths({ declaredExtOnly: true })` 严格使用 `getEffectiveExtAuth(id)`，覆盖 `/state`、`/config/authority` 与 `overview()`。
  - `mergeFromPanel` 清理未激活扩展残留的 UI 派生 `*Set` / `*Hint` 字段，防止反向写入持久配置。
- [src/core/modules.js](file:///D:/DaFeiYu/Source-Code/Aurabot-Core/canonical/dsh-aurabot-qq/src/core/modules.js)
  - `readStaticUserManifest(u)` 对 `aurabot.manifest.json` / `manifest.json` 实施严格 Schema 校验：校验目录 ID 与 `parsed.id` 一致性、`settings` / `defaults` / `secrets` 结构与合法键名（拒绝通配符 `*`、原型键及空声明）。
  - `start()`、`startUser()` 移除 `registerModuleSecrets(def)`；仅激活静态声明允许的字段（`activateExtAuth`），并仅允许对静态声明字段写入 `defaults`。
  - `stop()`、`dispose()` 调用 `revokeExtAuth` / `resetExtAuth` 撤销运行时授权与 Secret 展示授权；`sync()` 在磁盘删除或 Manifest 失效时调用 `revokeDeletedExtAuth` 彻底撤销。
  - `registerAllSecrets()` 在安全模式下纯同步扫描静态 Manifest，零 `importUser()` 执行。

---

## 2. 静态授权与运行时生命周期的最终关系

| 阶段 | Layer 1 (`staticExtAuth`) | Layer 2 (`activeExtAuth`) | 公开投影 (`/state` & `/config/authority`) | 日志脱敏 (`redact`) |
|---|---|---|---|---|
| 有效静态 Manifest + 启动 | 有效字段 + Secret | 已激活（Layer 1 子集） | 仅展示静态声明字段 + `*Set` | 掩码生效 |
| 运行时 `def` / `registerSecretField` 越权字段 | 不包含 | 不包含 | 拒绝公开 | — |
| 空 / 不完整 / 通配符 / ID 不匹配 / 损坏 Manifest | 无 | 未激活 | 全部隐藏 | — |
| 扩展停止 / 卸载 / 停用 / 安全模式 | 保留磁盘静态声明（若未删） | **已撤销** | **全部隐藏（含 `*Set`）** | 保留验证过的静态 Secret 脱敏 |
| 扩展删除 / 孤儿历史配置 | **已撤销** | **已撤销** | **全部隐藏** | 清理已删除扩展元数据 |

---

## 3. Secret 公开边界

- 密码、Token、Cookie、密钥原值永不进入 `publicConfig`、`/state` 或 `/config/authority`。
- 仅当扩展同时满足静态 Manifest 有效声明与当前处于激活态时，允许展示授权 Secret 字段的 `*Set` 状态；扩展停止、卸载或删除后立即撤销其 Secret 展示授权。
- `registerAllSecretsFromConfig` 复用经过验证的 `staticExtAuth` / `activeExtAuth` 元数据注册到 `redact()`，停用或安全模式下不导入用户扩展入口文件（零 `.aurabot-cache` 写入、零顶层代码执行）。

---

## 4. 新增定向测试及结果

测试入口：[test/test-config-authority.mjs](file:///D:/DaFeiYu/Source-Code/Aurabot-Core/canonical/dsh-aurabot-qq/test/test-config-authority.mjs)（`node --test test/test-config-authority.mjs`：**13 PASS, 0 FAIL**）：

- `FIX-002 C10` 与 `FIX-003/004 C10-A` 覆盖以下全部场景并全部通过：
  - 有效静态声明只公开声明字段；`/state` 与 `/config/authority` 输出一致。
  - 运行时 `def.settings`、`def.defaults` 与 `registerSecretField` 新增/重注册未声明字段全部拒绝公开。
  - 空 Manifest、通配符 `*` 不完整 Manifest、ID 不匹配 Manifest、损坏 Manifest、孤儿历史配置全部隐藏。
  - `stop()` 撤销运行时授权与 Secret 展示授权；`reload()` 多次启停无未声明残留；磁盘删除 + `sync()` + `registerAllSecrets()` 不恢复旧授权；`dispose()` 全部撤销。
  - `safeMode: true` 冷启动用户扩展零执行且不生成 `.aurabot-cache`（源码 `SNAP` 常量目录），同时已验证静态 Secret 仍受 `redact()` 脱敏保护。

---

## 5. 全量单测与回归结果

| 检查项 | 命令 | 结果 |
|---|---|---|
| 定向配置权威测试 | `node --test test/test-config-authority.mjs` | **13 PASS, 0 FAIL** |
| Plugin 全量单元测试 | `npm run test:unit` | **222 PASS, 0 FAIL, 0 SKIP** |
| 外部运行环境预检 | `$env:DAFEIYU_ROOT='D:\DaFeiYu'; npm run test:external-preflight` | **21 PASS, 0 FAIL** |
| JS/ESM 语法与 Diff 检查 | `node --check src/core/config.js src/core/modules.js test/test-config-authority.mjs && git diff --check` | **PASS** |

---

## 6. Git 提交与工作树状态

- **QQ Plugin (`dsh-aurabot-qq`)**
  - 分支：`dev`
  - 起始 HEAD：`3029c3263823ca13b50ecf1c284359949dd2eaee`
  - FIX-004 首轮提交：`0728b48a74bc7378afeea63d6a44c3ae2726aedd` (`fix(config): enforce two-layer ext authorization and lifecycle revocation`)
  - 补充修复提交（响应 `FIX-REVIEW-004` C10-A4/C10-A5/C10-A6）：**`0ea4b6f7869ae77fba26dae2a11d272fdebef906`** (`fix(config): mask secret defaults in module status and enforce explicit scalar classification`，`3 files changed, 147 insertions(+), 41 deletions(-)`)
  - 工作树：`git status --porcelain` 为空。
- **Memory Core (`memory-core-r3`)**
  - 分支：`dev`
  - HEAD：`75a0dc3a0cf9cdf431f2c20fdec32f5b71ef8dd4`（未修改，工作树干净）。

### 补充收敛说明（C10-A4 / C10-A5 / C10-A6）

- **C10-A4（模块元数据 Secret 遮蔽）**：`mods.status()` 的 `defaults` 排除全部 `eff.secrets` 字段及非标量复合值；`settings` 仅投影白名单 UI 元数据属性，强制 Secret 字段 `type: 'password'` 且剥离 Secret 的 `placeholder` 与运行时附加属性，覆盖 `/modules` 与 `/state.modules`。
- **C10-A5（显式分类与标量投影）**：`readStaticUserManifest` 要求 `settings` 显式归类为 `PUBLIC_SETTING_TYPES`（`text`/`textarea`/`number`/`switch`/`select`）或 `password`，拒绝未分类类型；`defaults` 键不再直接获得公开授权；`publicConfig(..., { declaredExtOnly: true })` 对非 Secret 字段仅序列化原始标量（对象/数组直接剥离）。
- **C10-A6（声明版本变更过渡保护）**：`staticExtAuth` 引入递增 `version`，声明分类变更立即撤销旧 `activeExtAuth` 且 `getEffectiveExtAuth` 校验版本一致并遵循最严格 Secret 分类，过渡期内 Fail-Closed 隐藏直到模块按新声明重载完成。

---

## 7. 尚未解决的问题

- 按既有范围约定，C01-B、C03-A、C03-B、C04、C06、C08、C09 及历史 Backlog 保留暂缓，未在本轮修改。

---

`FIX_COMPLETE`  
`TEST_VERIFIED`  
`GIT_COMMITTED`  
`GIT_WORKTREES_CLEAN`  
`NO_CORE_CHANGES`  
`NO_PRODUCTION_CHANGES`  
`INDEPENDENT_REVIEW_READY`
