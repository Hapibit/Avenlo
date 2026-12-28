import type {
  SessionEventLike,
  SessionEventLikeEntry,
  SessionEventWindow,
  SessionSnapshot,
} from '@deepseek-ai/dsh-api-session-controller/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar-right/client'
import type { GlobalStandardProps, SessionStandardProps } from '@deepseek-ai/dsh-client-ui-slots/client'
import type {} from '../src/client/index.ts'
import { SessionSeq, type SessionId } from '@deepseek-ai/dsh-session/types'
import type { ComponentProps } from 'react'
import {
  formatExecutionGraphTemplate,
  type ExecutionGraphKey,
} from '../src/client/execution-graph-locales.ts'
import type { ExecutionGraphTab } from '../src/client/ExecutionGraphTab.tsx'

type ToolCallIdArg = Extract<SessionEventLike, { type: 'tool/call' }>['data']['callId']

export function createObservable<T>(initial: T) {
  let value = initial
  const listeners = new Set<() => void>()
  return {
    getSnapshot: () => value,
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    set(next: T) {
      value = next
      for (const listener of listeners) listener()
    },
  }
}

export const makeTranslator = (dict: Readonly<Record<ExecutionGraphKey, string>>) =>
  (key: ExecutionGraphKey, params?: Readonly<Record<string, string | number>>): string =>
    formatExecutionGraphTemplate(dict[key], params)

export const turnStart = (seq: number, time: number, turn: number): SessionEventLikeEntry => ({
  type: 'event',
  event: { type: 'turn/start', seq: SessionSeq(seq), time, data: { turn } },
})

export const stepStart = (seq: number, time: number, turn: number, step: number): SessionEventLikeEntry => ({
  type: 'event',
  event: { type: 'step/start', seq: SessionSeq(seq), time, data: { turn, step } },
})

export const userMessage = (seq: number, time: number, text: string): SessionEventLikeEntry => ({
  type: 'event',
  event: {
    type: 'user/message',
    seq: SessionSeq(seq),
    time,
    surfaceOp: 'append',
    data: { role: 'user', id: `u-${seq}` as never, content: [{ type: 'text', text }], source: { kind: 'user' } },
  },
})

export function assistantMessage(
  seq: number,
  time: number,
  turn: number,
  step: number,
  options: {
    readonly text?: string
    readonly reasoning?: string
    readonly calls?: readonly { readonly id: string; readonly name: string; readonly args: string }[]
    readonly interrupted?: true
  } = {},
): SessionEventLikeEntry {
  const content: Array<
    | { type: 'text'; text: string }
    | { type: 'reasoning'; text: string }
    | { type: 'tool-call'; id: ToolCallIdArg; name: string; arguments: string }
  > = []
  if (options.reasoning !== undefined) content.push({ type: 'reasoning', text: options.reasoning })
  if (options.text !== undefined) content.push({ type: 'text', text: options.text })
  for (const call of options.calls ?? []) {
    content.push({ type: 'tool-call', id: call.id as ToolCallIdArg, name: call.name, arguments: call.args })
  }
  return {
    type: 'event',
    event: {
      type: 'assistant/message',
      seq: SessionSeq(seq),
      time,
      surfaceOp: 'append',
      data: {
        turn,
        step,
        message: {
          role: 'assistant',
          id: `a-${seq}` as never,
          content,
          source: { kind: 'model', provider: 'mock', model: 'mock' },
        },
        stream: [],
        ...(options.interrupted === true ? { interrupted: true as const } : {}),
      },
    },
  }
}

export const assistantLiveChunk = (
  seq: number,
  time: number,
  turn: number,
  step: number,
  text: string,
  kind: 'text-delta' | 'reasoning-delta' = 'text-delta',
): SessionEventLikeEntry => ({
  type: 'transient',
  event: {
    type: 'assistant/live-chunk',
    seq,
    time,
    data: {
      attemptId: `att-${turn}-${step}` as never,
      turn,
      step,
      chunk: { type: kind, index: 0, text },
    },
  },
})

export const toolCallEvent = (
  seq: number,
  time: number,
  turn: number,
  step: number,
  callId: string,
  name: string,
  args: string,
): SessionEventLikeEntry => ({
  type: 'event',
  event: {
    type: 'tool/call',
    seq: SessionSeq(seq),
    time,
    data: { turn, step, callId: callId as ToolCallIdArg, name, arguments: args },
  },
})

