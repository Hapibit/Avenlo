// @vitest-environment jsdom
/** Regression tests for transparent MemoryEvolutionCard output, CompanionPersonaTreePanel evolved items, and CSS/locale purity. */
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { useState } from 'react'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { CompanionSnapshot, GrowthId, GrowthTrait, PersonaRecord } from '@deepseek-ai/dsh-avenlo-companion/types'
import type { MemoryId, MemoryRecord } from '@deepseek-ai/dsh-avenlo-memory/types'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { CompanionPersonaTreePanel, type PersonaTreeView } from '../src/client/CompanionPersonaTreePanel.tsx'
import { CompanionSettings } from '../src/client/CompanionSettings.tsx'
import { MemoryEntry, type MemoryEntryProps } from '../src/client/MemoryEntry.tsx'
import {
  MemoryEvolutionCard,
  buildEvolutionRecordLookup,
  resolveEvolutionAfterRecords,
  type MemoryEvolutionEntry,
} from '../src/client/MemoryEvolutionCard.tsx'
import { personaUiEn, personaUiZh } from '../src/client/companion-persona-locales.ts'
import { growthEvoEn, growthEvoZh } from '../src/client/contract/locales/growth-evolution.ts'
import { en, zh, type MemoryKey } from '../src/client/locales.ts'
import type { CompanionEditDrafts, MemoryPageView, PersonaRecordWithGrowthMeta } from '../src/client/types.ts'

afterEach(() => {
  cleanup()
  document.documentElement.style.colorScheme = ''
  vi.restoreAllMocks()
})

const zhT = ((key: MemoryKey, params?: Record<string, string | number>) => {
  let out: string = zh[key]
  if (params !== undefined) {
    for (const [name, value] of Object.entries(params)) {
      out = out.replaceAll(`{${name}}`, String(value))
    }
  }
  return out
}) as MemoryEntryProps['t']

const enT = ((key: MemoryKey, params?: Record<string, string | number>) => {
  let out: string = en[key]
  if (params !== undefined) {
    for (const [name, value] of Object.entries(params)) {
      out = out.replaceAll(`{${name}}`, String(value))
    }
  }
  return out
}) as MemoryEntryProps['t']

function makeRecord(id: string, text: string, extra: Partial<MemoryRecord> = {}): MemoryRecord {
  return {
    id: id as MemoryId,
    factId: `fact-${id}` as MemoryId,
    category: 'user_fact',
    text,
    scope: { kind: 'global' },
    source: { sessionId: 'sess-main' as SessionId, seqs: [1], detail: '对话原话', nature: 'reported' },
    createdAt: '2026-12-20T09:00:00.000Z',
    lastUsedAt: '2026-12-23T10:30:00.000Z',
    useCount: 3,
    status: 'active',
    approvedBy: 'owner',
    ...extra,
  }
}

function makeTrait(overrides: Partial<Omit<GrowthTrait, 'id'>> & { id: string; text: string }): GrowthTrait {
  const { id, ...rest } = overrides
  return {
    source: 'sess-1',
    weight: 2,
    pinned: false,
    enabled: true,
    createdAt: Date.UTC(2026, 11, 10, 8, 0, 0),
    updatedAt: Date.UTC(2026, 11, 20, 8, 0, 0),
    ...rest,
    id: id as GrowthId,
  }
}

function makePersonaWithMeta(
  growth: GrowthTrait[] = [],
  extra: Partial<PersonaRecordWithGrowthMeta> = {},
): PersonaRecordWithGrowthMeta {
  return {
    name: '小满',
    description: '温暖稳定的桌面搭子',
    style: {
      length: 'short',
      sass: 1,
      playfulness: 48,
      proactivity: 52,
      cute: 0,
      action: 0,
      swearLevel: 'off',
      swearWords: [],
      filler: true,
      selfMock: false,
      custom: '',
    },
    silent: false,
    growthEnabled: true,
    growth,
    ...extra,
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
      simulated: true,
      label: '安心',
      reason: '节奏平稳',
      current: { energy: 0.72, warmth: 0.78, calm: 0.84 },
      updatedAt: 100,
      lastSource: null,
    },
    vitals: {
      simulated: true,
      current: { hunger: 0.2, thirst: 0.3, sleepiness: 0.15 },
      label: '精神不错',
      hints: [],
      updatedAt: 100,
      lastSource: null,
    },
  }
}

function makePageView(overrides: Partial<MemoryPageView> = {}): MemoryPageView {
  return {
    pending: [],
    approved: [],
    history: [],
    evolutions: [],
    recent: [],
    cautious: false,
    pendingTotal: 0,
    approvedTotal: 0,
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
    ...overrides,
  }
}

