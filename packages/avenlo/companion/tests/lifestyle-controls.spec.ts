import { mkdtemp, readFile, rm, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { HomeBodyStore } from '../src/body-store.ts'
import { CompanionStore } from '../src/store.ts'
import { SessionId } from '@deepseek-ai/dsh-session'

const directories: string[] = []
afterEach(async () => {
  vi.restoreAllMocks()
  for (const directory of directories.splice(0)) {
    if (!resolve(directory).startsWith(resolve(tmpdir()) + sep + 'avenlo-life-controls-')) throw new Error('unexpected cleanup path')
    await rm(directory, { recursive: true, force: true })
  }
})
async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), 'avenlo-life-controls-')); directories.push(directory)
  const path = join(directory, 'persona.json')
  return Object.assign(await CompanionStore.open(path), { directory })
}

it('rechecks the diary switch when a queued model write actually executes', async () => {
  const store = await fixture(), signal = new AbortController().signal
  const close = store.applyLife({ kind: 'settings', settings: { diaryEnabled: false } }, { human: true }, signal)
  const write = store.applyLife({ kind: 'diary', date: '2026-11-13', text: '合成模型待写日记' }, { human: false, sessionId: 'root' }, signal)
  const refusal = expect(write).rejects.toThrow(/disabled|关闭/u)
  await close; await refusal
  expect(store.lifeOverview('2026-11-13').diary).toEqual([])
  await store.applyLife({ kind: 'diary', date: '2026-11-13', text: '合成人类主动输入' }, { human: true }, signal)
  expect(store.lifeOverview('2026-11-13').diary).toHaveLength(1)
})

it('serializes body configuration and refuses a later model action after disabling it', async () => {
  const store = await fixture(), signal = new AbortController().signal
  const close = store.updateBody({ enabled: false }, signal)
  const action = store.actBody('calm', '2026-11-13', signal)
  const refusal = expect(action).rejects.toThrow(/disabled|关闭/u)
  await close; await refusal
  expect(store.bodyOverview('2026-11', '2026-11-13').config.enabled).toBe(false)
})

it('blocks owner body actions when disabled and reflects affect actions in global mood', async () => {
  const store = await fixture(), signal = new AbortController().signal
  const day = '2026-11-13'
  const outcome = await store.actBody('comfort', day, signal)
  expect(outcome.moodLabelBefore).toBe('平静')
  expect(outcome.moodLabelAfter).toBe('暖洋洋')
  expect(outcome.intimacyDelta).toBe(2)
  expect(outcome.deltas.some(item => item.key === 'soothe' && item.delta > 0)).toBe(true)
  expect(store.snapshot().mood.label).toBe('暖洋洋')
  const saved = store.snapshot().mood
  await store.applyLife({ kind: 'settings', settings: { moodEnabled: false } }, { human: true }, signal)
  await expect(store.actBody('annoy', day, signal)).rejects.toThrow(/disabled/u)
  expect(store.snapshot().mood.updatedAt).toBe(saved.updatedAt)
  await store.applyLife({ kind: 'settings', settings: { moodEnabled: true } }, { human: true }, signal)
  await store.updateBody({ enabled: false }, signal)
  await expect(store.actBody('calm', day, signal)).rejects.toThrow(/disabled/u)
  expect(store.snapshot().mood.updatedAt).toBe(saved.updatedAt)
})

