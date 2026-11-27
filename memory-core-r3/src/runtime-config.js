export function requireOwnerQQ(cfg) {
  const ownerQQ = String(cfg?.ownerQQ || '').trim()
  if (!ownerQQ) throw new Error('[MEMORY_CORE_OWNER_QQ_REQUIRED] 必须显式配置 ownerQQ；禁止猜测默认主人')
  return ownerQQ
}

export function requireIdentityId(value) {
  const identityId = String(value || '').trim()
  if (!identityId) throw new Error('[MEMORY_CORE_IDENTITY_ID_REQUIRED] 必须显式提供 identityId；禁止猜测默认数字身份')
  return identityId
}

/** 既有主人关系（P0 羁绊 / core_bond）与配置主人不一致时拒绝启动，禁止静默改绑。 */
export function assertOwnerMatchesDb(db, ownerQQ) {
  const owner = String(ownerQQ || '').trim()
  const tableExists = (name) => Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name))
  if (tableExists('memories')) {
    const bound = String(db.prepare("SELECT about FROM memories WHERE slot_key='p0.axiom.owner_bond'").get()?.about || '').trim()
    if (bound && bound !== '__OWNER__' && bound !== owner) {
      throw new Error(`[MEMORY_CORE_OWNER_MISMATCH] 数据库 P0 羁绊已绑定主人 ${bound}，配置 ownerQQ=${owner}；拒绝改绑`)
    }
  }
  if (tableExists('core_bond')) {
    const entities = db.prepare('SELECT entity_id FROM core_bond').all().map((r) => String(r.entity_id))
    if (entities.length && !entities.includes(owner)) {
      throw new Error(`[MEMORY_CORE_OWNER_MISMATCH] 数据库 core_bond 绑定 ${entities.join(',')}，配置 ownerQQ=${owner}；拒绝改绑`)
    }
  }
}
