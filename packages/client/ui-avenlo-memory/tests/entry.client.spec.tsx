// @vitest-environment jsdom
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import entryCss from '../src/client/MemoryEntry.module.css'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import type { MemoryId } from '@deepseek-ai/dsh-avenlo-memory/types'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { MemoryEntry, type MemoryEntryProps } from '../src/client/MemoryEntry.tsx'
import { CompanionPage } from '../src/client/CompanionPage.tsx'
import { PersonalTodos } from '../src/client/PersonalTodos.tsx'
import type { CompanionPageProps } from '../src/client/CompanionPage.tsx'
import type { MemoryOwnerCommand, MemoryOwnerPlan } from '@deepseek-ai/dsh-avenlo-memory/types'
import type { GrowthId, PersonaRecord, PersonaUpdate } from '@deepseek-ai/dsh-avenlo-companion/types'
import { en, zh, type MemoryKey } from '../src/client/locales.ts'
import { companionDiaryZh } from '../src/client/companion-diary-locales.ts'
import { formatCompanionSaveError, formatFriendlyMemoryError } from '../src/client/ui-helpers.ts'
import type { CompanionPageView, MemoryPageView } from '../src/client/types.ts'
import { lifestyleFixture } from './lifestyle-fixture.ts'

afterEach(() => { cleanup(); window.sessionStorage.clear() })

async function renderOwnerSettings(props: CompanionPageProps, section?: string) {
  const view = render(<CompanionPage {...props} />)
  fireEvent.click(screen.getByRole('button', { name: zh.openCompanionSettings }))
  if (section) fireEvent.click(await screen.findByRole('tab', { name: section }))
  else await screen.findByRole('textbox', { name: '搭子名称' })
  return view
}

function styleContaining(style: object): unknown { return expect.objectContaining(style) }

function requestForget(): void {
  fireEvent.click(screen.getByRole('button', { name: zh.recordUiMoreActions }))
  fireEvent.click(screen.getByRole('menuitem', { name: zh.forget }))
  expect(screen.queryByRole('menuitem', { name: zh.forget })).toBeNull()
}

function requestCorrect(): void {
  fireEvent.click(screen.getByRole('button', { name: zh.recordUiMoreActions }))
  fireEvent.click(screen.getByRole('menuitem', { name: '更正' }))
  expect(screen.queryByRole('menuitem', { name: '更正' })).toBeNull()
}

it('mounts the same-owner lifestyle resource under the owner page she tab', async () => {
  const f = ownerFixture(data(false)), view = lifestyleFixture(), addresses: string[] = []
  f.props.useResource = ((address: string) => {
    addresses.push(address)
    return { status: 'live', value: address.includes('avenlolifestyle') ? view : data(false) }
  }) as CompanionPageProps['useResource']
  render(<CompanionPage {...f.props} />)
  fireEvent.click(screen.getByRole('tab', { name: '生活' }))
  expect(await screen.findByRole('tab', { name: zh.lifeBodyNow })).toBeTruthy()
  expect(screen.getByRole('tab', { name: zh.lifeDiaryReview })).toBeTruthy()
  expect(screen.getByRole('tab', { name: zh.lifeRoutine })).toBeTruthy()
  expect(screen.getByRole('tab', { name: zh.lifeDiaryReview }).getAttribute('aria-selected')).toBe('true')
  expect(screen.getByRole('region', { name: zh.lifeSettingsTitle }).querySelector('details')).toBeNull()
  fireEvent.click(screen.getByRole('tab', { name: zh.lifeBodyNow }))
  const metricsTrigger = screen.getByRole('button', { name: new RegExp(zh.lifeViewMetrics) })
  expect(metricsTrigger.getAttribute('aria-expanded')).toBe('false')
  fireEvent.click(metricsTrigger)
  expect(screen.getByRole('meter', { name: '多巴胺' }).getAttribute('aria-valuenow')).toBe('50')
  expect(addresses.some(address => address.startsWith('dsh-resource://avenlolifestyle/'))).toBe(true)
})

it('uses the owner page captured main Session for lifestyle generation', async () => {
  const f = ownerFixture(data(false)), target = 'chosen-root' as SessionId, generate = vi.fn(async () => {})
  f.props.useSessions = ((select: (state: unknown) => unknown) => select({ byId: { [target]: { id: target, retainedBy: { mainView: 1 } } } })) as CompanionPageProps['useSessions']
  f.props.useResource = ((address: string) => ({ status: 'live', value: address.includes('avenlolifestyle') ? lifestyleFixture() : data(false) })) as CompanionPageProps['useResource']
  f.props.companionActions.generate = generate
  render(<CompanionPage {...f.props} />)
  fireEvent.click(screen.getByRole('tab', { name: '生活' }))
  fireEvent.click(await screen.findByRole('tab', { name: zh.lifeDiaryReview }))
  fireEvent.click(screen.getByRole('button', { name: zh.lifeOpenWriter }))
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: zh.lifeGenerateDiary })) })
  expect(generate).toHaveBeenCalledWith(target, 'diary', expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/u), expect.any(AbortSignal))
  expect(screen.getByRole('status').textContent).toContain(zh.lifeQueued)
})

it('does not add the owner-only she tab to Session page or popover entries', () => {
  const f = fixture(data(false))
  const page = render(<MemoryEntry {...f.props} presentation="page" />)
  expect(screen.queryByRole('tab', { name: '生活' })).toBeNull()
  page.unmount()
  render(<MemoryEntry {...f.props} />)
  fireEvent.click(screen.getByRole('button', { name: '记忆簿' }))
  expect(screen.queryByRole('tab', { name: '生活' })).toBeNull()
})

it('uses independent playfulness and proactivity sliders alongside labelled style choices without toxic wording', async () => {
  const f = ownerFixture(data(false))
  await renderOwnerSettings(f.props, zh.companionSectionExpression)
  const card = screen.getByRole('region', { name: '表达设置' })
  const length = within(card).getByRole('radiogroup', { name: '回复长度' })
  expect(within(length).getByRole('radio', { name: '正常' })).toHaveProperty('checked', true)
  expect(within(length).getByRole('radio', { name: '短（推荐）' })).toHaveProperty('checked', false)
  expect(within(card).queryByText('越长越像小作文')).toBeNull()
  expect(within(card).queryByRole('spinbutton', { name: '调皮程度' })).toBeNull()
  expect(within(card).getByRole('slider', { name: '调皮程度' })).toBeTruthy()
  expect(within(card).getByRole('slider', { name: '主动程度' })).toBeTruthy()
  expect(within(card).getByRole('radiogroup', { name: '可爱表达' })).toBeTruthy()
  expect(within(card).getByRole('radiogroup', { name: '文字动作' })).toBeTruthy()
  expect(JSON.stringify(zh)).not.toMatch(/很毒|毒舌/u)
})

it('keeps global editing available without a Session while explicitly disabling model generation', async () => {
  const f = ownerFixture(data(false))
  await renderOwnerSettings(f.props, zh.companionSectionExpression)
  expect(screen.getByRole('button', { name: '试说一句' })).toHaveProperty('disabled', true)
  expect(screen.getByText('请先从左侧选择一个主会话，再试说。')).toBeTruthy()
  expect(screen.getByRole('textbox', { name: '搭子名称' })).toHaveProperty('disabled', false)
})

it('shows a style preview generated by the selected Session in the settings card', async () => {
  const f = ownerFixture(data(false)), target = 'chosen-root' as SessionId
  f.props.useSessions = ((select: (state: unknown) => unknown) => select({ byId: { [target]: { id: target, retainedBy: { mainView: 1 } } } })) as CompanionPageProps['useSessions']
  const tryStyle = vi.fn(async () => '这段试说会留在设置卡片里。')
  f.props.companionActions.tryStyle = tryStyle
  await renderOwnerSettings(f.props, zh.companionSectionExpression)
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: '试说一句' })) })
  expect(tryStyle).toHaveBeenCalledWith(target, expect.any(AbortSignal))
  expect(screen.getByRole('status').textContent).toContain('这段试说会留在设置卡片里。')
  expect(screen.queryByText('生成完成')).toBeNull()
  fireEvent.change(screen.getByRole('textbox', { name: '搭子名称' }), { target: { value: '未保存' } })
  expect(screen.getByRole('button', { name: '试说一句' })).toHaveProperty('disabled', true)
})

it('runs growth evolution in the background and reports the added count', async () => {
  const f = ownerFixture(data(false)), target = 'chosen-root' as SessionId
  f.props.useSessions = ((select: (state: unknown) => unknown) => select({ byId: { [target]: { id: target, retainedBy: { mainView: 1 } } } })) as CompanionPageProps['useSessions']
  const evolveGrowth = vi.fn(async () => ({ added: 2, traits: ['更自然地先给结论', '被打断后先听完'], scope: 'current' as const }))
  f.props.companionActions.evolveGrowth = evolveGrowth
  await renderOwnerSettings(f.props, zh.companionSectionGrowth)
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: zh.growthEvolve })) })
  expect(evolveGrowth).toHaveBeenCalledWith(target, expect.any(AbortSignal), 'current')
  expect(screen.getByRole('status').textContent).toContain(zh.growthEvolved.replace('{count}', '2'))
})

it('disables growth evolution without a captured Session, an action or enabled growth', async () => {
  const f = ownerFixture(data(false))
  f.props.companionActions.evolveGrowth = vi.fn()
  const view = await renderOwnerSettings(f.props, zh.companionSectionGrowth)
  expect(screen.getByRole('button', { name: zh.growthEvolve })).toHaveProperty('disabled', true)
  view.unmount()
  const withoutAction = ownerFixture(data(false))
  withoutAction.props.useSessions = ((select: (state: unknown) => unknown) => select({ byId: { target: { id: 'target', retainedBy: { mainView: 1 } } } })) as CompanionPageProps['useSessions']
  const second = await renderOwnerSettings(withoutAction.props, zh.companionSectionGrowth)
  expect(screen.getByRole('button', { name: zh.growthEvolve })).toHaveProperty('disabled', true)
  second.unmount()
  const value = data(false); value.persona.growthEnabled = false; value.current.growthEnabled = false
  const disabled = ownerFixture(value)
  disabled.props.companionActions.evolveGrowth = vi.fn()
  disabled.props.useSessions = ((select: (state: unknown) => unknown) => select({ byId: { target: { id: 'target', retainedBy: { mainView: 1 } } } })) as CompanionPageProps['useSessions']
  await renderOwnerSettings(disabled.props, zh.companionSectionGrowth)
  expect(screen.getByRole('button', { name: zh.growthEvolve })).toHaveProperty('disabled', true)
})

it('reports growth evolution queue failure beside the growth card without claiming saved settings', async () => {
  const f = ownerFixture(data(false)), target = 'chosen-root' as SessionId
  f.props.useSessions = ((select: (state: unknown) => unknown) => select({ byId: { [target]: { id: target, retainedBy: { mainView: 1 } } } })) as CompanionPageProps['useSessions']
  f.props.companionActions.evolveGrowth = vi.fn(async () => { throw new Error('queue rejected') })
  await renderOwnerSettings(f.props, zh.companionSectionGrowth)
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: zh.growthEvolve })) })
  expect(screen.getByRole('alert').textContent).toContain(zh.growthEvolveFailed)
  expect(screen.getByRole('alert').textContent).toContain('queue rejected')
  expect(screen.queryByText(zh.settingsSaved)).toBeNull()
})

it('runs memory review in the background and shows suggestions without a chat turn', async () => {
  const f = ownerFixture(data(false)), target = 'chosen-root' as SessionId
  f.props.useSessions = ((select: (state: unknown) => unknown) => select({ byId: { [target]: { id: target, retainedBy: { mainView: 1 } } } })) as CompanionPageProps['useSessions']
  const requestReview = vi.fn(async (_sessionId: SessionId, _signal: AbortSignal) => ({ text: '- 建议：合并两条相近偏好' }))
  f.props.requestReview = requestReview
  render(<CompanionPage {...f.props} />)
  fireEvent.click(screen.getByRole('tab', { name: '历史与演化' }))
  fireEvent.click(await screen.findByText(zh.growthHubMaintenanceSummary))
  const reviewBtn = await screen.findByRole('button', { name: '整理记忆' })
  await act(async () => { fireEvent.click(reviewBtn) })
  expect(requestReview).toHaveBeenCalledWith(target, expect.any(AbortSignal))
  expect(screen.getByRole('region', { name: zh.memoryReviewTitle }).textContent).toContain('合并两条相近偏好')
})

it('runs a read-only ledger verification and shows its counts', async () => {
  const f = ownerFixture(data(false))
  f.props.verifyLedger = vi.fn(async () => ({ ok: true, records: 2, drafts: 1, evolutions: 3, issues: [] }))
  render(<CompanionPage {...f.props} />)
  fireEvent.click(screen.getByRole('tab', { name: '历史与演化' }))
  fireEvent.click(await screen.findByText(zh.growthHubMaintenanceSummary))
  const ledgerBtn = await screen.findByRole('button', { name: zh.ledgerAction })
  await act(async () => { fireEvent.click(ledgerBtn) })
  expect(screen.getByRole('region', { name: zh.ledgerTitle }).textContent).toContain('2 条记忆')
  expect(screen.getByRole('region', { name: zh.ledgerTitle }).textContent).toContain('3 次演化')
})

it('disables memory review without a captured main Session and reports queue failure', async () => {
  const f = ownerFixture(data(false))
  f.props.requestReview = vi.fn()
  const view = render(<CompanionPage {...f.props} />)
  fireEvent.click(screen.getByRole('tab', { name: '历史与演化' }))
  fireEvent.click(await screen.findByText(zh.growthHubMaintenanceSummary))
  expect(await screen.findByRole('button', { name: '整理记忆' })).toHaveProperty('disabled', true)
  view.unmount()
  const target = 'chosen-root' as SessionId, failed = ownerFixture(data(false))
  failed.props.useSessions = ((select: (state: unknown) => unknown) => select({ byId: { [target]: { id: target, retainedBy: { mainView: 1 } } } })) as CompanionPageProps['useSessions']
  failed.props.requestReview = vi.fn(async () => { throw new Error('review queue rejected') })
  render(<CompanionPage {...failed.props} />)
  fireEvent.click(screen.getByRole('tab', { name: '历史与演化' }))
  fireEvent.click(await screen.findByText(zh.growthHubMaintenanceSummary))
  const failedReviewBtn = await screen.findByRole('button', { name: '整理记忆' })
  await act(async () => { fireEvent.click(failedReviewBtn) })
  expect(screen.getByRole('alert').textContent).toContain(zh.memoryReviewFailed)
  expect(screen.getByRole('alert').textContent).toContain('review queue rejected')
})

it('saves the chosen style levels and independent sliders through the existing global confirmation and Host callback', async () => {
  const f = ownerFixture(data(false))
  await renderOwnerSettings(f.props, zh.companionSectionExpression)
  const card = screen.getByRole('region', { name: '表达设置' })
  fireEvent.click(within(within(card).getByRole('radiogroup', { name: '回复长度' })).getByRole('radio', { name: '短（推荐）' }))
  fireEvent.change(within(card).getByRole('slider', { name: '调皮程度' }), { target: { value: '85' } })
  fireEvent.change(within(card).getByRole('slider', { name: '主动程度' }), { target: { value: '72' } })
  fireEvent.click(within(within(card).getByRole('radiogroup', { name: '可爱表达' })).getByRole('radio', { name: '偶尔' }))
  fireEvent.click(within(within(card).getByRole('radiogroup', { name: '文字动作' })).getByRole('radio', { name: '可以多' }))
  fireEvent.click(within(within(card).getByRole('radiogroup', { name: '粗口级别' })).getByRole('radio', { name: '轻度' }))
  expect(f.props.companionActions.savePersona).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole('button', { name: zh.floatingSaveAll }))
  await act(async () => { fireEvent.click(within(screen.getByRole('dialog', { name: '确认保存全局人设' })).getByRole('button', { name: '确认保存' })) })
  expect(f.props.companionActions.savePersona).toHaveBeenCalledWith(expect.objectContaining({
    style: styleContaining({ length: 'short', sass: 2, playfulness: 85, proactivity: 72, cute: 1, action: 2, swearLevel: 'light' }),
  }), expect.objectContaining({ style: styleContaining({ length: 'normal', sass: 0 }) }), expect.any(AbortSignal))
})

it('includes the visible memory label in the manual editor accessible name', () => {
  const f = ownerFixture(data(false))
  render(<CompanionPage {...f.props} />)
  fireEvent.click(screen.getByRole('tab', { name: '记忆' }))
  expect(screen.queryByRole('textbox', { name: '手动记下 · 记忆正文' })).toBeNull()
  fireEvent.click(within(screen.getByRole('region', { name: zh.approved })).getByRole('button', { name: zh.manual }))
  expect(screen.getByRole('textbox', { name: '手动记下 · 记忆正文' })).toBeTruthy()
})

it('searches owner memories by source without displaying repeated scope controls', async () => {
  const value = data(false), f = ownerFixture(value), addresses: string[] = []
  value.approved[0] = { ...value.approved[0]!, scope: { kind: 'session', sessionId: 'old-session' as SessionId } }
  const useResource = f.props.useResource
  f.props.useResource = ((address: string) => { addresses.push(address); return useResource(address) })
  render(<CompanionPage {...f.props} />)
  fireEvent.click(screen.getByRole('tab', { name: '记忆' }))
  expect(screen.queryByRole('combobox', { name: '查看范围' })).toBeNull()
  expect(screen.queryByRole('combobox', { name: '使用范围' })).toBeNull()
  expect(screen.queryByRole('combobox', { name: '手动记下使用范围' })).toBeNull()
  expect(screen.queryByText(zh.globalManagement)).toBeNull()
  expect(within(screen.getByText('一起讨论过网络').closest('li')!).getByText(/会话记忆/)).toBeTruthy()
  const search = screen.getByRole('searchbox', { name: '搜索记忆' })
  const ctrlK = new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, cancelable: true })
  window.dispatchEvent(ctrlK)
  expect(ctrlK.defaultPrevented).toBe(false)
  expect(document.activeElement).not.toBe(search)
  fireEvent.keyDown(window, { key: '/' })
  expect(document.activeElement).toBe(search)
  fireEvent.change(search, { target: { value: '共同经历' } })
  fireEvent.click(screen.getByRole('button', { name: '记忆来源' }))
  fireEvent.click(screen.getByRole('menuitem', { name: '手动添加' }))
  await waitFor(() => {
    const address = new URL(addresses.findLast(address => address.startsWith('dsh-resource://avenloowner/'))!)
    expect(address.pathname).toMatch(/^\/all\//u)
    expect(address.searchParams.get('text')).toBe('共同经历')
    expect(address.searchParams.get('source')).toBe('manual')
  })
  expect(screen.getByRole('searchbox', { name: '搜索记忆' })).toHaveProperty('value', '共同经历')
  expect(screen.getByRole('button', { name: '记忆来源' }).textContent).toContain('手动添加')
  expect(screen.queryByText('搜索已记下的内容。')).toBeNull()
  expect(screen.queryByText('当前按关键词检索。')).toBeNull()
  expect(screen.queryByText(/当前已配置混合召回/)).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: '记忆来源' }))
  fireEvent.click(screen.getByRole('menuitem', { name: '全部来源' }))
  expect(new URL(addresses.findLast(address => address.startsWith('dsh-resource://avenloowner/'))!).searchParams.get('source')).toBe('all')
  expect(value.approved[0].scope).toEqual({ kind: 'session', sessionId: 'old-session' })
  expect(f.prepare).not.toHaveBeenCalled()
})

