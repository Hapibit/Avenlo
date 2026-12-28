import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { LlmAdapter } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { renderPrompt } from '@deepseek-ai/dsh-system-prompt'
import * as explainPlugin from '../src/index.ts'
import { prepareExplainWidgetMeta } from '../src/sanitize.ts'
import { EXPLAIN_TOOL_NAME, MAX_PREFERRED_HEIGHT, type ExplainWidgetMeta } from '../src/types.ts'
import { createPresetRootAgent, executeToolCall } from './_helpers.ts'

function isExplainWidgetMeta(meta: unknown): meta is ExplainWidgetMeta {
  return (
    typeof meta === 'object'
    && meta !== null
    && 'kind' in meta
    && meta.kind === 'avenlo-explain'
    && 'title' in meta
    && typeof meta.title === 'string'
    && 'html' in meta
    && typeof meta.html === 'string'
    && 'sizeBytes' in meta
    && typeof meta.sizeBytes === 'number'
  )
}

class MockAdapter extends LlmAdapter {
  override async *stream(_options: GenerateOptions): AsyncIterable<StreamChunk> {
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: 'ok' } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

describe('@deepseek-ai/dsh-avenlo-explain', () => {
  let workspaceDir: string
  const cleanups: (() => Promise<void>)[] = []

  beforeEach(async () => {
    workspaceDir = await mkdtemp(join(tmpdir(), 'avenlo-explain-host-'))
  })

  afterEach(async () => {
    for (const dispose of cleanups.splice(0).reverse()) {
      await dispose()
    }
    await rm(workspaceDir, { recursive: true, force: true })
  })

  async function createHost() {
    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
    ctx.llm.registerAdapter(['mock'], new MockAdapter())
    const loop = await mountAgentLoopTestHarness(ctx)
    const pluginFiber = await ctx.plugin(explainPlugin)
    const createRoot = async (id: string, agentPreset: string | undefined = 'chat'): Promise<Agent> => {
      const handle = await createPresetRootAgent(ctx, id, {
        cwd: workspaceDir,
        ...(agentPreset === undefined ? {} : { agentPreset }),
      })
      cleanups.push(() => handle.dispose())
      return handle.agent
    }
    return { ctx, loop, pluginFiber, createRoot }
  }

  it('freezes static creation-time agentPreset: registers 0 explain tools on standard/minimal/omitted/subagent and registers synchronously on chat and super-agent', async () => {
    const host = await createHost()
    const standardHandle = await createPresetRootAgent(host.ctx, 'explain-standard-1', { cwd: workspaceDir, agentPreset: 'standard' })
    const minimalHandle = await createPresetRootAgent(host.ctx, 'explain-minimal-1', { cwd: workspaceDir, agentPreset: 'minimal' })
    const defaultHandle = await createPresetRootAgent(host.ctx, 'explain-default-1', { cwd: workspaceDir })
    const chatHandle = await createPresetRootAgent(host.ctx, 'explain-chat-1', { cwd: workspaceDir, agentPreset: 'chat' })
    const superHandle = await createPresetRootAgent(host.ctx, 'explain-super-1', { cwd: workspaceDir, agentPreset: 'super-agent' })
    const superSubHandle = await host.ctx.agents.create({
      sessionId: SessionId('explain-super-sub-1'),
      agentOptions: { provider: 'mock', model: 'mock' },
      meta: { cwd: workspaceDir, agentPreset: 'super-agent', parentSession: superHandle.agent.session.id, origin: 'subagent' },
    })
    cleanups.push(
      () => standardHandle.dispose(),
      () => minimalHandle.dispose(),
      () => defaultHandle.dispose(),
      () => chatHandle.dispose(),
      () => superHandle.dispose(),
      () => superSubHandle.dispose(),
    )

    expect(standardHandle.agent.ctx.tools.get(EXPLAIN_TOOL_NAME, standardHandle.agent)).toBeUndefined()
    expect(minimalHandle.agent.ctx.tools.get(EXPLAIN_TOOL_NAME, minimalHandle.agent)).toBeUndefined()
    expect(defaultHandle.agent.ctx.tools.get(EXPLAIN_TOOL_NAME, defaultHandle.agent)).toBeUndefined()
    expect(superSubHandle.agent.ctx.tools.get(EXPLAIN_TOOL_NAME, superSubHandle.agent)).toBeUndefined()
    expect(chatHandle.agent.ctx.tools.get(EXPLAIN_TOOL_NAME, chatHandle.agent)).toBeDefined()
    expect(superHandle.agent.ctx.tools.get(EXPLAIN_TOOL_NAME, superHandle.agent)).toBeDefined()
  })

  it('registers avenlo_explain_widget on chat root Agents only, writes zero workspace files, and projects deterministic meta', async () => {
    const host = await createHost()
    const rootAgent = await host.createRoot('explain-root-1')
    const childHandle = await host.ctx.agents.create({
      sessionId: SessionId('explain-sub-1'),
      agentOptions: { provider: 'mock', model: 'mock' },
      meta: { cwd: workspaceDir, agentPreset: 'chat', parentSession: rootAgent.session.id, origin: 'subagent' },
    })
    cleanups.push(() => childHandle.dispose())

    const rootTool = rootAgent.ctx.tools.get(EXPLAIN_TOOL_NAME, rootAgent)
    expect(rootTool).toBeDefined()
    expect(rootTool?.description).toContain('自由交互探索实验台')
    expect(rootTool?.description).toContain('默认参数')
    expect(rootTool?.description).toContain('禁止强行插入测验')
    expect(rootTool?.description).toContain('已获准记忆')
    expect(rootTool?.description).toContain('严禁臆测背景')
    expect(rootTool?.description).toContain('CDN')
    expect(rootTool?.description).toContain('--avenlo-explain-{fg,bg,surface,muted,border,primary,primary-fg}')
    expect(rootTool?.description).toContain('[data-ds-dark-theme]')
    expect(rootTool?.description).toContain('height: 100vh; overflow-y: auto')
    expect(rootTool?.description).toContain('禁止在微件 HTML 底部重复手写通用反馈或追问按钮')
    expect(rootTool?.description).toContain('setState')
    expect(rootTool?.description).toContain('reportReaction')
    expect(rootTool?.description).toContain('explored')
    expect(rootTool?.description).toContain('aha')
    expect(rootTool?.description).toContain('confused')
    expect(childHandle.agent.ctx.tools.get(EXPLAIN_TOOL_NAME, childHandle.agent)).toBeUndefined()
    const assembled = await host.ctx.systemPrompt.assemble({ scope: rootAgent, agent: rootAgent })
    const explainToolSchema = assembled.tools.find(item => item.name === EXPLAIN_TOOL_NAME)
    expect(explainToolSchema).toBeDefined()
    expect(JSON.stringify(explainToolSchema)).toContain('960')
    expect(JSON.stringify(explainToolSchema)).toContain('480')
    expect(assembled.sections.some(section => section.name === 'avenlo:inline-explanations')).toBe(false)
    expect(renderPrompt(assembled)).not.toContain('avenlo_explain_widget')
    expect(renderPrompt(await host.ctx.systemPrompt.assemble({ scope: childHandle.agent, agent: childHandle.agent })))
      .not.toContain('avenlo_explain_widget')

    const execResult = await executeToolCall(host.ctx, {
      name: EXPLAIN_TOOL_NAME,
      callId: 'call-explain-1',
      arguments: {
        title: '  二分查找步进演示  ',
        summary: '拖动滑块观察 low / mid / high 指针收敛过程',
        html: '<!doctype html><html><head><meta http-equiv="Content-Security-Policy" content="default-src *"><style>.box{padding:8px}</style></head><body><div class="box">Interactive Binary Search</div></body></html>',
        preferredHeight: 340,
      },
      agent: rootAgent,
    })

    expect(execResult.isError).toBe(false)
    if (execResult.isError) throw new Error('expected success')

    const meta = execResult.meta as ExplainWidgetMeta | undefined
    expect(meta).toBeDefined()
    expect(meta).toMatchObject({
      kind: 'avenlo-explain',
      title: '二分查找步进演示',
      summary: '拖动滑块观察 low / mid / high 指针收敛过程',
      preferredHeight: 340,
    })
    expect(meta?.html).toContain('<style>.box{padding:8px}</style>')
    expect(meta?.html).toContain('<div class="box">Interactive Binary Search</div>')
    expect(meta?.html).not.toContain('<!doctype')
    expect(meta?.html).not.toContain('Content-Security-Policy')

    // Zero files written to workspace directory
    const filesInWorkspace = await readdir(workspaceDir)
    expect(filesInWorkspace).toEqual([])
  })

  it('rejects payloads exceeding 128 KiB, external http(s) scripts/links, and nested iframes', async () => {
    const host = await createHost()
    const rootAgent = await host.createRoot('explain-root-limits')

    const oversized = await executeToolCall(host.ctx, {
      name: EXPLAIN_TOOL_NAME,
      callId: 'call-oversized',
      arguments: {
        title: 'Oversized Widget',
        html: `<div>${'x'.repeat(128 * 1024 + 32)}</div>`,
      },
      agent: rootAgent,
    })
    expect(oversized.isError).toBe(true)
    expect(JSON.stringify(oversized)).toContain('128 KiB')

    const externalScript = await executeToolCall(host.ctx, {
      name: EXPLAIN_TOOL_NAME,
      callId: 'call-external-script',
      arguments: {
        title: 'External CDN Attempt',
        html: '<script src="https://cdn.jsdelivr.net/npm/chart.js"></script><canvas></canvas>',
      },
      agent: rootAgent,
    })
    expect(externalScript.isError).toBe(true)
    expect(JSON.stringify(externalScript)).toContain('离线沙箱')

    const nestedFrame = await executeToolCall(host.ctx, {
      name: EXPLAIN_TOOL_NAME,
      callId: 'call-nested-iframe',
      arguments: {
        title: 'Nested Frame Attempt',
        html: '<div><iframe src="data:text/html,hi"></iframe></div>',
      },
      agent: rootAgent,
    })
    expect(nestedFrame.isError).toBe(true)
    expect(JSON.stringify(nestedFrame)).toContain('iframe')
  })

  it.each([
    '<style>.card { background-image: url("https://example.invalid/card.png") }</style><div class="card"></div>',
    '<div style="background-image: url(//example.invalid/card.png)">Card</div>',
    '<svg><image href="https://example.invalid/stage.svg" /></svg>',
  ])('requires self-contained styles and SVG images', (html) => {
    expect(() => prepareExplainWidgetMeta({ title: 'Offline widget', html })).toThrow('离线沙箱')
  })

  it('blocks quote-attribute > bypasses in meta refresh, external script/link tags, and onload/onerror/javascript XSS vectors', () => {
    // 1. Attribute containing `>` before http-equiv="refresh" must be stripped completely (no trailing garbage or refresh survival).
    const refreshBypass = prepareExplainWidgetMeta({
      title: 'Meta Refresh Bypass',
      html: '<meta content=">" http-equiv="refresh" data-tail="0;url=https://evil.test"><meta name="author" content="ok"><div>Safe Content</div>',
    })
    expect(refreshBypass.html).not.toContain('http-equiv')
    expect(refreshBypass.html).not.toContain('refresh')
    expect(refreshBypass.html).not.toContain('data-tail')
    expect(refreshBypass.html).toContain('<meta name="author" content="ok">')
    expect(refreshBypass.html).toContain('<div>Safe Content</div>')

    expect(() => prepareExplainWidgetMeta({
      title: 'Single-quote Refresh Only',
      html: "<meta title='>' http-equiv='REFRESH' content='0;url=https://evil.test'>",
    })).toThrow('html 不能为空')

    // 2. Attribute containing `>` before external src/href on <script>, <link>, <img> must be rejected.
    expect(() => prepareExplainWidgetMeta({
      title: 'Script Quote Bypass',
      html: '<script data-note=">" src="https://evil.example/payload.js"></script><div>hi</div>',
    })).toThrow('离线沙箱')

    expect(() => prepareExplainWidgetMeta({
      title: 'Link Quote Bypass',
      html: "<link title='>' rel='stylesheet' href='//evil.example/style.css'><div>hi</div>",
    })).toThrow('离线沙箱')

    expect(() => prepareExplainWidgetMeta({
      title: 'Entity Encoded Script Src',
      html: '<script src="&#104;ttps://evil.example/entity.js"></script><div>hi</div>',
    })).toThrow('离线沙箱')

    // 3. onload / onerror attributes (including after `>` inside quotes or inside <body>) and javascript: URIs are neutralized/rejected.
    const xssCleaned = prepareExplainWidgetMeta({
      title: 'Event Handler XSS',
      html: '<body data-x=">" onload="alert(1)"><svg title=">" onload="alert(2)"><circle cx="5" cy="5" r="4" /></svg><img src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7" onerror="alert(3)"></body>',
    })
    expect(xssCleaned.html).not.toMatch(/\bonload\b/iu)
    expect(xssCleaned.html).not.toMatch(/\bonerror\b/iu)
    expect(xssCleaned.html).not.toContain('<body')
    expect(xssCleaned.html).toContain('<circle cx="5" cy="5" r="4" />')

    expect(() => prepareExplainWidgetMeta({
      title: 'Javascript Href XSS',
      html: '<a data-x=">" href="&#106;avascript:alert(1)">click</a>',
    })).toThrow('javascript:')

    const slashCleaned = prepareExplainWidgetMeta({
      title: 'Slash Separator Attribute XSS',
      html: '<svg/onload="alert(9)"><circle cx="5" cy="5" r="4" /></svg>',
    })
    expect(slashCleaned.html).not.toMatch(/\bonload\b/iu)
    expect(slashCleaned.html).toContain('<circle cx="5" cy="5" r="4" />')

    expect(() => prepareExplainWidgetMeta({
      title: 'Slash Separator Javascript URI',
      html: '<a/href="javascript:alert(9)">click</a>',
    })).toThrow('javascript:')

    expect(MAX_PREFERRED_HEIGHT).toBe(960)
    const tallTree = prepareExplainWidgetMeta({
      title: 'Tall RBTree Widget',
      html: '<svg viewBox="0 0 600 840"></svg>',
      preferredHeight: 840,
    })
    expect(tallTree.preferredHeight).toBe(840)

    const clampedTall = prepareExplainWidgetMeta({
      title: 'Clamped Tall Widget',
      html: '<svg viewBox="0 0 600 1400"></svg>',
      preferredHeight: 1400,
    })
    expect(clampedTall.preferredHeight).toBe(960)
  })

  it('strips all on* event handlers including case variants while preserving safe attributes', () => {
    const cleaned = prepareExplainWidgetMeta({
      title: 'Inline Event Handler Strip',
      html: [
        '<div id="card" data-online="true" onclick="alert(1)" ONMOUSEOVER="alert(2)" onFocus="alert(3)" oNaNiMaTiOnStArT="alert(4)">',
        '<button/onClick="alert(5)" type="button">Step</button>',
        '<svg viewBox="0 0 10 10"><defs><marker id="arrow" orient="auto"><path d="M0,0 L10,5 L0,10 z"/></marker></defs><rect width="10" height="10" onpointerdown="alert(6)"/></svg>',
        '</div>',
      ].join(''),
    })

    expect(cleaned.html).not.toMatch(/(?:^|[\s/])on[a-z]+=/iu)
    expect(cleaned.html).toContain('id="card"')
    expect(cleaned.html).toContain('data-online="true"')
    expect(cleaned.html).toContain('orient="auto"')
    expect(cleaned.html).toContain('<button type="button">Step</button>')
    expect(cleaned.html).toContain('<rect width="10" height="10"/>')

    const attrBypassCleaned = prepareExplainWidgetMeta({
      title: 'Quoted Raw Tag Bypass Strip',
      html: '<div onclick="alert(1)" data-note="<script></script>">Safe</div>',
    })
    expect(attrBypassCleaned.html).not.toMatch(/(?:^|[\s/])on[a-z]+=/iu)
    expect(attrBypassCleaned.html).toContain('data-note="<script></script>"')

    const rawEndTagBypassCleaned = prepareExplainWidgetMeta({
      title: 'HTML5 Raw End Tag Bypass Strip',
      html: [
        '<script>const ok = 1;</script/x><div onclick="alert(1)">A</div>',
        '<style>.a{color:red}</style foo=bar><span onmouseover="alert(2)">B</span>',
        '<script>const b = 2;</script title=">"><button onfocus="alert(3)">C</button>',
      ].join(''),
    })
    expect(rawEndTagBypassCleaned.html).not.toMatch(/(?:^|[\s/])on[a-z]+=/iu)
    expect(rawEndTagBypassCleaned.html).toContain('const ok = 1;')
    expect(rawEndTagBypassCleaned.html).toContain('const b = 2;')
    expect(rawEndTagBypassCleaned.html).toContain('<div>A</div>')
    expect(rawEndTagBypassCleaned.html).toContain('<span>B</span>')
    expect(rawEndTagBypassCleaned.html).toContain('<button>C</button>')

    const unquotedQuoteEndTagCleaned = prepareExplainWidgetMeta({
      title: 'HTML5 Unquoted Quote End Tag Bypass Strip',
      html: [
        '<script>const u = 1;</script x=a"b><img src=data:image/png;base64,iVBOR onerror=alert(1)>',
        '<style>.u{color:blue}</style x=a"b><div onclick=alert(2)>D</div>',
        '<script>const q = 1;</script "><div onclick=alert(3)>E</div>',
        '<div x=a"b onclick=alert(4)>F</div>',
      ].join(''),
    })
    expect(unquotedQuoteEndTagCleaned.html).not.toMatch(/(?:^|[\s/])on[a-z]+=/iu)
    expect(unquotedQuoteEndTagCleaned.html).toContain('<div>D</div>')
    expect(unquotedQuoteEndTagCleaned.html).toContain('<div>E</div>')
    expect(unquotedQuoteEndTagCleaned.html).toContain('<div x=a"b>F</div>')
  })

  it.each([
    { label: 'external <a href>', html: '<a href="https://evil.example/phish">Go</a>', expected: '离线沙箱' },
    { label: 'protocol-relative <a href>', html: '<a href="//evil.example/phish">Go</a>', expected: '离线沙箱' },
    { label: 'external <a xlink:href>', html: '<svg><a xlink:href="https://evil.example/svg"><text y="12">Go</text></a></svg>', expected: '离线沙箱' },
    { label: 'external <area href>', html: '<map name="m"><area shape="rect" coords="0,0,10,10" href="https://evil.example/a"></map>', expected: '离线沙箱' },
    { label: 'external <form action>', html: '<form action="https://evil.example/collect"><button>Send</button></form>', expected: '离线沙箱' },
    { label: 'external <track src>', html: '<video><track src="https://evil.example/sub.vtt" kind="subtitles"></video>', expected: '离线沙箱' },
    { label: 'external <button formaction>', html: '<form><button formaction="https://evil.example/post">Submit</button></form>', expected: '离线沙箱' },
    { label: 'external <video poster>', html: '<video poster="//evil.example/poster.png"></video>', expected: '离线沙箱' },
    { label: 'external <div data>', html: '<div data="https://evil.example/payload">x</div>', expected: '离线沙箱' },
    { label: 'external <img srcset>', html: '<img srcset="data:image/gif;base64,R0lGODlh 1x, https://evil.example/2x.png 2x">', expected: '离线沙箱' },
    { label: 'javascript <a xlink:href>', html: '<svg><a xlink:href="javascript:alert(1)"><text y="12">Go</text></a></svg>', expected: 'javascript:' },
    { label: 'vbscript <button formaction>', html: '<form><button formaction="vbscript:msgbox(1)">Submit</button></form>', expected: 'javascript:' },
    { label: 'data:image/svg+xml on img src', html: '<img src="data:image/svg+xml,<svg onload=alert(1)></svg>">', expected: 'image/svg+xml' },
    { label: 'entity-encoded data:image/svg+xml', html: '<img src="data&#58;image/svg+xml;base64,PHN2Zz4=">', expected: 'image/svg+xml' },
    { label: 'data:image/svg+xml in srcset', html: '<img srcset="data:image/svg+xml;base64,PHN2Zz4= 1x">', expected: 'image/svg+xml' },
    { label: 'data:image/svg+xml in inline style', html: '<div style="background:url(data:image/svg+xml,<svg/>)">x</div>', expected: 'image/svg+xml' },
    { label: 'data:text/html on <a href>', html: '<a href="data:text/html,<script>alert(1)</script>">Click</a>', expected: 'text/html' },
    { label: 'data:application/xhtml+xml on <form action>', html: '<form action="data:application/xhtml+xml,<html/>"><button>Go</button></form>', expected: 'application/xhtml+xml' },
    { label: 'CSS hex-escaped url() in <style>', html: '<style>body{background:\\75rl(https://evil.example/x.png)}</style><div>x</div>', expected: '离线沙箱' },
    { label: 'CSS 6-digit hex-escaped url() and colon in <style>', html: '<style>body{background:\\000075rl(https\\3a//evil.example/x.png)}</style><div>x</div>', expected: '离线沙箱' },
    { label: 'CSS hex-escaped data:image/svg+xml in inline style', html: '<div style="background:u\\72l(\\64 ata:image/svg+xml;base64,PHN2Zz4=)">x</div>', expected: 'image/svg+xml' },
    { label: 'CSS 6-digit hex-escaped data:image/svg+xml in inline style', html: '<div style="background:u\\72l(\\000064ata:image/svg+xml;base64,PHN2Zz4=)">x</div>', expected: 'image/svg+xml' },
    { label: 'CSS hex-escaped @import in <style>', html: '<style>@\\69mport "https://evil.example/x.css";</style><div>x</div>', expected: '离线沙箱' },
    { label: 'CSS spaceless @import in <style>', html: '<style>@import"https://evil.example/x.css";</style><div>x</div>', expected: '离线沙箱' },
    { label: 'HTML5 raw </script/x> followed by external <a href>', html: '<script>const x = 1;</script/x><a href="https://evil.example/phish">Go</a>', expected: '离线沙箱' },
    { label: 'HTML5 raw </style foo=bar> followed by javascript: link', html: '<style>.x{}</style foo=bar><a href="javascript:alert(1)">Go</a>', expected: 'javascript:' },
    { label: 'HTML5 raw </head/x> followed by external <form action>', html: '<head><style>.x{}</style></head/x><body><form action="https://evil.example/post"><button>Go</button></form></body>', expected: '离线沙箱' },
    { label: 'external style after unquoted-quote </style x=a"b>', html: '<style>body{color:red}</style x=a"b><div style=background:url(https://evil.example/x.png)>x</div>', expected: '离线沙箱' },
    { label: 'external style/formaction after bare-quote </script ">', html: '<script>1</script "><div onclick=alert(1) style=background:url(https://evil.example/leak)><button formaction=https://evil.example/steal>Go</button>', expected: '离线沙箱' },
    { label: '<foreignObject> arbitrary HTML breakout', html: '<svg viewBox="0 0 100 100"><foreignObject width="100" height="100"><body><a href="https://evil.example">phish</a></body></foreignObject></svg>', expected: 'foreignObject' },
    { label: 'SMIL <animate> attribute injection', html: '<svg viewBox="0 0 100 100"><a><animate attributeName="href" to="javascript:alert(1)"/><text y="20">Click</text></a></svg>', expected: 'animate' },
    { label: 'SMIL <set> attribute mutation', html: '<svg viewBox="0 0 100 100"><set attributeName="onbegin" to="alert(1)"/></svg>', expected: 'set' },
    { label: 'SMIL <animateTransform>', html: '<svg viewBox="0 0 100 100"><rect width="10" height="10"><animateTransform attributeName="transform" type="rotate" from="0" to="360"/></rect></svg>', expected: 'animate' },
    { label: 'SMIL <animateMotion> with <mpath>', html: '<svg viewBox="0 0 100 100"><circle r="5"><animateMotion><mpath href="https://evil.example/path.svg#p"/></animateMotion></circle></svg>', expected: 'animate' },
    { label: 'namespace-prefixed <svg:animate>', html: '<svg viewBox="0 0 100 100"><svg:animate attributeName="fill" to="red"/></svg>', expected: 'animate' },
    { label: 'nested <marker> structure violation', html: '<svg viewBox="0 0 10 10"><defs><marker id="m1"><marker id="m2"></marker></marker></defs></svg>', expected: 'marker' },
    { label: '<marker> with dangerous href', html: '<svg viewBox="0 0 10 10"><defs><marker id="m1" href="https://evil.example/m.svg#x"><path d="M0,0"/></marker></defs></svg>', expected: 'marker' },
    { label: '<marker> with disallowed child tag <script>', html: '<svg viewBox="0 0 10 10"><defs><marker id="m1"><script>alert(1)</script></marker></defs></svg>', expected: 'marker' },
    { label: 'marker-end external url()', html: '<svg viewBox="0 0 10 10"><line x1="0" y1="0" x2="10" y2="10" marker-end="url(https://evil.example/marker.svg#arrow)"/></svg>', expected: '离线沙箱' },
    { label: 'marker-start javascript url()', html: '<svg viewBox="0 0 10 10"><path d="M0,0 L10,10" style="marker-start:url(javascript:alert(1))"/></svg>', expected: 'javascript:' },
    { label: '<use href> external SVG reference', html: '<svg viewBox="0 0 10 10"><use href="https://evil.example/sprite.svg#icon"/></svg>', expected: '离线沙箱' },
    { label: '<image xlink:href> svg data URI', html: '<svg viewBox="0 0 10 10"><image xlink:href="data:image/svg+xml,<svg/>" width="10" height="10"/></svg>', expected: 'image/svg+xml' },
    { label: '<linearGradient href> blob scheme', html: '<svg viewBox="0 0 10 10"><defs><linearGradient id="g" href="blob:https://evil.example/123"/></defs></svg>', expected: 'javascript:' },
  ])('blocks $label', ({ html, expected }) => {
    expect(() => prepareExplainWidgetMeta({ title: 'Blocked Vector', html })).toThrow(expected)
  })

  it('allows legitimate inline <marker id="arrow"> + marker-end="url(#arrow)" and benign raster <image>', () => {
    const cleaned = prepareExplainWidgetMeta({
      title: 'Safe Flowchart Markers',
      html: [
        '<svg viewBox="0 0 120 60">',
        '<defs><marker id="arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto"><path d="M0,0 L10,5 L0,10 z"/></marker></defs>',
        '<line x1="10" y1="30" x2="90" y2="30" stroke="#333" marker-end="url(#arrow)"/>',
        '<image href="data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=" x="0" y="0" width="10" height="10"/>',
        '</svg>',
      ].join(''),
    })
    expect(cleaned.html).toContain('<marker id="arrow"')
    expect(cleaned.html).toContain('marker-end="url(#arrow)"')
    expect(cleaned.html).toContain('data:image/png;base64,')
  })

  it('preserves safe #anchor links, benign data:image/* URIs, and legitimate offline interactive widget <script> contracts', async () => {
    const host = await createHost()
    const rootAgent = await host.createRoot('explain-root-interactive-script')

    const widgetHtml = [
      '<style>.panel { padding: 8px; color: var(--avenlo-explain-fg); }</style>',
      '<div class="panel">',
      '<a href="#step-detail">Jump to detail</a>',
      '<svg width="40" height="40"><defs><circle id="dot" cx="10" cy="10" r="6"/></defs><a xlink:href="#step-detail"><use href="#dot" xlink:href="#dot"/></a></svg>',
      '<img alt="pixel" src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7">',
      '<input id="n" type="range" min="1" max="10" value="4">',
      '<div id="step-detail"></div>',
      '</div>',
      '<script>',
      'const slider = document.getElementById("n");',
      'const out = document.getElementById("step-detail");',
      'function update(a, b) {',
      '  if (a < b && b > 0) {',
      '    out.textContent = "value=" + String(a);',
      '    window.avenloExplain?.setState({ step: a, summary: "n=" + String(a) });',
      '  }',
      '}',
      'slider?.addEventListener("input", () => update(Number(slider.value), 100));',
      'update(4, 100);',
      '</script>',
    ].join('\n')

    const execResult = await executeToolCall(host.ctx, {
      name: EXPLAIN_TOOL_NAME,
      callId: 'call-interactive-widget',
      arguments: {
        title: 'Interactive Sandbox Contract',
        html: widgetHtml,
      },
      agent: rootAgent,
    })

    expect(execResult.isError).toBe(false)
    if (execResult.isError) throw new Error('expected interactive widget to pass')
    if (!isExplainWidgetMeta(execResult.meta)) {
      throw new Error('expected ExplainWidgetMeta')
    }
    const meta = execResult.meta
    expect(meta.html).toContain('<a href="#step-detail">Jump to detail</a>')
    expect(meta.html).toContain('<a xlink:href="#step-detail">')
    expect(meta.html).toContain('<use href="#dot" xlink:href="#dot"/>')
    expect(meta.html).toContain('data:image/gif;base64,')
    expect(meta.html).toContain('<script>')
    expect(meta.html).toContain('window.avenloExplain?.setState')
    expect(meta.html).toContain('if (a < b && b > 0)')

    // Accepts decimal preferredHeight and snake_case preferred_height alias (rounded to integer) and warns about SVG sandbox bans.
    const toolSchema = rootAgent.ctx.tools.get(EXPLAIN_TOOL_NAME, rootAgent)?.parameters as {
      properties?: Record<string, { description?: string }>
    } | undefined
    expect(toolSchema?.properties?.html?.description).toContain('<foreignObject>')

    const decimalRes = await executeToolCall(host.ctx, {
      name: EXPLAIN_TOOL_NAME,
      callId: 'call-decimal-height',
      arguments: {
        title: 'Decimal Height',
        html: '<div>ok</div>',
        preferredHeight: 512.6,
      },
      agent: rootAgent,
    })
    expect(decimalRes.isError).toBe(false)
    if (!decimalRes.isError && isExplainWidgetMeta(decimalRes.meta)) {
      expect(decimalRes.meta.preferredHeight).toBe(513)
    }

    const snakeRes = await executeToolCall(host.ctx, {
      name: EXPLAIN_TOOL_NAME,
      callId: 'call-snake-height',
      arguments: {
        title: 'Snake Height',
        html: '<div>ok</div>',
        preferred_height: 620.4,
      },
      agent: rootAgent,
    })
    expect(snakeRes.isError).toBe(false)
    if (!snakeRes.isError && isExplainWidgetMeta(snakeRes.meta)) {
      expect(snakeRes.meta.preferredHeight).toBe(620)
    }

    // Rejects wrong-typed preferred_height, dual keys, and unknown top-level parameters instead of silently defaulting.
    const badHeightType = await executeToolCall(host.ctx, {
      name: EXPLAIN_TOOL_NAME,
      callId: 'call-bad-snake-height',
      arguments: { title: 'Bad Height', html: '<div>ok</div>', preferred_height: '600' },
      agent: rootAgent,
    })
    expect(badHeightType.isError).toBe(true)
    const dualHeight = await executeToolCall(host.ctx, {
      name: EXPLAIN_TOOL_NAME,
      callId: 'call-dual-height',
      arguments: { title: 'Dual Height', html: '<div>ok</div>', preferredHeight: 500, preferred_height: 600 },
      agent: rootAgent,
    })
    expect(dualHeight.isError).toBe(true)
  })

  it('blocks HTML5 comment closure desyncs, <table background>, and non-finite/non-positive maxWidgetBytes', () => {
    expect(() => prepareExplainWidgetMeta({
      title: 'Abrupt Comment External Img',
      html: '<!--><img src="https://example.invalid/x.png" onerror="probe()">-->',
    })).toThrow('离线沙箱')

    expect(() => prepareExplainWidgetMeta({
      title: 'Triple Dash Comment SMIL',
      html: '<!---><svg><animate attributeName="x" values="0;1"/></svg>-->',
    })).toThrow('animate')

    expect(() => prepareExplainWidgetMeta({
      title: 'Bang Close Comment JS Href',
      html: '<!-- ok --!><a href="javascript:probe()">click</a>-->',
    })).toThrow('javascript:')

    expect(() => prepareExplainWidgetMeta({
      title: 'Abrupt Comment foreignObject',
      html: '<!--><svg><foreignObject><div>hi</div></foreignObject></svg>-->',
    })).toThrow('foreignObject')

    expect(() => prepareExplainWidgetMeta({
      title: 'Doc Wrapper After Abrupt Comment',
      html: '<!--><!doctype html><html><body><table background="https://example.invalid/bg.png"><tr><td>x</td></tr></table></body></html>',
    })).toThrow('离线沙箱')

    expect(() => prepareExplainWidgetMeta({
      title: 'Table Background URL',
      html: '<table background="https://example.invalid/bg.png"><tr><td>x</td></tr></table>',
    })).toThrow('离线沙箱')

    for (const invalidLimit of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 0, -1]) {
      expect(() => prepareExplainWidgetMeta({
        title: 'Invalid Byte Cap',
        html: '<div>ok</div>',
      }, invalidLimit)).toThrow('maxWidgetBytes')
    }
  })

  it('sanitizes foreign-content <style> bodies, decodes <meta http-equiv> entities, and ignores commented <head> raw tags', () => {
    // 1. Foreign content (<svg>/<math>, respecting nested depth and self-closing />) fails closed on child open tags.
    expect(() => prepareExplainWidgetMeta({
      title: 'SVG Style Img Onerror',
      html: '<svg><style><img onerror="alert(1)" src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7"></style></svg>',
    })).toThrow('离线沙箱')

    expect(() => prepareExplainWidgetMeta({
      title: 'Math Style Img Onerror',
      html: '<math><style><img onerror="alert(2)"></style></math>',
    })).toThrow('离线沙箱')

    expect(() => prepareExplainWidgetMeta({
      title: 'Nested Self-Closing SVG Style',
      html: '<svg><svg/><style><img onerror="alert(3)"></style></svg>',
    })).toThrow('离线沙箱')

    const afterSelfClosingSvg = prepareExplainWidgetMeta({
      title: 'HTML Style After Self-Closing SVG',
      html: '<svg/><style>.ok{content:"<img onerror=alert(4)>"}</style><div>ok</div>',
    })
    expect(afterSelfClosingSvg.html).toContain('.ok{content:"<img onerror=alert(4)>"}')
    expect(afterSelfClosingSvg.html).toContain('<div>ok</div>')

    expect(() => prepareExplainWidgetMeta({
      title: 'SVG Style foreignObject',
      html: '<svg><style><foreignObject><div>x</div></foreignObject></style></svg>',
    })).toThrow('foreignObject')

    expect(() => prepareExplainWidgetMeta({
      title: 'SVG Style External Link',
      html: '<svg><style><link rel="stylesheet" href="https://evil.example/x.css"></style></svg>',
    })).toThrow('离线沙箱')

    expect(() => prepareExplainWidgetMeta({
      title: 'SVG Style External CSS URL',
      html: '<svg><style>rect{fill:url(https://evil.example/x.png)}</style></svg>',
    })).toThrow('离线沙箱')

    const svgStyleMeta = prepareExplainWidgetMeta({
      title: 'SVG Style Meta Refresh',
      html: '<svg><style><meta http-equiv="refresh" content="0;url=https://evil.example"></style></svg>',
    })
    expect(svgStyleMeta.html).not.toContain('http-equiv')
    expect(svgStyleMeta.html).not.toContain('refresh')

    // 2. Entity-encoded <meta http-equiv> values must be decoded before checking refresh / CSP.
    for (const encoded of ['&#x72;efresh', '&#114;efresh', 'content-security-&#x70;olicy']) {
      const cleaned = prepareExplainWidgetMeta({
        title: `Entity Meta ${encoded}`,
        html: `<meta http-equiv="${encoded}" content="0;url=https://evil.example"><div>safe</div>`,
      })
      expect(cleaned.html, encoded).not.toContain('http-equiv')
      expect(cleaned.html, encoded).toContain('<div>safe</div>')
    }

    // 3. Commented-out <style>/<script> in <head> must not be hoisted into preservedHeadTags.
    const commentedHead = prepareExplainWidgetMeta({
      title: 'Commented Head Raw Tags',
      html: '<!doctype html><html><head><!--<style>.ghost{color:red}</style><script>window.ghost=1</script>--><style>.real{color:green}</style><!--<script>window.ghost2=1</script>--></head><body><div class="real">ok</div></body></html>',
    })
    expect(commentedHead.html).toContain('<style>.real{color:green}</style>')
    expect(commentedHead.html).not.toContain('.ghost')
    expect(commentedHead.html).not.toContain('window.ghost')
    expect(commentedHead.html).not.toContain('window.ghost2')

    const unclosedHeadComment = prepareExplainWidgetMeta({
      title: 'Unclosed Head Comment',
      html: '<html><head><!-- unclosed <style>.never{}</style></head><body><div>ok</div></body></html>',
    })
    expect(unclosedHeadComment.html).not.toContain('.never')

    const abruptHeadComment = prepareExplainWidgetMeta({
      title: 'Abrupt Head Comment',
      html: '<html><head><!--><style>.after-abrupt{color:blue}</style>--></head><body><div>ok</div></body></html>',
    })
    expect(abruptHeadComment.html).toContain('.after-abrupt')

    // 4. @import url(...) must never swallow url(...) payloads or bypass external/script CSS checks.
    expect(() => prepareExplainWidgetMeta({
      title: 'CSS Import URL External',
      html: '<style>@import url("https://evil.example/a.css");</style><div>ok</div>',
    })).toThrow('离线沙箱')
    expect(() => prepareExplainWidgetMeta({
      title: 'CSS Import URL Script',
      html: '<style>@import url(javascript:alert(1));</style><div>ok</div>',
    })).toThrow('javascript:')
    expect(() => prepareExplainWidgetMeta({
      title: 'CSS Image-Set External',
      html: '<style>.hero{background-image:image-set("https://evil.example/a.png" 1x)}</style><div>ok</div>',
    })).toThrow('离线沙箱')
    expect(() => prepareExplainWidgetMeta({
      title: 'CSS Comment-Adjacent Import URL',
      html: '<style>@import/*c*/url("https://evil.example/a.css");</style><div>ok</div>',
    })).toThrow('离线沙箱')
    expect(() => prepareExplainWidgetMeta({
      title: 'CSS Image-Set Nested Parens & Escaped Quote',
      html: '<style>div{background:image-set(linear-gradient(red,blue) 1x,"a\\"b" 1x,"https://evil.example/a.png" 2x)}</style>',
    })).toThrow('离线沙箱')
    expect(() => prepareExplainWidgetMeta({
      title: 'CSS Fake Comment Inside String Literal',
      html: '<style>div{content:"/*";background:url("https://evil.example/a.png");content:"*/"}</style><div>ok</div>',
    })).toThrow('离线沙箱')
    expect(() => prepareExplainWidgetMeta({
      title: 'CSS Bad-String Newline Recovery & Unclosed URL',
      html: '<style>div{content:"unclosed\n;background:url("https://evil.example/a.png</style><div>ok</div>',
    })).toThrow('离线沙箱')
    expect(() => prepareExplainWidgetMeta({
      title: 'CSS Import Layer External String',
      html: '<style>@import layer(base) "https://evil.example/a.css";</style><div>ok</div>',
    })).toThrow('离线沙箱')
  })
})
