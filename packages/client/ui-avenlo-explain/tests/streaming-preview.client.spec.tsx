// @vitest-environment jsdom
import { runInNewContext } from 'node:vm'
import type { InputActions, InputState } from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { SessionStatusSnapshot } from '@deepseek-ai/dsh-client-ui-session/client'
import type { GlobalStandardProps, SessionStandardProps } from '@deepseek-ai/dsh-client-ui-slots'
import { SessionId, SessionSeq } from '@deepseek-ai/dsh-session/types'
import { PartialArguments } from '@deepseek-ai/dsh-util-values'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  buildExplainStreamingPreviewDoc,
  buildExplainStreamingSyncScript,
  EXPLAIN_FRAME_SANDBOX,
  EXPLAIN_HEIGHT_WIRE_KIND,
  EXPLAIN_OFFLINE_CSP,
  EXPLAIN_SHELL_CSP,
  EXPLAIN_STREAM_UPDATE_WIRE_KIND,
  EXPLAIN_THEME_WIRE_KIND,
  EXPLAIN_WIDGET_TOOL_NAME,
  ExplainWidgetCard,
  extractPartialExplainArgs,
  parseExplainWidgetMeta,
  prepareStreamingPreviewHtml,
  STREAMING_PREVIEW_MAX_HEIGHT_PX,
  STREAMING_PREVIEW_THROTTLE_MS,
  trimStreamingScripts,
  zh,
  type ExplainChatNodeCardProps,
} from '../src/client/index.ts'
import type { ExplainTranslate } from '../src/client/explain-card-runtime.ts'
import { EXPLAIN_CHAT_NODE_KIND, type ExplainChatCallStage } from '../src/client/explain-definition.ts'
import { ExplainToolRow } from '../src/client/ExplainToolRow.tsx'

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined
}

const emptySessionStatus: SessionStatusSnapshot = new Map()
const zhMap = new Map<string, string>(Object.entries(zh))
const formatZh: ExplainTranslate = (key, params) => {
  let out = zhMap.get(key) ?? key
  if (params !== undefined) {
    for (const [k, v] of Object.entries(params)) {
      out = out.replaceAll(`{${k}}`, String(v))
    }
  }
  return out
}

function unboundSlotHook(): never {
  throw new Error('Streaming preview test fixture has no backing source for this Slot hook')
}

const standardProps: GlobalStandardProps = {
  usePanelInfo: select => select({ activePanelId: null }),
  useRemoteAccess: () => true,
  useSessions: select => select({ ids: [], byId: {}, phase: 'ready', projectionsBySession: {} }),
  useSessionStatus: select => select(emptySessionStatus),
  useSessionRetainInfo: unboundSlotHook,
  useSessionAccess: () => true,
  useWorkspaces: select => select({
    items: [], archivedSessionIds: [], pinnedSessionIds: [], state: 'idle', phase: 'ready', error: null,
  }),
  useWorkspaceAccess: () => true,
  useResource: () => ({ status: 'none', value: undefined, failure: undefined }),
}

const sessionHooks: Omit<SessionStandardProps, 'sessionId' | 'useInput' | 'inputActions'> = {
  useSession: unboundSlotHook,
  useProjection: () => undefined,
  useAccess: () => true,
  useChat: unboundSlotHook,
  useTrajectory: unboundSlotHook,
  useConversation: unboundSlotHook,
}

function makeInputState(): InputState {
  return {
    draft: '',
    attachmentIds: [],
    draftRev: 1,
    phase: 'plain',
    occurrences: [],
    queue: [],
  }
}

function makeInputActions(): InputActions {
  return {
    captureInsertion: () => ({ start: 0, end: 0, draftRev: 1 }),
    insertText: () => true,
    setDraft: vi.fn(),
    persistDraft: () => {},
    addAttachments: () => true,
    removeAttachment: () => {},
    pruneAttachments: () => {},
    submit: () => {},
  }
}

