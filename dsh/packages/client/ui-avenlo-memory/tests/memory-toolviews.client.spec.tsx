// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { useCallback, useState } from 'react'
import { Context, Service } from '@deepseek-ai/cordis'
import { LocaleRuntime } from '@deepseek-ai/dsh-client-locale/client'
import { SlotRegistry } from '@deepseek-ai/dsh-client-ui-renderer/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { TypertRemoteContribution } from '@deepseek-ai/dsh-typert-protocol'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { MemoryToolChip } from '../src/client/MemoryToolChip.tsx'
import { MEMORY_TOOLVIEW_MAP } from '../src/client/memory-toolviews.tsx'
import { COMPANION_QQ_TOOLVIEW_MAP } from '../src/client/companion-qq-toolviews.tsx'
import { inject as mountInject, mountMemoryUi } from '../src/client/mount.ts'
import { en, NS, zh, type MemoryKey } from '../src/client/locales.ts'
import { extractToolErrorMessage, type ToolBlockLike, type UseDisclosureLike } from '../src/client/toolview-locales.ts'

afterEach(() => {
  cleanup()
})

function makeTranslator(dict: Readonly<Record<string, string>>) {
  return (key: MemoryKey, params?: Record<string, string | number>): string => {
    let text = dict[key] ?? key
    if (params !== undefined) {
      for (const [k, v] of Object.entries(params)) {
        text = text.replaceAll(`{${k}}`, String(v))
      }
    }
    return text
  }
}

const tZh = makeTranslator(zh)
const tEn = makeTranslator(en)

function makeArgs(record: Readonly<Record<string, unknown>>): ToolBlockLike['args'] {
  return {
    text: key => (typeof record[key] === 'string' ? record[key] : undefined),
    value: key => (typeof record[key] === 'string' ? undefined : record[key]),
    keys: () => Object.keys(record),
  }
}

function createTestDisclosure(): { readonly hook: UseDisclosureLike; readonly toggles: ReturnType<typeof vi.fn> } {
  const toggles = vi.fn()
  const hook: UseDisclosureLike = () => {
    const [expanded, setExpanded] = useState(false)
    const toggle = useCallback(() => {
      toggles()
      setExpanded(prev => !prev)
    }, [])
    return { expanded, setExpanded, toggle }
  }
  return { hook, toggles }
}

function requireToolView<T>(map: Readonly<Record<string, T>>, key: string): T {
  const comp = map[key]
  if (comp === undefined) throw new Error(`Missing toolview component for ${key}`)
  return comp
}

function expandCard(container: HTMLElement): void {
  const row = container.querySelector<HTMLElement>('[data-disclosure-row][role="button"]')
  expect(row).not.toBeNull()
  if (row !== null) fireEvent.click(row)
}

