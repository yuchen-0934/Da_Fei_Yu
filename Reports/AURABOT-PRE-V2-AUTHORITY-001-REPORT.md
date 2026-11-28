# AURABOT-PRE-V2-AUTHORITY-001 最终交付报告

日期：2026-11-28（Asia/Shanghai）

任务：`AURABOT-PRE-V2-AUTHORITY-001`

最终裁决：**`PASS_WITH_BACKLOG`**

## 1. 最终状态

- `PRE_V2_AUTHORITY_ESTABLISHED`
- `GIT_TAGGED`
- `BUNDLE_RESTORE_VERIFIED`
- `SIX_COMPONENTS_RETIRED`
- `PRODUCTION_DEPLOYED`
- `DUAL_PROFILE_VERIFIED`
- `CORE_HEALTHY`
- `QQ_SINGLE_CONNECTION_VERIFIED`
- `DATA_CONTINUITY_VERIFIED`
- `RESTART_PERSISTENCE_VERIFIED`
- `PASS_WITH_BACKLOG`

Pre-V2 已成为正式开发与生产基线。本任务没有开始 V2，没有继续做架构改造，没有删除旧 Release、历史候选、Bundle、归档目录或历史 Authority Tag。

## 2. 权威 Git、Tag 与 Bundle

| 组件 | Branch | Commit | Tree | Authority Tag |
|---|---|---|---|---|
| QQ Plugin | `dev` | `5f318e1ac06abb2eb0e1b9075beb5966948f314c` | `c8731d675463aa727d10c4ede1a65c8ccf10ddf0` | `aurabot-plugin-pre-v2-authority-2026-11-28-r1` |
| Memory Core | `dev` | `896bc457627a51b3d8e3e7d2fe5e08b9f962bd42` | `f021b303f165e8c49a2bb2f4a432d399715a1234` | `aurabot-core-pre-v2-authority-2026-11-28` |

Plugin 早期中间 Tag `aurabot-plugin-pre-v2-authority-2026-11-28` 保留不动，指向 `c634ea922f304b4738d3d2c5839aefccfca129dd`；最终 Tag 使用 `-r1`，没有移动历史 Tag。

| Bundle | SHA256 | 恢复验证 |
|---|---|---|
| `dsh-aurabot-qq-pre-v2-authority-20261128-r1.bundle` | `7cebe337d1b7f993dda2020899eb982ec94edece7a3e05d492d4bf8427370d3e` | `git bundle verify`、独立 clone、`git fsck --full --no-dangling` 通过 |
| `memory-core-r3-pre-v2-authority-20261128.bundle` | `0a063bb9872155bd37bd568a5b56bece8ecb99ed4f93e1f64b75b216f9a539fd` | 同上通过 |

独立恢复副本测试：

- Core：`289 PASS, 0 FAIL, 0 SKIP`。
- Plugin 合成：`209 PASS, 0 FAIL, 0 SKIP`。
- 真实外部预检：`21 PASS, 0 FAIL, 0 SKIP`。
- 实装 DSH 集成：`12 PASS, 0 FAIL, 0 SKIP`。
- 两个恢复副本的 HEAD Tree 与 canonical 完全一致。

## 3. 生产版本一致性核对

### QQ Plugin

部署前生产 Release 为 `dsh-aurabot-qq-1.1.28-capability-restore.2`，来源提交 `f7349b53659767c1573483bac2870fc023a1ae62`。

- 196 个受版本控制文件全部核对。
- 75 个字节完全一致。
- 121 个仅行尾规范化后一致。
- 缺失 0、内容差异 0、额外文件 0。
- `f7349b5` 是最终 Plugin `dev` 的祖先。

因此生产已有的 UI Recovery R3、Compaction.2、Web 认证、Desktop UI-only、Capability Restore.2、OneBot 修复、Diary、SpeakUp、BehaviorGate/BehaviorContext 等改进均保留在最终权威链上。

### Memory Core

生产 Core 与部署前 `dev` 相比只有 `src/main.js`、`src/db-preflight.js` 两个文件落后。本次已部署以下更严格且不泄露身份的改进：

- 完整 `integrity_check`，不再只做有限 quick check。
- `foreign_key_check`。
- 身份不匹配时输出哈希而不是原始身份/名称。
- 启动日志输出身份哈希。

生产配置保留；失败凭据轮换的回滚只改变了 JSON 序列化格式，递归语义差异为 0，Token/密码值没有变化。

## 4. 六项组件退役

生产运行态确认以下六项均不在模块列表、Host 活动路由或 Desktop/Web 界面中：

- Heybox
- Pet
- Group Admin
- 旧 Purpose
- QZone Social
- Tieba Reader

退役专用 Host 路由返回 `200 application/json`，其内容为 `ok:false`、`moduleOff:true`，不是活动接口。Web 未认证访问 `/aurabot/api/state` 返回 `401`。