describe('MemoryEvolutionCard & MemoryEntry transparent evolution visibility', () => {
  it('renders both before records and directly visible after records via entry.after with category, status, undo, and 2-step causal rollback', () => {
    const oldRec = makeRecord('m-old', '旧习惯：写代码时听白噪音', { status: 'superseded' })
    const newRec = makeRecord('m-new', '新习惯：写代码时优先听纯器乐 Lo-Fi', {
      category: 'shared_experience',
      status: 'active',
    })
    const entry: MemoryEvolutionEntry = {
      id: 'evo-1',
      at: '2026-12-24T06:00:00.000Z',
      kind: 'replace',
      oldIds: [oldRec.id],
      newIds: [newRec.id],
      summary: '更正专注音乐偏好',
      before: [oldRec],
      after: [newRec],
      guards: [],
      undone: false,
    }
    const onUndo = vi.fn()
    const onRollbackCausalClosure = vi.fn()

    const { container } = render(
      <ul>
        <MemoryEvolutionCard
          entry={entry}
          recordById={new Map()}
          t={zhT}
          ready
          confirmContextKey="ctx-1"
          onUndo={onUndo}
          onRollbackCausalClosure={onRollbackCausalClosure}
        />
      </ul>,
    )

    expect(screen.getByText('更正 · 更正专注音乐偏好')).toBeTruthy()
    expect(screen.getByText('旧 1 条 → 演化出 1 条')).toBeTruthy()

    // Directly visible produced output (NOT collapsed inside a closed disclosure)
    const afterBlock = container.querySelector<HTMLElement>('[data-evolution-section="after"]')
    expect(afterBlock).not.toBeNull()
    expect(within(afterBlock!).getByText(zh.evolutionProduced)).toBeTruthy()
    expect(within(afterBlock!).getByText(newRec.text)).toBeTruthy()
    expect(within(afterBlock!).getByText(zh.shared_experience)).toBeTruthy()
    expect(within(afterBlock!).getByText(zh.active)).toBeTruthy()

    // Prior state visible alongside produced output for immediate comparison
    const beforeBlock = container.querySelector<HTMLElement>('[data-evolution-section="before"]')
    expect(beforeBlock).not.toBeNull()
    expect(within(beforeBlock!).getByText(zh.evolutionBefore)).toBeTruthy()
    expect(within(beforeBlock!).getByText(oldRec.text)).toBeTruthy()

    // Undo callback
    fireEvent.click(screen.getByRole('button', { name: zh.undo }))
    expect(onUndo).toHaveBeenCalledWith('evo-1')

    // 2-step causal rollback: cancel keeps callback uncalled; confirm invokes with first newId
    fireEvent.click(screen.getByRole('button', { name: zh.causalRollbackAction }))
    expect(onRollbackCausalClosure).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: zh.cancelSettings }))
    expect(screen.getByRole('button', { name: zh.causalRollbackAction })).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: zh.causalRollbackAction }))
    fireEvent.click(screen.getByRole('button', { name: zh.confirmCausalRollback }))
    expect(onRollbackCausalClosure).toHaveBeenCalledWith(newRec.id)
  })

  it('resolves evolved records via newIds fallback across approved and history when entry.after is absent', () => {
    const activeMerged = makeRecord('m-merged-active', '固定周三晚间复盘架构笔记', {
      category: 'user_fact',
      status: 'active',
    })
    const supersededDerived = makeRecord('m-merged-old', '后续被取代的中间结论', {
      category: 'ai_background',
      status: 'superseded',
    })
    const lookup = buildEvolutionRecordLookup([activeMerged], [supersededDerived])
    const legacyEntry: MemoryEvolutionEntry = {
      id: 'evo-fallback',
      at: '2026-12-24T05:00:00.000Z',
      kind: 'merge',
      oldIds: ['m-a' as MemoryId, 'm-b' as MemoryId],
      newIds: [activeMerged.id, supersededDerived.id],
      summary: '合并复盘节律记录',
      before: [makeRecord('m-a', '周三晚上会复盘'), makeRecord('m-b', '平时记录架构笔记')],
      guards: [],
      undone: false,
    }

    expect(resolveEvolutionAfterRecords(legacyEntry, lookup).map(r => r.id)).toEqual([
      activeMerged.id,
      supersededDerived.id,
    ])

    const { container } = render(
      <ul>
        <MemoryEvolutionCard
          entry={legacyEntry}
          recordById={lookup}
          t={zhT}
          ready
          onUndo={vi.fn()}
        />
      </ul>,
    )

    const afterBlock = container.querySelector<HTMLElement>('[data-evolution-section="after"]')!
    expect(within(afterBlock).getByText(activeMerged.text)).toBeTruthy()
    expect(within(afterBlock).getByText(zh.user_fact)).toBeTruthy()
    expect(within(afterBlock).getByText(zh.active)).toBeTruthy()
    expect(within(afterBlock).getByText(supersededDerived.text)).toBeTruthy()
    expect(within(afterBlock).getByText(zh.ai_background)).toBeTruthy()
    expect(within(afterBlock).getByText(zh.superseded)).toBeTruthy()
  })

  it('shows honest muted note for zero-output expire/undo evolutions and integrates cleanly inside MemoryEntry', async () => {
    const activeAfter = makeRecord('m-evo-live', '咖啡固定喝中浅烘手冲，不加奶', {
      category: 'user_fact',
      status: 'active',
    })
    const beforeCoffee = makeRecord('m-evo-before', '咖啡常喝冰美式', { status: 'superseded' })
    const expiredOld = makeRecord('m-exp-old', '本周临时出差行程', { status: 'expired' })

    const pageView = makePageView({
      approved: [activeAfter],
      approvedTotal: 1,
      history: [beforeCoffee, expiredOld],
      historyTotal: 2,
      evolutions: [
        {
          id: 'evo-live',
          at: '2026-12-24T04:00:00.000Z',
          kind: 'replace',
          oldIds: [beforeCoffee.id],
          newIds: [activeAfter.id],
          summary: '更新咖啡偏好',
          before: [beforeCoffee],
          guards: [],
          undone: false,
        },
        {
          id: 'evo-expire',
          at: '2026-12-23T22:00:00.000Z',
          kind: 'expire',
          oldIds: [expiredOld.id],
          newIds: [],
          summary: '临时行程已到期',
          before: [expiredOld],
          guards: [],
          undone: false,
        },
      ],
      evolutionTotal: 2,
    })

    const undo = vi.fn(async () => ({}))
    const rollbackCausalClosure = vi.fn(async () => ({}))
    const props: MemoryEntryProps = {
      presentation: 'page',
      view: 'owner',
      t: zhT,
      useResource: (() => ({ status: 'live', value: pageView, failure: undefined })) as MemoryEntryProps['useResource'],
      review: vi.fn(async () => ({})),
      remember: vi.fn(async () => ({})),
      correct: vi.fn(async () => ({})),
      forget: vi.fn(async () => ({})),
      changeScope: vi.fn(async () => ({})),
      undo,
      rollbackCausalClosure,
      setCautious: vi.fn(async () => ({})),
    }

    render(<MemoryEntry {...props} />)
    fireEvent.click(screen.getByRole('tab', { name: zh.historyTab }))
    expect((await screen.findByRole('tab', { name: `${zh.evolutionTab} 2` })).getAttribute('aria-selected')).toBe('true')

    // Fallback lookup from data.approved surfaces evolved output directly in Evolution tab
    expect(screen.getByText(activeAfter.text)).toBeTruthy()
    expect(screen.getByText(beforeCoffee.text)).toBeTruthy()
    expect(screen.getByText(zh.evolutionNoNewRecords)).toBeTruthy()
    expect(screen.getByText('旧 1 条 → 演化出 0 条')).toBeTruthy()

    const liveCard = screen.getByText(/更新咖啡偏好/u).closest('li')!
    await act(async () => {
      fireEvent.click(within(liveCard).getByRole('button', { name: zh.undo }))
    })
    expect(undo).toHaveBeenCalledWith('evo-live', expect.any(AbortSignal))

    fireEvent.click(within(liveCard).getByRole('button', { name: zh.causalRollbackAction }))
    await act(async () => {
      fireEvent.click(within(liveCard).getByRole('button', { name: zh.confirmCausalRollback }))
    })
    expect(rollbackCausalClosure).toHaveBeenCalledWith(activeAfter.id, expect.any(AbortSignal))
  })

  it('renders English copy without EN em-dashes in MemoryEvolutionCard', () => {
    const produced = makeRecord('m-en-after', 'Prefers concise architecture reviews', { status: 'deleted' })
    const entry: MemoryEvolutionEntry = {
      id: 'evo-en',
      at: '2026-12-24T06:00:00.000Z',
      kind: 'replace',
      oldIds: ['m-en-old' as MemoryId],
      newIds: [produced.id],
      summary: 'Updated review preference',
      before: [makeRecord('m-en-old', 'Prefers long reviews')],
      after: [produced],
      guards: [],
      undone: true,
    }

    render(
      <ul>
        <MemoryEvolutionCard entry={entry} recordById={new Map()} t={enT} ready onUndo={vi.fn()} />
      </ul>,
    )

    expect(screen.getByText('1 before → 1 evolved')).toBeTruthy()
    expect(screen.getByText(en.evolutionProduced)).toBeTruthy()
    expect(screen.getByText(en.evolutionBefore)).toBeTruthy()
    expect(screen.getByText(en.deleted)).toBeTruthy()
    expect(screen.getByRole('button', { name: en.undo })).toHaveProperty('disabled', true)
  })
})