describe('Upgraded MemoryToolChip lifecycle, forget count, search empty/error, and inspect', () => {
  const sid = 'sess-chip' as SessionId

  it('renders preparing and running shimmer states instead of returning null', () => {
    const { container, rerender } = render(
      <MemoryToolChip
        phase="preparing"
        toolName="avenlo_memory_search"
        sessionId={sid}
        t={tZh}
        undoMemoryWrite={vi.fn(async () => {})}
        block={{ args: makeArgs({ query: '咖啡偏好' }) }}
      />,
    )
    expect(container.querySelector('[data-avenlo-tool-card="avenlo_memory_search"]')?.getAttribute('data-status')).toBe('preparing')
    expect(container.querySelector('[data-shimmer="true"]')).not.toBeNull()
    expect(screen.getByText('准备中')).toBeTruthy()
    expect(screen.getAllByText('咖啡偏好').length).toBeGreaterThanOrEqual(1)

    rerender(
      <MemoryToolChip
        phase="start"
        toolName="avenlo_memory_remember"
        sessionId={sid}
        t={tZh}
        undoMemoryWrite={vi.fn(async () => {})}
        block={{ args: makeArgs({ text: '喜欢乌龙茶' }) }}
      />,
    )
    expect(container.querySelector('[data-avenlo-tool-card="avenlo_memory_remember"]')?.getAttribute('data-status')).toBe('running')
    expect(screen.getByText('执行中')).toBeTruthy()
  })

  it('renders honest error, stopped, cancelled, and discarded states without claiming success or offering undo', () => {
    const { container, rerender } = render(
      <MemoryToolChip
        phase="result"
        toolName="avenlo_memory_remember"
        sessionId={sid}
        t={tZh}
        undoMemoryWrite={vi.fn(async () => {})}
        block={{
          args: makeArgs({ text: '禁止保存的测试' }),
          isError: true,
          content: [{ type: 'text', text: 'memory: 原话与正文不匹配，未写入。' }],
        }}
      />,
    )
    expect(container.querySelector('[data-avenlo-tool-card]')?.getAttribute('data-status')).toBe('error')
    expect(screen.getByText('失败')).toBeTruthy()
    expect(screen.queryByRole('button', { name: zh.memoryChipUndo })).toBeNull()
    expandCard(container)
    expect(screen.getByRole('alert').textContent).toContain('原话与正文不匹配')

    rerender(
      <MemoryToolChip
        phase="result"
        toolName="avenlo_memory_remember"
        sessionId={sid}
        t={tZh}
        undoMemoryWrite={vi.fn(async () => {})}
        block={{
          args: makeArgs({ text: '被中断的写入' }),
          isError: true,
          error: { name: 'AbortError', code: 'interrupted', reason: '用户已停止本轮回复' },
        }}
      />,
    )
    expect(container.querySelector('[data-avenlo-tool-card]')?.getAttribute('data-status')).toBe('stopped')
    expect(screen.getByText('已中断')).toBeTruthy()

    rerender(
      <MemoryToolChip
        phase="result"
        toolName="avenlo_memory_remember"
        sessionId={sid}
        t={tZh}
        undoMemoryWrite={vi.fn(async () => {})}
        block={{
          args: makeArgs({ text: '低价值噪声' }),
          content: [{ type: 'text', text: JSON.stringify({ discarded: true, decision: 'discard_noise', reasons: ['噪声过短'] }) }],
        }}
      />,
    )
    expect(container.querySelector('[data-avenlo-tool-card]')?.getAttribute('data-status')).toBe('stopped')
    expect(screen.getByText('已忽略')).toBeTruthy()
    expect(screen.queryByRole('button', { name: zh.memoryChipUndo })).toBeNull()

    rerender(
      <MemoryToolChip
        phase="result"
        toolName="avenlo_memory_correct"
        sessionId={sid}
        t={tEn}
        undoMemoryWrite={vi.fn(async () => {})}
        block={{
          args: makeArgs({ text: 'Cancelled correction' }),
          content: [{ type: 'text', text: JSON.stringify({ state: 'cancelled', cancelled: true }) }],
        }}
      />,
    )
    expect(screen.getByText('Cancelled')).toBeTruthy()
    expect(screen.queryByRole('button', { name: en.memoryChipUndo })).toBeNull()
  })

  it('reads ids array count for avenlo_memory_forget in ZH and EN and expands clean summary', () => {
    const { container, rerender } = render(
      <MemoryToolChip
        phase="result"
        toolName="avenlo_memory_forget"
        sessionId={sid}
        t={tZh}
        undoMemoryWrite={vi.fn(async () => {})}
        block={{
          args: makeArgs({ ids: ['mem-1', 'mem-2', 'mem-3'] }),
          content: [{ type: 'text', text: JSON.stringify({ forgotten: ['mem-1', 'mem-2', 'mem-3'], cancelled: false }) }],
        }}
      />,
    )
    expect(screen.getByText('遗忘 3 条记忆')).toBeTruthy()
    expandCard(container)
    expect(screen.getByText('本次共遗忘 3 条长期记忆及其关联历史。')).toBeTruthy()

    rerender(
      <MemoryToolChip
        phase="result"
        toolName="avenlo_memory_forget"
        sessionId={sid}
        t={tEn}
        undoMemoryWrite={vi.fn(async () => {})}
        block={{
          args: makeArgs({ ids: ['mem-1', 'mem-2'] }),
          content: [{ type: 'text', text: JSON.stringify({ forgotten: ['mem-1', 'mem-2'], cancelled: false }) }],
        }}
      />,
    )
    expect(screen.getByText('Forgot 2 memories')).toBeTruthy()
  })

  it('renders empty search results, wires external useDisclosure, and invokes inspect callback', () => {
    const { hook, toggles } = createTestDisclosure()
    const inspect = vi.fn()
    const { container } = render(
      <MemoryToolChip
        phase="result"
        toolName="avenlo_memory_search"
        sessionId={sid}
        t={tZh}
        useDisclosure={hook}
        inspect={inspect}
        undoMemoryWrite={vi.fn(async () => {})}
        block={{
          args: makeArgs({ query: '不存在的记忆' }),
          content: [{ type: 'text', text: JSON.stringify({ records: [], note: '无痕模式下不召回历史记忆。' }) }],
        }}
      />,
    )
    expect(screen.getByText('未找到相关记忆')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '查看调用' }))
    expect(inspect).toHaveBeenCalledTimes(1)
    expandCard(container)
    expect(toggles).toHaveBeenCalledTimes(1)
    expect(screen.getByText('无痕模式下不召回历史记忆。')).toBeTruthy()
  })
})

