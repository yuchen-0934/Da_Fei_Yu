#!/usr/bin/env node
// AURABOT-RESTORE-002 / Rule G1：显式置备大肥鱼权威人格。
//
// 这是唯一被允许“创建/替换运行人格”的入口；插件启动过程本身绝不会做这件事。
// - 来源必须是 1,422 B / SHA256 63cc3aee… 的权威人格；
// - 3,830 B 出厂模板会被拒绝；
// - 覆盖已有文件前先做时间戳备份；
// - 写入后立即重新校验，失败则回滚。
//
// 用法：
//   node scripts/provision-persona.mjs --source "D:\DaFeiYu\Memory\Personality\dafeiyu.md"
//   node scripts/provision-persona.mjs --source <file> --force   # 覆盖已有（先备份）
//   node scripts/provision-persona.mjs --check                   # 只校验当前运行人格

import { copyFileSync, existsSync, mkdirSync, renameSync, readFileSync, writeFileSync } from 'node:fs'
import { resolve, dirname } from 'node:path'
import { parseArgs } from 'node:util'
import {
  CORE_PERSONA_BYTES,
  CORE_PERSONA_SHA256,
  corePersonaPath,
  inspectPersonaFile,
  sha256OfBuffer,
  verifyProvisionSource,
} from '../src/security/core-integrity.js'

const { values } = parseArgs({
  options: {
    source: { type: 'string' },
    force: { type: 'boolean', default: false },
    check: { type: 'boolean', default: false },
  },
})

const dest = corePersonaPath()

if (values.check) {
  const r = inspectPersonaFile(dest)
  console.log(JSON.stringify({ mode: 'check', ...r }, null, 2))
  process.exit(r.ok ? 0 : 2)
}

if (!values.source) {
  console.error('缺少 --source <权威人格文件>。用法：node scripts/provision-persona.mjs --source <file> [--force]')
  process.exit(2)
}

const source = resolve(values.source)
const sourceCheck = verifyProvisionSource(source) // 抛错即拒绝（含出厂模板）
const bytes = readFileSync(source)
if (bytes.length !== CORE_PERSONA_BYTES || sha256OfBuffer(bytes) !== CORE_PERSONA_SHA256) {
  console.error('[provision] 来源校验失败：不是权威人格')
  process.exit(3)
}

const existing = inspectPersonaFile(dest)
if (existing.ok && !values.force) {
  console.log(JSON.stringify({ mode: 'noop', message: '目标人格已存在且校验通过；如需替换请加 --force', dest, sourceCheck }, null, 2))
  process.exit(0)
}

mkdirSync(dirname(dest), { recursive: true })

let backup = ''
if (existsSync(dest)) {
  const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14)
  backup = `${dest}.bak-restore002-${stamp}`
  copyFileSync(dest, backup)
}

const tmp = `${dest}.tmp-provision-${process.pid}`
writeFileSync(tmp, bytes)
renameSync(tmp, dest)

const after = inspectPersonaFile(dest)
if (!after.ok) {
  // 回滚：恢复了备份就还原，没有备份就删掉刚写入的文件
  if (backup) copyFileSync(backup, dest)
  else writeFileSync(dest, '')
  console.error(JSON.stringify({ ok: false, message: '写入后校验失败，已回滚', after, backup }, null, 2))
  process.exit(4)
}

console.log(JSON.stringify({ ok: true, message: '权威人格已置备', dest, backup, source: sourceCheck, after }, null, 2))
