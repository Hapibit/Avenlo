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
const INITIAL_INTRO = 'The following information describes your current session:'
const FULL_UPDATE_INTRO = 'The following information describes your current session. It replaces earlier versions of this context, including any retained in conversation summaries.'
const DELTA_INTRO = 'The following runtime-context sections have changed since earlier snapshots. They replace earlier versions of these sections; other previously provided runtime-context sections remain in effect.'
const DELTA_PREFIX = `<system-reminder>\n${DELTA_INTRO}\n\n`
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

function isDeltaMessage(message: UserMessage): boolean {
  const first = message.content[0]
  return first?.type === 'text' && first.text.startsWith(DELTA_PREFIX)
}

function escapeReminderClosingTags(text: string): string {
  return text.replace(/<\/system-reminder\s*>/gi, tag => `<\\${tag.slice(1)}`)
}

function indexUniqueSections(
  sections: readonly ContextSnapshotSection[],
): Map<string, ContextSnapshotSection> | undefined {
  const map = new Map<string, ContextSnapshotSection>()
  for (const section of sections) {
    if (map.has(section.name)) return undefined
    map.set(section.name, section)
  }
  return map
}

function applyDeltaSections(
  previous: readonly ContextSnapshotSection[],
  delta: readonly ContextSnapshotSection[],
): readonly ContextSnapshotSection[] | undefined {
  const map = indexUniqueSections(previous)
  if (map === undefined) return undefined
  for (const entry of delta) {
    if (entry.text.length === 0) {
      map.delete(entry.name)
    } else {
      map.set(entry.name, entry)
    }
  }
  return [...map.values()]
}

/** Committed events in chronological order for restoring epoch state. */
function committedEvents(session: Session): readonly SessionEvent[] {
  // oxlint-disable-next-line typescript/no-deprecated -- Existing Session history read; migration deferred.
  return session.snapshotEvents()
}

interface RetainedEpoch {
  /** Committed sequence numbers in the active visible epoch (`base` plus zero or more deltas). */
  readonly seqs: ReadonlySet<SessionSeq>
  /**
   * Effective sections reconstructed from the active visible epoch, or `undefined`
   * when the retained baseline is a legacy snapshot without `source.sections`.
   */
  readonly sections: readonly ContextSnapshotSection[] | undefined
}

function foldVisibleEvent(
  current: RetainedEpoch | null,
  seq: SessionSeq,
  message: UserMessage,
): RetainedEpoch | null {
  const sections = sectionsOf(message)
  if (isDeltaMessage(message)) {
    if (current === null || current.sections === undefined || sections === undefined) return null
    const merged = applyDeltaSections(current.sections, sections)
    if (merged === undefined) return null
    const seqs = new Set(current.seqs)
    seqs.add(seq)
    return { seqs, sections: merged }
  }
  return { seqs: new Set([seq]), sections }
}

interface RestoredProjectionState {
  readonly retained: RetainedEpoch | null | undefined
  readonly hasInheritedRuntimeContext: boolean
}

function scanSessionState(session: Session): RestoredProjectionState {
  const surface = new Set(session.surface.nodes)
  const ownOnly = session.header.origin === 'subagent'
  let hasInheritedRuntimeContext = false
  let sawOwnedSnapshot = false
  let retained: RetainedEpoch | null = null

  for (const event of committedEvents(session)) {
    if (event.type !== 'user/message' || !isOwned(event.data)) continue
    if (ownOnly && event.seq < session.inheritedEventCount) {
      if (surface.has(event.seq)) hasInheritedRuntimeContext = true
      continue
    }
    sawOwnedSnapshot = true
    if (!surface.has(event.seq)) continue
    retained = foldVisibleEvent(retained, event.seq, event.data)
  }

  return {
    retained: sawOwnedSnapshot ? retained : undefined,
    hasInheritedRuntimeContext,
  }
}

function createFullSnapshotMessage(
  intro: string,
  sections: readonly ContextSnapshotSection[],
): UserMessage {
  const body = escapeReminderClosingTags(sections.map(section => section.text).join('\n\n'))
  const snapshot = sections.length === 0
    ? CLEARED
    : `<system-reminder>\n${intro}\n\n${body}\n</system-reminder>`
  return createUserMessage({
    content: [{ type: 'text', text: snapshot }],
    source: { kind: SOURCE, form: 'snapshot', sections },
  })
}

