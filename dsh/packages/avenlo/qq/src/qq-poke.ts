/**
 * Owner time-of-day address selection, persona-aware poke replies, and rate-limited OneBot v11
 * poke handler extracted from `qq-humanize.ts` to keep module sizes bounded and acyclic.
 *
 * @module packages/avenlo/qq/src/qq-poke.ts
 */

import type { QqMemoryAdapter } from './memory-lens.ts'
import type { QqOneBotClient } from './onebot-client.ts'
import type { CompanionLiveContext, QqBehaviorConfig, QqOutboundRateLimiter } from './qq-humanize.ts'
import { buildOutboundMessageSegments } from './qq-onebot-codec.ts'
import type { InboundQqPokeEvent, LoggerLike } from './types.ts'

const POKE_REPLIES_DEFAULT = [
  '干嘛戳我呀 [捂脸]',
  '戳回来！不许偷袭 [旺柴]',
  '在呢在呢，别把屏幕戳坏啦 [偷笑]',
  '哎呀被戳到了，怎么啦 [狗头]',
] as const

const POKE_REPLIES_LATE_NIGHT = [
  '唔……这么晚还戳我呀，快点去睡啦 [捂脸]',
  '迷迷糊糊被戳醒了……怎么还没休息呀 [偷笑]',
  '大半夜偷偷戳我，熬夜小猫抓现行 [狗头]',
] as const

const POKE_REPLIES_RESTING = [
  '正眯一会儿就被你戳醒啦 [捂脸]',
  '唔……刚打了个盹，轻轻戳回来一下 [偷笑]',
  '休息时间也被点名啦，怎么了呀 [狗头]',
] as const

const POKE_REPLIES_TIRED = [
  '今天有点电量不足，轻轻戳回来一下 [捂脸]',
  '软绵绵地接住这一戳，陪我缓一会儿嘛 [偷笑]',
  '虽然有点累，但被你戳到还是有在听哦 [狗头]',
] as const

const POKE_REPLIES_GRUMPY = [
  '哼，正小郁闷呢还戳我，罚你哄一下 [捂脸]',
  '反手戳回去！不许火上浇油 [旺柴]',
  '行吧行吧，看你戳得这么认真就不气啦 [偷笑]',
] as const

const POKE_REPLIES_HAPPY = [
  '嘿嘿接住啦，回戳你两下！[旺柴]',
  '正好心情超好，被你一戳更开心啦 [偷笑]',
  '哎哟来得正好，今天有啥好玩的事呀 [狗头]',
] as const

const POKE_REPLIES_CALM = [
  '嗯？正安安静静待着呢，被你戳到啦 [偷笑]',
  '在呢，轻轻回戳一下，有事随时说 [微笑]',
  '专注到一半被你点名啦，怎么啦 [狗头]',
] as const

const POKE_REPLIES_CALM_DRY = [
  '在呢，有事直接说就行。',
  '收到这一戳了，怎么啦。',
  '我在，需要帮什么忙吗？',
  '嗯，没走神，你说。',
] as const

const POKE_REPLIES_CALM_LATE_NIGHT = [
  '嗯，还没睡呢，这么晚有事吗。',
  '在的，不过挺晚了，早点休息吧。',
  '收到，这么晚戳我是有什么想说的吗。',
] as const

const POKE_REPLIES_CALM_RESTING = [
  '刚歇了一会儿，有事吗。',
  '在呢，刚打了个盹，你说。',
  '歇着呢，怎么啦。',
] as const

const RESTING_ACTIVITY_RE = /睡觉|小憩|午睡|犯困|打盹|休息|梦乡|sleep|nap/iu
const MOOD_TIRED_RE = /困|累|倦|疲|睡|懒|低落|难过|委屈|丧|疲惫|sleepy|tired|sad/iu
const MOOD_GRUMPY_RE = /气|烦|郁闷|恼|哼|炸毛|吐槽|annoyed|grumpy/iu
const MOOD_HAPPY_RE = /开心|元气|兴奋|雀跃|轻快|好奇|乐|嗨|高兴|喜|happy|excited|playful/iu
const MOOD_CALM_RE = /专注|平静|认真|安静|温柔|沉浸|calm|focused/iu

