// @vitest-environment jsdom
import { runInNewContext } from 'node:vm'
import type { InputActions, InputState } from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { GlobalStandardProps, SessionStandardProps } from '@deepseek-ai/dsh-client-ui-slots/client'
import { SessionId, SessionSeq } from '@deepseek-ai/dsh-session/types'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  buildExplainExportFilename,
  buildExplainFrameDoc,
  buildStandaloneExplainHtml,
  canExportExplainWidgetHtml,
  copyExplainWidgetSource,
  DEFAULT_EXPLAIN_EXPORT_FILENAME,
  downloadStandaloneExplainHtml,
  en,
  EXPLAIN_OFFLINE_CSP,
  EXPLAIN_STATE_WIRE_KIND,
  EXPLAIN_WIDGET_TOOL_NAME,
  explainFramePool,
  explainStateSnapshotStore,
  ExplainWidgetCard,
  MAX_EXPLAIN_EXPORT_STEM_CHARS,
  zh,
  type ExplainStateSnapshot,
  type ExplainToolViewCardProps,
} from '../src/client/index.ts'

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined
}

function unboundSlotHook(): never {
  throw new Error('Explain export fixture has no backing source for this Slot hook')
}

const standardProps: GlobalStandardProps = {} as GlobalStandardProps

const sessionHooks: Omit<SessionStandardProps, 'sessionId' | 'useInput' | 'inputActions'> = {
  useSession: unboundSlotHook,
  useProjection: () => undefined,
  useAccess: () => true,
  useChat: unboundSlotHook,
  useTrajectory: unboundSlotHook,
  useConversation: unboundSlotHook,
}

const zhMessages = new Map<string, string>(Object.entries(zh))
function formatZh(key: string, params?: Record<string, unknown>): string {
  let text: string = zhMessages.get(key) ?? key
  if (params !== undefined) {
    for (const [paramKey, paramValue] of Object.entries(params)) {
      text = text.replaceAll(`{${paramKey}}`, String(paramValue))
    }
  }
  return text
}

function makeInputState(draft = ''): InputState {
  return {
    draft,
    attachmentIds: [],
    draftRev: 1,
    phase: 'plain',
    occurrences: [],
    queue: [],
  }
}

function makeInputActions(): InputActions {
  return {
    insertQuote: () => true,
    captureInsertion: () => ({ start: 0, end: 0, draftRev: 1 }),
    insertText: () => true,
    setDraft: () => {},
    persistDraft: () => {},
    addAttachments: () => true,
    removeAttachment: () => {},
    pruneAttachments: () => {},
    submit: () => {},
  }
}

function makeReadyCardProps(overrides?: {
  readonly title?: string
  readonly html?: string
  readonly isError?: boolean
}): ExplainToolViewCardProps {
  const title = overrides?.title ?? 'TCP 拥塞控制: Reno/CUBIC <演示>'
  const html = overrides?.html ?? '<div class="demo"><button id="step">Step</button><script>window.avenloExplain.setState({step:1})</script></div>'
  return {
    ...standardProps,
    ...sessionHooks,
    sessionId: SessionId('sess-export-1'),
    callId: 'call-export-1',
    toolName: EXPLAIN_WIDGET_TOOL_NAME,
    phase: 'result',
    block: {
      kind: 'tool-result',
      seq: SessionSeq(10),
      time: 1000,
      callId: 'call-export-1',
      name: EXPLAIN_WIDGET_TOOL_NAME,
      args: { get: () => undefined } as never,
      call: { name: EXPLAIN_WIDGET_TOOL_NAME, argsRaw: JSON.stringify({ title }) },
      callTime: 950,
      content: [{ type: 'text', text: 'ok' }],
      isError: overrides?.isError ?? false,
      meta: {
        kind: 'avenlo-explain',
        title,
        html,
        sizeBytes: html.length,
      },
      subCalls: [],
    },
    useDisclosure: () => ({ expanded: false, setExpanded: () => {}, toggle: () => {} }),
    openFile: () => {},
    loadImage: Object.assign(async () => '', {}),
    useInput: <T>(selector: (state: InputState) => T): T => selector(makeInputState()),
    inputActions: makeInputActions(),
    t: formatZh,
    resolveConversationTarget: () => null,
  }
}

