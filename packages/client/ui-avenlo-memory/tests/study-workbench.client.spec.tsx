// @vitest-environment jsdom
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { Context, Service } from '@deepseek-ai/cordis'
import { LocaleRuntime } from '@deepseek-ai/dsh-client-locale/client'
import { SlotRegistry } from '@deepseek-ai/dsh-client-ui-renderer/client'
import {
  AVENLO_EXPLAIN_REACTION_EVENT,
  AVENLO_OPEN_KNOWLEDGE_EVENT,
  AVENLO_OPEN_MEMORY_EVENT,
  AVENLO_STUDY_PANEL_ID,
  AVENLO_STUDY_PROMPT_EVENT,
  type StudyOpenKnowledgeDetail,
  type StudyOpenMemoryDetail,
  type StudySourceRef,
} from '@deepseek-ai/dsh-client-ui-avenlo-kit/client'
import type {
  MemoryId,
  MemoryRecord,
  StudyWorkbenchItem,
  StudyWorkbenchOverview,
} from '@deepseek-ai/dsh-avenlo-memory/types'
import type { TypertRemoteContribution } from '@deepseek-ai/dsh-typert-protocol'
import { MemoryRecordRow } from '../src/client/MemoryRecordRow.tsx'
import { zh as memoryZh, type MemoryKey } from '../src/client/locales.ts'
import { inject, mountMemoryUi } from '../src/client/mount.ts'
import { parseLifeHeroSnapshot } from '../src/client/mount-companion-remote.ts'
import { registerStudyWorkbenchUi } from '../src/client/study/mount-study.ts'
import {
  en,
  STUDY_PANEL_ID,
  zh,
  type StudyWorkbenchKey,
} from '../src/client/study/study-locales.ts'
import {
  StudyWorkbenchPage,
  type StudyWorkbenchPageInjected,
  type StudyWorkbenchPageProps,
} from '../src/client/study/StudyWorkbenchPage.tsx'

afterEach(() => {
  vi.useRealTimers()
  cleanup()
})

function t(key: StudyWorkbenchKey, params?: Record<string, string | number>): string {
  let text: string = zh[key]
  if (params !== undefined) {
    for (const [k, v] of Object.entries(params)) {
      text = text.replaceAll(`{${k}}`, String(v))
    }
  }
  return text
}

function provideMock(ctx: Context, name: string, value: unknown): void {
  ;(ctx.provide as (key: string, service: unknown) => void)(name, value)
}

function registerRootSlots(ctx: Context): void {
  const register = ctx.slots.register as (options: Record<string, unknown>, component: () => null) => () => void
  register.call(ctx.slots, {
    name: 'root',
    children: {
      'conversation.session.header.utilities': { kind: 'list', scope: 'session' },
      'conversation.composer.dock': { kind: 'list', scope: 'session' },
      main: { kind: 'keyed', scope: 'root' },
      'sidebar.panellist': { kind: 'list', scope: 'root' },
      'tool.call.toolview': { kind: 'keyed', scope: 'session' },
    },
  }, () => null)
}

const SAMPLE_SOURCE_REF: StudySourceRef = {
  libraryId: 'lib-calc',
  path: 'notes/微积分讲义.pdf',
  title: '微积分讲义.pdf',
  page: 12,
  startLine: 45,
  expectedSha256: '0123456789abcdef0123456789abcdef',
}

function makeSampleItem(
  overrides: Partial<StudyWorkbenchItem & { readonly retentionBand: 'critical' | 'fading' | 'consolidating' | 'strong' }> = {},
): StudyWorkbenchItem {
  const nowIso = new Date().toISOString()
  const item = {
    id: 'mem-study-1' as MemoryId,
    topic: '链式求导法则',
    kind: 'misconception' as const,
    mastery: 'weak',
    text: '复合函数求导时漏乘内层导数 g\'(x)',
    retrievability: 0.58,
    urgency: 0.72,
    retentionBand: 'critical' as const,
    stabilityDays: 1.5,
    difficulty: 6.4,
    reps: 2,
    lapses: 1,
    nextReviewAt: new Date(Date.now() - 3_600_000).toISOString(),
    updatedAt: nowIso,
    ...overrides,
  }
  return item
}

function makePopulatedOverview(): StudyWorkbenchOverview {
  const dueItem = makeSampleItem({
    errorTag: '漏乘内层导数',
    sourceRef: SAMPLE_SOURCE_REF,
    retentionBand: 'critical',
  })
  const fadingItem = makeSampleItem({
    id: 'mem-study-2' as MemoryId,
    topic: '二分查找边界',
    kind: 'mistake',
    mastery: 'reviewing',
    text: '左闭右开区间收缩右边界应写 right = mid 而非 mid - 1',
    retrievability: 0.79,
    urgency: 0.14,
    retentionBand: 'fading',
    stabilityDays: 6,
    reps: 4,
    lapses: 1,
    nextReviewAt: new Date(Date.now() + 26 * 3_600_000).toISOString(),
    errorTag: '边界 off-by-one',
  })
  const masteredItem = makeSampleItem({
    id: 'mem-study-3' as MemoryId,
    topic: '贝叶斯定理',
    kind: 'reviewed_concept',
    mastery: 'mastered',
    text: '后验概率正比于先验与似然之积',
    retrievability: 0.96,
    urgency: 0,
    retentionBand: 'strong',
    stabilityDays: 32,
    reps: 6,
    lapses: 0,
    nextReviewAt: new Date(Date.now() + 14 * 24 * 3_600_000).toISOString(),
  })
  return {
    generatedAt: new Date().toISOString(),
    counts: {
      dueNow: 1,
      fadingSoon: 1,
      weakOrMisconception: 2,
      reviewing: 1,
      mastered: 1,
      totalTracked: 3,
    },
    buckets: {
      critical: 1,
      fading: 1,
      consolidating: 0,
      strong: 1,
    },
    dueItems: [dueItem],
    misconceptions: [dueItem, fadingItem],
    topics: [
      { topic: '链式求导法则', total: 1, dueCount: 1, avgRetrievability: 0.58, weakCount: 1, masteredCount: 0 },
      { topic: '二分查找边界', total: 1, dueCount: 0, avgRetrievability: 0.79, weakCount: 1, masteredCount: 0 },
      { topic: '贝叶斯定理', total: 1, dueCount: 0, avgRetrievability: 0.96, weakCount: 0, masteredCount: 1 },
    ],
    allItems: [dueItem, fadingItem, masteredItem],
  }
}

