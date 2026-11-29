import { createBiliApi, UA } from '../bili/api.js'

const READ_PATHS = new Set([
  '/x/web-interface/nav',
  '/x/web-interface/wbi/view',
  '/x/player/wbi/v2',
  '/x/v2/reply/wbi/main',
])
const API_HOSTS = new Set(['api.bilibili.com', 'www.bilibili.com'])
const SUBTITLE_HOSTS = new Set(['i0.hdslb.com', 'i1.hdslb.com', 'i2.hdslb.com'])
const BV_RE = /^BV[0-9A-Za-z]{10}$/

function abortError(signal) {
  return signal.reason ?? Object.assign(new Error('aborted'), { name: 'AbortError' })
}

function parseBvid(input) {
  if (typeof input !== 'string') throw new TypeError('input must be a BV id or Bilibili video URL')
  const value = input.trim()
  if (BV_RE.test(value)) return value
  let url
  try {
    url = new URL(value)
  } catch {
    throw new TypeError('invalid Bilibili video reference')
  }
  if (url.protocol !== 'https:' || url.hostname !== 'www.bilibili.com' || url.port || url.username || url.password) {
    throw new TypeError('untrusted Bilibili video URL')
  }
  const match = url.pathname.match(/^\/video\/(BV[0-9A-Za-z]{10})\/?$/)
  if (!match) throw new TypeError('invalid Bilibili video URL')
  return match[1]
}

function cleanText(value, limit) {
  return String(value ?? '')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
    .replace(/<[^>]*>/g, ' ')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, limit)
}

export const action = 'bili.read'
export const maxConcurrent = 1

export function createBiliReadAdapter({ fetchImpl = fetch, now = () => Date.now() } = {}) {
  if (typeof fetchImpl !== 'function' || typeof now !== 'function') throw new TypeError('invalid fetch implementation or clock')

  return Object.freeze({
    action,
    maxConcurrent,
    async execute(input, { signal } = {}) {
      const bvid = parseBvid(input)
      const startedAt = now()
      if (!Number.isFinite(startedAt)) throw new TypeError('invalid clock')
      const deadline = startedAt + 15_000
      const timeoutController = new AbortController()
      const timer = setTimeout(() => {
        const error = Object.assign(new Error('Bilibili read timed out'), { name: 'TimeoutError' })
        timeoutController.abort(error)
      }, Math.max(0, deadline - now()))
      timer.unref?.()
      const signals = [timeoutController.signal]
      if (signal) signals.push(signal)
      const operationSignal = AbortSignal.any(signals)
      let fetchViolation = null

      function rejectFetch(message, code, tracked = true) {
        const error = Object.assign(new Error(message), { code })
        if (tracked && !fetchViolation) fetchViolation = error
        throw error
      }

      async function guardedFetch(resource, init = {}) {
        let url
        try {
          url = new URL(String(resource))
        } catch {
          return rejectFetch('invalid fetch URL', 'invalid_url')
        }
        if (url.protocol !== 'https:' || url.username || url.password || url.port) return rejectFetch('untrusted fetch URL', 'untrusted_url')
        if (!API_HOSTS.has(url.hostname) && !SUBTITLE_HOSTS.has(url.hostname)) return rejectFetch('untrusted fetch host', 'untrusted_host')
        if (API_HOSTS.has(url.hostname)) {
          if (url.pathname === '/x/frontend/finger/spi') return rejectFetch('bootstrap endpoint blocked', 'endpoint_blocked', false)
          if (!READ_PATHS.has(url.pathname)) return rejectFetch('read endpoint blocked', 'endpoint_blocked')
        }
        if (init.method !== undefined && String(init.method).toUpperCase() !== 'GET') return rejectFetch('only GET is allowed', 'method_rejected')
        if (init.body !== undefined && init.body !== null) return rejectFetch('request body is not allowed', 'body_rejected')
        const requestSignals = [operationSignal]
        if (init.signal) requestSignals.push(init.signal)
        const requestSignal = AbortSignal.any(requestSignals)
        if (requestSignal.aborted) throw abortError(requestSignal)
        const response = await fetchImpl(url.toString(), {
          method: 'GET',
          headers: { 'user-agent': UA, referer: 'https://www.bilibili.com/' },
          redirect: 'manual',
          signal: requestSignal,
        })
        if (response.redirected || response.type === 'opaqueredirect' || (response.status >= 300 && response.status < 400)) {
          return rejectFetch('redirect rejected', 'redirect_rejected')
        }
        if (!response.ok || response.status < 200 || response.status >= 300) return rejectFetch('non-2xx response rejected', 'http_rejected')
        return response
      }

      function checkAbortAndViolations() {
        if (operationSignal.aborted) throw abortError(operationSignal)
        if (fetchViolation) throw fetchViolation
      }

      try {
        checkAbortAndViolations()
        const api = createBiliApi({ getCookie: () => '', fetchImpl: guardedFetch })
        await api.nav()
        checkAbortAndViolations()
        const video = await api.view({ bvid })
        checkAbortAndViolations()
        const cid = Number.isSafeInteger(video?.cid) && video.cid > 0 ? video.cid : null
        const aid = Number.isSafeInteger(video?.aid) && video.aid > 0 ? video.aid : null
        const subtitle = cid === null ? '' : cleanText(await api.subtitle({ bvid, cid }), 12_000)
        checkAbortAndViolations()
        const comments = aid === null ? [] : await api.comments(aid, { limit: 12 })
        checkAbortAndViolations()
        return {
          bvid,
          title: cleanText(video?.title, 300),
          desc: cleanText(video?.desc, 600),
          author: cleanText(video?.author, 120),
          duration: Number.isFinite(video?.duration) && video.duration >= 0 ? video.duration : 0,
          subtitle,
          comments: (Array.isArray(comments) ? comments : []).slice(0, 12).map((item) => ({
            name: cleanText(item?.name, 120),
            text: cleanText(item?.text, 300),
          })),
        }
      } finally {
        clearTimeout(timer)
      }
    },
  })
}
