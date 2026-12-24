import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-agent'
import type { Message } from '@deepseek-ai/dsh-llm'
import { parseRealtimeDelegation } from './handoff.js'
import { asPlainRecord } from './host-utils.js'
import { hasToolCalls, textFromBlocks } from './text.js'

interface CompanionStyleLike {
  length?: string
  sass?: number
  playfulness?: number
  cute?: number
  action?: number
  swearLevel?: string
  filler?: boolean
  selfMock?: boolean
  custom?: string
  userAddresses?: unknown
}

interface CompanionSnapshotLike {
  persona?: { name?: string; description?: string; style?: CompanionStyleLike }
  growthEnabled?: boolean
  growth?: { text?: string; enabled?: boolean; pinned?: boolean }[]
  mood?: { label?: string; current?: Record<string, number> }
  vitals?: { label?: string; hints?: string[] }
  posture?: { label?: string; constraints?: string[] }
}

interface CompanionApi {
  snapshot?(): unknown
  snapshotFor?(sessionId: string): unknown
  getSnapshot?(): unknown
  silent?(): boolean
  proactivity?(): number
  ambientNow?(sessionId?: string, now?: number): unknown
  relationshipSummary?(now?: number): unknown
  recentPetMoment?(now?: number): unknown
  teachingStyle?(): unknown
  learningSignalFor?(sessionId: string, now?: number): unknown
  learningTrailFor?(sessionId: string, now?: number): unknown
}

const TEACHING_STYLE_HINTS: Readonly<Record<string, string>> = {
  'analogy-first': 'analogy-first (lead with intuitive analogies before details)',
  'hands-on-lab': 'hands-on-lab (encourage interactive exploration and concrete examples)',
  'concise-direct': 'concise-direct (lead with key conclusions and core invariants)',
}

interface SanitizedLearningSignal {
  readonly kind: 'explored' | 'aha' | 'confused'
  readonly topic: string
  readonly title: string
  readonly detail: string
}

function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

/** User-authored persona text must not break the <companion> section. */
function clean(value: unknown, max: number): string {
  return text(value).replaceAll(/<\/?companion>/giu, '').replaceAll(/\s+/gu, ' ').trim().slice(0, max)
}

const USER_ADDRESS_SCENE_LABELS: Readonly<Record<string, string>> = {
  casual: '轻松闲聊',
  focus: '专注做事',
  late_night: '深夜',
  hype: '开心庆祝',
}

const VOICE_CREDENTIAL_LIKE_RE = new RegExp([
  String.raw`\b(?:gh[pousr]_[a-z0-9_]{20,}|github_pat_[a-z0-9_]{20,}|glpat-[a-z0-9_-]{16,}`,
  String.raw`xox[baprs]-[a-z0-9-]{10,}|AIza[0-9a-z_-]{20,}|(?:sk|AKIA)[-_]?[a-z0-9_-]{12,})\b`,
  String.raw`(?:api[ _-]?key|密钥|密码|口令|password|passphrase|token)\s*(?:是|为|[:=：])\s*\S+`,
].join('|'), 'iu')

function formatUserAddresses(raw: unknown): string {
  if (!Array.isArray(raw) || raw.length === 0) return ''
  const seen = new Set<string>()
  const formatted: string[] = []
  for (const entry of raw as readonly unknown[]) {
    const rec = asPlainRecord(entry)
    if (rec === undefined) continue
    const safeName = clean(rec.name, 24)
    if (safeName.length === 0 || VOICE_CREDENTIAL_LIKE_RE.test(safeName)) continue
    const dedupKey = safeName.toLowerCase()
    if (seen.has(dedupKey)) continue
    seen.add(dedupKey)
    const rawScene = typeof rec.scene === 'string' ? rec.scene.trim() : ''
    const sceneLabel = Object.hasOwn(USER_ADDRESS_SCENE_LABELS, rawScene)
      ? USER_ADDRESS_SCENE_LABELS[rawScene]
      : undefined
    formatted.push(sceneLabel === undefined ? `「${safeName}」` : `「${safeName}」（${sceneLabel}）`)
    if (formatted.length >= 8) break
  }
  return formatted.join('、')
}

