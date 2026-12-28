/**
 * Companion persona, teaching-style, ambient state, learning signal, and memory cue
 * readers extracted from `ephemeral-chat.ts` to keep host modules cohesive and acyclic.
 */
import type { Context } from '@deepseek-ai/cordis'
import { formatTeachingStyleHint } from './ephemeral-chat-prompts.ts'
import {
  readCompanionService,
  readDebugLogger,
  readMemoryContextService,
  readMemoryCueRecorder,
  readMemoryDigestService,
} from './service-contracts.ts'
import { isRecord, pickDefined, stripAsciiControls } from './shared.ts'

/** Session memory privacy lens exposed by `avenloMemoryContext.getSessionLens(sessionId)`. */
export type PetSessionMemoryLens = 'full' | 'workspace' | 'incognito'

/** Return `true` when cross-session personal relationship/growth/promise history must stay isolated. */
export function isPersonalHistoryIsolatedLens(lens: PetSessionMemoryLens): boolean {
  return lens === 'incognito' || lens === 'workspace'
}

function resolveEffectivePetLens(
  ctx: Context,
  sessionId: string | undefined,
  explicitLens: PetSessionMemoryLens | undefined,
): PetSessionMemoryLens {
  if (explicitLens !== undefined) {
    const raw: unknown = explicitLens
    return raw === 'full' || raw === 'workspace' || raw === 'incognito' ? raw : 'incognito'
  }
  return readPetSessionMemoryLens(ctx, sessionId)
}

/**
 * Safely read an optional named service from a Cordis context without throwing when absent.
 * @param ctx - Host Cordis context.
 * @param name - Registered service name to look up.
 * @returns Service instance if mounted, else `undefined`.
 */
export function readOptionalService(ctx: Context, name: string): unknown {
  return ctx.get(name)
}

function errorKindLabel(error: unknown): string {
  return error instanceof Error ? `${error.name}: ${error.message}` : String(error)
}

/**
 * Emit optional diagnostic telemetry through Cordis `ctx.logger.debug` when present,
 * falling back to stderr `console.warn` only for unexpected non-abort faults when `ctx` is absent.
 */
export function debugPetOptionalError(ctx: Context | undefined, scope: string, error: unknown): void {
  if (error instanceof DOMException && error.name === 'AbortError') return
  const logger = readDebugLogger(ctx)
  if (logger !== undefined) {
    logger.debug('pet: optional %s fallback (%s)', scope, errorKindLabel(error))
    return
  }
  console.warn(`pet: optional ${scope} fallback (${errorKindLabel(error)})`)
}

/**
 * Narrow an unknown value to a non-null plain object record.
 * @param value - Unknown value to inspect.
 * @returns Value cast as `Record<string, unknown>`, or `undefined` if primitive or null.
 */
export function asRecord(value: unknown): Record<string, unknown> | undefined {
  return isRecord(value) ? value : undefined
}

/**
 * Strip ASCII controls, trim whitespace, and truncate a string by Unicode code points.
 * @param value - Unknown candidate string.
 * @param maxChars - Maximum number of Unicode code points to keep before appending `…`.
 * @returns Bounded non-empty string, or `undefined` when blank or non-string.
 */
export function trimBounded(value: unknown, maxChars: number): string | undefined {
  if (typeof value !== 'string') return undefined
  const clean = stripAsciiControls(value).trim()
  if (!clean) return undefined
  const points = Array.from(clean)
  return points.length > maxChars ? `${points.slice(0, maxChars).join('')}…` : clean
}

/**
 * Read the active session privacy lens from optional `avenloMemoryContext.getSessionLens(sessionId)`.
 * Defaults to `'full'` when the service/method is absent or `sessionId` is blank, and fails closed
 * to `'incognito'` whenever a mounted `getSessionLens` returns an unexpected value or throws.
 */
export function readPetSessionMemoryLens(
  ctx: Context | undefined,
  sessionId: string | null | undefined,
): PetSessionMemoryLens {
  if (ctx === undefined || typeof sessionId !== 'string') return 'full'
  const cleanSession = sessionId.trim()
  if (cleanSession.length === 0) return 'full'
  let service: ReturnType<typeof readMemoryContextService>
  try {
    service = readMemoryContextService(ctx)
  } catch (error: unknown) {
    debugPetOptionalError(ctx, 'memory-context-lookup', error)
    return 'full'
  }
  if (service === undefined) return 'full'
  try {
    if (typeof service.getSessionLens !== 'function') return 'full'
    const outcome = service.getSessionLens(cleanSession)
    return outcome === 'incognito' || outcome === 'workspace' || outcome === 'full' ? outcome : 'incognito'
  } catch (error: unknown) {
    debugPetOptionalError(ctx, 'memory-session-lens', error)
    return 'incognito'
  }
}

