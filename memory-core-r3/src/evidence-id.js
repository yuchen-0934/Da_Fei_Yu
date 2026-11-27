// 证据幂等主键（M2/M3/M5 统一修复）：id = f(ref, 全文)。
// - 同一行重发（同 ref 同文）→ 同 id → INSERT OR IGNORE 幂等；
// - 更正内容（同 ref 不同文）→ 不同 id → 两版都留（append-only，不静默丢更正）；
// - migrate 与 worker 共用本函数 → 同一行两条入库路径产出同一 id。
import { createHash } from 'node:crypto'

export function evidenceIdFor(ref, text) {
  return createHash('sha1').update(`${String(ref)}\u0000${String(text)}`).digest('hex').slice(0, 16)
}
