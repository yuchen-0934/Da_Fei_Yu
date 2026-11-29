# DaFeiYu（大肥鱼 / Aurabot）

DaFeiYu 是一个本地优先的个人 AI 伙伴运行时，包含 DSH QQ 插件、独立 SQLite Memory Core、隐私隔离、主动消息连续性和 Fail-Closed 配置权威。

## 当前状态

- **V1-R1 已正式终结**：`V1_FINALIZED`
- **生产运行正常**：`V1_PRODUCTION_OPERATIONAL`
- **唯一活动版本**：V1-R1；V2 活动开发已全部回退
- **开发暂停**：`PROJECT_DEVELOPMENT_PAUSED`、`NO_FURTHER_VERSION_DEVELOPMENT`
- 最终裁决：`PASS_WITH_BACKLOG`，仅保留 6 个非阻断 P2

## 权威基线

| 组件 | Commit | Tree | Tag |
|---|---|---|---|
| QQ Plugin | `fee243965d75cd40efe1d61e013ee22ede29aad8` | `0b3f1e6a7f1562b8bd33b005ec3713a955444fad` | `aurabot-plugin-v1-final-2026-11-29-r1` |
| Memory Core | `75a0dc3a0cf9cdf431f2c20fdec32f5b71ef8dd4` | `2deee000e2813cdfea981faba6e8364215614bb1` | `aurabot-core-v1-final-2026-11-29` |

正式 Release、逐文件哈希、Bundle 独立恢复与 GitHub Clone 验证见：

- `AURABOT-AUTHORITY-MANIFEST.json`
- `Reports/V1-PRODUCTION-RECOVERY-AND-FINALIZATION-001-REPORT.md`
- 本机恢复证据：`Backups/V1-PRODUCTION-RECOVERY-AND-FINALIZATION-001-20261129/evidence/`
- 本机历史归档：`D:\DaFeiYu-Archive\V1-FINALIZATION-001\`

## 仓库结构

```text
.
├── AGENTS.md
├── AURABOT-AUTHORITY-MANIFEST.json
├── README.md
├── start-project.cmd
├── config/
│   └── memory-core-prod.example.json
├── dsh-aurabot-qq/
├── memory-core-r3/
├── Manifests/
├── Reports/
└── scripts/
```

这是私有、脱敏的权威源码备份。生产 SQLite、DPAPI 凭据、QQ 会话日志、Spool 和运行状态不纳入 Git，必须按本机恢复流程单独配置。

## 独立恢复与验证

克隆到满足 Node.js 版本要求的 Windows 机器后：

```powershell
cd memory-core-r3
Copy-Item config\dev.json.example config\default.json
npm test
cd ../dsh-aurabot-qq
npm test
cd ..
```

生产启动必须显式设置唯一根目录；缺失、空值或错误值都会 Fail-Closed 拒绝启动：

```powershell
$env:DAFEIYU_ROOT = "D:\DaFeiYu"
.\start-project.cmd --check-only
```

## 安全与历史边界

- 私聊、群聊硬隔离；`PRIVATE_OWNER` 内容不得进入群聊或非主人私聊。
- Core 权威人格卡、SQLite 主库和必填配置异常时直接停机，不静默降级。
- 未授权不修改生产数据库、生产 Home、现役服务或真实 QQ/OneBot。
- 不清空或重建生产数据库，不用旧备份覆盖新数据，不直接改库绕过 Core。
- 不强推、不移动旧 Tag、不重写 GitHub 历史。
- V2 仅保存在不可变历史归档，不是活动分支、源码基线或生产版本。
