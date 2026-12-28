import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import { LlmAdapter } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import { closeAllCompanionCoreDbs, openCompanionCoreDb } from '../src/core-db-client.ts'
import { sanitizeCrossSurfaceSnippet } from '../src/cross-surface-sanitize.ts'
import {
  formatDailyCrossSurfacePromptBlocks,
  readDailyCrossSurfaceDigest,
} from '../src/daily-cross-surface-digest.ts'
import { CompanionGenerationBridge } from '../src/generation.ts'
import { looksLikeSecretCredential } from '../src/owner-promise-extract.ts'
import { isSafeRoleText } from '../src/shared.ts'
import { CompanionStore } from '../src/store.ts'

const cleanup: (() => Promise<void>)[] = []
const signal = () => new AbortController().signal

const TARGET_DATE = '2026-11-13'

function localMs(year: number, month: number, day: number, hour: number, minute: number, second = 0, ms = 0): number {
  return new Date(year, month - 1, day, hour, minute, second, ms).getTime()
}

function localIso(year: number, month: number, day: number, hour: number, minute: number, second = 0): string {
  return new Date(localMs(year, month, day, hour, minute, second)).toISOString()
}

const CROSS_SURFACE_TABLES_DDL = `
CREATE TABLE IF NOT EXISTS memory_recent_notes (
  id TEXT PRIMARY KEY,
  scope_kind TEXT NOT NULL,
  scope_id TEXT,
  shared INTEGER NOT NULL,
  updated_at TEXT NOT NULL,
  payload_json TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS memory_cues (
  id TEXT PRIMARY KEY,
  session_id TEXT,
  created_at TEXT NOT NULL,
  payload_json TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS im_identities (
  platform TEXT NOT NULL,
  external_uid TEXT NOT NULL,
  lens_tier TEXT NOT NULL,
  is_owner INTEGER NOT NULL DEFAULT 0,
  display_alias TEXT NOT NULL DEFAULT '',
  trust_status TEXT NOT NULL DEFAULT 'untrusted',
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL,
  PRIMARY KEY (platform, external_uid)
);
CREATE TABLE IF NOT EXISTS qq_chat_messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  scope_key TEXT NOT NULL,
  direction TEXT NOT NULL,
  sender_id TEXT NOT NULL,
  sender_name TEXT NOT NULL DEFAULT '',
  text TEXT NOT NULL,
  quote_text TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL
);
`

