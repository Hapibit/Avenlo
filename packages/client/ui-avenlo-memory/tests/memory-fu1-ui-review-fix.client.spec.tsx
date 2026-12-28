// @vitest-environment jsdom
/** FU-1 regression suite: tablist/H1/aria-keyshortcuts, manual expiry input, compact record paths, and importBackupItem wiring. */
import { Context } from '@deepseek-ai/cordis'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { MemoryId, MemoryOwnerCommand, MemoryOwnerPlan, MemoryRecord } from '@deepseek-ai/dsh-avenlo-memory/types'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { WorkspaceId } from '@deepseek-ai/dsh-workspace/types'
import { CompanionPage, type CompanionPageProps } from '../src/client/CompanionPage.tsx'
import { unusedGlobalStandardProps } from './test-global-props.client.ts'
import { MemoryEntry, type MemoryEntryProps } from '../src/client/MemoryEntry.tsx'
import { formatCompactMemorySource, MemoryRecordRow } from '../src/client/MemoryRecordRow.tsx'
import { exportMemoriesToJson } from '../src/client/memory-export.ts'
import { inject, mountMemoryUi } from '../src/client/mount.ts'
import { zh, type MemoryKey } from '../src/client/locales.ts'
import type { MemoryEntryInjected, MemoryOwnerInjected, MemoryPageView } from '../src/client/types.ts'

afterEach(() => {
  cleanup()
  window.sessionStorage.clear()
  vi.restoreAllMocks()
})

function tZh(key: MemoryKey, params?: Readonly<Record<string, string | number>>): string {
  let text: string = zh[key]
  if (params !== undefined) {
    for (const [k, v] of Object.entries(params)) {
      text = text.replaceAll(`{${k}}`, String(v))
    }
  }
  return text
}

function makeRecord(overrides: Partial<MemoryRecord> = {}): MemoryRecord {
  const id = (overrides.id ?? 'rec-fu1') as MemoryId
  return {
    id,
    factId: id,
    category: 'user_fact',
    text: '偏好 pnpm monorepo',
    scope: { kind: 'global' },
    status: 'active',
    source: { kind: 'owner-ui', operationId: 'op-1', detail: '手动编辑', nature: 'reported' },
    createdAt: '2026-12-01T00:00:00.000Z',
    lastUsedAt: '2026-12-02T00:00:00.000Z',
    useCount: 1,
    approvedBy: 'owner-ui',
    ...overrides,
  }
}

function makeView(records: MemoryRecord[] = [makeRecord()]): MemoryPageView {
  return {
    pending: [],
    approved: records,
    preferences: [],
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
    persona: {
      name: '小鱼',
      description: '一起完成工作',
      silent: false,
      growthEnabled: true,
      growth: [],
      style: {
        length: 'normal',
        sass: 0,
        playfulness: 15,
        proactivity: 50,
        cute: 0,
        action: 0,
        swearLevel: 'off',
        swearWords: [],
        filler: false,
        selfMock: false,
        custom: '',
      },
    },
    current: {
      persona: {
        name: '小鱼',
        description: '',
        style: {
          length: 'normal',
          sass: 0,
          playfulness: 15,
          proactivity: 50,
          cute: 0,
          action: 0,
          swearLevel: 'off',
          swearWords: [],
          filler: false,
          selfMock: false,
          custom: '',
        },
      },
      growthEnabled: true,
      growth: [],
      growthPolicy: '',
      silent: false,
      proactivity: 50,
      mood: {
        label: '轻松',
        current: { energy: 0.7, warmth: 0.3, calm: 0.5 },
        reason: '进展顺利',
        updatedAt: 0,
        lastSource: null,
        simulated: true,
      },
    },
  }
}

