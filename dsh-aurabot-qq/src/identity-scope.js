// Shared, side-effect-free identity boundary. No Adapter/Hub/offline imports.
export const INVALID_IDENTITY_SCOPE = Object.freeze({
  valid: false,
  mode: 'invalid',
  scope: null,
  requester: null,
  canUsePrivateFallback: false,
})

const idOf = (value) => value === undefined || value === null ? '' : String(value).trim()

export function resolveInboundEventIdentity(event, resolveIdentityScope) {
  if (!event || !['private', 'group'].includes(String(event.message_type || ''))) return null
  if (event.chat_type !== undefined && String(event.chat_type) !== String(event.message_type)) return null
  const userId = idOf(event.user_id ?? event.sender?.user_id)
  const groupId = idOf(event.group_id)
  if (String(event.message_type) === 'private' && groupId) return null
  return resolveIdentityScope({
    kind: event.message_type,
    userId,
    groupId: groupId || null,
    chatId: `${event.message_type}:${String(event.message_type) === 'group' ? groupId : userId}`,
  })
}

export function createIdentityResolver(getConfig = () => ({})) {
  return function resolveIdentityScope(chat) {
    if (!chat || typeof chat !== 'object') return INVALID_IDENTITY_SCOPE
    const kind = idOf(chat.kind)
    const channel = idOf(chat.channel)
    if (channel && channel !== kind) return INVALID_IDENTITY_SCOPE
    const userId = idOf(chat.userId)
    const groupId = idOf(chat.groupId)
    const chatId = idOf(chat.chatId)
    const peerId = idOf(chat.peerId)
    if (peerId && peerId !== userId) return INVALID_IDENTITY_SCOPE
    const ownerQQ = idOf(getConfig?.()?.ownerQQ)
    let requester
    let mode
    if (kind === 'private') {
      if (!userId || !ownerQQ || groupId || !chatId || chatId !== `private:${userId}`) return INVALID_IDENTITY_SCOPE
      requester = { kind, userId, groupId: null, chatId }
      mode = userId === ownerQQ ? 'owner-private' : 'other-private'
    } else if (kind === 'group') {
      if (!groupId || !chatId || chatId !== `group:${groupId}`) return INVALID_IDENTITY_SCOPE
      requester = { kind, userId: userId || null, groupId, chatId }
      mode = 'group'
    } else {
      return INVALID_IDENTITY_SCOPE
    }
    const scope = JSON.stringify({ v: 1, mode, chatId, userId: requester.userId || '', groupId: requester.groupId || '', ownerQQ })
    return { valid: true, mode, scope, requester, canUsePrivateFallback: mode === 'owner-private' }
  }
}