function makeEmptyOverview(): StudyWorkbenchOverview {
  return {
    generatedAt: new Date().toISOString(),
    counts: {
      dueNow: 0,
      fadingSoon: 0,
      weakOrMisconception: 0,
      reviewing: 0,
      mastered: 0,
      totalTracked: 0,
    },
    buckets: { critical: 0, fading: 0, consolidating: 0, strong: 0 },
    dueItems: [],
    misconceptions: [],
    topics: [],
    allItems: [],
  }
}

function makeBasePageProps(overrides: Partial<StudyWorkbenchPageProps> = {}): StudyWorkbenchPageProps {
  return {
    t,
    available: true,
    loadOverview: vi.fn(async () => makePopulatedOverview()),
    recordReview: vi.fn(async () => ({ promotedToMastered: false })),
    enqueueEscapeHatch: vi.fn(async () => ({
      recordId: 'mem-study-1' as MemoryId,
      nextReviewAt: new Date(Date.now() + 24 * 3_600_000).toISOString(),
      retrievability: 0.8,
      created: false,
    })),
    openKnowledgeSource: vi.fn(() => true),
    openGraphFile: vi.fn(async () => true),
    startStudyPrompt: vi.fn(async () => true),
    subscribeChanges: vi.fn(),
    ...overrides,
  } as StudyWorkbenchPageProps
}

describe('registerStudyWorkbenchUi', () => {
  it('registers sidebar.panellist (order 22) and main slot, dispatches exact knowledge source anchors, and cleans up on dispose', async () => {
    const ctx = new Context()
    try {
      provideMock(ctx, 'locale', new LocaleRuntime(ctx))
      await ctx.plugin(SlotRegistry)
      registerRootSlots(ctx)

      const getOwnerStudyOverview = vi.fn(async () => ({ ok: true as const, value: makePopulatedOverview() }))
      const prepareOwner = vi.fn(async () => ({ ok: true as const, value: { id: 'plan-forget-1' } }))
      const commitOwner = vi.fn(async () => ({ ok: true as const, value: { forgotten: ['mem-study-1'] } }))
      const selectPanel = vi.fn()
      const startSession = vi.fn<
        (workspaceId: string | undefined, options: { prompt: string; agentPreset?: string; whenDraftExists?: string }) => void
      >()
      const voiceStart = vi.fn(async () => {})
      const voiceSession = { snapshot: { phase: 'idle' }, start: voiceStart }
      provideMock(ctx, 'remote:avenloMemory', { getOwnerStudyOverview, prepareOwner, commitOwner })
      provideMock(ctx, 'layout', { selectPanel })
      provideMock(ctx, 'uiWorkspace', { startSession })
      provideMock(ctx, 'sessions', {
        list: {
          getSnapshot: () => ({
            byId: { 'study-live-1': { id: 'study-live-1', updatedAt: 100, retainedBy: { mainView: 1 } } },
          }),
        },
      })
      provideMock(ctx, 'avenloVoice', { sessionOf: vi.fn(() => voiceSession) })

      const fiber = ctx.plugin({
        inject: ['slots', 'locale'],
        apply: (inner) => { registerStudyWorkbenchUi(inner) },
      })
      await fiber

      const navEntry = ctx.slots.entriesOfSlot('sidebar.panellist')
        .find(entry => entry.options.id === AVENLO_STUDY_PANEL_ID)
      assert(navEntry !== undefined)
      expect(navEntry.options.order).toBe(22)
      const labelValue = typeof navEntry.options.label === 'function' ? navEntry.options.label() : navEntry.options.label
      expect([zh.navigationLabel, en.navigationLabel]).toContain(labelValue)

      const mainEntry = ctx.slots.entriesOfSlot('main')
        .find(entry => entry.options.key === STUDY_PANEL_ID)
      assert(mainEntry !== undefined && mainEntry.inject !== undefined)

      const rawInjected: unknown = Reflect.apply(mainEntry.inject, undefined, [])
      const isInjected = (value: unknown): value is StudyWorkbenchPageInjected => (
        typeof value === 'object' && value !== null
        && typeof Reflect.get(value, 'loadOverview') === 'function'
        && typeof Reflect.get(value, 'openKnowledgeSource') === 'function'
      )
      assert(isInjected(rawInjected))
      const injected = rawInjected
      expect(injected.available).toBe(true)

      // Unhandled knowledge deep-link returns false instead of unconditional true
      expect(injected.openKnowledgeSource(SAMPLE_SOURCE_REF, '链式求导法则')).toBe(false)

      const capturedDetails: StudyOpenKnowledgeDetail[] = []
      const onOpenKnowledge = (event: Event): void => {
        event.preventDefault()
        capturedDetails.push((event as CustomEvent<StudyOpenKnowledgeDetail>).detail)
      }
      window.addEventListener(AVENLO_OPEN_KNOWLEDGE_EVENT, onOpenKnowledge)
      const wsSourceRef: StudySourceRef = { ...SAMPLE_SOURCE_REF, workspaceId: 'ws-calc-1' }
      try {
        expect(injected.openKnowledgeSource(wsSourceRef, '链式求导法则')).toBe(true)
      } finally {
        window.removeEventListener(AVENLO_OPEN_KNOWLEDGE_EVENT, onOpenKnowledge)
      }

      // forgetCard runs prepareOwner({ kind: 'forget', ids: [id] }) -> commitOwner(plan.id)
      await injected.forgetCard?.('mem-study-1' as MemoryId, new AbortController().signal)
      expect(prepareOwner).toHaveBeenCalledWith({ kind: 'forget', ids: ['mem-study-1'] }, expect.any(AbortSignal))
      expect(commitOwner).toHaveBeenCalledWith('plan-forget-1', expect.any(AbortSignal))

      // triggerVoiceTeachBack starts avenloVoice when available and delivers the Socratic prompt
      expect(await injected.triggerVoiceTeachBack?.('请用费曼法复述链式求导')).toBe(true)
      expect(voiceStart).toHaveBeenCalledTimes(1)
      expect(startSession).toHaveBeenCalledTimes(1)
      expect(startSession.mock.calls[0]?.[1]?.agentPreset).toBe('study-socratic')

      // openGraphFile preserves graphFilePath/nodeId and dispatches avenlo:open-graph-tab
      startSession.mockClear()
      const graphEvents: string[] = []
      const onOpenGraph = (): void => { graphEvents.push('opened') }
      window.addEventListener('avenlo:open-graph-tab', onOpenGraph)
      try {
        expect(await injected.openGraphFile?.('graphs/calculus.graph.json', 'node-chain')).toBe(true)
      } finally {
        window.removeEventListener('avenlo:open-graph-tab', onOpenGraph)
      }
      expect(graphEvents).toEqual(['opened'])
      expect(startSession).toHaveBeenCalledTimes(1)
      const startArgs = startSession.mock.calls[0]
      expect(startArgs?.[0]).toBeUndefined()
      expect(startArgs?.[1]?.agentPreset).toBe('study-scaffold')
      expect(startArgs?.[1]?.whenDraftExists).toBe('replace')
      expect(startArgs?.[1]?.prompt).toContain('graphs/calculus.graph.json')
      expect(startArgs?.[1]?.prompt).toContain('node-chain')
      expect(await injected.openGraphFile?.('\\??\\C:\\Windows\\win.ini')).toBe(false)

      const memoryEvents: StudyOpenMemoryDetail[] = []
      const onOpenMemory = (event: Event): void => {
        memoryEvents.push((event as CustomEvent<StudyOpenMemoryDetail>).detail)
      }
      window.addEventListener(AVENLO_OPEN_MEMORY_EVENT, onOpenMemory)
      try {
        expect(injected.openMemoryBook?.('链式求导法则')).toBe(true)
      } finally {
        window.removeEventListener(AVENLO_OPEN_MEMORY_EVENT, onOpenMemory)
      }
      expect(selectPanel).toHaveBeenCalledWith('avenlo-companion')
      expect(memoryEvents).toEqual([{ open: true, domain: 'study', query: '链式求导法则' }])

      expect(capturedDetails).toHaveLength(1)
      expect(capturedDetails[0]).toMatchObject({
        open: true,
        libraryId: 'lib-calc',
        workspaceId: 'ws-calc-1',
        path: 'notes/微积分讲义.pdf',
        page: 12,
        startLine: 45,
        expectedSha256: '0123456789abcdef0123456789abcdef',
      })

      await fiber.dispose()
      expect(ctx.slots.entriesOfSlot('sidebar.panellist').some(e => e.options.id === AVENLO_STUDY_PANEL_ID)).toBe(false)
      expect(ctx.slots.entriesOfSlot('main').some(e => e.options.key === STUDY_PANEL_ID)).toBe(false)
    } finally {
      await ctx.fiber.dispose()
    }
  })
})

