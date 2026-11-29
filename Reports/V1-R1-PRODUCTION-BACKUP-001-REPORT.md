# V1-R1 生产备份与恢复演练报告

**任务编号：** `V1-R1-PRODUCTION-DEPLOY-001`  
**日期：** 2026-11-29（Asia/Shanghai）  
**备份根目录：** `D:/DaFeiYu/Backups/V1-R1-PRODUCTION-DEPLOY-001-20261129`  
**裁决：** `PASS`

## 1. 备份范围与保护

- 使用 SQLite Backup API 从生产只读连接生成一致性快照；原始 `.db`、`-wal`、`-shm` 另存为现场证据，但不把可能含未检查点 WAL 的原始副本当作恢复真源。
- 备份涵盖 `Config/Secrets`、Plugin/Core 配置、Web/Desktop Plugin 状态、Memory/Continuity、人格与 Core 身份、旧 Release、启动脚本、计划任务和 ACL。
- `Config/Secrets`、Plugin/Core 配置及 token 类文件使用当前 Windows 用户 DPAPI 加密；普通报告与 GitHub 不写入明文 Secret。
- 备份目录设置 ACL 限制。15 个 DPAPI 文件均在内存中成功解密并验证为非空。

## 2. 一致性快照

| 项目 | 结果 |
|---|---|
| 快照路径 | `db/memory-core.pre-deploy-consistent.db` |
| 字节数 | `958464` |
| SHA256 | `203fe550d5c6aa477dfa663eb6b651e7c4a84512febf4b81e4d3784e782e481b` |
| 源库 `integrity_check` | `ok` |
| 快照 `integrity_check` | `ok` |
| 外键违规 | `0` |
| 身份存在 | `true` |

备份时计数：`memories=20`、`episodes=70`、`proposals=32`、`persons=2`、`evidence=47`、`audit_log=1461`。

## 3. 恢复演练

- 一致性快照隔离恢复：`integrity_check=ok`、外键违规 `0`，各表计数与快照一致，身份存在。
- Portable export/restore：`ok=true`，恢复完整性 `ok`，身份稳定，memories/episodes/evidence 计数前后一致。
- 新 Core Release 隔离启动：PID 匹配、`/health=ok`、P0 完整性通过、`/v1/config=200`、身份存在。
- 全部 `1084` 个备份清单文件重新校验字节数与 SHA256：`0` 个不一致。

## 4. 跳过项与回滚边界

- 唯一跳过文件：`D:/DaFeiYu/Config/Secrets/dsh-web-launch-url.txt`。
- 原因：运行中的 DSH 持有该临时启动 URL 文件锁；它不是持久权威资产，DSH 重启会重新生成并重新设置 ACL。
- 旧 Plugin Release、旧 Core Runtime 归档、Web/Desktop 回滚 Junction 和一致性数据库快照均保留。
- 本报告不包含任何 Token、Cookie、真实 QQ 号或解密后的配置正文。

## 5. 证据文件

- `BACKUP-SUMMARY.json`
- `BACKUP-MANIFEST.json`
- `evidence/DPAPI-VERIFICATION.json`
- `evidence/skipped-files.json`
- `restore-drill/portable-verification.json`
- `restore-drill/core-release-smoke.json`