/** Return `true` when `sessionId` resolves to an `'incognito'` privacy lens (including fail-closed throws). */
export function isIncognitoPetSession(
  ctx: Context | undefined,
  sessionId: string | null | undefined,
): boolean {
  return readPetSessionMemoryLens(ctx, sessionId) === 'incognito'
}

/**
 * 安全只读获取当前搭子教学风格短提示（兼容旧 mock/测试环境未提供 `teachingStyle()` 的情况）。
 * @param ctx - Host 上下文。
 * @returns 格式化后的教学风格提示，不可用或为默认均衡风格时返回 `undefined`。
 */
export function readCompanionTeachingStyle(ctx: Context): string | undefined {
  const service = readCompanionService(ctx)
  if (typeof service?.teachingStyle !== 'function') return undefined
  try {
    return formatTeachingStyleHint(service.teachingStyle())
  } catch {
    return undefined
  }
}

/**
 * 读取搭子人设的静态身份部分（可 KV-Cache）与易变运行时状态部分（放入 user 上下文）。
 * 按 `lens` 在源头执行隐私门控：`incognito` 剥离全部私人人设与关系状态，`workspace` 剥离成长习惯与私密关系阶段。
 */
export function readCompanionPersonaParts(
  ctx: Context,
  sessionId?: string,
  nowMs = Date.now(),
  lens?: PetSessionMemoryLens,
): { readonly staticContext?: string; readonly volatileContext?: string; readonly hasCustomStyle?: boolean } | undefined {
  const effectiveLens = resolveEffectivePetLens(ctx, sessionId, lens)
  if (effectiveLens === 'incognito') return undefined
  const isPersonalIsolated = isPersonalHistoryIsolatedLens(effectiveLens)
  const service = readCompanionService(ctx)
  if (service === undefined) return undefined
  try {
    let raw: unknown
    const cleanSession = sessionId?.trim()
    if (cleanSession !== undefined && cleanSession.length > 0 && typeof service.snapshotFor === 'function') {
      raw = service.snapshotFor(cleanSession)
    } else if (typeof service.snapshot === 'function') {
      raw = service.snapshot()
    } else if (typeof service.getSnapshot === 'function') {
      raw = service.getSnapshot()
    }
    const state = asRecord(raw)
    if (state === undefined) return undefined
    const persona = asRecord(state.persona)
    const staticParts: string[] = []
    const volatileParts: string[] = []
    let hasCustomStyle = false
    const personaName = trimBounded(persona?.name ?? persona?.displayName, 24)
    if (personaName) staticParts.push(`搭子名:${personaName}`)
    const description = trimBounded(persona?.description ?? persona?.summary ?? persona?.bio, 120)
    if (description) staticParts.push(`设定:${description}`)
    const styleObj = asRecord(persona?.style)
    if (styleObj !== undefined) {
      const styleHints: string[] = []
      const legacyTone = trimBounded(styleObj.tone, 48)
      if (legacyTone) styleHints.push(legacyTone)
      const customStyle = trimBounded(styleObj.custom, 48)
      if (customStyle) {
        styleHints.push(customStyle)
        hasCustomStyle = true
      }
      if (typeof styleObj.playfulness === 'number' && Number.isFinite(styleObj.playfulness)) {
        if (styleObj.playfulness >= 70) styleHints.push('很俏皮爱打趣')
        else if (styleObj.playfulness <= 25) styleHints.push('温和沉稳')
      }
      if (typeof styleObj.cute === 'number' && Number.isFinite(styleObj.cute)) {
        if (styleObj.cute >= 2) styleHints.push('带点可爱撒娇感')
        else if (styleObj.cute >= 1) styleHints.push('带点自然可爱感')
      }
      if (styleObj.selfMock === true) styleHints.push('偶尔会自嘲')
      if (typeof styleObj.swearLevel === 'string' && styleObj.swearLevel !== 'off') {
        styleHints.push(`口语毒舌度:${styleObj.swearLevel}`)
      }
      if (styleHints.length > 0) staticParts.push(`风格:${styleHints.join('、')}`)
    }
    if (typeof service.teachingStyle === 'function') {
      try {
        const teachingHint = formatTeachingStyleHint(service.teachingStyle())
        if (teachingHint) staticParts.push(`教学偏好:${teachingHint}`)
      } catch (error: unknown) {
        debugPetOptionalError(ctx, 'companion-teaching-style', error)
      }
    }
    if (!isPersonalIsolated && state.growthEnabled !== false && Array.isArray(state.growth)) {
      const growthLines = state.growth
        .map((entry) => {
          const item = asRecord(entry)
          if (item === undefined || item.enabled === false) return undefined
          return trimBounded(item.text, 64)
        })
        .filter((item): item is string => item !== undefined)
        .slice(0, 4)
      if (growthLines.length > 0) {
        volatileParts.push(`成长习惯:${growthLines.join('；')}`)
      }
    }
    if (!isPersonalIsolated && typeof service.relationshipSummary === 'function') {
      const rel = asRecord(service.relationshipSummary(nowMs))
      const stageLabel = trimBounded(rel?.stageLabel, 24)
      const toneHint = trimBounded(rel?.toneHint, 100)
      if (stageLabel && toneHint) {
        volatileParts.push(`关系阶段:${stageLabel}（${toneHint}）`)
      } else if (stageLabel) {
        volatileParts.push(`关系阶段:${stageLabel}`)
      }
    }
    const postureLabel = trimBounded(asRecord(state.posture)?.label, 24)
    if (postureLabel && postureLabel !== '自然') volatileParts.push(`当前姿态:${postureLabel}`)
    const mood = trimBounded(asRecord(state.mood)?.label, 24)
    if (mood) volatileParts.push(`此刻心情:${mood}`)
    const vitalsLabel = trimBounded(asRecord(state.vitals)?.label, 32)
    if (vitalsLabel) volatileParts.push(`身体状态:${vitalsLabel}`)
    if (typeof service.recentPetMoment === 'function') {
      const moment = asRecord(service.recentPetMoment(nowMs))
      const momentSummary = trimBounded(moment?.summary, 120)
      if (momentSummary) volatileParts.push(`近期桌宠余韵:${momentSummary}`)
    }
    if (staticParts.length === 0 && volatileParts.length === 0) return undefined
    return {
      ...pickDefined({
        staticContext: staticParts.length > 0 ? staticParts.join('；') : undefined,
        volatileContext: volatileParts.length > 0 ? volatileParts.join('；') : undefined,
      }),
      ...(hasCustomStyle ? { hasCustomStyle: true } : {}),
    }
  } catch {
    return undefined
  }
}

