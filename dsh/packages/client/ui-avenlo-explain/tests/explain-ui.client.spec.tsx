// @vitest-environment jsdom
import { runInNewContext } from 'node:vm'
import { Context } from '@deepseek-ai/cordis'
import { LocaleRuntime } from '@deepseek-ai/dsh-client-locale/client'
import { SlotRegistry } from '@deepseek-ai/dsh-client-ui-renderer/client'
import type { InputActions, InputState } from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { GlobalStandardProps, SessionStandardProps } from '@deepseek-ai/dsh-client-ui-slots/client'
import { SessionId, SessionSeq } from '@deepseek-ai/dsh-session/types'
import { act, useState, type ComponentProps } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  buildExplainFixPrompt,
  buildExplainFrameDoc,
  buildExplainShellDoc,
  EXPLAIN_ERROR_WIRE_KIND,
  EXPLAIN_FRAME_SANDBOX,
  EXPLAIN_HEIGHT_WIRE_KIND,
  EXPLAIN_OFFLINE_CSP,
  EXPLAIN_PROMPT_WIRE_KIND,
  EXPLAIN_REACTION_WIRE_KIND,
  EXPLAIN_SHELL_CSP,
  EXPLAIN_THEME_WIRE_KIND,
  EXPLAIN_VIEWPORT_ROOT_MARGIN,
  EXPLAIN_WIDGET_TOOL_NAME,
  ExplainFrameLruPool,
  explainFrameMessageRouter,
  explainFramePool,
  ExplainWidgetCard,
  HostThemeStore,
  MAX_ACTIVE_FRAMES_GLOBAL,
  MAX_ACTIVE_FRAMES_PER_SESSION,
  MAX_EXPLAIN_PROMPT_CHARS,
  MAX_EXPLAIN_REACTION_TOPIC_CHARS,
  ReactionRateGate,
  validateExplainFrameMessage,
  zh,
  type ExplainReactionEvent,
  type ExplainThemeMessage,
} from '../src/client/index.ts'
import * as explainUi from '../src/client/index.ts'
import { sanitizeExplainLiveState } from '../src/client/bridge.ts'
import { EXPLAIN_CHAT_NODE_KIND, explainWidgetDefinition } from '../src/client/explain-definition.ts'
import { ExplainToolRow } from '../src/client/ExplainToolRow.tsx'
import {
  EXPLAIN_MEASURE_WIRE_KIND,
  EXPLAIN_STATE_WIRE_KIND,
  MAX_EXPLAIN_STATE_SUMMARY_CHARS,
  MAX_FRAME_HEIGHT_PX,
} from '../src/client/frame.ts'

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined
}

type CardProps = ComponentProps<typeof ExplainWidgetCard>

