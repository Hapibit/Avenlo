// @vitest-environment jsdom
import { Context, Service } from '@deepseek-ai/cordis'
import { LocaleRuntime } from '@deepseek-ai/dsh-client-locale/client'
import { SlotRegistry } from '@deepseek-ai/dsh-client-ui-renderer/client'
import type { PreparingToolCall, StartedToolCall, ToolResultNode } from '@deepseek-ai/dsh-client-ui-conversation/client'
import { SessionId } from '@deepseek-ai/dsh-session/types'
import type { RemoteResult, RemoteStreamHandle, TypertRemoteContribution } from '@deepseek-ai/dsh-typert-protocol'
import { act, useCallback, useState } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { executionGraphEn, executionGraphZh } from '../src/client/execution-graph-locales.ts'
import { ExecutionGraphTab } from '../src/client/ExecutionGraphTab.tsx'
import {
  GRAPH_TOOLVIEW_REGISTRATIONS,
  GraphPatchToolView,
  GraphReadMaterialToolView,
  GraphReadToolView,
  GraphWriteToolView,
  type GraphToolCallViewProps,
} from '../src/client/graph-toolviews.tsx'
import * as graphUi from '../src/client/index.ts'
import {
  formatGraphToolTemplate,
  graphToolviewEn,
  graphToolviewZh,
  type GraphToolviewKey,
} from '../src/client/locales/graph-toolviews.ts'
import {
  assistantMessage,
  createObservable,
  makeSessionProps,
  makeSessionSnapshot,
  makeTranslator,
  makeWindow,
  mockTabInfo,
  standardGlobalProps,
  stepStart,
  toolCallEvent,
  toolResultEvent,
  turnStart,
  userMessage,
} from './execution-graph-test-fixtures.client.ts'

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined
}

const SHA256_RE = /[0-9a-f]{64}/iu
const FAKE_HASH_A = 'a'.repeat(64)
const FAKE_HASH_B = 'b'.repeat(64)

function makeArgs(fields: Readonly<Record<string, unknown>>): PreparingToolCall['args'] {
  return {
    text(key: string) {
      const value = fields[key]
      return typeof value === 'string' ? value : undefined
    },
    value(key: string) {
      const value = fields[key]
      return typeof value === 'string' ? undefined : value
    },
  } as PreparingToolCall['args']
}

function makeToolTranslator(locale: 'zh' | 'en'): GraphToolCallViewProps['t'] {
  const dict = locale === 'zh' ? graphToolviewZh : graphToolviewEn
  return (key: GraphToolviewKey, params?: Readonly<Record<string, string | number>>): string => (
    formatGraphToolTemplate(dict[key], params)
  )
}

function useControlledDisclosure(initial = false) {
  const [expanded, setExpanded] = useState(initial)
  const toggle = useCallback(() => { setExpanded(prev => !prev) }, [])
  return { expanded, setExpanded, toggle }
}

function makePreparingBlock(name: string, fields: Readonly<Record<string, unknown>>): PreparingToolCall {
  return {
    phase: 'preparing',
    callId: `call-${name}-prep`,
    name,
    turn: 1,
    step: 1,
    time: 1000,
    subCalls: [],
    args: makeArgs(fields),
  }
}

function makeStartedBlock(name: string, fields: Readonly<Record<string, unknown>>): StartedToolCall {
  return {
    phase: 'start',
    callId: `call-${name}-start`,
    name,
    turn: 1,
    step: 1,
    time: 1000,
    subCalls: [],
    args: makeArgs(fields),
    argsRaw: JSON.stringify(fields),
  }
}

function makeResultBlock(
  name: string,
  fields: Readonly<Record<string, unknown>>,
  contentTexts: readonly string[],
  options: { readonly isError?: boolean; readonly error?: { name: string; code: string; reason?: string } } = {},
): ToolResultNode {
  return {
    kind: 'tool-result',
    seq: 5,
    time: 1500,
    callId: `call-${name}-res`,
    name,
    args: makeArgs(fields),
    call: { name, argsRaw: JSON.stringify(fields) },
    callTime: 1000,
    content: contentTexts.map(text => ({ type: 'text' as const, text })),
    isError: options.isError === true,
    ...(options.error === undefined ? {} : { error: options.error }),
    subCalls: [],
  }
}

function emptyStream(): RemoteStreamHandle<null, never> {
  return {
    send(_item: never): void {},
    end(): void {},
    dispose(): void {},
    async *[Symbol.asyncIterator]() {
      yield null
    },
  }
}

