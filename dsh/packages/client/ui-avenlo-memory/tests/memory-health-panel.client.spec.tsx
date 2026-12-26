// @vitest-environment jsdom
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { act, cleanup, fireEvent, isInaccessible, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context, Service } from '@deepseek-ai/cordis'
import { LocaleRuntime } from '@deepseek-ai/dsh-client-locale/client'
import { SlotRegistry } from '@deepseek-ai/dsh-client-ui-renderer/client'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { TypertRemoteContribution } from '@deepseek-ai/dsh-typert-protocol'
import type {
  MemoryDraft,
  MemoryDreamHygieneResult,
  MemoryHealthReport,
  MemoryId,
  MemoryRecord,
} from '@deepseek-ai/dsh-avenlo-memory/types'
import { MemoryHealthPanel } from '../src/client/MemoryHealthPanel.tsx'
import { MemoryEntry, pendingDraftReasonKey, type MemoryEntryProps } from '../src/client/MemoryEntry.tsx'
import { inject as mountInject, mountMemoryUi } from '../src/client/mount.ts'
import { en, NS, zh } from '../src/client/locales.ts'
import type { MemoryOwnerInjected, MemoryPageView } from '../src/client/types.ts'

const messages: Readonly<Record<string, string>> = zh
const t: TranslateNS<typeof NS> = (key, params) => {
  let out: string = messages[key] ?? key
  if (params !== undefined) {
    for (const [k, v] of Object.entries(params)) out = out.replaceAll(`{${k}}`, String(v))
  }
  return out
}

afterEach(() => {
  cleanup()
  window.sessionStorage.clear()
  vi.restoreAllMocks()
})

function makeHealthyReport(): MemoryHealthReport {
  return {
    generatedAt: '2026-12-07T08:00:00Z',
    score: 94,
    grade: 'healthy',
    summary: {
      activeCount: 12,
      coreCoveredCount: 10,
      indexedOverflowCount: 2,
      topicBucketCount: 2,
      duplicateClusterCount: 0,
      contradictionCount: 0,
      attentionCount: 0,
      rotCandidateCount: 0,
    },
    duplicates: [],
    contradictions: [],
    needsAttention: [],
    rotCandidates: [],
    topicBuckets: [
      { bucket: 'project/auth', domain: 'project', count: 5, coreCount: 4, hint: 'oauth, jwt' },
      { bucket: 'daily/general', domain: 'daily', count: 3, coreCount: 2, hint: '手冲咖啡, 作息' },
    ],
  }
}

function makeRichReport(grade: 'attention' | 'rot_risk', score: number): MemoryHealthReport {
  return {
    generatedAt: '2026-12-07T08:30:00Z',
    score,
    grade,
    summary: {
      activeCount: 18,
      coreCoveredCount: 11,
      indexedOverflowCount: 7,
      topicBucketCount: 2,
      duplicateClusterCount: 1,
      contradictionCount: 1,
      attentionCount: 2,
      rotCandidateCount: 1,
    },
    duplicates: [
      {
        key: 'dup:1',
        canonicalId: 'mem-1' as MemoryId,
        memberIds: ['mem-1' as MemoryId, 'mem-2' as MemoryId],
        previews: [
          { id: 'mem-1' as MemoryId, text: '平时写 TypeScript 习惯严格模式' },
          { id: 'mem-2' as MemoryId, text: 'TypeScript 项目开启 strict 检查' },
        ],
        similarity: 0.86,
        reason: 'near-duplicate',
        suggestedMergedText: '平时写 TypeScript 习惯严格模式；项目开启 strict 检查',
      },
    ],
    contradictions: [
      {
        key: 'conflict:mem-3:mem-4',
        olderId: 'mem-3' as MemoryId,
        newerId: 'mem-4' as MemoryId,
        olderText: '习惯在 VS Code 里开发前端',
        newerText: '最近已经全部切换到 Neovim 开发前端',
        reason: 'slot-conflict',
        signal: 'editor',
      },
    ],
    needsAttention: [
      {
        id: 'mem-stale' as MemoryId,
        status: 'stale_suspect',
        text: '下周三要去北京出差三天',
        domain: 'daily',
        createdAt: '2026-10-01T08:00:00Z',
      },
      {
        id: 'mem-reverify' as MemoryId,
        status: 'needs_reverify',
        text: '当前项目使用 Node 18 LTS',
        domain: 'project',
        createdAt: '2026-09-12T08:00:00Z',
      },
    ],
    rotCandidates: [
      {
        id: 'mem-rot' as MemoryId,
        text: '去年冬天买过一款机械键盘',
        domain: 'daily',
        scopeKind: 'session',
        retention: 0.14,
        idleDays: 95,
        useCount: 0,
        reason: 'low-retention',
      },
    ],
    topicBuckets: [
      { bucket: 'project/auth', domain: 'project', count: 4, coreCount: 3, hint: 'oauth, token' },
      { bucket: 'daily/general', domain: 'daily', count: 3, coreCount: 2, hint: '咖啡, 通勤' },
    ],
  }
}