function styleLine(style: CompanionStyleLike | undefined): string {
  if (style === undefined) return ''
  const parts: string[] = []
  const length = clean(style.length, 24)
  if (length.length > 0) parts.push(`length=${length}`)
  if (typeof style.sass === 'number' && Number.isFinite(style.sass)) parts.push(`sass=${style.sass}`)
  if (typeof style.playfulness === 'number' && Number.isFinite(style.playfulness)) {
    parts.push(`playfulness=${style.playfulness}`)
  }
  if (typeof style.cute === 'number' && Number.isFinite(style.cute)) parts.push(`cute=${style.cute}`)
  if (typeof style.action === 'number' && Number.isFinite(style.action)) parts.push(`action=${style.action}`)
  const swearLevel = clean(style.swearLevel, 24)
  if (swearLevel.length > 0 && swearLevel !== 'off') parts.push(`swearLevel=${swearLevel}`)
  if (style.filler === true) parts.push('filler=on')
  if (style.selfMock === true) parts.push('self-mock=on')
  const custom = clean(style.custom, 200)
  if (custom.length > 0) parts.push(`custom=${custom}`)
  const userAddresses = formatUserAddresses(style.userAddresses)
  if (userAddresses.length > 0) parts.push(`userAddresses=${userAddresses}`)
  return parts.join('; ')
}

function logCompanionFallback(ctx: Context | undefined, scope: string, error: unknown): void {
  ctx?.logger.debug('[avenlo-voice] %s: %s', scope, error)
}

function tryCompanionRead<T>(ctx: Context | undefined, scope: string, fallback: T, fn: () => T): T {
  try {
    return fn()
  } catch (error) {
    logCompanionFallback(ctx, scope, error)
    return fallback
  }
}

function renderRelationshipLine(api: CompanionApi | undefined, ctx?: Context): string {
  return tryCompanionRead(ctx, 'relationshipSummary read skipped', '', () => {
    const rel = asPlainRecord(typeof api?.relationshipSummary === 'function' ? api.relationshipSummary() : undefined)
    const stageLabel = clean(rel?.stageLabel, 40)
    if (stageLabel.length === 0) return ''
    const toneHint = clean(rel?.toneHint, 120)
    return `Relationship: ${stageLabel}${toneHint.length > 0 ? ` (${toneHint})` : ''}`
  })
}

function renderRecentPetMomentLine(api: CompanionApi | undefined, ctx?: Context): string {
  return tryCompanionRead(ctx, 'recentPetMoment read skipped', '', () => {
    const moment = asPlainRecord(typeof api?.recentPetMoment === 'function' ? api.recentPetMoment() : undefined)
    const summary = clean(moment?.summary, 140)
    if (summary.length === 0) return ''
    const kind = clean(moment?.kind, 24)
    return `Recent pet moment (simulated, expression only): ${kind.length > 0 ? `[${kind}] ` : ''}${summary}`
  })
}

function renderTeachingStyleLine(api: CompanionApi | undefined, ctx?: Context): string {
  return tryCompanionRead(ctx, 'teachingStyle read skipped', '', () => {
    const style = clean(typeof api?.teachingStyle === 'function' ? api.teachingStyle() : undefined, 40)
    if (style.length === 0 || style === 'balanced') return ''
    return `Teaching style: ${TEACHING_STYLE_HINTS[style] ?? style}`
  })
}

function parseLearningSignal(value: unknown): SanitizedLearningSignal | undefined {
  const rec = asPlainRecord(value)
  if (rec === undefined) return undefined
  const kind = rec.kind
  if (kind !== 'explored' && kind !== 'aha' && kind !== 'confused') return undefined
  const topic = clean(rec.topic, 40)
  if (topic.length === 0) return undefined
  return { kind, topic, title: clean(rec.title, 48), detail: clean(rec.detail, 100) }
}

