# AURABOT-COMPACTION-ROOTCAUSE-001 调查与修复报告

## 1. 本次故障的真实根因是什么？

2026-11-27 11:59–12:00，QQ 私聊 `private:<OWNER_QQ>`（DSH 会话 `session-92077826-7b2f-4077-9919-aa061af2c662`）在 `324` 轮对话过程中共发生 `0` 次压缩，Turn 321 token 从 `499,744` 增长至 `500,458` 后，Turn 322–324 连续触发 `TURN_CONTEXT_LIMIT_EXCEEDED` 并向 QQ 返回误导性提示 `[系统提示] 上下文压缩后仍超过 500K 上限，本轮已中止。`。实际底层根因有三层叠加：

1. **`cordis.patch.yml` 压缩阈值配置失效（核心配置错误）**：
   - 插件在 `agentPresets` 三个预设上为 `@deepseek-ai/dsh-compaction-basic` 配置了 `maxTokens: 500000, headroomTokens: 30000, thresholdRatio: 0.94`。
   - 核对 DSH `dsh-compaction-basic/lib/index.js` `resolveCompactSpec()` 真实源码：`config.maxTokens` 仅是压缩摘要 LLM 输出上限，与上下文窗口无关；实际触发压缩阈值取 `min(contextWindow * thresholdRatio, contextWindow - reservedCompletionTokens - headroomTokens)`。
   - 在生产 `deepseek-account / deepseek-flash`（`contextWindow = 1,048,576`, `maxTokens = 256,000`）下，实际压缩阈值高达 **`762,576`**，因此 470K 时 DSH 原生压缩**从未触发**。
2. **`host.js` 卸载压缩接管且执行顺序反向**：
   - `host.js` 在 `agent/pre-step` 中先调用 `circuitBreakers.beforeStep()` 再执行 `await next()`，且 `compactionHandler` 为 `null`（`agent.compactNow` 不存在，真正的 `BasicCompactionEngine` 与 `ToolResultPruner` 安装在各自 preset 隔离 Cordis 作用域中）。
   - 结果导致 `470K–500K`（如 `499,744`）被直接放行给不会在 470K 触发的 DSH，一旦跨过 `500,000`（`500,458`）即在 `next()` 前被直接熔断报错 `COMPACTION_UNAVAILABLE`（`完整上下文 500458 已达 500000 上限，且未挂载可用压缩引擎`）。
3. **错误文案掩盖真实异常 + 单步增量估算缺失**：
   - `llm-circuit-breakers.js` 与 `hub.js` 将 `COMPACTION_UNAVAILABLE`、`COMPACTION_FAILED`、`METER_FAULT` 统统以 `TURN_CONTEXT_LIMIT_EXCEEDED` 文案伪装为“上下文压缩后仍超过 500K 上限”。
   - 同时 `projectedTurnInput` 在 `contextTokens > 0` 时未累加本步新增入站估算，使接近 500K 的回合跨限后才拦截。

---

## 2. 为什么之前修过仍然复发？

工程上反复复发的原因有四点：
1. **以“模拟通过”代替“真实 DSH 运行时验证”**：`COMPACTION-RESTORE-001`（`R5`）报告已明确标出 `470K_COMPACTION_VERIFIED: PARTIAL` 与 `REAL_DSH_INTEGRATION_VERIFIED: PARTIAL`，但仍采用仅测 `beforeStep` Mock Handler 的单元测试放行发布，从未在真实 DSH `AgentLoop + TokenMeter + BasicCompactionEngine`（`1,048,576` 上下文窗口 + preset 隔离作用域）下验证 470K 是否真能触发压缩。
2. **未核对 DSH 上游真实源码契约**：长期误把 `dsh-compaction-basic` 的 `maxTokens` 当作 500K 上下文预算，也未核对 `dsh-agent-preset-registry` 通过 `serviceFor(agent, 'compaction')` 获取隔离作用域服务的机制。
3. **缺少从 `470K 触发 -> 压缩替换 -> 重新计量 -> 恢复回复` 的端到端发布门禁测试**。
4. **Desktop UI-only 与 Web 单一 Runtime 切换未改变压缩代码**，只是延续并暴露了原有 `ui-recovery` 分支中的配置与接线问题。

---

## 3. 哪些历史修复实际生效，哪些失效？

