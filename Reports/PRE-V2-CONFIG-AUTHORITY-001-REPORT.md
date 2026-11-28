# PRE-V2-CONFIG-AUTHORITY-001 最终报告

**任务：大肥鱼配置权威收敛、Aurabot 解耦与管理界面重构**  
**完成时间：2026-11-28**  
**交付性质：`SANDBOX_VERIFIED_CANDIDATE`（已验证候选，未部署生产）**  
**结论：`PASS_WITH_BACKLOG`；等待一次集中独立复审，不进入 V2。**

---

## 一、最终状态

| 状态 | 结果 |
|---|---|
| `CONFIG_INVENTORY_COMPLETE` | PASS |
| `CONFIG_AUTHORITY_ESTABLISHED` | PASS |
| `LEGACY_SETTINGS_DECOUPLED` | PASS |
| `UI_AUTHORITY_REFACTORED` | PASS |
| `DESKTOP_WEB_VERIFIED` | PASS |
| `TEST_VERIFIED` | PASS |
| `GIT_COMMITTED` | PASS |
| `BUNDLE_RESTORE_VERIFIED` | PASS |
| `NO_PRODUCTION_CHANGES` | PASS |

字段级盘点见 [CONFIG-INVENTORY.json](file:///D:/DaFeiYu/Backups/PRE-V2-CONFIG-AUTHORITY-001-20261128/evidence/CONFIG-INVENTORY.json)，共 31 个配置组，覆盖 Plugin 默认值、加载归一化、Host/模块消费者、Desktop/Web 表单、DSH 宿主声明、Core 身份/记忆策略、Secret 边界与运行时派生状态。

---

## 二、原配置架构问题

本轮确认并处理的主要问题：

1. **主人身份双写**：Plugin 的 `ownerQQ` 与 Core 永久身份竞争，Panel 还能显示旧值。
2. **Core 业务策略散落在 Plugin**：人格选择、白名单、群聊策略、模型、心情输入、主动行为、记忆与 Diary 同时由 Plugin 配置和 Core 运行语义影响。
3. **保存值、有效值与展示值不一致**：Plugin 可显示本地值，但实际消费者已读取 Core 或另一份兼容字段。
4. **默认值冲突**：SpeakUp 间隔、每日上限、群聊上限、时间格式等存在 Plugin/Core 不一致。
5. **幽灵/失效字段**：`tabs`、`group.ownerBrief`、旧 `consolidateAt`、旧抖音字段、已退役模块配置仍可能被加载或展示。
6. **Secret 输出面过宽**：密码/Token API 曾回传明文，B 站 Credential 曾显示末尾片段。
7. **Core 离线时状态误导**：保存失败后 UI 可能仍显示 Core 在线，或把本地默认值当成权威值。
8. **记忆维护假成功**：缺少 LLM 配置时曾进入空结果 stub；Core 模式下仍保留无效的本地编辑/导入入口。
9. **退役组件残留入口**：白名单消费者仍读取旧群聊字段，静态 DSH 身份提示词与 Plugin 人格装配竞争。
10. **源码个人关系账号**：Core 默认关系白名单携带真实个人 QQ，违反合成交付纪律。

---

## 三、配置权威划分

| 层 | 唯一权威内容 | 持久化位置 | 管理方式 |
|---|---|---|---|
| DSH Host | 插件生命周期、平台连接、Host 参数、Desktop/Web UI-only 代理、宿主兼容 | DSH Profile / 宿主声明 | Aurabot 只读展示，需 Host 管理员修改 |
| Aurabot Plugin | QQ/OneBot、SnowLuma 技术参数、workspace、模块生命周期、平台适配、消息合并、本地适配 | Plugin `config.json` 与既有模块数据目录 | Desktop/Web 共用 Plugin API |
| 大肥鱼 Core | 主人身份、人格选择、白名单/权限、群聊策略、模型策略、BehaviorGate、SpeakUp、心情输入、记忆策略、Diary | Core 数据目录 `config-policy.json`；主人身份仍在 Core 身份库 | `GET/POST /v1/config`，受 R3 权限与 revision 保护 |
| Secret | 凭据的读取、写入与输出边界 | 保留既有 Core DPAPI 适配器及 Plugin 平台凭据边界 | 普通 UI/API 不回传明文，不轮换、不迁移既有凭据 |
| 运行时状态 | Mood、Core 在线状态、记忆数量、连接状态、冷却/配额、调度状态、最近保存读回 | 内存或只读缓存 | 只读展示，不作为静态配置 |

Core 策略包含 15 个域：

`ownerName`、`ownerLevel`、`profilePerms`、`longTasks`、`allow`、`persona`、`group`、`titleFilter`、`model`、`chatModels`、`behaviorGate`、`speakUp`、`mood`、`memory`、`diary`。

---

## 四、实施内容

### 4.1 Memory Core

- 新增 [config-policy.js](file:///D:/DaFeiYu/Source-Code/Aurabot-Core/canonical/memory-core-r3/src/config-policy.js)：
  - 严格 Schema、类型、范围、枚举、QQ 号与时间校验。
  - 未知字段拒绝，损坏文件直接停机，不静默重建默认值。
  - SHA256 policy revision。
  - 原子写入、写后读回，核对 policy/touched/时间戳。
  - `expectedRevision` 乐观并发。
  - 基于 touched leaf 的幂等迁移，只写未被新配置触碰的字段。
  - `autoMem` 统一为 `{ enabled }`；环境变量在每次启动后仍优先于 JSON，且不会把环境覆盖值误持久化进策略。
- 新增配置 API：
  - `GET /v1/config` 要求 `context:read`。
  - `POST /v1/config` 要求 `update` 与有效 `expectedRevision`。
  - `external` 调用方一律拒绝。
- Core 启动先建立策略真源，再创建 Store/API。
- 检索实际使用 `memory.search.minScore`。
- 反思缺少 LLM Key 返回 `503 LLM_NOT_CONFIGURED`，不再用空数组伪装成功。
- 默认关系白名单只信任主人，不再携带源码个人账号。
- Portable Restore 保留 manifest 的 search 配置，并确保目标身份/数据目录优先。
- 部署手册补充策略文件、revision、权限与 Fail-Closed 规则。

### 4.2 Aurabot Plugin

- 新增 [config-authority.js](file:///D:/DaFeiYu/Source-Code/Aurabot-Core/canonical/dsh-aurabot-qq/src/core/config-authority.js)：
  - Core/Plugin 字段拆分。
  - `ownerQQ` 不再由 Plugin 持久化。
  - Core snapshot 应用时保留 Plugin 技术连接字段。
  - 严格校验混合 `memory` 字段；UI 派生 `*Set` 状态不作为配置写入。
  - Core 身份快照必须为合法 QQ，禁止剥离非法字符后接受。
  - 动态扩展 Secret 字段纳入权威来源识别。
- Plugin `config.json` 只持久化技术字段；Core 所属字段不再长期双写。
- 保存顺序固定为 **Core 保存 → Core 强制读回 → Plugin 持久化 → Plugin 磁盘读回**。
- Core 离线、权限不足、revision 冲突、读回失败、Plugin 写盘失败均返回明确结果。
- 保存失败后立即刷新 Core 状态；有最后良好缓存时显示 `stale`，无缓存时 Fail-Closed。
- Plugin 配置损坏时停机并保留 `.corrupt-*` 现场。
- Secret API 改为状态-only；移除密码/T明文回传和 B 站末尾片段。
- `cordis.patch.yml` 移除静态 DSH 身份/人格前导，避免与 Core/Plugin 人格装配竞争。
- 群聊 reconcile 使用 canonical `allow.groups`。
- 记忆维护调用真实 Core 反思/生命周期 API；维护 tick 正确返回 outbox flush 结果，恢复遗忘重试回执。
- Core 模式下移除无效本地 Profile/Style/Insight/Import 编辑入口，直接返回真实失败。

### 4.3 Desktop/Web 设置界面

- 新增「配置权威」页，逐组显示：
  - 保存值、运行时有效值。
  - 权威来源、Core revision/同步时间。
  - 是否可编辑。
  - 热更新/需重启/只读。
  - Core 离线或权限不足的阻断原因。
  - 最近一次保存与真实读回结果。
- 主人 QQ 改为 Core 只读身份；主人称呼显示独立 Core 权威与热更新语义。
- `memory` 显示 `core+plugin` 混合权威。
- `snowluma`、`bili`、`song`、`bridge` 等显示 Plugin 技术与 Secret 的混合来源。
- 不可编辑的 `ownerQQ` 显示「只读」，不再误显示「需重启」。
- 提供「幂等迁移 Plugin 旧策略」与「重新读取权威状态」。
- Desktop 与 Web 继续共用同一客户端、API、权限与保存语义；Desktop UI-only 代理认证测试通过。

---

## 五、迁移与兼容收敛

### 迁移清单

| 旧设置 | 新权威 | 处理 |
|---|---|---|
| Plugin `ownerQQ` | Core 身份库 | 停止 Plugin 持久化；Core 身份投影只读 |
| `ownerName` / `ownerLevel` / `profilePerms` / `longTasks` | Core policy | 幂等迁移未触碰 leaf |
| `allow.private` / `allow.groups` | Core policy | 幂等迁移；reconcile 改用 canonical 字段 |
| `persona.current` | Core policy | 幂等迁移；人格文件仍为 Plugin 数据资产 |
| `group` / `titleFilter` | Core policy | 迁移；删除 `group.ownerBrief` |
| `model` / `chatModels` | Core policy | 迁移；空模型值仍表示跟随 DSH |
| `behaviorGate` / `speakUp` / `mood` | Core policy | 迁移并统一默认值/范围 |
| `memory` 业务策略 | Core policy | 迁移；统一 `autoMem` 与 search 语义 |
| `diary` | Core policy | 迁移并保留可见范围收窄规则 |
| `memory.coreUrl` / `credentialDir` / `timeoutMs` / `useCore` / `resilient` | Plugin | 保留为技术连接配置 |
| QQ/OneBot/SnowLuma/平台适配/模块生命周期 | Plugin | 保留 |
| `uiOnly` / `upstream` / `authFile` | DSH | 只读展示 |
| `tabs`、`group.ownerBrief`、旧 `consolidateAt`、旧抖音字段、退役模块配置 | 无 | 归一化时删除，不恢复 |
| B 站 `sessdataHint` / `biliJctHint` | 无 | 删除，不再输出末尾片段 |

迁移规则：

- 使用 Core `touched` leaf 路径，已有 Core 新值不会被旧 Plugin 值覆盖。
- 空对象也视为 touched leaf，避免后续迁移复活已清理配置。
- 生产配置只做只读结构核对；未执行生产迁移。
- 未新建配置数据库、未新建 Runtime、未恢复已退役组件。

---

## 六、验证结果

| 门禁 | 结果 |
|---|---|
| Core 配置权威定向 | 9 PASS / 0 FAIL |
| Core 全量 | 298 PASS / 0 FAIL / 0 SKIP / 0 LOAD_ERROR / 0 LEAK |
| Plugin 配置权威定向 | 5 PASS / 0 FAIL |
| Plugin 全量合成套件（顺序执行） | 214 PASS / 0 FAIL / 0 SKIP |
| 外部运行时预检（批准安装只读 + 合成篡改） | 21 PASS / 0 FAIL |
| 隔离真实 DSH 集成 | 12 PASS / 0 FAIL |
| 恢复后 Core 权威定向 | 9 PASS / 0 FAIL |
| 恢复后 Plugin 权威定向 | 5 PASS / 0 FAIL |

### 真实浏览器验证

使用合成 Core、合成 Plugin 数据目录与真实浏览器，不连接生产 QQ：

- Core 主人身份覆盖 Plugin 旧身份，`ownerQQ` 只读。
- `ownerName` 在线保存成功，提示 Core/Plugin 均已真实读回。
- 刷新页面后保存值保持。
- `memory` 显示 `core+plugin`，`snowluma` 显示 `plugin+secret`。
- API/页面未出现合成 Core Token；B 站 Credential 无末尾片段。
- Core 离线后保存返回“Core 配置当前离线或服务异常，未保存任何设置”。
- 失败保存后有效值不变，Core 状态刷新为 `stale`，Core 所属设置变为不可编辑。
- 当前页面无 Console error/warning。

Desktop 真实界面未启动；Desktop UI-only 代理认证、Cookie 重取、二进制转发与 Web Token 轮换由 Plugin 合成套件覆盖。Web 真实浏览器与 Desktop 共用同一客户端和 API。

---

## 七、Git、Tag 与 Bundle

### 开发基线（未移动）

| 仓库 | Baseline Commit | Baseline Tag |
|---|---|---|
| Memory Core | `896bc457627a51b3d8e3e7d2fe5e08b9f962bd42` | `aurabot-core-pre-v2-authority-2026-11-28` |
| QQ Plugin | `5f318e1ac06abb2eb0e1b9075beb5966948f314c` | `aurabot-plugin-pre-v2-authority-2026-11-28-r1` |

### 新候选

| 仓库 | Commit | Tree | Annotated Tag | Tag Object |
|---|---|---|---|---|
| Memory Core | `ea7fdaf781e43fc3c2e559e8c45cf50afa6daee9` | `9c343717d09061f32db9d4184b8b4f2460dd3e96` | `aurabot-core-pre-v2-config-authority-2026-11-28` | `702309897c269743e1cdf0342d7aeb12d5da7034` |
| QQ Plugin | `3ba3d6d0ba6f6c8b65d5b36e434b1725f3ddc3d9` | `7934377d29de8f7ae0770392a1329ffaf0092aa5` | `aurabot-plugin-pre-v2-config-authority-2026-11-28` | `f61a9cf60e1a71912667afba6f822a08f9151db1` |

两个 `dev` 工作区在提交后均为空 `git status --porcelain`。

### Bundle

Bundle 只包含 `dev`、`main` 与正式 Tags；明确排除 `refs/stash` 和 `refs/worktrees/*`。

| 仓库 | Bundle SHA256 | `git bundle verify` | 独立 Clone | Commit/Tree/Archive SHA256 |
|---|---|---|---|---|
| Memory Core | `6df3fe25f1cccb29d1bbdfa4111d3ca29fcf396aa38a0f7e0e72d808151316b0` | PASS | PASS | 全部一致 |
| QQ Plugin | `0ffafe7014d9cdff99bf1aafe48fde7359f81ee89d532bcefccf032d983b3c33` | PASS | PASS | 全部一致 |

Archive SHA256：

- Core：`abc691e4c05f107470cc9942db6bcbb167e9b557d0ad9ede1ce3acdd8f3d9360`
- Plugin：`dd5661041419c239c5a6b445ccb797d419ff30bc8b1a79a1a2b41a46a97e52d4`

完整机器可读记录见 [BUNDLE-VERIFICATION.json](file:///D:/DaFeiYu/Backups/PRE-V2-CONFIG-AUTHORITY-001-20261128/BUNDLE-VERIFICATION.json)。

---

## 八、回滚方案

本任务未部署生产，因此当前无需生产回滚。

如未来单独授权部署该候选：

1. 先停止写入入口，对在役代码、数据库、`-wal`、`-shm` 与配置做原子冷备份并校验。
2. 数据库与代码必须成对切换、成对回滚；迁移只能在中转副本执行。
3. 若候选失败，完整归档故障库，不使用覆盖或物理删除。
4. 代码可回退到本轮 Baseline Tag；数据库回退到发布前验证过的冷备份。
5. 不得为回滚启动已知存在隐私门禁失败的旧版本。
6. 发布窗口内若有未提交真实对话，只保留原始文本供主人人工审阅补录，不自动重放。

---

## 九、生产边界

本轮未执行以下任何操作：

- 未停止或重启生产服务。
- 未修改生产 Profile、生产配置、生产数据库、Spool 或 SnowLuma 配置。
- 未向生产 QQ 发送验收消息。
- 未轮换生产密码/Token，未迁移 DPAPI 或修改既有凭据。
- 未修改或移动历史 Authority Tag。
- 未推送远端、未强推、未改写历史。
- 未重新启用退役组件。
- 未开始 IntentBus 或 V2。
- 未新建第二套配置数据库或第二个 Runtime。

Authority Manifest 保留原生产基线，并新增独立 `configurationAuthorityCandidate` 段，未把候选伪装成已部署生产版本。

---

## 十、Backlog 与未解决项

1. **生产切换未执行**：需主人后续单独授权，按部署/回滚手册推进。
2. **真实外部链路未验收**：本轮未连接真实 QQ/OneBot、真实 LLM 或真实 Desktop 界面；相关合成、浏览器与隔离 DSH 门禁已通过。
3. **平台 Secret 通用后端未改**：按“不擅自迁移 DPAPI 或修改现有凭据存储”约束，Core DPAPI 适配器与 Plugin 既有平台凭据边界均保留；本轮完成普通 UI/API/日志不回流、无明文/末尾片段。若未来要把所有平台凭据迁入统一 Secret 后端，应作为单独授权工作项。
4. **既有 Pre-V2 Backlog 不变**：包括凭据轮换决策、SnowLuma 密码漂移、被动 B 站刷新响应形状、agency 权限等，继续以根 Manifest 为准。
5. **独立复审待执行**：本轮只完成开发、提交、Bundle 与报告，不继续修改，不进入 V2。

---

## 十一、交付位置

- Authority Manifest：[AURABOT-AUTHORITY-MANIFEST.json](file:///D:/DaFeiYu/AURABOT-AUTHORITY-MANIFEST.json)
- 交付根：[PRE-V2-CONFIG-AUTHORITY-001-20261128](file:///D:/DaFeiYu/Backups/PRE-V2-CONFIG-AUTHORITY-001-20261128)
- Bundle 校验：[BUNDLE-VERIFICATION.json](file:///D:/DaFeiYu/Backups/PRE-V2-CONFIG-AUTHORITY-001-20261128/BUNDLE-VERIFICATION.json)
- 配置盘点：[CONFIG-INVENTORY.json](file:///D:/DaFeiYu/Backups/PRE-V2-CONFIG-AUTHORITY-001-20261128/evidence/CONFIG-INVENTORY.json)
- 验证汇总：[VERIFICATION-SUMMARY.json](file:///D:/DaFeiYu/Backups/PRE-V2-CONFIG-AUTHORITY-001-20261128/evidence/VERIFICATION-SUMMARY.json)

**本轮到此停止，等待一次集中独立复审。**
