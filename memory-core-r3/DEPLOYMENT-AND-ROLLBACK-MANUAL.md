# Memory Core R3 生产交付物部署与回滚手册 (RC3)
**版本：v-b4.2-r3-prod-rc3 | 状态：SANDBOX_VERIFIED_CANDIDATE（仅供审查，未经主人明确授权严禁执行生产操作）**

---

## 零、前置安全红线（Fail-Closed 纪律）

1. **未获主人明确指令，严禁触碰在役生产环境**（`D:\DaFeiYu\Runtime\MemoryCore-R3-Prod\`、`D:\DaFeiYu\Runtime\Data\MemoryCore\`、`127.0.0.1:7921`、生产数据库与真实 QQ 连接）。
2. **严禁在生产库原位直接执行迁移**：必须先在中转工作副本完成 `migration-v2` 迁移与断言，核验一致后方可冷切换。
3. **数据库与代码成对发布、成对回滚**：切换前必须对在役代码与数据库打下原子冷备份。
4. **回滚严禁倒退至不安全版本**：严禁为了回滚而重新拉起存在隐私门禁 FAIL 的旧版本（如 `48000b5`）。若无兼容且通过隐私验收的版本，宁可停机等待，也绝不启动不安全版本。
5. **故障现场绝对留档**：故障数据库及其 `-wal` / `-shm` 文件严禁直接覆盖或物理删除，必须完整转移至独立故障归档目录。

---

## 一、生产环境与配置加载纪律

1. **显式指定配置原则 (`MC_CONFIG`)**：
   - 未来生产启动**必须显式设置环境变量 `MC_CONFIG`** 指向真实生产配置文件绝对路径（如 `MC_CONFIG=D:\DaFeiYu\Config\Secrets\memory-core-prod.json`）。
   - 严禁隐式回退或依赖 cwd 相对路径加载默认配置。
   - 生产环境强制监听 `127.0.0.1:7921`（由 `runtime-safety.js` 强制限制非本地监听，默认完全禁用 `external` 访问令牌）。
2. **启动与健康校验严禁假自证**：
   - 严禁仅凭访问 `http://127.0.0.1:7921/health` 返回 200 就断定启动成功。
   - **必须同时核对**：实际进程 PID、启动命令入参、配置加载路径 `configPath`、实际绑定的数据目录 `dataDirAbs` 以及端口号，确认是本次新拉起的实例，杜绝残留进程误判。
3. **业务策略真源 (`config-policy.json`)**：
   - 主人身份、人格选择、记忆、模型 / 推理、心情输入、主动行为、日记与权限策略保存在 Core 数据目录的 `config-policy.json`，不是第二套数据库，也不写入 Plugin 配置。
   - 文件损坏、Schema 不支持或字段非法时直接停机，禁止静默重建默认值。更新使用原子写入、写后读回和 revision 乐观并发校验。
   - `GET /v1/config` 要求 `context:read`，`POST /v1/config` 要求 `update` 且必须携带 `expectedRevision`；`external` 调用方一律拒绝。Secret 不属于策略文件，也不通过配置 API 返回明文。

---

## 二、标准发布流程（六步法）

### 步骤 1：停机与全量一致性冷备份（带校验）
在切换前停止在役进程，确保无活跃写者，执行原子冷备份并即刻校验完整性：
```powershell
# 1. 停止在役 Memory Core 服务进程
Stop-Process -Name "node" -ErrorAction SilentlyContinue

# 2. 创建带时间戳的发布前冷备份目录
$TIMESTAMP = (Get-Date -Format 'yyyyMMdd-HHmmss')
$BACKUP_DIR = "D:\DaFeiYu\Backups\pre-cutover-$TIMESTAMP"
New-Item -ItemType Directory -Force -Path "$BACKUP_DIR\code", "$BACKUP_DIR\data"

# 3. 完整保全在役代码与数据库（包含 .db、-wal、-shm 三件套）
Copy-Item -Recurse "D:\DaFeiYu\Runtime\MemoryCore-R3-Prod\*" "$BACKUP_DIR\code\"
Copy-Item "D:\DaFeiYu\Runtime\Data\MemoryCore\memory-core.db*" "$BACKUP_DIR\data\"

# 4. 立即对冷备份执行 PRAGMA integrity_check 校验
node -e "
import { DatabaseSync } from 'node:sqlite';
const db = new DatabaseSync('$BACKUP_DIR/data/memory-core.db');
const ic = db.prepare('PRAGMA integrity_check').all();
const fkc = db.prepare('PRAGMA foreign_key_check').all();
console.log('冷备份完整性核对:', ic, '外键核对:', fkc);
if (ic[0]?.integrity_check !== 'ok' || fkc.length > 0) process.exit(1);
"
Write-Host "发布前冷备份已固化且校验通过: $BACKUP_DIR"
```