describe('StudyWorkbenchPage', () => {
  it('renders empty state with 3 quick-start prompts and triggers startStudyPrompt on click', async () => {
    const startStudyPrompt = vi.fn(async () => true)
    render(
      <StudyWorkbenchPage
        {...makeBasePageProps({
          loadOverview: vi.fn(async () => makeEmptyOverview()),
          startStudyPrompt,
        })}
      />,
    )

    await waitFor(() => {
      expect(screen.getByText(zh.emptyTitle)).toBeTruthy()
    })
    expect(screen.getByText(zh.emptyCardPdfTitle)).toBeTruthy()
    expect(screen.getByText(zh.emptyCardSandboxTitle)).toBeTruthy()
    expect(screen.getByText(zh.emptyCardMistakeTitle)).toBeTruthy()

    fireEvent.click(screen.getByText(zh.emptyCardSandboxTitle))
    await waitFor(() => {
      expect(startStudyPrompt).toHaveBeenCalledWith({
        prompt: zh.promptQuickSandbox,
        agentPreset: 'study-scaffold',
      })
    })
    fireEvent.click(screen.getByText(zh.emptyCardPdfTitle))
    await waitFor(() => {
      expect(startStudyPrompt).toHaveBeenCalledWith({
        prompt: zh.promptQuickPdfOutline,
        agentPreset: 'study-scaffold',
      })
    })
    fireEvent.click(screen.getByText(zh.emptyCardMistakeTitle))
    await waitFor(() => {
      expect(startStudyPrompt).toHaveBeenCalledWith({
        prompt: zh.promptQuickMistakeReview,
        agentPreset: 'study-socratic',
      })
    })
  })

  it('renders 4 KPIs, 4 retention buckets, omits global mode switch, launches preset-scoped study prompts, runs StudyReviewModal rating, and dispatches exact knowledge & memory links', async () => {
    const startStudyPrompt = vi.fn(async () => true)
    const recordReview = vi.fn(async () => ({ promotedToMastered: true }))
    const openMemoryBook = vi.fn(() => true)
    const dispatchedKnowledge: StudyOpenKnowledgeDetail[] = []
    const openKnowledgeSource = vi.fn((ref: StudySourceRef, fallbackQuery?: string) => {
      const resolvedQuery = fallbackQuery ?? ref.path
      const detail: StudyOpenKnowledgeDetail = {
        open: true,
        ...(resolvedQuery === undefined ? {} : { query: resolvedQuery }),
        ...(ref.libraryId === undefined ? {} : { libraryId: ref.libraryId }),
        ...(ref.path === undefined ? {} : { path: ref.path }),
        ...(ref.title === undefined ? {} : { title: ref.title }),
        ...(ref.page === undefined ? {} : { page: ref.page }),
        ...(ref.startLine === undefined ? {} : { startLine: ref.startLine }),
        ...(ref.expectedSha256 === undefined ? {} : { expectedSha256: ref.expectedSha256 }),
      }
      const event = new CustomEvent(AVENLO_OPEN_KNOWLEDGE_EVENT, { detail, cancelable: true })
      window.dispatchEvent(event)
      return event.defaultPrevented
    })
    const onKnowledge = (event: Event): void => {
      event.preventDefault()
      dispatchedKnowledge.push((event as CustomEvent<StudyOpenKnowledgeDetail>).detail)
    }
    window.addEventListener(AVENLO_OPEN_KNOWLEDGE_EVENT, onKnowledge)

    try {
      render(
        <StudyWorkbenchPage
          {...makeBasePageProps({
            startStudyPrompt,
            recordReview,
            openKnowledgeSource,
            openMemoryBook,
          })}
        />,
      )

      await waitFor(() => {
        expect(screen.getAllByText(zh.kpiDueNow).length).toBeGreaterThanOrEqual(1)
        expect(screen.getByText('链式求导法则')).toBeTruthy()
      })

      // Concise unified Feynman label and half-width parens review button
      const headerFeynmanBtn = document.body.querySelector<HTMLButtonElement>('[data-avenlo-study-voice-feynman]')
      assert(headerFeynmanBtn !== null)
      expect(headerFeynmanBtn.textContent).toBe('费曼复述')
      expect(screen.getByRole('button', { name: t('startTodayReview', { count: 1 }) }).textContent).toBe('开始今日复测 (1)')

      // 4 KPI labels & 4 retention buckets rendered with text labels (WCAG 1.4.1).
      expect(screen.getAllByText(zh.kpiFadingSoon).length).toBeGreaterThanOrEqual(1)
      expect(screen.getByText(zh.kpiMisconceptions)).toBeTruthy()
      expect(screen.getByText(zh.kpiMastered)).toBeTruthy()
      expect(screen.getByText(zh.kpiMisconceptionsSub)).toBeTruthy()
      expect(screen.getByText(zh.kpiMasteredSub)).toBeTruthy()
      expect(screen.getAllByText(t('retentionTotalTracked', { total: 3 }))).toHaveLength(1)
      const kpiValues = document.body.querySelectorAll('[data-avenlo-study-kpis] strong')
      expect(kpiValues[2]?.getAttribute('data-tone')).toBe('neutral')
      expect(screen.getAllByText(zh.bucketCritical).length).toBeGreaterThan(0)
      expect(screen.getAllByText(zh.bucketFading).length).toBeGreaterThan(0)
      expect(screen.getByText(zh.bucketConsolidating)).toBeTruthy()
      expect(screen.getByText(zh.bucketStrong)).toBeTruthy()
      expect(screen.getByRole('img').getAttribute('aria-label')).toContain('1 项 (33%)')

      // Tab and tabpanel are programmatically linked.
      const dueTab = screen.getByRole('tab', { name: /今日待复习/u })
      const panel = screen.getByRole('tabpanel')
      expect(dueTab.getAttribute('aria-controls')).toBe(panel.id)
      expect(panel.getAttribute('aria-labelledby')).toBe(dueTab.id)

      // Global 3-tier pedagogy radiogroup is removed in favor of dedicated learning presets.
      expect(document.body.querySelector('[data-avenlo-study-mode-group]')).toBeNull()
      expect(screen.getByText(zh.dedicatedSessionSubtitle)).toBeTruthy()

      // Variant drill launches study-scaffold; Feynman teach-back & misconception drill launch study-socratic.
      fireEvent.click(headerFeynmanBtn)
      await waitFor(() => {
        expect(startStudyPrompt).toHaveBeenCalledWith({
          prompt: zh.promptVoiceFeynman,
          agentPreset: 'study-socratic',
        })
      })
      const dueList = document.body.querySelector<HTMLElement>('[data-avenlo-study-deck-list="due"]')
      assert(dueList !== null)
      expect(within(dueList).getByText(zh.kindMisconception)).toBeTruthy()
      fireEvent.click(within(dueList).getAllByRole('button', { name: zh.actionVariantPractice })[0]!)
      await waitFor(() => {
        expect(startStudyPrompt).toHaveBeenCalledWith(expect.objectContaining({
          agentPreset: 'study-scaffold',
          conceptId: 'mem-study-1',
          topic: '链式求导法则',
        }))
      })
      fireEvent.click(within(dueList).getAllByRole('button', { name: zh.actionFeynmanTeachBack })[0]!)
      await waitFor(() => {
        expect(startStudyPrompt).toHaveBeenCalledWith(expect.objectContaining({
          agentPreset: 'study-socratic',
          conceptId: 'mem-study-1',
          topic: '链式求导法则',
        }))
      })

      // Memory Book header & per-card links.
      fireEvent.click(screen.getByRole('button', { name: zh.openMemoryBook }))
      expect(openMemoryBook).toHaveBeenCalledWith()
      fireEvent.click(screen.getByRole('button', { name: t('openMemoryBookCardAria', { topic: '链式求导法则' }) }))
      expect(openMemoryBook).toHaveBeenCalledWith('链式求导法则')

      // Clicking clickable source badge dispatches AVENLO_OPEN_KNOWLEDGE_EVENT with exact fields.
      const sourceBtn = screen.getByRole('button', { name: /微积分讲义\.pdf P\.12/u })
      fireEvent.click(sourceBtn)
      expect(dispatchedKnowledge).toHaveLength(1)
      expect(dispatchedKnowledge[0]).toMatchObject({
        libraryId: 'lib-calc',
        path: 'notes/微积分讲义.pdf',
        page: 12,
        startLine: 45,
        expectedSha256: '0123456789abcdef0123456789abcdef',
      })
      await waitFor(() => {
        expect(document.body.querySelector('[data-avenlo-study-toast]')?.textContent).toContain('已定位原文')
      })

      // Open Misconceptions tab, verify grouping by errorTag, unified metadata line, and short falsify action.
      fireEvent.click(screen.getByRole('tab', { name: /错因本/u }))
      expect(screen.getByRole('heading', { name: '漏乘内层导数' })).toBeTruthy()
      expect(screen.getByRole('heading', { name: '边界 off-by-one' })).toBeTruthy()
      const miscRow = document.body.querySelector<HTMLElement>('[data-avenlo-study-misconception-row="mem-study-1"]')
      assert(miscRow !== null)
      expect(within(miscRow).getByText(t('repsMeta', { count: 2 }))).toBeTruthy()
      expect(within(miscRow).getByText(t('lapsesMeta', { count: 1 }))).toBeTruthy()
      expect(zh.actionSandboxFalsify).toBe('变式证伪')
      expect(en.actionSandboxFalsify).toBe('Counter-example')
      fireEvent.click(screen.getAllByRole('button', { name: zh.actionSandboxFalsify })[0]!)
      await waitFor(() => {
        expect(startStudyPrompt).toHaveBeenCalledWith(expect.objectContaining({
          agentPreset: 'study-socratic',
          conceptId: 'mem-study-1',
          topic: '链式求导法则',
        }))
      })

      // Launch StudyReviewModal from primary CTA, reveal answer, and submit Good (3).
      fireEvent.click(screen.getByRole('button', { name: t('startTodayReview', { count: 1 }) }))
      const revealBtn = await screen.findByRole('button', { name: zh.studyReviewRevealBtn })
      fireEvent.click(revealBtn)
      const goodBtn = await screen.findByRole('button', { name: zh.studyReviewRateGood })
      fireEvent.click(goodBtn)

      await waitFor(() => {
        expect(recordReview).toHaveBeenCalledWith('mem-study-1', 3, expect.any(AbortSignal))
      })
      await screen.findByText(zh.studyReviewCompleteTitle)
    } finally {
      window.removeEventListener(AVENLO_OPEN_KNOWLEDGE_EVENT, onKnowledge)
    }
  })

  it('disables the primary CTA and never spawns a session while loading or errored (P0-9)', async () => {
    const startStudyPrompt = vi.fn(async () => true)
    let resolveLoad: ((value: StudyWorkbenchOverview) => void) | undefined
    const pendingLoad = vi.fn(() => new Promise<StudyWorkbenchOverview>((resolveOverview) => {
      resolveLoad = resolveOverview
    }))

    render(
      <StudyWorkbenchPage
        {...makeBasePageProps({
          loadOverview: pendingLoad,
          startStudyPrompt,
        })}
      />,
    )

    const loadingCta = document.body.querySelector<HTMLButtonElement>('[data-avenlo-study-primary-cta]')
    assert(loadingCta !== null)
    expect(loadingCta.disabled).toBe(true)
    fireEvent.click(loadingCta)
    expect(startStudyPrompt).not.toHaveBeenCalled()

    resolveLoad?.(makeEmptyOverview())
    await waitFor(() => {
      expect(screen.getByText(zh.emptyTitle)).toBeTruthy()
    })
    expect(loadingCta.disabled).toBe(false)
    fireEvent.click(loadingCta)
    await waitFor(() => {
      expect(startStudyPrompt).toHaveBeenCalledTimes(1)
    })

    // Initial error keeps primary CTA disabled
    startStudyPrompt.mockClear()
    cleanup()
    render(
      <StudyWorkbenchPage
        {...makeBasePageProps({
          loadOverview: vi.fn(async () => { throw new Error('disk busy') }),
          startStudyPrompt,
        })}
      />,
    )
    await waitFor(() => {
      expect(screen.getByText(zh.errorTitle)).toBeTruthy()
    })
    const errorCta = document.body.querySelector<HTMLButtonElement>('[data-avenlo-study-primary-cta]')
    assert(errorCta !== null)
    expect(errorCta.disabled).toBe(true)
    fireEvent.click(errorCta)
    expect(startStudyPrompt).not.toHaveBeenCalled()

    // Refresh error after initial load also disables primary CTA
    let failRefresh = false
    let notifyChange: (() => void) | undefined
    cleanup()
    render(
      <StudyWorkbenchPage
        {...makeBasePageProps({
          loadOverview: vi.fn(async () => {
            if (failRefresh) throw new Error('refresh failed')
            return makePopulatedOverview()
          }),
          subscribeChanges: (onChanged) => { notifyChange = onChanged },
          startStudyPrompt,
        })}
      />,
    )
    await waitFor(() => {
      expect(screen.getByText('链式求导法则')).toBeTruthy()
    })
    failRefresh = true
    notifyChange?.()
    await waitFor(() => {
      expect(screen.getByText('refresh failed')).toBeTruthy()
    })
    const refreshErrorCta = document.body.querySelector<HTMLButtonElement>('[data-avenlo-study-primary-cta]')
    assert(refreshErrorCta !== null)
    expect(refreshErrorCta.disabled).toBe(true)
    fireEvent.click(refreshErrorCta)
    expect(startStudyPrompt).not.toHaveBeenCalled()
  })

  it('supports inline add-card creation via enqueueEscapeHatch and 2-step card removal via forgetCard', async () => {
    const enqueueEscapeHatch = vi.fn(async () => ({
      recordId: 'mem-new-1' as MemoryId,
      nextReviewAt: new Date(Date.now() + 24 * 3_600_000).toISOString(),
      retrievability: 1,
      created: true,
    }))
    const forgetCard = vi.fn(async () => {})
    const loadOverview = vi.fn(async () => makePopulatedOverview())
    render(<StudyWorkbenchPage {...makeBasePageProps({ loadOverview, enqueueEscapeHatch, forgetCard })} />)

    await waitFor(() => {
      expect(screen.getByText('链式求导法则')).toBeTruthy()
    })

    // Inline add-card drawer
    fireEvent.click(document.body.querySelector<HTMLButtonElement>('[data-avenlo-study-add-card-toggle]')!)
    fireEvent.change(document.body.querySelector<HTMLInputElement>('[data-avenlo-study-add-topic]')!, {
      target: { value: 'Rust 生命周期' },
    })
    fireEvent.change(document.body.querySelector<HTMLTextAreaElement>('[data-avenlo-study-add-detail]')!, {
      target: { value: '引用不能比所有者活得久' },
    })
    fireEvent.click(document.body.querySelector<HTMLButtonElement>('[data-avenlo-study-add-submit]')!)
    await waitFor(() => {
      expect(enqueueEscapeHatch).toHaveBeenCalledWith(
        { topic: 'Rust 生命周期', detail: '引用不能比所有者活得久' },
        expect.any(AbortSignal),
      )
      expect(document.body.querySelector('[data-avenlo-study-toast]')?.textContent).toContain(zh.addCardCreatedToast)
    })
    expect(loadOverview.mock.calls.length).toBeGreaterThanOrEqual(2)

    // 2-step remove confirmation prevents accidental deletion
    fireEvent.click(document.body.querySelector<HTMLButtonElement>('[data-avenlo-study-card-remove]')!)
    expect(forgetCard).not.toHaveBeenCalled()
    fireEvent.click(document.body.querySelector<HTMLButtonElement>('[data-avenlo-study-card-remove-cancel]')!)
    expect(forgetCard).not.toHaveBeenCalled()
    fireEvent.click(document.body.querySelector<HTMLButtonElement>('[data-avenlo-study-card-remove]')!)
    fireEvent.click(document.body.querySelector<HTMLButtonElement>('[data-avenlo-study-card-remove-confirm]')!)
    await waitFor(() => {
      expect(forgetCard).toHaveBeenCalledWith('mem-study-1', expect.any(AbortSignal))
      expect(document.body.querySelector('[data-avenlo-study-toast]')?.textContent).toContain(zh.removeCardToast)
    })
  })

  it('uses neutral tone when mastered count is 0 and shows honest fallback toast when source preview is unhandled', async () => {
    const overview = makePopulatedOverview()
    const zeroMasteredOverview: StudyWorkbenchOverview = {
      ...overview,
      counts: { ...overview.counts, mastered: 0 },
    }
    render(
      <StudyWorkbenchPage
        {...makeBasePageProps({
          loadOverview: vi.fn(async () => zeroMasteredOverview),
          openKnowledgeSource: vi.fn(() => false),
        })}
      />,
    )
    await waitFor(() => {
      expect(screen.getByText('链式求导法则')).toBeTruthy()
    })
    const kpiValues = document.body.querySelectorAll('[data-avenlo-study-kpis] strong')
    expect(kpiValues[3]?.getAttribute('data-tone')).toBe('neutral')

    fireEvent.click(screen.getByRole('button', { name: /微积分讲义\.pdf P\.12/u }))
    await waitFor(() => {
      expect(document.body.querySelector('[data-avenlo-study-toast]')?.textContent).toContain('当前无法直接预览')
    })
  })

  it('shows FSRS rating controls, errorTag, source anchor, and Study Workbench link on misconception/reviewed_concept MemoryRecordRow items', () => {
    const openStudyWorkbench = vi.fn(() => true)
    const recordStudyReview = vi.fn(async () => ({ promotedToMastered: false }))
    const memT = (key: string, params?: Record<string, unknown>): string => {
      let text: string = key in memoryZh ? memoryZh[key as MemoryKey] : key
      if (params !== undefined) {
        for (const [k, v] of Object.entries(params)) text = text.replaceAll(`{${k}}`, String(v))
      }
      return text
    }
    const record: MemoryRecord = {
      id: 'mem-misc-1' as MemoryId,
      factId: 'mem-misc-1' as MemoryId,
      category: 'user_fact',
      domain: 'study',
      kind: 'misconception',
      topic: 'Softmax 数值稳定',
      mastery: 'weak',
      errorTag: '指数溢出',
      sourceRef: SAMPLE_SOURCE_REF,
      text: '直接计算 exp(z) 容易上溢',
      scope: { kind: 'global' },
      status: 'active',
      approvedBy: 'owner',
      createdAt: new Date().toISOString(),
      lastUsedAt: new Date().toISOString(),
      useCount: 1,
      source: { kind: 'owner-ui', operationId: 'test', detail: 'test', nature: 'reported' },
    }
    render(
      <ul>
        <MemoryRecordRow
          record={record}
          ready
          draft={undefined}
          t={memT}
          correct={vi.fn(async () => ({}))}
          forget={vi.fn(async () => ({}))}
          changeScope={vi.fn(async () => ({}))}
          perform={vi.fn(async () => undefined)}
          recordStudyReview={recordStudyReview}
          openStudyWorkbench={openStudyWorkbench}
        />
      </ul>,
    )
    // Default collapsed row keeps the 4-button self-rating wall and workbench link out of the main list;
    // expanding the details drawer reveals both controls cleanly.
    expect(screen.queryByRole('group', { name: memoryZh.studyReviewLabel })).toBeNull()
    expect(document.body.querySelector('[data-avenlo-record-open-study]')?.closest('[aria-hidden="true"]')).not.toBeNull()
    fireEvent.click(screen.getByRole('button', { name: memoryZh.memoryDetails }))
    expect(screen.getByRole('group', { name: memoryZh.studyReviewLabel })).toBeTruthy()
    expect(document.body.querySelector('[data-avenlo-record-open-study]')?.closest('[aria-hidden="true"]')).toBeNull()
    expect(document.body.querySelector('[data-avenlo-record-error-tag]')?.textContent).toContain('指数溢出')
    expect(document.body.querySelector('[data-avenlo-study-source]')?.textContent).toContain('微积分讲义.pdf P.12')
    fireEvent.click(document.body.querySelector<HTMLButtonElement>('[data-avenlo-record-open-study]')!)
    expect(openStudyWorkbench).toHaveBeenCalledTimes(1)
  })

  it('keeps StudyWorkbench.module.css free of oklch, backdrop-filter, transition:all, and keeps zh/en key parity', () => {
    expect(Object.keys(en).sort()).toEqual(Object.keys(zh).sort())
    const cssText = readFileSync(
      resolve(process.cwd(), 'packages/client/ui-avenlo-memory/src/client/study/StudyWorkbench.module.css'),
      'utf8',
    )
    expect(cssText).not.toContain('in oklch')
    expect(cssText).not.toContain('backdrop-filter')
    expect(cssText).not.toContain('transition: all')
    expect(cssText).not.toContain('11.5px')
    expect(cssText).toContain('color-mix(in srgb,')
    expect(cssText).toContain('env(safe-area-inset-bottom')
    expect(cssText).toContain('min-height: 40px')
    expect(cssText).toContain('@media (forced-colors: active)')
    expect(cssText).toContain('@media (prefers-reduced-motion: reduce)')
    expect(cssText).toContain('tabular-nums')
    expect(cssText).toContain('var(--dsw-z-toast, 1200)')
    expect(cssText).toContain('.searchInput[data-has-value=\'true\']')
    // Default retention colors must not contain stripes outside @media (forced-colors: active)
    const defaultCss = cssText.split('@media (forced-colors: active)')[0] ?? ''
    expect(defaultCss).not.toContain('repeating-linear-gradient')
    const forcedColorsCss = cssText.split('@media (forced-colors: active)')[1] ?? ''
    expect(forcedColorsCss).toContain('repeating-linear-gradient')
    expect(forcedColorsCss).not.toContain('.retentionSwatch[data-band=')
    expect(cssText).toContain('grid-template-columns: repeat(2, minmax(0, 1fr))')
    expect(cssText).toContain('scrollbar-width: none')
  })
})

