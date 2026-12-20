/** Session commands whose activation policy is explicit at each Remote method. */

import { modelAvailable } from './catalog.ts'
import { isControllerSessionId } from './types.ts'
import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { Agent, ModelSelection as AgentModelSelection } from '@deepseek-ai/dsh-agent'
import { AttachmentError } from '@deepseek-ai/dsh-attachment'
import type {
  AttachmentAdmissionPart, FileAttachmentRef, ImageAttachmentRef,
} from '@deepseek-ai/dsh-attachment'
import type { FileUploadReceiptId } from '@deepseek-ai/dsh-client-file-upload/types'
import type {} from '@deepseek-ai/dsh-client-file-upload'
import type { JobId, JobView } from '@deepseek-ai/dsh-jobs'
import type { GoalWebPromptAdmission } from '@deepseek-ai/dsh-goal'
import {
  ReasoningEffortId, assistantStreamChunks, createUserMessage, freezeMessage,
} from '@deepseek-ai/dsh-llm'
import type { MessageSource } from '@deepseek-ai/dsh-llm'
import { buildForkSeed } from '@deepseek-ai/dsh-session/fork'
import { SessionLogOffset, SessionSeq } from '@deepseek-ai/dsh-session'
import type { SessionEvent, SessionHeader, SessionId, Session, UserMessage } from '@deepseek-ai/dsh-session'
import { SessionQueryError, type SessionObservation } from '@deepseek-ai/dsh-session-query'
import { SessionTitleInvalidError } from '@deepseek-ai/dsh-session-title'
import { assertNever } from '@deepseek-ai/dsh-util-values'
import { RemoteError, remoteErrorOf } from '@deepseek-ai/dsh-typert-protocol'
import type { Workspace } from '@deepseek-ai/dsh-workspace'
import {
  ApiSessionAgentController,
  ApiSessionCwdConflict,
  ApiSessionNotFound,
  ApiSessionPresetConflict,
  ApiSessionSubagentOwnership,
  apiSessionSubagentOwnershipError,
  hasApiSessionSubagentOwner,
  inspectApiSession,
  type ApiSessionCreated,
} from './agent.ts'
import type {
  SessionAttachmentRequest,
  SessionAttachmentValue,
  SessionCancelRequest,
  SessionCancelValue,
  SessionCreateRequest,
  SessionCreateValue,
  SessionForkRequest,
  SessionForkValue,
  SessionPromptRequest,
  SessionPromptValue,
  SessionRenameRequest,
  SessionRenameValue,
  SessionSelectModelRequest,
  SessionSelectModelValue,
  SessionUpdateQueueRequest,
  SessionUpdateQueueValue,
  SessionRequestId,
} from './types.ts'

interface SessionReadState {
  readonly id: SessionId
  readonly header: SessionHeader
  readonly events: readonly SessionEvent[]
}

type PromptContentCandidate =
  | SessionPromptRequest['content'][number]
  | Extract<SessionUpdateQueueRequest['action'], { readonly kind: 'edit' }>['content'][number]

/** Maximum user-visible wait for cooperative Session stopping. */
const SESSION_STOP_TIMEOUT_MS = 30_000

/** Observe immediately while retaining the rejection for the stop's later join. */
function observeStopWait<T>(wait: Promise<T>): Promise<T> {
  void wait.catch(() => undefined)
  return wait
}

/** Wait for a stop transaction to settle, or reject early when the prompt caller aborts. */
async function awaitStopOrAbort(wait: Promise<unknown>, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted()
  if (signal === undefined) {
    await wait.catch(() => undefined)
    return
  }
  let onAbort: (() => void) | undefined
  try {
    await Promise.race([
      wait.catch(() => undefined),
      new Promise<never>((_resolve, reject) => {
        onAbort = () => { reject(signal.reason instanceof Error ? signal.reason : new Error('prompt was aborted')) }
        signal.addEventListener('abort', onAbort, { once: true })
      }),
    ])
  } finally {
    if (onAbort !== undefined) signal.removeEventListener('abort', onAbort)
  }
  signal.throwIfAborted()
}

/**
 * Whether prompt content carries non-whitespace text or an attachment.
 * @param content - submitted or edited prompt parts.
 * @returns false for content the Agent must not receive.
 */
export function hasPromptContent(content: readonly PromptContentCandidate[]): boolean {
  return content.some(part => part.type !== 'text' || part.text.trim().length > 0)
}

/**
 * Resolve the omitted-`atSeq` default to the latest completed-turn prefix,
 * including standalone events before the next turn begins.
 */
function latestCompletedPrefixBoundary(events: readonly SessionEvent[]): SessionSeq | undefined {
  const lastTurnEnd = events.findLast(event => event.type === 'turn/end')
  if (lastTurnEnd === undefined) return undefined
  let boundary = lastTurnEnd.seq
  for (const next of events.slice(boundary + 1)) {
    if (next.type === 'turn/start' || (next.type === 'user/message' && next.surfaceOp === 'append')
      || next.type === 'agent/inbox/spliced') break
    boundary = next.seq
  }
  return boundary
}

/**
 * Claimed prompt identities shared by every controller instance mounted on one
 * Host root, so a replacement controller keeps the dedup window a live step
 * opened before that controller was constructed. Keyed by the live Session:
 * a recreated Session never inherits a claim from its predecessor.
 */
const claimedPromptsByRoot = new WeakMap<Context, Map<Session, Set<SessionRequestId>>>()