/**
 * Pick the primary companion address for the verified owner based on local time-of-day scene:
 * prefers a `late_night` entry during local hours 23..5, else a `default`/unspecified entry,
 * else the first configured entry.
 * @param live - Live companion context snapshot.
 * @param nowMs - Optional clock timestamp in milliseconds.
 * @returns Preferred owner address string or `null` when none configured.
 */
export function pickPrimaryOwnerAddress(
  live: CompanionLiveContext | null | undefined,
  nowMs = Date.now(),
): string | null {
  if (!live) return null
  const entries: ReadonlyArray<{ readonly name: string; readonly scene?: string | undefined }> =
    live.ownerAddressEntries && live.ownerAddressEntries.length > 0
      ? live.ownerAddressEntries
      : live.ownerAddresses.map(name => ({ name }))
  if (entries.length === 0) return null

  const hour = new Date(nowMs).getHours()
  if (hour >= 23 || hour < 6) {
    const lateNight = entries.find(e => e.scene === 'late_night' && e.name.trim().length > 0)
    if (lateNight) return lateNight.name.trim()
  }
  const defaultEntry = entries.find(e => (!e.scene || e.scene === 'default') && e.name.trim().length > 0)
  if (defaultEntry) return defaultEntry.name.trim()
  const firstValid = entries.find(e => e.name.trim().length > 0)
  return firstValid ? firstValid.name.trim() : null
}

/** Inputs for dynamic mood/sleep/address/persona-aware QQ poke reply selection. */
export interface BuildPokeReplyOptions {
  readonly isOwner: boolean
  readonly companionContext?: CompanionLiveContext | null | undefined
  readonly nowMs?: number | undefined
  readonly counter?: number | undefined
}

/**
 * Build a mood-, sleep-, persona-, and address-aware poke reply without leaking owner addresses to social scopes.
 * Calm/low-playfulness or `cute === 0` personas receive clean dry-wit replies without forced `[旺柴]`/`[捂脸]` tags.
 * @param options - Owner flag, optional live companion context, clock timestamp, and rotation counter.
 * @returns Persona-matched QQ poke reply text.
 */
export function buildPokeReply(options: BuildPokeReplyOptions): string {
  const nowMs = options.nowMs ?? Date.now()
  const idx = Math.max(0, Math.trunc(options.counter ?? 0))
  const live = options.companionContext
  const hour = new Date(nowMs).getHours()
  const isLateNight = hour >= 23 || hour < 7
  const activityAndVitals = `${live?.ambientActivity ?? ''} ${live?.vitalsHint ?? ''}`.trim()
  const isResting = live?.ambientResting === 'sleep'
    || live?.ambientResting === 'nap'
    || RESTING_ACTIVITY_RE.test(activityAndVitals)
  const mood = live?.moodLabel.trim() ?? ''

  const playfulness = live?.playfulness
  const cute = live?.cute
  const isCalmDry = (playfulness !== undefined && playfulness < 40)
    || (cute === 0 && (playfulness === undefined || playfulness < 60))

  let pool: readonly string[] = isCalmDry ? POKE_REPLIES_CALM_DRY : POKE_REPLIES_DEFAULT
  if (isLateNight) {
    pool = isCalmDry ? POKE_REPLIES_CALM_LATE_NIGHT : POKE_REPLIES_LATE_NIGHT
  } else if (isResting) {
    pool = isCalmDry ? POKE_REPLIES_CALM_RESTING : POKE_REPLIES_RESTING
  } else if (!isCalmDry && mood) {
    if (MOOD_TIRED_RE.test(mood)) pool = POKE_REPLIES_TIRED
    else if (MOOD_GRUMPY_RE.test(mood)) pool = POKE_REPLIES_GRUMPY
    else if (MOOD_HAPPY_RE.test(mood)) pool = POKE_REPLIES_HAPPY
    else if (MOOD_CALM_RE.test(mood)) pool = POKE_REPLIES_CALM
  }

  const base = pool[idx % pool.length] ?? POKE_REPLIES_DEFAULT[0]
  const addr = options.isOwner ? pickPrimaryOwnerAddress(live, nowMs) : null
  return addr ? `${addr}，${base}` : base
}