function assertHealthInjected(value: unknown): asserts value is Required<Pick<MemoryOwnerInjected, 'inspectHealth' | 'runDreamHygiene'>> {
  assert(typeof value === 'object' && value !== null)
  assert('inspectHealth' in value && typeof Reflect.get(value, 'inspectHealth') === 'function')
  assert('runDreamHygiene' in value && typeof Reflect.get(value, 'runDreamHygiene') === 'function')
}

function makeBasePageView(pending: MemoryDraft[] = []): MemoryPageView {
  const approved: MemoryRecord[] = [
    {
      id: 'mem-1' as MemoryId,
      factId: 'fact-1' as MemoryId,
      text: '平时写 TypeScript 习惯严格模式',
      category: 'user_fact',
      scope: { kind: 'global' },
      status: 'active',
      createdAt: '2026-12-01T08:00:00Z',
      lastUsedAt: '2026-12-06T08:00:00Z',
      useCount: 4,
      approvedBy: 'user',
      source: { kind: 'session', sessionId: 'sess-1' as SessionId, seqs: [1], nature: 'reported', detail: '对话记下' },
    },
  ]
  return {
    cautious: false,
    pending,
    pendingPage: 0,
    pendingPages: 1,
    pendingTotal: pending.length,
    approved,
    approvedPage: 0,
    approvedPages: 1,
    approvedTotal: approved.length,
    history: approved,
    historyPage: 0,
    historyPages: 1,
    historyTotal: approved.length,
    evolutions: [],
    evolutionPage: 0,
    evolutionPages: 1,
    evolutionTotal: 0,
    recent: [],
  }
}

