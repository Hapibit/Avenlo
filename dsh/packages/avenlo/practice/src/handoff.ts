/**
 * Strict owner-verified natural-language handoff parser and turn-scoped lease resolver
 * for AV-13 collaborative practice workflows.
 *
 * @module @deepseek-ai/dsh-avenlo-practice/handoff
 */

import type { Session, SessionEvent, SessionSeq } from '@deepseek-ai/dsh-session'
import { isPlainRecord } from './shared.ts'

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
  get?(name: 'avenloVoicePresence' | 'avenloPetPresence', strict?: boolean): unknown
}

const HOST_TEXT_SOURCE_KEYS = new Set(['kind', 'rpcId', 'clientTimeZone'])
const VOICE_FINAL_SOURCE_KEYS = new Set(['kind', 'form', 'callToken', 'transcriptId'])
const PET_DELEGATION_SOURCE_KEYS = new Set(['kind', 'sessionId', 'requestId'])

function isAllowedKeySet(record: Readonly<Record<string, unknown>>, allowed: ReadonlySet<string>): boolean {
  return Object.keys(record).every(key => allowed.has(key))
}

function isNonEmptyOptionalString(record: Readonly<Record<string, unknown>>, key: string): boolean {
  return !(key in record) || record[key] === undefined || (typeof record[key] === 'string' && record[key].length > 0)
}

/** Check whether a `user/message` source represents an internal `avenlo-voice` delegation envelope. */
export function isVoiceDelegationSource(source: unknown): boolean {
  return isPlainRecord(source)
    && source.kind === 'avenlo-voice'
    && !('principal' in source && source.principal !== undefined)
    && Object.keys(source).every(key => key === 'kind')
}

function isPetDelegationSource(source: unknown): boolean {
  return isPlainRecord(source)
    && source.kind === 'avenlo-pet'
    && !('principal' in source && source.principal !== undefined)
    && isNonEmptyOptionalString(source, 'sessionId')
    && isNonEmptyOptionalString(source, 'requestId')
    && isAllowedKeySet(source, PET_DELEGATION_SOURCE_KEYS)
}

/** Verify that a `user/message` event source came from an authenticated owner channel. */
export function isPracticeOwnerSource(source: unknown): boolean {
  if (!isPlainRecord(source) || source.kind !== 'user' || ('principal' in source && source.principal !== undefined)) return false
  if (source.form === 'voice-final') {
    return typeof source.callToken === 'string' && source.callToken.length > 0
      && typeof source.transcriptId === 'string' && source.transcriptId.length > 0
      && isAllowedKeySet(source, VOICE_FINAL_SOURCE_KEYS)
  }
  return !('form' in source && source.form !== undefined)
    && typeof source.rpcId === 'string' && source.rpcId.length > 0
    && isAllowedKeySet(source, HOST_TEXT_SOURCE_KEYS)
}

function joinTextContentBlocks(content: ReadonlyArray<{ readonly type: string; readonly text?: unknown }>): string {
  const parts: string[] = []
  for (const block of content) {
    if (block.type === 'text' && typeof block.text === 'string') parts.push(block.text)
  }
  return parts.join('\n').trim()
}

function safeGetPresence(ctx: OptionalVoicePresenceContext | undefined, key: 'avenloVoicePresence' | 'avenloPetPresence') {
  if (typeof ctx?.get !== 'function') return undefined
  try {
    const raw: unknown = ctx.get(key)
    return isPlainRecord(raw) ? raw : undefined
  } catch {
    return undefined
  }
}

