/**
 * Opt Round 6 benchmark suite: Avenlo client bundle slimming (KaTeX dedup + React.lazy entry
 * reduction), `@xyflow/react` 120-node highlight fan-out, `PetOrganizerLedgerRow` 1,000-row
 * `Intl.DateTimeFormat` render latency, and `PersonalTodos` 400-row React 19 keystroke INP.
 *
 * @module scripts/bench-avenlo-opt-r6
 */

import { readdirSync, readFileSync, statSync } from 'node:fs'
import { createRequire, register, registerHooks } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { performance } from 'node:perf_hooks'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { gzipSync } from 'node:zlib'
import type { DOMWindow } from 'jsdom'
import type { MetricSummary } from './bench-avenlo-opt.ts'
import type { SummarizeMetricFn } from './bench-avenlo-opt-r4.ts'

const DSH_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')

let cssHookRegistered = false

const CSS_STUB_SOURCE = 'export default new Proxy({}, { get: (_target, prop) => String(prop) })\n'

function ensureCssStubHook(): void {
  if (cssHookRegistered) return
  cssHookRegistered = true
  registerHooks({
    load(url, context, nextLoad) {
      if (url.endsWith('.css') || url.includes('.css?')) {
        return { format: 'module', shortCircuit: true, source: CSS_STUB_SOURCE }
      }
      return nextLoad(url, context)
    },
  })
  const loaderSrc = [
    'export async function load(url, context, nextLoad) {',
    '  if (url.endsWith(".css") || url.includes(".css?")) {',
    `    return { format: "module", shortCircuit: true, source: ${JSON.stringify(CSS_STUB_SOURCE)} };`,
    '  }',
    '  return nextLoad(url, context);',
    '}',
  ].join('\n')
  register(`data:text/javascript,${encodeURIComponent(loaderSrc)}`)
}

function measureBundleMetrics(summarize: SummarizeMetricFn): MetricSummary[] {
  const kitLibDir = join(DSH_ROOT, 'packages', 'client', 'ui-avenlo-kit', 'lib')
  const kitFiles = readdirSync(kitLibDir)
  let katexBytes = 0
  const katexChunkNames: string[] = []
  const katexVersions = new Set<string>()
  for (const name of kitFiles) {
    if (name.startsWith('client.') && name.includes('katex') && name.endsWith('.js')) {
      const size = statSync(join(kitLibDir, name)).size
      katexBytes += size
      katexChunkNames.push(`${name}=${String(size)}B`)
    }
    if (name.startsWith('client.') && name.endsWith('.js.map')) {
      const raw = readFileSync(join(kitLibDir, name), 'utf8')
      for (const match of raw.matchAll(/katex@([0-9]+\.[0-9]+\.[0-9]+)/gu)) {
        const ver = match[1]
        if (ver !== undefined) katexVersions.add(ver)
      }
    }
  }

  const targetPkgs = [
    'ui-avenlo-graph',
    'ui-avenlo-memory',
    'ui-avenlo-knowledge',
    'ui-avenlo-kit',
  ] as const
  const allPkgs = [
    'ui-avenlo-brand',
    'ui-avenlo-explain',
    'ui-avenlo-graph',
    'ui-avenlo-kit',
    'ui-avenlo-knowledge',
    'ui-avenlo-memory',
    'ui-avenlo-observation',
    'ui-avenlo-pet',
    'ui-avenlo-support',
  ] as const

  let targetEntryBytes = 0
  let targetEntryGzipBytes = 0
  const breakdown: string[] = []
  for (const pkg of targetPkgs) {
    const filePath = join(DSH_ROOT, 'packages', 'client', pkg, 'lib', 'client.js')
    const buf = readFileSync(filePath)
    const gz = gzipSync(buf, { level: 6 }).byteLength
    targetEntryBytes += buf.byteLength
    targetEntryGzipBytes += gz
    breakdown.push(`${pkg}=${String(buf.byteLength)}B(gz:${String(gz)}B)`)
  }
  let allNineBytes = 0
  for (const pkg of allPkgs) {
    allNineBytes += statSync(join(DSH_ROOT, 'packages', 'client', pkg, 'lib', 'client.js')).size
  }

  return [
    summarize(
      'r6.bundle_kit_katex_chunks_bytes',
      'bytes',
      [katexBytes],
      `ui-avenlo-kit KaTeX chunks (${katexChunkNames.join(', ')}); distinct katex versions=${String(katexVersions.size)} [${[...katexVersions].sort().join(', ')}]`,
    ),
    summarize(
      'r6.bundle_avenlo_initial_entry_bytes',
      'bytes',
      [targetEntryBytes],
      `Initial lib/client.js sum across 4 split targets: ${breakdown.join(', ')}; all-9 ui-avenlo-* sum=${String(allNineBytes)}B`,
    ),
    summarize(
      'r6.bundle_avenlo_initial_entry_gzip_bytes',
      'bytes',
      [targetEntryGzipBytes],
      `gzip(level=6) sum of initial lib/client.js across 4 split targets: ${breakdown.join(', ')}`,
    ),
  ]
}

