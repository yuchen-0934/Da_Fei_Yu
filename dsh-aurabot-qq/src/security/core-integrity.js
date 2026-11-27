// AURABOT-RESTORE-002 / AURABOT-CORE-INTEGRITY-GUARD-001 (Rule G1 + G2)
// 核心人格启动前完整性校验。
//
// 背景（AURABOT-RESTORE-B0 独立审计 C-06 / B-02）：
//   - personas.js 的 seedPersonas() 在人格文件缺失时会静默复制插件自带的 3,830 B
//     出厂模板，且 try/catch 吞掉错误；host.js 在启动最早期就调用它。
//   - 结果是：新 Home 没预置 1,422 B 权威人格时，插件会“成功启动”，但大肥鱼的人格
//     已被静默替换为出厂模板。这是 P0 级资产事故。
//
// 本模块提供真实的“启动前”校验：
//   1. 只认 1,422 B / 固定 SHA256 的用户版权威人格；
//   2. 文件缺失、为空、被替换成 3,830 B 出厂模板、大小或哈希不符，一律抛
//      PersonaIntegrityError，由 host.js 在 apply() 最开头调用 → 插件加载失败；
//   3. 不做任何自动修复、不复制模板、不写文件。修复只能由主人显式执行
//      scripts/provision-persona.mjs（该脚本自身也校验来源哈希）。
//
// 该校验必须在任何配置归一化、目录创建、seedPersonas() 之前执行。

