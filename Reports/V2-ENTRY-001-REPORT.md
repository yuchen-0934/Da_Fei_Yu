# V2-ENTRY-001 首里程碑交付报告

**任务：** V2-FORMAL-ENTRY-001 / V2-ENTRY-001 milestone 1
**开发状态：** `V2_DEVELOPMENT_STARTED`（仅 Plugin `dev`）
**最终裁决：** `HOLD_PRODUCTION_CORE_DOWN`
**证据：** `D:\DaFeiYu\Reports\V2-ENTRY-001-EVIDENCE.json`

## 1. 结论

V2 首期边界已在隔离环境实现、测试并提交到 Plugin `dev`，没有修改 V1-R1 生产发布、生产 Junction、Memory Core、`host.js`、`hub.js`、Plugin `main` 或正式 Tag。

最终只读复核发现生产 Memory Core 已停止：`127.0.0.1:7921` 无监听，DSH 状态为 `stale/core-cache`，阻断原因为“Core 暂时离线或服务异常”。OneBot 仍连接、账号匹配、今日发送数为 0，未发送任何测试消息。因此本轮不能给出生产全绿结论；在 Core 恢复并重新通过只读验收前保持 `HOLD_PRODUCTION_CORE_DOWN`。

## 2. V1 冻结核对

- Plugin `main`：`fee243965d75cd40efe1d61e013ee22ede29aad8`
- Plugin Tree：`0b3f1e6a7f1562b8bd33b005ec3713a955444fad`
- Plugin 正式 Tag：`aurabot-plugin-v1-final-2026-11-29-r1`
- Memory Core：`75a0dc3a0cf9cdf431f2c20fdec32f5b71ef8dd4`
- Memory Core Tree：`2deee000e2813cdfea981faba6e8364215614bb1`
- Memory Core 正式 Tag：`aurabot-core-v1-final-2026-11-29`
- `src/host.js`、`src/chat/hub.js`、Core 源码均无改动；未创建正式 V2 Tag，未执行 `dev → main`。

## 3. 首期实现

- 第一人称内核只观察隐私最小化投影并提出意图，actor 服务端固定为 `self/aurabot`。
- Intent Bus 提供默认拒绝、1–24 小时限时授权、revision 冲突保护、epoch 撤销、在途 Abort、持久化读回和 Fail-Closed 降级。
- 内核与总线默认共享严格递增逻辑时钟，拒绝同一墙钟毫秒内先于撤销产生的旧意图，同时允许撤销后新建意图立即提交。
- 授权、撤销和意图裁决进入有界元数据审计；意图输入、返回正文、适配器错误消息不落盘。
- 首期唯一行动 `bili.read` 为匿名只读 GET，限制主机与路径、拒绝重定向、禁止 Cookie/登录/写入/播放流/视觉，返回清洗后的公开元数据。
- 新增内置 `governance` 模块及“治理”控制台，展示状态、权限投影、行为状态、模块边界、审计，并支持授权与立即撤销。
- 新增 V2 目标文档和 14 个模块的替换清单。

## 4. 验证证据

### 自动化

- V2 定向套件：**26/26 PASS**。
- Plugin 全量单元：**294/294 PASS**。
- 真实 DSH 集成：**13/13 PASS**。
- 外部运行时预检：**21/21 PASS**。
- 合计：**328/328 PASS，0 FAIL**。
- 全量输出 SHA256：`4b4ff065f77713c6bb876968ae32a913c23ce46205f29d9548c0985de1890b84`。
- JavaScript 语法、`package.json`、`git diff --check`、Secret/真实路径扫描均通过。

### 真实浏览器

在独立 `v2dev` Profile、`127.0.0.1:43122`、总开关关闭、试运行开启、Memory Core 未配置的隔离环境中完成：

- 治理页正常渲染，V2 版本与治理模块运行状态正确。
- 授权后 revision 增至 3，审计出现 `granted`。
- 撤销后 revision 增至 4、epoch 增至 2，审计出现 `revoked`，最终恢复默认拒绝。
- 浏览器未产生外部资源请求；未发送 QQ 消息。
- 已停止隔离 Web 与临时认证桥，关闭 43122/43123，删除临时权威人格副本和含启动令牌的开发日志。

## 5. 生产复核异常与边界

只读检查确认：

- DSH 生产状态接口仍返回 `ok=true`，V1 插件版本保持不变。
- Core 权威为 `stale`，来源为 `core-cache`，revision 仍存在。
- Core 端口 7921 无监听，`curl /health` 连接失败。
- OneBot 状态 `connected`，账号匹配，`sentToday=0`。
- 生产治理模块未加载，V2 未进入生产。

计划任务 `AurabotMemoryCoreService` 配置了 `StopOnIdleEnd=true`、空闲阈值 `PT10M`、`RestartOnIdle=false`；全栈 Supervisor 当前为 `Disabled`。这能解释 Core 在空闲后停止且不会自动恢复，但本轮未修改任务或重启服务。

## 6. 提交与备份

- Plugin `dev` 提交：`1ff9ccad083a85d295db46d0b7fd076346f483a9`
- Plugin Tree：`02b9d69e7d6272fb183b028200b18275d85e44a7`
- 提交后 Plugin 工作树干净。
- 报告、证据与 V2 文档已同步到私有 Monorepo；不推送 Plugin `main`，不移动正式 Tag。
- Monorepo `main`：`00af209c0db56566848c994672ad2f68ffd1e340`
- Monorepo Tree：`6e79b622b115115c1e35de5099f36d8766298233`
- 独立 GitHub Clone HEAD 与本地一致；Plugin 子树 Tree 为 `02b9d69e7d6272fb183b028200b18275d85e44a7`，Core 子树 Tree 为 `2deee000e2813cdfea981faba6e8364215614bb1`。
- `git fsck --full` PASS，报告/证据/Manifest 哈希 `4/4 MATCH`，状态 `GITHUB_BACKUP_VERIFIED`。

## 7. 待办与放行条件

1. 由主人明确授权后，仅恢复生产 Memory Core 服务；不得恢复旧数据库覆盖新数据。
2. 重新执行 Core `/health`、DSH `/state`、配置权威、命令、OneBot、BehaviorGate、遗忘屏障只读验收。
3. 生产 Core 恢复为 `core/core` 且无阻断后，才可将最终交付从 `HOLD_PRODUCTION_CORE_DOWN` 放行。
4. Backlog：`P2-BILI-FILTER-SHAPE`，V1 匿名 B 站刷新仍可能记录评论数组形状错误；V2 适配器已安全拒绝非数组评论载荷。