function readLearningTrail(api: CompanionApi | undefined, sessionId: string, ctx?: Context): SanitizedLearningSignal[] {
  if (sessionId.trim().length === 0) return []
  const trail = tryCompanionRead(ctx, 'learningTrailFor read skipped', [] as SanitizedLearningSignal[], () => {
    const raw = typeof api?.learningTrailFor === 'function' ? api.learningTrailFor(sessionId) : undefined
    if (!Array.isArray(raw)) return []
    return (raw as readonly unknown[]).map(parseLearningSignal).filter((x): x is SanitizedLearningSignal => x !== undefined).slice(-5)
  })
  if (trail.length > 0) return trail
  return tryCompanionRead(ctx, 'learningSignalFor read skipped', [], () => {
    const single = typeof api?.learningSignalFor === 'function' ? parseLearningSignal(api.learningSignalFor(sessionId)) : undefined
    return single === undefined ? [] : [single]
  })
}

function learningHint(latest: SanitizedLearningSignal, trail: readonly SanitizedLearningSignal[]): string {
  if (latest.kind === 'confused') {
    const confusedCount = trail.filter(item => item.kind === 'confused').length
    return confusedCount >= 2
      ? 'switch angle with a tiny intuitive example; no quizzes'
      : 'gently unpack this sticking point without restarting or quizzing'
  }
  if (latest.kind === 'aha') {
    return 'celebrate briefly and distill one core intuition; no quizzes'
  }
  return 'continue naturally from this interactive state'
}

function renderLearningLine(api: CompanionApi | undefined, sessionId: string, ctx?: Context): string {
  const trail = readLearningTrail(api, sessionId, ctx)
  const latest = trail.at(-1)
  if (latest === undefined) return ''
  const label = latest.title.length > 0 && !latest.topic.includes(latest.title)
    ? `${latest.title} (${latest.topic})`
    : latest.topic
  const detailPart = latest.detail.length > 0 ? ` — ${latest.detail}` : ''
  const trailPart = trail.length > 1
    ? ` [trail: ${trail.slice(-3).map(item => item.kind).join('->')}]`
    : ''
  const prefix = `Learning (${latest.kind}): `
  const suffix = `; ${learningHint(latest, trail)}`
  const maxLineLength = 240
  const bodyBudget = Math.max(0, maxLineLength - prefix.length - suffix.length)
  const fullBody = `${label}${detailPart}${trailPart}`
  if (fullBody.length <= bodyBudget) {
    return `${prefix}${fullBody}${suffix}`
  }
  const clippedLabel = label.slice(0, bodyBudget)
  const remaining = bodyBudget - clippedLabel.length
  const keptTrail = trailPart.length > 0 && remaining >= trailPart.length ? trailPart : ''
  const detailBudget = remaining - keptTrail.length
  const detailPrefix = ' — '
  const clippedDetail = latest.detail.length > 0 && detailBudget > detailPrefix.length
    ? `${detailPrefix}${latest.detail.slice(0, detailBudget - detailPrefix.length)}`
    : ''
  return `${prefix}${clippedLabel}${clippedDetail}${keptTrail}${suffix}`
}

function hasCompanionPostureFlag(ctx: Context | undefined, sessionId: string | undefined, includeZeroProactivity: boolean): boolean {
  if (ctx === undefined || typeof ctx.get !== 'function') return false
  const direct = tryCompanionRead<boolean | undefined>(
    ctx,
    includeZeroProactivity ? 'isCompanionSilent read skipped' : 'isCompanionMuted read skipped',
    false,
    () => {
      const api = ctx.get('avenloCompanion') as CompanionApi | undefined
      if (typeof api?.silent === 'function' && api.silent()) return true
      if (includeZeroProactivity && typeof api?.proactivity === 'function' && api.proactivity() === 0) return true
      return undefined
    },
  )
  if (direct !== undefined) return direct
  const raw = tryCompanionRead<unknown>(ctx, 'companionSnapshot read skipped', undefined, () => {
    const api = ctx.get('avenloCompanion') as CompanionApi | undefined
    return (sessionId !== undefined ? api?.snapshotFor?.(sessionId) : undefined)
      ?? api?.snapshot?.()
      ?? api?.getSnapshot?.()
      ?? api
  })
  const rec = asPlainRecord(raw)
  if (rec === undefined) return false
  const persona = asPlainRecord(rec.persona)
  const nodes = [rec, persona, asPlainRecord(persona?.style), asPlainRecord(rec.posture), asPlainRecord(rec.settings)]
  return nodes.some(
    node => node !== undefined && (node.silent === true || node.muted === true || (includeZeroProactivity && node.proactivity === 0)),
  )
}

