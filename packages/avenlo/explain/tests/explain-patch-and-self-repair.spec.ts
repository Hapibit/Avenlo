import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { createUserMessage, LlmAdapter, ToolCallId } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import * as explainPlugin from '../src/index.ts'
import { EXPLAIN_META_KIND, type ExplainWidgetMeta } from '../src/types.ts'

type ScriptedStep =
  | { readonly kind: 'text'; readonly text: string }
  | { readonly kind: 'tool'; readonly id: string; readonly name: string; readonly args: Record<string, unknown> }

class ScriptedAdapter extends LlmAdapter {
  readonly requests: GenerateOptions[] = []
  private index = 0

  constructor(private readonly steps: readonly ScriptedStep[]) {
    super()
  }

  override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.requests.push(options)
    const step = this.steps[this.index] ?? { kind: 'text' as const, text: 'done' }
    this.index += 1
    if (step.kind === 'tool') {
      const rawArgs = JSON.stringify(step.args)
      yield { type: 'block-start', index: 0, blockType: 'tool-call' }
      yield {
        type: 'block-end',
        index: 0,
        block: { type: 'tool-call', id: ToolCallId(step.id), name: step.name, arguments: rawArgs },
      }
      yield { type: 'finish', reason: { kind: 'tool-calls' } }
      return
    }
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: step.text } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

async function waitForIdle(agent: Agent): Promise<void> {
  await agent.whenIdle()
}

function readResultText(res: { readonly content: readonly { readonly type: string; readonly text?: string }[] }): string {
  return res.content
    .filter((block): block is { readonly type: 'text'; readonly text: string } =>
      block.type === 'text' && typeof block.text === 'string',
    )
    .map(block => block.text)
    .join('\n')
}

function expectExplainWidgetMeta(meta: unknown): ExplainWidgetMeta {
  if (typeof meta !== 'object' || meta === null) {
    throw new Error(`expected ExplainWidgetMeta object, got ${String(meta)}`)
  }
  const kind: unknown = Reflect.get(meta, 'kind')
  const title: unknown = Reflect.get(meta, 'title')
  const html: unknown = Reflect.get(meta, 'html')
  const sizeBytes: unknown = Reflect.get(meta, 'sizeBytes')
  const widgetId: unknown = Reflect.get(meta, 'widgetId')
  const summary: unknown = Reflect.get(meta, 'summary')
  const preferredHeight: unknown = Reflect.get(meta, 'preferredHeight')
  if (
    kind !== EXPLAIN_META_KIND
    || typeof title !== 'string'
    || typeof html !== 'string'
    || typeof sizeBytes !== 'number'
    || (widgetId !== undefined && typeof widgetId !== 'string')
    || (summary !== undefined && typeof summary !== 'string')
    || (preferredHeight !== undefined && typeof preferredHeight !== 'number')
  ) {
    throw new Error(`unexpected ExplainWidgetMeta shape: ${JSON.stringify(meta)}`)
  }
  return {
    kind,
    title,
    html,
    sizeBytes,
    ...(widgetId !== undefined ? { widgetId } : {}),
    ...(summary !== undefined ? { summary } : {}),
    ...(preferredHeight !== undefined ? { preferredHeight } : {}),
  }
}