describe('All 7 extended memory toolviews in memory-toolviews.tsx', () => {
  it('renders avenlo_memory_index with topic buckets and health score without raw JSON', () => {
    const Comp = MEMORY_TOOLVIEW_MAP['avenlo_memory_index']
    expect(Comp).toBeDefined()
    if (Comp === undefined) return
    const { container } = render(
      <Comp
        phase="result"
        toolName="avenlo_memory_index"
        t={tZh}
        block={{
          args: makeArgs({ domain: 'project' }),
          content: [{
            type: 'text',
            text: JSON.stringify({
              activeCount: 14,
              bucketCount: 2,
              health: { score: 94, grade: 'healthy' },
              buckets: [
                { bucket: '架构约定', domain: 'project', count: 8, coreCount: 3, hint: 'pnpm · Vitest · oxlint' },
                { bucket: '常见坑点', domain: 'project', count: 6, coreCount: 1, hint: 'Windows 路径与 UTF-16 截断' },
              ],
            }),
          }],
        }}
      />,
    )
    expect(screen.getByText('14 条记忆 · 2 个主题 · 健康度 94%')).toBeTruthy()
    expandCard(container)
    expect(screen.getByText('架构约定')).toBeTruthy()
    expect(container.textContent).not.toContain('"bucketCount"')
  })

  it('renders draft, review, recent_note, study_review, experience, and propose cleanly without internal jargon or UUIDs', () => {
    // 1. avenlo_memory_draft
    const Draft = requireToolView(MEMORY_TOOLVIEW_MAP, 'avenlo_memory_draft')
    const draftView = render(
      <Draft
        phase="result"
        toolName="avenlo_memory_draft"
        t={tZh}
        block={{
          args: makeArgs({ category: 'user_fact', text: '平时喜欢喝美式咖啡', detail: '用户口述', nature: 'reported', source_seq: 42 }),
          content: [{ type: 'text', text: JSON.stringify({ state: 'draft', draft: { id: 'draft-uuid-99', text: '平时喜欢喝美式咖啡', category: 'user_fact' } }) }],
        }}
      />,
    )
    expect(screen.getByText('待确认草稿')).toBeTruthy()
    expect(screen.getByText('平时喜欢喝美式咖啡')).toBeTruthy()
    expandCard(draftView.container)
    expect(draftView.container.textContent).not.toContain('source_seq')
    expect(draftView.container.textContent).not.toContain('reported')
    cleanup()

    // 2. avenlo_memory_review
    const Review = requireToolView(MEMORY_TOOLVIEW_MAP, 'avenlo_memory_review')
    const reviewView = render(
      <Review
        phase="result"
        toolName="avenlo_memory_review"
        t={tZh}
        block={{
          args: makeArgs({ ids: ['uuid-a', 'uuid-b', 'uuid-c'] }),
          content: [{ type: 'text', text: JSON.stringify({ approve: ['uuid-a', 'uuid-b'], reject: ['uuid-c'] }) }],
        }}
      />,
    )
    expect(screen.getByText('批准 2 · 拒绝 1')).toBeTruthy()
    expandCard(reviewView.container)
    expect(reviewView.container.textContent).not.toContain('uuid-a')
    cleanup()

    // 3. avenlo_recent_note
    const Note = requireToolView(MEMORY_TOOLVIEW_MAP, 'avenlo_recent_note')
    const noteView = render(
      <Note
        phase="result"
        toolName="avenlo_recent_note"
        t={tZh}
        block={{
          args: makeArgs({ text: '已完成虚拟列表基准核对', detail: '本轮工作进展', sharing: 'shared', memory_ids: ['m-uuid-1'], source_seq: 18 }),
          content: [{ type: 'text', text: JSON.stringify({ retained: 'note-uuid-1', sharing: 'shared' }) }],
        }}
      />,
    )
    expect(screen.getByText('跨会话共享')).toBeTruthy()
    expect(screen.getByText('已完成虚拟列表基准核对')).toBeTruthy()
    expandCard(noteView.container)
    expect(noteView.container.textContent).not.toContain('memory_ids')
    expect(noteView.container.textContent).not.toContain('source_seq')
    cleanup()

    // 4. avenlo_memory_study_review
    const Study = requireToolView(MEMORY_TOOLVIEW_MAP, 'avenlo_memory_study_review')
    const studyView = render(
      <Study
        phase="result"
        toolName="avenlo_memory_study_review"
        t={tZh}
        block={{
          args: makeArgs({ id: 'study-uuid-77', rating: 3, source_seq: 9 }),
          content: [{
            type: 'text',
            text: JSON.stringify({
              id: 'study-uuid-77',
              mastery: 'mastered',
              promotedToMastered: true,
              nextReviewAt: '2027-01-15T08:00:00.000Z',
              stabilityDays: 14.5,
              reps: 4,
            }),
          }],
        }}
      />,
    )
    expect(screen.getByText('已晋升已掌握')).toBeTruthy()
    expandCard(studyView.container)
    expect(studyView.container.textContent).toContain('良好')
    expect(studyView.container.textContent).not.toContain('study-uuid-77')
    expect(studyView.container.textContent).not.toContain('2027-01-15T08:00:00.000Z')
    cleanup()

    // 5. avenlo_memory_experience
    const Exp = requireToolView(MEMORY_TOOLVIEW_MAP, 'avenlo_memory_experience')
    const expView = render(
      <Exp
        phase="result"
        toolName="avenlo_memory_experience"
        t={tEn}
        block={{
          args: makeArgs({ action: 'list' }),
          content: [{
            type: 'text',
            text: JSON.stringify({
              candidates: [
                { id: '1:2:3', callId: 'call_secret_99', toolName: 'bash', text: 'Fixed flaky vitest timeout', allowsShared: true },
              ],
            }),
          }],
        }}
      />,
    )
    expect(screen.getByText('1 candidates')).toBeTruthy()
    expandCard(expView.container)
    expect(screen.getByText('Fixed flaky vitest timeout')).toBeTruthy()
    expect(expView.container.textContent).not.toContain('call_secret_99')
    expect(expView.container.textContent).not.toContain('1:2:3')
    cleanup()

    // 6. avenlo_memory_propose
    const Propose = requireToolView(MEMORY_TOOLVIEW_MAP, 'avenlo_memory_propose')
    const propView = render(
      <Propose
        phase="result"
        toolName="avenlo_memory_propose"
        t={tZh}
        block={{
          args: makeArgs({ text: '避免在 CSS 中使用嵌套选择器', category: 'user_fact', domain: 'project', topic: '样式规范' }),
          content: [{ type: 'text', text: JSON.stringify({ proposal_id: 'sp_deadbeef1234', trust_tier: 'T2_CONSOLIDATED', queued: true }) }],
        }}
      />,
    )
    expect(screen.getByText('已入待审')).toBeTruthy()
    expandCard(propView.container)
    expect(propView.container.textContent).toContain('项目')
    expect(propView.container.textContent).not.toContain('sp_deadbeef1234')
    expect(propView.container.textContent).not.toContain('T2_CONSOLIDATED')
  })
})

