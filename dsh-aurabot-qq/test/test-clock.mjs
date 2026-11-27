// 测试时钟：把 Date 冻结在 Asia/Shanghai 当日 12:00，消除“凌晨静默期”导致的时序依赖。
// 仅用于测试；不改变任何生产代码。
const parts = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
}).formatToParts(new Date())
const get = (type) => parts.find((p) => p.type === type)?.value
const fixed = new Date(`${get('year')}-${get('month')}-${get('day')}T12:00:00+08:00`).getTime()
const RealDate = Date
class FrozenDate extends RealDate {
  constructor(...args) {
    if (args.length === 0) super(fixed)
    else super(...args)
  }
  static now() { return fixed }
}
globalThis.Date = FrozenDate
console.log(`[test-clock] Date frozen at ${new RealDate(fixed).toISOString()} (Asia/Shanghai 12:00)`)
