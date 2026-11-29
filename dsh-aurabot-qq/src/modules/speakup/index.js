// 内置模块：主动搭话。主人一阵子没找她时，她会在私聊里主动找主人聊几句（群里不会）。

import { createSpeakUp } from '../../features/companion.js'
import { createNudgeIntent } from '../../features/nudge-intent.js'

export default {
  id: 'speakup',
  name: '主动搭话',
  version: '1.0.0',
  description: '主人一阵子没理她时，在私聊里主动找主人说话',
  tab: 'speakup',
  files: ['features/companion.js', 'features/nudge-intent.js'],
  setup(api) {
    const { hub, mutes } = api.core
    const nudgeIntent = createNudgeIntent({
      getConfig: api.config,
      hub,
      behaviorContext: api.behaviorContext,
      log: api.log,
    })
    const speakUp = createSpeakUp({
      getConfig: api.config,
      hub,
      log: api.log,
      isMuted: (chatId) => mutes.muted(chatId),
      behaviorGate: api.behaviorGate,
      behaviorContext: api.behaviorContext,
      nudgeIntent,
      getMemory: () => api.use('memory'),
    })
    api.every(60_000, () => speakUp.tick(), '主动搭话')
    api.route('/speakup/fire', async () => {
      if (!api.config().enabled) return { ok: false, message: '先打开总开关' }
      const result = await speakUp.fire('手动')
      return result.ok
        ? { ok: true, message: '她主动去找你了' }
        : { ok: false, message: result.reason || '这次没有发出去' }
    })
    return speakUp
  },
}
