# V1-R1 生产验收报告

**任务编号：** `V1-R1-PRODUCTION-DEPLOY-001`  
**日期：** 2026-11-29（Asia/Shanghai）  
**裁决：** `PASS_WITH_BACKLOG`  
**状态：** `PRODUCTION_ACCEPTANCE_PASS`

## 1. 验收边界

- 验收对象为实际运行的 Web 生产栈：Memory Core R3、R1 Plugin、Resilient Client 默认包装、SnowLuma/OneBot。
- Desktop Junction 与 package link 已切换到 R1；Desktop 未启动，未扩大范围修改其运行配置。
- 未发送真实 QQ 测试消息，未删除记忆，未触发真实遗忘，未批量修改配置，未向外部平台发布内容。
- 命令、预算、遗忘和连续性中需要写入或删除的验证使用合成身份与隔离测试，不冒充生产写操作。

## 2. 核心与配置权威

| 检查 | 结果 |
|---|---|
| Core `/health` | `ok`，P0 完整性通过，监听 `127.0.0.1:7921` |
| Core `/v1/config` | HTTP 200，`authority=memory-core` |
| R1 Plugin | FINGERPRINT 指向 `dsh-aurabot-qq-v1-final-2026-11-29-r1` |
| Resilient 默认模式 | 未显式设置 `memory.resilient`；真实包装层正常提供 Core 配置读写 |
| 身份 | `aurabot-dafeiyu-core`，连续性 `active`，主人身份非空 |
| OneBot | `connected`，SnowLuma 监听 3000/3001/5099 |
| 数据库 | `integrity_check=ok`，外键违规 `0` |

## 3. 真实配置迁移

- 通过 DSH 认证交换后调用真实 `POST /aurabot/api/config/migrate`，HTTP 200，回执 `ok=true`。
- Revision 从 `105afa1a169acf17caa3e7ae3606022f034731935441c309f9fbfe71dbaa7c97` 更新为 `1b19865c8f3a1a1cf7689fe6c9bbe07bd3c267a38810b9338b66e9704d590950`。
- POST 后再次 GET Core 配置，authority、revision、policy 与 Plugin `/state` 读回一致。
- 将 DPAPI 备份中的迁移前 Plugin 配置在内存中解密，逐项比较 Core `touched` 的 74 个字段：`74/74` 一致，`0` 差异。
- `ownerProactiveEnabled`、`diaryPublishEnabled` 均恢复为 `true`；Plugin 磁盘旧 `ownerQQ`/`ownerName` 字段移除。
- 迁移快照仅在迁移成功与读回核验后删除；当前不存在未完成迁移来源。

## 4. 行为、命令与连续性

- 主动行为：BehaviorGate 开启，无在途操作、无活跃预留；当天主动发送计数为 0。
- 命令：实时 `GET /commands` 返回 24 条活跃命令，全部 `owner` 权限，无别名冲突、无退役命令，私聊/群聊 scope 正确；单元套件覆盖 `/budget`、`/unlock-budget`、`/remember`、`/health`、`/mood`、`/forget`、`/forget-retry`。
- 心情：实时值 `60`，`mood.json` 持久化；只读投影与不写回断言通过。
- 预算：实时账本 71 条记录均为 `SETTLED`，未进入只读模式，熔断原因为空；预算、重启与人工解锁测试通过。
- 遗忘：生产未执行；实时 pending 接口报告本地事件 0、Core pending 0、degraded 0；合成真实 Core 链路覆盖 ACL、墓碑、取消/审批、重启与失败矩阵。
- SpeakUp 连续性：状态跨重启保留；真实回执、`message_id` 幂等、主人私聊限定、重启恢复与共享消费逻辑测试通过。
- 隐私：Core 全套测试覆盖 `PRIVATE_OWNER`/`PUBLIC` 隔离、调用方 ACL 与 Fail-Closed；未访问或导出私人记忆正文。

## 5. 重启恢复与回滚

- Core：PID `15644 → 28396`，Revision 与身份保持不变。
- DSH Web：PID `14880 → 27188`，重新输出 R1 FINGERPRINT，OneBot 重连成功。
- 重启后心情、SpeakUp、日记状态连续；memories/episodes/persons/evidence 计数与备份时一致。
- 旧 Plugin Release、旧 Core Runtime 归档、Web/Desktop 回滚 Junction 均存在且入口语法检查通过。
- 一致性快照及备份清单全部 1084 个文件 SHA256 复核通过。

## 6. 回归结果

| 套件 | 结果 |
|---|---|
| Plugin Unit | 268 PASS / 0 FAIL |
| Plugin DSH Integration | 13 PASS / 0 FAIL |
| Plugin External Preflight | 21 PASS / 0 FAIL |
| Memory Core Full Suite | 302 PASS / 0 FAIL / 0 SKIP |

## 7. 非阻断 Backlog

- `P2-BILI-FILTER-SHAPE`：匿名 B 站刷新持续记录 `((intermediate value) || []).filter is not a function`。核心聊天、隐私隔离、配置权威与 OneBot 主链路健康，故不阻断 V1-R1；V2 应优先处理，因为初始外部探索复用匿名 B 站只读能力。

## 8. 证据

- `Backups/V1-R1-PRODUCTION-DEPLOY-001-20261129/evidence/CONFIG-MIGRATION.json`
- `Backups/V1-R1-PRODUCTION-DEPLOY-001-20261129/evidence/MIGRATION-FIELD-COMPARISON.json`
- `Backups/V1-R1-PRODUCTION-DEPLOY-001-20261129/evidence/RESTART-RECOVERY.json`
- `Backups/V1-R1-PRODUCTION-DEPLOY-001-20261129/evidence/RELEASE-VERIFICATION.json`
- `Backups/V1-R1-PRODUCTION-DEPLOY-001-20261129/evidence/PRODUCTION-ACCEPTANCE.json`
- `Backups/V1-R1-PRODUCTION-DEPLOY-001-20261129/evidence/LIVE-READONLY-ACCEPTANCE.json`
