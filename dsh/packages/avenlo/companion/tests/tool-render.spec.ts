import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { SessionId } from '@deepseek-ai/dsh-session'
import { lifeReadAnchor, projectBodyForModel, projectLifeForModel } from '../src/context.ts'
import { closeAllCompanionCoreDbs } from '../src/core-db-client.ts'
import { CompanionStore } from '../src/store.ts'
import {
  renderCompanionBodyOutput,
  renderCompanionGetOutput,
  renderCompanionLifeOutput,
  renderCompanionTodoOutput,
} from '../src/tool-render.ts'

const cleanup: (() => Promise<void>)[] = []
afterEach(async () => {
  closeAllCompanionCoreDbs()
  for (const dispose of cleanup.splice(0).reverse()) await dispose()
})

async function openTempStore(): Promise<CompanionStore> {
  const root = await mkdtemp(join(tmpdir(), 'avenlo-tool-render-'))
  cleanup.push(async () => {
    if (!resolve(root).startsWith(resolve(tmpdir()) + sep + 'avenlo-tool-render-')) throw new Error('unexpected cleanup path')
    await rm(root, { recursive: true, force: true })
  })
  return CompanionStore.open(join(root, 'avenlo-core.sqlite'))
}

describe('companion read-only tool compact output rendering', () => {
  it('compacts avenlo_companion_get without duplicating persona/current or emitting empty noise', async () => {
    const store = await openTempStore()
    const sid = SessionId('render-s1')
    const signal = new AbortController().signal
    await store.attachSession(sid)
    await store.addGrowth({ text: '喜欢先用直觉类比再给公式', source: 'Session render-s1; source 1' }, signal)
    await store.setPosture(sid, { label: '简洁专注', constraints: ['先给结论'] }, signal)

    const raw = JSON.stringify({ persona: store.persona(), current: store.snapshot(sid) })
    const compact = renderCompanionGetOutput(raw)

    expect(compact.length).toBeLessThan(raw.length * 0.5)
    expect(compact).toContain('[companion] simulated=true')
    expect(compact).toContain(`name=${store.persona().name}`)
    expect(compact).toContain('喜欢先用直觉类比再给公式')
    expect(compact).toContain('posture: 简洁专注 | constraints=先给结论')
    expect(compact).not.toContain('lastSource')
    expect(compact).not.toContain('updatedAt')
    expect(compact).not.toContain('swearWords')
    expect(renderCompanionGetOutput('not-json')).toBe('not-json')
  })

  it('compacts avenlo_companion_life get output as valid JSON while leaving write untouched', async () => {
    const store = await openTempStore()
    const sid = SessionId('render-s2')
    const signal = new AbortController().signal
    const day = '2026-11-13'
    await store.attachSession(sid)
    await store.applyLife({ kind: 'diary', date: day, text: '今天和主人一起排查了一个渲染问题' }, { human: false, sessionId: sid }, signal)
    await store.applyLife({ kind: 'promise', text: '晚上继续优化工具输出' }, { human: false, sessionId: sid }, signal)

    const raw = JSON.stringify(projectLifeForModel(store.lifeOverview(lifeReadAnchor(day, {})), sid, day, {}))
    const compact = renderCompanionLifeOutput({ action: 'get' }, raw)

    expect(compact.length).toBeLessThan(raw.length * 0.65)
    const parsed = JSON.parse(compact) as Record<string, unknown>
    const anyObject: unknown = expect.any(Object)
    expect(parsed).toMatchObject({
      simulated: true,
      nature: 'role-self-report',
      day,
      diary: { count: 1, more: false },
      promises: { count: 1, more: false },
      schedule: anyObject,
      today: anyObject,
    })
    expect(compact).toContain('今天和主人一起排查了一个渲染问题')
    expect(compact).toContain('晚上继续优化工具输出')
    expect(compact).not.toContain('"omitted"')
    expect(compact).not.toContain('"reviews"')
    expect(compact).not.toContain('"truth"')

    const writeRaw = JSON.stringify({ saved: true, simulated: true, nature: 'role-self-report', truth: 'simulation_not_user_fact_or_real_experience', kind: 'diary' })
    expect(renderCompanionLifeOutput({ action: 'write' }, writeRaw)).toBe(writeRaw)
  })

  it('compacts avenlo_companion_body get output and preserves disabled/write behavior', async () => {
    const store = await openTempStore()
    const signal = new AbortController().signal
    const day = '2026-11-13'
    const capturedAt = '2026-11-13T02:00:00.000Z'
    await store.updateBody({ note: '今天精神不错', alwaysPrompt: '保持温柔' }, signal)

    const raw = JSON.stringify(projectBodyForModel(store.bodyOverview('2026-11', day), capturedAt))
    const compact = renderCompanionBodyOutput({ action: 'get' }, raw)

    expect(compact.length).toBeLessThan(raw.length * 0.45)
    expect(compact).toContain('[companion_body] simulated=true | day=2026-11-13')
    expect(compact).toContain('note: 今天精神不错')
    expect(compact).toContain('alwaysPrompt: 保持温柔')
    expect(compact).toContain('physical:')
    expect(compact).toContain('state:')
    expect(compact).not.toContain('omitted:')
    expect(compact).not.toContain('extraPrompt:')

    await store.updateBody({ enabled: false }, signal)
    const disabledRaw = JSON.stringify(projectBodyForModel(store.bodyOverview('2026-11', day), capturedAt))
    expect(renderCompanionBodyOutput({ action: 'get' }, disabledRaw)).toBe(
      '[companion_body] simulated=true | enabled=false | day=2026-11-13 | capturedAt=2026-11-13T02:00:00.000Z',
    )

    const writeRaw = JSON.stringify({ saved: true, outcome: { action: 'comfort' } })
    expect(renderCompanionBodyOutput({ action: 'comfort' }, writeRaw)).toBe(writeRaw)
  })

  it('compacts avenlo_companion_todo list output while keeping id and updatedAt for mutations', () => {
    expect(renderCompanionTodoOutput({ action: 'list' }, '[]')).toBe('暂无待办')

    const items = [
      { id: 'todo-1', text: '补齐工具渲染单测', done: false, dueAt: null, createdAt: 1700000000000, updatedAt: 1700000001000 },
      { id: 'todo-2', text: '核对字符数对比', done: true, dueAt: 1700009999000, createdAt: 1700000002000, updatedAt: 1700000003000 },
    ]
    const raw = JSON.stringify(items)
    const compact = renderCompanionTodoOutput({ action: 'list' }, raw)

    expect(compact.length).toBeLessThan(raw.length * 0.65)
    expect(compact).toBe([
      '- [ ] id=todo-1 updatedAt=1700000001000 补齐工具渲染单测',
      '- [x] id=todo-2 updatedAt=1700000003000 核对字符数对比 | dueAt=1700009999000',
    ].join('\n'))

    const addRaw = JSON.stringify(items[0])
    expect(renderCompanionTodoOutput({ action: 'add' }, addRaw)).toBe(addRaw)
  })
})
