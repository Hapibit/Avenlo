// @vitest-environment jsdom
import { runInNewContext } from 'node:vm'
import { Context } from '@deepseek-ai/cordis'
import { LocaleRuntime } from '@deepseek-ai/dsh-client-locale/client'
import { AVENLO_EXPLAIN_REACTION_EVENT } from '@deepseek-ai/dsh-client-ui-avenlo-kit/client'
import type { InputActions, InputState } from '@deepseek-ai/dsh-client-ui-conversation/client'
import { SlotRegistry } from '@deepseek-ai/dsh-client-ui-renderer/client'
import type { GlobalStandardProps, SessionStandardProps } from '@deepseek-ai/dsh-client-ui-slots/client'
import { SessionId, SessionSeq } from '@deepseek-ai/dsh-session/types'
import { act, type ComponentProps } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { TRANSIENT_RECEIPT_MS, explainStateSnapshotStore } from '../src/client/explain-card-runtime.ts'
import {
  EXPLAIN_STATE_WIRE_KIND,
  MAX_EXPLAIN_REACTION_CONCEPT_ID_CHARS,
  MAX_EXPLAIN_REACTION_DETAIL_CHARS,
  MAX_EXPLAIN_REACTION_ERROR_TAG_CHARS,
} from '../src/client/frame.ts'
import * as explainUi from '../src/client/index.ts'
import {
  EXPLAIN_REACTION_WIRE_KIND,
  EXPLAIN_WIDGET_TOOL_NAME,
  ExplainFrameLruPool,
  ExplainWidgetCard,
  ReactionRateGate,
  buildExplainFrameDoc,
  buildExplainShellDoc,
  en,
  explainFramePool,
  validateExplainFrameMessage,
  zh,
  type ExplainReactionEvent,
  type ExplainSendResult,
  type ExplainUiKey,
} from '../src/client/index.ts'

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined
}

type CardProps = ComponentProps<typeof ExplainWidgetCard>