async function mountPluginWithToolviewSlot() {
  const ctx = new Context()
  class AvenloGraphNamespace extends Service {
    readonly update = vi.fn(async (): Promise<RemoteResult<void>> => ({ ok: true, value: undefined }))
    readonly clear = vi.fn(async (): Promise<RemoteResult<void>> => ({ ok: true, value: undefined }))
    readonly current = vi.fn(async (): Promise<RemoteResult<null>> => ({ ok: true, value: null }))
    readonly watch = vi.fn(() => emptyStream())
    readonly watchWrites = vi.fn(() => emptyStream())
    readonly readGraph = vi.fn()
    constructor(owner: Context) {
      super(owner, 'remote:avenloGraph')
    }
  }
  class Remote extends Service {
    constructor() {
      super(ctx, 'remote')
    }
    async $mount(_contribution: TypertRemoteContribution) {
      const nsFiber = ctx.plugin({
        name: 'remote:avenloGraph',
        apply(subCtx) {
          new AvenloGraphNamespace(subCtx)
        },
      })
      await nsFiber
      return async () => { await nsFiber.dispose() }
    }
  }
  new Remote()
  ctx.provide('locale', new LocaleRuntime(ctx))
  ctx.provide('sessions', {
    list: { getSnapshot: () => ({ byId: {} }), subscribe: () => () => {} },
    using: vi.fn(),
  } as never)
  ctx.provide('uiSession', {
    adapter: { current: { getSnapshot: () => ({ key: undefined, hooks: {}, keyedHooks: {}, props: {} }), subscribe: () => () => {} } },
  } as never)
  ctx.provide('sidebarRight', {
    openTab: vi.fn(),
    mounted: { getSnapshot: () => undefined, subscribe: () => () => {} },
  } as never)
  ctx.provide('sidebarRightTabs', { register: vi.fn(() => () => {}) } as never)

  await ctx.plugin(SlotRegistry)
  ctx.slots.register({
    name: 'root',
    children: {
      'sidebar.right.pane.tab': { kind: 'keyed', scope: 'session' },
      main: { kind: 'keyed', scope: 'root' },
      'sidebar.panellist': { kind: 'list', scope: 'root' },
      'conversation.session.header.utilities': { kind: 'list', scope: 'session' },
      'conversation.input.left': { kind: 'list', scope: 'session' },
      'conversation.composer.dock': { kind: 'list', scope: 'session' },
      'tool.call.toolview': { kind: 'keyed', scope: 'session' },
    },
  } as never, () => null)

  return ctx
}