/** Implements Session business commands delegated by the Session Controller Remote service. */
export class SessionCommandController {
  private readonly stopRevisions = new WeakMap<Agent, number>()
  private readonly stops = new WeakMap<Agent, { promise: Promise<SessionCancelValue>; refresh: () => void }>()
  /**
   * Prompts a live step has claimed from either inbox list but not yet logged as
   * `user/message`. Shared per Host root so a second controller instance on the
   * same Host observes claims recorded before it was constructed.
   */
  private readonly claimedPrompts: Map<Session, Set<SessionRequestId>>
  /**
   * @param ctx - Host context carrying Agent, model, attachment, title, and Workspace services.
   * @param agents - sole owner of create, resume, and Session-local model selection.
   * @param defaultCwd - project directory used when create names neither a Workspace nor a cwd.
   */
  constructor(
    private readonly ctx: Context,
    private readonly agents: ApiSessionAgentController,
    private readonly defaultCwd: string,
  ) {
    let claimedPrompts = claimedPromptsByRoot.get(ctx.root)
    if (claimedPrompts === undefined) {
      claimedPrompts = new Map()
      claimedPromptsByRoot.set(ctx.root, claimedPrompts)
    }
    this.claimedPrompts = claimedPrompts
    ctx.on('agent/inbox/claimed', ({ agent, message }) => {
      const source = message.source
      if (source.kind !== 'user' || !('rpcId' in source)) return
      const claims = this.claimedPrompts.get(agent.session) ?? new Set<SessionRequestId>()
      claims.add(source.rpcId)
      this.claimedPrompts.set(agent.session, claims)
    })
    ctx.on('session/disposed', (session) => {
      this.claimedPrompts.delete(session)
    })
    ctx.on('session/event', (session, event) => {
      if (event.type === 'turn/end') {
        this.claimedPrompts.delete(session)
        return
      }
      if (event.type !== 'user/message') return
      const source = event.data.source
      if (source.kind !== 'user' || !('rpcId' in source)) return
      const claims = this.claimedPrompts.get(session)
      claims?.delete(source.rpcId)
      if (claims?.size === 0) this.claimedPrompts.delete(session)
    })
  }

  /**
   * Create one ordinary Session for a new conversation, reusing the named
   * blank Session while it is an unarchived member of the requested Workspace.
   * @param request - optional blank Session to reuse, location, and Agent preset.
   * @returns the created or reused Session identity and its preset when configured.
   */
  async create(request: SessionCreateRequest): Promise<SessionCreateValue> {
    if (request.workspaceId !== undefined && request.cwd !== undefined) {
      throw new RemoteError('gateway/bad-request', 'session.create accepts workspaceId or cwd, not both', {})
    }
    let workspace: Workspace | undefined
    if (request.workspaceId !== undefined) {
      workspace = this.ctx.workspaceRegistry.get(request.workspaceId)
      if (workspace === undefined) {
        throw new RemoteError('workspace/not-found', `workspace "${request.workspaceId}" not found`, {
          workspaceId: request.workspaceId,
        })
      }
    }
    const controller = isControllerSessionId(request.sessionId)
    const source = controller && request.inheritModelFrom !== undefined ? this.ctx.agents.get(request.inheritModelFrom) : undefined
    if (source && !this.ctx.agents.roots().includes(source)) {
      throw new RemoteError('gateway/bad-request', 'Model selection must come from a root Session.', {})
    }
    // Snapshot model identity only. Do not fork the log, copy permission grants or change the installation default.
    const selection = source && this.agents.selectionFor(source).current
    const preset = source ? this.agents.presetForSession(source.session) : request.agentPreset
    const cwd = source?.session.header.cwd ?? workspace?.path ?? request.cwd ?? this.defaultCwd
    let created: ApiSessionCreated
    try {
      created = await this.agents.createSession({
        ...(request.sessionId === undefined ? {} : { sessionId: request.sessionId }),
        cwd,
        ...(preset === undefined ? {} : { agentPreset: preset }),
        ...(controller ? { fresh: true } : {}),
        reusable: sessionId => !this.ctx.workspaceRegistry.archivedSessionIds.includes(sessionId)
          && (workspace === undefined || workspace.sessionIds.includes(sessionId)),
      })
    } catch (error) {
      this.rejectCreation(error)
    }
    const sessionId = created.agent.id
    if (selection) this.agents.selectForNextRequest(created.agent, selection)
    if (workspace !== undefined) {
      try {
        await workspace.attachSession(sessionId)
      } catch (error) {
        throw new RemoteError(
          'session/workspace-attach-failed',
          `session "${sessionId}" was created but could not attach to workspace "${workspace.id}": ${String(error)}`,
          { sessionId, workspaceId: workspace.id },
        )
      }
    }
    return { sessionId, ...(created.agentPreset === undefined ? {} : { agentPreset: created.agentPreset }) }
  }