it('couples actBody to physiology.json without extra persisted keys, guards intimacy spam, and applies conditional mood transitions', async () => {
  let now = new Date(2026, 10, 13, 10, 0, 0).getTime()
  vi.spyOn(Date, 'now').mockImplementation(() => now)
  const store = await fixture(), signal = new AbortController().signal
  const day = '2026-11-13', month = '2026-11'
  const session = SessionId('conditional-root')
  await store.attachSession(session)

  // 1. Warm mood is preserved on comfort/calm without overwriting existing happy label
  await store.setMood(session, { label: '开心', reason: '刚完成好玩的任务', deltas: { warmth: 0.4, calm: 0.1 } }, signal)
  const warmComfort = await store.actBody('comfort', day, signal, session)
  expect(warmComfort.moodLabelBefore).toBe('开心')
  expect(warmComfort.moodLabelAfter).toBe('开心')
  expect(warmComfort.intimacyDelta).toBe(2)
  expect(store.bodyOverview(month, day, now).config.sootheCount).toBe(1)

  // 2. Rapid repeat comfort within 60s when calm skips intimacy/sootheCount, scales mood delta by 0.65**streak, and marks saturated
  now += 5_000
  const warmthBeforeRepeat = store.snapshot(undefined, now).mood.current.warmth
  const repeat1 = await store.actBody('comfort', day, signal, session)
  expect(repeat1.intimacyDelta).toBe(0)
  expect(repeat1.saturated).toBe(false)
  const expectedWarmthGain = Math.min(1 - warmthBeforeRepeat, 0.2 * 0.65)
  expect(store.snapshot(undefined, now).mood.current.warmth - warmthBeforeRepeat).toBeCloseTo(expectedWarmthGain, 4)
  expect(store.bodyOverview(month, day, now).config.sootheCount).toBe(1)

  now += 5_000
  await store.actBody('comfort', day, signal, session)
  now += 5_000
  const repeat3 = await store.actBody('comfort', day, signal, session)
  expect(repeat3.saturated).toBe(true)

  const warmCalm = await store.actBody('calm', day, signal, session)
  expect(warmCalm.moodLabelAfter).toBe('开心')
  expect(warmCalm.saturated).toBe(false)

  // 3. Switching to annoy resets streak, raises anger progressively with fatigue scaling ('有点生气' -> '气鼓鼓'), and records recentPetMoment
  now += 5_000
  const annoy1 = await store.actBody('annoy', day, signal, session)
  expect(annoy1.moodLabelAfter).toBe('有点生气')
  const annoy1AngerDelta = annoy1.deltas.find(item => item.key === 'anger')?.delta ?? 0
  expect(annoy1AngerDelta).toBe(44)
  expect(store.getRecentPetMoment(now)?.summary).toBe(annoy1.reactionLine)

  now += 5_000
  const annoy2 = await store.actBody('annoy', day, signal, session)
  const annoy2AngerDelta = annoy2.deltas.find(item => item.key === 'anger')?.delta ?? 0
  expect(annoy2AngerDelta).toBeGreaterThan(0)
  expect(annoy2AngerDelta).toBeLessThan(annoy1AngerDelta)
  expect(annoy2.moodLabelAfter).toBe('有点生气')

  now += 5_000
  const annoy3 = await store.actBody('annoy', day, signal, session)
  const annoy3AngerDelta = annoy3.deltas.find(item => item.key === 'anger')?.delta ?? 0
  expect(annoy3AngerDelta).toBeGreaterThan(0)
  expect(annoy3AngerDelta).toBeLessThan(annoy2AngerDelta)
  expect(annoy3.moodLabelAfter).toBe('气鼓鼓')
  expect(store.currentAnger(now)).toBeGreaterThanOrEqual(0.7)

  // 4. Comfort from high anger releases smoothly ('消了点气' -> '被安抚好多了') and grants intimacy even within 60s because distress is real
  now += 5_000
  const soothe1 = await store.actBody('comfort', day, signal, session)
  expect(soothe1.moodLabelAfter).toBe('消了点气')
  expect(soothe1.intimacyDelta).toBe(2)
  expect(store.bodyOverview(month, day, now).config.sootheCount).toBe(2)

  now += 5_000
  const soothe2 = await store.actBody('comfort', day, signal, session)
  expect(soothe2.moodLabelAfter).toBe('被安抚好多了')
  expect(soothe2.intimacyDelta).toBe(2)

  // 5. Annoy then calm cools down progressively ('慢慢平复' -> '平静') without zeroing anger at once
  now += 95_000
  await store.actBody('annoy', day, signal, session)
  const calm1 = await store.actBody('calm', day, signal, session)
  expect(calm1.moodLabelAfter).toBe('慢慢平复')
  expect(store.bodyOverview(month, day, now).state.find(item => item.key === 'anger')?.value).toBeGreaterThan(0)
  const calm2 = await store.actBody('calm', day, signal, session)
  expect(calm2.moodLabelAfter).toBe('平静')

  // 6. Verify physiology.json & body.json have no extra anti-spam fields
  const physiologyRaw = JSON.parse(await readFile(join(store.directory, 'physiology.json'), 'utf8')) as Record<string, unknown>
  expect(Object.keys(physiologyRaw)).not.toContain('streak')
  expect(Object.keys(physiologyRaw)).not.toContain('lastBodyAction')
  expect(Object.keys(physiologyRaw)).not.toContain('fatigue')
  const reopened = await CompanionStore.open(join(store.directory, 'persona.json'))
  expect(reopened.bodyOverview(month, day, now).config.sootheCount).toBe(3)
})