describe('avenlo_graph_* tool.call.toolview cards and ExecutionGraphTab drawer polish', () => {
  let container: HTMLDivElement
  let root: Root

  beforeEach(() => {
    globalThis.IS_REACT_ACT_ENVIRONMENT = true
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
  })

  afterEach(() => {
    act(() => { root.unmount() })
    container.remove()
    vi.restoreAllMocks()
  })

  it('registers all four avenlo_graph_* wire names on tool.call.toolview and withdraws them on dispose', async () => {
    const ctx = await mountPluginWithToolviewSlot()
    try {
      const fiber = ctx.plugin(graphUi)
      await fiber
      await vi.waitFor(() => {
        expect(ctx.slots.entriesOfSlot('tool.call.toolview')).toHaveLength(4)
      })
      const entries = ctx.slots.entriesOfSlot('tool.call.toolview')
      const keys = entries.map(entry => entry.options.key).sort()
      expect(keys).toEqual([
        'avenlo_graph_patch',
        'avenlo_graph_read',
        'avenlo_graph_read_material',
        'avenlo_graph_write',
      ])
      for (const expected of GRAPH_TOOLVIEW_REGISTRATIONS) {
        const match = entries.find(entry => entry.options.key === expected.key)
        expect(match?.component).toBe(expected.component)
        expect(match?.locale).toBe(graphUi.NS)
      }

      await fiber.dispose()
      expect(ctx.slots.entriesOfSlot('tool.call.toolview')).toHaveLength(0)
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('avenlo_graph_read shows clean counts and strips 100KB raw .graph.json and 64-char hash', () => {
    const hugeNodes = Array.from({ length: 120 }, (_, i) => ({
      id: `n-${i}`,
      label: `Node ${i}`,
      description: 'X'.repeat(900),
      ...(i < 3 ? { kind: 'frame' } : {}),
    }))
    const hugeGraphJson = JSON.stringify({
      format: 'avenlo-graph',
      version: 1,
      name: 'Core Platform',
      graphType: 'architecture',
      nodes: hugeNodes,
      edges: [{ id: 'e-1', source: 'n-3', target: 'n-4' }, { id: 'e-2', source: 'n-4', target: 'n-5' }],
    })
    expect(hugeGraphJson.length).toBeGreaterThan(100_000)

    const openFile = vi.fn()
    const inspect = vi.fn()
    const Harness = () => (
      <GraphReadToolView
        phase="result"
        callId="c-read"
        toolName="avenlo_graph_read"
        cwd="/workspace"
        openFile={openFile}
        inspect={inspect}
        useDisclosure={() => useControlledDisclosure(true)}
        t={makeToolTranslator('zh')}
        block={makeResultBlock(
          'avenlo_graph_read',
          { path: '/workspace/.avenlo/graphs/platform.graph.json' },
          [hugeGraphJson, `hash: ${FAKE_HASH_A}`],
        )}
      />
    )

    act(() => { root.render(<Harness />) })
    const text = container.textContent ?? ''
    expect(text).toContain('读取图谱')
    expect(text).toContain('platform.graph.json')
    expect(text).toContain('120 节点 · 2 连线 · 3 区域')
    expect(text).toContain('Core Platform')
    expect(text).not.toMatch(SHA256_RE)
    expect(text).not.toContain('"format":"avenlo-graph"')
    expect(text.length).toBeLessThan(2000)

    const openBtn = container.querySelector('[data-graph-tool-open-file]') as HTMLButtonElement | null
    expect(openBtn).not.toBeNull()
    act(() => { openBtn?.click() })
    expect(openFile).toHaveBeenCalledExactlyOnceWith('/workspace/.avenlo/graphs/platform.graph.json')

    const inspectBtn = Array.from(container.querySelectorAll('button')).find(btn => btn.textContent?.includes('检查'))
    expect(inspectBtn).toBeDefined()
    act(() => { inspectBtn?.click() })
    expect(inspect).toHaveBeenCalledOnce()
  })

  it('avenlo_graph_write shows wrote counts and parent-link while stripping escaped graph JSON and hashes', () => {
    const rawGraphPayload = JSON.stringify({
      format: 'avenlo-graph',
      version: 1,
      name: 'Auth Subgraph',
      nodes: [
        { id: 'n1', label: 'OAuth', description: 'Y'.repeat(5000) },
        { id: 'n2', label: 'JWT' },
      ],
      edges: [{ id: 'e1', source: 'n1', target: 'n2' }],
    })
    const Harness = () => (
      <GraphWriteToolView
        phase="result"
        callId="c-write"
        toolName="avenlo_graph_write"
        useDisclosure={() => useControlledDisclosure(true)}
        t={makeToolTranslator('en')}
        block={makeResultBlock(
          'avenlo_graph_write',
          {
            path: '.avenlo/graphs/auth.graph.json',
            json: rawGraphPayload,
            expected_hash: FAKE_HASH_A,
            parent_path: '.avenlo/graphs/system.graph.json',
            parent_node_id: 'gateway-1',
          },
          [
            '已写入子图 2 个节点、1 条边到 .avenlo/graphs/auth.graph.json，并关联到父图 .avenlo/graphs/system.graph.json 的节点 "gateway-1"',
            `hash: ${FAKE_HASH_B}`,
          ],
        )}
      />
    )

    act(() => { root.render(<Harness />) })
    const text = container.textContent ?? ''
    expect(text).toContain('Write graph')
    expect(text).toContain('Wrote 2 nodes · 1 edges')
    expect(text).toContain('Linked subgraph')
    expect(text).toContain('.avenlo/graphs/system.graph.json → gateway-1')
    expect(text).not.toMatch(SHA256_RE)
    expect(text).not.toContain('YYYYYYYYYY')
    expect(text).not.toContain('expected_hash')
  })

  it('avenlo_graph_patch shows op breakdown and resulting totals while stripping raw ops[] JSON and hashes', () => {
    const ops = [
      { op: 'add_node', node: { id: 'n10', label: 'Cache', secretMarker: 'RAW_OP_PAYLOAD_LEAK' } },
      { op: 'add_node', node: { id: 'n11', label: 'Queue' } },
      { op: 'update_node', id: 'n1', patch: { label: 'Gateway v2' } },
      { op: 'add_edge', edge: { id: 'e9', source: 'n1', target: 'n10' } },
    ]
    const Harness = () => (
      <GraphPatchToolView
        phase="result"
        callId="c-patch"
        toolName="avenlo_graph_patch"
        useDisclosure={() => useControlledDisclosure(true)}
        t={makeToolTranslator('zh')}
        block={makeResultBlock(
          'avenlo_graph_patch',
          { path: '.avenlo/graphs/arch.graph.json', expected_hash: FAKE_HASH_A, ops },
          ['已应用 4 步补丁到 .avenlo/graphs/arch.graph.json，清理 1 条关联边（现含 12 节点、15 边）', `hash: ${FAKE_HASH_B}`],
        )}
      />
    )

    act(() => { root.render(<Harness />) })
    const text = container.textContent ?? ''
    expect(text).toContain('更新图谱')
    expect(text).toContain('+2 节点 · ~1 更新 · +1 连线')
    expect(text).toContain('共 12 节点 · 15 连线')
    expect(text).toContain('清理 1 条关联边')
    expect(text).not.toMatch(SHA256_RE)
    expect(text).not.toContain('RAW_OP_PAYLOAD_LEAK')
  })

  it('avenlo_graph_read_material shows node label and source/attachment excerpts while stripping raw pretty-printed JSON', () => {
    const materialPayload = JSON.stringify({
      graphPath: '.avenlo/graphs/research.graph.json',
      nodeId: 'node-attention',
      label: 'FlashAttention Kernel',
      kind: 'material',
      description: 'IO-aware exact attention tiling strategy.',
      attachment: {
        name: 'flash-notes.md',
        bytes: 4096,
        binary: false,
        content: 'Split Q/K/V into SRAM blocks to avoid HBM roundtrips.',
      },
      sources: [
        {
          kind: 'file',
          label: 'kernel.cu',
          path: 'src/kernel.cu',
          line: 42,
          content: 'template<int BLOCK_M> __global__ void flash_fwd() {}',
        },
        {
          kind: 'kb',
          label: 'Missing paper',
          path: 'papers/flash.pdf',
          missing: true,
        },
      ],
    }, null, 2)

    const Harness = () => (
      <GraphReadMaterialToolView
        phase="result"
        callId="c-mat"
        toolName="avenlo_graph_read_material"
        useDisclosure={() => useControlledDisclosure(true)}
        t={makeToolTranslator('en')}
        block={makeResultBlock(
          'avenlo_graph_read_material',
          { path: '.avenlo/graphs/research.graph.json', node_id: 'node-attention' },
          [materialPayload],
        )}
      />
    )

    act(() => { root.render(<Harness />) })
    const text = container.textContent ?? ''
    expect(text).toContain('Read node material')
    expect(text).toContain('FlashAttention Kernel')
    expect(text).toContain('2 sources')
    expect(text).toContain('Attachment: flash-notes.md')
    expect(text).toContain('kernel.cu')
    expect(text).toContain('src/kernel.cu:42')
    expect(text).toContain('Missing')
    expect(text).not.toContain('"graphPath":')
    expect(text).not.toContain('"nodeId":')
  })

  it('handles preparing, start, error (hash-stripped), and stopped states across ZH and EN locales', () => {
    const StatesHarness = () => (
      <div>
        <GraphReadToolView
          phase="preparing"
          callId="s1"
          toolName="avenlo_graph_read"
          useDisclosure={() => useControlledDisclosure(false)}
          t={makeToolTranslator('zh')}
          block={makePreparingBlock('avenlo_graph_read', { path: 'maps/demo.graph.json' })}
        />
        <GraphWriteToolView
          phase="start"
          callId="s2"
          toolName="avenlo_graph_write"
          useDisclosure={() => useControlledDisclosure(false)}
          t={makeToolTranslator('en')}
          block={makeStartedBlock('avenlo_graph_write', { path: 'maps/out.graph.json' })}
        />
        <GraphPatchToolView
          phase="result"
          callId="s3"
          toolName="avenlo_graph_patch"
          useDisclosure={() => useControlledDisclosure(true)}
          t={makeToolTranslator('zh')}
          block={makeResultBlock(
            'avenlo_graph_patch',
            { path: 'maps/conflict.graph.json', expected_hash: FAKE_HASH_A, ops: [] },
            [`expected_hash 校验失败：图文件自读取后已被修改（当前 hash ${FAKE_HASH_B}），请重试`],
            { isError: true },
          )}
        />
        <GraphReadMaterialToolView
          phase="result"
          callId="s4"
          toolName="avenlo_graph_read_material"
          useDisclosure={() => useControlledDisclosure(true)}
          t={makeToolTranslator('en')}
          block={makeResultBlock(
            'avenlo_graph_read_material',
            { path: 'maps/demo.graph.json', node_id: 'n-1' },
            [],
            { isError: true, error: { name: 'AbortError', code: 'interrupted' } },
          )}
        />
      </div>
    )

    act(() => { root.render(<StatesHarness />) })
    const cards = container.querySelectorAll('[data-avenlo-tool-card]')
    expect(cards).toHaveLength(4)
    expect(cards[0]?.getAttribute('data-status')).toBe('preparing')
    expect(cards[1]?.getAttribute('data-status')).toBe('running')
    expect(cards[2]?.getAttribute('data-status')).toBe('error')
    expect(cards[3]?.getAttribute('data-status')).toBe('stopped')

    const fullText = container.textContent ?? ''
    expect(fullText).toContain('准备中')
    expect(fullText).toContain('Running')
    expect(fullText).toContain('失败')
    expect(fullText).toContain('Stopped')
    expect(fullText).toContain('Operation interrupted')
    expect(fullText).not.toMatch(SHA256_RE)
  })

  it('ExecutionGraphTab detail drawer formats JSON, folds long payloads in <details>, and copies args/result/error', async () => {
    const writeText = vi.fn(async () => {})
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    })

    const sid = SessionId('exec-drawer-polish')
    const sessionObs = createObservable(makeSessionSnapshot(sid))
    const longJsonArgs = JSON.stringify({
      path: '.avenlo/graphs/huge.graph.json',
      ops: Array.from({ length: 5 }, (_, idx) => ({
        op: 'add_node',
        node: { id: `node-${idx}`, label: `Service Layer ${idx}`, description: 'Detailed description payload' },
      })),
    })
    const longResult = JSON.stringify({
      status: 'partial',
      items: Array.from({ length: 10 }, (_, idx) => ({ id: `item-${idx}`, summary: 'Long output row text' })),
    })
    const entries = [
      turnStart(1, 1000, 1),
      userMessage(2, 1005, 'Inspect tool payload'),
      stepStart(3, 1010, 1, 1),
      assistantMessage(4, 1020, 1, 1, {
        calls: [{ id: 'call-long', name: 'avenlo_graph_patch', args: longJsonArgs }],
      }),
      toolCallEvent(5, 1025, 1, 1, 'call-long', 'avenlo_graph_patch', longJsonArgs),
      toolResultEvent(6, 1180, 1, 1, 'call-long', longResult, { isError: true, reason: 'Conflict while patching graph' }),
    ]

    const renderTab = (locale: 'zh' | 'en') => {
      act(() => {
        root.render(
          <ExecutionGraphTab
            {...standardGlobalProps}
            {...makeSessionProps(sid, sessionObs)}
            useTabInfo={() => mockTabInfo}
            t={makeTranslator(locale === 'zh' ? executionGraphZh : executionGraphEn) as never}
            eventSource={createObservable(makeWindow(entries))}
            tokenUsageSource={createObservable(undefined)}
          />,
        )
      })
    }

    renderTab('en')
    const toolNodeBtn = container.querySelector('[data-execution-node-id="tool:call-long"] button') as HTMLButtonElement | null
    expect(toolNodeBtn).not.toBeNull()
    act(() => { toolNodeBtn?.click() })

    const drawer = container.querySelector('[data-execution-detail-drawer]')
    expect(drawer).not.toBeNull()

    // Long JSON args and result are folded behind native <details> with pretty-printed content inside.
    const argsFold = drawer?.querySelector('details[data-drawer-fold="args"]') as HTMLDetailsElement | null
    const resultFold = drawer?.querySelector('details[data-drawer-fold="result"]') as HTMLDetailsElement | null
    expect(argsFold).not.toBeNull()
    expect(resultFold).not.toBeNull()
    expect(argsFold?.open).toBe(false)
    expect(argsFold?.querySelector('pre')?.textContent).toContain('\n  "path": ".avenlo/graphs/huge.graph.json"')

    // Short error reason renders directly (not folded) and still has a copy button.
    expect(drawer?.querySelector('details[data-drawer-fold="error"]')).toBeNull()
    const argsCopyBtn = drawer?.querySelector('[data-drawer-copy="args"]') as HTMLButtonElement | null
    const errorCopyBtn = drawer?.querySelector('[data-drawer-copy="error"]') as HTMLButtonElement | null
    const resultCopyBtn = drawer?.querySelector('[data-drawer-copy="result"]') as HTMLButtonElement | null
    expect(argsCopyBtn).not.toBeNull()
    expect(errorCopyBtn).not.toBeNull()
    expect(resultCopyBtn).not.toBeNull()

    await act(async () => {
      errorCopyBtn?.click()
      await Promise.resolve()
    })
    expect(writeText).toHaveBeenCalledWith('Conflict while patching graph')
    expect(errorCopyBtn?.getAttribute('data-copied')).toBe('true')

    await act(async () => {
      argsCopyBtn?.click()
      await Promise.resolve()
    })
    expect(writeText).toHaveBeenCalledWith(expect.stringContaining('"path": ".avenlo/graphs/huge.graph.json"'))
  })
})
