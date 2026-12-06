import { describe, expect, it } from 'vitest'
import type { CompanionStyle, PersonaRecord } from '@deepseek-ai/dsh-avenlo-companion/types'
import type { MemoryId, MemoryPreference, MemoryRecord } from '@deepseek-ai/dsh-avenlo-memory/types'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { WorkspaceId } from '@deepseek-ai/dsh-workspace/types'
import {
  COMPANION_CARD_FILE_EXTENSION,
  COMPANION_CARD_KIND,
  COMPANION_CARD_MAX_BYTES,
  COMPANION_CARD_SCHEMA_VERSION,
  buildCompanionCardFilename,
  parseCompanionPersonaCard,
  serializeCompanionPersonaCard,
} from '../src/client/companion-card.ts'
import { en, zh, type MemoryKey } from '../src/client/locales.ts'
import {
  buildMemoryBackupFilename,
  exportMemoriesToMarkdown,
  resolveMemoryExportDomain,
} from '../src/client/memory-export.ts'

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
      'memoryExportHint',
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
    ]

    for (const key of newKeys) {
      expect(zh[key].trim().length).toBeGreaterThan(0)
      expect(en[key].trim().length).toBeGreaterThan(0)
    }
  })
})