  /**
   * Validate and install one Session-local model selection; save the default in the background.
   * @param request - Session identity and requested model selection.
   * @returns the normalized selection installed for the Session, without waiting for default persistence.
   */
  async selectModel(request: SessionSelectModelRequest): Promise<SessionSelectModelValue> {
    const agent = await this.resolveAgent(request.sessionId)
    return this.agents.serializeImageAdmission(agent, async () => {
      try {
        await this.requireModel(request)
        const resolved = await this.ctx.llm.resolveCallConfig({
          provider: request.provider,
          model: request.model,
          ...(request.reasoningEffort === undefined
            ? {}
            : { reasoningEffort: ReasoningEffortId(request.reasoningEffort) }),
        })
        const selected: AgentModelSelection = {
          provider: resolved.provider,
          model: resolved.model,
          ...(resolved.reasoningEffort === undefined
            ? {}
            : { reasoningEffort: resolved.reasoningEffort }),
        }
        this.agents.selectForNextRequest(agent, selected, {
          effortSource: request.reasoningEffort === undefined && resolved.reasoningEffort !== undefined ? 'default' : 'explicit',
        })
        void this.ctx.agentDefaultModel.saveSelection(selected).catch((error: unknown) => {
          this.ctx.logger.warn(
            `session-controller: model selection changed for the Session but the default was not saved: ${String(error)}`,
          )
        })
        return { selected: { ...selected } }
      } catch (error) {
        if (remoteErrorOf(error) !== undefined) throw error
        throw new RemoteError(
          'session/model-unavailable',
          error instanceof Error ? error.message : String(error),
          { provider: request.provider, model: request.model },
        )
      }
    })
  }

  /**
   * Normalize and append a user-owned Session title.
   * @param request - Session identity and proposed title.
   * @returns the accepted title and durable event sequence.
   */
  async rename(request: SessionRenameRequest): Promise<SessionRenameValue> {
    const agent = await this.resolveAgent(request.sessionId)
    const titles = this.ctx.get('sessionTitle')
    if (titles === undefined) {
      throw new RemoteError('gateway/internal', 'renaming is unavailable: this deployment mounts no session-title service', {})
    }
    try {
      const accepted = titles.rename(agent.session, request.title)
      return { title: accepted.title, seq: accepted.eventSeq }
    } catch (error) {
      if (error instanceof SessionTitleInvalidError) {
        throw new RemoteError('session/title-invalid', error.message, { sessionId: request.sessionId })
      }
      throw new RemoteError(
        'gateway/internal',
        `failed to rename session "${request.sessionId}": ${String(error)}`,
        {},
      )
    }
  }

  /**
   * Create a new ordinary Session from an exact event prefix. An explicit
   * `atSeq` is the inclusive cut; an omitted value selects the latest
   * completed-turn prefix. An open cut receives synthetic fork closers.
   * @param request - source Session and optional exact event boundary.
   * @returns the new Session identity.
   */
  async fork(request: SessionForkRequest): Promise<SessionForkValue> {
    let atSeq: ReturnType<typeof SessionSeq> | undefined
    try {
      atSeq = request.atSeq === undefined ? undefined : SessionSeq(request.atSeq)
    } catch {
      throw new RemoteError('gateway/bad-request', 'atSeq must be a non-negative safe integer', {})
    }
    let observed: SessionObservation
    try {
      observed = await this.ctx.sessionQuery.observeSession(request.sessionId)
    } catch (error) {
      if (error instanceof SessionQueryError
        && error.code === 'SESSION_QUERY_SESSION_NOT_FOUND') {
        throw new RemoteError('session/not-found', `session "${request.sessionId}" not found`, {
          sessionId: request.sessionId,
        })
      }
      throw new RemoteError(
        'gateway/internal',
        `fork source unavailable for session "${request.sessionId}": ${String(error)}`,
        {},
      )
    }
    using source = observed
    const boundary = atSeq ?? latestCompletedPrefixBoundary(source.events)
    if (boundary === undefined || source.events[boundary]?.seq !== boundary) {
      throw new RemoteError(
        'session/fork-unavailable',
        request.atSeq === undefined
          ? `session "${request.sessionId}" has no completed turn to fork from`
          : `event ${String(request.atSeq)} does not exist in session "${request.sessionId}" (last seq: ${String(source.events.at(-1)?.seq ?? 'none')})`,
        { sessionId: request.sessionId },
      )
    }
    const seed = buildForkSeed(source.events, boundary)
    let workspace: Workspace | undefined
    try {
      workspace = await this.forkWorkspace(source.header)
    } catch (error) {
      throw new RemoteError(
        'gateway/internal',
        `failed to resolve fork workspace for session "${request.sessionId}": ${String(error)}`,
        {},
      )
    }
    const childId = brandString<SessionId>(`session-${randomUUID()}`)
    const composition = await this.agents.composeAgent(this.agents.presetForObservation(source))
    try {
      const { provider, model } = this.ctx.agentDefaultModel.currentSelection()
      await this.ctx.agents.create({
        sessionId: childId,
        seed,
        inheritedEventCount: SessionLogOffset(boundary + 1),
        meta: {
          ...(source.header.cwd === undefined ? {} : { cwd: source.header.cwd }),
          parentSession: source.header.id,
          isSeeded: true,
          ...(composition.agentPreset === undefined
            ? {}
            : { agentPreset: composition.agentPreset }),
        },
        agentOptions: { provider, model },
        setup: composition.setup,
      })
    } catch (error) {
      throw new RemoteError(
        'gateway/internal',
        `failed to fork session "${request.sessionId}": ${String(error)}`,
        {},
      )
    }
    if (workspace !== undefined) {
      try {
        await workspace.attachSession(childId)
      } catch (error) {
        throw new RemoteError(
          'session/workspace-attach-failed',
          `session "${childId}" was forked but could not attach to workspace "${workspace.id}": ${String(error)}`,
          { sessionId: childId, workspaceId: workspace.id },
        )
      }
    }
    return { sessionId: childId }
  }