### 步骤 2：在中转副本完成数据库 Schema 迁移
严禁直接对生产库原位执行迁移！在中转隔离副本中执行：
```powershell
$STAGING_DIR = "D:\DaFeiYu\Runtime\migration-staging"
New-Item -ItemType Directory -Force -Path $STAGING_DIR

# 将冷备份完整复制到中转目录
Copy-Item "$BACKUP_DIR\data\memory-core.db*" "$STAGING_DIR\"

# 先执行 dry-run 预检
node D:\DaFeiYu\Artifacts\memory-core-r3-prod-rc3\src\migration-v2.js --db "$STAGING_DIR\memory-core.db" --dry-run

# 确认无误后执行正式迁移与结构断言
node D:\DaFeiYu\Artifacts\memory-core-r3-prod-rc3\src\migration-v2.js --db "$STAGING_DIR\memory-core.db"
```

### 步骤 3：中转副本完整性与 26 张业务表核验
在覆盖生产前，对中转副本进行一致性检查（纳入全部 26 张业务表对账，排除 sqlite_sequence 内部对象）：
```powershell
node -e "
import { DatabaseSync } from 'node:sqlite';
const db = new DatabaseSync('$STAGING_DIR/memory-core.db');
const ic = db.prepare('PRAGMA integrity_check').all();
const fkc = db.prepare('PRAGMA foreign_key_check').all();
const tables = db.prepare('SELECT name FROM sqlite_master WHERE type = ? AND name NOT LIKE ? ORDER BY name').all('table', 'sqlite_%');
console.log('迁移后完整性:', ic[0]?.integrity_check, '外键错误数:', fkc.length, '业务表总数:', tables.length);
if (ic[0]?.integrity_check !== 'ok' || fkc.length > 0 || tables.length !== 26) process.exit(1);
"
```

### 步骤 4：部署独立 Artifact 代码到生产目录
```powershell
$PROD_DIR = "D:\DaFeiYu\Runtime\MemoryCore-R3-Prod"
# 同步 src/, config/, package.json 到生产目录
Copy-Item -Recurse -Force "D:\DaFeiYu\Artifacts\memory-core-r3-prod-rc3\src" "$PROD_DIR\"
Copy-Item -Force "D:\DaFeiYu\Artifacts\memory-core-r3-prod-rc3\package.json" "$PROD_DIR\"

# 预检：验证生产部署目录自检健康 (selfcheck)
node "$PROD_DIR\src\backup-v2.js" --root "$PROD_DIR" --selfcheck
```

### 步骤 5：冷切换已迁移数据库
```powershell
# 将中转验证完毕的数据库移入生产 data 目录
Move-Item -Force "$STAGING_DIR\memory-core.db" "$PROD_DIR\data\memory-core.db"
Remove-Item -Force "$STAGING_DIR" -Recurse
```

### 步骤 6：显式配置启动生产服务并严格验收
```powershell
# 必须显式传入 MC_CONFIG 环境变量
$env:MC_CONFIG = "D:\DaFeiYu\Config\Secrets\memory-core-prod.json"
$proc = Start-Process node -ArgumentList "src/main.js" -WorkingDirectory "$PROD_DIR" -PassThru

Start-Sleep -Seconds 2
$health = Invoke-RestMethod -Uri "http://127.0.0.1:7921/health"

# 严格核对实际 PID 与健康状态
if ($health.status -ne 'ok' -or $health.pid -ne $proc.Id) {
    Write-Error "服务启动校验失败：返回 PID ($($health.pid)) 与当前进程 ID ($($proc.Id)) 不匹配！"
    exit 1
}
Write-Host "生产服务成功启动于 127.0.0.1:7921，PID: $($proc.Id)"
```

