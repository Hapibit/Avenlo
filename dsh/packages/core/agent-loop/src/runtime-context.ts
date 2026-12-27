/**
 * Durable admission state for the dynamic runtime-context snapshot.
 * @module @deepseek-ai/dsh-agent-loop/runtime-context
 */

import type { UserMessageSourceClassification, UserMessageSourceLike } from '@deepseek-ai/dsh-agent'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { ContextFormed, ContextSnapshotSection, Message } from '@deepseek-ai/dsh-llm'
import type { Session, SessionEvent, SessionLogOffset, SessionSeq, UserMessage } from '@deepseek-ai/dsh-session'
import { isReplacementSurfaceEvent } from '@deepseek-ai/dsh-session'
import { deepEqualJson } from '@deepseek-ai/dsh-util-values'
import type { Context } from '@deepseek-ai/cordis'
declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'runtime-context': { kind: 'runtime-context' } & ContextFormed
  }
}

const SOURCE = 'runtime-context'
const CLEARED = '<system-reminder>\nCurrent runtime context: none. Earlier runtime-context snapshots no longer apply.\n</system-reminder>'

/** Canonical `ContextFormed` forms identifying injected auxiliary user messages. */
export const AUXILIARY_USER_MESSAGE_FORMS: ReadonlySet<string> = new Set([
  'instructions',
  'catalog',
  'snapshot',
  'notice',
  'relay',
  'recall',
])

/** Known system-injected `user/message` source kinds that remain auxiliary even without `form`. */
export const AUXILIARY_USER_MESSAGE_KINDS: ReadonlySet<string> = new Set([
  SOURCE,
  'model-selection',
  'repeat-tool-reminder',
  'memory-recall',
  'time-context',
  'tmux-context',
  'agent-instructions',
  'session-reference',
  'compaction',
])

/**
 * Return whether a `user/message` source is owned by the loop's `runtime-context` channel.
 * @param source - message source carrying `kind`.
 * @returns true when `source.kind === 'runtime-context'`.
 */
export function isRuntimeContextSource(source: UserMessageSourceLike): boolean {
  return source.kind === SOURCE
}

/**
 * Classify a `user/message` source into direct human input, auxiliary
 * system/context injection, or another external source.
 * @param source - message source object carrying `kind` and optional `form`.
 * @returns structured classification metadata for downstream guards and plugins.
 */
export function classifyUserMessageSource(source: UserMessageSourceLike): UserMessageSourceClassification {
  if (source.kind === 'user') return { category: 'human', kind: 'user' }
  const form = typeof source.form === 'string' && AUXILIARY_USER_MESSAGE_FORMS.has(source.form)
    ? source.form
    : undefined
  if (AUXILIARY_USER_MESSAGE_KINDS.has(source.kind) || form !== undefined) {
    return {
      category: 'auxiliary',
      kind: source.kind,
      ...form === undefined ? {} : { form },
    }
  }
  return { category: 'other', kind: source.kind }
}

/**
 * Return whether a `user/message` source represents injected auxiliary context
 * rather than direct human user input.
 * @param source - message source object carrying `kind` and optional `form`.
 * @returns true when the message is an auxiliary injected context message.
 */
export function isAuxiliaryUserMessageSource(source: UserMessageSourceLike): boolean {
  return classifyUserMessageSource(source).category === 'auxiliary'
}

/**
 * Return whether a `user/message` source represents direct human user input.
 * @param source - message source object carrying `kind` and optional `form`.
 * @returns true when the source kind is `'user'`.
 */
export function isHumanUserMessageSource(source: UserMessageSourceLike): boolean {
  return classifyUserMessageSource(source).category === 'human'
}

function isOwned(message: UserMessage): boolean {
  return isRuntimeContextSource(message.source)
}

/** Older runtime-context messages may omit the structured snapshot contributions. */
function sectionsOf(message: UserMessage): readonly ContextSnapshotSection[] | undefined {
  return message.source.kind === SOURCE && message.source.form === 'snapshot' ? message.source.sections : undefined
}

/** Committed events from the newest backward; the restore scans stop at the first match. */
function eventsNewestFirst(session: Session): readonly SessionEvent[] {
  // oxlint-disable-next-line typescript/no-deprecated -- Existing Session history read; migration deferred.
  return session.snapshotEvents().toReversed()
}

interface SubagentFilteredMessagesCache {
  readonly inheritedEventCount: SessionLogOffset
  readonly contentGeneration: number
  scannedNodes: number
  lastScannedSeq: SessionSeq | undefined
  readonly messages: Message[]
}

const subagentFilteredMessagesCache = new WeakMap<Session, SubagentFilteredMessagesCache>()

/** Tracks the last retained runtime-context snapshot without owning its commit. */
export class RuntimeContextProjection {
  /** `undefined` means no snapshot ever existed; `null` means none is retained. */
  private retained: { seq: SessionSeq; sections: readonly ContextSnapshotSection[] | undefined } | null | undefined
  /** Whether a delegated subagent session inherited at least one visible parent runtime-context snapshot. */
  private readonly hasInheritedRuntimeContext: boolean

