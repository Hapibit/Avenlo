// @vitest-environment jsdom
import { ReactFlowProvider } from '@xyflow/react'
import { act, useState, type ComponentProps } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { GraphCanvas } from '../src/client/GraphTab.tsx'
import { downloadGraphPng, downloadGraphSvg } from '../src/client/graph-export.ts'
import type { GraphFile } from '../src/client/graph.ts'
import { en, zh, type GraphKey } from '../src/client/locales.ts'
import { getGraphSessionStore, resetGraphSessionStores } from '../src/client/session-store.ts'

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined
}

type CanvasProps = ComponentProps<typeof GraphCanvas>
type SessionState = Parameters<Parameters<CanvasProps['useSessions']>[0]>[0]
type WorkspaceState = Parameters<Parameters<CanvasProps['useWorkspaces']>[0]>[0]

const emptySessionList: SessionState = {
  ids: [],
  byId: {},
  phase: 'ready',
  projectionsBySession: {},
}

const emptyWorkspaces: WorkspaceState = {
  items: [],
  archivedSessionIds: [],
  pinnedSessionIds: [],
  state: 'idle',
  phase: 'ready',
  error: null,
}

class TestDOMMatrixReadOnly {
  m22 = 1
}

const sampleGraph: GraphFile = {
  format: 'avenlo-graph',
  version: 1,
  name: 'Auth: Login/Flow <v1>',
  nodes: [
    {
      id: 'f-core',
      kind: 'frame',
      label: 'Core Layer',
      x: 0,
      y: 0,
      width: 440,
      height: 220,
      color: 'sky',
    },
    {
      id: 'n-login',
      parentId: 'f-core',
      label: 'Login [Web]',
      description: 'Validates credentials & issues session',
      x: 24,
      y: 64,
    },
    {
      id: 'n-token',
      label: 'Token Store',
      description: 'Persists refresh token',
      x: 520,
      y: 64,
    },
  ],
  edges: [
    { id: 'e-1', source: 'n-login', target: 'n-token', label: 'issues' },
  ],
}

async function readBlobText(blob: Blob): Promise<string> {
  if (typeof blob.text === 'function') return blob.text()
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => { resolve(typeof reader.result === 'string' ? reader.result : '') }
    reader.onerror = () => { reject(new Error('Failed to read exported blob')) }
    reader.readAsText(blob)
  })
}

