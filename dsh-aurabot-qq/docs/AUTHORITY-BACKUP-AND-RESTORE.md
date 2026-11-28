# 权威备份、Bundle 与 Release 对应关系

本页只描述脱敏源码与本地恢复资产，不包含 Token、Cookie、DPAPI 明文、生产数据库或会话内容。

## 权威基线

| 组件 | Canonical 提交 | Authority Tag | 本地 Bundle | 生产运行/发布资产 |
|---|---|---|---|---|
| Memory Core `0.1.0` | 见 `AURABOT-AUTHORITY-MANIFEST.json` | `aurabot-core-pre-v2-authority-2026-11-28` | `<DAFEIYU_ROOT>/Backups/AURABOT-PRE-V2-AUTHORITY-001-20261128/bundles/memory-core-r3-pre-v2-authority-20261128.bundle` | `<DAFEIYU_ROOT>/Runtime/MemoryCore-R3-Prod` |
| QQ Plugin `1.1.28-pre-v2-authority.1` | 见 `AURABOT-AUTHORITY-MANIFEST.json` | `aurabot-plugin-pre-v2-authority-2026-11-28-r1` | `<DAFEIYU_ROOT>/Backups/AURABOT-PRE-V2-AUTHORITY-001-20261128/bundles/dsh-aurabot-qq-pre-v2-authority-20261128-r1.bundle` | `<DAFEIYU_ROOT>/Runtime/releases/dsh-aurabot-qq-pre-v2-authority-20261128` |

GitHub 私有源码备份仓库以 `AURABOT-AUTHORITY-MANIFEST.json` 记录的 Pre-V2 Authority 快照为准；远端布局是 `memory-core-r3/` 与 `dsh-aurabot-qq/` 两个平铺子树。Bundle 文件、生产 DB/WAL/SHM、Secret、Runtime、Spool 和会话日志不在该源码备份中。

## 恢复顺序

1. 用 Bundle 或 GitHub 备份恢复对应 canonical 源码，核对提交与 Tag。
2. 在独立恢复目录执行 Core 与 Plugin 测试；真实 DSH 集成测试需显式设置 `DSH_MODULES_DIR`。
3. 生产数据库、WAL/SHM、Secret、DSH Home 与 Release/Junction 必须从本机受保护资产单独恢复，不能由源码 Bundle 生成。
4. 部署前重新核对 Authority Manifest、文件哈希、身份绑定和回滚资产；不得用开发 `dev` 分支直接替换生产 Runtime。

## 证据文件

- 本地权威索引：`<DAFEIYU_ROOT>/AURABOT-AUTHORITY-MANIFEST.json`
- GitHub 交付报告：`<DAFEIYU_ROOT>/Reports/AURABOT-GITHUB-AUTHORITY-BACKUP-001-REPORT.md`
- 源码快照：`<DAFEIYU_ROOT>/Manifests/SOURCE-BACKUP-SNAPSHOT.json`
- Bundle SHA256 与恢复结果见 Authority Manifest；GitHub Release 资产上传状态不在本轮声明范围内。

## 记忆计数口径

2026-11-28 只读快照：`active=19`、`archived=1`、`total=20`、`episodes.active=70`。Core `/health` 的 `counts.memories` 只统计 `status='active'`； portable export 统计全部状态。两者不是同一口径，不修改数据库或记忆正文。