/**
 * Check whether the companion service or session posture currently requests proactive silence.
 * Zero proactivity suppresses proactive reminders and greetings, but is not a call-wide mute.
 * @param ctx - host context exposing the optional `avenloCompanion` service.
 * @param sessionId - optional session identifier for session-specific posture.
 * @returns true when explicit silence or zero proactivity is active.
 */
export function isCompanionSilent(ctx: Context | undefined, sessionId?: string): boolean {
  return hasCompanionPostureFlag(ctx, sessionId, true)
}

/**
 * Check whether the companion service or session posture requests an explicit mute.
 * Unlike {@link isCompanionSilent}, zero proactivity does not mute a user-initiated call.
 * @param ctx - host context exposing the optional `avenloCompanion` service.
 * @param sessionId - optional session identifier for session-specific posture.
 * @returns true only when explicit silence or mute is active.
 */
export function isCompanionMuted(ctx: Context | undefined, sessionId?: string): boolean {
  return hasCompanionPostureFlag(ctx, sessionId, false)
}

/**
 * Compact read-only projection of the companion's persona/mood/vitals for the
 * voice model. The voice never owns or writes this state.
 * @param ctx - host context exposing the `avenloCompanion` service.
 * @param sessionId - the session whose posture should be included.
 * @returns a bounded prompt section, or an empty string when unavailable.
 */