function lookupVerifiedPetHandoffText(
  ctx: OptionalVoicePresenceContext | undefined, sessionId: string, event: Extract<SessionEvent, { type: 'user/message' }>,
): string | undefined {
  if (sessionId.length === 0) return undefined
  const messageId = typeof event.data.id === 'string' && event.data.id.length > 0 ? String(event.data.id) : undefined
  const source: unknown = event.data.source
  if (messageId === undefined || !isPlainRecord(source)) return undefined
  if ('sessionId' in source && typeof source.sessionId === 'string' && source.sessionId !== sessionId) return undefined
  const requestId = 'requestId' in source && typeof source.requestId === 'string' ? source.requestId : undefined
  const presence = safeGetPresence(ctx, 'avenloPetPresence')
  if (presence === undefined || typeof presence.isVerifiedPetMessage !== 'function') return undefined
  try {
    if (presence.isVerifiedPetMessage.call(presence, sessionId, messageId, requestId) !== true) return undefined
    if (typeof presence.verifiedPetTextForMessage === 'function') {
      const raw: unknown = presence.verifiedPetTextForMessage.call(presence, sessionId, messageId)
      return typeof raw === 'string' && raw.trim().length > 0 ? raw.trim() : undefined
    }
  } catch {
    return undefined
  }
  const text = joinTextContentBlocks(event.data.content)
  return text.length > 0 ? text : undefined
}

function lookupVerifiedVoiceAsrText(
  ctx: OptionalVoicePresenceContext | undefined, sessionId: string, messageId: string,
): string | undefined {
  if (sessionId.length === 0 || messageId.length === 0) return undefined
  const presence = safeGetPresence(ctx, 'avenloVoicePresence')
  const verify = presence?.verifiedAsrTextForMessage
  if (typeof verify !== 'function') return undefined
  try {
    const raw: unknown = verify.call(presence, sessionId, messageId)
    return typeof raw === 'string' && raw.trim().length > 0 ? raw.trim() : undefined
  } catch {
    return undefined
  }
}

const WHOLE_MESSAGE_VETO_PATTERNS: readonly RegExp[] = [
  /(?:不是|并不是|并非|没有|没)(?:说)?(?:让你|要你|叫你|请你)?(?:直接)?(?:帮我|替我|给我|代我)?(?:把[^，。！？\n]{0,48})?(?:写完?|补完|补全|完成|实现|代写|动手|修改|改写|碰|动|改)/u,
  /(?:如果|假如|假设|要是|倘若|万一)(?:我|我们|有人|别人)?(?:直接|真的|真)?(?:让你|要你|叫你)/u,
  /(?:只给|只要|仅需|只需要|给我一?[个点]?|先给)(?:个|一点|些)?(?:提示|思路|方向|例子|样例|建议)|仅提供提示/u,
  /(?:我自己|由我|留给我|还是我)(?:自己)?(?:来)?(?:写|实现|完成|做|试试)/u,
  new RegExp(
    '\\b(?:not\\s+(?:asking|telling|wanting)\\s+you\\s+to|didn[\'’]?t\\s+ask\\s+you\\s+to)'
      + '\\s+(?:write|implement|finish|complete|code|edit|solve|touch|modify)\\b',
    'iu',
  ),
  /\b(?:what\s+if|suppose|hypothetically|if\s+i\s+(?:asked|told|let|had)\s+you\s+to)\b/iu,
  /\b(?:only|just)\s+(?:give\s+(?:me\s+)?)?(?:a\s+)?hints?\b|\blet\s+me\s+(?:write|try|implement)\b/iu,
]