it('filters owner memories by category and scope and reports the filtered count', () => {
  const value = data(false)
  value.approvedTotal = 12
  const f = ownerFixture(value), addresses: string[] = []
  const useResource = f.props.useResource
  f.props.useResource = ((address: string) => { addresses.push(address); return useResource(address) })
  render(<CompanionPage {...f.props} />)
  fireEvent.click(screen.getByRole('tab', { name: '记忆' }))
  expect(screen.getByText('共 12 条结果')).toBeTruthy()
  expect(screen.getByRole('button', { name: '全部类型' }).getAttribute('aria-pressed')).toBe('true')
  fireEvent.click(screen.getByRole('button', { name: 'AI 背景' }))
  let address = new URL(addresses.findLast(candidate => candidate.startsWith('dsh-resource://avenloowner/'))!)
  expect(address.searchParams.get('category')).toBe('ai_background')
  expect(screen.getByRole('button', { name: 'AI 背景' }).getAttribute('aria-pressed')).toBe('true')
  fireEvent.click(screen.getByRole('button', { name: '工作区' }))
  address = new URL(addresses.findLast(candidate => candidate.startsWith('dsh-resource://avenloowner/'))!)
  expect(address.pathname).toMatch(/^\/workspace\//u)
  expect(address.searchParams.get('category')).toBe('ai_background')
  fireEvent.click(screen.getByRole('button', { name: '清空筛选' }))
  address = new URL(addresses.findLast(candidate => candidate.startsWith('dsh-resource://avenloowner/'))!)
  expect(address.pathname).toMatch(/^\/all\//u)
  expect(address.search).toBe('')
  expect(screen.getByRole('button', { name: '全部类型' }).getAttribute('aria-pressed')).toBe('true')
  fireEvent.click(screen.getByRole('button', { name: '用户事实' }))
  fireEvent.click(screen.getByRole('button', { name: '全部类型' }))
  fireEvent.click(screen.getByRole('button', { name: '工作区' }))
  fireEvent.click(screen.getByRole('button', { name: '全部范围' }))
  expect(screen.queryByRole('button', { name: '清空筛选' })).toBeNull()
})

it('shows inherited source and scope on history and resets them from its empty state', () => {
  const f = ownerFixture(data(false))
  render(<CompanionPage {...f.props} />)
  fireEvent.click(screen.getByRole('tab', { name: zh.currentTab }))
  fireEvent.click(screen.getByRole('button', { name: zh.memorySource }))
  fireEvent.click(screen.getByRole('menuitem', { name: zh.sourceManual }))
  fireEvent.click(screen.getByRole('button', { name: zh.filterScopeGlobal }))
  fireEvent.click(screen.getByRole('tab', { name: zh.historyTab }))
  expect(screen.getByText(`${zh.memoryAppliedFilters} · ${zh.sourceManual} · ${zh.filterScopeGlobal}`)).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: zh.clearFilters }))
  expect(screen.queryByText(new RegExp(zh.memoryAppliedFilters))).toBeNull()
  fireEvent.click(screen.getByRole('tab', { name: zh.currentTab }))
  expect(screen.getByRole('button', { name: zh.memorySource }).textContent).toContain(zh.sourceAll)
  expect(screen.getByRole('button', { name: zh.filterScopeAll }).getAttribute('aria-pressed')).toBe('true')
})

it('filters history by status and search, resets pages, and keeps the change and evolution tabs separate', async () => {
  const value = data(false), sample = value.approved[0]!
  value.history = [
    { ...sample, id: 'history-one' as MemoryId, status: 'superseded' as const, text: '旧版本内容', useCount: 2 },
    { ...sample, id: 'history-two' as MemoryId, status: 'deleted' as const, text: '已删除内容' },
  ]
  value.evolutions = [{
    id: 'evo-one', kind: 'replace' as const, at: sample.createdAt,
    oldIds: [sample.id], newIds: ['evolved-one' as MemoryId], summary: '更正内容',
    before: [{ ...sample }], after: [{ ...sample, id: 'evolved-one' as MemoryId, text: '更新后的版本内容' }], guards: [], undone: false,
  }]
  value.historyTotal = 2; value.evolutionTotal = 1; value.historyPage = 0; value.historyPages = 2
  const f = ownerFixture(value), addresses: string[] = []
  const useResource = f.props.useResource
  f.props.useResource = ((address: string) => { addresses.push(address); return useResource(address) })
  render(<CompanionPage {...f.props} />)
  fireEvent.click(screen.getByRole('tab', { name: '历史与演化' }))
  expect(screen.getByRole('tab', { name: '变更记录 2' })).toBeTruthy()
  expect(screen.getByRole('tab', { name: `${zh.evolutionTab} 1` }).getAttribute('aria-selected')).toBe('true')
  fireEvent.click(screen.getByRole('tab', { name: '变更记录 2' }))
  fireEvent.click(within(screen.getByRole('navigation', { name: '历史记录' })).getByRole('button', { name: '下一页' }))
  let address = new URL(addresses.findLast(candidate => candidate.startsWith('dsh-resource://avenloowner/'))!)
  expect(address.pathname).toMatch(/\/all\/0\/0\/1\/0\//u)
  fireEvent.click(screen.getByRole('button', { name: '已取代' }))
  address = new URL(addresses.findLast(candidate => candidate.startsWith('dsh-resource://avenloowner/'))!)
  expect(address.searchParams.get('historyStatus')).toBe('superseded')
  expect(address.pathname).toMatch(/\/all\/0\/0\/0\/0\//u)
  fireEvent.change(screen.getByRole('searchbox', { name: '搜索记忆' }), { target: { value: '旧版本' } })
  await waitFor(() => {
    address = new URL(addresses.findLast(candidate => candidate.startsWith('dsh-resource://avenloowner/'))!)
    expect(address.searchParams.get('text')).toBe('旧版本')
    expect(address.searchParams.get('historyStatus')).toBe('superseded')
  })
  fireEvent.click(screen.getByRole('button', { name: '全部' }))
  address = new URL(addresses.findLast(candidate => candidate.startsWith('dsh-resource://avenloowner/'))!)
  expect(address.searchParams.get('historyStatus')).toBe('all')
  fireEvent.click(screen.getByRole('tab', { name: `${zh.evolutionTab} 1` }))
  expect(screen.queryByText('旧版本内容')).toBeNull()
  expect(screen.getByText(/更正内容/u)).toBeTruthy()
  expect(screen.getByText('旧 1 条 → 演化出 1 条')).toBeTruthy()
  expect(screen.getByText('演化前')).toBeTruthy()
  expect(screen.getByText('一起讨论过网络')).toBeTruthy()
  expect(screen.getByText('更新后的版本内容')).toBeTruthy()
  fireEvent.click(screen.getByRole('tab', { name: '变更记录 2' }))
  expect(screen.queryByText(/更正内容/u)).toBeNull()
})

it('distinguishes an empty memory library from a filtered empty result and clears filters', () => {
  const value = data(false)
  value.approved = []; value.approvedTotal = 0
  const f = ownerFixture(value)
  render(<CompanionPage {...f.props} />)
  fireEvent.click(screen.getByRole('tab', { name: '记忆' }))
  expect(screen.getByText(zh.memoryFirstTitle)).toBeTruthy()
  expect(screen.getByRole('button', { name: zh.memoryImportAction })).toBeTruthy()
  expect(screen.queryByRole('searchbox', { name: zh.searchMemory })).toBeNull()
  expect(screen.queryByText(zh.recent)).toBeNull()
  fireEvent.click(screen.getByRole('tab', { name: zh.historyTab }))
  expect(screen.getByRole('tab', { name: zh.evolutionTab }).getAttribute('aria-selected')).toBe('true')
  expect(screen.queryByRole('searchbox', { name: zh.searchMemory })).toBeNull()
  fireEvent.click(screen.getByRole('tab', { name: zh.changesTab }))
  expect(screen.queryByRole('searchbox', { name: zh.searchMemory })).toBeNull()
  expect(screen.getByText('还没有历史记录')).toBeTruthy()
  expect(screen.getByText(zh.emptyHistoryHint)).toBeTruthy()
  expect(screen.queryByRole('region', { name: zh.growthHubLogDividerHeading })).toBeNull()
})

it('shows priority, usage and last use on current rows and enriches history and evolution rows', () => {
  const value = data(false), sample = value.approved[0]!
  value.preferences = [{ factId: sample.factId, pinned: true, importance: 75, updatedAt: sample.createdAt }]
  value.approved[0] = { ...sample, useCount: 3, lastUsedAt: '2026-11-12T09:30:00.000Z' }
  value.history = [{ ...sample, id: 'history-row' as MemoryId, status: 'superseded', createdAt: '未知时间', useCount: 2 }]
  value.evolutions = [{ id: 'evo-row', kind: 'replace', at: '2026-11-12T09:30:00.000Z', oldIds: [sample.id], newIds: ['history-row' as MemoryId], summary: '更新了内容', before: [{ ...sample }], guards: [], undone: false }]
  value.historyTotal = 1; value.evolutionTotal = 1
  const f = ownerFixture(value)
  render(<CompanionPage {...f.props} />)
  fireEvent.click(screen.getByRole('tab', { name: '记忆' }))
  const row = screen.getByText('一起讨论过网络').closest('li')!
  expect(within(row).getByText('置顶')).toBeTruthy()
  const details = within(row).getByRole('button', { name: zh.memoryDetails })
  expect(details.getAttribute('aria-expanded')).toBe('false')
  fireEvent.click(details)
  expect(details.getAttribute('aria-expanded')).toBe('true')
  expect(within(row).queryByRole('spinbutton', { name: zh.importance })).toBeNull()
  expect(within(row).getByText('使用 3 次')).toBeTruthy()
  expect(within(row).getByText(/最近使用/u)).toBeTruthy()
  expect(within(row).getByText('来源：原用户表述')).toBeTruthy()
  fireEvent.click(screen.getByRole('tab', { name: '历史与演化' }))
  fireEvent.click(screen.getByRole('tab', { name: '变更记录 1' }))
  const historyRow = screen.getByText('一起讨论过网络').closest('li')!
  expect(within(historyRow).getByText('用户事实')).toBeTruthy()
  expect(within(historyRow).getByText('已取代')).toBeTruthy()
  expect(within(historyRow).getByText('所有会话')).toBeTruthy()
  expect(within(historyRow).getByText('未知时间')).toBeTruthy()
  expect(within(historyRow).getByText('使用 2 次')).toBeTruthy()
  expect(within(historyRow).getByText('来源：原用户表述')).toBeTruthy()
  fireEvent.click(screen.getByRole('tab', { name: `${zh.evolutionTab} 1` }))
  const evolutionRow = screen.getByText(/更新了内容/u).closest('li')!
  expect(within(evolutionRow).getByText('旧 1 条 → 演化出 1 条')).toBeTruthy()
  expect(within(evolutionRow).getByText('演化前')).toBeTruthy()
  expect(within(evolutionRow).getAllByText('一起讨论过网络').length).toBeGreaterThanOrEqual(1)
})

it('creates owner memories globally without asking for a scope', async () => {
  const f = ownerFixture(data(false))
  render(<CompanionPage {...f.props} />)
  fireEvent.click(screen.getByRole('tab', { name: '记忆' }))
  fireEvent.click(within(screen.getByRole('region', { name: zh.approved })).getByRole('button', { name: zh.manual }))
  fireEvent.change(screen.getByRole('textbox', { name: '手动记下 · 记忆正文' }), { target: { value: '喜欢绿茶' } })
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: '记住' })) })
  expect(f.prepare).toHaveBeenCalledWith({ kind: 'remember', text: '喜欢绿茶', category: 'user_fact', scope: { kind: 'global' } }, expect.any(AbortSignal))
  expect(f.commit).toHaveBeenCalledWith('owner-plan', expect.any(AbortSignal))
  expect(screen.queryByRole('textbox', { name: '手动记下 · 记忆正文' })).toBeNull()
})

it('supports source-menu keyboard navigation, Escape, and focus return', async () => {
  const f = ownerFixture(data(false)), addresses: string[] = []
  const useResource = f.props.useResource
  f.props.useResource = ((address: string) => { addresses.push(address); return useResource(address) })
  render(<CompanionPage {...f.props} />)
  fireEvent.click(screen.getByRole('tab', { name: '记忆' }))
  const source = screen.getByRole('button', { name: '记忆来源' })
  source.focus()
  fireEvent.click(source)
  expect(source.getAttribute('aria-expanded')).toBe('true')
  fireEvent.keyDown(source, { key: 'ArrowDown' })
  expect(document.activeElement).toBe(screen.getByRole('menuitem', { name: '全部来源' }))
  fireEvent.keyDown(document.activeElement!, { key: 'ArrowDown' })
  expect(document.activeElement).toBe(screen.getByRole('menuitem', { name: '对话中记下' }))
  fireEvent.keyDown(document.activeElement!, { key: 'Escape' })
  expect(screen.queryByRole('menu')).toBeNull()
  expect(document.activeElement).toBe(source)
  fireEvent.click(source)
  fireEvent.keyDown(source, { key: 'ArrowDown' })
  fireEvent.keyDown(document.activeElement!, { key: 'ArrowDown' })
  fireEvent.keyDown(document.activeElement!, { key: 'Tab' })
  await waitFor(() =>{  expect(document.activeElement).toBe(source) })
  expect(source.textContent).toContain('对话中记下')
  expect(new URL(addresses.findLast(address => address.startsWith('dsh-resource://avenloowner/'))!).searchParams.get('source')).toBe('conversation')
})

it('lets the human pin a memory and save its importance without editing the fact text', async () => {
  const value = data(false), f = ownerFixture(value)
  const preference = { factId: value.approved[0]!.factId, pinned: true, importance: 0, updatedAt: '2026-11-13T00:00:00.000Z' }
  const setPreference = vi.fn(async () => { value.preferences = [preference] })
  f.props.setMemoryPreference = setPreference
  render(<CompanionPage {...f.props} />)
  fireEvent.click(screen.getByRole('tab', { name: '记忆' }))
  const row = screen.getByText('一起讨论过网络').closest('li')!
  fireEvent.click(within(row).getByRole('button', { name: zh.recordUiMoreActions }))
  await act(async () => { fireEvent.click(screen.getByRole('menuitem', { name: zh.pinMemory })) })
  expect(setPreference).toHaveBeenCalledWith('approved-one', { pinned: true }, null, expect.any(AbortSignal))
  fireEvent.click(within(row).getByRole('button', { name: zh.recordUiMoreActions }))
  const unpin = screen.getByRole('menuitem', { name: zh.unpinMemory })
  expect(unpin).toBeTruthy()
  fireEvent.keyDown(unpin, { key: 'Escape' })
  expect(screen.queryByRole('menuitem', { name: zh.unpinMemory })).toBeNull()
  fireEvent.click(within(row).getByRole('button', { name: zh.memoryDetails }))
  expect(within(row).queryByRole('spinbutton', { name: '重要度' })).toBeNull()
  expect(within(row).queryByRole('button', { name: '保存重要度' })).toBeNull()
  expect(value.approved[0]!.text).toBe('一起讨论过网络')
})

it('shows settings on request and keeps drafts when returning to the overview', () => {
  const f = ownerFixture(data(false))
  render(<CompanionPage {...f.props} />)
  expect(screen.queryByRole('textbox', { name: zh.personaName })).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: zh.openCompanionSettings }))
  const card = screen.getByRole('region', { name: '搭子的名字与人设' })
  expect(within(card).getByRole('textbox', { name: '搭子名称' })).toHaveProperty('value', '小鱼')
  expect(within(card).getByRole('textbox', { name: '基础设定' })).toBeTruthy()
  expect(within(card).queryByRole('button', { name: '保存人设' })).toBeNull()
  fireEvent.change(within(card).getByRole('textbox', { name: zh.personaName }), { target: { value: '草稿名' } })
  expect(screen.getByRole('button', { name: zh.floatingSaveAll })).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: zh.backToCompanion }))
  expect(screen.queryByRole('textbox', { name: zh.personaName })).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: zh.openCompanionSettings }))
  expect(screen.getByRole('textbox', { name: zh.personaName })).toHaveProperty('value', '草稿名')
})
function data(pending = true): MemoryPageView & CompanionPageView {
  const draft = { id: 'draft-one' as MemoryId, category: 'user_fact' as const, text: '用户偏好绿茶', createdAt: '2026-11-11T00:00:00Z',
    source: { sessionId: 'source' as SessionId, seqs: [1], detail: '原用户表述', nature: 'reported' as const } }
  return { pending: pending ? [draft] : [], approved: [{ ...draft, id: 'approved-one' as MemoryId, text: '一起讨论过网络', factId: 'approved-one' as MemoryId, status: 'active', approvedBy: 'review', scope: { kind: 'global' }, lastUsedAt: draft.createdAt, useCount: 0 }],
    pendingTotal: pending ? 1 : 0, approvedTotal: 1, historyTotal: 0, evolutionTotal: 0,
    pendingPage: 0, approvedPage: 0, pendingPages: 1, approvedPages: 1,
    historyPage: 0, historyPages: 1, evolutionPage: 0, evolutionPages: 1,
    history: [], evolutions: [], recent: [], cautious: false, current: { persona: { name: '小鱼', description: '', style: { length: 'normal', sass: 0, playfulness: 15, proactivity: 50, cute: 0, action: 0, swearLevel: 'off', swearWords: [], filler: false, selfMock: false, custom: '' } }, growthEnabled: true, growth: [], growthPolicy: '', silent: false, proactivity: 50, mood: { label: '轻松', current: { energy: 0.7, warmth: 0.3, calm: 0.5 }, reason: '任务完成', updatedAt: 0, lastSource: null, simulated: true } },
    persona: { name: '小鱼', description: '一起探索与完成工作', silent: false, growthEnabled: true, growth: [],
      style: { length: 'normal', sass: 0, playfulness: 15, proactivity: 50, cute: 0, action: 0, swearLevel: 'off', swearWords: [], filler: false, selfMock: false, custom: '' } } }
}
function fixture(value = data()) {
  const addresses: string[] = []
  let failed = false
  let loading = false
  const review = vi.fn(async (_ids: MemoryId[], _signal: AbortSignal) => ({ cancelled: false }))
  const actions = { remember: vi.fn(async () => ({ state: 'active' as const })), correct: vi.fn(async () => ({})), forget: vi.fn(async () => ({})), changeScope: vi.fn(async () => ({})), undo: vi.fn(async () => ({})), setGrowthEnabled: vi.fn(async () => ({})), setCautious: vi.fn(async () => ({})) }
  const useResource = ((address: string) => {
    addresses.push(address)
    return { status: address === '' ? 'none' : failed ? 'failed' : loading ? 'loading' : 'live', value: address === '' || failed || loading ? undefined : value, failure: undefined }
  }) as MemoryEntryProps['useResource']
  const t = ((key: MemoryKey, values?: Record<string, string | number>) => {
    let text: string = zh[key]
    for (const [name, value] of Object.entries(values ?? {})) text = text.replaceAll(`{${name}}`, String(value))
    return text
  }) as MemoryEntryProps['t']
  return { props: { useResource, t, sessionId: 'current-session' as SessionId, review, ...actions }, addresses, review, actions, setFailed: (value: boolean) => { failed = value }, setLoading: (value: boolean) => { loading = value } }
}