it('does not allow model sources to impersonate owner-ui or change human-only settings', async () => {
  const store = await fixture(), signal = new AbortController().signal
  await expect(store.applyLife({ kind: 'settings', settings: { diaryEnabled: false } }, { human: false, sessionId: 'root' }, signal)).rejects.toThrow()
  await expect(store.applyLife({ kind: 'diary', date: '2026-11-13', text: '合成伪造来源' }, { human: false, sessionId: 'owner-ui' }, signal)).rejects.toThrow()
})

it('applies the human mood switch to the existing root model mood operation', async () => {
  const store = await fixture(), signal = new AbortController().signal, id = SessionId('control-root')
  await store.attachSession(id)
  await store.applyLife({ kind: 'settings', settings: { moodEnabled: false } }, { human: true }, signal)
  await expect(store.setMood(id, { label: '合成状态', reason: '合成测试', deltas: { energy: .1 } }, signal)).rejects.toThrow(/disabled|关闭/u)
})

it('rejects new owner credentials at the same Store boundary while keeping role self-description', async () => {
  const store = await fixture(), signal = new AbortController().signal
  await expect(store.applyLife({ kind: 'diary', date: '2026-11-13', text: 'ghp_0123456789abcdefghijklmnopqrstuvwxyz' }, { human: true }, signal)).rejects.toThrow()
  await expect(store.updateBody({ note: 'github_pat_synthetic0123456789012345678901234567890123456789' }, signal)).rejects.toThrow()
  await store.applyLife({ kind: 'diary', date: '2026-11-13', text: '我今天生病了' }, { human: true }, signal)
  expect(store.lifeOverview('2026-11-13').diary[0]!.text).toBe('我今天生病了')
})

