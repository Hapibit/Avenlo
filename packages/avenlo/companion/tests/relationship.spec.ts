import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  applyBodyStateAction,
  builtinBodyState,
  initialBodyState,
  projectBodyState,
  readBodyInteractionCounts,
} from '../src/body-state.ts'
import { HomeBodyStore } from '../src/body-store.ts'
import { closeAllCompanionCoreDbs, openCompanionCoreDb } from '../src/core-db-client.ts'
import { defaultLifeSettings, defaultSchedule } from '../src/life.ts'
import type { DiaryEntry, LifeOverview, PromiseItem } from '../src/life.ts'
import { computeRelationshipSummary } from '../src/relationship.ts'
import {
  countActiveSharedMemories,
  readCrossSurfaceRelationshipMetrics,
  recordDesktopChatTurn,
  RELATIONSHIP_CUMULATIVE_KV_KEY,
} from '../src/relationship-metrics.ts'
import { readKvSnapshot, writeRawKv } from './fixtures/sqlite-test-helpers.ts'

const canonical = { hunger: 0.35, thirst: 0.25, sleepiness: 0.20 }
const roots: string[] = []
const signal = () => new AbortController().signal

async function makeTempDir(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'avenlo-relationship-'))
  roots.push(root)
  return root
}

afterEach(async () => {
  vi.restoreAllMocks()
  closeAllCompanionCoreDbs()
  for (const root of roots.splice(0)) {
    if (!resolve(root).startsWith(resolve(tmpdir()) + sep + 'avenlo-relationship-')) {
      throw new Error('unexpected cleanup path')
    }
    await rm(root, { recursive: true, force: true })
  }
})

function createLifeFixture(overrides: Partial<LifeOverview> = {}): LifeOverview {
  return {
    settings: defaultLifeSettings(),
    diary: [],
    reviews: [],
    promises: [],
    schedule: defaultSchedule(),
    today: null,
    tomorrow: null,
    history: [],
    ...overrides,
  }
}

function makeDiary(index: number, date: string, createdAt: number): DiaryEntry {
  return {
    id: `diary-${index}`,
    date,
    text: `第 ${index} 天的日常记录`,
    moodLabel: '温暖',
    source: 'owner-ui',
    createdAt,
  }
}

function makeDonePromise(index: number, createdAt: number, doneAt: number): PromiseItem {
  return {
    id: `promise-${index}`,
    text: `一起完成约定 ${index}`,
    dueAt: 0,
    status: 'done',
    source: 'owner-ui',
    conversation: '',
    createdAt,
    doneAt,
    remindedAt: 0,
  }
}