describe('All 9 companion and 2 QQ toolviews in companion-qq-toolviews.tsx', () => {
  it('parses avenlo_companion_get DSL and strips simulated=true and growth UUIDs', () => {
    const Comp = requireToolView(COMPANION_QQ_TOOLVIEW_MAP, 'avenlo_companion_get')
    const { container } = render(
      <Comp
        phase="result"
        toolName="avenlo_companion_get"
        t={tZh}
        block={{
          content: [{
            type: 'text',
            text: [
              '[companion] simulated=true',
              'persona: name=大肥鱼 | silent=false | proactivity=60 | growthEnabled=true',
              'growth (1):',
              '- [g_12345678-aaaa] w=80 pinned 先给结论再解释',
              'mood: 轻快 (energy=0.7, warmth=0.6, calm=0.8) | reason=刚刚修完一个 bug',
              'vitals: 精神不错 (hunger=0.2, thirst=0.1, sleepiness=0.1)',
              'posture: 简洁 | constraints=少铺垫',
            ].join('\n'),
          }],
        }}
      />,
    )
    expect(screen.getByText('大肥鱼 · 轻快 · 1 条')).toBeTruthy()
    expandCard(container)
    expect(screen.getByText('先给结论再解释')).toBeTruthy()
    expect(container.textContent).not.toContain('simulated=true')
    expect(container.textContent).not.toContain('g_12345678-aaaa')
  })

  it('renders profile_set, growth, mood, vitals, posture, life, body, todo, qq_list_contacts, and qq_send cleanly', () => {
    // 1. profile_set (cancelled)
    const Profile = requireToolView(COMPANION_QQ_TOOLVIEW_MAP, 'avenlo_companion_profile_set')
    const profView = render(
      <Profile
        phase="result"
        toolName="avenlo_companion_profile_set"
        t={tZh}
        block={{
          args: makeArgs({ name: '小肥鱼', playfulness: 75 }),
          content: [{ type: 'text', text: JSON.stringify({ cancelled: true, persona: { name: '大肥鱼' } }) }],
        }}
      />,
    )
    expect(screen.getByText('已取消')).toBeTruthy()
    expect(screen.getByText('搭子名称、调皮程度')).toBeTruthy()
    expect(profView.container.textContent).not.toContain('"cancelled"')
    cleanup()

    // 2. growth
    const Growth = requireToolView(COMPANION_QQ_TOOLVIEW_MAP, 'avenlo_companion_growth')
    const growthView = render(
      <Growth
        phase="result"
        toolName="avenlo_companion_growth"
        t={tZh}
        block={{
          args: makeArgs({ action: 'add', text: '遇到报错先看第一行堆栈', layer: 'pattern', source_seq: 12, evidence_memory_ids: ['m-1'] }),
          content: [{ type: 'text', text: JSON.stringify({ id: 'g-1', retained: true, revision: 9, growth: [{ id: 'g-1' }] }) }],
        }}
      />,
    )
    expect(screen.getByText('新增')).toBeTruthy()
    expandCard(growthView.container)
    expect(growthView.container.textContent).toContain('行为模式')
    expect(growthView.container.textContent).not.toContain('source_seq')
    expect(growthView.container.textContent).not.toContain('evidence_memory_ids')
    cleanup()

    // 3. mood
    const Mood = requireToolView(COMPANION_QQ_TOOLVIEW_MAP, 'avenlo_companion_mood')
    const moodView = render(
      <Mood
        phase="result"
        toolName="avenlo_companion_mood"
        t={tZh}
        block={{
          args: makeArgs({ label: '开心', reason: '任务顺利通过', energy_delta: 0.15, warmth_delta: 0.1 }),
          content: [{ type: 'text', text: JSON.stringify({ label: '开心', reason: '任务顺利通过', current: { energy: 0.75, warmth: 0.65, calm: 0.7 } }) }],
        }}
      />,
    )
    expandCard(moodView.container)
    expect(moodView.container.textContent).toContain('活力 +15%')
    expect(moodView.container.textContent).not.toContain('0.15')
    cleanup()

    // 4. vitals
    const Vitals = requireToolView(COMPANION_QQ_TOOLVIEW_MAP, 'avenlo_companion_vitals')
    const vitalsView = render(
      <Vitals
        phase="result"
        toolName="avenlo_companion_vitals"
        t={tZh}
        block={{
          args: makeArgs({ event: 'ate' }),
          content: [{ type: 'text', text: JSON.stringify({ label: '元气满满', current: { hunger: 0.1, thirst: 0.2, sleepiness: 0.15 } }) }],
        }}
      />,
    )
    expect(screen.getByText('用餐 · 元气满满')).toBeTruthy()
    expandCard(vitalsView.container)
    expect(vitalsView.container.textContent).toContain('饱腹度 90%')
    cleanup()

    // 5. posture
    const Posture = requireToolView(COMPANION_QQ_TOOLVIEW_MAP, 'avenlo_companion_posture')
    const postureView = render(
      <Posture
        phase="result"
        toolName="avenlo_companion_posture"
        t={tZh}
        block={{
          args: makeArgs({ label: '严谨评审', constraints: ['先列风险', '附实证命令'] }),
          content: [{ type: 'text', text: JSON.stringify({ label: '严谨评审', constraints: ['先列风险', '附实证命令'] }) }],
        }}
      />,
    )
    expect(screen.getByText('严谨评审 · 2 条约束')).toBeTruthy()
    expandCard(postureView.container)
    expect(screen.getByText('先列风险')).toBeTruthy()
    cleanup()

    // 6. life (write) — strips simulation disclaimers
    const Life = requireToolView(COMPANION_QQ_TOOLVIEW_MAP, 'avenlo_companion_life')
    const lifeView = render(
      <Life
        phase="result"
        toolName="avenlo_companion_life"
        t={tZh}
        block={{
          args: makeArgs({ action: 'write', command: { kind: 'diary', date: '2026-12-27', text: '今天一起把 22 张工具卡全部补齐啦。' } }),
          content: [{
            type: 'text',
            text: JSON.stringify({
              saved: true,
              simulated: true,
              nature: 'role-self-report',
              truth: 'simulation_not_user_fact_or_real_experience',
              kind: 'diary',
            }),
          }],
        }}
      />,
    )
    expect(screen.getByText(/日记 · 2026-12-27/u)).toBeTruthy()
    expandCard(lifeView.container)
    expect(lifeView.container.textContent).not.toContain('role-self-report')
    expect(lifeView.container.textContent).not.toContain('simulation_not_user_fact_or_real_experience')
    cleanup()

    // 7. body — strips simulated=true DSL
    const Body = requireToolView(COMPANION_QQ_TOOLVIEW_MAP, 'avenlo_companion_body')
    const bodyView = render(
      <Body
        phase="result"
        toolName="avenlo_companion_body"
        t={tZh}
        block={{
          args: makeArgs({ action: 'get' }),
          content: [{
            type: 'text',
            text: '[companion_body] simulated=true | day=2026-12-27 | mood=平静 | phase=卵泡期(day 6)\nphysical: hunger=15%, thirst=20%\nhormones: estrogen=0.42',
          }],
        }}
      />,
    )
    expect(screen.getByText('读取状态 · 平静 · 卵泡期(day 6)')).toBeTruthy()
    expandCard(bodyView.container)
    expect(bodyView.container.textContent).not.toContain('simulated=true')
    cleanup()

    // 8. todo — clean ✓/○ checklist without id=/updatedAt=
    const Todo = requireToolView(COMPANION_QQ_TOOLVIEW_MAP, 'avenlo_companion_todo')
    const todoView = render(
      <Todo
        phase="result"
        toolName="avenlo_companion_todo"
        t={tZh}
        block={{
          args: makeArgs({ action: 'list' }),
          content: [{
            type: 'text',
            text: [
              '- [ ] id=todo-uuid-1 updatedAt=1763114400000 买咖啡豆 | dueAt=1798372800000',
              '- [x] id=todo-uuid-2 updatedAt=1763114400999 提交周报',
            ].join('\n'),
          }],
        }}
      />,
    )
    expect(screen.getByText('共 2 项（1 项待办）')).toBeTruthy()
    expandCard(todoView.container)
    expect(screen.getByText('○ 买咖啡豆')).toBeTruthy()
    expect(screen.getByText('✓ 提交周报')).toBeTruthy()
    expect(todoView.container.textContent).not.toContain('todo-uuid-1')
    expect(todoView.container.textContent).not.toContain('1763114400000')
    cleanup()

    // 9. qq_list_contacts — strips scopeKey
    const Contacts = requireToolView(COMPANION_QQ_TOOLVIEW_MAP, 'avenlo_qq_list_contacts')
    const contactsView = render(
      <Contacts
        phase="result"
        toolName="avenlo_qq_list_contacts"
        t={tZh}
        block={{
          args: makeArgs({ query: '研发' }),
          content: [{
            type: 'text',
            text: JSON.stringify({
              ok: true,
              gatewayStatus: 'connected',
              total: 2,
              conversations: [
                { targetType: 'group', targetId: '888888', displayName: '研发群', scopeKey: 'qq:group:888888' },
                { targetType: 'private', targetId: '10001', displayName: '阿陈', scopeKey: 'owner_main' },
              ],
            }),
          }],
        }}
      />,
    )
    expect(screen.getByText('2 位联系人')).toBeTruthy()
    expect(screen.getByText('已连接')).toBeTruthy()
    expandCard(contactsView.container)
    expect(screen.getByText('研发群')).toBeTruthy()
    expect(contactsView.container.textContent).not.toContain('qq:group:888888')
    expect(contactsView.container.textContent).not.toContain('owner_main')
    cleanup()

    // 10. qq_send — sent + blocked + strips scopeKey
    const QqSend = requireToolView(COMPANION_QQ_TOOLVIEW_MAP, 'avenlo_qq_send')
    const sendView = render(
      <QqSend
        phase="result"
        toolName="avenlo_qq_send"
        t={tZh}
        block={{
          args: makeArgs({ target_type: 'private', target_id: '10001', text: '晚点开会同步一下进度' }),
          content: [{
            type: 'text',
            text: JSON.stringify({
              ok: true,
              value: {
                targetType: 'private',
                targetId: '10001',
                displayName: '阿陈',
                text: '晚点开会同步一下进度',
                sentAt: 1798372800000,
                scopeKey: 'qq:private:10001',
              },
            }),
          }],
        }}
      />,
    )
    expect(screen.getByText('已发送')).toBeTruthy()
    expandCard(sendView.container)
    expect(sendView.container.textContent).toContain('阿陈')
    expect(sendView.container.textContent).not.toContain('qq:private:10001')
    expect(sendView.container.textContent).not.toContain('1798372800000')

    sendView.rerender(
      <QqSend
        phase="result"
        toolName="avenlo_qq_send"
        t={tEn}
        block={{
          args: makeArgs({ target_type: 'group', target_id: '888888', text: 'Ping group' }),
          content: [{ type: 'text', text: JSON.stringify({ ok: false, code: 'CONFIRMATION_REQUIRED', message: 'Not allowlisted' }) }],
        }}
      />,
    )
    expect(screen.getByText('Blocked')).toBeTruthy()
    expect(sendView.container.querySelector('[data-avenlo-tool-card]')?.getAttribute('data-status')).toBe('stopped')
  })
})