it('shows a local memory error without dropping the companion tab on a partial read', () => {
  const value = data(false)
  value.memoryError = 'memory down'
  const f = fixture(value)
  render(<MemoryEntry {...f.props} />)
  fireEvent.click(screen.getByRole('button', { name: '记忆簿' }))
  expect(screen.getByRole('alert').textContent).toContain('记忆暂时无法读取')
  fireEvent.click(screen.getByRole('tab', { name: '搭子' }))
  expect(within(screen.getByRole('dialog', { name: '记忆簿' })).getByText('小鱼')).toBeTruthy()
})

it('shows the settled global physiology using the Host values beside the independent mood', () => {
  const value = data(false)
  value.current.vitals = { simulated: true, current: { hunger: .75, thirst: .4, sleepiness: .9 }, label: '饿得慌；太困了', hints: ['饿得慌', '太困了'], updatedAt: 123, lastSource: null }
  const f = fixture(value)
  render(<MemoryEntry {...f.props} />)
  fireEvent.click(screen.getByRole('button', { name: '记忆簿' }))
  fireEvent.click(screen.getByRole('tab', { name: '搭子' }))
  expect(screen.getByRole('meter', { name: zh.hunger }).getAttribute('aria-valuenow')).toBe('25')
  expect(screen.getByRole('meter', { name: zh.thirst }).getAttribute('aria-valuenow')).toBe('60')
  expect(screen.getByRole('meter', { name: zh.sleepiness }).getAttribute('aria-valuenow')).toBe('10')
  expect(screen.getByText('饿得慌；太困了')).toBeTruthy()
  expect(screen.getByText('轻松')).toBeTruthy()
  expect(screen.queryByText(zh.simulated)).toBeNull()
  expect(screen.queryByText('搭子自己的模拟状态，不代表你的身体或健康。')).toBeNull()
  expect(f.actions.remember).not.toHaveBeenCalled()
})

it('shows unavailable physiology explicitly for an older response instead of inventing zero values', () => {
  const f = fixture(data(false))
  render(<MemoryEntry {...f.props} />)
  fireEvent.click(screen.getByRole('button', { name: '记忆簿' }))
  fireEvent.click(screen.getByRole('tab', { name: '搭子' }))
  expect(screen.getByText('暂未读取到生理状态，请刷新。')).toBeTruthy()
  expect(screen.queryByRole('meter', { name: zh.hunger })).toBeNull()
})

it('lets the human edit the global persona and requires the displayed confirmation before saving', async () => {
  const value = data(false), f = fixture(value)
  const actions = { savePersona: vi.fn(async () => value.persona), setGrowthEnabled: vi.fn(async () => {}),
    addGrowth: vi.fn(async () => ({ id: 'trait-new', retained: true, evicted: [] })), editGrowth: vi.fn(async () => value.persona), removeGrowth: vi.fn(async () => value.persona) }
  render(<MemoryEntry {...f.props} companionActions={actions as never} presentation="page" />)
  expect(screen.getByRole('textbox', { name: '搭子名称' })).toBeTruthy()
  fireEvent.change(screen.getByRole('textbox', { name: '搭子名称' }), { target: { value: '月月' } })
  fireEvent.change(screen.getByRole('textbox', { name: '基础设定' }), { target: { value: '一起探索与完成事情。' } })
  fireEvent.click(screen.getByRole('button', { name: zh.floatingSaveAll }))
  expect(actions.savePersona).not.toHaveBeenCalled()
  expect(screen.getByRole('dialog', { name: '确认保存全局人设' })).toBeTruthy()
  expect(within(screen.getByRole('dialog', { name: '确认保存全局人设' })).getByText('小鱼')).toBeTruthy()
  expect(screen.getAllByText('月月').length).toBeGreaterThan(0)
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: '确认保存' })) })
  expect(actions.savePersona).toHaveBeenCalledWith(expect.objectContaining({ name: '月月', description: '一起探索与完成事情。' }), expect.objectContaining({ name: '小鱼' }), expect.any(AbortSignal))
  expect(screen.queryByRole('dialog', { name: '确认保存全局人设' })).toBeNull()
})

it('keeps the edited persona after failed saving and cancels a confirmation without changing the Host', async () => {
  const f = fixture(data(false)), savePersona = vi.fn(async () => { throw new Error('基础人设已变化，请重新确认。') })
  render(<MemoryEntry {...f.props} companionActions={{ savePersona }} presentation="page" />)
  expect(screen.getByRole('textbox', { name: '搭子名称' })).toBeTruthy()
  fireEvent.change(screen.getByRole('textbox', { name: '搭子名称' }), { target: { value: '未保存的名称' } })
  fireEvent.click(screen.getByRole('button', { name: zh.floatingSaveAll }))
  fireEvent.click(within(screen.getByRole('dialog', { name: '确认保存全局人设' })).getByRole('button', { name: '取消' }))
  expect(savePersona).not.toHaveBeenCalled()
  expect(screen.getByRole('textbox', { name: '搭子名称' })).toHaveProperty('value', '未保存的名称')
  fireEvent.click(screen.getByRole('button', { name: zh.floatingSaveAll }))
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: '确认保存' })) })
  expect(screen.getByRole('alert').textContent).toContain('基础人设已变化')
  expect(screen.getByRole('textbox', { name: '搭子名称' })).toHaveProperty('value', '未保存的名称')
})

it('opens the main-page presentation directly and uses the official keyboard tab navigation', () => {
  const f = fixture(data(false))
  render(<MemoryEntry {...f.props} presentation="page" />)
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(screen.getByText(/轻松/)).toBeTruthy()
  const tab = screen.getByRole('tab', { name: '搭子' })
  fireEvent.keyDown(tab, { key: 'ArrowLeft' })
  expect(screen.getByRole('tab', { name: '历史与演化' }).getAttribute('aria-selected')).toBe('true')
})

it('renders global state without selecting or fabricating a Session and refreshes via live subscription and the header refresh button', async () => {
  const f = fixture(data(false)), addresses: string[] = []
  let notifyChange: (() => void) | undefined
  const props = {
    ...ownerFixture(data(false)).props,
    subscribeChanges: (onChange: () => void) => { notifyChange = onChange },
    useResource: (address: string) => { addresses.push(address); return { status: 'live', value: data(false) } },
  } as CompanionPageProps
  render(<CompanionPage {...props} />)
  expect(screen.getByRole('heading', { name: '搭子', level: 1 })).toBeTruthy()
  expect(await screen.findByText(/轻松/)).toBeTruthy()
  expect(screen.getByRole('button', { name: '刷新' })).toBeTruthy()
  expect(addresses.some(address => address.startsWith('dsh-resource://avenlolifestyle/'))).toBe(false)
  expect(addresses.filter(address => address !== '').every(address => address.startsWith('dsh-resource://avenloowner/all/'))).toBe(true)
  await act(async () => {
    notifyChange?.()
    await Promise.resolve()
  })
  expect(addresses.findLast(address => address.startsWith('dsh-resource://avenloowner/'))).toBe('dsh-resource://avenloowner/all/0/0/0/0/1')
  expect(f.actions.remember).not.toHaveBeenCalled()
})

it('keeps global forget pending until the human confirms the exact Host preview without a Session', async () => {
  const f = ownerFixture(data(false))
  render(<CompanionPage {...f.props} />)
  fireEvent.click(screen.getByRole('tab', { name: '记忆' }))
  requestForget()
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: zh.confirmForget })) })
  const dialog = screen.getByRole('dialog', { name: '确认记忆变更' })
  expect(within(dialog).getByText('一起讨论过网络')).toBeTruthy()
  expect(f.commit).not.toHaveBeenCalled()
  expect(f.prepare.mock.calls[0]![1].aborted).toBe(false)
  await act(async () => { fireEvent.click(within(dialog).getByRole('button', { name: '确认修改' })) })
  expect(f.commit).toHaveBeenCalledWith('owner-plan', expect.any(AbortSignal))
  expect(f.prepare).toHaveBeenCalledWith({ kind: 'forget', ids: ['approved-one'] }, expect.any(AbortSignal))
  expect(screen.queryByRole('dialog', { name: '确认记忆变更' })).toBeNull()
  expect(screen.getByRole('tab', { name: '记忆' }).getAttribute('aria-selected')).toBe('true')
})

function ownerFixture(value: MemoryPageView & CompanionPageView) {
  const f = fixture(value)
  const prepare = vi.fn(async (command: MemoryOwnerCommand, _signal: AbortSignal): Promise<MemoryOwnerPlan> => ({
    id: 'owner-plan', requiresConfirmation: command.kind === 'review' || command.kind === 'forget', summary: command.kind, command,
    before: command.kind === 'forget' ? value.approved : [], after: command.kind === 'review' ? value.pending : [],
  }))
  const commit = vi.fn(async () => ({})), cancel = vi.fn(async () => {})
  const props = { t: f.props.t, useResource: f.props.useResource,
    useSessions: ((select: (state: unknown) => unknown) => select({ byId: {} })) as CompanionPageProps['useSessions'],
    useWorkspaces: (select => select({ items: [], archivedSessionIds: [], pinnedSessionIds: [], state: 'idle', phase: 'ready', error: null })) as CompanionPageProps['useWorkspaces'],
    prepareMemory: prepare, commitMemory: commit, cancelMemory: cancel,
    companionActions: { savePersona: vi.fn(async () => value.persona), setGrowthEnabled: vi.fn(async () => {}),
      addGrowth: vi.fn(async () => ({ id: 'trait-new' as GrowthId, retained: true, evicted: [] })), editGrowth: vi.fn(async () => value.persona), removeGrowth: vi.fn(async () => value.persona) },
  } as CompanionPageProps & { companionActions: NonNullable<CompanionPageProps['companionActions']> }
  return { props, prepare, commit, cancel, setFailed: f.setFailed, setLoading: f.setLoading }
}

it('does not report a retained trait when the Host rejects it at capacity and keeps the typed draft', async () => {
  const f = ownerFixture(data(false))
  const add = vi.fn(async () => ({ id: 'new-trait' as GrowthId, retained: false, evicted: ['new-trait' as GrowthId] }))
  f.props.companionActions.addGrowth = add
  await renderOwnerSettings(f.props, zh.companionSectionGrowth)
  fireEvent.change(screen.getByRole('textbox', { name: zh.addTrait }), { target: { value: '喜欢用简短例子解释。' } })
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: zh.addTraitAction })) })
  expect(screen.getByRole('alert').textContent).toContain('未进入成长附录')
  expect(screen.getByRole('textbox', { name: zh.addTrait })).toHaveProperty('value', '喜欢用简短例子解释。')
  expect(screen.queryByText('设置已保存')).toBeNull()
})

it('keeps raw word-list separators while typing and parses two entries only when saving', async () => {
  const f = ownerFixture(data(false))
  await renderOwnerSettings(f.props, zh.companionSectionExpression)
  expect(screen.getByRole('textbox', { name: '搭子名称' })).toBeTruthy()
  expect(screen.queryByRole('textbox', { name: '词表' })).toBeNull()
  fireEvent.click(within(screen.getByRole('radiogroup', { name: zh.swearLevel })).getByRole('radio', { name: zh.light }))
  const input = screen.getByRole('textbox', { name: '词表' })
  for (const value of ['词一', '词一、', '词一、词二']) {
    fireEvent.change(input, { target: { value } })
    expect(input).toHaveProperty('value', value)
  }
  fireEvent.click(screen.getByRole('button', { name: zh.floatingSaveAll }))
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: '确认保存' })) })
  expect(f.props.companionActions.savePersona).toHaveBeenCalledWith(expect.objectContaining({ style: styleContaining({ swearLevel: 'light', swearWords: ['词一', '词二'] }) }), expect.any(Object), expect.any(AbortSignal))
})

it('keeps unsaved persona and trait drafts across tabs and a resource loading-to-live refresh', async () => {
  const f = ownerFixture(data(false))
  const view = await renderOwnerSettings(f.props)
  expect(screen.getByRole('textbox', { name: '搭子名称' })).toBeTruthy()
  fireEvent.change(screen.getByRole('textbox', { name: '搭子名称' }), { target: { value: '尚未提交的名称' } })
  fireEvent.change(screen.getByRole('textbox', { name: zh.addTrait }), { target: { value: '尚未提交的模拟特征' } })
  fireEvent.click(screen.getByRole('tab', { name: '记忆' }))
  fireEvent.click(screen.getByRole('tab', { name: '搭子' }))
  fireEvent.click(screen.getByRole('button', { name: zh.openCompanionSettings }))
  expect(screen.getByRole('textbox', { name: '搭子名称' })).toHaveProperty('value', '尚未提交的名称')
  expect(screen.getByRole('textbox', { name: zh.addTrait })).toHaveProperty('value', '尚未提交的模拟特征')
  f.setLoading(true); view.rerender(<CompanionPage {...f.props} />)
  expect(screen.queryByRole('textbox', { name: '搭子名称' })).toBeNull()
  f.setLoading(false); view.rerender(<CompanionPage {...f.props} />)
  expect(screen.getByRole('textbox', { name: '搭子名称' })).toHaveProperty('value', '尚未提交的名称')
  expect(screen.getByRole('textbox', { name: zh.addTrait })).toHaveProperty('value', '尚未提交的模拟特征')
})

it('keeps identity and expression drafts together in the single floating save bar and discards cleanly', async () => {
  const f = ownerFixture(data(false))
  await renderOwnerSettings(f.props)
  const identityCard = screen.getByRole('region', { name: zh.homePersonaTitle })
  const styleCard = screen.getByRole('region', { name: zh.style })
  fireEvent.change(within(identityCard).getByRole('textbox', { name: zh.personaName }), { target: { value: '尚未提交的名称' } })
  fireEvent.change(within(styleCard).getByRole('slider', { name: zh.sass }), { target: { value: '85' } })
  expect(within(identityCard).queryByRole('button', { name: zh.savePersona })).toBeNull()
  expect(within(styleCard).queryByRole('button', { name: zh.homeSaveStyle })).toBeNull()
  const floatingBar = screen.getByRole('region', { name: zh.floatingSaveBarAria })
  expect(within(floatingBar).getByText(zh.floatingUnsavedBoth)).toBeTruthy()

  fireEvent.click(within(floatingBar).getByRole('button', { name: zh.floatingDiscardAll }))
  expect(within(identityCard).getByRole('textbox', { name: zh.personaName })).toHaveProperty('value', '小鱼')
  expect(within(styleCard).getByRole('slider', { name: zh.sass })).toHaveProperty('value', '15')
  expect(screen.queryByRole('region', { name: zh.floatingSaveBarAria })).toBeNull()
  expect(f.props.companionActions.savePersona).not.toHaveBeenCalled()
})

it('submits staged identity and expression fields together through the single floating save bar when confirmed', async () => {
  const value = data(false), f = ownerFixture(value)
  const savePersona = vi.fn(async (update: PersonaUpdate, _expected: Pick<PersonaRecord, 'name' | 'description' | 'style'>, _signal: AbortSignal) => ({ ...value.persona, ...update, style: { ...value.persona.style, ...update.style } }))
  f.props.companionActions.savePersona = savePersona
  await renderOwnerSettings(f.props)
  const identityCard = screen.getByRole('region', { name: zh.homePersonaTitle })
  const styleCard = screen.getByRole('region', { name: zh.style })
  fireEvent.change(within(identityCard).getByRole('textbox', { name: zh.personaName }), { target: { value: '月月' } })
  fireEvent.click(within(within(styleCard).getByRole('radiogroup', { name: zh.length })).getByRole('radio', { name: zh.styleShort }))

  fireEvent.click(screen.getByRole('button', { name: zh.floatingSaveAll }))
  await act(async () => { fireEvent.click(within(screen.getByRole('dialog', { name: zh.confirmPersona })).getByRole('button', { name: zh.confirmSave })) })
  const mergedUpdate = savePersona.mock.calls[0]![0]
  expect(mergedUpdate).toMatchObject({ name: '月月', description: '一起探索与完成工作', style: styleContaining({ length: 'short' }) })
  expect(savePersona.mock.calls[0]![1]).toMatchObject({ name: '小鱼', style: styleContaining({ length: 'normal' }) })
  expect(screen.queryByRole('region', { name: zh.floatingSaveBarAria })).toBeNull()
})

