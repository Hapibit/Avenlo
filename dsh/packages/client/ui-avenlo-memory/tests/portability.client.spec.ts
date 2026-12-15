import { describe, expect, it } from 'vitest'
import type { CompanionStyle, LifeOverview, PersonaRecord } from '@deepseek-ai/dsh-avenlo-companion/types'
import {
  COMPANION_STYLE_LENGTHS as MODEL_STYLE_LENGTHS,
  COMPANION_STYLE_SWEAR_LEVELS as MODEL_SWEAR_LEVELS,
  MAX_USER_ADDRESSES as MODEL_MAX_USER_ADDRESSES,
  MAX_USER_ADDRESS_BYTES as MODEL_MAX_USER_ADDRESS_BYTES,
  USER_ADDRESS_SCENES as MODEL_USER_ADDRESS_SCENES,
  isUserAddressScene as isModelUserAddressScene,
  styleOf,
} from '@deepseek-ai/dsh-avenlo-companion/src/model.ts'
import { parseStyle } from '@deepseek-ai/dsh-avenlo-companion/src/store-persistence.ts'
import type { MemoryId, MemoryPreference, MemoryRecord } from '@deepseek-ai/dsh-avenlo-memory/types'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { WorkspaceId } from '@deepseek-ai/dsh-workspace/types'
import {
  COMPANION_CARD_FILE_EXTENSION,
  COMPANION_CARD_KIND,
  COMPANION_CARD_MAX_BYTES,
  COMPANION_CARD_MAX_USER_ADDRESSES,
  COMPANION_CARD_MAX_USER_ADDRESS_BYTES,
  COMPANION_CARD_SCHEMA_VERSION,
  COMPANION_STYLE_LENGTHS,
  COMPANION_STYLE_SWEAR_LEVELS,
  USER_ADDRESS_SCENES,
  buildCompanionCardFilename,
  isCompanionStyle,
  isCompanionStyleLength,
  isCompanionSwearLevel,
  isPlainRecord,
  isUserAddressScene,
  parseCompanionPersonaCard,
  sassFromPlayfulness,
  serializeCompanionPersonaCard,
  utf8ByteLength,
} from '../src/client/companion-card.ts'
import {
  buildCompanionJournalFilename,
  exportCompanionJournalToMarkdown,
  hasExportableCompanionJournal,
} from '../src/client/companion-diary-export.ts'
import { lifeEn, lifeZh } from '../src/client/lifestyle-locales.ts'
import { en, zh, type MemoryKey } from '../src/client/locales.ts'
import {
  MAX_MEMORY_BACKUP_BODY_CHARS,
  MAX_MEMORY_BACKUP_BYTES,
  MAX_MEMORY_BACKUP_ITEMS,
  MEMORY_BACKUP_SCHEMA_VERSION,
  buildMemoryBackupFilename,
  buildMemoryJsonBackupFilename,
  deduplicateImportedMemories,
  exportMemoriesToJson,
  exportMemoriesToMarkdown,
  parseMemoryBackupJson,
  resolveMemoryExportDomain,
} from '../src/client/memory-export.ts'
import type { CompanionRelationshipMilestone } from '../src/client/types.ts'

function baseStyle(overrides: Partial<CompanionStyle> = {}): CompanionStyle {
  return {
    length: 'short',
    sass: 1,
    playfulness: 58,
    proactivity: 64,
    cute: 1,
    action: 0,
    swearLevel: 'custom',
    swearWords: ['哎呀', '离谱'],
    filler: true,
    selfMock: false,
    custom: '先给核心直觉，再陪着动手验证。',
    ...overrides,
  }
}

function makeMemoryRecord(overrides: Partial<MemoryRecord> = {}): MemoryRecord {
  const id = (overrides.id ?? 'mem-1') as MemoryId
  const factId = (overrides.factId ?? `fact-${id}`) as MemoryId
  return {
    id,
    factId,
    category: 'user_fact',
    text: '默认测试记忆正文',
    scope: { kind: 'global' },
    source: { sessionId: 'sess-1' as SessionId, seqs: [1], detail: '对话中记下', nature: 'reported' },
    createdAt: '2026-12-01T08:00:00.000Z',
    lastUsedAt: '2026-12-05T09:30:00.000Z',
    useCount: 3,
    status: 'active',
    approvedBy: 'owner',
    ...overrides,
  }
}

