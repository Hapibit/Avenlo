// @vitest-environment jsdom
import { act, createRef } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { GraphInspector } from '../src/client/GraphInspector.tsx'
import type { AnyGraphNode, GraphSourceRef } from '../src/client/graph.ts'
import { en, zh, type GraphKey } from '../src/client/locales.ts'

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined
}

const tZh = (key: GraphKey): string => zh[key]

describe('GraphInspector interactive kb & file source cards', () => {
  let container: HTMLDivElement
  let root: Root | undefined
  let originalClipboard: PropertyDescriptor | undefined

  beforeEach(() => {
    globalThis.IS_REACT_ACT_ENVIRONMENT = true
    container = document.createElement('div')
    document.body.appendChild(container)
    originalClipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard')
  })

  afterEach(() => {
    vi.restoreAllMocks()
    if (root !== undefined) {
      act(() => { root?.unmount() })
      root = undefined
    }
    container.remove()
    if (originalClipboard !== undefined) {
      Object.defineProperty(navigator, 'clipboard', originalClipboard)
    } else {
      Reflect.deleteProperty(navigator, 'clipboard')
    }
  })

  it('keeps symmetric zh/en source card locale keys and turns kb/file citations into interactive drawers with copy, KB open, and ask actions', async () => {
    expect(Object.keys(en).sort()).toEqual(Object.keys(zh).sort())

    const writeText = vi.fn(async (_text: string) => {})
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } })

    const onAskAboutSource = vi.fn()
    const kbOpenEvents: Array<Record<string, unknown>> = []
    let kbOpenCancelable = false
    const onKbOpen = (ev: Event): void => {
      kbOpenCancelable = ev.cancelable
      kbOpenEvents.push((ev as CustomEvent<Record<string, unknown>>).detail)
    }
    window.addEventListener('avenlo:open-knowledge-entry', onKbOpen)

    const kbSource: GraphSourceRef = { kind: 'kb', label: 'TCP 教材', path: 'docs/tcp.pdf', page: 12 }
    const fileSource: GraphSourceRef = { kind: 'file', label: '路由实现', path: 'src/router.ts', line: 88 }
    const selectedNode: AnyGraphNode = {
      id: 'node-1',
      type: 'graph',
      position: { x: 0, y: 0 },
      data: {
        label: '滑动窗口',
        sources: [kbSource, fileSource],
      },
    }

    try {
      root = createRoot(container)
      await act(async () => {
        root!.render(
          <GraphInspector
            t={tZh}
            fieldIdPrefix="test"
            selected={selectedNode}
            collapsed={false}
            labelInputRef={createRef<HTMLInputElement>()}
            sessionId="sess-graph-src"
            onToggleCollapsed={() => {}}
            onResetEditHistory={() => {}}
            onBeginEdit={() => {}}
            onUpdateSelected={() => {}}
            onOpenLinkedGraph={() => {}}
            onExpandSubgraphWithAi={() => {}}
            onCreateChildGraph={() => {}}
            onExplainInteractive={() => {}}
            onAskAboutSource={onAskAboutSource}
          />,
        )
      })

      // Dead <code> tags replaced by interactive trigger buttons for kb and file sources
      const triggers = Array.from(container.querySelectorAll<HTMLButtonElement>('[data-avenlo-graph-source-trigger]'))
      expect(triggers).toHaveLength(2)
      expect(container.querySelector('[data-avenlo-graph-source-detail]')).toBeNull()

      // Expand kb source card -> shows summary, copy, open KB, and ask AI buttons
      await act(async () => { triggers[0]!.click() })
      const kbDetail = container.querySelector('[data-avenlo-graph-source-detail]')
      expect(kbDetail).not.toBeNull()
      expect(kbDetail?.textContent).toContain('docs/tcp.pdf p.12')

      const copyBtn = kbDetail!.querySelector<HTMLButtonElement>('[data-avenlo-graph-source-copy]')!
      await act(async () => {
        copyBtn.click()
        await Promise.resolve()
      })
      expect(writeText).toHaveBeenCalledWith('TCP 教材 (docs/tcp.pdf p.12)')
      expect(copyBtn.textContent).toBe(zh.sourceCopied)

      const openKbBtn = kbDetail!.querySelector<HTMLButtonElement>('[data-avenlo-graph-source-open-kb]')!
      await act(async () => { openKbBtn.click() })
      expect(kbOpenCancelable).toBe(true)
      expect(kbOpenEvents).toEqual([{
        sessionId: 'sess-graph-src',
        open: true,
        query: 'docs/tcp.pdf',
        path: 'docs/tcp.pdf',
        title: 'TCP 教材',
        page: 12,
      }])

      const askBtn = kbDetail!.querySelector<HTMLButtonElement>('[data-avenlo-graph-source-ask]')!
      await act(async () => { askBtn.click() })
      expect(onAskAboutSource).toHaveBeenCalledWith('node-1', kbSource)

      // Expand file source card -> shows copy & ask (no open-kb button)
      await act(async () => { triggers[1]!.click() })
      const fileDetail = container.querySelector('[data-avenlo-graph-source-detail]')
      expect(fileDetail?.textContent).toContain('src/router.ts:88')
      expect(fileDetail?.querySelector('[data-avenlo-graph-source-open-kb]')).toBeNull()
      const fileAskBtn = fileDetail!.querySelector<HTMLButtonElement>('[data-avenlo-graph-source-ask]')!
      await act(async () => { fileAskBtn.click() })
      expect(onAskAboutSource).toHaveBeenCalledWith('node-1', fileSource)
    } finally {
      window.removeEventListener('avenlo:open-knowledge-entry', onKbOpen)
    }
  })
})