async function benchGraphHighlight120(summarize: SummarizeMetricFn): Promise<MetricSummary> {
  const storeUrl = pathToFileURL(
    join(DSH_ROOT, 'packages', 'client', 'ui-avenlo-graph', 'src', 'client', 'flow-highlight-store.ts'),
  ).href
  const helpersUrl = pathToFileURL(
    join(DSH_ROOT, 'packages', 'client', 'ui-avenlo-graph', 'src', 'client', 'graph-tab-helpers.ts'),
  ).href

  const storeMod = (await import(storeUrl)) as {
    readonly FlowHighlightStore: new () => {
      setHighlight: (next: unknown) => void
      subscribeEdge: (id: string, cb: () => void) => () => void
      subscribeNode?: (id: string, cb: () => void) => () => void
    }
  }
  const helpersMod = (await import(helpersUrl)) as {
    readonly computeFlowHighlight: (
      nodes: readonly unknown[],
      edges: readonly unknown[],
      hoveredNodeId: string | null,
      query: string,
    ) => unknown
    readonly computeViewNodes: (
      nodes: readonly unknown[],
      query: string,
      hitIds: ReadonlySet<string>,
      activeHitId: string | undefined,
      flowHighlight: unknown,
    ) => readonly unknown[]
  }

  const nodeCount = 120
  const nodes = Array.from({ length: nodeCount }, (_, i) => ({
    id: `n${String(i)}`,
    type: 'graph',
    position: { x: (i % 12) * 220, y: Math.floor(i / 12) * 140 },
    selected: false,
    data: { label: `Node ${String(i)}`, kind: 'concept' },
  }))
  const edges: Array<{ id: string; source: string; target: string; hidden: boolean }> = []
  for (let i = 0; i < nodeCount - 1; i += 1) {
    edges.push({ id: `e_chain_${String(i)}`, source: `n${String(i)}`, target: `n${String(i + 1)}`, hidden: false })
  }
  for (let i = 0; i < 61; i += 1) {
    const src = (i * 2) % (nodeCount - 3)
    const dst = src + 3
    edges.push({ id: `e_skip_${String(i)}`, source: `n${String(src)}`, target: `n${String(dst)}`, hidden: false })
  }

  const store = new storeMod.FlowHighlightStore()
  let notifications = 0
  const unsubs: Array<() => void> = []
  for (const edge of edges) {
    unsubs.push(store.subscribeEdge(edge.id, () => { notifications += 1 }))
  }
  const hasNodeSub = typeof store.subscribeNode === 'function'
  if (hasNodeSub && store.subscribeNode !== undefined) {
    for (const node of nodes) {
      unsubs.push(store.subscribeNode(node.id, () => { notifications += 1 }))
    }
  }
  const emptyHits = new Set<string>()
  const hoverTargets = Array.from({ length: 50 }, (_, i) => (i % 5 === 4 ? null : `n${String((i * 7) % nodeCount)}`))

  const run50 = (): number => {
    let cloned = 0
    for (const hoverId of hoverTargets) {
      const hl = helpersMod.computeFlowHighlight(nodes, edges, hoverId, '')
      const view = helpersMod.computeViewNodes(nodes, '', emptyHits, undefined, hl)
      if (view !== nodes) cloned += view.length
      store.setHighlight(hl)
    }
    return cloned
  }

  try {
    for (let w = 0; w < 3; w += 1) run50()
    notifications = 0
    let lastCloned = 0
    const samples: number[] = []
    for (let r = 0; r < 20; r += 1) {
      const t0 = performance.now()
      lastCloned = run50()
      samples.push(performance.now() - t0)
    }
    return summarize(
      'r6.graph_120node_highlight_50x_ms',
      'ms',
      samples,
      `120-node/180-edge DAG x 50 hover transitions (computeFlowHighlight + computeViewNodes + FlowHighlightStore; subscribeNode=${String(hasNodeSub)}, lastClonedNodes=${String(lastCloned)}, totalNotifications=${String(notifications)})`,
    )
  } finally {
    for (const unsub of unsubs) unsub()
  }
}