it('keeps drafts when saving a baseline and clears them only after restoring it', async () => {
  const value = data(false), f = ownerFixture(value)
  const restoredPersona = { ...value.persona, name: '基准名', style: { ...value.persona.style, length: 'short' as const } }
  const savePersonaBaseline = vi.fn(async () => {}), restorePersonaBaseline = vi.fn(async () => ({ persona: restoredPersona }))
  f.props.companionActions.personaBaseline = vi.fn(async () => null)
  f.props.companionActions.savePersonaBaseline = savePersonaBaseline
  f.props.companionActions.restorePersonaBaseline = restorePersonaBaseline
  const view = await renderOwnerSettings(f.props)
  const studioGrid = view.container.querySelector('[class*="studioGrid"]')
  expect(studioGrid?.getAttribute('data-single')).toBe('true')
  expect(view.container.querySelector('aside')).toBeNull()
  expect(screen.queryByRole('region', { name: '人格基准' })).toBeNull()
  expect(screen.queryByText('名字也是人设的一部分')).toBeNull()
  expect(screen.queryByText('保存后，所有会话使用同一份人设。')).toBeNull()

  const identityCard = screen.getByRole('region', { name: zh.homePersonaTitle })
  const styleCard = screen.getByRole('region', { name: zh.style })
  const tools = within(identityCard).getByText(zh.personaTools)
  expect(tools.closest('details')?.open).toBe(false)
  fireEvent.click(tools)
  expect(tools.closest('details')?.open).toBe(true)
  expect(within(identityCard).getByRole('button', { name: zh.personaCardImport })).toBeTruthy()
  const baselineTools = within(identityCard).getByText(zh.personaBaselineTools)
  expect(baselineTools.closest('details')?.open).toBe(false)
  fireEvent.click(baselineTools)
  const saveBaselineBtn = within(identityCard).getByRole('button', { name: zh.saveBaseline })
  const restoreBaselineBtn = within(identityCard).getByRole('button', { name: zh.restoreBaseline })
  expect(saveBaselineBtn.getAttribute('title')).toBe(zh.baselineHint)
  expect(restoreBaselineBtn.getAttribute('title')).toBe(zh.baselineHint)
  expect(within(identityCard).queryByText(zh.baselineDraftHint)).toBeNull()

  fireEvent.change(within(identityCard).getByRole('textbox', { name: zh.personaName }), { target: { value: '尚未提交的名称' } })
  fireEvent.click(within(within(styleCard).getByRole('radiogroup', { name: zh.length })).getByRole('radio', { name: zh.styleShort }))
  expect(screen.getByRole('region', { name: zh.floatingSaveBarAria })).toBeTruthy()

  await act(async () => { fireEvent.click(saveBaselineBtn) })
  expect(savePersonaBaseline).toHaveBeenCalledWith(expect.any(AbortSignal))
  expect(screen.getByRole('status').textContent).toContain(zh.baselineSavedDraftsKept)
  expect(within(identityCard).getByRole('textbox', { name: zh.personaName })).toHaveProperty('value', '尚未提交的名称')
  expect(within(styleCard).getByRole('radio', { name: zh.styleShort })).toHaveProperty('checked', true)

  await act(async () => { fireEvent.click(screen.getByRole('button', { name: zh.restoreBaseline })) })
  expect(restorePersonaBaseline).not.toHaveBeenCalled()
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: zh.confirmRestoreBaseline })) })
  expect(restorePersonaBaseline).toHaveBeenCalledWith(expect.any(AbortSignal))
  expect(screen.getByRole('status').textContent).toContain(zh.baselineRestoredDraftsCleared)
  expect(within(identityCard).getByRole('textbox', { name: zh.personaName })).toHaveProperty('value', '基准名')
  expect(within(styleCard).getByRole('radio', { name: zh.styleShort })).toHaveProperty('checked', true)
  expect(screen.queryByRole('region', { name: zh.floatingSaveBarAria })).toBeNull()

  fireEvent.change(within(identityCard).getByRole('textbox', { name: zh.personaName }), { target: { value: '恢复后名称' } })
  fireEvent.click(screen.getByRole('button', { name: zh.floatingSaveAll }))
  await act(async () => { fireEvent.click(within(screen.getByRole('dialog', { name: zh.confirmPersona })).getByRole('button', { name: zh.confirmSave })) })
  expect(f.props.companionActions.savePersona).toHaveBeenCalledWith(expect.objectContaining({ name: '恢复后名称' }),
    expect.objectContaining({ name: '基准名', style: styleContaining({ length: 'short' }) }), expect.any(AbortSignal))
})

it('restores independent drafts after unmount while their committed fields still match', async () => {
  const f = fixture(data(false))
  const companionActions = { savePersona: vi.fn(async () => data(false).persona) }
  const view = render(<MemoryEntry {...f.props} companionActions={companionActions} presentation="page" />)
  fireEvent.change(screen.getByRole('textbox', { name: zh.personaName }), { target: { value: '卸载前名称' } })
  fireEvent.click(within(screen.getByRole('region', { name: zh.style })).getByRole('radio', { name: zh.styleShort }))
  view.unmount()

  render(<MemoryEntry {...f.props} companionActions={companionActions} presentation="page" />)
  await waitFor(() =>{  expect(screen.getByRole('textbox', { name: zh.personaName })).toHaveProperty('value', '卸载前名称') })
  const styleCard = screen.getByRole('region', { name: zh.style })
  expect(within(styleCard).getByRole('radio', { name: zh.styleShort })).toHaveProperty('checked', true)
  expect(within(screen.getByRole('region', { name: zh.floatingSaveBarAria })).getByText(zh.floatingUnsavedBoth)).toBeTruthy()
})

it('does not restore a draft whose committed fields changed underneath it', async () => {
  const value = data(false)
  const staleBase = { name: '旧名字', description: value.persona.description, style: value.persona.style }
  window.sessionStorage.setItem('avenlo.companion.persona-drafts.v1', JSON.stringify({
    version: 1, identity: { expected: staleBase, value: { name: '过期草稿', description: value.persona.description } },
    style: null, trait: '', traitEdit: null,
  }))
  const f = ownerFixture(value)
  await renderOwnerSettings(f.props)
  await waitFor(() =>{  expect(screen.getByRole('textbox', { name: zh.personaName })).toHaveProperty('value', '小鱼') })
  expect(screen.queryByText('过期草稿')).toBeNull()
  expect(screen.getByRole('status').textContent).toContain(zh.personaDraftDiscarded)
  await waitFor(() =>{  expect(window.sessionStorage.getItem('avenlo.companion.persona-drafts.v1')).toBeNull() })
})

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: Error) => void
  const promise = new Promise<T>((accept, refuse) => { resolve = accept; reject = refuse })
  return { promise, resolve, reject }
}
function closePanel(method: 'button' | 'escape' | 'outside') {
  if (method === 'button') fireEvent.click(screen.getByRole('button', { name: '关闭' }))
  else if (method === 'escape') fireEvent.keyDown(screen.getByRole('dialog', { name: '记忆簿' }), { key: 'Escape' })
  else fireEvent.pointerDown(document.body)
}

it.each(['搭子', '历史与演化'])('preserves correction text and expiry across the %s tab', (tab) => {
  const f = fixture(data(false))
  render(<MemoryEntry {...f.props} />)
  fireEvent.click(screen.getByRole('button', { name: '记忆簿' }))
  requestCorrect()
  fireEvent.change(screen.getByRole('textbox', { name: '记忆正文' }), { target: { value: '尚未保存的更正' } })
  fireEvent.change(screen.getByRole('textbox', { name: zh.expiry }), { target: { value: '2030-01-01T00:00:00.000Z' } })
  fireEvent.click(screen.getByRole('tab', { name: tab }))
  fireEvent.click(screen.getByRole('tab', { name: '记忆' }))

  expect(screen.getByRole('textbox', { name: '记忆正文' })).toHaveProperty('value', '尚未保存的更正')
  expect(screen.getByRole('textbox', { name: zh.expiry })).toHaveProperty('value', '2030-01-01T00:00:00.000Z')
  expect(f.actions.correct).not.toHaveBeenCalled()
})

it.each(['button', 'escape', 'outside'] as const)('preserves the local correction across explicit %s dismissal and reopening', (method) => {
  const f = fixture(data(false))
  render(<MemoryEntry {...f.props} />)
  fireEvent.click(screen.getByRole('button', { name: '记忆簿' }))
  requestCorrect()
  fireEvent.change(screen.getByRole('textbox', { name: '记忆正文' }), { target: { value: '关闭前的编辑' } })
  closePanel(method)
  expect(screen.queryByRole('dialog', { name: '记忆簿' })).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: '记忆簿' }))

  expect(screen.getByRole('textbox', { name: '记忆正文' })).toHaveProperty('value', '关闭前的编辑')
})

it('preserves correction drafts across failed resource refresh and retry', () => {
  const f = fixture(data(false)), view = render(<MemoryEntry {...f.props} />)
  fireEvent.click(screen.getByRole('button', { name: '记忆簿' }))
  requestCorrect()
  fireEvent.change(screen.getByRole('textbox', { name: '记忆正文' }), { target: { value: '刷新前的编辑' } })
  f.setFailed(true); view.rerender(<MemoryEntry {...f.props} />)
  expect(screen.getByRole('alert').textContent).toContain('暂时无法读取')
  f.setFailed(false); fireEvent.click(screen.getByRole('button', { name: '重试' }))

  expect(screen.getByRole('textbox', { name: '记忆正文' })).toHaveProperty('value', '刷新前的编辑')
})

it('preserves drafts by record ID across current-record pagination', () => {
  const value = data(false), first = value.approved[0]!, second = { ...first, id: 'other-record' as MemoryId, text: '另一条现状' }
  const f = fixture(value)
  const useResource = ((address: string) => {
    const page = Number(address.split('/')[5] ?? 0)
    return { status: address ? 'live' : 'none', value: address ? { ...value, approved: page === 0 ? [first] : [second], approvedPage: page, approvedPages: 2 } : undefined, failure: undefined }
  }) as MemoryEntryProps['useResource']
  render(<MemoryEntry {...f.props} useResource={useResource} />)
  fireEvent.click(screen.getByRole('button', { name: '记忆簿' }))
  requestCorrect()
  fireEvent.change(screen.getByRole('textbox', { name: '记忆正文' }), { target: { value: '第一页草稿' } })
  fireEvent.click(within(screen.getByRole('navigation', { name: '已记住的现状' })).getByRole('button', { name: '下一页' }))

  requestCorrect()
  expect(screen.getByRole('textbox', { name: '记忆正文' })).toHaveProperty('value', second.text)
  fireEvent.click(within(screen.getByRole('navigation', { name: '已记住的现状' })).getByRole('button', { name: '上一页' }))

  expect(screen.getByRole('textbox', { name: '记忆正文' })).toHaveProperty('value', '第一页草稿')
})


it('keeps a stale draft visible but prevents saving over changed current content', () => {
  const value = data(false), f = fixture(value), view = render(<MemoryEntry {...f.props} />)
  fireEvent.click(screen.getByRole('button', { name: '记忆簿' }))
  requestCorrect()
  fireEvent.change(screen.getByRole('textbox', { name: '记忆正文' }), { target: { value: '我的旧编辑' } })
  value.approved[0] = { ...value.approved[0]!, text: 'Host新现状' }
  view.rerender(<MemoryEntry {...f.props} />)
  expect(screen.getByRole('textbox', { name: '记忆正文' })).toHaveProperty('value', '我的旧编辑')
  expect(screen.getByRole('button', { name: '保存更正' })).toHaveProperty('disabled', true)
  expect(screen.getByRole('alert').textContent).toContain('这条记忆已变化')
  fireEvent.click(screen.getByRole('button', { name: '取消编辑' }))
  requestCorrect()
  expect(screen.getByRole('textbox', { name: '记忆正文' })).toHaveProperty('value', 'Host新现状')
})

it('does not move an old draft onto a new Host record version', () => {
  const value = data(false), f = fixture(value), view = render(<MemoryEntry {...f.props} />)
  fireEvent.click(screen.getByRole('button', { name: '记忆簿' }))
  requestCorrect()
  fireEvent.change(screen.getByRole('textbox', { name: '记忆正文' }), { target: { value: '旧版本草稿' } })
  value.approved[0] = { ...value.approved[0]!, id: 'new-record-version' as MemoryId, text: '新版本现状' }
  view.rerender(<MemoryEntry {...f.props} />)
  requestCorrect()
  expect(screen.getByRole('textbox', { name: '记忆正文' })).toHaveProperty('value', '新版本现状')
  expect(f.actions.correct).not.toHaveBeenCalled()
})

it.each(['active', 'draft', 'cancelled', 'failed'] as const)('clears a correction only after committed %s outcomes', async (outcome) => {
  const f = fixture(data(false))
  f.actions.correct.mockImplementationOnce(async () => {
    if (outcome === 'failed') throw new Error('save failed')
    return outcome === 'cancelled' ? { cancelled: true } : { state: outcome }
  })
  render(<MemoryEntry {...f.props} />)
  fireEvent.click(screen.getByRole('button', { name: '记忆簿' }))
  requestCorrect()
  fireEvent.change(screen.getByRole('textbox', { name: '记忆正文' }), { target: { value: '本次更正' } })
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: '保存更正' })) })
  if (outcome === 'active' || outcome === 'draft') expect(screen.queryByRole('textbox', { name: '记忆正文' })).toBeNull()
  else expect(screen.getByRole('textbox', { name: '记忆正文' })).toHaveProperty('value', '本次更正')
})

it.each(['button', 'escape', 'outside'] as const)('does not reopen after a pending correction and %s dismissal', async (method) => {
  for (const outcome of ['success', 'failed', 'cancelled'] as const) {
    const f = fixture(data(false)), operation = deferred<{}>(), view = render(<MemoryEntry {...f.props} />)
    f.actions.correct.mockImplementationOnce(() => operation.promise)
    fireEvent.click(screen.getByRole('button', { name: '记忆簿' }))
    requestCorrect()
    fireEvent.change(screen.getByRole('textbox', { name: '记忆正文' }), { target: { value: '等待中的更正' } })
    fireEvent.click(screen.getByRole('button', { name: '保存更正' }))
    closePanel(method)
    expect(screen.queryByRole('dialog', { name: '记忆簿' })).toBeNull()
    await act(async () => {
      if (outcome === 'failed') operation.reject(new Error('late failure'))
      else operation.resolve(outcome === 'cancelled' ? { cancelled: true } : {})
      await operation.promise.catch(() => undefined)
    })
    expect(screen.queryByRole('dialog', { name: '记忆簿' }), outcome).toBeNull()
    expect(f.actions.correct).toHaveBeenCalledTimes(1)
    view.unmount()
  }
})

it.each(['success', 'failed', 'cancelled'] as const)('restores a temporarily hidden question panel after %s', async (outcome) => {
  const f = fixture(data(false)), operation = deferred<{ cancelled: boolean }>()
  render(<MemoryEntry {...f.props} remember={() => operation.promise} />)
  fireEvent.click(screen.getByRole('button', { name: '记忆簿' }))
  fireEvent.click(screen.getByRole('button', { name: zh.manual }))
  fireEvent.change(screen.getByRole('textbox', { name: '手动记下 · 记忆正文' }), { target: { value: '我有高血压' } })
  fireEvent.click(screen.getByRole('button', { name: zh.save }))
  expect(screen.queryByRole('dialog', { name: '记忆簿' })).toBeNull()
  await act(async () => {
    if (outcome === 'failed') operation.reject(new Error('question failed'))
    else operation.resolve({ cancelled: outcome === 'cancelled' })
    await operation.promise.catch(() => undefined)
  })
  expect(screen.getByRole('dialog', { name: '记忆簿' })).toBeTruthy()
})

it('makes room for the official Session confirmation during a manual remember', async () => {
  const f = fixture(data(false)), operation = deferred<{ cancelled: boolean }>()
  render(<MemoryEntry {...f.props} remember={() => operation.promise} />)
  fireEvent.click(screen.getByRole('button', { name: '记忆簿' }))
  expect(document.querySelectorAll('details')).toHaveLength(0)
  fireEvent.click(screen.getByRole('button', { name: '手动记下' }))
  fireEvent.change(screen.getByRole('textbox', { name: '手动记下 · 记忆正文' }), { target: { value: '我有高血压' } })
  fireEvent.click(screen.getByRole('button', { name: '记住' }))
  expect(screen.queryByRole('dialog', { name: '记忆簿' })).toBeNull()
  await act(async () => { operation.resolve({ cancelled: true }); await operation.promise })
  expect(screen.getByRole('dialog', { name: '记忆簿' })).toBeTruthy()
  expect(screen.getByRole('textbox', { name: '手动记下 · 记忆正文' })).toHaveProperty('value', '我有高血压')
})

it('makes room for the official Session confirmation during a correction', async () => {
  const f = fixture(data(false)), operation = deferred<{ cancelled: boolean }>()
  render(<MemoryEntry {...f.props} correct={() => operation.promise} />)
  fireEvent.click(screen.getByRole('button', { name: '记忆簿' }))
  requestCorrect()
  fireEvent.change(screen.getByRole('textbox', { name: '记忆正文' }), { target: { value: '我有高血压' } })
  fireEvent.click(screen.getByRole('button', { name: '保存更正' }))
  expect(screen.queryByRole('dialog', { name: '记忆簿' })).toBeNull()
  await act(async () => { operation.resolve({ cancelled: true }); await operation.promise })
  expect(screen.getByRole('dialog', { name: '记忆簿' })).toBeTruthy()
  expect(screen.getByRole('textbox', { name: '记忆正文' })).toHaveProperty('value', '我有高血压')
})

it('refreshes the open Session resource when the Host publishes a change', async () => {
  const f = fixture(data(false))
  let update: (() => void) | undefined
  let subscription: AbortSignal | undefined
  const subscribeChanges: NonNullable<MemoryEntryProps['subscribeChanges']> = (next, signal) => {
    update = next
    subscription = signal
  }
  render(<MemoryEntry {...f.props} subscribeChanges={subscribeChanges} />)
  fireEvent.click(screen.getByRole('button', { name: '记忆簿' }))
  const original = f.addresses.at(-1)
  expect(subscription?.aborted).toBe(false)
  await act(async () => { update?.() })
  expect(f.addresses.at(-1)).not.toBe(original)
  fireEvent.click(screen.getByRole('button', { name: '关闭' }))
  expect(subscription?.aborted).toBe(true)
})

it('aborts pending work on unmount and does not inherit drafts in a new Session entry', async () => {
  const f = fixture(data(false)), operation = deferred<{}>()
  let signal: AbortSignal | undefined
  const correct: MemoryEntryProps['correct'] = (_id, _text, _expiry, current) => { signal = current; return operation.promise }
  const view = render(<MemoryEntry {...f.props} correct={correct} />)
  fireEvent.click(screen.getByRole('button', { name: '记忆簿' }))
  requestCorrect()
  fireEvent.change(screen.getByRole('textbox', { name: '记忆正文' }), { target: { value: '原会话编辑' } })
  fireEvent.click(screen.getByRole('button', { name: '保存更正' }))
  view.unmount(); expect(signal?.aborted).toBe(true)
  const other = fixture(data(false))
  render(<MemoryEntry {...other.props} sessionId={'other-session' as SessionId} />)
  await act(async () => { operation.resolve({}); await operation.promise })
  expect(screen.queryByRole('dialog', { name: '记忆簿' })).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: '记忆簿' }))
  requestCorrect()
  expect(screen.getByRole('textbox', { name: '记忆正文' })).toHaveProperty('value', '一起讨论过网络')
})

it('honors the Host undone flag even when its undo audit is on another page', () => {
  const value = data(false), sample = value.approved[0]!
  const entry = { id: 'original-change', kind: 'replace' as const, at: sample.createdAt, oldIds: [], newIds: [], summary: '已跨页撤销', before: [], guards: [], undone: true }
  value.evolutions = [entry, { ...entry, id: 'still-current', summary: '尚未撤销', undone: false }]
  value.evolutionTotal = 2; value.evolutionPages = 2; value.evolutionPage = 1
  const f = fixture(value)
  render(<MemoryEntry {...f.props} />)
  fireEvent.click(screen.getByRole('button', { name: '记忆簿' }))
  fireEvent.click(screen.getByRole('tab', { name: '历史与演化' }))
  expect(screen.getByRole('tab', { name: /^演化 2$/u }).getAttribute('aria-selected')).toBe('true')
  const rows = screen.getAllByRole('button', { name: '撤销此次演化' })
  expect(rows[0]).toHaveProperty('disabled', true); expect(rows[1]).toHaveProperty('disabled', false)
  fireEvent.click(rows[0]!); expect(f.actions.undo).not.toHaveBeenCalled()
})

