# V1-R1 配置迁移报告

**任务编号：** `V1-R1-PRODUCTION-DEPLOY-001`  
**日期：** 2026-11-29（Asia/Shanghai）  
**状态：** `PASS`

## 1. 真实执行链路

- DSH Web 启动 URL 仅在内存中交换为认证 Cookie，不写入报告或脚本输出。
- 迁移前读取 Plugin `/state`、Core `/v1/config` 和 Plugin 迁移快照。
- 通过真实 `POST /aurabot/api/config/migrate` 执行迁移。
- Host 在迁移前强制刷新 Core 快照，并将真实 `preSnapshot.revision` 作为 `expectedRevision` 传给 Resilient Client 的 `updateConfig`；对应实现为 `src/host.js:1161-1180`。
- Resilient Client 的 `getConfig`/`updateConfig` 直通内层 MemoryCoreClient，配置写不进入普通 Offline Outbox。

## 2. Revision 与回执

| 阶段 | Revision / 结果 |
|---|---|
| 迁移前 Core | `105afa1a169acf17caa3e7ae3606022f034731935441c309f9fbfe71dbaa7c97`，`touched=[]` |
| POST 回执 | HTTP 200，`ok=true`，Revision `1b19865c8f3a1a1cf7689fe6c9bbe07bd3c267a38810b9338b66e9704d590950` |
| POST 后 Core GET | authority=`memory-core`，Revision 与回执一致，`touched=74` |
| POST 后 Plugin `/state` | `configAuthority.core.status=core`，Revision 与 Core 一致，`blockedReason` 为空 |

## 3. Policy 与 touched 核验

- Host 在返回成功前逐叶子比较迁移目标与 POST 回执，再 GET Core 并比较完整 policy、touched 与 revision；不匹配时保留迁移来源，见 `src/host.js:1187-1227`。
- 生产执行后，将备份中的迁移前 Plugin 配置在内存中 DPAPI 解密，与当前 Core 的 74 个 touched 路径逐项比较：`74/74` 一致，`0` 差异。
- 主人主动行为与日记发布策略均恢复为 `true`；ownerName 为 `老爹`。
- Plugin 磁盘已移除 Core 拥有的 `ownerQQ` 与 `ownerName` 字段，未显式写入 `memory.resilient`，保持默认 Resilient 包装。

## 4. 来源清理与持久化

- 迁移快照在 POST 回执、Core GET、policy/touched/revision 比较和 Plugin 落盘全部成功后才删除。
- 当前 `config-migration-snapshot.json` 不存在，不存在未完成迁移来源。
- Core 与 Web 分别重启后，Revision、身份和策略保持连续，证明配置真源持久化成功。

## 5. 安全边界

- 未把 Token、Cookie、真实 QQ 号或策略正文写入证据报告。
- 未使用旧数据库覆盖上线期间数据； memories/episodes/persons/evidence 计数保持不变。
- 未触发真实 QQ 消息、遗忘或外部发布。

## 6. 证据

- `Backups/V1-R1-PRODUCTION-DEPLOY-001-20261129/evidence/CONFIG-MIGRATION.json`
- `Backups/V1-R1-PRODUCTION-DEPLOY-001-20261129/evidence/MIGRATION-FIELD-COMPARISON.json`
- `Backups/V1-R1-PRODUCTION-DEPLOY-001-20261129/evidence/RESTART-RECOVERY.json`
- `Backups/V1-R1-PRODUCTION-DEPLOY-001-20261129/evidence/LIVE-READONLY-ACCEPTANCE.json`
