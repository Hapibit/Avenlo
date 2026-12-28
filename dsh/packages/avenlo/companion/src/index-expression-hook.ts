/** `avenlo-companion:expression` 动态上下文构建与隐私/口语收束辅助。 */
import type { Context } from '@deepseek-ai/cordis'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { renderExpressionContext } from './context.ts'
import {
  isPersonalHistoryIsolatedLens,
  isSessionVoiceOrSkydiveActive,
  readMemorySessionLens,
  readSanitizedDesktopPulse,
  type CompanionMemoryLens,
} from './index-runtime-helpers.ts'
import {
  type CompanionContextCache,
  buildExpressionSemanticFingerprint,
  summarizeBodyCue,
} from './kv-cache-shield.ts'
import { buildPersonaTreeDrilldown } from './persona-tree-drilldown.ts'
import { lruSet, pickDefined } from './shared.ts'
import type { CompanionStore } from './store.ts'

const MAX_EXPRESSION_INPUT_CACHE_SESSIONS = 128

interface CachedExpressionInput {
  readonly persona: number
  readonly mood: number
  readonly life: number
  readonly lens: CompanionMemoryLens
  readonly spokenOrSkydiveActive: boolean
  readonly engineeringLeanMode: boolean
  readonly personaDrilldown: string | undefined
  readonly sharedMemoryCount: number
  readonly desktopPulseKey: string
  readonly timeBucket: number
  readonly recentPetMomentExpiresAt: number | undefined
  readonly fingerprint: ReturnType<typeof buildExpressionSemanticFingerprint>
  readonly render: () => ReturnType<typeof renderExpressionContext>
}

