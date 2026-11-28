// OneBot v11 客户端：HTTP 调接口，WS（Universal）收事件，断线自动重连。
// 只依赖 Node 自带的 fetch / WebSocket。
//
// 回执语义统一为：
//   delivered = status/retcode/action 必需字段全部有效的真实成功回执；
//   failed    = 能证明请求未提交（连接拒绝、参数/鉴权在发送前被拒绝等）；
//   unknown   = 请求可能已提交，但回执丢失、损坏或传输中断，绝不自动重发。

const RECONNECT_MIN = 2000
const RECONNECT_MAX = 30000
const RETRY_DELAYS = [1000, 3000, 5000]
const PRE_SEND_NETWORK_CODES = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN'])
const DEFINITE_REJECTION_RETCODES = new Set([1400, 1401, 1404, 1413])
const READ_ACTION_PREFIXES = ['get_', 'can_', 'fetch_', 'check_', 'is_']
// SnowLuma 2.1.1 的这两个 send_*ark_share 虽以 send_ 开头，但真实 Action 标记为 readOnly。
const READ_ACTIONS = new Set(['send_ark_share', 'send_group_ark_share', 'share_group_ex'])
const MESSAGE_ID_ACTIONS = new Set([
  'send_custom_face', 'send_msg', 'send_private_msg', 'send_group_msg', 'send_group_ai_record',
])
const FORWARD_ACTIONS = new Set(['send_forward_msg', 'send_group_forward_msg', 'send_private_forward_msg'])
const ZERO_MESSAGE_ID_ACTIONS = new Set(['send_flash_msg'])
const FILE_ID_ACTIONS = new Set(['upload_private_file', 'upload_group_file'])
const NULL_RETURN_ACTIONS = new Set([
  'friend_poke', 'group_poke', 'send_poke', 'send_like', 'send_tuwen_ark',
])
const DELIVERY_ACTIONS = new Set([
  ...MESSAGE_ID_ACTIONS,
  ...FORWARD_ACTIONS,
  ...ZERO_MESSAGE_ID_ACTIONS,
  ...FILE_ID_ACTIONS,
  ...NULL_RETURN_ACTIONS,
  'send_qzone_msg',
])

export const DELIVERY_STATUS = Object.freeze({
  DELIVERED: 'delivered',
  FAILED: 'failed',
  UNKNOWN: 'unknown',
})

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const isRecord = (value) => Boolean(value && typeof value === 'object' && !Array.isArray(value))

export function isReadAction(action) {
  const name = String(action || '')
  return READ_ACTIONS.has(name) || READ_ACTION_PREFIXES.some((prefix) => name.startsWith(prefix))
}

/** SnowLuma 的 message_id 是 readInt32BE 生成的有符号 int32，0 才是无效值。 */
export function hasValidMessageId(data) {
  if (!isRecord(data) || !Object.hasOwn(data, 'message_id')) return false
  const id = data.message_id
  return Number.isInteger(id) && id >= -2147483648 && id <= 2147483647 && id !== 0
}

function hasValidForwardId(data) {
  if (!isRecord(data) || !Object.hasOwn(data, 'message_id')) return false
  const id = data.message_id
  if (!Number.isInteger(id) || id < -2147483648 || id > 2147483647) return false
  const resId = data.res_id
  const forwardId = data.forward_id
  const hasRes = typeof resId === 'string' && resId.trim() !== ''
  const hasForward = typeof forwardId === 'string' && forwardId.trim() !== ''
  // send_forward_msg 的兼容分支可返回 message_id=0，因此以一致的转发 ID 证明提交。
  return hasRes && hasForward && resId === forwardId
}

function hasNonEmptyString(data, key) {
  return isRecord(data) && typeof data[key] === 'string' && data[key].trim() !== ''
}