const PATH_SCOPED_NEGATION_PATTERNS: readonly RegExp[] = [
  /(?:不要|别|不用|不必|先别|先不要|千万别|勿)(?:直接)?(?:帮我|替我|给我|代我)?(?:把[^，。！？\n]{0,48})?(?:写完?|补完|补全|完成|实现|代写|动手|修改|改写|碰|动|改)/u,
  /\b(?:don['’]?t|do\s+not|never)\s+(?:write|implement|finish|complete|code|edit|solve|touch|modify)\b/iu,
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
  /\b(?:please\s+)?(?:just\s+|directly\s+)?(?:write|finish|complete|implement|take\s+over)\s+`?[a-z0-9_./-]+`?\s+(?:for\s+me|directly)\b/iu,
]

const QUESTION_SUFFIX_PATTERN = /(?:吗|是不是|能不能只|为什么|怎么写|如何理解|会怎样|会如何|怎么办)\s*[?？]?$/u
const QUESTION_PREFIX_PATTERN = /^\s*(?:why|how\s+(?:does|to|would)|can\s+you\s+explain|为什么|为啥|怎么(?!样)|如何理解)/iu
const PATH_HINT_PATTERN = new RegExp(
  '(?:^|[^A-Za-z0-9_./\\\\-])'
    + '((?:[A-Za-z0-9_.-]+[\\\\/])*[A-Za-z0-9_-]+(?:\\.[A-Za-z0-9_-]+){0,3}\\.[A-Za-z][A-Za-z0-9]{0,7})'
    + '(?=$|[^A-Za-z0-9_./\\\\-])',
  'gu',
)
const BACKTICK_SYMBOL_PATTERN = /`([A-Za-z_][A-Za-z0-9_]{1,63})`/gu
const CAMEL_OR_SNAKE_SYMBOL_PATTERN = /(?:^|[^A-Za-z0-9_.])([A-Za-z_][A-Za-z0-9_]{2,63})(?=$|[^A-Za-z0-9_])/gu

function extractPathHints(text: string): string[] {
  const seen = new Set<string>()
  for (const match of text.matchAll(PATH_HINT_PATTERN)) {
    const clean = match[1]?.trim().replaceAll('\\', '/').replace(/^(?:\.\/)+|^\/+/u, '').toLowerCase()
    if (clean !== undefined && clean.length > 0 && !clean.startsWith('http:') && !clean.startsWith('https:')) seen.add(clean)
  }
  return [...seen]
}

function extractSymbolHints(text: string, pathHints: readonly string[]): string[] {
  const pathNames = new Set(pathHints.flatMap(hint => [hint, hint.split('/').pop() ?? hint]))
  const seen = new Set<string>()
  const record = (candidate: string): void => {
    if (!pathNames.has(candidate.toLowerCase())) seen.add(candidate)
  }
  for (const match of text.matchAll(BACKTICK_SYMBOL_PATTERN)) if (match[1] !== undefined) record(match[1])
  for (const match of text.matchAll(CAMEL_OR_SNAKE_SYMBOL_PATTERN)) {
    const candidate = match[1]
    if (candidate !== undefined && (/[a-z][A-Z]/u.test(candidate) || candidate.includes('_'))) record(candidate)
  }
  return [...seen]
}

function isPathExcluded(candidate: string, negatedPaths: ReadonlySet<string>): boolean {
  for (const negated of negatedPaths) {
    if (candidate === negated || candidate.endsWith(`/${negated}`) || negated.endsWith(`/${candidate}`)) {
      return true
    }
  }
  return false
}

/** Parse an explicit owner delegation imperative authorizing AI completion for the current turn. */
export function parseExplicitHandoffDirective(text: string): ExplicitHandoffDirective | undefined {
  const cleaned = text.replace(/```[\s\S]*?```/gu, '\n').replace(/~~~[\s\S]*?~~~/gu, '\n').replace(/^\s*>.*$/gmu, '').trim()
  if (cleaned.length === 0) return undefined
  if (QUESTION_PREFIX_PATTERN.test(cleaned) || (/[?？]$/u.test(cleaned) && QUESTION_SUFFIX_PATTERN.test(cleaned))) return undefined

  const clauses = cleaned.split(/[\r\n。！？!；;，,]+/u).map(item => item.trim()).filter(Boolean)
  const positiveClauses: string[] = []
  const negatedPaths = new Set<string>()
  for (const clause of clauses) {
    if (WHOLE_MESSAGE_VETO_PATTERNS.some(re => re.test(clause))) return undefined
    if (PATH_SCOPED_NEGATION_PATTERNS.some(re => re.test(clause))) {
      const clausePaths = extractPathHints(clause)
      if (clausePaths.length === 0) return undefined
      for (const p of clausePaths) negatedPaths.add(p)
      continue
    }
    if ((/[?？]$/u.test(clause) && QUESTION_SUFFIX_PATTERN.test(clause)) || QUESTION_PREFIX_PATTERN.test(clause)) continue
    if (POSITIVE_HANDOFF_PATTERNS.some(re => re.test(clause))) positiveClauses.push(clause)
  }
  if (positiveClauses.length === 0) return undefined

  const pathHints = [...new Set(positiveClauses.flatMap(extractPathHints))].filter(path => !isPathExcluded(path, negatedPaths))
  if (negatedPaths.size > 0 && pathHints.length === 0) return undefined
  return {
    text: text.trim(),
    pathHints,
    symbolHints: [...new Set(positiveClauses.flatMap(clause => extractSymbolHints(clause, pathHints)))],
  }
}

/** Resolve a deferred `avenlo-voice` delegation message against `avenloVoicePresence`. */
export function resolveVerifiedVoiceDelegationHandoff(
  sessionId: string, seq: SessionSeq, messageId: string, ctx: OptionalVoicePresenceContext | undefined,
): CurrentTurnOwnerHandoff | undefined {
  const verifiedAsrText = lookupVerifiedVoiceAsrText(ctx, sessionId, messageId)
  if (verifiedAsrText === undefined) return undefined
  const parsed = parseExplicitHandoffDirective(verifiedAsrText)
  return parsed === undefined ? undefined : { seq: Number(seq), ...parsed }
}

function classifyUserMessageHandoff(
  sessionId: string | undefined, event: Extract<SessionEvent, { type: 'user/message' }>, ctx: OptionalVoicePresenceContext | undefined,
): { readonly status: 'parsed'; readonly handoff: CurrentTurnOwnerHandoff | undefined } | { readonly status: 'defer-voice' } | { readonly status: 'ignore' } {
  const fromText = (text: string | undefined) => {
    const parsed = text === undefined ? undefined : parseExplicitHandoffDirective(text)
    return { status: 'parsed' as const, handoff: parsed === undefined ? undefined : { seq: Number(event.seq), ...parsed } }
  }
  if (isPracticeOwnerSource(event.data.source)) return fromText(joinTextContentBlocks(event.data.content))
  if (isVoiceDelegationSource(event.data.source)) {
    if (sessionId === undefined) return { status: 'ignore' }
    const asr = lookupVerifiedVoiceAsrText(ctx, sessionId, String(event.data.id))
    return asr === undefined ? { status: 'defer-voice' } : fromText(asr)
  }
  if (isPetDelegationSource(event.data.source)) {
    return sessionId === undefined ? { status: 'parsed', handoff: undefined } : fromText(lookupVerifiedPetHandoffText(ctx, sessionId, event))
  }
  return { status: 'ignore' }
}

/** Evaluate a single delivered `SessionEvent` on an owning root Session for turn-scoped handoff updates. */
export function evaluateOwnerTurnHandoffEvent(
  session: Session, event: SessionEvent, ctx?: OptionalVoicePresenceContext,
): { readonly handled: true; readonly handoff: CurrentTurnOwnerHandoff | undefined } | { readonly handled: false } {
  if (event.type === 'turn/end') return { handled: true, handoff: undefined }
  if (event.type !== 'user/message' || !session.isOwnSeq(event.seq)) return { handled: false }
  const outcome = classifyUserMessageHandoff(String(session.id), event, ctx)
  return outcome.status === 'parsed' ? { handled: true, handoff: outcome.handoff } : { handled: false }
}

/** Replay an ordered slice of Session events to compute the active turn handoff. */
export function resolveTurnOwnerHandoffFromEvents(
  events: readonly SessionEvent[], isOwnSeq: (seq: SessionSeq) => boolean,
  options?: { readonly sessionId?: string; readonly ctx?: OptionalVoicePresenceContext },
): CurrentTurnOwnerHandoff | undefined {
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const event = events[i]
    if (event === undefined) continue
    if (event.type === 'turn/end') return undefined
    if (event.type !== 'user/message' || !isOwnSeq(event.seq)) continue
    const outcome = classifyUserMessageHandoff(options?.sessionId, event, options?.ctx)
    if (outcome.status === 'parsed') return outcome.handoff
  }
  return undefined
}