生产内置模块为 13 个：`stickers`、`voice`、`mood`、`memory`、`qq-tools`、`imagegen`、`diary`、`speakup`、`bili`、`song`、`profile`、`contacts`、`douyin`。其中 `douyin` 保持关闭。

## 5. 正式 Release 与双 Profile

### Release

| Release | 文件数 | Aggregate SHA256 | 状态 |
|---|---:|---|---|
| `dsh-aurabot-qq-pre-v2-authority-20261128` | 164 | `6857340a5f55b18f49117dd29880231a60ca2a68045e9b254dd74fd113013816` | `DEPLOYED` |
| `memory-core-r3-pre-v2-authority-20261128` | 95 | `426ebb612d96ae7f8c1a44edca9e6a727ca3e0cb8ad0e4345f86c77fb5aef572` | `DEPLOYED` |

所有 Release 文件哈希在部署前按 Manifest 核对，0 mismatch。

### Profile

- Web：`D:/DaFeiYu/Runtime/DSH-Prod/dsh-home/profiles/web`，唯一完整 Aurabot Runtime，`43121`。
- Desktop：`D:/DSH/DSH-Home/profiles/desktop`，UI-only 代理，`43120` → `43121`。
- 两边 `package.json` 的 `link:` 与 Junction 目标均指向最终 Plugin Release。
- 旧目标分别保留为 `.previous-pre-v2-authority-20261128` Junction。
- Desktop 六页“概览、人设、平台、系统、扩展、权限”全部点击成功，退役词命中 0。
- Web 浏览器实际打开 Aurabot 面板，概览、人设、平台、系统、权限、扩展均渲染；扩展页显示内置模块 13。

## 6. 生产运行验收

| 项目 | 结果 |
|---|---|
| Core | `127.0.0.1:7921`，PID `26728`，`status=ok`，`p0Integrity=true` |
| 身份连续性 | SHA256 `e199a56419a345c1897ad98183ef704e4a00ecbbfc631129182b4711328a8104`，`active` |
| Core 计数 | active memories `19`、episodes `70`、pending proposals `8`、persons `2`、evidence `45` |
| 外键 | `0` violations |
| Plugin → Core | Token 哈希一致；`/v1/memory/revision`、`/v1/context`、`/v1/endocrine/state` 均 `200 ok`；`identityBlock` 存在 |
| 四维 Mood | BehaviorContext 快照已包含 Core 四维，`coreOffline=false`；插件 Mood 基线/有效值均 `60`，未写回 |
| SnowLuma | PID `1604`，`3000/3001/5099` 均回环监听，运行正常 |
| OneBot | `connected`，WS Established 仅 `1`，客户端 PID `6328`；Desktop 连接 `0` |
| Plugin FINGERPRINT | `1.1.28-pre-v2-authority.1` / `aurabot-pre-v2-authority-001` / 最终 Release 路径 |
| Diary | 配置与历史存在，可见性保持仅自己；未执行发布 |
| SpeakUp/Companion | 状态存在，当日计数 `2`；未发送验收主动消息 |
| BehaviorGate | 总裁决 `2`，无 in-flight，无活跃预留 |
| Spool | 启动加载、对账、压缩成功；关键 pending/unknown 记录保留 |
| 正常重启 | Core/Web/Desktop 正常重启后上述版本、身份、计数、单连接和 UI 均恢复 |

## 7. 数据连续性与回滚保护

部署前在线一致快照：

- `D:/DaFeiYu/Backups/AURABOT-PRE-V2-AUTHORITY-001-20261128/database/memory-core.pre-deploy.db`
- SHA256 `2b5c6fce9c74fd4b0e6bea321134636e87fdd0412b07fa3d87bfbf602d4fdc27`
- 完整性 `ok`，外键违规 `0`。

部署后：

- active memories 保持 `19`，episodes 保持 `70`。
- 人格卡 SHA256 保持 `63cc3aee83da1e3a88020d61fa2d20f88ddac359b78f182d86c7d233dfe11e9e`。
- Mood 文件 SHA256 保持 `a47471c1662fc2d21a02bb49615f5ec6a90ff5eee927f539c6a22095d4558bb1`。
- Diary history 长度部署前后均为 `4`，键结构未丢失。
- `pending-sync.jsonl` 与 `sessions.json` 未变化。
- Spool 从部署前 `174` 行按既有规则压缩到重启后 `110` 行：`completed=99`、`delivery_unknown=10`、`failed=1`；所有部署前 pending/unknown 关键键均保留。

回滚登记见 `ROLLBACK-ASSETS.json`。数据库快照只用于灾难恢复/审计对账，常规回滚不得覆盖部署期间新增的数据库、WAL/SHM、Spool、Diary、Mood 或会话状态；只回滚代码、Profile 和必要配置，不删除旧 Release。