export function createExpressionContextRenderer(params: {
  readonly ctx: Context
  readonly store: CompanionStore
  readonly contextCache: CompanionContextCache
  readonly readSharedMemoryCount: (now: number) => number
}): {
  readonly renderForSession: (
    sessionId: SessionId,
    now?: number,
    options?: { readonly engineeringLeanMode?: boolean; readonly userText?: string },
  ) => string
  readonly evict: (sessionId: SessionId) => void
  readonly clear: () => void
} {
  const { ctx, store, contextCache, readSharedMemoryCount } = params
  const expressionInputCache = new Map<SessionId, CachedExpressionInput>()
  return {
    evict(sessionId: SessionId): void {
      contextCache.evictSession(sessionId)
      expressionInputCache.delete(sessionId)
    },
    clear(): void {
      contextCache.clear()
      expressionInputCache.clear()
    },
    renderForSession(
      sessionId: SessionId,
      now = Date.now(),
      options?: { readonly engineeringLeanMode?: boolean; readonly userText?: string },
    ): string {
      const lens = readMemorySessionLens(ctx, sessionId)
      const isIncognito = lens === 'incognito'
      const isPersonalIsolated = isPersonalHistoryIsolatedLens(lens)
      const spokenOrSkydiveActive = isSessionVoiceOrSkydiveActive(ctx, sessionId)
      const engineeringLeanMode = options?.engineeringLeanMode === true
      const rawUserText = options?.userText?.trim() ?? ''
      const personaDrilldown = !isPersonalIsolated
        && !engineeringLeanMode
        && !store.silent()
        && rawUserText.length >= 2
        ? buildPersonaTreeDrilldown({
          persona: store.persona(),
          userText: rawUserText,
          alreadyShownInsights: store.activeSubjectiveInsights(3),
          maxNodes: 4,
        })
        : undefined
      const revisions = store.contextRevisions(sessionId)
      const sharedMemoryCount = isPersonalIsolated ? 0 : readSharedMemoryCount(now)
      const desktopPulse = readSanitizedDesktopPulse(ctx)
      const desktopPulseKey = desktopPulse === undefined ? '' : `${desktopPulse.category}:${desktopPulse.continuousMinutes}`
      const timeBucket = Math.floor(now / 15_000)
      const cachedInputs = expressionInputCache.get(sessionId)
      if (
        cachedInputs !== undefined
        && cachedInputs.persona === revisions.persona
        && cachedInputs.mood === revisions.mood
        && cachedInputs.life === revisions.life
        && cachedInputs.lens === lens
        && cachedInputs.spokenOrSkydiveActive === spokenOrSkydiveActive
        && cachedInputs.engineeringLeanMode === engineeringLeanMode
        && cachedInputs.personaDrilldown === personaDrilldown
        && cachedInputs.sharedMemoryCount === sharedMemoryCount
        && cachedInputs.desktopPulseKey === desktopPulseKey
        && cachedInputs.timeBucket === timeBucket
        && (cachedInputs.recentPetMomentExpiresAt === undefined || now < cachedInputs.recentPetMomentExpiresAt)
      ) {
        lruSet(expressionInputCache, sessionId, cachedInputs, MAX_EXPRESSION_INPUT_CACHE_SESSIONS)
        return contextCache.getOrRenderExpression(
          sessionId,
          cachedInputs.fingerprint,
          now,
          cachedInputs.render,
        ).text
      }
      const {
        snapshot,
        customSchedule,
        body,
        ambient,
        relationship,
        recentPetMoment,
        subjectiveInsights,
        moodLevel,
        moodLabel,
      } = store.expressionSnapshotInputs(sessionId, now, sharedMemoryCount)
      const effectiveStyle = snapshot.persona.style
      const { userAddresses: _rawAddresses, ...styleWithoutAddresses } = effectiveStyle
      const clampedStyle = {
        ...(isIncognito ? { ...styleWithoutAddresses, custom: '' } : effectiveStyle),
        ...(spokenOrSkydiveActive ? {
          proactivity: Math.min(effectiveStyle.proactivity, 57),
          length: effectiveStyle.length === 'long' ? ('short' as const) : effectiveStyle.length,
          action: 0,
        } : {}),
      }
      const effectiveSnapshot = {
        ...snapshot,
        proactivity: spokenOrSkydiveActive ? Math.min(snapshot.proactivity, 57) : snapshot.proactivity,
        persona: { ...snapshot.persona, style: clampedStyle },
      }
      const effectiveAmbient = isPersonalIsolated && ambient.duePromises.length > 0
        ? { ...ambient, duePromises: [] }
        : ambient
      const effectiveRelationship = isPersonalIsolated ? undefined : relationship
      const effectivePetMoment = isIncognito ? undefined : recentPetMoment
      const effectiveInsights = isPersonalIsolated ? [] : subjectiveInsights
      const bodyCue = summarizeBodyCue(body)
      const sharedOptional = pickDefined({
        relationship: effectiveRelationship, recentPetMoment: effectivePetMoment, desktopPulse,
        subjectiveInsights: effectiveInsights.length > 0 ? effectiveInsights : undefined,
        personaDrilldown,
      })
      const fingerprint = buildExpressionSemanticFingerprint({
        personaRevision: revisions.persona,
        moodRevision: revisions.mood,
        lifeRevision: revisions.life,
        moodLevel,
        moodLabel,
        silent: effectiveSnapshot.silent,
        playfulness: clampedStyle.playfulness,
        proactivity: effectiveSnapshot.proactivity,
        styleLength: clampedStyle.length,
        cute: clampedStyle.cute,
        action: clampedStyle.action,
        customStyle: clampedStyle.custom,
        swearLevel: clampedStyle.swearLevel,
        swearWords: clampedStyle.swearWords,
        filler: clampedStyle.filler,
        selfMock: clampedStyle.selfMock,
        ...pickDefined({
          userAddresses: clampedStyle.userAddresses?.length ? clampedStyle.userAddresses : undefined,
          bodyCueKey: bodyCue?.key,
          spokenOrSkydiveActive: spokenOrSkydiveActive ? true : undefined,
          engineeringLeanMode: engineeringLeanMode ? true : undefined,
        }),
        customSchedule,
        ambient: effectiveAmbient,
        ...sharedOptional,
        ambientBucketMinutes: contextCache.ambientBucketMinutes,
      })
      const render = () => renderExpressionContext(effectiveSnapshot, {
        ambient: effectiveAmbient, body, customSchedule, compactStaticProse: true,
        spokenOrSkydiveActive,
        engineeringLeanMode,
        ambientBucketMinutes: contextCache.ambientBucketMinutes, ...sharedOptional,
      })
      lruSet(expressionInputCache, sessionId, {
        persona: revisions.persona,
        mood: revisions.mood,
        life: revisions.life,
        lens,
        spokenOrSkydiveActive,
        engineeringLeanMode,
        personaDrilldown,
        sharedMemoryCount,
        desktopPulseKey,
        timeBucket,
        recentPetMomentExpiresAt: effectivePetMoment?.expiresAt,
        fingerprint,
        render,
      }, MAX_EXPRESSION_INPUT_CACHE_SESSIONS)
      return contextCache.getOrRenderExpression(sessionId, fingerprint, now, render).text
    },
  }
}