  /**
   * Admit one prompt after Agent and attachment validation; the Remote method
   * has already validated the content and built the durable message source.
   * @param request - Session identity, prompt content, and delivery mode.
   * @param source - the `user-rpc` source recorded on the accepted message.
   * @param webAdmission - optional one-shot proof from the owning Web invocation.
   * @param signal - optional caller cancellation signal for aborting admission before enqueue.
   * @returns acknowledgement that the Agent accepted the prompt.
   */
  async prompt(
    request: SessionPromptRequest,
    source: MessageSource,
    webAdmission?: GoalWebPromptAdmission,
    signal?: AbortSignal,
  ): Promise<SessionPromptValue> {
    const throwIfAborted = (): void => {
      if (signal?.aborted) throw new RemoteError('gateway/cancelled', 'prompt was aborted', {})
    }
    throwIfAborted()
    const resolvingAgent = this.ctx.agents.get(request.sessionId)
    const revision = resolvingAgent === undefined ? 0 : this.stopRevisions.get(resolvingAgent) ?? 0
    // A stop already in progress has bumped the revision and can finish during admission.
    const stoppingAtEntry = resolvingAgent !== undefined && this.stops.has(resolvingAgent)
    const agent = await this.resolveAgent(request.sessionId)
    throwIfAborted()
    if (this.hasPromptRequest(agent, request.requestId)) return { accepted: true }
    const hasImage = request.content.some(part => part.type === 'image')
    const admit = async (): Promise<SessionPromptValue> => {
      try {
        throwIfAborted()
        if (hasImage) {
          const current = this.agents.selectionFor(agent).current
          const model = await this.ctx.llm.resolveModelInfo(current.provider, current.model)
          throwIfAborted()
          if (model.inputModalities !== undefined && !model.inputModalities.includes('image')) {
            throw new RemoteError(
              'session/attachment-invalid',
              `Model "${current.model}" does not support image input.`,
              { reason: 'MODEL_DOES_NOT_SUPPORT_IMAGES' },
            )
          }
        }
        const admission = resolvePromptFileReceipts(
          request.content,
          receiptId => this.ctx.fileUploads.resolve(agent, receiptId),
        )
        const content = await this.ctx.attachments.admitPromptContent(admission.content)
        throwIfAborted()
        // Two retries can both pass the early check while attachment admission
        // awaits. Recheck immediately before enqueue, without another await.
        if (this.hasPromptRequest(agent, request.requestId)) return { accepted: true }
        let stopped = (this.stopRevisions.get(agent) ?? 0) !== revision
        let activeStop = this.stops.get(agent)
        // A late desktop instruction must never restart control after a stop. Already
        // accepted queue entries are handled by the request-id check above.
        if (request.skydive === true && (stoppingAtEntry || stopped || activeStop !== undefined)) {
          throw new RemoteError('gateway/cancelled', 'Skydive prompt cancelled by session stop', {})
        }
        const message: UserMessage = createUserMessage({ content, source })
        while (activeStop !== undefined) {
          await awaitStopOrAbort(activeStop.promise, signal)
          if (this.hasPromptRequest(agent, request.requestId)) return { accepted: true }
          stopped = true
          activeStop = this.stops.get(agent)
        }
        if ((this.stopRevisions.get(agent) ?? 0) !== revision) stopped = true
        throwIfAborted()
        if (this.ctx.agents.get(agent.id) !== agent) {
          throw new RemoteError(
            'session/not-found',
            `session "${agent.id}" was disposed during prompt admission`,
            { sessionId: agent.id },
          )
        }
        using binding = this.ctx.fileUploads.bindPrompt(agent, admission.receiptIds, request.requestId)
        const ticket = webAdmission?.stage(agent, message)
        try {
          if (stopped) {
            // Queue as a fresh turn after any in-flight cancellation settles so wakeAfterAbort cannot block whenIdle().
            agent.send(message, 'next-turn', true)
          } else if (request.mode === 'steer') agent.steer(message)
          else agent.followup(message)
          binding.commit()
          ticket?.commit()
        } catch (error) {
          ticket?.revoke()
          throw error
        }
      } catch (error) {
        if (signal?.aborted === true) throw new RemoteError('gateway/cancelled', 'prompt was aborted', {})
        if (remoteErrorOf(error) !== undefined) throw error
        if (error instanceof AttachmentError) {
          throw new RemoteError('session/attachment-invalid', error.message, { reason: error.code })
        }
        throw new RemoteError('session/agent-busy', 'prompt rejected', { reason: String(error) })
      }
      return { accepted: true }
    }
    return hasImage ? this.agents.serializeImageAdmission(agent, admit) : admit()
  }

  private async requireModel(selection: Pick<AgentModelSelection, 'provider' | 'model'>): Promise<void> {
    if (!await modelAvailable(this.ctx, selection)) {
      throw new RemoteError('session/model-unavailable', 'Select an available model before sending a message.',
        { provider: selection.provider, model: selection.model })
    }
  }

