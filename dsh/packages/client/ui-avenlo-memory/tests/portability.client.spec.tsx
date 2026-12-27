// @vitest-environment jsdom
import { useState } from 'react'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { CompanionSnapshot, CompanionStyle, GrowthId, LifeOverview, PersonaRecord } from '@deepseek-ai/dsh-avenlo-companion/types'
import type { MemoryId, MemoryOwnerCommand, MemoryOwnerPlan, MemoryRecord } from '@deepseek-ai/dsh-avenlo-memory/types'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { CompanionPage, type CompanionPageProps } from '../src/client/CompanionPage.tsx'
import { CompanionSettings } from '../src/client/CompanionSettings.tsx'
import { LifePane } from '../src/client/LifePane.tsx'
import { MemoryEntry, type MemoryEntryProps } from '../src/client/MemoryEntry.tsx'
import {
  COMPANION_CARD_MAX_BYTES,
  parseCompanionPersonaCard,
  serializeCompanionPersonaCard,
} from '../src/client/companion-card.ts'
import { lifeZh, type LifeKey } from '../src/client/lifestyle-locales.ts'
import { zh, type MemoryKey } from '../src/client/locales.ts'
import {
  MAX_MEMORY_BACKUP_BYTES,
  exportMemoriesToJson,
  parseMemoryBackupJson,
} from '../src/client/memory-export.ts'
import type { CompanionEditDrafts, CompanionHumanActions, CompanionRelationshipMilestone, MemoryPageView } from '../src/client/types.ts'

afterEach(() => {
  vi.restoreAllMocks()
  cleanup()
  window.sessionStorage.clear()
})

function t(key: MemoryKey, params?: Readonly<Record<string, string | number>>): string {
  let text: string = zh[key]
  if (params !== undefined) {
    for (const [k, v] of Object.entries(params)) {
      text = text.replace(`{${k}}`, String(v))
    }
  }
  return text
}

function makePersona(): PersonaRecord {
  const style: CompanionStyle = {
    length: 'normal',
    sass: 1,
    playfulness: 50,
    proactivity: 50,
    cute: 1,
    action: 0,
    swearLevel: 'off',
    swearWords: [],
    filler: false,
    selfMock: false,
    custom: '原始口吻',
  }
  return {
    name: '大肥鱼',
    description: '原始基础设定',
    style,
    silent: false,
    growthEnabled: true,
    growth: [
      {
        id: 'growth-secret' as GrowthId,
        text: 'PRIVATE_GROWTH_SHOULD_NOT_EXPORT',
        source: 'sess-private',
        weight: 3,
        pinned: false,
        enabled: true,
        createdAt: 1,
        updatedAt: 1,
      },
    ],
  }
}

function makeSnapshot(persona: PersonaRecord): CompanionSnapshot {
  return {
    persona: { name: persona.name, description: persona.description, style: persona.style },
    silent: persona.silent,
    proactivity: persona.style.proactivity,
    growthEnabled: persona.growthEnabled,
    growthPolicy: 'policy',
    growth: persona.growth,
    mood: {
      label: '平静',
      current: { energy: 0.5, warmth: 0.5, calm: 0.5 },
      updatedAt: 1,
      reason: 'PRIVATE_MOOD_REASON',
      lastSource: null,
      simulated: true,
    },
  }
}

function renderCompanionSettings(savePersona = vi.fn(async () => makePersona())) {
  const persona = makePersona()
  const current = makeSnapshot(persona)
  const actions: Partial<CompanionHumanActions> = {
    savePersona,
  }

  function Harness() {
    const [drafts, setDrafts] = useState<CompanionEditDrafts>({
      identity: null,
      style: null,
      trait: '',
      traitEdit: null,
    })
    return (
      <CompanionSettings
        persona={persona}
        current={current}
        t={t as never}
        ready={true}
        actions={actions}
        onCommitted={vi.fn()}
        drafts={drafts}
        setDrafts={setDrafts}
      />
    )
  }

  return { ...render(<Harness />), savePersona }
}

async function readCapturedBlobText(blob: Blob): Promise<string> {
  if (typeof blob.text === 'function') {
    return blob.text()
  }
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => { resolve(typeof reader.result === 'string' ? reader.result : '') }
    reader.onerror = () => { reject(reader.error ?? new Error('Blob read failed')) }
    reader.readAsText(blob, 'utf-8')
  })
}