describe('GraphCanvas offline Export menu UI', () => {
  let container: HTMLDivElement
  let root: Root | undefined

  beforeEach(() => {
    globalThis.IS_REACT_ACT_ENVIRONMENT = true
    if (typeof window.DOMMatrixReadOnly === 'undefined') {
      Object.defineProperty(window, 'DOMMatrixReadOnly', {
        configurable: true,
        writable: true,
        value: TestDOMMatrixReadOnly,
      })
    }
    resetGraphSessionStores()
    localStorage.clear()
    localStorage.setItem('avenlo.guide.seen', '1')
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
  })

  afterEach(() => {
    if (root !== undefined) {
      const current = root
      act(() => { current.unmount() })
      root = undefined
    }
    container.remove()
    resetGraphSessionStores()
    vi.restoreAllMocks()
    vi.useRealTimers()
  })

  function renderCanvas(
    sessionId: string,
    dict: Record<GraphKey, string> = zh,
    colorScheme: 'light' | 'dark' = 'light',
  ): void {
    act(() => {
      root?.render(
        <ReactFlowProvider>
          <GraphCanvas
            t={(key: GraphKey) => dict[key]}
            sessionId={sessionId}
            useSessions={select => select(emptySessionList)}
            useWorkspaces={select => select(emptyWorkspaces)}
            useTheme={select => select({ active: { colorScheme } })}
          />
        </ReactFlowProvider>,
      )
    })
  }

  it('disables the Export button when the graph has 0 nodes/frames and enables it once populated', () => {
    const sid = 'export-empty-check'
    const store = getGraphSessionStore(sid, zh.fileName)
    store.loadSynchronizedText(JSON.stringify({ format: 'avenlo-graph', version: 1, name: 'Empty', nodes: [], edges: [] }), 'empty.graph.json')

    renderCanvas(sid)

    const exportBtn = container.querySelector<HTMLButtonElement>(`button[aria-label="${zh.exportMenu}"]`)
    expect(exportBtn).not.toBeNull()
    expect(exportBtn?.disabled).toBe(true)

    act(() => { exportBtn?.click() })
    expect(document.body.querySelector(`[role="menu"][aria-label="${zh.exportMenu}"]`)).toBeNull()

    act(() => {
      store.loadSynchronizedText(JSON.stringify(sampleGraph), 'auth.graph.json')
    })

    const enabledBtn = container.querySelector<HTMLButtonElement>(`button[aria-label="${zh.exportMenu}"]`)
    expect(enabledBtn?.disabled).toBe(false)
  })

  it('copies Markdown outline and Mermaid flowchart with brief auto-clearing status feedback', async () => {
    vi.useFakeTimers()
    const writeText = vi.fn(async (_text: string) => {})
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    })

    const sid = 'export-copy-actions'
    const store = getGraphSessionStore(sid, zh.fileName)
    store.loadSynchronizedText(JSON.stringify(sampleGraph), 'auth.graph.json')
    renderCanvas(sid)

    // 1. Copy Markdown outline
    const exportBtn = container.querySelector<HTMLButtonElement>(`button[aria-label="${zh.exportMenu}"]`)
    expect(exportBtn).not.toBeNull()
    act(() => { exportBtn?.click() })

    const menu = document.body.querySelector(`[role="menu"][aria-label="${zh.exportMenu}"]`)
    expect(menu).not.toBeNull()
    const copyMdBtn = Array.from(menu?.querySelectorAll<HTMLButtonElement>('button[role="menuitem"]') ?? [])
      .find(button => button.textContent === zh.exportCopyMarkdown)
    expect(copyMdBtn).toBeDefined()

    await act(async () => { copyMdBtn?.click() })
    expect(writeText).toHaveBeenCalledTimes(1)
    const copiedMd = writeText.mock.calls[0]?.[0] ?? ''
    expect(copiedMd).toContain('# Auth: Login/Flow <v1>')
    expect(copiedMd).toContain('## Core Layer')
    expect(copiedMd).toContain('- Login [Web] --[issues]--> Token Store')
    expect(container.querySelector('[role="status"]')?.textContent).toBe(zh.exportedMarkdownCopied)

    // Brief status feedback auto-clears cleanly
    act(() => { vi.advanceTimersByTime(3100) })
    expect(container.querySelector('[role="status"]')).toBeNull()

    // 2. Copy Mermaid flowchart
    act(() => { exportBtn?.click() })
    const copyMermaidBtn = Array.from(document.body.querySelectorAll<HTMLButtonElement>('button[role="menuitem"]'))
      .find(button => button.textContent === zh.exportCopyMermaid)
    expect(copyMermaidBtn).toBeDefined()

    await act(async () => { copyMermaidBtn?.click() })
    expect(writeText).toHaveBeenCalledTimes(2)
    const copiedMermaid = writeText.mock.calls[1]?.[0] ?? ''
    expect(copiedMermaid.startsWith('flowchart TD\n')).toBe(true)
    expect(copiedMermaid).toContain('subgraph sg0["Core Layer"]')
    expect(copiedMermaid).toContain('n0 -->|issues| n1')
    expect(container.querySelector('[role="status"]')?.textContent).toBe(zh.exportedMermaidCopied)
  })

  it('downloads Markdown (.md) and standalone dark/light Vector SVG (.svg) with Windows-safe filenames', async () => {
    const blobs: Blob[] = []
    const downloads: string[] = []
    const createObjectURL = vi.fn((blob: Blob) => {
      blobs.push(blob)
      return `blob:mock-${String(blobs.length)}`
    })
    const revokeObjectURL = vi.fn()
    vi.stubGlobal('URL', Object.assign(URL, { createObjectURL, revokeObjectURL }))

    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      downloads.push(this.download)
    })

    const sid = 'export-download-actions'
    const store = getGraphSessionStore(sid, en.fileName)
    store.loadSynchronizedText(JSON.stringify(sampleGraph), 'auth.graph.json')
    renderCanvas(sid, en)

    const exportBtn = container.querySelector<HTMLButtonElement>(`button[aria-label="${en.exportMenu}"]`)
    expect(exportBtn).not.toBeNull()

    // 1. Download Markdown (.md)
    act(() => { exportBtn?.click() })
    const downloadMdBtn = Array.from(document.body.querySelectorAll<HTMLButtonElement>('button[role="menuitem"]'))
      .find(button => button.textContent === en.exportDownloadMarkdown)
    expect(downloadMdBtn).toBeDefined()
    await act(async () => { downloadMdBtn?.click() })

    expect(downloads[0]).toBe('Auth-Login-Flow-v1.md')
    expect(blobs[0]?.type).toBe('text/markdown;charset=utf-8')
    const mdText = await readBlobText(blobs[0]!)
    expect(mdText).toContain('# Auth: Login/Flow <v1>')
    expect(container.querySelector('[role="status"]')?.textContent).toBe(en.exportedMarkdown)

    // 2. Download Vector SVG (.svg) under dark theme and verify valid XML via DOMParser
    renderCanvas(sid, en, 'dark')
    act(() => { exportBtn?.click() })
    const downloadSvgBtn = Array.from(document.body.querySelectorAll<HTMLButtonElement>('button[role="menuitem"]'))
      .find(button => button.textContent === en.exportDownloadSvg)
    expect(downloadSvgBtn).toBeDefined()
    await act(async () => { downloadSvgBtn?.click() })

    expect(downloads[1]).toBe('Auth-Login-Flow-v1.svg')
    expect(blobs[1]?.type).toBe('image/svg+xml;charset=utf-8')
    const svgText = await readBlobText(blobs[1]!)
    expect(svgText).toContain('fill="#161618"')
    const parsed = new DOMParser().parseFromString(svgText, 'image/svg+xml')
    expect(parsed.querySelector('parsererror')).toBeNull()
    expect(parsed.documentElement.tagName.toLowerCase()).toBe('svg')
    expect(container.querySelector('[role="status"]')?.textContent).toBe(en.exportedSvg)
  })

  it('places PNG export inside the Export menu (not More) and shares the exact visibility-aware dark/light SVG output with SVG export', async () => {
    const blobs: Blob[] = []
    const downloads: string[] = []
    const createObjectURL = vi.fn((blob: Blob) => {
      blobs.push(blob)
      return `blob:unified-${String(blobs.length)}`
    })
    const revokeObjectURL = vi.fn()
    vi.stubGlobal('URL', Object.assign(URL, { createObjectURL, revokeObjectURL }))
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      downloads.push(this.download)
    })
    const drawImage = vi.fn()
    const scale = vi.fn()
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ scale, drawImage } as never)
    vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation((cb) => {
      cb(new Blob([new Uint8Array([137, 80, 78, 71])], { type: 'image/png' }))
    })
    class FakeImage {
      onload: (() => void) | null = null
      onerror: (() => void) | null = null
      set src(_value: string) {
        queueMicrotask(() => { this.onload?.() })
      }
    }
    vi.stubGlobal('Image', FakeImage)

    const collapsedGraph: GraphFile = {
      format: 'avenlo-graph',
      version: 1,
      name: 'Unified Export',
      nodes: [
        { id: 'f-collapsed', kind: 'frame', label: 'Hidden Group', x: 0, y: 0, width: 420, height: 220, collapsed: true },
        { id: 'n-secret', parentId: 'f-collapsed', label: 'CollapsedChildNode', x: 24, y: 64 },
        { id: 'n-visible', label: 'VisibleNode', x: 520, y: 64 },
      ],
      edges: [
        { id: 'e-hidden', source: 'n-secret', target: 'n-visible', label: 'HiddenEdgeLabel' },
      ],
    }

    const sid = 'export-unified-svg-png'
    const store = getGraphSessionStore(sid, zh.fileName)
    store.loadSynchronizedText(JSON.stringify(collapsedGraph), 'unified.graph.json')
    renderCanvas(sid, zh, 'dark')

    // More menu must NOT duplicate PNG export.
    const moreBtn = container.querySelector<HTMLButtonElement>(`button[aria-label="${zh.moreActions}"]`)
    expect(moreBtn).not.toBeNull()
    act(() => { moreBtn?.click() })
    const moreLabels = Array.from(document.body.querySelectorAll<HTMLButtonElement>('button[role="menuitem"]'))
      .map(btn => btn.textContent)
    expect(moreLabels).not.toContain(zh.exportPng)
    act(() => { moreBtn?.click() })

    // Export menu contains BOTH SVG and PNG entries.
    const exportBtn = container.querySelector<HTMLButtonElement>(`button[aria-label="${zh.exportMenu}"]`)
    expect(exportBtn).not.toBeNull()
    act(() => { exportBtn?.click() })
    const exportLabels = Array.from(document.body.querySelectorAll<HTMLButtonElement>('button[role="menuitem"]'))
      .map(btn => btn.textContent)
    expect(exportLabels).toContain(zh.exportDownloadSvg)
    expect(exportLabels).toContain(zh.exportPng)

    const svgBtn = Array.from(document.body.querySelectorAll<HTMLButtonElement>('button[role="menuitem"]'))
      .find(btn => btn.textContent === zh.exportDownloadSvg)
    await act(async () => { svgBtn?.click() })

    act(() => { exportBtn?.click() })
    const pngBtn = Array.from(document.body.querySelectorAll<HTMLButtonElement>('button[role="menuitem"]'))
      .find(btn => btn.textContent === zh.exportPng)
    await act(async () => { pngBtn?.click() })

    expect(downloads).toEqual(['Unified Export.svg', 'Unified Export.png'])
    expect(blobs[0]?.type).toBe('image/svg+xml;charset=utf-8')
    expect(blobs[1]?.type).toBe('image/svg+xml;charset=utf-8')
    expect(blobs[2]?.type).toBe('image/png')
    const downloadedSvg = await readBlobText(blobs[0]!)
    const pngSourceSvg = await readBlobText(blobs[1]!)
    expect(pngSourceSvg).toBe(downloadedSvg)
    expect(downloadedSvg).toContain('fill="#161618"')
    expect(downloadedSvg).toContain('VisibleNode')
    expect(downloadedSvg).not.toContain('CollapsedChildNode')
    expect(downloadedSvg).not.toContain('HiddenEdgeLabel')
    expect(container.querySelector('[role="status"]')?.textContent).toBe(zh.exportedPng)
    vi.unstubAllGlobals()
  })

  it('closes the Export menu on Escape, restores focus, and surfaces clipboard copy errors gracefully', async () => {
    const sid = 'export-escape-and-error'
    const store = getGraphSessionStore(sid, zh.fileName)
    store.loadSynchronizedText(JSON.stringify(sampleGraph), 'auth.graph.json')
    renderCanvas(sid)

    const exportBtn = container.querySelector<HTMLButtonElement>(`button[aria-label="${zh.exportMenu}"]`)
    expect(exportBtn).not.toBeNull()
    act(() => { exportBtn?.click() })
    expect(document.body.querySelector(`[role="menu"][aria-label="${zh.exportMenu}"]`)).not.toBeNull()

    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
    })
    expect(document.body.querySelector(`[role="menu"][aria-label="${zh.exportMenu}"]`)).toBeNull()
    expect(document.activeElement).toBe(exportBtn)

    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: vi.fn(async () => { throw new Error('Clipboard denied') }) },
    })
    act(() => { exportBtn?.click() })
    const copyMdBtn = Array.from(document.body.querySelectorAll<HTMLButtonElement>('button[role="menuitem"]'))
      .find(button => button.textContent === zh.exportCopyMarkdown)
    await act(async () => { copyMdBtn?.click() })
    expect(container.querySelector('[role="status"]')?.textContent).toBe(zh.exportCopyFailed)
  })

  it('handles missing or rejecting navigator.clipboard safely when copying node text from the node menu', async () => {
    const sid = 'node-copy-clipboard-guard'
    const store = getGraphSessionStore(sid, zh.fileName)
    store.loadSynchronizedText(JSON.stringify(sampleGraph), 'auth.graph.json')
    renderCanvas(sid)

    const nodeEl = container.querySelector<HTMLElement>('[data-id="f-core"]')
    expect(nodeEl).not.toBeNull()

    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: undefined })
    act(() => {
      nodeEl?.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 120, clientY: 140 }))
    })
    const copyBtnMissing = Array.from(document.body.querySelectorAll<HTMLButtonElement>('button'))
      .find(button => button.textContent?.includes(zh.copyText))
    expect(copyBtnMissing).toBeDefined()
    expect(() => { act(() => { copyBtnMissing?.click() }) }).not.toThrow()

    const writeText = vi.fn(() => Promise.reject(new Error('Clipboard denied')))
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } })
    act(() => {
      nodeEl?.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 120, clientY: 140 }))
    })
    const copyBtnReject = Array.from(document.body.querySelectorAll<HTMLButtonElement>('button'))
      .find(button => button.textContent?.includes(zh.copyText))
    expect(copyBtnReject).toBeDefined()
    await act(async () => {
      copyBtnReject?.click()
      await Promise.resolve()
    })
    expect(writeText).toHaveBeenCalledTimes(1)
  })

  it('downloads canvas SVG and 2x rasterized PNG with sanitized filenames and revokes object URLs', async () => {
    vi.useFakeTimers()
    const createdBlobs: Blob[] = []
    const downloads: string[] = []
    const createObjectURL = vi.fn((blob: Blob) => {
      createdBlobs.push(blob)
      return `blob:canvas-${String(createdBlobs.length)}`
    })
    const revokeObjectURL = vi.fn()
    vi.stubGlobal('URL', Object.assign(URL, { createObjectURL, revokeObjectURL }))
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      downloads.push(this.download)
    })

    const nodes = [
      { id: 'n1', type: 'graph' as const, position: { x: 0, y: 0 }, data: { label: 'Node A' } },
    ]
    downloadGraphSvg(nodes, [], { title: 'CON' })
    expect(downloads[0]).toBe('graph-CON.svg')
    expect(createdBlobs[0]?.type).toBe('image/svg+xml;charset=utf-8')

    const drawImage = vi.fn()
    const scale = vi.fn()
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ scale, drawImage } as never)
    vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation((cb) => {
      cb(new Blob([new Uint8Array([137, 80, 78, 71])], { type: 'image/png' }))
    })
    class FakeImage {
      onload: (() => void) | null = null
      onerror: (() => void) | null = null
      set src(_value: string) {
        queueMicrotask(() => { this.onload?.() })
      }
    }
    vi.stubGlobal('Image', FakeImage)

    await downloadGraphPng(nodes, [], { title: 'API: Flow*' })
    expect(downloads[1]).toBe('API-Flow.png')
    expect(createdBlobs[2]?.type).toBe('image/png')
    expect(scale).toHaveBeenCalledWith(2, 2)
    expect(drawImage).toHaveBeenCalledTimes(1)
    vi.advanceTimersByTime(1000)
    expect(revokeObjectURL).toHaveBeenCalled()
    vi.unstubAllGlobals()
  })

  it('switches cleanly between omitted and stateful useTheme hook props without violating React Rules of Hooks', () => {
    const sid = 'theme-hook-switch'
    const store = getGraphSessionStore(sid, zh.fileName)
    store.loadSynchronizedText(JSON.stringify(sampleGraph), 'theme-switch.graph.json')

    const useStatefulTheme: NonNullable<CanvasProps['useTheme']> = (select) => {
      const [scheme] = useState<'light' | 'dark'>('dark')
      return select({ active: { colorScheme: scheme } })
    }

    act(() => {
      root?.render(
        <ReactFlowProvider>
          <GraphCanvas
            t={(key: GraphKey) => zh[key]}
            sessionId={sid}
            useSessions={select => select(emptySessionList)}
            useWorkspaces={select => select(emptyWorkspaces)}
            getThemeColorScheme={() => 'light'}
          />
        </ReactFlowProvider>,
      )
    })

    act(() => {
      root?.render(
        <ReactFlowProvider>
          <GraphCanvas
            t={(key: GraphKey) => zh[key]}
            sessionId={sid}
            useSessions={select => select(emptySessionList)}
            useWorkspaces={select => select(emptyWorkspaces)}
            useTheme={useStatefulTheme}
          />
        </ReactFlowProvider>,
      )
    })

    act(() => {
      root?.render(
        <ReactFlowProvider>
          <GraphCanvas
            t={(key: GraphKey) => zh[key]}
            sessionId={sid}
            useSessions={select => select(emptySessionList)}
            useWorkspaces={select => select(emptyWorkspaces)}
            getThemeColorScheme={() => 'dark'}
          />
        </ReactFlowProvider>,
      )
    })

    expect(container.querySelector(`button[aria-label="${zh.exportMenu}"]`)).not.toBeNull()
  })
})