  /**
   * Read one durable image after proving the Session log references it.
   * @param request - Session and attachment identities used for authorization.
   * @returns the durable attachment reference and base64-encoded bytes.
   */
  async attachment(request: SessionAttachmentRequest): Promise<SessionAttachmentValue> {
    let source: SessionReadState
    try {
      source = await this.readSessionState(request.sessionId)
    } catch (error) {
      if (error instanceof ApiSessionNotFound) {
        throw new RemoteError('session/not-found', error.message, { sessionId: request.sessionId })
      }
      throw new RemoteError(
        'gateway/internal',
        `attachment authorization unavailable for session "${request.sessionId}": ${String(error)}`,
        {},
      )
    }
    const ref = referencedImage(source.events, String(request.attachmentId))
    if (ref === undefined) {
      throw new RemoteError(
        'session/attachment-invalid',
        'Image is not referenced by this session.',
        { reason: 'ATTACHMENT_NOT_REFERENCED' },
      )
    }
    try {
      const stored = await this.ctx.attachments.readImage(ref)
      return {
        attachment: stored.ref,
        data: Buffer.from(stored.data).toString('base64'),
      }
    } catch (error) {
      if (error instanceof AttachmentError) {
        throw new RemoteError('session/attachment-invalid', error.message, { reason: error.code })
      }
      throw new RemoteError('gateway/internal', 'Unable to read image attachment.', {})
    }
  }

  /**
   * Mutate one pending Inbox occurrence, restoring an ordinary cold Agent when needed.
   * @param request - Session, queue item, and requested mutation.
   * @returns acknowledgement that the queue mutation was applied.
   */
  async updateQueue(request: SessionUpdateQueueRequest): Promise<SessionUpdateQueueValue> {
    if (request.action.kind === 'edit') {
      // oxlint-disable-next-line typescript/no-unnecessary-condition -- Remote callers can submit untyped JSON.
      if (request.action.content.some(block => block.type !== 'text')) {
        throw new RemoteError(
          'session/attachment-invalid',
          'queue edits accept text content only',
          { reason: 'QUEUE_EDIT_NON_TEXT' },
        )
      }
      if (!hasPromptContent(request.action.content)) {
        throw new RemoteError(
          'gateway/bad-request',
          'queue edit content must include non-whitespace text',
          {},
        )
      }
    }
    let agent = this.ctx.agents.get(request.sessionId)
    if (agent === undefined) {
      const found = await this.agents.resolveAgent(request.sessionId)
      if ('error' in found) {
        if (found.error.code !== 'session/not-found') throw found.error
        throw new RemoteError('session/queue-item-not-found', 'queued item is no longer pending', { itemId: request.itemId })
      }
      agent = found.agent
    }
    if (hasApiSessionSubagentOwner(this.ctx, agent.session, agent)) {
      const identity = this.ctx.sessionProjections
        .snapshot(agent.session, ['subagent'])
        .values.subagent
      if (identity?.mode !== 'continuable'
        || !agent.session.isOwnSeq(identity.seq)) {
        throw apiSessionSubagentOwnershipError(request.sessionId)
      }
    }
    const nextTurn = agent.inbox.nextTurn.find(message => message.id === request.itemId)
    const nextStep = agent.inbox.nextStep.find(message => message.id === request.itemId)
    const located = nextTurn === undefined
      ? nextStep === undefined ? undefined : { target: 'next-step' as const, message: nextStep }
      : { target: 'next-turn' as const, message: nextTurn }
    if (located === undefined) {
      throw new RemoteError('session/queue-item-not-found', 'queued item is no longer pending', { itemId: request.itemId })
    }
    const { target, message } = located
    if (request.action.kind === 'steer' && (target !== 'next-turn' || agent.status !== 'running')) {
      throw new RemoteError('session/steer-unavailable', 'current turn no longer accepts steering', { itemId: request.itemId })
    }
    switch (request.action.kind) {
      case 'edit':
        agent.inbox.replace(request.itemId, freezeMessage<UserMessage>({
          ...message,
          content: [...request.action.content],
        }))
        break
      case 'remove': {
        agent.inbox.remove(request.itemId)
        const source = message.source
        if (source.kind === 'user' && 'rpcId' in source) {
          this.ctx.fileUploads.retirePrompt(agent, source.rpcId)
        }
        break
      }
      case 'steer':
        agent.inbox.remove(request.itemId)
        agent.steer(message)
        break
      /* v8 ignore next 2 -- closed-union exhaustiveness guard */
      default:
        assertNever(request.action, 'queue action')
    }
    return { accepted: true }
  }

  /**
   * Cancel one live ordinary Agent while retaining pending inbox work.
   * @param request - Session whose active Agent turn is cancelled.
   * @returns acknowledgement that cancellation was requested.
   */
  cancel(request: SessionCancelRequest): Promise<SessionCancelValue> {
    const agent = this.ctx.agents.get(request.sessionId)
    if (agent === undefined) {
      if (request.parentSessionId !== undefined) {
        throw new RemoteError('session/stop-unconfirmed', 'The child Session work could not be confirmed stopped.', {
          reason: 'The addressed child has no verifiable live Agent',
        })
      }
      throw new RemoteError(
        'session/not-found',
        `session "${request.sessionId}" not found (not attached)`,
        { sessionId: request.sessionId },
      )
    }
    if (request.parentSessionId !== undefined) {
      const owned = this.ctx.get('subagents')?.ownedChildForStop(request.sessionId, request.parentSessionId)
      if (owned !== agent) {
        throw new RemoteError('session/stop-unconfirmed', 'The direct child ownership could not be verified.', {
          reason: 'The child Activation or runtime owner could not be verified',
        })
      }
    } else if (hasApiSessionSubagentOwner(this.ctx, agent.session, agent)) {
      throw apiSessionSubagentOwnershipError(request.sessionId)
    }
    const previous = this.stops.get(agent)
    if (previous !== undefined) {
      previous.refresh()
      return previous.promise
    }
    const result = Promise.withResolvers<SessionCancelValue>()
    const transaction = { promise: result.promise, refresh: () => {} }
    this.stops.set(agent, transaction)
    void this.stopOwnedWork(agent, transaction).then(result.resolve, result.reject).finally(() => {
      if (this.stops.get(agent) === transaction) this.stops.delete(agent)
    })
    return result.promise
  }