function footerAction(container: HTMLElement, label: string): HTMLButtonElement {
  const direct = Array.from(container.querySelectorAll<HTMLButtonElement>('[data-avenlo-explain-footer] button'))
    .filter(item => item.textContent === label)
  if (direct.length === 1) return direct[0]!
  const trigger = container.querySelector<HTMLButtonElement>('[data-avenlo-explain-action="more"]')
  expect(trigger?.getAttribute('aria-expanded')).toBe('false')
  expect(trigger?.textContent).toBe(zh.exploreMore)
  act(() => { trigger?.click() })
  expect(trigger?.getAttribute('aria-expanded')).toBe('true')
  const matches = Array.from(document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'))
    .filter(item => item.textContent === label)
  expect(matches).toHaveLength(1)
  return matches[0]!
}

function unboundSlotHook(): never { throw new Error('Explain widget fixture has no backing source for this Slot hook') }

function runInlineBridge(code: string, globals: Readonly<Record<string, unknown>>): void {
  const names = Object.keys(globals)
  const values = Object.values(globals)
  // oxlint-disable-next-line typescript/no-implied-eval -- test executes inline sandboxed scripts with fake globals
  const runner = new Function(...names, code) as (...args: unknown[]) => void
  runner(...values)
}

const standard: GlobalStandardProps = {} as GlobalStandardProps

const sessionHooks: Omit<SessionStandardProps, 'sessionId' | 'useInput' | 'inputActions'> = {
  useSession: unboundSlotHook,
  useProjection: () => undefined,
  useAccess: () => true,
  useChat: unboundSlotHook,
  useTrajectory: unboundSlotHook,
  useConversation: unboundSlotHook,
}

it('observes documentElement + body with +4px subpixel safety, stops 100vh feedback, and supports avenlo-explain:measure', () => {
  const source = buildExplainFrameDoc({
    html: '<div style="height: 100vh">Widget</div>', theme: { colorScheme: 'light', vars: {} },
  })
  const resize = [...source.matchAll(/<script>([\s\S]*?)<\/script>/gu)].at(-1)?.[1]
  if (resize === undefined) throw new Error('Expected a resize observer script')
  const documentElement = { clientHeight: 300, scrollHeight: 0 }
  const body = { scrollHeight: 0 }
  const postMessage = vi.fn()
  const observedTargets: unknown[] = []
  const messageListeners: ((ev: { source: unknown; data: unknown }) => void)[] = []
  let report: (() => void) | undefined
  class Observer {
    constructor(callback: () => void) { report = callback }
    observe(target: unknown): void { observedTargets.push(target) }
  }
  const parentWin = { postMessage }
  runInNewContext(resize, {
    document: { documentElement, body },
    parent: parentWin,
    window: {
      parent: parentWin,
      addEventListener: (type: string, cb: (ev: { source: unknown; data: unknown }) => void) => {
        if (type === 'message') messageListeners.push(cb)
      },
    },
    ResizeObserver: Observer,
  })
  expect(observedTargets).toEqual([documentElement, body])
  // 0px hidden measurement does not post or poison lastSent
  expect(postMessage).not.toHaveBeenCalled()

  documentElement.scrollHeight = 316
  body.scrollHeight = 316
  report?.()
  expect(postMessage).toHaveBeenCalledTimes(1)
  expect(postMessage).toHaveBeenLastCalledWith(expect.objectContaining({ height: 320 }), '*')

  // Viewport resize feedback (+20 viewport, +20 scrollHeight) is suppressed
  documentElement.clientHeight = 320
  documentElement.scrollHeight = 336
  body.scrollHeight = 336
  report?.()
  expect(postMessage).toHaveBeenCalledTimes(1)

  // Body growing taller than locked documentElement triggers +4px padded report
  body.scrollHeight = 370
  report?.()
  expect(postMessage).toHaveBeenLastCalledWith(expect.objectContaining({ height: 374 }), '*')

  // Parent avenlo-explain:measure forces fresh post even when height matches previous lastSent
  const onMeasureMsg = messageListeners[0]
  if (onMeasureMsg === undefined) throw new Error('Expected measure message listener')
  onMeasureMsg({ source: parentWin, data: { type: EXPLAIN_MEASURE_WIRE_KIND } })
  expect(postMessage).toHaveBeenCalledTimes(3)
  expect(postMessage).toHaveBeenLastCalledWith(expect.objectContaining({ height: 374 }), '*')
})

const messages = new Map(Object.entries(zh))
const formatZh: CardProps['t'] = (key, params) => {
  let text: string = messages.get(key) ?? key
  if (params !== undefined) {
    for (const [k, v] of Object.entries(params)) {
      text = text.replaceAll(`{${k}}`, String(v))
    }
  }
  return text
}

function makeInputState(draft: string): InputState {
  return {
    draft,
    attachmentIds: [],
    draftRev: 1,
    phase: 'plain',
    occurrences: [],
    queue: [],
  }
}

function makeInputActions(onSetDraft: (text: string) => void): InputActions {
  return {
    insertQuote: () => true,
    captureInsertion: () => ({ start: 0, end: 0, draftRev: 1 }),
    insertText: () => true,
    setDraft: onSetDraft,
    persistDraft: () => {},
    addAttachments: () => true,
    removeAttachment: () => {},
    pruneAttachments: () => {},
    submit: () => {},
  }
}

describe('@deepseek-ai/dsh-client-ui-avenlo-explain', () => {
  let container: HTMLDivElement
  let root: Root | undefined

  beforeEach(() => {
    globalThis.IS_REACT_ACT_ENVIRONMENT = true
    container = document.createElement('div')
    document.body.appendChild(container)
  })

  afterEach(() => {
    if (root !== undefined) {
      act(() => { root?.unmount() })
      root = undefined
    }
    explainFramePool.clear()
    explainUi.explainStateSnapshotStore.clear()
    container.remove()
  })

  it('promotes ExplainWidgetCard to conversation.chat.node ("avenlo-explain"), registers ExplainToolRow on tool.call.toolview, and enforces strict sandbox + offline CSP', async () => {
    const ctx = new Context()
    const registerDefinitionSpy = vi.fn(() => () => {})
    ctx.provide('locale', new LocaleRuntime(ctx))
    ctx.provide('uiConversation', { events: { register: registerDefinitionSpy } } as never)
    await ctx.plugin(SlotRegistry)
    ctx.slots.register({
      name: 'root',
      children: {
        'conversation.chat.node': { kind: 'keyed', scope: 'session' },
        'tool.call.toolview': { kind: 'keyed', scope: 'session' },
      },
    } as never, () => null)

    try {
      const registerSpy = vi.spyOn(ctx.slots, 'register')
      const fiber = ctx.plugin(explainUi)
      await fiber
      expect(registerDefinitionSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          kind: EXPLAIN_CHAT_NODE_KIND,
          target: 'chat',
        }),
      )
      const chatEntry = ctx.slots.entriesOfSlot('conversation.chat.node')
        .find(item => item.component === ExplainWidgetCard)
      expect(chatEntry).toBeDefined()
      expect(registerSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          name: 'conversation.chat.node',
          key: EXPLAIN_CHAT_NODE_KIND,
        }),
        ExplainWidgetCard,
      )
      const toolRowEntry = ctx.slots.entriesOfSlot('tool.call.toolview')
        .find(item => item.component === ExplainToolRow)
      expect(toolRowEntry).toBeDefined()
      expect(registerSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          name: 'tool.call.toolview',
          key: EXPLAIN_WIDGET_TOOL_NAME,
        }),
        ExplainToolRow,
      )
      await fiber.dispose()
    } finally {
      await ctx.fiber.dispose()
    }

    // Verify sandbox never grants allow-same-origin and CSP matches exact offline contract
    expect(EXPLAIN_FRAME_SANDBOX).toBe('allow-scripts')
    expect(EXPLAIN_FRAME_SANDBOX).not.toContain('allow-same-origin')
    expect(EXPLAIN_OFFLINE_CSP).toBe(
      "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data: blob:; font-src data:; connect-src 'none'; frame-src 'none'; form-action 'none'; base-uri 'none'",
    )

    const builtDoc = buildExplainFrameDoc({
      html: '<div id="demo">Step 1</div>',
      theme: {
        vars: { fg: '#f9fafb', bg: '#111827', primary: '#60a5fa' },
        colorScheme: 'dark',
      },
    })
    expect(builtDoc).toContain('http-equiv="Content-Security-Policy"')
    expect(builtDoc).toContain("connect-src 'none'")
    expect(builtDoc).toContain('--avenlo-explain-fg: #f9fafb;')
    expect(builtDoc).toContain('color-scheme: dark;')
    expect(builtDoc).toContain('window, "avenloExplain"')
    expect(builtDoc).toContain('fillPrompt')
    expect(builtDoc).toContain('sendPrompt')
  })

  it('relays window.avenloExplain prompts into the Session conversation draft (appending without overwriting), enforces event.source + rate/length gates, clamps height, and supports View Source / Reset', async () => {
    let liveDraft = ''
    const focusSpy = vi.fn()
    const setDraftSpy = vi.fn((next: string) => {
      liveDraft = next
    })

    const loadImageStub = Object.assign(async () => '', {})
    root = createRoot(container)

    await act(async () => {
      root!.render(
        <ExplainWidgetCard
          {...standard}
          {...sessionHooks}
          sessionId={SessionId('sess-explain-1')}
          callId="call-widget-42"
          toolName={EXPLAIN_WIDGET_TOOL_NAME}
          phase="result"
          block={{
            kind: 'tool-result',
            seq: SessionSeq(10),
            time: 1000,
            callId: 'call-widget-42',
            name: EXPLAIN_WIDGET_TOOL_NAME,
            args: { get: () => undefined } as never,
            call: { name: EXPLAIN_WIDGET_TOOL_NAME, argsRaw: '{}' },
            callTime: 950,
            content: [{ type: 'text', text: 'ok' }],
            isError: false,
            meta: {
              kind: 'avenlo-explain',
              title: 'TCP 拥塞窗口模拟器',
              summary: '点击慢启动或快恢复查看 cwnd 变化',
              html: '<div class="cwnd-sim"><button id="ask">追问慢启动阈值</button></div>',
              preferredHeight: 300,
              sizeBytes: 72,
            },
            subCalls: [],
          }}
          useDisclosure={() => ({ expanded: false, setExpanded: () => {}, toggle: () => {} })}
          openFile={() => {}}
          loadImage={loadImageStub}
          useInput={selector => selector(makeInputState(liveDraft))}
          inputActions={makeInputActions(setDraftSpy)}
          t={formatZh}
          resolveConversationTarget={() => ({
            readState: () => ({ draft: liveDraft, phase: 'plain' }),
            setDraft: setDraftSpy,
            focus: focusSpy,
          })}
        />,
      )
    })

    const iframe = container.querySelector('iframe')
    expect(iframe).not.toBeNull()
    expect(iframe?.getAttribute('sandbox')).toBe('allow-scripts')
    expect(iframe?.style.height).toBe('300px')

    // 1. Forged `event.source` (window instead of iframe.contentWindow) MUST be rejected!
    await act(async () => {
      window.dispatchEvent(
        new MessageEvent('message', {
          source: window,
          data: {
            type: EXPLAIN_PROMPT_WIRE_KIND,
            mode: 'fill',
            token: 'call-widget-42:0',
            text: 'FORGED_PROMPT_SHOULD_DROP',
          },
        }),
      )
    })
    expect(setDraftSpy).not.toHaveBeenCalled()

    // 2. Oversized prompt (> 2000 chars) from genuine `iframe.contentWindow` MUST be rejected!
    await act(async () => {
      window.dispatchEvent(
        new MessageEvent('message', {
          source: iframe!.contentWindow,
          data: {
            type: EXPLAIN_PROMPT_WIRE_KIND,
            mode: 'fill',
            token: 'call-widget-42:0',
            text: 'A'.repeat(MAX_EXPLAIN_PROMPT_CHARS + 10),
          },
        }),
      )
    })
    expect(setDraftSpy).not.toHaveBeenCalled()

    // 3. Valid height postMessage clamps above MAX_FRAME_HEIGHT_PX (960px)
    expect(MAX_FRAME_HEIGHT_PX).toBe(960)
    await act(async () => {
      window.dispatchEvent(
        new MessageEvent('message', {
          source: iframe?.contentWindow ?? null,
          data: {
            type: EXPLAIN_HEIGHT_WIRE_KIND,
            token: 'call-widget-42:0',
            height: 2400,
          },
        }),
      )
    })
    expect(iframe?.style.height).toBe('960px')

    // 4. Valid prompt into empty draft writes directly & focuses composer; immediate second message within 300ms is rate-limited!
    let fakeNow = 10_000
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => fakeNow)
    try {
      await act(async () => {
        window.dispatchEvent(
          new MessageEvent('message', {
            source: iframe!.contentWindow,
            data: {
              type: EXPLAIN_PROMPT_WIRE_KIND,
              mode: 'fill',
              token: 'call-widget-42:0',
              text: '为什么 ssthresh 减半后进入拥塞避免？',
            },
          }),
        )
      })
      expect(liveDraft).toBe('为什么 ssthresh 减半后进入拥塞避免？')
      expect(focusSpy).toHaveBeenCalledTimes(1)

      // Immediate spam 50ms later -> throttled
      fakeNow += 50
      await act(async () => {
        window.dispatchEvent(
          new MessageEvent('message', {
            source: iframe!.contentWindow,
            data: {
              type: EXPLAIN_PROMPT_WIRE_KIND,
              mode: 'send',
              token: 'call-widget-42:0',
              text: 'SPAM_WITHIN_300MS',
            },
          }),
        )
      })
      expect(liveDraft).toBe('为什么 ssthresh 减半后进入拥塞避免？')
      expect(container.querySelector('[data-avenlo-explain-confirm]')).toBeNull()

      // 5. User already has an unsent draft -> next valid mode:'fill' prompt (>=300ms later) APPENDS rather than overwriting!
      liveDraft = '我刚才自己写了一半的问题：Reno 与 CUBIC 的区别'
      fakeNow += 400
      await act(async () => {
        window.dispatchEvent(
          new MessageEvent('message', {
            source: iframe!.contentWindow,
            data: {
              type: EXPLAIN_PROMPT_WIRE_KIND,
              mode: 'fill',
              token: 'call-widget-42:0',
              text: '请结合当前 cwnd=16 状态解释快重传。',
            },
          }),
        )
      })
      expect(liveDraft).toBe(
        '我刚才自己写了一半的问题：Reno 与 CUBIC 的区别\n\n请结合当前 cwnd=16 状态解释快重传。',
      )

      // 6. mode:'send' opens confirmation bar with preview and waits for explicit user action
      fakeNow += 400
      await act(async () => {
        window.dispatchEvent(
          new MessageEvent('message', {
            source: iframe!.contentWindow,
            data: {
              type: EXPLAIN_PROMPT_WIRE_KIND,
              mode: 'send',
              token: 'call-widget-42:0',
              text: '直接发送关于快恢复的追问',
            },
          }),
        )
      })
      const confirmRegion = container.querySelector('[data-avenlo-explain-confirm]')
      expect(confirmRegion).not.toBeNull()
      expect(confirmRegion?.textContent).toContain('直接发送关于快恢复的追问')
      // Live draft stays untouched until user confirms or puts into draft.
      expect(liveDraft).toBe(
        '我刚才自己写了一半的问题：Reno 与 CUBIC 的区别\n\n请结合当前 cwnd=16 状态解释快重传。',
      )
      const confirmButton = Array.from(confirmRegion!.querySelectorAll('button')).find(button => button.textContent === zh.confirmSend)
      if (!confirmButton) throw new Error('Expected a confirm button')
      await act(async () => { confirmButton.click() })
      expect(liveDraft).toBe(
        '我刚才自己写了一半的问题：Reno 与 CUBIC 的区别\n\n请结合当前 cwnd=16 状态解释快重传。',
      )
      expect(container.querySelector('[data-avenlo-explain-confirm]')).toBe(confirmRegion)
      const draftInsteadBtn = Array.from(confirmRegion!.querySelectorAll('button')).find(
        b => b.textContent === zh.fillDraftInstead,
      )
      expect(draftInsteadBtn).toBeDefined()
      await act(async () => {
        draftInsteadBtn!.click()
      })
      expect(container.querySelector('[data-avenlo-explain-confirm]')).toBeNull()
      expect(liveDraft).toBe(
        '我刚才自己写了一半的问题：Reno 与 CUBIC 的区别\n\n请结合当前 cwnd=16 状态解释快重传。\n\n直接发送关于快恢复的追问',
      )
    } finally {
      nowSpy.mockRestore()
    }

    // 7. Secondary menu "展开源码" toggles raw HTML inspection, and "重置实验" inside the More menu remounts a clean iframe at initial height
    const moreBtn = container.querySelector<HTMLButtonElement>('[data-avenlo-explain-more]')
    expect(moreBtn).not.toBeNull()

    await act(async () => {
      moreBtn?.click()
    })
    const sourceMenuItem = Array.from(document.body.querySelectorAll<HTMLButtonElement>('button[role="menuitem"]'))
      .find(b => b.textContent === zh.showSource)
    expect(sourceMenuItem).toBeDefined()
    await act(async () => {
      sourceMenuItem?.click()
    })
    const sourceRegion = container.querySelector(`section[aria-label="${zh.sourceRegionLabel}"]`)
    expect(sourceRegion?.textContent).toContain('<div class="cwnd-sim">')

    await act(async () => {
      moreBtn?.click()
    })
    const findResetItem = (): HTMLButtonElement | undefined =>
      Array.from(document.body.querySelectorAll<HTMLButtonElement>('button[role="menuitem"]'))
        .find(b => b.textContent === zh.resetWidget || b.textContent === zh.resetWidgetConfirm)
    await act(async () => {
      findResetItem()?.click()
    })
    expect(findResetItem()?.textContent).toBe(zh.resetWidgetConfirm)
    await act(async () => {
      findResetItem()?.click()
    })
    const remountedIframe = container.querySelector('iframe')
    expect(remountedIframe?.style.height).toBe('300px')
    expect(remountedIframe?.getAttribute('srcdoc')).toContain('call-widget-42:1')
  })

  it('preserves the iframe DOM element on live theme switches, syncs CSS tokens via postMessage, and confirms mode:"send" via sendPrompt', async () => {
    let liveDraft = '已有草稿前缀'
    const sendPromptSpy = vi.fn(async (_text: string) => ({ ok: true as const }))
    root = createRoot(container)

    try {
      await act(async () => {
        root!.render(
          <ExplainWidgetCard
            {...standard}
            {...sessionHooks}
            sessionId={SessionId('sess-explain-theme')}
            callId="call-widget-theme"
            toolName={EXPLAIN_WIDGET_TOOL_NAME}
            phase="result"
            block={{
              kind: 'tool-result',
              seq: SessionSeq(12),
              time: 1000,
              callId: 'call-widget-theme',
              name: EXPLAIN_WIDGET_TOOL_NAME,
              args: { get: () => undefined } as never,
              call: { name: EXPLAIN_WIDGET_TOOL_NAME, argsRaw: '{}' },
              callTime: 950,
              content: [{ type: 'text', text: 'ok' }],
              isError: false,
              meta: {
                kind: 'avenlo-explain',
                title: '交互滑块保留状态验证',
                html: '<input id="slider" type="range" min="0" max="100" value="42">',
                sizeBytes: 64,
              },
              subCalls: [],
            }}
            useDisclosure={() => ({ expanded: false, setExpanded: () => {}, toggle: () => {} })}
            openFile={() => {}}
            loadImage={Object.assign(async () => '', {})}
            useInput={selector => selector(makeInputState(liveDraft))}
            inputActions={makeInputActions((next) => { liveDraft = next })}
            t={formatZh}
            resolveConversationTarget={() => ({
              readState: () => ({ draft: liveDraft, phase: 'plain' }),
              setDraft: (next) => { liveDraft = next },
            })}
            sendPrompt={sendPromptSpy}
          />,
        )
      })

      const iframeBefore = container.querySelector('iframe')
      expect(iframeBefore).not.toBeNull()
      const initialSrcDoc = iframeBefore?.getAttribute('srcdoc') ?? ''
      const contentWin = iframeBefore?.contentWindow
      expect(contentWin).toBeDefined()
      const postMessageSpy = vi.spyOn(contentWin!, 'postMessage').mockImplementation(() => {})

      // Toggle dark theme attribute on root -> MutationObserver triggers live theme sync without remounting iframe
      await act(async () => {
        document.documentElement.setAttribute('data-theme', 'dark')
        document.body.setAttribute('data-ds-dark-theme', '')
        document.body.style.setProperty('--dsw-alias-bg-layer-1', '#18181b')
        await new Promise(resolve => setTimeout(resolve, 0))
      })

      const iframeAfter = container.querySelector('iframe')
      expect(iframeAfter).toBe(iframeBefore)
      expect(iframeAfter?.getAttribute('srcdoc')).toBe(initialSrcDoc)
      expect(iframeAfter?.style.colorScheme).toBe('dark')
      expect(postMessageSpy).toHaveBeenCalledTimes(1)
      const firstCall = postMessageSpy.mock.calls[0]!
      const pushedThemeMsg = firstCall[0] as ExplainThemeMessage
      const pushedOrigin = firstCall[1]
      expect(pushedOrigin).toBe('*')
      expect(pushedThemeMsg).toMatchObject({
        type: EXPLAIN_THEME_WIRE_KIND,
        colorScheme: 'dark',
      })
      expect(pushedThemeMsg.tokens['--avenlo-explain-bg']).toBe('#18181b')

      // Trigger mode:'send' and click "发送" -> invokes sendPrompt without touching existing draft
      await act(async () => {
        window.dispatchEvent(
          new MessageEvent('message', {
            source: iframeBefore!.contentWindow,
            data: {
              type: EXPLAIN_PROMPT_WIRE_KIND,
              mode: 'send',
              token: 'call-widget-theme:0',
              text: '确认直接发送这个问题',
            },
          }),
        )
      })

      const confirmBar = container.querySelector('[data-avenlo-explain-confirm]')
      expect(confirmBar).not.toBeNull()
      const sendBtn = Array.from(confirmBar!.querySelectorAll('button')).find(b => b.textContent === zh.confirmSend)
      expect(sendBtn).toBeDefined()

      await act(async () => {
        sendBtn!.click()
        await Promise.resolve()
      })

      expect(sendPromptSpy).toHaveBeenCalledWith('确认直接发送这个问题')
      expect(liveDraft).toBe('已有草稿前缀')
      expect(container.querySelector('[data-avenlo-explain-confirm]')).toBeNull()

      // Execute injected bridge script directly to verify iframe-side parent check, CSS vars, and data-ds-dark-theme updates.
      const builtDoc = buildExplainFrameDoc({
        html: '<div>ok</div>',
        theme: { vars: {}, colorScheme: 'light' },
      })
      const scriptMatch = builtDoc.match(/<script>([\s\S]*?)<\/script>/)
      expect(scriptMatch).not.toBeNull()
      const registeredTypes: string[] = []
      const messageListeners: Array<(event: { source: unknown; data: unknown }) => void> = []
      const fakeRoot = document.createElement('html')
      const fakeBody = document.createElement('body')
      const fakeParent = { postMessage: vi.fn() }
      const fakeWindow = {
        parent: fakeParent,
        addEventListener: (type: string, handler: (event: { source: unknown; data: unknown }) => void) => {
          registeredTypes.push(type)
          if (type === 'message') {
            messageListeners.push(handler)
          }
        },
      }
      const fakeDocument = {
        documentElement: fakeRoot,
        body: fakeBody,
      }
      const bridgeBody = scriptMatch?.[1] ?? ''
      runInlineBridge(bridgeBody, { window: fakeWindow, parent: fakeParent, document: fakeDocument })
      expect(registeredTypes).toEqual(['error', 'unhandledrejection', 'message'])
      expect(messageListeners).toHaveLength(1)
      const onThemeMessage = messageListeners[0]
      if (onThemeMessage === undefined) throw new Error('Expected message listener')

      // Spoofed event.source must be ignored.
      onThemeMessage({
        source: {},
        data: {
          type: EXPLAIN_THEME_WIRE_KIND,
          colorScheme: 'dark',
          tokens: { '--avenlo-explain-bg': '#000000' },
        },
      })
      expect(fakeRoot.hasAttribute('data-ds-dark-theme')).toBe(false)

      // Parent-origin theme update applies dark attr + safe tokens while dropping invalid tokens.
      onThemeMessage({
        source: fakeParent,
        data: {
          type: EXPLAIN_THEME_WIRE_KIND,
          colorScheme: 'dark',
          tokens: {
            '--avenlo-explain-bg': '#101418',
            '--avenlo-explain-primary': 'red; background:url(https://evil.example)',
            'background': 'red',
          },
        },
      })
      expect(fakeRoot.hasAttribute('data-ds-dark-theme')).toBe(true)
      expect(fakeBody.hasAttribute('data-ds-dark-theme')).toBe(true)
      expect(fakeRoot.style.getPropertyValue('--avenlo-explain-bg')).toBe('#101418')
      expect(fakeRoot.style.getPropertyValue('--avenlo-explain-primary')).toBe('')
      expect(fakeRoot.style.getPropertyValue('background')).toBe('')

      // Switching back to light removes data-ds-dark-theme.
      onThemeMessage({
        source: fakeParent,
        data: {
          type: EXPLAIN_THEME_WIRE_KIND,
          colorScheme: 'light',
          tokens: { '--avenlo-explain-bg': '#ffffff' },
        },
      })
      expect(fakeRoot.hasAttribute('data-ds-dark-theme')).toBe(false)
      expect(fakeRoot.style.getPropertyValue('--avenlo-explain-bg')).toBe('#ffffff')
    } finally {
      if (root !== undefined) {
        const current = root
        root = undefined
        await act(async () => { current.unmount() })
      }
      document.documentElement.removeAttribute('data-theme')
      document.body.removeAttribute('data-ds-dark-theme')
      document.body.style.removeProperty('--dsw-alias-bg-layer-1')
    }
  })

  it('hardens explain widgets with outer frame-src about: shell, userActivation gate, <head> resizeScript, and currentScript removal', () => {
    const htmlWithUnclosedComment = '<div>Broken<!-- unclosed comment'
    const innerDoc = buildExplainFrameDoc({
      html: htmlWithUnclosedComment,
      theme: { vars: {}, colorScheme: 'light' },
    })

    // resizeScript lives inside <head> before options.html so unclosed comments/<textarea> cannot swallow it.
    const headEndIdx = innerDoc.indexOf('</head>')
    const resizeIdx = innerDoc.indexOf('ResizeObserver')
    const htmlIdx = innerDoc.indexOf(htmlWithUnclosedComment)
    expect(resizeIdx).toBeGreaterThan(-1)
    expect(resizeIdx).toBeLessThan(headEndIdx)
    expect(headEndIdx).toBeLessThan(htmlIdx)

    // Both inline scripts self-remove their <script> nodes so body scripts cannot read TOKEN from DOM.
    const scriptMatches = [...innerDoc.matchAll(/<script>([\s\S]*?)<\/script>/gu)]
    expect(scriptMatches).toHaveLength(2)
    expect(scriptMatches[0]![1]).toContain('removeChild(document.currentScript)')
    expect(scriptMatches[1]![1]).toContain('removeChild(document.currentScript)')

    // Bridge rejects fillPrompt/sendPrompt when userActivation.isActive is false, and allows when true.
    const bridgeCode = scriptMatches[0]![1]!
    const fakeParent = { postMessage: vi.fn() }
    const fakeScriptNode = { parentNode: { removeChild: vi.fn() } }
    const fakeWindow: {
      parent: typeof fakeParent
      addEventListener: () => void
      avenloExplain?: { fillPrompt(text: string): boolean; sendPrompt(text: string): boolean }
    } = {
      parent: fakeParent,
      addEventListener: () => {},
    }
    const fakeDocument = {
      documentElement: document.createElement('html'),
      body: document.createElement('body'),
      currentScript: fakeScriptNode,
    }
    const fakeActivation = { isActive: false }
    runInlineBridge(bridgeCode, {
      window: fakeWindow,
      parent: fakeParent,
      document: fakeDocument,
      navigator: { userActivation: fakeActivation },
    })
    expect(fakeScriptNode.parentNode.removeChild).toHaveBeenCalledWith(fakeScriptNode)
    expect(fakeWindow.avenloExplain?.fillPrompt('这段直接帮我写完')).toBe(false)
    expect(fakeWindow.avenloExplain?.sendPrompt('这段直接帮我写完')).toBe(false)
    expect(fakeParent.postMessage).not.toHaveBeenCalled()

    fakeActivation.isActive = true
    expect(fakeWindow.avenloExplain?.fillPrompt('请解释快重传')).toBe(true)
    expect(fakeParent.postMessage).toHaveBeenCalledWith(
      { type: EXPLAIN_PROMPT_WIRE_KIND, mode: 'fill', text: '请解释快重传' },
      '*',
    )

    // Outer shell constrains inner iframe navigation to about: even when parent allows http(s) Browser frames.
    const shellDoc = buildExplainShellDoc({
      innerDoc,
      token: 'tok-hardened',
      colorScheme: 'dark',
    })
    expect(shellDoc).toContain(EXPLAIN_SHELL_CSP)
    expect(shellDoc).toContain('frame-src about:')
    expect(shellDoc).toContain('id="avenlo-explain-inner" sandbox="allow-scripts"')
    expect(shellDoc).toContain('removeChild(document.currentScript)')
  })

  it('shares one singleton MutationObserver and one window message listener across multiple cards and disconnects at refcount zero', async () => {
    const NativeMutationObserver = globalThis.MutationObserver
    let mutationInstances = 0
    let disconnectCalls = 0
    class CountingMutationObserver extends NativeMutationObserver {
      constructor(callback: MutationCallback) {
        super(callback)
        mutationInstances += 1
      }
      override disconnect(): void {
        disconnectCalls += 1
        super.disconnect()
      }
    }
    vi.stubGlobal('MutationObserver', CountingMutationObserver)

    const addListenerSpy = vi.spyOn(window, 'addEventListener')
    const removeListenerSpy = vi.spyOn(window, 'removeEventListener')
    const draftsByCard: Record<string, string> = { c1: '', c2: '', c3: '' }
    const resolveSpies = {
      c1: vi.fn(() => ({
        readState: () => ({ draft: draftsByCard.c1 ?? '', phase: 'plain' }),
        setDraft: (next: string) => { draftsByCard.c1 = next },
      })),
      c2: vi.fn(() => ({
        readState: () => ({ draft: draftsByCard.c2 ?? '', phase: 'plain' }),
        setDraft: (next: string) => { draftsByCard.c2 = next },
      })),
      c3: vi.fn(() => ({
        readState: () => ({ draft: draftsByCard.c3 ?? '', phase: 'plain' }),
        setDraft: (next: string) => { draftsByCard.c3 = next },
      })),
    }

    const renderCard = (id: 'c1' | 'c2' | 'c3', seq: number) => (
      <ExplainWidgetCard
        key={id}
        {...standard}
        {...sessionHooks}
        sessionId={SessionId(`sess-multi-${id}`)}
        callId={id}
        toolName={EXPLAIN_WIDGET_TOOL_NAME}
        phase="result"
        block={{
          kind: 'tool-result',
          seq: SessionSeq(seq),
          time: 1000,
          callId: id,
          name: EXPLAIN_WIDGET_TOOL_NAME,
          args: { get: () => undefined } as never,
          call: { name: EXPLAIN_WIDGET_TOOL_NAME, argsRaw: '{}' },
          callTime: 950,
          content: [{ type: 'text', text: 'ok' }],
          isError: false,
          meta: {
            kind: 'avenlo-explain',
            title: `Card ${id}`,
            html: `<div>Widget ${id}</div>`,
            preferredHeight: 240,
            sizeBytes: 32,
          },
          subCalls: [],
        }}
        useDisclosure={() => ({ expanded: false, setExpanded: () => {}, toggle: () => {} })}
        openFile={() => {}}
        loadImage={Object.assign(async () => '', {})}
        useInput={selector => selector(makeInputState(draftsByCard[id] ?? ''))}
        inputActions={makeInputActions((next) => { draftsByCard[id] = next })}
        t={formatZh}
        resolveConversationTarget={resolveSpies[id]}
      />
    )

    try {
      root = createRoot(container)
      await act(async () => {
        root!.render(
          <div>
            {renderCard('c1', 1)}
            {renderCard('c2', 2)}
            {renderCard('c3', 3)}
          </div>,
        )
      })

      expect(HostThemeStore.subscriberCount()).toBe(3)
      expect(explainFrameMessageRouter.subscriberCount()).toBe(3)
      expect(mutationInstances).toBe(1)
      expect(disconnectCalls).toBe(0)
      const messageAddCalls = addListenerSpy.mock.calls.filter(call => call[0] === 'message')
      expect(messageAddCalls).toHaveLength(1)

      const iframes = Array.from(container.querySelectorAll('iframe'))
      expect(iframes).toHaveLength(3)

      // Post message for c2:0 -> routes ONLY to c2 without touching c1 or c3
      await act(async () => {
        window.dispatchEvent(
          new MessageEvent('message', {
            source: iframes[1]!.contentWindow,
            data: {
              type: EXPLAIN_PROMPT_WIRE_KIND,
              mode: 'fill',
              token: 'c2:0',
              text: '仅路由到第二张卡片',
            },
          }),
        )
      })
      expect(draftsByCard.c2).toBe('仅路由到第二张卡片')
      expect(draftsByCard.c1).toBe('')
      expect(draftsByCard.c3).toBe('')
      expect(resolveSpies.c2).toHaveBeenCalledTimes(1)
      expect(resolveSpies.c1).not.toHaveBeenCalled()
      expect(resolveSpies.c3).not.toHaveBeenCalled()

      // Unmount all 3 cards -> refcount drops to 0, MutationObserver disconnects & window message listener detaches
      const mountedRoot = root
      root = undefined
      await act(async () => {
        mountedRoot.unmount()
      })
      expect(HostThemeStore.subscriberCount()).toBe(0)
      expect(explainFrameMessageRouter.subscriberCount()).toBe(0)
      expect(disconnectCalls).toBe(1)
      const messageRemoveCalls = removeListenerSpy.mock.calls.filter(call => call[0] === 'message')
      expect(messageRemoveCalls).toHaveLength(1)
    } finally {
      addListenerSpy.mockRestore()
      removeListenerSpy.mockRestore()
      vi.unstubAllGlobals()
    }
  })

  it('lazily mounts via IntersectionObserver, keeps offscreen iframes alive within LRU budget, and evicts/resumes beyond N=4', async () => {
    const observedOptions: IntersectionObserverInit[] = []
    const intersectionTriggers = new Map<Element, (isIntersecting: boolean) => void>()
    let disconnectCount = 0

    class MockIntersectionObserver implements IntersectionObserver {
      private readonly callback: IntersectionObserverCallback
      readonly root = null
      readonly rootMargin = EXPLAIN_VIEWPORT_ROOT_MARGIN
      readonly scrollMargin = '0px'
      readonly thresholds = [0]
      constructor(callback: IntersectionObserverCallback, options?: IntersectionObserverInit) {
        this.callback = callback
        if (options !== undefined) observedOptions.push(options)
      }
      observe(target: Element): void {
        intersectionTriggers.set(target, (isIntersecting: boolean) => {
          const rect = target.getBoundingClientRect()
          const entry: IntersectionObserverEntry = {
            boundingClientRect: rect,
            intersectionRatio: isIntersecting ? 1 : 0,
            intersectionRect: rect,
            isIntersecting,
            rootBounds: null,
            target,
            time: 0,
          }
          this.callback([entry], this)
        })
      }
      unobserve(): void {}
      disconnect(): void { disconnectCount += 1 }
      takeRecords(): IntersectionObserverEntry[] { return [] }
    }
    vi.stubGlobal('IntersectionObserver', MockIntersectionObserver)

    const makeCard = (id: string, seq: number, preferredHeight: number) => (
      <ExplainWidgetCard
        key={id}
        {...standard}
        {...sessionHooks}
        sessionId={SessionId('sess-lazy-viewport')}
        callId={id}
        toolName={EXPLAIN_WIDGET_TOOL_NAME}
        phase="result"
        block={{
          kind: 'tool-result',
          seq: SessionSeq(seq),
          time: 1000,
          callId: id,
          name: EXPLAIN_WIDGET_TOOL_NAME,
          args: { get: () => undefined } as never,
          call: { name: EXPLAIN_WIDGET_TOOL_NAME, argsRaw: '{}' },
          callTime: 950,
          content: [{ type: 'text', text: 'ok' }],
          isError: false,
          meta: {
            kind: 'avenlo-explain',
            title: `实验微件 ${id}`,
            summary: 'LRU 保活与休眠恢复',
            html: `<canvas id="anim-${id}"></canvas>`,
            preferredHeight,
            sizeBytes: 40,
          },
          subCalls: [],
        }}
        useDisclosure={() => ({ expanded: false, setExpanded: () => {}, toggle: () => {} })}
        openFile={() => {}}
        loadImage={Object.assign(async () => '', {})}
        useInput={selector => selector(makeInputState(''))}
        inputActions={makeInputActions(() => {})}
        t={formatZh}
        resolveConversationTarget={() => null}
      />
    )

    try {
      const mountRoot = createRoot(container)
      root = mountRoot
      await act(async () => {
        mountRoot.render(
          <div>
            {makeCard('call-lazy-1', 20, 280)}
            {makeCard('call-lazy-2', 21, 240)}
            {makeCard('call-lazy-3', 22, 240)}
            {makeCard('call-lazy-4', 23, 240)}
            {makeCard('call-lazy-5', 24, 240)}
          </div>,
        )
      })

      expect(observedOptions[0]).toEqual({ rootMargin: '400px 0px' })
      const cards = Array.from(container.querySelectorAll<HTMLDivElement>('[data-avenlo-explain-card="ready"]'))
      expect(cards).toHaveLength(5)

      // Initially offscreen before observer reports intersection: zero iframes mounted, placeholders preserve height.
      expect(container.querySelectorAll('iframe')).toHaveLength(0)
      const firstPlaceholder = cards[0]?.querySelector<HTMLDivElement>('[data-avenlo-explain-placeholder]')
      expect(firstPlaceholder?.style.height).toBe('280px')
      expect(explainFrameMessageRouter.subscriberCount()).toBe(0)

      const fireCard = (idx: number, intersecting: boolean): void => {
        const cardEl = cards[idx]
        if (cardEl === undefined) throw new Error('Missing card')
        intersectionTriggers.get(cardEl)?.(intersecting)
      }

      // Card 1 enters viewport -> mounts iframe & reports measuredHeight = 460px
      await act(async () => { fireCard(0, true) })
      const firstIframe = cards[0]?.querySelector('iframe')
      expect(firstIframe).not.toBeNull()
      await act(async () => {
        window.dispatchEvent(
          new MessageEvent('message', {
            source: firstIframe?.contentWindow ?? null,
            data: { type: EXPLAIN_HEIGHT_WIRE_KIND, token: 'call-lazy-1:0', height: 460 },
          }),
        )
      })
      expect(firstIframe?.style.height).toBe('460px')

      // Card 1 scrolls out of viewport while within N=4 budget -> SAME iframe stays alive in DOM!
      await act(async () => { fireCard(0, false) })
      expect(cards[0]?.querySelector('iframe')).toBe(firstIframe)
      expect(explainFramePool.activeCount('sess-lazy-viewport')).toBe(1)

      // Cards 2, 3, 4 enter and leave viewport -> all 4 remain mounted in LRU pool!
      await act(async () => { fireCard(1, true) })
      await act(async () => { fireCard(1, false) })
      await act(async () => { fireCard(2, true) })
      await act(async () => { fireCard(2, false) })
      await act(async () => { fireCard(3, true) })
      await act(async () => { fireCard(3, false) })
      expect(container.querySelectorAll('iframe')).toHaveLength(4)
      expect(explainFramePool.activeCount('sess-lazy-viewport')).toBe(MAX_ACTIVE_FRAMES_PER_SESSION)

      // Pin Card 1 via fullscreen lab -> Card 1 becomes pinned=true, so Card 5 entering must evict Card 2 instead!
      const card1ExpandBtn = cards[0]?.querySelector<HTMLButtonElement>('[data-avenlo-explain-expand]')
      await act(async () => { card1ExpandBtn?.click() })
      expect(explainFramePool.get('sess-lazy-viewport:call-lazy-1')?.pinned).toBe(true)

      await act(async () => { fireCard(4, true) })
      expect(explainFramePool.activeCount('sess-lazy-viewport')).toBe(4)
      expect(cards[0]?.querySelector('iframe')).toBe(firstIframe)
      expect(cards[1]?.querySelector('iframe')).toBeNull()

      const sleptRegion = cards[1]?.querySelector<HTMLDivElement>('[data-avenlo-explain-slept]')
      expect(sleptRegion).not.toBeNull()
      expect(sleptRegion?.style.height).toBe('240px')
      expect(sleptRegion?.textContent).toContain('休眠以节省内存 · 点击恢复')

      // Close Card 1 fullscreen lab -> unpins Card 1 (now most recently pinned/active), click resume on Card 2 -> evicts Card 3!
      const card1CollapseBtn = cards[0]?.querySelector<HTMLButtonElement>('[data-avenlo-explain-collapse]')
      await act(async () => { card1CollapseBtn?.click() })

      const resumeBtn = sleptRegion?.querySelector('button')
      expect(resumeBtn).not.toBeNull()
      await act(async () => { resumeBtn?.click() })
      expect(cards[1]?.querySelector('iframe')).not.toBeNull()
      expect(cards[2]?.querySelector('[data-avenlo-explain-slept]')).not.toBeNull()
      expect(explainFramePool.activeCount('sess-lazy-viewport')).toBe(4)

      root = undefined
      await act(async () => { mountRoot.unmount() })
      expect(disconnectCount).toBe(5)
      expect(explainFramePool.activeCount()).toBe(0)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('enforces ExplainFrameLruPool per-session (4) and global (10) caps while never evicting inViewport or pinned frames', () => {
    const pool = new ExplainFrameLruPool()
    const evicted: string[] = []
    for (let i = 1; i <= 11; i += 1) {
      const sess = `sess-${String(Math.ceil(i / 3))}`
      const key = `${sess}:c${String(i)}`
      pool.touch({
        key,
        sessionId: sess,
        inViewport: i === 1,
        pinned: i === 2,
        now: i * 100,
        onEvict: () => { evicted.push(key) },
      })
    }
    expect(pool.activeCount()).toBe(MAX_ACTIVE_FRAMES_GLOBAL)
    // Entry 1 (inViewport) and Entry 2 (pinned) were protected, so Entry 3 (oldest unpinned offscreen) was evicted!
    expect(evicted).toEqual(['sess-1:c3'])
    expect(pool.isMounted('sess-1:c1')).toBe(true)
    expect(pool.isMounted('sess-1:c2')).toBe(true)
    expect(pool.isMounted('sess-1:c3')).toBe(false)
  })

  it('relays height, prompt, error, and reaction through buildExplainShellDoc while dropping unknown kinds', () => {
    const shellDoc = buildExplainShellDoc({
      innerDoc: '<!doctype html><html><body>ok</body></html>',
      token: 'tok-shell-relay',
      colorScheme: 'light',
    })
    const relayCode = shellDoc.match(/<script>([\s\S]*?)<\/script>/)?.[1]
    if (relayCode === undefined) throw new Error('Expected shell relay script')

    const innerWin = { postMessage: vi.fn() }
    const parentWin = { postMessage: vi.fn() }
    const messageHandlers: Array<(event: { source: unknown; data: unknown }) => void> = []
    const fakeWindow = {
      parent: parentWin,
      addEventListener: (type: string, cb: (event: { source: unknown; data: unknown }) => void) => {
        if (type === 'message') messageHandlers.push(cb)
      },
    }
    const fakeInnerEl = { contentWindow: innerWin, addEventListener: () => {} }
    const fakeDoc = {
      getElementById: (id: string) => (id === 'avenlo-explain-inner' ? fakeInnerEl : null),
      currentScript: { parentNode: { removeChild: vi.fn() } },
    }
    const shellActivation = { isActive: true }
    runInlineBridge(relayCode, {
      window: fakeWindow,
      document: fakeDoc,
      navigator: { userActivation: shellActivation },
    })
    const relayHandler = messageHandlers[0]
    if (relayHandler === undefined) throw new Error('Expected shell message handler')

    const allowedPayloads = [
      { type: EXPLAIN_HEIGHT_WIRE_KIND, token: 'tok-shell-relay', height: 320 },
      { type: EXPLAIN_PROMPT_WIRE_KIND, token: 'tok-shell-relay', mode: 'fill', text: 'hi' },
      { type: EXPLAIN_ERROR_WIRE_KIND, token: 'tok-shell-relay', sourceKind: 'error', message: 'boom' },
      { type: EXPLAIN_REACTION_WIRE_KIND, token: 'tok-shell-relay', kind: 'aha', topic: '二分查找' },
      { type: EXPLAIN_STATE_WIRE_KIND, token: 'tok-shell-relay', summary: 'step=2' },
    ]
    for (const payload of allowedPayloads) {
      relayHandler({ source: innerWin, data: payload })
    }
    expect(parentWin.postMessage).toHaveBeenCalledTimes(5)

    // Parent -> inner measure trigger forwards cleanly
    relayHandler({ source: parentWin, data: { type: EXPLAIN_MEASURE_WIRE_KIND } })
    expect(innerWin.postMessage).toHaveBeenCalledWith({ type: EXPLAIN_MEASURE_WIRE_KIND }, '*')

    // Unknown wire type or untrusted event.source must be dropped; shell always stamps its own token.
    relayHandler({ source: innerWin, data: { type: 'avenlo-explain:evil', token: 'tok-shell-relay' } })
    relayHandler({ source: {}, data: { type: EXPLAIN_REACTION_WIRE_KIND, token: 'tok-shell-relay', kind: 'aha', topic: 'x' } })
    expect(parentWin.postMessage).toHaveBeenCalledTimes(5)

    // Even if untrusted inner iframe sends a spoofed token, shell ignores it and stamps 'tok-shell-relay'.
    relayHandler({ source: innerWin, data: { type: EXPLAIN_REACTION_WIRE_KIND, token: 'wrong-token', kind: 'aha', topic: 'x' } })
    expect(parentWin.postMessage).toHaveBeenLastCalledWith(
      expect.objectContaining({ type: EXPLAIN_REACTION_WIRE_KIND, token: 'tok-shell-relay', kind: 'aha', topic: 'x' }),
      '*',
    )
  })

  it('allows reportReaction inside async callbacks within 5s of a trusted gesture while blocking unsolicited or expired calls', () => {
    vi.useFakeTimers()
    try {
      const innerDoc = buildExplainFrameDoc({
        html: '<div>Async Lab</div>',
        theme: { vars: {}, colorScheme: 'light' },
      })
      const bridgeCode = innerDoc.match(/<script>([\s\S]*?)<\/script>/)?.[1]
      if (bridgeCode === undefined) throw new Error('Expected bridge script')

      const docListeners = new Map<string, Array<{ cb: (ev: { isTrusted: boolean }) => void; opts: unknown }>>()
      const fakeParent = { postMessage: vi.fn() }
      const fakeActivation = { isActive: false }
      const fakeWin: {
        parent: typeof fakeParent
        addEventListener: () => void
        avenloExplain?: {
          fillPrompt(text: string): boolean
          reportReaction(payload: unknown): boolean
        }
      } = {
        parent: fakeParent,
        addEventListener: () => {},
      }
      const fakeDoc = {
        documentElement: document.createElement('html'),
        body: document.createElement('body'),
        addEventListener: (type: string, cb: (ev: { isTrusted: boolean }) => void, opts: unknown) => {
          const list = docListeners.get(type) ?? []
          list.push({ cb, opts })
          docListeners.set(type, list)
        },
        currentScript: { parentNode: { removeChild: vi.fn() } },
      }
      const execBridge = (
        win: typeof fakeWin,
        par: typeof fakeParent,
        doc: typeof fakeDoc,
        nav: { userActivation?: typeof fakeActivation },
      ): void => {
        runInNewContext(bridgeCode, { window: win, parent: par, document: doc, navigator: nav, Date })
      }
      execBridge(fakeWin, fakeParent, fakeDoc, { userActivation: fakeActivation })

      // Passive capture listeners installed for all 5 gesture events.
      for (const evt of ['pointerdown', 'keydown', 'click', 'input', 'change']) {
        const entry = docListeners.get(evt)?.[0]
        expect(entry, evt).toBeDefined()
        expect(entry?.opts).toEqual({ capture: true, passive: true })
      }

      // 1. Blocked on load with zero interaction.
      expect(fakeWin.avenloExplain?.reportReaction({ kind: 'explored', topic: 'load' })).toBe(false)
      // 2. Untrusted synthetic event must NOT unlock reactions.
      docListeners.get('click')?.[0]?.cb({ isTrusted: false })
      expect(fakeWin.avenloExplain?.reportReaction({ kind: 'explored', topic: 'synthetic' })).toBe(false)
      expect(fakeParent.postMessage).not.toHaveBeenCalled()

      // 3. Trusted gesture unlocks async reportReaction within 5000ms even when userActivation.isActive is false.
      docListeners.get('pointerdown')?.[0]?.cb({ isTrusted: true })
      vi.advanceTimersByTime(1_200)
      expect(fakeWin.avenloExplain?.reportReaction({ kind: 'aha', topic: 'async-step' })).toBe(true)
      expect(fakeParent.postMessage).toHaveBeenCalledTimes(1)
      // Prompt relay stays strictly gated on synchronous userActivation.isActive.
      expect(fakeWin.avenloExplain?.fillPrompt('should remain blocked')).toBe(false)

      // 4. Expires after 5000ms since last trusted gesture.
      vi.advanceTimersByTime(3_801)
      expect(fakeWin.avenloExplain?.reportReaction({ kind: 'aha', topic: 'expired' })).toBe(false)
      expect(fakeParent.postMessage).toHaveBeenCalledTimes(1)

      // 5. Same behavior when navigator.userActivation is absent.
      const noUaParent = { postMessage: vi.fn() }
      const noUaListeners = new Map<string, Array<(ev: { isTrusted: boolean }) => void>>()
      const noUaWin: typeof fakeWin = { parent: noUaParent, addEventListener: () => {} }
      const noUaDoc = {
        documentElement: document.createElement('html'),
        body: document.createElement('body'),
        addEventListener: (type: string, cb: (ev: { isTrusted: boolean }) => void) => {
          const list = noUaListeners.get(type) ?? []
          list.push(cb)
          noUaListeners.set(type, list)
        },
        currentScript: { parentNode: { removeChild: vi.fn() } },
      }
      execBridge(noUaWin, noUaParent, noUaDoc, {})
      expect(noUaWin.avenloExplain?.reportReaction({ kind: 'explored', topic: 'no-ua-load' })).toBe(false)
      noUaListeners.get('keydown')?.[0]?.({ isTrusted: true })
      expect(noUaWin.avenloExplain?.reportReaction({ kind: 'explored', topic: 'no-ua-async' })).toBe(true)
      expect(noUaParent.postMessage).toHaveBeenCalledTimes(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it('gates reportReaction on userActivation & <=32 char topic, enforces ReactionRateGate, and emits decoupled reactions', async () => {
    const innerDoc = buildExplainFrameDoc({
      html: '<div>Lab</div>',
      theme: { vars: {}, colorScheme: 'light' },
    })
    const bridgeCode = innerDoc.match(/<script>([\s\S]*?)<\/script>/)?.[1]
    if (bridgeCode === undefined) throw new Error('Expected bridge script')

    const fakeParent = { postMessage: vi.fn() }
    const fakeActivation = { isActive: false }
    const fakeWin: {
      parent: typeof fakeParent
      addEventListener: () => void
      avenloExplain?: {
        reportReaction(payload: unknown): boolean
      }
    } = {
      parent: fakeParent,
      addEventListener: () => {},
    }
    const fakeDoc = {
      documentElement: document.createElement('html'),
      body: document.createElement('body'),
      currentScript: { parentNode: { removeChild: vi.fn() } },
    }
    runInlineBridge(bridgeCode, {
      window: fakeWin,
      parent: fakeParent,
      document: fakeDoc,
      navigator: { userActivation: fakeActivation },
    })

    // 1. Blocked without userActivation
    expect(fakeWin.avenloExplain?.reportReaction({ kind: 'explored', topic: '参数滑块' })).toBe(false)
    expect(fakeParent.postMessage).not.toHaveBeenCalled()

    // 2. Rejects >32 char topic and invalid kind even with userActivation
    fakeActivation.isActive = true
    expect(fakeWin.avenloExplain?.reportReaction({
      kind: 'aha',
      topic: 'T'.repeat(MAX_EXPLAIN_REACTION_TOPIC_CHARS + 1),
    })).toBe(false)
    expect(fakeWin.avenloExplain?.reportReaction({ kind: 'unknown', topic: '二分查找' })).toBe(false)
    expect(fakeParent.postMessage).not.toHaveBeenCalled()

    // 3. Valid reaction posts exact wire payload without exposing any correlation token inside the inner iframe
    expect(innerDoc).not.toContain('tok-rx')
    expect(fakeWin.avenloExplain?.reportReaction({
      kind: 'aha',
      topic: '慢启动阈值',
      detail: '滑块调到 cwnd=16 看懂了拐点',
    })).toBe(true)
    expect(fakeParent.postMessage).toHaveBeenCalledWith(
      {
        type: EXPLAIN_REACTION_WIRE_KIND,
        kind: 'aha',
        topic: '慢启动阈值',
        detail: '滑块调到 cwnd=16 看懂了拐点',
      },
      '*',
    )

    // 4. Parent validateExplainFrameMessage strips C0 chars & rejects topic > 32 or detail > 160
    const dummySource = {} as MessageEventSource
    expect(validateExplainFrameMessage(
      {
        source: dummySource,
        data: {
          type: EXPLAIN_REACTION_WIRE_KIND,
          token: 'tok-rx',
          kind: 'confused',
          topic: '快恢复\u0000阶段',
          detail: '为什么没有归零',
        },
      },
      dummySource,
      'tok-rx',
    )).toEqual({
      kind: 'reaction',
      reactionKind: 'confused',
      topic: '快恢复阶段',
      detail: '为什么没有归零',
    })
    expect(validateExplainFrameMessage(
      {
        source: dummySource,
        data: { type: EXPLAIN_REACTION_WIRE_KIND, token: 'tok-rx', kind: 'aha', topic: 'X'.repeat(33) },
      },
      dummySource,
      'tok-rx',
    )).toBeNull()

    // 5. ReactionRateGate: 2000ms interval + 15000ms (kind, topic) dedup
    const gate = new ReactionRateGate()
    expect(gate.tryAcquire('explored', 'step-1', 1_000)).toBe(true)
    expect(gate.tryAcquire('aha', 'step-2', 2_500)).toBe(false)
    expect(gate.tryAcquire('explored', 'step-1', 4_000)).toBe(false)
    expect(gate.tryAcquire('aha', 'step-2', 4_000)).toBe(true)
    expect(gate.tryAcquire('explored', 'step-1', 16_500)).toBe(true)

    // 6. Full plugin injection emits BOTH Cordis 'avenlo/explain-reaction' AND window CustomEvent('avenlo-explain:reaction')
    const ctx = new Context()
    ctx.provide('locale', new LocaleRuntime(ctx))
    ctx.provide('uiConversation', { events: { register: () => () => {} } } as never)
    await ctx.plugin(SlotRegistry)
    ctx.slots.register({
      name: 'root',
      children: {
        'conversation.chat.node': { kind: 'keyed', scope: 'session' },
        'tool.call.toolview': { kind: 'keyed', scope: 'session' },
      },
    } as never, () => null)

    const cordisReceived: ExplainReactionEvent[] = []
    const domReceived: ExplainReactionEvent[] = []
    ctx.on('avenlo/explain-reaction', (ev) => { cordisReceived.push(ev) })
    const onDomReaction = (ev: Event): void => {
      domReceived.push((ev as CustomEvent<ExplainReactionEvent>).detail)
    }
    window.addEventListener(EXPLAIN_REACTION_WIRE_KIND, onDomReaction)

    try {
      const fiber = await ctx.plugin(explainUi)
      const entry = ctx.slots.entriesOfSlot('conversation.chat.node')
        .find(item => item.component === ExplainWidgetCard)
      const injectFn = entry?.inject
      const injected = typeof injectFn === 'function'
        ? Reflect.apply(injectFn, undefined, [SessionId('sess-rx-bus')]) as explainUi.ExplainCardInjected
        : undefined
      const injectedOnReaction = injected?.onReaction
      expect(injectedOnReaction).toBeTypeOf('function')
      if (injectedOnReaction === undefined) {
        throw new Error('expected injected.onReaction')
      }

      const mountRoot = createRoot(container)
      root = mountRoot
      await act(async () => {
        mountRoot.render(
          <ExplainWidgetCard
            {...standard}
            {...sessionHooks}
            sessionId={SessionId('sess-rx-bus')}
            callId="call-rx-1"
            toolName={EXPLAIN_WIDGET_TOOL_NAME}
            phase="result"
            block={{
              kind: 'tool-result',
              seq: SessionSeq(30),
              time: 1000,
              callId: 'call-rx-1',
              name: EXPLAIN_WIDGET_TOOL_NAME,
              args: { get: () => undefined } as never,
              call: { name: EXPLAIN_WIDGET_TOOL_NAME, argsRaw: '{}' },
              callTime: 950,
              content: [{ type: 'text', text: 'ok' }],
              isError: false,
              meta: {
                kind: 'avenlo-explain',
                title: 'B+ 树分裂实验台',
                html: '<div>B+Tree</div>',
                sizeBytes: 32,
              },
              subCalls: [],
            }}
            useDisclosure={() => ({ expanded: false, setExpanded: () => {}, toggle: () => {} })}
            openFile={() => {}}
            loadImage={Object.assign(async () => '', {})}
            useInput={selector => selector(makeInputState(''))}
            inputActions={makeInputActions(() => {})}
            t={formatZh}
            resolveConversationTarget={() => null}
            onReaction={injectedOnReaction}
          />,
        )
      })

      const iframe = container.querySelector('iframe')
      await act(async () => {
        window.dispatchEvent(
          new MessageEvent('message', {
            source: iframe?.contentWindow ?? null,
            data: {
              type: EXPLAIN_REACTION_WIRE_KIND,
              token: 'call-rx-1:0',
              kind: 'aha',
              topic: '叶子节点分裂',
              detail: '阶数 m=4 推演通过',
            },
          }),
        )
      })

      expect(cordisReceived).toHaveLength(1)
      expect(domReceived).toHaveLength(1)
      expect(cordisReceived[0]).toMatchObject({
        sessionId: SessionId('sess-rx-bus'),
        callId: 'call-rx-1',
        title: 'B+ 树分裂实验台',
        kind: 'aha',
        topic: '叶子节点分裂',
        detail: '阶数 m=4 推演通过',
      })
      expect(domReceived[0]).toEqual(cordisReceived[0])
      await fiber.dispose()
    } finally {
      window.removeEventListener(EXPLAIN_REACTION_WIRE_KIND, onDomReaction)
      await ctx.fiber.dispose()
    }
  })

  it('captures pre-body error/unhandledrejection (max 5 unique), stages fix prompt via pendingSend preview, and keeps single iframe across lossless fullscreen', async () => {
    // 1. Verify iframe-side error & unhandledrejection listener deduplication and 5-report cap without userActivation
    const docSource = buildExplainFrameDoc({
      html: '<script>boom()</script>',
      theme: { vars: {}, colorScheme: 'light' },
    })
    const bridgeCode = docSource.match(/<script>([\s\S]*?)<\/script>/)?.[1]
    if (bridgeCode === undefined) throw new Error('Expected bridge script')

    const handlers = new Map<string, (ev: Record<string, unknown>) => void>()
    const fakeParent = { postMessage: vi.fn() }
    const fakeWin = {
      parent: fakeParent,
      addEventListener: (type: string, cb: (ev: Record<string, unknown>) => void) => {
        handlers.set(type, cb)
      },
    }
    const fakeDoc = {
      documentElement: document.createElement('html'),
      body: document.createElement('body'),
      currentScript: { parentNode: { removeChild: vi.fn() } },
    }
    runInlineBridge(bridgeCode, {
      window: fakeWin,
      parent: fakeParent,
      document: fakeDoc,
      navigator: { userActivation: { isActive: false } },
    })

    const onErr = handlers.get('error')
    const onReject = handlers.get('unhandledrejection')
    if (onErr === undefined || onReject === undefined) throw new Error('Expected error listeners')

    // Duplicate error at same line/col fires once; 7 distinct errors cap at 5 reports
    onErr({ message: 'ReferenceError: boom is not defined', lineno: 12, colno: 4, error: { stack: 'at L12' } })
    onErr({ message: 'ReferenceError: boom is not defined', lineno: 12, colno: 4, error: { stack: 'at L12' } })
    expect(fakeParent.postMessage).toHaveBeenCalledTimes(1)

    onReject({ reason: new Error('Async step failed') })
    for (let i = 1; i <= 6; i += 1) {
      onErr({ message: `Err ${String(i)} ${'x'.repeat(450)}`, lineno: i, colno: 1, error: { stack: 's'.repeat(900) } })
    }
    expect(fakeParent.postMessage).toHaveBeenCalledTimes(5)
    const fifthPayload = fakeParent.postMessage.mock.calls[4]?.[0] as { message: string; stack: string }
    expect(fifthPayload.message.length).toBeLessThanOrEqual(400)
    expect(fifthPayload.stack.length).toBeLessThanOrEqual(800)

    // 2. Mount ExplainWidgetCard -> verify lossless fullscreen lab + frozen height + Escape focus + error fix pendingSend bar
    const sendPromptSpy = vi.fn(async (_text: string) => ({ ok: true as const }))
    const mountRoot = createRoot(container)
    root = mountRoot
    await act(async () => {
      mountRoot.render(
        <ExplainWidgetCard
          {...standard}
          {...sessionHooks}
          sessionId={SessionId('sess-lab-err')}
          callId="call-lab-1"
          toolName={EXPLAIN_WIDGET_TOOL_NAME}
          phase="result"
          block={{
            kind: 'tool-result',
            seq: SessionSeq(40),
            time: 1000,
            callId: 'call-lab-1',
            name: EXPLAIN_WIDGET_TOOL_NAME,
            args: { get: () => undefined } as never,
            call: { name: EXPLAIN_WIDGET_TOOL_NAME, argsRaw: '{}' },
            callTime: 950,
            content: [{ type: 'text', text: 'ok' }],
            isError: false,
            meta: {
              kind: 'avenlo-explain',
              title: '红黑树旋转实验台',
              summary: '点击左旋或右旋观察染色平衡',
              html: '<div id="rbt">RBTree</div>',
              preferredHeight: 320,
              sizeBytes: 48,
            },
            subCalls: [],
          }}
          useDisclosure={() => ({ expanded: false, setExpanded: () => {}, toggle: () => {} })}
          openFile={() => {}}
          loadImage={Object.assign(async () => '', {})}
          useInput={selector => selector(makeInputState(''))}
          inputActions={makeInputActions(() => {})}
          t={formatZh}
          resolveConversationTarget={() => null}
          sendPrompt={sendPromptSpy}
        />,
      )
    })

    const iframeBefore = container.querySelector('iframe')
    const stageEl = container.querySelector<HTMLDivElement>('[data-avenlo-explain-stage]')
    const expandBtn = container.querySelector<HTMLButtonElement>('[data-avenlo-explain-expand]')
    expect(iframeBefore).not.toBeNull()
    expect(iframeBefore?.style.height).toBe('320px')

    const showPopoverSpy = vi.fn()
    const hidePopoverSpy = vi.fn()
    if (stageEl !== null) {
      Object.defineProperty(stageEl, 'showPopover', { configurable: true, value: showPopoverSpy })
      Object.defineProperty(stageEl, 'hidePopover', { configurable: true, value: hidePopoverSpy })
    }

    // Expand fullscreen lab -> SAME iframe instance, popover="manual" + showPopover(), height updates frozen
    await act(async () => { expandBtn?.click() })
    const iframeDuringExpand = container.querySelector('iframe')
    expect(iframeDuringExpand).toBe(iframeBefore)
    expect(stageEl?.getAttribute('popover')).toBe('manual')
    expect(stageEl?.getAttribute('data-avenlo-explain-stage')).toBe('expanded')
    expect(showPopoverSpy).toHaveBeenCalledTimes(1)

    await act(async () => {
      window.dispatchEvent(
        new MessageEvent('message', {
          source: iframeBefore?.contentWindow ?? null,
          data: { type: EXPLAIN_HEIGHT_WIRE_KIND, token: 'call-lab-1:0', height: 690 },
        }),
      )
    })

    // Fullscreen lab toolbar exposes the overflow export/source menu inside the expanded stage
    const labMoreBtn = stageEl?.querySelector<HTMLButtonElement>('[data-avenlo-explain-more]')
    expect(labMoreBtn).not.toBeNull()
    expect(labMoreBtn?.getAttribute('aria-expanded')).toBe('false')
    await act(async () => { labMoreBtn?.click() })
    expect(labMoreBtn?.getAttribute('aria-expanded')).toBe('true')
    const openMenus = document.body.querySelectorAll('[role="menu"]')
    expect(openMenus.length).toBe(1)
    expect(stageEl?.contains(openMenus[0] ?? null)).toBe(true)
    const labExportItem = Array.from(openMenus[0]?.querySelectorAll<HTMLButtonElement>('button[role="menuitem"]') ?? [])
      .find(item => item.textContent === zh.exportStandaloneHtml)
    expect(labExportItem).toBeDefined()
    expect(labExportItem?.disabled).toBe(false)
    const labSourceItem = Array.from(openMenus[0]?.querySelectorAll<HTMLButtonElement>('button[role="menuitem"]') ?? [])
      .find(item => item.textContent === zh.showSource)
    expect(labSourceItem).toBeDefined()
    await act(async () => { labSourceItem?.click() })
    expect(container.querySelector(`section[aria-label="${zh.sourceRegionLabel}"]`)?.textContent).toContain('<div id="rbt">RBTree</div>')
    await act(async () => { labMoreBtn?.click() })
    const labHideSourceItem = Array.from(stageEl?.querySelectorAll<HTMLButtonElement>('button[role="menuitem"]') ?? [])
      .find(item => item.textContent === zh.hideSource)
    expect(labHideSourceItem).toBeDefined()
    await act(async () => { labHideSourceItem?.click() })
    expect(container.querySelector(`section[aria-label="${zh.sourceRegionLabel}"]`)).toBeNull()

    // Press Escape -> closes fullscreen, calls hidePopover(), preserves SAME iframe & frozen 320px inline height, restores focus!
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    })
    const iframeAfterCollapse = container.querySelector('iframe')
    expect(iframeAfterCollapse).toBe(iframeBefore)
    expect(stageEl?.getAttribute('data-avenlo-explain-stage')).toBe('inline')
    expect(hidePopoverSpy).toHaveBeenCalledTimes(1)
    expect(iframeAfterCollapse?.style.height).toBe('320px')
    expect(document.activeElement).toBe(expandBtn)

    // Runtime error arrives -> shows error banner & "让搭子修复演示" stages buildExplainFixPrompt into pendingSend confirmation bar!
    await act(async () => {
      window.dispatchEvent(
        new MessageEvent('message', {
          source: iframeBefore?.contentWindow ?? null,
          data: {
            type: EXPLAIN_ERROR_WIRE_KIND,
            token: 'call-lab-1:0',
            sourceKind: 'error',
            message: 'TypeError: Cannot read properties of null (reading "left")',
            line: 24,
            col: 8,
          },
        }),
      )
    })

    const errorBanner = container.querySelector('[data-avenlo-explain-error-banner]')
    expect(errorBanner).not.toBeNull()
    expect(errorBanner?.textContent).toContain('TypeError')
    const fixBtn = container.querySelector<HTMLButtonElement>('[data-avenlo-explain-fix]')
    expect(fixBtn?.textContent).toBe('让搭子修复演示')

    await act(async () => { fixBtn?.click() })
    // Never bypasses confirmation!
    expect(sendPromptSpy).not.toHaveBeenCalled()
    const confirmBar = container.querySelector('[data-avenlo-explain-confirm]')
    expect(confirmBar).not.toBeNull()
    const expectedPrompt = buildExplainFixPrompt(
      { title: '红黑树旋转实验台' },
      [{ sourceKind: 'error', message: 'TypeError: Cannot read properties of null (reading "left")', line: 24, col: 8 }],
    )
    expect(expectedPrompt.length).toBeLessThanOrEqual(MAX_EXPLAIN_PROMPT_CHARS)
    expect(confirmBar?.textContent).toContain('红黑树旋转实验台')
    expect(confirmBar?.textContent).toContain('avenlo_explain_widget')

    // Runtime error banner exposes full error text via tooltip title for ellipsized single-line detail
    const errorDetailSpan = errorBanner?.querySelector<HTMLSpanElement>('span[title]')
    expect(errorDetailSpan?.getAttribute('title')).toBe(
      zh.runtimeErrorBanner.replace('{message}', 'TypeError: Cannot read properties of null (reading "left")'),
    )

    // Two-step reset in the overflow More menu clears runtimeErrors banner
    const moreBtn = container.querySelector<HTMLButtonElement>('[data-avenlo-explain-more]')
    await act(async () => { moreBtn?.click() })
    const findResetItem = (): HTMLButtonElement | undefined =>
      Array.from(document.body.querySelectorAll<HTMLButtonElement>('button[role="menuitem"]'))
        .find(b => b.textContent === zh.resetWidget || b.textContent === zh.resetWidgetConfirm)
    await act(async () => { findResetItem()?.click() })
    expect(findResetItem()?.textContent).toBe(zh.resetWidgetConfirm)
    expect(container.querySelector('[data-avenlo-explain-error-banner]')).not.toBeNull()
    await act(async () => { findResetItem()?.click() })
    expect(container.querySelector('[data-avenlo-explain-error-banner]')).toBeNull()
  })

  it('folds explainWidgetDefinition across preparing/start/result with groupTree:"turn" and renders ExplainToolRow 1-line receipts', async () => {
    const emptyReader = { previous: () => undefined }
    const openLocation = {
      kind: 'step' as const,
      turn: { turn: 1, start: undefined, end: undefined, status: 'open' as const, steps: [], data: { get: () => undefined, source: unboundSlotHook } },
      step: { turn: 1, step: 1, start: undefined, end: undefined, status: 'open' as const, data: { get: () => undefined, source: unboundSlotHook } },
    }

    // 1. Unrelated tools return null; avenlo_explain_widget matches WITHOUT exclusive:true
    expect(explainWidgetDefinition.match({
      type: 'tool/call',
      seq: SessionSeq(10),
      time: 100,
      data: { callId: 'c-other' as never, name: 'bash', arguments: '{}', turn: 1, step: 1 },
    })).toBeNull()

    const prepEvent = {
      type: 'assistant/live-chunk' as const,
      seq: SessionSeq(11),
      time: 110,
      data: {
        attemptId: 'att-1' as never,
        turn: 1,
        step: 1,
        chunk: { type: 'tool-call-delta' as const, index: 0, id: 'c-exp-1' as never, name: EXPLAIN_WIDGET_TOOL_NAME, argumentsDelta: '{"title":' },
      },
    }
    const prepMatchResult = explainWidgetDefinition.match(prepEvent)
    expect(prepMatchResult).toEqual({ id: 'c-exp-1', role: 'start' })
    expect(prepMatchResult?.exclusive).toBeUndefined()

    const prepMatch = { event: prepEvent, role: 'start' as const, location: openLocation }
    const baseCtx = {
      key: '14:avenlo-explainc-exp-1',
      kind: EXPLAIN_CHAT_NODE_KIND,
      id: 'c-exp-1',
      matches: [prepMatch],
      start: prepMatch,
      state: undefined,
      current: new Map(),
    }
    const state1 = explainWidgetDefinition.start(baseCtx, prepMatch, emptyReader)
    const node1 = explainWidgetDefinition.buildViewNode?.({ ...baseCtx, state: state1 })
    expect(node1).toMatchObject({
      key: '14:avenlo-explainc-exp-1',
      kind: EXPLAIN_CHAT_NODE_KIND,
      target: 'chat',
      anchorSeq: SessionSeq(11),
      groupTree: 'turn',
      visibility: 'visible',
      data: { call: { phase: 'preparing', callId: 'c-exp-1' } },
    })

    // 2. tool/call transitions to phase:'start' while preserving context.key and anchorSeq = start.event.seq
    const callEvent = {
      type: 'tool/call' as const,
      seq: SessionSeq(12),
      time: 120,
      data: {
        callId: 'c-exp-1' as never,
        name: EXPLAIN_WIDGET_TOOL_NAME,
        arguments: JSON.stringify({ title: 'Docker 网络桥接实验台', html: '<div>veth</div>' }),
        turn: 1,
        step: 1,
      },
    }
    expect(explainWidgetDefinition.match(callEvent)).toEqual({ id: 'c-exp-1', role: 'start' })
    const callMatch = { event: callEvent, role: 'start' as const, location: openLocation }
    const state2 = explainWidgetDefinition.update(
      { ...baseCtx, matches: [prepMatch, callMatch], state: state1 },
      callMatch,
    )
    const node2 = explainWidgetDefinition.buildViewNode?.({
      ...baseCtx,
      start: callMatch,
      matches: [prepMatch, callMatch],
      state: state2,
      current: new Map([['chat', node1 ?? null]]),
    })
    expect(node2).toMatchObject({
      key: '14:avenlo-explainc-exp-1',
      anchorSeq: SessionSeq(12),
      groupTree: 'turn',
      data: { call: { phase: 'start', callId: 'c-exp-1' } },
    })

    // 3. tool/result transitions to settled result with durable meta
    const resultEvent = {
      type: 'tool/result' as const,
      seq: SessionSeq(15),
      time: 150,
      surfaceOp: 'append' as const,
      data: {
        turn: 1,
        step: 1,
        message: {
          role: 'tool' as const,
          id: 'msg-tool-1' as never,
          toolCallId: 'c-exp-1' as never,
          source: { kind: 'tool' as const, callId: 'c-exp-1' as never },
          content: [{ type: 'text' as const, text: 'rendered' }],
          isError: false,
        },
        meta: {
          kind: 'avenlo-explain',
          title: 'Docker 网络桥接实验台',
          summary: '切换容器命名空间观察 veth pair 与 docker0 转发路径，支持双行标题简介展示',
          html: '<div id="docker-net">veth0 <-> docker0</div>',
          preferredHeight: 420,
          sizeBytes: 64,
        },
      },
    }
    expect(explainWidgetDefinition.match(resultEvent)).toEqual({ id: 'c-exp-1', role: 'update' })
    const resultMatch = { event: resultEvent, role: 'update' as const, location: openLocation }
    const state3 = explainWidgetDefinition.update(
      { ...baseCtx, start: callMatch, matches: [prepMatch, callMatch, resultMatch], state: state2 },
      resultMatch,
    )
    const settledNode = explainWidgetDefinition.buildViewNode?.({
      ...baseCtx,
      start: callMatch,
      matches: [prepMatch, callMatch, resultMatch],
      state: state3,
      current: new Map([['chat', node2 ?? null]]),
    })
    if (settledNode === null || settledNode === undefined) throw new Error('Expected settled chat node')
    expect(settledNode).toMatchObject({
      key: '14:avenlo-explainc-exp-1',
      anchorSeq: SessionSeq(12),
      groupTree: 'turn',
      visibility: 'visible',
    })

    // 4. Render ExplainWidgetCard via ChatNode<'avenlo-explain'> props and verify inspectCall via secondary menu
    const inspectCallSpy = vi.fn()
    const mountRoot = createRoot(container)
    root = mountRoot
    await act(async () => {
      mountRoot.render(
        <div>
          <ExplainWidgetCard
            {...standard}
            {...sessionHooks}
            sessionId={SessionId('sess-chat-node')}
            node={settledNode as never}
            openFile={() => {}}
            inspectCall={inspectCallSpy}
            inspectRequest={undefined}
            forkAt={() => {}}
            loadImage={Object.assign(async () => '', {})}
            useTurnData={() => undefined}
            useDisclosure={() => ({ expanded: false, setExpanded: () => {}, toggle: () => {} })}
            useGroupAction={() => ({ current: null })}
            usePresentation={(): never => { throw new Error('unused') }}
            useInput={selector => selector(makeInputState(''))}
            inputActions={makeInputActions(() => {})}
            t={formatZh}
            resolveConversationTarget={() => null}
          />
          <ExplainToolRow
            {...standard}
            {...sessionHooks}
            sessionId={SessionId('sess-chat-node')}
            callId="c-exp-1"
            toolName={EXPLAIN_WIDGET_TOOL_NAME}
            phase="result"
            block={{
              kind: 'tool-result',
              seq: SessionSeq(15),
              time: 150,
              callId: 'c-exp-1',
              name: EXPLAIN_WIDGET_TOOL_NAME,
              args: { get: () => undefined } as never,
              call: { name: EXPLAIN_WIDGET_TOOL_NAME, argsRaw: '{}' },
              callTime: 120,
              content: [{ type: 'text', text: 'rendered' }],
              isError: false,
              meta: resultEvent.data.meta,
              subCalls: [],
            }}
            useDisclosure={() => ({ expanded: false, setExpanded: () => {}, toggle: () => {} })}
            openFile={() => {}}
            loadImage={Object.assign(async () => '', {})}
            useInput={selector => selector(makeInputState(''))}
            inputActions={makeInputActions(() => {})}
            inspect={() => { inspectCallSpy('c-exp-1') }}
            t={formatZh}
          />
        </div>,
      )
    })

    expect(container.querySelector('[data-avenlo-explain-card="ready"]')).not.toBeNull()
    expect(container.querySelector('iframe')?.style.height).toBe('420px')

    const toolRow = container.querySelector('[data-avenlo-explain-tool-row="done"]')
    expect(toolRow).not.toBeNull()
    expect(toolRow?.textContent).toContain(zh.toolRowDone)
    expect(toolRow?.textContent).toContain('Docker 网络桥接实验台')

    const moreBtn = container.querySelector<HTMLButtonElement>('[data-avenlo-explain-more]')
    await act(async () => { moreBtn?.click() })
    const inspectMenuBtn = Array.from(document.body.querySelectorAll<HTMLButtonElement>('button[role="menuitem"]'))
      .find(b => b.textContent === zh.inspectCall)
    expect(inspectMenuBtn).toBeDefined()
    await act(async () => { inspectMenuBtn?.click() })
    expect(inspectCallSpy).toHaveBeenCalledWith('c-exp-1')
  })

  it('allows expanding ExplainToolRow directly via useDisclosure when state is error without opening Inspect', async () => {
    const inspectSpy = vi.fn()

    function StatefulErrorRow(): React.JSX.Element {
      const useLocalDisclosure = (): {
        readonly expanded: boolean
        readonly setExpanded: (next: boolean) => void
        readonly toggle: () => void
      } => {
        const [expanded, setExpanded] = useState(false)
        return {
          expanded,
          setExpanded,
          toggle: () => { setExpanded(prev => !prev) },
        }
      }
      return (
        <ExplainToolRow
          {...standard}
          {...sessionHooks}
          sessionId={SessionId('sess-err-row')}
          callId="c-exp-err"
          toolName={EXPLAIN_WIDGET_TOOL_NAME}
          phase="result"
          block={{
            kind: 'tool-result',
            seq: SessionSeq(22),
            time: 220,
            callId: 'c-exp-err',
            name: EXPLAIN_WIDGET_TOOL_NAME,
            args: { get: () => undefined } as never,
            call: { name: EXPLAIN_WIDGET_TOOL_NAME, argsRaw: JSON.stringify({ title: '失败实验台' }) },
            callTime: 200,
            content: [{ type: 'text', text: 'Widget HTML exceeded offline size budget' }],
            isError: true,
            subCalls: [],
          }}
          useDisclosure={useLocalDisclosure}
          openFile={() => {}}
          loadImage={Object.assign(async () => '', {})}
          useInput={selector => selector(makeInputState(''))}
          inputActions={makeInputActions(() => {})}
          inspect={inspectSpy}
          t={formatZh}
        />
      )
    }

    const mountRoot = createRoot(container)
    root = mountRoot
    await act(async () => { mountRoot.render(<StatefulErrorRow />) })

    const rowRoot = container.querySelector('[data-avenlo-explain-tool-row="error"]')
    expect(rowRoot).not.toBeNull()
    expect(rowRoot?.textContent).toContain(zh.toolRowError)
    expect(container.querySelector('[data-avenlo-explain-tool-error]')).toBeNull()

    const disclosureBtn = container.querySelector<HTMLElement>('[data-disclosure-row][role="button"]')
    expect(disclosureBtn).not.toBeNull()
    expect(disclosureBtn?.getAttribute('aria-expanded')).toBe('false')

    // Clicking Inspect keeps the disclosure collapsed
    const inspectBtn = container.querySelector<HTMLButtonElement>('button')
    await act(async () => { inspectBtn?.click() })
    expect(inspectSpy).toHaveBeenCalledTimes(1)
    expect(container.querySelector('[data-avenlo-explain-tool-error]')).toBeNull()

    // Clicking the disclosure row expands the error reason directly inline
    await act(async () => { disclosureBtn?.click() })
    expect(disclosureBtn?.getAttribute('aria-expanded')).toBe('true')
    const errorBody = container.querySelector('[data-avenlo-explain-tool-error]')
    expect(errorBody?.textContent).toBe('Widget HTML exceeded offline size budget')

    // Clicking again collapses it
    await act(async () => { disclosureBtn?.click() })
    expect(disclosureBtn?.getAttribute('aria-expanded')).toBe('false')
    expect(container.querySelector('[data-avenlo-explain-tool-error]')).toBeNull()
  })

  it('supports window.avenloExplain.setState (300ms throttle, <=500 chars sanitized) and zero-effort automatic DOM fallback', () => {
    vi.useFakeTimers()
    try {
      vi.setSystemTime(new Date(10_000))
      const docSource = buildExplainFrameDoc({
        html: '<div>State Lab</div>',
        theme: { vars: {}, colorScheme: 'light' },
      })
      const bridgeCode = docSource.match(/<script>([\s\S]*?)<\/script>/)?.[1]
      if (bridgeCode === undefined) throw new Error('Expected bridge script')

      const fakeParent = { postMessage: vi.fn() }
      const fakeBody = document.createElement('body')
      fakeBody.innerHTML = [
        '<div class="step active" aria-current="step">第 2 步：双红叔节点变色</div>',
        '<label for="ins-val">插入值</label><input id="ins-val" type="number" value="15">',
        '<select aria-label="视角"><option value="rotate" selected>旋转细节</option></select>',
      ].join('')
      const fakeWin: {
        parent: typeof fakeParent
        addEventListener: () => void
        avenloExplain?: {
          setState(payload: unknown): boolean
        }
      } = {
        parent: fakeParent,
        addEventListener: () => {},
      }
      const fakeDoc = {
        documentElement: document.createElement('html'),
        body: fakeBody,
        currentScript: { parentNode: { removeChild: vi.fn() } },
      }
      runInlineBridge(bridgeCode, {
        window: fakeWin,
        parent: fakeParent,
        document: fakeDoc,
        navigator: { userActivation: { isActive: false } },
      })

      // 1. Automatic DOM fallback fires on input/change/click without explicit setState, userActivation, or leaked token
      expect(docSource).not.toContain('tok-state')
      fakeBody.dispatchEvent(new Event('input', { bubbles: true }))
      expect(fakeParent.postMessage).toHaveBeenCalledTimes(1)
      expect(fakeParent.postMessage).toHaveBeenLastCalledWith(
        expect.objectContaining({
          type: EXPLAIN_STATE_WIRE_KIND,
          summary: '第 2 步：双红叔节点变色 · 插入值=15, 视角=rotate',
          snapshot: {
            summary: '第 2 步：双红叔节点变色 · 插入值=15, 视角=rotate',
            controls: {
              'id:ins-val': '15',
              'idx:1': 'rotate',
            },
          },
        }),
        '*',
      )
      expect('token' in (fakeParent.postMessage.mock.calls[0]?.[0] as Record<string, unknown>)).toBe(false)

      // 2. Explicit setState works without userActivation, throttles within 300ms, and flushes trailing latest value <=500 chars
      vi.advanceTimersByTime(350)
      expect(fakeWin.avenloExplain?.setState({
        step: 4,
        summary: `叔节点为黑\n待左旋\u0000 ${'X'.repeat(600)}`,
        params: { pivot: 20, conflict: true },
      })).toBe(true)
      expect(fakeParent.postMessage).toHaveBeenCalledTimes(2)
      const explicitFirst = fakeParent.postMessage.mock.calls[1]?.[0] as { summary: string }
      expect(explicitFirst.summary.startsWith('#4 · 叔节点为黑 待左旋')).toBe(true)
      expect(explicitFirst.summary.length).toBeLessThanOrEqual(MAX_EXPLAIN_STATE_SUMMARY_CHARS)

      // Rapid updates within 300ms coalesce into one trailing post
      vi.advanceTimersByTime(80)
      expect(fakeWin.avenloExplain?.setState({ step: 5, summary: '中间态' })).toBe(true)
      vi.advanceTimersByTime(80)
      expect(fakeWin.avenloExplain?.setState({ step: 6, summary: '根节点染黑完成', params: { blackHeight: 3 } })).toBe(true)
      expect(fakeParent.postMessage).toHaveBeenCalledTimes(2)

      vi.advanceTimersByTime(200)
      expect(fakeParent.postMessage).toHaveBeenCalledTimes(3)
      expect(fakeParent.postMessage).toHaveBeenLastCalledWith(
        expect.objectContaining({
          type: EXPLAIN_STATE_WIRE_KIND,
          summary: '#6 · 根节点染黑完成 · blackHeight=3',
          snapshot: {
            summary: '#6 · 根节点染黑完成 · blackHeight=3',
            step: 6,
            params: { blackHeight: 3 },
            controls: {
              'id:ins-val': '15',
              'idx:1': 'rotate',
            },
          },
        }),
        '*',
      )
      expect('token' in (fakeParent.postMessage.mock.calls[2]?.[0] as Record<string, unknown>)).toBe(false)

      // Parent sanitizeExplainLiveState enforces <=500 chars and strips control chars
      expect(sanitizeExplainLiveState({
        step: 'Step 6',
        summary: `最终平衡\u0007 ${'Z'.repeat(520)}`,
      })?.length).toBeLessThanOrEqual(MAX_EXPLAIN_STATE_SUMMARY_CHARS)
    } finally {
      vi.useRealTimers()
    }
  })

  it('provides zero-quiz exploration footer, emits title+detail reactions, keeps fullscreen inline ask & confirm bars above Top Layer, and triggers avenlo-explain:measure on collapse & wake', async () => {
    let liveDraft = ''
    const setDraftSpy = vi.fn((next: string) => { liveDraft = next })
    const sendPromptSpy = vi.fn(async (_text: string) => ({ ok: true as const }))
    const reactions: ExplainReactionEvent[] = []
    const localPool = new ExplainFrameLruPool(1, 2)

    const mountRoot = createRoot(container)
    root = mountRoot
    await act(async () => {
      mountRoot.render(
        <div>
          <ExplainWidgetCard
            {...standard}
            {...sessionHooks}
            sessionId={SessionId('sess-ux-loop')}
            callId="call-ux-1"
            toolName={EXPLAIN_WIDGET_TOOL_NAME}
            phase="result"
            block={{
              kind: 'tool-result',
              seq: SessionSeq(60),
              time: 1000,
              callId: 'call-ux-1',
              name: EXPLAIN_WIDGET_TOOL_NAME,
              args: { get: () => undefined } as never,
              call: { name: EXPLAIN_WIDGET_TOOL_NAME, argsRaw: '{}' },
              callTime: 950,
              content: [{ type: 'text', text: 'ok' }],
              isError: false,
              meta: {
                kind: 'avenlo-explain',
                title: '红黑树插入实验台',
                summary: '拖动输入序列并单步观察双红修复',
                html: '<div>RBTree Interactive</div>',
                preferredHeight: 480,
                sizeBytes: 48,
              },
              subCalls: [],
            }}
            useDisclosure={() => ({ expanded: false, setExpanded: () => {}, toggle: () => {} })}
            openFile={() => {}}
            loadImage={Object.assign(async () => '', {})}
            useInput={selector => selector(makeInputState(liveDraft))}
            inputActions={makeInputActions(setDraftSpy)}
            t={formatZh}
            resolveConversationTarget={() => ({
              readState: () => ({ draft: liveDraft, phase: 'plain' }),
              setDraft: setDraftSpy,
            })}
            sendPrompt={sendPromptSpy}
            onReaction={(ev) => { reactions.push(ev) }}
            pool={localPool}
          />
        </div>,
      )
    })

    const iframe = container.querySelector('iframe')
    if (iframe === null || iframe.contentWindow === null) throw new Error('Expected mounted iframe')
    const framePostSpy = vi.spyOn(iframe.contentWindow, 'postMessage').mockImplementation(() => {})

    // 1. Emit live state from iframe -> updates liveState badge in footer
    await act(async () => {
      window.dispatchEvent(
        new MessageEvent('message', {
          source: iframe.contentWindow,
          data: {
            type: EXPLAIN_STATE_WIRE_KIND,
            token: 'call-ux-1:0',
            summary: '第 4 步 · 序列=[10,20,30,15], 双红冲突待左旋',
          },
        }),
      )
    })
    expect(container.querySelector('[data-avenlo-explain-live-state]')?.textContent)
      .toContain('第 4 步 · 序列=[10,20,30,15], 双红冲突待左旋')

    // 2. Inline footer actions: aha, ask, distill-to-graph
    const ahaBtn = container.querySelector<HTMLButtonElement>('[data-avenlo-explain-action="aha"]')
    await act(async () => { ahaBtn?.click() })
    expect(reactions).toHaveLength(1)
    expect(reactions[0]).toMatchObject({
      kind: 'aha',
      title: '红黑树插入实验台',
      topic: '第 4 步',
      detail: '第 4 步 · 序列=[10,20,30,15], 双红冲突待左旋',
    })
    expect(container.querySelector('[data-avenlo-explain-receipt]')?.textContent).toBe(zh.receiptAha)

    const askBtn = container.querySelector<HTMLButtonElement>('[data-avenlo-explain-action="ask"]')
    await act(async () => { askBtn?.click() })
    expect(liveDraft).toBe('')
    const inlineAskDraftSection = container.querySelector('[data-avenlo-explain-inline-ask]')
    expect(inlineAskDraftSection?.querySelector('input')?.value)
      .toBe('关于实验台「红黑树插入实验台」（当前状态：第 4 步 · 序列=[10,20,30,15], 双红冲突待左旋）：')
    const fillDraftBtn = Array.from(inlineAskDraftSection?.querySelectorAll('button') ?? [])
      .find(b => b.textContent === zh.fillDraftInstead)
    await act(async () => { fillDraftBtn?.click() })
    expect(liveDraft).toBe('关于实验台「红黑树插入实验台」（当前状态：第 4 步 · 序列=[10,20,30,15], 双红冲突待左旋）：')

    const graphBtn = footerAction(container, zh.actionDistillGraph)
    await act(async () => { graphBtn?.click() })
    const inlineConfirm = container.querySelector('[data-avenlo-explain-confirm]')
    expect(inlineConfirm?.textContent).toContain('avenlo_graph_patch')
    expect(inlineConfirm?.textContent).toContain('avenlo_graph_write')

    // 3. Expand fullscreen Top Layer -> companion resonance pill, inline ask bar, AND confirmBar all live INSIDE labDialogExpanded!
    const expandBtn = container.querySelector<HTMLButtonElement>('[data-avenlo-explain-expand]')
    await act(async () => { expandBtn?.click() })

    const expandedStage = container.querySelector('[data-avenlo-explain-stage="expanded"]')
    expect(expandedStage).not.toBeNull()
    expect(expandedStage?.querySelector('[data-avenlo-explain-companion-pill="aha"]')?.textContent)
      .toBe(zh.companionPillAha)
    // Confirm bar moved inside fullscreen stage!
    expect(expandedStage?.querySelector('[data-avenlo-explain-confirm]')).not.toBeNull()

    const graphItem = footerAction(container, zh.actionDistillGraph)
    expect(expandedStage?.contains(graphItem)).toBe(true)
    expect(expandedStage?.querySelector('[data-avenlo-explain-action="more"]')).toBeNull()
    expect(expandedStage?.querySelector('[data-avenlo-explain-confirm]')).not.toBeNull()

    // Click "🤔 这步没看懂" inside fullscreen -> emits confused reaction with title+detail, updates companion pill, opens inline quick-ask bar!
    const fsConfusedBtn = expandedStage?.querySelector<HTMLButtonElement>('[data-avenlo-explain-action="confused"]')
    await act(async () => { fsConfusedBtn?.click() })
    expect(reactions).toHaveLength(2)
    expect(reactions[1]).toMatchObject({
      kind: 'confused',
      title: '红黑树插入实验台',
      detail: '第 4 步 · 序列=[10,20,30,15], 双红冲突待左旋',
    })
    expect(expandedStage?.querySelector('[data-avenlo-explain-companion-pill="confused"]')?.textContent)
      .toBe(zh.companionPillConfused)

    const inlineAskRegion = expandedStage?.querySelector('[data-avenlo-explain-inline-ask]')
    expect(inlineAskRegion).not.toBeNull()
    const inlineAskInput = inlineAskRegion?.querySelector<HTMLInputElement>('input')
    expect(inlineAskInput?.value).toContain('红黑树插入实验台')
    expect(inlineAskInput?.value).toContain('双红冲突待左旋')

    // Send directly from fullscreen inline quick-ask bar without leaving fullscreen!
    const inlineSendBtn = Array.from(inlineAskRegion?.querySelectorAll('button') ?? [])
      .find(b => b.textContent === zh.confirmSend)
    await act(async () => {
      inlineSendBtn?.click()
      await Promise.resolve()
    })
    expect(sendPromptSpy).toHaveBeenCalledTimes(1)
    expect(sendPromptSpy.mock.calls[0]?.[0]).toContain('双红冲突待左旋')
    expect(container.querySelector('[data-avenlo-explain-stage="expanded"]')).not.toBeNull()

    // 4. Exit fullscreen -> posts avenlo-explain:measure to iframe.contentWindow!
    framePostSpy.mockClear()
    const collapseBtn = expandedStage?.querySelector<HTMLButtonElement>('[data-avenlo-explain-collapse]')
    await act(async () => { collapseBtn?.click() })
    expect(framePostSpy).toHaveBeenCalledWith({ type: EXPLAIN_MEASURE_WIRE_KIND }, '*')

    // 5. Evict to sleep and resume -> posts avenlo-explain:measure on wake!
    act(() => {
      localPool.syncState('sess-ux-loop:call-ux-1', { inViewport: false, pinned: false })
      localPool.touch({
        key: 'sess-ux-loop:other-card',
        sessionId: 'sess-ux-loop',
        inViewport: true,
        pinned: false,
        onEvict: () => {},
      })
    })
    const resumeBtn = container.querySelector<HTMLButtonElement>('[data-avenlo-explain-slept] button')
    expect(resumeBtn).not.toBeNull()
    await act(async () => { resumeBtn?.click() })
    const wokenIframe = container.querySelector('iframe')
    expect(wokenIframe).not.toBeNull()
    if (wokenIframe?.contentWindow !== null && wokenIframe?.contentWindow !== undefined) {
      const wokenPostSpy = vi.spyOn(wokenIframe.contentWindow, 'postMessage').mockImplementation(() => {})
      await act(async () => {
        wokenIframe.dispatchEvent(new Event('load'))
      })
      expect(wokenPostSpy).toHaveBeenCalledWith(
        {
          type: explainUi.EXPLAIN_RESTORE_STATE_WIRE_KIND,
          snapshot: { summary: '第 4 步 · 序列=[10,20,30,15], 双红冲突待左旋' },
        },
        '*',
      )
      expect(wokenPostSpy).toHaveBeenCalledWith({ type: EXPLAIN_MEASURE_WIRE_KIND }, '*')
    }
  })

  it('tracks nameless tool-call-delta continuation chunks for preparing explain widgets and cleans up on settle', () => {
    const firstChunk = {
      type: 'assistant/live-chunk' as const,
      seq: SessionSeq(201),
      time: 2010,
      data: {
        attemptId: 'att-nameless' as never,
        turn: 1,
        step: 1,
        chunk: {
          type: 'tool-call-delta' as const,
          index: 0,
          id: 'c-stream-1' as never,
          name: EXPLAIN_WIDGET_TOOL_NAME,
          argumentsDelta: '{"title":',
        },
      },
    }
    const continuationChunk = {
      type: 'assistant/live-chunk' as const,
      seq: SessionSeq(202),
      time: 2020,
      data: {
        attemptId: 'att-nameless' as never,
        turn: 1,
        step: 1,
        chunk: {
          type: 'tool-call-delta' as const,
          index: 0,
          id: 'c-stream-1' as never,
          name: '',
          argumentsDelta: '"流式演示"}',
        },
      },
    }
    const unrelatedContinuation = {
      type: 'assistant/live-chunk' as const,
      seq: SessionSeq(203),
      time: 2030,
      data: {
        attemptId: 'att-nameless' as never,
        turn: 1,
        step: 1,
        chunk: {
          type: 'tool-call-delta' as const,
          index: 1,
          id: 'c-other-tool' as never,
          argumentsDelta: '{"path":"foo"}',
        },
      },
    }

    expect(explainWidgetDefinition.match(firstChunk)).toEqual({ id: 'c-stream-1', role: 'start' })
    expect(explainWidgetDefinition.match(continuationChunk)).toEqual({ id: 'c-stream-1', role: 'update' })
    expect(explainWidgetDefinition.match(unrelatedContinuation)).toBeNull()

    const streamOpenLocation = {
      kind: 'step' as const,
      turn: { turn: 1, start: undefined, end: undefined, status: 'open' as const, steps: [], data: { get: () => undefined, source: unboundSlotHook } },
      step: { turn: 1, step: 1, start: undefined, end: undefined, status: 'open' as const, data: { get: () => undefined, source: unboundSlotHook } },
    }
    const prepStart = { event: firstChunk, role: 'start' as const, location: streamOpenLocation }
    const prepUpdate = { event: continuationChunk, role: 'update' as const, location: streamOpenLocation }
    const baseCtx = {
      key: '14:avenlo-explain-stream-1',
      kind: EXPLAIN_CHAT_NODE_KIND,
      id: 'c-stream-1',
      matches: [prepStart],
      start: prepStart,
      state: undefined,
      current: new Map(),
    }
    const started = explainWidgetDefinition.start(baseCtx, prepStart, { previous: () => undefined })
    const updated = explainWidgetDefinition.update(
      { ...baseCtx, matches: [prepStart, prepUpdate], state: started },
      prepUpdate,
    )
    expect(updated?.call).toEqual({
      phase: 'preparing',
      callId: 'c-stream-1',
      argsRaw: '{"title":"流式演示"}',
    })

    const settledToolCall = {
      type: 'tool/call' as const,
      seq: SessionSeq(204),
      time: 2040,
      data: {
        callId: 'c-stream-1' as never,
        name: EXPLAIN_WIDGET_TOOL_NAME,
        arguments: '{"title":"流式演示","html":"<div/>"}',
        turn: 1,
        step: 1,
      },
    }
    expect(explainWidgetDefinition.match(settledToolCall)).toEqual({ id: 'c-stream-1', role: 'start' })
    // Settled call id is removed from preparing tracker, so later stray nameless delta will not match.
    expect(explainWidgetDefinition.match(continuationChunk)).toBeNull()
  })

  it('ignores post-await sendPrompt callbacks when unmounted or switched to another (sessionId, callId)', async () => {
    let resolveConfirm!: (value: { ok: true }) => void
    const confirmSendSpy = vi.fn(() => new Promise<{ ok: true }>((resolve) => {
      resolveConfirm = resolve
    }))
    const setDraftSpy = vi.fn()
    const submitSpy = vi.fn()
    const inputActions = { ...makeInputActions(setDraftSpy), submit: submitSpy }

    const mountRoot = createRoot(container)
    root = mountRoot
    const renderCard = (sid: string, cid: string, spy: typeof confirmSendSpy) => (
      <ExplainWidgetCard
        {...standard}
        {...sessionHooks}
        sessionId={SessionId(sid)}
        callId={cid}
        toolName={EXPLAIN_WIDGET_TOOL_NAME}
        phase="result"
        block={{
          kind: 'tool-result',
          seq: SessionSeq(301),
          time: 3000,
          callId: cid,
          name: EXPLAIN_WIDGET_TOOL_NAME,
          args: { get: () => undefined } as never,
          call: { name: EXPLAIN_WIDGET_TOOL_NAME, argsRaw: '{}' },
          callTime: 2950,
          content: [{ type: 'text', text: 'ok' }],
          isError: false,
          meta: {
            kind: 'avenlo-explain',
            title: '异步守卫实验台',
            html: '<button id="ask" onclick="window.parent.postMessage({type:\'avenlo-explain:prompt\',mode:\'send\',text:\'追问一下\'},\'*\')">问</button>',
            sizeBytes: 120,
          },
          subCalls: [],
        }}
        useDisclosure={() => ({ expanded: false, setExpanded: () => {}, toggle: () => {} })}
        openFile={() => {}}
        loadImage={Object.assign(async () => '', {})}
        useInput={selector => selector(makeInputState(''))}
        inputActions={inputActions}
        t={formatZh}
        resolveConversationTarget={() => ({ readState: () => ({ draft: '', phase: 'plain' }), setDraft: setDraftSpy })}
        sendPrompt={spy}
      />
    )

    await act(async () => {
      mountRoot.render(renderCard('sess-guard-1', 'call-guard-1', confirmSendSpy))
    })
    const iframe1 = container.querySelector('iframe')
    expect(iframe1).not.toBeNull()

    // Trigger pendingSend confirm bar via explain prompt message
    await act(async () => {
      window.dispatchEvent(new MessageEvent('message', {
        source: iframe1!.contentWindow,
        data: {
          type: EXPLAIN_PROMPT_WIRE_KIND,
          mode: 'send',
          token: 'call-guard-1:0',
          text: '需要确认发送的内容',
        },
      }))
    })
    const confirmBtn = Array.from(container.querySelectorAll('button')).find(btn => btn.textContent === zh.confirmSend)
    expect(confirmBtn).toBeDefined()
    act(() => { confirmBtn?.click() })
    expect(confirmSendSpy).toHaveBeenCalledTimes(1)

    // Switch (sessionId, callId) while sendPrompt is still pending, then resolve the stale promise!
    const nextSpy = vi.fn(async () => ({ ok: true as const }))
    await act(async () => {
      mountRoot.render(renderCard('sess-guard-2', 'call-guard-2', nextSpy))
    })
    const iframe2 = container.querySelector('iframe')
    expect(iframe2).not.toBeNull()
    // Trigger confirm bar on the new card so we can prove the stale promise never clears the new card's confirm bar
    await act(async () => {
      window.dispatchEvent(new MessageEvent('message', {
        source: iframe2!.contentWindow,
        data: {
          type: EXPLAIN_PROMPT_WIRE_KIND,
          mode: 'send',
          token: 'call-guard-2:0',
          text: '新卡片待确认文本',
        },
      }))
    })
    await act(async () => {
      resolveConfirm({ ok: true })
      await Promise.resolve()
    })
    expect(container.querySelector('[data-avenlo-explain-confirm]')?.textContent).toContain('新卡片待确认文本')

    // Unmount during pending inline ask send -> post-await error fallback must not fire after unmount
    let resolveInline!: (value: { ok: false; unavailable: true; reason: string }) => void
    const inlineSpy = vi.fn(() => new Promise<{ ok: false; unavailable: true; reason: string }>((resolve) => {
      resolveInline = resolve
    }))
    await act(async () => {
      mountRoot.render(renderCard('sess-guard-3', 'call-guard-3', inlineSpy as never))
    })
    const expandBtn = container.querySelector<HTMLButtonElement>('[data-avenlo-explain-expand]')
    await act(async () => { expandBtn?.click() })
    const askToggle = container.querySelector<HTMLButtonElement>('[data-avenlo-explain-companion-pill]')
    act(() => { askToggle?.click() })
    const askInput = container.querySelector<HTMLInputElement>('[data-avenlo-explain-inline-ask] input')
    expect(askInput).not.toBeNull()
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(askInput, '卸载前追问')
      askInput?.dispatchEvent(new Event('input', { bubbles: true }))
    })
    const inlineSend = Array.from(container.querySelectorAll<HTMLButtonElement>('[data-avenlo-explain-inline-ask] button'))
      .find(btn => btn.textContent === zh.confirmSend)
    act(() => { inlineSend?.click() })
    expect(inlineSpy).toHaveBeenCalledTimes(1)

    await act(async () => {
      mountRoot.unmount()
      root = undefined
    })
    await act(async () => {
      resolveInline({ ok: false, unavailable: true, reason: 'gone' })
      await Promise.resolve()
    })
    expect(submitSpy).not.toHaveBeenCalled()
  })

  it('opens in-place quick ask + 3 micro-breakdown chips when collapsed and dispatches avenlo-explain:distill-graph', async () => {
    const setDraftSpy = vi.fn()
    const sendSpy = vi.fn(async () => ({ ok: true as const }))
    const inputActions = { ...makeInputActions(setDraftSpy), submit: vi.fn() }
    const mountRoot = createRoot(container)
    root = mountRoot

    await act(async () => {
      mountRoot.render(
        <ExplainWidgetCard
          {...standard}
          {...sessionHooks}
          sessionId={SessionId('sess-collapse')}
          callId="call-collapse"
          toolName={EXPLAIN_WIDGET_TOOL_NAME}
          phase="result"
          block={{
            kind: 'tool-result',
            seq: SessionSeq(305),
            time: 3200,
            callId: 'call-collapse',
            name: EXPLAIN_WIDGET_TOOL_NAME,
            args: { get: () => undefined } as never,
            call: { name: EXPLAIN_WIDGET_TOOL_NAME, argsRaw: '{}' },
            callTime: 3150,
            content: [{ type: 'text', text: 'ok' }],
            isError: false,
            meta: {
              kind: 'avenlo-explain',
              title: '折叠态联动实验台',
              html: '<div id="lab">ready</div>',
              sizeBytes: 64,
            },
            subCalls: [],
          }}
          useDisclosure={() => ({ expanded: false, setExpanded: () => {}, toggle: () => {} })}
          openFile={() => {}}
          loadImage={Object.assign(async () => '', {})}
          useInput={selector => selector(makeInputState(''))}
          inputActions={inputActions}
          t={formatZh}
          resolveConversationTarget={() => ({ readState: () => ({ draft: '', phase: 'plain' }), setDraft: setDraftSpy })}
          sendPrompt={sendSpy}
        />,
      )
    })

    const confusedBtn = Array.from(container.querySelectorAll('button')).find(btn => btn.textContent?.includes(zh.actionConfused))
    expect(confusedBtn).toBeDefined()
    act(() => { confusedBtn?.click() })

    const askBar = container.querySelector('[data-avenlo-explain-inline-ask]')
    expect(askBar).not.toBeNull()
    expect(askBar?.textContent).toContain(zh.quickBreakCounterexample)
    expect(askBar?.textContent).toContain(zh.quickBreakTrace)
    expect(askBar?.textContent).toContain(zh.quickBreakAnalogy)

    const distillSpy = vi.fn()
    const onDistill = (event: Event): void => { distillSpy((event as CustomEvent).detail) }
    window.addEventListener('avenlo-explain:distill-graph', onDistill)
    try {
      const distillBtn = footerAction(container, zh.actionDistillGraph)
      expect(distillBtn).toBeDefined()
      act(() => { distillBtn?.click() })
      expect(distillSpy).toHaveBeenCalledTimes(1)
    } finally {
      window.removeEventListener('avenlo-explain:distill-graph', onDistill)
    }
  })

  it('preserves a second unsent inline-ask draft when an earlier in-flight receipt settles (Bug #7)', async () => {
    let resolveFirst!: (val: { ok: true } | { ok: false; unavailable?: true; reason: string }) => void
    const sendSpy = vi.fn(() => new Promise<{ ok: true } | { ok: false; unavailable?: true; reason: string }>((res) => {
      resolveFirst = res
    }))
    let hostDraft = '主对话已输入草稿'
    const inputActions = makeInputActions((next) => { hostDraft = next })
    const mountRoot = createRoot(container)
    root = mountRoot

    await act(async () => {
      mountRoot.render(
        <ExplainWidgetCard
          {...standard}
          {...sessionHooks}
          sessionId={SessionId('sess-bug7')}
          callId="call-bug7"
          toolName={EXPLAIN_WIDGET_TOOL_NAME}
          phase="result"
          block={{
            kind: 'tool-result',
            seq: SessionSeq(306),
            time: 3300,
            callId: 'call-bug7',
            name: EXPLAIN_WIDGET_TOOL_NAME,
            args: { get: () => undefined } as never,
            call: { name: EXPLAIN_WIDGET_TOOL_NAME, argsRaw: '{}' },
            callTime: 3250,
            content: [{ type: 'text', text: 'ok' }],
            isError: false,
            meta: {
              kind: 'avenlo-explain',
              title: '并发追问防串写',
              html: '<div id="lab">step</div>',
              sizeBytes: 48,
            },
            subCalls: [],
          }}
          useDisclosure={() => ({ expanded: false, setExpanded: () => {}, toggle: () => {} })}
          openFile={() => {}}
          loadImage={Object.assign(async () => '', {})}
          useInput={selector => selector(makeInputState(hostDraft))}
          inputActions={inputActions}
          t={formatZh}
          resolveConversationTarget={() => ({
            readState: () => ({ draft: hostDraft, phase: 'plain' }),
            setDraft: (value) => { inputActions.setDraft(value) },
          })}
          sendPrompt={sendSpy}
        />,
      )
    })

    const expandBtn = container.querySelector<HTMLButtonElement>('[data-avenlo-explain-expand]')
    expect(expandBtn).not.toBeNull()
    act(() => { expandBtn?.click() })

    const askBtn = Array.from(container.querySelectorAll('button')).find(btn => btn.textContent?.includes(zh.actionAskState))
    expect(askBtn).toBeDefined()
    act(() => { askBtn?.click() })

    const inputEl = container.querySelector<HTMLInputElement>('[data-avenlo-explain-inline-ask] input')
    const sendBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('[data-avenlo-explain-inline-ask] button'))
      .find(btn => btn.textContent?.includes(zh.confirmSend))
    expect(inputEl).not.toBeNull()
    expect(sendBtn).toBeDefined()

    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(inputEl, '第一条追问')
      inputEl?.dispatchEvent(new Event('input', { bubbles: true }))
    })
    act(() => { sendBtn?.click() })
    expect(sendSpy).toHaveBeenCalledTimes(1)

    const confusedBtn = Array.from(container.querySelectorAll('button')).find(btn => btn.textContent?.includes(zh.actionConfused))
    act(() => { confusedBtn?.click() })
    const secondDraftBeforeReceipt = container.querySelector<HTMLInputElement>('[data-avenlo-explain-inline-ask] input')?.value ?? ''
    expect(secondDraftBeforeReceipt.length).toBeGreaterThan(0)

    await act(async () => {
      resolveFirst({ ok: true })
      await Promise.resolve()
    })

    const afterInput = container.querySelector<HTMLInputElement>('[data-avenlo-explain-inline-ask] input')
    expect(afterInput).not.toBeNull()
    expect(afterInput?.value).toBe(secondDraftBeforeReceipt)
    expect(sendSpy).toHaveBeenCalledTimes(1)
    expect(hostDraft).toBe('主对话已输入草稿')
  })

  it('injects CSP-safe window.avenloMath lazily only when HTML references avenloMath', () => {
    const plainDoc = buildExplainFrameDoc({
      html: '<div>no math runtime needed</div>',
      theme: { colorScheme: 'light', vars: {} },
    })
    expect(plainDoc).not.toContain('window.avenloMath=')

    const mathDoc = buildExplainFrameDoc({
      html: '<div id="plot"></div><script>window.avenloMath.evaluate("2x+1", {x:3})</script>',
      theme: { colorScheme: 'dark', vars: {} },
    })
    expect(mathDoc).toContain('window.avenloMath=')
    expect(mathDoc).toContain("connect-src 'none'")
    const scripts = [...mathDoc.matchAll(/<script>([\s\S]*?)<\/script>/gu)].map(m => m[1] ?? '')
    const mathRuntimeScript = scripts.find(src => src.includes('window.avenloMath='))
    expect(mathRuntimeScript).toBeDefined()
    const sandboxWindow: Record<string, unknown> = {}
    runInNewContext(mathRuntimeScript ?? '', { window: sandboxWindow, Math, Object, Number, String, Array, document: {} })
    const engine = sandboxWindow.avenloMath as { evaluate: (e: string, s: Record<string, number>) => number }
    expect(engine.evaluate('2x + 1', { x: 3 })).toBe(7)
    expect(engine.evaluate('sin(0) + cos(0)', {})).toBeCloseTo(1, 6)
    expect(() => engine.evaluate('__proto__', {})).toThrow()
    expect(mathRuntimeScript).not.toContain('#2563eb')
    expect(mathRuntimeScript).not.toContain('#d97706')
    expect(mathRuntimeScript).not.toContain('#059669')
    expect(mathRuntimeScript).not.toContain('#db2777')
    expect(mathRuntimeScript).not.toContain('rgba(255,255,255,0.22)')
  })

  it('provides compact 4-option teachingStyle switcher and aha receipt quick actions without auto-sending', async () => {
    let hostDraft = ''
    const submitSpy = vi.fn()
    const sendSpy = vi.fn(async () => ({ ok: true as const }))
    const inputActions: InputActions = {
      ...makeInputActions((value) => { hostDraft = value }),
      submit: submitSpy,
    }
    const getTeachingStyle = vi.fn(async () => 'analogy-first' as const)
    const setTeachingStyle = vi.fn(async () => {})
    const distillEvents: CustomEvent[] = []
    const styleEvents: CustomEvent[] = []
    const onDistill = (ev: Event): void => { distillEvents.push(ev as CustomEvent) }
    const onStyle = (ev: Event): void => { styleEvents.push(ev as CustomEvent) }
    window.addEventListener('avenlo-explain:distill-graph', onDistill)
    window.addEventListener(explainUi.EXPLAIN_TEACHING_STYLE_CHANGED_EVENT, onStyle)

    const mountRoot = createRoot(container)
    root = mountRoot
    try {
      await act(async () => {
        mountRoot.render(
          <ExplainWidgetCard
            {...standard}
            {...sessionHooks}
            sessionId={SessionId('sess-teach-aha')}
            callId="call-teach-aha"
            toolName={EXPLAIN_WIDGET_TOOL_NAME}
            phase="result"
            block={{
              kind: 'tool-result',
              seq: SessionSeq(308),
              time: 3400,
              callId: 'call-teach-aha',
              name: EXPLAIN_WIDGET_TOOL_NAME,
              args: { get: () => undefined } as never,
              call: { name: EXPLAIN_WIDGET_TOOL_NAME, argsRaw: '{}' },
              callTime: 3350,
              content: [{ type: 'text', text: 'ok' }],
              isError: false,
              meta: {
                kind: 'avenlo-explain',
                title: '滑动窗口不变量',
                html: '<div id="lab">window</div>',
                sizeBytes: 52,
              },
              subCalls: [],
            }}
            useDisclosure={() => ({ expanded: false, setExpanded: () => {}, toggle: () => {} })}
            openFile={() => {}}
            loadImage={Object.assign(async () => '', {})}
            useInput={selector => selector(makeInputState(hostDraft))}
            inputActions={inputActions}
            t={formatZh}
            resolveConversationTarget={() => ({
              readState: () => ({ draft: hostDraft, phase: 'plain' }),
              setDraft: (value) => { inputActions.setDraft(value) },
            })}
            sendPrompt={sendSpy}
            getTeachingStyle={getTeachingStyle}
            setTeachingStyle={setTeachingStyle}
          />,
        )
        await Promise.resolve()
      })

      // 1. Teaching style switcher hydrates initial value and switches via companion remote
      const styleGroup = container.querySelector('[data-avenlo-explain-teaching-style]')
      expect(styleGroup).not.toBeNull()
      const analogyBtn = container.querySelector<HTMLButtonElement>('[data-avenlo-explain-style="analogy-first"]')
      const handsOnBtn = container.querySelector<HTMLButtonElement>('[data-avenlo-explain-style="hands-on-lab"]')
      expect(analogyBtn?.getAttribute('aria-checked')).toBe('true')
      expect(handsOnBtn?.getAttribute('aria-checked')).toBe('false')

      await act(async () => {
        handsOnBtn?.click()
        await Promise.resolve()
      })
      expect(setTeachingStyle).toHaveBeenCalledWith('hands-on-lab')
      expect(handsOnBtn?.getAttribute('aria-checked')).toBe('true')
      expect(styleEvents).toHaveLength(1)
      expect((styleEvents[0]?.detail as { style?: string } | undefined)?.style).toBe('hands-on-lab')

      // 2. Clicking "豁然开朗" shows receipt + non-intrusive quick actions
      expect(container.querySelector('[data-avenlo-explain-aha-next]')).toBeNull()
      const ahaBtn = container.querySelector<HTMLButtonElement>('[data-avenlo-explain-action="aha"]')
      act(() => { ahaBtn?.click() })

      const ahaNext = container.querySelector('[data-avenlo-explain-aha-next]')
      expect(ahaNext).not.toBeNull()
      // No duplicate "沉淀到图" button inside receiptAha strip; single direct footer button replaces 1-item More menu
      expect(container.querySelector('[data-avenlo-explain-aha-action="distill"]')).toBeNull()
      expect(container.querySelector('[data-avenlo-explain-action="more"]')).toBeNull()
      const allDistillButtons = Array.from(container.querySelectorAll<HTMLButtonElement>('button'))
        .filter(btn => btn.textContent === zh.actionDistillGraph)
      expect(allDistillButtons).toHaveLength(1)
      const distillFooterBtn = footerAction(container, zh.actionDistillGraph)
      const boundaryQuickBtn = container.querySelector<HTMLButtonElement>('[data-avenlo-explain-aha-action="boundary"]')
      expect(distillFooterBtn?.textContent).toBe(zh.actionDistillGraph)
      expect(boundaryQuickBtn?.textContent).toBe(zh.ahaNextBoundaryVariant)
      expect(zh.receiptRememberBreakthrough).toBe('已填入追问草稿，发送后继续探讨')
      expect(zh.fallbackTitle).toBe('交互演示卡片')
      expect(zh.toolRowTitle).toBe('交互演示卡片')
      expect(zh.sourceRegionLabel).toBe('卡片源码')
      expect(zh.quickBreakTracePrompt).toContain('2-3 步状态变化演示')

      // 3. Clicking the single "沉淀到图" button dispatches avenlo-explain:distill-graph
      act(() => { distillFooterBtn?.click() })
      expect(distillEvents).toHaveLength(1)
      expect(distillEvents[0]?.detail).toMatchObject({
        sessionId: 'sess-teach-aha',
        title: '滑动窗口不变量',
      })

      // 4. Clicking "看边界变式" pre-fills composer draft without auto-sending
      act(() => { boundaryQuickBtn?.click() })
      expect(hostDraft).toContain('滑动窗口不变量')
      expect(hostDraft).toContain('边界变式')
      expect(sendSpy).not.toHaveBeenCalled()
      expect(submitSpy).not.toHaveBeenCalled()
    } finally {
      window.removeEventListener('avenlo-explain:distill-graph', onDistill)
      window.removeEventListener(explainUi.EXPLAIN_TEACHING_STYLE_CHANGED_EVENT, onStyle)
    }
  })

  it('syncs teachingStyle bidirectionally on avenlo-companion:teaching-style-changed and coordinates distill-graph clear events', async () => {
    let hostDraft = ''
    const inputActions = makeInputActions((value) => { hostDraft = value })
    const getTeachingStyle = vi.fn(async () => 'balanced' as const)
    const setTeachingStyle = vi.fn(async () => {})
    const clearedEvents: CustomEvent[] = []
    const onCleared = (ev: Event): void => { clearedEvents.push(ev as CustomEvent) }
    window.addEventListener(explainUi.EXPLAIN_DISTILL_GRAPH_CLEAR_EVENT, onCleared)

    const mountRoot = createRoot(container)
    root = mountRoot
    try {
      await act(async () => {
        mountRoot.render(
          <ExplainWidgetCard
            {...standard}
            {...sessionHooks}
            sessionId={SessionId('sess-sync-distill')}
            callId="call-sync-distill"
            toolName={EXPLAIN_WIDGET_TOOL_NAME}
            phase="result"
            block={{
              kind: 'tool-result',
              seq: SessionSeq(309),
              time: 3450,
              callId: 'call-sync-distill',
              name: EXPLAIN_WIDGET_TOOL_NAME,
              args: { get: () => undefined } as never,
              call: { name: EXPLAIN_WIDGET_TOOL_NAME, argsRaw: '{}' },
              callTime: 3420,
              content: [{ type: 'text', text: 'ok' }],
              isError: false,
              meta: {
                kind: 'avenlo-explain',
                title: '动态规划转移',
                html: '<div id="lab">dp</div>',
                sizeBytes: 42,
              },
              subCalls: [],
            }}
            useDisclosure={() => ({ expanded: false, setExpanded: () => {}, toggle: () => {} })}
            openFile={() => {}}
            loadImage={Object.assign(async () => '', {})}
            useInput={selector => selector(makeInputState(hostDraft))}
            inputActions={inputActions}
            t={formatZh}
            resolveConversationTarget={() => ({
              readState: () => ({ draft: hostDraft, phase: 'plain' }),
              setDraft: (value) => { inputActions.setDraft(value) },
            })}
            getTeachingStyle={getTeachingStyle}
            setTeachingStyle={setTeachingStyle}
          />,
        )
        await Promise.resolve()
      })

      // 1. Incoming teaching-style-changed from CompanionLifeHero updates the active radio button
      const conciseBtn = container.querySelector<HTMLButtonElement>('[data-avenlo-explain-style="concise-direct"]')
      expect(conciseBtn?.getAttribute('aria-checked')).toBe('false')
      act(() => {
        window.dispatchEvent(new CustomEvent('avenlo-companion:teaching-style-changed', {
          detail: { style: 'concise-direct' },
        }))
      })
      expect(conciseBtn?.getAttribute('aria-checked')).toBe('true')

      // 2. Clicking "沉淀到图" then cancelling emits avenlo-explain:distill-graph-clear
      const distillBtn = footerAction(container, zh.actionDistillGraph)
      act(() => { distillBtn?.click() })
      expect(container.querySelector('[data-avenlo-explain-confirm]')).not.toBeNull()

      const cancelBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('[data-avenlo-explain-confirm] button'))
        .find(btn => btn.textContent === zh.cancelSend)
      act(() => { cancelBtn?.click() })
      expect(container.querySelector('[data-avenlo-explain-confirm]')).toBeNull()
      expect(clearedEvents).toHaveLength(1)
      expect((clearedEvents[0]?.detail as { sessionId?: string } | undefined)?.sessionId).toBe('sess-sync-distill')

      // 3. Re-opening distill confirm and receiving avenlo-explain:distill-graph-clear from GraphTab dismisses the confirm bar
      const reopened = footerAction(container, zh.actionDistillGraph)
      act(() => { reopened.click() })
      expect(container.querySelector('[data-avenlo-explain-confirm]')).not.toBeNull()
      act(() => {
        window.dispatchEvent(new CustomEvent(explainUi.EXPLAIN_DISTILL_GRAPH_CLEAR_EVENT, {
          detail: { sessionId: 'sess-sync-distill' },
        }))
      })
      expect(container.querySelector('[data-avenlo-explain-confirm]')).toBeNull()
    } finally {
      window.removeEventListener(explainUi.EXPLAIN_DISTILL_GRAPH_CLEAR_EVENT, onCleared)
    }
  })

  it('preserves ctx receiver when reading optional remote:avenloCompanion in apply()', async () => {
    const getLifeHeroSnapshot = vi.fn(async () => ({ ok: true, value: { teachingStyle: 'hands-on-lab' } }))
    const setTeachingStyleRemote = vi.fn(async () => ({ ok: true, value: undefined }))
    let injectedFactory: ((sessionId: SessionId) => explainUi.ExplainCardInjected) | undefined

    class StrictCompanionContext {
      readonly #services: ReadonlyMap<string, unknown>
      readonly locale = { register: vi.fn(() => () => {}) }
      readonly uiConversation = { events: { register: vi.fn(() => () => {}) } }
      readonly slots = {
        inject: (_name: string, fn: () => unknown) => fn(),
        register: (options: { readonly key?: string; readonly inject?: (sessionId: SessionId) => explainUi.ExplainCardInjected }) => {
          if (options.key === 'avenlo-explain' && options.inject !== undefined) {
            injectedFactory = options.inject
          }
          return () => {}
        },
      }

      constructor(services: ReadonlyMap<string, unknown>) {
        this.#services = services
      }

      get(key: string): unknown {
        return this.#services.get(key)
      }

      effect(fn: () => unknown): () => void {
        fn()
        return () => {}
      }

      emit(): void {}
    }

    const strictCtx = new StrictCompanionContext(new Map<string, unknown>([
      ['remote:avenloCompanion', {
        getLifeHeroSnapshot,
        setTeachingStyle: setTeachingStyleRemote,
      }],
    ]))

    explainUi.apply(strictCtx as never)
    expect(injectedFactory).toBeDefined()
    const injected = injectedFactory?.(SessionId('sess-receiver'))
    expect(await injected?.getTeachingStyle?.()).toBe('hands-on-lab')
    await injected?.setTeachingStyle?.('analogy-first')
    expect(getLifeHeroSnapshot).toHaveBeenCalledWith(SessionId('sess-receiver'), undefined)
    expect(setTeachingStyleRemote).toHaveBeenCalledWith('analogy-first', undefined)
  })

  it('validates iframe escape wire messages and dismisses inner sub-panels before exiting fullscreen', async () => {
    const fakeWin = {} as MessageEventSource
    expect(explainUi.validateExplainFrameMessage(
      { source: fakeWin, data: { type: explainUi.EXPLAIN_ESCAPE_WIRE_KIND, token: 'tok-1' } },
      fakeWin,
      'tok-1',
    )).toEqual({ kind: 'escape' })
    expect(explainUi.validateExplainFrameMessage(
      { source: fakeWin, data: { type: explainUi.EXPLAIN_ESCAPE_WIRE_KIND, token: 'wrong' } },
      fakeWin,
      'tok-1',
    )).toBeNull()

    const mountRoot = createRoot(container)
    root = mountRoot
    await act(async () => {
      mountRoot.render(
        <ExplainWidgetCard
          {...standard}
          {...sessionHooks}
          sessionId={SessionId('sess-escape-layers')}
          callId="call-escape-layers"
          toolName={EXPLAIN_WIDGET_TOOL_NAME}
          phase="result"
          block={{
            kind: 'tool-result',
            seq: SessionSeq(309),
            time: 3500,
            callId: 'call-escape-layers',
            name: EXPLAIN_WIDGET_TOOL_NAME,
            args: { get: () => undefined } as never,
            call: { name: EXPLAIN_WIDGET_TOOL_NAME, argsRaw: '{}' },
            callTime: 3450,
            content: [{ type: 'text', text: 'ok' }],
            isError: false,
            meta: {
              kind: 'avenlo-explain',
              title: '层级退出测试',
              html: '<div id="lab">escape</div>',
              sizeBytes: 32,
            },
            subCalls: [],
          }}
          useDisclosure={() => ({ expanded: false, setExpanded: () => {}, toggle: () => {} })}
          openFile={() => {}}
          loadImage={Object.assign(async () => '', {})}
          useInput={selector => selector(makeInputState(''))}
          inputActions={makeInputActions(() => {})}
          t={formatZh}
          resolveConversationTarget={() => null}
        />,
      )
    })

    const expandBtn = container.querySelector<HTMLButtonElement>('[data-avenlo-explain-expand]')
    expect(expandBtn).not.toBeNull()
    await act(async () => { expandBtn?.click() })
    expect(container.querySelector('[role="dialog"][aria-modal="true"]')).not.toBeNull()

    // Composing Escape should be ignored
    const composingEvent = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
    Object.defineProperty(composingEvent, 'isComposing', { value: true })
    await act(async () => { window.dispatchEvent(composingEvent) })
    expect(container.querySelector('[role="dialog"][aria-modal="true"]')).not.toBeNull()

    // Open inline-ask sub-panel; first iframe escape closes inline-ask, second exits fullscreen
    const askToggle = container.querySelector<HTMLButtonElement>('[data-avenlo-explain-companion-pill]')
    expect(askToggle).not.toBeNull()
    await act(async () => { askToggle?.click() })
    expect(container.querySelector('[data-avenlo-explain-inline-ask]')).not.toBeNull()

    const iframe = container.querySelector<HTMLIFrameElement>('iframe')
    expect(iframe?.contentWindow).toBeTruthy()
    await act(async () => {
      window.dispatchEvent(new MessageEvent('message', {
        source: iframe!.contentWindow,
        data: { type: explainUi.EXPLAIN_ESCAPE_WIRE_KIND, token: 'call-escape-layers:0' },
      }))
    })
    expect(container.querySelector('[data-avenlo-explain-inline-ask]')).toBeNull()
    expect(container.querySelector('[role="dialog"][aria-modal="true"]')).not.toBeNull()

    await act(async () => {
      window.dispatchEvent(new MessageEvent('message', {
        source: iframe!.contentWindow,
        data: { type: explainUi.EXPLAIN_ESCAPE_WIRE_KIND, token: 'call-escape-layers:0' },
      }))
    })
    expect(container.querySelector('[role="dialog"][aria-modal="true"]')).toBeNull()
  })

  it('traps Tab and Shift+Tab keyboard focus inside the expanded aria-modal dialog', async () => {
    const mountRoot = createRoot(container)
    root = mountRoot
    await act(async () => {
      mountRoot.render(
        <ExplainWidgetCard
          {...standard}
          {...sessionHooks}
          sessionId={SessionId('sess-focus-trap')}
          callId="call-focus-trap"
          toolName={EXPLAIN_WIDGET_TOOL_NAME}
          phase="result"
          block={{
            kind: 'tool-result',
            seq: SessionSeq(305),
            time: 3550,
            callId: 'call-focus-trap',
            name: EXPLAIN_WIDGET_TOOL_NAME,
            args: { get: () => undefined } as never,
            call: { name: EXPLAIN_WIDGET_TOOL_NAME, argsRaw: '{}' },
            callTime: 3500,
            isError: false,
            content: [{ type: 'text', text: 'ok' }],
            meta: {
              kind: 'avenlo-explain',
              title: '焦点陷阱测试',
              html: '<div id="lab">focus-trap</div>',
              sizeBytes: 32,
            },
            subCalls: [],
          }}
          useDisclosure={() => ({ expanded: false, setExpanded: () => {}, toggle: () => {} })}
          openFile={() => {}}
          loadImage={Object.assign(async () => '', {})}
          useInput={selector => selector(makeInputState(''))}
          inputActions={makeInputActions(() => {})}
          t={formatZh}
          resolveConversationTarget={() => null}
        />,
      )
    })

    const expandBtn = container.querySelector<HTMLButtonElement>('[data-avenlo-explain-expand]')
    expect(expandBtn).not.toBeNull()
    await act(async () => { expandBtn?.click() })

    const dialog = container.querySelector<HTMLElement>('[role="dialog"][aria-modal="true"]')
    expect(dialog).not.toBeNull()
    const targets = Array.from(dialog!.querySelectorAll<HTMLElement>(
      'button:not([disabled]):not([tabindex="-1"]), a[href]:not([tabindex="-1"]), input:not([disabled]):not([tabindex="-1"]), textarea:not([disabled]):not([tabindex="-1"]), select:not([disabled]):not([tabindex="-1"]), iframe:not([tabindex="-1"]), [tabindex]:not([tabindex="-1"])',
    )).filter(el => !el.closest('[hidden]'))
    expect(targets.length).toBeGreaterThanOrEqual(2)
    const first = targets[0]!
    const last = targets[targets.length - 1]!

    // Shift+Tab on first focusable element wraps to last
    first.focus()
    expect(document.activeElement).toBe(first)
    const shiftTabEvent = new KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true, cancelable: true })
    await act(async () => { window.dispatchEvent(shiftTabEvent) })
    expect(shiftTabEvent.defaultPrevented).toBe(true)
    expect(document.activeElement).toBe(last)

    // Tab on last focusable element wraps back to first
    const tabEvent = new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true })
    await act(async () => { window.dispatchEvent(tabEvent) })
    expect(tabEvent.defaultPrevented).toBe(true)
    expect(document.activeElement).toBe(first)

    // Tab when focus escaped outside dialog pulls focus back to first
    expandBtn!.focus()
    expect(document.activeElement).toBe(expandBtn)
    const outsideTabEvent = new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true })
    await act(async () => { window.dispatchEvent(outsideTabEvent) })
    expect(outsideTabEvent.defaultPrevented).toBe(true)
    expect(document.activeElement).toBe(first)
  })

  it('implements roving tabIndex and arrow/Home/End keyboard navigation with focus sync on the teaching style radiogroup', async () => {
    const getTeachingStyle = vi.fn(async () => 'balanced' as const)
    const setTeachingStyle = vi.fn(async () => {})

    const mountRoot = createRoot(container)
    root = mountRoot
    await act(async () => {
      mountRoot.render(
        <ExplainWidgetCard
          {...standard}
          {...sessionHooks}
          sessionId={SessionId('sess-radio-kbd')}
          callId="call-radio-kbd"
          toolName={EXPLAIN_WIDGET_TOOL_NAME}
          phase="result"
          block={{
            kind: 'tool-result',
            seq: SessionSeq(310),
            time: 3600,
            callId: 'call-radio-kbd',
            name: EXPLAIN_WIDGET_TOOL_NAME,
            args: { get: () => undefined } as never,
            call: { name: EXPLAIN_WIDGET_TOOL_NAME, argsRaw: '{}' },
            callTime: 3550,
            content: [{ type: 'text', text: 'ok' }],
            isError: false,
            meta: {
              kind: 'avenlo-explain',
              title: '教学风格键盘导航',
              html: '<div id="lab">kbd</div>',
              sizeBytes: 30,
            },
            subCalls: [],
          }}
          useDisclosure={() => ({ expanded: false, setExpanded: () => {}, toggle: () => {} })}
          openFile={() => {}}
          loadImage={Object.assign(async () => '', {})}
          useInput={selector => selector(makeInputState(''))}
          inputActions={makeInputActions(() => {})}
          t={formatZh}
          resolveConversationTarget={() => null}
          getTeachingStyle={getTeachingStyle}
          setTeachingStyle={setTeachingStyle}
        />,
      )
      await Promise.resolve()
    })

    const radios = Array.from(
      container.querySelectorAll<HTMLButtonElement>('[data-avenlo-explain-teaching-style] button[role="radio"]'),
    )
    expect(radios).toHaveLength(4)
    const [balancedBtn, analogyBtn, handsOnBtn, conciseBtn] = radios
    if (
      balancedBtn === undefined
      || analogyBtn === undefined
      || handsOnBtn === undefined
      || conciseBtn === undefined
    ) {
      throw new Error('Expected 4 teaching style radio buttons')
    }

    // Initial roving tabIndex: only checked radio is tabbable
    expect(radios.map(btn => btn.tabIndex)).toEqual([0, -1, -1, -1])

    const dispatchKey = async (target: HTMLButtonElement, key: string): Promise<void> => {
      await act(async () => {
        target.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }))
        await Promise.resolve()
      })
    }

    // ArrowRight: balanced -> analogy-first
    balancedBtn.focus()
    await dispatchKey(balancedBtn, 'ArrowRight')
    expect(setTeachingStyle).toHaveBeenLastCalledWith('analogy-first')
    expect(analogyBtn.getAttribute('aria-checked')).toBe('true')
    expect(document.activeElement).toBe(analogyBtn)
    expect(radios.map(btn => btn.tabIndex)).toEqual([-1, 0, -1, -1])

    // ArrowDown: analogy-first -> hands-on-lab
    await dispatchKey(analogyBtn, 'ArrowDown')
    expect(setTeachingStyle).toHaveBeenLastCalledWith('hands-on-lab')
    expect(handsOnBtn.getAttribute('aria-checked')).toBe('true')
    expect(document.activeElement).toBe(handsOnBtn)
    expect(radios.map(btn => btn.tabIndex)).toEqual([-1, -1, 0, -1])

    // End: hands-on-lab -> concise-direct
    await dispatchKey(handsOnBtn, 'End')
    expect(setTeachingStyle).toHaveBeenLastCalledWith('concise-direct')
    expect(conciseBtn.getAttribute('aria-checked')).toBe('true')
    expect(document.activeElement).toBe(conciseBtn)
    expect(radios.map(btn => btn.tabIndex)).toEqual([-1, -1, -1, 0])

    // ArrowRight wraps: concise-direct -> balanced
    await dispatchKey(conciseBtn, 'ArrowRight')
    expect(setTeachingStyle).toHaveBeenLastCalledWith('balanced')
    expect(balancedBtn.getAttribute('aria-checked')).toBe('true')
    expect(document.activeElement).toBe(balancedBtn)
    expect(radios.map(btn => btn.tabIndex)).toEqual([0, -1, -1, -1])

    // ArrowLeft wraps: balanced -> concise-direct
    await dispatchKey(balancedBtn, 'ArrowLeft')
    expect(setTeachingStyle).toHaveBeenLastCalledWith('concise-direct')
    expect(conciseBtn.getAttribute('aria-checked')).toBe('true')
    expect(document.activeElement).toBe(conciseBtn)
    expect(radios.map(btn => btn.tabIndex)).toEqual([-1, -1, -1, 0])

    // ArrowUp: concise-direct -> hands-on-lab
    await dispatchKey(conciseBtn, 'ArrowUp')
    expect(setTeachingStyle).toHaveBeenLastCalledWith('hands-on-lab')
    expect(handsOnBtn.getAttribute('aria-checked')).toBe('true')
    expect(document.activeElement).toBe(handsOnBtn)
    expect(radios.map(btn => btn.tabIndex)).toEqual([-1, -1, 0, -1])

    // Home: hands-on-lab -> balanced
    await dispatchKey(handsOnBtn, 'Home')
    expect(setTeachingStyle).toHaveBeenLastCalledWith('balanced')
    expect(balancedBtn.getAttribute('aria-checked')).toBe('true')
    expect(document.activeElement).toBe(balancedBtn)
    expect(radios.map(btn => btn.tabIndex)).toEqual([0, -1, -1, -1])
  })

  it('supports remember-breakthrough aha action and one-shot style-replay offer without auto-sending', async () => {
    let hostDraft = ''
    const submitSpy = vi.fn()
    const sendSpy = vi.fn(async () => ({ ok: true as const }))
    const inputActions: InputActions = {
      ...makeInputActions((value) => { hostDraft = value }),
      submit: submitSpy,
    }
    const getTeachingStyle = vi.fn(async () => 'balanced' as const)
    const setTeachingStyle = vi.fn(async () => {})

    const mountRoot = createRoot(container)
    root = mountRoot
    await act(async () => {
      mountRoot.render(
        <ExplainWidgetCard
          {...standard}
          {...sessionHooks}
          sessionId={SessionId('sess-learning-p1')}
          callId="call-learning-p1"
          toolName={EXPLAIN_WIDGET_TOOL_NAME}
          phase="result"
          block={{
            kind: 'tool-result',
            seq: SessionSeq(311),
            time: 3700,
            callId: 'call-learning-p1',
            name: EXPLAIN_WIDGET_TOOL_NAME,
            args: { get: () => undefined } as never,
            call: { name: EXPLAIN_WIDGET_TOOL_NAME, argsRaw: '{}' },
            callTime: 3650,
            content: [{ type: 'text', text: 'ok' }],
            isError: false,
            meta: {
              kind: 'avenlo-explain',
              title: '二分查找闭区间边界',
              html: '<div id="lab">binary-search</div>',
              sizeBytes: 58,
            },
            subCalls: [],
          }}
          useDisclosure={() => ({ expanded: false, setExpanded: () => {}, toggle: () => {} })}
          openFile={() => {}}
          loadImage={Object.assign(async () => '', {})}
          useInput={selector => selector(makeInputState(hostDraft))}
          inputActions={inputActions}
          t={formatZh}
          resolveConversationTarget={() => ({
            readState: () => ({ draft: hostDraft, phase: 'plain' }),
            setDraft: (value) => { inputActions.setDraft(value) },
          })}
          sendPrompt={sendSpy}
          getTeachingStyle={getTeachingStyle}
          setTeachingStyle={setTeachingStyle}
        />,
      )
      await Promise.resolve()
    })

    // Seed liveState from genuine iframe postMessage so all 3 actions carry title + liveState
    const iframe = container.querySelector<HTMLIFrameElement>('iframe')
    expect(iframe?.contentWindow).toBeTruthy()
    await act(async () => {
      window.dispatchEvent(new MessageEvent('message', {
        source: iframe!.contentWindow,
        data: {
          type: EXPLAIN_STATE_WIRE_KIND,
          token: 'call-learning-p1:0',
          summary: 'left=3, right=5, mid=4',
        },
      }))
    })
    expect(container.querySelector('[data-avenlo-explain-live-state]')?.textContent).toContain('left=3, right=5, mid=4')

    // 1. Aha receipt includes "记住这个突破" alongside existing quick actions and pre-fills memory draft only
    const ahaBtn = container.querySelector<HTMLButtonElement>('[data-avenlo-explain-action="aha"]')
    expect(ahaBtn).not.toBeNull()
    act(() => { ahaBtn?.click() })

    const rememberBtn = container.querySelector<HTMLButtonElement>('[data-avenlo-explain-aha-action="remember"]')
    expect(rememberBtn).not.toBeNull()
    expect(rememberBtn?.textContent).toBe(zh.ahaNextRememberBreakthrough)
    act(() => { rememberBtn?.click() })

    expect(hostDraft).toContain('帮我记一下')
    expect(hostDraft).toContain('二分查找闭区间边界')
    expect(hostDraft).toContain('left=3, right=5, mid=4')
    expect(container.querySelector('[data-avenlo-explain-receipt]')?.textContent).toBe(zh.receiptRememberBreakthrough)
    expect(sendSpy).not.toHaveBeenCalled()
    expect(submitSpy).not.toHaveBeenCalled()

    // 2. One-shot "按新风格重讲这步" stays hidden on mount/external sync, appears on card switch, supports dismiss and prefill
    expect(container.querySelector('[data-avenlo-explain-style-replay]')).toBeNull()
    act(() => {
      window.dispatchEvent(new CustomEvent(explainUi.EXPLAIN_TEACHING_STYLE_CHANGED_EVENT, {
        detail: { style: 'analogy-first' },
      }))
    })
    expect(container.querySelector('[data-avenlo-explain-style-replay]')).toBeNull()

    const handsOnBtn = container.querySelector<HTMLButtonElement>('[data-avenlo-explain-style="hands-on-lab"]')
    await act(async () => {
      handsOnBtn?.click()
      await Promise.resolve()
    })
    const replayBanner = container.querySelector('[data-avenlo-explain-style-replay="hands-on-lab"]')
    expect(replayBanner).not.toBeNull()
    const replayActionBtn = replayBanner?.querySelector<HTMLButtonElement>('[data-avenlo-explain-style-replay-action]')
    expect(replayActionBtn?.textContent).toBe('按「动手实验」重讲这步')

    // Dismissing hides the one-shot banner without modifying draft
    hostDraft = ''
    const dismissBtn = replayBanner?.querySelector<HTMLButtonElement>('[data-avenlo-explain-style-replay-dismiss]')
    expect(dismissBtn).not.toBeNull()
    act(() => { dismissBtn?.click() })
    expect(container.querySelector('[data-avenlo-explain-style-replay]')).toBeNull()
    expect(hostDraft).toBe('')

    // Switching again offers replay; clicking pre-fills draft with new style + title + liveState and auto-dismisses
    const conciseBtn = container.querySelector<HTMLButtonElement>('[data-avenlo-explain-style="concise-direct"]')
    await act(async () => {
      conciseBtn?.click()
      await Promise.resolve()
    })
    const secondReplayBtn = container.querySelector<HTMLButtonElement>('[data-avenlo-explain-style-replay="concise-direct"] [data-avenlo-explain-style-replay-action]')
    expect(secondReplayBtn?.textContent).toBe('按「极简直达」重讲这步')
    act(() => { secondReplayBtn?.click() })

    expect(container.querySelector('[data-avenlo-explain-style-replay]')).toBeNull()
    expect(hostDraft).toContain('极简直达')
    expect(hostDraft).toContain('二分查找闭区间边界')
    expect(hostDraft).toContain('left=3, right=5, mid=4')
    expect(container.querySelector('[data-avenlo-explain-receipt]')?.textContent).toBe(zh.receiptStyleReplay)
    expect(sendSpy).not.toHaveBeenCalled()
    expect(submitSpy).not.toHaveBeenCalled()
  })

  it('detects overflow in 961-984px range, guards IME & Escape in inlineAskInput, deduplicates rapid inline sends, and renders dismissible runtime alert', async () => {
    let hostDraft = ''
    let resolveSend: ((res: { readonly ok: true }) => void) | undefined
    const sendSpy = vi.fn(() => new Promise<{ readonly ok: true }>((resolve) => { resolveSend = resolve }))
    const inputActions: InputActions = makeInputActions((value) => { hostDraft = value })

    const mountRoot = createRoot(container)
    root = mountRoot
    await act(async () => {
      mountRoot.render(
        <ExplainWidgetCard
          {...standard}
          {...sessionHooks}
          sessionId={SessionId('sess-a11y-fix')}
          callId="call-a11y-fix"
          toolName={EXPLAIN_WIDGET_TOOL_NAME}
          phase="result"
          block={{
            kind: 'tool-result',
            seq: SessionSeq(312),
            time: 3800,
            callId: 'call-a11y-fix',
            name: EXPLAIN_WIDGET_TOOL_NAME,
            args: { get: () => undefined } as never,
            call: { name: EXPLAIN_WIDGET_TOOL_NAME, argsRaw: '{}' },
            callTime: 3750,
            content: [{ type: 'text', text: 'ok' }],
            isError: false,
            meta: {
              kind: 'avenlo-explain',
              title: 'B+ 树分裂实验台',
              html: '<div id="lab">bplus-tree</div>',
              sizeBytes: 48,
            },
            subCalls: [],
          }}
          useDisclosure={() => ({ expanded: false, setExpanded: () => {}, toggle: () => {} })}
          openFile={() => {}}
          loadImage={Object.assign(async () => '', {})}
          useInput={selector => selector(makeInputState(hostDraft))}
          inputActions={inputActions}
          t={formatZh}
          resolveConversationTarget={() => ({
            readState: () => ({ draft: hostDraft, phase: 'plain' }),
            setDraft: (value) => { inputActions.setDraft(value) },
          })}
          sendPrompt={sendSpy}
        />,
      )
      await Promise.resolve()
    })

    const iframe = container.querySelector<HTMLIFrameElement>('iframe')
    expect(iframe?.contentWindow).toBeTruthy()

    // 1. rawHeight = 970 (> MAX_FRAME_HEIGHT_PX 960, within old +24 blind spot) triggers overflow expand button
    await act(async () => {
      window.dispatchEvent(new MessageEvent('message', {
        source: iframe!.contentWindow,
        data: {
          type: EXPLAIN_HEIGHT_WIRE_KIND,
          token: 'call-a11y-fix:0',
          height: MAX_FRAME_HEIGHT_PX + 10,
        },
      }))
    })
    expect(container.querySelector('[data-avenlo-explain-overflow-expand]')).not.toBeNull()

    // 2. Runtime error bar uses role="alert" and can be dismissed via close button
    await act(async () => {
      window.dispatchEvent(new MessageEvent('message', {
        source: iframe!.contentWindow,
        data: {
          type: EXPLAIN_ERROR_WIRE_KIND,
          token: 'call-a11y-fix:0',
          sourceKind: 'error',
          message: 'Uncaught ReferenceError: splitLeaf is not defined',
        },
      }))
    })
    const runtimeAlert = container.querySelector<HTMLElement>('[data-avenlo-explain-error-banner]')
    expect(runtimeAlert).not.toBeNull()
    expect(runtimeAlert?.getAttribute('role')).toBe('alert')
    const dismissRuntimeBtn = runtimeAlert?.querySelector<HTMLButtonElement>('[data-avenlo-explain-error-dismiss]')
    expect(dismissRuntimeBtn).not.toBeNull()
    await act(async () => { dismissRuntimeBtn?.click() })
    expect(container.querySelector('[data-avenlo-explain-error-banner]')).toBeNull()

    // 3. Inline ask bar: confused opens bar without writing hostDraft;
    // Escape closes & restores focus; IME Enter is ignored; rapid double send calls sendPrompt once.
    const confusedBtn = container.querySelector<HTMLButtonElement>('[data-avenlo-explain-action="confused"]')!
    await act(async () => { confusedBtn.click() })
    expect(hostDraft).toBe('')
    let askInput = container.querySelector<HTMLInputElement>('[data-avenlo-explain-inline-ask] input')!
    expect(askInput).not.toBeNull()

    await act(async () => {
      askInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true, cancelable: true }))
      const legacyImeEvent = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })
      Object.defineProperty(legacyImeEvent, 'keyCode', { value: 229 })
      askInput.dispatchEvent(legacyImeEvent)
    })
    expect(sendSpy).not.toHaveBeenCalled()

    await act(async () => {
      askInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
    })
    expect(container.querySelector('[data-avenlo-explain-inline-ask]')).toBeNull()

    await act(async () => { confusedBtn.click() })
    askInput = container.querySelector<HTMLInputElement>('[data-avenlo-explain-inline-ask] input')!
    const sendBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('[data-avenlo-explain-inline-ask] button'))
      .find(btn => btn.textContent === zh.confirmSend)!
    act(() => {
      sendBtn.click()
      sendBtn.click()
    })
    expect(sendSpy).toHaveBeenCalledTimes(1)
    await act(async () => {
      resolveSend?.({ ok: true })
      await Promise.resolve()
    })
  })

  it('isolates preparing explain call tracking across concurrent sessions reusing call_0', () => {
    const sessAStart = {
      type: 'assistant/live-chunk' as const,
      seq: SessionSeq(1),
      time: 100,
      data: {
        attemptId: 'att-cross-a' as never,
        turn: 1,
        step: 1,
        chunk: {
          type: 'tool-call-delta' as const,
          index: 0,
          id: 'call_0' as never,
          name: EXPLAIN_WIDGET_TOOL_NAME,
          argumentsDelta: '{"title":',
        },
      },
    }
    const sessANameless = {
      type: 'assistant/live-chunk' as const,
      seq: SessionSeq(2),
      time: 110,
      data: {
        attemptId: 'att-cross-a' as never,
        turn: 1,
        step: 1,
        chunk: {
          type: 'tool-call-delta' as const,
          index: 0,
          id: 'call_0' as never,
          name: '',
          argumentsDelta: '"Session A"',
        },
      },
    }
    const sessAEnd = {
      type: 'assistant/live-chunk' as const,
      seq: SessionSeq(3),
      time: 120,
      data: {
        attemptId: 'att-cross-a' as never,
        turn: 1,
        step: 1,
        chunk: {
          type: 'block-end' as const,
          index: 0,
          block: {
            type: 'tool-call' as const,
            id: 'call_0' as never,
            name: EXPLAIN_WIDGET_TOOL_NAME,
            arguments: '{"title":"Session A","html":"<div/>"}',
          },
        },
      },
    }
    const sessBReadStart = {
      type: 'assistant/live-chunk' as const,
      seq: SessionSeq(1),
      time: 105,
      data: {
        attemptId: 'att-cross-b-read' as never,
        turn: 1,
        step: 1,
        chunk: {
          type: 'tool-call-delta' as const,
          index: 0,
          id: 'call_0' as never,
          name: 'read',
          argumentsDelta: '{"path":',
        },
      },
    }
    const sessBReadNameless = {
      type: 'assistant/live-chunk' as const,
      seq: SessionSeq(2),
      time: 106,
      data: {
        attemptId: 'att-cross-b-read' as never,
        turn: 1,
        step: 1,
        chunk: {
          type: 'tool-call-delta' as const,
          index: 0,
          id: 'call_0' as never,
          name: '',
          argumentsDelta: '"a.ts"}',
        },
      },
    }
    const sessBReadEnd = {
      type: 'assistant/live-chunk' as const,
      seq: SessionSeq(3),
      time: 107,
      data: {
        attemptId: 'att-cross-b-read' as never,
        turn: 1,
        step: 1,
        chunk: {
          type: 'block-end' as const,
          index: 0,
          block: { type: 'tool-call' as const, id: 'call_0' as never, name: 'read', arguments: '{"path":"a.ts"}' },
        },
      },
    }
    const sessBReadCall = {
      type: 'tool/call' as const,
      seq: SessionSeq(4),
      time: 108,
      data: { callId: 'call_0' as never, name: 'read', arguments: '{"path":"a.ts"}', turn: 1, step: 1 },
    }
    const sessBReadResult = {
      type: 'tool/result' as const,
      seq: SessionSeq(5),
      time: 109,
      surfaceOp: 'append' as const,
      data: {
        turn: 1,
        step: 1,
        message: {
          role: 'tool' as const,
          id: 'msg-b-read' as never,
          toolCallId: 'call_0' as never,
          source: { kind: 'tool' as const, callId: 'call_0' as never },
          content: [{ type: 'text' as const, text: 'ok' }],
          isError: false,
        },
      },
    }

    // 1. Session B running `read` with `call_0` never steals or deletes Session A's preparing explain call.
    expect(explainWidgetDefinition.match(sessAStart)).toEqual({ id: 'call_0', role: 'start' })
    expect(explainWidgetDefinition.match(sessBReadStart)).toBeNull()
    expect(explainWidgetDefinition.match(sessBReadNameless)).toBeNull()
    expect(explainWidgetDefinition.match(sessBReadEnd)).toBeNull()
    expect(explainWidgetDefinition.match(sessBReadCall)).toBeNull()
    expect(explainWidgetDefinition.match(sessBReadResult)).toEqual({ id: 'call_0', role: 'update' })
    expect(explainWidgetDefinition.match(sessANameless)).toEqual({ id: 'call_0', role: 'update' })

    // 2. Session B ALSO running `avenlo_explain_widget` with `call_0` and settling first still keeps Session A intact.
    const sessBExplainStart = {
      ...sessAStart,
      data: { ...sessAStart.data, attemptId: 'att-cross-b-explain' as never },
    }
    const sessBExplainEnd = {
      ...sessAEnd,
      data: { ...sessAEnd.data, attemptId: 'att-cross-b-explain' as never },
    }
    const sessBExplainCall = {
      type: 'tool/call' as const,
      seq: SessionSeq(4),
      time: 108,
      data: { callId: 'call_0' as never, name: EXPLAIN_WIDGET_TOOL_NAME, arguments: '{}', turn: 1, step: 1 },
    }
    expect(explainWidgetDefinition.match(sessBExplainStart)).toEqual({ id: 'call_0', role: 'start' })
    expect(explainWidgetDefinition.match(sessBExplainEnd)).toEqual({ id: 'call_0', role: 'start' })
    expect(explainWidgetDefinition.match(sessBExplainCall)).toEqual({ id: 'call_0', role: 'start' })
    expect(explainWidgetDefinition.match(sessANameless)).toEqual({ id: 'call_0', role: 'update' })

    // Clean up Session A cleanly.
    expect(explainWidgetDefinition.match(sessAEnd)).toEqual({ id: 'call_0', role: 'start' })
    expect(explainWidgetDefinition.match(sessANameless)).toBeNull()
  })
})