  /**
   * Restore projection state once, then follow authoritative session events.
   * Delegated subagents ignore inherited parent `runtime-context` snapshots
   * (`seq < session.inheritedEventCount`) so parent facts never pollute child state.
   * @param ctx - agent-scoped event context.
   * @param session - session receiving projected messages.
   */
  constructor(ctx: Context, session: Session) {
    const surface = new Set(session.surface.nodes)
    const ownOnly = session.header.origin === 'subagent'
    let retainedFound = false
    let hasInherited = false
    for (const event of eventsNewestFirst(session)) {
      if (event.type !== 'user/message' || !isOwned(event.data)) continue
      if (ownOnly && event.seq < session.inheritedEventCount) {
        if (surface.has(event.seq)) {
          hasInherited = true
          break
        }
        continue
      }
      if (!retainedFound) {
        this.retained ??= null
        if (surface.has(event.seq)) {
          this.retained = { seq: event.seq, sections: sectionsOf(event.data) }
          retainedFound = true
          if (!ownOnly || session.inheritedEventCount === 0) break
        }
      }
    }
    this.hasInheritedRuntimeContext = hasInherited

    ctx.on('session/event', (subject, event) => {
      if (subject !== session) return
      if (event.type === 'user/message' && isOwned(event.data)) {
        this.retained = { seq: event.seq, sections: sectionsOf(event.data) }
      } else if (this.retained
        && isReplacementSurfaceEvent(event)
        && event.sourceEventSeqs?.includes(this.retained.seq) === true) {
        this.retained = null
      }
    })
  }

  /**
   * Derive request messages for one step, omitting inherited parent `runtime-context`
   * snapshots (`seq < session.inheritedEventCount`) when `session.header.origin === 'subagent'`.
   * @param session - session whose surface messages are derived for the LLM request.
   * @returns derived request messages with inherited parent runtime context excluded for subagents.
   */
  filterRequestMessages(session: Session): Message[] {
    if (!this.hasInheritedRuntimeContext) return session.deriveMessages()
    const { nodes, contentGeneration } = session.surface
    const inheritedEventCount = session.inheritedEventCount
    const existing = subagentFilteredMessagesCache.get(session)
    const canReuse = existing !== undefined
      && existing.inheritedEventCount === inheritedEventCount
      && existing.contentGeneration === contentGeneration
      && existing.scannedNodes <= nodes.length
      && (existing.scannedNodes === 0
        ? existing.lastScannedSeq === undefined
        : nodes[existing.scannedNodes - 1] === existing.lastScannedSeq)

    const cache: SubagentFilteredMessagesCache = canReuse
      ? existing
      : {
        inheritedEventCount,
        contentGeneration,
        scannedNodes: 0,
        lastScannedSeq: undefined,
        messages: [],
      }

    const appended: Message[] = []
    for (let index = cache.scannedNodes; index < nodes.length; index++) {
      const seq = nodes[index]
      if (seq === undefined) continue
      // oxlint-disable-next-line typescript/no-deprecated -- Subagent inherited seq boundary check.
      const event = session.eventAt(seq)
      if (event === undefined) continue
      if (seq < inheritedEventCount && event.type === 'user/message' && isOwned(event.data)) continue
      const message = session.deriveEventMessage(event)
      if (message !== null) appended.push(message)
    }
    for (const message of appended) cache.messages.push(message)
    cache.scannedNodes = nodes.length
    cache.lastScannedSeq = nodes.length > 0 ? nodes[nodes.length - 1] : undefined
    if (!canReuse) {
      subagentFilteredMessagesCache.set(session, cache)
    }
    return [...cache.messages]
  }

  /**
   * Create an uncommitted reminder only when the retained value differs.
   * The first snapshot omits supersession; later snapshots also override facts
   * retained in compaction summaries. Proposals do not advance committed state.
   * @param sections - named contributions that formed the current snapshot.
   * @returns a candidate user message, or `undefined` when no update is needed.
   */
  project(sections: readonly ContextSnapshotSection[]): UserMessage | undefined {
    const previous = this.retained?.sections
    if (this.retained === undefined && sections.length === 0) return
    if (previous !== undefined && deepEqualJson(previous, sections)) return
    const intro = this.retained === undefined
      ? 'The following information describes your current session:'
      : 'The following information describes your current session. It replaces earlier versions of this context, including any retained in conversation summaries.'
    const body = sections.map(section => section.text).join('\n\n')
      .replace(/<\/system-reminder\s*>/gi, tag => `<\\${tag.slice(1)}`)
    const snapshot = sections.length === 0
      ? CLEARED
      : `<system-reminder>\n${intro}\n\n${body}\n</system-reminder>`
    return createUserMessage({
      content: [{ type: 'text', text: snapshot }],
      source: { kind: SOURCE, form: 'snapshot', sections },
    })
  }
}