| 历史修复 / 提交 | 实际状态 | 核对结论 |
| :--- | :--- | :--- |
| `RUNTIME-FIX-003` / `dsh-agent-loop` + `dsh-token-meter` | **部分生效** | Meter 真实计量与 `preStep` 拦截框架有效，但未接入 preset 隔离压缩引擎 |
| DSH R3.2.4 / R3.2.5（`0.2.1-rc.2`） | **能力就绪但未触发** | `BasicCompactionEngine` / `ToolResultPruner` / `JsonlSessionPersistence` 在 DSH 自身有效，但被错误配置阈值 `762,576` 屏蔽 |
| `REPLY-RESTORE-002 / 003` | **生效** | 回复连续性与多 Step `steer`/工具出站门禁保留有效 |
| `COMPACTION-RESTORE-001` (`6229407`) | **失效（核心回归源）** | 移除 `canaryCompactionHandler` 并把阈值盲目交给未校准的 DSH 配置，导致 `compactionHandler=null` |
| `COMPACTION-RESTORE-002` (`b2ec972`) | **未闭环** | 增加 `470K–500K` pass-through，但下游 DSH 并未在 470K 压缩，使会话稳定滑过 500K 后硬死 |
| `61ba02e` | **生效** | `/forget` E2E 测试资产保留有效 |
| `d885517` (`1.1.28-ui-recovery.1`) | **架构生效、压缩缺陷继承** | Desktop `uiOnly`（`43120`）+ Web 唯一全功能 Runtime（`43121`）+ 单 OneBot（`3001`）正常工作，但原封不动继承了上述压缩缺陷 |

---

## 4. 本次修改了什么？

在基于权威提交 `d885517` 的干净分支 `fix/compaction-rootcause-001`（commit `409a892`，tag `v1.1.28-compaction.2`）完成最小闭环修复：