async function benchPetLedger1000(summarize: SummarizeMetricFn): Promise<MetricSummary> {
  ensureCssStubHook()
  const memReq = createRequire(join(DSH_ROOT, 'packages', 'client', 'ui-avenlo-memory', 'package.json'))
  const reactMod = memReq('react') as {
    readonly createElement: (type: unknown, props: Record<string, unknown>, ...children: unknown[]) => unknown
  }
  const reactDomServer = memReq('react-dom/server') as {
    readonly renderToStaticMarkup: (element: unknown) => string
  }
  const rowUrl = pathToFileURL(
    join(DSH_ROOT, 'packages', 'client', 'ui-avenlo-pet', 'src', 'client', 'PetOrganizerLedgerRow.tsx'),
  ).href
  const rowMod = (await import(rowUrl)) as {
    readonly PetOrganizerLedgerRow: unknown
  }

  const noop = (): void => {}
  const t = (key: string): string => key
  const categoryOptions = [
    { value: 'Documents', label: 'Documents' },
    { value: 'Images', label: 'Images' },
    { value: 'Archives', label: 'Archives' },
  ]
  const baseTs = Date.UTC(2026, 6, 15, 10, 30, 0)
  const entries = Array.from({ length: 1000 }, (_, i) => ({
    entryId: `entry_${String(i)}`,
    fileName: `report_${String(i)}.pdf`,
    sourcePath: `C:\\Users\\demo\\Desktop\\report_${String(i)}.pdf`,
    targetPath: `C:\\Users\\demo\\Desktop\\Documents\\report_${String(i)}.pdf`,
    category: 'Documents',
    status: i % 10 === 0 ? 'refiled' : 'moved',
    createdAt: baseTs - i * 60_000,
    updatedAt: baseTs - i * 30_000,
  }))

  const renderAll = (): number => {
    const children = entries.map(entry =>
      reactMod.createElement(rowMod.PetOrganizerLedgerRow, {
        key: entry.entryId,
        entry,
        ready: true,
        isRowBusy: false,
        isConfirmingUndo: false,
        isPickerOpen: false,
        refileCategory: 'Documents',
        categoriesLoading: false,
        categoryOptions,
        canReveal: true,
        canRefile: true,
        canUndo: true,
        t,
        onReveal: noop,
        onToggleRefile: noop,
        onStartUndoConfirm: noop,
        onConfirmUndo: noop,
        onCancelUndo: noop,
        onRefileCategoryChange: noop,
        onConfirmRefile: noop,
        onCancelRefile: noop,
      }),
    )
    const html = reactDomServer.renderToStaticMarkup(reactMod.createElement('ul', {}, ...children))
    return html.length
  }

  for (let w = 0; w < 2; w += 1) renderAll()
  let htmlBytes = 0
  const samples: number[] = []
  for (let r = 0; r < 10; r += 1) {
    const t0 = performance.now()
    htmlBytes = renderAll()
    samples.push(performance.now() - t0)
  }
  return summarize(
    'r6.pet_ledger_1000rows_render_ms',
    'ms',
    samples,
    `React 19 renderToStaticMarkup x 1,000 PetOrganizerLedgerRow items (htmlChars=${String(htmlBytes)})`,
  )
}

