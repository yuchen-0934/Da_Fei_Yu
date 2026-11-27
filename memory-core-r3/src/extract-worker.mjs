// M3 提取工作进程 —— 独立进程，与 memory-core 服务只通过 HTTP API 对话。
// 架构铁律（设计 M3）：
//   · 本进程跑 LLM、产候选；**从不 import store/db，从不打开 SQLite**；
//   · 写入只有两条路：POST /v1/event（证据，append-only 幂等）与 POST /v1/propose（候选）；
//   · 能否入库由核心侧 policy/gates 决定；extract-worker 令牌没有 confirm:auto → 候选一律 pending（影子期不绕审核）；
//   · 幂等三层：文件水位（做完的文件跳过）+ 事件幂等（同 ref 同 ts 同文 → 同 id）+ 核心去重（同域相似度/同文）。
// 用法：
//   node --no-warnings src/extract-worker.mjs [--dry-run] [--llm stub|http] [--file <name>] [--config <path>]
import { readFileSync, readdirSync, existsSync, writeFileSync, renameSync, mkdirSync, statSync } from 'node:fs'
import { resolve, join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { loadConfig } from './config.js'
import { createLLM } from './llm.js'
import { SYSTEM_PROMPT, buildChunkPrompt, parseCandidates, chatMetaFromChatId, refOf } from './extract.js'
import { assertArgvSafe, assertProductionFree } from './runtime-safety.js'

const HERE = dirname(fileURLToPath(import.meta.url))

/** 读一个目录里的 *.jsonl（不存在返回 []）。 */
function listFiles(dir, dirLabel) {
  if (!existsSync(dir)) return []
  return readdirSync(dir).filter((f) => f.endsWith('.jsonl')).sort()
    .map((f) => ({ dir, dirLabel, file: f, key: `${dirLabel}/${f}` }))
}

/** 载入水位状态（文件级 done + chunk 级进度）。 */
function loadState(path) {
  try {
    const s = JSON.parse(readFileSync(path, 'utf8'))
    // v2：行级水位 state.files[key]={lines:N}（M4）；旧 v1 形状（doneFiles/progress）直接弃用重跑（幂等兜底）
    if (s && typeof s === 'object' && s.version === 2) return { version: 2, files: s.files || {}, runs: s.runs || 0 }
  } catch {}
  return { version: 2, files: {}, runs: 0 }
}

function saveState(path, state) {
  mkdirSync(dirname(path), { recursive: true })
  const tmp = path + '.tmp'
  writeFileSync(tmp, JSON.stringify(state, null, 2), 'utf8')
  renameSync(tmp, path)
}

/**
 * 跑一轮提取。全部依赖注入，便于测试（llm 可用假的，apiBase 指向临时服务）。
 * @returns summary
 */
export async function runWorker({
  cfg, apiBase, llm, dryRun = false, statePath, chatlogDirs, log = console.log, onlyFile = null,
}) {
  const token = cfg.callers['extract-worker']?.token
  if (!token) throw new Error('配置缺少 extract-worker 令牌')
  const ex = cfg.extract || {}
  const chunkLines = ex.chunkLines || 80
  const maxCand = ex.maxCandidates || 12
  const state = loadState(statePath)
  state.runs++

  const post = async (path, body) => {
    const res = await fetch(apiBase + path, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(30_000),
    })
    let json = null
    try { json = await res.json() } catch {}
    return { status: res.status, json }
  }

  const summary = {
    at: Date.now(), dryRun, llm: llm.kind, files: 0, skippedDone: 0, chunks: 0,
    events: 0, eventDup: 0, candidates: 0, dropped: 0,
    proposed: { pending: 0, auto_confirmed: 0, deduped: 0, gate_rejected: 0 },
    errors: [],
  }

  const files = chatlogDirs.flatMap(({ dir, dirLabel }) => listFiles(dir, dirLabel))
  for (const f of files) {
    if (onlyFile && f.file !== onlyFile) continue
    const r = await processFile(f, { cfg, ex, chunkLines, maxCand, llm, dryRun, post, state, statePath, summary, log })
    if (r === 'skipped') { summary.skippedDone++; continue }
    summary.files++
    if (r !== true) {
      // 该文件中止：行级水位停在已完整处理的行数，下次从这里续跑（重复部分靠事件幂等+候选去重兜底）
      summary.errors.push(`${f.key} 未完成（行级水位已保存，下次从第 ${(state.files[f.key]?.lines || 0) + 1} 行续跑）`)
      break // 文件按序处理，一个失败即停本轮（避免坏文件无限消耗）
    }
    // 完成水位在 processFile 内落盘（含干跑判定）
  }

  if (!dryRun) saveState(statePath, state) // 干跑不落盘：内存里的水位变更一并丢弃
  return summary
}