## 8. 凭据事件与用户决定

本机 PowerShell 解析错误曾把生产配置回显到本地工具输出。后续没有重复或使用任何值，也没有把明文写入普通备份或报告。

工具安全策略要求明确授权后才能轮换生产凭据。用户明确决定：

> 不授权轮换生产密码和 Token，但继续授权本次权威版本部署。

因此本轮：

- 没有轮换 SnowLuma 密码。
- 没有轮换 Core Token。
- 没有执行 Plugin `credentialDir` DPAPI 迁移。
- 备份目录中退役 Pet 的 `host-token` 已用 DPAPI 加密，明文副本已移除并登记到回滚资产。
- Plugin 现有 Core Token 与 Core 配置哈希一致，真实只读请求通过。
- Core 配置递归语义差异为 0。
- SnowLuma 重启后 `attachBot` 报告配置密码漂移；直接 OneBot WS 不受影响，仍为单连接。
- 该事项列为 `SECURITY-FOLLOWUP-01`，需要在单独授权维护窗口处理。

## 9. Backlog

| 编号 | 状态 | 说明 |
|---|---|---|
| P2-01 | OPEN | 纯单测入口仍包含真实外部预检测试。 |
| P2-02 | OPEN | 随 Purpose 测试删除的 3 个共享 Bridge 回执/回滚断言尚未迁回独立测试。 |
| P2-03 | FIXED | 退役 ID 在创建目录前拒绝。 |
| P2-04 | FIXED | 追问生成不再依赖定时主动消息开关。 |
| P3-01 | OPEN | 退役 ID 常量仍有两处重复。 |
| SECURITY-FOLLOWUP-01 | DEFERRED_BY_USER | 轮换本地暴露的 SnowLuma/Core 凭据并迁移 DPAPI。 |
| OPS-02 | OPEN | SnowLuma `attachBot` 配置密码漂移；当前直连 OneBot 正常。 |
| OPS-03 | OPEN | 既有 Bilibili 被动刷新响应结构报错；未执行写操作。 |
| OPS-04 | OPEN | QZone 网关读取暂时不可用；Diary 历史与配置完整，未发布。 |
| OPS-05 | OPEN | `qq-plugin` 缺少 `agency:read`，双轨只读端点返回 403；未执行写操作。 |

以上均不构成五条红线阻断：当前 Core 主流程、隐私边界、数据连续性和真实运行链路通过。

## 10. GitHub 私有权威备份

- 仓库：`https://github.com/yuchen-0934/Da_Fei_Yu.git`
- 本地备份仓：`D:/DaFeiYu/Source-Code/DaFeiYu-Monorepo`
- 首个权威源码提交：`580c51a914674f37efdd002ac3c533380a5f1f5c`，已非强推上线 `main`。
- Authority Tag：`aurabot-pre-v2-authority-2026-11-28`。
- Plugin 子树 Tree：`c8731d675463aa727d10c4ede1a65c8ccf10ddf0`，远端核对与 canonical 完全一致。
- Core 子树 Tree：`f021b303f165e8c49a2bb2f4a432d399715a1234`，远端核对与 canonical 完全一致。
- 旧 `main` 与旧 Tag `a2213821e7c2be6e13f8d76159c52fec66216bba` 保留为历史，不移动、不强推。

最终 Tag 指向的提交由 Tag 自身解析；远端核验结果记录在 `PRODUCTION-ACCEPTANCE.json`。

## 11. 明确未执行的动作

- 未发送真实主动 QQ 验收消息。
- 未执行 Bilibili 写操作。
- 未执行 Douyin 操作。
- 未执行 QQ 空间发布。
- 未用数据库快照覆盖生产库。
- 未删除旧 Release、历史 Bundle、归档或历史 Tag。
- 未移动 canonical `main`，未强推，未创建长期 worktree。
- 未开始 V2。

## 12. 交付物

- 权威 Manifest：`D:/DaFeiYu/AURABOT-AUTHORITY-MANIFEST.json`
- 生产验收：`D:/DaFeiYu/Backups/AURABOT-PRE-V2-AUTHORITY-001-20261128/PRODUCTION-ACCEPTANCE.json`
- 回滚登记：`D:/DaFeiYu/Backups/AURABOT-PRE-V2-AUTHORITY-001-20261128/ROLLBACK-ASSETS.json`
- UI 证据：`D:/DaFeiYu/Backups/AURABOT-PRE-V2-AUTHORITY-001-20261128/ui-evidence`
- Plugin Release Manifest：`D:/DaFeiYu/Runtime/releases/dsh-aurabot-qq-pre-v2-authority-20261128/RELEASE-MANIFEST.json`
- Core Release Manifest：`D:/DaFeiYu/Runtime/releases/memory-core-r3-pre-v2-authority-20261128/RELEASE-MANIFEST.json`