function makeMemoryPageView(records: MemoryRecord[]): MemoryPageView {
  return {
    pending: [],
    approved: records,
    preferences: records.length > 0 && records[0] !== undefined
      ? [{ factId: records[0].factId, pinned: true, importance: 80, updatedAt: '2026-12-06T00:00:00.000Z' }]
      : [],
    pendingTotal: 0,
    approvedTotal: records.length,
    historyTotal: 0,
    evolutionTotal: 0,
    pendingPage: 0,
    approvedPage: 0,
    historyPage: 0,
    evolutionPage: 0,
    pendingPages: 1,
    approvedPages: 1,
    historyPages: 1,
    evolutionPages: 1,
    history: [],
    evolutions: [],
    recent: [],
    cautious: false,
  }
}

function makeMemoryEntryProps(view: MemoryPageView): MemoryEntryProps {
  return {
    t: t as never,
    view: 'owner',
    presentation: 'page',
    useResource: (() => ({ status: 'live', value: view, failure: undefined })) as MemoryEntryProps['useResource'],
    review: vi.fn(async () => ({})),
    remember: vi.fn(async () => ({})),
    correct: vi.fn(async () => ({})),
    forget: vi.fn(async () => ({})),
    changeScope: vi.fn(async () => ({})),
    undo: vi.fn(async () => ({})),
    setCautious: vi.fn(async () => ({})),
  }
}

describe('CompanionSettings persona card export & import UI', () => {
  it('exports a clean JSON persona card without private growth or mood state', async () => {
    const capturedBlobs: Blob[] = []
    const createUrl = vi.spyOn(URL, 'createObjectURL').mockImplementation((obj: Blob | MediaSource) => {
      capturedBlobs.push(obj as Blob)
      return 'blob:persona-card'
    })
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
    let capturedDownload = ''
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function onAnchorClick(this: HTMLAnchorElement) {
      capturedDownload = this.download
    })

    renderCompanionSettings()

    fireEvent.click(screen.getByRole('button', { name: zh.personaCardExport }))

    expect(createUrl).toHaveBeenCalledTimes(1)
    expect(clickSpy).toHaveBeenCalledTimes(1)
    expect(capturedDownload).toBe('大肥鱼.avenlo-companion.json')
    expect(screen.getByRole('status').textContent).toContain(zh.personaCardExported)

    const firstExportBlob = capturedBlobs[0]
    if (firstExportBlob === undefined) throw new Error('expected exported persona blob')
    const exportedText = await readCapturedBlobText(firstExportBlob)
    expect(exportedText).not.toContain('PRIVATE_GROWTH_SHOULD_NOT_EXPORT')
    expect(exportedText).not.toContain('PRIVATE_MOOD_REASON')
    const parsed = parseCompanionPersonaCard(exportedText)
    expect(parsed.ok).toBe(true)
    if (!parsed.ok) return
    expect(parsed.card.identity).toEqual({ name: '大肥鱼', description: '原始基础设定' })
  })

  it('imports a valid persona card into editable drafts without auto-saving', async () => {
    const { savePersona } = renderCompanionSettings()
    const importedCardText = serializeCompanionPersonaCard(
      { name: '星海研究搭子', description: '擅长拆解数学与系统设计。' },
      {
        length: 'long',
        sass: 2,
        playfulness: 82,
        proactivity: 75,
        cute: 0,
        action: 2,
        swearLevel: 'light',
        swearWords: ['哇塞'],
        filler: true,
        selfMock: true,
        custom: '多画图、多举反例。',
      },
    )

    const fileInput = screen.getByLabelText(zh.personaCardImportInputAria) as HTMLInputElement
    const cardFile = new File([importedCardText], 'star.avenlo-companion.json', { type: 'application/json' })

    await act(async () => {
      fireEvent.change(fileInput, { target: { files: [cardFile] } })
    })

    await waitFor(() => {
      expect(screen.getByRole('textbox', { name: zh.personaName })).toHaveProperty('value', '星海研究搭子')
    })
    expect(screen.getByRole('textbox', { name: zh.personaDescription })).toHaveProperty('value', '擅长拆解数学与系统设计。')
    expect(screen.getByRole('slider', { name: zh.sass })).toHaveProperty('value', '82')
    expect(screen.getByRole('slider', { name: zh.proactivity })).toHaveProperty('value', '75')
    expect(screen.getByRole('textbox', { name: zh.customStyle })).toHaveProperty('value', '多画图、多举反例。')

    // Never auto-saves; user must review and save explicitly
    expect(savePersona).not.toHaveBeenCalled()
    expect(within(screen.getByRole('region', { name: zh.floatingSaveBarAria })).getByText(zh.floatingUnsavedBoth)).toBeTruthy()
    expect(screen.getByText(t('personaCardImportedStatus', { name: '星海研究搭子' }))).toBeTruthy()
  })

  it('rejects malformed, wrong-version, and oversized persona card files with localized alerts and untouched drafts', async () => {
    const { savePersona } = renderCompanionSettings()
    const fileInput = screen.getByLabelText(zh.personaCardImportInputAria) as HTMLInputElement

    // Malformed JSON
    await act(async () => {
      fireEvent.change(fileInput, {
        target: { files: [new File(['{bad json'], 'broken.json', { type: 'application/json' })] },
      })
    })
    await waitFor(() => {
      expect(screen.getByRole('alert').textContent).toContain(zh.personaCardErrorInvalidJson)
    })

    // Wrong schemaVersion
    const wrongVersion = JSON.stringify({
      schemaVersion: 9,
      kind: 'avenlo-companion-card',
      identity: { name: 'V9', description: '' },
      style: makePersona().style,
    })
    await act(async () => {
      fireEvent.change(fileInput, {
        target: { files: [new File([wrongVersion], 'v9.json', { type: 'application/json' })] },
      })
    })
    await waitFor(() => {
      expect(screen.getByRole('alert').textContent).toContain(zh.personaCardErrorUnsupportedVersion)
    })

    // Oversized file (> 64 KB)
    const oversized = new File(['x'.repeat(COMPANION_CARD_MAX_BYTES + 128)], 'huge.json', { type: 'application/json' })
    await act(async () => {
      fireEvent.change(fileInput, { target: { files: [oversized] } })
    })
    await waitFor(() => {
      expect(screen.getByRole('alert').textContent).toContain(zh.personaCardErrorTooLarge)
    })

    // Drafts remain untouched and savePersona was never called
    expect(screen.getByRole('textbox', { name: zh.personaName })).toHaveProperty('value', '大肥鱼')
    expect(savePersona).not.toHaveBeenCalled()
  })
})