describe('avenlo_explain_widget in-place patching, 3-strike fuse, and same-turn self-repair', () => {
  let workspaceDir: string
  const cleanups: Array<() => Promise<void> | void> = []

  beforeEach(async () => {
    workspaceDir = await mkdtemp(join(tmpdir(), 'avenlo-explain-p1-t3-'))
  })

  afterEach(async () => {
    vi.restoreAllMocks()
    for (const dispose of cleanups.splice(0).reverse()) {
      await dispose()
    }
    await rm(workspaceDir, { recursive: true, force: true })
  })

  async function createHost(steps: readonly ScriptedStep[] = [{ kind: 'text', text: 'ok' }]) {
    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
    const adapter = new ScriptedAdapter(steps)
    ctx.llm.registerAdapter(['mock'], adapter)
    const loop = await mountAgentLoopTestHarness(ctx)
    await ctx.plugin(explainPlugin)
    const createRoot = (id: string): Promise<Agent> =>
      loop.create(SessionId(id), { provider: 'mock', model: 'mock' }, { cwd: workspaceDir })
    return { ctx, adapter, loop, createRoot }
  }

  it('auto-issues stable widgetId on create, patches in place via action:"update" and "latest", and chains edits safely', async () => {
    const host = await createHost()
    const rootAgent = await host.createRoot('patch-root-1')
    const otherAgent = await host.createRoot('patch-root-2')

    const created = await host.ctx.tools.execute({
      name: explainPlugin.EXPLAIN_TOOL_NAME,
      callId: ToolCallId('call-create-1'),
      arguments: {
        title: 'TCP 拥塞窗口实验台',
        summary: '初始慢启动演示',
        html: '<style>.cwnd{color:var(--avenlo-explain-fg)}</style><div class="cwnd">cwnd=1</div>',
        preferredHeight: 360,
      },
      agent: rootAgent,
      signal: new AbortController().signal,
    })

    expect(created.isError).toBe(false)
    if (created.isError) throw new Error('expected create success')
    const createdMeta = expectExplainWidgetMeta(created.meta)
    expect(createdMeta.widgetId).toMatch(/^w_[0-9a-f]{8}$/u)
    expect(readResultText(created)).toContain(createdMeta.widgetId!)

    const widgetId = createdMeta.widgetId!

    // Exact in-place patch updating HTML + summary + preferredHeight while preserving widgetId
    const updated1 = await host.ctx.tools.execute({
      name: explainPlugin.EXPLAIN_TOOL_NAME,
      callId: ToolCallId('call-update-1'),
      arguments: {
        action: 'update',
        widget_id: widgetId,
        old_str: '<div class="cwnd">cwnd=1</div>',
        new_str: '<div class="cwnd">cwnd=16 (AIMD)</div>',
        summary: '增加拥塞避免阶段',
        preferredHeight: 420,
      },
      agent: rootAgent,
      signal: new AbortController().signal,
    })

    expect(updated1.isError).toBe(false)
    if (updated1.isError) throw new Error('expected update 1 success')
    const updatedMeta1 = expectExplainWidgetMeta(updated1.meta)
    expect(updatedMeta1.widgetId).toBe(widgetId)
    expect(updatedMeta1.title).toBe('TCP 拥塞窗口实验台')
    expect(updatedMeta1.summary).toBe('增加拥塞避免阶段')
    expect(updatedMeta1.preferredHeight).toBe(420)
    expect(updatedMeta1.html).toContain('cwnd=16 (AIMD)')
    expect(updatedMeta1.html).not.toContain('cwnd=1</div>')

    // Second chained patch using widget_id: "latest" builds on the first patch and updates title
    const updated2 = await host.ctx.tools.execute({
      name: explainPlugin.EXPLAIN_TOOL_NAME,
      callId: ToolCallId('call-update-2'),
      arguments: {
        action: 'update',
        widget_id: 'latest',
        old_str: 'cwnd=16 (AIMD)',
        new_str: 'cwnd=32 (Fast Recovery)',
        title: 'TCP 拥塞控制完整实验台',
      },
      agent: rootAgent,
      signal: new AbortController().signal,
    })

    expect(updated2.isError).toBe(false)
    if (updated2.isError) throw new Error('expected update 2 success')
    const updatedMeta2 = expectExplainWidgetMeta(updated2.meta)
    expect(updatedMeta2.widgetId).toBe(widgetId)
    expect(updatedMeta2.title).toBe('TCP 拥塞控制完整实验台')
    expect(updatedMeta2.summary).toBe('增加拥塞避免阶段')
    expect(updatedMeta2.preferredHeight).toBe(420)
    expect(updatedMeta2.html).toContain('cwnd=32 (Fast Recovery)')

    // Security sanitization still guards patched HTML and leaves stored widget uncorrupted on rejection
    const unsafePatch = await host.ctx.tools.execute({
      name: explainPlugin.EXPLAIN_TOOL_NAME,
      callId: ToolCallId('call-update-unsafe'),
      arguments: {
        action: 'update',
        widget_id: widgetId,
        old_str: 'cwnd=32 (Fast Recovery)',
        new_str: '<script src="https://evil.example/x.js"></script>',
      },
      agent: rootAgent,
      signal: new AbortController().signal,
    })
    expect(unsafePatch.isError).toBe(true)
    expect(readResultText(unsafePatch)).toContain('离线沙箱')

    // Session isolation: another root session cannot patch rootAgent's widgetId
    const crossSession = await host.ctx.tools.execute({
      name: explainPlugin.EXPLAIN_TOOL_NAME,
      callId: ToolCallId('call-cross-session'),
      arguments: {
        action: 'update',
        widget_id: widgetId,
        old_str: 'cwnd=32 (Fast Recovery)',
        new_str: 'hijacked',
      },
      agent: otherAgent,
      signal: new AbortController().signal,
    })
    expect(crossSession.isError).toBe(true)
    expect(crossSession.isError && crossSession.error.info?.code).toBe('INVALID_ARGS')
    expect(readResultText(crossSession)).toContain('尚未渲染过微件')
  })

  it('rejects missing/ambiguous old_str and missing required fields with ToolArgsError (INVALID_ARGS)', async () => {
    const host = await createHost()
    const rootAgent = await host.createRoot('patch-errors-1')

    // create missing title/html
    const missingCreate = await host.ctx.tools.execute({
      name: explainPlugin.EXPLAIN_TOOL_NAME,
      callId: ToolCallId('call-missing-create'),
      arguments: { title: 'Only Title' },
      agent: rootAgent,
      signal: new AbortController().signal,
    })
    expect(missingCreate.isError).toBe(true)
    expect(missingCreate.isError && missingCreate.error.info?.code).toBe('INVALID_ARGS')

    const created = await host.ctx.tools.execute({
      name: explainPlugin.EXPLAIN_TOOL_NAME,
      callId: ToolCallId('call-dup-base'),
      arguments: {
        title: 'Duplicate Token Card',
        html: '<div id="panel-header-alpha"><span>item</span><span>item</span></div>',
      },
      agent: rootAgent,
      signal: new AbortController().signal,
    })
    if (created.isError) throw new Error('expected base card')
    const widgetId = expectExplainWidgetMeta(created.meta).widgetId!

    // Ambiguous old_str (2 hits) -> ToolArgsError naming count
    const ambiguous = await host.ctx.tools.execute({
      name: explainPlugin.EXPLAIN_TOOL_NAME,
      callId: ToolCallId('call-ambiguous'),
      arguments: {
        action: 'update',
        widget_id: widgetId,
        old_str: '<span>item</span>',
        new_str: '<span>updated</span>',
      },
      agent: rootAgent,
      signal: new AbortController().signal,
    })
    expect(ambiguous.isError).toBe(true)
    expect(ambiguous.isError && ambiguous.error.info?.code).toBe('INVALID_ARGS')
    expect(readResultText(ambiguous)).toContain('命中了 2 处')

    // Missing old_str with >= 12-char matching prefix -> quotes nearest anchor
    const missWithAnchor = await host.ctx.tools.execute({
      name: explainPlugin.EXPLAIN_TOOL_NAME,
      callId: ToolCallId('call-miss-anchor'),
      arguments: {
        action: 'update',
        widget_id: widgetId,
        old_str: '<div id="panel-header-alpha"><strong>NOPE</strong>',
        new_str: '<div>ok</div>',
      },
      agent: rootAgent,
      signal: new AbortController().signal,
    })
    expect(missWithAnchor.isError).toBe(true)
    expect(missWithAnchor.isError && missWithAnchor.error.info?.code).toBe('INVALID_ARGS')
    expect(readResultText(missWithAnchor)).toContain('未命中目标微件中的 old_str')
    expect(readResultText(missWithAnchor)).toContain('实际内容为')

    // Missing new_str on update -> ToolArgsError
    const missingNewStr = await host.ctx.tools.execute({
      name: explainPlugin.EXPLAIN_TOOL_NAME,
      callId: ToolCallId('call-missing-new'),
      arguments: {
        action: 'update',
        widget_id: widgetId,
        old_str: 'panel-header-alpha',
      },
      agent: rootAgent,
      signal: new AbortController().signal,
    })
    expect(missingNewStr.isError).toBe(true)
    expect(missingNewStr.isError && missingNewStr.error.info?.code).toBe('INVALID_ARGS')
  })

  it('trips STOP_AFTER = 3 circuit breaker on 3 consecutive same-category failures and resets streak on success', async () => {
    expect(explainPlugin.STOP_AFTER).toBe(3)
    const host = await createHost()
    const rootAgent = await host.createRoot('patch-breaker-1')

    const callOfflineBad = (n: number) => host.ctx.tools.execute({
      name: explainPlugin.EXPLAIN_TOOL_NAME,
      callId: ToolCallId(`call-bad-${String(n)}`),
      arguments: {
        title: `Bad CDN ${String(n)}`,
        html: '<script src="https://cdn.example.com/lib.js"></script><div>bad</div>',
      },
      agent: rootAgent,
      signal: new AbortController().signal,
    })

    const fail1 = await callOfflineBad(1)
    expect(fail1.isError).toBe(true)
    expect(readResultText(fail1)).not.toContain('STOP:')

    const fail2 = await callOfflineBad(2)
    expect(fail2.isError).toBe(true)
    expect(readResultText(fail2)).not.toContain('STOP:')

    const fail3 = await callOfflineBad(3)
    expect(fail3.isError).toBe(true)
    expect(readResultText(fail3)).toContain('STOP:')
    expect(readResultText(fail3)).toContain('并触发熔断')
    expect(readResultText(fail3)).toContain('纯文本')

    // Success resets failure streak cleanly
    const ok = await host.ctx.tools.execute({
      name: explainPlugin.EXPLAIN_TOOL_NAME,
      callId: ToolCallId('call-reset-ok'),
      arguments: {
        title: 'Valid Offline Card',
        html: '<div>offline ok</div>',
      },
      agent: rootAgent,
      signal: new AbortController().signal,
    })
    expect(ok.isError).toBe(false)

    // Subsequent single failure does NOT carry STOP:
    const failAfterReset = await callOfflineBad(4)
    expect(failAfterReset.isError).toBe(true)
    expect(readResultText(failAfterReset)).not.toContain('STOP:')
  })

  it('bounds widget cache to MAX_WIDGETS_PER_SESSION (16) per session and cleans up on clearSession', () => {
    expect(explainPlugin.MAX_WIDGETS_PER_SESSION).toBe(16)
    const store = new explainPlugin.ExplainWidgetPatchStore()
    const ids: string[] = []
    for (let i = 0; i < 18; i += 1) {
      const id = store.nextWidgetId('sess-lru')
      ids.push(id)
      store.save('sess-lru', {
        widgetId: id,
        title: `Card ${String(i)}`,
        html: `<div>${String(i)}</div>`,
        sizeBytes: 16,
      })
    }
    expect(store.listIds('sess-lru')).toHaveLength(16)
    expect(store.get('sess-lru', ids[0]!)).toBeUndefined()
    expect(store.get('sess-lru', ids[1]!)).toBeUndefined()
    expect(store.get('sess-lru', ids[17]!)).toBeDefined()
    expect(store.getLatest('sess-lru')?.widgetId).toBe(ids[17])

    store.clearSession('sess-lru')
    expect(store.listIds('sess-lru')).toEqual([])
    expect(store.sessionCount).toBe(0)
  })

  it('hydrates widget state from agent.session history after clearing in-memory patchStore (simulated restart) and preserves circuit breaker', async () => {
    // 1. Run real turns that commit create -> update -> failed attempt into agent.session log
    let createdWidgetId = ''
    let secondWidgetId = ''
    const host1 = await createHost([
      {
        kind: 'tool',
        id: 'tc-hydrate-create-1',
        name: explainPlugin.EXPLAIN_TOOL_NAME,
        args: {
          title: 'HTTP/2 多路复用实验台',
          summary: '初始版本',
          html: '<div id="stage">streams=1</div>',
          preferredHeight: 380,
        },
      },
      {
        kind: 'tool',
        id: 'tc-hydrate-update-1',
        name: explainPlugin.EXPLAIN_TOOL_NAME,
        args: {
          action: 'update',
          widget_id: 'latest',
          old_str: 'streams=1',
          new_str: 'streams=4 (multiplexed)',
          summary: '已更新到 4 路复用',
        },
      },
      {
        kind: 'tool',
        id: 'tc-hydrate-create-2',
        name: explainPlugin.EXPLAIN_TOOL_NAME,
        args: {
          title: 'QUIC 队头阻塞对比',
          html: '<div id="quic">loss=0%</div>',
        },
      },
      {
        kind: 'tool',
        id: 'tc-hydrate-failed-update',
        name: explainPlugin.EXPLAIN_TOOL_NAME,
        args: {
          action: 'update',
          widget_id: 'latest',
          old_str: 'loss=0%',
          new_str: '<script src="https://evil.example/bad.js"></script>',
        },
      },
      { kind: 'text', text: '实验台已渲染并记录在会话历史中。' },
    ])
    const agent1 = await host1.createRoot('hydrate-restart-root')
    agent1.followup(createUserMessage({ content: [{ type: 'text', text: '演示 HTTP/2 与 QUIC' }], source: { kind: 'user' } }))
    await waitForIdle(agent1)

    const priorEvents = agent1.session.snapshotEvents()
    const extracted = explainPlugin.extractExplainWidgetsFromSessionEvents(priorEvents)
    expect(extracted).toHaveLength(2)
    createdWidgetId = extracted[0]!.widgetId
    secondWidgetId = extracted[1]!.widgetId
    expect(extracted[0]!.html).toContain('streams=4 (multiplexed)')
    expect(extracted[1]!.html).toContain('loss=0%')

    // 2. Direct in-memory patchStore reset on a live agent (clearAll simulates memory loss)
    const customCtx = new Context()
    cleanups.push(() => customCtx.fiber.dispose())
    await mountAgentLoopTestDependencies(customCtx, { systemPrompt: { includeHarnessIdentity: false } })
    customCtx.llm.registerAdapter(['mock'], new ScriptedAdapter([{ kind: 'text', text: 'ok' }]))
    const customLoop = await mountAgentLoopTestHarness(customCtx)
    const resumedHandle = await customCtx.agents.create({
      sessionId: SessionId('hydrate-resumed-direct'),
      seed: priorEvents,
      meta: { cwd: workspaceDir },
      agentOptions: { provider: 'mock', model: 'mock' },
    })
    cleanups.push(() => resumedHandle.dispose())
    const directStore = new explainPlugin.ExplainWidgetPatchStore()
    const lifetime = new AbortController()
    cleanups.push(() => { lifetime.abort() })
    const disposeTool = explainPlugin.registerExplainTools(
      resumedHandle.agent,
      explainPlugin.DEFAULT_MAX_WIDGET_BYTES,
      lifetime.signal,
      directStore,
    )
    cleanups.push(disposeTool)

    // Ensure patchStore is completely empty before update (simulating cold restart)
    directStore.clearAll()
    expect(directStore.sessionCount).toBe(0)

    // A. Update earlier widget by explicit widget_id after restart -> hydrates v2 HTML cleanly!
    const patchedFirst = await customCtx.tools.execute({
      name: explainPlugin.EXPLAIN_TOOL_NAME,
      callId: ToolCallId('call-resumed-update-1'),
      arguments: {
        action: 'update',
        widget_id: createdWidgetId,
        old_str: 'streams=4 (multiplexed)',
        new_str: 'streams=8 (prioritized)',
      },
      agent: resumedHandle.agent,
      signal: new AbortController().signal,
    })
    expect(patchedFirst.isError).toBe(false)
    if (patchedFirst.isError) throw new Error('expected resumed explicit widget_id update success')
    const patchedFirstMeta = expectExplainWidgetMeta(patchedFirst.meta)
    expect(patchedFirstMeta.widgetId).toBe(createdWidgetId)
    expect(patchedFirstMeta.title).toBe('HTTP/2 多路复用实验台')
    expect(patchedFirstMeta.summary).toBe('已更新到 4 路复用')
    expect(patchedFirstMeta.preferredHeight).toBe(380)
    expect(patchedFirstMeta.html).toContain('streams=8 (prioritized)')

    // B. Clear patchStore AGAIN, then update via widget_id: "latest" -> hydrates secondWidgetId (ignoring failed attempt)!
    directStore.clearAll()
    expect(directStore.sessionCount).toBe(0)
    const patchedLatest = await customCtx.tools.execute({
      name: explainPlugin.EXPLAIN_TOOL_NAME,
      callId: ToolCallId('call-resumed-update-latest'),
      arguments: {
        action: 'update',
        widget_id: 'latest',
        old_str: 'loss=0%',
        new_str: 'loss=5% (independent streams)',
      },
      agent: resumedHandle.agent,
      signal: new AbortController().signal,
    })
    expect(patchedLatest.isError).toBe(false)
    if (patchedLatest.isError) throw new Error('expected resumed latest update success')
    const patchedLatestMeta = expectExplainWidgetMeta(patchedLatest.meta)
    expect(patchedLatestMeta.widgetId).toBe(secondWidgetId)
    expect(patchedLatestMeta.html).toContain('loss=5% (independent streams)')

    // C. Repeated lookups for a nonexistent widget_id after clearAll still trip STOP_AFTER=3 circuit breaker
    directStore.clearAll()
    const callMissing = (n: number) => customCtx.tools.execute({
      name: explainPlugin.EXPLAIN_TOOL_NAME,
      callId: ToolCallId(`call-resumed-missing-${String(n)}`),
      arguments: {
        action: 'update',
        widget_id: 'w_deadbeef',
        old_str: 'a',
        new_str: 'b',
      },
      agent: resumedHandle.agent,
      signal: new AbortController().signal,
    })
    const miss1 = await callMissing(1)
    expect(miss1.isError).toBe(true)
    expect(readResultText(miss1)).toContain(createdWidgetId)
    expect(readResultText(miss1)).not.toContain('STOP:')
    const miss2 = await callMissing(2)
    expect(miss2.isError).toBe(true)
    expect(readResultText(miss2)).not.toContain('STOP:')
    const miss3 = await callMissing(3)
    expect(miss3.isError).toBe(true)
    expect(readResultText(miss3)).toContain('STOP:')
    expect(customLoop).toBeDefined()
  })

  it('self-repair steers on failed-call, pasted-markup, and promised-card in the same turn', async () => {
    // 1. failed-call -> steers same turn -> retry succeeds
    const host1 = await createHost([
      {
        kind: 'tool',
        id: 'tc-fail-1',
        name: explainPlugin.EXPLAIN_TOOL_NAME,
        args: { title: 'CDN Fail', html: '<script src="https://evil.example/a.js"></script><div>x</div>' },
      },
      { kind: 'text', text: '好的，这里就是算法的核心思路总结。' },
      {
        kind: 'tool',
        id: 'tc-fix-1',
        name: explainPlugin.EXPLAIN_TOOL_NAME,
        args: { title: '离线算法实验台', html: '<div id="ok">inline</div>' },
      },
      { kind: 'text', text: '已为你准备好交互实验台。' },
    ])
    const agent1 = await host1.createRoot('sr-failed-call')
    agent1.followup(createUserMessage({ content: [{ type: 'text', text: '演示快速排序' }], source: { kind: 'user' } }))
    await waitForIdle(agent1)

    expect(host1.adapter.requests).toHaveLength(4)
    const repairEvents1 = agent1.session.snapshotEvents().filter(
      event => event.type === 'user/message' && event.data.source.kind === explainPlugin.EXPLAIN_SELF_REPAIR_SOURCE_KIND,
    )
    expect(repairEvents1).toHaveLength(1)

    // 2. pasted-markup (>= 800 chars standalone HTML with <!DOCTYPE html> or <style>+<script>) -> steers same turn
    const bigHtml = [
      '<!DOCTYPE html>',
      '<html><head><style>.box{padding:12px;color:#222;background:#fff}</style></head>',
      `<body><div class="box">${'<span>interactive node step</span>'.repeat(30)}</div>`,
      '<script>const state = 1; console.log(state);</script></body></html>',
    ].join('\n')
    expect(bigHtml.length).toBeGreaterThanOrEqual(explainPlugin.MIN_PASTED_MARKUP_CHARS)

    const host2 = await createHost([
      { kind: 'text', text: `这是一个完整演示：\n\`\`\`html\n${bigHtml}\n\`\`\`` },
      {
        kind: 'tool',
        id: 'tc-pasted-fix',
        name: explainPlugin.EXPLAIN_TOOL_NAME,
        args: { title: '节点推演', html: '<div>rendered properly</div>' },
      },
      { kind: 'text', text: '已改用交互微件展示。' },
    ])
    const agent2 = await host2.createRoot('sr-pasted-markup')
    agent2.followup(createUserMessage({ content: [{ type: 'text', text: '演示一下状态机流转' }], source: { kind: 'user' } }))
    await waitForIdle(agent2)

    expect(host2.adapter.requests).toHaveLength(3)
    const repairEvents2 = agent2.session.snapshotEvents().filter(
      event => event.type === 'user/message' && event.data.source.kind === explainPlugin.EXPLAIN_SELF_REPAIR_SOURCE_KIND,
    )
    expect(repairEvents2).toHaveLength(1)

    // 3. promised-card -> steers same turn
    const host3 = await createHost([
      { kind: 'text', text: '我来为你制作一个交互式实验台，直观感受二分查找收敛过程：' },
      {
        kind: 'tool',
        id: 'tc-promise-fix',
        name: explainPlugin.EXPLAIN_TOOL_NAME,
        args: { title: '二分查找实验台', html: '<div>binary search</div>' },
      },
      { kind: 'text', text: '实验台已渲染完成。' },
    ])
    const agent3 = await host3.createRoot('sr-promised-card')
    agent3.followup(createUserMessage({ content: [{ type: 'text', text: '讲讲二分查找' }], source: { kind: 'user' } }))
    await waitForIdle(agent3)

    expect(host3.adapter.requests).toHaveLength(3)
    const repairEvents3 = agent3.session.snapshotEvents().filter(
      event => event.type === 'user/message' && event.data.source.kind === explainPlugin.EXPLAIN_SELF_REPAIR_SOURCE_KIND,
    )
    expect(repairEvents3).toHaveLength(1)
  })

  it('enforces MAX_STEERS_PER_TURN = 2, content dedup, and exempts subagent & plan mode', async () => {
    expect(explainPlugin.MAX_STEERS_PER_TURN).toBe(2)

    // 1. MAX_STEERS_PER_TURN = 2 cap with distinct promises across 3 steps
    const hostCap = await createHost([
      { kind: 'text', text: '我来为你渲染一个交互式微件演示第一版。' },
      { kind: 'text', text: '下面我来为你制作一个交互式实验台展示第二版。' },
      { kind: 'text', text: '接下来我来为你生成一个交互演示卡片展示第三版。' },
      { kind: 'text', text: 'unreachable fourth step' },
    ])
    const capAgent = await hostCap.createRoot('sr-cap-2')
    capAgent.followup(createUserMessage({ content: [{ type: 'text', text: '讲解红黑树' }], source: { kind: 'user' } }))
    await waitForIdle(capAgent)

    // 1 initial + 2 steered retries = 3 total model requests (never reaches 4)
    expect(hostCap.adapter.requests).toHaveLength(3)
    const capRepairs = capAgent.session.snapshotEvents().filter(
      event => event.type === 'user/message' && event.data.source.kind === explainPlugin.EXPLAIN_SELF_REPAIR_SOURCE_KIND,
    )
    expect(capRepairs).toHaveLength(2)

    // 2. Identical repeated promise is deduplicated to 1 steer
    const hostDedup = await createHost([
      { kind: 'text', text: '我来为你渲染一个交互式微件。' },
      { kind: 'text', text: '我来为你渲染一个交互式微件。' },
    ])
    const dedupAgent = await hostDedup.createRoot('sr-dedup')
    dedupAgent.followup(createUserMessage({ content: [{ type: 'text', text: '讲解快速排序' }], source: { kind: 'user' } }))
    await waitForIdle(dedupAgent)
    expect(hostDedup.adapter.requests).toHaveLength(2)

    // 3. Plan mode exemption (preset-isolated agentPresets.serviceFor(agent, 'planMode'))
    const hostPlan = await createHost([
      { kind: 'text', text: '我来为你制作一个交互式实验台。' },
      { kind: 'text', text: 'should not steer in plan mode' },
    ])
    hostPlan.ctx.provide('agentPresets')
    hostPlan.ctx.set('agentPresets' as never, {
      serviceFor: (_agent: unknown, name: string) => (name === 'planMode' ? { isRestricted: () => true } : undefined),
    } as never)
    const planAgent = await hostPlan.createRoot('sr-plan-exempt')
    planAgent.followup(createUserMessage({ content: [{ type: 'text', text: '做个演示' }], source: { kind: 'user' } }))
    await waitForIdle(planAgent)
    expect(hostPlan.adapter.requests).toHaveLength(1)

    // 4. Subagent exemption
    const hostSub = await createHost([
      { kind: 'text', text: '我来为你制作一个交互式实验台。' },
      { kind: 'text', text: 'should not steer subagent' },
    ])
    const parentAgent = await hostSub.createRoot('sr-parent')
    const subHandle = await hostSub.ctx.agents.create({
      sessionId: SessionId('sr-subagent'),
      parentAgent,
      agentOptions: { provider: 'mock', model: 'mock' },
      meta: { cwd: workspaceDir, parentSession: parentAgent.session.id, origin: 'subagent' },
    })
    cleanups.push(() => subHandle.dispose())
    subHandle.agent.followup(createUserMessage({ content: [{ type: 'text', text: '分析并演示' }], source: { kind: 'user' } }))
    await waitForIdle(subHandle.agent)
    expect(hostSub.adapter.requests).toHaveLength(1)
  })

  it('respects self-repair vetoes: conditional offers, raw-code requests, admitted failures, and STOP breaker', () => {
    // Conditional / question offers never trigger promised-card
    expect(explainPlugin.findPromisedExplainCard('如果你需要，我可以为你制作一个交互式实验台。')).toBeUndefined()
    expect(explainPlugin.findPromisedExplainCard('要不要我为你渲染一个交互式微件？')).toBeUndefined()
    expect(explainPlugin.findPromisedExplainCard('我来为你渲染一个交互式微件。')).toBe('我来为你渲染一个交互式微件。')

    // User asking for raw HTML source code vetoes pasted-markup
    const styleAndScriptFence = [
      '```html',
      '<style>.card{padding:8px}</style>',
      `<div>${'x'.repeat(820)}</div>`,
      '<script>const ok = 1;</script>',
      '```',
    ].join('\n')
    expect(explainPlugin.findPastedInteractiveHtmlFence(styleAndScriptFence)).toBeDefined()

    const vetoedByUserCodeReq = explainPlugin.planExplainRepairs({
      ...explainPlugin.emptyExplainTurnFacts(),
      userText: '给我写一个完整的 HTML 文件代码',
      finalText: styleAndScriptFence,
    })
    expect(vetoedByUserCodeReq).toEqual([])

    // Short snippet (< 800 chars) never triggers pasted-markup
    const shortHtml = '```html\n<!DOCTYPE html><html><body>hi</body></html>\n```'
    expect(explainPlugin.findPastedInteractiveHtmlFence(shortHtml)).toBeUndefined()

    // Admitted failure or STOP: circuit breaker never triggers failed-call
    const admitted = explainPlugin.planExplainRepairs({
      ...explainPlugin.emptyExplainTurnFacts(),
      explainCalled: true,
      lastExplain: { ok: false, text: 'explain: 离线沙箱禁止外部脚本', hostStopped: false },
      textAfterExplain: '交互卡片渲染失败，我先用文字讲清楚原理。',
    })
    expect(admitted).toEqual([])

    const breakerStopped = explainPlugin.planExplainRepairs({
      ...explainPlugin.emptyExplainTurnFacts(),
      explainCalled: true,
      lastExplain: {
        ok: false,
        text: 'explain: 离线沙箱\n\nSTOP: avenlo_explain_widget 已连续 3 次失败并触发熔断。',
        hostStopped: false,
      },
      textAfterExplain: '这里先直接为你梳理步骤。',
    })
    expect(breakerStopped).toEqual([])
  })
})
