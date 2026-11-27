import { Outbox } from '../../src/features/offline/outbox.mjs'

const [file, mode, id, payloadText] = process.argv.slice(2)
const outbox = new Outbox({ file, timeoutMs: 1000 })
process.send?.({
  ready: true,
  file,
  mode,
  initialPending: outbox.pending().length,
})

process.on('message', (message) => {
  if (message?.type !== 'go') return
  if (mode === 'writer') {
    const result = outbox.enqueue({ id, type: 'chat_message', ts: Number(message.ts), payload: JSON.parse(payloadText) })
    process.send?.({ type: 'result', result })
    process.exit(result.ok ? 0 : 4)
  }
  if (mode === 'compactor') {
    setTimeout(() => {
      const result = outbox.compact()
      process.send?.({ type: 'result', result })
      process.exit(0)
    }, 350)
  }
})