/** Dependencies injected into `createQqPokeHandler`. */
export interface QqPokeHandlerDeps {
  readonly memory: QqMemoryAdapter
  readonly rateLimiter: QqOutboundRateLimiter
  readonly getClient: () => QqOneBotClient | null
  readonly getBotQq: () => string
  readonly getBehaviorConfig: () => QqBehaviorConfig
  readonly getCompanionContext?: (() => CompanionLiveContext | null) | undefined
  readonly isSilent: () => boolean
  readonly isDisposed: () => boolean
  readonly chat?: {
    recordMessage(input: {
      readonly scopeKey: string
      readonly direction: 'in' | 'out'
      readonly senderId: string
      readonly senderName: string
      readonly text: string
      readonly createdAt?: number | undefined
    }): unknown
  } | undefined
  readonly recordIncoming?: ((input: {
    readonly scopeKey: string
    readonly senderId: string
    readonly senderName: string
    readonly text: string
    readonly createdAt: number
  }) => void) | undefined
  readonly recordOutgoing?: ((input: {
    readonly scopeKey: string
    readonly text: string
    readonly createdAt: number
  }) => void) | undefined
  readonly pokeCooldownMs?: number | undefined
  readonly nowMs?: (() => number) | undefined
  readonly log?: LoggerLike | undefined
}

/** Outcome returned by `handleInboundPoke`. */
export interface QqPokeOutcome {
  readonly handled: boolean
  readonly reason: string
  readonly pokedBack: boolean
  readonly replyText?: string | undefined
}

/**
 * Create a rate-limited, trust-enforcing handler for inbound OneBot v11 poke events targeting the bot.
 * Records `[动作] 戳了戳你` as a paired `direction: 'in'` row before the reply so multi-turn LLM history stays alternating.
 * @param deps - Runtime accessors, trust store, and rate limiter.
 * @returns Stateful poke handler function.
 */