it('keeps a user-openable empty entry and omits cautious drafts completely', () => {
  const f = fixture(data(false))
  render(<MemoryEntry {...f.props} />)
  expect(f.addresses.every(address => address === '')).toBe(true)
  fireEvent.click(screen.getByRole('button', { name: '记忆簿' }))
  expect(screen.getByRole('dialog', { name: '记忆簿' })).toBeTruthy()
  expect(screen.queryByRole('region', { name: zh.pending })).toBeNull()
  expect(screen.queryByText('当前没有谨慎草稿')).toBeNull()
  expect(screen.queryByRole('checkbox', { name: zh.cautious })).toBeNull()
  expect(screen.queryByRole('button', { name: '处理本页草稿' })).toBeNull()
  expect(f.review).not.toHaveBeenCalled()
  expect(f.addresses.at(-1)).toContain('dsh-resource://avenlomemory/')
})

it('reads approved memory, persona, and lightweight pending updates card while keeping legacy cautious toggle hidden', () => {
  const f = fixture()
  render(<MemoryEntry {...f.props} />)
  const trigger = screen.getByRole('button', { name: '记忆簿' })
  expect(trigger.textContent).not.toContain('1')
  fireEvent.click(trigger)
  expect(screen.getByText('一起讨论过网络')).toBeTruthy()
  const pendingSection = screen.getByRole('region', { name: zh.pendingUpdatesTitle })
  expect(within(pendingSection).getByText('用户偏好绿茶')).toBeTruthy()
  expect(screen.queryByRole('region', { name: zh.pending })).toBeNull()
  expect(screen.queryByRole('checkbox', { name: zh.cautious })).toBeNull()
  fireEvent.click(screen.getByRole('tab', { name: '搭子' }))
  expect(within(screen.getByRole('dialog', { name: '记忆簿' })).getByText('小鱼')).toBeTruthy()
  expect(f.review).not.toHaveBeenCalled()
})

it('reports read failure and retries through a new resource address', () => {
  const f = fixture()
  f.setFailed(true)
  render(<MemoryEntry {...f.props} />)
  fireEvent.click(screen.getByRole('button', { name: '记忆簿' }))
  expect(screen.getByRole('alert').textContent).toContain('暂时无法读取')
  const before = f.addresses.at(-1)
  f.setFailed(false)
  fireEvent.click(screen.getByRole('button', { name: '重试' }))
  expect(f.addresses.at(-1)).not.toBe(before)
  expect(screen.getByText('一起讨论过网络')).toBeTruthy()
})

it('closes on Escape and returns focus to its own trigger', () => {
  const f = fixture()
  render(<MemoryEntry {...f.props} />)
  const trigger = screen.getByRole('button', { name: '记忆簿' })
  fireEvent.click(trigger)
  fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' })
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(document.activeElement).toBe(trigger)
})

it('shows a retryable action failure while preserving the manual composer draft', async () => {
  const f = fixture(data(false))
  f.actions.remember.mockRejectedValueOnce(new Error('NO_PROVIDER'))
  render(<MemoryEntry {...f.props} />)
  fireEvent.click(screen.getByRole('button', { name: '记忆簿' }))
  fireEvent.click(screen.getByRole('button', { name: zh.manual }))
  fireEvent.change(screen.getByRole('textbox', { name: '手动记下 · 记忆正文' }), { target: { value: '偏好手冲咖啡' } })
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: zh.save })) })
  expect(screen.getByRole('alert').textContent).toContain('操作未完成')
  expect(screen.getByRole('textbox', { name: '手动记下 · 记忆正文' })).toHaveProperty('value', '偏好手冲咖啡')
})

it('routes correction, scope and forget buttons to Host callbacks and reports the committed result', async () => {
  const f = fixture(data(false))
  render(<MemoryEntry {...f.props} />)
  fireEvent.click(screen.getByRole('button', { name: '记忆簿' }))
  requestCorrect()
  fireEvent.change(screen.getByRole('textbox', { name: '记忆正文' }), { target: { value: '新的原意' } })
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: '保存更正' })) })
  expect(f.actions.correct).toHaveBeenCalledWith('approved-one', '新的原意', undefined, expect.any(AbortSignal))
  expect(screen.getByRole('status').textContent).toContain('已更正')
  fireEvent.click(screen.getByRole('button', { name: zh.memoryDetails }))
  await act(async () => { fireEvent.change(screen.getByRole('combobox', { name: '使用范围' }), { target: { value: 'session' } }) })
  expect(f.actions.changeScope).toHaveBeenCalledWith('approved-one', 'session', expect.any(AbortSignal))
  requestForget()
  expect(f.actions.forget).not.toHaveBeenCalled()
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: zh.confirmForget })) })
  expect(f.actions.forget).toHaveBeenCalledWith(['approved-one'], expect.any(AbortSignal))
})

it('exposes global mood and the human-only growth toggle without invoking any memory writer on read', async () => {
  const f = fixture(data(false))
  render(<MemoryEntry {...f.props} />)
  fireEvent.click(screen.getByRole('button', { name: '记忆簿' }))
  fireEvent.click(screen.getByRole('tab', { name: '搭子' }))
  expect(screen.getByText('轻松')).toBeTruthy()
  for (const action of Object.values(f.actions)) expect(action).not.toHaveBeenCalled()
  await act(async () => { fireEvent.click(screen.getByRole('checkbox', { name: zh.growthToggle })) })
  expect(f.actions.setGrowthEnabled).toHaveBeenCalledWith(false, expect.any(AbortSignal))
  expect(screen.getByRole('status').textContent).toContain('成长已关闭')
})

it('keeps the actual old record on failure and distinguishes cancellation from success', async () => {
  const f = fixture(data(false))
  f.actions.forget.mockRejectedValueOnce(new Error('disk write failed'))
  render(<MemoryEntry {...f.props} />)
  fireEvent.click(screen.getByRole('button', { name: '记忆簿' }))
  requestForget()
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: zh.confirmForget })) })
  expect(screen.getByRole('alert').textContent).toContain('disk write failed')
  expect(screen.getByText('一起讨论过网络')).toBeTruthy()
  f.actions.changeScope.mockResolvedValueOnce({ cancelled: true })
  fireEvent.click(screen.getByRole('button', { name: zh.memoryDetails }))
  await act(async () => { fireEvent.change(screen.getByRole('combobox', { name: '使用范围' }), { target: { value: 'session' } }) })
  expect(screen.getByRole('status').textContent).toContain('已取消')
})

it('shows recent notes and expiry history, routes undo, and supports inline manual remembering without cautious mode', async () => {
  const value = data(false), old = value.approved[0]!
  if (old.source.kind === 'owner-ui' || old.source.kind === 'subagent-proposal') throw new Error('This recent-note fixture requires a real Session source')
  value.recent = [{ id: 'near', at: old.createdAt, text: '最近一起画过图', source: old.source, sharing: 'session', shadowedSeqs: [] }]
  value.history = [{ ...old, status: 'expired' }]
  value.evolutions = [{ id: 'expiry-one', kind: 'expire', at: old.createdAt, oldIds: [old.id], newIds: [], summary: '到期保留历史', before: [{ ...old }], guards: [{ ...old, status: 'expired' }], undone: false }]
  value.historyTotal = 1; value.evolutionTotal = 1
  const f = fixture(value)
  render(<MemoryEntry {...f.props} />)
  fireEvent.click(screen.getByRole('button', { name: '记忆簿' }))
  expect(screen.getByText('最近一起画过图')).toBeTruthy()
  expect(screen.queryByRole('checkbox', { name: '保存前先留草稿' })).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: '手动记下' }))
  fireEvent.change(screen.getByRole('textbox', { name: '手动记下 · 记忆正文' }), { target: { value: '喜欢用图理解' } })
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: '记住' })) })
  expect(f.actions.remember).toHaveBeenCalledWith('喜欢用图理解', 'user_fact', undefined, undefined, expect.any(AbortSignal))
  expect(screen.queryByRole('textbox', { name: '手动记下 · 记忆正文' })).toBeNull()
  fireEvent.click(screen.getByRole('tab', { name: '历史与演化' }))
  expect(screen.getByRole('tab', { name: /^演化 1$/u }).getAttribute('aria-selected')).toBe('true')
  fireEvent.click(screen.getByRole('tab', { name: '变更记录 1' }))
  expect(screen.getByText(/已到期/)).toBeTruthy()
  fireEvent.click(screen.getByRole('tab', { name: /^演化 1$/u }))
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: '撤销此次演化' })) })
  expect(f.actions.undo).toHaveBeenCalledWith('expiry-one', expect.any(AbortSignal))
})

it('keeps the current page intact while history and evolution pages move separately', () => {
  const value = data(false), sample = value.approved[0]!
  const current = Array.from({ length: 5 }, (_, index) => ({ ...sample, id: `current-${index}` as MemoryId, text: `现状${index}` }))
  const historical = Array.from({ length: 25 }, (_, index) => ({ ...sample, id: `history-${index}` as MemoryId, status: 'superseded' as const, text: `历史${index}` }))
  const changes = Array.from({ length: 25 }, (_, index) => ({ id: `evolution-${index}`, at: sample.createdAt, kind: 'undo' as const, oldIds: [], newIds: [], before: [], guards: [], summary: `演化${index}`, undone: false }))
  const f = fixture(value), addresses: string[] = []
  const useResource = ((address: string) => {
    addresses.push(address)
    const parts = address.split('/'), approvedPage = Number(parts[5] ?? 0), historyPage = Number(parts[6] ?? 0), evolutionPage = Number(parts[7] ?? 0)
    return { status: address ? 'live' : 'none', value: address ? { ...value, approved: current.slice(approvedPage * 20, (approvedPage + 1) * 20), approvedPage: 0, approvedPages: 1,
      history: historical.slice(historyPage * 20, (historyPage + 1) * 20), historyPage, historyPages: 2, historyTotal: historical.length,
      evolutions: changes.slice(evolutionPage * 20, (evolutionPage + 1) * 20),
      evolutionPage, evolutionPages: 2, evolutionTotal: changes.length,
    } : undefined, failure: undefined }
  }) as MemoryEntryProps['useResource']
  render(<MemoryEntry {...f.props} useResource={useResource} />)
  fireEvent.click(screen.getByRole('button', { name: '记忆簿' }))
  expect(screen.queryByRole('button', { name: '下一页' })).toBeNull()
  fireEvent.click(screen.getByRole('tab', { name: '历史与演化' }))
  expect(screen.getByRole('tab', { name: '变更记录 25' })).toBeTruthy()
  expect(screen.getByRole('tab', { name: `${zh.evolutionTab} 25` }).getAttribute('aria-selected')).toBe('true')
  fireEvent.click(screen.getByRole('tab', { name: '变更记录 25' }))
  fireEvent.click(within(screen.getByRole('navigation', { name: '历史记录' })).getByRole('button', { name: '下一页' }))
  expect(screen.getByText('历史20')).toBeTruthy()
  fireEvent.click(screen.getByRole('tab', { name: `${zh.evolutionTab} 25` }))
  expect(screen.queryByText('历史20')).toBeNull()
  fireEvent.click(within(screen.getByRole('navigation', { name: '演化记录' })).getByRole('button', { name: '下一页' }))
  expect(screen.getByText(/演化20$/u)).toBeTruthy()
  fireEvent.click(screen.getByRole('tab', { name: '记忆' }))
  expect(screen.getByText('现状0')).toBeTruthy(); expect(screen.getByText('现状4')).toBeTruthy()
  expect(screen.queryByText('还没有记下的内容，你可以直接在这里记一条。')).toBeNull()
  expect(screen.queryByRole('button', { name: '下一页' })).toBeNull()
  expect(addresses.at(-1)).toContain('/0/0/1/1/')
})

it('preserves lifestyle drafts through top-level tabs and owner loading while releasing its resource', () => {
  const f = ownerFixture(data(false)), addresses: string[] = []
  let loading = false
  f.props.useResource = ((address: string) => {
    addresses.push(address)
    if (!address) return { status: 'none', value: undefined }
    if (address.includes('avenlolifestyle')) return { status: 'live', value: lifestyleFixture() }
    return loading ? { status: 'loading', value: undefined } : { status: 'live', value: data(false) }
  }) as CompanionPageProps['useResource']
  const view = render(<CompanionPage {...f.props} />)
  fireEvent.click(screen.getByRole('tab', { name: '生活' }))
  fireEvent.click(screen.getByRole('tab', { name: zh.lifeDiaryReview }))
  fireEvent.click(screen.getByRole('button', { name: zh.lifeOpenWriter }))
  fireEvent.click(screen.getByRole('button', { name: '手动写日记' }))
  fireEvent.change(screen.getByLabelText(zh.lifeDiaryText), { target: { value: '跨顶层草稿' } })
  fireEvent.click(screen.getByRole('tab', { name: zh.lifeBodyNow }))
  fireEvent.click(screen.getByText(zh.lifeMoreNotes))
  fireEvent.change(screen.getByLabelText(zh.lifeBodyNote), { target: { value: '身体草稿' } })
  fireEvent.click(screen.getByRole('tab', { name: zh.lifeRoutine }))
  fireEvent.change(screen.getByLabelText(zh.lifeScheduleNote), { target: { value: '作息草稿' } })
  fireEvent.click(screen.getByRole('tab', { name: zh.lifeDiaryReview }))
  fireEvent.click(screen.getByRole('tab', { name: '记忆' }))
  expect(addresses.at(-1)).toBe('')
  fireEvent.click(screen.getByRole('tab', { name: '生活' }))
  expect(screen.getByLabelText(zh.lifeDiaryText)).toHaveProperty('value', '跨顶层草稿')
  loading = true; view.rerender(<CompanionPage {...f.props} />)
  loading = false; view.rerender(<CompanionPage {...f.props} />)
  expect(screen.getByLabelText(zh.lifeDiaryText)).toHaveProperty('value', '跨顶层草稿')
  fireEvent.click(screen.getByRole('tab', { name: zh.lifeBodyNow }))
  expect(screen.getByLabelText(zh.lifeBodyNote)).toHaveProperty('value', '身体草稿')
  fireEvent.click(screen.getByRole('tab', { name: zh.lifeRoutine }))
  expect(screen.getByLabelText(zh.lifeScheduleNote)).toHaveProperty('value', '作息草稿')
})

it('omits internal numeric importance spinbutton from MemoryRecordRow details while keeping pin and scope controls', () => {
  const value = data(false), f = fixture(value)
  const setPreference = vi.fn(async () => {})
  render(<MemoryEntry {...f.props} setPreference={setPreference} />)
  fireEvent.click(screen.getByRole('button', { name: '记忆簿' }))
  fireEvent.click(screen.getByText(zh.memoryDetails))
  expect(screen.queryByLabelText(zh.importance)).toBeNull()
  expect(screen.queryByRole('button', { name: zh.saveImportance })).toBeNull()
})

it('hides the retained lifestyle panel under the real top-level flex CSS on other pages', () => {
  const source = readFileSync(resolve(process.cwd(), 'packages/client/ui-avenlo-memory/src/client/MemoryEntry.module.css'), 'utf8')
  // Load the exact competing layout and hidden rules without unrelated container-query syntax.
  const layoutRules = source.match(/\.homeContent > \[role="tabpanel"\](?:\[hidden\])?[^{}]*\{[^{}]*\}/gu) ?? []
  const style = document.createElement('style')
  style.textContent = layoutRules.join('\n').replace(/\.homeContent\b/gu, `.${entryCss.homeContent}`)
    .replace(/\.homeStack\b/gu, `.${entryCss.homeStack}`)
  document.head.append(style)
  try {
    const f = ownerFixture(data(false))
    f.props.useResource = ((address: string) => address.includes('avenlolifestyle')
      ? { status: 'live', value: lifestyleFixture() }
      : { status: address ? 'live' : 'none', value: address ? data(false) : undefined }) as CompanionPageProps['useResource']
    const view = render(<CompanionPage {...f.props} />)
    fireEvent.click(screen.getByRole('tab', { name: '生活' }))
    const panel = view.container.querySelector<HTMLElement>('[role="tabpanel"][id$="-lifestyle-panel"]')!
    expect(getComputedStyle(panel).display).toBe('flex')
    fireEvent.click(screen.getByRole('tab', { name: zh.lifeDiaryReview }))
    fireEvent.click(screen.getByRole('button', { name: zh.lifeOpenWriter }))
    fireEvent.click(screen.getByRole('button', { name: zh.lifeManualDiary }))
    fireEvent.change(screen.getByLabelText(zh.lifeDiaryText), { target: { value: '隐藏后仍保留草稿' } })
    for (const tab of ['记忆', '历史与演化', '搭子']) {
      fireEvent.click(screen.getByRole('tab', { name: tab }))
      expect(panel.isConnected).toBe(true)
      expect(panel.hidden).toBe(true)
      expect(getComputedStyle(panel).display).toBe('none')
    }
    fireEvent.click(screen.getByRole('tab', { name: '生活' }))
    expect(getComputedStyle(panel).display).toBe('flex')
    expect(screen.getByLabelText(zh.lifeDiaryText)).toHaveProperty('value', '隐藏后仍保留草稿')
  } finally { style.remove() }
})

it('exposes personal todos on the owner companion page without changing other tabs', async () => {
  const f = ownerFixture(data(false))
  render(<CompanionPage {...f.props} />)
  fireEvent.click(screen.getByRole('tab', { name: '个人待办' }))
  expect(await screen.findByText('个人待办暂不可用')).toBeTruthy()
  expect(screen.getAllByRole('tabpanel')).toHaveLength(1)
  fireEvent.click(screen.getByRole('tab', { name: '搭子' }))
  fireEvent.click(screen.getByRole('button', { name: zh.openCompanionSettings }))
  expect(await screen.findByRole('region', { name: '表达设置' })).toBeTruthy()
})

it('validates the shared todo limit by Unicode code point before dispatch', async () => {
  const add = vi.fn(async () => {})
  render(<PersonalTodos active t={key => zh[key]} actions={{ available: () => true, list: async () => [], add,
    update: vi.fn(), remove: vi.fn() }} />)
  const input = screen.getByRole('textbox', { name: '待办内容' })
  const button = screen.getByRole('button', { name: '添加待办' })
  await waitFor(() => { expect(screen.getByText('还没有待办')).toBeTruthy() })
  fireEvent.change(input, { target: { value: '🐟'.repeat(201) } })
  expect(button).toHaveProperty('disabled', true)
  expect(screen.getByRole('alert').textContent).toContain('200')
  fireEvent.submit(input.closest('form')!)
  expect(add).not.toHaveBeenCalled()
  fireEvent.change(input, { target: { value: '🐟'.repeat(200) } })
  await act(async () => { fireEvent.click(button) })
  expect(add).toHaveBeenCalledWith({ text: '🐟'.repeat(200), dueAt: null }, expect.any(AbortSignal))
})