describe('CompanionPersonaTreePanel streamlined health & review without duplicate list', () => {
  it('renders only the compact healthy summary strip in healthy state and never duplicates full growth items', async () => {
    const traitItem = makeTrait({
      id: 'g-trait',
      text: '解释复杂系统时习惯先给边界条件再展开细节',
      layer: 'trait',
      pinned: true,
      evidenceMemoryIds: ['mem-secret-a', 'mem-secret-b'],
      evidenceStatus: 'grounded',
      updatedAt: Date.UTC(2026, 11, 22, 12, 0, 0),
    })
    const patternItem = makeTrait({
      id: 'g-pattern',
      text: '深夜排查故障时更偏好直接给最小复现命令',
      layer: 'pattern',
      evidenceMemoryIds: ['mem-secret-c'],
      evidenceStatus: 'grounded',
      updatedAt: Date.UTC(2026, 11, 23, 12, 0, 0),
    })

    const healthyTree: PersonaTreeView = {
      roots: [],
      traits: [traitItem],
      patterns: [patternItem],
      evidences: [],
      subjectiveInsights: [],
      needsReviewCount: 0,
      demotedCount: 0,
    }

    const { container } = render(
      <CompanionPersonaTreePanel
        active
        ready
        locale="zh"
        growth={[traitItem, patternItem]}
        refreshSignal={0}
        getPersonaTree={vi.fn(async () => healthyTree)}
        onResolved={vi.fn()}
      />,
    )

    await waitFor(() => {
      expect(container.querySelector('[data-persona-tree-healthy="true"]')).not.toBeNull()
    })
    expect(container.querySelector('[data-persona-tree-healthy="true"]')?.textContent).toContain('特质 1 · 规律 1 · 证据 0')
    expect(container.querySelector('[data-persona-tree-evolved="true"]')).toBeNull()
    expect(screen.queryByText(traitItem.text)).toBeNull()
    expect(screen.queryByText(patternItem.text)).toBeNull()
    expect(container.textContent).not.toContain('mem-secret-')
  })

  it('surfaces only flagged needs_review/demoted entries with unified nouns and never duplicates grounded items', async () => {
    const flaggedReview = makeTrait({
      id: 'g-item-1',
      text: '演化规律条目 #1',
      layer: 'trait',
      evidenceMemoryIds: ['mem-1'],
      evidenceStatus: 'needs_review',
      invalidatedEvidenceIds: ['mem-1'],
      updatedAt: Date.UTC(2026, 11, 10, 12, 0, 0),
    })
    const flaggedDemoted = makeTrait({
      id: 'g-item-2',
      text: '演化规律条目 #2',
      layer: 'pattern',
      evidenceMemoryIds: ['mem-2'],
      evidenceStatus: 'demoted',
      invalidatedEvidenceIds: ['mem-2'],
      updatedAt: Date.UTC(2026, 11, 11, 12, 0, 0),
    })
    const grounded = makeTrait({
      id: 'g-item-3',
      text: '演化规律条目 #3',
      layer: 'trait',
      evidenceMemoryIds: ['mem-3'],
      evidenceStatus: 'grounded',
      updatedAt: Date.UTC(2026, 11, 12, 12, 0, 0),
    })
    const treeWithFlagged: PersonaTreeView = {
      roots: [],
      traits: [flaggedReview, grounded],
      patterns: [flaggedDemoted],
      evidences: [],
      subjectiveInsights: [],
      needsReviewCount: 1,
      demotedCount: 1,
    }

    render(
      <CompanionPersonaTreePanel
        active
        ready
        locale="zh"
        growth={[flaggedReview, flaggedDemoted, grounded]}
        refreshSignal={0}
        getPersonaTree={vi.fn(async () => treeWithFlagged)}
        resolveGrowthReview={vi.fn(async () => ({ tree: treeWithFlagged }))}
        onResolved={vi.fn()}
      />,
    )

    const reviewRegion = await screen.findByRole('region', { name: personaUiZh.personaTreeRegionAria })
    expect(within(reviewRegion).getByText('演化规律条目 #1')).toBeTruthy()
    expect(within(reviewRegion).getByText('演化规律条目 #2')).toBeTruthy()
    expect(reviewRegion.textContent).toContain('特质')
    expect(reviewRegion.textContent).toContain('规律')
    expect(reviewRegion.textContent).not.toContain('特征')
    expect(reviewRegion.textContent).not.toContain('习惯模式')
    expect(screen.queryByText('演化规律条目 #3')).toBeNull()
  })
})