/**
 * 处理单个文件（M4 行级水位）：
 *   水位 = state.files[key].lines = 已完整处理的**原始行数**；
 *   每轮只处理水位之后的尾部 → 文件当天增长可续跑、不丢后续消息；
 *   文件被修正/缩短（rawTotal < 水位）→ 归零全量重跑（幂等兜底），绝不静默跳过未处理行。
 * 返回 'skipped'（无新行）| true（完成）| false（中止）。
 */
async function processFile(f, ctx) {
  const { cfg, chunkLines, maxCand, llm, dryRun, post, state, statePath, summary, log } = ctx
  let raw
  try {
    raw = readFileSync(join(f.dir, f.file), 'utf8').split(/\r?\n/)
  } catch (e) {
    summary.errors.push(`${f.key} 读取失败：${e.message}`)
    return false
  }
  const rawTotal = raw.length
  let done = Number(state.files[f.key]?.lines || 0)
  if (done > rawTotal) done = 0 // 文件缩短/被修正 → 全量重跑（幂等兜底）
  if (done >= rawTotal) return 'skipped'
  let fileMtime = Date.now()
  try { fileMtime = statSync(join(f.dir, f.file)).mtimeMs } catch {}

  // 尾部行解析（保留原始行号 i → ref 与 extract.refOf 对齐，M3 口径）
  const lines = []
  for (let i = done; i < rawTotal; i++) {
    try {
      const j = JSON.parse(raw[i])
      if (j && typeof j.text === 'string') {
        lines.push({ n: i, t: Number(j.t) || fileMtime, chatId: String(j.chatId || ''), who: String(j.who || 'peer'), text: j.text.slice(0, 500), ref: refOf(f.dirLabel, f.file, i) })
      }
    } catch { /* 坏行跳过（流水文件允许个别坏行），行号仍占位 */ }
  }
  if (!lines.length) {
    if (!dryRun) { state.files[f.key] = { lines: rawTotal }; saveState(statePath, state) }
    return true // 尾部只有坏行/空行 → 推进水位视为完成
  }

  // 按 chatId 分组、按原顺序切 chunk（80 行/块，与原整理口径一致）
  const groups = new Map()
  for (const l of lines) {
    if (!groups.has(l.chatId)) groups.set(l.chatId, [])
    groups.get(l.chatId).push(l)
  }
  const chunks = []
  for (const [chatId, ls] of groups) {
    for (let i = 0; i < ls.length; i += chunkLines) {
      chunks.push({ chatId, lines: ls.slice(i, i + chunkLines) })
    }
  }

  for (const { chatId, lines: cl } of chunks) {
    const meta = chatMetaFromChatId(chatId)
    try {
      // 1) 证据先行：整块落证据库（幂等主键 ref+全文，重复跑返回 duplicate）
      if (!dryRun) {
        for (const l of cl) {
          const ev = await post('/v1/event', {
            event: l.who === 'bot' ? 'message.sent' : 'message.received',
            chat: meta, ts: l.t, evidenceRef: l.ref,
            payload: { text: l.text, who: l.who },
          })
          if (ev.status >= 500 || ev.status === 401 || ev.status === 404) {
            summary.errors.push(`event ${ev.status} @${l.ref}`)
            return false // 水位停在 done（行级），下次续跑
          }
          if (ev.json?.duplicate) summary.eventDup++; else summary.events++
        }
      }
      // 2) LLM 提取（失败 → 本文件中止，行级水位不变）
      const rawOut = await llm.ask(SYSTEM_PROMPT, buildChunkPrompt(cl))
      const { candidates, dropped, errors } = parseCandidates(rawOut, cl)
      summary.dropped += dropped
      if (errors.length && dropped) summary.errors.push(...errors.slice(0, 3).map((e) => `${f.key}: ${e}`))
      // 3) 提交候选（上限保护）；4xx=闸门拒绝属正常结果继续，5xx/401=链路故障中止
      for (const c of candidates.slice(0, maxCand)) {
        summary.candidates++
        if (dryRun) { summary.proposed.pending++; continue }
        const r = await post('/v1/propose', {
          text: c.text, kind: c.kind, about: c.about, aboutName: c.aboutName,
          tags: c.tags, importance: c.importance, occurredAt: c.occurredAt,
          evidence: c.evidence, chat: meta, chatId,
        })
        if (r.status >= 500 || r.status === 401 || r.status === 404) {
          summary.errors.push(`propose ${r.status} @${f.key}`)
          return false // 行级水位不变，下次续跑
        }
        const st = r.json?.status || (r.json?.deduped ? 'deduped' : 'rejected')
        if (st in summary.proposed) summary.proposed[st]++
        else summary.proposed.gate_rejected++
        if (r.json?.ok === false && st === 'rejected') summary.errors.push(`gate: ${r.json.error}`)
      }
      summary.chunks++
    } catch (e) {
      summary.errors.push(`chunk @${f.key}: ${e.message}`)
      return false // 行级水位不变（停在已完整处理的行数），下轮重试尾部
    }
  }
  if (!dryRun) { state.files[f.key] = { lines: rawTotal }; saveState(statePath, state) }
  log(`[extract] ${f.key} 完成：${chunks.length} chunks`)
  return true
}

