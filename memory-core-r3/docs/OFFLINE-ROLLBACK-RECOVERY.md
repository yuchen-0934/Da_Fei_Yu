# SQLite Rollback Journal 异常离线恢复指引 (SOP)

**适用场景**：当 `memory-core` 启动或维护工具报错 `AUTHORITATIVE_DB_ROLLBACK_JOURNAL_PRESENT`（检测到权威数据库目录下存在 `-journal` 文件）时。

> [!CAUTION]
> **绝对红线**：
> 1. **严禁**直接删除、重命名或就地覆盖 `${dbPath}-journal`！
> 2. **严禁**在源生产目录直接使用任何 SQLite 引擎（包括 CLI、GUI 工具或 Node 脚本）打开源数据库——SQLite 引擎会在打开时自动执行不可信回滚并就地删除 journal，导致证据与脏事务现场被破坏！
> 3. **严禁**自动无人工干预恢复生产库。

---

## 六步标准离线恢复流程

### 第一步：现场封存（保留原始数据库和所有日志）
1. 立即停止对生产目录的所有访问进程。
2. 确认现场文件集合：
   - `memory-core.db`
   - `memory-core.db-journal`
   - `memory-core.db-wal`（若存在）
   - `memory-core.db-shm`（若存在）
3. 计算并记录现场所有相关文件的初始 SHA256 哈希值与字节大小，写入应急处置日志。

### 第二步：冷备份留档（全量物理复制）
1. 创建带时间戳的专用离线处置沙盒目录（如 `D:\DaFeiYu\Runtime\incident-backups\YYYYMMDD-HHMMSS\`）。
2. 将源目录下的 `.db`、`-journal`、`-wal`、`-shm` 全量位对位复制至该应急目录。
3. 对比源文件与冷备副本哈希，确保完全一致。

### 第三步：隔离副本回滚（只在隔离沙盒内执行）
1. 在独立的临时沙盒环境（如系统临时目录或独立的开发目录）中，准备一份冷备的副本。
2. 在**隔离副本**上，通过受控的 SQLite 连接打开数据库，触发 SQLite 内部的 Rollback Recovery：
   ```bash
   # 仅在隔离副本目录操作，绝不在生产目录操作！
   node -e "const { DatabaseSync } = require('node:sqlite'); const db = new DatabaseSync('sandbox/memory-core.db'); db.close();"
   ```
3. 观察隔离副本目录：`-journal` 文件应在回滚完成后由 SQLite 引擎正常清理，回滚后的数据落盘至副本 `sandbox/memory-core.db`。

### 第四步：完整性、Schema 与身份核验
在隔离副本上执行深度一致性断言：
1. **完整性校验**：
   ```sql
   PRAGMA integrity_check;
   PRAGMA foreign_key_check;
   ```
   必须返回 `ok` 且外键约束无冲突。
2. **Schema 结构与关键列校验**：
   运行 `src/db.js` 中的 `checkSchemaCompatibility(db)`，确认 13 张核心表及关键列（如 `token_budget_ledger.tokens_consumed`、`inquiries.topic` 等）完好无损。
3. **数字身份与底色公理核验**：
   - 校验 `meta.identity_id` 存在且与权威配置完全一致；
   - 校验 `P0` 价值公理及底色锚点特质（`traits.js` / `value-guard.js`）逐项完好。

### 第五步：已提交数据与事务差异对比
1. 对比隔离恢复前后数据库的记录计数与最近提交记录：
   - 检查 `memories`、`episodes`、`evidence`、`audit_log` 的最后若干条记录；
   - 确认回滚掉的是否确为未完成的脏事务，已提交的合法事务是否完整保留；
   - 形成完整的差异审计对照报告（包含丢失/回滚的未决事务分析）。

### 第六步：人工终审与受控恢复
1. 将差异对照报告提交系统负责人（主人）进行明确书面批准。
2. 未获批准前，生产服务继续保持停机保护状态。
3. 获得明确授权后：
   - 取得跨进程排他维护锁 `acquireInstanceLock(dataDir)`；
   - 将验证无误的隔离恢复文件以原子方式替换至生产目录；
   - 启动服务，核验 `GET /health` 响应与实例指纹；
   - 归档应急恢复日志与初始冷备份。
