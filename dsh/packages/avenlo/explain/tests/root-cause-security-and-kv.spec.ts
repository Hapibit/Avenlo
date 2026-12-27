import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Context, Service } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { LlmAdapter, ToolCallId } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, LlmResolvedModelInfo, StreamChunk } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { ToolExecutionPipeline } from '@deepseek-ai/dsh-tools/pipeline'
import * as explainPlugin from '../src/index.ts'
import {
  collectReadonlyTools,
  MAX_READONLY_PTC_CONCURRENCY,
  READONLY_PTC_TOOL_NAME,
} from '../src/readonly-ptc.ts'
import type { ReadonlyPtcRunRequest, ReadonlyPtcRunResult, ReadonlyPtcRunSpec } from '../src/readonly-ptc.ts'
import { prepareExplainWidgetMeta } from '../src/sanitize.ts'
import { ModelUpdateCapabilityCache } from '../src/tool-deferral-recovery.ts'
import { createPresetRootAgent, executeToolCall, markReadonlyTool } from './_helpers.ts'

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

describe('explain readonly-ptc throttling, HTML5 security bypasses, and capability cache hardening', () => {
  const cleanups: Array<() => Promise<void> | void> = []

  afterEach(async () => {
    for (const dispose of cleanups.splice(0).reverse()) {
      await dispose()
    }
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
    await mountAgentLoopTestHarness(ctx)
    const mutableCtx: { provide(name: string, value: unknown): void } = ctx
    mutableCtx.provide('sandbox', { enforcement: 'full' })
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

    ctx.tools.register(markReadonlyTool(defineTool({
      name: 'slow_ro_probe',
      description: 'Slow read-only probe',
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
    })))

    ctx.tools.register(markReadonlyTool(defineTool({
      name: 'mcp__demo__search_tools',
      description: 'State-mutating MCP search_tools',
      parameters: { query: { type: 'string' } },
      output: okOutput,
      execute: () => Promise.resolve({ ok: true }),
    })))
    ctx.tools.register(markReadonlyTool(defineTool({
      name: 'mcp__demo__get_file',
      description: 'Active MCP tool',
      parameters: {},
      output: okOutput,
      execute: () => Promise.resolve({ ok: true }),
    })))

    const rootHandle = await createPresetRootAgent(ctx, 'ro-ptc-throttle-root', {
      cwd: dir,
      agentPreset: 'chat',
    })
    cleanups.push(() => rootHandle.dispose())
    const root = rootHandle.agent
    expect(MAX_READONLY_PTC_CONCURRENCY).toBe(4)

    const pipeline = new ToolExecutionPipeline(ctx, { get: (name, scope) => ctx.tools.get(name, scope) })
    expect(pipeline.executionMode({
      callId: ToolCallId('ro-mode-check'),
      name: READONLY_PTC_TOOL_NAME,
      arguments: { code: 'return 1' },
      agent: root,
      signal: new AbortController().signal,
    })).not.toEqual({ kind: 'parallel' })

    const collected = collectReadonlyTools(root.ctx.tools, root).map(t => t.name)
    expect(collected).toContain('slow_ro_probe')
    expect(collected).not.toContain('mcp__demo__search_tools')
    expect(collected).not.toContain('mcp__demo__get_file')

    const res = await executeToolCall(ctx, {
      callId: 'ro-throttle-run',
      name: READONLY_PTC_TOOL_NAME,
      arguments: { code: 'return await Promise.all(...)' },
      agent: root,
    })
    expect(res.isError).toBe(false)
    expect(peakInFlight).toBe(4)
    expect(seenBindings).not.toContain('mcp__demo__search_tools')
    expect(seenBindings).not.toContain('mcp__demo__get_file')
  })

  it('closes MathML <annotation-xml> & <svg:title> desyncs, SVG <style><![CDATA[</style>]]> CSS bypass, and <head><title> mXSS', () => {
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

  it('closes F1 <select>/table scope desyncs, F2 integration LIFO/self-closing RCDATA, and F3 WHATWG §13.2.5.72-80 CSS/<link> bypasses', () => {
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

    const validAfterSelect = prepareExplainWidgetMeta({
      title: 'Valid Select Then SVG',
      html: '<select><option>A</option></select><svg viewBox="0 0 10 10"><circle cx="5" cy="5" r="3"/></svg>',
    })
    expect(validAfterSelect.html).toContain('<circle cx="5" cy="5" r="3"/>')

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

  it('re-probes ModelUpdateCapabilityCache.prefetch across adapterGeneration bumps (F5)', async () => {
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
