import type { CompanionLifestyleView } from '@deepseek-ai/dsh-avenlo-companion/types'
import type { RemoteStreamHandle } from '@deepseek-ai/dsh-typert-protocol'

/** 模拟真实Remote下行句柄；不以类型断言把裸迭代器伪装成SDK流。 */
export function lifestyleStream<Value>(source: AsyncIterable<Value>): RemoteStreamHandle<Value, never> {
  const reader = source[Symbol.asyncIterator]()
  return {
    [Symbol.asyncIterator]: () => reader,
    send: () => { throw new Error('lifestyle stream has no uplink') },
    end: () => {},
    dispose: () => { void reader.return?.() },
  }
}

/** 合成资料供Resource/容器测试；不读取或改写运行中的用户资料。 */
export function lifestyleFixture(): CompanionLifestyleView {
  return {
    life: {
      settings: { moodEnabled: true, diaryEnabled: true, diaryHour: 23, reviewEnabled: true, reviewWeeklyDay: 0, reviewMonthlyDay: 1,
        promiseEnabled: true, scheduleEnabled: true, scheduleEvolveHours: 24, dayplanEnabled: true, dayplanHour: 22 },
      diary: [], reviews: [], promises: [], schedule: { wakeHour: 9, sleepHour: 1, blocks: [], note: '合成作息', evolvedAt: 0, updatedAt: 0 },
      today: null, tomorrow: null, history: [],
    },
    body: {
      simulated: true, config: { enabled: true, cycleStart: '2026-11-02', cycleDays: 28, periodDays: 5, jitter: 0, intimacy: 0, note: '', extraPrompt: '', alwaysPrompt: '' },
      day: '2026-11-13', month: '2026-11', phase: 'follicular', calendar: [],
      hormones: { day: 12, cycleDays: 28, ovulationAt: 14, estrogen: 72, progesterone: 8, lh: 12 },
      forecast: { cycleDay: 12, cycleDays: 28, baseCycleDays: 28, jitter: 0, daysToNext: 17, nextStart: '2026-11-30', nextStartEarly: '2026-11-29', nextStartLate: '2026-12-01', avgPeriodDays: 5 },
      neurotransmitters: [{ key: 'dopamine', label: '多巴胺', value: 50 }], derived: [], emotionCandidates: [], state: [],
      physical: { hunger: .35, thirst: .25, sleepiness: .2, glucose: .8, coreTemp: 36.6, sleeping: false, sleepMode: 'awake' },
      symptoms: [], flow: 0, pain: 0, dream: false,
    },
  }
}