/** 严格对照 SnowLuma 2.1.1 okResponse + 各 Action 的真实 returns 契约。 */
export function isOneBotReceiptSuccess(action, envelope) {
  if (!isRecord(envelope) || envelope.status !== 'ok' || envelope.retcode !== 0) return false
  if (!Object.hasOwn(envelope, 'data')) return false
  const data = envelope.data
  if (MESSAGE_ID_ACTIONS.has(action)) return hasValidMessageId(data)
  if (FORWARD_ACTIONS.has(action)) return hasValidForwardId(data)
  if (ZERO_MESSAGE_ID_ACTIONS.has(action)) return isRecord(data) && data.message_id === 0
  if (FILE_ID_ACTIONS.has(action)) return hasNonEmptyString(data, 'file_id')
  if (NULL_RETURN_ACTIONS.has(action)) return data === null
  if (action === 'send_qzone_msg') {
    return hasNonEmptyString(data, 'tid') && Number.isFinite(data.time)
  }
  if (action === 'send_ark_share') return hasNonEmptyString(data, 'arkMsg')
  if (action === 'send_group_ark_share' || action === 'share_group_ex') return typeof data === 'string' && data.trim() !== ''
  return true
}

export class OneBotError extends Error {
  constructor(action, data, { transport = false, delivery = DELIVERY_STATUS.FAILED, retryable = false, cause } = {}) {
    super(`${action} 失败：${data?.message || data?.wording || data?.retcode || '未知错误'}`)
    this.action = action
    this.data = data
    this.transport = transport
    this.delivery = delivery
    this.retryable = retryable
    if (cause !== undefined) this.cause = cause
  }
}

function isProvenPreSendNetworkError(error) {
  const code = error?.cause?.code || error?.code
  return typeof code === 'string' && PRE_SEND_NETWORK_CODES.has(code)
}

function isDefiniteRejection(envelope) {
  return isRecord(envelope)
    && envelope.status === 'failed'
    && Number.isInteger(envelope.retcode)
    && DEFINITE_REJECTION_RETCODES.has(envelope.retcode)
    && Object.hasOwn(envelope, 'data')
    && envelope.data === null
    && typeof envelope.wording === 'string'
}

function receiptError(action, envelope, { httpStatus = 0 } = {}) {
  const read = isReadAction(action)
  if (isDefiniteRejection(envelope)) {
    return new OneBotError(action, envelope, { delivery: DELIVERY_STATUS.FAILED })
  }
  if (read) {
    return new OneBotError(action, envelope || { message: '回执格式无效' }, {
      delivery: DELIVERY_STATUS.FAILED,
      retryable: true,
      httpStatus,
    })
  }
  // SnowLuma ApiHandler 会把 handler 抛错封装为 status=failed/retcode=100；
  // 对发送类 Action 而言，抛错可能发生在副作用之后，因此不能冒充“确定未提交”。
  return new OneBotError(action, envelope || { message: '回执格式无效' }, {
    delivery: DELIVERY_STATUS.UNKNOWN,
    httpStatus,
  })
}

function transportError(action, error, ep, { read = false, provenPreSend = false } = {}) {
  if (read || provenPreSend) {
    return new OneBotError(action, { message: describeNetError(error, ep) }, {
      transport: true,
      delivery: DELIVERY_STATUS.FAILED,
      retryable: true,
      cause: error,
    })
  }
  return new OneBotError(action, { message: '请求可能已发出，但未收到有效回执' }, {
    delivery: DELIVERY_STATUS.UNKNOWN,
    cause: error,
  })
}

function timeoutError(action, { read = false } = {}) {
  return new OneBotError(action, { message: read ? '读取超时' : '超时，送达结果未知' }, {
    transport: read,
    delivery: read ? DELIVERY_STATUS.FAILED : DELIVERY_STATUS.UNKNOWN,
    retryable: read,
  })
}

function describeNetError(error, ep) {
  const where = ep.httpUrl || ep.wsUrl || '(没配地址)'
  const why = error?.cause?.code || error?.cause?.message || error?.message || String(error)
  return `连不上 QQ 网关（${where}）：${why}`
}

/**
 * @param {object} o
 * @param {() => {httpUrl:string, wsUrl:string, httpToken:string, wsToken:string}} o.endpoint 每次连接时现取
 * @param {(event: object) => void} o.onEvent
 * @param {(state: string, detail?: string) => void} [o.onState]
 * @param {{info:Function, warn:Function, debug:Function}} o.log
 * @param {typeof fetch} [o.fetchImpl]
 * @param {typeof WebSocket} [o.WebSocketImpl]
 * @param {(ms:number) => Promise<void>} [o.sleepImpl]
 */