it('pre-validates mood preconditions before writing physiology.json and rolls back body state when mood commit fails', async () => {
  const now = new Date(2026, 10, 13, 10).getTime()
  vi.spyOn(Date, 'now').mockReturnValue(now)
  const store = await fixture(), signal = new AbortController().signal
  const day = '2026-11-13', month = '2026-11'
  const session = SessionId('rollback-root')
  await store.attachSession(session)

  const physiologyPath = join(store.directory, 'physiology.json')
  const moodPath = join(store.directory, 'mood.json')
  const savedMoodRaw = await readFile(moodPath, 'utf8')

  // 1. Missing mood.json fails pre-validation before physiology.json or body.json is created/modified
  const initialBodyRaw = await readFile(join(store.directory, 'body.json'), 'utf8')
  await unlink(moodPath)
  await expect(store.actBody('annoy', day, signal, session)).rejects.toThrow(/mood file disappeared/u)
  await expect(readFile(physiologyPath, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
  expect(await readFile(join(store.directory, 'body.json'), 'utf8')).toBe(initialBodyRaw)

  // 2. Restore mood.json, perform one valid action, then fail commitMood via read-only/corrupt mood on write: body rolls back cleanly
  await writeFile(moodPath, savedMoodRaw, 'utf8')
  await store.actBody('annoy', day, signal, session)
  const beforeRollbackAnger = store.currentAnger(now)
  const beforeRollbackIntimacy = store.bodyOverview(month, day, now).config.intimacy
  const beforePhysiologyRaw = await readFile(physiologyPath, 'utf8')
  const beforeBodyRaw = await readFile(join(store.directory, 'body.json'), 'utf8')

  await store.applyLife({ kind: 'settings', settings: { moodEnabled: false } }, { human: true }, signal)
  await expect(store.actBody('comfort', day, signal, session)).rejects.toThrow(/disabled/u)
  expect(store.currentAnger(now)).toBeCloseTo(beforeRollbackAnger, 6)
  expect(store.bodyOverview(month, day, now).config.intimacy).toBe(beforeRollbackIntimacy)
  expect(await readFile(physiologyPath, 'utf8')).toBe(beforePhysiologyRaw)
  expect(await readFile(join(store.directory, 'body.json'), 'utf8')).toBe(beforeBodyRaw)
})

it('transitions lingering negative mood labels out on comfort/calm when anger is decayed and resyncs disk state on rollback failure', async () => {
  let now = new Date(2026, 10, 14, 10).getTime()
  vi.spyOn(Date, 'now').mockImplementation(() => now)
  const store = await fixture(), signal = new AbortController().signal
  const day = '2026-11-14'
  const session = SessionId('decayed-mood-root')
  await store.attachSession(session)

  // Raise warmth >= 0.65 while anger stays < 0.15, then set a lingering negative label
  await store.actBody('comfort', day, signal, session)
  now += 65_000
  await store.actBody('comfort', day, signal, session)
  expect(store.currentAnger(now)).toBeLessThan(0.15)

  for (const label of ['气鼓鼓', '有点生气', '有点小别扭', '困倦'] as const) {
    now += 65_000
    await store.setMood(session, { label, reason: 'lingering-negative-test', deltas: { warmth: 0.1, calm: 0.1 } }, signal)
    const comforted = await store.actBody('comfort', day, signal, session)
    expect(comforted.moodLabelAfter).toBe('暖洋洋')

    now += 65_000
    await store.setMood(session, { label, reason: 'lingering-negative-calm-test', deltas: { warmth: 0.1, calm: 0.1 } }, signal)
    const calmed = await store.actBody('calm', day, signal, session)
    expect(calmed.moodLabelAfter).toBe('平静')
  }

  // If rollback restore fails when commitMood fails after body.act writes physiology.json, body store resyncs from disk and emits a warning
  await store.actBody('annoy', day, signal, session)
  now += 65_000
  const actSpy = vi.spyOn(HomeBodyStore.prototype, 'act').mockImplementationOnce(async function (this: HomeBodyStore, ...args) {
    actSpy.mockRestore()
    await this.act(...args)
    await unlink(join(store.directory, 'mood.json'))
  })
  vi.spyOn(HomeBodyStore.prototype, 'restoreRollbackState').mockRejectedValueOnce(new Error('rollback write failed'))
  const resyncSpy = vi.spyOn(HomeBodyStore.prototype, 'resyncFromDisk')
  const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})

  await expect(store.actBody('comfort', day, signal, session)).rejects.toThrow(/mood file disappeared/u)
  expect(resyncSpy).toHaveBeenCalledTimes(1)
  expect(warnSpy).toHaveBeenCalledWith(
    expect.stringContaining('resynced from disk'),
    expect.any(Error),
  )
  // In-memory physiology reflects the written physiology.json on disk instead of stale rollback memory
  const physiologyOnDisk = JSON.parse(await readFile(join(store.directory, 'physiology.json'), 'utf8')) as { anger: number }
  expect(store.currentAnger(now)).toBeCloseTo(physiologyOnDisk.anger, 6)
})