describe('MemoryEntry Markdown backup export button', () => {
  it('hides the export backup button when there are 0 active memories', () => {
    const view = makeMemoryPageView([])
    render(<MemoryEntry {...makeMemoryEntryProps(view)} />)
    expect(screen.queryByRole('button', { name: zh.memoryExportMenu })).toBeNull()
  })

  it('downloads domain-grouped Markdown backup when active memories exist', async () => {
    const capturedBlobs: Blob[] = []
    vi.spyOn(URL, 'createObjectURL').mockImplementation((obj: Blob | MediaSource) => {
      capturedBlobs.push(obj as Blob)
      return 'blob:memory-backup'
    })
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})

    const records: MemoryRecord[] = [
      {
        id: 'r-proj' as MemoryId,
        factId: 'f-proj' as MemoryId,
        domain: 'project',
        category: 'user_fact',
        text: '保持纯领域模块与 UI 解耦',
        scope: { kind: 'global' },
        source: { sessionId: 's-1' as SessionId, seqs: [1], detail: '手动添加', nature: 'reported' },
        createdAt: '2026-12-01T00:00:00.000Z',
        lastUsedAt: '2026-12-05T00:00:00.000Z',
        useCount: 2,
        status: 'active',
        approvedBy: 'owner',
      },
      {
        id: 'r-study' as MemoryId,
        factId: 'f-study' as MemoryId,
        domain: 'study',
        category: 'user_fact',
        text: '动态规划先写状态定义与转移方程',
        scope: { kind: 'global' },
        source: { sessionId: 's-1' as SessionId, seqs: [2], detail: '手动添加', nature: 'reported' },
        createdAt: '2026-12-02T00:00:00.000Z',
        lastUsedAt: '2026-12-02T00:00:00.000Z',
        useCount: 1,
        status: 'active',
        approvedBy: 'owner',
      },
      {
        id: 'r-daily' as MemoryId,
        factId: 'f-daily' as MemoryId,
        domain: 'daily',
        category: 'shared_experience',
        text: '周末一起复盘学习进度',
        scope: { kind: 'global' },
        source: { sessionId: 's-1' as SessionId, seqs: [3], detail: '对话中记下', nature: 'reported' },
        createdAt: '2026-12-03T00:00:00.000Z',
        lastUsedAt: '2026-12-03T00:00:00.000Z',
        useCount: 1,
        status: 'active',
        approvedBy: 'owner',
      },
    ]

    const view = makeMemoryPageView(records)
    render(<MemoryEntry {...makeMemoryEntryProps(view)} />)

    const button = screen.getByRole('button', { name: zh.memoryExportMenu })
    expect(button).toHaveProperty('disabled', false)

    fireEvent.click(button)
    expect(clickSpy).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('menuitem', { name: zh.memoryExportAction }))
    expect(clickSpy).toHaveBeenCalledTimes(1)
    expect(screen.getByRole('status').textContent).toContain(zh.memoryExported)

    const firstMarkdownBlob = capturedBlobs[0]
    if (firstMarkdownBlob === undefined) throw new Error('expected exported markdown blob')
    const markdown = await readCapturedBlobText(firstMarkdownBlob)
    expect(markdown).toContain(`## ${zh.memoryBackupDomainProject} (1)`)
    expect(markdown).toContain(`## ${zh.memoryBackupDomainStudy} (1)`)
    expect(markdown).toContain(`## ${zh.memoryBackupDomainPersonal} (1)`)
    expect(markdown).toContain(`**[${zh.pinMemory}]**`)
    expect(markdown).toContain('保持纯领域模块与 UI 解耦')
    expect(markdown).toContain('动态规划先写状态定义与转移方程')
    expect(markdown).toContain('周末一起复盘学习进度')
  })
})