/**
 * 读取搭子人设、风格（含可爱度）、启用的成长习惯（最多 4 条）、关系阶段、姿态、心情、生理与近期桌宠互动余韵。
 * @param ctx - Host 上下文。
 * @param sessionId - 可选根会话标识。
 * @param nowMs - 可选判定时间戳（Unix 毫秒）。
 * @returns 格式化后的人设与伴随状态上下文摘要。
 */
export function readCompanionPersonaContext(
  ctx: Context,
  sessionId?: string,
  nowMs = Date.now(),
  lens?: PetSessionMemoryLens,
): string | undefined {
  const parts = readCompanionPersonaParts(ctx, sessionId, nowMs, lens)
  if (parts === undefined) return undefined
  const joined = [parts.staticContext, parts.volatileContext].filter((item): item is string => Boolean(item)).join('；')
  return joined.length > 0 ? joined : undefined
}

/**
 * Read a bounded recent interactive-explanation learning signal (`confused`/`aha`/`explored`) for `sessionId`.
 * @param ctx - Host Cordis context.
 * @param sessionId - Root session identifier.
 * @param nowMs - Evaluation timestamp in Unix milliseconds.
 * @param lens - Optional explicit session privacy lens (defaults to querying `avenloMemoryContext`).
 * @returns Formatted Chinese learning-context hint, or `undefined` when absent.
 */
export function readCompanionLearningSignal(
  ctx: Context,
  sessionId: string | undefined,
  nowMs = Date.now(),
  lens?: PetSessionMemoryLens,
): string | undefined {
  if (sessionId === undefined || sessionId.trim().length === 0) return undefined
  if (resolveEffectivePetLens(ctx, sessionId, lens) === 'incognito') return undefined
  const service = readCompanionService(ctx)
  if (typeof service?.learningSignalFor !== 'function') return undefined
  try {
    const raw = asRecord(service.learningSignalFor(sessionId, nowMs))
    if (raw === undefined) return undefined
    const kind = raw.kind
    const topic = trimBounded(raw.topic, 32)
    if (!topic || (kind !== 'explored' && kind !== 'aha' && kind !== 'confused')) return undefined
    const title = trimBounded(raw.title, 40)
    const detail = trimBounded(raw.detail, 90)
    const label = title && !topic.includes(title) ? `${title}（${topic}）` : topic
    const detailSuffix = detail ? `，当前现场:${detail}` : ''
    if (kind === 'confused') {
      return `用户刚在交互实验台「${label}」点了没看懂${detailSuffix}（顺着这点轻柔拆解，勿重讲全套或出题）`
    }
    if (kind === 'aha') {
      return `用户刚在交互实验台「${label}」点了豁然开朗${detailSuffix}（一起开心并顺手提炼一句核心直觉即可）`
    }
    return `用户刚在交互实验台「${label}」拨弄探索${detailSuffix}`
  } catch {
    return undefined
  }
}