it('preserves a pending todo mutation across background refresh and displays only confirmed status', async () => {
  const result = deferred<undefined>()
  const row = { id: 'todo-1', text: '联系项目', done: false, dueAt: null, updatedAt: 1 }
  let signal: AbortSignal | undefined
  let current = row
  const actions = {
    available: () => true, list: async () => [current], add: vi.fn(), remove: vi.fn(),
    update: vi.fn((_id, _patch, _expected, next: AbortSignal) => { signal = next; return result.promise }),
  }
  const t = (key: MemoryKey) => zh[key]
  const view = render(<PersonalTodos active t={t} actions={actions} refreshKey={0} />)
  const toggle = await screen.findByRole('checkbox', { name: '联系项目' })
  fireEvent.click(toggle)
  expect(toggle).toHaveProperty('checked', false)
  view.rerender(<PersonalTodos active t={t} actions={actions} refreshKey={1} />)
  expect(signal?.aborted).toBe(false)
  expect(toggle).toHaveProperty('checked', false)
  current = { ...row, done: true, updatedAt: 2 }
  await act(async () => { result.resolve(undefined); await result.promise })
  await waitFor(() => { expect(screen.getByRole('checkbox', { name: '联系项目' })).toHaveProperty('checked', true) })
  expect(actions.update).toHaveBeenCalledWith('todo-1', { done: true }, 1, expect.any(AbortSignal))
})

it('toggles global silent mode from hero vibe control on CompanionPage without rendering duplicate silentCard', async () => {
  const value = data(false)
  const f = ownerFixture(value)
  const setSilent = vi.fn(async (silent: boolean) => { value.persona.silent = silent; value.current.silent = silent })
  f.props.companionActions.setSilent = setSilent
  render(<CompanionPage {...f.props} />)
  expect(screen.queryByRole('checkbox', { name: '全局静默免打扰' })).toBeNull()
  const focusSilentBtn = within(screen.getByRole('group', { name: zh.capsuleVibeGroup })).getByRole('button', { name: zh.capsuleVibeFocusSilent })
  await act(async () => { fireEvent.click(focusSilentBtn) })
  expect(setSilent).toHaveBeenCalledWith(true, expect.any(AbortSignal))
})

it('enables search box, category and scope tags/filters in session popover mode', async () => {
  const value = data(false)
  const f = fixture(value)
  render(<MemoryEntry {...f.props} />)
  fireEvent.click(screen.getByRole('button', { name: '记忆簿' }))
  const row = screen.getByText('一起讨论过网络').closest('li')!
  expect(within(row).getByText('用户事实')).toBeTruthy()
  expect(within(row).getByText('所有会话')).toBeTruthy()
  fireEvent.change(screen.getByRole('searchbox', { name: '搜索记忆' }), { target: { value: '网络' } })
  fireEvent.click(within(screen.getByRole('group', { name: '记忆类别' })).getByRole('button', { name: '用户事实' }))
  fireEvent.click(within(screen.getByRole('group', { name: '查看范围' })).getByRole('button', { name: '全局' }))
  await waitFor(() => {
    const last = f.addresses.findLast(address => address.startsWith('dsh-resource://avenlomemory/'))!
    const url = new URL(last)
    expect(url.searchParams.get('text')).toBe('网络')
    expect(url.searchParams.get('category')).toBe('user_fact')
    expect(url.searchParams.get('filter')).toBe('global')
  })
})

it('opens a pure memory popover without CompanionCapsuleDeck or companion tab via avenlo:open-memory-entry, and auto-expands manual add in add mode', () => {
  const f = fixture(data(true))
  render(<MemoryEntry {...f.props} />)
  act(() => {
    window.dispatchEvent(new CustomEvent('avenlo:open-memory-entry', {
      detail: { sessionId: 'current-session', open: true, mode: 'list' },
    }))
  })
  const dialog = screen.getByRole('dialog', { name: '记忆簿' })
  expect(within(dialog).queryByRole('group', { name: zh.capsuleVibeGroup })).toBeNull()
  expect(within(dialog).queryByRole('tab', { name: '搭子' })).toBeNull()
  expect(within(dialog).getByRole('tab', { name: '记忆' })).toBeTruthy()
  expect(within(dialog).getByRole('searchbox', { name: '搜索记忆' })).toBeTruthy()
  expect(within(dialog).queryByRole('textbox', { name: '手动记下 · 记忆正文' })).toBeNull()

  act(() => {
    window.dispatchEvent(new CustomEvent('avenlo:open-memory-entry', {
      detail: { sessionId: 'current-session', open: true, mode: 'add' },
    }))
  })
  const input = within(dialog).getByRole('textbox', { name: '手动记下 · 记忆正文' })
  expect(document.activeElement).toBe(input)
  const pending = within(dialog).getByRole('region', { name: zh.pendingUpdatesTitle })
  expect(within(pending).getByRole('button', { name: zh.pendingUpdatesExpand }).getAttribute('aria-expanded')).toBe('false')
  expect(within(pending).queryByRole('button', { name: zh.pendingApproveAction })).toBeNull()
  fireEvent.click(within(pending).getByRole('button', { name: zh.pendingUpdatesExpand }))
  expect(within(pending).getByText('用户偏好绿茶')).toBeTruthy()
  expect(within(pending).getByRole('button', { name: zh.pendingApproveAction })).toBeTruthy()
})

it('exposes scope switching in owner mode and requires confirmation before downgrading another session global memory to session', async () => {
  const value = data(false)
  // Created in 'source', while owner page has 'other-session' selected in sidebar -> cross-session downgrade!
  const f = ownerFixture(value)
  const otherSession = 'other-session' as SessionId
  f.props.useSessions = ((select: (state: unknown) => unknown) => select({ byId: { [otherSession]: { id: otherSession, retainedBy: { mainView: 1 } } } })) as CompanionPageProps['useSessions']
  render(<CompanionPage {...f.props} />)
  fireEvent.click(screen.getByRole('tab', { name: '记忆' }))
  const row = screen.getByText('一起讨论过网络').closest('li')!
  expect(within(row).getByText('所有会话')).toBeTruthy()
  fireEvent.click(within(row).getByText(zh.memoryDetails))
  const scopeGroup = within(row).getByRole('group', { name: '使用范围' })
  await act(async () => { fireEvent.click(within(scopeGroup).getByRole('button', { name: '仅本会话' })) })
  // Must NOT commit silently! Confirmation modal must open.
  expect(f.prepare).toHaveBeenCalledWith({
    kind: 'changeScope',
    id: 'approved-one',
    scope: { kind: 'session', sessionId: otherSession },
  }, expect.any(AbortSignal))
  expect(f.commit).not.toHaveBeenCalled()
  const dialog = screen.getByRole('dialog', { name: '确认记忆变更' })
  await act(async () => { fireEvent.click(within(dialog).getByRole('button', { name: '确认修改' })) })
  expect(f.commit).toHaveBeenCalledWith('owner-plan', expect.any(AbortSignal))
})

it('moves memory to the selected Session workspace only when the workspace membership is known', async () => {
  const f = ownerFixture(data(false))
  const sessionId = 'working-session' as SessionId
  type WorkspaceState = Parameters<Parameters<CompanionPageProps['useWorkspaces']>[0]>[0]
  const original = f.props.useWorkspaces
  f.props.useSessions = select => select({
    ids: [sessionId], phase: 'ready', projectionsBySession: {},
    byId: { [sessionId]: { id: sessionId, displayTitle: 'Active', updatedAt: 1, running: false, blank: false, retainedBy: { mainView: 1 } } },
  })
  const result = render(<CompanionPage {...f.props} />)
  fireEvent.click(screen.getByRole('tab', { name: '记忆' }))
  const row = screen.getByText('一起讨论过网络').closest('li')!
  fireEvent.click(within(row).getByText(zh.memoryDetails))
  const scope = within(row).getByRole('group', { name: '使用范围' })
  expect(within(scope).getByRole('button', { name: '当前工作区' })).toHaveProperty('disabled', true)
  const workspaces: WorkspaceState['items'] = [{
    workspaceId: 'working-workspace' as WorkspaceState['items'][number]['workspaceId'],
    defaultEnvironmentId: 'env-working' as WorkspaceState['items'][number]['defaultEnvironmentId'],
    path: '/work/current', title: 'Current', sessionIds: [sessionId], createdAt: '2026-11-19', updatedAt: '2026-11-19',
  }]
  f.props.useWorkspaces = select => original(state => select({ ...state, items: workspaces }))
  result.rerender(<CompanionPage {...f.props} />)
  await act(async () => { fireEvent.click(within(scope).getByRole('button', { name: '当前工作区' })) })
  expect(f.prepare).toHaveBeenCalledWith({ kind: 'changeScope', id: 'approved-one', scope: { kind: 'workspace', workspaceId: 'working-workspace' } }, expect.any(AbortSignal))
})

it('displays shared badge and supports unshare and single-item delete on RecentNote rows', async () => {
  const value = data(false), old = value.approved[0]!
  if (old.source.kind === 'owner-ui' || old.source.kind === 'subagent-proposal') throw new Error('expected session source')
  value.recent = [
    { id: 'note-shared', at: old.createdAt, text: '刚共享的协作要点', source: old.source, sharing: 'shared', shadowedSeqs: [] },
    { id: 'note-local', at: old.createdAt, text: '仅本会话要点', source: old.source, sharing: 'session', shadowedSeqs: [] },
  ]
  const f = fixture(value)
  const unshareRecent = vi.fn(async () => ({}))
  const removeRecent = vi.fn(async () => ({}))
  render(<MemoryEntry {...f.props} unshareRecent={unshareRecent} removeRecent={removeRecent} />)
  fireEvent.click(screen.getByRole('button', { name: '记忆簿' }))
  fireEvent.click(screen.getByRole('button', { name: '最近记下' }))
  const sharedRow = screen.getByText('刚共享的协作要点').closest('li')!
  const localRow = screen.getByText('仅本会话要点').closest('li')!
  expect(within(sharedRow).getByText('跨会话共享')).toBeTruthy()
  expect(within(localRow).queryByText('跨会话共享')).toBeNull()
  expect(within(localRow).queryByRole('button', { name: '撤回共享' })).toBeNull()
  await act(async () => { fireEvent.click(within(sharedRow).getByRole('button', { name: '撤回共享' })) })
  expect(unshareRecent).toHaveBeenCalledWith('note-shared', expect.any(AbortSignal))
  await act(async () => { fireEvent.click(within(localRow).getByRole('button', { name: '删除要点' })) })
  expect(removeRecent).toHaveBeenCalledWith('note-local', expect.any(AbortSignal))
})

it('renders localized alert titles for persona conflict, baseline failure, and growth-clear failure', async () => {
  const value = data(false)
  const f = ownerFixture(value)
  f.props.companionActions.personaBaseline = vi.fn(async () => value.persona)
  f.props.companionActions.savePersonaBaseline = vi.fn(async () => { throw new Error('disk locked') })
  f.props.companionActions.clearGrowth = vi.fn(async () => { throw new Error('clear denied') })
  const view = await renderOwnerSettings(f.props)

  // 1. Baseline failure uses localized zh.baselineFailed title
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: zh.saveBaseline })) })
  expect(screen.getByRole('alert').textContent).toContain(zh.baselineFailed)
  expect(screen.getByRole('alert').textContent).toContain('disk locked')

  // 2. Growth clear failure uses localized zh.growthClearFailed title
  fireEvent.click(screen.getByRole('button', { name: zh.growthClear }))
  const clearDialog = screen.getByRole('dialog', { name: zh.growthClearConfirm })
  await act(async () => { fireEvent.click(within(clearDialog).getByRole('button', { name: zh.growthClear })) })
  expect(screen.getByRole('alert').textContent).toContain(zh.growthClearFailed)
  expect(screen.getByRole('alert').textContent).toContain('clear denied')
  fireEvent.click(within(clearDialog).getByRole('button', { name: zh.cancelSettings }))

  // 3. Concurrent persona section change surfaces localized zh.personaSectionConflict + hint
  fireEvent.change(screen.getByRole('textbox', { name: zh.personaName }), { target: { value: '本地草稿名' } })
  value.persona = { ...value.persona, name: '远端新名' }
  view.rerender(<CompanionPage {...f.props} />)
  fireEvent.click(screen.getByRole('button', { name: zh.floatingSaveAll }))
  expect(screen.getByRole('alert').textContent).toContain(zh.personaSectionConflict)
  expect(screen.getByRole('alert').textContent).toContain(zh.personaSectionConflictHint)
})

it('removes presenceHero, keeps tabs/choices sliding indicators + keyboard nav, and unfolds full-page manual & recent sections', () => {
  const value = data(false)
  const f = ownerFixture(value)
  f.props.companionActions.setSilent = vi.fn(async () => {})
  const view = render(<CompanionPage {...f.props} />)

  // 1. Top presenceHero card removed; full page hides duplicate silentCard & duplicate mood card
  expect(view.container.querySelector('[class*="presenceHero"]')).toBeNull()
  expect(screen.queryByRole('checkbox', { name: '全局静默免打扰' })).toBeNull()
  expect(screen.queryByRole('meter', { name: zh.energy })).toBeNull()
  expect(screen.queryByRole('meter', { name: zh.warmth })).toBeNull()
  expect(screen.queryByRole('meter', { name: zh.calm })).toBeNull()

  // 2. Sliding indicators rendered in HomeTabs & HomeChoices without breaking keyboard nav
  const tablist = screen.getByRole('tablist', { name: zh.companionNavigation })
  expect(tablist.querySelector('[data-tab-indicator]')).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: zh.openCompanionSettings }))
  const radioGroup = screen.getByRole('radiogroup', { name: zh.length })
  expect(radioGroup.querySelector('[data-choice-indicator]')).toBeTruthy()

  fireEvent.click(screen.getByRole('button', { name: zh.backToCompanion }))
  const companionTab = within(tablist).getByRole('tab', { name: zh.companionTab })
  expect(screen.getAllByText(value.current.mood.reason)).toHaveLength(1)
  fireEvent.keyDown(companionTab, { key: 'ArrowLeft' })
  const todoTab = within(tablist).getByRole('tab', { name: zh.todoTab })
  expect(todoTab.getAttribute('aria-selected')).toBe('true')
  fireEvent.keyDown(todoTab, { key: 'Home' })
  expect(companionTab.getAttribute('aria-selected')).toBe('true')
  fireEvent.keyDown(companionTab, { key: 'ArrowRight' })
  const lifeTab = within(tablist).getByRole('tab', { name: zh.lifeLifestyleTab })
  expect(lifeTab.getAttribute('aria-selected')).toBe('true')
  fireEvent.keyDown(lifeTab, { key: 'ArrowRight' })
  expect(within(tablist).getByRole('tab', { name: zh.currentTab }).getAttribute('aria-selected')).toBe('true')

  // 3. Full-page memory tab keeps manual composer collapsed inline inside approved card and omits empty recent notes
  expect(view.container.querySelectorAll('details')).toHaveLength(0)
  expect(screen.queryByRole('region', { name: zh.manual })).toBeNull()
  expect(screen.queryByRole('textbox', { name: `${zh.manual} · ${zh.memoryText}` })).toBeNull()
  const approvedSection = screen.getByRole('region', { name: zh.approved })
  fireEvent.click(within(approvedSection).getByRole('button', { name: zh.manual }))
  expect(within(approvedSection).getByRole('textbox', { name: `${zh.manual} · ${zh.memoryText}` })).toBeTruthy()
  expect(screen.queryByRole('region', { name: zh.recent })).toBeNull()
})

it('opens the owner diary from the memory workspace without requesting generation', () => {
  const f = ownerFixture(data(false))
  const life = lifestyleFixture()
  const generate = vi.fn(async () => {})
  f.props.companionActions.generateSilently = generate
  f.props.useResource = ((address: string) => ({
    status: 'live', value: address.includes('avenlolifestyle') ? life : data(false),
  })) as CompanionPageProps['useResource']
  render(<CompanionPage {...f.props} />)
  fireEvent.click(screen.getByRole('tab', { name: zh.currentTab }))
  expect(screen.queryByRole('button', { name: zh.viewDiary })).toBeNull()
  fireEvent.click(screen.getByRole('tab', { name: zh.companionTab }))
  expect(screen.queryByRole('button', { name: zh.viewDiary })).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: companionDiaryZh.latestDiaryReadAll }))
  expect(screen.getByRole('tab', { name: zh.lifeDiaryReview }).getAttribute('aria-selected')).toBe('true')
  expect(screen.getByText(zh.lifeDiaryEmpty)).toBeTruthy()
  expect(generate).not.toHaveBeenCalled()
})

it('keeps watchLifestyle address stable across background subscribeChanges and reloads on explicit header Refresh', async () => {
  const f = ownerFixture(data(false))
  const lifestyle = lifestyleFixture()
  const addresses: string[] = []
  let notifyChange: (() => void) | undefined
  f.props.subscribeChanges = (onChange: () => void) => { notifyChange = onChange }
  f.props.useResource = ((address: string) => {
    addresses.push(address)
    return { status: 'live', value: address.includes('avenlolifestyle') ? lifestyle : data(false) }
  }) as CompanionPageProps['useResource']
  const generateSilently = vi.fn(async () => {})
  f.props.companionActions.generateSilently = generateSilently

  render(<CompanionPage {...f.props} />)
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: zh.heroWriteDiaryBtn }))
  })
  expect(generateSilently).toHaveBeenCalledTimes(1)

  fireEvent.click(within(screen.getByText(zh.heroWriteDiaryDone)).getByRole('button', { name: zh.viewDiary }))
  expect(screen.getByRole('tab', { name: zh.lifeLifestyleTab }).getAttribute('aria-selected')).toBe('true')
  expect(screen.getByRole('tab', { name: zh.lifeDiaryReview }).getAttribute('aria-selected')).toBe('true')
  const firstLifeAddr = addresses.findLast(addr => addr.startsWith('dsh-resource://avenlolifestyle/'))
  expect(firstLifeAddr).toMatch(/\/0$/u)

  // Background subscribeChanges must NOT tear down the live watchLifestyle stream
  await act(async () => {
    notifyChange?.()
    await Promise.resolve()
  })
  const afterBackgroundLifeAddr = addresses.findLast(addr => addr.startsWith('dsh-resource://avenlolifestyle/'))
  expect(afterBackgroundLifeAddr).toBe(firstLifeAddr)

  // Explicit manual Refresh button click reloads CompanionLifestyle cleanly
  fireEvent.click(screen.getByRole('button', { name: zh.refresh }))
  const manuallyRefreshedLifeAddr = addresses.findLast(addr => addr.startsWith('dsh-resource://avenlolifestyle/'))
  expect(manuallyRefreshedLifeAddr).toMatch(/\/1$/u)
})

it('omits onOpenLifestyle in non-owner MemoryEntry page view so quick tasks cannot open an unmounted lifestyle panel', async () => {
  const f = fixture(data(false))
  const generateSilently = vi.fn(async () => {})
  render(<MemoryEntry {...f.props} companionActions={{ generateSilently }} presentation="page" />)

  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: zh.heroWriteDiaryBtn }))
  })
  expect(generateSilently).toHaveBeenCalledTimes(1)
  expect(screen.getByText(zh.heroWriteDiaryDone)).toBeTruthy()
  expect(screen.queryByRole('button', { name: zh.heroViewLifestyle })).toBeNull()
  expect(screen.queryByRole('button', { name: zh.viewDiary })).toBeNull()
})