describe('MemoryHealthPanel', () => {
  it('withholds the score and grade until there are active memories', () => {
    const report = makeHealthyReport()
    const empty = { ...report, score: 100, summary: { ...report.summary, activeCount: 0, coreCoveredCount: 0 } }
    render(<MemoryHealthPanel t={t} report={empty} loading={false} staging={false}
      busy={false} stagedNotice={null} errorDetail={null} onRefresh={vi.fn()} />)
    expect(screen.getByText(zh.healthEmpty)).toBeTruthy()
    expect(screen.queryByRole('progressbar')).toBeNull()
    expect(screen.queryByText(/\d+%/u)).toBeNull()
    expect(screen.queryByText(zh.healthKpiCoverage)).toBeNull()
    expect(screen.queryByRole('button', { name: zh.healthDetailsAction })).toBeNull()
    expect(screen.getByRole('button', { name: zh.healthRefreshAction })).toBeTruthy()
  })


  it('renders one percentage at full health, without an extra status or repeated score', () => {
    render(<MemoryHealthPanel t={t} report={{ ...makeHealthyReport(), score: 100 }} loading={false}
      staging={false} busy={false} stagedNotice={null} errorDetail={null} onRefresh={vi.fn()} />)
    expect(screen.getByRole('progressbar', { name: zh.healthPanelTitle }).getAttribute('aria-valuetext')).toBe('100%')
    expect(screen.getAllByText('100%')).toHaveLength(1)
    expect(screen.queryByText(/状态良好|100 \/ 100/u)).toBeNull()
  })

  it('collapses a healthy report, reveals metrics and topics together, and keeps actionable reports visible', () => {
    const healthy = makeHealthyReport()
    const onFilterTopic = vi.fn()
    const onRefresh = vi.fn()
    const { rerender, container } = render(
      <MemoryHealthPanel
        t={t}
        report={healthy}
        loading={false}
        staging={false}
        busy={false}
        stagedNotice={null}
        errorDetail={null}
        onRefresh={onRefresh}
        onFilterTopic={onFilterTopic}
      />,
    )

    const panel = container.querySelector('[data-avenlo-memory-health]')
    expect(panel).not.toBeNull()
    expect(screen.getByText(zh.healthPanelTitle)).toBeTruthy()
    expect(screen.queryByText('状态良好')).toBeNull()
    const expand = screen.getByRole('button', { name: zh.healthDetailsAction, expanded: false })
    expect(screen.getAllByText('94%')).toHaveLength(1)
    expect(screen.queryByText('94 / 100')).toBeNull()
    expect(isInaccessible(screen.getByText(zh.healthSectionTopics))).toBe(true)
    expect(screen.queryByRole('button', { name: '10 / 12' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: zh.healthRefreshAction }))
    expect(onRefresh).toHaveBeenCalledOnce()

    const progress = screen.getByRole('progressbar', { name: zh.healthPanelTitle })
    expect(progress.getAttribute('aria-valuetext')).toBe('94%')
    expect(progress.tagName).toBe('PROGRESS')
    expect(progress.getAttribute('max')).toBe('100')
    expect(progress.getAttribute('value')).toBe('94')
    expect(progress.getAttribute('data-grade')).toBe('healthy')
    expect(progress.textContent).toBe('')
    expect(progress.getAttribute('tabindex')).toBeNull()

    fireEvent.click(expand)
    const collapse = screen.getByRole('button', { name: zh.healthCollapseDetailsAction, expanded: true })
    expect(screen.getAllByText('94%')).toHaveLength(1)
    expect(screen.queryByText('状态良好')).toBeNull()
    expect(screen.queryByText('94 / 100')).toBeNull()
    expect(screen.getByRole('button', { name: '10 / 12' })).toBeTruthy()
    const dl = container.querySelector('dl')
    expect(dl).not.toBeNull()
    expect(dl?.querySelectorAll('dt')).toHaveLength(4)
    expect(dl?.querySelectorAll('dd')).toHaveLength(4)
    expect(within(dl as HTMLElement).getByText('10 / 12')).toBeTruthy()
    expect(screen.getByText(zh.healthSectionTopics).closest('details')?.open).toBe(true)
    fireEvent.click(screen.getByRole('button', { name: /project\/auth/u }))
    expect(onFilterTopic).toHaveBeenCalledWith('auth')

    fireEvent.click(collapse)
    expect(screen.getByRole('button', { name: zh.healthDetailsAction, expanded: false })).toBeTruthy()
    expect(screen.queryByRole('button', { name: /project\/auth/u })).toBeNull()
    expect(screen.queryByRole('button', { name: '10 / 12' })).toBeNull()

    rerender(
      <MemoryHealthPanel
        t={t}
        report={makeRichReport('attention', 72)}
        loading={false}
        staging={false}
        busy={false}
        stagedNotice={null}
        errorDetail={null}
        onRefresh={vi.fn()}
      />,
    )
    expect(screen.getByText(zh.healthGradeAttention)).toBeTruthy()
    expect(screen.queryByRole('button', { name: zh.healthDetailsAction })).toBeNull()
    expect(screen.getByRole('button', { name: '1', description: zh.healthKpiContradictions })).toBeTruthy()
    expect(isInaccessible(screen.getByText(zh.healthSectionContradictions, { selector: 'summary *' }))).toBe(false)
    expect(screen.getAllByText('72%')).toHaveLength(1)
    expect(container.querySelector('progress')?.getAttribute('data-grade')).toBe('attention')
    expect(container.querySelector('progress')?.getAttribute('value')).toBe('72')

    rerender(
      <MemoryHealthPanel
        t={t}
        report={makeRichReport('rot_risk', 38)}
        loading={false}
        staging={false}
        busy={false}
        stagedNotice={null}
        errorDetail={null}
        onRefresh={vi.fn()}
      />,
    )
    expect(screen.getByText(zh.healthGradeRotRisk)).toBeTruthy()
    expect(isInaccessible(screen.getByText(zh.healthSectionRot))).toBe(false)
    expect(screen.getAllByText('38%')).toHaveLength(1)
    expect(container.querySelector('progress')?.getAttribute('data-grade')).toBe('rot_risk')
    expect(container.querySelector('progress')?.getAttribute('value')).toBe('38')
  })

  it('supports non-exclusive details accordions, 1-click reverify, contradiction locate, rot advisory, and topic chip filtering', () => {
    const onReverifyRecord = vi.fn()
    const onFilterTopic = vi.fn()
    const report = makeRichReport('attention', 74)

    const { container } = render(
      <MemoryHealthPanel
        t={t}
        report={report}
        loading={false}
        staging={false}
        busy={false}
        stagedNotice={null}
        errorDetail={null}
        onRefresh={vi.fn()}
        onReverifyRecord={onReverifyRecord}
        onFilterTopic={onFilterTopic}
      />,
    )

    const allDetails = [...container.querySelectorAll('details')]
    expect(allDetails).toHaveLength(5)
    for (const details of allDetails) {
      expect(details.open).toBe(false)
      expect(details.getAttribute('name')).toBeNull()
      const summary = details.querySelector('summary')
      expect(summary).not.toBeNull()
      expect(summary?.querySelector('h1, h2, h3, h4, h5, h6')).toBeNull()
    }

    const dupDetails = container.querySelector<HTMLDetailsElement>('details[data-health-section="duplicates"]')!
    const conflictDetails = container.querySelector<HTMLDetailsElement>('details[data-health-section="contradictions"]')!
    const attentionDetails = container.querySelector<HTMLDetailsElement>('details[data-health-section="attention"]')!
    const rotDetails = container.querySelector<HTMLDetailsElement>('details[data-health-section="rot"]')!
    const topicsDetails = container.querySelector<HTMLDetailsElement>('details[data-health-section="topics"]')!

    // Open duplicates and contradictions simultaneously (non-exclusive)
    dupDetails.open = true
    conflictDetails.open = true
    expect(dupDetails.open).toBe(true)
    expect(conflictDetails.open).toBe(true)

    expect(within(dupDetails).getByText('平时写 TypeScript 习惯严格模式')).toBeTruthy()
    expect(within(dupDetails).getByText('平时写 TypeScript 习惯严格模式；项目开启 strict 检查')).toBeTruthy()
    expect(within(dupDetails).getByText('相似度 86%')).toBeTruthy()

    expect(within(conflictDetails).getByText('习惯在 VS Code 里开发前端')).toBeTruthy()
    expect(within(conflictDetails).getByText('最近已经全部切换到 Neovim 开发前端')).toBeTruthy()
    expect(within(conflictDetails).getByText('editor')).toBeTruthy()
    fireEvent.click(within(conflictDetails).getByRole('button', { name: zh.healthContradictionLocate }))
    expect(onFilterTopic).toHaveBeenCalledWith('最近已经全部切换到 Neovim')

    // Needs attention 1-click reverify
    attentionDetails.open = true
    const reverifyButtons = within(attentionDetails).getAllByRole('button', { name: zh.healthAttentionReverifyAction })
    expect(reverifyButtons).toHaveLength(2)
    fireEvent.click(reverifyButtons[0]!)
    expect(onReverifyRecord).toHaveBeenCalledWith('mem-stale')

    // Rot candidates read-only advisory (never auto-deleted)
    rotDetails.open = true
    expect(within(rotDetails).getByText(zh.healthRotAdvisory)).toBeTruthy()
    expect(within(rotDetails).getByText('去年冬天买过一款机械键盘')).toBeTruthy()
    expect(within(rotDetails).getByText('闲置 95 天 · 已用 0 次 · 保留度 14%')).toBeTruthy()
    expect(within(rotDetails).queryAllByRole('button')).toHaveLength(0)

    // Layer-3 topic directory chips
    topicsDetails.open = true
    fireEvent.click(within(topicsDetails).getByRole('button', { name: /project\/auth/u }))
    expect(onFilterTopic).toHaveBeenCalledWith('auth')
    fireEvent.click(within(topicsDetails).getByRole('button', { name: /daily\/general/u }))
    expect(onFilterTopic).toHaveBeenCalledWith('咖啡')
  })

  it('extracts clean matchesQuery-compatible terms for polarity-conflict comma signals and generic profile/workspace buckets', () => {
    const onFilterTopic = vi.fn()
    const base = makeRichReport('attention', 70)
    const report: MemoryHealthReport = {
      ...base,
      contradictions: [
        {
          key: 'conflict:slot',
          olderId: 'mem-a' as MemoryId,
          newerId: 'mem-b' as MemoryId,
          olderText: '前端统一使用 yarn 管理依赖',
          newerText: '前端统一改用 pnpm 管理依赖，禁用 yarn',
          reason: 'slot-conflict',
          signal: 'project:pkg-manager',
        },
        {
          key: 'conflict:pol',
          olderId: 'mem-c' as MemoryId,
          newerId: 'mem-d' as MemoryId,
          olderText: '平时很喜欢喝拿铁咖啡',
          newerText: '最近戒咖啡不喝拿铁咖啡了',
          reason: 'polarity-conflict',
          signal: '咖啡, 拿铁',
        },
      ],
      topicBuckets: [
        { bucket: 'daily/profile', domain: 'daily', count: 5, coreCount: 3, hint: '简洁表达、深色主题' },
        { bucket: 'project/workspace', domain: 'project', count: 6, coreCount: 2, hint: '工作区构建, 测试门禁' },
      ],
    }

    const { container } = render(
      <MemoryHealthPanel
        t={t}
        report={report}
        loading={false}
        staging={false}
        busy={false}
        stagedNotice={null}
        errorDetail={null}
        onRefresh={vi.fn()}
        onFilterTopic={onFilterTopic}
      />,
    )

    const conflictDetails = container.querySelector<HTMLDetailsElement>('details[data-health-section="contradictions"]')!
    const topicsDetails = container.querySelector<HTMLDetailsElement>('details[data-health-section="topics"]')!
    conflictDetails.open = true
    topicsDetails.open = true

    const locateButtons = within(conflictDetails).getAllByRole('button', { name: zh.healthContradictionLocate })
    fireEvent.click(locateButtons[0]!)
    expect(onFilterTopic).toHaveBeenCalledWith('前端统一改用 pnpm 管理依赖')
    fireEvent.click(locateButtons[1]!)
    expect(onFilterTopic).toHaveBeenCalledWith('咖啡')

    fireEvent.click(within(topicsDetails).getByRole('button', { name: /daily\/profile/u }))
    expect(onFilterTopic).toHaveBeenCalledWith('简洁表达')
    fireEvent.click(within(topicsDetails).getByRole('button', { name: /project\/workspace/u }))
    expect(onFilterTopic).toHaveBeenCalledWith('工作区构建')
  })

  it('shows stage-merge button only when duplicateClusterCount > 0 and announces polite status without focusing progress', () => {
    const onStageHygiene = vi.fn()
    const healthy = makeHealthyReport()
    const { rerender, container } = render(
      <MemoryHealthPanel
        t={t}
        report={healthy}
        loading={false}
        staging={false}
        busy={false}
        stagedNotice={null}
        errorDetail={null}
        onRefresh={vi.fn()}
        onStageHygiene={onStageHygiene}
      />,
    )

    expect(screen.queryByRole('button', { name: zh.healthStageHygieneAction })).toBeNull()

    const withDuplicates = makeRichReport('attention', 70)
    rerender(
      <MemoryHealthPanel
        t={t}
        report={withDuplicates}
        loading={false}
        staging={false}
        busy={false}
        stagedNotice={null}
        errorDetail={null}
        onRefresh={vi.fn()}
        onStageHygiene={onStageHygiene}
      />,
    )

    const stageBtn = screen.getByRole('button', { name: zh.healthStageHygieneAction })
    fireEvent.click(stageBtn)
    expect(onStageHygiene).toHaveBeenCalledTimes(1)

    const noticeText = '已暂存 1 条合并草稿，请在上方的待确认记忆更新中审阅。'
    rerender(
      <MemoryHealthPanel
        t={t}
        report={withDuplicates}
        loading={false}
        staging={false}
        busy={false}
        stagedNotice={noticeText}
        errorDetail={null}
        onRefresh={vi.fn()}
        onStageHygiene={onStageHygiene}
      />,
    )

    const status = screen.getByRole('status')
    expect(status.getAttribute('aria-live')).toBe('polite')
    expect(status.textContent).toBe(noticeText)
    expect(document.activeElement).not.toBe(container.querySelector('progress'))
  })

  it('maps dream-hygiene draftReason to pendingReasonDreamHygiene and keeps zh/en locale parity', () => {
    const dreamDraft: MemoryDraft = {
      id: 'draft-hygiene-1' as MemoryId,
      text: '平时写 TypeScript 习惯严格模式；项目开启 strict 检查',
      category: 'user_fact',
      scope: { kind: 'global' },
      merge: ['mem-1' as MemoryId, 'mem-2' as MemoryId],
      draftReason: 'dream-hygiene',
      createdAt: '2026-12-07T09:00:00Z',
      source: { kind: 'owner-ui', operationId: 'op-hygiene-1', nature: 'reported', detail: 'auto-dream hygiene' },
    }
    expect(pendingDraftReasonKey(dreamDraft)).toBe('pendingReasonDreamHygiene')

    const conflictDraft: MemoryDraft = {
      ...dreamDraft,
      draftReason: 'concurrent-conflict',
    }
    expect(pendingDraftReasonKey(conflictDraft)).toBe('pendingReasonConcurrentConflict')

    const toolDerivedDraft: MemoryDraft = {
      ...dreamDraft,
      draftReason: 'tool-derived',
    }
    expect(pendingDraftReasonKey(toolDerivedDraft)).toBe('pendingReasonToolDerived')

    const zhKeys = Object.keys(zh).sort()
    const enKeys = Object.keys(en).sort()
    expect(enKeys).toEqual(zhKeys)
    expect(zh.pendingReasonDreamHygiene.trim().length).toBeGreaterThan(0)
    expect(en.pendingReasonDreamHygiene.trim().length).toBeGreaterThan(0)
    expect(zh.pendingReasonToolDerived.trim().length).toBeGreaterThan(0)
    expect(en.pendingReasonToolDerived.trim().length).toBeGreaterThan(0)
  })

  it('enforces modern web guidance CSS rules and 100% --dsw-* semantic tokens', () => {
    const cssSource = readFileSync(
      resolve(import.meta.dirname, '../src/client/MemoryHealthPanel.module.css'),
      'utf8',
    )

    expect(cssSource).toContain('container-type: inline-size')
    expect(cssSource).toContain('@container (min-width: 520px)')
    expect(cssSource).toContain('appearance: none')
    expect(cssSource).toContain('@property --health-ring-value')
    expect(cssSource).not.toContain('backdrop-filter')
    expect(cssSource).toContain('conic-gradient')
    expect(cssSource).toContain('background-clip: border-area')
    expect(cssSource).toContain('@supports not (background-clip: border-area)')
    expect(cssSource).toContain('forced-color-adjust: none')
    expect(cssSource).toContain('overflow: clip')
    expect(cssSource).toContain('--health-meter-fill')
    expect(cssSource).toContain('::-webkit-progress-bar')
    expect(cssSource).toContain('::-webkit-progress-value')
    expect(cssSource).toContain('::-moz-progress-bar')
    // Never group -webkit- and -moz- selectors in one CSS rule
    expect(cssSource).not.toMatch(/::-webkit-progress[^,{]*,\s*[^}]*::-moz-progress/u)
    expect(cssSource).not.toMatch(/::-moz-progress[^,{]*,\s*[^}]*::-webkit-progress/u)
    // Never use border-radius: inherit on progress fill
    expect(cssSource).not.toContain('border-radius: inherit')
    // Native details/summary progressive styling
    expect(cssSource).toContain('list-style: none')
    expect(cssSource).toContain('::-webkit-details-marker')
    expect(cssSource).toContain('rotate(-90deg)')
    expect(cssSource).toContain('rotate(0deg)')
    expect(cssSource).toContain('interpolate-size: allow-keywords')
    expect(cssSource).toContain('::details-content')
    expect(cssSource).toContain('transition-behavior: allow-discrete')
    expect(cssSource).toContain('@media (prefers-reduced-motion: no-preference)')
    // 100% semantic tokens, zero hardcoded hex/rgb, never rose-magenta business token
    expect(cssSource).not.toMatch(/#[0-9a-fA-F]{3,8}\b/u)
    expect(cssSource).not.toMatch(/\brgba?\s*\(/u)
    expect(cssSource).not.toContain('--dsw-alias-state-business-primary')
    expect(cssSource).toContain('--dsw-alias-state-success-primary')
    expect(cssSource).toContain('--dsw-alias-state-warn-primary')
    expect(cssSource).toContain('--dsw-alias-state-error-primary')
    expect(cssSource).not.toContain('--dsw-alias-state-success-label')
    expect(cssSource).not.toContain('--dsw-alias-state-error-label')
    expect(cssSource).toContain('corner-shape: round')
    expect(cssSource).toContain('font-variant-numeric: tabular-nums')
  })

  it('integrates MemoryHealthPanel inside MemoryEntry: stages merge drafts into pendingUpdatesCard, filters by topic, and reverifies records', async () => {
    const richReport = makeRichReport('attention', 74)
    const stagedDraft: MemoryDraft = {
      id: 'draft-dream-1' as MemoryId,
      text: '平时写 TypeScript 习惯严格模式；项目开启 strict 检查',
      category: 'user_fact',
      scope: { kind: 'global' },
      merge: ['mem-1' as MemoryId, 'mem-2' as MemoryId],
      draftReason: 'dream-hygiene',
      createdAt: '2026-12-07T09:05:00Z',
      source: { kind: 'owner-ui', operationId: 'op-hygiene-1', nature: 'reported', detail: 'auto-dream hygiene' },
    }
    let pendingList: MemoryDraft[] = []

    const inspectHealth = vi.fn(async (_signal: AbortSignal) => richReport)
    const runDreamHygiene = vi.fn(async (_signal: AbortSignal): Promise<MemoryDreamHygieneResult> => {
      pendingList = [stagedDraft]
      return {
        report: richReport,
        stagedDrafts: [{ id: stagedDraft.id, text: stagedDraft.text, mergeIds: ['mem-1' as MemoryId, 'mem-2' as MemoryId] }],
        skippedExisting: 0,
      }
    })
    const reverifyRecord = vi.fn(async (_id: MemoryId, _signal: AbortSignal) => ({}))
    const useResource = (() => ({
      status: 'live' as const,
      value: makeBasePageView(pendingList),
      failure: undefined,
    })) as MemoryEntryProps['useResource']

    const { container } = render(
      <MemoryEntry
        t={t}
        useResource={useResource}
        view="owner"
        presentation="page"
        review={vi.fn(async () => ({}))}
        remember={vi.fn(async () => ({}))}
        correct={vi.fn(async () => ({}))}
        forget={vi.fn(async () => ({}))}
        changeScope={vi.fn(async () => ({}))}
        undo={vi.fn(async () => ({}))}
        setCautious={vi.fn(async () => ({}))}
        reverifyRecord={reverifyRecord}
        inspectHealth={inspectHealth}
        runDreamHygiene={runDreamHygiene}
      />,
    )

    await waitFor(() => {
      expect(inspectHealth).toHaveBeenCalledTimes(1)
      expect(screen.getByText('74%')).toBeTruthy()
    })

    const search = screen.getByRole('searchbox', { name: zh.searchMemory })
    const health = screen.getByRole('region', { name: zh.healthPanelAria })
    expect(search.compareDocumentPosition(health) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()

    // Click stage merge drafts -> runs runDreamHygiene, announces polite status, refreshes and shows dream-hygiene draft badge
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: zh.healthStageHygieneAction }))
    })
    expect(runDreamHygiene).toHaveBeenCalledTimes(1)
    await waitFor(() => {
      expect(screen.getByText(zh.pendingReasonDreamHygiene)).toBeTruthy()
      expect(screen.getByRole('status').textContent).toContain('已暂存 1 条合并草稿')
    })

    // Click topic chip -> fills search box
    const topicsDetails = container.querySelector<HTMLDetailsElement>('details[data-health-section="topics"]')!
    topicsDetails.open = true
    fireEvent.click(within(topicsDetails).getByRole('button', { name: /project\/auth/u }))
    const searchInput = screen.getByRole('searchbox', { name: zh.searchMemory }) as HTMLInputElement
    expect(searchInput.value).toBe('auth')

    // Click 1-click reverify inside Needs Attention accordion
    const attentionDetails = container.querySelector<HTMLDetailsElement>('details[data-health-section="attention"]')!
    attentionDetails.open = true
    await act(async () => {
      fireEvent.click(within(attentionDetails).getAllByRole('button', { name: zh.healthAttentionReverifyAction })[0]!)
    })
    expect(reverifyRecord).toHaveBeenCalledWith('mem-stale', expect.any(AbortSignal))
  })

  it('wires owner and session inspectHealth & runDreamHygiene RPCs in mount.ts with safe fallback', async () => {
    const contributions: TypertRemoteContribution[] = [
      { package: '@deepseek-ai/dsh-avenlo-memory', descriptors: [] },
    ]
    const ownerReport = makeHealthyReport()
    const sessionReport = makeRichReport('attention', 68)
    const ownerHygiene: MemoryDreamHygieneResult = { report: ownerReport, stagedDrafts: [], skippedExisting: 1 }
    const sessionHygiene: MemoryDreamHygieneResult = { report: sessionReport, stagedDrafts: [], skippedExisting: 0 }

    const inspectOwnerHealth = vi.fn(async () => ({ ok: true as const, value: ownerReport }))
    const runOwnerDreamHygiene = vi.fn(async () => ({ ok: true as const, value: ownerHygiene }))
    const inspectHealth = vi.fn(async () => ({ ok: true as const, value: sessionReport }))
    const runDreamHygiene = vi.fn(async () => ({ ok: true as const, value: sessionHygiene }))

    const setup = async (withHealthMethods: boolean) => {
      const ctx = new Context()
      ctx.provide('sessions', { binding: vi.fn(() => ({ session: { getSnapshot: () => ({ subagent: null }) } })), subagentAddress: vi.fn() } as never)
      class Remote extends Service {
        constructor() { super(ctx, 'remote') }
        async $mount() { return async () => {} }
      }
      new Remote()
      ctx.provide('remote:avenloMemory', {
        review: vi.fn(),
        overview: vi.fn(),
        ownerOverview: vi.fn(),
        prepareOwner: vi.fn(),
        commitOwner: vi.fn(),
        cancelOwner: vi.fn(),
        requestReview: vi.fn(),
        verifyLedger: vi.fn(),
        ...(withHealthMethods ? { inspectOwnerHealth, runOwnerDreamHygiene, inspectHealth, runDreamHygiene } : {}),
      })
      ctx.provide('locale', new LocaleRuntime(ctx))
      class Resources extends Service {
        constructor() { super(ctx, 'resources') }
        register = vi.fn(() => vi.fn())
      }
      new Resources()
      await ctx.plugin(SlotRegistry)
      ctx.slots.register({
        name: 'root',
        children: {
          'conversation.session.header.utilities': { kind: 'list', scope: 'session' },
          main: { kind: 'keyed', scope: 'root' },
          'sidebar.panellist': { kind: 'list', scope: 'root' },
        },
      } as never, () => null)
      const fiber = ctx.plugin({ inject: [...mountInject], apply: c => mountMemoryUi(c, contributions) })
      await fiber
      return { ctx, fiber }
    }

    const wired = await setup(true)
    try {
      const signal = new AbortController().signal
      const ownerSlot = wired.ctx.slots.entriesOfSlot('main').find(entry => entry.options.key === 'avenlo-companion')!
      const ownerInjected: unknown = Reflect.apply(ownerSlot.inject!, undefined, [])
      assertHealthInjected(ownerInjected)
      await expect(ownerInjected.inspectHealth(signal)).resolves.toEqual(ownerReport)
      await expect(ownerInjected.runDreamHygiene(signal)).resolves.toEqual(ownerHygiene)
      expect(inspectOwnerHealth).toHaveBeenCalledWith(signal)
      expect(runOwnerDreamHygiene).toHaveBeenCalledWith(signal)

      const sessionSlot = wired.ctx.slots.entries('conversation.session.header.utilities').find(entry => entry.component === MemoryEntry)!
      const sessionId = 'session-w12d' as SessionId
      const sessionInjected: unknown = Reflect.apply(sessionSlot.inject!, undefined, [sessionId])
      assertHealthInjected(sessionInjected)
      await expect(sessionInjected.inspectHealth(signal)).resolves.toEqual(sessionReport)
      await expect(sessionInjected.runDreamHygiene(signal)).resolves.toEqual(sessionHygiene)
      expect(inspectHealth).toHaveBeenCalledWith(sessionId, signal)
      expect(runDreamHygiene).toHaveBeenCalledWith(sessionId, signal)
    } finally {
      await wired.ctx.fiber.dispose()
    }

    // Fallback when older test mock remotes do not implement health methods
    const legacy = await setup(false)
    try {
      const signal = new AbortController().signal
      const ownerSlot = legacy.ctx.slots.entriesOfSlot('main').find(entry => entry.options.key === 'avenlo-companion')!
      const ownerInjected: unknown = Reflect.apply(ownerSlot.inject!, undefined, [])
      assertHealthInjected(ownerInjected)
      const fallbackOwner = await ownerInjected.inspectHealth(signal)
      expect(fallbackOwner.score).toBe(100)
      expect(fallbackOwner.grade).toBe('healthy')
      const fallbackHygiene = await ownerInjected.runDreamHygiene(signal)
      expect(fallbackHygiene.stagedDrafts).toEqual([])

      const sessionSlot = legacy.ctx.slots.entries('conversation.session.header.utilities').find(entry => entry.component === MemoryEntry)!
      const sessionInjected: unknown = Reflect.apply(sessionSlot.inject!, undefined, ['legacy-session' as SessionId])
      assertHealthInjected(sessionInjected)
      const fallbackSession = await sessionInjected.inspectHealth(signal)
      expect(fallbackSession.score).toBe(100)
    } finally {
      await legacy.ctx.fiber.dispose()
    }
  })

  it('surfaces low-reliability flaky procedural skills cleanly, opens from KPI trigger, and stays hidden on healthy reports', () => {
    const onFilterTopic = vi.fn()
    const base = makeHealthyReport()
    const { container, rerender } = render(
      <MemoryHealthPanel
        t={t}
        report={base}
        loading={false}
        staging={false}
        busy={false}
        stagedNotice={null}
        errorDetail={null}
        onRefresh={vi.fn()}
        onFilterTopic={onFilterTopic}
      />,
    )
    expect(container.querySelector('[data-health-section="flaky-procedures"]')).toBeNull()

    const withFlaky: MemoryHealthReport = {
      ...base,
      summary: {
        ...base.summary,
        flakyProceduralCount: 1,
      },
      flakyProcedures: [
        {
          id: 'mem-flaky-1' as MemoryId,
          text: '每次修改样式后都直接重装 node_modules 依赖',
          domain: 'project',
          utilityScore: -2,
        },
      ],
    }
    rerender(
      <MemoryHealthPanel
        t={t}
        report={withFlaky}
        loading={false}
        staging={false}
        busy={false}
        stagedNotice={null}
        errorDetail={null}
        onRefresh={vi.fn()}
        onFilterTopic={onFilterTopic}
      />,
    )

    const flakySection = container.querySelector<HTMLDetailsElement>('[data-health-section="flaky-procedures"]')
    expect(flakySection).not.toBeNull()
    expect(flakySection?.open).toBe(false)

    // Clicking the attention/idle KPI pill opens the flaky-procedures disclosure directly
    const kpiButton = within(container).getByRole('button', { name: '1' })
    fireEvent.click(kpiButton)
    expect(flakySection?.open).toBe(true)

    const locateBtn = within(flakySection!).getByRole('button', { name: zh.healthContradictionLocate })
    fireEvent.click(locateBtn)
    expect(onFilterTopic).toHaveBeenCalledWith('每次修改样式后都直接重装 nod')
  })
})