1. [cordis.patch.yml](file:///D:/DaFeiYu/Source-Code/Aurabot-Core/canonical/dsh-aurabot-qq/cordis.patch.yml)：将 3 个 preset 的 `@deepseek-ai/dsh-compaction-basic` 配置校准为 `maxTokens: 16384`、`headroomTokens: 30000`、`thresholdRatio: 0.448`（1M 窗口下约 `469,762` 触发）、`retainRatio: 0.10`。
2. [compaction-bridge.js](file:///D:/DaFeiYu/Runtime/releases/dsh-aurabot-qq-1.1.28-compaction.2/src/chat/compaction-bridge.js)（新增）：通过 DSH 官方 `agentPresets.serviceFor(agent, 'compaction' | 'toolResultPruner')` 桥接当前 agent 所在隔离作用域的真实原生组件；按 tool-call/result 配对平衡原则依次执行 `ToolResultPruner` 裁剪、`BasicCompactionEngine.compactRegion` 摘要与 JSONL 替换、必要时 `retainTokens=0` 溢出收敛，并在压缩后立即调用 `TokenMeter.measure(agent.session)` 重新计量。
3. [host.js](file:///D:/DaFeiYu/Runtime/releases/dsh-aurabot-qq-1.1.28-compaction.2/src/host.js)：在 `agent/pre-step` 中改为先 `await next()` 再执行 `circuitBreakers.beforeStep`（避免与 DSH 原生步前压缩竞态），传入 `readContextTokens()` 的 `meterError` 捕获以及 `dshCompactionBridge`（若当前作用域确实未挂载压缩服务则明确传 `null` 触发 `COMPACTION_UNAVAILABLE`）。
4. [llm-circuit-breakers.js](file:///D:/DaFeiYu/Runtime/releases/dsh-aurabot-qq-1.1.28-compaction.2/src/security/llm-circuit-breakers.js)：修复 `meterInvalid` Fail-Closed 为 `METER_FAULT`；修正 `projectedTurnInput = safeContextTokens > 0 ? safeContextTokens + estimated : st.turnInputTokens + estimated`；保留 `abortSubReason` 明确区分 `METER_FAULT`、`COMPACTION_UNAVAILABLE`、`COMPACTION_FAILED` 与 `MAX_TURN_INPUT_TOKENS`；维持 `500K` 硬安全门禁不放开。
5. [hub.js](file:///D:/DaFeiYu/Runtime/releases/dsh-aurabot-qq-1.1.28-compaction.2/src/chat/hub.js)：准确返回不同 `subReason` 的失败提示；在已尝试真实压缩后仍不可压缩超限（`MAX_TURN_INPUT_TOKENS`）时执行受控会话恢复（`resetChat` 归档超大 DSH 会话并保留 `saidElsewhere` 连续性摘要，不删长期记忆与人格）。
6. [test-compaction-e2e-dsh.mjs](file:///D:/DaFeiYu/Runtime/releases/dsh-aurabot-qq-1.1.28-compaction.2/test/test-compaction-e2e-dsh.mjs)（新增）：接入真实 DSH `Cordis + AgentLoop + TokenMeter + BasicCompactionEngine + ToolResultPruner + JsonlSessionPersistence`（本地 Mock DeepSeek Adapter，零真实外联）构建 9 项 E2E 回归测试并纳入 `npm test`。

---

## 5. 真实失败会话是否恢复？

- **完整隔离实盘演练通过（真实生产失败会话副本）**：
  - 直接拷贝生产失败文件 `session-92077826-7b2f-4077-9919-aa061af2c662/session.v4.jsonl.zstd` 至隔离临时目录并恢复会话（配置与生产 `cordis.patch.yml` 及 `1,048,576 / 256,000` 模型参数一致，使用本地 Mock DeepSeek 推理响应、零真实 QQ/API 发送）：
  - 演练前：`beforeTokens = 500,458`、`beforeSurface = 207,984`。
  - 触发自动修复链：`ToolResultPruner` 裁剪 2 条工具结果（`500,458 -> 494,440`） -> `BasicCompactionEngine.compactRegion(seq 11-2771)` 摘要并原子替换历史（`500,458 -> 344,270`） -> `TokenMeter` 重新计量（`projectedInput = 344,324 < 500,000`） -> 安全门禁放行（`allowed: true`）。
  - Turn 1 正常完成模型请求并结束回合（`chatCount = 1, turn/end = completed`）；紧接着注入 Turn 2，`afterTokens = 50,607` 直接正常完成回复（`chatCount = 2, turn/end = completed`）。
- **生产环境在线状态确认（未擅自向主人 QQ 发送探测消息）**：
  - 遵守不向真实 QQ 主动发测试消息的红线，未对主人 QQ 发出任何真实消息；原会话历史、Memory Core 数据库（`memories: 19, episodes: 70, p0Integrity.ok: true`）、人格及 `inbound-spool.jsonl` 均完整保留，Web Runtime 已切换生效，等待下一条真实消息到来即可自动触发压缩并恢复回复。

---

## 6. 如何保证以后版本更新不再遗漏压缩修复？

1. **真实 DSH E2E 已纳入默认发布测试门禁**：[test-compaction-e2e-dsh.mjs](file:///D:/DaFeiYu/Runtime/releases/dsh-aurabot-qq-1.1.28-compaction.2/test/test-compaction-e2e-dsh.mjs) 属于 `npm test`（`node --test test/test-*.mjs`）必跑套件，直接断言 `cordis.patch.yml` 阈值配置、470K 自动压缩、500,458 存量恢复、>=500K Fail-Closed、Meter 异常、压缩引擎缺失、`Jsonl` 重启恢复、多轮压缩与 Profile/参数切换（9/9 通过）。
2. **Git Bundle + Tag + Authority Manifest 三重继承锁定**：修复已在分支 `fix/compaction-rootcause-001`、Tag `v1.1.28-compaction.2`、Bundle 与 [AURABOT-AUTHORITY-MANIFEST.json](file:///D:/DaFeiYu/AURABOT-AUTHORITY-MANIFEST.json) 锁定唯一权威来源；旧回退配置 `maxTokens: 500000 / thresholdRatio: 0.94` 一旦再现将被门禁测试 0 号用例直接拦截。

---

## 7. 最终生产版本、Git Commit 和测试结果

- **生产部署版本**：`dsh-aurabot-qq@1.1.28-compaction.2`（`buildId: aurabot-qq-compaction-rootcause-001`）
- **生产加载路径**：`D:\DaFeiYu\Runtime\releases\dsh-aurabot-qq-1.1.28-compaction.2`（Web Profile Junction：`D:\DaFeiYu\Runtime\DSH-Prod\dsh-home\profiles\web\node_modules\dsh-aurabot-qq`）
- **已验证线上运行状态**：
  - Web Runtime (`PID 22764`, `127.0.0.1:43121`) 日志输出 `[FINGERPRINT] plugin_version=1.1.28-compaction.2 build_id=aurabot-qq-compaction-rootcause-001`；`QQ 网关：connected`。
  - OneBot (`127.0.0.1:3001`) 保持唯一 `Established` 连接；Memory Core (`127.0.0.1:7921`, `PID 6820`) `status=ok`；Desktop UI-only (`127.0.0.1:43120`, `PID 10696`) 保持运行不变。
  - 回滚备份：`D:\DaFeiYu\Backups\AURABOT-COMPACTION-ROOTCAUSE-001-20261127\`（已备份部署前 `web.package.json`、`desktop.package.json` 及原 Junction 目标）。
- **Git 与 Bundle 资产**：
  - 分支 / Tag：`fix/compaction-rootcause-001` / `v1.1.28-compaction.2`
  - Commit：`409a89229f0f18e40cd3fc6e01c78bbada367a5e`
  - Bundle：`D:\DaFeiYu\Manifests\authority-2026-11-27\bundles\dsh-aurabot-qq-compaction-rootcause-001.bundle`
  - SHA256：`BA7FC3CC5991CF28D2BC5F800045E38B0A8189E336F1E03A7EA92A22ED98723E`
- **最终测试结果**：
  - 从生产 Bundle 还原至同级目录拓扑并执行 `git fsck --no-progress` 通过；全量 `npm test`：**`160 PASS, 0 FAIL, 0 SKIP`**（含 `test-compaction-e2e-dsh.mjs` **9/9 PASS**、`test-canary-gate-fix.mjs` **10/10 PASS**）。
  - 生产真实会话 `session-92077826` 隔离副本演练：`**500,458 -> 494,440 (prune) -> 344,270 (compact)**`，Turn 1 & Turn 2（`50,607` tokens）均成功完成。