  /** Stop only work proven to belong to the exact live Session tree. */
  private async stopOwnedWork(agent: Agent, transaction: { refresh: () => void }): Promise<SessionCancelValue> {
    const failures: unknown[] = []
    const goals = this.ctx.get('goals')
    const disarmGoal = (owner: Agent): void => {
      try { goals?.disarm(owner) } catch (error) { failures.push(error) }
    }
    const jobs = this.ctx.get('jobs')
    const owners = new Map<SessionId, Agent>()
    const captured = new Set<JobId>()
    const late = new Set<JobId>()
    const waits: Promise<void>[] = []
    const pendingKills: { id: JobId; owner: SessionId; waitAbort: AbortController }[] = []
    const captureJobs = (owner: Agent, snapshot?: readonly JobView[]): void => {
      if (this.ctx.agents.get(owner.id) !== owner) {
        failures.push(new Error(`session "${owner.id}" changed while stopping`))
        return
      }
      owners.set(owner.id, owner)
      if (jobs === undefined) return
      let listed = snapshot
      if (listed === undefined) {
        try {
          listed = jobs.list(owner.id)
        } catch (error) {
          failures.push(error)
          return
        }
      }
      for (const job of listed) {
        if (job.owner !== owner.id || (job.status !== 'running' && job.status !== 'stopping') || captured.has(job.id)) continue
        captured.add(job.id)
        late.delete(job.id)
        const waitAbort = new AbortController()
        try { jobs.suppressCompletionWake(job.id, owner.id) } catch (error) { failures.push(error) }
        pendingKills.push({ id: job.id, owner: owner.id, waitAbort })
        let wait: Promise<JobView>
        try {
          // The waiter must exist before kill so settlement cannot wake the
          // Session as an unobserved background result.
          wait = jobs.wait(job.id, SESSION_STOP_TIMEOUT_MS, owner.id, waitAbort.signal)
        } catch (error) {
          failures.push(error)
          continue
        }
        waits.push(observeStopWait(wait.then((settled) => {
          if ((settled.status !== 'completed' && settled.status !== 'killed' && settled.status !== 'failed')
            || !jobs.isProducerReportedForStop(settled, job.id, owner.id)) {
            throw new Error(`job "${job.id}" did not confirm it stopped (${settled.status})`)
          }
        })))
      }
    }
    // Runtime ownership, rather than a source kind, identifies new work on any input path.
    const belongsToRoot = (owner: Agent): boolean => {
      const seen = new Set<Agent>()
      let current: Agent | undefined = owner
      while (current !== undefined && !seen.has(current)) {
        if (current === agent) return true
        seen.add(current)
        const child: Agent = current
        current = this.ctx.agents.list().find(parent => this.ctx.agents.isOwnedBy(child.id, parent))
      }
      return false
    }
    let unsubscribe: (() => void) | undefined
    try {
      unsubscribe = jobs?.events.subscribe({ owners: 'all' }, (event) => {
        if (event.type !== 'registered' || event.job.owner === undefined || captured.has(event.job.id)) return
        const owner = this.ctx.agents.get(event.job.owner)
        if (owner !== undefined && belongsToRoot(owner)) {
          late.add(event.job.id)
        }
      })
    } catch (error) { failures.push(error) }
    let timer: ReturnType<typeof setTimeout> | undefined
    let killedCount = 0
    let refreshing = false
    let samplingReentrant = false
    let stoppingDescendants = false
    let initialDescendantsCaptured = false
    let cancellingRoot = false
    let initialRootCancelPending = true
    const isInitialRootCancelPending = (): boolean => initialRootCancelPending
    const captureRootIdle = (): Promise<void> => {
      let idle: Promise<void>
      try { idle = agent.whenIdle() } catch (error) {
        failures.push(error)
        idle = Promise.reject(error instanceof Error ? error : new Error(String(error)))
      }
      waits.push(observeStopWait(idle))
      return idle
    }
    const stopDescendants = (idle: Promise<void>, onAgent: (child: Agent) => void): void => {
      if (stoppingDescendants) {
        failures.push(new Error('reentrant descendant stop could not be confirmed'))
        return
      }
      stoppingDescendants = true
      try {
        const descendants = this.ctx.get('subagents')?.stopDescendants(agent, onAgent, idle)
        if (descendants !== undefined) waits.push(observeStopWait(descendants))
        else if (owners.size > 1) failures.push(new Error('descendant stop is unavailable'))
      } catch (error) { failures.push(error) } finally { stoppingDescendants = false }
    }
    const cancelRoot = (): void => {
      if (cancellingRoot) return
      cancellingRoot = true
      try { agent.cancel({ kind: 'user' }, { keepInbox: true }) } catch (error) {
        failures.push(error)
      } finally { cancellingRoot = false }
    }
    const captureReentrant = (): void => {
      if (samplingReentrant) {
        failures.push(new Error('reentrant stop snapshot could not be confirmed'))
        return
      }
      samplingReentrant = true
      try {
        if (!initialDescendantsCaptured) {
          failures.push(new Error('reentrant stop before descendant capture could not be confirmed'))
        }
        const snapshotOwners = new Set<Agent>([agent, ...owners.values()])
        const snapshots: { owner: Agent; jobs: readonly JobView[] }[] = []
        for (const owner of snapshotOwners) {
          if (this.ctx.agents.get(owner.id) !== owner) {
            failures.push(new Error(`session "${owner.id}" changed while stopping`))
            continue
          }
          try { snapshots.push({ owner, jobs: jobs?.list(owner.id) ?? [] }) } catch (error) { failures.push(error) }
        }
        // Queue only work visible to this explicit request, before its cancels.
        for (const snapshot of snapshots) captureJobs(snapshot.owner, snapshot.jobs)
        this.stopRevisions.set(agent, (this.stopRevisions.get(agent) ?? 0) + 1)
        disarmGoal(agent)
        const idle = captureRootIdle()
        stopDescendants(idle, (child) => {
          if (!snapshotOwners.has(child)) {
            failures.push(new Error(`session "${child.id}" was not captured by the reentrant stop`))
            return
          }
          this.stopRevisions.set(child, (this.stopRevisions.get(child) ?? 0) + 1)
          disarmGoal(child)
        })
        initialRootCancelPending = false
        cancelRoot()
      } finally { samplingReentrant = false }
    }
    const captureAndCancel = (): void => {
      if (refreshing) {
        captureReentrant()
        return
      }
      refreshing = true
      initialDescendantsCaptured = false
      initialRootCancelPending = true
      try {
        this.stopRevisions.set(agent, (this.stopRevisions.get(agent) ?? 0) + 1)
        disarmGoal(agent)
        const idle = captureRootIdle()
        captureJobs(agent)
        stopDescendants(idle, (child) => {
          this.stopRevisions.set(child, (this.stopRevisions.get(child) ?? 0) + 1)
          disarmGoal(child)
          captureJobs(child)
        })
        initialDescendantsCaptured = true
        if (isInitialRootCancelPending()) {
          initialRootCancelPending = false
          cancelRoot()
        }
        while (killedCount < pendingKills.length) {
          const job = pendingKills[killedCount++]
          if (job === undefined) continue
          try { jobs?.kill(job.id, job.owner, 'session stopped by user') } catch (error) {
            job.waitAbort.abort()
            failures.push(error)
          }
        }
      } finally { refreshing = false }
    }
    transaction.refresh = captureAndCancel
    try {
      captureAndCancel()
      const timeout = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          reject(new RemoteError(
            'session/stop-unconfirmed', 'The stop was requested, but the work did not settle before the timeout.',
            { reason: 'Timed out waiting for Session work to stop' },
          ))
        }, SESSION_STOP_TIMEOUT_MS)
      })
      const results: PromiseSettledResult<void>[] = []
      let joined = 0
      while (joined < waits.length) {
        const batch = waits.slice(joined)
        joined = waits.length
        results.push(...await Promise.race([Promise.allSettled(batch), timeout]))
      }
      for (const result of results) {
        if (result.status === 'rejected') failures.push(result.reason)
      }
      let unattributedActiveJobs = 0
      if (jobs !== undefined) {
        try {
          unattributedActiveJobs = jobs.list(agent.id).filter(job => job.owner === undefined
            && (job.status === 'running' || job.status === 'stopping')).length
        } catch (error) { failures.push(error) }
      }
      if (failures.length > 0) {
        const reason = failures.map(error => error instanceof Error ? error.message : String(error)).join('; ')
        throw new RemoteError('session/stop-unconfirmed', `Could not confirm all owned work stopped: ${reason}`, { reason })
      }
      return {
        accepted: true,
        ownedStopped: late.size === 0,
        ...unattributedActiveJobs > 0 ? { unattributedActiveJobs } : {},
        ...late.size > 0 ? { unconfirmedLateJobs: late.size } : {},
      }
    } finally {
      if (this.stops.get(agent) === transaction) this.stops.delete(agent)
      transaction.refresh = () => {}
      if (timer !== undefined) clearTimeout(timer)
      unsubscribe?.()
    }
  }

  private async resolveAgent(sessionId: SessionId): Promise<Agent> {
    const found = await this.agents.resolveAgent(sessionId)
    if ('error' in found) throw found.error
    return found.agent
  }

  private rejectCreation(error: unknown): never {
    if (remoteErrorOf(error) !== undefined) throw error
    if (error instanceof ApiSessionPresetConflict) {
      throw new RemoteError('agent-preset/conflict', error.message, {
        sessionId: error.sessionId,
        requestedPreset: error.requestedPreset,
      })
    }
    if (error instanceof ApiSessionCwdConflict) {
      throw new RemoteError('session/conflict', error.message, {
        sessionId: error.sessionId,
        requestedCwd: error.requestedCwd,
        ...(error.existingCwd === undefined ? {} : { existingCwd: error.existingCwd }),
      })
    }
    if (error instanceof ApiSessionSubagentOwnership) {
      throw apiSessionSubagentOwnershipError(error.sessionId)
    }
    throw new RemoteError('gateway/internal', `failed to create session: ${String(error)}`, {})
  }

  private async readSessionState(sessionId: SessionId): Promise<SessionReadState> {
    const attached = this.ctx.sessions.get(sessionId)
    if (attached !== undefined) {
      // oxlint-disable-next-line typescript/no-deprecated -- Existing Session history read; migration deferred.
      return { id: attached.id, header: attached.header, events: attached.snapshotEvents() }
    }
    const inspected = await inspectApiSession(this.ctx, sessionId)
    return { id: inspected.meta.id, header: inspected.meta, events: inspected.events }
  }

  /**
   * Whether this Session already accepted, queued, claimed, or committed the request id.
   * @param agent - resolved Agent receiving the prompt.
   * @param requestId - caller-stable request identity.
   * @returns true when a retry must not enqueue another message.
   */
  private hasPromptRequest(agent: Agent, requestId: SessionRequestId): boolean {
    if (this.claimedPrompts.get(agent.session)?.has(requestId) === true) return true
    return hasCommittedOrPendingPrompt(agent, requestId)
  }

  private async forkWorkspace(source: SessionHeader): Promise<Workspace | undefined> {
    const workspaces = this.ctx.workspaceRegistry.list()
    const direct = workspaces.find(workspace => workspace.sessionIds.includes(source.id))
    if (direct !== undefined || source.origin !== 'subagent') return direct
    const lineage = await this.ctx.sessionQuery.traceSession(source.id)
    for (const ancestor of lineage.ancestors) {
      const workspace = workspaces.find(candidate => candidate.sessionIds.includes(ancestor.header.id))
      if (workspace !== undefined) return workspace
    }
    return undefined
  }
}

