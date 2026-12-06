/**
 * Strict owner-verified natural-language handoff parser and turn-scoped lease resolver
 * for AV-13 collaborative practice workflows.
 *
 * @module @deepseek-ai/dsh-avenlo-practice/handoff
 */

import type { Session, SessionEvent, SessionSeq } from '@deepseek-ai/dsh-session'

/** Parsed explicit owner delegation directive extracted from a verified turn message. */
export interface ExplicitHandoffDirective {
  readonly text: string
  readonly pathHints: readonly string[]
  readonly symbolHints: readonly string[]
}

/** Active turn-scoped explicit handoff bound to an exact Session event sequence. */
export interface CurrentTurnOwnerHandoff extends ExplicitHandoffDirective {
  readonly seq: number
}

/** Optional Cordis context reader exposing in-memory `avenloVoicePresence` and `avenloPetPresence` verification. */
export interface OptionalVoicePresenceContext {
  /**
   * Read an optional registered Host service without throwing when absent.
   * @param name - Service identifier (`'avenloVoicePresence'` or `'avenloPetPresence'`).
   * @param strict - Optional Cordis fiber liveness check flag.
   * @returns Service object when mounted, or `undefined`.
   */
  get?(name: 'avenloVoicePresence' | 'avenloPetPresence', strict?: boolean): unknown
}

const HOST_TEXT_SOURCE_KEYS = new Set(['kind', 'rpcId', 'clientTimeZone'])
const VOICE_FINAL_SOURCE_KEYS = new Set(['kind', 'form', 'callToken', 'transcriptId'])
const PET_DELEGATION_SOURCE_KEYS = new Set(['kind', 'sessionId', 'requestId'])

function isPlainRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Check whether a `user/message` source represents an internal `avenlo-voice` delegation envelope
 * (with no spoofed `principal` or extra fields) eligible for in-memory ASR verification.
 * @param source - Event source payload on a `user/message` event.
 * @returns True only for clean `{ kind: 'avenlo-voice' }` sources.
 */
export function isVoiceDelegationSource(source: unknown): boolean {
  if (!isPlainRecord(source)) return false
  if (source.kind !== 'avenlo-voice') return false
  if ('principal' in source && source.principal !== undefined) return false
  return Object.keys(source).every(key => key === 'kind')
}

/**
 * Check whether a `user/message` source represents an `avenlo-pet` envelope
 * (with no spoofed `principal` or extra fields) eligible for `avenloPetPresence` verification.
 * @param source - Event source payload on a `user/message` event.
 * @returns True only for clean `{ kind: 'avenlo-pet', ... }` sources.
 */
export function isPetDelegationSource(source: unknown): boolean {
  if (!isPlainRecord(source)) return false
  if (source.kind !== 'avenlo-pet') return false
  if ('principal' in source && source.principal !== undefined) return false
  if ('sessionId' in source && source.sessionId !== undefined && (typeof source.sessionId !== 'string' || source.sessionId.length === 0)) {
    return false
  }
  if ('requestId' in source && source.requestId !== undefined && (typeof source.requestId !== 'string' || source.requestId.length === 0)) {
    return false
  }
  return Object.keys(source).every(key => PET_DELEGATION_SOURCE_KEYS.has(key))
}

function lookupVerifiedPetHandoffText(
  ctx: OptionalVoicePresenceContext | undefined,
  sessionId: string,
  event: SessionEvent,
): string | undefined {
  if (event.type !== 'user/message' || typeof ctx?.get !== 'function' || sessionId.length === 0) return undefined
  const messageId = typeof event.data.id === 'string' && event.data.id.length > 0 ? String(event.data.id) : undefined
  if (messageId === undefined) return undefined
  const source: unknown = event.data.source
  if (!isPlainRecord(source)) return undefined
  if ('sessionId' in source && typeof source.sessionId === 'string' && source.sessionId !== sessionId) return undefined
  const requestId = 'requestId' in source && typeof source.requestId === 'string' ? source.requestId : undefined
  let presence: unknown
  try {
    presence = ctx.get('avenloPetPresence')
  } catch {
    return undefined
  }
  if (!isPlainRecord(presence)) return undefined
  const verifyFlag = presence.isVerifiedPetMessage
  if (typeof verifyFlag !== 'function') return undefined
  let verified = false
  try {
    verified = verifyFlag.call(presence, sessionId, messageId, requestId) === true
  } catch {
    return undefined
  }
  if (!verified) return undefined
  const readVerifiedText = presence.verifiedPetTextForMessage
  if (typeof readVerifiedText === 'function') {
    try {
      const raw: unknown = readVerifiedText.call(presence, sessionId, messageId)
      return typeof raw === 'string' && raw.trim().length > 0 ? raw.trim() : undefined
    } catch {
      return undefined
    }
  }
  const parts: string[] = []
  for (const block of event.data.content) {
    if (block.type === 'text') parts.push(block.text)
  }
  const text = parts.join('\n').trim()
  return text.length > 0 ? text : undefined
}