it('hides single-draft Reject when reject callback is absent and clears forget confirmation when entering edit mode', () => {
  const f = fixture(data(false))
  render(<MemoryEntry {...f.props} />)
  fireEvent.click(screen.getByRole('button', { name: '记忆簿' }))

  expect(screen.queryByRole('button', { name: zh.digestReject })).toBeNull()

  requestForget()
  expect(screen.getByRole('button', { name: zh.confirmForget })).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: zh.recordUiMoreActions }))
  fireEvent.click(screen.getByRole('menuitem', { name: zh.edit }))
  expect(screen.queryByRole('button', { name: zh.confirmForget })).toBeNull()
})

it('uses neutral wording without hardcoded feminine pronoun for heroMindHeading', () => {
  expect(zh.heroMindHeading).toBe('此刻心里挂念的 3 件事')
  expect(zh.heroMindHeading).not.toContain('她')
})

it('fills identity and style drafts from archetype presets without auto-saving and preserves confirm-save flow', async () => {
  const f = ownerFixture(data(false))
  await renderOwnerSettings(f.props)

  const presetsGroup = screen.getByRole('group', { name: zh.archetypeSectionTitle })
  const presetButtons = within(presetsGroup).getAllByRole('button')
  expect(presetButtons).toHaveLength(4)
  for (const btn of presetButtons) {
    expect(btn.getAttribute('aria-pressed')).toBe('false')
  }

  const architectBtn = within(presetsGroup).getByRole('button', { name: new RegExp(zh.archetypeArchitectName) })
  fireEvent.click(architectBtn)

  // Must populate editable drafts only — never auto-save to Host
  expect(f.props.companionActions.savePersona).not.toHaveBeenCalled()
  expect(architectBtn.getAttribute('aria-pressed')).toBe('true')
  expect(screen.getByRole('textbox', { name: zh.personaName })).toHaveProperty('value', '冷静架构师')
  expect(screen.getByText(zh.archetypeAppliedStatus.replace('{name}', zh.archetypeArchitectName))).toBeTruthy()

  // User can still explicitly save identity through the existing confirmation modal
  fireEvent.click(screen.getByRole('button', { name: zh.floatingSaveAll }))
  const dialog = screen.getByRole('dialog', { name: zh.confirmPersona })
  await act(async () => {
    fireEvent.click(within(dialog).getByRole('button', { name: zh.confirmSave }))
  })
  expect(f.props.companionActions.savePersona).toHaveBeenCalledTimes(1)
  expect(f.props.companionActions.savePersona).toHaveBeenCalledWith(
    expect.objectContaining({ name: '冷静架构师' }),
    expect.anything(),
    expect.any(AbortSignal),
  )
})

it('renders session escalation strip only when unacknowledged items exist and dismisses on acknowledge', async () => {
  const f = fixture(data(false))
  let items = [
    {
      id: 'esc-1',
      sessionId: String(f.props.sessionId),
      kind: 'permission-blocked',
      title: '托管授权已到期',
      detail: '任务正在等待你确认续期',
      severity: 'critical' as 'warning' | 'critical',
      createdAt: 1_700_000_000_000,
      updatedAt: 1_700_000_000_000,
      occurrences: 1,
      suspended: false,
    },
  ]
  let pushRefresh: (() => void) | undefined
  const listEscalations = vi.fn(async () => items)
  const acknowledgeEscalation = vi.fn(async (id: string) => {
    items = items.filter(entry => entry.id !== id)
    return true
  })

  // 1. No escalations -> renders zero placeholder region
  const emptyView = render(
    <MemoryEntry
      {...f.props}
      listEscalations={vi.fn(async () => [])}
      acknowledgeEscalation={acknowledgeEscalation}
    />,
  )
  await waitFor(() => {
    expect(screen.queryByRole('region', { name: zh.escalationRegionLabel })).toBeNull()
  })
  emptyView.unmount()

  // 2. Active escalation -> shows title, detail and "知道了" button; clicking dismisses and removes placeholder
  render(
    <MemoryEntry
      {...f.props}
      subscribeChanges={(refresh) => { pushRefresh = refresh }}
      listEscalations={listEscalations}
      acknowledgeEscalation={acknowledgeEscalation}
    />,
  )
  const region = await screen.findByRole('region', { name: zh.escalationRegionLabel })
  expect(within(region).getByText('托管授权已到期')).toBeTruthy()
  expect(within(region).getByText('任务正在等待你确认续期')).toBeTruthy()

  await act(async () => {
    fireEvent.click(within(region).getByRole('button', { name: zh.escalationAck }))
  })
  expect(acknowledgeEscalation).toHaveBeenCalledWith('esc-1', expect.any(AbortSignal))
  await waitFor(() => {
    expect(screen.queryByRole('region', { name: zh.escalationRegionLabel })).toBeNull()
  })

  // 3. New escalation arrives via subscribeChanges push -> reappears
  items = [
    {
      id: 'esc-2',
      sessionId: String(f.props.sessionId),
      kind: 'background-failure',
      title: '后台构建失败',
      detail: '请检查依赖版本',
      severity: 'warning' as const,
      createdAt: 1_700_000_001_000,
      updatedAt: 1_700_000_001_000,
      occurrences: 2,
      suspended: false,
    },
  ]
  act(() => { pushRefresh?.() })
  const refreshedRegion = await screen.findByRole('region', { name: zh.escalationRegionLabel })
  expect(within(refreshedRegion).getByText(`后台构建失败${zh.escalationCountSuffix.replace('{count}', '2')}`)).toBeTruthy()
})

it('surfaces an explicit error alert when acknowledging an escalation rejects and clears it on retry', async () => {
  const f = fixture(data(false))
  const escalation = {
    id: 'esc-fail-1',
    sessionId: String(f.props.sessionId),
    kind: 'permission-blocked',
    title: '审批超时提醒',
    detail: '请重新确认',
    severity: 'warning' as const,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    occurrences: 1,
    suspended: false,
  }
  let items = [escalation]
  const listEscalations = vi.fn(async () => items)
  const acknowledgeEscalation = vi.fn()
    .mockRejectedValueOnce(new Error('escalation locked'))
    .mockImplementationOnce(async (id: string) => {
      items = items.filter(entry => entry.id !== id)
      return true
    })

  // 1. Header/popover mode (closed popover): rejection surfaces role="alert" and keeps item for retry
  const headerView = render(
    <MemoryEntry
      {...f.props}
      listEscalations={listEscalations}
      acknowledgeEscalation={acknowledgeEscalation}
    />,
  )
  const headerRegion = await screen.findByRole('region', { name: zh.escalationRegionLabel })
  await act(async () => {
    fireEvent.click(within(headerRegion).getByRole('button', { name: zh.escalationAck }))
  })
  const headerAlert = screen.getByRole('alert')
  expect(headerAlert.textContent).toContain(zh.reviewFailed)
  expect(headerAlert.textContent).toContain('escalation locked')
  expect(within(headerRegion).getByText('审批超时提醒')).toBeTruthy()

  // Retry succeeds -> alert clears and escalation is removed
  await act(async () => {
    fireEvent.click(within(headerRegion).getByRole('button', { name: zh.escalationAck }))
  })
  await waitFor(() => {
    expect(screen.queryByRole('alert')).toBeNull()
    expect(screen.queryByRole('region', { name: zh.escalationRegionLabel })).toBeNull()
  })
  headerView.unmount()

  // 2. Full-page mode: rejection also surfaces role="alert" inside panelBody
  items = [escalation]
  const pageAck = vi.fn(async () => { throw new Error('gateway unavailable') })
  render(
    <MemoryEntry
      {...f.props}
      presentation="page"
      listEscalations={listEscalations}
      acknowledgeEscalation={pageAck}
    />,
  )
  const pageRegion = await screen.findByRole('region', { name: zh.escalationRegionLabel })
  await act(async () => {
    fireEvent.click(within(pageRegion).getByRole('button', { name: zh.escalationAck }))
  })
  const pageAlert = screen.getByRole('alert')
  expect(pageAlert.textContent).toContain(zh.reviewFailed)
  expect(pageAlert.textContent).toContain('gateway unavailable')
})

it('dismisses MemoryEntry action alert on close button or tab switch and guards Escape during IME composition', async () => {
  const f = fixture(data(false))
  f.actions.forget.mockRejectedValueOnce(new Error('Failed to fetch'))
  render(<MemoryEntry {...f.props} />)
  fireEvent.click(screen.getByRole('button', { name: '记忆簿' }))

  requestForget()
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: zh.confirmForget })) })
  const alert = screen.getByRole('alert')
  expect(alert.textContent).toContain(zh.reviewFailed)
  expect(alert.textContent).not.toContain('Failed to fetch')

  // Close button dismisses error banner
  fireEvent.click(within(alert).getByRole('button', { name: zh.close }))
  expect(screen.queryByRole('alert')).toBeNull()

  // Trigger another error, then switch tab -> error banner is cleared
  f.actions.forget.mockRejectedValueOnce(new Error('NetworkError when attempting to fetch resource'))
  requestForget()
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: zh.confirmForget })) })
  expect(screen.getByRole('alert')).toBeTruthy()
  fireEvent.click(screen.getByRole('tab', { name: zh.historyTab }))
  expect(screen.queryByRole('alert')).toBeNull()

  // IME composing Escape (keyCode 229) must not close the dialog
  const dialog = screen.getByRole('dialog')
  const imeEvent = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
  Object.defineProperty(imeEvent, 'keyCode', { value: 229 })
  dialog.dispatchEvent(imeEvent)
  expect(screen.getByRole('dialog')).toBeTruthy()
})

it('paginates recent notes at 10 items per page with working Previous/Next controls', () => {
  const value = data(false), old = value.approved[0]!
  if (old.source.kind === 'owner-ui' || old.source.kind === 'subagent-proposal') throw new Error('expected session source')
  const sessionSource = old.source
  value.recent = Array.from({ length: 23 }, (_, index) => ({
    id: `recent-${index + 1}`,
    at: old.createdAt,
    text: `近期要点 ${String(index + 1).padStart(2, '0')}`,
    source: sessionSource,
    sharing: 'session' as const,
    shadowedSeqs: [],
  }))
  const f = ownerFixture(value)
  render(<CompanionPage {...f.props} />)
  fireEvent.click(screen.getByRole('tab', { name: zh.currentTab }))

  const recentSection = screen.getByRole('region', { name: zh.recent })
  const nav = within(recentSection).getByRole('navigation', { name: zh.recent })
  expect(within(recentSection).getAllByRole('listitem')).toHaveLength(10)
  expect(within(recentSection).getByText('近期要点 01')).toBeTruthy()
  expect(within(recentSection).getByText('近期要点 10')).toBeTruthy()
  expect(within(recentSection).queryByText('近期要点 11')).toBeNull()
  expect(within(nav).getByText('第 1 / 3 页')).toBeTruthy()
  expect(within(nav).getByRole('button', { name: zh.previous })).toHaveProperty('disabled', true)
  expect(within(nav).getByRole('button', { name: zh.next })).toHaveProperty('disabled', false)

  fireEvent.click(within(nav).getByRole('button', { name: zh.next }))
  expect(within(recentSection).getAllByRole('listitem')).toHaveLength(10)
  expect(within(recentSection).getByText('近期要点 11')).toBeTruthy()
  expect(within(recentSection).getByText('近期要点 20')).toBeTruthy()
  expect(within(recentSection).queryByText('近期要点 01')).toBeNull()
  expect(within(recentSection).queryByText('近期要点 21')).toBeNull()
  expect(within(nav).getByText('第 2 / 3 页')).toBeTruthy()

  fireEvent.click(within(nav).getByRole('button', { name: zh.next }))
  expect(within(recentSection).getAllByRole('listitem')).toHaveLength(3)
  expect(within(recentSection).getByText('近期要点 21')).toBeTruthy()
  expect(within(recentSection).getByText('近期要点 23')).toBeTruthy()
  expect(within(recentSection).queryByText('近期要点 20')).toBeNull()
  expect(within(nav).getByText('第 3 / 3 页')).toBeTruthy()
  expect(within(nav).getByRole('button', { name: zh.previous })).toHaveProperty('disabled', false)
  expect(within(nav).getByRole('button', { name: zh.next })).toHaveProperty('disabled', true)

  fireEvent.click(within(nav).getByRole('button', { name: zh.previous }))
  expect(within(recentSection).getAllByRole('listitem')).toHaveLength(10)
  expect(within(recentSection).getByText('近期要点 11')).toBeTruthy()
  expect(within(nav).getByText('第 2 / 3 页')).toBeTruthy()
})

it('collapses a queue without hiding its size or prematurely offering approval', () => {
  const value = data()
  value.pendingTotal = 4
  const page = ownerFixture(value)
  render(<CompanionPage {...page.props} />)
  fireEvent.click(screen.getByRole('tab', { name: zh.currentTab }))
  const queue = within(screen.getByRole('region', { name: zh.pendingUpdatesTitle }))
  expect(queue.getByText('4')).toBeTruthy()
  expect(queue.queryByRole('button', { name: zh.pendingApproveAction })).toBeNull()
  fireEvent.click(queue.getByRole('button', { name: zh.pendingUpdatesExpand }))
  expect(queue.getByText(value.pending[0]!.text)).toBeTruthy()
  expect(queue.getByRole('button', { name: zh.pendingApproveAction })).toBeTruthy()
})

it('surfaces lightweight pending updates when drafts exist while keeping cautious toggle omitted and summaryLine concise', async () => {
  const value = data(true)
  value.approvedTotal = 4
  value.historyTotal = 2
  value.evolutionTotal = 1
  value.pending = [{
    ...value.pending[0]!,
    replaces: value.approved[0]!.id,
    text: '用户改喝乌龙茶',
  }]
  const owner = ownerFixture(value)
  const pageView = render(<CompanionPage {...owner.props} />)
  fireEvent.click(screen.getByRole('tab', { name: zh.currentTab }))
  expect(screen.getByText('共 4 条记忆 · 2 条变更 · 1 次演化')).toBeTruthy()
  const ownerPending = screen.getByRole('region', { name: zh.pendingUpdatesTitle })
  expect(within(ownerPending).getByText('用户改喝乌龙茶')).toBeTruthy()
  expect(within(ownerPending).getByText(zh.pendingReasonConflict)).toBeTruthy()
  expect(within(ownerPending).getByText('将替换：一起讨论过网络')).toBeTruthy()
  expect(screen.queryByRole('region', { name: zh.pending })).toBeNull()
  expect(screen.queryByRole('checkbox', { name: zh.cautious })).toBeNull()

  // Approve and reject buttons route through owner review commands
  await act(async () => {
    fireEvent.click(within(ownerPending).getByRole('button', { name: zh.pendingApproveAction }))
  })
  expect(owner.prepare).toHaveBeenCalledWith(
    expect.objectContaining({ kind: 'review', approveIds: [value.pending[0]!.id], rejectIds: [] }),
    expect.any(AbortSignal),
  )
  pageView.unmount()

  let refreshListener: (() => void) | undefined
  let statusCalls = 0
  const approveDraft = vi.fn(async () => {})
  const rejectDraft = vi.fn(async () => {})
  const popover = fixture(value)
  render(
    <MemoryEntry
      {...popover.props}
      subscribeChanges={(refresh) => { refreshListener = refresh }}
      capsuleRuntime={{
        readCapsuleStatus: async () => {
          statusCalls += 1
          return {
            cueStatus: { count: statusCalls === 1 ? 1 : 2, shouldPrompt: false },
            pendingDraftsCount: 1,
          }
        },
        approveDraft,
        rejectDraft,
      }}
    />,
  )
  await act(async () => { await Promise.resolve() })
  const trigger = screen.getByRole('button', { name: zh.trigger })
  expect(trigger.textContent).toContain('2')

  await act(async () => {
    refreshListener?.()
    await Promise.resolve()
    await Promise.resolve()
  })
  expect(trigger.textContent).toContain('3')
  expect(within(trigger).getByTitle(popover.props.t('capsuleBadgeBreakdownAria', { cues: 2, drafts: 1 }))).toBeTruthy()

  fireEvent.click(trigger)
  expect(screen.getByText('已保存 4 条记忆')).toBeTruthy()
  expect(screen.getByText('1 条草稿待确认')).toBeTruthy()
  expect(screen.getByText('2 条线索待整理')).toBeTruthy()
  expect(screen.getByText(zh.conversationPendingCueHint)).toBeTruthy()
  const popoverPending = screen.getByRole('region', { name: zh.pendingUpdatesTitle })
  await act(async () => {
    fireEvent.click(within(popoverPending).getByRole('button', { name: zh.pendingRejectAction }))
  })
  expect(rejectDraft).toHaveBeenCalledWith(value.pending[0]!.id, expect.any(AbortSignal))
  expect(screen.queryByRole('region', { name: zh.pending })).toBeNull()
  expect(screen.queryByRole('checkbox', { name: zh.cautious })).toBeNull()
})

it('explains a cue-only badge against an empty saved-memory list in the conversation popover', async () => {
  const value = data(false)
  value.approved = []
  value.approvedTotal = 0
  value.pending = []
  value.pendingTotal = 0
  const f = fixture(value)
  render(
    <MemoryEntry
      {...f.props}
      capsuleRuntime={{
        readCapsuleStatus: async () => ({
          cueStatus: { count: 2, shouldPrompt: false },
          pendingDraftsCount: 0,
        }),
      }}
    />,
  )
  await act(async () => { await Promise.resolve() })
  const trigger = screen.getByRole('button', { name: zh.trigger })
  expect(trigger.textContent).toContain('2')
  expect(within(trigger).getByTitle(f.props.t('capsuleBadgeBreakdownAria', { cues: 2, drafts: 0 }))).toBeTruthy()

  fireEvent.click(trigger)
  const dialog = screen.getByRole('dialog', { name: zh.title })
  expect(within(dialog).getByText('已保存 0 条记忆')).toBeTruthy()
  expect(within(dialog).getByText('2 条线索待整理')).toBeTruthy()
  expect(within(dialog).getByText(zh.conversationPendingCueHint)).toBeTruthy()
  expect(within(dialog).getByText('共 0 条')).toBeTruthy()
  expect(within(dialog).queryByText(/草稿待确认/u)).toBeNull()
  expect(within(dialog).queryByRole('region', { name: zh.pendingUpdatesTitle })).toBeNull()
})