---

## 三、简化冷备份回滚方案（无 CDC / 零重放引擎）

**架构裁决**：大肥鱼现阶段为个人单机 SQLite 运行系统，核心记忆规模小。采用**完整冷备份物理还原**为唯一可靠路径，**不开发、不依赖任何增量状态重放、CDC 或墓碑补偿引擎**。

### 1. 回滚触发条件
- 迁移后数据或业务逻辑异常；
- 启动后 `/health` 探针失败或 PID 无法核验；
- 隐私或记忆权限出现降级违规；
- 主人指令要求中止发布并复原。

### 2. 标准回滚执行五步骤
```powershell
# 步骤 1：立即停止写入入口与进程
Stop-Process -Name "node" -ErrorAction SilentlyContinue

# 步骤 2：故障数据库现场完整留档（严禁原地覆盖或删除！）
$INCIDENT_DIR = "D:\DaFeiYu\Backups\incident-archive-$(Get-Date -Format 'yyyyMMdd-HHmmss')"
New-Item -ItemType Directory -Force -Path $INCIDENT_DIR
Copy-Item "D:\DaFeiYu\Runtime\Data\MemoryCore\memory-core.db*" "$INCIDENT_DIR\"
Write-Host "故障数据库已完整安全归档至: $INCIDENT_DIR"

# 步骤 3：使用发布前验证通过的完整冷备份还原代码与数据库
Copy-Item -Recurse -Force "$BACKUP_DIR\code\*" "D:\DaFeiYu\Runtime\MemoryCore-R3-Prod\"
Copy-Item -Force "$BACKUP_DIR\data\memory-core.db*" "D:\DaFeiYu\Runtime\Data\MemoryCore\"

# 步骤 4：还原后完整性与行数对账核对
node -e "
import { DatabaseSync } from 'node:sqlite';
const db = new DatabaseSync('D:/DaFeiYu/Runtime/Data/MemoryCore/memory-core.db');
const ic = db.prepare('PRAGMA integrity_check').all();
const fkc = db.prepare('PRAGMA foreign_key_check').all();
const memCount = db.prepare('SELECT COUNT(*) as c FROM memories').get().c;
console.log('还原后数据库 integrity_check:', ic[0]?.integrity_check, 'FK Check:', fkc.length, 'Memories行数:', memCount);
if (ic[0]?.integrity_check !== 'ok' || fkc.length > 0) process.exit(1);
"

# 步骤 5：安全版本确认与服务恢复
# 注意：只有当发布前代码版本确认安全且通过隐私验收时方可恢复启动；
# 若旧版本存在隐私门禁问题（如 48000b5），必须保持服务停止，等待修复版，严禁拉起不安全版本！
$env:MC_CONFIG = "D:\DaFeiYu\Config\Secrets\memory-core-prod.json"
Start-Process node -ArgumentList "src/main.js" -WorkingDirectory "D:\DaFeiYu\Runtime\MemoryCore-R3-Prod"
```

### 3. 数据损失边界与人工补录机制
- **数据损失窗口**：自执行发布前冷备份时间点（`$BACKUP_DIR` 时间戳）至回滚完成期间，系统停止对外服务。
- **发布期间增量对话留档**：若在测试或短暂停留窗口内存在真实 QQ/OneBot 产生的新对话文本，从对应客户端原始文本日志（如 `raw-chatlog/`）中提取并留存到 `$INCIDENT_DIR\uncommitted-chat.txt`。
- **后续恢复方式**：后续在安全版本上线后，由主人人工审阅该文本文件，通过标准 `/remember` 或私聊补录指令录入，绝不通过未经校验的自动化脚本重放。

---

## 四、自检核对表

- [ ] 1. 生产操作是否获得主人书面明确授权？
- [ ] 2. `pre-cutover-*` 冷备份是否通过 `PRAGMA integrity_check` 与 `foreign_key_check`？
- [ ] 3. 中转副本是否完成 26 张业务表核对？
- [ ] 4. 生产启动是否显式指定 `MC_CONFIG`？
- [ ] 5. 健康检查是否核对实际 PID、端口（7921）与启动配置？
- [ ] 6. 回滚步骤是否明确、故障库归档目录是否独立留存？
