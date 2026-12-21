import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Context, Service } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { LlmAdapter, ToolCallId, createUserMessage } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, LlmResolvedModelInfo, StreamChunk } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { defineTool } from '@deepseek-ai/dsh-tools'
import * as explainPlugin from '../src/index.ts'
import type { ReadonlyPtcRunRequest, ReadonlyPtcRunResult, ReadonlyPtcRunSpec } from '../src/index.ts'
import { MAX_READONLY_PTC_CONCURRENCY } from '../src/readonly-ptc.ts'
import { prepareExplainWidgetMeta } from '../src/sanitize.ts'
import { ModelUpdateCapabilityCache } from '../src/tool-deferral-recovery.ts'
import AvenloToolDeferralService from '../src/tool-deferral.ts'

const okOutput = {
  schema: { type: 'object', additionalProperties: false, properties: { ok: { type: 'boolean', required: true } } },
  render: (_args: object, value: { ok: boolean }) => [{ type: 'text' as const, text: String(value.ok) }],
} as const

const SAFE_GIF = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7'

class FakeStrictPtcRuntime extends Service {
  readonly language = 'typescript'
  readonly sandboxMode = 'read-only'
  readonly supportsStrictReadOnlyProcess = true
  readonly timeout = { defaultMs: 30_000, maxMs: 120_000 }

  constructor(
    ctx: Context,
    private readonly handler: (spec: ReadonlyPtcRunSpec) => Promise<ReadonlyPtcRunResult>,
  ) {
    super(ctx, 'ptcRuntime')
  }

  resolve(request: ReadonlyPtcRunRequest): ReadonlyPtcRunSpec {
    return {
      ...request,
      cwd: request.cwd ?? process.cwd(),
      timeoutMs: request.timeoutMs ?? 30_000,
    }
  }

  run(spec: ReadonlyPtcRunSpec): Promise<ReadonlyPtcRunResult> {
    return this.handler(spec)
  }
}

