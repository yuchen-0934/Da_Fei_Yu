// 数据目录、JSON 读写（UTF-8 无 BOM、先写临时文件再改名）。

import { randomUUID } from 'node:crypto'
import { rmSync, readFileSync, writeFileSync, mkdirSync, renameSync, existsSync } from 'node:fs'
import { join, dirname } from 'node:path'

export function dshHome() {
  const home = String(process.env.DSH_HOME || '').trim()
  if (!home) throw new Error('[DSH_HOME_REQUIRED] 必须显式设置 DSH_HOME，禁止回退用户目录')
  return home
}

/** 插件数据目录由 AURABOT_DATA_DIR 或显式 DSH_HOME 决定。 */
export function dataDir(...parts) {
  const base = process.env.AURABOT_DATA_DIR || join(dshHome(), 'plugins-data', 'aurabot')
  return join(base, ...parts)
}

export function ensureDir(p) {
  mkdirSync(p, { recursive: true })
  return p
}

export function readJson(file, fallback) {
  let text
  try {
    text = readFileSync(file, 'utf8')
  } catch (error) {
    // 读失败（含文件不存在）：不隔离——可能是暂时被锁或首次运行，隔离反而丢现场
    if (existsSync(file)) console.error(`[store] readJson 读取失败 ${file}: ${error.message}`)
    return typeof fallback === 'function' ? fallback() : fallback
  }
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1)
  try {
    return JSON.parse(text)
  } catch (error) {
    // F3 止损：解析失败必须留下痕迹——否则调用方拿到空对象后一 save 就把原文件覆盖成空库
    console.error(`[store] readJson 解析失败 ${file}: ${error.message}`)
    // F14 止损：解析失败 = 文件确实损坏，改名隔离，避免下一次 save 用空库覆盖掉现场
    try {
      const quarantine = `${file}.corrupt-${Date.now()}`
      renameSync(file, quarantine)
      console.error(`[store] 已把损坏文件隔离到 ${quarantine}（可从该副本或 memory-sync/backups/ 恢复）`)
    } catch (e) {
      console.error(`[store] 隔离损坏文件失败：${e.message}，请立即停写并人工备份 ${file}`)
    }
    return typeof fallback === 'function' ? fallback() : fallback
  }
}

export function writeJson(file, value) {
  ensureDir(dirname(file))
  const tmp = `${file}.tmp-${randomUUID()}`
  try {
    writeFileSync(tmp, JSON.stringify(value, null, 2), { encoding: 'utf8', flag: 'wx' })
    for (const delay of [10, 20, 40, 0]) {
      try {
        renameSync(tmp, file)
        return
      } catch (error) {
        // Windows scanners can briefly deny the atomic rename. Preserve the old file
        // and surface the failure if the lock does not clear within the retry budget.
        if (process.platform !== 'win32' || error.code !== 'EPERM' || delay === 0) throw error
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delay)
      }
    }
  } finally {
    rmSync(tmp, { force: true })
  }
}

export { existsSync }