export function createOneBotClient({
  endpoint,
  onEvent,
  onState,
  log,
  retryDelays = RETRY_DELAYS,
  fetchImpl = fetch,
  WebSocketImpl = WebSocket,
  sleepImpl = sleep,
}) {
  let ws = null
  let stopped = true
  let timer = null
  let backoff = RECONNECT_MIN
  let state = 'stopped'
  let echoSeq = 0
  let callGuard = null
  const pending = new Map()

  /** AURABOT-CANARY-FIX-001: OneBot 出口总闸由 hub 注入；所有写动作在这里统一拦截。 */
  function setCallGuard(fn) {
    callGuard = typeof fn === 'function' ? fn : null
  }

  const setState = (next, detail) => {
    if (state === next) return
    state = next
    try { onState?.(next, detail) } catch {}
  }

  async function callOnce(action, params, timeoutMs) {
    const ep = endpoint()
    const read = isReadAction(action)
    if (ep.httpUrl) {
      const controller = new AbortController()
      const timeout = setTimeout(() => controller.abort(), timeoutMs)
      let response
      let envelope
      try {
        const headers = { 'content-type': 'application/json' }
        if (ep.httpToken) headers.authorization = `Bearer ${ep.httpToken}`
        response = await fetchImpl(`${ep.httpUrl.replace(/\/+$/, '')}/${action}`, {
          method: 'POST', headers, body: JSON.stringify(params), signal: controller.signal,
        })
        envelope = await response.json()
      } catch (error) {
        if (error.name === 'AbortError') throw timeoutError(action, { read })
        const provenPreSend = !response && isProvenPreSendNetworkError(error)
        if (read || provenPreSend) {
          if (ws && ws.readyState === 1) {
            try { return await callWs(action, params, timeoutMs) } catch (wsError) { throw wsError }
          }
          throw transportError(action, error, ep, { read, provenPreSend })
        }
        // 已发出请求但未拿到响应/JSON：发送类 Action 绝不能跨 HTTP → WS 重发。
        throw transportError(action, error, ep)
      } finally {
        clearTimeout(timeout)
      }
      if (!response.ok || !isOneBotReceiptSuccess(action, envelope)) {
        throw receiptError(action, envelope, { httpStatus: response.status })
      }
      return envelope.data
    }
    return callWs(action, params, timeoutMs)
  }

  async function call(action, params = {}, { timeoutMs = 30000, retries = retryDelays.length } = {}) {
    // 出站总闸必须在任何网络动作之前执行。
    if (callGuard) {
      let verdict = null
      try { verdict = callGuard(action, params) } catch (error) { verdict = { allowed: false, reason: `GUARD_ERROR: ${error.message}` } }
      if (verdict && verdict.allowed === false) {
        const message = `[CanaryOutboundGate] BLOCKED ${action}: ${verdict.reason || 'canary 出站限制'}`
        log?.warn?.(message)
        throw new OneBotError(action, { message, reason: verdict.reason || 'CANARY_BLOCKED' }, {
          delivery: DELIVERY_STATUS.FAILED,
        })
      }
    }
    const ep0 = endpoint()
    if (!ep0.httpUrl && !ep0.wsUrl) {
      throw new OneBotError(action, { message: '还没配置 QQ 网关地址' }, {
        transport: true,
        delivery: DELIVERY_STATUS.FAILED,
      })
    }

    const attempts = Math.max(0, Math.floor(Number(retries) || 0))
    let lastError = null
    for (let i = 0; i <= attempts; i++) {
      try {
        return await callOnce(action, params, timeoutMs)
      } catch (error) {
        lastError = error
        // 只有读取类，或能证明未提交的发送类失败才允许重试。
        if (!(error instanceof OneBotError) || !error.retryable) throw error
        if (error.delivery === DELIVERY_STATUS.UNKNOWN) throw error
        if (i === attempts) break
        const wait = retryDelays[i] ?? retryDelays[retryDelays.length - 1] ?? 0
        log?.warn?.(`${action}：网关暂时不可用，${wait / 1000}s 后重试（${i + 1}/${attempts}）`)
        await sleepImpl(wait)
      }
    }
    throw lastError
  }

  function callWs(action, params, timeoutMs) {
    const socket = ws
    if (!socket || socket.readyState !== 1) {
      return Promise.reject(new OneBotError(action, { message: '没连上 QQ 网关' }, {
        transport: true,
        delivery: DELIVERY_STATUS.FAILED,
        retryable: true,
      }))
    }
    const read = isReadAction(action)
    const echo = `ab-${Date.now()}-${++echoSeq}`
    return new Promise((resolve, reject) => {
      const finish = (error, value) => {
        if (!pending.has(echo)) return
        pending.delete(echo)
        clearTimeout(t)
        if (error) reject(error)
        else resolve(value)
      }
      const t = setTimeout(() => {
        finish(timeoutError(action, { read }))
      }, timeoutMs)
      pending.set(echo, { resolve, reject, finish, t, action, socket })
      try {
        socket.send(JSON.stringify({ action, params, echo }))
      } catch (error) {
        finish(new OneBotError(action, { message: 'WS 发送结果未知' }, {
          delivery: read ? DELIVERY_STATUS.FAILED : DELIVERY_STATUS.UNKNOWN,
          retryable: read,
          cause: error,
        }))
      }
    })
  }

  function connect() {
    if (stopped) return
    const ep = endpoint()
    if (!ep.wsUrl) {
      setState('unconfigured', '没有 WS 地址')
      schedule()
      return
    }
    setState('connecting')
    let url = ep.wsUrl
    if (ep.wsToken) url += (url.includes('?') ? '&' : '?') + 'access_token=' + encodeURIComponent(ep.wsToken)
    let socket
    try {
      socket = new WebSocketImpl(url)
    } catch (error) {
      log?.warn?.('WS 连接失败：', error.message)
      schedule()
      return
    }
    ws = socket
    socket.onopen = () => {
      if (ws !== socket) return
      backoff = RECONNECT_MIN
      setState('connected')
      log?.info?.('已连上 QQ 网关（WS）')
    }
    socket.onmessage = (event) => {
      let data
      try { data = JSON.parse(typeof event.data === 'string' ? event.data : Buffer.from(event.data).toString('utf8')) } catch { return }
      if (data && data.echo && pending.has(data.echo)) {
        const request = pending.get(data.echo)
        if (request.socket !== socket) return
        if (isOneBotReceiptSuccess(request.action, data)) request.finish(null, data.data)
        else request.finish(receiptError(request.action, data))
        return
      }
      if (data && data.post_type) {
        try { onEvent?.(data) } catch (error) { log?.warn?.('处理事件出错：', error.message) }
      }
    }
    socket.onclose = (event) => {
      if (ws === socket) ws = null
      for (const [echo, request] of [...pending]) {
        if (request.socket !== socket) continue
        request.finish(new OneBotError(request.action, { message: '连接断开，送达结果未知' }, {
          delivery: isReadAction(request.action) ? DELIVERY_STATUS.FAILED : DELIVERY_STATUS.UNKNOWN,
          retryable: isReadAction(request.action),
        }))
        pending.delete(echo)
      }
      if (!stopped) {
        setState('disconnected', `code ${event?.code ?? ''}`)
        schedule()
      }
    }
    socket.onerror = () => {}
  }

  function schedule() {
    clearTimeout(timer)
    if (stopped) return
    timer = setTimeout(connect, backoff)
    backoff = Math.min(RECONNECT_MAX, backoff * 2)
  }

  return {
    call,
    setCallGuard,
    start() {
      if (!stopped) return
      stopped = false
      backoff = RECONNECT_MIN
      connect()
    },
    stop() {
      stopped = true
      clearTimeout(timer)
      for (const [echo, request] of [...pending]) {
        request.finish(new OneBotError(request.action, { message: '客户端停止，送达结果未知' }, {
          delivery: isReadAction(request.action) ? DELIVERY_STATUS.FAILED : DELIVERY_STATUS.UNKNOWN,
          retryable: isReadAction(request.action),
        }))
        pending.delete(echo)
      }
      setState('stopped')
      try { ws?.close() } catch {}
      ws = null
    },
    restart() {
      this.stop()
      this.start()
    },
    get state() {
      return state
    },
  }
}