function makeOwnerProps(
  view: MemoryPageView,
  overrides: Partial<CompanionPageProps> = {},
): { props: CompanionPageProps; prepare: ReturnType<typeof vi.fn>; commit: ReturnType<typeof vi.fn> } {
  const prepare = vi.fn(async (command: MemoryOwnerCommand): Promise<MemoryOwnerPlan> => ({
    id: 'plan-fu1',
    requiresConfirmation: false,
    summary: command.kind,
    command,
    before: [],
    after: [],
  }))
  const commit = vi.fn(async () => ({ write: { state: 'active' as const } }))
  const props: CompanionPageProps = {
    ...unusedGlobalStandardProps(),
    t: tZh as never,
    useResource: (() => ({ status: 'live', value: view, failure: undefined })) as CompanionPageProps['useResource'],
    useSessions: select => select({
      ids: [],
      phase: 'ready',
      projectionsBySession: {},
      byId: {},
    }),
    useWorkspaces: select => select({
      items: [],
      archivedSessionIds: [],
      pinnedSessionIds: [],
      state: 'idle',
      phase: 'ready',
      error: null,
    }),
    prepareMemory: prepare,
    commitMemory: commit,
    cancelMemory: vi.fn(async () => {}),
  }
  for (const [key, value] of Object.entries(overrides)) {
    if (value !== undefined) Reflect.set(props, key, value)
  }
  return { props, prepare, commit }
}

function makeSessionEntryProps(
  view: MemoryPageView,
  overrides: Partial<MemoryEntryProps> = {},
): MemoryEntryProps {
  return {
    t: tZh as never,
    sessionId: 'sess-fu1' as SessionId,
    useResource: (() => ({ status: 'live', value: view, failure: undefined })) as MemoryEntryProps['useResource'],
    review: vi.fn(async () => ({})),
    remember: vi.fn(async () => ({ state: 'active' as const })),
    correct: vi.fn(async () => ({ state: 'active' as const })),
    forget: vi.fn(async () => ({})),
    changeScope: vi.fn(async () => ({})),
    undo: vi.fn(async () => ({})),
    setCautious: vi.fn(async () => ({})),
    ...overrides,
  }
}

describe('FU-1 Task 1: tablist aria-label, stable Owner H1, and / aria-keyshortcuts', () => {
  it('uses 搭子 for Owner tablist and keeps Owner H1 fixed to 搭子 across tabs while syncing search aria-keyshortcuts to /', () => {
    const { props } = makeOwnerProps(makeView())
    render(<CompanionPage {...props} />)

    expect(screen.getByRole('heading', { level: 1, name: zh.companionNavigation })).toBeTruthy()
    expect(screen.getByRole('tablist', { name: zh.companionNavigation })).toBeTruthy()
    expect(screen.queryByRole('tablist', { name: zh.title })).toBeNull()

    fireEvent.click(screen.getByRole('tab', { name: zh.currentTab }))
    expect(screen.getByRole('heading', { level: 1, name: zh.companionNavigation })).toBeTruthy()
    const search = screen.getByRole('searchbox', { name: zh.searchMemory })
    expect(search.getAttribute('aria-keyshortcuts')).toBe('/')
  })

  it('keeps 记忆簿 for Session page and popover tablist while omitting aria-keyshortcuts in popover', () => {
    const view = makeView()
    const pageRender = render(<MemoryEntry {...makeSessionEntryProps(view)} presentation="page" />)
    expect(screen.getByRole('tablist', { name: zh.title })).toBeTruthy()
    fireEvent.click(screen.getByRole('tab', { name: zh.currentTab }))
    expect(screen.getByRole('searchbox', { name: zh.searchMemory }).getAttribute('aria-keyshortcuts')).toBe('/')
    pageRender.unmount()

    render(<MemoryEntry {...makeSessionEntryProps(view)} presentation="popover" />)
    fireEvent.click(screen.getByRole('button', { name: zh.trigger }))
    expect(screen.getByRole('tablist', { name: zh.title })).toBeTruthy()
    expect(screen.getByRole('searchbox', { name: zh.searchMemory }).getAttribute('aria-keyshortcuts')).toBeNull()
  })
})