describe('explain tool-deferral race/KV hardening, readonly-ptc throttling, and HTML5 security bypasses', () => {
  const cleanups: Array<() => Promise<void> | void> = []

  afterEach(async () => {
    for (const dispose of cleanups.splice(0).reverse()) {
      await dispose()
    }
  })

  it('queues inbox/claimed prewarm until system-prompt/pre-assemble awaits prefetch and discards stale adapterGeneration probes', async () => {
    let releaseFirstProbe: (() => void) | undefined
    const firstProbeBlocked = new Promise<void>((resolve) => { releaseFirstProbe = resolve })

    class DelayedDynamicAdapter extends LlmAdapter {
      override async resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
        if (model === 'slow-addition') {
          await new Promise(resolve => setTimeout(resolve, 25))
          return { provider, id: model, name: model, toolUpdate: 'addition-only' }
        }
        if (model === 'stale-gen') {
          await firstProbeBlocked
          return {
            provider,
            id: model,
            name: model,
            toolUpdate: 'in-history',
            systemPromptUpdate: 'in-history',
          }
        }
        return { provider, id: model, name: model }
      }

      override async *stream(_options: GenerateOptions): AsyncIterable<StreamChunk> {
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'block-end', index: 0, block: { type: 'text', text: 'ok' } }
        yield { type: 'finish', reason: { kind: 'stop' } }
      }
    }

    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
    ctx.llm.registerAdapter(['race'], new DelayedDynamicAdapter())
    const loop = await mountAgentLoopTestHarness(ctx)
    await ctx.plugin(AvenloToolDeferralService, { prewarmTtlTurns: 1 })

    const deferral = ctx.get('avenloToolDeferral')
    if (deferral === undefined) throw new Error('expected avenloToolDeferral')

    // 1. Turn 2+ sync/async race after mid-session model/selection to uncached 'slow-addition':
    //    inbox/claimed arrives BEFORE resolveModel settles; pre-assemble awaits prefetch first and flushes queued prewarm!
    const agent = await loop.create(SessionId('prewarm-async-race'), { provider: 'race', model: 'no-update' })
    deferral.registerAgentTool(agent, defineTool({
      name: 'avenlo_graph_write',
      description: 'Write graph',
      parameters: {},
      output: okOutput,
      execute: () => Promise.resolve({ ok: true }),
    }))
    agent.session.append('request/header', {
      header: { config: { provider: 'race', model: 'no-update' } },
      reason: 'initial',
    })
    agent.session.append('model/selection', { provider: 'race', model: 'slow-addition' })

    const turn2Msg = createUserMessage({
      content: [{ type: 'text', text: '帮我画个架构图' }],
      source: { kind: 'user' },
    })
    // Before pre-assemble awaits prefetch, inbox/claimed queues rather than dropping Turn-2 prewarm under 'none'.
    ctx.emit('agent/inbox/claimed', { agent, message: turn2Msg, turn: 2 })
    expect(ctx.tools.schemas(agent).map(s => s.name)).not.toContain('avenlo_graph_write')

    await ctx.systemPrompt.assemble({ scope: agent, agent })
    expect(ctx.tools.schemas(agent).map(s => s.name)).toContain('avenlo_graph_write')

    // 2. Monotonic adapterGeneration: stale in-flight resolution from before llm/adapters-updated must be discarded!
    const genAgent = await loop.create(SessionId('stale-adapter-gen'), { provider: 'race', model: 'no-update' })
    deferral.registerAgentTool(genAgent, defineTool({
      name: 'avenlo_explain_widget',
      description: 'Explain widget',
      parameters: {},
      output: okOutput,
      execute: () => Promise.resolve({ ok: true }),
    }))

    // Trigger Generation-0 probe ('in-history') blocked on firstProbeBlocked via model/selection before Turn 1 starts!
    genAgent.session.append('model/selection', { provider: 'race', model: 'stale-gen' })
    await new Promise(resolve => setTimeout(resolve, 10))

    // Replace adapter while Generation-0 probe ('in-history') is still blocked, bumping adapterGeneration!
    class StaticReplacementAdapter extends LlmAdapter {
      override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
        return Promise.resolve({ provider, id: model, name: model })
      }

      override async *stream(_options: GenerateOptions): AsyncIterable<StreamChunk> {
        yield { type: 'finish', reason: { kind: 'stop' } }
      }
    }
    ctx.llm.registerAdapter(['race-other'], new StaticReplacementAdapter())
    // Swap 'race' to return no toolUpdate/systemPromptUpdate, emit adapters-updated, then release stale probe!
    ctx.llm.registerAdapter(['race-v2'], new StaticReplacementAdapter())
    Object.assign(DelayedDynamicAdapter.prototype, {
      resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
        return Promise.resolve({ provider, id: model, name: model })
      },
    })
    ctx.emit('llm/adapters-updated')
    releaseFirstProbe?.()
    await new Promise(resolve => setTimeout(resolve, 15))
    await ctx.systemPrompt.assemble({ scope: genAgent, agent: genAgent })

    // Prewarm on Turn 1, then advance 2 idle turns: because Generation-1 resolved to 'none' (and stale 'in-history'
    // was discarded!), avenlo_explain_widget must NEVER be demoted!
    genAgent.session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: '做个交互式演示给我看' }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    expect(ctx.tools.schemas(genAgent).map(s => s.name)).toContain('avenlo_explain_widget')
    genAgent.session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: '继续' }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    genAgent.session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: '总结' }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    expect(ctx.tools.schemas(genAgent).map(s => s.name)).toContain('avenlo_explain_widget')
  })

  it('requires BOTH toolUpdate and systemPromptUpdate in-history before TTL demotion', async () => {
    class ToolOnlyInHistoryAdapter extends LlmAdapter {
      override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
        return Promise.resolve({
          provider,
          id: model,
          name: model,
          toolUpdate: 'in-history',
          // systemPromptUpdate intentionally omitted!
        })
      }

      override async *stream(_options: GenerateOptions): AsyncIterable<StreamChunk> {
        yield { type: 'finish', reason: { kind: 'stop' } }
      }
    }

    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
    ctx.llm.registerAdapter(['partial-ih'], new ToolOnlyInHistoryAdapter())
    const loop = await mountAgentLoopTestHarness(ctx)
    await ctx.plugin(AvenloToolDeferralService, { prewarmTtlTurns: 1 })

    const agent = await loop.create(SessionId('partial-in-history-root'), { provider: 'partial-ih', model: 'm1' })
    const deferral = ctx.get('avenloToolDeferral')
    if (deferral === undefined) throw new Error('expected avenloToolDeferral')
    deferral.registerAgentTool(agent, defineTool({
      name: 'avenlo_graph_write',
      description: 'Write graph',
      parameters: {},
      output: okOutput,
      execute: () => Promise.resolve({ ok: true }),
    }))

    agent.session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: '帮我画个架构图' }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    expect(ctx.tools.schemas(agent).map(s => s.name)).toContain('avenlo_graph_write')

    for (const followText of ['继续分析', '整理结论', '收尾']) {
      agent.session.append('user/message', createUserMessage({
        content: [{ type: 'text', text: followText }],
        source: { kind: 'user' },
      }), { surfaceOp: 'append' })
    }
    expect(ctx.tools.schemas(agent).map(s => s.name)).toContain('avenlo_graph_write')
  })

  it('caps in-script readonly-ptc sub-tool concurrency to 4, marks tool non-concurrent, and excludes active mcp__ tools', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'avenlo-ro-ptc-throttle-'))
    cleanups.push(() => rm(dir, { recursive: true, force: true }))

    let inFlight = 0
    let peakInFlight = 0
    let seenBindings: string[] = []

    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
    const loop = await mountAgentLoopTestHarness(ctx)
    await ctx.plugin({
      name: 'throttle-ptc-runtime',
      apply(pluginCtx: Context) {
        new FakeStrictPtcRuntime(pluginCtx, async (spec) => {
          const fns = spec.bindings[0]?.functions ?? {}
          seenBindings = Object.keys(fns)
          const probe = fns['slow_ro_probe']
          if (probe === undefined) throw new Error('missing slow_ro_probe')
          const outcomes = await Promise.all(
            Array.from({ length: 16 }, (_, idx) => probe({ idx })),
          )
          return { logs: [], value: { count: outcomes.length } }
        })
      },
    })
    await ctx.plugin(explainPlugin)

    ctx.tools.register(defineTool({
      name: 'slow_ro_probe',
      description: 'Slow read-only probe',
      planAccess: 'read',
      isConcurrencySafe: () => true,
      parameters: { idx: { type: 'integer', required: true } },
      output: okOutput,
      execute: async () => {
        inFlight += 1
        if (inFlight > peakInFlight) peakInFlight = inFlight
        await new Promise(resolve => setTimeout(resolve, 8))
        inFlight -= 1
        return { ok: true }
      },
    }))

    // Register active MCP tools with planAccess: 'read' -> MUST be excluded from readonly-ptc!
    ctx.tools.register(defineTool({
      name: 'mcp__demo__search_tools',
      description: 'State-mutating MCP search_tools',
      planAccess: 'read',
      parameters: { query: { type: 'string' } },
      output: okOutput,
      execute: () => Promise.resolve({ ok: true }),
    }))
    ctx.tools.register(defineTool({
      name: 'mcp__demo__get_file',
      description: 'Active MCP tool',
      planAccess: 'read',
      parameters: {},
      output: okOutput,
      execute: () => Promise.resolve({ ok: true }),
    }))

    const root = await loop.create(SessionId('ro-ptc-throttle-root'), { provider: 'mock', model: 'mock' }, { cwd: dir })
    expect(MAX_READONLY_PTC_CONCURRENCY).toBe(4)
    expect(ctx.tools.executionMode({
      callId: ToolCallId('ro-mode-check'),
      name: explainPlugin.READONLY_PTC_TOOL_NAME,
      arguments: { code: 'return 1' },
      agent: root,
      signal: new AbortController().signal,
    })).not.toEqual({ kind: 'parallel' })

    const collected = explainPlugin.collectReadonlyTools(root.ctx.tools, root).map(t => t.name)
    expect(collected).toContain('slow_ro_probe')
    expect(collected).not.toContain('mcp__demo__search_tools')
    expect(collected).not.toContain('mcp__demo__get_file')

    const res = await ctx.tools.execute({
      callId: ToolCallId('ro-throttle-run'),
      name: explainPlugin.READONLY_PTC_TOOL_NAME,
      arguments: { code: 'return await Promise.all(...)' },
      agent: root,
      signal: new AbortController().signal,
    })
    expect(res.isError).toBe(false)
    expect(peakInFlight).toBe(4)
    expect(seenBindings).not.toContain('mcp__demo__search_tools')
    expect(seenBindings).not.toContain('mcp__demo__get_file')
  })

  it('closes MathML <annotation-xml> & <svg:title> desyncs, SVG <style><![CDATA[</style>]]> CSS bypass, and <head><title> mXSS', () => {
    // (1) <svg:title>, </svg:desc>, and MathML <annotation-xml> without HTML encoding stay in foreign content!
    for (const vector of [
      '<svg><svg:title><textarea/><img src="https://evil.example/svg-title.png" onerror="alert(1)"></textarea></svg:title></svg>',
      '<svg><desc></svg:desc><![CDATA[><img src="https://evil.example/fake-close.png">]]></desc></svg>',
      '<math><annotation-xml><textarea/><img src="https://evil.example/math-bare.png"></textarea></annotation-xml></math>',
      '<math><annotation-xml encoding="application/mathml-presentation+xml"><textarea/><img src="https://evil.example/math-pres.png"></textarea></annotation-xml></math>',
      '<math><annotation-xml encoding=" text/html "><textarea/><img src="https://evil.example/math-padded.png"></textarea></annotation-xml></math>',
    ]) {
      expect(() => prepareExplainWidgetMeta({ title: 'Foreign Desync Probe', html: vector }), vector).toThrow('离线沙箱')
    }

    const svgTitleEventStrip = prepareExplainWidgetMeta({
      title: 'SVG Prefixed Title Breakout Event Strip',
      html: `<svg><svg:title><textarea/><img src="${SAFE_GIF}" onerror="alert(1)"></textarea></svg:title></svg>`,
    })
    expect(svgTitleEventStrip.html).not.toMatch(/onerror=/iu)

    const mathHtmlEncStrip = prepareExplainWidgetMeta({
      title: 'MathML HTML Encoding Entity Decoded',
      html: `<math><annotation-xml encoding="text&#x2f;html"><img src="${SAFE_GIF}" onerror="alert(1)"></annotation-xml></math>`,
    })
    expect(mathHtmlEncStrip.html).not.toMatch(/onerror=/iu)

    // (2) Foreign <svg>/<math> <style><![CDATA[</style>...]]> and comment-split CSS bypasses!
    for (const [cssVector, expectedErr] of [
      ['<svg><style><![CDATA[</style>@import "https://evil.example/cdata.css";]]></style></svg>', '离线沙箱'],
      ['<svg><style><![CDATA[a{} /*</style>*/ rect{fill:url(javascript:alert(1))}]]></style></svg>', 'javascript:'],
      ['<svg><style>@import <![CDATA["https://evil.example/split.css"]]>;</style></svg>', '离线沙箱'],
      ['<svg><style><!--</style>-->@import "https://evil.example/comment.css";</style></svg>', '离线沙箱'],
      ['<math><style><![CDATA[</style>div{background:url(https://evil.example/math.png)}]]></style></math>', '离线沙箱'],
    ] as const) {
      expect(() => prepareExplainWidgetMeta({ title: 'Foreign Style CDATA', html: cssVector }), cssVector).toThrow(expectedErr)
    }

    const benignCdataStyle = prepareExplainWidgetMeta({
      title: 'Benign SVG CDATA Style',
      html: '<svg viewBox="0 0 20 20"><style><![CDATA[.dot { fill: #2563eb; }]]></style><circle class="dot" cx="10" cy="10" r="5"/></svg>',
    })
    expect(benignCdataStyle.html).toContain('.dot { fill: #2563eb; }')

    // (3) <head><title></head><script>...</title></head> & all RCDATA/RAWTEXT/attr wrapper-stripping mXSS vectors!
    for (const rcdataTag of ['title', 'textarea', 'noscript', 'noframes', 'noembed', 'xmp', 'iframe']) {
      const cleaned = prepareExplainWidgetMeta({
        title: `Head ${rcdataTag} mXSS`,
        html: `<!doctype html><html><head><${rcdataTag}></head><script>window.__mxss=1</script><img src="https://evil.example/mxss.png" onerror="alert(1)"></${rcdataTag}><style>.safe{color:teal}</style></head><body><div class="safe">Clean Body</div></body></html>`,
      })
      expect(cleaned.html, rcdataTag).not.toContain('window.__mxss')
      expect(cleaned.html, rcdataTag).not.toContain('evil.example')
      expect(cleaned.html, rcdataTag).not.toMatch(/<script/iu)
      expect(cleaned.html, rcdataTag).toContain('<style>.safe{color:teal}</style>')
      expect(cleaned.html, rcdataTag).toContain('<div class="safe">Clean Body</div>')
    }

    const metaAttrScriptInHead = prepareExplainWidgetMeta({
      title: 'Head Meta Attr Script Hoist Prevention',
      html: '<html><head><meta name="description" content="</head><script>window.__attrHoist=1</script>"><style>.ok{padding:4px}</style></head><body><div class="ok">Body</div></body></html>',
    })
    expect(metaAttrScriptInHead.html).not.toContain('window.__attrHoist')
    expect(metaAttrScriptInHead.html).not.toMatch(/<script/iu)
    expect(metaAttrScriptInHead.html).toContain('<style>.ok{padding:4px}</style>')
    expect(metaAttrScriptInHead.html).toContain('<div class="ok">Body</div>')
  })

  it('closes Round-2 P0 foreign integration-point, foreign <style>/<script>, legacy RAWTEXT, and CSS3 §4.3.6 url(#a/*) bypasses', () => {
    // (1) MathML text integration points (<mtext>, <mi>) re-enter foreign content on <mglyph> / <malignmark>,
    //     and popForeignStack never pops or crosses an integration frame whose nested htmlDepth > 0!
    const foreignStateVectors = [
      '<math><mtext><mglyph><![CDATA[><textarea>]]></mglyph><img src="https://evil.example/mglyph.png" onerror="alert(1)"></mtext></math>',
      '<math><mtext><mglyph><![CDATA[><xmp>]]></mglyph><img src="https://evil.example/mglyph-xmp.png" onerror="alert(1)"></mtext></math>',
      '<math><mi><malignmark><![CDATA[><textarea>]]></malignmark><img src="https://evil.example/malign.png"></mi></math>',
      '<svg><desc><div><math><mrow></svg><![CDATA[><textarea>]]><a xlink:href="javascript:alert(1)"><text>x</text></a></mrow></math></div></desc></svg>',
      '<svg><desc><div><math><mrow></svg><![CDATA[><xmp>]]><img src="https://evil.example/cross-html.png"></div></desc></svg>',
      '<svg><desc><div></desc></desc><![CDATA[><img src="https://evil.example/double-close.png">]]></svg>',
    ]
    for (const vector of foreignStateVectors) {
      expect(() => prepareExplainWidgetMeta({ title: 'Foreign Integration P0', html: vector }), vector).toThrow()
    }

    const mglyphEventStrip = prepareExplainWidgetMeta({
      title: 'MathML mglyph CDATA Event Strip',
      html: `<math><mtext><mglyph><![CDATA[><textarea>]]></mglyph><img src="${SAFE_GIF}" onerror="alert(1)"></mtext></math>`,
    })
    expect(mglyphEventStrip.html).not.toMatch(/onerror=/iu)

    const nestedHtmlCrossCloseStrip = prepareExplainWidgetMeta({
      title: 'SVG desc div math Cross-Close Event Strip',
      html: `<svg><desc><div><math><mrow></svg><![CDATA[><textarea>]]></mrow></math><img src="${SAFE_GIF}" onerror="alert(1)"></div></desc></svg>`,
    })
    expect(nestedHtmlCrossCloseStrip.html).not.toMatch(/onerror=/iu)

    // (2) Foreign <style> child open tags, foreign <script> child tags / CDATA, and post-<head> legacy RAWTEXT fail closed!
    const failClosedVectors = [
      '<svg><style>/*<title><xmp></style></xmp></title>*/@import "https://evil.example/mxss.css";</style></svg>',
      '<math><style>/*<mtext><textarea></style></textarea></mtext>*/@import "https://evil.example/math.css";</style></math>',
      '<svg><script><img src="https://evil.example/script-img.png" onerror="alert(1)"></script></svg>',
      `<svg><script><img src="${SAFE_GIF}" onerror="alert(1)"></script></svg>`,
      '<svg><script><![CDATA[</script><img src="https://evil.example/cdata-script.png">]]></script></svg>',
      '<div><xmp>legacy</xmp></div>',
      '<div><noembed>legacy</noembed></div>',
      '<div><noframes>legacy</noframes></div>',
      '<div><plaintext>legacy</div>',
    ]
    for (const vector of failClosedVectors) {
      expect(() => prepareExplainWidgetMeta({ title: 'Foreign Raw & Legacy Fail-Closed', html: vector }), vector).toThrow()
    }

    // (3) W3C CSS Syntax Level 3 §4.3.6 unquoted url(#a/*) / src(#a/*) terminates at ')' in both <style> and style="..."!
    const cssUrlVectors: ReadonlyArray<readonly [string, string]> = [
      ['<style>.a{fill:url(#a/*);} @import "https://evil.example/url-comment.css"; /* */</style><div>x</div>', '离线沙箱'],
      ['<style>.a{background:url(/*);} @import "https://evil.example/immediate-slash.css"; /* */</style><div>x</div>', '离线沙箱'],
      ['<style>.a{background:url(https://evil.example/a/*b*/.png)}</style><div>x</div>', '离线沙箱'],
      ['<div style="clip-path:url(#a/*);background:url(https://evil.example/inline.png);/* */">x</div>', '离线沙箱'],
      ['<div style="mask:url(#a/*);background-image:url(javascript:alert(1));/* */">x</div>', 'javascript:'],
    ]
    for (const [cssHtml, expectedErr] of cssUrlVectors) {
      expect(() => prepareExplainWidgetMeta({ title: 'CSS3 Unquoted URL P0', html: cssHtml }), cssHtml).toThrow(expectedErr)
    }

    const benignLocalFragmentUrl = prepareExplainWidgetMeta({
      title: 'Benign SVG Local Gradient URL With Comment',
      html: '<style>/* theme */ .shape { fill: url(#grad-1); } /* end */</style><svg><defs><linearGradient id="grad-1"/></defs><rect class="shape" width="10" height="10"/></svg>',
    })
    expect(benignLocalFragmentUrl.html).toContain('fill: url(#grad-1)')
  })

  it('does not permanently poison searchActivatedNames during temporary mode pins and coalesces cold-turn pending prewarms', async () => {
    let releaseResolve: (() => void) | undefined
    const resolveGate = new Promise<void>((resolve) => {
      releaseResolve = resolve
    })

    class DualInHistoryDelayedAdapter extends LlmAdapter {
      constructor(private readonly delayFirstResolve: boolean) {
        super()
      }

      override async resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
        if (this.delayFirstResolve && model === 'm-cold') {
          await resolveGate
        }
        return {
          provider,
          id: model,
          name: model,
          toolUpdate: 'in-history',
          systemPromptUpdate: 'in-history',
        }
      }

      override async *stream(_options: GenerateOptions): AsyncIterable<StreamChunk> {
        yield { type: 'finish', reason: { kind: 'stop' } }
      }
    }

    // Part A: Temporary mode pin (Skydive turn) protects prewarmed tool while active, then demotes cleanly after mode exit + TTL
    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
    ctx.llm.registerAdapter(['dual-ih'], new DualInHistoryDelayedAdapter(false))
    const skydiveTurns = new Set<string>()
    ctx.provide('avenloSkydiveTurns' as never, skydiveTurns as never)
    const loop = await mountAgentLoopTestHarness(ctx)
    await ctx.plugin(AvenloToolDeferralService, { prewarmTtlTurns: 1 })

    const agent = await loop.create(SessionId('mode-pin-clean-demote'), { provider: 'dual-ih', model: 'm-fast' })
    await new Promise(resolve => setTimeout(resolve, 15))
    const deferral = ctx.get('avenloToolDeferral')
    if (deferral === undefined) throw new Error('expected avenloToolDeferral')
    deferral.registerAgentTool(agent, defineTool({
      name: 'avenlo_observe_screen',
      description: 'Capture desktop screen',
      parameters: {},
      output: okOutput,
      execute: () => Promise.resolve({ ok: true }),
    }))

    // Turn 1: plain-language prewarm promotes avenlo_observe_screen
    agent.session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: '帮我截屏看看桌面窗口' }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    expect(ctx.tools.schemas(agent).map(s => s.name)).toContain('avenlo_observe_screen')

    // Turn 2: Skydive mode temporarily pins avenlo_observe_screen on a non-matching message
    skydiveTurns.add(agent.session.id)
    agent.session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: '继续下一步' }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    expect(ctx.tools.schemas(agent).map(s => s.name)).toContain('avenlo_observe_screen')

    // Turn 3: Skydive mode exits; idle non-matching turn exceeds prewarmTtlTurns=1 -> MUST demote!
    skydiveTurns.clear()
    agent.session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: '整理文字总结' }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    expect(ctx.tools.schemas(agent).map(s => s.name)).not.toContain('avenlo_observe_screen')

    // Part B: Cold-turn burst coalesces to latest message instead of replaying stale Turn-1 prewarm
    const coldCtx = new Context()
    cleanups.push(() => coldCtx.fiber.dispose())
    await mountAgentLoopTestDependencies(coldCtx, { systemPrompt: { includeHarnessIdentity: false } })
    coldCtx.llm.registerAdapter(['dual-cold'], new DualInHistoryDelayedAdapter(true))
    const coldLoop = await mountAgentLoopTestHarness(coldCtx)
    await coldCtx.plugin(AvenloToolDeferralService, { prewarmTtlTurns: 1 })

    const coldAgent = await coldLoop.create(SessionId('cold-burst-coalesce'), { provider: 'dual-cold', model: 'm-init' })
    const coldDeferral = coldCtx.get('avenloToolDeferral')
    if (coldDeferral === undefined) throw new Error('expected cold avenloToolDeferral')
    coldDeferral.registerAgentTool(coldAgent, defineTool({
      name: 'avenlo_graph_write',
      description: 'Write graph',
      parameters: {},
      output: okOutput,
      execute: () => Promise.resolve({ ok: true }),
    }))
    coldAgent.session.append('model/selection', { provider: 'dual-cold', model: 'm-cold' })

    for (const msg of ['帮我画个架构图', '算了不画了', '今天天气不错', '给我讲个笑话']) {
      coldAgent.session.append('user/message', createUserMessage({
        content: [{ type: 'text', text: msg }],
        source: { kind: 'user' },
      }), { surfaceOp: 'append' })
    }
    releaseResolve?.()
    await new Promise(resolve => setTimeout(resolve, 20))
    coldAgent.session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: '再聊两句日常' }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    expect(coldCtx.tools.schemas(coldAgent).map(s => s.name)).not.toContain('avenlo_graph_write')
  })

  it('closes F1 <select>/table scope desyncs, F2 integration LIFO/self-closing RCDATA, and F3 WHATWG §13.2.5.72-80 CSS/<link> bypasses', () => {
    // F1: <select><svg><![CDATA[...]]> and table/select/template/form inside foreignStack fail closed immediately!
    const f1Vectors = [
      '<select><svg><![CDATA[><img src="https://evil.example/select-svg.png" onerror="alert(1)">]]></svg></select>',
      '<select><math><mtext><![CDATA[><img src="https://evil.example/select-math.png">]]></mtext></math></select>',
      '<!doctype html><html><body><select><svg><![CDATA[><meta http-equiv="refresh" content="0;url=https://evil.test">]]></svg></select></body></html>',
      '<svg><table><tr><td><img src="https://evil.example/svg-table.png"></td></tr></table></svg>',
      '<table><tr><td><svg><desc></td><![CDATA[><img src="https://evil.example/td-close-escape.png">]]></svg></tr></table>',
      '<svg><desc><select><option>x</option></select></desc></svg>',
      '<svg><desc><template><img src="https://evil.example/tpl.png"></template></desc></svg>',
      '<svg><desc><form action="#ok"><button>go</button></form></desc></svg>',
    ]
    for (const html of f1Vectors) {
      expect(() => prepareExplainWidgetMeta({ title: 'F1 Select/Table Scope', html }), html).toThrow()
    }

    // Legitimate <select> closed by </select> or <input> followed by <svg> still works cleanly.
    const validAfterSelect = prepareExplainWidgetMeta({
      title: 'Valid Select Then SVG',
      html: '<select><option>A</option></select><svg viewBox="0 0 10 10"><circle cx="5" cy="5" r="3"/></svg>',
    })
    expect(validAfterSelect.html).toContain('<circle cx="5" cy="5" r="3"/>')

    // F2: Non-LIFO closing tags inside integration points, unclosed integration HTML at EOF, and self-closing HTML RCDATA/RAWTEXT!
    const f2Vectors = [
      '<svg><desc><h1>x</h2></desc><![CDATA[><img src="https://evil.example/h1-h2.png">]]></svg>',
      '<svg><desc><span>x</desc><![CDATA[><img src="https://evil.example/span-desc.png">]]></svg>',
      '<svg><desc><div><table></div></desc></svg>',
      '<svg><desc><div><span>unclosed-at-eof',
      '<textarea/><img src="https://evil.example/rcdata-selfclose.png">',
      '<svg><title><textarea/></title><img src="https://evil.example/svg-title-rcdata.png"></svg>',
      '<title/><div>x</div>',
      '<noscript/><div>x</div>',
      '<style/><div>x</div>',
      '<script/><div>x</div>',
    ]
    for (const html of f2Vectors) {
      expect(() => prepareExplainWidgetMeta({ title: 'F2 LIFO & Self-Closing RCDATA', html }), html).toThrow()
    }

    // F3: WHATWG §13.2.5.72-80 attribute entity decoding (&quot1, &quot=, &apos ) + <link> & expanded URL_BEARING_ATTRS!
    const f3Vectors: ReadonlyArray<readonly [string, string]> = [
      ['<div style="--a:&quot1;background:url&#40;https://evil.example/quot1.png&#41;;--b:&quot1">x</div>', '离线沙箱'],
      ['<div style="--a:&quot=1;background:url&#40;https://evil.example/quoteq.png&#41;;--b:&quot=1">x</div>', '离线沙箱'],
      ['<div style="--a:&apos ;background:url&#40;https://evil.example/apos-space.png&#41;;--b:&apos ">x</div>', '离线沙箱'],
      ['<link rel="preload" as="image" imagesrcset="https://evil.example/preload.png 1x"><div>x</div>', '离线沙箱'],
      ['<link rel="dns-prefetch" href="#local"><div>x</div>', '离线沙箱'],
      ['<img src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7" imagesrcset="https://evil.example/2x.png 2x">', '离线沙箱'],
      ['<a href="#step" ping="#local https://evil.example/ping">Step</a>', '离线沙箱'],
      ['<img src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7" attributionsrc="https://evil.example/attr">', '离线沙箱'],
      ['<img src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7" longdesc="https://evil.example/long">', '离线沙箱'],
      ['<img src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7" lowsrc="https://evil.example/low.png">', '离线沙箱'],
      ['<img src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7" dynsrc="https://evil.example/dyn.avi">', '离线沙箱'],
    ]
    for (const [html, expected] of f3Vectors) {
      expect(() => prepareExplainWidgetMeta({ title: 'F3 Entity & Resource Attrs', html }), html).toThrow(expected)
    }
  })

  it('deduplicates 3-message same-turn batches without premature TTL demotion and re-probes prefetch across adapterGeneration bumps (F5)', async () => {
    // Part 1: 3-message same-turn batch (inbox/claimed(m1,m2,m3) + user/message(m1,m2,m3)) with prewarmTtlTurns=1
    //         must keep m1's prewarmed tool active on Turn 1 and advance userTurnCount only once for the batch!
    class DualInHistoryAdapter extends LlmAdapter {
      override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
        return Promise.resolve({
          provider,
          id: model,
          name: model,
          toolUpdate: 'in-history',
          systemPromptUpdate: 'in-history',
        })
      }

      override async *stream(_options: GenerateOptions): AsyncIterable<StreamChunk> {
        yield { type: 'finish', reason: { kind: 'stop' } }
      }
    }

    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
    ctx.llm.registerAdapter(['batch-ih'], new DualInHistoryAdapter())
    const loop = await mountAgentLoopTestHarness(ctx)
    await ctx.plugin(AvenloToolDeferralService, { prewarmTtlTurns: 1 })

    const agent = await loop.create(SessionId('three-msg-batch-root'), { provider: 'batch-ih', model: 'm1' })
    await new Promise(resolve => setTimeout(resolve, 15))
    const deferral = ctx.get('avenloToolDeferral')
    if (deferral === undefined) throw new Error('expected avenloToolDeferral')
    deferral.registerAgentTool(agent, defineTool({
      name: 'avenlo_graph_write',
      description: 'Write graph',
      parameters: {},
      output: okOutput,
      execute: () => Promise.resolve({ ok: true }),
    }))

    const m1 = createUserMessage({ content: [{ type: 'text', text: '帮我画个架构图' }], source: { kind: 'user' } })
    const m2 = createUserMessage({ content: [{ type: 'text', text: '补充一下颜色配置' }], source: { kind: 'user' } })
    const m3 = createUserMessage({ content: [{ type: 'text', text: '谢谢' }], source: { kind: 'user' } })

    for (const message of [m1, m2, m3]) {
      ctx.emit('agent/inbox/claimed', { agent, message, turn: 1 })
    }
    await ctx.systemPrompt.assemble({ scope: agent, agent })
    for (const message of [m1, m2, m3]) {
      agent.session.append('user/message', message, { surfaceOp: 'append' })
    }
    expect(ctx.tools.schemas(agent).map(s => s.name)).toContain('avenlo_graph_write')

    // Turn 2 idle message after the Turn-1 batch demotes cleanly once prewarmTtlTurns=1 elapses.
    const m4 = createUserMessage({ content: [{ type: 'text', text: '普通闲聊总结' }], source: { kind: 'user' } })
    ctx.emit('agent/inbox/claimed', { agent, message: m4, turn: 2 })
    agent.session.append('user/message', m4, { surfaceOp: 'append' })
    expect(ctx.tools.schemas(agent).map(s => s.name)).not.toContain('avenlo_graph_write')

    // Part 2: ModelUpdateCapabilityCache.prefetch re-probes when adapterGeneration bumps while awaiting inflight!
    const cache = new ModelUpdateCapabilityCache()
    let probeCalls = 0
    let releaseGen0: (() => void) | undefined
    const gen0Gate = new Promise<void>((resolve) => {
      releaseGen0 = resolve
    })
    class ReprobingAdapter extends LlmAdapter {
      override async resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
        probeCalls += 1
        if (probeCalls === 1) {
          await gen0Gate
          return { provider, id: model, name: model }
        }
        return {
          provider,
          id: model,
          name: model,
          toolUpdate: 'in-history',
          systemPromptUpdate: 'in-history',
        }
      }

      override async *stream(_options: GenerateOptions): AsyncIterable<StreamChunk> {
        yield { type: 'finish', reason: { kind: 'stop' } }
      }
    }

    const probeCtx = new Context()
    cleanups.push(() => probeCtx.fiber.dispose())
    await mountAgentLoopTestDependencies(probeCtx, { systemPrompt: { includeHarnessIdentity: false } })
    probeCtx.llm.registerAdapter(['reprobe'], new ReprobingAdapter())
    const probeLoop = await mountAgentLoopTestHarness(probeCtx)
    const probeAgent = await probeLoop.create(SessionId('prefetch-reprobe-root'), { provider: 'reprobe', model: 'm-dyn' })

    const firstPrefetch = cache.prefetch(probeCtx, probeAgent, () => false)
    await new Promise(resolve => setTimeout(resolve, 5))
    // Second caller joins inflight probe; adapterGeneration bumps before Gen-0 settles!
    const joinedPrefetch = cache.prefetch(probeCtx, probeAgent, () => false)
    cache.onAdaptersUpdated()
    releaseGen0?.()
    await Promise.all([firstPrefetch, joinedPrefetch])

    expect(probeCalls).toBe(2)
    expect(cache.getCapabilities(probeCtx, probeAgent)).toEqual({
      toolUpdate: 'in-history',
      systemPromptUpdate: 'in-history',
    })
  })
})
