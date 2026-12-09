// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MessageId } from '@deepseek-ai/dsh-llm/brand'
import { SessionId } from '@deepseek-ai/dsh-session/types'
import { makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import { en as commonEn } from '@deepseek-ai/dsh-client-locale/src/locales/en.ts'
import { en } from '../src/client/locale.ts'
import { TurnErrorNodeView, UserMessageNodeView } from '../src/client/chat/MessageItem.tsx'
import { TurnTailNodeView } from '../src/client/chat/TurnTailNodeView.tsx'
import { chatSnapshotFixture } from './chat-snapshot-fixture.client.ts'
import type { ChatNodeViewProps } from '../src/client/contract/slots.ts'
import type { ChatNode } from '../src/client/contract/chat-nodes.ts'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

const SID = SessionId('chat-actions-session')
const t: ChatNodeViewProps<'user'>['t'] = makeTranslate(en, commonEn) as never

function makeHooks(snapshot: ReturnType<typeof chatSnapshotFixture>, options?: {
  running?: boolean
  archived?: boolean
  promptAllowed?: boolean
  forkAllowed?: boolean
}) {
  const running = options?.running ?? false
  const archived = options?.archived ?? false
  const promptAllowed = options?.promptAllowed ?? true
  const forkAllowed = options?.forkAllowed ?? true
  return {
    sessionId: SID,
    useChat: (select: (s: typeof snapshot) => unknown) => select(snapshot),
    useSession: (select: (s: { running: boolean }) => unknown) => select({ running }),
    useWorkspaces: (select: (s: { archivedSessionIds: SessionId[] }) => unknown) =>
      select({ archivedSessionIds: archived ? [SID] : [] }),
    useAccess: (endpoint: string) => (endpoint === 'session/fork' ? forkAllowed : endpoint === 'session/prompt' ? promptAllowed : true),
    usePerformanceUsage: (select: (mode: string) => unknown) => select('compact'),
  }
}

describe('chat message quick actions (retry / edit-resend / regenerate)', () => {
  it('retries a failed turn using the real turn prompt and hides retry when archived or missing prompt', async () => {
    const snapshot = chatSnapshotFixture({
      nodes: [
        { kind: 'user', seq: 2, time: 2, content: [{ type: 'text', text: 'Explain the diff' }], source: null },
        { kind: 'turn-error', seq: 3, time: 3, turn: 1, step: 0, code: 'TRANSPORT', message: 'network failed' },
      ],
      turnEnds: new Map([[1, 3]]),
      turnEndReasons: new Map([[1, { kind: 'error', error: { code: 'TRANSPORT', message: 'network failed' } }]]),
    })
    const errorNode = snapshot.nodes.values().find((n): n is ChatNode<'turn-error'> => n.kind === 'turn-error')!
    const resendPrompt = vi.fn(() => Promise.resolve(true))

    const view = render(
      <TurnErrorNodeView
        {...{
          node: errorNode,
          resendPrompt,
          t,
          ...makeHooks(snapshot),
        } as never as ChatNodeViewProps<'turn-error'>}
      />,
    )

    const retryBtn = screen.getByRole<HTMLButtonElement>('button', { name: en['message.retryTurn'] })
    expect(retryBtn.disabled).toBe(false)
    fireEvent.click(retryBtn)
    await waitFor(() => {
      expect(resendPrompt).toHaveBeenCalledExactlyOnceWith('Explain the diff')
    })

    // Archived session hides retry (no fake action).
    view.rerender(
      <TurnErrorNodeView
        {...{
          node: errorNode,
          resendPrompt,
          t,
          ...makeHooks(snapshot, { archived: true }),
        } as never as ChatNodeViewProps<'turn-error'>}
      />,
    )
    expect(screen.queryByRole('button', { name: en['message.retryTurn'] })).toBeNull()

    // Missing resend callback hides retry.
    view.rerender(
      <TurnErrorNodeView
        {...{
          node: errorNode,
          t,
          ...makeHooks(snapshot),
        } as never as ChatNodeViewProps<'turn-error'>}
      />,
    )
    expect(screen.queryByRole('button', { name: en['message.retryTurn'] })).toBeNull()
  })

  it('prefills the composer draft when clicking edit-resend on a user message', () => {
    const snapshot = chatSnapshotFixture({
      nodes: [
        { kind: 'user', seq: 2, time: 2, content: [{ type: 'text', text: 'Draft me a plan' }], source: null },
      ],
    })
    const userNode = snapshot.nodes.values().find((n): n is ChatNode<'user'> => n.kind === 'user')!
    const editPrompt = vi.fn(() => true)

    const view = render(
      <UserMessageNodeView
        {...{
          node: userNode,
          editPrompt,
          renderFactorySlot: () => <span>Draft me a plan</span>,
          loadImage: vi.fn(),
          t,
          ...makeHooks(snapshot),
        } as never as ChatNodeViewProps<'user'>}
      />,
    )

    const editBtn = screen.getByRole('button', { name: en['message.editResend'] })
    fireEvent.click(editBtn)
    expect(editPrompt).toHaveBeenCalledExactlyOnceWith('Draft me a plan')

    // Archived sessions do not offer edit-resend.
    view.rerender(
      <UserMessageNodeView
        {...{
          node: userNode,
          editPrompt,
          renderFactorySlot: () => <span>Draft me a plan</span>,
          loadImage: vi.fn(),
          t,
          ...makeHooks(snapshot, { archived: true }),
        } as never as ChatNodeViewProps<'user'>}
      />,
    )
    expect(screen.queryByRole('button', { name: en['message.editResend'] })).toBeNull()
  })

  it('shows regenerate only on the latest completed turn with a real prompt and disables while running', async () => {
    const snapshot = chatSnapshotFixture({
      nodes: [
        { kind: 'user', seq: 2, time: 2, content: [{ type: 'text', text: 'First question' }], source: null },
        {
          kind: 'assistant', seq: 4, turn: 1, step: 1, time: 4, messageId: MessageId('m1'),
          blocks: [{ kind: 'text', text: 'First answer' }],
        },
        { kind: 'user', seq: 7, time: 7, content: [{ type: 'text', text: 'Second question' }], source: null },
        {
          kind: 'assistant', seq: 9, turn: 2, step: 1, time: 9, messageId: MessageId('m2'),
          blocks: [{ kind: 'text', text: 'Second answer' }],
        },
      ],
      turnEnds: new Map([[1, 5], [2, 10]]),
    })
    const tails = snapshot.nodes.values().filter((n): n is ChatNode<'turn-tail'> => n.kind === 'turn-tail')
    const olderTail = tails.find(tail => tail.data.turn === 1)!
    const latestTail = tails.find(tail => tail.data.turn === 2)!
    const resendPrompt = vi.fn(() => Promise.resolve(true))

    const view = render(
      <TurnTailNodeView
        {...{
          node: olderTail,
          openFile: vi.fn(),
          forkAt: vi.fn(),
          resendPrompt,
          renderSlot: () => null,
          t,
          ...makeHooks(snapshot),
        } as never as Parameters<typeof TurnTailNodeView>[0]}
      />,
    )
    // Earlier completed turns do not display regenerate.
    expect(screen.queryByRole('button', { name: en['message.regenerate'] })).toBeNull()

    // Latest completed turn displays regenerate and resends its original prompt.
    view.rerender(
      <TurnTailNodeView
        {...{
          node: latestTail,
          openFile: vi.fn(),
          forkAt: vi.fn(),
          resendPrompt,
          renderSlot: () => null,
          t,
          ...makeHooks(snapshot),
        } as never as Parameters<typeof TurnTailNodeView>[0]}
      />,
    )
    const regenBtn = screen.getByRole('button', { name: en['message.regenerate'] })
    fireEvent.click(regenBtn)
    await waitFor(() => {
      expect(resendPrompt).toHaveBeenCalledExactlyOnceWith('Second question')
    })

    // While running, regenerate is marked unavailable and ignores clicks.
    view.rerender(
      <TurnTailNodeView
        {...{
          node: latestTail,
          openFile: vi.fn(),
          forkAt: vi.fn(),
          resendPrompt,
          renderSlot: () => null,
          t,
          ...makeHooks(snapshot, { running: true }),
        } as never as Parameters<typeof TurnTailNodeView>[0]}
      />,
    )
    const busyRegen = screen.getByRole('button', { name: en['message.regenerate'] })
    expect(busyRegen.getAttribute('aria-disabled')).toBe('true')
    fireEvent.click(busyRegen)
    expect(resendPrompt).toHaveBeenCalledTimes(1)
  })
})