describe('FU-1 Task 2: manual new-memory form optional expiry date input', () => {
  it('normalizes YYYY-MM-DD expiry input to end-of-day ISO and passes it to remember/prepareMemory', async () => {
    const { props, prepare } = makeOwnerProps(makeView())
    render(<CompanionPage {...props} />)

    fireEvent.click(screen.getByRole('tab', { name: zh.currentTab }))
    fireEvent.click(within(screen.getByRole('region', { name: zh.approved })).getByRole('button', { name: zh.manual }))

    const textBox = screen.getByRole('textbox', { name: `${zh.manual} · ${zh.memoryText}` })
    const expiryBox = screen.getByRole('textbox', { name: `${zh.manual} · ${zh.expiry}` })
    expect(expiryBox.getAttribute('placeholder')).toBe(zh.expiryPlaceholder)

    fireEvent.change(textBox, { target: { value: '下周发布前冻结依赖版本' } })
    fireEvent.change(expiryBox, { target: { value: '2026-12-31' } })

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: zh.save }))
    })

    const expectedIso = new Date(2026, 11, 31, 23, 59, 59, 999).toISOString()
    expect(prepare).toHaveBeenCalledWith(
      {
        kind: 'remember',
        text: '下周发布前冻结依赖版本',
        category: 'user_fact',
        scope: { kind: 'global' },
        expiresAt: expectedIso,
      },
      expect.any(AbortSignal),
    )

    // Reopening manual form starts with empty expiry input
    fireEvent.click(within(screen.getByRole('region', { name: zh.approved })).getByRole('button', { name: zh.manual }))
    expect(screen.getByRole('textbox', { name: `${zh.manual} · ${zh.expiry}` })).toHaveProperty('value', '')
  })
})

describe('FU-1 Task 3: MemoryRecordRow long path & source prefix folding with full title', () => {
  it('folds standalone and embedded long paths while keeping full title and short labels intact', () => {
    expect(formatCompactMemorySource('C:\\Users\\demo\\.dsh\\avenlo\\memory\\cards\\note.md')).toBe('…/cards/note.md')
    expect(formatCompactMemorySource('/Users/alice/projects/avenlo/dsh/README.md')).toBe('…/dsh/README.md')
    expect(formatCompactMemorySource('导入自 C:\\Users\\demo\\.dsh\\avenlo\\backup.json')).toBe('导入自 …/avenlo/backup.json')
    expect(formatCompactMemorySource('原用户表述')).toBe('原用户表述')
    expect(formatCompactMemorySource('https://example.com/a/b/c')).toBe('https://example.com/a/b/c')

    const fullSourcePath = 'C:\\Users\\demo\\.dsh\\avenlo\\memory\\imports\\notes.md'
    const fullCardRef = 'C:\\Users\\demo\\.dsh\\avenlo\\memory\\cards\\project\\arch-decision.md'
    const record = makeRecord({
      source: { kind: 'owner-ui', operationId: 'op-2', detail: fullSourcePath, nature: 'reported' },
      bodyRef: fullCardRef,
    })

    render(
      <ul>
        <MemoryRecordRow
          record={record}
          ready={true}
          draft={undefined}
          t={tZh as never}
          correct={vi.fn(async () => ({}))}
          forget={vi.fn(async () => ({}))}
          changeScope={vi.fn(async () => ({}))}
          perform={vi.fn(async () => ({}))}
        />
      </ul>,
    )

    fireEvent.click(screen.getByRole('button', { name: zh.memoryDetails }))
    const sourceNode = screen.getByTitle(fullSourcePath)
    expect(sourceNode.textContent).toBe('来源：…/imports/notes.md')
    expect(sourceNode.getAttribute('data-full-path')).toBe(fullSourcePath)

    const cardNode = screen.getByTitle(fullCardRef)
    expect(cardNode.textContent).toBe('关联卡片：arch-decision')
    expect(cardNode.getAttribute('data-full-path')).toBe(fullCardRef)
  })
})