it('toggles manual composer inline inside approved memories and collapses after saving in both page and popover views', async () => {
  const owner = ownerFixture(data(false))
  const pageView = render(<CompanionPage {...owner.props} />)
  fireEvent.click(screen.getByRole('tab', { name: zh.currentTab }))
  const approvedPage = screen.getByRole('region', { name: zh.approved })
  const togglePage = within(approvedPage).getByRole('button', { name: zh.manual })
  expect(togglePage.getAttribute('aria-expanded')).toBe('false')
  expect(within(approvedPage).queryByRole('textbox', { name: `${zh.manual} · ${zh.memoryText}` })).toBeNull()

  fireEvent.click(togglePage)
  const closePageToggle = within(approvedPage).getByRole('button', { name: zh.cancelSettings })
  expect(closePageToggle.getAttribute('aria-expanded')).toBe('true')
  const pageInput = within(approvedPage).getByRole('textbox', { name: `${zh.manual} · ${zh.memoryText}` })
  fireEvent.change(pageInput, { target: { value: '喜欢猫' } })
  await act(async () => { fireEvent.click(within(approvedPage).getByRole('button', { name: zh.save })) })
  expect(within(approvedPage).queryByRole('textbox', { name: `${zh.manual} · ${zh.memoryText}` })).toBeNull()
  expect(within(approvedPage).getByRole('button', { name: zh.manual }).getAttribute('aria-expanded')).toBe('false')
  pageView.unmount()

  const popover = fixture(data(false))
  render(<MemoryEntry {...popover.props} />)
  fireEvent.click(screen.getByRole('button', { name: zh.trigger }))
  const approvedPopover = screen.getByRole('region', { name: zh.approved })
  expect(within(approvedPopover).queryByRole('textbox', { name: `${zh.manual} · ${zh.memoryText}` })).toBeNull()
  fireEvent.click(within(approvedPopover).getByRole('button', { name: zh.manual }))
  fireEvent.change(within(approvedPopover).getByRole('textbox', { name: `${zh.manual} · ${zh.memoryText}` }), { target: { value: '喜欢蓝莓' } })
  await act(async () => { fireEvent.click(within(approvedPopover).getByRole('button', { name: zh.save })) })
  expect(within(approvedPopover).queryByRole('textbox', { name: `${zh.manual} · ${zh.memoryText}` })).toBeNull()
  expect(within(approvedPopover).getByRole('button', { name: zh.manual }).getAttribute('aria-expanded')).toBe('false')
})

it('completes consecutive persona style saves when watchSettingsChanges bumps revision mid-save', async () => {
  const value = data(false)
  let currentPersona = structuredClone(value.persona)
  let notifyChange: (() => void) | undefined
  let loadingAddress: string | undefined
  const f = ownerFixture(value)
  const baseUseResource = (address: string) => {
    if (address === '') return { status: 'none' as const, value: undefined, failure: undefined }
    if (address === loadingAddress) return { status: 'loading' as const, value: undefined, failure: undefined }
    return { status: 'live' as const, value: { ...value, persona: structuredClone(currentPersona) }, failure: undefined }
  }
  f.props.useResource = baseUseResource as CompanionPageProps['useResource']
  f.props.subscribeChanges = (refresh) => { notifyChange = refresh }
  const savePersona = vi.fn(async (update: PersonaUpdate, _expected: Pick<PersonaRecord, 'name' | 'description' | 'style'>) => {
    const next: PersonaRecord = {
      ...currentPersona,
      ...(update.name === undefined ? {} : { name: update.name }),
      ...(update.description === undefined ? {} : { description: update.description }),
      style: { ...currentPersona.style, ...update.style },
    }
    currentPersona = next
    // Simulate CompanionUiRemote calling publish() before returning the RPC response.
    loadingAddress = 'dsh-resource://avenloowner/all/0/0/0/0/1'
    notifyChange?.()
    await Promise.resolve()
    await Promise.resolve()
    return structuredClone(next)
  })
  f.props.companionActions.savePersona = savePersona
  const view = await renderOwnerSettings(f.props)

  const expressionTab = screen.getByRole('tab', { name: zh.companionSectionExpression })
  fireEvent.click(expressionTab)
  expect(expressionTab.getAttribute('aria-selected')).toBe('true')

  fireEvent.click(within(screen.getByRole('radiogroup', { name: zh.length })).getByRole('radio', { name: zh.styleLong }))
  fireEvent.click(screen.getByRole('button', { name: zh.floatingSaveAll }))
  await act(async () => {
    fireEvent.click(within(screen.getByRole('dialog', { name: zh.confirmPersona })).getByRole('button', { name: zh.confirmSave }))
  })

  expect(savePersona).toHaveBeenCalledTimes(1)
  expect(expressionTab.getAttribute('aria-selected')).toBe('true')
  expect(screen.queryByRole('region', { name: zh.floatingSaveBarAria })).toBeNull()

  loadingAddress = undefined
  view.rerender(<CompanionPage {...f.props} />)

  fireEvent.click(within(screen.getByRole('radiogroup', { name: zh.swearLevel })).getByRole('radio', { name: zh.styleSwearMid }))
  fireEvent.click(screen.getByRole('button', { name: zh.floatingSaveAll }))
  expect(screen.queryByRole('alert')).toBeNull()
  const dialog = screen.getByRole('dialog', { name: zh.confirmPersona })
  await act(async () => {
    fireEvent.click(within(dialog).getByRole('button', { name: zh.confirmSave }))
  })

  expect(savePersona).toHaveBeenCalledTimes(2)
  expect(savePersona.mock.calls[1]?.[1].style.length).toBe('long')
  expect(savePersona.mock.calls[1]?.[0].style?.swearLevel).toBe('mid')
})

it('recovers from a clean stale-expected draft and keeps committed state across back-to-back saves', async () => {
  const value = data(false)
  const staleExpected = {
    name: value.persona.name,
    description: value.persona.description,
    style: { ...value.persona.style, length: 'short' as const },
  }
  window.sessionStorage.setItem('avenlo.companion.persona-drafts.v1', JSON.stringify({
    version: 1,
    identity: null,
    style: { expected: staleExpected, value: value.persona.style, words: value.persona.style.swearWords.join('、') },
    trait: '',
    traitEdit: null,
  }))
  const f = ownerFixture(value)
  const savePersona = vi.fn(async (update: PersonaUpdate, expected: Pick<PersonaRecord, 'name' | 'description' | 'style'>) => ({
    ...value.persona,
    name: update.name ?? expected.name,
    description: update.description ?? expected.description,
    style: { ...expected.style, ...update.style },
  }))
  f.props.companionActions.savePersona = savePersona
  await renderOwnerSettings(f.props)

  fireEvent.click(screen.getByRole('tab', { name: zh.companionSectionExpression }))
  fireEvent.click(within(screen.getByRole('radiogroup', { name: zh.swearLevel })).getByRole('radio', { name: zh.styleSwearMid }))
  fireEvent.click(screen.getByRole('button', { name: zh.floatingSaveAll }))
  await act(async () => {
    fireEvent.click(within(screen.getByRole('dialog', { name: zh.confirmPersona })).getByRole('button', { name: zh.confirmSave }))
  })
  expect(savePersona).toHaveBeenCalledTimes(1)
  expect(savePersona.mock.calls[0]?.[1].style.length).toBe('normal')

  // Second save immediately while propBase still lags on the original persona.
  fireEvent.click(within(screen.getByRole('radiogroup', { name: zh.length })).getByRole('radio', { name: zh.styleLong }))
  fireEvent.click(screen.getByRole('button', { name: zh.floatingSaveAll }))
  await act(async () => {
    fireEvent.click(within(screen.getByRole('dialog', { name: zh.confirmPersona })).getByRole('button', { name: zh.confirmSave }))
  })
  expect(savePersona).toHaveBeenCalledTimes(2)
  expect(savePersona.mock.calls[1]?.[1].style.swearLevel).toBe('mid')
  expect(savePersona.mock.calls[1]?.[0].style?.length).toBe('long')
})

it('sends empty userAddresses when saving an archetype preset over existing nicknames', async () => {
  const value = data(false)
  value.persona = {
    ...value.persona,
    style: { ...value.persona.style, userAddresses: [{ name: '老板' }] },
  }
  const f = ownerFixture(value)
  const savePersona = vi.fn(async (update: PersonaUpdate) => ({
    ...value.persona,
    name: update.name ?? value.persona.name,
    description: update.description ?? value.persona.description,
    style: { ...value.persona.style, ...update.style },
  }))
  f.props.companionActions.savePersona = savePersona
  await renderOwnerSettings(f.props)

  const presetsGroup = screen.getByRole('group', { name: zh.archetypeSectionTitle })
  fireEvent.click(within(presetsGroup).getByRole('button', { name: new RegExp(zh.archetypeArchitectName) }))
  fireEvent.click(screen.getByRole('button', { name: zh.floatingSaveAll }))
  await act(async () => {
    fireEvent.click(within(screen.getByRole('dialog', { name: zh.confirmPersona })).getByRole('button', { name: zh.confirmSave }))
  })

  expect(savePersona).toHaveBeenCalledTimes(1)
  expect(savePersona.mock.calls[0]?.[0].style?.userAddresses).toEqual([])
})

it('formats byte-limit save errors in Chinese and mirrors them inside the floating save bar', async () => {
  const f = ownerFixture(data(false))
  f.props.companionActions.savePersona = vi.fn(async () => {
    throw new Error('companion: persona description exceeds UTF-8 byte limit or is empty')
  })
  await renderOwnerSettings(f.props)

  fireEvent.change(screen.getByRole('textbox', { name: zh.personaName }), { target: { value: '超长测试' } })
  fireEvent.click(screen.getByRole('button', { name: zh.floatingSaveAll }))
  await act(async () => {
    fireEvent.click(within(screen.getByRole('dialog', { name: zh.confirmPersona })).getByRole('button', { name: zh.confirmSave }))
  })

  const alert = screen.getByRole('alert')
  expect(alert.textContent).toContain('2048')
  const floatingBar = screen.getByRole('region', { name: zh.floatingSaveBarAria })
  expect(floatingBar.textContent).toContain('2048')
})

it('localizes all companion byte-limit save errors in English without hardcoded Chinese', async () => {
  const enT = ((key: MemoryKey) => en[key]) as CompanionPageProps['t']
  const rawErrors = [
    'companion: name exceeds UTF-8 byte limit or is empty',
    'companion: persona description exceeds UTF-8 byte limit or is empty',
    'companion: custom style exceeds UTF-8 byte limit',
    'companion: too many style words',
    'companion: style word exceeds UTF-8 byte limit',
    'companion: too many user addresses',
    'companion: user address exceeds UTF-8 byte limit',
    'companion: persona record byte limit exceeded',
  ]
  for (const raw of rawErrors) {
    const enMsg = formatCompanionSaveError(raw, enT)
    expect(enMsg).not.toBe(raw)
    expect(enMsg).not.toMatch(/[\u4e00-\u9fff]/u)
    expect(enMsg).not.toContain('—')
  }

  const f = ownerFixture(data(false))
  f.props.t = enT
  f.props.companionActions.savePersona = vi.fn(async () => {
    throw new Error('companion: persona description exceeds UTF-8 byte limit or is empty')
  })
  const view = render(<CompanionPage {...f.props} />)
  fireEvent.click(screen.getByRole('button', { name: en.openCompanionSettings }))
  fireEvent.change(screen.getByRole('textbox', { name: en.personaName }), { target: { value: 'English Test' } })
  fireEvent.click(screen.getByRole('button', { name: en.floatingSaveAll }))
  await act(async () => {
    fireEvent.click(within(screen.getByRole('dialog', { name: en.confirmPersona })).getByRole('button', { name: en.confirmSave }))
  })
  const alert = screen.getByRole('alert')
  expect(alert.textContent).toContain(en.companionSaveErrDescriptionBytes)
  expect(alert.textContent).not.toMatch(/[\u4e00-\u9fff]/u)
  view.unmount()
})

it('sanitizes raw LLM and transport errors in zh/en while preserving readable domain messages', () => {
  const enT = ((key: MemoryKey) => en[key]) as CompanionPageProps['t']
  const zhT = ((key: MemoryKey) => zh[key]) as CompanionPageProps['t']
  const samples = [
    { raw: 'DeepSeek Messages transport failed', zhKey: 'errLlmTransport', enKey: 'errLlmTransport' },
    { raw: 'companion: 后台生成失败（Not Found (request_id: 502aa9a9-ca16-4aaf-aa5c-52b086166ece)）。', zhKey: 'errLlmNoApiKey', enKey: 'errLlmNoApiKey' },
    { raw: 'companion: 当前尚未配置可用的默认模型，无法后台生成。', zhKey: 'errLlmNoApiKey', enKey: 'errLlmNoApiKey' },
    { raw: 'HTTP 401 unauthorized invalid_api_key', zhKey: 'errLlmAuth', enKey: 'errLlmAuth' },
    { raw: 'HTTP 403 Forbidden', zhKey: 'errLlmAuth', enKey: 'errLlmAuth' },
    { raw: '402 insufficient balance', zhKey: 'errLlmQuota', enKey: 'errLlmQuota' },
    { raw: '429 Too Many Requests rate limit', zhKey: 'errLlmRateLimit', enKey: 'errLlmRateLimit' },
    { raw: '503 Service Unavailable', zhKey: 'errLlmServer', enKey: 'errLlmServer' },
    { raw: 'connect ECONNREFUSED 127.0.0.1:443', zhKey: 'errLlmTransport', enKey: 'errLlmTransport' },
    { raw: 'read ECONNRESET', zhKey: 'errLlmTransport', enKey: 'errLlmTransport' },
    { raw: 'getaddrinfo ENOTFOUND api.example.com', zhKey: 'errLlmTransport', enKey: 'errLlmTransport' },
    { raw: 'getaddrinfo EAI_AGAIN api.example.com', zhKey: 'errLlmTransport', enKey: 'errLlmTransport' },
    { raw: 'TypeError [ERR_INVALID_URL]: Invalid URL', zhKey: 'errLlmTransport', enKey: 'errLlmTransport' },
    { raw: 'fetch failed', zhKey: 'errLlmTransport', enKey: 'errLlmTransport' },
    { raw: 'request timeout after 30000ms', zhKey: 'errLlmTimeout', enKey: 'errLlmTimeout' },
  ] as const
  for (const sample of samples) {
    expect(formatFriendlyMemoryError(new Error(sample.raw), zh.growthEvolveFailed)).toBe(zh[sample.zhKey])
    expect(formatFriendlyMemoryError(new Error(sample.raw), en.growthEvolveFailed)).toBe(en[sample.enKey])
    expect(formatCompanionSaveError(sample.raw, zhT)).toBe(zh[sample.zhKey])
    expect(formatCompanionSaveError(sample.raw, enT)).toBe(en[sample.enKey])
  }
  expect(formatFriendlyMemoryError(new Error('Failed to fetch'), zh.digestActionFailed)).toBe(zh.digestActionFailed)
  expect(
    formatFriendlyMemoryError(
      new Error('typert gateway: avenloCompanion/applyLife: wire field "command" failed boundary validation'),
      zh.digestActionFailed,
    ),
  ).toBe(zh.digestActionFailed)
  expect(formatFriendlyMemoryError(new Error('queue rejected'), zh.growthEvolveFailed)).toBe('queue rejected')
  expect(formatCompanionSaveError('queue rejected', enT)).toBe('queue rejected')
})

it('keeps the owner lifestyle tab and QQ pane reachable when no companion persona exists', async () => {
  const raw = data(false)
  const noCompanionData: MemoryPageView & CompanionPageView = { ...raw }
  delete (noCompanionData as { persona?: unknown }).persona
  delete (noCompanionData as { current?: unknown }).current
  const f = ownerFixture(noCompanionData)
  let lifestyleStatus: 'failed' | 'live' = 'failed'
  f.props.useResource = ((address: string) => (
    address.startsWith('dsh-resource://avenlolifestyle/')
      ? (lifestyleStatus === 'failed'
        ? { status: 'failed' as const, value: undefined, failure: new Error('companion unavailable') }
        : { status: 'live' as const, value: { life: undefined, body: undefined } as never, failure: undefined })
      : { status: 'live' as const, value: noCompanionData, failure: undefined }
  )) as CompanionPageProps['useResource']
  f.props.companionActions.qqPane = ({ active }) => (
    <div data-testid="qq-pane-stub" data-active={String(Boolean(active))}>QQ 配置已就绪</div>
  )

  const view = render(<CompanionPage {...f.props} />)

  // Companion tab is hidden without persona, while lifestyle and top-level QQ tab remain visible
  expect(screen.queryByRole('tab', { name: zh.companionTab })).toBeNull()
  const lifestyleTab = screen.getByRole('tab', { name: zh.lifeLifestyleTab })
  fireEvent.click(lifestyleTab)
  expect(lifestyleTab.getAttribute('aria-selected')).toBe('true')

  // CR2 regression: status === 'failed' shows read failure alert, NOT uninitialized persona guide
  expect(screen.queryByRole('region', { name: zh.lifePersonaMissingTitle })).toBeNull()
  expect(screen.getByRole('alert').textContent).toContain('companion unavailable')

  // When status === 'live' and life/body is absent, shows empty-state guide with a direct jump to top-level QQ tab
  lifestyleStatus = 'live'
  view.rerender(<CompanionPage {...f.props} />)
  const guide = await screen.findByRole('region', { name: zh.lifePersonaMissingTitle })
  expect(within(guide).getByText(zh.lifePersonaMissingDesc)).toBeTruthy()
  fireEvent.click(within(guide).getByRole('button', { name: zh.lifeQqCompanion }))

  // Clicking the jump button switches to top-level QQ tab (max 2 navigation layers) and renders the QQ pane
  expect(screen.getByRole('tab', { name: zh.lifeQqCompanion }).getAttribute('aria-selected')).toBe('true')
  const qqStub = await screen.findByTestId('qq-pane-stub')
  expect(qqStub.getAttribute('data-active')).toBe('true')
  expect(qqStub.textContent).toContain('QQ 配置已就绪')
})

it('shows only Memory navigation and core memory tabs when companion service is not mounted', () => {
  const coreOnlyData: MemoryPageView = { ...data(false) }
  delete (coreOnlyData as { persona?: unknown }).persona
  delete (coreOnlyData as { current?: unknown }).current
  const f = ownerFixture(coreOnlyData as MemoryPageView & CompanionPageView)
  const props: CompanionPageProps = { ...f.props }
  delete (props as { companionActions?: unknown }).companionActions
  render(<CompanionPage {...props} />)

  expect(screen.getByRole('heading', { name: zh.memoryNavigation, level: 1 })).toBeTruthy()
  expect(screen.getByRole('tab', { name: zh.currentTab }).getAttribute('aria-selected')).toBe('true')
  expect(screen.getByRole('tab', { name: zh.historyTab })).toBeTruthy()
  expect(screen.queryByRole('tab', { name: zh.companionTab })).toBeNull()
  expect(screen.queryByRole('tab', { name: zh.lifeLifestyleTab })).toBeNull()
  expect(screen.queryByRole('tab', { name: zh.todoTab })).toBeNull()
  expect(screen.queryByRole('tab', { name: zh.lifeQqCompanion })).toBeNull()
})