export function createQqPokeHandler(deps: QqPokeHandlerDeps): (event: InboundQqPokeEvent) => Promise<QqPokeOutcome> {
  const cooldownMs = Math.max(1_000, Math.trunc(deps.pokeCooldownMs ?? 15_000))
  const now = deps.nowMs ?? Date.now
  const lastPokeByScope = new Map<string, number>()
  let replyCounter = 0

  return async (event: InboundQqPokeEvent): Promise<QqPokeOutcome> => {
    if (deps.isDisposed()) return { handled: false, reason: 'disposed', pokedBack: false }
    if (deps.isSilent()) return { handled: false, reason: 'silent_latch_active', pokedBack: false }
    const botQq = deps.getBotQq().trim()
    if (!botQq || event.targetId !== botQq) return { handled: false, reason: 'not_targeting_bot', pokedBack: false }
    if (event.senderId === botQq) return { handled: false, reason: 'self_poke', pokedBack: false }
    const behavior = deps.getBehaviorConfig()
    if (!behavior.autoReplyEnabled) return { handled: false, reason: 'auto_reply_disabled', pokedBack: false }
    if (!behavior.pokeBackEnabled) return { handled: false, reason: 'poke_back_disabled', pokedBack: false }

    const ownerQq = deps.memory.getVerifiedOwnerQqId()
    const isOwner = ownerQq !== null && event.senderId === ownerQq
    const scopeKey = event.surface === 'qq_group' && event.groupId
      ? `social_group:qq:${event.groupId}`
      : (isOwner ? 'owner_main' : `social_dm:qq:${event.senderId}`)

    const senderTrust = deps.memory.getUserTrustStatus(event.senderId)
    if (senderTrust === 'blocked') return { handled: false, reason: 'sender_blocked', pokedBack: false }
    if (scopeKey !== 'owner_main' && deps.memory.getScopeTrustStatus(scopeKey) === 'blocked') {
      return { handled: false, reason: 'scope_blocked', pokedBack: false }
    }
    if (event.surface === 'qq_dm' && !isOwner && !behavior.allowStrangerPrivate && senderTrust !== 'allowlisted') {
      return { handled: false, reason: 'stranger_private_blocked', pokedBack: false }
    }

    const currentMs = now()
    const prevPokeAt = lastPokeByScope.get(scopeKey)
    if (prevPokeAt !== undefined && currentMs - prevPokeAt < cooldownMs) {
      return { handled: false, reason: 'poke_cooldown', pokedBack: false }
    }
    const rate = deps.rateLimiter.tryConsume(scopeKey, currentMs)
    if (!rate.allowed) return { handled: false, reason: `rate_limited:${rate.reason}`, pokedBack: false }

    const client = deps.getClient()
    if (!client || client.status !== 'connected') {
      return { handled: false, reason: 'gateway_disconnected', pokedBack: false }
    }

    lastPokeByScope.set(scopeKey, currentMs)
    let pokedBack = false
    try {
      if (event.surface === 'qq_group' && event.groupId) {
        await client.sendGroupPoke(event.groupId, event.senderId)
      } else {
        await client.sendFriendPoke(event.senderId)
      }
      pokedBack = true
    } catch (err) {
      deps.log?.warn?.(`[avenlo-qq] poke-back action failed: ${err instanceof Error ? err.message : String(err)}`)
    }

    const companionCtx = deps.getCompanionContext?.() ?? null
    const replyText = buildPokeReply({
      isOwner,
      companionContext: companionCtx,
      nowMs: currentMs,
      counter: replyCounter,
    })
    replyCounter += 1
    const segments = buildOutboundMessageSegments(replyText)
    try {
      if (event.surface === 'qq_group' && event.groupId) {
        await client.sendGroupMsg(event.groupId, segments)
      } else {
        await client.sendPrivateMsg(event.senderId, segments)
      }
      const inSenderName = isOwner
        ? (pickPrimaryOwnerAddress(companionCtx, currentMs) || '主人')
        : event.senderId
      if (deps.recordIncoming) {
        deps.recordIncoming({ scopeKey, senderId: event.senderId, senderName: inSenderName, text: '[动作] 戳了戳你', createdAt: currentMs })
      } else if (deps.chat) {
        deps.chat.recordMessage({ scopeKey, direction: 'in', senderId: event.senderId, senderName: inSenderName, text: '[动作] 戳了戳你', createdAt: currentMs })
      }
      if (deps.recordOutgoing) {
        deps.recordOutgoing({ scopeKey, text: replyText, createdAt: currentMs })
      } else if (deps.chat) {
        deps.chat.recordMessage({
          scopeKey,
          direction: 'out',
          senderId: botQq || 'avenlo',
          senderName: companionCtx?.name || 'Avenlo',
          text: replyText,
          createdAt: currentMs,
        })
      }
      return { handled: true, reason: 'poked_back', pokedBack, replyText }
    } catch (err) {
      deps.log?.warn?.(`[avenlo-qq] poke reply send failed: ${err instanceof Error ? err.message : String(err)}`)
      return { handled: pokedBack, reason: pokedBack ? 'poked_back_reply_failed' : 'poke_send_failed', pokedBack }
    }
  }
}