describe('LifePane companion journal Markdown export UI', () => {
  function makeLife(overrides: Partial<LifeOverview> = {}): LifeOverview {
    return {
      settings: {
        moodEnabled: true,
        diaryEnabled: true,
        diaryHour: 22,
        reviewEnabled: true,
        reviewWeeklyDay: 0,
        reviewMonthlyDay: 1,
        promiseEnabled: true,
        scheduleEnabled: true,
        scheduleEvolveHours: 24,
        dayplanEnabled: true,
        dayplanHour: 22,
      },
      diary: [],
      reviews: [],
      promises: [],
      schedule: { wakeHour: 8, sleepHour: 23, blocks: [], note: '', evolvedAt: 0, updatedAt: 0 },
      today: null,
      tomorrow: null,
      history: [],
      ...overrides,
    }
  }

  function lifeT(key: LifeKey): string {
    return lifeZh[key]
  }

  it('disables the Export Journal button when there are no diaries, reviews, promises, or achieved milestones', () => {
    render(
      <LifePane
        life={makeLife()}
        t={lifeT}
        disabled={false}
        canGenerate={false}
        active={true}
        run={vi.fn()}
        onLife={vi.fn(async () => {})}
        onConfigureAutoSchedule={undefined}
        onGenerate={undefined}
        removeLifeHistory={undefined}
      />,
    )
    expect(screen.getByRole('button', { name: lifeZh.lifeExportJournal })).toHaveProperty('disabled', true)
  })

  it('downloads Markdown journal archive with diaries, reviews, promises, milestones and revokes Blob URL', async () => {
    vi.useFakeTimers()
    try {
      const capturedBlobs: Blob[] = []
      const createUrl = vi.spyOn(URL, 'createObjectURL').mockImplementation((obj: Blob | MediaSource) => {
        capturedBlobs.push(obj as Blob)
        return 'blob:companion-journal'
      })
      const revokeUrl = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
      let capturedDownload = ''
      const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function onAnchorClick(this: HTMLAnchorElement) {
        capturedDownload = this.download
      })

      const life = makeLife({
        diary: [
          { id: 'd-1', date: '2026-12-06', text: '雨夜一起重构了导出模块。', moodLabel: '安心', source: 'manual', createdAt: 10 },
        ],
        reviews: [
          { kind: 'weekly', key: '2026-W49', text: '本周零回归推进。', createdAt: 20, meta: {} },
        ],
        promises: [
          {
            id: 'p-1',
            text: '明天一起核验全部测试',
            dueAt: Date.parse('2026-12-08T00:00:00.000Z'),
            status: 'pending',
            source: 'manual',
            conversation: 's-1',
            createdAt: 30,
            doneAt: 0,
            remindedAt: 0,
          },
        ],
      })
      const milestones: readonly CompanionRelationshipMilestone[] = [
        { id: 'm-1', title: '初次相伴', detail: '开启日常陪伴记录。', achieved: true },
        { id: 'm-2', title: '未解锁项', detail: '待达成。', achieved: false },
      ]

      render(
        <LifePane
          life={life}
          milestones={milestones}
          t={lifeT}
          disabled={false}
          canGenerate={false}
          active={true}
          run={vi.fn()}
          onLife={vi.fn(async () => {})}
          onConfigureAutoSchedule={undefined}
          onGenerate={undefined}
          removeLifeHistory={undefined}
        />,
      )

      const button = screen.getByRole('button', { name: lifeZh.lifeExportJournal })
      expect(button).toHaveProperty('disabled', false)

      fireEvent.click(button)
      expect(createUrl).toHaveBeenCalledTimes(1)
      expect(clickSpy).toHaveBeenCalledTimes(1)
      expect(capturedDownload).toMatch(/^avenlo-companion-journal-\d{4}-\d{2}-\d{2}\.md$/u)
      expect(screen.getByRole('status').textContent).toContain(lifeZh.lifeExportJournalDone)

      vi.advanceTimersByTime(1100)
      expect(revokeUrl).toHaveBeenCalledWith('blob:companion-journal')

      const blob = capturedBlobs[0]
      expect(blob).toBeDefined()
      if (blob === undefined) return
      const markdown = await readCapturedBlobText(blob)
      expect(markdown).toContain('雨夜一起重构了导出模块。')
      expect(markdown).toContain('本周零回归推进。')
      expect(markdown).toContain('明天一起核验全部测试')
      expect(markdown).toContain('初次相伴')
      expect(markdown).not.toContain('未解锁项')
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('MemoryEntry structured JSON backup export & safe draft import UI', () => {
  function sampleRecord(id: string, text: string, domain: MemoryRecord['domain'] = 'project'): MemoryRecord {
    return {
      id: id as MemoryId,
      factId: `fact-${id}` as MemoryId,
      domain,
      category: 'user_fact',
      text,
      scope: { kind: 'global' },
      source: { sessionId: 's-1' as SessionId, seqs: [1], detail: '手动添加', nature: 'reported' },
      createdAt: '2026-12-01T00:00:00.000Z',
      lastUsedAt: '2026-12-05T00:00:00.000Z',
      useCount: 1,
      status: 'active',
      approvedBy: 'owner',
    }
  }

  it('hides Export JSON when 0 active memories while keeping Import Backup enabled', () => {
    const view = makeMemoryPageView([])
    render(<MemoryEntry {...makeMemoryEntryProps(view)} />)
    expect(screen.queryByRole('button', { name: zh.memoryExportMenu })).toBeNull()
    expect(screen.queryByRole('button', { name: zh.memoryExportJsonAction })).toBeNull()
    expect(screen.getByRole('button', { name: zh.memoryImportAction })).toHaveProperty('disabled', false)
  })

  it('downloads structured schema-v1 JSON backup and revokes Blob URL', async () => {
    vi.useFakeTimers()
    try {
      const capturedBlobs: Blob[] = []
      vi.spyOn(URL, 'createObjectURL').mockImplementation((obj: Blob | MediaSource) => {
        capturedBlobs.push(obj as Blob)
        return 'blob:memory-json-backup'
      })
      const revokeUrl = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
      let capturedDownload = ''
      const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function onAnchorClick(this: HTMLAnchorElement) {
        capturedDownload = this.download
      })

      const view = makeMemoryPageView([
        sampleRecord('r-1', '始终保持 strict exactOptionalPropertyTypes', 'project'),
        sampleRecord('r-2', '微积分换元注意上下限同步变换', 'study'),
      ])
      render(<MemoryEntry {...makeMemoryEntryProps(view)} />)

      fireEvent.click(screen.getByRole('button', { name: zh.memoryExportMenu }))
      fireEvent.click(screen.getByRole('menuitem', { name: zh.memoryExportJsonAction }))
      expect(clickSpy).toHaveBeenCalledTimes(1)
      expect(capturedDownload).toMatch(/^avenlo-memories-\d{4}-\d{2}-\d{2}\.json$/u)
      expect(screen.getByRole('status').textContent).toContain(zh.memoryJsonExported)

      vi.advanceTimersByTime(1100)
      expect(revokeUrl).toHaveBeenCalledWith('blob:memory-json-backup')

      const blob = capturedBlobs[0]
      expect(blob).toBeDefined()
      if (blob === undefined) return
      const raw = await readCapturedBlobText(blob)
      const parsed = parseMemoryBackupJson(raw)
      expect(parsed.ok).toBe(true)
      if (!parsed.ok) return
      expect(parsed.items).toHaveLength(2)
      expect(parsed.items[0]?.pinned).toBe(true)
    } finally {
      vi.useRealTimers()
    }
  })

  it('previews deduplicated imports in a modal, respects cancel, and submits confirmed items via remember callback', async () => {
    const existing = sampleRecord('r-exist', '保持纯领域模块与 UI 解耦', 'project')
    const view = makeMemoryPageView([existing])
    const props = makeMemoryEntryProps(view)
    const rememberSpy = vi.fn(async () => ({ state: 'active' as const }))
    render(<MemoryEntry {...props} remember={rememberSpy} />)

    const backupPayload = JSON.stringify({
      schemaVersion: 1,
      exportedAt: '2026-12-07T00:00:00.000Z',
      items: [
        { body: '保持纯领域模块与 UI 解耦', category: 'user_fact', domain: 'project', scopeKind: 'global', pinned: false },
        { body: '新迁移的项目规范：使用相对客户端路由', category: 'user_fact', domain: 'project', scopeKind: 'workspace', pinned: true },
        { body: '我的血糖最近偏高需要注意控制饮食', category: 'user_fact', domain: 'daily', scopeKind: 'global', pinned: false },
        { body: '\u0000   ', category: 'user_fact' }, // invalid empty -> skipped
      ],
    })

    const fileInput = screen.getByLabelText(zh.memoryImportInputAria) as HTMLInputElement
    const file = new File([backupPayload], 'avenlo-memories-2026-12-07.json', { type: 'application/json' })

    await act(async () => {
      fireEvent.change(fileInput, { target: { files: [file] } })
    })

    // Preview modal opens; nothing submitted yet
    const dialog = await screen.findByRole('dialog', { name: zh.memoryImportModalTitle })
    expect(rememberSpy).not.toHaveBeenCalled()
    expect(within(dialog).getByText(t('memoryImportSummaryCounts', { count: 2, duplicates: 1 }))).toBeTruthy()
    expect(within(dialog).getByText(t('memoryImportSkippedInvalid', { count: 1 }))).toBeTruthy()
    expect(within(dialog).getByText(t('memoryImportSensitiveNotice', { count: 1 }))).toBeTruthy()
    expect(within(dialog).getByText(zh.memoryImportSensitiveTag)).toBeTruthy()

    // Cancelling leaves memory store untouched
    fireEvent.click(within(dialog).getByRole('button', { name: zh.cancelSettings }))
    await waitFor(() => {
      expect(screen.queryByRole('dialog', { name: zh.memoryImportModalTitle })).toBeNull()
    })
    expect(rememberSpy).not.toHaveBeenCalled()

    // Re-open and confirm import
    await act(async () => {
      fireEvent.change(fileInput, { target: { files: [file] } })
    })
    const reopenedDialog = await screen.findByRole('dialog', { name: zh.memoryImportModalTitle })
    await act(async () => {
      fireEvent.click(within(reopenedDialog).getByRole('button', { name: t('memoryImportConfirmAction', { count: 2 }) }))
    })

    // Without an active workspace binding, the workspace-scoped entry is safely skipped
    // instead of silently escalating into global scope; only the global entry is submitted.
    await waitFor(() => {
      expect(rememberSpy).toHaveBeenCalledTimes(1)
    })
    expect(rememberSpy).toHaveBeenNthCalledWith(
      1,
      '我的血糖最近偏高需要注意控制饮食',
      'user_fact',
      'global',
      undefined,
      expect.any(AbortSignal),
    )
    expect(screen.getByRole('alert').textContent).toContain(zh.workspaceNeedsTarget)
    expect(screen.getByRole('status').textContent).toContain(t('memoryImportedCount', { count: 1 }))
  })

  it('never bypasses CompanionPage sensitive-content confirmation modal when importing sensitive memories', async () => {
    const view = makeMemoryPageView([])
    const preparedPlans: MemoryOwnerPlan[] = []
    const prepareMemory = vi.fn(async (command: MemoryOwnerCommand): Promise<MemoryOwnerPlan> => {
      const text = command.kind === 'remember' ? command.text : ''
      const sensitive = text.includes('血糖')
      const plan: MemoryOwnerPlan = {
        id: `plan-${String(preparedPlans.length + 1)}`,
        requiresConfirmation: sensitive,
        summary: text,
        before: [],
        after: command.kind === 'remember'
          ? [{
            category: command.category,
            text: command.text,
            scope: { kind: 'global' },
            source: { kind: 'owner-ui', operationId: 'op-1', detail: 'owner-ui', nature: 'reported' },
          }]
          : [],
        command,
      }
      preparedPlans.push(plan)
      return plan
    })
    const commitMemory = vi.fn(async () => ({ write: { state: 'active' as const } }))
    const cancelMemory = vi.fn(async () => {})

    const pageProps = {
      t,
      useResource: () => ({ status: 'live', value: view, failure: undefined }),
      useSessions: (selector: (state: { byId: Record<string, never> }) => unknown) => selector({ byId: {} }),
      useWorkspaces: (selector: (state: { items: readonly never[] }) => unknown) => selector({ items: [] }),
      prepareMemory,
      commitMemory,
      cancelMemory,
    } as never as CompanionPageProps
    render(<CompanionPage {...pageProps} />)

    const backupJson = exportMemoriesToJson([
      sampleRecord('s-1', '我的血糖最近偏高需要复查', 'daily'),
    ], { exportedAt: '2026-12-07T00:00:00.000Z' })

    const fileInput = screen.getByLabelText(zh.memoryImportInputAria) as HTMLInputElement
    await act(async () => {
      fireEvent.change(fileInput, {
        target: { files: [new File([backupJson], 'sensitive.json', { type: 'application/json' })] },
      })
    })

    const previewDialog = await screen.findByRole('dialog', { name: zh.memoryImportModalTitle })
    fireEvent.click(within(previewDialog).getByRole('button', { name: t('memoryImportConfirmAction', { count: 1 }) }))

    // Owner confirmation modal MUST open before commitMemory is called
    const confirmDialog = await screen.findByRole('dialog', { name: zh.ownerConfirmTitle })
    expect(prepareMemory).toHaveBeenCalledTimes(1)
    expect(commitMemory).not.toHaveBeenCalled()

    // Explicit user confirmation commits the exact prepared plan
    await act(async () => {
      fireEvent.click(within(confirmDialog).getByRole('button', { name: zh.confirmMemoryChange }))
    })
    await waitFor(() => {
      expect(commitMemory).toHaveBeenCalledTimes(1)
    })
    expect(commitMemory).toHaveBeenCalledWith('plan-1', expect.any(AbortSignal))
    expect(cancelMemory).not.toHaveBeenCalled()
  })

  it('rejects oversized, malformed, and wrong-version backups and disables confirm when all entries are duplicates', async () => {
    const existing = sampleRecord('r-dup', '已存在的有效记忆', 'project')
    const view = makeMemoryPageView([existing])
    const props = makeMemoryEntryProps(view)
    const rememberSpy = vi.fn(async () => ({}))
    render(<MemoryEntry {...props} remember={rememberSpy} />)

    const fileInput = screen.getByLabelText(zh.memoryImportInputAria) as HTMLInputElement

    // Malformed JSON
    await act(async () => {
      fireEvent.change(fileInput, {
        target: { files: [new File(['{bad'], 'broken.json', { type: 'application/json' })] },
      })
    })
    await waitFor(() => {
      expect(screen.getByRole('alert').textContent).toContain(zh.memoryImportErrorInvalidJson)
    })

    // Unsupported version
    await act(async () => {
      fireEvent.change(fileInput, {
        target: { files: [new File([JSON.stringify({ schemaVersion: 99, items: [] })], 'v99.json', { type: 'application/json' })] },
      })
    })
    await waitFor(() => {
      expect(screen.getByRole('alert').textContent).toContain(zh.memoryImportErrorUnsupportedVersion)
    })

    // Oversized (> 4 MiB)
    const oversizedFile = new File(['x'.repeat(MAX_MEMORY_BACKUP_BYTES + 64)], 'huge.json', { type: 'application/json' })
    await act(async () => {
      fireEvent.change(fileInput, { target: { files: [oversizedFile] } })
    })
    await waitFor(() => {
      expect(screen.getByRole('alert').textContent).toContain(zh.memoryImportErrorTooLarge)
    })

    // Duplicate-only backup -> preview modal opens with confirm disabled
    const duplicateOnly = JSON.stringify({
      schemaVersion: 1,
      items: [{ body: '已存在的有效记忆', category: 'user_fact', domain: 'project', scopeKind: 'global', pinned: false }],
    })
    await act(async () => {
      fireEvent.change(fileInput, { target: { files: [new File([duplicateOnly], 'dup.json', { type: 'application/json' })] } })
    })
    const dialog = await screen.findByRole('dialog', { name: zh.memoryImportModalTitle })
    expect(within(dialog).getByText(zh.memoryImportNothingNew)).toBeTruthy()
    expect(within(dialog).getByRole('button', { name: t('memoryImportConfirmAction', { count: 0 }) })).toHaveProperty('disabled', true)
    expect(rememberSpy).not.toHaveBeenCalled()
  })

  it('always calls loadGraphRecords for full backup/import even when approvedTotal <= current page length, surfaces failures, and aborts on unmount', async () => {
    const capturedBlobs: Blob[] = []
    vi.spyOn(URL, 'createObjectURL').mockImplementation((obj: Blob | MediaSource) => {
      capturedBlobs.push(obj as Blob)
      return 'blob:full-backup'
    })
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})

    const pageItem = sampleRecord('r-page', '当前筛选页记忆', 'project')
    const hiddenItem = sampleRecord('r-hidden', '被筛选隐藏的全量记忆', 'study')
    const view = makeMemoryPageView([pageItem]) // approvedTotal === 1 === exportableRecords.length

    // 1. Export succeeds with full records from loadGraphRecords (NOT just pageItem)
    const okLoader = vi.fn(async () => [pageItem, hiddenItem])
    const { unmount } = render(<MemoryEntry {...makeMemoryEntryProps(view)} loadGraphRecords={okLoader} />)
    fireEvent.click(screen.getByRole('button', { name: zh.memoryExportMenu }))
    fireEvent.click(screen.getByRole('menuitem', { name: zh.memoryExportAction }))
    await waitFor(() => {
      expect(clickSpy).toHaveBeenCalledTimes(1)
    })
    expect(okLoader).toHaveBeenCalledTimes(1)
    const firstBlob = capturedBlobs[0]
    if (firstBlob === undefined) throw new Error('expected exported blob')
    const exportedText = await readCapturedBlobText(firstBlob)
    expect(exportedText).toContain('当前筛选页记忆')
    expect(exportedText).toContain('被筛选隐藏的全量记忆')
    unmount()

    // 2. Failing loadGraphRecords during export surfaces memoryExportFailed without false success toast or truncated download
    clickSpy.mockClear()
    const failingLoader = vi.fn(async () => { throw new Error('network dropped') })
    const failExportRender = render(<MemoryEntry {...makeMemoryEntryProps(view)} loadGraphRecords={failingLoader} />)
    fireEvent.click(screen.getByRole('button', { name: zh.memoryExportMenu }))
    fireEvent.click(screen.getByRole('menuitem', { name: zh.memoryExportAction }))
    await waitFor(() => {
      expect(screen.getByRole('alert').textContent).toContain(zh.memoryExportFailed)
    })
    expect(clickSpy).not.toHaveBeenCalled()
    expect(screen.queryByRole('status')).toBeNull()

    // 3. Failing loadGraphRecords during import deduplication surfaces memoryImportFailed without opening truncated preview
    const backup = JSON.stringify({
      schemaVersion: 1,
      items: [{ body: '被筛选隐藏的全量记忆', category: 'user_fact', domain: 'study', scopeKind: 'global', pinned: false }],
    })
    const fileInput = screen.getByLabelText(zh.memoryImportInputAria) as HTMLInputElement
    await act(async () => {
      fireEvent.change(fileInput, { target: { files: [new File([backup], 'imp.json', { type: 'application/json' })] } })
    })
    await waitFor(() => {
      expect(screen.getByRole('alert').textContent).toContain(zh.memoryImportFailed)
    })
    expect(screen.queryByRole('dialog', { name: zh.memoryImportModalTitle })).toBeNull()
    failExportRender.unmount()

    // 4. Unmounting aborts the in-flight loadGraphRecords AbortSignal
    let capturedSignal: AbortSignal | undefined
    const pendingLoader = vi.fn((signal: AbortSignal) => new Promise<readonly MemoryRecord[]>((_resolve, reject) => {
      capturedSignal = signal
      signal.addEventListener('abort', () => { reject(new Error('aborted')) }, { once: true })
    }))
    const pendingRender = render(<MemoryEntry {...makeMemoryEntryProps(view)} loadGraphRecords={pendingLoader} />)
    fireEvent.click(screen.getByRole('button', { name: zh.memoryExportMenu }))
    fireEvent.click(screen.getByRole('menuitem', { name: zh.memoryExportAction }))
    await waitFor(() => {
      expect(capturedSignal).toBeDefined()
    })
    expect(capturedSignal?.aborted).toBe(false)
    pendingRender.unmount()
    expect(capturedSignal?.aborted).toBe(true)
  })

  it('renders duplicate preview.after entries in CompanionPage confirmation modal without duplicate React key warnings', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const view = makeMemoryPageView([])
      const duplicateRecord = sampleRecord('dup-after-1', '同一条重复预览记忆', 'daily')
      const prepareMemory = vi.fn(async (command: MemoryOwnerCommand): Promise<MemoryOwnerPlan> => ({
        id: 'plan-dup-after',
        command,
        requiresConfirmation: true,
        before: [],
        after: [duplicateRecord, { ...duplicateRecord }],
      }))
      const pageProps = {
        t,
        useResource: () => ({ status: 'live', value: view, failure: undefined }),
        useSessions: (selector: (state: { byId: Record<string, never> }) => unknown) => selector({ byId: {} }),
        useWorkspaces: (selector: (state: { items: readonly never[] }) => unknown) => selector({ items: [] }),
        prepareMemory,
        commitMemory: vi.fn(async () => ({ write: { state: 'active' as const } })),
        cancelMemory: vi.fn(async () => {}),
      } as never as CompanionPageProps
      render(<CompanionPage {...pageProps} />)

      const backupJson = exportMemoriesToJson([duplicateRecord], { exportedAt: '2026-12-07T00:00:00.000Z' })
      const fileInput = screen.getByLabelText(zh.memoryImportInputAria) as HTMLInputElement
      await act(async () => {
        fireEvent.change(fileInput, {
          target: { files: [new File([backupJson], 'dup-after.json', { type: 'application/json' })] },
        })
      })
      const previewDialog = await screen.findByRole('dialog', { name: zh.memoryImportModalTitle })
      fireEvent.click(within(previewDialog).getByRole('button', { name: t('memoryImportConfirmAction', { count: 1 }) }))

      const confirmDialog = await screen.findByRole('dialog', { name: zh.ownerConfirmTitle })
      expect(within(confirmDialog).getAllByText('同一条重复预览记忆')).toHaveLength(2)
      const duplicateKeyWarnings = errorSpy.mock.calls.filter(args =>
        args.some(arg => typeof arg === 'string' && arg.includes('same key')),
      )
      expect(duplicateKeyWarnings).toHaveLength(0)
    } finally {
      errorSpy.mockRestore()
    }
  })
})