function resolvePromptFileReceipts(
  content: SessionPromptRequest['content'],
  stagedFile: (receiptId: FileUploadReceiptId) => FileAttachmentRef | undefined,
): { readonly content: AttachmentAdmissionPart[]; readonly receiptIds: readonly FileUploadReceiptId[] } {
  const receiptIds = new Set<FileUploadReceiptId>()
  const resolved = content.map((part): AttachmentAdmissionPart => {
    if (part.type !== 'file') return part
    const attachment = stagedFile(part.receiptId)
    if (attachment === undefined) {
      throw new RemoteError(
        'session/attachment-invalid',
        'File was not uploaded for this session.',
        { reason: 'FILE_NOT_STAGED' },
      )
    }
    receiptIds.add(part.receiptId)
    return { type: 'file', attachment }
  })
  return { content: resolved, receiptIds: [...receiptIds] }
}

function hasCommittedOrPendingPrompt(agent: Agent, requestId: SessionRequestId): boolean {
  const matches = (message: UserMessage): boolean => {
    const source = message.source
    return source.kind === 'user' && 'rpcId' in source && source.rpcId === requestId
  }
  if (agent.inbox.nextTurn.some(matches) || agent.inbox.nextStep.some(matches)) return true
  // oxlint-disable-next-line typescript/no-deprecated -- Existing Session history read; migration deferred.
  return agent.session.snapshotEvents().some((event) => {
    if (event.type !== 'user/message') return false
    // A fork child inherits its parent's log: only child-owned events can prove
    // this request was committed for this Session rather than for its parent.
    if (!agent.session.isOwnSeq(event.seq)) return false
    const source = event.data.source
    return source.kind === 'user' && 'rpcId' in source && source.rpcId === requestId
  })
}
function imageBlockIn(
  content: unknown,
  match: (ref: ImageAttachmentRef) => boolean,
): ImageAttachmentRef | undefined {
  if (!Array.isArray(content)) return undefined
  for (const value of content) {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) continue
    const block = value as { readonly type?: unknown; readonly attachment?: unknown }
    if (block.type === 'image' && typeof block.attachment === 'object' && block.attachment !== null) {
      const ref = block.attachment as ImageAttachmentRef
      if (match(ref)) return ref
    }
  }
  return undefined
}