interface JsdomEnv {
  readonly window: DOMWindow
  readonly dispose: () => void
}

async function createBenchJsdomEnv(): Promise<JsdomEnv> {
  const { JSDOM } = await import('jsdom')
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: 'http://127.0.0.1/',
  })
  const domWindow = dom.window
  const prevGlobals = {
    window: Object.getOwnPropertyDescriptor(globalThis, 'window'),
    document: Object.getOwnPropertyDescriptor(globalThis, 'document'),
    HTMLElement: Object.getOwnPropertyDescriptor(globalThis, 'HTMLElement'),
    Node: Object.getOwnPropertyDescriptor(globalThis, 'Node'),
    Event: Object.getOwnPropertyDescriptor(globalThis, 'Event'),
  }
  Object.defineProperty(globalThis, 'window', { value: domWindow, configurable: true, writable: true })
  Object.defineProperty(globalThis, 'document', { value: domWindow.document, configurable: true, writable: true })
  Object.defineProperty(globalThis, 'HTMLElement', { value: domWindow.HTMLElement, configurable: true, writable: true })
  Object.defineProperty(globalThis, 'Node', { value: domWindow.Node, configurable: true, writable: true })
  Object.defineProperty(globalThis, 'Event', { value: domWindow.Event, configurable: true, writable: true })
  Object.defineProperty(domWindow.HTMLElement.prototype, 'offsetHeight', {
    configurable: true,
    get: () => 600,
  })
  Object.defineProperty(domWindow.HTMLElement.prototype, 'clientHeight', {
    configurable: true,
    get: () => 600,
  })
  domWindow.HTMLElement.prototype.scrollTo = () => {}

  const restore = (name: keyof typeof prevGlobals): void => {
    const desc = prevGlobals[name]
    if (desc !== undefined) {
      Object.defineProperty(globalThis, name, desc)
    } else {
      Reflect.deleteProperty(globalThis, name)
    }
  }
  return {
    window: domWindow,
    dispose: () => {
      domWindow.close()
      restore('window')
      restore('document')
      restore('HTMLElement')
      restore('Node')
      restore('Event')
    },
  }
}

function computeTodoDueAt(index: number, now: number): number | null {
  const bucket = index % 4
  if (bucket === 0) return now - (index + 1) * 3_600_000
  if (bucket === 1) return now + (index + 1) * 3_600_000
  return null
}