describe('mount.ts study reaction & prompt bridges + hero snapshot parsing', () => {
  async function createMountFixture(withAnchoredCompanion = true) {
    const ctx = new Context()
    const recordLearningSignal = vi.fn(async () => ({ ok: true as const, value: { recorded: true } }))
    const recordLearningSignalWithAnchor = vi.fn(async () => ({ ok: true as const, value: { recorded: true } }))
    const recordExplainReaction = vi.fn(async () => ({ ok: true as const, value: { updatedRecordId: 'mem-1', queuedCue: false } }))

    class MockRemote extends Service {
      constructor() { super(ctx, 'remote') }
      async $mount() { return async () => {} }
    }
    new MockRemote()

    provideMock(ctx, 'remote:avenloMemory', {
      review: vi.fn(),
      overview: vi.fn(),
      ownerOverview: vi.fn(),
      prepareOwner: vi.fn(),
      commitOwner: vi.fn(),
      cancelOwner: vi.fn(),
      requestReview: vi.fn(),
      recordExplainReaction,
    })
    provideMock(
      ctx,
      'remote:avenloCompanion',
      withAnchoredCompanion
        ? { persona: vi.fn(), recordLearningSignal, recordLearningSignalWithAnchor }
        : { persona: vi.fn(), recordLearningSignal },
    )
    provideMock(ctx, 'locale', new LocaleRuntime(ctx))
    class MockResources extends Service {
      constructor() { super(ctx, 'resources') }
      register = vi.fn(() => vi.fn())
    }
    new MockResources()
    const selectPanel = vi.fn()
    const openSession = vi.fn()
    const startSession = vi.fn()
    const requestDraftInitialization = vi.fn(() => 'applied')
    const focus = vi.fn()
    const binding = { ctx: { id: 'sess-ctx' } }
    provideMock(ctx, 'layout', { selectPanel })
    provideMock(ctx, 'uiWorkspace', { openSession, startSession })
    provideMock(ctx, 'conversation', {
      input: { requestDraftInitialization, for: () => ({ focus }) },
    })
    provideMock(ctx, 'sessions', {
      list: {
        getSnapshot: () => ({
          byId: {
            'study-root-1': { id: 'study-root-1', updatedAt: 100, retainedBy: { mainView: 1 } },
          },
        }),
        subscribe: () => () => {},
      },
      using: vi.fn(async (_id: string, _opts: unknown, fn: (ref: { binding: typeof binding }) => unknown) => fn({ binding })),
    })
    await ctx.plugin(SlotRegistry)
    registerRootSlots(ctx)

    const contributions: TypertRemoteContribution[] = [
      { package: '@deepseek-ai/dsh-avenlo-memory', descriptors: [] },
      { package: '@deepseek-ai/dsh-avenlo-companion', descriptors: [] },
    ]
    return {
      ctx,
      contributions,
      recordLearningSignal,
      recordLearningSignalWithAnchor,
      recordExplainReaction,
      selectPanel,
      openSession,
      startSession,
      requestDraftInitialization,
    }
  }

  it('forwards anchored avenlo-explain:reaction to recordLearningSignalWithAnchor and structured payload to recordExplainReaction', async () => {
    const f = await createMountFixture(true)
    try {
      const fiber = f.ctx.plugin({ inject: [...inject], apply: ctx => mountMemoryUi(ctx, f.contributions) })
      await fiber

      window.dispatchEvent(new CustomEvent(AVENLO_EXPLAIN_REACTION_EVENT, {
        detail: {
          sessionId: 'study-root-1',
          callId: 'call-study-1',
          kind: 'explored',
          topic: '贝叶斯更新',
          title: '贝叶斯直觉实验台',
          detail: '混淆了先验与似然',
          conceptId: 'mem-study-1',
          outcome: 'wrong',
          errorTag: '先验与似然倒置',
          escapeHatch: true,
          graphFilePath: 'study/probability.graph.json',
          sourceRef: SAMPLE_SOURCE_REF,
        },
      }))

      expect(f.recordLearningSignalWithAnchor).toHaveBeenCalledTimes(1)
      expect(f.recordLearningSignalWithAnchor).toHaveBeenCalledWith(
        'study-root-1',
        'explored',
        '贝叶斯更新',
        '贝叶斯直觉实验台',
        '混淆了先验与似然',
        {
          graphFilePath: 'study/probability.graph.json',
          sourceRef: SAMPLE_SOURCE_REF,
        },
        expect.any(AbortSignal),
      )
      expect(f.recordLearningSignal).not.toHaveBeenCalled()

      expect(f.recordExplainReaction).toHaveBeenCalledTimes(1)
      expect(f.recordExplainReaction).toHaveBeenCalledWith(
        'study-root-1',
        {
          kind: 'explored',
          topic: '贝叶斯更新',
          title: '贝叶斯直觉实验台',
          detail: '混淆了先验与似然',
          conceptId: 'mem-study-1',
          outcome: 'wrong',
          errorTag: '先验与似然倒置',
          escapeHatch: true,
          graphFilePath: 'study/probability.graph.json',
          sourceRef: SAMPLE_SOURCE_REF,
        },
        expect.any(AbortSignal),
      )

      // AVENLO_STUDY_PROMPT_EVENT without agentPreset prefills the active root session composer and returns to Conversation.
      window.dispatchEvent(new CustomEvent(AVENLO_STUDY_PROMPT_EVENT, {
        detail: { prompt: '帮我出一道链式求导变式题' },
      }))
      await waitFor(() => {
        expect(f.requestDraftInitialization).toHaveBeenCalledWith(
          expect.objectContaining({ ctx: { id: 'sess-ctx' } }),
          { prompt: '帮我出一道链式求导变式题', whenDraftExists: 'append' },
        )
        expect(f.openSession).toHaveBeenCalledWith('study-root-1')
        expect(f.selectPanel).toHaveBeenCalledWith(null)
      })

      // AVENLO_STUDY_PROMPT_EVENT with agentPreset opens a FRESH dedicated session via startSession
      // using whenDraftExists: 'replace' and letting UiWorkspaceService reveal the new session without
      // an eager pre-switch flash to the old session.
      f.requestDraftInitialization.mockClear()
      f.selectPanel.mockClear()
      window.dispatchEvent(new CustomEvent(AVENLO_STUDY_PROMPT_EVENT, {
        detail: { prompt: '用苏格拉底模式追问二分查找不变量', agentPreset: 'study-socratic' },
      }))
      await waitFor(() => {
        expect(f.startSession).toHaveBeenCalledWith(undefined, {
          prompt: '用苏格拉底模式追问二分查找不变量',
          agentPreset: 'study-socratic',
          whenDraftExists: 'replace',
        })
      })
      expect(f.selectPanel).not.toHaveBeenCalled()
      expect(f.requestDraftInitialization).not.toHaveBeenCalled()

      await fiber.dispose()
    } finally {
      await f.ctx.fiber.dispose()
    }
  })

  it('falls back to recordLearningSignal on older hosts lacking recordLearningSignalWithAnchor', async () => {
    const f = await createMountFixture(false)
    try {
      const fiber = f.ctx.plugin({ inject: [...inject], apply: ctx => mountMemoryUi(ctx, f.contributions) })
      await fiber

      window.dispatchEvent(new CustomEvent(AVENLO_EXPLAIN_REACTION_EVENT, {
        detail: {
          sessionId: 'study-root-1',
          callId: 'call-legacy-1',
          kind: 'confused',
          topic: '动态规划状态转移',
          sourceRef: SAMPLE_SOURCE_REF,
        },
      }))

      expect(f.recordLearningSignal).toHaveBeenCalledTimes(1)
      expect(f.recordExplainReaction).toHaveBeenCalledTimes(1)
      await fiber.dispose()
    } finally {
      await f.ctx.fiber.dispose()
    }
  })

  it('parses optional studyMode and sanitized sourceRef inside parseLifeHeroSnapshot', () => {
    const snapshot = parseLifeHeroSnapshot({
      name: '小满',
      silent: false,
      moodLabel: '平静',
      studyMode: 'strict-socratic',
      recentLearningHighlights: [
        {
          topic: '链式求导法则',
          kind: 'confused',
          at: 1700000000000,
          sourceRef: {
            libraryId: 'lib-calc',
            path: 'notes/微积分讲义.pdf',
            page: 12,
            expectedSha256: '0123456789abcdef0123456789abcdef',
          },
        },
      ],
    })
    expect(snapshot.studyMode).toBe('strict-socratic')
    expect(snapshot.recentLearningHighlights?.[0]?.sourceRef).toEqual({
      libraryId: 'lib-calc',
      path: 'notes/微积分讲义.pdf',
      page: 12,
      expectedSha256: '0123456789abcdef0123456789abcdef',
    })
  })
})