describe('History & Evolution -> Evolution Hub Bar (cross-device evolution without actionSessionId)', () => {
  it('shows evolved impression previews (filtering legacy presets), auto-evolution progress, works without actionSessionId, and jumps to Growth Appendix', async () => {
    const legacyPreset = makeTrait({
      id: 'g-legacy',
      text: '遇到复杂话题，习惯先给简短结论，再按对方的兴趣逐步展开。',
      source: '插件内置初始模拟设定',
    })
    const realEvolved = makeTrait({
      id: 'g-real-1',
      text: '排错时偏好先给最小复现命令再解释原因',
      source: 'cross-surface-evolution',
      layer: 'pattern',
      pinned: true,
      evidenceMemoryIds: ['mem-1', 'mem-2'],
      evidenceStatus: 'grounded',
      updatedAt: Date.UTC(2026, 11, 24, 10, 0, 0),
    })
    const manualTrait = makeTrait({
      id: 'g-manual-1',
      text: '深夜聊天语气放轻一点',
      source: 'manual',
      layer: 'trait',
      updatedAt: Date.UTC(2026, 11, 23, 22, 0, 0),
    })
    const persona = makePersonaWithMeta([legacyPreset, realEvolved, manualTrait], {
      growthAutoEvolveEnabled: true,
      growthAutoEvolveEvery: 30,
      growthTurnsSinceLastEvolve: 12,
      growthLastEvolvedAt: new Date(2026, 11, 24, 9, 30).getTime(),
      growthLastEvolveSummary: '已综合 QQ 与电脑端 12 轮对话整理出 1 条规律',
    })
    const pageView = makePageView({ persona, current: makeSnapshot(persona) })
    const evolveGrowthGlobal = vi.fn(async () => ({
      added: 1,
      traits: ['新增跨端规律'],
      scope: 'all' as const,
    }))

    const props: MemoryEntryProps = {
      presentation: 'page',
      view: 'owner',
      t: zhT,
      useResource: (() => ({ status: 'live', value: pageView, failure: undefined })) as MemoryEntryProps['useResource'],
      companionActions: {
        savePersona: vi.fn(async () => persona),
        setGrowthEnabled: vi.fn(async () => {}),
        addGrowth: vi.fn(async () => ({ id: 'g-add' as GrowthId, retained: true, evicted: [] })),
        editGrowth: vi.fn(async () => persona),
        removeGrowth: vi.fn(async () => persona),
        evolveGrowthGlobal,
        setGrowthAutoEvolution: vi.fn(async () => {}),
      },
      review: vi.fn(async () => ({})),
      remember: vi.fn(async () => ({})),
      correct: vi.fn(async () => ({})),
      forget: vi.fn(async () => ({})),
      changeScope: vi.fn(async () => ({})),
      undo: vi.fn(async () => ({})),
      setCautious: vi.fn(async () => ({})),
    }

    render(<MemoryEntry {...props} />)
    fireEvent.click(screen.getByRole('tab', { name: zh.historyTab }))
    expect((await screen.findByRole('tab', { name: zh.evolutionTab })).getAttribute('aria-selected')).toBe('true')

    const hub = screen.getByRole('region', { name: growthEvoZh.growthHubRegionAria })
    // Excludes legacy ungrounded preset -> shows 2 real impressions, never renders legacy text or noisy turn counter
    expect(hub.textContent).toContain('已整理 2 条印象')
    expect(hub.textContent).not.toContain('每聊 30 轮评估')
    expect(hub.textContent).not.toContain('与下方的记忆整理日志分开记录')
    expect(hub.textContent).toContain('2026-12-24 09:30')
    expect(hub.textContent).toContain('已综合 QQ 与电脑端 12 轮对话整理出 1 条规律')
    expect(within(hub).getByText(realEvolved.text)).toBeTruthy()
    expect(within(hub).getByText(growthEvoZh.growthOriginEvolved)).toBeTruthy()
    expect(within(hub).getByText(growthEvoZh.growthOriginManual)).toBeTruthy()
    expect(within(hub).getByText('基于 2 条记忆证据')).toBeTruthy()
    expect(within(hub).getByText(growthEvoZh.growthEvidenceGroundedBadge)).toBeTruthy()
    expect(within(hub).queryByText(legacyPreset.text)).toBeNull()

    // With 0 memory maintenance logs, no empty audit card is shown; raw maintenance tools stay collapsed inside details
    expect(screen.queryByRole('region', { name: growthEvoZh.growthHubLogDividerHeading })).toBeNull()
    expect(screen.queryByText(zh.evolutionsEmpty)).toBeNull()
    expect(screen.queryByRole('searchbox', { name: zh.searchMemory })).toBeNull()
    const maintenanceFold = document.querySelector('[data-avenlo-evolution-maintenance]') as HTMLDetailsElement | null
    expect(maintenanceFold).not.toBeNull()
    expect(maintenanceFold?.open).toBe(false)

    // Clicking global evolve succeeds WITHOUT actionSessionId!
    const evolveBtn = within(hub).getByRole('button', { name: growthEvoZh.growthHubEvolveGlobalBtn })
    expect(evolveBtn).toHaveProperty('disabled', false)
    await act(async () => { fireEvent.click(evolveBtn) })
    expect(evolveGrowthGlobal).toHaveBeenCalledTimes(1)
    expect(evolveGrowthGlobal).toHaveBeenCalledWith(expect.any(AbortSignal))
    expect(within(hub).getByRole('status').textContent).toContain(zh.growthEvolved.replace('{count}', '1'))

    // Clicking "演化设置" navigates straight to Companion -> Growth Appendix
    fireEvent.click(within(hub).getByRole('button', { name: growthEvoZh.growthHubManageBtn }))
    const growthTab = await screen.findByRole('tab', { name: zh.companionSectionGrowth })
    expect(growthTab.getAttribute('aria-selected')).toBe('true')
    expect(screen.getByRole('region', { name: growthEvoZh.growthAutoSectionAria })).toBeTruthy()
  })

  it('renders compact popover Evolution Hub bar in English and dark theme even with 0 memory logs', async () => {
    document.documentElement.style.colorScheme = 'dark'
    const persona = makePersonaWithMeta([], {
      growthAutoEvolveEnabled: false,
      growthAutoEvolveEvery: 40,
      growthTurnsSinceLastEvolve: 7,
    })
    const pageView = makePageView({ persona, current: makeSnapshot(persona) })
    const evolveGrowthGlobal = vi.fn(async () => ({ added: 0, traits: [], scope: 'all' as const }))

    render(
      <MemoryEntry
        presentation="popover"
        view="session"
        sessionId={'sess-pop' as SessionId}
        t={enT}
        useResource={(() => ({ status: 'live', value: pageView, failure: undefined })) as MemoryEntryProps['useResource']}
        companionActions={{ evolveGrowthGlobal }}
        review={vi.fn(async () => ({}))}
        remember={vi.fn(async () => ({}))}
        correct={vi.fn(async () => ({}))}
        forget={vi.fn(async () => ({}))}
        changeScope={vi.fn(async () => ({}))}
        undo={vi.fn(async () => ({}))}
        setCautious={vi.fn(async () => ({}))}
      />,
    )

    fireEvent.click(screen.getByRole('button', { name: new RegExp(en.trigger) }))
    fireEvent.click(screen.getByRole('tab', { name: en.historyTab }))
    expect((await screen.findByRole('tab', { name: en.evolutionTab })).getAttribute('aria-selected')).toBe('true')

    const hub = screen.getByRole('region', { name: growthEvoEn.growthHubRegionAria })
    expect(hub.getAttribute('data-compact')).toBe('true')
    expect(hub.textContent).not.toContain('7 / 40')
    expect(hub.textContent).toContain(growthEvoEn.growthHubPreviewEmpty)
    await act(async () => {
      fireEvent.click(within(hub).getByRole('button', { name: growthEvoEn.growthHubEvolveGlobalBtn }))
    })
    expect(evolveGrowthGlobal).toHaveBeenCalledTimes(1)
    expect(within(hub).getByRole('status').textContent).toContain(en.growthEvolveNoChange)
  })
})