describe('buildStandaloneExplainHtml', () => {
  it('preserves strict offline CSP with zero external network requests and centers widget content', () => {
    const html = '<div class="sim"><svg viewBox="0 0 100 100"><circle cx="50" cy="50" r="20"/></svg></div>'
    const doc = buildStandaloneExplainHtml({
      title: '红黑树旋转演示',
      html,
      theme: { colorScheme: 'light', vars: {} },
    })

    expect(doc.startsWith('<!doctype html>')).toBe(true)
    expect(doc).toContain('<meta charset="utf-8">')
    expect(doc).toContain('<meta name="viewport" content="width=device-width, initial-scale=1">')
    const escapedCsp = EXPLAIN_OFFLINE_CSP.replace(/'/gu, '&#39;')
    expect(doc).toContain(`<meta http-equiv="Content-Security-Policy" content="${escapedCsp}">`)
    expect(doc).toContain('default-src &#39;none&#39;')
    expect(doc).toContain('connect-src &#39;none&#39;')
    expect(doc).toContain('frame-src &#39;none&#39;')
    expect(doc).toContain('base-uri &#39;none&#39;')
    expect(doc).toContain('img-src data: blob:')
    expect(doc).not.toMatch(/https?:\/\//iu)
    expect(doc).not.toContain('<link ')
    expect(doc).toContain('max-width: 960px; margin: 0 auto;')
    expect(doc).toContain('<main class="avenlo-standalone-shell" data-avenlo-standalone="true">')
    expect(doc).toContain(html)
    expect(doc).not.toContain('window.avenloMath=')
  })

  it('embeds offline window.avenloExplain state bridge (setState/getSnapshot/restoreSnapshot) and lazy avenloMath runtime when referenced', () => {
    const mathHtml = '<div id="plot"></div><script>window.avenloMath.render2D("#plot", {})</script>'
    const doc = buildStandaloneExplainHtml({
      title: '微积分面积演示',
      html: mathHtml,
      theme: { colorScheme: 'light', vars: {} },
    })

    expect(doc).toContain('window.avenloMath=Object.freeze')
    const scripts = [...doc.matchAll(/<script>([\s\S]*?)<\/script>/gu)].map(match => match[1] ?? '')
    const shimCode = scripts[0]
    expect(shimCode).toBeDefined()
    const sandboxWindow: {
      avenloExplain?: {
        fillPrompt(text: string): boolean
        sendPrompt(text: string): boolean
        reportReaction(payload: unknown): boolean
        setState(payload: unknown): boolean
        getSnapshot(): ExplainStateSnapshot | null
        restoreSnapshot(snapshot: unknown): boolean
      }
    } = {}
    runInNewContext(shimCode ?? '', {
      window: sandboxWindow,
      document: { currentScript: null },
    })
    expect(sandboxWindow.avenloExplain).toBeDefined()
    expect(Object.isFrozen(sandboxWindow.avenloExplain)).toBe(true)
    expect(sandboxWindow.avenloExplain?.getSnapshot()).toBeNull()
    expect(sandboxWindow.avenloExplain?.setState({ step: 1, summary: '黎曼和', params: { n: 16 } })).toBe(true)
    expect(sandboxWindow.avenloExplain?.getSnapshot()).toEqual({
      summary: '#1 · 黎曼和 · n=16',
      step: 1,
      params: { n: 16 },
    })
    expect(sandboxWindow.avenloExplain?.setState(null)).toBe(false)
    expect(sandboxWindow.avenloExplain?.reportReaction({ kind: 'aha', topic: 'demo' })).toBe(false)
    expect(sandboxWindow.avenloExplain?.fillPrompt('hi')).toBe(false)
    expect(sandboxWindow.avenloExplain?.sendPrompt('hi')).toBe(false)
  })

  it('embeds and restores initialSnapshot safely (escaping </script>) and restores slider controls offline', () => {
    const html = '<div class="sim"><input id="cwnd" type="range" value="1"><input id="fast" type="checkbox"></div>'
    const doc = buildStandaloneExplainHtml({
      title: '拥塞窗口',
      html,
      theme: { colorScheme: 'light', vars: {} },
      initialSnapshot: {
        step: 4,
        summary: '拥塞避免 </script><script>alert(1)</script>',
        params: { cwnd: 18, mode: 'cubic' },
        controls: { 'id:cwnd': '18', 'id:fast': true },
      },
    })

    expect(doc).not.toContain('</script><script>alert(1)')
    expect(doc).toContain('\\u003c\\u002fscript\\u003e')
    const scripts = [...doc.matchAll(/<script>([\s\S]*?)<\/script>/gu)].map(match => match[1] ?? '')
    const bridgeCode = scripts[0] ?? ''

    const rootEl = document.createElement('div')
    rootEl.innerHTML = '<header><p data-avenlo-standalone-state="" hidden></p></header><div class="avenlo-standalone-body">' + html + '</div>'
    const rangeInput = rootEl.querySelector<HTMLInputElement>('#cwnd')!
    const checkboxInput = rootEl.querySelector<HTMLInputElement>('#fast')!
    const inputEvents = vi.fn()
    const changeEvents = vi.fn()
    rangeInput.addEventListener('input', inputEvents)
    checkboxInput.addEventListener('change', changeEvents)

    const restoredEvents: unknown[] = []
    const sandboxWindow: {
      avenloExplain?: {
        getSnapshot(): ExplainStateSnapshot | null
        setState(payload: unknown): boolean
      }
      dispatchEvent: (ev: Event) => boolean
    } = {
      dispatchEvent: (ev: Event) => {
        restoredEvents.push((ev as CustomEvent<unknown>).detail)
        return true
      },
    }
    runInNewContext(bridgeCode, {
      window: sandboxWindow,
      document: {
        readyState: 'complete',
        querySelector: (sel: string) => rootEl.querySelector(sel),
        body: rootEl,
        currentScript: null,
      },
      Event,
      CustomEvent,
    })

    expect(rangeInput.value).toBe('18')
    expect(checkboxInput.checked).toBe(true)
    expect(inputEvents).toHaveBeenCalledTimes(1)
    expect(changeEvents).toHaveBeenCalledTimes(1)
    expect(restoredEvents).toHaveLength(1)
    expect(sandboxWindow.avenloExplain?.getSnapshot()).toMatchObject({
      step: 4,
      params: { cwnd: 18, mode: 'cubic' },
      controls: { 'id:cwnd': '18', 'id:fast': true },
    })

    // Continued offline interaction via setState updates state banner and snapshot
    rangeInput.value = '24'
    expect(sandboxWindow.avenloExplain?.setState({ step: 5, summary: '快速恢复', params: { cwnd: 24 } })).toBe(true)
    expect(rootEl.querySelector('[data-avenlo-standalone-state]')?.textContent).toBe('#5 · 快速恢复 · cwnd=24')
    expect(sandboxWindow.avenloExplain?.getSnapshot()?.controls?.['id:cwnd']).toBe('24')
  })

  it('applies dark and light theme variables cleanly and neutralizes unsafe CSS token values', () => {
    const darkDoc = buildStandaloneExplainHtml({
      title: 'Dark Mode Lab',
      html: '<div>Dark</div>',
      theme: {
        colorScheme: 'dark',
        vars: {
          fg: '#f8fafc',
          bg: '#0f172a',
          surface: '#020617',
          primary: 'red; } body { background: url(https://evil.example/a.png) }',
        },
      },
    })

    expect(darkDoc).toContain('<html data-ds-dark-theme="">')
    expect(darkDoc).toContain('<body data-ds-dark-theme="">')
    expect(darkDoc).toContain('color-scheme: dark;')
    expect(darkDoc).toContain('--avenlo-explain-fg: #f8fafc;')
    expect(darkDoc).toContain('--avenlo-explain-bg: #0f172a;')
    expect(darkDoc).toContain('--avenlo-explain-surface: #020617;')
    expect(darkDoc).toContain('--avenlo-explain-primary: #0070E0;')
    expect(darkDoc).not.toContain('evil.example')

    const lightDoc = buildStandaloneExplainHtml({
      title: 'Light Mode Lab',
      html: '<div>Light</div>',
      theme: { colorScheme: 'light', vars: {} },
    })

    expect(lightDoc).toContain('<html>')
    expect(lightDoc).toContain('<body>')
    expect(lightDoc).not.toContain('data-ds-dark-theme')
    expect(lightDoc).toContain('color-scheme: light;')
    expect(lightDoc).toContain('--avenlo-explain-fg: #1D1D1F;')
    expect(lightDoc).toContain('--avenlo-explain-bg: #FFFFFF;')
  })

  it('strictly escapes XSS payloads in <title> and header heading and falls back on blank titles', () => {
    const xssTitle = '</title><script>alert("xss")</script> & \'quote\'\nline2'
    const doc = buildStandaloneExplainHtml({
      title: xssTitle,
      html: '<p>Safe body</p>',
      theme: { colorScheme: 'light', vars: {} },
    })

    const escapedExpected = '&lt;/title&gt;&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt; &amp; &#39;quote&#39; line2'
    expect(doc).toContain(`<title>${escapedExpected}</title>`)
    expect(doc).toContain(`<h1 class="avenlo-standalone-heading">${escapedExpected}</h1>`)
    expect(doc).not.toContain('<script>alert(')

    const blankDoc = buildStandaloneExplainHtml({
      title: '  \u0000\r\n\t  ',
      html: '<p>Body</p>',
      theme: { colorScheme: 'light', vars: {} },
    })
    expect(blankDoc).toContain('<title>Avenlo Explainer</title>')
  })
})

describe('buildExplainExportFilename', () => {
  it('sanitizes Windows-illegal characters and control characters while keeping readable Unicode', () => {
    expect(buildExplainExportFilename('TCP: Reno/CUBIC <Step 1|2>?*"\\')).toBe('TCP-Reno-CUBIC-Step 1-2.html')
    expect(buildExplainExportFilename('红黑树旋转\u0000\u0007\n演示\u007f')).toBe('红黑树旋转 演示.html')
    expect(buildExplainExportFilename('  ...quicksort.html  ')).toBe('quicksort.html')
    expect(buildExplainExportFilename('matrix-lab.HTM')).toBe('matrix-lab.html')
  })

  it('rejects Windows reserved device names and empty inputs, falling back to avenlo-explainer.html', () => {
    const reservedCases = [
      'CON',
      'con',
      'PRN',
      'AUX',
      'NUL',
      'nul.html',
      'COM1',
      'com9.backup',
      'LPT1',
      'lpt9.txt',
      '   CON.   ',
    ]
    for (const candidate of reservedCases) {
      expect(buildExplainExportFilename(candidate)).toBe(DEFAULT_EXPLAIN_EXPORT_FILENAME)
    }

    expect(buildExplainExportFilename(undefined)).toBe(DEFAULT_EXPLAIN_EXPORT_FILENAME)
    expect(buildExplainExportFilename('')).toBe(DEFAULT_EXPLAIN_EXPORT_FILENAME)
    expect(buildExplainExportFilename('   :::???***<>|/\\   ')).toBe(DEFAULT_EXPLAIN_EXPORT_FILENAME)
    expect(buildExplainExportFilename('...')).toBe(DEFAULT_EXPLAIN_EXPORT_FILENAME)
    expect(buildExplainExportFilename('.html')).toBe(DEFAULT_EXPLAIN_EXPORT_FILENAME)
  })

  it('bounds overly long titles safely without splitting surrogate pairs', () => {
    const longEmojiTitle = '🔬'.repeat(MAX_EXPLAIN_EXPORT_STEM_CHARS + 20)
    const filename = buildExplainExportFilename(longEmojiTitle)
    expect(filename.endsWith('.html')).toBe(true)
    const stem = filename.slice(0, -'.html'.length)
    expect(Array.from(stem).length).toBe(MAX_EXPLAIN_EXPORT_STEM_CHARS)
    expect(stem).not.toContain('\uFFFD')
  })
})

describe('standalone export & source copy helpers and ExplainWidgetCard overflow menu', () => {
  let container: HTMLDivElement
  let root: Root | undefined
  let originalClipboard: PropertyDescriptor | undefined
  let originalExecCommand: PropertyDescriptor | undefined
  let originalCreateObjectURL: PropertyDescriptor | undefined
  let originalRevokeObjectURL: PropertyDescriptor | undefined

  beforeEach(() => {
    globalThis.IS_REACT_ACT_ENVIRONMENT = true
    container = document.createElement('div')
    document.body.appendChild(container)
    originalClipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard')
    originalExecCommand = Object.getOwnPropertyDescriptor(document, 'execCommand')
    originalCreateObjectURL = Object.getOwnPropertyDescriptor(URL, 'createObjectURL')
    originalRevokeObjectURL = Object.getOwnPropertyDescriptor(URL, 'revokeObjectURL')
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
    if (root !== undefined) {
      act(() => { root?.unmount() })
      root = undefined
    }
    explainFramePool.clear()
    explainStateSnapshotStore.clear()
    container.remove()
    if (originalClipboard !== undefined) {
      Object.defineProperty(navigator, 'clipboard', originalClipboard)
    } else {
      Reflect.deleteProperty(navigator, 'clipboard')
    }
    if (originalExecCommand !== undefined) {
      Object.defineProperty(document, 'execCommand', originalExecCommand)
    } else {
      Reflect.deleteProperty(document, 'execCommand')
    }
    if (originalCreateObjectURL !== undefined) {
      Object.defineProperty(URL, 'createObjectURL', originalCreateObjectURL)
    } else {
      Reflect.deleteProperty(URL, 'createObjectURL')
    }
    if (originalRevokeObjectURL !== undefined) {
      Object.defineProperty(URL, 'revokeObjectURL', originalRevokeObjectURL)
    } else {
      Reflect.deleteProperty(URL, 'revokeObjectURL')
    }
  })

  it('keeps symmetric non-empty zh and en locale keys for export and copy actions', () => {
    expect(Object.keys(en).sort()).toEqual(Object.keys(zh).sort())
    expect(zh.exportStandaloneHtml).toBe('导出独立交互页 (.html)')
    expect(zh.copyWidgetSource).toBe('复制卡片源码')
    expect(en.exportStandaloneHtml.length).toBeGreaterThan(0)
    expect(en.copyWidgetSource.length).toBeGreaterThan(0)
    expect(zh.receiptExportHtml.length).toBeGreaterThan(0)
    expect(en.receiptExportHtml.length).toBeGreaterThan(0)
    expect(zh.receiptCopySource.length).toBeGreaterThan(0)
    expect(en.receiptCopySource.length).toBeGreaterThan(0)
  })

  it('rejects empty or whitespace-only html in domain helpers without side effects', async () => {
    expect(canExportExplainWidgetHtml(undefined)).toBe(false)
    expect(canExportExplainWidgetHtml('   \n\t  ')).toBe(false)
    expect(canExportExplainWidgetHtml('<div>ok</div>')).toBe(true)

    const createUrlSpy = vi.fn(() => 'blob:unused')
    Object.defineProperty(URL, 'createObjectURL', { configurable: true, value: createUrlSpy })
    Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: vi.fn() })

    const exportOutcome = downloadStandaloneExplainHtml({
      title: 'Empty',
      html: '   ',
      theme: { colorScheme: 'light', vars: {} },
    })
    expect(exportOutcome).toEqual({ status: 'unavailable', reason: 'empty-html' })
    expect(createUrlSpy).not.toHaveBeenCalled()

    const writeTextSpy = vi.fn(async () => {})
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: writeTextSpy } })
    const copyOutcome = await copyExplainWidgetSource('  ')
    expect(copyOutcome).toEqual({ status: 'failed', reason: 'empty-html' })
    expect(writeTextSpy).not.toHaveBeenCalled()
  })

  it('wires export and copy actions into the existing overflow Menu without adding extra header buttons', async () => {
    vi.useFakeTimers()
    let capturedBlob: Blob | null = null
    const createUrlSpy = vi.fn((blob: Blob) => {
      capturedBlob = blob
      return 'blob:avenlo-standalone-1'
    })
    const revokeUrlSpy = vi.fn()
    Object.defineProperty(URL, 'createObjectURL', { configurable: true, value: createUrlSpy })
    Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: revokeUrlSpy })

    let downloadedName = ''
    let downloadedHref = ''
    const anchorClickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      downloadedName = this.download
      downloadedHref = this.href
    })

    const writeTextSpy = vi.fn(async (_text: string) => {})
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: writeTextSpy } })

    const widgetHtml = '<div id="lab"><canvas width="200" height="100"></canvas></div>'
    root = createRoot(container)
    await act(async () => {
      root!.render(createElement(ExplainWidgetCard, makeReadyCardProps({
        title: 'TCP: Reno/CUBIC <演示>',
        html: widgetHtml,
      })))
    })

    // Simulate live interaction snapshot before exporting standalone HTML
    const mountedIframe = container.querySelector<HTMLIFrameElement>('iframe')
    expect(mountedIframe?.contentWindow).not.toBeNull()
    await act(async () => {
      window.dispatchEvent(new MessageEvent('message', {
        source: mountedIframe!.contentWindow,
        data: {
          type: EXPLAIN_STATE_WIRE_KIND,
          token: 'call-export-1:0',
          summary: '#3 · 拥塞避免 · cwnd=12',
          snapshot: {
            step: 3,
            summary: '#3 · 拥塞避免 · cwnd=12',
            params: { cwnd: 12 },
            controls: { 'id:slider-cwnd': '12' },
          },
        },
      }))
    })

    // Zero extra buttons cluttering the card header: only expand and overflow trigger (reset lives inside More menu)
    const headerButtons = Array.from(container.querySelectorAll('div[data-avenlo-explain-card="ready"] > div:first-child button'))
    expect(headerButtons.length).toBe(2)

    const moreBtn = container.querySelector<HTMLButtonElement>('[data-avenlo-explain-more]')
    expect(moreBtn).not.toBeNull()

    // 1. Open overflow menu and invoke "导出独立交互页 (.html)"
    await act(async () => { moreBtn?.click() })
    const exportMenuItem = Array.from(document.body.querySelectorAll<HTMLButtonElement>('button[role="menuitem"]'))
      .find(item => item.textContent === zh.exportStandaloneHtml)
    expect(exportMenuItem).toBeDefined()
    expect(exportMenuItem?.disabled).toBe(false)

    await act(async () => { exportMenuItem?.click() })

    expect(createUrlSpy).toHaveBeenCalledTimes(1)
    expect(anchorClickSpy).toHaveBeenCalledTimes(1)
    expect(revokeUrlSpy).toHaveBeenCalledTimes(1)
    expect(revokeUrlSpy).toHaveBeenCalledWith('blob:avenlo-standalone-1')
    expect(downloadedHref).toBe('blob:avenlo-standalone-1')
    expect(downloadedName).toBe('TCP-Reno-CUBIC-演示.html')
    const exportReceipt = container.querySelector('[data-avenlo-explain-receipt]')
    expect(exportReceipt?.getAttribute('role')).toBe('status')
    expect(exportReceipt?.textContent).toBe(zh.receiptExportHtml)

    // Brief status feedback auto-clears after timeout
    await act(async () => { vi.advanceTimersByTime(3600) })
    expect(container.querySelector('[data-avenlo-explain-receipt]')).toBeNull()

    // Switch back to real timers before reading Blob via jsdom FileReader
    vi.useRealTimers()
    expect(capturedBlob).not.toBeNull()
    expect(capturedBlob!.type).toBe('text/html;charset=utf-8')
    const exportedText = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader()
      reader.onload = () => { resolve(typeof reader.result === 'string' ? reader.result : '') }
      reader.onerror = () => { reject(new Error('Failed to read exported Blob')) }
      reader.readAsText(capturedBlob!)
    })
    expect(exportedText).toContain('default-src &#39;none&#39;')
    expect(exportedText).toContain(widgetHtml)
    expect(exportedText).toContain('"id:slider-cwnd":"12"')
    expect(exportedText).toContain('#3 · 拥塞避免 · cwnd=12')

    // 2. Open overflow menu and invoke "复制图解源码"
    await act(async () => { moreBtn?.click() })
    const copyMenuItem = Array.from(document.body.querySelectorAll<HTMLButtonElement>('button[role="menuitem"]'))
      .find(item => item.textContent === zh.copyWidgetSource)
    expect(copyMenuItem).toBeDefined()
    expect(copyMenuItem?.disabled).toBe(false)

    await act(async () => {
      copyMenuItem?.click()
      await Promise.resolve()
    })

    expect(writeTextSpy).toHaveBeenCalledTimes(1)
    expect(writeTextSpy).toHaveBeenCalledWith(widgetHtml)
    expect(container.querySelector('[data-avenlo-explain-receipt]')?.textContent).toBe(zh.receiptCopySource)
  })

  it('falls back to execCommand when clipboard API is unavailable and reports failure when both fail', async () => {
    Reflect.deleteProperty(navigator, 'clipboard')
    const execSpy = vi.fn(() => true)
    Object.defineProperty(document, 'execCommand', { configurable: true, value: execSpy })

    const fallbackResult = await copyExplainWidgetSource('<section>Fallback</section>')
    expect(fallbackResult).toEqual({
      status: 'copied',
      method: 'exec-command',
      chars: '<section>Fallback</section>'.length,
    })
    expect(execSpy).toHaveBeenCalledWith('copy')

    // Rejecting clipboard + failing execCommand reports clipboard-denied cleanly in the card UI
    const rejectWrite = vi.fn(async () => { throw new Error('denied') })
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: rejectWrite } })
    Object.defineProperty(document, 'execCommand', { configurable: true, value: vi.fn(() => false) })

    root = createRoot(container)
    await act(async () => {
      root!.render(createElement(ExplainWidgetCard, makeReadyCardProps({ html: '<div>Denied</div>' })))
    })

    const moreBtn = container.querySelector<HTMLButtonElement>('[data-avenlo-explain-more]')
    await act(async () => { moreBtn?.click() })
    const copyMenuItem = Array.from(document.body.querySelectorAll<HTMLButtonElement>('button[role="menuitem"]'))
      .find(item => item.textContent === zh.copyWidgetSource)
    await act(async () => {
      copyMenuItem?.click()
      await Promise.resolve()
    })

    expect(container.querySelector('[data-avenlo-explain-receipt]')?.textContent).toBe(zh.receiptCopyFailed)
  })

  it('does not expose export/copy menu before finalized non-empty html content is ready', async () => {
    root = createRoot(container)
    const preparingProps: ExplainToolViewCardProps = {
      ...standardProps,
      ...sessionHooks,
      sessionId: SessionId('sess-export-prep'),
      callId: 'call-export-prep',
      toolName: EXPLAIN_WIDGET_TOOL_NAME,
      phase: 'preparing',
      block: {
        phase: 'preparing',
        callId: 'call-export-prep',
        name: EXPLAIN_WIDGET_TOOL_NAME,
        turn: 1,
        step: 1,
        time: 900,
        subCalls: [],
        args: { get: () => undefined } as never,
      },
      useDisclosure: () => ({ expanded: false, setExpanded: () => {}, toggle: () => {} }),
      openFile: () => {},
      loadImage: Object.assign(async () => '', {}),
      useInput: <T>(selector: (state: InputState) => T): T => selector(makeInputState()),
      inputActions: makeInputActions(),
      t: formatZh,
      resolveConversationTarget: () => null,
    }
    await act(async () => {
      root!.render(createElement(ExplainWidgetCard, preparingProps))
    })
    expect(container.querySelector('[data-avenlo-explain-more]')).toBeNull()

    await act(async () => {
      root!.render(createElement(ExplainWidgetCard, makeReadyCardProps({ html: '   ' })))
    })
    expect(container.querySelector('[data-avenlo-explain-card="error"]')).not.toBeNull()
    expect(container.querySelector('[data-avenlo-explain-more]')).toBeNull()
  })

  it('validates darkThemeAttr strictly in both frame and standalone builders to prevent HTML/script injection', () => {
    const safeFrame = buildExplainFrameDoc({
      html: '<p>ok</p>',
      theme: { colorScheme: 'dark', vars: {} },
      darkThemeAttr: 'data-avenlo-dark-mode',
    })
    expect(safeFrame).toContain('<html data-avenlo-dark-mode="">')
    expect(safeFrame).toContain('<body data-avenlo-dark-mode="">')
    expect(safeFrame).toContain('var DARK_THEME_ATTR = "data-avenlo-dark-mode";')

    const safeStandalone = buildStandaloneExplainHtml({
      title: 'Safe Dark Attr',
      html: '<p>ok</p>',
      theme: { colorScheme: 'dark', vars: {} },
      darkThemeAttr: 'data-avenlo-dark-mode',
    })
    expect(safeStandalone).toContain('<html data-avenlo-dark-mode="">')
    expect(safeStandalone).toContain('<body data-avenlo-dark-mode="">')

    const maliciousAttrs = [
      '',
      'Data-Upper',
      '1starts-with-digit',
      'data-ok onload=alert(1)',
      'data-ok"><script>alert(1)</script>',
      'data-ok</script><script>alert(1)</script>',
      'data_underscore',
    ]
    for (const badAttr of maliciousAttrs) {
      expect(() => buildExplainFrameDoc({
        html: '<p>ok</p>',
        theme: { colorScheme: 'dark', vars: {} },
        darkThemeAttr: badAttr,
      })).toThrow(RangeError)
      expect(() => buildStandaloneExplainHtml({
        title: 'Bad Attr',
        html: '<p>ok</p>',
        theme: { colorScheme: 'light', vars: {} },
        darkThemeAttr: badAttr,
      })).toThrow(RangeError)
    }
  })
})