function createDeltaSnapshotMessage(
  changedOrAdded: readonly ContextSnapshotSection[],
  removedNames: readonly string[],
): UserMessage {
  const deltaSections: ContextSnapshotSection[] = [
    ...changedOrAdded,
    ...removedNames.map(name => ({ name, text: '' })),
  ]
  const bodyParts = changedOrAdded.map(section => section.text)
  if (removedNames.length > 0) {
    bodyParts.push(`Removed runtime-context sections (no longer apply): ${removedNames.join(', ')}`)
  }
  const body = escapeReminderClosingTags(bodyParts.join('\n\n'))
  const snapshot = `<system-reminder>\n${DELTA_INTRO}\n\n${body}\n</system-reminder>`
  return createUserMessage({
    content: [{ type: 'text', text: snapshot }],
    source: { kind: SOURCE, form: 'snapshot', sections: deltaSections },
  })
}

interface SubagentFilteredMessagesCache {
  readonly inheritedEventCount: SessionLogOffset
  readonly contentGeneration: number
  scannedNodes: number
  lastScannedSeq: SessionSeq | undefined
  readonly messages: Message[]
}

const subagentFilteredMessagesCache = new WeakMap<Session, SubagentFilteredMessagesCache>()

/** Tracks the retained runtime-context epoch without owning its commit. */
export class RuntimeContextProjection {
  /** `undefined` means no snapshot ever existed; `null` means no valid baseline is retained. */
  private retained: RetainedEpoch | null | undefined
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
    const restored = scanSessionState(session)
    this.retained = restored.retained
    this.hasInheritedRuntimeContext = restored.hasInheritedRuntimeContext
    const ownOnly = session.header.origin === 'subagent'

    ctx.on('session/event', (subject, event) => {
      if (subject !== session) return
      if (event.type === 'user/message' && isOwned(event.data)) {
        if (ownOnly && event.seq < session.inheritedEventCount) return
        this.retained = foldVisibleEvent(this.retained ?? null, event.seq, event.data)
      } else if (this.retained
        && isReplacementSurfaceEvent(event)
        && event.sourceEventSeqs?.some(seq => this.retained?.seqs.has(seq) === true) === true) {
        this.retained = scanSessionState(session).retained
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
   * Create an uncommitted reminder only when the retained state differs.
   * The first snapshot in an epoch emits the complete baseline; subsequent turns
   * within the same epoch emit per-section deltas so unchanged sections are not
   * resent. Proposals do not advance committed state.
   * @param sections - named contributions that formed the current snapshot.
   * @returns a candidate user message, or `undefined` when no update is needed.
   */
  project(sections: readonly ContextSnapshotSection[]): UserMessage | undefined {
    const activeSections = sections.filter(section => section.text.length > 0)
    if (this.retained === undefined) {
      if (activeSections.length === 0) return
      return createFullSnapshotMessage(INITIAL_INTRO, activeSections)
    }

    const previous = this.retained?.sections
    if (previous === undefined) {
      return createFullSnapshotMessage(FULL_UPDATE_INTRO, activeSections)
    }

    if (activeSections.length === 0) {
      if (previous.length === 0) return
      return createFullSnapshotMessage(FULL_UPDATE_INTRO, [])
    }

    const prevMap = indexUniqueSections(previous)
    const nextMap = indexUniqueSections(activeSections)
    if (prevMap === undefined || nextMap === undefined) {
      if (deepEqualJson(previous, activeSections)) return
      return createFullSnapshotMessage(FULL_UPDATE_INTRO, activeSections)
    }

    let unchangedCount = 0
    const changedOrAdded: ContextSnapshotSection[] = []
    for (const section of activeSections) {
      const prev = prevMap.get(section.name)
      if (prev !== undefined && deepEqualJson(prev, section)) {
        unchangedCount += 1
      } else {
        changedOrAdded.push(section)
      }
    }
    const removedNames: string[] = []
    for (const prev of previous) {
      if (!nextMap.has(prev.name)) {
        removedNames.push(prev.name)
      }
    }

    if (changedOrAdded.length === 0 && removedNames.length === 0) return
    if (unchangedCount > 0) {
      return createDeltaSnapshotMessage(changedOrAdded, removedNames)
    }
    return createFullSnapshotMessage(FULL_UPDATE_INTRO, activeSections)
  }
}