function lookupVerifiedVoiceAsrText(
  ctx: OptionalVoicePresenceContext | undefined,
  sessionId: string,
  messageId: string,
): string | undefined {
  if (typeof ctx?.get !== 'function' || sessionId.length === 0 || messageId.length === 0) return undefined
  let presence: unknown
  try {
    presence = ctx.get('avenloVoicePresence')
  } catch {
    return undefined
  }
  if (!isPlainRecord(presence)) return undefined
  const verify = presence.verifiedAsrTextForMessage
  if (typeof verify !== 'function') return undefined
  try {
    const raw: unknown = verify.call(presence, sessionId, messageId)
    return typeof raw === 'string' && raw.trim().length > 0 ? raw.trim() : undefined
  } catch {
    return undefined
  }
}

/**
 * Verify that a `user/message` event source came from an authenticated owner channel
 * (Host text RPC or live voice final transcript) and never from `runtime-context`,
 * `schedule`, `subagent`, or spoofed `principal` metadata.
 * @param source - Event source payload on a `user/message` event.
 * @returns True only for verified Host text or voice-final owner sources.
 */
export function isPracticeOwnerSource(source: unknown): boolean {
  if (!isPlainRecord(source)) return false
  if (source.kind !== 'user') return false
  if ('principal' in source && source.principal !== undefined) return false

  if (source.form === 'voice-final') {
    if (typeof source.callToken !== 'string' || source.callToken.length === 0) return false
    if (typeof source.transcriptId !== 'string' || source.transcriptId.length === 0) return false
    return Object.keys(source).every(key => VOICE_FINAL_SOURCE_KEYS.has(key))
  }

  if ('form' in source && source.form !== undefined) return false
  if (typeof source.rpcId !== 'string' || source.rpcId.length === 0) return false
  return Object.keys(source).every(key => HOST_TEXT_SOURCE_KEYS.has(key))
}