import { createHash } from 'node:crypto'
import { readFileSync, existsSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { dataDir } from '../core/store.js'

export const CORE_PERSONA_ID = 'dafeiyu'
export const CORE_PERSONA_FILE = `${CORE_PERSONA_ID}.md`
export const CORE_PERSONA_BYTES = 1422
export const CORE_PERSONA_SHA256 = '63cc3aee83da1e3a88020d61fa2d20f88ddac359b78f182d86c7d233dfe11e9e'

// R2 Staging 人格校验配置（供提示词重构独立校验使用）
export const STAGING_PERSONA_BYTES = 1071
export const STAGING_PERSONA_SHA256 = '428f33c51fec9cedc44c1a8b3367ef3663112c8a5d05dfdcb07df68b7b6616f6'

// 出厂模板仅作“识别并拒绝”用途，绝不作为可写入人格的来源。
export const FACTORY_TEMPLATE_BYTES = 3830
export const FACTORY_TEMPLATE_SHA256 = '70295531945326e1aa77fe26d01970124e3d011080cdadaa5e68f5f5f9c70f14'

export const PERSONA_INTEGRITY_CODES = Object.freeze({
  MISSING: 'PERSONA_MISSING',
  UNREADABLE: 'PERSONA_UNREADABLE',
  EMPTY: 'PERSONA_EMPTY',
  FACTORY_TEMPLATE: 'PERSONA_FACTORY_TEMPLATE',
  SIZE_MISMATCH: 'PERSONA_SIZE_MISMATCH',
  HASH_MISMATCH: 'PERSONA_HASH_MISMATCH',
})

export class PersonaIntegrityError extends Error {
  constructor(code, message, detail = {}) {
    super(message)
    this.name = 'PersonaIntegrityError'
    this.code = code
    this.detail = detail
  }
}

export function sha256OfBuffer(buf) {
  return createHash('sha256').update(buf).digest('hex')
}

export function corePersonaPath() {
  return join(dataDir('personas'), CORE_PERSONA_FILE)
}

/**
 * 只读检查人格文件，不修改任何东西。
 * @param {string} [file]
 * @returns {{ok: boolean, code: string, path: string, bytes: number, sha256: string, message: string}}
 */
export function inspectPersonaFile(file = corePersonaPath(), { target = process.env.AURABOT_PERSONA_TARGET || 'prod' } = {}) {
  const base = { ok: false, code: '', path: file, bytes: 0, sha256: '', message: '' }
  if (!existsSync(file)) {
    return { ...base, code: PERSONA_INTEGRITY_CODES.MISSING, message: `权威人格文件不存在：${file}` }
  }
  let buf
  try {
    if (!statSync(file).isFile()) {
      return { ...base, code: PERSONA_INTEGRITY_CODES.MISSING, message: `权威人格路径不是普通文件：${file}` }
    }
    buf = readFileSync(file)
  } catch (error) {
    return { ...base, code: PERSONA_INTEGRITY_CODES.UNREADABLE, message: `权威人格文件无法读取：${file}（${error.message}）` }
  }
  const sha256 = sha256OfBuffer(buf)
  const result = { ...base, bytes: buf.length, sha256 }
  if (buf.length === 0) {
    return { ...result, code: PERSONA_INTEGRITY_CODES.EMPTY, message: `权威人格文件为空：${file}` }
  }
  if (buf.length === FACTORY_TEMPLATE_BYTES && sha256 === FACTORY_TEMPLATE_SHA256) {
    return {
      ...result,
      code: PERSONA_INTEGRITY_CODES.FACTORY_TEMPLATE,
      message: `检测到 3,830 B 出厂模板，禁止作为大肥鱼核心人格启动：${file}`,
    }
  }
  const isStaging = target === 'staging' || target === 'r2'
  const expectedBytes = isStaging ? STAGING_PERSONA_BYTES : CORE_PERSONA_BYTES
  const expectedSha256 = isStaging ? STAGING_PERSONA_SHA256 : CORE_PERSONA_SHA256

  if (buf.length !== expectedBytes) {
    return {
      ...result,
      code: PERSONA_INTEGRITY_CODES.SIZE_MISMATCH,
      message: `权威人格大小不符：期望 ${expectedBytes} B，实际 ${buf.length} B（${file}）`,
    }
  }
  if (sha256 !== expectedSha256) {
    return {
      ...result,
      code: PERSONA_INTEGRITY_CODES.HASH_MISMATCH,
      message: `权威人格 SHA256 不符：期望 ${expectedSha256}，实际 ${sha256}（${file}）`,
    }
  }
  return { ...result, ok: true, code: 'PERSONA_OK', message: `人格完整性校验通过（${expectedBytes} B / ${sha256}）` }
}

/**
 * 启动前强校验：失败直接抛错，调用方（host.apply）不得捕获后继续。
 * @param {string} [file]
 * @param {object} [opts]
 */
export function verifyPersonaBeforeStartup(file = corePersonaPath(), opts = {}) {
  const r = inspectPersonaFile(file, opts)
  if (r.ok) return r
  throw new PersonaIntegrityError(
    r.code,
    `[CoreIntegrityGuard] ${r.message}\n` +
      '启动已阻断：按 Rule G1，禁止用出厂模板或任何默认人格替代。\n' +
      `请由主人显式执行：node scripts/provision-persona.mjs --source <权威人格文件>\n` +
      `目标路径：${r.path}`,
    r,
  )
}

/**
 * 供显式置备脚本使用：来源必须是权威人格，绝不接受出厂模板。
 * @param {string} file
 * @param {object} [opts]
 */
export function verifyProvisionSource(file, opts = {}) {
  const r = inspectPersonaFile(file, opts)
  if (r.ok) return r
  if (r.code === PERSONA_INTEGRITY_CODES.FACTORY_TEMPLATE) {
    throw new PersonaIntegrityError(r.code, `拒绝把 3,830 B 出厂模板置备为大肥鱼人格：${file}`, r)
  }
  const isStaging = opts.target === 'staging' || opts.target === 'r2' || process.env.AURABOT_PERSONA_TARGET === 'r2'
  const expectedBytes = isStaging ? STAGING_PERSONA_BYTES : CORE_PERSONA_BYTES
  const expectedSha256 = isStaging ? STAGING_PERSONA_SHA256 : CORE_PERSONA_SHA256
  throw new PersonaIntegrityError(
    r.code,
    `置备来源不是权威人格（${r.code}）：${file}\n期望 ${expectedBytes} B / ${expectedSha256}，实际 ${r.bytes} B / ${r.sha256 || 'n/a'}`,
    r,
  )
}