describe('FU-1 Task 4: importBackupItem end-to-end wiring to Host importOwnerMemory / importMemory', () => {
  it('round-trips domain, kind, topic, tags, pinned, and expiresAt through CompanionPage -> MemoryEntry -> importOwnerMemory', async () => {
    const expiresAt = '2026-12-31T15:59:59.999Z'
    const exportedRecord = makeRecord({
      id: 'rec-export' as MemoryId,
      factId: 'rec-export' as MemoryId,
      text: '矩阵特征值分解前先校验对称性',
      domain: 'study',
      kind: 'weak_concept',
      topic: '线性代数',
      tags: ['math', 'eigen'],
      scope: { kind: 'workspace', workspaceId: 'ws-1' as WorkspaceId },
      expiresAt,
    })
    const backupJson = exportMemoriesToJson([exportedRecord], {
      preferences: [{ factId: exportedRecord.factId, pinned: true, importance: 80, updatedAt: '2026-12-05T00:00:00.000Z' }],
      exportedAt: '2026-12-10T00:00:00.000Z',
    })

    const rootSessionId = 'sess-root' as SessionId
    const importOwnerMemory = vi.fn(async () => ({ state: 'active' as const }))
    const { props, prepare } = makeOwnerProps(makeView([]), {
      importOwnerMemory,
      useSessions: select => select({
        ids: [rootSessionId],
        phase: 'ready',
        projectionsBySession: {},
        byId: {
          [rootSessionId]: {
            id: rootSessionId,
            displayTitle: 'Root session',
            updatedAt: 10,
            running: false,
            blank: false,
            retainedBy: { mainView: 1 },
          },
        },
      }),
      useWorkspaces: select => select({
        items: [{
          workspaceId: 'ws-active' as WorkspaceId,
          defaultEnvironmentId: 'env-1' as never,
          title: 'Avenlo',
          path: 'D:\\project\\Avenlo',
          sessionIds: [rootSessionId],
          createdAt: '2026-12-01',
          updatedAt: '2026-12-01',
        }],
        archivedSessionIds: [],
        pinnedSessionIds: [],
        state: 'idle',
        phase: 'ready',
        error: null,
      }),
    })

    render(<CompanionPage {...props} />)
    fireEvent.click(screen.getByRole('tab', { name: zh.currentTab }))

    const fileInput = screen.getByLabelText(zh.memoryImportInputAria) as HTMLInputElement
    await act(async () => {
      fireEvent.change(fileInput, {
        target: { files: [new File([backupJson], 'roundtrip.json', { type: 'application/json' })] },
      })
    })

    const dialog = await screen.findByRole('dialog', { name: zh.memoryImportModalTitle })
    await act(async () => {
      fireEvent.click(within(dialog).getByRole('button', { name: tZh('memoryImportConfirmAction', { count: 1 }) }))
    })

    await waitFor(() => {
      expect(importOwnerMemory).toHaveBeenCalledTimes(1)
    })
    expect(prepare).not.toHaveBeenCalled()
    expect(importOwnerMemory).toHaveBeenCalledWith(
      {
        text: '矩阵特征值分解前先校验对称性',
        category: 'user_fact',
        scope: { kind: 'workspace', workspaceId: 'ws-active' },
        domain: 'study',
        kind: 'weak_concept',
        topic: '线性代数',
        tags: ['math', 'eigen'],
        pinned: true,
        expiresAt,
      },
      expect.any(AbortSignal),
    )
  })

  it('wires mountMemoryUi owner importOwnerMemory and session importBackupItem to Host Remote RPCs', async () => {
    const ctx = new Context()
    const importMemory = vi.fn(async () => ({ ok: true as const, value: { state: 'active' as const } }))
    const importOwnerMemory = vi.fn(async () => ({ ok: true as const, value: { state: 'draft' as const } }))
    const avenloMemory = {
      watchChanges: vi.fn(async function* () {}),
      importMemory,
      importOwnerMemory,
      remember: vi.fn(),
      prepareOwner: vi.fn(),
      commitOwner: vi.fn(),
      cancelOwner: vi.fn(),
    }
    type SlotRecord = {
      component: unknown
      inject?: ((...args: unknown[]) => unknown) | undefined
      options: Record<string, unknown>
    }
    const slots = new Map<string, SlotRecord[]>()
    ctx.provide('remote', { $mount: vi.fn(async () => () => {}), avenloMemory } as never)
    ctx.provide('remote:avenloMemory', avenloMemory as never)
    ctx.provide('locale', { register: vi.fn(() => () => {}), bind: vi.fn(() => (k: string) => k) } as never)
    ctx.provide('resources', { register: vi.fn(() => () => {}) } as never)
    ctx.provide('sessions', {} as never)
    ctx.provide('slots', {
      inject: (_name: string, fn: () => () => void) => fn(),
      register: (options: Record<string, unknown>, component: unknown) => {
        const name = String(options.name)
        const list = slots.get(name) ?? []
        list.push({ component, inject: options.inject as ((...args: unknown[]) => unknown) | undefined, options })
        slots.set(name, list)
        return () => {}
      },
    } as never)

    try {
      const fiber = ctx.plugin({
        inject: [...inject],
        apply: inner => mountMemoryUi(inner, [{ package: '@deepseek-ai/dsh-avenlo-memory', descriptors: [] }]),
      })
      await fiber

      const ownerEntry = slots.get('main')?.find(e => e.options.key === 'avenlo-companion')
      const ownerInjected = ownerEntry?.inject?.() as MemoryOwnerInjected
      const signal = new AbortController().signal

      const ownerRes = await ownerInjected.importOwnerMemory?.({
        text: '测试 Owner 元数据导入',
        category: 'user_fact',
        scope: { kind: 'global' },
        domain: 'project',
        kind: 'convention',
        topic: '工程规范',
        tags: ['ts'],
        pinned: true,
        expiresAt: '2026-12-31T15:59:59.999Z',
      }, signal)
      expect(ownerRes).toEqual({ state: 'draft' })
      expect(importOwnerMemory).toHaveBeenCalledWith(
        expect.objectContaining({
          text: '测试 Owner 元数据导入',
          domain: 'project',
          kind: 'convention',
          topic: '工程规范',
          tags: ['ts'],
          pinned: true,
          expiresAt: '2026-12-31T15:59:59.999Z',
        }),
        signal,
      )

      const sessionEntry = slots.get('conversation.session.header.utilities')?.find(e => e.component === MemoryEntry)
      const sessionInjected = sessionEntry?.inject?.('sess-wire') as MemoryEntryInjected
      const sessionRes = await sessionInjected.importBackupItem?.({
        body: '测试 Session 元数据导入',
        category: 'shared_experience',
        domain: 'study',
        kind: 'mistake',
        topic: '微积分',
        tags: ['calc'],
        scopeKind: 'session',
        pinned: true,
        expiresAt: '2026-12-31T15:59:59.999Z',
      }, 'session', signal)
      expect(sessionRes).toEqual({ state: 'active' })
      expect(importMemory).toHaveBeenCalledWith(
        'sess-wire',
        {
          text: '测试 Session 元数据导入',
          category: 'shared_experience',
          scopeKind: 'session',
          domain: 'study',
          kind: 'mistake',
          topic: '微积分',
          tags: ['calc'],
          pinned: true,
          expiresAt: '2026-12-31T15:59:59.999Z',
        },
        signal,
      )

      await fiber.dispose()
    } finally {
      await ctx.fiber.dispose()
    }
  })
})