/** Read only first-party declared content fields; unknown event payloads stay opaque. */
function imageInEvent(
  event: SessionEvent,
  match: (ref: ImageAttachmentRef) => boolean,
): ImageAttachmentRef | undefined {
  const data = event.data as {
    readonly content?: unknown
    readonly message?: { readonly content?: unknown }
    readonly inserted?: unknown
    readonly summary?: unknown
    readonly rawOutput?: unknown
  }
  // First-party event payloads can be present without their producer plugin mounted.
  const type: string = event.type
  switch (type) {
    case 'user/message':
    case 'tool/ptc-dispatch':
      return imageBlockIn(data.content, match)
    case 'system/message':
    case 'developer/message':
    case 'tool/result':
    case 'team/message/queued':
      return imageBlockIn(data.message?.content, match)
    case 'agent/inbox/spliced': {
      const messages = data.inserted
      if (!Array.isArray(messages)) return undefined
      for (const message of messages as readonly unknown[]) {
        if (typeof message !== 'object' || message === null || Array.isArray(message)) continue
        const found = imageBlockIn((message as { readonly content?: unknown }).content, match)
        if (found !== undefined) return found
      }
      return undefined
    }
    case 'compaction/summary':
      return imageBlockIn(data.summary, match) ?? imageBlockIn(data.rawOutput, match)
    case 'assistant/message': {
      const found = imageBlockIn(data.message?.content, match)
      if (found !== undefined) return found
      break
    }
    case 'assistant/attempt': break
    default: return undefined
  }
  const assistant = event as SessionEvent<'assistant/message' | 'assistant/attempt'>
  for (const chunk of assistantStreamChunks(assistant.data.stream, 'block-end')) {
    const found = imageBlockIn([chunk.block], match)
    if (found !== undefined) return found
  }
  return undefined
}

function referencedImage(
  events: readonly SessionEvent[],
  attachmentId: string,
): ImageAttachmentRef | undefined {
  for (const event of events) {
    const found = imageInEvent(event, ref => String(ref.attachmentId) === attachmentId)
    if (found !== undefined) return found
  }
  return undefined
}
