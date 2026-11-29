# V1-R1 生产部署报告

**任务编号：** `V1-R1-PRODUCTION-DEPLOY-001`  
**日期：** 2026-11-29（Asia/Shanghai）  
**部署状态：** `V1_R1_PRODUCTION_DEPLOYED`  
**验收状态：** `PRODUCTION_ACCEPTANCE_PASS`  
**权威状态：** `PRODUCTION_AUTHORITY_ESTABLISHED`

## 1. 不可变权威基线

| 组件 | Commit | Tree | Tag |
|---|---|---|---|
| QQ Plugin | `fee243965d75cd40efe1d61e013ee22ede29aad8` | `0b3f1e6a7f1562b8bd33b005ec3713a955444fad` | `aurabot-plugin-v1-final-2026-11-29-r1` |
| Memory Core | `75a0dc3a0cf9cdf431f2c20fdec32f5b71ef8dd4` | `2deee000e2813cdfea981faba6e8364215614bb1` | `aurabot-core-v1-final-2026-11-29` |

部署前重新核对本地 HEAD、`dev`、`main`、Tag、Tree 与 Monorepo 远端 `main=35828ca89c7515e69a0d000354343742d7581a33`，未发现漂移。V1-R1 Tag 未移动。

## 2. 发布包

- Plugin Release：`D:/DaFeiYu/Runtime/releases/dsh-aurabot-qq-v1-final-2026-11-29-r1`
  - 115 个 payload 文件，98 个 JS/MJS 语法检查通过。
  - Release SHA256：`30537f51bdb35e9a01d5edfe7b52d1a4245f54785978ed1d20d7d39532bd65b4`
- Core Release：`D:/DaFeiYu/Runtime/releases/memory-core-r3-v1-r1-20261129`
  - 58 个 payload 文件，51 个 JS/MJS 语法检查通过。
  - Release SHA256：`e8d647dabf818342a40f513c9f0b9c08826bcad8e908d7c52b4a4fda35426ae1`
- 两个 Release 均从正式 Tag 的 `git archive` 构建，按 allowlist 排除测试、夹具与临时数据；部署后逐文件复核 `0` 个哈希差异。

## 3. 备份与切换

- 生产一致性备份、DPAPI 加密、ACL、隔离恢复和 portable restore 全部通过；详见 `V1-R1-PRODUCTION-BACKUP-001-REPORT.md`。
- 旧 Core Runtime 保留为 `D:/DaFeiYu/Runtime/MemoryCore-R3-Prod.pre-v1-r1-20261129`。
- 新 Core 安装到 `D:/DaFeiYu/Runtime/MemoryCore-R3-Prod`。
- Web/Desktop Plugin Junction 与 package link 均切到 R1 Release；旧 Release 回滚 Junction 保留。
- 仅停止命令与运行路径已核实的 Core/Web 进程，未使用广泛 `Stop-Process -Name node`。

## 4. 配置迁移与运行恢复

- R1 加载后 `configAuthority.core.status=core`，主人身份非空，OneBot 连接。
- 执行真实认证 `/config/migrate`，回执成功；Revision 更新为 `1b19865c8f3a1a1cf7689fe6c9bbe07bd3c267a38810b9338b66e9704d590950`。
- POST 回执、Core GET、Plugin `/state`、74 个 touched 字段与磁盘清理全部核验；详见 `V1-R1-CONFIG-MIGRATION-001-REPORT.md`。
- Core 重启：PID `15644 → 28396`，健康、身份、Revision 保持。
- Web 重启：PID `14880 → 27188`，R1 FINGERPRINT 重新出现，OneBot 重连，心情/SpeakUp/日记状态连续。
- 数据库完整性 `ok`、外键违规 `0`；memories/episodes/persons/evidence 计数未变化。

## 5. 验收与回滚

- 生产验收：`PASS_WITH_BACKLOG`，17 项核心检查通过；详见 `V1-R1-PRODUCTION-ACCEPTANCE-001-REPORT.md`。
- 回归：Plugin 268+13+21 全部通过；Core 302 全部通过。
- 未发送真实 QQ 测试消息，未执行生产遗忘，未发布外部内容。
- 回滚入口：旧 Plugin Release、旧 Core Runtime、Web/Desktop 回滚 Junction、一致性快照均保留并验证。
- 非阻断 Backlog：匿名 B 站刷新返回值形状错误，不影响 V1-R1 核心主链路。

## 6. 证据

- `Backups/V1-R1-PRODUCTION-DEPLOY-001-20261129/BACKUP-SUMMARY.json`
- `Backups/V1-R1-PRODUCTION-DEPLOY-001-20261129/evidence/PRE-DEPLOY-CHECKPOINT.json`
- `Backups/V1-R1-PRODUCTION-DEPLOY-001-20261129/evidence/CONFIG-MIGRATION.json`
- `Backups/V1-R1-PRODUCTION-DEPLOY-001-20261129/evidence/MIGRATION-FIELD-COMPARISON.json`
- `Backups/V1-R1-PRODUCTION-DEPLOY-001-20261129/evidence/RESTART-RECOVERY.json`
- `Backups/V1-R1-PRODUCTION-DEPLOY-001-20261129/evidence/RELEASE-VERIFICATION.json`
- `Backups/V1-R1-PRODUCTION-DEPLOY-001-20261129/evidence/PRODUCTION-ACCEPTANCE.json`
