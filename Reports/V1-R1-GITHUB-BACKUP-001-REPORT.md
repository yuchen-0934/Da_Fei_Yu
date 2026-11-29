# V1-R1 GitHub 备份验证报告

**任务编号：** `V1-R1-PRODUCTION-DEPLOY-001`  
**日期：** 2026-11-29（Asia/Shanghai）  
**状态：** `GITHUB_BACKUP_VERIFIED`

## 1. 推送

- 仓库：`https://github.com/yuchen-0934/Da_Fei_Yu.git`（Private）
- 分支：`main`
- 推送方式：普通快进，无 force、无 Tag 移动、无历史重写。
- 推送前：`35828ca89c7515e69a0d000354343742d7581a33`
- 推送后：`64363145aef6f8dec1338fbfbae2504caf0dcb70`
- `git ls-remote origin refs/heads/main` 与本地推送 Commit 一致。

## 2. 独立远端 Clone

独立 Clone 到 `D:/DaFeiYu/Backups/V1-R1-PRODUCTION-DEPLOY-001-20261129/remote-clone`，核验结果：

| 项目 | 结果 |
|---|---|
| Clone HEAD | `64363145aef6f8dec1338fbfbae2504caf0dcb70` |
| Plugin 子树 Tree | `0b3f1e6a7f1562b8bd33b005ec3713a955444fad` |
| Core 子树 Tree | `2deee000e2813cdfea981faba6e8364215614bb1` |
| Authority Manifest | 与本地权威文件逐字节一致 |
| 4 份生产报告 | 与本地逐字节一致 |
| 生产证据目录 | 与本地逐文件一致 |
| `git fsck --full` | PASS |
| 工作树 | Clean |

## 3. Bundle 与安全扫描

- R1 Plugin Bundle SHA256：`af89e18ebe4d45cd15f83302f22750f4175d75dcc1dabdca4b709ac7f496f2d0`，与封存 Manifest 一致。
- `git bundle verify`：PASS，28 refs，完整历史，R1 Tag 对象 `9cb847fa5ac70d38bb9410e633fcf8b7d49dbc0d` 存在。
- 新增报告、证据与 Authority Manifest 扫描：未发现 Token、Cookie、Bearer 凭据、真实 QQ 号或 Secret 赋值。
- 未推送生产数据库、DPAPI 密文、原始隐私状态、Plugin/Core 明文配置或临时启动 URL。

## 4. 证据

- `Backups/V1-R1-PRODUCTION-DEPLOY-001-20261129/evidence/GITHUB-BACKUP-VERIFICATION.json`
- `Manifests/v1-r1-production-2026-11-29/evidence/GITHUB-BACKUP-VERIFICATION.json`
