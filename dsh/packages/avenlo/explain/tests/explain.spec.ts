import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { LlmAdapter, ToolCallId } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { renderPrompt } from '@deepseek-ai/dsh-system-prompt'
import * as explainPlugin from '../src/index.ts'
import type { ExplainWidgetMeta } from '../src/types.ts'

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
    const createRoot = (id: string): Promise<Agent> =>
      loop.create(SessionId(id), { provider: 'mock', model: 'mock' }, { cwd: workspaceDir })
    return { ctx, loop, pluginFiber, createRoot }
  }

  it('registers avenlo_explain_widget on root Agents only with planAccess: read, writes zero workspace files, and projects deterministic meta', async () => {
    const host = await createHost()
    const rootAgent = await host.createRoot('explain-root-1')
    const childHandle = await host.ctx.agents.create({
      sessionId: SessionId('explain-sub-1'),
      parentAgent: rootAgent,
      agentOptions: { provider: 'mock', model: 'mock' },
      meta: { cwd: workspaceDir, parentSession: rootAgent.session.id, origin: 'subagent' },
    })
    cleanups.push(() => childHandle.dispose())

    const rootTool = rootAgent.ctx.tools.get(explainPlugin.EXPLAIN_TOOL_NAME, rootAgent)
    expect(rootTool).toBeDefined()
    expect(rootTool?.planAccess).toBe('read')
    expect(rootTool?.description).toContain('自由交互探索实验台')
    expect(rootTool?.description).toContain('禁止强行插入测验')
    expect(rootTool?.description).toContain('--avenlo-explain-{fg,bg,surface,muted,border,primary,primary-fg}')
    expect(rootTool?.description).toContain('[data-ds-dark-theme]')
    expect(rootTool?.description).toContain('height: 100vh; overflow-y: auto')
    expect(rootTool?.description).toContain('请勿在 HTML 内重复手写通用反馈或追问按钮')
    expect(rootTool?.description).toContain('setState')
    expect(rootTool?.description).toContain('reportReaction')
    expect(childHandle.agent.ctx.tools.get(explainPlugin.EXPLAIN_TOOL_NAME, childHandle.agent)).toBeUndefined()
    const assembled = await host.ctx.systemPrompt.assemble({ scope: rootAgent, agent: rootAgent })
    const explainToolSchema = assembled.tools.find(item => item.name === explainPlugin.EXPLAIN_TOOL_NAME)
    expect(JSON.stringify(explainToolSchema)).toContain('960')
    expect(JSON.stringify(explainToolSchema)).toContain('480')
    const rootPrompt = renderPrompt(assembled)
    expect(rootPrompt).toContain('avenlo_explain_widget')
    expect(rootPrompt).toContain('CDN')
    expect(rootPrompt).toContain('自由交互探索实验台')
    expect(rootPrompt).toContain('禁止强行插入测验')
    expect(rootPrompt).toContain('已获准记忆')
    expect(rootPrompt).toContain('默认参数')
    expect(rootPrompt).toContain('严禁臆测背景')
    expect(rootPrompt).toContain('--avenlo-explain-{fg,bg,surface,muted,border,primary,primary-fg}')
    expect(rootPrompt).toContain('[data-ds-dark-theme]')
    expect(rootPrompt).toContain('禁写 height: 100vh; overflow-y: auto 内部滚动陷阱')
    expect(rootPrompt).toContain('禁止在微件底部重复手写通用反馈或追问按钮')
    expect(rootPrompt).toContain('setState')
    expect(rootPrompt).toContain('reportReaction')
    expect(rootPrompt).toContain('explored')
    expect(rootPrompt).toContain('aha')
    expect(rootPrompt).toContain('confused')
    expect(renderPrompt(await host.ctx.systemPrompt.assemble({ scope: childHandle.agent, agent: childHandle.agent })))
      .not.toContain('avenlo_explain_widget')

    const execResult = await host.ctx.tools.execute({
      name: explainPlugin.EXPLAIN_TOOL_NAME,
      callId: ToolCallId('call-explain-1'),
      arguments: {
        title: '  二分查找步进演示  ',
        summary: '拖动滑块观察 low / mid / high 指针收敛过程',
        html: '<!doctype html><html><head><meta http-equiv="Content-Security-Policy" content="default-src *"><style>.box{padding:8px}</style></head><body><div class="box">Interactive Binary Search</div></body></html>',
        preferredHeight: 340,
      },
      agent: rootAgent,
      signal: new AbortController().signal,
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

    const oversized = await host.ctx.tools.execute({
      name: explainPlugin.EXPLAIN_TOOL_NAME,
      callId: ToolCallId('call-oversized'),
      arguments: {
        title: 'Oversized Widget',
        html: `<div>${'x'.repeat(128 * 1024 + 32)}</div>`,
      },
      agent: rootAgent,
      signal: new AbortController().signal,
    })
    expect(oversized.isError).toBe(true)
    expect(JSON.stringify(oversized)).toContain('128 KiB')

    const externalScript = await host.ctx.tools.execute({
      name: explainPlugin.EXPLAIN_TOOL_NAME,
      callId: ToolCallId('call-external-script'),
      arguments: {
        title: 'External CDN Attempt',
        html: '<script src="https://cdn.jsdelivr.net/npm/chart.js"></script><canvas></canvas>',
      },
      agent: rootAgent,
      signal: new AbortController().signal,
    })
    expect(externalScript.isError).toBe(true)
    expect(JSON.stringify(externalScript)).toContain('离线沙箱')

    const nestedFrame = await host.ctx.tools.execute({
      name: explainPlugin.EXPLAIN_TOOL_NAME,
      callId: ToolCallId('call-nested-iframe'),
      arguments: {
        title: 'Nested Frame Attempt',
        html: '<div><iframe src="data:text/html,hi"></iframe></div>',
      },
      agent: rootAgent,
      signal: new AbortController().signal,
    })
    expect(nestedFrame.isError).toBe(true)
    expect(JSON.stringify(nestedFrame)).toContain('iframe')
  })

  it.each([
    '<style>.card { background-image: url("https://example.invalid/card.png") }</style><div class="card"></div>',
    '<div style="background-image: url(//example.invalid/card.png)">Card</div>',
    '<svg><image href="https://example.invalid/stage.svg" /></svg>',
  ])('requires self-contained styles and SVG images', (html) => {
    expect(() => explainPlugin.prepareExplainWidgetMeta({ title: 'Offline widget', html })).toThrow('离线沙箱')
  })

  it('blocks quote-attribute > bypasses in meta refresh, external script/link tags, and onload/onerror/javascript XSS vectors', () => {
    // 1. Attribute containing `>` before http-equiv="refresh" must be stripped completely (no trailing garbage or refresh survival).
    const refreshBypass = explainPlugin.prepareExplainWidgetMeta({
      title: 'Meta Refresh Bypass',
      html: '<meta content=">" http-equiv="refresh" data-tail="0;url=https://evil.test"><meta name="author" content="ok"><div>Safe Content</div>',
    })
    expect(refreshBypass.html).not.toContain('http-equiv')
    expect(refreshBypass.html).not.toContain('refresh')
    expect(refreshBypass.html).not.toContain('data-tail')
    expect(refreshBypass.html).toContain('<meta name="author" content="ok">')
    expect(refreshBypass.html).toContain('<div>Safe Content</div>')

    expect(() => explainPlugin.prepareExplainWidgetMeta({
      title: 'Single-quote Refresh Only',
      html: "<meta title='>' http-equiv='REFRESH' content='0;url=https://evil.test'>",
    })).toThrow('html 不能为空')

    // 2. Attribute containing `>` before external src/href on <script>, <link>, <img> must be rejected.
    expect(() => explainPlugin.prepareExplainWidgetMeta({
      title: 'Script Quote Bypass',
      html: '<script data-note=">" src="https://evil.example/payload.js"></script><div>hi</div>',
    })).toThrow('离线沙箱')

    expect(() => explainPlugin.prepareExplainWidgetMeta({
      title: 'Link Quote Bypass',
      html: "<link title='>' rel='stylesheet' href='//evil.example/style.css'><div>hi</div>",
    })).toThrow('离线沙箱')

    expect(() => explainPlugin.prepareExplainWidgetMeta({
      title: 'Entity Encoded Script Src',
      html: '<script src="&#104;ttps://evil.example/entity.js"></script><div>hi</div>',
    })).toThrow('离线沙箱')

    // 3. onload / onerror attributes (including after `>` inside quotes or inside <body>) and javascript: URIs are neutralized/rejected.
    const xssCleaned = explainPlugin.prepareExplainWidgetMeta({
      title: 'Event Handler XSS',
      html: '<body data-x=">" onload="alert(1)"><svg title=">" onload="alert(2)"><circle cx="5" cy="5" r="4" /></svg><img src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7" onerror="alert(3)"></body>',
    })
    expect(xssCleaned.html).not.toMatch(/\bonload\b/iu)
    expect(xssCleaned.html).not.toMatch(/\bonerror\b/iu)
    expect(xssCleaned.html).not.toContain('<body')
    expect(xssCleaned.html).toContain('<circle cx="5" cy="5" r="4" />')

    expect(() => explainPlugin.prepareExplainWidgetMeta({
      title: 'Javascript Href XSS',
      html: '<a data-x=">" href="&#106;avascript:alert(1)">click</a>',
    })).toThrow('javascript:')

    const slashCleaned = explainPlugin.prepareExplainWidgetMeta({
      title: 'Slash Separator Attribute XSS',
      html: '<svg/onload="alert(9)"><circle cx="5" cy="5" r="4" /></svg>',
    })
    expect(slashCleaned.html).not.toMatch(/\bonload\b/iu)
    expect(slashCleaned.html).toContain('<circle cx="5" cy="5" r="4" />')

    expect(() => explainPlugin.prepareExplainWidgetMeta({
      title: 'Slash Separator Javascript URI',
      html: '<a/href="javascript:alert(9)">click</a>',
    })).toThrow('javascript:')

    expect(explainPlugin.MAX_PREFERRED_HEIGHT).toBe(960)
    const tallTree = explainPlugin.prepareExplainWidgetMeta({
      title: 'Tall RBTree Widget',
      html: '<svg viewBox="0 0 600 840"></svg>',
      preferredHeight: 840,
    })
    expect(tallTree.preferredHeight).toBe(840)

    const clampedTall = explainPlugin.prepareExplainWidgetMeta({
      title: 'Clamped Tall Widget',
      html: '<svg viewBox="0 0 600 1400"></svg>',
      preferredHeight: 1400,
    })
    expect(clampedTall.preferredHeight).toBe(960)
  })
})
