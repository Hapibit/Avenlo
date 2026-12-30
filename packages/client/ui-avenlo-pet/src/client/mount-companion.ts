/** Companion expression/ambient/vitals subscription and panic-silence resume for `mount.ts`. */
import type { Context } from '@deepseek-ai/cordis'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { RemoteResult } from '@deepseek-ai/dsh-typert-protocol'
import { getOptionalMethod, isPlainRecord } from '@deepseek-ai/dsh-client-ui-avenlo-kit/client'
import type { PetChatAffectMood } from '@deepseek-ai/dsh-avenlo-pet/desktop'
import type { PetCompanionState } from '@deepseek-ai/dsh-avenlo-pet/types'
import type { SnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { PetBridgeOptions } from './desktop-bridge.ts'
import type { NS } from './locales.ts'
import { inferChatAffectFromText, inferCompanionMoodAffect } from './schedule.ts'
import { watchPetWithRetry, watchPetWithSlowRecovery } from './watch-retry.ts'

export interface AmbientSnapshot {
  readonly resting: 'awake' | 'nap' | 'sleep'
  readonly windowKey: string
  readonly activity?: string
}

export interface CompanionExpressionSnapshot {
  readonly silent: boolean
  readonly moodLabel?: string
}

export interface MountCompanionOptions {
  readonly ctx: Context
  readonly t: TranslateNS<typeof NS>
  readonly isStopped: () => boolean
  readonly activityChanged: () => void
  readonly emitChatAffect: (mood: PetChatAffectMood, intensity: number) => void
  readonly notifyCompanionState: () => void
  readonly panicHiddenStore: SnapshotStore<boolean>
  readonly ambientStore: SnapshotStore<AmbientSnapshot>
  readonly companionFactorsStore: SnapshotStore<Omit<PetCompanionState, 'resting'>>
  readonly companionNameStore: SnapshotStore<string | undefined>
}

export interface MountedCompanionHandle {
  readonly isSilent: () => boolean
  readonly moodLabel: () => string | undefined
  readonly getExpression: () => CompanionExpressionSnapshot | undefined
  readonly getStartupExpression: () => ReturnType<NonNullable<PetBridgeOptions['startupExpressionState']>>
  readonly resumeFromPanicSilence: () => Promise<boolean>
}

type CompanionMoodRaw = { energy: number; warmth: number; calm: number }
type CompanionVitalsRaw = { hunger: number; thirst: number; sleepiness: number }
type CompanionCurrentPayload = {
  persona?: { name: string }
  current?: {
    mood?: { current?: CompanionMoodRaw; energy?: number; warmth?: number; calm?: number }
    vitals?: { current?: CompanionVitalsRaw; hunger?: number; thirst?: number; sleepiness?: number }
  }
  mood?: { current?: CompanionMoodRaw; energy?: number; warmth?: number; calm?: number }
  vitals?: { current?: CompanionVitalsRaw; hunger?: number; thirst?: number; sleepiness?: number }
}

const PANIC_TOGGLE_RESULT_SYMBOL = Symbol.for('avenlo.panicToggleResult')

function clamp01(value: number): number {
  return Math.max(0, Math.min(1, value))
}

function parseCompanionCurrentFactors(payload: CompanionCurrentPayload | undefined): {
  readonly name?: string
  readonly mood?: CompanionMoodRaw
  readonly vitals?: CompanionVitalsRaw
} {
  const nextName = payload?.persona?.name
  const trimmedName = typeof nextName === 'string' && nextName.trim().length > 0 ? nextName.trim() : undefined
  const nestedMood = payload?.current?.mood
  const flatOrLegacyMood = payload?.mood
  const moodCurrent = nestedMood?.current
    ?? (typeof nestedMood?.energy === 'number' ? nestedMood : undefined)
    ?? flatOrLegacyMood?.current
    ?? (typeof flatOrLegacyMood?.energy === 'number' ? flatOrLegacyMood : undefined)
  const nestedVitals = payload?.current?.vitals
  const flatOrLegacyVitals = payload?.vitals
  const vitalsCurrent = nestedVitals?.current
    ?? (typeof nestedVitals?.hunger === 'number' ? nestedVitals : undefined)
    ?? flatOrLegacyVitals?.current
    ?? (typeof flatOrLegacyVitals?.hunger === 'number' ? flatOrLegacyVitals : undefined)
  const mood = moodCurrent !== undefined
    && typeof moodCurrent.energy === 'number' && Number.isFinite(moodCurrent.energy)
    && typeof moodCurrent.warmth === 'number' && Number.isFinite(moodCurrent.warmth)
    && typeof moodCurrent.calm === 'number' && Number.isFinite(moodCurrent.calm)
    ? {
      energy: clamp01(moodCurrent.energy),
      warmth: clamp01(moodCurrent.warmth),
      calm: clamp01(moodCurrent.calm),
    }
    : undefined
  const vitals = vitalsCurrent !== undefined
    && typeof vitalsCurrent.hunger === 'number' && Number.isFinite(vitalsCurrent.hunger)
    && typeof vitalsCurrent.thirst === 'number' && Number.isFinite(vitalsCurrent.thirst)
    && typeof vitalsCurrent.sleepiness === 'number' && Number.isFinite(vitalsCurrent.sleepiness)
    ? {
      hunger: clamp01(vitalsCurrent.hunger),
      thirst: clamp01(vitalsCurrent.thirst),
      sleepiness: clamp01(vitalsCurrent.sleepiness),
    }
    : undefined
  return {
    ...(trimmedName === undefined ? {} : { name: trimmedName }),
    ...(mood === undefined ? {} : { mood }),
    ...(vitals === undefined ? {} : { vitals }),
  }
}

export function mountCompanionState({
  ctx,
  t,
  isStopped,
  activityChanged,
  emitChatAffect,
  notifyCompanionState,
  panicHiddenStore,
  ambientStore,
  companionFactorsStore,
  companionNameStore,
}: MountCompanionOptions): MountedCompanionHandle {
  let directCompanionSetSilent: ((silent: boolean, signal: AbortSignal) => Promise<unknown>) | undefined

  const resumeFromPanicSilence = async (): Promise<boolean> => {
    let handledResult: unknown
    if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function' && typeof CustomEvent === 'function') {
      const event = new CustomEvent('avenlo:panic-toggle', { detail: { muted: false }, cancelable: true })
      window.dispatchEvent(event)
      handledResult = Reflect.get(event, PANIC_TOGGLE_RESULT_SYMBOL)
    }
    if (handledResult instanceof Promise) {
      const ok = Boolean(await handledResult)
      if (ok) panicHiddenStore.set(false)
      return ok
    }
    if (directCompanionSetSilent === undefined) return false
    const controller = new AbortController()
    const raw = await directCompanionSetSilent(false, controller.signal)
    if (isPlainRecord(raw) && raw.ok === false) {
      const errObj = raw.error
      const message = isPlainRecord(errObj) && typeof errObj.message === 'string' ? errObj.message : t('resumeFromPanicSilenceFailed')
      throw new Error(message)
    }
    panicHiddenStore.set(false)
    if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function' && typeof CustomEvent === 'function') {
      window.dispatchEvent(new CustomEvent('avenlo:panic-hide-pet', { detail: { hidden: false } }))
    }
    return true
  }

  let expression: CompanionExpressionSnapshot | undefined
  let previousExpressionSilent: boolean | undefined
  let previousMoodLabel: string | undefined
  let startupExpression: ReturnType<NonNullable<PetBridgeOptions['startupExpressionState']>> = 'ready'
  let expressionDeadline: ReturnType<typeof setTimeout> | undefined

  const finishExpressionWait = (): void => {
    clearTimeout(expressionDeadline)
    if (startupExpression !== 'pending') return
    startupExpression = 'ready'
    activityChanged()
  }

  ctx.effect(() => () => { clearTimeout(expressionDeadline) })

  void ctx.inject(['remote:avenloCompanion'], (child) => {
    const companion = child.get('remote:avenloCompanion') as {
      watchExpression?(signal: AbortSignal): AsyncIterable<{ silent: boolean; moodLabel?: string }>
      watchAmbient?(signal: AbortSignal): AsyncIterable<{
        resting: 'awake' | 'nap' | 'sleep'
        start?: string
        end?: string
        activity?: string
      }>
      globalCurrent?(signal: AbortSignal): Promise<RemoteResult<CompanionCurrentPayload> | CompanionCurrentPayload>
      bodyOverview?(month: string, day: string, signal: AbortSignal): Promise<RemoteResult<{
        state?: readonly { key?: string; value?: number }[]
      }> | {
        state?: readonly { key?: string; value?: number }[]
      }>
      watchSettingsChanges?(signal: AbortSignal): AsyncIterable<number>
    }
    const watch = companion.watchExpression?.bind(companion)
    const watchAmbient = companion.watchAmbient?.bind(companion)
    const globalCurrent = companion.globalCurrent?.bind(companion)
    const bodyOverview = companion.bodyOverview?.bind(companion)
    const watchSettings = companion.watchSettingsChanges?.bind(companion)
    const setSilentMethod = getOptionalMethod(companion, 'setSilent')
    if (setSilentMethod !== undefined) {
      child.effect(() => {
        directCompanionSetSilent = (silent, signal) => Promise.resolve(setSilentMethod.call(companion, silent, signal))
        return () => { directCompanionSetSilent = undefined }
      })
    }
    if (watch === undefined && watchAmbient === undefined && globalCurrent === undefined && bodyOverview === undefined) return
    child.effect(() => {
      let active: AbortController | undefined
      const refresh = () => {
        active?.abort()
        if (isStopped()) return
        previousExpressionSilent = undefined
        const controller = new AbortController()
        active = controller
        const readFactors = (globalCurrent !== undefined || bodyOverview !== undefined)
          ? async (): Promise<void> => {
            const currentFactors = companionFactorsStore.getSnapshot()
            let validMood = currentFactors.mood
            let validVitals = currentFactors.vitals
            let validAnger = currentFactors.anger
            if (globalCurrent !== undefined) {
              const response = await globalCurrent(controller.signal)
              if (controller.signal.aborted) return
              const payload = 'ok' in response ? (response.ok ? response.value : undefined) : response
              const parsed = parseCompanionCurrentFactors(payload)
              if (parsed.name !== undefined) companionNameStore.set(parsed.name)
              validMood = parsed.mood
              validVitals = parsed.vitals
            }
            if (bodyOverview !== undefined) {
              try {
                const nowDate = new Date()
                const yyyy = String(nowDate.getFullYear())
                const mm = String(nowDate.getMonth() + 1).padStart(2, '0')
                const dd = String(nowDate.getDate()).padStart(2, '0')
                const bodyResponse = await bodyOverview(`${yyyy}-${mm}`, `${yyyy}-${mm}-${dd}`, controller.signal)
                if (controller.signal.aborted) return
                const bodyPayload = 'ok' in bodyResponse ? (bodyResponse.ok ? bodyResponse.value : undefined) : bodyResponse
                const angerEntry = bodyPayload?.state?.find(item => item.key === 'anger')
                validAnger = typeof angerEntry?.value === 'number' && Number.isFinite(angerEntry.value)
                  ? clamp01(angerEntry.value / 100)
                  : undefined
              } catch (err: unknown) {
                if (!controller.signal.aborted) child.logger.warn(String(err))
              }
            }
            companionFactorsStore.set({
              ...(validMood === undefined ? {} : { mood: validMood }),
              ...(validVitals === undefined ? {} : { vitals: validVitals }),
              ...(validAnger === undefined ? {} : { anger: validAnger }),
            })
          }
          : undefined
        if (watch !== undefined) {
          // Only a fresh snapshot can lift a confirmed silent posture.
          if (startupExpression === 'ready') {
            startupExpression = 'pending'
            expressionDeadline = setTimeout(finishExpressionWait, 30_000)
            activityChanged()
          }
          const watchFresh = (streamSignal: AbortSignal) => {
            previousExpressionSilent = undefined
            return watch(streamSignal)
          }
          void (async () => {
            try {
              for await (const frame of watchPetWithSlowRecovery(watchFresh, controller.signal, 'Companion expression watch ended', {
                onFastRetriesExhausted: () => { finishExpressionWait() },
              })) {
                if (controller.signal.aborted) return
                clearTimeout(expressionDeadline)
                const nextMoodLabel = frame.moodLabel?.trim()
                const changedLabel = nextMoodLabel !== undefined && nextMoodLabel.length > 0 && nextMoodLabel !== previousMoodLabel
                const isFirstFrame = previousExpressionSilent === undefined
                const expressionSilentChanged = isFirstFrame || frame.silent !== previousExpressionSilent
                previousExpressionSilent = frame.silent
                previousMoodLabel = nextMoodLabel
                expression = frame
                startupExpression = frame.silent ? 'blocked' : 'ready'
                if (expressionSilentChanged && panicHiddenStore.getSnapshot() !== frame.silent) {
                  panicHiddenStore.set(frame.silent)
                }
                if (changedLabel && !frame.silent) {
                  const mappedMood = inferCompanionMoodAffect(nextMoodLabel)
                  if (mappedMood !== 'neutral') {
                    emitChatAffect(mappedMood, 0.62)
                  } else {
                    const inferred = inferChatAffectFromText(nextMoodLabel)
                    if (inferred.mood !== 'neutral') emitChatAffect(inferred.mood, inferred.intensity)
                  }
                }
                activityChanged()
                notifyCompanionState()
                if (readFactors !== undefined) {
                  void readFactors().catch((err: unknown) => {
                    if (!controller.signal.aborted) child.logger.warn(String(err))
                  })
                }
              }
            } catch (error) {
              if (!controller.signal.aborted) {
                finishExpressionWait()
                child.logger.error(error)
              }
            }
          })()
        }
        if (watchAmbient !== undefined) {
          void (async () => {
            try {
              for await (const frame of watchPetWithSlowRecovery(watchAmbient, controller.signal, 'Companion ambient watch ended')) {
                if (controller.signal.aborted) return
                const activity = typeof frame.activity === 'string' && frame.activity.trim().length > 0 ? frame.activity.trim() : undefined
                ambientStore.set({
                  resting: frame.resting,
                  windowKey: `${frame.resting}:${frame.start ?? ''}:${frame.end ?? ''}`,
                  ...(activity === undefined ? {} : { activity }),
                })
              }
            } catch (error) {
              if (!controller.signal.aborted) child.logger.warn(String(error))
            }
          })()
        }
        if (readFactors !== undefined) {
          const factorsTimer = setInterval(() => {
            if (!controller.signal.aborted) {
              void readFactors().catch((err: unknown) => {
                if (!controller.signal.aborted) child.logger.warn(String(err))
              })
            }
          }, 60_000)
          controller.signal.addEventListener('abort', () => { clearInterval(factorsTimer) }, { once: true })
          void (async () => {
            try {
              await readFactors()
              if (watchSettings === undefined || controller.signal.aborted) return
              for await (const _frame of watchPetWithRetry(watchSettings, controller.signal, 'Companion settings watch ended')) {
                await readFactors()
              }
            } catch (error) {
              if (!controller.signal.aborted) child.logger.warn(String(error))
            }
          })()
        }
      }
      const offReset = child.on('connection/reset', refresh)
      refresh()
      return () => {
        active?.abort()
        offReset()
      }
    })
  })

  return {
    isSilent: () => startupExpression === 'blocked',
    moodLabel: () => expression?.moodLabel,
    getExpression: () => expression,
    getStartupExpression: () => startupExpression,
    resumeFromPanicSilence,
  }
}
