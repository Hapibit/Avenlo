// @vitest-environment jsdom
import { useState } from 'react'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { CompanionSnapshot, CompanionStyle, GrowthId, PersonaRecord } from '@deepseek-ai/dsh-avenlo-companion/types'
import type { MemoryId, MemoryRecord } from '@deepseek-ai/dsh-avenlo-memory/types'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { CompanionSettings } from '../src/client/CompanionSettings.tsx'
import { MemoryEntry, type MemoryEntryProps } from '../src/client/MemoryEntry.tsx'
import {
  COMPANION_CARD_MAX_BYTES,
  parseCompanionPersonaCard,
  serializeCompanionPersonaCard,
} from '../src/client/companion-card.ts'
import { zh, type MemoryKey } from '../src/client/locales.ts'
import type { CompanionEditDrafts, CompanionHumanActions, MemoryPageView } from '../src/client/types.ts'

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

    const exportedText = await readCapturedBlobText(capturedBlobs[0]!)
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
    expect(screen.getAllByText(zh.homeUnsaved).length).toBe(2)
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
  it('disables the export backup button when there are 0 active memories', () => {
    const view = makeMemoryPageView([])
    render(<MemoryEntry {...makeMemoryEntryProps(view)} />)
    expect(screen.getByRole('button', { name: zh.memoryExportAction })).toHaveProperty('disabled', true)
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

    const button = screen.getByRole('button', { name: zh.memoryExportAction })
    expect(button).toHaveProperty('disabled', false)

    fireEvent.click(button)
    expect(clickSpy).toHaveBeenCalledTimes(1)
    expect(screen.getByRole('status').textContent).toContain(zh.memoryExported)

    const markdown = await readCapturedBlobText(capturedBlobs[0]!)
    expect(markdown).toContain(`## ${zh.memoryBackupDomainProject} (1)`)
    expect(markdown).toContain(`## ${zh.memoryBackupDomainStudy} (1)`)
    expect(markdown).toContain(`## ${zh.memoryBackupDomainPersonal} (1)`)
    expect(markdown).toContain(`**[${zh.pinMemory}]**`)
    expect(markdown).toContain('保持纯领域模块与 UI 解耦')
    expect(markdown).toContain('动态规划先写状态定义与转移方程')
    expect(markdown).toContain('周末一起复盘学习进度')
  })
})