export function renderCompanionContext(ctx: Context, sessionId: string): string {
  let raw: unknown
  let api: CompanionApi | undefined
  try {
    api = typeof ctx.get === 'function' ? ctx.get('avenloCompanion') as CompanionApi | undefined : undefined
    raw = api?.snapshotFor?.(sessionId) ?? api?.snapshot?.()
  } catch (error) {
    logCompanionFallback(ctx, 'renderCompanionContext snapshot skipped', error)
    return ''
  }
  if (asPlainRecord(raw) === undefined) return ''
  const snapshot = raw as CompanionSnapshotLike
  const lines: string[] = []
  const name = clean(snapshot.persona?.name, 80)
  if (name.length > 0) lines.push(`Name: ${name}`)
  const description = clean(snapshot.persona?.description, 400)
  if (description.length > 0) lines.push(`Persona: ${description}`)
  const style = styleLine(snapshot.persona?.style)
  if (style.length > 0) lines.push(`Tone: ${style}`)
  const growth = (snapshot.growth ?? [])
    .filter(trait => trait.enabled !== false && text(trait.text).length > 0)
    .sort((left, right) => Number(right.pinned === true) - Number(left.pinned === true))
    .slice(0, 6)
    .map(trait => clean(trait.text, 120))
  if (snapshot.growthEnabled !== false && growth.length > 0) {
    lines.push(`Growth: ${growth.join('; ').slice(0, 500)}`)
  }
  const moodLabel = clean(snapshot.mood?.label, 120)
  if (moodLabel.length > 0) {
    const values = asPlainRecord(snapshot.mood?.current) ?? {}
    const dims = (['energy', 'warmth', 'calm'] as const)
      .flatMap((key) => {
        const value = values[key]
        return typeof value === 'number' && Number.isFinite(value) ? [`${key}=${value.toFixed(2)}`] : []
      })
    lines.push(`Mood (simulated, expression only): ${moodLabel}${dims.length > 0 ? ` (${dims.join(', ')})` : ''}`)
  }
  const vitalsLabel = clean(snapshot.vitals?.label, 120)
  if (vitalsLabel.length > 0) {
    const hints = (snapshot.vitals?.hints ?? []).map(hint => clean(hint, 120)).filter(Boolean).slice(0, 3)
    lines.push(`Body (simulated, never limits replies): ${vitalsLabel}${hints.length > 0 ? ` — ${hints.join('; ')}` : ''}`)
  }
  const posture = clean(snapshot.posture?.label, 120)
  if (posture.length > 0) lines.push(`Current posture: ${posture}`)
  const relationship = renderRelationshipLine(api, ctx)
  if (relationship.length > 0) lines.push(relationship)
  const recentPetMoment = renderRecentPetMomentLine(api, ctx)
  if (recentPetMoment.length > 0) lines.push(recentPetMoment)
  const teachingStyle = renderTeachingStyleLine(api, ctx)
  if (teachingStyle.length > 0) lines.push(teachingStyle)
  const learning = renderLearningLine(api, sessionId, ctx)
  if (learning.length > 0) lines.push(learning)
  tryCompanionRead(ctx, 'ambientNow projection skipped', undefined, () => {
    const ambient = asPlainRecord(typeof api?.ambientNow === 'function' ? api.ambientNow(sessionId) : undefined)
    if (ambient !== undefined && text(ambient.activity).length > 0) {
      const activity = clean(ambient.activity, 60)
      const location = clean(ambient.location, 30)
      const start = clean(ambient.start, 10)
      const end = clean(ambient.end, 10)
      const resting = ambient.resting === 'nap' || ambient.resting === 'sleep' ? `, ${ambient.resting}` : ''
      const promises = Array.isArray(ambient.duePromises)
        ? (ambient.duePromises as readonly unknown[])
          .map(asPlainRecord)
          .filter((item): item is Record<string, unknown> => item !== undefined)
          .map(item => clean(item.text, 40))
          .filter(Boolean)
          .slice(0, 2)
        : []
      const nowLine = `Now (simulated): ${activity}${location ? ` @ ${location}` : ''}${start && end ? ` (${start}-${end}${resting})` : ''}${promises.length > 0 ? `; due: ${promises.join(' / ')}` : ''}`
      lines.push(nowLine.slice(0, 220))
    }
  })
  if (lines.length === 0) return ''
  const body = lines.join('\n').slice(0, 1750)
  return `<companion>\n${body}\nStay in this character. Let the mood colour wording and pace, but NEVER refuse, delay, or shorten a reply because of mood, hunger, thirst, or sleepiness.\n</companion>`
}

/**
 * Lightweight persona-only projection for Skydive desktop control: preserves the companion's
 * name and speaking tone without injecting simulated virtual-cabin routines, vitals, or history.
 * @param ctx - host context exposing the optional `avenloCompanion` service.
 * @param sessionId - active session identifier.
 * @returns compact `<companion>` persona snippet, or empty string when unavailable.
 */
export function renderSkydiveCompanionPersona(ctx: Context, sessionId: string): string {
  let raw: unknown
  try {
    const api = typeof ctx.get === 'function' ? ctx.get('avenloCompanion') as CompanionApi | undefined : undefined
    raw = api?.snapshotFor?.(sessionId) ?? api?.snapshot?.()
  } catch (error) {
    logCompanionFallback(ctx, 'renderSkydiveCompanionPersona snapshot skipped', error)
    return ''
  }
  if (asPlainRecord(raw) === undefined) return ''
  const snapshot = raw as CompanionSnapshotLike
  const lines: string[] = []
  const name = clean(snapshot.persona?.name, 80)
  if (name.length > 0) lines.push(`Name: ${name}`)
  const description = clean(snapshot.persona?.description, 240)
  if (description.length > 0) lines.push(`Persona: ${description}`)
  const style = styleLine(snapshot.persona?.style)
  if (style.length > 0) lines.push(`Tone: ${style}`)
  if (lines.length === 0) return ''
  return `<companion>\n${lines.join('\n')}\nKeep this natural tone when speaking, without mentioning simulated cabin routines.\n</companion>`
}