function makeChatNodeProps(call: ExplainChatCallStage): ExplainChatNodeCardProps {
  return {
    ...standardProps,
    ...sessionHooks,
    sessionId: SessionId('sess-stream-preview'),
    useInput: selector => selector(makeInputState()),
    inputActions: makeInputActions(),
    node: {
      kind: EXPLAIN_CHAT_NODE_KIND,
      id: call.callId,
      target: 'chat',
      key: `key-${call.callId}`,
      anchorSeq: SessionSeq(1),
      location: { kind: 'unresolved' },
      groupTree: 'turn',
      visibility: 'visible',
      data: { call },
    },
    openFile: () => {},
    inspectCall: undefined,
    forkAt: () => {},
    loadImage: Object.assign(async () => '', {}),
    fileMentions: () => undefined,
    useTurnData: () => undefined,
    useDisclosure: () => ({ expanded: false, setExpanded: () => {}, toggle: () => {} }),
    useGroupAction: () => ({ current: null }),
    t: formatZh,
    resolveConversationTarget: () => null,
  }
}

describe('ui-avenlo-explain streaming preview pure helpers & live component lifecycle', () => {
  let container: HTMLDivElement
  let root: Root | null = null

  beforeEach(() => {
    globalThis.IS_REACT_ACT_ENVIRONMENT = true
    container = document.createElement('div')
    document.body.appendChild(container)
  })

  afterEach(async () => {
    vi.useRealTimers()
    vi.restoreAllMocks()
    if (root !== null) {
      await act(async () => { root?.unmount() })
      root = null
    }
    container.remove()
    document.documentElement.removeAttribute('data-theme')
    document.body.removeAttribute('data-ds-dark-theme')
  })

  it('extractPartialExplainArgs decodes unclosed JSON strings, escape sequences, unicode escapes, and ignores nested keys', () => {
    // 1. Unclosed streaming JSON with escapes (\", \\, \n, \t, \uXXXX)
    const partial =
      '{"action":"create","title":"Tree \\"AVL\\"\\t\\u4e2d\\u6587","summary":"Line1\\nLine2",'
      + '"html":"<div class=\\"card\\">A\\\\B\\n<svg><circle r=\\"4\\"/></svg>'
    const extracted = extractPartialExplainArgs(partial)
    expect(extracted).toEqual({
      action: 'create',
      title: 'Tree "AVL"\t中文',
      summary: 'Line1\nLine2',
      html: '<div class="card">A\\B\n<svg><circle r="4"/></svg>',
    })

    // 2. Trailing incomplete backslash or \uXX escape is dropped without throwing
    expect(extractPartialExplainArgs('{"title":"Cut","html":"<div>ok\\')).toEqual({
      title: 'Cut',
      html: '<div>ok',
    })
    expect(extractPartialExplainArgs('{"title":"Cut","html":"<div>\\u4e')).toEqual({
      title: 'Cut',
      html: '<div>',
    })

    // 3. Keys nested inside html string or nested objects never overwrite top-level title/action
    const nested =
      '{"meta":{"title":"nested-obj"},"html":"<script>const x = {\\"title\\":\\"fake\\",\\"action\\":\\"update\\"};</script>",'
      + '"title":"Real Top Title","action":"create"}'
    expect(extractPartialExplainArgs(nested)).toEqual({
      html: '<script>const x = {"title":"fake","action":"update"};</script>',
      title: 'Real Top Title',
      action: 'create',
    })

    // 4. Plain object input and update action
    expect(extractPartialExplainArgs({
      action: 'update',
      widget_id: 'w_1234abcd',
      title: 'Patched Card',
    })).toEqual({
      action: 'update',
      widgetId: 'w_1234abcd',
      title: 'Patched Card',
    })
    expect(extractPartialExplainArgs(undefined)).toEqual({})
    expect(extractPartialExplainArgs('not-json')).toEqual({})
  })

  it('trimStreamingScripts withholds unclosed trailing <script> while keeping completed scripts and non-script markup', () => {
    // Closed script passes through intact
    const complete = '<style>.a{color:var(--avenlo-explain-fg)}</style><div>chart</div><script>const x = 1;</script>'
    expect(trimStreamingScripts(complete)).toBe(complete)

    // Trailing unclosed script body is withheld, preserving earlier closed script + HTML/SVG
    const openTrailing =
      '<svg><rect width="10" height="10"/></svg><script>init();</script><div>mid</div><script>const half = '
    expect(trimStreamingScripts(openTrailing)).toBe(
      '<svg><rect width="10" height="10"/></svg><script>init();</script><div>mid</div>',
    )

    // Half-written closing tag </scr or partial opener <script type="mod or bare <script at EOF are withheld
    expect(trimStreamingScripts('<div>ok</div><script>let n=1;</scr')).toBe('<div>ok</div>')
    expect(trimStreamingScripts('<div>ok</div><script type="mod')).toBe('<div>ok</div>')
    expect(trimStreamingScripts('<div>ok</div><script')).toBe('<div>ok</div>')

    // Non-script tag sharing prefix (<scripture>) and commented <script> are untouched
    expect(trimStreamingScripts('<scripture>keep</scripture>')).toBe('<scripture>keep</scripture>')
    expect(trimStreamingScripts('<!-- <script> --><div>ok</div>')).toBe('<!-- <script> --><div>ok</div>')

    // L4 HTML5 lexical bypass regressions: `<!--` inside quoted attributes, <style>, and <textarea>
    expect(trimStreamingScripts('<div data-note="<!--"></div><script>window.__ran=1')).toBe(
      '<div data-note="<!--"></div>',
    )
    expect(trimStreamingScripts('<style>/* <!-- */</style><script>window.__ran=1')).toBe(
      '<style>/* <!-- */</style>',
    )
    expect(trimStreamingScripts('<textarea><!--</textarea><script>window.__ran=1')).toBe(
      '<textarea><!--</textarea>',
    )
    // Unclosed HTML comment or unclosed tag fails closed at EOF
    expect(trimStreamingScripts('<div>safe</div><!-- unclosed <script>x=1')).toBe('<div>safe</div>')
    expect(trimStreamingScripts('<div>safe</div><img src="x" onerror="boom')).toBe('<div>safe</div>')
  })

  it('prepareStreamingPreviewHtml lexically strips on* event handlers and quoted-> wrapper tags without leaving garbage', () => {
    // L4 bypass regressions: inline on* handlers stripped across HTML & SVG
    const imgCleaned = prepareStreamingPreviewHtml('<img src=x onerror="window.__err=1">')
    expect(imgCleaned).not.toMatch(/\bonerror\b/iu)
    expect(imgCleaned).toContain('<img src=x>')

    const svgCleaned = prepareStreamingPreviewHtml('<svg onload="window.__svg=1"><circle r="4"/></svg>')
    expect(svgCleaned).not.toMatch(/\bonload\b/iu)
    expect(svgCleaned).toContain('<svg><circle r="4"/></svg>')

    const slashCleaned = prepareStreamingPreviewHtml('<button/onClick="alert(1)" type="button">Go</button>')
    expect(slashCleaned).not.toMatch(/\bonclick\b/iu)
    expect(slashCleaned).toContain('<button type="button">Go</button>')

    // L4 bypass regression: `>` inside quoted attribute on <meta> must NOT leave trailing `b">` garbage
    const metaCleaned = prepareStreamingPreviewHtml(
      '<meta http-equiv="refresh" content="a>b"><script>window.__ran=1</script>',
    )
    expect(metaCleaned).toBe('<script>window.__ran=1</script>')
    expect(metaCleaned).not.toContain('b">')
    expect(metaCleaned).not.toContain('http-equiv')

    // Document wrappers & forbidden containers dropped cleanly; external <script src=...> dropped
    const docCleaned = prepareStreamingPreviewHtml(
      '<!DOCTYPE html><html><head><title>Hidden</title><style>.x{color:red}</style></head>'
      + '<body><iframe src="https://evil.test"></iframe><script src="https://evil.test/a.js"></script>'
      + '<div data-note="<!--">ok</div><script>unclosed',
    )
    expect(docCleaned).toBe('<style>.x{color:red}</style><div data-note="<!--">ok</div>')
  })

  it('blocks all SVG/MathML foreign-content and double-innerHTML mXSS vectors while preserving valid SVG charts and HTML styles', () => {
    const assertSafeDom = (rootEl: HTMLElement, payload: string, pass: 1 | 2): void => {
      expect(rootEl.querySelectorAll('iframe'), `pass ${pass} iframe in ${payload}`).toHaveLength(0)
      for (const el of Array.from(rootEl.querySelectorAll('*'))) {
        const tag = el.localName.toLowerCase()
        for (const attr of Array.from(el.attributes)) {
          expect(
            /^on/iu.test(attr.name),
            `pass ${pass} unexpected event handler ${attr.name} on <${tag}> for ${payload}`,
          ).toBe(false)
        }
        if (tag === 'script') {
          expect(el.hasAttribute('src'), `pass ${pass} external script[src] in ${payload}`).toBe(false)
          expect(el.hasAttribute('href'), `pass ${pass} external script[href] in ${payload}`).toBe(false)
          expect(el.hasAttribute('xlink:href'), `pass ${pass} external script[xlink:href] in ${payload}`).toBe(false)
          expect(el.namespaceURI, `pass ${pass} foreign <script> in ${payload}`).toBe('http://www.w3.org/1999/xhtml')
        }
      }
    }

    const mxssVectors = [
      '<svg><style></svg><img src=x onerror=alert(1)></style></svg>',
      '<math><style></math><img src=x onerror=alert(1)></style></math>',
      '<svg><style></svg><iframe srcdoc="<script>alert(1)</script>"></iframe></style></svg>',
      '<svg><style></svg><script src="https://evil.test/x.js"></script></style></svg>',
      '<svg><textarea></svg><img src=x onerror=alert(1)></textarea></svg>',
      '<svg><script></svg><img src=x onerror=alert(1)></script></svg>',
      '<svg><style>a{content:"</svg><img src=x onerror=alert(1)>"}</style></svg>',
      '<math><mtext><table><mglyph><style><!--</style><img title="--&gt;&lt;img src=1 onerror=alert(1)&gt;">',
      '<svg><style>a{content:"&lt;/svg&gt;&lt;img src=x onerror=alert(1)&gt;"}</style></svg>',
      '<math><mi><table><mglyph><style><!--</style><img title="--&gt;&lt;img src=1 onerror=alert(1)&gt;">',
      '<SVG><STYLE></SVG><IMG SRC=X ONERROR=ALERT(1)></STYLE></SVG>',
      '<svg><foreignObject><iframe srcdoc="<script>alert(1)</script>"></iframe></foreignObject></svg>',
      '<noscript><img src=x onerror=alert(1)></noscript>',
    ] as const

    for (const payload of mxssVectors) {
      const cleaned = prepareStreamingPreviewHtml(payload)
      const pass1 = document.createElement('div')
      pass1.innerHTML = cleaned
      assertSafeDom(pass1, payload, 1)

      // Re-serialize and re-parse through JSDOM innerHTML to catch mutation XSS.
      const pass2 = document.createElement('div')
      pass2.innerHTML = pass1.innerHTML
      assertSafeDom(pass2, payload, 2)
    }

    // Legitimate SVG chart and normal HTML <style> remain intact.
    const validSvg = '<svg viewBox="0 0 120 80"><path d="M0 0 L100 60"/><text x="10" y="20">label</text></svg>'
    const validHtmlStyle = '<style>.axis{stroke:currentColor;stroke-width:1.5}</style>'
    const validSvgWithSafeStyle = '<svg viewBox="0 0 100 50"><style>.bar{fill:steelblue}</style><rect class="bar" width="40" height="20"/></svg>'
    const validCombined = prepareStreamingPreviewHtml(`${validHtmlStyle}${validSvg}${validSvgWithSafeStyle}`)
    const parsedValid = document.createElement('div')
    parsedValid.innerHTML = validCombined
    expect(parsedValid.querySelector('style')?.textContent).toContain('.axis{stroke:currentColor')
    const svgs = parsedValid.querySelectorAll('svg')
    expect(svgs).toHaveLength(2)
    expect(svgs[0]?.getAttribute('viewBox')).toBe('0 0 120 80')
    expect(svgs[0]?.querySelector('path')?.getAttribute('d')).toBe('M0 0 L100 60')
    expect(svgs[0]?.querySelector('text')?.textContent).toBe('label')
    expect(svgs[1]?.querySelector('style')?.textContent).toBe('.bar{fill:steelblue}')
  })

  it('strips dangerous URIs from srcset/poster/background/data/ping and blocks external script href/xlink:href', () => {
    // 1. srcset: comma-separated candidates checked individually; benign srcset kept
    const badSrcsetJs = prepareStreamingPreviewHtml(
      '<img srcset="https://ok.test/a.png 1x, javascript:alert(1) 2x" alt="chart">',
    )
    expect(badSrcsetJs).not.toMatch(/javascript:/iu)
    expect(badSrcsetJs).not.toMatch(/\bsrcset\b/iu)

    const badSrcsetData = prepareStreamingPreviewHtml(
      '<img srcset="https://ok.test/a.png 1x, data:text/html,<script>alert(1)</script> 2x">',
    )
    expect(badSrcsetData).not.toMatch(/\bsrcset\b/iu)

    const safeSrcset = prepareStreamingPreviewHtml(
      '<img srcset="https://ok.test/a.png 1x, https://ok.test/a@2x.png 2x" alt="ok">',
    )
    expect(safeSrcset).toContain('srcset="https://ok.test/a.png 1x, https://ok.test/a@2x.png 2x"')

    // 2. poster
    const badPoster = prepareStreamingPreviewHtml('<video poster="javascript:alert(1)" controls></video>')
    expect(badPoster).not.toMatch(/\bposter\b/iu)
    expect(badPoster).toContain('<video controls></video>')

    // 3. background
    const badBg = prepareStreamingPreviewHtml('<table background="javascript:alert(1)"><tr><td background="vbscript:evil">x</td></tr></table>')
    expect(badBg).not.toMatch(/\bbackground\b/iu)

    // 4. data
    const badData = prepareStreamingPreviewHtml('<div data="data:text/html,<script>alert(1)</script>" data-safe="ok">x</div>')
    expect(badData).not.toMatch(/\bdata=/iu)
    expect(badData).toContain('data-safe="ok"')

    // 5. ping (including whitespace-separated multi-URL values)
    const badPing = prepareStreamingPreviewHtml('<a href="https://ok.test" ping="https://ok.test javascript:alert(1)">go</a>')
    expect(badPing).not.toMatch(/\bping\b/iu)
    expect(badPing).toContain('href="https://ok.test"')

    // 6. External <script> blocked across src, href, and xlink:href in both HTML and SVG
    for (const scriptPayload of [
      '<script href="https://evil.test/x.js"></script>',
      '<script xlink:href="https://evil.test/x.js"></script>',
      '<svg><script href="https://evil.test/x.js"></script></svg>',
      '<svg><script xlink:href="https://evil.test/x.js"/></svg>',
    ]) {
      const cleaned = prepareStreamingPreviewHtml(scriptPayload)
      const host = document.createElement('div')
      host.innerHTML = cleaned
      expect(host.querySelectorAll('script'), scriptPayload).toHaveLength(0)
    }
  })

  it('builds offline CSP + dark-theme preview shell and executes incremental DOM sync without duplicating completed scripts', () => {
    const darkDoc = buildExplainStreamingPreviewDoc({
      theme: { colorScheme: 'dark', vars: { fg: '#f5f5f7', bg: '#303135' } },
      token: 'stream:c1',
    })
    expect(darkDoc).toContain(EXPLAIN_SHELL_CSP)
    expect(darkDoc).toContain(EXPLAIN_OFFLINE_CSP.replaceAll('"', '&quot;'))
    expect(darkDoc).toContain('sandbox="allow-scripts"')
    expect(darkDoc).not.toContain('allow-same-origin')
    expect(darkDoc).toContain('--avenlo-explain-fg: #f5f5f7;')
    expect(darkDoc).toContain('data-ds-dark-theme')
    // Streaming preview shell enables scrollable overflow with scroll containment when tall content exceeds 480px
    expect(darkDoc).toContain('overflow-y: auto; overscroll-behavior: contain;')

    // Verify parseExplainWidgetMeta preserves widgetId
    expect(parseExplainWidgetMeta({
      kind: 'avenlo-explain',
      widgetId: 'w_deadbeef',
      title: 'With ID',
      html: '<div>ok</div>',
      sizeBytes: 15,
    })).toMatchObject({ widgetId: 'w_deadbeef', title: 'With ID' })

    // Run incremental sync script inside VM against a DOM root
    const syncRoot = document.createElement('div')
    syncRoot.id = 'avenlo-explain-stream-root'
    document.body.appendChild(syncRoot)
    const listeners: Array<(ev: { source: unknown; data: unknown }) => void> = []
    const parentWin = {}
    try {
      runInNewContext(buildExplainStreamingSyncScript(), {
        document: {
          getElementById: (id: string) => (id === 'avenlo-explain-stream-root' ? syncRoot : null),
          createElement: (tag: string) => document.createElement(tag),
        },
        window: {
          parent: parentWin,
          addEventListener: (type: string, cb: (ev: { source: unknown; data: unknown }) => void) => {
            if (type === 'message') listeners.push(cb)
          },
        },
      })
      const onMsg = listeners[0]
      expect(onMsg).toBeDefined()

      onMsg?.({
        source: parentWin,
        data: { type: EXPLAIN_STREAM_UPDATE_WIRE_KIND, html: '<p class="a">Step 1</p>' },
      })
      expect(syncRoot.querySelector('p')?.textContent).toBe('Step 1')
      const firstP = syncRoot.querySelector('p')

      // Incremental update keeps the same <p> element in place and appends new sibling
      onMsg?.({
        source: parentWin,
        data: { type: EXPLAIN_STREAM_UPDATE_WIRE_KIND, html: '<p class="a">Step 1 updated</p><span>Step 2</span>' },
      })
      expect(syncRoot.querySelector('p')).toBe(firstP)
      expect(firstP?.textContent).toBe('Step 1 updated')
      expect(syncRoot.querySelector('span')?.textContent).toBe('Step 2')
    } finally {
      syncRoot.remove()
    }
  })

  it('renders throttled live streaming preview during preparing/start and transitions seamlessly to ready settled card', async () => {
    vi.useFakeTimers()
    root = createRoot(container)

    // Chunk 1: partial HTML with trailing unclosed <script>
    const chunk1 =
      '{"title":"二分查找步进演示","summary":"实时构建预览","html":"<div class=\\"step\\">low=0</div><script>const x='
    await act(async () => {
      root!.render(createElement(ExplainWidgetCard, makeChatNodeProps({
        phase: 'preparing',
        callId: 'c-stream-live',
        argsRaw: chunk1,
      })))
    })

    const streamingCard = container.querySelector('[data-avenlo-explain-card="streaming"]')
    expect(streamingCard).not.toBeNull()
    expect(streamingCard?.getAttribute('aria-busy')).toBe('true')
    expect(streamingCard?.textContent).toContain('二分查找步进演示')
    expect(streamingCard?.textContent).toContain(zh.streamingPreviewBadge)
    // Export/overflow menu MUST NOT be exposed while streaming
    expect(container.querySelector('[data-avenlo-explain-more]')).toBeNull()

    const iframe = streamingCard?.querySelector<HTMLIFrameElement>('iframe')
    expect(iframe).not.toBeNull()
    expect(iframe?.getAttribute('sandbox')).toBe(EXPLAIN_FRAME_SANDBOX)
    const iframeWin = iframe?.contentWindow
    if (iframeWin === null || iframeWin === undefined) throw new Error('expected preview iframe contentWindow')
    const postSpy = vi.spyOn(iframeWin, 'postMessage').mockImplementation(() => {})

    await act(async () => {
      iframe?.dispatchEvent(new Event('load'))
    })

    // First postMessage delivers sanitized HTML with unclosed <script> stripped
    expect(postSpy).toHaveBeenCalledWith(
      { type: EXPLAIN_STREAM_UPDATE_WIRE_KIND, html: '<div class="step">low=0</div>' },
      '*',
    )

    // Height report from preview iframe updates stage height clamped to <= 480px and displays scroll hint
    expect(container.querySelector('[data-avenlo-explain-streaming-scroll-hint]')).toBeNull()
    await act(async () => {
      window.dispatchEvent(new MessageEvent('message', {
        source: iframeWin,
        data: { type: EXPLAIN_HEIGHT_WIRE_KIND, token: 'stream:c-stream-live', height: 900 },
      }))
    })
    expect(iframe?.style.height).toBe(`${String(STREAMING_PREVIEW_MAX_HEIGHT_PX)}px`)
    expect(container.querySelector('[data-avenlo-explain-streaming-scroll-hint]')?.textContent).toBe(
      zh.streamingPreviewScrollHint,
    )

    // Rapid Chunk 2 arrives 40ms later -> throttled until 150ms boundary
    postSpy.mockClear()
    vi.advanceTimersByTime(40)
    const chunk2 =
      '{"title":"二分查找步进演示","summary":"实时构建预览","html":"<div class=\\"step\\">low=0, mid=4</div><script>const x=1;</script>'
    await act(async () => {
      root!.render(createElement(ExplainWidgetCard, makeChatNodeProps({
        phase: 'preparing',
        callId: 'c-stream-live',
        argsRaw: chunk2,
      })))
    })
    expect(postSpy).not.toHaveBeenCalled()

    await act(async () => {
      vi.advanceTimersByTime(STREAMING_PREVIEW_THROTTLE_MS)
    })
    expect(postSpy).toHaveBeenCalledWith(
      { type: EXPLAIN_STREAM_UPDATE_WIRE_KIND, html: '<div class="step">low=0, mid=4</div><script>const x=1;</script>' },
      '*',
    )

    // Dark theme switch propagates live via EXPLAIN_THEME_WIRE_KIND
    postSpy.mockClear()
    await act(async () => {
      document.documentElement.setAttribute('data-theme', 'dark')
      document.body.setAttribute('data-ds-dark-theme', '')
      await Promise.resolve()
    })
    expect(postSpy.mock.calls.some(([msg]) =>
      typeof msg === 'object' && msg !== null && (msg as { type?: string }).type === EXPLAIN_THEME_WIRE_KIND,
    )).toBe(true)

    // Settle to phase:'result' -> seamlessly transitions to full interactive ready card!
    await act(async () => {
      root!.render(createElement(ExplainWidgetCard, makeChatNodeProps({
        phase: 'result',
        callId: 'c-stream-live',
        content: [{ type: 'text', text: 'rendered' }],
        isError: false,
        meta: {
          kind: 'avenlo-explain',
          widgetId: 'w_abcd1234',
          title: '二分查找步进演示',
          summary: '完整定稿',
          html: '<div class="step">settled</div>',
          preferredHeight: 360,
          sizeBytes: 33,
        },
      })))
    })

    expect(container.querySelector('[data-avenlo-explain-card="streaming"]')).toBeNull()
    expect(container.querySelector('[data-avenlo-explain-card="ready"]')).not.toBeNull()
    expect(container.querySelector('[data-avenlo-explain-expand]')).not.toBeNull()
    expect(container.querySelector('[data-avenlo-explain-footer]')).not.toBeNull()
    expect(container.querySelector('[data-avenlo-explain-more]')).not.toBeNull()
  })

  it('shows in-place updating copy for action:"update" and live title in ExplainToolRow preparing/start states', async () => {
    root = createRoot(container)
    const partialArgs = new PartialArguments()
    partialArgs.append('{"title":"快排演示","html":"<div>bar')

    await act(async () => {
      root!.render(createElement(
        'div',
        null,
        createElement(ExplainWidgetCard, makeChatNodeProps({
          phase: 'start',
          callId: 'c-update-only',
          argsRaw: JSON.stringify({
            action: 'update',
            widget_id: 'w_1234abcd',
            title: '拥塞窗口微调',
            old_str: 'a',
            new_str: 'b',
          }),
        })),
        createElement(ExplainToolRow, {
          ...standardProps,
          ...sessionHooks,
          sessionId: SessionId('sess-row-stream'),
          callId: 'c-row-prep',
          toolName: EXPLAIN_WIDGET_TOOL_NAME,
          phase: 'preparing',
          block: {
            phase: 'preparing',
            callId: 'c-row-prep',
            name: EXPLAIN_WIDGET_TOOL_NAME,
            turn: 1,
            step: 1,
            time: 100,
            subCalls: [],
            args: partialArgs,
          },
          useDisclosure: () => ({ expanded: false, setExpanded: () => {}, toggle: () => {} }),
          openFile: () => {},
          loadImage: Object.assign(async () => '', {}),
          useInput: selector => selector(makeInputState()),
          inputActions: makeInputActions(),
          t: formatZh,
        }),
      ))
    })

    // action:"update" does not mount an empty streaming iframe; renders updating status
    expect(container.querySelector('[data-avenlo-explain-card="streaming"]')).toBeNull()
    const runningCard = container.querySelector('[data-avenlo-explain-card="running"]')
    expect(runningCard?.textContent).toContain('拥塞窗口微调')

    const prepRow = container.querySelector('[data-avenlo-explain-tool-row="preparing"]')
    expect(prepRow).not.toBeNull()
    expect(prepRow?.textContent).toContain(zh.toolRowStreaming)
    expect(prepRow?.textContent).toContain('快排演示')
  })

  it('strips complete and incomplete CDATA sections consistently without leaving stray ]]> text or event handlers', () => {
    const vector = '<svg><![CDATA[>]]><img src=x onerror="alert(1)"></svg>'
    const prepared = prepareStreamingPreviewHtml(vector)
    expect(prepared).not.toContain(']]>')
    expect(prepared).not.toMatch(/onerror/iu)
    const host1 = document.createElement('div')
    host1.innerHTML = prepared
    expect(host1.textContent ?? '').not.toContain(']]>')
    expect(host1.querySelector('[onerror]')).toBeNull()
    const host2 = document.createElement('div')
    host2.innerHTML = host1.innerHTML
    expect(host2.querySelector('[onerror]')).toBeNull()

    expect(prepareStreamingPreviewHtml('<svg><![CDATA[unclosed>')).toBe('<svg>')
  })
})