describe('companion-card domain portability', () => {
  it('round-trips valid companion identity and style without losing fields', () => {
    const style = baseStyle()
    const raw = serializeCompanionPersonaCard(
      { name: '  大肥鱼  ', description: '书桌旁温暖靠谱的长期搭子。' },
      style,
      { exportedAt: '2026-12-07T00:00:00.000Z' },
    )

    expect(raw.endsWith('\n')).toBe(true)
    expect(raw).toContain('\n  "schemaVersion": 1,')

    const parsed = parseCompanionPersonaCard(raw)
    expect(parsed).toEqual({
      ok: true,
      card: {
        schemaVersion: COMPANION_CARD_SCHEMA_VERSION,
        kind: COMPANION_CARD_KIND,
        exportedAt: '2026-12-07T00:00:00.000Z',
        identity: {
          name: '大肥鱼',
          description: '书桌旁温暖靠谱的长期搭子。',
        },
        style: {
          ...style,
          sass: 1,
        },
      },
    })
  })

  it('never leaks private memories, mood history, diary, growth traits, or session IDs', () => {
    const fullPersonaWithPrivateExtras: PersonaRecord & {
      memories: string[]
      moodHistory: string[]
      diary: string
      sessionId: string
      vitals: { hunger: number }
    } = {
      name: '冷静架构师',
      description: '重边界与不变量的工程搭子。',
      style: baseStyle({ playfulness: 14, proactivity: 32, swearLevel: 'off', swearWords: [] }),
      silent: true,
      growthEnabled: true,
      growth: [
        {
          id: 'g-1' as PersonaRecord['growth'][number]['id'],
          text: 'PRIVATE_GROWTH_TRAIT',
          source: 'sess-secret-42',
          weight: 5,
          pinned: true,
          enabled: true,
          createdAt: 1,
          updatedAt: 2,
        },
      ],
      memories: ['PRIVATE_MEMORY_LINE'],
      moodHistory: ['PRIVATE_MOOD_HISTORY'],
      diary: 'PRIVATE_DIARY_ENTRY',
      sessionId: 'sess-secret-42',
      vitals: { hunger: 0.77 },
    }

    const raw = serializeCompanionPersonaCard(fullPersonaWithPrivateExtras, fullPersonaWithPrivateExtras.style)
    expect(raw).not.toContain('PRIVATE_GROWTH_TRAIT')
    expect(raw).not.toContain('PRIVATE_MEMORY_LINE')
    expect(raw).not.toContain('PRIVATE_MOOD_HISTORY')
    expect(raw).not.toContain('PRIVATE_DIARY_ENTRY')
    expect(raw).not.toContain('sess-secret-42')
    expect(raw).not.toContain('"silent"')
    expect(raw).not.toContain('"growth"')
    expect(raw).not.toContain('"vitals"')

    const rawObj = JSON.parse(raw) as Record<string, unknown>
    expect(Object.keys(rawObj).sort()).toEqual(['exportedAt', 'identity', 'kind', 'schemaVersion', 'style'])
  })

  it('strips unknown private properties on parse and clamps numeric ranges', () => {
    const payload = JSON.stringify({
      schemaVersion: 1,
      kind: 'avenlo-companion-card',
      exportedAt: '2026-12-07T00:00:00.000Z',
      memories: ['should-be-stripped'],
      sessionId: 'secret-session',
      identity: {
        name: '嘴替搭子',
        description: '吐槽精准有分寸',
        diary: 'should-be-stripped',
      },
      style: {
        length: 'long',
        sass: 0,
        playfulness: 142.6,
        proactivity: -15,
        cute: 9,
        action: -3,
        swearLevel: 'light',
        swearWords: ['  哈  ', '', '绝了'],
        filler: true,
        selfMock: true,
        custom: '多给反例。',
        secretExtra: 'strip-me',
      },
    })

    const parsed = parseCompanionPersonaCard(payload)
    expect(parsed.ok).toBe(true)
    if (!parsed.ok) return
    expect(parsed.card.style.playfulness).toBe(100)
    expect(parsed.card.style.sass).toBe(2)
    expect(parsed.card.style.proactivity).toBe(0)
    expect(parsed.card.style.cute).toBe(2)
    expect(parsed.card.style.action).toBe(0)
    expect(parsed.card.style.swearWords).toEqual(['哈', '绝了'])
    expect('memories' in parsed.card).toBe(false)
    expect('sessionId' in parsed.card).toBe(false)
    expect('diary' in parsed.card.identity).toBe(false)
    expect('secretExtra' in parsed.card.style).toBe(false)
  })

  it('supports legacy cards omitting playfulness by deriving from sass', () => {
    const payload = JSON.stringify({
      schemaVersion: 1,
      kind: 'avenlo-companion-card',
      identity: { name: '旧版搭子', description: '' },
      style: {
        length: 'normal',
        sass: 2,
        proactivity: 40,
        cute: 1,
        action: 1,
        swearLevel: 'off',
        swearWords: [],
        filler: false,
        selfMock: false,
        custom: '',
      },
    })

    const parsed = parseCompanionPersonaCard(payload)
    expect(parsed.ok).toBe(true)
    if (!parsed.ok) return
    expect(parsed.card.style.playfulness).toBe(85)
    expect(parsed.card.style.sass).toBe(2)
  })

  it('rejects oversized, malformed, wrong-kind, wrong-version, invalid-identity, and invalid-style payloads', () => {
    const oversized = JSON.stringify({
      schemaVersion: 1,
      kind: 'avenlo-companion-card',
      identity: { name: 'A', description: '鱼'.repeat(Math.ceil(COMPANION_CARD_MAX_BYTES / 2)) },
      style: baseStyle(),
    })
    expect(parseCompanionPersonaCard(oversized)).toEqual({ ok: false, reason: 'too-large' })

    expect(parseCompanionPersonaCard('{not valid json')).toEqual({ ok: false, reason: 'invalid-json' })
    expect(parseCompanionPersonaCard('[]')).toEqual({ ok: false, reason: 'invalid-json' })
    expect(parseCompanionPersonaCard(JSON.stringify({
      schemaVersion: 1,
      kind: 'avenlo-companion-card',
      exportedAt: 'not-a-date',
      identity: { name: 'A', description: '' },
      style: baseStyle(),
    }))).toEqual({ ok: false, reason: 'invalid-json' })

    expect(parseCompanionPersonaCard(JSON.stringify({
      schemaVersion: 1,
      kind: 'something-else',
      identity: { name: 'A', description: '' },
      style: baseStyle(),
    }))).toEqual({ ok: false, reason: 'invalid-kind' })

    expect(parseCompanionPersonaCard(JSON.stringify({
      schemaVersion: 2,
      kind: 'avenlo-companion-card',
      identity: { name: 'A', description: '' },
      style: baseStyle(),
    }))).toEqual({ ok: false, reason: 'unsupported-version' })

    expect(parseCompanionPersonaCard(JSON.stringify({
      schemaVersion: 1,
      kind: 'avenlo-companion-card',
      identity: { name: '   ', description: '' },
      style: baseStyle(),
    }))).toEqual({ ok: false, reason: 'invalid-identity' })

    expect(parseCompanionPersonaCard(JSON.stringify({
      schemaVersion: 1,
      kind: 'avenlo-companion-card',
      identity: { name: 'a'.repeat(129), description: '' },
      style: baseStyle(),
    }))).toEqual({ ok: false, reason: 'invalid-identity' })

    expect(parseCompanionPersonaCard(JSON.stringify({
      schemaVersion: 1,
      kind: 'avenlo-companion-card',
      identity: { name: 'OK', description: 'x'.repeat(2049) },
      style: baseStyle(),
    }))).toEqual({ ok: false, reason: 'invalid-identity' })

    expect(parseCompanionPersonaCard(JSON.stringify({
      schemaVersion: 1,
      kind: 'avenlo-companion-card',
      identity: { name: 'OK\u0000bad', description: '' },
      style: baseStyle(),
    }))).toEqual({ ok: false, reason: 'invalid-identity' })

    expect(parseCompanionPersonaCard(JSON.stringify({
      schemaVersion: 1,
      kind: 'avenlo-companion-card',
      identity: { name: 'OK', description: '' },
      style: { ...baseStyle(), length: 'huge' },
    }))).toEqual({ ok: false, reason: 'invalid-style' })

    expect(parseCompanionPersonaCard(JSON.stringify({
      schemaVersion: 1,
      kind: 'avenlo-companion-card',
      identity: { name: 'OK', description: '' },
      style: { ...baseStyle(), swearWords: Array.from({ length: 13 }, (_, idx) => `w${String(idx)}`) },
    }))).toEqual({ ok: false, reason: 'invalid-style' })

    expect(parseCompanionPersonaCard(JSON.stringify({
      schemaVersion: 1,
      kind: 'avenlo-companion-card',
      identity: { name: 'OK', description: '' },
      style: { ...baseStyle(), proactivity: '50' },
    }))).toEqual({ ok: false, reason: 'invalid-style' })
  })

  it('builds Windows-safe companion card filenames', () => {
    expect(buildCompanionCardFilename('大肥鱼')).toBe(`大肥鱼${COMPANION_CARD_FILE_EXTENSION}`)
    expect(buildCompanionCardFilename('Calm Architect')).toBe(`Calm-Architect${COMPANION_CARD_FILE_EXTENSION}`)
    expect(buildCompanionCardFilename('..\\foo/bar:baz*?"<>|...  ')).toBe(`foo-bar-baz${COMPANION_CARD_FILE_EXTENSION}`)
    expect(buildCompanionCardFilename('CON')).toBe(`companion-CON${COMPANION_CARD_FILE_EXTENSION}`)
    expect(buildCompanionCardFilename('nul')).toBe(`companion-nul${COMPANION_CARD_FILE_EXTENSION}`)
    expect(buildCompanionCardFilename('COM1')).toBe(`companion-COM1${COMPANION_CARD_FILE_EXTENSION}`)
    expect(buildCompanionCardFilename('   ...   ')).toBe(`companion${COMPANION_CARD_FILE_EXTENSION}`)

    const longFilename = buildCompanionCardFilename('长'.repeat(120))
    expect(longFilename.endsWith(COMPANION_CARD_FILE_EXTENSION)).toBe(true)
    const stem = longFilename.slice(0, -COMPANION_CARD_FILE_EXTENSION.length)
    expect(Array.from(stem).length).toBeLessThanOrEqual(64)
  })

  it('keeps client contract constants, enums, and bounds in exact parity with companion model.ts and store-persistence.ts', () => {
    expect(COMPANION_CARD_MAX_USER_ADDRESSES).toBe(MODEL_MAX_USER_ADDRESSES)
    expect(COMPANION_CARD_MAX_USER_ADDRESS_BYTES).toBe(MODEL_MAX_USER_ADDRESS_BYTES)
    expect(USER_ADDRESS_SCENES).toEqual(MODEL_USER_ADDRESS_SCENES)
    expect(COMPANION_STYLE_LENGTHS).toEqual(MODEL_STYLE_LENGTHS)
    expect(COMPANION_STYLE_SWEAR_LEVELS).toEqual(MODEL_SWEAR_LEVELS)

    for (const scene of USER_ADDRESS_SCENES) {
      expect(isUserAddressScene(scene)).toBe(true)
      expect(isModelUserAddressScene(scene)).toBe(true)
    }
    expect(isUserAddressScene('unknown')).toBe(false)
    expect(isModelUserAddressScene('unknown')).toBe(false)
    expect(isUserAddressScene(123)).toBe(false)

    for (const length of COMPANION_STYLE_LENGTHS) {
      expect(isCompanionStyleLength(length)).toBe(true)
      expect(parseStyle(styleOf({ length })).length).toBe(length)
    }
    expect(isCompanionStyleLength('extra')).toBe(false)
    expect(isCompanionStyleLength(null)).toBe(false)

    for (const swearLevel of COMPANION_STYLE_SWEAR_LEVELS) {
      expect(isCompanionSwearLevel(swearLevel)).toBe(true)
      expect(parseStyle(styleOf({ swearLevel })).swearLevel).toBe(swearLevel)
    }
    expect(isCompanionSwearLevel('heavy')).toBe(false)
    expect(isCompanionSwearLevel(false)).toBe(false)

    expect(utf8ByteLength('阿陈')).toBe(6)
    expect(sassFromPlayfulness(10)).toBe(0)
    expect(sassFromPlayfulness(50)).toBe(1)
    expect(sassFromPlayfulness(90)).toBe(2)
  })

  it('validates CompanionStyle draft structures including userAddresses and legacy omitted sliders', () => {
    expect(isPlainRecord({})).toBe(true)
    expect(isPlainRecord([])).toBe(false)
    expect(isPlainRecord(null)).toBe(false)

    expect(isCompanionStyle(null)).toBe(false)
    expect(isCompanionStyle({
      ...baseStyle(),
      userAddresses: [{ name: '阿陈' }, { name: '夜猫子', scene: 'late_night' }],
    })).toBe(true)

    const legacyWithoutSliders = { ...baseStyle() } as Record<string, unknown>
    delete legacyWithoutSliders.playfulness
    delete legacyWithoutSliders.proactivity
    expect(isCompanionStyle(legacyWithoutSliders)).toBe(true)

    expect(isCompanionStyle({ ...baseStyle(), userAddresses: [{ name: '坏场景', scene: 'bad' }] })).toBe(false)
    expect(isCompanionStyle({ ...baseStyle(), userAddresses: 'not-array' })).toBe(false)
    expect(isCompanionStyle({ ...baseStyle(), swearWords: [123] })).toBe(false)
    expect(isCompanionStyle({ ...baseStyle(), custom: 42 })).toBe(false)
  })
})