describe('mountMemoryUi registers all 22 tool.call.toolview entries cleanly', () => {
  const EXPECTED_22_TOOLS = [
    'avenlo_memory_search',
    'avenlo_memory_remember',
    'avenlo_memory_correct',
    'avenlo_memory_forget',
    'avenlo_memory_index',
    'avenlo_memory_draft',
    'avenlo_memory_review',
    'avenlo_recent_note',
    'avenlo_memory_study_review',
    'avenlo_memory_experience',
    'avenlo_memory_propose',
    'avenlo_companion_get',
    'avenlo_companion_profile_set',
    'avenlo_companion_growth',
    'avenlo_companion_mood',
    'avenlo_companion_vitals',
    'avenlo_companion_posture',
    'avenlo_companion_life',
    'avenlo_companion_body',
    'avenlo_companion_todo',
    'avenlo_qq_list_contacts',
    'avenlo_qq_send',
  ] as const

  it('registers every tool name on tool.call.toolview and removes all 22 on dispose', async () => {
    const ctx = new Context()
    const contributions: TypertRemoteContribution[] = [
      { package: '@deepseek-ai/dsh-avenlo-memory', descriptors: [] },
    ]
    ctx.provide('sessions', { binding: vi.fn(), subagentAddress: vi.fn() } as never)
    class MockRemote extends Service {
      constructor() { super(ctx, 'remote') }
      async $mount() { return async () => {} }
    }
    new MockRemote()
    ctx.provide('remote:avenloMemory', {
      review: vi.fn(),
      overview: vi.fn(),
      ownerOverview: vi.fn(),
      prepareOwner: vi.fn(),
      commitOwner: vi.fn(),
      cancelOwner: vi.fn(),
      requestReview: vi.fn(),
    } as never)
    ctx.provide('locale', new LocaleRuntime(ctx))
    class MockResources extends Service {
      constructor() { super(ctx, 'resources') }
      register = vi.fn(() => vi.fn())
    }
    new MockResources()
    await ctx.plugin(SlotRegistry)
    ctx.slots.register({
      name: 'root',
      children: {
        'conversation.session.header.utilities': { kind: 'list', scope: 'session' },
        main: { kind: 'keyed', scope: 'root' },
        'sidebar.panellist': { kind: 'list', scope: 'root' },
        'tool.call.toolview': { kind: 'keyed', scope: 'session' },
      },
    } as never, () => null)

    try {
      const fiber = ctx.plugin({ inject: [...mountInject], apply: c => mountMemoryUi(c, contributions) })
      await fiber
      const entries = ctx.slots.entriesOfSlot('tool.call.toolview')
      const registeredKeys = entries.map(entry => entry.options.key).sort()
      expect(registeredKeys).toEqual([...EXPECTED_22_TOOLS].sort())
      for (const entry of entries) {
        expect(entry.locale).toBe(NS)
        if (entry.inject !== undefined) {
          const injected = Reflect.apply(entry.inject, undefined, ['sess-locale-check' as SessionId]) as Record<string, unknown>
          expect(injected).not.toHaveProperty('t')
        }
      }

      await fiber.dispose()
      expect(ctx.slots.entriesOfSlot('tool.call.toolview')).toHaveLength(0)
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('re-renders memoized toolviews immediately when reactive t switches from ZH to EN', () => {
    const CompanionGet = requireToolView(COMPANION_QQ_TOOLVIEW_MAP, 'avenlo_companion_get')
    const sharedBlock: ToolBlockLike = {
      content: [{
        type: 'text',
        text: JSON.stringify({
          persona: { name: 'Avenlo', growth: [{ text: 'Prefer concise updates' }] },
          current: { mood: { label: 'Calm' }, silent: true },
        }),
      }],
    }
    const { rerender } = render(
      <CompanionGet phase="result" toolName="avenlo_companion_get" t={tZh} block={sharedBlock} />,
    )
    expect(screen.getByText('读取搭子状态')).toBeTruthy()
    expect(screen.getByText('Avenlo · Calm · 静默勿扰 · 1 条')).toBeTruthy()

    rerender(
      <CompanionGet phase="result" toolName="avenlo_companion_get" t={tEn} block={sharedBlock} />,
    )
    expect(screen.getByText('Companion state')).toBeTruthy()
    expect(screen.getByText('Avenlo · Calm · Silent · 1')).toBeTruthy()
  })
})

describe('extractToolErrorMessage seals raw JSON, UUIDs, and 64-char hex hashes', () => {
  const UUID = '123e4567-e89b-12d3-a456-426614174000'
  const HASH64 = 'a'.repeat(64)

  it('returns fallback with zero raw JSON or UUID for JSON error objects without message/error/reason', () => {
    const jsonPayload = JSON.stringify({ ok: false, code: 'ERR', id: UUID })
    const result = extractToolErrorMessage(
      { isError: true, content: [{ type: 'text', text: jsonPayload }] },
      'Operation failed',
    )
    expect(result).toBe('Operation failed')
    expect(result).not.toContain('{')
    expect(result).not.toContain(UUID)

    const IndexView = requireToolView(MEMORY_TOOLVIEW_MAP, 'avenlo_memory_index')
    const view = render(
      <IndexView
        phase="result"
        toolName="avenlo_memory_index"
        t={tEn}
        block={{ isError: true, content: [{ type: 'text', text: jsonPayload }] }}
      />,
    )
    expandCard(view.container)
    expect(view.container.textContent).toContain('Tool execution failed. Expand for details or retry.')
    expect(view.container.textContent).not.toContain('{')
    expect(view.container.textContent).not.toContain(UUID)
  })

  it('extracts parsed.reason, blocks raw JSON arrays/fragments, and strips UUIDs and 64-char hex hashes', () => {
    expect(extractToolErrorMessage(
      { isError: true, content: [{ type: 'text', text: JSON.stringify({ ok: false, reason: `Denied ${UUID} ${HASH64}` }) }] },
      'Fallback error',
    )).toBe('Denied')

    expect(extractToolErrorMessage(
      { isError: true, content: [{ type: 'text', text: JSON.stringify({ message: UUID }) }] },
      'Fallback error',
    )).toBe('Fallback error')

    expect(extractToolErrorMessage(
      { isError: true, content: [{ type: 'text', text: '[{"code":"ERR"}]' }] },
      'Fallback error',
    )).toBe('Fallback error')

    expect(extractToolErrorMessage(
      { isError: true, content: [{ type: 'text', text: '{"truncated": true' }] },
      'Fallback error',
    )).toBe('Fallback error')

    expect(extractToolErrorMessage(
      { isError: true, error: { reason: `Record ${UUID} missing (${HASH64})` } },
      'Fallback error',
    )).toBe('Record missing ()')
  })
})