describe('CompanionSettings -> Growth Appendix: zero duplicates, auto-evolution validation, and empty states', () => {
  it('renders each growth impression exactly once, validates 10-500 cadence, toggles auto-evolution, and enables global evolve without evolutionSessionId', async () => {
    const t1 = makeTrait({
      id: 'g-u1',
      text: '一起排查 bug 时先给结论再附日志定位',
      source: 'cross-surface',
      layer: 'trait',
      evidenceMemoryIds: ['mem-1'],
      evidenceStatus: 'grounded',
    })
    const t2 = makeTrait({
      id: 'g-u2',
      text: '周末聊天可以多一点轻松玩笑',
      source: '用户界面直接编辑的模拟特征；非真实经历',
      layer: 'pattern',
    })
    const t3 = makeTrait({
      id: 'g-u3',
      text: '遇到复杂话题，习惯先给简短结论，再按对方的兴趣逐步展开。',
      source: '插件内置初始模拟设定',
    })
    const persona = makePersonaWithMeta([t1, t2, t3], {
      growthAutoEvolveEnabled: true,
      growthAutoEvolveEvery: 30,
      growthTurnsSinceLastEvolve: 14,
    })
    const tree: PersonaTreeView = {
      roots: [],
      traits: [t1, t3],
      patterns: [t2],
      evidences: [],
      subjectiveInsights: [],
      needsReviewCount: 0,
      demotedCount: 0,
    }
    const setGrowthAutoEvolution = vi.fn(async () => {})
    const evolveGrowthGlobal = vi.fn(async () => ({ added: 2, traits: ['a', 'b'], scope: 'all' as const }))
    const onCommitted = vi.fn()

    function Harness() {
      const [drafts, setDrafts] = useState<CompanionEditDrafts>({ identity: null, style: null, trait: '', traitEdit: null })
      return (
        <CompanionSettings
          persona={persona}
          current={makeSnapshot(persona)}
          t={zhT}
          ready
          requestedSection={{ section: 'growth', token: 1 }}
          drafts={drafts}
          setDrafts={setDrafts}
          onCommitted={onCommitted}
          actions={{
            savePersona: vi.fn(async () => persona),
            setGrowthEnabled: vi.fn(async () => {}),
            addGrowth: vi.fn(async () => ({ id: 'g-new' as GrowthId, retained: true, evicted: [] })),
            editGrowth: vi.fn(async () => persona),
            removeGrowth: vi.fn(async () => persona),
            clearGrowth: vi.fn(async () => ({ removed: 3 })),
            getPersonaTree: vi.fn(async () => tree),
            evolveGrowth: vi.fn(async () => ({ added: 0, traits: [], scope: 'current' as const })),
            evolveGrowthGlobal,
            setGrowthAutoEvolution,
          }}
        />
      )
    }

    render(<Harness />)
    const growthCard = screen.getByRole('region', { name: zh.growth })
    await waitFor(() => {
      expect(growthCard.querySelector('[data-persona-tree-healthy="true"]')).not.toBeNull()
    })

    // Zero duplicate rendering: each of the 3 impressions appears ONCE, never twice!
    expect(within(growthCard).getAllByText(t1.text)).toHaveLength(1)
    expect(within(growthCard).getAllByText(t2.text)).toHaveLength(1)
    expect(within(growthCard).getAllByText(t3.text)).toHaveLength(1)
    expect(within(growthCard).getByText(growthEvoZh.growthOriginEvolved)).toBeTruthy()
    expect(within(growthCard).getByText(growthEvoZh.growthOriginManual)).toBeTruthy()
    expect(within(growthCard).getByText(growthEvoZh.growthOriginLegacyPreset)).toBeTruthy()
    expect(within(growthCard).getByText('基于 1 条记忆证据')).toBeTruthy()
    expect(within(growthCard).getByText(growthEvoZh.growthEvidenceGroundedBadge)).toBeTruthy()

    // Global evolve button is ENABLED even with evolutionSessionId === undefined, while current-chat button stays disabled
    const globalBtn = within(growthCard).getByRole('button', { name: growthEvoZh.growthEvolveGlobalBtn })
    const currentBtn = within(growthCard).getByRole('button', { name: zh.growthEvolve })
    expect(globalBtn).toHaveProperty('disabled', false)
    expect(currentBtn).toHaveProperty('disabled', true)

    await act(async () => { fireEvent.click(globalBtn) })
    expect(evolveGrowthGlobal).toHaveBeenCalledTimes(1)
    expect(within(growthCard).getByRole('status').textContent).toContain(zh.growthEvolved.replace('{count}', '2'))

    // Cadence validation: <10 and >500 show alert and never submit
    const cadenceInput = within(growthCard).getByRole<HTMLInputElement>('spinbutton', { name: growthEvoZh.growthAutoEveryInputAria })
    expect(cadenceInput.value).toBe('30')
    fireEvent.change(cadenceInput, { target: { value: '5' } })
    fireEvent.blur(cadenceInput)
    expect(within(growthCard).getByRole('alert').textContent).toContain(growthEvoZh.growthAutoEveryInvalid)
    expect(setGrowthAutoEvolution).not.toHaveBeenCalled()

    fireEvent.change(cadenceInput, { target: { value: '501' } })
    fireEvent.keyDown(cadenceInput, { key: 'Enter' })
    expect(within(growthCard).getByRole('alert').textContent).toContain(growthEvoZh.growthAutoEveryInvalid)
    expect(setGrowthAutoEvolution).not.toHaveBeenCalled()

    // Valid cadence (45) saves via blur/Save and updates progress readout
    fireEvent.change(cadenceInput, { target: { value: '45' } })
    await act(async () => {
      fireEvent.click(within(growthCard).getByRole('button', { name: growthEvoZh.growthAutoSaveBtn }))
    })
    expect(setGrowthAutoEvolution).toHaveBeenCalledWith(true, 45, expect.any(AbortSignal))
    expect(growthCard.textContent).toContain('当前 14 / 45 轮')

    // Toggling auto-evolution switch off commits (false, 45)
    const autoSwitch = within(growthCard).getByRole('switch', { name: growthEvoZh.growthAutoToggleLabel })
    await act(async () => { fireEvent.click(autoSwitch) })
    expect(setGrowthAutoEvolution).toHaveBeenLastCalledWith(false, 45, expect.any(AbortSignal))
  })

  it('shows honest friendly empty state in both zh and en when growth is empty or disabled', () => {
    const emptyPersona = makePersonaWithMeta([])
    const view = render(
      <CompanionSettings
        persona={emptyPersona}
        current={makeSnapshot(emptyPersona)}
        t={zhT}
        ready
        requestedSection={{ section: 'growth', token: 1 }}
        drafts={{ identity: null, style: null, trait: '', traitEdit: null }}
        setDrafts={vi.fn()}
        onCommitted={vi.fn()}
        actions={{
          savePersona: vi.fn(async () => emptyPersona),
          addGrowth: vi.fn(async () => ({ id: 'g-1' as GrowthId, retained: true, evicted: [] })),
          evolveGrowthGlobal: vi.fn(async () => ({ added: 0, traits: [], scope: 'all' as const })),
          setGrowthAutoEvolution: vi.fn(async () => {}),
        }}
      />,
    )
    expect(screen.getByText(growthEvoZh.growthEmptyFriendly)).toBeTruthy()
    // Default fallback telemetry when optional PersonaRecord fields are omitted
    expect(screen.getByText('当前 0 / 30 轮')).toBeTruthy()
    view.unmount()

    const disabledPersona = makePersonaWithMeta([], { growthEnabled: false })
    render(
      <CompanionSettings
        persona={disabledPersona}
        current={makeSnapshot(disabledPersona)}
        t={enT}
        ready
        requestedSection={{ section: 'growth', token: 2 }}
        drafts={{ identity: null, style: null, trait: '', traitEdit: null }}
        setDrafts={vi.fn()}
        onCommitted={vi.fn()}
        actions={{
          savePersona: vi.fn(async () => disabledPersona),
          addGrowth: vi.fn(async () => ({ id: 'g-1' as GrowthId, retained: true, evicted: [] })),
          evolveGrowthGlobal: vi.fn(async () => ({ added: 0, traits: [], scope: 'all' as const })),
          setGrowthAutoEvolution: vi.fn(async () => {}),
        }}
      />,
    )
    expect(screen.getByText(growthEvoEn.growthDisabledEmptyHint)).toBeTruthy()
    expect(screen.getByRole('button', { name: growthEvoEn.growthEvolveGlobalBtn })).toHaveProperty('disabled', true)
  })
})