async function benchPersonalTodosKeystrokes(
  summarize: SummarizeMetricFn,
  domWindow: JsdomEnv['window'],
): Promise<MetricSummary> {
  const memReq = createRequire(join(DSH_ROOT, 'packages', 'client', 'ui-avenlo-memory', 'package.json'))
  const reactMod = memReq('react') as {
    readonly createElement: (type: unknown, props: Record<string, unknown>, ...children: unknown[]) => unknown
  }
  const reactDom = memReq('react-dom') as {
    readonly flushSync: (fn: () => void) => void
  }
  const reactDomClient = memReq('react-dom/client') as {
    readonly createRoot: (container: Element) => {
      render: (element: unknown) => void
      unmount: () => void
    }
  }
  const todosUrl = pathToFileURL(
    join(DSH_ROOT, 'packages', 'client', 'ui-avenlo-memory', 'src', 'client', 'PersonalTodos.tsx'),
  ).href
  const todosMod = (await import(todosUrl)) as {
    readonly PersonalTodos: unknown
  }

  const now = Date.now()
  const items = Array.from({ length: 400 }, (_, i) => ({
    id: `todo_${String(i)}`,
    text: `任务条目 ${String(i)} — 整理项目进度与复盘清单`,
    done: i >= 360,
    dueAt: computeTodoDueAt(i, now),
    createdAt: now - 86_400_000,
    updatedAt: now - i * 1_000,
  }))
  const actions = {
    available: () => true,
    list: () => Promise.resolve(items),
    add: () => Promise.resolve(items),
    update: () => Promise.resolve(items),
    toggle: () => Promise.resolve(items),
    remove: () => Promise.resolve(items),
  }
  const t = (key: string): string => (key === 'close' ? '关闭' : key)

  const container = domWindow.document.getElementById('root')
  if (container === null) {
    /* plain-error: benchmark fixture setup assertion */
    throw new Error('benchRound6: missing #root container')
  }
  const root = reactDomClient.createRoot(container)
  try {
    reactDom.flushSync(() => {
      root.render(reactMod.createElement(todosMod.PersonalTodos, { active: true, t, actions }))
    })
    await new Promise<void>(resolveTimer => setTimeout(resolveTimer, 20))

    const input = container.querySelector('input[required]')
    if (input === null || !(input instanceof domWindow.HTMLInputElement)) {
      /* plain-error: benchmark fixture setup assertion */
      throw new Error('benchRound6: missing PersonalTodos quickInput')
    }
    const valueDesc = Object.getOwnPropertyDescriptor(domWindow.HTMLInputElement.prototype, 'value')
    if (valueDesc?.set === undefined) {
      /* plain-error: benchmark fixture setup assertion */
      throw new Error('benchRound6: missing HTMLInputElement value setter')
    }
    const mountedRows = container.querySelectorAll('li').length
    const run30Keystrokes = (): void => {
      let draft = ''
      for (let k = 0; k < 30; k += 1) {
        draft = k % 15 === 0 ? 'a' : `${draft}${String.fromCharCode(97 + (k % 26))}`
        reactDom.flushSync(() => {
          Reflect.set(domWindow.HTMLInputElement.prototype, 'value', draft, input)
          input.dispatchEvent(new domWindow.Event('input', { bubbles: true }))
        })
      }
    }

    for (let w = 0; w < 2; w += 1) run30Keystrokes()
    const samples: number[] = []
    for (let r = 0; r < 10; r += 1) {
      const t0 = performance.now()
      run30Keystrokes()
      samples.push(performance.now() - t0)
    }
    return summarize(
      'r6.personal_todos_keystroke_30x_ms',
      'ms',
      samples,
      `React 19 JSDOM createRoot+flushSync 30 keystrokes in PersonalTodos (400 items, mounted <li>=${String(mountedRows)})`,
    )
  } finally {
    reactDom.flushSync(() => {
      root.unmount()
    })
    await new Promise<void>(resolveImmediate => setImmediate(resolveImmediate))
  }
}

/**
 * Execute all Opt Round 6 benchmarks (client bundle sizes, `@xyflow/react` highlight fan-out,
 * 1,000-row ledger render, and 400-row React 19 typing INP).
 * @param summarize - Statistical summary helper from `bench-avenlo-opt.ts`.
 * @returns Deterministic Round 6 metric summaries.
 */
export async function benchRound6(summarize: SummarizeMetricFn): Promise<MetricSummary[]> {
  ensureCssStubHook()
  const memReq = createRequire(join(DSH_ROOT, 'packages', 'client', 'ui-avenlo-memory', 'package.json'))
  const reactMod: unknown = memReq('react')
  const prevReact = Object.getOwnPropertyDescriptor(globalThis, 'React')
  Object.defineProperty(globalThis, 'React', { value: reactMod, configurable: true, writable: true })
  const jsdomEnv = await createBenchJsdomEnv()
  try {
    const metrics: MetricSummary[] = []
    metrics.push(...measureBundleMetrics(summarize))
    metrics.push(await benchGraphHighlight120(summarize))
    metrics.push(await benchPetLedger1000(summarize))
    metrics.push(await benchPersonalTodosKeystrokes(summarize, jsdomEnv.window))
    return metrics
  } finally {
    jsdomEnv.dispose()
    if (prevReact !== undefined) {
      Object.defineProperty(globalThis, 'React', prevReact)
    } else {
      Reflect.deleteProperty(globalThis, 'React')
    }
  }
}