export const toolResultEvent = (
  seq: number,
  time: number,
  turn: number,
  step: number,
  callId: string,
  text: string,
  options: { readonly isError?: boolean; readonly reason?: string } = {},
): SessionEventLikeEntry => ({
  type: 'event',
  event: {
    type: 'tool/result',
    seq: SessionSeq(seq),
    time,
    surfaceOp: 'append',
    data: {
      turn,
      step,
      message: {
        role: 'tool',
        toolCallId: callId as ToolCallIdArg,
        id: `tr-${seq}` as never,
        content: [{ type: 'text', text }],
        isError: options.isError === true,
        source: { kind: 'tool', callId: callId as ToolCallIdArg },
      },
      ...(options.isError === true && options.reason !== undefined
        ? { error: { name: 'ToolError', code: 'E_TOOL', reason: options.reason } }
        : {}),
    },
  },
})

export const makeWindow = (entries: readonly SessionEventLikeEntry[], revision = 1): SessionEventWindow => ({
  entries,
  hasMore: false,
  revision,
  change: { kind: 'replace', entries },
})

export const makeSessionSnapshot = (sessionId: SessionId, overrides: Partial<SessionSnapshot> = {}): SessionSnapshot => ({
  sessionId,
  pendingSubmissions: [],
  running: false,
  subagent: null,
  removed: false,
  openState: 'open',
  openError: null,
  hasMore: false,
  historyWasPartial: false,
  loadingOlder: false,
  historyLoadStatus: 'idle',
  promptError: null,
  blank: false,
  lastAgentError: null,
  promptAttempted: false,
  awaitingFirstTurn: false,
  ...overrides,
})

function unboundSlotHook(): never {
  throw new Error('Test fixture has no backing source for this Slot hook')
}

type SessionStatusSnapshot = Parameters<Parameters<GlobalStandardProps['useSessionStatus']>[0]>[0]

const lightTheme = Object.freeze({ id: 'light', colorScheme: 'light' as const, tokens: Object.freeze({}) })
const defaultThemeSnapshot = Object.freeze({
  preference: 'light' as const,
  fontSizes: Object.freeze({ text: 14, code: 11, terminal: 13 }),
  fontFamilies: Object.freeze({ text: '', code: '', terminal: '' }),
  active: lightTheme,
  themes: Object.freeze([lightTheme]),
  revision: 0,
})

export const standardGlobalProps: GlobalStandardProps = {
  usePanelInfo: select => select({ activePanelId: null }),
  useRemoteAccess: () => true,
  useSessions: select => select({ ids: [], byId: {}, phase: 'ready', projectionsBySession: {} }),
  useSessionStatus: select => select(new Map() as SessionStatusSnapshot),
  useSessionRetainInfo: unboundSlotHook,
  useSessionAccess: () => true,
  useWorkspaces: select => select({
    items: [], archivedSessionIds: [], pinnedSessionIds: [], state: 'idle', phase: 'ready', error: null,
  }),
  useWorkspaceAccess: () => true,
  useResource: () => ({ status: 'none', value: undefined, failure: undefined }),
  useContextMenu: () => ({ getTriggerProps: (_target, handlers) => handlers ?? {} }),
  useMediaQuery: () => false,
  useMobile: () => false,
  useDocumentPortal: () => ({ children }) => children,
  useDocumentViewport: () => ({ width: 1024, height: 768 }),
  useTheme: select => select(defaultThemeSnapshot),
}

export const makeSessionProps = (
  sessionId: SessionId,
  sessionObs: ReturnType<typeof createObservable<SessionSnapshot>>,
): SessionStandardProps => ({
  sessionId,
  useSession: select => select(sessionObs.getSnapshot()),
  useProjection: () => undefined,
  useAccess: () => true,
  useConversation: unboundSlotHook,
  useChat: unboundSlotHook,
  useTrajectory: unboundSlotHook,
  useInput: unboundSlotHook,
  inputActions: {
    insertQuote: () => false,
    captureInsertion: unboundSlotHook, insertText: unboundSlotHook, setDraft: unboundSlotHook, persistDraft: unboundSlotHook,
    addAttachments: unboundSlotHook, removeAttachment: unboundSlotHook, pruneAttachments: unboundSlotHook, submit: unboundSlotHook,
  },
})

type TabInfo = ReturnType<ComponentProps<typeof ExecutionGraphTab>['useTabInfo']>
export const mockTabInfo: TabInfo = {
  sidebar: { expanded: true, fullscreen: false },
  panel: { id: 'exec-pane' as never, isFloating: false },
  tab: {
    id: 'exec-tab' as never,
    kind: 'avenlo-execution-graph',
    contentId: 'sidebar://avenlo-execution-graph',
    title: 'Execution Graph',
    visible: true,
    navigation: { address: 'sidebar://avenlo-execution-graph', params: undefined, revision: 0 },
    signal: new AbortController().signal,
    actions: {
      bindCommands: () => () => {},
      openResource: unboundSlotHook,
      openTab: unboundSlotHook,
      close: unboundSlotHook,
    },
  },
}

export function setInputValue(input: HTMLInputElement, value: string): void {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(input, value)
  input.dispatchEvent(new Event('input', { bubbles: true }))
}