interface MemoryContextApi {
  renderForSession?(sessionId: string): string
}

/**
 * Read-only bounded projection of approved long-term memories and recent notes
 * for the bound session. Returns empty string when unavailable or failing.
 * @param ctx - host context exposing the optional `avenloMemoryContext` service.
 * @param sessionId - bound root session identifier.
 * @returns XML-wrapped memory context block or empty string.
 */
export function renderMemoryContext(ctx: Context, sessionId: string): string {
  if (typeof ctx.get !== 'function') return ''
  const raw = tryCompanionRead(ctx, 'renderMemoryContext read skipped', '', () => {
    const api = ctx.get('avenloMemoryContext') as MemoryContextApi | undefined
    return typeof api?.renderForSession === 'function' ? api.renderForSession(sessionId) : ''
  })
  if (raw.length === 0) return ''
  const body = raw.replaceAll(/<\/?memory>/giu, '').trim().slice(0, 1200)
  if (!body) return ''
  return [
    '<memory>',
    'Approved long-term memories for this session (read-only background; do not invent facts beyond this; Reconsider 5-step gate [Validity/Boundary/Value/Timing/Scope] -> Ignore / Scoped-Implicit / Scoped-Explicit / Ask-First):',
    body,
    '</memory>',
  ].join('\n')
}

function summarizeTurnText(value: string): string {
  return value.replaceAll(/<\/?recent_conversation>/giu, '').replaceAll(/\s+/gu, ' ').trim().slice(0, 160)
}

function isUserFacingVoiceSource(source: unknown): boolean {
  if (source === undefined || source === null || typeof source !== 'object') return true
  const kind: unknown = Reflect.get(source, 'kind')
  if (kind !== 'user' && kind !== 'avenlo-voice' && kind !== 'avenlo-pet') return false
  return Reflect.get(source, 'principal') === undefined
}

function extractTurnLine(message: Message): string | undefined {
  if (message.role === 'user') {
    if (!isUserFacingVoiceSource(message.source)) return undefined
    const raw = textFromBlocks(message.content)
    if (!raw) return undefined
    const envelopeIdx = raw.indexOf('<realtime_delegation>')
    const delegated = envelopeIdx >= 0 ? parseRealtimeDelegation(raw.slice(envelopeIdx)) : undefined
    const textValue = summarizeTurnText(delegated?.input ?? raw)
    return textValue ? `User: ${textValue}` : undefined
  }
  if (message.role === 'assistant') {
    if (hasToolCalls(message.content)) return undefined
    const textValue = summarizeTurnText(textFromBlocks(message.content))
    return textValue ? `Assistant: ${textValue}` : undefined
  }
  return undefined
}

/**
 * Read-only bounded projection of the last few text turns in the bound DSH
 * Session so voice startup inherits immediate chat context.
 * @param ctx - host context exposing the `agents` service.
 * @param sessionId - bound root session identifier.
 * @returns XML-wrapped recent conversation block or empty string.
 */
export function renderRecentConversationContext(ctx: Context, sessionId: string): string {
  if (typeof ctx.get !== 'function') return ''
  const messages = tryCompanionRead(ctx, 'renderRecentConversationContext read skipped', [] as readonly Message[], () => {
    const agent = ctx.get('agents')?.roots().find(candidate => candidate.session.id === sessionId)
    return agent === undefined ? [] : agent.session.deriveMessages()
  })
  if (messages.length === 0) return ''
  const selected: string[] = []
  let total = 0
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]
    const line = extractTurnLine(message)
    if (line === undefined) continue
    const sep = selected.length > 0 ? 1 : 0
    const nextTotal = total + sep + line.length
    if (nextTotal > 900) {
      if (selected.length === 0) {
        selected.push(line.slice(0, 900))
      }
      break
    }
    selected.push(line)
    total = nextTotal
    if (selected.length >= 6) break
  }
  if (selected.length === 0) return ''
  selected.reverse()
  return `<recent_conversation>\nRecent turns in this bound chat session:\n${selected.join('\n')}\n</recent_conversation>`
}
