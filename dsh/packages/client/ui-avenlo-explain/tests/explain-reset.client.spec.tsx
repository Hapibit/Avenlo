// @vitest-environment jsdom
import type { InputActions, InputState } from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { GlobalStandardProps, SessionStandardProps } from '@deepseek-ai/dsh-client-ui-slots/client'
import { SessionId, SessionSeq } from '@deepseek-ai/dsh-session/types'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  en,
  EXPLAIN_ERROR_WIRE_KIND,
  EXPLAIN_FRAME_SANDBOX,
  EXPLAIN_HEIGHT_WIRE_KIND,
  EXPLAIN_OFFLINE_CSP,
  EXPLAIN_PROMPT_WIRE_KIND,
  EXPLAIN_SHELL_CSP,
  EXPLAIN_WIDGET_TOOL_NAME,
  explainFramePool,
  explainStateSnapshotStore,
  ExplainWidgetCard,
  zh,
  type ExplainToolViewCardProps,
} from '../src/client/index.ts'
import { EXPLAIN_STATE_WIRE_KIND } from '../src/client/frame.ts'

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined
}

function unboundSlotHook(): never {
  throw new Error('Explain reset test fixture has no backing source for this Slot hook')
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
  let text = zhMessages.get(key) ?? key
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

function makeResetCardProps(overrides?: {
  readonly sessionId?: SessionId
  readonly callId?: string
  readonly preferredHeight?: number
  readonly sendPrompt?: ExplainToolViewCardProps['sendPrompt']
  readonly onReaction?: ExplainToolViewCardProps['onReaction']
  readonly inputActions?: InputActions
}): ExplainToolViewCardProps {
  const title = '傅里叶级数波形实验台'
  const html = '<div id="app"><input id="harmonics" type="range" value="3"></div>'
  const callId = overrides?.callId ?? 'call-reset-1'
  return {
    ...standardProps,
    ...sessionHooks,
    sessionId: overrides?.sessionId ?? SessionId('sess-reset-1'),
    callId,
    toolName: EXPLAIN_WIDGET_TOOL_NAME,
    phase: 'result',
    block: {
      kind: 'tool-result',
      seq: SessionSeq(15),
      time: 1000,
      callId,
      name: EXPLAIN_WIDGET_TOOL_NAME,
      args: { get: () => undefined } as never,
      call: { name: EXPLAIN_WIDGET_TOOL_NAME, argsRaw: JSON.stringify({ title }) },
      callTime: 950,
      content: [{ type: 'text', text: 'ok' }],
      isError: false,
      meta: {
        kind: 'avenlo-explain',
        title,
        html,
        preferredHeight: overrides?.preferredHeight ?? 320,
        sizeBytes: html.length,
      },
      subCalls: [],
    },
    useDisclosure: () => ({ expanded: false, setExpanded: () => {}, toggle: () => {} }),
    openFile: () => {},
    loadImage: Object.assign(async () => '', {}),
    useInput: <T,>(selector: (state: InputState) => T): T => selector(makeInputState()),
    inputActions: overrides?.inputActions ?? {
      insertQuote: () => true,
      captureInsertion: () => ({ start: 0, end: 0, draftRev: 1 }),
      insertText: () => true,
      setDraft: () => {},
      persistDraft: () => {},
      addAttachments: () => true,
      removeAttachment: () => {},
      pruneAttachments: () => {},
      submit: () => {},
    },
    t: formatZh,
    resolveConversationTarget: () => null,
    ...(overrides?.sendPrompt === undefined ? {} : { sendPrompt: overrides.sendPrompt }),
    ...(overrides?.onReaction === undefined ? {} : { onReaction: overrides.onReaction }),
  }
}

describe('ExplainWidgetCard one-click Reset', () => {
  let container: HTMLDivElement
  let root: Root | undefined

  beforeEach(() => {
    globalThis.IS_REACT_ACT_ENVIRONMENT = true
    container = document.createElement('div')
    document.body.appendChild(container)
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
  })

  it('keeps symmetric zh/en copy for the one-click reset action and receipt', () => {
    expect(Object.keys(en).sort()).toEqual(Object.keys(zh).sort())
    expect(zh.resetWidget).toBe('重置实验')
    expect(en.resetWidget).toBe('Reset')
    expect(zh.resetWidgetHint.length).toBeGreaterThan(0)
    expect(en.resetWidgetHint.length).toBeGreaterThan(0)
    expect(zh.receiptResetWidget.length).toBeGreaterThan(0)
    expect(en.receiptResetWidget.length).toBeGreaterThan(0)
  })

  it('remounts sandboxed iframe with incremented resetNonce, clears runtime errors/state, preserves CSP, and emits zero side effects', async () => {
    vi.useFakeTimers()
    const sendPrompt = vi.fn(async () => ({ ok: true as const }))
    const onReaction = vi.fn()
    const setDraft = vi.fn()
    const submit = vi.fn()

    root = createRoot(container)
    await act(async () => {
      root!.render(createElement(ExplainWidgetCard, makeResetCardProps({
        callId: 'call-reset-main',
        preferredHeight: 340,
        sendPrompt,
        onReaction,
        inputActions: {
          insertQuote: () => true,
          captureInsertion: () => ({ start: 0, end: 0, draftRev: 1 }),
          insertText: () => true,
          setDraft,
          persistDraft: () => {},
          addAttachments: () => true,
          removeAttachment: () => {},
          pruneAttachments: () => {},
          submit,
        },
      })))
    })

    const initialIframe = container.querySelector<HTMLIFrameElement>('iframe')
    expect(initialIframe).not.toBeNull()
    expect(initialIframe?.getAttribute('sandbox')).toBe(EXPLAIN_FRAME_SANDBOX)
    expect(initialIframe?.getAttribute('srcdoc')).toContain('call-reset-main:0')

    // Simulate user exploration state: resized height, live state, reaction, runtime error, and pending prompt confirmation
    await act(async () => {
      window.dispatchEvent(new MessageEvent('message', {
        source: initialIframe!.contentWindow,
        data: { type: EXPLAIN_HEIGHT_WIRE_KIND, token: 'call-reset-main:0', height: 520, clipped: true },
      }))
      window.dispatchEvent(new MessageEvent('message', {
        source: initialIframe!.contentWindow,
        data: { type: EXPLAIN_STATE_WIRE_KIND, token: 'call-reset-main:0', summary: 'harmonics=9 · square' },
      }))
      window.dispatchEvent(new MessageEvent('message', {
        source: initialIframe!.contentWindow,
        data: {
          type: EXPLAIN_ERROR_WIRE_KIND,
          token: 'call-reset-main:0',
          sourceKind: 'error',
          message: 'RangeError: Invalid harmonic index',
          line: 18,
          col: 4,
        },
      }))
      window.dispatchEvent(new MessageEvent('message', {
        source: initialIframe!.contentWindow,
        data: {
          type: EXPLAIN_PROMPT_WIRE_KIND,
          token: 'call-reset-main:0',
          mode: 'send',
          text: '解释一下吉布斯现象',
        },
      }))
    })

    const ahaBtn = container.querySelector<HTMLButtonElement>('[data-avenlo-explain-action="aha"]')!
    await act(async () => { ahaBtn.click() })
    expect(onReaction).toHaveBeenCalledTimes(1)
    expect(ahaBtn.getAttribute('data-active')).toBe('true')
    expect(initialIframe?.style.height).toBe('520px')
    expect(container.querySelector('[data-avenlo-explain-error-banner]')?.textContent).toContain('RangeError')
    expect(container.querySelector('[data-avenlo-explain-live-state]')?.textContent).toContain('harmonics=9')
    expect(container.querySelector('[data-avenlo-explain-confirm]')).not.toBeNull()

    // Reset lives in the overflow More menu so the card header stays uncluttered
    expect(container.querySelector('[data-avenlo-explain-reset]')).toBeNull()
    const moreBtn = container.querySelector<HTMLButtonElement>('[data-avenlo-explain-more]')
    expect(moreBtn).not.toBeNull()

    const findMenuReset = (rootEl: ParentNode): HTMLButtonElement | undefined =>
      Array.from(rootEl.querySelectorAll<HTMLButtonElement>('button[role="menuitem"]'))
        .find(b => b.textContent === zh.resetWidget || b.textContent === zh.resetWidgetConfirm)

    await act(async () => { moreBtn?.click() })
    let resetItem = findMenuReset(document.body)
    expect(resetItem).toBeDefined()
    expect(resetItem?.textContent).toBe(zh.resetWidget)

    onReaction.mockClear()
    await act(async () => { resetItem?.click() })
    resetItem = findMenuReset(document.body)
    expect(resetItem?.textContent).toBe(zh.resetWidgetConfirm)
    expect(container.querySelector<HTMLIFrameElement>('iframe')).toBe(initialIframe)

    // Auto-reverts confirmation if user does not confirm within 4s
    await act(async () => { vi.advanceTimersByTime(4100) })
    resetItem = findMenuReset(document.body)
    expect(resetItem?.textContent).toBe(zh.resetWidget)
    expect(container.querySelector<HTMLIFrameElement>('iframe')).toBe(initialIframe)

    // Two clicks execute the actual reset and close the menu
    await act(async () => { findMenuReset(document.body)?.click() })
    await act(async () => { findMenuReset(document.body)?.click() })

    const remountedIframe = container.querySelector<HTMLIFrameElement>('iframe')
    expect(remountedIframe).not.toBeNull()
    expect(remountedIframe).not.toBe(initialIframe)
    expect(remountedIframe?.getAttribute('sandbox')).toBe(EXPLAIN_FRAME_SANDBOX)
    expect(remountedIframe?.style.height).toBe('340px')
    const remountedSrcDoc = remountedIframe?.getAttribute('srcdoc') ?? ''
    expect(remountedSrcDoc).toContain('call-reset-main:1')
    expect(remountedSrcDoc).toContain(EXPLAIN_SHELL_CSP)
    expect(remountedSrcDoc).toContain(EXPLAIN_OFFLINE_CSP)

    // Clears runtime errors, live state, reaction highlight, pending confirmation, and shows transient receipt
    expect(container.querySelector('[data-avenlo-explain-error-banner]')).toBeNull()
    expect(container.querySelector('[data-avenlo-explain-live-state]')).toBeNull()
    expect(container.querySelector('[data-avenlo-explain-confirm]')).toBeNull()
    expect(container.querySelector('[data-avenlo-explain-action="aha"]')?.getAttribute('data-active')).toBeNull()
    expect(container.querySelector('[data-avenlo-explain-receipt]')?.textContent).toBe(zh.receiptResetWidget)

    // Zero LLM tokens / zero host side effects
    expect(sendPrompt).not.toHaveBeenCalled()
    expect(setDraft).not.toHaveBeenCalled()
    expect(submit).not.toHaveBeenCalled()
    expect(onReaction).not.toHaveBeenCalled()

    // Stale error from pre-reset token (:0) must be ignored
    await act(async () => {
      window.dispatchEvent(new MessageEvent('message', {
        source: remountedIframe!.contentWindow,
        data: {
          type: EXPLAIN_ERROR_WIRE_KIND,
          token: 'call-reset-main:0',
          sourceKind: 'error',
          message: 'Stale pre-reset error',
        },
      }))
    })
    expect(container.querySelector('[data-avenlo-explain-error-banner]')).toBeNull()

    // Transient reset receipt auto-clears cleanly
    await act(async () => { vi.advanceTimersByTime(3600) })
    expect(container.querySelector('[data-avenlo-explain-receipt]')).toBeNull()

    // Repeated two-step reset via overflow menu increments nonce again (:1 -> :2)
    await act(async () => { moreBtn?.click() })
    await act(async () => { findMenuReset(document.body)?.click() })
    expect(findMenuReset(document.body)?.textContent).toBe(zh.resetWidgetConfirm)
    await act(async () => { findMenuReset(document.body)?.click() })
    expect(container.querySelector<HTMLIFrameElement>('iframe')?.getAttribute('srcdoc')).toContain('call-reset-main:2')
  })

  it('supports one-click reset inside the expanded fullscreen lab toolbar overflow menu without exiting fullscreen', async () => {
    root = createRoot(container)
    await act(async () => {
      root!.render(createElement(ExplainWidgetCard, makeResetCardProps({
        sessionId: SessionId('sess-reset-lab'),
        callId: 'call-reset-lab',
      })))
    })

    const expandBtn = container.querySelector<HTMLButtonElement>('[data-avenlo-explain-expand]')!
    await act(async () => { expandBtn.click() })
    expect(container.querySelector('[data-avenlo-explain-stage="expanded"]')).not.toBeNull()

    const iframeBefore = container.querySelector<HTMLIFrameElement>('iframe')!
    await act(async () => {
      window.dispatchEvent(new MessageEvent('message', {
        source: iframeBefore.contentWindow,
        data: {
          type: EXPLAIN_ERROR_WIRE_KIND,
          token: 'call-reset-lab:0',
          sourceKind: 'error',
          message: 'Fullscreen runtime boom',
        },
      }))
    })
    expect(container.querySelector('[data-avenlo-explain-stage="expanded"] [data-avenlo-explain-fix]')).not.toBeNull()

    const expandedStage = container.querySelector('[data-avenlo-explain-stage="expanded"]')!
    expect(expandedStage.querySelector('[data-avenlo-explain-reset]')).toBeNull()
    const fullscreenMoreBtn = expandedStage.querySelector<HTMLButtonElement>('[data-avenlo-explain-more]')
    expect(fullscreenMoreBtn).not.toBeNull()

    const findFullscreenReset = (): HTMLButtonElement | undefined =>
      Array.from(expandedStage.querySelectorAll<HTMLButtonElement>('button[role="menuitem"]'))
        .find(b => b.textContent === zh.resetWidget || b.textContent === zh.resetWidgetConfirm)

    await act(async () => { fullscreenMoreBtn?.click() })
    expect(findFullscreenReset()?.textContent).toBe(zh.resetWidget)

    await act(async () => { findFullscreenReset()?.click() })
    expect(findFullscreenReset()?.textContent).toBe(zh.resetWidgetConfirm)
    expect(container.querySelector<HTMLIFrameElement>('iframe')).toBe(iframeBefore)
    await act(async () => { findFullscreenReset()?.click() })

    // Remains expanded, remounts iframe with :1 token, clears error & resets companion pill tone to idle
    expect(container.querySelector('[data-avenlo-explain-stage="expanded"]')).not.toBeNull()
    const iframeAfter = container.querySelector<HTMLIFrameElement>('iframe')!
    expect(iframeAfter).not.toBe(iframeBefore)
    expect(iframeAfter.getAttribute('srcdoc')).toContain('call-reset-lab:1')
    expect(container.querySelector('[data-avenlo-explain-stage="expanded"] [data-avenlo-explain-fix]')).toBeNull()
    expect(container.querySelector('[data-avenlo-explain-companion-pill]')?.getAttribute('data-tone')).toBe('idle')
  })
})