describe('0-Token relationship growth evolution and milestones', () => {
  it('starts untouched defaults at acquaintance with score 0, 1 companion day, and zero prematurely unlocked milestones', () => {
    const start = new Date(2026, 10, 1, 10, 0, 0).getTime()
    const state = builtinBodyState(start)
    const body = projectBodyState(state, '2026-11', '2026-11-01', canonical, start)
    const summary = computeRelationshipSummary({ body, life: createLifeFixture(), now: start })

    expect(summary.stageId).toBe('acquaintance')
    expect(summary.stageLabel).toBe('初识相伴')
    expect(summary.nextStageLabel).toBe('渐生默契')
    expect(summary.score).toBe(0)
    expect(summary.progressPercent).toBe(0)
    expect(summary.companionDays).toBe(1)
    expect(summary.promisesKept).toBe(0)
    expect(summary.toneHint.length).toBeGreaterThan(0)
    expect(summary.milestones.length).toBeGreaterThanOrEqual(5)
    expect(summary.milestones.every(item => !item.achieved)).toBe(true)
  })

  it('progresses deterministically across all 5 relationship stages and caps soulmate at 100% without nextStageLabel', () => {
    const dayZero = new Date(2026, 9, 1, 9, 0, 0).getTime()
    const baseState = initialBodyState(dayZero)

    // Stage 1: acquaintance (score < 20)
    baseState.config = { ...baseState.config, intimacy: 40, firstMetAt: dayZero, petCount: 2 }
    const s1Now = new Date(2026, 9, 2, 12, 0, 0).getTime()
    const s1 = computeRelationshipSummary({
      body: projectBodyState(baseState, '2026-10', '2026-10-02', canonical, s1Now),
      life: createLifeFixture(),
      now: s1Now,
    })
    expect(s1.stageId).toBe('acquaintance')
    expect(s1.stageLabel).toBe('初识相伴')
    expect(s1.nextStageLabel).toBe('渐生默契')
    expect(s1.score).toBeGreaterThan(0)
    expect(s1.score).toBeLessThan(20)
    expect(s1.progressPercent).toBeGreaterThan(0)
    expect(s1.progressPercent).toBeLessThan(100)

    // Stage 2: warming (20 <= score < 45)
    baseState.config = { ...baseState.config, intimacy: 160, firstMetAt: dayZero, petCount: 3, sootheCount: 1 }
    const s2Now = new Date(2026, 9, 6, 12, 0, 0).getTime()
    const s2 = computeRelationshipSummary({
      body: projectBodyState(baseState, '2026-10', '2026-10-06', canonical, s2Now),
      life: createLifeFixture({
        diary: [makeDiary(1, '2026-10-03', new Date(2026, 9, 3, 22, 0).getTime())],
        promises: [makeDonePromise(1, dayZero, s2Now)],
      }),
      now: s2Now,
    })
    expect(s2.stageId).toBe('warming')
    expect(s2.stageLabel).toBe('渐生默契')
    expect(s2.nextStageLabel).toBe('并肩搭子')
    expect(s2.score).toBeGreaterThanOrEqual(20)
    expect(s2.score).toBeLessThan(45)

    // Stage 3: partner (45 <= score < 70)
    baseState.config = { ...baseState.config, intimacy: 240, firstMetAt: dayZero, petCount: 5, sootheCount: 2, treatCount: 3 }
    const s3Now = new Date(2026, 9, 14, 12, 0, 0).getTime()
    const s3 = computeRelationshipSummary({
      body: projectBodyState(baseState, '2026-10', '2026-10-14', canonical, s3Now),
      life: createLifeFixture({
        diary: Array.from({ length: 4 }, (_, i) => makeDiary(i + 1, `2026-10-0${i + 2}`, dayZero + (i + 1) * 86_400_000)),
        promises: [makeDonePromise(1, dayZero, s3Now), makeDonePromise(2, dayZero, s3Now)],
      }),
      now: s3Now,
      desktopChatTurns: 10,
      activeInteractionDays: 4,
    })
    expect(s3.stageId).toBe('partner')
    expect(s3.stageLabel).toBe('并肩搭子')
    expect(s3.nextStageLabel).toBe('心照不宣')
    expect(s3.score).toBeGreaterThanOrEqual(45)
    expect(s3.score).toBeLessThan(70)

    // Stage 4: tacit (70 <= score < 90)
    baseState.config = { ...baseState.config, intimacy: 330, firstMetAt: dayZero, petCount: 8, sootheCount: 4, treatCount: 4 }
    const s4Now = new Date(2026, 9, 23, 12, 0, 0).getTime()
    const s4 = computeRelationshipSummary({
      body: projectBodyState(baseState, '2026-10', '2026-10-23', canonical, s4Now),
      life: createLifeFixture({
        diary: Array.from({ length: 8 }, (_, i) => makeDiary(i + 1, `2026-10-${String(i + 2).padStart(2, '0')}`, dayZero + (i + 1) * 86_400_000)),
        promises: [
          makeDonePromise(1, dayZero, s4Now),
          makeDonePromise(2, dayZero, s4Now),
          makeDonePromise(3, dayZero, s4Now),
        ],
      }),
      now: s4Now,
      desktopChatTurns: 16,
      activeInteractionDays: 6,
    })
    expect(s4.stageId).toBe('tacit')
    expect(s4.stageLabel).toBe('心照不宣')
    expect(s4.nextStageLabel).toBe('灵魂老友')
    expect(s4.toneHint).toContain('老搭子')
    expect(s4.score).toBeGreaterThanOrEqual(70)
    expect(s4.score).toBeLessThan(90)

    // Stage 5: soulmate (score >= 90, bounded <= 100)
    baseState.config = {
      ...baseState.config,
      intimacy: 400,
      firstMetAt: dayZero,
      petCount: 20,
      sootheCount: 10,
      treatCount: 15,
      tailSlapCount: 2,
    }
    const s5Now = new Date(2026, 10, 15, 12, 0, 0).getTime()
    const s5 = computeRelationshipSummary({
      body: projectBodyState(baseState, '2026-11', '2026-11-15', canonical, s5Now),
      life: createLifeFixture({
        diary: Array.from({ length: 15 }, (_, i) => makeDiary(i + 1, `2026-10-${String(i + 2).padStart(2, '0')}`, dayZero + (i + 1) * 86_400_000)),
        promises: Array.from({ length: 6 }, (_, i) => makeDonePromise(i + 1, dayZero, s5Now)),
      }),
      now: s5Now,
      sharedMemoryCount: 20,
      desktopChatTurns: 30,
      activeInteractionDays: 10,
    })
    expect(s5.stageId).toBe('soulmate')
    expect(s5.stageLabel).toBe('灵魂老友')
    expect(s5.nextStageLabel).toBeUndefined()
    expect(s5.score).toBe(100)
    expect(s5.progressPercent).toBe(100)
    expect(s5.companionDays).toBe(46)
    expect(s5.promisesKept).toBe(6)
    expect(s5.milestones.every(item => item.achieved)).toBe(true)
  })

  it('derives companionDays from earliest diary date when legacy body.json lacks firstMetAt and unlocks specific behavioral milestones', () => {
    const legacyState = initialBodyState(0)
    legacyState.config = { ...legacyState.config, intimacy: 50, sootheCount: 2, tailSlapCount: 1 }
    const diaryCreatedAt = new Date(2026, 10, 5, 21, 30, 0).getTime()
    const promiseDoneAt = new Date(2026, 10, 8, 18, 0, 0).getTime()
    const now = new Date(2026, 10, 14, 10, 0, 0).getTime()

    const summary = computeRelationshipSummary({
      body: projectBodyState(legacyState, '2026-11', '2026-11-14', canonical, now),
      life: createLifeFixture({
        diary: [makeDiary(1, '2026-11-05', diaryCreatedAt)],
        promises: [
          makeDonePromise(1, diaryCreatedAt, promiseDoneAt),
          {
            id: 'pending-1',
            text: '待完成约定',
            dueAt: 0,
            status: 'pending',
            source: 'owner-ui',
            conversation: '',
            createdAt: diaryCreatedAt,
            doneAt: 0,
            remindedAt: 0,
          },
        ],
      }),
      now,
    })

    expect(summary.companionDays).toBe(10)
    expect(summary.promisesKept).toBe(1)

    const byId = new Map(summary.milestones.map(m => [m.id, m]))
    expect(byId.get('first-meeting')).toMatchObject({ achieved: true, achievedAt: diaryCreatedAt })
    expect(byId.get('first-diary')).toMatchObject({ achieved: true, achievedAt: diaryCreatedAt })
    expect(byId.get('first-diary')?.detail).toContain('2026-11-05')
    expect(byId.get('first-promise-kept')).toMatchObject({ achieved: true, achievedAt: promiseDoneAt })
    expect(byId.get('soothe-reconcile')).toMatchObject({ achieved: true })
    expect(byId.get('soothe-reconcile')?.detail).toContain('甩尾')
    expect(byId.get('partner-bond')?.achieved).toBe(false)
    expect(byId.get('soulmate-bond')?.achieved).toBe(false)
  })

  it('preserves optional counter compatibility in body kv and accumulates sootheCount + bounded intimacy on comfort', async () => {
    const now = new Date(2026, 10, 13, 10, 0, 0).getTime()
    vi.spyOn(Date, 'now').mockReturnValue(now)
    const root = await makeTempDir()
    const dbPath = join(root, 'avenlo-core.sqlite')

    // 1. Seeded body kv without optional counters loads cleanly with exact config keys
    const legacyJson = {
      enabled: true,
      cycleStart: '2026-11-02',
      cycleDays: 28,
      periodDays: 5,
      jitter: 0,
      intimacy: 399,
      note: '旧版备注',
      extraPrompt: '',
      alwaysPrompt: '旧版常驻提示',
      legacyExtraKey: 'keep-me',
    }
    writeRawKv(dbPath, 'body', JSON.stringify(legacyJson))

    const store = await HomeBodyStore.open(dbPath)
    const initialView = store.overview('2026-11', '2026-11-13', canonical, undefined, now)
    expect(initialView.config).toEqual({
      enabled: true,
      cycleStart: '2026-11-02',
      cycleDays: 28,
      periodDays: 5,
      jitter: 0,
      intimacy: 399,
      note: '旧版备注',
      extraPrompt: '',
      alwaysPrompt: '旧版常驻提示',
    })
    expect(readBodyInteractionCounts(initialView.config)).toEqual({
      petCount: 0,
      sootheCount: 0,
      treatCount: 0,
      tailSlapCount: 0,
      firstMetAt: 0,
    })

    // 2. Comfort action increments sootheCount, stamps firstMetAt, and clamps intimacy at <= 400
    await store.act('comfort', signal(), canonical)
    const afterFirstComfort = store.overview('2026-11', '2026-11-13', canonical, undefined, now)
    expect(afterFirstComfort.config.sootheCount).toBe(1)
    expect(afterFirstComfort.config.intimacy).toBe(400)
    expect(afterFirstComfort.config.firstMetAt).toBe(now)

    await store.act('comfort', signal(), canonical)
    const afterSecondComfort = store.overview('2026-11', '2026-11-13', canonical, undefined, now)
    expect(afterSecondComfort.config.sootheCount).toBe(2)
    expect(afterSecondComfort.config.intimacy).toBe(400)

    // 3. Updating optional counters and reopening preserves both legacyExtraKey and counters in SQLite
    await store.update({ petCount: 4, treatCount: 3, tailSlapCount: 1 }, signal())
    const [bodyRaw, physRaw] = readKvSnapshot(dbPath, ['body', 'physiology'])
    const persistedRaw = JSON.parse(bodyRaw!) as Record<string, unknown>
    expect(persistedRaw).toMatchObject({
      legacyExtraKey: 'keep-me',
      intimacy: 400,
      sootheCount: 2,
      petCount: 4,
      treatCount: 3,
      tailSlapCount: 1,
      firstMetAt: now,
    })
    expect(physRaw).toBeDefined()
    expect((await readdir(root)).filter(name => name.endsWith('.json'))).toEqual([])

    const reopened = await HomeBodyStore.open(dbPath)
    expect(reopened.overview('2026-11', '2026-11-13', canonical, undefined, now)).toEqual(
      store.overview('2026-11', '2026-11-13', canonical, undefined, now),
    )

    // 4. Rejects negative or non-integer interaction counters without mutating committed data
    await expect(store.update({ petCount: -1 }, signal())).rejects.toThrow(/number/u)
    await expect(store.update({ sootheCount: 1.5 }, signal())).rejects.toThrow(/number/u)

    // 5. Pure applyBodyStateAction('comfort') also increments sootheCount and bounded intimacy without mutating input
    const pureSource = initialBodyState(now)
    const pureComforted = applyBodyStateAction(pureSource, 'comfort', canonical, now)
    expect(pureSource.config.sootheCount).toBeUndefined()
    expect(pureSource.config.intimacy).toBe(0)
    expect(pureComforted.config.sootheCount).toBe(1)
    expect(pureComforted.config.intimacy).toBe(2)
    expect(pureComforted.config.firstMetAt).toBe(now)
  })

  it('progresses users who keep promises and interact across surfaces without grinding manual pet buttons', () => {
    const dayZero = new Date(2026, 9, 1, 9, 0, 0).getTime()
    const now = new Date(2026, 9, 16, 12, 0, 0).getTime()
    const state = builtinBodyState(dayZero)
    // Zero manual pet clicks, zero intimacy grinding
    expect(state.config.intimacy).toBe(0)
    const body = projectBodyState(state, '2026-10', '2026-10-16', canonical, now)

    const keepingPromisesOnly = computeRelationshipSummary({
      body,
      life: createLifeFixture({
        promises: Array.from({ length: 5 }, (_, idx) => makeDonePromise(idx + 1, dayZero, now)),
      }),
      now,
    })
    expect(keepingPromisesOnly.stageId).toBe('warming')
    expect(keepingPromisesOnly.score).toBeGreaterThanOrEqual(20)

    const deepRealInteractions = computeRelationshipSummary({
      body,
      life: createLifeFixture({
        diary: Array.from({ length: 8 }, (_, i) => makeDiary(i + 1, `2026-10-${String(i + 1).padStart(2, '0')}`, dayZero + i * 86_400_000)),
        promises: Array.from({ length: 5 }, (_, idx) => makeDonePromise(idx + 1, dayZero, now)),
      }),
      now,
      sharedMemoryCount: 15,
      activeInteractionDays: 10,
      qqInteractionCount: 12,
      voiceInteractionCount: 3,
    })
    expect(deepRealInteractions.stageId).toBe('tacit')
    expect(deepRealInteractions.score).toBeGreaterThanOrEqual(70)
    expect(deepRealInteractions.milestones.find(m => m.id === 'first-meeting')?.achieved).toBe(true)
    expect(deepRealInteractions.milestones.find(m => m.id === 'partner-bond')?.achieved).toBe(true)

    // Desktop chat turns + >12 shared memories advance score smoothly without pet grinding or 9.6 cap
    const desktopChatOnly = computeRelationshipSummary({
      body,
      life: createLifeFixture(),
      now,
      desktopChatTurns: 20,
      activeInteractionDays: 4,
      sharedMemoryCount: 20,
    })
    // days(9) + crossSurface(4*1.5 + 20*0.5 = 16) + memory(min(15, 20*0.8) = 15) = 40 (warming)
    expect(desktopChatOnly.score).toBe(40)
    expect(desktopChatOnly.stageId).toBe('warming')
    expect(desktopChatOnly.milestones.find(m => m.id === 'first-meeting')?.achieved).toBe(true)
  })

  it('persists monotonic high-watermarks in companion_kv across QQ eviction, rhythm pruning, voice dedupe, desktop chat, and long-term active memories', async () => {
    const root = await makeTempDir()
    const dbPath = join(root, 'avenlo-core.sqlite')
    const coreDb = openCompanionCoreDb(dbPath)
    const oldIso = new Date(2026, 8, 1, 10, 0, 0).toISOString()

    coreDb.withImmediateTx((db, prepare) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS im_identities (platform TEXT, external_uid TEXT, is_owner INTEGER);
        CREATE TABLE IF NOT EXISTS qq_chat_messages (id INTEGER PRIMARY KEY AUTOINCREMENT, scope_key TEXT, direction TEXT, text TEXT, created_at INTEGER);
        CREATE TABLE IF NOT EXISTS memory_cues (id TEXT PRIMARY KEY, session_id TEXT, created_at TEXT, payload_json TEXT);
      `)
      prepare("INSERT INTO im_identities VALUES ('qq', 'owner-1', 1)").run()
      const insQq = prepare('INSERT INTO qq_chat_messages (scope_key, direction, text, created_at) VALUES (?, ?, ?, ?)')
      for (let i = 1; i <= 5; i += 1) {
        insQq.run('owner_main', 'in', `msg-${i}`, new Date(2026, 9, i, 20, 0, 0).getTime())
      }
      const insRhythm = prepare('INSERT INTO companion_rhythm_days (day, weekday, hours_json, updated_at) VALUES (?, 1, ?, ?)')
      insRhythm.run('2026-10-06', '{}', new Date(2026, 9, 6, 12, 0, 0).getTime())
      insRhythm.run('2026-10-07', '{}', new Date(2026, 9, 7, 12, 0, 0).getTime())

      // Seed 20 active long-term memories (>12 old digest cap and >30 days old) + 1 fictional + 1 deleted + 1 ai_background
      const insMem = prepare(
        `INSERT INTO memories (id, status, category, kind, scope_kind, scope_id, text, serial_no, valid_from, valid_to, updated_at, payload_json)
         VALUES (?, ?, ?, 'profile', ?, NULL, ?, ?, NULL, NULL, ?, ?)`,
      )
      for (let i = 1; i <= 20; i += 1) {
        const isVoice = i <= 2
        insMem.run(
          `mem-${i}`,
          'active',
          'user_fact',
          'global',
          `长期真实记忆 ${i}`,
          i,
          oldIso,
          JSON.stringify(isVoice
            ? { id: `mem-${i}`, createdAt: oldIso, source: { kind: 'avenlo-voice', sessionId: 'avenlo-pet:voice:root-1' }, tags: ['voice'] }
            : { id: `mem-${i}`, createdAt: oldIso }),
        )
      }
      insMem.run('mem-fict', 'active', 'user_fact', 'global', '虚构记忆', 21, oldIso, JSON.stringify({ source: { nature: 'fictional' } }))
      insMem.run('mem-del', 'deleted', 'user_fact', 'global', '已删记忆', 22, oldIso, JSON.stringify({}))
      insMem.run('mem-bg', 'active', 'ai_background', 'global', '背景设定', 23, oldIso, JSON.stringify({}))
      insMem.run('mem-ws', 'active', 'user_fact', 'workspace', '工作区记忆', 24, oldIso, JSON.stringify({}))

      // Seed 2 voice cues that coexist with the 2 consolidated voice memories above -> must deduplicate to 2, NEVER 4!
      const insCue = prepare('INSERT INTO memory_cues (id, session_id, created_at, payload_json) VALUES (?, ?, ?, ?)')
      insCue.run('vc-1', 'avenlo-pet:voice:root-1', new Date(2026, 9, 8, 12, 0, 0).getTime().toString(), '{}')
      insCue.run('vc-2', 'avenlo-pet:voice:root-1', new Date(2026, 9, 9, 12, 0, 0).toISOString(), '{}')
    })

    expect(countActiveSharedMemories(coreDb)).toBe(20)
    expect(recordDesktopChatTurn(coreDb, new Date(2026, 9, 10, 14, 0, 0).getTime())).toBe(true)
    expect(recordDesktopChatTurn(coreDb, new Date(2026, 9, 10, 15, 0, 0).getTime())).toBe(true)

    const initial = readCrossSurfaceRelationshipMetrics(coreDb)
    expect(initial.sharedMemoryCount).toBe(20)
    expect(initial.desktopChatTurns).toBe(2)
    expect(initial.qqInteractionCount).toBe(5)
    expect(initial.voiceInteractionCount).toBe(2)
    // 5 QQ days + 2 rhythm days + 1 old memory day + 1 valid ISO cue day (vc-2) + 1 desktop chat day = 10
    expect(initial.activeInteractionDays).toBe(10)

    // Verify watermark persisted in companion_kv
    const [kvRaw] = readKvSnapshot(dbPath, [RELATIONSHIP_CUMULATIVE_KV_KEY])
    expect(kvRaw).toBeDefined()

    // Simulate rolling eviction: delete oldest 3 QQ rows, clear rhythm days & voice cues, then insert 2 new QQ rows
    coreDb.withImmediateTx((_db, prepare) => {
      prepare('DELETE FROM qq_chat_messages WHERE id <= 3').run()
      prepare('DELETE FROM companion_rhythm_days').run()
      prepare('DELETE FROM memory_cues').run()
      const insQq = prepare('INSERT INTO qq_chat_messages (scope_key, direction, text, created_at) VALUES (?, ?, ?, ?)')
      insQq.run('owner_main', 'in', 'msg-6', new Date(2026, 9, 11, 20, 0, 0).getTime())
      insQq.run('owner_main', 'in', 'msg-7', new Date(2026, 9, 12, 20, 0, 0).getTime())
    })

    const afterEviction = readCrossSurfaceRelationshipMetrics(coreDb)
    expect(afterEviction.qqInteractionCount).toBe(7)
    expect(afterEviction.voiceInteractionCount).toBe(2)
    expect(afterEviction.desktopChatTurns).toBe(2)
    expect(afterEviction.activeInteractionDays).toBe(12)
    expect(afterEviction.sharedMemoryCount).toBe(20)
    coreDb.close()
  })
})