// ---------- CLI ----------
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2)
  // R3 永久研发隔离：CLI 显式生产路径 / 生产端口（如 --base http://127.0.0.1:7921）一律拒绝
  assertArgvSafe(args)
  const flag = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : null }
  const cfg = loadConfig(flag('--config') || undefined)
  const llmOverride = flag('--llm')
  const llm = llmOverride ? createLLM({ llm: { ...(cfg.llm || {}), type: llmOverride } }) : createLLM(cfg)
  const apiBase = flag('--base') || `http://${cfg.host || '127.0.0.1'}:${cfg.port}`
  const statePath = resolve(cfg.root, cfg.extract?.stateFile || 'data/extract-worker-state.json')
  const dirs = [
    { dir: cfg.source.chatlogDir, dirLabel: 'chatlog' },
    ...(cfg.extract?.chatlogArchiveDir ? [{ dir: cfg.extract.chatlogArchiveDir, dirLabel: 'chatlog-archive' }] : []),
  ]
  // 数据源 / 抽取归档 / 状态文件 / Core 基址不得指向生产（Fail-Closed）
  assertProductionFree('extract-worker', [apiBase, statePath, ...dirs.map((d) => d.dir)])
  const dryRun = args.includes('--dry-run')
  try {
    const s = await runWorker({ cfg, apiBase, llm, dryRun, statePath, chatlogDirs: dirs, onlyFile: flag('--file') })
    console.log('[extract] 完成：', JSON.stringify(s, null, 2))
    process.exit(s.errors.length && !s.files ? 1 : 0)
  } catch (e) {
    console.error('[extract] 失败：', e.message)
    process.exit(1)
  }
}