const NEGATION_OR_HINT_ONLY_PATTERNS: readonly RegExp[] = [
  /(?:不要|别|不用|不必|先别|先不要|千万别|勿)(?:直接)?(?:帮我|替我|给我|代我)?(?:写完?|补完|补全|完成|实现|代写|动手|修改|改写|碰|动|改)/u,
  /(?:只给|只要|仅需|只需要|给我一?[个点]?|先给)(?:个|一点|些)?(?:提示|思路|方向|例子|样例|建议)|仅提供提示/u,
  /(?:我自己|由我|留给我|还是我)(?:自己)?(?:来)?(?:写|实现|完成|做|试试)/u,
  /\b(?:don['’]?t|do\s+not|never)\s+(?:write|implement|finish|complete|code|edit|solve|touch|modify)\b/iu,
  /\b(?:only|just)\s+(?:give\s+(?:me\s+)?)?(?:a\s+)?hints?\b|\blet\s+me\s+(?:write|try|implement)\b/iu,
]

const POSITIVE_HANDOFF_PATTERNS: readonly RegExp[] = [
  /(?:直接)?(?:帮我|替我|给我)(?:把[^，。！？\n]{0,48})?(?:写完|补完|补全|实现完?|完成|接手(?:写|实现|完成)?|代写)/u,
  /(?:这段|这块|这部分|这个(?:函数|方法|算法|文件|实现|核心)|这里)(?:直接)?(?:帮我|由你|交给你|让你)(?:来)?(?:写完?|补完|补全|完成|实现|接手)/u,
  /(?:你直接|你来)(?:帮我)?(?:把[^，。！？\n]{0,48})?(?:写完|补完|补全|实现完?|接手)/u,
  new RegExp(
    '\\b(?:please\\s+)?(?:just\\s+|directly\\s+)?(?:write|finish|complete|implement|take\\s+over)\\s+'
      + '(?:this|that|it|the\\s+(?:rest|core|function|method|algorithm|implementation|part|section|file))'
      + '(?:\\s+(?:for\\s+me|directly))?\\b',
    'iu',
  ),
  new RegExp(
    '\\b(?:please\\s+)?(?:just\\s+|directly\\s+)?(?:write|finish|complete|implement|take\\s+over)\\s+'
      + '`?[a-z0-9_./-]+`?\\s+(?:for\\s+me|directly)\\b',
    'iu',
  ),
]

const QUESTION_SUFFIX_PATTERN = /(?:吗|是不是|能不能只|为什么|怎么写|如何理解)\s*[?？]?$/u
const QUESTION_PREFIX_PATTERN = /^\s*(?:why|how\s+(?:does|to|would)|can\s+you\s+explain|为什么|为啥|怎么(?!样)|如何理解)/iu
const PATH_HINT_PATTERN = new RegExp(
  '(?:^|[^A-Za-z0-9_./\\\\-])'
    + '((?:[A-Za-z0-9_.-]+[\\\\/])*[A-Za-z0-9_-]+(?:\\.[A-Za-z0-9_-]+){0,3}\\.[A-Za-z][A-Za-z0-9]{0,7})'
    + '(?=$|[^A-Za-z0-9_./\\\\-])',
  'gu',
)
const BACKTICK_SYMBOL_PATTERN = /`([A-Za-z_][A-Za-z0-9_]{1,63})`/gu
const CAMEL_OR_SNAKE_SYMBOL_PATTERN = /(?:^|[^A-Za-z0-9_.])([A-Za-z_][A-Za-z0-9_]{2,63})(?=$|[^A-Za-z0-9_])/gu

function normalizePathHint(raw: string): string {
  return raw
    .trim()
    .replaceAll('\\', '/')
    .replace(/^(?:\.\/)+|^\/+/u, '')
    .toLowerCase()
}

function extractPathHints(text: string): string[] {
  const hints: string[] = []
  const seen = new Set<string>()
  for (const match of text.matchAll(PATH_HINT_PATTERN)) {
    const raw = match[1]
    if (raw === undefined) continue
    const clean = normalizePathHint(raw)
    if (clean.length === 0 || clean.startsWith('http:') || clean.startsWith('https:')) continue
    if (!seen.has(clean)) {
      seen.add(clean)
      hints.push(clean)
    }
  }
  return hints
}

function extractSymbolHints(text: string, pathHints: readonly string[]): string[] {
  const pathNames = new Set(pathHints.flatMap(hint => [hint, hint.split('/').pop() ?? hint]))
  const symbols: string[] = []
  const seen = new Set<string>()
  const record = (candidate: string): void => {
    const lower = candidate.toLowerCase()
    if (pathNames.has(lower) || seen.has(candidate)) return
    seen.add(candidate)
    symbols.push(candidate)
  }

  for (const match of text.matchAll(BACKTICK_SYMBOL_PATTERN)) {
    const candidate = match[1]
    if (candidate !== undefined) record(candidate)
  }
  for (const match of text.matchAll(CAMEL_OR_SNAKE_SYMBOL_PATTERN)) {
    const candidate = match[1]
    if (candidate === undefined) continue
    if (/[a-z][A-Z]/u.test(candidate) || candidate.includes('_')) {
      record(candidate)
    }
  }
  return symbols
}

function stripInjectedCodeAndQuotes(text: string): string {
  return text
    .replace(/```[\s\S]*?```/gu, '\n')
    .replace(/~~~[\s\S]*?~~~/gu, '\n')
    .replace(/^\s*>.*$/gmu, '')
}

/**
 * Parse an explicit owner delegation imperative authorizing AI completion of a practiced segment
 * or file for the current turn, while rejecting negations, hint-only requests, pure questions,
 * fenced code/blockquote injections, and restricting path/symbol hints to delegated clauses.
 * @param text - Plain text submitted by the verified session owner.
 * @returns Parsed directive with extracted path and symbol hints, or `undefined`.
 */
export function parseExplicitHandoffDirective(text: string): ExplicitHandoffDirective | undefined {
  const cleaned = stripInjectedCodeAndQuotes(text).trim()
  if (cleaned.length === 0) return undefined

  if (/[?？]$/u.test(cleaned) && (QUESTION_SUFFIX_PATTERN.test(cleaned) || QUESTION_PREFIX_PATTERN.test(cleaned))) {
    return undefined
  }
  if (QUESTION_PREFIX_PATTERN.test(cleaned)) {
    return undefined
  }

  const clauses = cleaned.split(/[\r\n。！？!；;，,]+/u).map(item => item.trim()).filter(item => item.length > 0)
  const positiveClauses: string[] = []
  const negatedPaths = new Set<string>()
  for (const clause of clauses) {
    const isNegated = NEGATION_OR_HINT_ONLY_PATTERNS.some(pattern => pattern.test(clause))
    if (isNegated) {
      const clausePaths = extractPathHints(clause)
      if (clausePaths.length === 0) return undefined
      for (const p of clausePaths) negatedPaths.add(p)
      continue
    }
    const isQuestionClause = (/[?？]$/u.test(clause) && QUESTION_SUFFIX_PATTERN.test(clause))
      || QUESTION_PREFIX_PATTERN.test(clause)
    if (isQuestionClause) continue
    if (POSITIVE_HANDOFF_PATTERNS.some(pattern => pattern.test(clause))) {
      positiveClauses.push(clause)
    }
  }

  if (positiveClauses.length === 0) return undefined

  const pathHints = [...new Set(positiveClauses.flatMap(extractPathHints))]
    .filter(path => !negatedPaths.has(path))
  const symbolHints = [...new Set(positiveClauses.flatMap(clause => extractSymbolHints(clause, pathHints)))]
  return {
    text: text.trim(),
    pathHints,
    symbolHints,
  }
}

/**
 * Resolve a deferred `avenlo-voice` delegation message against `avenloVoicePresence`
 * when late same-turn Aliyun ASR `final` recognition arrives after inbox admission.
 * @param sessionId - Root Session identifier.
 * @param seq - Committed `user/message` sequence number.
 * @param messageId - Enqueued delegation `user/message` identifier.
 * @param ctx - Optional Host context exposing `avenloVoicePresence`.
 * @returns Parsed turn handoff from unmodified ASR text, or `undefined` when unverified or non-handoff.
 */
export function resolveVerifiedVoiceDelegationHandoff(
  sessionId: string,
  seq: SessionSeq,
  messageId: string,
  ctx: OptionalVoicePresenceContext | undefined,
): CurrentTurnOwnerHandoff | undefined {
  const verifiedAsrText = lookupVerifiedVoiceAsrText(ctx, sessionId, messageId)
  if (verifiedAsrText === undefined) return undefined
  const parsed = parseExplicitHandoffDirective(verifiedAsrText)
  if (parsed === undefined) return undefined
  return {
    seq: Number(seq),
    ...parsed,
  }
}

/**
 * Evaluate a single delivered `SessionEvent` on an owning root Session to obtain the
 * turn-scoped handoff update (`'turn/end'` clears; verified owner `'user/message'` replaces;
 * `'avenlo-voice'` delegations pass only when `avenloVoicePresence` returns unmodified ASR `final` text).
 * Returns `{ handled: false }` for events that do not change owner turn handoff state.
 * @param session - Root Session owning the event stream.
 * @param event - Newly appended Session event.
 * @param ctx - Optional Host context exposing `avenloVoicePresence` for Omni ASR verification.
 * @returns State transition indicator (`handled: false` leaves current turn state intact).
 */
export function evaluateOwnerTurnHandoffEvent(
  session: Session,
  event: SessionEvent,
  ctx?: OptionalVoicePresenceContext,
): { readonly handled: true; readonly handoff: CurrentTurnOwnerHandoff | undefined } | { readonly handled: false } {
  if (event.type === 'turn/end') {
    return { handled: true, handoff: undefined }
  }
  if (event.type !== 'user/message') return { handled: false }
  if (!session.isOwnSeq(event.seq)) return { handled: false }

  if (isPracticeOwnerSource(event.data.source)) {
    const parts: string[] = []
    for (const block of event.data.content) {
      if (block.type === 'text') parts.push(block.text)
    }
    const text = parts.join('\n').trim()
    const parsed = parseExplicitHandoffDirective(text)
    if (parsed === undefined) {
      return { handled: true, handoff: undefined }
    }
    return {
      handled: true,
      handoff: {
        seq: Number(event.seq),
        ...parsed,
      },
    }
  }

  if (isVoiceDelegationSource(event.data.source)) {
    const verifiedAsrText = lookupVerifiedVoiceAsrText(ctx, String(session.id), String(event.data.id))
    if (verifiedAsrText === undefined) return { handled: false }
    const parsed = parseExplicitHandoffDirective(verifiedAsrText)
    if (parsed === undefined) {
      return { handled: true, handoff: undefined }
    }
    return {
      handled: true,
      handoff: {
        seq: Number(event.seq),
        ...parsed,
      },
    }
  }

  if (isPetDelegationSource(event.data.source)) {
    const verifiedPetText = lookupVerifiedPetHandoffText(ctx, String(session.id), event)
    if (verifiedPetText === undefined) {
      return { handled: true, handoff: undefined }
    }
    const parsed = parseExplicitHandoffDirective(verifiedPetText)
    if (parsed === undefined) {
      return { handled: true, handoff: undefined }
    }
    return {
      handled: true,
      handoff: {
        seq: Number(event.seq),
        ...parsed,
      },
    }
  }

  return { handled: false }
}

/**
 * Replay an ordered slice of Session events (from storage or tests) without calling
 * deprecated synchronous full-log readers to compute the active turn handoff.
 * @param events - Chronological Session events.
 * @param isOwnSeq - Session ownership predicate matching `session.isOwnSeq`.
 * @param options - Optional root Session ID and Host context for in-memory ASR verification.
 * @returns Active turn handoff descriptor, or `undefined`.
 */
export function resolveTurnOwnerHandoffFromEvents(
  events: readonly SessionEvent[],
  isOwnSeq: (seq: SessionSeq) => boolean,
  options?: { readonly sessionId?: string; readonly ctx?: OptionalVoicePresenceContext },
): CurrentTurnOwnerHandoff | undefined {
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const event = events[i]
    if (event === undefined) continue
    if (event.type === 'turn/end') return undefined
    if (event.type !== 'user/message') continue
    if (!isOwnSeq(event.seq)) continue

    if (isPracticeOwnerSource(event.data.source)) {
      const parts: string[] = []
      for (const block of event.data.content) {
        if (block.type === 'text') parts.push(block.text)
      }
      const parsed = parseExplicitHandoffDirective(parts.join('\n').trim())
      if (parsed === undefined) return undefined
      return {
        seq: Number(event.seq),
        ...parsed,
      }
    }

    if (isVoiceDelegationSource(event.data.source) && options?.sessionId !== undefined) {
      const verifiedAsrText = lookupVerifiedVoiceAsrText(options.ctx, options.sessionId, String(event.data.id))
      if (verifiedAsrText === undefined) continue
      const parsed = parseExplicitHandoffDirective(verifiedAsrText)
      if (parsed === undefined) return undefined
      return {
        seq: Number(event.seq),
        ...parsed,
      }
    }

    if (isPetDelegationSource(event.data.source)) {
      if (options?.sessionId === undefined) return undefined
      const verifiedPetText = lookupVerifiedPetHandoffText(options.ctx, options.sessionId, event)
      if (verifiedPetText === undefined) return undefined
      const parsed = parseExplicitHandoffDirective(verifiedPetText)
      if (parsed === undefined) return undefined
      return {
        seq: Number(event.seq),
        ...parsed,
      }
    }
  }
  return undefined
}