/**
 * Read the companion's current simulated ambient activity, resting state, and upcoming due promises.
 * @param ctx - Host Cordis context.
 * @param sessionId - Optional root session identifier.
 * @returns Bounded ambient state summary, or `undefined` when unavailable.
 */
export function readCompanionAmbient(
  ctx: Context,
  sessionId?: string,
  lens?: PetSessionMemoryLens,
): {
  phase?: string
  activity?: string
  resting?: string
  summary?: string
  duePromises?: string[]
} | undefined {
  const effectiveLens = resolveEffectivePetLens(ctx, sessionId, lens)
  if (effectiveLens === 'incognito') return undefined
  const isPersonalIsolated = isPersonalHistoryIsolatedLens(effectiveLens)
  const service = readCompanionService(ctx)
  if (typeof service?.ambientNow !== 'function') return undefined
  try {
    const cleanSession = sessionId?.trim()
    const raw = asRecord(cleanSession ? service.ambientNow(cleanSession) : service.ambientNow())
    if (raw === undefined) return undefined
    const activity = trimBounded(raw.activity ?? raw.phase, 32)
    const resting = trimBounded(raw.resting, 16)
    const summary = trimBounded(raw.summary, 180)
    const promises = !isPersonalIsolated && Array.isArray(raw.duePromises)
      ? raw.duePromises
        .map(item => trimBounded(typeof item === 'string' ? item : (asRecord(item)?.text ?? asRecord(item)?.title), 48))
        .filter((item): item is string => item !== undefined)
        .slice(0, 2)
      : []
    if (activity === undefined && resting === undefined && summary === undefined && promises.length === 0) return undefined
    return pickDefined({
      activity,
      resting,
      summary,
      duePromises: promises.length === 0 ? undefined : promises,
    })
  } catch (error) {
    ctx.logger.warn('桌宠：读取搭子此刻状态失败', error instanceof Error ? error.name : typeof error)
    return undefined
  }
}

/**
 * Read a concise bounded summary from `avenloMemoryDigest.getPetDigest`.
 * @param ctx - Host Cordis context.
 * @param nowMs - Evaluation timestamp in Unix milliseconds.
 * @param lens - Optional explicit session privacy lens (`incognito` / `workspace` return `undefined`).
 * @param sessionId - Optional root session identifier used to resolve the active lens when `lens` is omitted.
 * @returns Single-line memory digest summary, or `undefined` when unavailable or empty.
 */
export function readMemoryDigestSummary(
  ctx: Context,
  nowMs: number = Date.now(),
  lens?: PetSessionMemoryLens,
  sessionId?: string,
): string | undefined {
  if (resolveEffectivePetLens(ctx, sessionId, lens) !== 'full') return undefined
  const service = readMemoryDigestService(ctx)
  if (service === undefined) return undefined
  try {
    const raw: unknown = service.getPetDigest(nowMs)
    if (!Array.isArray(raw)) return undefined
    const lines = raw
      .map(item => trimBounded(asRecord(item)?.summary ?? asRecord(item)?.text, 80))
      .filter((item): item is string => item !== undefined)
      .slice(0, 3)
    return lines.length > 0 ? lines.join(' / ') : undefined
  } catch {
    return undefined
  }
}

/**
 * Best-effort forward an ephemeral pet chat exchange to an optional memory cue recorder service.
 * @param ctx - Host Cordis context.
 * @param payload - Ephemeral exchange metadata (`petId`, `userText`, optional `replyText`/`sessionId`/`at`).
 * @param lens - Optional explicit session privacy lens (only `'full'` sessions may record memory cues).
 */
export function recordOptionalEphemeralMemoryCue(
  ctx: Context,
  payload: { petId: string; userText: string; replyText?: string; sessionId?: string; at?: number },
  lens?: PetSessionMemoryLens,
): void {
  if (resolveEffectivePetLens(ctx, payload.sessionId, lens) !== 'full') return
  for (const serviceName of ['avenloMemory', 'avenloMemoryConsolidate'] as const) {
    const service = readMemoryCueRecorder(ctx, serviceName)
    if (service === undefined) continue
    let invoked = false
    try {
      let pending: unknown
      if (typeof service.recordEphemeralCue === 'function') { pending = service.recordEphemeralCue(payload); invoked = true }
      else if (typeof service.recordCue === 'function') { pending = service.recordCue(payload); invoked = true }
      else if (typeof service.addCue === 'function') { pending = service.addCue(payload); invoked = true }
      else if (typeof service.noteCue === 'function') { pending = service.noteCue(payload); invoked = true }
      if (!invoked) continue
      void Promise.resolve(pending).catch((error: unknown) => { debugPetOptionalError(ctx, 'memory-cue', error) })
    } catch (error: unknown) {
      debugPetOptionalError(ctx, 'memory-cue', error)
    }
    return
  }
}
