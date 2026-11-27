/**
 * F-04: 存量记忆 evidence_json 溯源补齐（仅基于真实 evidence 表与真实 chatlog，绝不编造证据）
 * F-05: 底色锚点历史强度核查与有依据恢复
 */

export function backfillLegacyEvidence(db, { now = Date.now(), apply = false } = {}) {
  const legacyRows = db.prepare(`
    SELECT id, seq, text, chat_id, occurred_at, origin, source, evidence_json, event_id, source_msg_id, tombstone
    FROM memories
    WHERE (evidence_json IS NULL OR evidence_json = '' OR evidence_json = '[]')
      AND retention_class != 'P0'
    ORDER BY seq ASC
  `).all()

  const allEvidence = db.prepare('SELECT id, kind, ref, chat_id, text, occurred_at, tombstone FROM evidence ORDER BY occurred_at ASC').all()
    .filter((e) => !Number(e.tombstone))
  const matched = []
  const unresolved = []

  const updateMem = db.prepare('UPDATE memories SET evidence_json = ?, updated_at = ? WHERE id = ?')
  const upsertMeta = db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)")

  for (const m of legacyRows) {
    if (Number(m.tombstone)) continue
    const eventId = String(m.event_id || '').trim()
    const sourceMsgId = String(m.source_msg_id || '').trim()
    const memChat = String(m.chat_id || '').trim()
    // 字段语义分离：event_id 只对 evidence.id，source_msg_id 只对 evidence.ref；
    // 双方 chat_id 均非空时必须一致，禁止跨会话错挂
    const candidates = allEvidence.filter((e) => {
      const hit = (eventId && e.id === eventId) || (sourceMsgId && e.ref === sourceMsgId)
      if (!hit) return false
      const evChat = String(e.chat_id || '').trim()
      if (memChat && evChat && memChat !== evChat) return false
      return true
    })

    if (candidates.length > 0) {
      const seenRef = new Set()
      const refs = []
      for (const c of candidates) {
        const normRef = c.ref.replace(/^chatlog-archive\//, 'chatlog/')
        if (seenRef.has(normRef)) continue
        seenRef.add(normRef)
        refs.push({ id: c.id, kind: c.kind, ref: c.ref, ts: c.occurred_at })
      }
      if (apply) updateMem.run(JSON.stringify(refs), now, m.id)
      matched.push({ id: m.id, seq: m.seq, evidenceRefs: refs })
    } else {
      unresolved.push({ id: m.id, seq: m.seq, origin: m.origin, source: m.source, occurred_at: m.occurred_at })
    }
  }

  if (apply) {
    upsertMeta.run('f04_evidence_unresolved', JSON.stringify({
      checkedAt: now,
      unresolvedCount: unresolved.length,
      unresolvedIds: unresolved.map((u) => u.id),
      matchedCount: matched.length,
    }))
  }

  return { ok: true, dryRun: !apply, applied: apply, totalChecked: legacyRows.length, matched, unresolved }
}

/**
 * F-05: 检查底色锚点历史强度变化；仅当存在可信历史依据（未曾人工修改且由锚点种子退化）时才恢复原始强度。
 */
export function restoreAnchorTraitsIfVerified(db, { now = Date.now() } = {}) {
  const EXPECTED_ANCHORS = [
    { id: 'trait_anchor_876a63606eff', expectedOriginal: 0.95 },
    { id: 'trait_anchor_d9dcbb88bf0c', expectedOriginal: 0.90 },
    { id: 'trait_anchor_7e8778696d89', expectedOriginal: 0.85 },
  ]
  const restored = []
  const skipped = []

  for (const a of EXPECTED_ANCHORS) {
    const row = db.prepare('SELECT * FROM self_traits WHERE id = ?').get(a.id)
    if (!row) {
      skipped.push({ id: a.id, reason: 'NOT_FOUND' })
      continue
    }
    let history = []
    try { history = JSON.parse(row.history_json || '[]') } catch {}
    // 可信依据条件：last_exercised_at === created_at（从未被正常行使/人工修正）、history 为空、且当前强度低于种子值
    const neverManuallyRevised = Array.isArray(history) && history.length === 0 && row.last_exercised_at === row.created_at
    if (neverManuallyRevised && Number(row.strength) < a.expectedOriginal) {
      const prevStrength = Number(row.strength)
      history.push({ at: now, reason: 'F-05: restore decayed trait_core_intent anchor', from: prevStrength, to: a.expectedOriginal })
      db.prepare('UPDATE self_traits SET strength = ?, history_json = ?, updated_at = ? WHERE id = ?')
        .run(a.expectedOriginal, JSON.stringify(history), now, a.id)
      restored.push({ id: a.id, name: row.name, from: prevStrength, to: a.expectedOriginal })
    } else {
      skipped.push({ id: a.id, reason: 'NO_DECAY_OR_MANUAL_HISTORY', strength: row.strength })
    }
  }
  return { ok: true, restored, skipped }
}