describe('CSS token purity & locale copy hygiene gates', () => {
  it('enforces --dsw-* purity, corner-shape: round on circular rules, and zero orphan leading-dot ::before meta separators', () => {
    const cssFiles = [
      resolve(import.meta.dirname, '../src/client/MemoryManagement.module.css'),
      resolve(import.meta.dirname, '../src/client/CompanionPersonaInsights.module.css'),
      resolve(import.meta.dirname, '../src/client/GrowthEvolution.module.css'),
    ]
    for (const file of cssFiles) {
      const source = readFileSync(file, 'utf8')
      expect(source, file).not.toMatch(/#[0-9a-fA-F]{3,8}\b/u)
      expect(source, file).not.toMatch(/\brgba?\s*\(/iu)
      expect(source, file).not.toMatch(/\bhsla?\s*\(/iu)
      expect(source, file).not.toMatch(/\bbackdrop-filter\s*:/iu)
      expect(source, file).not.toMatch(/\btransition\s*:\s*all\b/iu)
      expect(source, file).not.toMatch(/(?:evolutionMeta|evolutionRecordMeta|reviewItemMeta|metaLine)[^\n{]*::before/u)
      const roundBlocks = [...source.matchAll(/\{[^{}]*border-radius\s*:\s*(?:50%|999px)[^{}]*\}/gu)]
      if (file.endsWith('CompanionPersonaInsights.module.css')) {
        expect(source).not.toMatch(/\.(?:reviewItemMeta|postureConstraintItem)[^\n{]*::after/u)
      } else if (file.endsWith('MemoryManagement.module.css')) {
        expect(source).not.toMatch(/\.(?:evolutionMeta|evolutionRecordMeta)[^\n{]*::(?:before|after)/u)
      } else {
        expect(source).not.toMatch(/\.metaLine[^\n{]*::(?:before|after)/u)
      }
      for (const [block] of roundBlocks) {
        expect(block, file).toMatch(/corner-shape\s*:\s*round\s*;/u)
      }
    }
    const mgmtCss = readFileSync(cssFiles[0]!, 'utf8')
    expect(mgmtCss).toMatch(/@media\s*\(pointer:\s*coarse\)/u)
    expect(mgmtCss).toMatch(/min-height\s*:\s*36px/u)
    const evoCss = readFileSync(cssFiles[2]!, 'utf8')
    expect(evoCss).toMatch(/@media\s*\(pointer:\s*coarse\)/u)
    expect(evoCss).toMatch(/min-height\s*:\s*36px/u)
  })

  it('keeps 1:1 zh/en parity, unified persona layer nouns, and zero EN em-dashes across persona & growth evolution locales', () => {
    expect(Object.keys(personaUiZh).sort()).toEqual(Object.keys(personaUiEn).sort())
    expect(Object.keys(growthEvoZh).sort()).toEqual(Object.keys(growthEvoEn).sort())
    expect(Object.values(personaUiEn).join('\n')).not.toContain('—')
    expect(Object.values(growthEvoEn).join('\n')).not.toContain('—')
    expect(Object.values(growthEvoZh).join('\n')).not.toMatch(/进入模型上下文|主会话|她|主人|大肥鱼|状态注入|派生量|模拟/u)
    expect(personaUiZh.personaTreeLayerTrait).toBe('特质')
    expect(personaUiZh.personaTreeLayerPattern).toBe('规律')
    expect(personaUiZh.personaTreeLayerEvidence).toBe('证据')
    expect(personaUiZh.personaTreeStreamInsight).toBe('主观洞察')
    expect(personaUiZh.personaTreeHealthySummary).toContain('特质 {traits} · 规律 {patterns} · 证据 {evidences}')
    expect(Object.values(personaUiZh).join('\n')).not.toMatch(/特征|习惯模式|观察依据|相处洞察/u)

    const evolutionKeys = [
      'evolutionImpact',
      'evolutionProduced',
      'evolutionBefore',
      'evolutionNoNewRecords',
      'evolutionUnresolvedRecords',
    ] as const
    for (const key of evolutionKeys) {
      expect(zh[key].length).toBeGreaterThan(0)
      expect(en[key].length).toBeGreaterThan(0)
      expect(en[key]).not.toContain('—')
    }
  })

  it('aborts prior in-flight saveGrowthAutoEvolution on re-entry and on unmount without calling onCommitted', async () => {
    const persona = makePersonaWithMeta([], {
      growthAutoEvolveEnabled: true,
      growthAutoEvolveEvery: 30,
      growthTurnsSinceLastEvolve: 5,
    })
    const calls: { signal: AbortSignal; resolve: () => void }[] = []
    const setGrowthAutoEvolution = vi.fn((_enabled: boolean, _every: number, signal: AbortSignal) => (
      new Promise<void>((resolve) => {
        calls.push({ signal, resolve })
      })
    ))
    const onCommitted = vi.fn()

    const savePersona = vi.fn(async () => persona)
    const addGrowth = vi.fn(async () => ({ id: 'g-new' as GrowthId, retained: true, evicted: [] }))

    function Harness({ canAddGrowth }: { readonly canAddGrowth: boolean }) {
      const [drafts, setDrafts] = useState<CompanionEditDrafts>({ identity: null, style: null, trait: '', traitEdit: null })
      return (
        <CompanionSettings
          persona={persona}
          current={makeSnapshot(persona)}
          t={zhT}
          ready
          requestedSection={{ section: 'growth', token: 1 }}
          drafts={drafts}
          setDrafts={setDrafts}
          onCommitted={onCommitted}
          actions={{
            savePersona,
            ...(canAddGrowth ? { addGrowth } : {}),
            setGrowthAutoEvolution,
          }}
        />
      )
    }

    const view = render(<Harness canAddGrowth />)
    const triggerToggle = (): void => {
      const growthCard = screen.getByRole('region', { name: zh.growth })
      fireEvent.click(within(growthCard).getByRole('switch', { name: growthEvoZh.growthAutoToggleLabel }))
    }

    // 1. Start first save, remount control bar while CompanionSettings stays mounted, and re-enter -> aborts #1
    triggerToggle()
    expect(calls).toHaveLength(1)
    expect(calls[0]!.signal.aborted).toBe(false)

    view.rerender(<Harness canAddGrowth={false} />)
    view.rerender(<Harness canAddGrowth />)
    fireEvent.click(screen.getByRole('tab', { name: zh.companionSectionGrowth }))
    triggerToggle()
    expect(calls).toHaveLength(2)
    expect(calls[0]!.signal.aborted).toBe(true)
    expect(calls[1]!.signal.aborted).toBe(false)

    // Settling the aborted first call must NOT invoke onCommitted
    await act(async () => { calls[0]!.resolve(); await Promise.resolve() })
    expect(onCommitted).not.toHaveBeenCalled()

    // Settling the active second call invokes onCommitted once
    await act(async () => { calls[1]!.resolve(); await Promise.resolve() })
    expect(onCommitted).toHaveBeenCalledTimes(1)

    // 2. Unmounting while a save is in flight aborts its signal and blocks onCommitted when settled
    triggerToggle()
    expect(calls).toHaveLength(3)
    expect(calls[2]!.signal.aborted).toBe(false)
    view.unmount()
    expect(calls[2]!.signal.aborted).toBe(true)

    await act(async () => { calls[2]!.resolve(); await Promise.resolve() })
    expect(onCommitted).toHaveBeenCalledTimes(1)
  })
})