function unboundSlotHook(): never {
  throw new Error('Unexpected slot hook call in study-escape-hatch-and-reaction test')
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

function makeInputState(draft = ''): InputState {
  return {
    draft,
    phase: 'plain',
    uploading: false,
    attachments: [],
    references: [],
    submitReady: false,
    submitting: false,
  } as never
}

function makeInputActions(setDraft: (text: string) => void = vi.fn()): InputActions {
  return {
    setDraft,
    insertText: vi.fn(),
    submit: vi.fn(),
    focus: vi.fn(),
  } as never
}

function makeTranslator(dict: Readonly<Record<ExplainUiKey, string>>): CardProps['t'] {
  const entries: ReadonlyMap<string, string> = new Map(Object.entries(dict))
  return (key, params) => {
    let text = entries.get(key) ?? key
    if (params !== undefined) {
      for (const [paramKey, value] of Object.entries(params)) {
        text = text.replaceAll(`{${paramKey}}`, String(value))
      }
    }
    return text
  }
}

function makeResultBlock(callId: string, title: string, summary?: string) {
  return {
    kind: 'tool-result' as const,
    seq: SessionSeq(42),
    time: 2_000,
    callId,
    name: EXPLAIN_WIDGET_TOOL_NAME,
    args: { get: () => undefined } as never,
    call: { name: EXPLAIN_WIDGET_TOOL_NAME, argsRaw: '{}' },
    callTime: 1_950,
    content: [{ type: 'text' as const, text: 'ok' }],
    isError: false,
    meta: {
      kind: 'avenlo-explain' as const,
      title,
      ...(summary === undefined ? {} : { summary }),
      html: `<div>${title}</div>`,
      preferredHeight: 320,
      sizeBytes: 48,
    },
    subCalls: [],
  }
}

function extractFirstScript(html: string): string {
  const match = html.match(/<script>([\s\S]*?)<\/script>/u)
  if (match?.[1] === undefined) throw new Error('Expected inline bridge script')
  return match[1]
}

describe('Explain structured reportReaction & Escape Hatch footer', () => {
  let container: HTMLDivElement
  let root: Root | undefined

  beforeEach(() => {
    globalThis.IS_REACT_ACT_ENVIRONMENT = true
    container = document.createElement('div')
    document.body.appendChild(container)
    explainStateSnapshotStore.clear()
  })

  afterEach(async () => {
    if (root !== undefined) {
      const mounted = root
      root = undefined
      await act(async () => { mounted.unmount() })
    }
    container.remove()
    explainStateSnapshotStore.clear()
    explainFramePool.clear()
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('validates and forwards structured reportReaction fields through inner frame, shell relay, host bridge, Cordis bus, and AVENLO_EXPLAIN_REACTION_EVENT', async () => {
    expect(EXPLAIN_REACTION_WIRE_KIND).toBe(AVENLO_EXPLAIN_REACTION_EVENT)

    // 1. Inner iframe script validates and posts optional structured fields with 160-char detail.
    const innerDoc = buildExplainFrameDoc({
      html: '<div>Bayes Lab</div>',
      theme: { vars: {}, colorScheme: 'light' },
    })
    const innerParentPost = vi.fn((_msg: unknown, _target?: string) => {})
    const innerWin: {
      parent: { postMessage: typeof innerParentPost }
      addEventListener: () => void
      avenloExplain?: { reportReaction(payload: unknown): boolean }
    } = {
      parent: { postMessage: innerParentPost },
      addEventListener: () => {},
    }
    runInNewContext(extractFirstScript(innerDoc), {
      window: innerWin,
      parent: innerWin.parent,
      document: {
        documentElement: document.createElement('html'),
        body: document.createElement('body'),
        currentScript: { parentNode: { removeChild: vi.fn() } },
      },
      navigator: { userActivation: { isActive: true } },
      Date,
    })

    const detail160 = 'D'.repeat(MAX_EXPLAIN_REACTION_DETAIL_CHARS)
    const rawSha = 'ABCDEF0123456789abcdef0123456789'
    expect(innerWin.avenloExplain?.reportReaction({
      kind: 'confused',
      topic: '贝叶斯后验',
      detail: detail160,
      outcome: 'wrong',
      errorTag: '  prior-vs-likelihood  ',
      conceptId: '  study-bayes-01  ',
      escapeHatch: true,
      sourceRef: {
        libraryId: 'lib-prob',
        path: 'notes/bayes.pdf',
        title: 'Bayes Rule',
        page: 12,
        startLine: 44,
        expectedSha256: rawSha,
        graphFilePath: 'graphs/prob.json',
        nodeId: 'node-bayes',
      },
    })).toBe(true)

    expect(innerParentPost).toHaveBeenCalledTimes(1)
    const innerPosted = innerParentPost.mock.calls[0]?.[0] as Record<string, unknown>

    // 2. Outer shell stamps its own token and forwards allowlisted structured fields while dropping extras.
    const shellDoc = buildExplainShellDoc({
      innerDoc,
      token: 'call-struct-1:0',
      colorScheme: 'light',
    })
    const shellParentPost = vi.fn((_msg: unknown, _target?: string) => {})
    const innerFrameWin = { postMessage: vi.fn() }
    const shellHandlers: Array<(ev: { source: unknown; data: unknown }) => void> = []
    runInNewContext(extractFirstScript(shellDoc), {
      window: {
        parent: { postMessage: shellParentPost },
        addEventListener: (type: string, cb: (ev: { source: unknown; data: unknown }) => void) => {
          if (type === 'message') shellHandlers.push(cb)
        },
      },
      document: {
        getElementById: (id: string) => (id === 'avenlo-explain-inner' ? { contentWindow: innerFrameWin, addEventListener: () => {} } : null),
        currentScript: { parentNode: { removeChild: vi.fn() } },
      },
      navigator: { userActivation: { isActive: true } },
    })
    shellHandlers[0]?.({
      source: innerFrameWin,
      data: { ...innerPosted, token: 'forged-token', unexpectedExtra: 'drop-me' },
    })
    expect(shellParentPost).toHaveBeenCalledTimes(1)
    const shellPosted = shellParentPost.mock.calls[0]?.[0] as Record<string, unknown>
    expect(shellPosted.token).toBe('call-struct-1:0')
    expect(shellPosted.unexpectedExtra).toBeUndefined()

    // 3. Full plugin injection routes validated structured payload to BOTH Cordis and AVENLO_EXPLAIN_REACTION_EVENT.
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
    const windowReceived: ExplainReactionEvent[] = []
    ctx.on('avenlo/explain-reaction', (ev) => { cordisReceived.push(ev) })
    const onWindowReaction = (ev: Event): void => {
      windowReceived.push((ev as CustomEvent<ExplainReactionEvent>).detail)
    }
    window.addEventListener(AVENLO_EXPLAIN_REACTION_EVENT, onWindowReaction)

    try {
      const fiber = await ctx.plugin(explainUi)
      const entry = ctx.slots.entriesOfSlot('conversation.chat.node')
        .find(item => item.component === ExplainWidgetCard)
      const injected = typeof entry?.inject === 'function'
        ? Reflect.apply(entry.inject, undefined, [SessionId('sess-struct-1')]) as explainUi.ExplainCardInjected
        : undefined
      if (injected?.onReaction === undefined) throw new Error('Expected injected onReaction')
      const onReaction = injected.onReaction

      const mountRoot = createRoot(container)
      root = mountRoot
      await act(async () => {
        mountRoot.render(
          <ExplainWidgetCard
            {...standard}
            {...sessionHooks}
            sessionId={SessionId('sess-struct-1')}
            callId="call-struct-1"
            toolName={EXPLAIN_WIDGET_TOOL_NAME}
            phase="result"
            block={makeResultBlock('call-struct-1', '贝叶斯更新实验台')}
            useDisclosure={() => ({ expanded: false, setExpanded: () => {}, toggle: () => {} })}
            openFile={() => {}}
            loadImage={Object.assign(async () => '', {})}
            useInput={selector => selector(makeInputState())}
            inputActions={makeInputActions()}
            t={makeTranslator(zh)}
            resolveConversationTarget={() => null}
            onReaction={onReaction}
            pool={new ExplainFrameLruPool(4, 4)}
          />,
        )
      })

      const iframe = container.querySelector('iframe')
      expect(iframe).not.toBeNull()
      await act(async () => {
        window.dispatchEvent(new MessageEvent('message', {
          source: iframe?.contentWindow ?? null,
          data: shellPosted,
        }))
      })

      const expectedShape = {
        sessionId: SessionId('sess-struct-1'),
        callId: 'call-struct-1',
        title: '贝叶斯更新实验台',
        kind: 'confused',
        topic: '贝叶斯后验',
        detail: detail160,
        outcome: 'wrong',
        errorTag: 'prior-vs-likelihood',
        conceptId: 'study-bayes-01',
        escapeHatch: true,
        sourceRef: {
          libraryId: 'lib-prob',
          path: 'notes/bayes.pdf',
          title: 'Bayes Rule',
          page: 12,
          startLine: 44,
          expectedSha256: rawSha.toLowerCase(),
          graphFilePath: 'graphs/prob.json',
          nodeId: 'node-bayes',
        },
      }
      expect(cordisReceived).toHaveLength(1)
      expect(windowReceived).toHaveLength(1)
      expect(cordisReceived[0]).toMatchObject(expectedShape)
      expect(windowReceived[0]).toEqual(cordisReceived[0])
      await fiber.dispose()
    } finally {
      window.removeEventListener(AVENLO_EXPLAIN_REACTION_EVENT, onWindowReaction)
      await ctx.fiber.dispose()
    }
  })

  it('safely strips invalid outcome and malformed sourceRef, bounds errorTag/conceptId, and enforces activation, token, and rate gates', () => {
    // 1. Blocked user activation fails closed in both inner script and shell relay.
    const innerDoc = buildExplainFrameDoc({
      html: '<div>Gate Lab</div>',
      theme: { vars: {}, colorScheme: 'light' },
    })
    const innerParentPost = vi.fn((_msg: unknown, _target?: string) => {})
    const activation = { isActive: false }
    const innerWin: {
      parent: { postMessage: typeof innerParentPost }
      addEventListener: () => void
      avenloExplain?: { reportReaction(payload: unknown): boolean }
    } = {
      parent: { postMessage: innerParentPost },
      addEventListener: () => {},
    }
    runInNewContext(extractFirstScript(innerDoc), {
      window: innerWin,
      parent: innerWin.parent,
      document: {
        documentElement: document.createElement('html'),
        body: document.createElement('body'),
        currentScript: { parentNode: { removeChild: vi.fn() } },
      },
      navigator: { userActivation: activation },
      Date,
    })

    expect(innerWin.avenloExplain?.reportReaction({
      kind: 'explored',
      topic: 'blocked',
      outcome: 'correct',
      escapeHatch: true,
    })).toBe(false)
    expect(innerParentPost).not.toHaveBeenCalled()

    // With activation enabled, invalid optional values are stripped without crashing.
    activation.isActive = true
    expect(innerWin.avenloExplain?.reportReaction({
      kind: 'explored',
      topic: 'sanitize-test',
      outcome: 'invalid-enum',
      errorTag: 'E'.repeat(MAX_EXPLAIN_REACTION_ERROR_TAG_CHARS + 20),
      conceptId: 'C'.repeat(MAX_EXPLAIN_REACTION_CONCEPT_ID_CHARS + 20),
      escapeHatch: 'not-a-bool',
      sourceRef: ['malformed', 'array'],
    })).toBe(true)
    const postedFromInner = innerParentPost.mock.calls[0]?.[0] as Record<string, unknown>
    expect(postedFromInner.outcome).toBeUndefined()
    expect(postedFromInner.escapeHatch).toBeUndefined()
    expect(postedFromInner.sourceRef).toBeUndefined()
    expect(String(postedFromInner.errorTag)).toHaveLength(MAX_EXPLAIN_REACTION_ERROR_TAG_CHARS)
    expect(String(postedFromInner.conceptId)).toHaveLength(MAX_EXPLAIN_REACTION_CONCEPT_ID_CHARS)

    // 2. Shell relay drops structured reactions when shellUserActivation is inactive.
    const shellDoc = buildExplainShellDoc({
      innerDoc,
      token: 'tok-gate',
      colorScheme: 'light',
    })
    const shellParentPost = vi.fn((_msg: unknown, _target?: string) => {})
    const innerFrameWin = { postMessage: vi.fn() }
    const shellHandlers: Array<(ev: { source: unknown; data: unknown }) => void> = []
    runInNewContext(extractFirstScript(shellDoc), {
      window: {
        parent: { postMessage: shellParentPost },
        addEventListener: (type: string, cb: (ev: { source: unknown; data: unknown }) => void) => {
          if (type === 'message') shellHandlers.push(cb)
        },
      },
      document: {
        getElementById: (id: string) => (id === 'avenlo-explain-inner' ? { contentWindow: innerFrameWin, addEventListener: () => {} } : null),
        currentScript: { parentNode: { removeChild: vi.fn() } },
      },
      navigator: { userActivation: { isActive: false } },
    })
    shellHandlers[0]?.({
      source: innerFrameWin,
      data: { type: AVENLO_EXPLAIN_REACTION_EVENT, kind: 'confused', topic: 'blocked', outcome: 'skipped', escapeHatch: true },
    })
    expect(shellParentPost).not.toHaveBeenCalled()

    // 3. Host bridge validateExplainFrameMessage strips invalid fields and rejects untrusted source/token/oversized detail.
    const trustedSource = {} as MessageEventSource
    expect(validateExplainFrameMessage(
      {
        source: {} as MessageEventSource,
        data: { type: AVENLO_EXPLAIN_REACTION_EVENT, token: 'tok-gate', kind: 'aha', topic: 'ok' },
      },
      trustedSource,
      'tok-gate',
    )).toBeNull()
    expect(validateExplainFrameMessage(
      {
        source: trustedSource,
        data: { type: AVENLO_EXPLAIN_REACTION_EVENT, token: 'wrong-token', kind: 'aha', topic: 'ok' },
      },
      trustedSource,
      'tok-gate',
    )).toBeNull()
    expect(validateExplainFrameMessage(
      {
        source: trustedSource,
        data: {
          type: AVENLO_EXPLAIN_REACTION_EVENT,
          token: 'tok-gate',
          kind: 'aha',
          topic: 'ok',
          detail: 'X'.repeat(MAX_EXPLAIN_REACTION_DETAIL_CHARS + 1),
        },
      },
      trustedSource,
      'tok-gate',
    )).toBeNull()

    const sanitized = validateExplainFrameMessage(
      {
        source: trustedSource,
        data: {
          type: AVENLO_EXPLAIN_REACTION_EVENT,
          token: 'tok-gate',
          kind: 'confused',
          topic: '链式法则',
          detail: 'D'.repeat(MAX_EXPLAIN_REACTION_DETAIL_CHARS),
          outcome: 'bogus-outcome',
          errorTag: `  tag\u0000-${'A'.repeat(60)}  `,
          conceptId: `  cid\u0007-${'B'.repeat(120)}  `,
          escapeHatch: 1,
          sourceRef: { page: -5, startLine: 0, expectedSha256: 'not-hex', title: '   ' },
        },
      },
      trustedSource,
      'tok-gate',
    )
    expect(sanitized).toEqual({
      kind: 'reaction',
      reactionKind: 'confused',
      topic: '链式法则',
      detail: 'D'.repeat(MAX_EXPLAIN_REACTION_DETAIL_CHARS),
      errorTag: `tag-${'A'.repeat(44)}`,
      conceptId: `cid-${'B'.repeat(92)}`,
    })

    // NUL bytes in sourceRef paths/digests/text must be rejected rather than stripped into valid-looking strings (F6).
    const nulRejected = validateExplainFrameMessage(
      {
        source: trustedSource,
        data: {
          type: AVENLO_EXPLAIN_REACTION_EVENT,
          token: 'tok-gate',
          kind: 'confused',
          topic: 'nul-check',
          sourceRef: {
            path: 'docs/a\u0000b.md',
            graphFilePath: 'graphs/g\u00001.graph.json',
            expectedSha256: 'abcdef01\u000023456789abcdef0123456789',
            title: 'Bad\u0000Title',
            libraryId: 'lib\u0000-1',
          },
        },
      },
      trustedSource,
      'tok-gate',
    )
    expect(nulRejected).toEqual({
      kind: 'reaction',
      reactionKind: 'confused',
      topic: 'nul-check',
    })

    // Inner frame bridge also drops sourceRef paths containing NUL bytes instead of reconstructing them.
    innerParentPost.mockClear()
    expect(innerWin.avenloExplain?.reportReaction({
      kind: 'explored',
      topic: 'inner-nul-check',
      sourceRef: {
        path: 'docs/a\u0000b.md',
        graphFilePath: 'graphs/g\u00001.graph.json',
      },
    })).toBe(true)
    expect((innerParentPost.mock.calls[0]?.[0] as Record<string, unknown>).sourceRef).toBeUndefined()

    // 4. ReactionRateGate preserves interval & dedup protection.
    const gate = new ReactionRateGate()
    expect(gate.tryAcquire('confused', '链式法则', 1_000)).toBe(true)
    expect(gate.tryAcquire('confused', '链式法则', 2_000)).toBe(false)
    expect(gate.tryAcquire('confused', '链式法则', 5_000)).toBe(false)
    expect(gate.tryAcquire('aha', '贝叶斯', 5_000)).toBe(true)
  })

  it('footer Escape Hatch emits one reaction, waits for send settlement before showing receipt, and auto-clears (ZH)', async () => {
    vi.useFakeTimers()
    const received: ExplainReactionEvent[] = []
    const onWindowReaction = (ev: Event): void => {
      received.push((ev as CustomEvent<ExplainReactionEvent>).detail)
    }
    window.addEventListener(AVENLO_EXPLAIN_REACTION_EVENT, onWindowReaction)

    let resolveSend!: (result: ExplainSendResult) => void
    const sendPromptSpy = vi.fn((_text: string) => new Promise<ExplainSendResult>((resolve) => {
      resolveSend = resolve
    }))
    const mountRoot = createRoot(container)
    root = mountRoot

    try {
      await act(async () => {
        mountRoot.render(
          <ExplainWidgetCard
            {...standard}
            {...sessionHooks}
            sessionId={SessionId('sess-escape-zh')}
            callId="call-escape-zh"
            toolName={EXPLAIN_WIDGET_TOOL_NAME}
            phase="result"
            block={makeResultBlock('call-escape-zh', '红黑树旋转实验台', '双红冲突与左右旋核心条件')}
            useDisclosure={() => ({ expanded: false, setExpanded: () => {}, toggle: () => {} })}
            openFile={() => {}}
            loadImage={Object.assign(async () => '', {})}
            useInput={selector => selector(makeInputState())}
            inputActions={makeInputActions()}
            t={makeTranslator(zh)}
            resolveConversationTarget={() => ({ readState: () => ({ draft: '', phase: 'plain' }), setDraft: vi.fn() })}
            sendPrompt={sendPromptSpy}
            pool={new ExplainFrameLruPool(4, 4)}
          />,
        )
      })

      const escapeBtn = container.querySelector<HTMLButtonElement>('[data-avenlo-explain-action="escape-hatch"]')
      expect(escapeBtn).not.toBeNull()
      expect(escapeBtn?.textContent).toBe(zh.actionEscapeHatch)

      await act(async () => {
        escapeBtn?.click()
      })

      // Single-path FSRS write invariant: exactly 1 reaction, and no optimistic false-success receipt before settlement.
      expect(received).toHaveLength(1)
      expect(received[0]).toMatchObject({
        sessionId: SessionId('sess-escape-zh'),
        callId: 'call-escape-zh',
        title: '红黑树旋转实验台',
        kind: 'confused',
        outcome: 'skipped',
        escapeHatch: true,
        topic: '红黑树旋转实验台',
        detail: '双红冲突与左右旋核心条件',
      })
      expect(sendPromptSpy).toHaveBeenCalledTimes(1)
      expect(container.querySelector('[data-avenlo-explain-receipt]')).toBeNull()

      await act(async () => {
        resolveSend({ ok: true })
        await Promise.resolve()
        await Promise.resolve()
      })

      const sentPrompt = sendPromptSpy.mock.calls[0]?.[0] ?? ''
      expect(sentPrompt).toContain('红黑树旋转实验台')
      expect(sentPrompt).toContain('解析')

      const receipt = container.querySelector('[data-avenlo-explain-receipt]')
      expect(receipt?.textContent).toBe(zh.receiptEscapeHatch)

      await act(async () => {
        vi.advanceTimersByTime(TRANSIENT_RECEIPT_MS + 50)
      })
      expect(container.querySelector('[data-avenlo-explain-receipt]')).toBeNull()
    } finally {
      window.removeEventListener(AVENLO_EXPLAIN_REACTION_EVENT, onWindowReaction)
    }
  })

  it('footer Escape Hatch falls back to composer draft fill when sendPrompt is unavailable and includes live state (EN)', async () => {
    const received: ExplainReactionEvent[] = []
    const onWindowReaction = (ev: Event): void => {
      received.push((ev as CustomEvent<ExplainReactionEvent>).detail)
    }
    window.addEventListener(AVENLO_EXPLAIN_REACTION_EVENT, onWindowReaction)

    let draftText = 'Existing note'
    const setDraftSpy = vi.fn((next: string) => { draftText = next })
    const sendPromptSpy = vi.fn(async (_text: string): Promise<ExplainSendResult> => ({
      ok: false,
      unavailable: true,
      reason: 'unavailable',
    }))
    const mountRoot = createRoot(container)
    root = mountRoot

    try {
      await act(async () => {
        mountRoot.render(
          <ExplainWidgetCard
            {...standard}
            {...sessionHooks}
            sessionId={SessionId('sess-escape-en')}
            callId="call-escape-en"
            toolName={EXPLAIN_WIDGET_TOOL_NAME}
            phase="result"
            block={makeResultBlock('call-escape-en', 'Gradient Descent Lab')}
            useDisclosure={() => ({ expanded: false, setExpanded: () => {}, toggle: () => {} })}
            openFile={() => {}}
            loadImage={Object.assign(async () => '', {})}
            useInput={selector => selector(makeInputState(draftText))}
            inputActions={makeInputActions(setDraftSpy)}
            t={makeTranslator(en)}
            resolveConversationTarget={() => ({
              readState: () => ({ draft: draftText, phase: 'plain' }),
              setDraft: setDraftSpy,
            })}
            sendPrompt={sendPromptSpy}
            pool={new ExplainFrameLruPool(4, 4)}
          />,
        )
      })

      const iframe = container.querySelector('iframe')
      expect(iframe).not.toBeNull()
      await act(async () => {
        window.dispatchEvent(new MessageEvent('message', {
          source: iframe?.contentWindow ?? null,
          data: {
            type: EXPLAIN_STATE_WIRE_KIND,
            token: 'call-escape-en:0',
            summary: 'Step 3 · lr=0.9 diverging',
          },
        }))
      })

      const escapeBtn = container.querySelector<HTMLButtonElement>('[data-avenlo-explain-action="escape-hatch"]')
      expect(escapeBtn?.textContent).toBe(en.actionEscapeHatch)

      await act(async () => {
        escapeBtn?.click()
        await Promise.resolve()
        await Promise.resolve()
      })

      expect(received).toHaveLength(1)
      expect(received[0]).toMatchObject({
        sessionId: SessionId('sess-escape-en'),
        callId: 'call-escape-en',
        title: 'Gradient Descent Lab',
        kind: 'confused',
        outcome: 'skipped',
        escapeHatch: true,
        topic: 'Step 3',
        detail: 'Step 3 · lr=0.9 diverging',
      })
      expect(sendPromptSpy).toHaveBeenCalledTimes(1)
      expect(setDraftSpy).toHaveBeenCalledTimes(1)
      expect(draftText).toContain('Existing note')
      expect(draftText).toContain('Gradient Descent Lab')
      expect(draftText).toContain('Step 3 · lr=0.9 diverging')
      expect(container.querySelector('[data-avenlo-explain-receipt]')?.textContent).toBe(en.receiptEscapeHatchDrafted)
    } finally {
      window.removeEventListener(AVENLO_EXPLAIN_REACTION_EVENT, onWindowReaction)
    }
  })
})