describe('memory-export Markdown backup', () => {
  it('maps record domains cleanly into project, study, and personal buckets', () => {
    expect(resolveMemoryExportDomain({ domain: 'project' })).toBe('project')
    expect(resolveMemoryExportDomain({ domain: 'study' })).toBe('study')
    expect(resolveMemoryExportDomain({ domain: 'daily' })).toBe('personal')
    expect(resolveMemoryExportDomain({})).toBe('personal')
  })

  it('groups active memories by domain, places pinned entries first, and preserves exact text', () => {
    const projectNormal = makeMemoryRecord({
      id: 'm-p1' as MemoryId,
      factId: 'f-p1' as MemoryId,
      domain: 'project',
      category: 'user_fact',
      scope: { kind: 'workspace', workspaceId: 'ws-1' as WorkspaceId },
      text: '项目默认使用 pnpm 与 strict exactOptionalPropertyTypes',
      createdAt: '2026-12-01T00:00:00.000Z',
      lastUsedAt: '2026-12-01T00:00:00.000Z',
    })
    const projectPinned = makeMemoryRecord({
      id: 'm-p2' as MemoryId,
      factId: 'f-p2' as MemoryId,
      domain: 'project',
      category: 'shared_experience',
      scope: { kind: 'global' },
      text: '绝不直接推送 GitHub，改动完成后本地运行门禁验证',
      createdAt: '2026-12-02T00:00:00.000Z',
      lastUsedAt: '2026-12-06T00:00:00.000Z',
    })
    const studyRecord = makeMemoryRecord({
      id: 'm-s1' as MemoryId,
      factId: 'f-s1' as MemoryId,
      domain: 'study',
      category: 'user_fact',
      scope: { kind: 'session', sessionId: 'sess-2' as SessionId },
      text: '第一行：定积分换元法\n第二行：务必同步变换上下限',
      createdAt: '2026-12-03T00:00:00.000Z',
      lastUsedAt: '2026-12-04T00:00:00.000Z',
    })
    const dailyRecord = makeMemoryRecord({
      id: 'm-d1' as MemoryId,
      factId: 'f-d1' as MemoryId,
      domain: 'daily',
      category: 'ai_background',
      scope: { kind: 'global' },
      text: '平时用生活类比讲解抽象机制',
      createdAt: '2026-12-04T00:00:00.000Z',
      lastUsedAt: '2026-12-04T00:00:00.000Z',
    })
    const omittedDomainRecord = makeMemoryRecord({
      id: 'm-d2' as MemoryId,
      factId: 'f-d2' as MemoryId,
      category: 'user_fact',
      scope: { kind: 'global' },
      text: '喜欢深夜高效写代码',
      createdAt: '2026-12-05T00:00:00.000Z',
      lastUsedAt: '2026-12-05T00:00:00.000Z',
    })
    const deletedRecord = makeMemoryRecord({
      id: 'm-del' as MemoryId,
      factId: 'f-del' as MemoryId,
      domain: 'project',
      status: 'deleted',
      text: 'SHOULD_NOT_APPEAR_BY_DEFAULT',
    })

    const preferences: MemoryPreference[] = [
      { factId: 'f-p2' as MemoryId, pinned: true, importance: 90, updatedAt: '2026-12-06T00:00:00.000Z' },
    ]

    const markdown = exportMemoriesToMarkdown(
      [projectNormal, projectPinned, studyRecord, dailyRecord, omittedDomainRecord, deletedRecord],
      { preferences, exportedAt: '2026-12-07T00:00:00.000Z', locale: 'zh' },
    )

    expect(markdown).toContain(`# ${zh.memoryBackupTitle}`)
    expect(markdown).toContain(`- ${zh.memoryBackupExportedAt}: 2026-12-07T00:00:00.000Z`)
    expect(markdown).toContain(`- ${zh.memoryBackupTotal}: 5`)
    expect(markdown).not.toContain('SHOULD_NOT_APPEAR_BY_DEFAULT')

    const projectIdx = markdown.indexOf(`## ${zh.memoryBackupDomainProject} (2)`)
    const studyIdx = markdown.indexOf(`## ${zh.memoryBackupDomainStudy} (1)`)
    const personalIdx = markdown.indexOf(`## ${zh.memoryBackupDomainPersonal} (2)`)
    expect(projectIdx).toBeGreaterThan(-1)
    expect(studyIdx).toBeGreaterThan(projectIdx)
    expect(personalIdx).toBeGreaterThan(studyIdx)

    // Pinned record appears before unpinned record inside the Project section
    expect(markdown.indexOf(projectPinned.text)).toBeLessThan(markdown.indexOf(projectNormal.text))
    expect(markdown).toContain(`**[${zh.pinMemory}]**`)
    expect(markdown).toContain(`\`[${zh.shared_experience}]\``)
    expect(markdown).toContain(`\`[${zh.workspace}]\``)
    expect(markdown).toContain(`\`[${zh.session}]\``)
    expect(markdown).toContain(`${zh.memoryBackupCreated}: 2026-12-02 · ${zh.memoryBackupUpdated}: 2026-12-06`)
    expect(markdown).toContain(studyRecord.text)
    expect(markdown).toContain(dailyRecord.text)
    expect(markdown).toContain(omittedDomainRecord.text)
  })

  it('supports English locale, empty record lists, and Windows-safe backup filenames', () => {
    const emptyMd = exportMemoriesToMarkdown([], {
      exportedAt: '2026-12-07T12:34:56.000Z',
      locale: 'en',
    })
    expect(emptyMd).toContain(`# ${en.memoryBackupTitle}`)
    expect(emptyMd).toContain(`- ${en.memoryBackupTotal}: 0`)
    expect(emptyMd).toContain(en.memoryBackupEmpty)

    const filename = buildMemoryBackupFilename('2026-12-07T12:34:56.000Z')
    expect(filename).toBe('avenlo-memories-2026-12-07.md')
    expect(filename).not.toMatch(/[<>:"/\\|?*]/u)
  })
})

describe('companion-diary-export Markdown journal', () => {
  function makeLifeSlice(
    overrides: Partial<Pick<LifeOverview, 'diary' | 'reviews' | 'promises'>> = {},
  ): Pick<LifeOverview, 'diary' | 'reviews' | 'promises'> {
    return {
      diary: [],
      reviews: [],
      promises: [],
      ...overrides,
    }
  }

  it('exports diaries, reviews, promises, and achieved milestones chronologically in clean Markdown', () => {
    const life = makeLifeSlice({
      diary: [
        {
          id: 'd-2',
          date: '2026-12-05',
          text: '傍晚散步后整理了新想法。',
          moodLabel: '平静',
          source: 'auto',
          createdAt: 200,
        },
        {
          id: 'd-1',
          date: '2026-12-01',
          text: '第一天一起搭好环境。',
          moodLabel: '开心',
          source: 'manual',
          createdAt: 100,
        },
        {
          id: 'd-3',
          date: '2026-12-05',
          text: '睡前又补记了两句。',
          moodLabel: '',
          source: 'owner-ui',
          createdAt: 300,
        },
      ],
      reviews: [
        { kind: 'monthly', key: '2026-12', text: '十二月整体节奏很稳。', createdAt: 30, meta: {} },
        { kind: 'daily', key: '2026-12-01', text: '起步顺利。', createdAt: 10, meta: {} },
        { kind: 'weekly', key: '2026-W49', text: '本周完成导出与备份设计。', createdAt: 20, meta: {} },
      ],
      promises: [
        {
          id: 'p-2',
          text: '周末一起复盘学习笔记',
          dueAt: Date.parse('2026-12-12T00:00:00.000Z'),
          status: 'pending',
          source: 'manual',
          conversation: 's-1',
          createdAt: 20,
          doneAt: 0,
          remindedAt: 0,
        },
        {
          id: 'p-1',
          text: '完成第一版迁移工具',
          dueAt: 0,
          status: 'done',
          source: 'manual',
          conversation: 's-1',
          createdAt: 10,
          doneAt: 15,
          remindedAt: 0,
        },
        {
          id: 'p-3',
          text: '昨晚早点睡觉',
          dueAt: Date.parse('2026-12-06T00:00:00.000Z'),
          status: 'missed',
          source: 'manual',
          conversation: 's-1',
          createdAt: 30,
          doneAt: 0,
          remindedAt: 0,
        },
      ],
    })

    const milestones: readonly CompanionRelationshipMilestone[] = [
      {
        id: 'm-1',
        title: '第一篇生活日记',
        detail: '留下第一篇日常记录。',
        achieved: true,
        achievedAt: Date.parse('2026-12-01T10:00:00.000Z'),
      },
      {
        id: 'm-2',
        title: '尚未解锁的里程碑',
        detail: '不应出现在导出中。',
        achieved: false,
      },
    ]

    const md = exportCompanionJournalToMarkdown(life, {
      companionName: '大肥鱼',
      milestones,
      exportedAt: '2026-12-07T08:00:00.000Z',
      locale: 'zh',
    })

    expect(md).toContain(`# ${lifeZh.lifeJournalTitle} · 大肥鱼`)
    expect(md).toContain(`- ${lifeZh.lifeJournalExportedAt}: 2026-12-07T08:00:00.000Z`)
    expect(md).toContain(`## ${lifeZh.lifeJournalDiariesSection} (3)`)
    expect(md).toContain(`### 2026-12-01 · 开心 · [${lifeZh.lifeManual}]`)
    expect(md).toContain('### 2026-12-05 · 平静')
    expect(md).toContain(`### 2026-12-05 · [${lifeZh.lifeManual}]`)
    // Chronological order: 2026-12-01 -> 2026-12-05 (createdAt 200) -> 2026-12-05 (createdAt 300)
    expect(md.indexOf('第一天一起搭好环境。')).toBeLessThan(md.indexOf('傍晚散步后整理了新想法。'))
    expect(md.indexOf('傍晚散步后整理了新想法。')).toBeLessThan(md.indexOf('睡前又补记了两句。'))

    expect(md).toContain(`## ${lifeZh.lifeJournalReviewsSection} (3)`)
    expect(md).toContain(`### [${lifeZh.lifeDaily}] 2026-12-01`)
    expect(md).toContain(`### [${lifeZh.lifeWeekly}] 2026-W49`)
    expect(md).toContain(`### [${lifeZh.lifeMonthly}] 2026-12`)

    expect(md).toContain(`## ${lifeZh.lifeJournalPromisesSection} (3)`)
    expect(md).toContain(`- [x] **[${lifeZh.lifeDone}]** 完成第一版迁移工具`)
    expect(md).toContain(`- [ ] **[${lifeZh.lifePending}]** 周末一起复盘学习笔记 · ${lifeZh.lifeJournalDue}: 2026-12-12`)
    expect(md).toContain(`- [ ] **[${lifeZh.lifeMissed}]** 昨晚早点睡觉 · ${lifeZh.lifeJournalDue}: 2026-12-06`)

    expect(md).toContain(`## ${lifeZh.lifeJournalMilestonesSection} (1)`)
    expect(md).toContain('- **第一篇生活日记** (2026-12-01): 留下第一篇日常记录。')
    expect(md).not.toContain('尚未解锁的里程碑')
    expect(md.endsWith('\n')).toBe(true)
  })

  it('handles empty life snapshots, English locale, derived milestones, and Windows-safe journal filenames', () => {
    const emptyLife = makeLifeSlice()
    expect(hasExportableCompanionJournal(emptyLife)).toBe(false)
    expect(hasExportableCompanionJournal(emptyLife, [
      { id: 'm-pending', title: 'Pending', detail: 'Not yet', achieved: false },
    ])).toBe(false)
    expect(hasExportableCompanionJournal(emptyLife, [
      { id: 'm-ok', title: 'Done', detail: 'Unlocked', achieved: true },
    ])).toBe(true)

    const emptyEn = exportCompanionJournalToMarkdown(emptyLife, {
      exportedAt: '2026-12-07T00:00:00.000Z',
      locale: 'en',
    })
    expect(emptyEn).toContain(`# ${lifeEn.lifeJournalTitle}`)
    expect(emptyEn).toContain(lifeEn.lifeJournalEmpty)
    expect(emptyEn).not.toContain(`## ${lifeEn.lifeJournalMilestonesSection}`)

    // Non-empty life without explicit milestones auto-derives achieved milestones
    const singleDiaryLife = makeLifeSlice({
      diary: [{ id: 'd-1', date: '2026-12-07', text: 'A quiet winter evening.', moodLabel: 'Calm', source: 'auto', createdAt: 100 }],
    })
    expect(hasExportableCompanionJournal(singleDiaryLife)).toBe(true)
    const derivedEn = exportCompanionJournalToMarkdown(singleDiaryLife, {
      exportedAt: '2026-12-07T12:00:00.000Z',
      locale: 'en',
    })
    expect(derivedEn).toContain(`## ${lifeEn.lifeJournalDiariesSection} (1)`)
    expect(derivedEn).toContain(`## ${lifeEn.lifeJournalMilestonesSection}`)
    expect(derivedEn).toContain(lifeEn.lifeMilestoneFirstDiaryTitle)

    const filename = buildCompanionJournalFilename('2026-12-07T23:59:59.000Z')
    expect(filename).toBe('avenlo-companion-journal-2026-12-07.md')
    expect(filename).not.toMatch(/[<>:"/\\|?*]/u)
  })
})

describe('memory-export structured JSON backup, parser & deduplication', () => {
  it('exports active memories into deterministic schema-v1 JSON without leaking private IDs', () => {
    const recA = makeMemoryRecord({
      id: 'm-a' as MemoryId,
      factId: 'f-a' as MemoryId,
      domain: 'project',
      category: 'user_fact',
      scope: { kind: 'workspace', workspaceId: 'ws-secret-9' as WorkspaceId },
      text: '项目构建前先运行严格类型检查',
      createdAt: '2026-12-02T00:00:00.000Z',
      lastUsedAt: '2026-12-05T00:00:00.000Z',
    })
    const recB = makeMemoryRecord({
      id: 'm-b' as MemoryId,
      factId: 'f-b' as MemoryId,
      category: 'shared_experience',
      scope: { kind: 'session', sessionId: 'sess-secret-7' as SessionId },
      text: '一起调试完所有单测',
      createdAt: '2026-12-01T00:00:00.000Z',
      lastUsedAt: '2026-12-01T00:00:00.000Z',
    })
    const deleted = makeMemoryRecord({
      id: 'm-del' as MemoryId,
      factId: 'f-del' as MemoryId,
      status: 'deleted',
      text: 'DELETED_SHOULD_NOT_EXPORT',
    })
    const prefs: MemoryPreference[] = [
      { factId: 'f-a' as MemoryId, pinned: true, importance: 90, updatedAt: '2026-12-05T00:00:00.000Z' },
    ]

    const json1 = exportMemoriesToJson([recB, deleted, recA], {
      preferences: prefs,
      exportedAt: '2026-12-07T00:00:00.000Z',
    })
    const json2 = exportMemoriesToJson([recA, recB, deleted], {
      preferences: prefs,
      exportedAt: '2026-12-07T00:00:00.000Z',
    })

    expect(json1).toBe(json2)
    expect(json1.endsWith('\n')).toBe(true)
    expect(json1).not.toContain('DELETED_SHOULD_NOT_EXPORT')
    expect(json1).not.toContain('ws-secret-9')
    expect(json1).not.toContain('sess-secret-7')

    const parsed = parseMemoryBackupJson(json1)
    expect(parsed).toEqual({
      ok: true,
      exportedAt: '2026-12-07T00:00:00.000Z',
      skippedCount: 0,
      items: [
        {
          body: '项目构建前先运行严格类型检查',
          category: 'user_fact',
          domain: 'project',
          scopeKind: 'workspace',
          pinned: true,
          createdAt: '2026-12-02T00:00:00.000Z',
          updatedAt: '2026-12-05T00:00:00.000Z',
        },
        {
          body: '一起调试完所有单测',
          category: 'shared_experience',
          domain: 'daily',
          scopeKind: 'session',
          pinned: false,
          createdAt: '2026-12-01T00:00:00.000Z',
          updatedAt: '2026-12-01T00:00:00.000Z',
        },
      ],
    })

    const filename = buildMemoryJsonBackupFilename('2026-12-07T12:34:56.000Z')
    expect(filename).toBe('avenlo-memories-2026-12-07.json')
    expect(filename).not.toMatch(/[<>:"/\\|?*]/u)
    expect(MEMORY_BACKUP_SCHEMA_VERSION).toBe(1)
    expect(MAX_MEMORY_BACKUP_BYTES).toBe(256 * 1024)
    expect(MAX_MEMORY_BACKUP_ITEMS).toBe(200)
  })

  it('sanitizes control chars, skips invalid or overlong items, and rejects malformed envelopes', () => {
    const mixedPayload = JSON.stringify({
      schemaVersion: 1,
      exportedAt: '2026-12-07T00:00:00.000Z',
      items: [
        {
          body: '  第一行\u0000\u0007\t清晰\r\n第二行\u001b  ',
          category: 'user_fact',
          domain: 'personal',
          scopeKind: 'global',
          pinned: true,
        },
        { body: '\u0000\u0007   ', category: 'user_fact' }, // empty after control-char strip -> skipped
        { body: 'a'.repeat(MAX_MEMORY_BACKUP_BODY_CHARS + 1), category: 'user_fact' }, // over char limit -> skipped
        { body: '中'.repeat(1400), category: 'user_fact' }, // 4200 UTF-8 bytes > 4096 -> skipped
        { body: '非法分类', category: 'unknown_cat' }, // invalid category -> skipped
        { body: '非法域', category: 'user_fact', domain: 'secret_domain' }, // invalid domain -> skipped
        { body: '非法范围', category: 'user_fact', scopeKind: 'cluster' }, // invalid scopeKind -> skipped
        { body: '非法置顶', category: 'user_fact', pinned: 'yes' }, // non-boolean pinned -> skipped
        'not-an-object', // non-object -> skipped
      ],
    })

    const parsed = parseMemoryBackupJson(mixedPayload)
    expect(parsed).toEqual({
      ok: true,
      exportedAt: '2026-12-07T00:00:00.000Z',
      skippedCount: 8,
      items: [
        {
          body: '第一行 清晰\n第二行',
          category: 'user_fact',
          domain: 'daily',
          scopeKind: 'global',
          pinned: true,
        },
      ],
    })

    // Oversized payload (> 256 KB)
    const oversized = JSON.stringify({
      schemaVersion: 1,
      items: [{ body: 'x'.repeat(MAX_MEMORY_BACKUP_BYTES), category: 'user_fact' }],
    })
    expect(parseMemoryBackupJson(oversized)).toEqual({ ok: false, errorCode: 'too-large' })

    // Invalid JSON / root / timestamp
    expect(parseMemoryBackupJson('{broken')).toEqual({ ok: false, errorCode: 'invalid-json' })
    expect(parseMemoryBackupJson('[]')).toEqual({ ok: false, errorCode: 'invalid-json' })
    expect(parseMemoryBackupJson(JSON.stringify({
      schemaVersion: 1,
      exportedAt: 'not-a-date',
      items: [],
    }))).toEqual({ ok: false, errorCode: 'invalid-json' })

    // Unsupported version
    expect(parseMemoryBackupJson(JSON.stringify({
      schemaVersion: 99,
      items: [],
    }))).toEqual({ ok: false, errorCode: 'unsupported-version' })

    // Missing or non-array items
    expect(parseMemoryBackupJson(JSON.stringify({
      schemaVersion: 1,
      items: 'not-array',
    }))).toEqual({ ok: false, errorCode: 'invalid-items' })

    // Too many items (> 200)
    const tooMany = JSON.stringify({
      schemaVersion: 1,
      items: Array.from({ length: MAX_MEMORY_BACKUP_ITEMS + 1 }, (_, i) => ({
        body: `item-${String(i)}`,
        category: 'user_fact',
      })),
    })
    expect(parseMemoryBackupJson(tooMany)).toEqual({ ok: false, errorCode: 'too-many-items' })
  })

  it('deduplicates candidates against active existing memories and within-batch repeats while allowing deleted restoration', () => {
    const existing: MemoryRecord[] = [
      makeMemoryRecord({
        id: 'm-1' as MemoryId,
        text: 'Use   PNPM  workspaces',
        status: 'active',
      }),
      makeMemoryRecord({
        id: 'm-2' as MemoryId,
        text: '曾经忘记的旧偏好',
        status: 'deleted',
      }),
    ]

    const result = deduplicateImportedMemories([
      { body: 'use pnpm workspaces', category: 'user_fact', domain: 'project', scopeKind: 'global', pinned: false },
      { body: '曾经忘记的旧偏好', category: 'user_fact', domain: 'daily', scopeKind: 'global', pinned: false },
      { body: '新的一条学习记忆', category: 'user_fact', domain: 'study', scopeKind: 'global', pinned: true },
      { body: '  新的一条学习记忆  ', category: 'user_fact', domain: 'study', scopeKind: 'global', pinned: false },
    ], existing)

    expect(result.unique.map(item => item.body)).toEqual([
      '曾经忘记的旧偏好',
      '新的一条学习记忆',
    ])
    expect(result.duplicates.map(item => item.body)).toEqual([
      'use pnpm workspaces',
      '  新的一条学习记忆  ',
    ])
  })
})

describe('portability locale symmetry', () => {
  it('defines every new portability key symmetrically in both zh and en', () => {
    const newKeys: readonly MemoryKey[] = [
      'personaCardExport',
      'personaCardImport',
      'personaCardExportHint',
      'personaCardImportHint',
      'personaCardImportInputAria',
      'personaCardExported',
      'personaCardExportFailed',
      'personaCardImportedStatus',
      'personaCardImportFailed',
      'personaCardErrorTooLarge',
      'personaCardErrorInvalidJson',
      'personaCardErrorInvalidKind',
      'personaCardErrorUnsupportedVersion',
      'personaCardErrorInvalidIdentity',
      'personaCardErrorInvalidStyle',
      'personaCardErrorReadFailed',
      'memoryExportAction',
      'memoryExportMenu',
      'memoryExported',
      'memoryExportFailed',
      'memoryBackupTitle',
      'memoryBackupExportedAt',
      'memoryBackupTotal',
      'memoryBackupEmpty',
      'memoryBackupDomainProject',
      'memoryBackupDomainStudy',
      'memoryBackupDomainPersonal',
      'memoryBackupCreated',
      'memoryBackupUpdated',
      'lifeExportJournal',
      'lifeExportJournalHint',
      'lifeExportJournalDone',
      'lifeExportJournalFailed',
      'lifeJournalTitle',
      'lifeJournalExportedAt',
      'lifeJournalEmpty',
      'lifeJournalDiariesSection',
      'lifeJournalReviewsSection',
      'lifeJournalPromisesSection',
      'lifeJournalMilestonesSection',
      'lifeJournalDue',
      'memoryExportJsonAction',
      'memoryJsonExported',
      'memoryImportAction',
      'memoryImportHint',
      'memoryImportInputAria',
      'memoryImportModalTitle',
      'memoryImportModalDesc',
      'memoryImportSummaryCounts',
      'memoryImportSkippedInvalid',
      'memoryImportSensitiveNotice',
      'memoryImportSensitiveTag',
      'memoryImportNothingNew',
      'memoryImportPreviewListLabel',
      'memoryImportMoreItems',
      'memoryImportConfirmAction',
      'memoryImported',
      'memoryImportedCount',
      'memoryImportedSummary',
      'memoryImportFailed',
      'memoryImportPartialFailed',
      'memoryImportErrorTooLarge',
      'memoryImportErrorInvalidJson',
      'memoryImportErrorUnsupportedVersion',
      'memoryImportErrorInvalidItems',
      'memoryImportErrorTooManyItems',
      'memoryImportErrorReadFailed',
    ]

    for (const key of newKeys) {
      expect(zh[key].trim().length).toBeGreaterThan(0)
      expect(en[key].trim().length).toBeGreaterThan(0)
      const zhPlaceholders = [...zh[key].matchAll(/\{[a-zA-Z0-9_]+\}/gu)].map(m => m[0]).sort()
      const enPlaceholders = [...en[key].matchAll(/\{[a-zA-Z0-9_]+\}/gu)].map(m => m[0]).sort()
      expect(zhPlaceholders).toEqual(enPlaceholders)
    }
  })
})
