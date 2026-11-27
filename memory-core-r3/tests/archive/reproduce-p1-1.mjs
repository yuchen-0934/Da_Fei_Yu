import { RealCollector } from '../system-health/observer/real-collector.mjs'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'

const tmpDir = resolve('D:/DS/dev/aurabot-b4-integration/tests/.tmp-p1-test')
mkdirSync(tmpDir, { recursive: true })
const logFile = resolve(tmpDir, 'test-events.jsonl')

// 写入一条没有 blockingDiagnosis 也没有 closureAttribution 的精简事件
const ev1 = {
  eventId: 'ev-test-1',
  at: Date.now(),
  occurredAt: Date.now(),
  source: 'TEST',
  stage: 'VERIFIED'
}
writeFileSync(logFile, JSON.stringify(ev1) + '\n', 'utf8')

const collector = new RealCollector({
  logFilePath: logFile
})

console.log('Restoring from log...')
const res = collector.restoreFromLog()
console.log('Restore result:', res)

try {
  console.log('Testing getSpeakUpDiagnosisReport()...')
  const report = collector.getSpeakUpDiagnosisReport()
  console.log('Report succeeded:', report)
} catch (err) {
  console.log('REPRODUCED P1-1 (getSpeakUpDiagnosisReport):', err.message)
}

try {
  console.log('Testing getClosureReport()...')
  const closure = collector.getClosureReport()
  console.log('Closure report count:', closure.totalClosureObserved)
} catch (err) {
  console.log('REPRODUCED P1-1 (getClosureReport):', err.message)
}

try {
  console.log('Testing getPromptStructureReport()...')
  const prompt = collector.getPromptStructureReport()
  console.log('Prompt report count:', prompt.observedPromptCount)
} catch (err) {
  console.log('REPRODUCED P1-1 (getPromptStructureReport):', err.message)
}

try {
  console.log('Testing getAuditReport()...')
  const audit = collector.getAuditReport()
  console.log('Audit report succeeded')
} catch (err) {
  console.log('REPRODUCED P1-1 (getAuditReport):', err.message)
}

rmSync(tmpDir, { recursive: true, force: true })