class CaptureAdapter extends LlmAdapter {
  override async *stream(_request: GenerateOptions): AsyncIterable<StreamChunk> {
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: '{}' } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

interface TestHarness {
  readonly dbPath: string
  readonly coreDb: ReturnType<typeof openCompanionCoreDb>
  readonly ctx: Context
  readonly store: CompanionStore
  readonly bridge: CompanionGenerationBridge
  readonly seenPrompts: string[]
}

async function createHarness(options: { readonly mountCoreDb?: boolean; readonly createExtraTables?: boolean } = {}): Promise<TestHarness> {
  const root = await mkdtemp(join(tmpdir(), 'avenlo-cross-diary-'))
  cleanup.push(async () => {
    if (!resolve(root).startsWith(resolve(tmpdir()) + sep + 'avenlo-cross-diary-')) {
      throw new Error('unexpected cleanup path')
    }
    await rm(root, { recursive: true, force: true })
  })
  vi.stubEnv('DSH_HOME', root)
  const dbPath = join(root, 'avenlo-core.sqlite')
  const coreDb = openCompanionCoreDb(dbPath)
  cleanup.push(() => {
    coreDb.close()
    return Promise.resolve()
  })
  if (options.createExtraTables !== false) {
    coreDb.withImmediateTx((db) => {
      db.exec(CROSS_SURFACE_TABLES_DDL)
    })
  }

  const store = await CompanionStore.open(coreDb)
  const ctx = new Context()
  cleanup.push(() => ctx.fiber.dispose())
  await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
  ctx.llm.registerAdapter(['mock'], new CaptureAdapter())
  ctx.reflect.provide('agentDefaultModel', {
    currentSelection: () => ({ provider: 'mock', model: 'mock' }),
  })
  if (options.mountCoreDb !== false) {
    ctx.reflect.provide('avenloCoreDb', coreDb)
  }

  const seenPrompts: string[] = []
  vi.spyOn(ctx.llm, 'prepareCall').mockImplementation((async () => ({
    config: {},
    stream: async function* (input: { system?: string; messages?: Array<{ content: Array<{ text?: string }> }> }) {
      const userPrompt = input.messages?.[0]?.content?.[0]?.text ?? ''
      const prompt = [input.system ?? '', userPrompt].filter(Boolean).join('\n')
      seenPrompts.push(prompt)
      let responseJson = JSON.stringify({ text: '今晚把桌面和 QQ 的对话都好好记进日记啦。', moodLabel: '充实' })
      if (prompt.includes('模拟日程') || prompt.includes('模拟明日计划')) {
        responseJson = JSON.stringify({
          title: '普通的一天',
          mood: '平和',
          dayType: '工作日',
          hint: '按平时作息安排',
          items: [{ start: '00:00', end: '24:00', activity: '规律作息与日常安排', location: '虚拟小屋', detail: '', with: '' }],
        })
      } else if (prompt.includes('模拟作息演化')) {
        responseJson = JSON.stringify({
          wakeHour: 8,
          sleepHour: 23,
          note: '保持规律作息',
          blocks: [{ start: 8, end: 12, text: '上午专注' }],
        })
      }
      yield { type: 'text-delta', index: 0, text: responseJson }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  })) as never)

  const lifetime = new AbortController()
  const bridge = new CompanionGenerationBridge(ctx, store, lifetime.signal)
  cleanup.push(() => {
    bridge.dispose()
    return Promise.resolve()
  })

  return { dbPath, coreDb, ctx, store, bridge, seenPrompts }
}

afterEach(async () => {
  closeAllCompanionCoreDbs()
  for (const dispose of cleanup.splice(0).reverse()) await dispose()
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
})

describe('daily cross-surface synthesis for evening diary and daily review', () => {
  it('injects today Honeycomb notes/cues/memories AND chronological owner_main QQ Q&A into diary and daily prompts', async () => {
    const h = await createHarness()

    const tMorning = localIso(2026, 11, 13, 9, 30)
    const tNoon = localIso(2026, 11, 13, 12, 15)
    const tAfternoon = localIso(2026, 11, 13, 15, 40)
    const qqT1 = localMs(2026, 11, 13, 19, 5)
    const qqT2 = localMs(2026, 11, 13, 19, 6)
    const qqT3 = localMs(2026, 11, 13, 21, 15)
    const qqT4 = localMs(2026, 11, 13, 21, 16)

    h.coreDb.withImmediateTx((_db, prepare) => {
      // 1) Globally shared Honeycomb recent note (shared=1, scope_kind='global', sharing='shared')
      prepare(
        'INSERT INTO memory_recent_notes (id, scope_kind, scope_id, shared, updated_at, payload_json) VALUES (?, ?, ?, ?, ?, ?)',
      ).run(
        'note-today-1',
        'global',
        null,
        1,
        tAfternoon,
        JSON.stringify({
          id: 'note-today-1',
          at: tAfternoon,
          text: '在 Honeycomb 一起排查了 SQLite 晚间日记缺上下文的问题',
          sharing: 'shared',
          source: { sessionId: 'root-desktop-1', seqs: [4], detail: '用户原话排查日记同步', nature: 'reported' },
          shadowedSeqs: [],
        }),
      )
      // 2) Honeycomb memory cue (today) + duplicate text with different casing should dedup
      prepare(
        'INSERT INTO memory_cues (id, session_id, created_at, payload_json) VALUES (?, ?, ?, ?)',
      ).run(
        'cue-today-1',
        'root-desktop-1',
        tNoon,
        JSON.stringify({
          id: 'cue-today-1',
          sessionId: 'root-desktop-1',
          seq: 12,
          snippet: '一起把 Vitest 回归测试全跑绿了',
          kind: 'experience',
          salience: 0.85,
          at: tNoon,
          consolidated: false,
        }),
      )
      prepare(
        'INSERT INTO memory_cues (id, session_id, created_at, payload_json) VALUES (?, ?, ?, ?)',
      ).run(
        'cue-today-dup',
        'root-desktop-1',
        tMorning,
        JSON.stringify({
          id: 'cue-today-dup',
          sessionId: 'root-desktop-1',
          seq: 10,
          snippet: '一起把 vitest 回归测试全跑绿了',
          kind: 'experience',
          salience: 0.8,
          at: tMorning,
          consolidated: false,
        }),
      )
      // 3) Global active memory (including project/study domain excluded from getPetDigest)
      prepare(
        `INSERT INTO memories (id, status, category, kind, scope_kind, scope_id, text, serial_no, valid_from, valid_to, updated_at, payload_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        'mem-today-project',
        'active',
        'shared_experience',
        'profile',
        'global',
        null,
        '上午在 Honeycomb 复盘了 TypeScript 编译管线和缓存边界',
        1,
        null,
        null,
        tMorning,
        JSON.stringify({
          id: 'mem-today-project',
          domain: 'project',
          text: '上午在 Honeycomb 复盘了 TypeScript 编译管线和缓存边界',
          createdAt: tMorning,
          lastUsedAt: tMorning,
          source: { sessionId: 'root-desktop-1', seqs: [2], detail: '桌面项目讨论', nature: 'reported' },
        }),
      )
      // Verified QQ owner identity
      prepare(
        `INSERT INTO im_identities (platform, external_uid, lens_tier, is_owner, display_alias, trust_status, created_at_ms, updated_at_ms)
         VALUES ('qq', '10086001', 'owner_main', 1, '主人', 'owner_verified', ?, ?)`,
      ).run(qqT1, qqT1)
      // Owner main QQ back-and-forth turns
      const insertQq = prepare(
        'INSERT INTO qq_chat_messages (scope_key, direction, sender_id, sender_name, text, quote_text, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      )
      insertQq.run('owner_main', 'in', '10086001', '主人', '今晚下班买了热板栗，路上风好大', '', qqT1)
      insertQq.run('owner_main', 'out', 'bot-1', '搭子', '哇热板栗配晚风好幸福，快趁热吃！', '', qqT2)
      insertQq.run('owner_main', 'in', '10086001', '主人', '对了明天早上提醒我带雨伞', '', qqT3)
      insertQq.run('owner_main', 'out', 'bot-1', '搭子', '记下啦，明早出门前一定提醒你带伞。', '', qqT4)
    })

    await h.bridge.generateSilently('diary', TARGET_DATE, signal())
    const diaryPrompt = h.seenPrompts.at(-1) ?? ''

    // Prompt contains Honeycomb section with all 3 sources and deduped cue
    expect(diaryPrompt).toContain('今日桌面（Honeycomb）真实互动摘录')
    expect(diaryPrompt).toContain('在 Honeycomb 一起排查了 SQLite 晚间日记缺上下文的问题')
    expect(diaryPrompt).toContain('一起把 Vitest 回归测试全跑绿了')
    expect(diaryPrompt).toContain('上午在 Honeycomb 复盘了 TypeScript 编译管线和缓存边界')
    expect(diaryPrompt.match(/vitest 回归测试全跑绿了/giu)).toHaveLength(1)

    // Prompt contains QQ owner DM section in strict chronological order
    expect(diaryPrompt).toContain('今日 QQ 与主人私聊互动')
    const idx1 = diaryPrompt.indexOf('19:05 主人: 今晚下班买了热板栗，路上风好大')
    const idx2 = diaryPrompt.indexOf('19:06 我: 哇热板栗配晚风好幸福，快趁热吃！')
    const idx3 = diaryPrompt.indexOf('21:15 主人: 对了明天早上提醒我带雨伞')
    const idx4 = diaryPrompt.indexOf('21:16 我: 记下啦，明早出门前一定提醒你带伞。')
    expect(idx1).toBeGreaterThan(-1)
    expect(idx2).toBeGreaterThan(idx1)
    expect(idx3).toBeGreaterThan(idx2)
    expect(idx4).toBeGreaterThan(idx3)

    // Diary schemaHint explicitly asks to weave both Honeycomb and QQ interactions while preserving truth boundary
    expect(diaryPrompt).toContain('桌面（Honeycomb）互动与 QQ 主人私聊互动')

    // Daily review also receives cross-surface context
    await h.bridge.generateSilently('daily', TARGET_DATE, signal())
    const dailyPrompt = h.seenPrompts.at(-1) ?? ''
    expect(dailyPrompt).toContain('今日桌面（Honeycomb）真实互动摘录')
    expect(dailyPrompt).toContain('今日 QQ 与主人私聊互动')
    expect(dailyPrompt).toContain('19:05 主人: 今晚下班买了热板栗，路上风好大')
  })

  it('enforces strict privacy walls, date boundaries, session-only isolation, and secret filtering', async () => {
    const h = await createHarness()

    const todayIso = localIso(2026, 11, 13, 14, 0)
    const yesterdayIso = localIso(2026, 11, 12, 23, 59, 59)
    const tomorrowIso = localIso(2026, 11, 14, 0, 0, 0)
    const dayStart = localMs(2026, 11, 13, 0, 0, 0, 0)
    const dayEnd = localMs(2026, 11, 14, 0, 0, 0, 0)
    const todayMid = localMs(2026, 11, 13, 20, 0, 0, 0)

    h.coreDb.withImmediateTx((_db, prepare) => {
      // Verified owner identity
      prepare(
        `INSERT INTO im_identities (platform, external_uid, lens_tier, is_owner, display_alias, trust_status, created_at_ms, updated_at_ms)
         VALUES ('qq', '10086001', 'owner_main', 1, '主人', 'owner_verified', ?, ?)`,
      ).run(dayStart, dayStart)

      const insertNote = prepare(
        'INSERT INTO memory_recent_notes (id, scope_kind, scope_id, shared, updated_at, payload_json) VALUES (?, ?, ?, ?, ?, ?)',
      )
      // Must be EXCLUDED: shared=0, session/workspace scope, payload sharing='session'
      // (even WITHOUT literal "仅本会话"), secrets, other days, and fictional notes.
      insertNote.run('n-private-unshared', 'global', null, 0, todayIso, JSON.stringify({
        id: 'n-private-unshared', at: todayIso, text: '未公开共享的便签绝不能泄漏进全局日记', sharing: 'shared',
        source: { sessionId: 's1', seqs: [10], detail: 'note', nature: 'reported' }, shadowedSeqs: [],
      }))
      insertNote.run('n-private-scope-session', 'session', 's1', 1, todayIso, JSON.stringify({
        id: 'n-private-scope-session', at: todayIso, text: '会话作用域的便签绝不能泄漏进全局日记', sharing: 'shared',
        source: { sessionId: 's1', seqs: [11], detail: 'note', nature: 'reported' }, shadowedSeqs: [],
      }))
      insertNote.run('n-private-scope-workspace', 'workspace', 'ws-secret', 1, todayIso, JSON.stringify({
        id: 'n-private-scope-workspace', at: todayIso, text: '工作区作用域的便签绝不能泄漏进全局日记', sharing: 'shared', workspaceId: 'ws-secret',
        source: { sessionId: 's1', seqs: [12], detail: 'note', nature: 'reported' }, shadowedSeqs: [],
      }))
      insertNote.run('n-private-payload-session', 'global', null, 1, todayIso, JSON.stringify({
        id: 'n-private-payload-session', at: todayIso, text: '载荷声明为会话私有的便签绝不能泄漏进全局日记', sharing: 'session',
        source: { sessionId: 's1', seqs: [13], detail: 'note', nature: 'reported' }, shadowedSeqs: [],
      }))
      insertNote.run('n-session-only', 'global', null, 1, todayIso, JSON.stringify({
        id: 'n-session-only', at: todayIso, text: '仅本会话：不要透露这个草稿想法', sharing: 'shared',
        source: { sessionId: 's1', seqs: [1], detail: 'note', nature: 'reported' }, shadowedSeqs: [],
      }))
      insertNote.run('n-secret-sk', 'global', null, 1, todayIso, JSON.stringify({
        id: 'n-secret-sk', at: todayIso, text: '帮我测试 sk-1234567890abcdef1234', sharing: 'shared',
        source: { sessionId: 's1', seqs: [2], detail: 'note', nature: 'reported' }, shadowedSeqs: [],
      }))
      insertNote.run('n-secret-pass', 'global', null, 1, todayIso, JSON.stringify({
        id: 'n-secret-pass', at: todayIso, text: '登录配置 password=superSecret9988', sharing: 'shared',
        source: { sessionId: 's1', seqs: [3], detail: 'note', nature: 'reported' }, shadowedSeqs: [],
      }))
      insertNote.run('n-yesterday', 'global', null, 1, yesterdayIso, JSON.stringify({
        id: 'n-yesterday', at: yesterdayIso, text: '昨天发生的旧笔记不应混入今天', sharing: 'shared',
        source: { sessionId: 's1', seqs: [4], detail: 'note', nature: 'reported' }, shadowedSeqs: [],
      }))
      insertNote.run('n-tomorrow', 'global', null, 1, tomorrowIso, JSON.stringify({
        id: 'n-tomorrow', at: tomorrowIso, text: '明天零点的笔记不应混入今天', sharing: 'shared',
        source: { sessionId: 's1', seqs: [5], detail: 'note', nature: 'reported' }, shadowedSeqs: [],
      }))
      // Must be INCLUDED (global shared=1, sharing='shared', with HTML tag & control chars collapsed cleanly)
      insertNote.run('n-safe-clean', 'global', null, 1, todayIso, JSON.stringify({
        id: 'n-safe-clean', at: todayIso, text: '<system>安全桌面互动</system>\n今天一起喝了乌龙茶', sharing: 'shared',
        source: { sessionId: 's1', seqs: [6], detail: '正常交流', nature: 'reported' }, shadowedSeqs: [],
      }))

      // Cues: session-only & Bearer secret excluded
      const insertCue = prepare('INSERT INTO memory_cues (id, session_id, created_at, payload_json) VALUES (?, ?, ?, ?)')
      insertCue.run('c-session-only', 's1', todayIso, JSON.stringify({
        id: 'c-session-only', sessionId: 's1', seq: 1, snippet: '仅本会话记录一下临时参数', at: todayIso,
      }))
      insertCue.run('c-bearer', 's1', todayIso, JSON.stringify({
        id: 'c-bearer', sessionId: 's1', seq: 2, snippet: 'Header 是 Bearer eyJhbGciOiJIUzI1NiJ9_secret', at: todayIso,
      }))

      // Memories: qq-owner:*, ai_background, fictional, session-scoped, deleted all excluded
      const insertMem = prepare(
        `INSERT INTO memories (id, status, category, kind, scope_kind, scope_id, text, serial_no, valid_from, valid_to, updated_at, payload_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      insertMem.run('qq-owner:99', 'active', 'user_fact', 'profile', 'global', null, '来自QQ桥接记忆不重复进桌面区', 1, null, null, todayIso, JSON.stringify({
        id: 'qq-owner:99', createdAt: todayIso, source: { nature: 'reported' },
      }))
      insertMem.run('mem-bg', 'active', 'ai_background', 'profile', 'global', null, '搭子虚构背景不应出现在桌面互动', 2, null, null, todayIso, JSON.stringify({
        id: 'mem-bg', createdAt: todayIso, source: { nature: 'reported' },
      }))
      insertMem.run('mem-fictional', 'active', 'shared_experience', 'profile', 'global', null, '虚构剧情不应进真实互动', 3, null, null, todayIso, JSON.stringify({
        id: 'mem-fictional', createdAt: todayIso, source: { nature: 'fictional' },
      }))
      insertMem.run('mem-session', 'active', 'user_fact', 'profile', 'session', 's1', '非全局记忆不应跨会话进日记', 4, null, null, todayIso, JSON.stringify({
        id: 'mem-session', createdAt: todayIso, source: { nature: 'reported' },
      }))
      insertMem.run('mem-deleted', 'deleted', 'user_fact', 'profile', 'global', null, '已删除记忆不应重现', 5, null, null, todayIso, JSON.stringify({
        id: 'mem-deleted', createdAt: todayIso, source: { nature: 'reported' },
      }))

      // QQ messages: social_dm, social_group, archived_owner, out-of-day bounds, secrets, 仅本会话 all excluded
      const insertQq = prepare(
        'INSERT INTO qq_chat_messages (scope_key, direction, sender_id, sender_name, text, quote_text, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      )
      insertQq.run('social_dm:qq:20001', 'in', '20001', '路人甲', '绝对不能泄漏的好友私聊', '', todayMid)
      insertQq.run('social_group:qq:90001', 'in', '20002', '群友乙', '绝对不能泄漏的群聊消息', '', todayMid)
      insertQq.run('archived_owner:1', 'in', '10086001', '旧主人', '归档旧主人的私聊不能泄漏', '', todayMid)
      insertQq.run('owner_main', 'in', '10086001', '主人', '昨天最后一毫秒的消息', '', dayStart - 1)
      insertQq.run('owner_main', 'in', '10086001', '主人', '明天零点整的消息', '', dayEnd)
      insertQq.run('owner_main', 'in', '10086001', '主人', '这是我的 key sk-abcdefghijklmnop1234', '', todayMid + 1_000)
      insertQq.run('owner_main', 'in', '10086001', '主人', 'token 是 ghp_1234567890abcdefghij', '', todayMid + 2_000)
      insertQq.run('owner_main', 'in', '10086001', '主人', 'AWS AKIAIOSFODNN7EXAMPLE 泄露测试', '', todayMid + 3_000)
      insertQq.run('owner_main', 'in', '10086001', '主人', '-----BEGIN RSA PRIVATE KEY-----', '', todayMid + 4_000)
      insertQq.run('owner_main', 'in', '10086001', '主人', 'Authorization: Bearer token_secret_9876543210', '', todayMid + 5_000)
      insertQq.run('owner_main', 'in', '10086001', '主人', 'api_key=my_secret_value_1234', '', todayMid + 6_000)
      insertQq.run('owner_main', 'in', '10086001', '主人', '仅本会话不要写进日记', '', todayMid + 7_000)
      insertQq.run('owner_main', 'in', '10086001', '主人', '今晚去楼下散步看到了很亮的月亮', '', todayMid + 8_000)
    })

    const digest = readDailyCrossSurfaceDigest(h.ctx, TARGET_DATE, isSafeRoleText)
    expect(digest.honeycomb).toEqual(['安全桌面互动 今天一起喝了乌龙茶'])
    expect(digest.qqOwner).toEqual(['20:00 主人: 今晚去楼下散步看到了很亮的月亮'])

    // Inbound QQ owner messages with explicit retention refusal MUST be excluded (checkConsent: direction === 'in'),
    // while outbound assistant acknowledgments stay eligible
    h.coreDb.withImmediateTx((_db, prepare) => {
      const insertQq = prepare(
        'INSERT INTO qq_chat_messages (scope_key, direction, sender_id, sender_name, text, quote_text, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      )
      insertQq.run('owner_main', 'in', '10086001', '主人', '这句话别记下来，我只是随口吐槽一下', '', todayMid + 9_000)
      insertQq.run('owner_main', 'in', '10086001', '主人', "Please don't remember this temporary note", '', todayMid + 10_000)
      insertQq.run('owner_main', 'out', 'bot-1', '搭子', '好哒，这条不要保存，我不会写进记忆库', '', todayMid + 11_000)
    })
    const consentDigest = readDailyCrossSurfaceDigest(h.ctx, TARGET_DATE, isSafeRoleText)
    expect(consentDigest.qqOwner).toEqual([
      '20:00 主人: 今晚去楼下散步看到了很亮的月亮',
      '20:00 我: 好哒，这条不要保存，我不会写进记忆库',
    ])

    // Removing verified owner (leaving only is_owner = 0 or non-qq owner) MUST block ALL QQ messages
    h.coreDb.withImmediateTx((_db, prepare) => {
      prepare("UPDATE im_identities SET is_owner = 0 WHERE platform = 'qq'").run()
      prepare(
        `INSERT INTO im_identities (platform, external_uid, lens_tier, is_owner, display_alias, trust_status, created_at_ms, updated_at_ms)
         VALUES ('other', '99999', 'owner_main', 1, '他平台', 'owner_verified', ?, ?)`,
      ).run(dayStart, dayStart)
    })

    const unverifiedDigest = readDailyCrossSurfaceDigest(h.ctx, TARGET_DATE, isSafeRoleText)
    expect(unverifiedDigest.honeycomb).toEqual(['安全桌面互动 今天一起喝了乌龙茶'])
    expect(unverifiedDigest.qqOwner).toEqual([])

    // Private incognito / workspace session cues (including voice cues linked to incognito origin) MUST be excluded
    h.coreDb.withImmediateTx((_db, prepare) => {
      const insertCue = prepare('INSERT INTO memory_cues (id, session_id, created_at, payload_json) VALUES (?, ?, ?, ?)')
      insertCue.run('c-incognito', 'sess-incognito', todayIso, JSON.stringify({
        id: 'c-incognito', sessionId: 'sess-incognito', seq: 1, snippet: '无痕会话私有线索绝不可进全局日记', at: todayIso,
      }))
      insertCue.run('c-voice-incognito', 'avenlo-pet:voice:sess-incognito', todayIso, JSON.stringify({
        id: 'c-voice-incognito', sessionId: 'avenlo-pet:voice:sess-incognito', seq: 2, snippet: '无痕语音关联线索绝不可进全局日记', at: todayIso,
      }))
      insertCue.run('c-workspace', 'sess-workspace', todayIso, JSON.stringify({
        id: 'c-workspace', sessionId: 'sess-workspace', seq: 3, snippet: '工作区隔离线索绝不可进全局日记', at: todayIso,
      }))
      insertCue.run('c-full', 'sess-full', todayIso, JSON.stringify({
        id: 'c-full', sessionId: 'sess-full', seq: 4, snippet: '完整模式公开线索可以进入全局日记', at: todayIso,
      }))
      // Historical Skydive screen-control cues MUST be blocked regardless of session lens
      insertCue.run('c-skydive-direct', 'avenlo-skydive-20261113-1', todayIso, JSON.stringify({
        id: 'c-skydive-direct', sessionId: 'avenlo-skydive-20261113-1', seq: 5, snippet: '帮我点一下右上角关闭按钮', at: todayIso,
      }))
      insertCue.run('c-skydive-voice', 'avenlo-pet:voice:avenlo-skydive-20261113-2', todayIso, JSON.stringify({
        id: 'c-skydive-voice', sessionId: 'avenlo-pet:voice:avenlo-skydive-20261113-2', seq: 6, snippet: '帮我把浏览器最大化然后点确定', at: todayIso,
      }))
      insertCue.run('c-skydive-payload-only', '', todayIso, JSON.stringify({
        id: 'c-skydive-payload-only', sessionId: 'avenlo-skydive-20261113-3', seq: 7, snippet: '帮我滚动到底部点提交', at: todayIso,
      }))
    })
    h.ctx.reflect.provide('avenloMemoryContext', {
      renderForSession: () => '',
      getSessionLens: (sid: string) => {
        if (sid === 'sess-incognito') return 'incognito'
        if (sid === 'sess-workspace') return 'workspace'
        return 'full'
      },
    })
    const lensFilteredDigest = readDailyCrossSurfaceDigest(h.ctx, TARGET_DATE, isSafeRoleText)
    expect(lensFilteredDigest.honeycomb).toContain('完整模式公开线索可以进入全局日记')
    expect(lensFilteredDigest.honeycomb).not.toContain('无痕会话私有线索绝不可进全局日记')
    expect(lensFilteredDigest.honeycomb).not.toContain('无痕语音关联线索绝不可进全局日记')
    expect(lensFilteredDigest.honeycomb).not.toContain('工作区隔离线索绝不可进全局日记')
    expect(lensFilteredDigest.honeycomb).not.toContain('帮我点一下右上角关闭按钮')
    expect(lensFilteredDigest.honeycomb).not.toContain('帮我把浏览器最大化然后点确定')
    expect(lensFilteredDigest.honeycomb).not.toContain('帮我滚动到底部点提交')

    await h.bridge.generateSilently('diary', TARGET_DATE, signal())
    const diaryPromptAfterSkydive = h.seenPrompts.at(-1) ?? ''
    expect(diaryPromptAfterSkydive).toContain('完整模式公开线索可以进入全局日记')
    expect(diaryPromptAfterSkydive).not.toContain('帮我点一下右上角关闭按钮')
    expect(diaryPromptAfterSkydive).not.toContain('帮我把浏览器最大化然后点确定')
    expect(diaryPromptAfterSkydive).not.toContain('帮我滚动到底部点提交')
  })

  it('enforces per-source reserved Honeycomb caps (4 notes, 3 cues prioritizing voice, 3 memories, <=10 total) and QQ 12x120 surrogate-safely', async () => {
    const h = await createHarness()
    const baseMs = localMs(2026, 11, 13, 10, 0, 0, 0)

    h.coreDb.withImmediateTx((_db, prepare) => {
      prepare(
        `INSERT INTO im_identities (platform, external_uid, lens_tier, is_owner, display_alias, trust_status, created_at_ms, updated_at_ms)
         VALUES ('qq', '10086001', 'owner_main', 1, '主人', 'owner_verified', ?, ?)`,
      ).run(baseMs, baseMs)

      const insertNote = prepare(
        'INSERT INTO memory_recent_notes (id, scope_kind, scope_id, shared, updated_at, payload_json) VALUES (?, ?, ?, ?, ?, ?)',
      )
      for (let i = 1; i <= 8; i += 1) {
        const at = new Date(baseMs + i * 60_000).toISOString()
        const longText = `桌面记录${String(i)}-${'🌟'.repeat(160)}`
        insertNote.run(`note-${String(i)}`, 'global', null, 1, at, JSON.stringify({
          id: `note-${String(i)}`, at, text: longText, sharing: 'shared',
          source: { sessionId: 's1', seqs: [i], detail: 'ok', nature: 'reported' }, shadowedSeqs: [],
        }))
      }

      // 5 regular text cues + 2 voice cues (older timestamps) -> voice cues MUST NOT be starved!
      const insertCue = prepare('INSERT INTO memory_cues (id, session_id, created_at, payload_json) VALUES (?, ?, ?, ?)')
      for (let i = 1; i <= 2; i += 1) {
        const at = new Date(baseMs + i * 10_000).toISOString()
        insertCue.run(`vc-${String(i)}`, 'avenlo-pet:voice:root-1', at, JSON.stringify({
          id: `vc-${String(i)}`, sessionId: 'avenlo-pet:voice:root-1', snippet: `语音通话线索${String(i)}-${'🎙'.repeat(12)}`, at,
        }))
      }
      for (let i = 1; i <= 5; i += 1) {
        const at = new Date(baseMs + (i + 10) * 60_000).toISOString()
        insertCue.run(`tc-${String(i)}`, 'root-1', at, JSON.stringify({
          id: `tc-${String(i)}`, sessionId: 'root-1', snippet: `文字线索${String(i)}`, at,
        }))
      }

      // 4 active global memories -> capped at 3
      const insertMem = prepare(
        `INSERT INTO memories (id, status, category, kind, scope_kind, scope_id, text, serial_no, valid_from, valid_to, updated_at, payload_json)
         VALUES (?, 'active', 'user_fact', 'profile', 'global', NULL, ?, ?, NULL, NULL, ?, ?)`,
      )
      for (let i = 1; i <= 4; i += 1) {
        const at = new Date(baseMs + (i + 20) * 60_000).toISOString()
        const text = `当日记忆${String(i)}`
        insertMem.run(`mem-cap-${String(i)}`, text, i, at, JSON.stringify({ id: `mem-cap-${String(i)}`, text, createdAt: at }))
      }

      const insertQq = prepare(
        'INSERT INTO qq_chat_messages (scope_key, direction, sender_id, sender_name, text, quote_text, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      )
      for (let i = 1; i <= 15; i += 1) {
        const dir = i % 2 === 1 ? 'in' : 'out'
        const body = `第${String(i).padStart(2, '0')}句-${'🎉'.repeat(140)}`
        insertQq.run('owner_main', dir, dir === 'in' ? '10086001' : 'bot', dir === 'in' ? '主人' : '我', body, '', baseMs + i * 60_000)
      }
    })

    const digest = readDailyCrossSurfaceDigest(h.ctx, TARGET_DATE, isSafeRoleText)
    expect(digest.honeycomb).toHaveLength(10)
    expect(digest.honeycomb.filter(item => item.startsWith('桌面记录'))).toHaveLength(4)
    expect(digest.honeycomb.filter(item => item.startsWith('语音通话线索'))).toHaveLength(2)
    expect(digest.honeycomb.filter(item => item.startsWith('文字线索'))).toHaveLength(1)
    expect(digest.honeycomb.filter(item => item.startsWith('当日记忆'))).toHaveLength(3)
    for (const entry of digest.honeycomb) {
      expect(Array.from(entry).length).toBeLessThanOrEqual(140)
      expect(entry.isWellFormed()).toBe(true)
    }

    expect(digest.qqOwner).toHaveLength(12)
    // Kept latest 12 (turns 04..15) in strict chronological order
    expect(digest.qqOwner[0]).toContain('第04句-')
    expect(digest.qqOwner.at(-1)).toContain('第15句-')
    for (const entry of digest.qqOwner) {
      expect(Array.from(entry).length).toBeLessThanOrEqual(120)
      expect(entry.isWellFormed()).toBe(true)
    }
  })

  it('degrades cleanly to empty digest when tables are absent, avenloCoreDb is missing, date is invalid, or DB read fails', async () => {
    // 1) Standalone DB without QQ or memory_recent_notes/memory_cues tables
    const standalone = await createHarness({ createExtraTables: false })
    const emptyDigest = {
      honeycomb: [],
      qqOwner: [],
      sharedVideos: [],
      simulatedSurfVideos: [],
      settledPromises: [],
    }
    expect(readDailyCrossSurfaceDigest(standalone.ctx, TARGET_DATE, isSafeRoleText)).toEqual(emptyDigest)
    expect(formatDailyCrossSurfacePromptBlocks({ honeycomb: [], qqOwner: [] })).toEqual([])

    // 2) Missing avenloCoreDb on ctx
    const noDb = await createHarness({ mountCoreDb: false })
    expect(readDailyCrossSurfaceDigest(noDb.ctx, TARGET_DATE, isSafeRoleText)).toEqual(emptyDigest)
    await noDb.bridge.generateSilently('diary', TARGET_DATE, signal())
    expect(noDb.seenPrompts.at(-1)).not.toContain('今日桌面（Honeycomb）真实互动摘录')
    expect(noDb.seenPrompts.at(-1)).not.toContain('今日 QQ 与主人私聊互动')

    // 3) Invalid calendar dates
    expect(readDailyCrossSurfaceDigest(standalone.ctx, '2026-02-31', isSafeRoleText)).toEqual(emptyDigest)
    expect(readDailyCrossSurfaceDigest(standalone.ctx, 'not-a-date', isSafeRoleText)).toEqual(emptyDigest)

    // 4) Throwing withRead is caught and logged via ctx.logger.debug
    const brokenCtx = new Context()
    cleanup.push(() => brokenCtx.fiber.dispose())
    const debugSpy = vi.spyOn(brokenCtx.logger, 'debug')
    brokenCtx.reflect.provide('avenloCoreDb', {
      withRead: () => {
        throw new Error('simulated sqlite lock')
      },
    })
    expect(readDailyCrossSurfaceDigest(brokenCtx, TARGET_DATE, isSafeRoleText)).toEqual(emptyDigest)
    expect(debugSpy).toHaveBeenCalled()
  })

  it('does NOT inject raw QQ chat transcripts into non-diary kinds (dayplan, schedule, tomorrow, weekly, monthly)', async () => {
    const h = await createHarness()
    const qqAt = localMs(2026, 11, 13, 20, 30)
    const noteAt = localIso(2026, 11, 13, 11, 0)

    h.coreDb.withImmediateTx((_db, prepare) => {
      prepare(
        'INSERT INTO memory_recent_notes (id, scope_kind, scope_id, shared, updated_at, payload_json) VALUES (?, ?, ?, ?, ?, ?)',
      ).run('n1', 'global', null, 1, noteAt, JSON.stringify({
        id: 'n1', at: noteAt, text: '仅日记可见的桌面互动句子', sharing: 'shared',
        source: { sessionId: 's1', seqs: [1], detail: 'ok', nature: 'reported' }, shadowedSeqs: [],
      }))
      prepare(
        `INSERT INTO im_identities (platform, external_uid, lens_tier, is_owner, display_alias, trust_status, created_at_ms, updated_at_ms)
         VALUES ('qq', '10086001', 'owner_main', 1, '主人', 'owner_verified', ?, ?)`,
      ).run(qqAt, qqAt)
      prepare(
        'INSERT INTO qq_chat_messages (scope_key, direction, sender_id, sender_name, text, quote_text, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      ).run('owner_main', 'in', '10086001', '主人', '严禁注入日程或作息的私聊原文', '', qqAt)
    })

    for (const kind of ['dayplan', 'schedule', 'tomorrow', 'weekly', 'monthly'] as const) {
      await h.bridge.generateSilently(kind, TARGET_DATE, signal())
      const prompt = h.seenPrompts.at(-1) ?? ''
      expect(prompt).not.toContain('今日 QQ 与主人私聊互动')
      expect(prompt).not.toContain('严禁注入日程或作息的私聊原文')
      expect(prompt).not.toContain('今日桌面（Honeycomb）真实互动摘录')
      expect(prompt).not.toContain('仅日记可见的桌面互动句子')
    }
  })

  it('blocks upgraded modern credential formats, JWTs, bare token=, NFKC fullwidth variants, and Chinese secret fields across sanitize and daily digests', async () => {
    const h = await createHarness()
    const todayIso = localIso(2026, 11, 13, 14, 0)
    const todayMid = localMs(2026, 11, 13, 19, 30)

    const secretSamples = [
      '请妥善保存 github_pat_11AAAAAA0123456789abcdef 令牌',
      '部署用 GitLab glpat-1234567890abcdef1234 凭证',
      'Slack 机器人 xoxb-1234567890-abcdef123456 报错',
      'Slack 用户 xoxp-9876543210-fedcba654321 轮换',
      '地图服务 AIzaSyD1234567890abcdefghijklm 配置',
      '登录态 eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.sig123 过期了',
      '调试链接里带了 token=shortval99',
      '全角变形 ｔｏｋｅｎ＝fullwidth99 测试',
      '新环境密钥：abc12345 不要外传',
      '服务器密码=qwerty99 改好了',
      '内部口令是openSesame2026 记住',
    ]

    for (const sample of secretSamples) {
      expect(looksLikeSecretCredential(sample), `looksLikeSecretCredential should block: ${sample}`).toBe(true)
      expect(sanitizeCrossSurfaceSnippet(sample, 140), `sanitizeCrossSurfaceSnippet should block: ${sample}`).toBeUndefined()
    }
    expect(looksLikeSecretCredential('今天一起在阳台看了晚霞')).toBe(false)
    expect(sanitizeCrossSurfaceSnippet('今天一起在阳台看了晚霞', 140)).toBe('今天一起在阳台看了晚霞')

    h.coreDb.withImmediateTx((_db, prepare) => {
      prepare(
        `INSERT INTO im_identities (platform, external_uid, lens_tier, is_owner, display_alias, trust_status, created_at_ms, updated_at_ms)
         VALUES ('qq', '10086001', 'owner_main', 1, '主人', 'owner_verified', ?, ?)`,
      ).run(todayMid, todayMid)
      const insertNote = prepare(
        'INSERT INTO memory_recent_notes (id, scope_kind, scope_id, shared, updated_at, payload_json) VALUES (?, ?, ?, ?, ?, ?)',
      )
      const insertQq = prepare(
        'INSERT INTO qq_chat_messages (scope_key, direction, sender_id, sender_name, text, quote_text, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      )
      secretSamples.forEach((sample, idx) => {
        insertNote.run(`sec-note-${String(idx)}`, 'global', null, 1, todayIso, JSON.stringify({
          id: `sec-note-${String(idx)}`, at: todayIso, text: sample, sharing: 'shared',
          source: { sessionId: 's1', seqs: [idx + 1], detail: 'ok', nature: 'reported' }, shadowedSeqs: [],
        }))
        insertQq.run('owner_main', 'in', '10086001', '主人', sample, '', todayMid + idx * 1_000)
      })
      insertNote.run('clean-note', 'global', null, 1, todayIso, JSON.stringify({
        id: 'clean-note', at: todayIso, text: '安全日常记录：晚饭后去散步了', sharing: 'shared',
        source: { sessionId: 's1', seqs: [99], detail: 'ok', nature: 'reported' }, shadowedSeqs: [],
      }))
      insertQq.run('owner_main', 'in', '10086001', '主人', '今天天气真不错，适合出门走走', '', todayMid + 99_000)
    })

    const digest = readDailyCrossSurfaceDigest(h.ctx, TARGET_DATE, isSafeRoleText)
    expect(digest.honeycomb).toEqual(['安全日常记录：晚饭后去散步了'])
    expect(digest.qqOwner).toEqual(['19:31 主人: 今天天气真不错，适合出门走走'])
  })

  it('includes today shared videos from companion_surf_log and settled promises from commitments (capped at 5, sanitized) in evening diary', async () => {
    const h = await createHarness()
    const baseMs = localMs(2026, 11, 13, 14, 0, 0, 0)
    const yesterdayMs = localMs(2026, 11, 12, 22, 0, 0, 0)

    h.coreDb.withImmediateTx((db, prepare) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS companion_surf_log (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          platform TEXT NOT NULL,
          video_id TEXT NOT NULL,
          title TEXT NOT NULL,
          digest TEXT NOT NULL DEFAULT '',
          mood_tag TEXT NOT NULL DEFAULT 'curious',
          attention_level TEXT NOT NULL DEFAULT 'L2_IDLE_TRANSITION',
          tokens_used INTEGER NOT NULL DEFAULT 0,
          simulated_surf INTEGER NOT NULL DEFAULT 1,
          shared_to_owner INTEGER NOT NULL DEFAULT 0,
          created_at_ms INTEGER NOT NULL
        );
      `)
      const insertSurf = prepare(
        'INSERT INTO companion_surf_log (platform, video_id, title, shared_to_owner, created_at_ms) VALUES (?, ?, ?, ?, ?)',
      )
      // Excluded: not shared, yesterday, or contains secret
      insertSurf.run('bilibili', 'BVunshared', '未分享的自看视频不应进入日记', 0, baseMs + 1_000)
      insertSurf.run('bilibili', 'BVyesterday', '昨天分享的旧视频不应进入今天', 1, yesterdayMs)
      insertSurf.run('douyin', 'DYsecret', '包含 sk-1234567890abcdef1234 的危险标题', 1, baseMs + 2_000)
      // 6 valid shared videos today -> capped to latest 5 in chronological order
      for (let i = 1; i <= 6; i += 1) {
        insertSurf.run(
          i % 2 === 1 ? 'bilibili' : 'douyin',
          `VID-${String(i)}`,
          `第${String(i)}个共享视频讲解`,
          1,
          baseMs + (i + 10) * 60_000,
        )
      }

      const insertCommitment = prepare(
        `INSERT INTO commitments (id, kind, status, text, normalized_key, source, session_id, workspace_id, due_at, snooze_until, last_reminded_at, created_at, updated_at, resolved_at, utterance_started_at, meta_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, NULL, ?, ?, ?, NULL, '{}')`,
      )
      // Excluded: todo kind, open promise, yesterday promise, secret promise
      insertCommitment.run('t-done', 'todo', 'done', '普通待办不是共同约定', 'todo1', 'owner-ui', null, baseMs, baseMs + 1_000, baseMs + 1_000)
      insertCommitment.run('p-open', 'promise', 'open', '尚未结算的进行中约定', 'open1', 'owner-ui', null, baseMs, baseMs + 2_000, null)
      insertCommitment.run('p-old', 'promise', 'done', '昨天完成的旧约定', 'old1', 'owner-ui', null, yesterdayMs, yesterdayMs, yesterdayMs)
      insertCommitment.run('p-sec', 'promise', 'done', '换掉 password=secret999 的约定', 'sec1', 'owner-ui', null, baseMs, baseMs + 3_000, baseMs + 3_000)
      // 6 settled promises today (mix of done and expired/missed) -> capped at latest 5
      for (let i = 1; i <= 6; i += 1) {
        const st = i % 2 === 1 ? 'done' : 'expired'
        const ts = baseMs + (i + 20) * 60_000
        insertCommitment.run(`p-set-${String(i)}`, 'promise', st, `今日结算约定第${String(i)}项`, `k${String(i)}`, 'owner-ui', null, baseMs, ts, ts)
      }
    })

    const digest = readDailyCrossSurfaceDigest(h.ctx, TARGET_DATE, isSafeRoleText)
    expect(digest.sharedVideos).toHaveLength(5)
    expect(digest.sharedVideos[0]).toBe('[抖音] 第2个共享视频讲解')
    expect(digest.sharedVideos[4]).toBe('[抖音] 第6个共享视频讲解')
    expect(digest.sharedVideos.join('\n')).not.toContain('未分享')
    expect(digest.sharedVideos.join('\n')).not.toContain('sk-1234567890')

    expect(digest.settledPromises).toHaveLength(5)
    expect(digest.settledPromises[0]).toBe('[未做到] 今日结算约定第2项')
    expect(digest.settledPromises[1]).toBe('[已做到] 今日结算约定第3项')
    expect(digest.settledPromises[4]).toBe('[未做到] 今日结算约定第6项')
    expect(digest.settledPromises.join('\n')).not.toContain('普通待办')
    expect(digest.settledPromises.join('\n')).not.toContain('尚未结算')
    expect(digest.settledPromises.join('\n')).not.toContain('password=')

    const blocks = formatDailyCrossSurfacePromptBlocks(digest)
    expect(blocks.some(b => b.includes('今日分享给主人的视频') && b.includes('[B站] 第3个共享视频讲解'))).toBe(true)
    expect(blocks.some(b => b.includes('今日结算的共同约定') && b.includes('[已做到] 今日结算约定第3项'))).toBe(true)

    await h.bridge.generateSilently('diary', TARGET_DATE, signal())
    const diaryPrompt = h.seenPrompts.at(-1) ?? ''
    expect(diaryPrompt).toContain('今日分享给主人的视频')
    expect(diaryPrompt).toContain('[抖音] 第6个共享视频讲解')
    expect(diaryPrompt).toContain('今日结算的共同约定')
    expect(diaryPrompt).toContain('[已做到] 今日结算约定第5项')
  })
})
