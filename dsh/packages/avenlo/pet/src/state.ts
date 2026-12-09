/** pet.json format1的唯一读取和验证；不包含人格、记忆或动作记录。 */
import { SessionId } from '@deepseek-ai/dsh-session/types'
import {
  normalizeOrganizeUserRules,
  type NormalizedOrganizeUserRules,
  type PetOrganizeUserRules,
} from './file-organizer-rules.ts'
import type {
  PetDesktopInteractionConfig,
  PetGrowthStage,
  PetLimits,
  PetPlacement,
  PetProactiveChatConfig,
  PetProfile,
  PetUpdate,
  PetVibePreset,
} from './types.ts'

/** 桌宠近期已播报记忆摘要的最多保留条数。 */
export const MAX_SURFACED_DIGEST_IDS = 64
/** 桌宠近期已播报记忆摘要记录的持久保留窗口（14 天）。 */
export const SURFACED_DIGEST_RETENTION_MS = 14 * 24 * 60 * 60_000

/**
 * 裁剪并规范化 `digest.id -> surfacedAtMs` 冷却记录（按时间降序最多保留 64 条，可选过滤超过 14 天的旧项）。
 * @param raw - 原始记忆摘要冷却记录映射。
 * @param nowMs - 可选当前 Unix 毫秒时间戳，提供时过滤超过保留期的旧记录。
 * @returns 裁剪后的有界映射；无有效条目时返回 `undefined`。
 */
export function pruneSurfacedDigestIds(
  raw: Readonly<Record<string, number>> | undefined,
  nowMs?: number,
): Record<string, number> | undefined {
  if (raw === undefined) return undefined
  const entries: [string, number][] = []
  for (const [id, at] of Object.entries(raw)) {
    if (
      id === '__proto__'
      || id === 'prototype'
      || id === 'constructor'
      || id.trim().length === 0
      || Buffer.byteLength(id) > 256
      || typeof at !== 'number'
      || !Number.isFinite(at)
      || at < 0
    ) {
      continue
    }
    if (nowMs !== undefined && nowMs - at > SURFACED_DIGEST_RETENTION_MS) continue
    entries.push([id, at])
  }
  if (entries.length === 0) return undefined
  entries.sort((left, right) => right[1] - left[1])
  const bounded = entries.slice(0, MAX_SURFACED_DIGEST_IDS)
  const out: Record<string, number> = {}
  for (const [id, at] of bounded) out[id] = at
  return out
}

/** 已提交的有效形态；revision只在确认切形后增长。 */
export interface PetState {
  format: 1
  revision: number
  enabled: boolean
  boundSessionId: SessionId | null
  profile: PetProfile
  appearance: { id: string; version: string; revision: number } | null
  growth: { enabled: boolean; currentStageId: string | null; stages: PetGrowthStage[] }
  processedGrowthEvents: { id: string; targetStageId: string }[]
  placement: PetPlacement
  /** 近期已主动播报过的全局记忆摘要 `digest.id -> epochMs` 冷却记录。 */
  surfacedDigestIds?: Record<string, number>
}
/**
 * Require an object before validating persisted pet state fields.
 * @param value 待解析对象。
 * @returns JSON对象；其他形状抛错。
 */
export function object(value: unknown): Record<string, unknown> { if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('pet: invalid object'); return value as Record<string, unknown> }
function hasAsciiControl(value: string): boolean {
  for (const ch of value) {
    const code = ch.codePointAt(0) ?? 0
    if (code <= 0x1f || code === 0x7f) return true
  }
  return false
}

function stripAsciiControls(value: string): string {
  let out = ''
  for (const ch of value) {
    const code = ch.codePointAt(0) ?? 0
    if (code > 0x1f && code !== 0x7f) out += ch
  }
  return out
}

/**
 * Validate a bounded text field in pet state.
 * @param value 待验证文本。
 * @param limit UTF-8字节上限。
 * @returns 非空无控制字符文本。
 */
export function text(value: unknown, limit = 128): string { if (typeof value !== 'string' || !value.trim() || hasAsciiControl(value) || Buffer.byteLength(value) > limit) throw new Error('pet: invalid text byte limit'); return value }
function integer(value: unknown): number { if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw new Error('pet: invalid revision'); return value }
function finite(value: unknown, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) throw new Error('pet: invalid profile number')
  return value
}
function boolean(value: unknown): boolean { if (typeof value !== 'boolean') throw new Error('pet: invalid boolean'); return value }
function nullable(value: unknown): string | null { return value === null ? null : text(value) }
/**
 * Read the effective settings used to schedule automatic chatter.
 * @param profile 桌宠设定。
 * @returns 显式偏好或默认关闭的时间范围。
 */
export function automaticWhisperSettings(profile: PetProfile): NonNullable<PetProfile['automaticWhisper']> {
  return profile.automaticWhisper ?? { enabled: false, minMinutes: 60, maxMinutes: 180 }
}

/**
 * 清洗并裁剪待持久化的文件收纳自定义规则；过滤非法字符、保留名与超限条目，全部为空时返回 `undefined`。
 * @param raw - 来自磁盘或客户端请求的原始规则对象。
 * @returns 安全有界的可持久化规则；无有效规则时返回 `undefined`。
 */
export function sanitizePersistedOrganizeRules(raw: unknown): PetOrganizeUserRules | undefined {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined
  const normalized = normalizeOrganizeUserRules(raw)
  const hasExclude = normalized.excludePatterns.length > 0
  const hasExt = Object.keys(normalized.extensionOverrides).length > 0
  const hasKeyword = normalized.keywordOverrides.length > 0
  if (!hasExclude && !hasExt && !hasKeyword) return undefined
  return {
    ...(hasExclude ? { excludePatterns: [...normalized.excludePatterns] } : {}),
    ...(hasExt ? { extensionOverrides: { ...normalized.extensionOverrides } } : {}),
    ...(hasKeyword ? { keywordOverrides: normalized.keywordOverrides.map(rule => ({ ...rule })) } : {}),
  }
}

/**
 * 读取归一化后的桌宠高互动行为设置（新文件监听默认关闭、仓库路径默认空、自定义规则已归一化、屏边探头默认关闭、贴窗监工默认关闭）。
 * @param profile - 桌宠个人设定对象。
 * @returns 补齐默认值的完整桌面互动配置。
 */
export function desktopInteractionSettings(
  profile: PetProfile,
): Required<Omit<PetDesktopInteractionConfig, 'organizeRules'>> & {
  readonly organizeRules: NormalizedOrganizeUserRules
} {
  const raw = profile.desktopInteraction
  const warehouseDir = typeof raw?.warehouseDir === 'string' && !hasAsciiControl(raw.warehouseDir)
    ? raw.warehouseDir.trim().slice(0, 512)
    : ''
  return {
    desktopWatchEnabled: raw?.desktopWatchEnabled === true,
    warehouseDir,
    organizeRules: normalizeOrganizeUserRules(raw?.organizeRules),
    edgePeekEnabled: raw?.edgePeekEnabled === true,
    windowSupervisorEnabled: raw?.windowSupervisorEnabled === true,
  }
}

/** 默认桌宠语音快捷键组合。 */
export const DEFAULT_PET_VOICE_HOTKEY = 'Alt+Space'

/**
 * 校验并规范化桌宠按住说话全局快捷键字符串。
 * @param value - 待校验的快捷键字符串。
 * @returns 去除首尾空白且不含控制字符的快捷键字符串。
 */
export function normalizeVoiceHotkey(value: unknown): string {
  if (typeof value !== 'string') throw new Error('pet: invalid proactive voiceHotkey')
  const trimmed = value.trim()
  if (trimmed.length > 64) throw new Error('pet: invalid proactive voiceHotkey')
  for (const ch of trimmed) {
    const code = ch.codePointAt(0) ?? 0
    if (code <= 0x1f || code === 0x7f) throw new Error('pet: invalid proactive voiceHotkey')
  }
  return trimmed
}

/**
 * Check whether an arbitrary input matches one of the four supported pet vibe presets.
 * @param value - 待检查的预设值。
 * @returns 是否为合法的 `PetVibePreset`。
 */
export function isValidVibePreset(value: unknown): value is PetVibePreset {
  return value === 'focus-silent'
    || value === 'quiet-companion'
    || value === 'normal-buddy'
    || value === 'chatty-clingy'
}
/**
 * Read effective proactive chat settings. Zero (`0`) for `dailyMaxTurns` / `dailyMaxTokens` means uncapped
 * (natural cooldown & vibe spacing only, never throttled by artificial daily caps).
 * @param profile 桌宠设定。
 * @returns 归一化后的主动搭话配置。
 */
export function proactiveChatSettings(profile: PetProfile): Required<PetProactiveChatConfig> {
  const configured = profile.proactiveChat
  const vibePreset: PetVibePreset = configured !== undefined && isValidVibePreset(configured.vibePreset)
    ? configured.vibePreset
    : 'normal-buddy'
  const enabled = vibePreset === 'focus-silent'
    ? false
    : (configured?.enabled !== false)
  const rawTurns = configured?.dailyMaxTurns
  const dailyMaxTurns = rawTurns !== undefined && Number.isSafeInteger(rawTurns) && rawTurns >= 0
    ? rawTurns
    : 0
  const rawTokens = configured?.dailyMaxTokens
  const dailyMaxTokens = rawTokens !== undefined && Number.isSafeInteger(rawTokens) && rawTokens >= 0
    ? rawTokens
    : 0
  const voiceEnabled = vibePreset === 'focus-silent'
    ? false
    : (configured?.voiceEnabled !== false)
  let voiceHotkey = DEFAULT_PET_VOICE_HOTKEY
  if (configured?.voiceHotkey !== undefined) {
    try {
      voiceHotkey = normalizeVoiceHotkey(configured.voiceHotkey)
    } catch {
      voiceHotkey = DEFAULT_PET_VOICE_HOTKEY
    }
  }
  return { enabled, vibePreset, dailyMaxTurns, dailyMaxTokens, voiceEnabled, voiceHotkey }
}
/**
 * Return a candidate pet state with an updated `PetVibePreset` in `profile.proactiveChat`.
 * @param state 原桌宠状态。
 * @param vibePreset 目标相处氛围档位。
 * @param enabled 可选显式开关（缺省时仅 `focus-silent` 设为 `false`，其余档位保留用户原有主动搭话开关）。
 * @returns 更新后的候选状态副本。
 */
export function setVibePreset(state: PetState, vibePreset: PetVibePreset, enabled?: boolean): PetState {
  if (!isValidVibePreset(vibePreset)) throw new Error('pet: invalid proactive vibe preset')
  const next = structuredClone(state)
  const prev = next.profile.proactiveChat
  const nextEnabled = enabled !== undefined
    ? enabled
    : vibePreset === 'focus-silent'
      ? false
      : prev?.vibePreset === 'focus-silent'
        ? true
        : (prev?.enabled ?? false)
  const nextVoiceEnabled = vibePreset === 'focus-silent'
    ? false
    : prev?.vibePreset === 'focus-silent'
      ? true
      : (prev?.voiceEnabled ?? true)
  next.profile = {
    ...next.profile,
    proactiveChat: {
      enabled: nextEnabled,
      vibePreset,
      voiceEnabled: nextVoiceEnabled,
      ...(prev?.voiceHotkey === undefined ? {} : { voiceHotkey: prev.voiceHotkey }),
      ...(prev?.dailyMaxTurns === undefined ? {} : { dailyMaxTurns: prev.dailyMaxTurns }),
      ...(prev?.dailyMaxTokens === undefined ? {} : { dailyMaxTokens: prev.dailyMaxTokens }),
    },
  }
  return next
}
/**
 * Normalize a transient companion mood label into a bounded safe string without control characters.
 * @param moodLabel 候选心情标签。
 * @returns 清洗后的安全心情标签；为空时返回 `undefined`。
 */
export function applyMoodLabel(moodLabel: string | undefined): string | undefined {
  if (typeof moodLabel !== 'string') return undefined
  const cleaned = stripAsciiControls(moodLabel).trim()
  if (!cleaned) return undefined
  return Array.from(cleaned).slice(0, 24).join('')
}
/**
 * Read the effective settings used to prepare a startup greeting.
 * @param profile 桌宠设定。
 * @returns 显式偏好或默认开启的启动招呼开关。
 */
export function startupGreetingSettings(profile: PetProfile): NonNullable<PetProfile['startupGreeting']> {
  const settings = profile.startupGreeting ?? { enabled: true }
  const mode = settings.mode ?? (!settings.enabled ? 'off' : profile.voiceBroadcast === false ? 'display' : 'speak')
  return { ...settings, enabled: mode !== 'off', mode }
}

const WEEKDAY_HINTS: Readonly<Record<number, readonly string[]>> = {
  0: ['周日放轻松一点～', '周末尾巴也要开开心心！'],
  1: ['新的一周慢慢热身，别给自己太大压力～', '周一元气补给已送达！'],
  5: ['周五啦，收个漂亮尾就能迎周末～', '坚持到周五啦，今天节奏轻快点！'],
  6: ['周六好心情，按自己的步调来吧～', '周末愉快，随时叫我一起玩或干活！'],
}

/**
 * 生成零模型调用的大肥鱼/桌宠本地动态启动问候。
 * @param options 宠物名称、可选当前时间、可选搭子心情标签、自定义模板与随机源。
 * @returns 无控制字符且字节有界的单句本地问候台词。
 */
export function buildStartupGreeting(options: {
  name: string
  now?: Date
  moodLabel?: string
  random?: () => number
  lines?: readonly string[]
  templates?: readonly string[]
  template?: string
  cursor?: number
}): string {
  const safeName = stripAsciiControls(options.name).trim().slice(0, 24) || '大肥鱼'
  const date = options.now ?? new Date()
  const hour = date.getHours()
  const day = date.getDay()
  const pick = <T>(items: readonly T[]): T => {
    if (options.random === undefined && options.cursor !== undefined && Number.isFinite(options.cursor)) {
      const idx = ((Math.trunc(options.cursor) % items.length) + items.length) % items.length
      const chosen = items[idx]
      if (chosen !== undefined) return chosen
    }
    const sample = options.random?.() ?? Math.random()
    const normalized = Number.isFinite(sample) && sample >= 0 && sample < 1 ? sample : 0
    const picked = items[Math.min(items.length - 1, Math.floor(normalized * items.length))]
    if (picked === undefined) throw new Error('pet greeting pool is empty')
    return picked
  }
  const periodTag: '早' | '午' | '晚' | '夜' = hour >= 5 && hour < 12
    ? '早'
    : hour >= 12 && hour < 18
      ? '午'
      : hour >= 18 && hour < 23
        ? '晚'
        : '夜'
  const periodGreeting = hour >= 5 && hour < 9
    ? '早安'
    : hour >= 9 && hour < 12
      ? '上午好'
      : hour >= 12 && hour < 14
        ? '中午好'
        : hour >= 14 && hour < 18
          ? '下午好'
          : hour >= 18 && hour < 23
            ? '晚上好'
            : '夜深啦'
  const cleanMood = (options.moodLabel ? stripAsciiControls(options.moodLabel) : '').trim().slice(0, 16)
  const rawTemplates = [
    ...(options.lines ?? []),
    ...(options.templates ?? []),
    ...(options.template === undefined ? [] : [options.template]),
  ]
  const customTemplates = rawTemplates
    .map(item => stripAsciiControls(item).trim())
    .filter(item => item.length > 0)
  if (customTemplates.length > 0) {
    const taggedMatching: string[] = []
    const untagged: string[] = []
    for (const entry of customTemplates) {
      const match = /^\[(早|午|晚|夜)\]\s*(.+)$/u.exec(entry)
      if (match) {
        if (match[1] === periodTag && match[2] !== undefined && match[2].trim().length > 0) taggedMatching.push(match[2].trim())
      } else {
        untagged.push(entry)
      }
    }
    const customPool = taggedMatching.length > 0 ? taggedMatching : untagged
    if (customPool.length > 0) {
      const chosen = pick(customPool)
      const rendered = stripAsciiControls(
        chosen
          .replaceAll('{name}', safeName)
          .replaceAll('{greeting}', periodGreeting)
          .replaceAll('{mood}', cleanMood || '平常'),
      ).trim()
      if (rendered.length > 0) return Array.from(rendered).slice(0, 80).join('')
    }
  }
  const timePool = hour >= 5 && hour < 9
    ? [`早安！${safeName}已经冒泡就位啦～`, `清晨好呀，${safeName}精神满满来陪你啦！`]
    : hour >= 9 && hour < 12
      ? [`上午好！${safeName}准备就绪，今天想先推进哪件事？`, `嗨，上午好呀～${safeName}在桌角守着你！`]
      : hour >= 12 && hour < 14
        ? [`中午好呀，记得好好吃饭休息，${safeName}陪你充充电～`, `午安！${safeName}端着小碗来打个招呼～`]
        : hour >= 14 && hour < 18
          ? [`下午好！累了就伸个懒腰，${safeName}陪你稳稳推进～`, `嗨，下午好呀～${safeName}来给你鼓鼓劲！`]
          : hour >= 18 && hour < 23
            ? [`晚上好呀，${safeName}上线陪你啦～`, `傍晚好！忙完手头的事记得歇一歇，${safeName}在这儿呢。`]
            : [`夜深啦，${safeName}揉揉眼睛陪着你，忙完早点休息哦～`, `这么晚还在呀，${safeName}安静陪你把收尾做完～`]
  const base = pick(timePool)
  const dayPool = WEEKDAY_HINTS[day]
  const dayTail = dayPool !== undefined ? ` ${pick(dayPool)}` : ''
  const combined = `${base}${dayTail}`.trim()
  return Array.from(combined).slice(0, 80).join('')
}
/**
 * Construct the default durable state of one desktop pet.
 * @returns 未启用、未绑定且无默认形态或成长阶段的初始设定。
 */
export function initialState(): PetState {
  return {
    format: 1, revision: 0, enabled: false, boundSessionId: null,
    profile: {
      name: '大肥鱼', sizePx: 462, sizePercent: 20, anchor: 'bottom-right', offsetX: 24, offsetY: 100,
      fixed: false, workEnabled: true,
      clickSound: true, notifications: true, lockScreen: false, tray: true,
      frequency: { idle: 68, turn: 5, move: 5, action: 22 },
      physics: { gravity: 1400, elasticity: 0.78, friction: 2.5, force: 1, topBounce: true,
        petCollision: true, collisionShake: true, tiltGravity: true, shakeThrow: true },
    },
    appearance: null,
    growth: { enabled: false, currentStageId: null, stages: [] }, processedGrowthEvents: [],
    placement: { x: 100, y: 100, width: 462, height: 462 },
  }
}
/**
 * Validate a persisted pet record against the current resource and field limits.
 * @param value 磁盘或变更后的完整JSON。
 * @param limits 部署预算。
 * @returns 严格验证后的format1状态。
 */
export function parseState(value: unknown, limits: PetLimits): PetState {
  const input = object(value)
  if (input.format !== 1) throw new Error('pet: unsupported format')
  const growth = object(input.growth), placement = object(input.placement)
  if (!Array.isArray(growth.stages) || growth.stages.length > limits.maxGrowthStages || !Array.isArray(input.processedGrowthEvents) || input.processedGrowthEvents.length > limits.maxGrowthEvents) throw new Error('pet: state array limit')
  const stages = growth.stages.map((item): PetGrowthStage => {
    const row = object(item)
    return {
      id: text(row.id), label: text(row.label), appearanceId: text(row.appearanceId),
      appearanceVersion: text(row.appearanceVersion),
    }
  })
  if (new Set(stages.map(row => row.id)).size !== stages.length) throw new Error('pet: duplicate stage')
  const selected = input.appearance === null ? null : object(input.appearance)
  const coordinates = ['x', 'y', 'width', 'height'].map(key => placement[key])
  if (coordinates.some(value => typeof value !== 'number' || !Number.isInteger(value) || Math.abs(value) > 0x7fffffff) || Number(placement.width) <= 0 || Number(placement.height) <= 0) throw new Error('pet: invalid placement')
  const currentStageId = nullable(growth.currentStageId)
  if (currentStageId !== null && !stages.some(row => row.id === currentStageId)) throw new Error('pet: unknown current stage')
  const events = input.processedGrowthEvents.map((item) => {
    const row = object(item)
    return { id: text(row.id, 256), targetStageId: text(row.targetStageId) }
  })
  if (new Set(events.map(row => row.id)).size !== events.length) throw new Error('pet: duplicate growth event')
  const bound = nullable(input.boundSessionId)
  const profile = input.profile === undefined ? { ...initialState().profile, sizePx: Number(placement.width) } : (() => {
    const raw = object(input.profile)
    const name = text(raw.name, 64)
    const sizePx = raw.sizePx === undefined ? Number(placement.width) : finite(raw.sizePx, 1, 0x7fffffff)
    if (!Number.isInteger(sizePx)) throw new Error('pet: invalid profile sizePx')
    const sizePercent = finite(raw.sizePercent, 1, 100)
    const anchor = raw.anchor
    if (anchor !== 'top-left' && anchor !== 'top-right' && anchor !== 'bottom-left' && anchor !== 'bottom-right') throw new Error('pet: invalid profile anchor')
    const offsetX = integer(raw.offsetX), offsetY = integer(raw.offsetY)
    const fixed = boolean(raw.fixed), workEnabled = boolean(raw.workEnabled)
    const flag = (key: string, fallback: boolean): boolean => raw[key] === undefined ? fallback : boolean(raw[key])
    const automaticWhisper = raw.automaticWhisper === undefined ? undefined : (() => {
      const input = object(raw.automaticWhisper)
      const minMinutes = integer(input.minMinutes), maxMinutes = integer(input.maxMinutes)
      if (minMinutes < 2 || maxMinutes <= minMinutes || maxMinutes > 35791) throw new Error('pet: invalid automatic whisper interval')
      return { enabled: boolean(input.enabled), minMinutes, maxMinutes }
    })()
    const proactiveChat = raw.proactiveChat === undefined ? undefined : ((): PetProactiveChatConfig => {
      const input = object(raw.proactiveChat)
      const enabled = boolean(input.enabled)
      if (!isValidVibePreset(input.vibePreset)) throw new Error('pet: invalid proactive vibe preset')
      const dailyMaxTurns = input.dailyMaxTurns === undefined ? undefined : finite(input.dailyMaxTurns, 0, 100)
      if (dailyMaxTurns !== undefined && !Number.isInteger(dailyMaxTurns)) throw new Error('pet: invalid proactive dailyMaxTurns')
      const dailyMaxTokens = input.dailyMaxTokens === undefined ? undefined : finite(input.dailyMaxTokens, 0, 100_000)
      if (dailyMaxTokens !== undefined && !Number.isInteger(dailyMaxTokens)) throw new Error('pet: invalid proactive dailyMaxTokens')
      const voiceEnabled = input.voiceEnabled === undefined ? undefined : boolean(input.voiceEnabled)
      const voiceHotkey = input.voiceHotkey === undefined ? undefined : normalizeVoiceHotkey(input.voiceHotkey)
      return {
        enabled,
        vibePreset: input.vibePreset,
        ...(dailyMaxTurns === undefined ? {} : { dailyMaxTurns }),
        ...(dailyMaxTokens === undefined ? {} : { dailyMaxTokens }),
        ...(voiceEnabled === undefined ? {} : { voiceEnabled }),
        ...(voiceHotkey === undefined ? {} : { voiceHotkey }),
      }
    })()
    const ambientSightEnabled = raw.ambientSightEnabled === undefined ? undefined : boolean(raw.ambientSightEnabled)
    const startupGreeting = raw.startupGreeting === undefined ? undefined : ((): NonNullable<PetProfile['startupGreeting']> => {
      const input = object(raw.startupGreeting)
      const enabled = boolean(input.enabled)
      const mode = input.mode
      if (mode !== undefined && mode !== 'off' && mode !== 'display' && mode !== 'speak') throw new Error('pet: invalid startup greeting mode')
      const lines = input.lines
      if (lines !== undefined && (!Array.isArray(lines) || lines.length > 20)) throw new Error('pet: invalid startup greeting lines')
      return {
        enabled: mode === undefined ? enabled : mode !== 'off',
        ...(mode === undefined ? {} : { mode }),
        ...(lines === undefined ? {} : { lines: [...new Set(lines.map((line: unknown) => text(line, 240).trim()))] }),
      }
    })()
    const clickSound = flag('clickSound', true), notifications = flag('notifications', true)
    const voiceBroadcast = raw.voiceBroadcast === undefined ? undefined : boolean(raw.voiceBroadcast)
    const lockScreen = flag('lockScreen', false), tray = flag('tray', true)
    const desktopInteraction = raw.desktopInteraction === undefined ? undefined : ((): PetDesktopInteractionConfig => {
      const cfg = object(raw.desktopInteraction)
      const desktopWatchEnabled = cfg.desktopWatchEnabled === undefined ? undefined : boolean(cfg.desktopWatchEnabled)
      const edgePeekEnabled = cfg.edgePeekEnabled === undefined ? undefined : boolean(cfg.edgePeekEnabled)
      const windowSupervisorEnabled = cfg.windowSupervisorEnabled === undefined ? undefined : boolean(cfg.windowSupervisorEnabled)
      const warehouseDir = cfg.warehouseDir === undefined ? undefined : (() => {
        if (typeof cfg.warehouseDir !== 'string' || hasAsciiControl(cfg.warehouseDir) || Buffer.byteLength(cfg.warehouseDir) > 512) {
          throw new Error('pet: invalid desktopInteraction warehouseDir')
        }
        return cfg.warehouseDir.trim()
      })()
      const organizeRules = cfg.organizeRules === undefined ? undefined : sanitizePersistedOrganizeRules(cfg.organizeRules)
      return {
        ...(desktopWatchEnabled === undefined ? {} : { desktopWatchEnabled }),
        ...(warehouseDir === undefined || warehouseDir.length === 0 ? {} : { warehouseDir }),
        ...(organizeRules === undefined ? {} : { organizeRules }),
        ...(edgePeekEnabled === undefined ? {} : { edgePeekEnabled }),
        ...(windowSupervisorEnabled === undefined ? {} : { windowSupervisorEnabled }),
      }
    })()
    const frequency = raw.frequency === undefined ? initialState().profile.frequency : (() => {
      const row = object(raw.frequency)
      return { idle: finite(row.idle, 0, 1000), turn: finite(row.turn, 0, 1000),
        move: finite(row.move, 0, 1000), action: finite(row.action, 0, 1000) }
    })()
    const physics = raw.physics === undefined ? initialState().profile.physics : (() => {
      const row = object(raw.physics)
      const flag = (key: string): boolean => boolean(row[key])
      return { gravity: finite(row.gravity, 0, 100000), elasticity: finite(row.elasticity, 0, 1), friction: finite(row.friction, 0, 100),
        force: finite(row.force, 0, 100), topBounce: flag('topBounce'), petCollision: flag('petCollision'),
        collisionShake: flag('collisionShake'), tiltGravity: flag('tiltGravity'), shakeThrow: flag('shakeThrow') }
    })()
    return { name, sizePx, sizePercent, anchor, offsetX, offsetY, fixed, workEnabled,
      ...automaticWhisper === undefined ? {} : { automaticWhisper },
      ...proactiveChat === undefined ? {} : { proactiveChat },
      ...ambientSightEnabled === undefined ? {} : { ambientSightEnabled },
      ...startupGreeting === undefined ? {} : { startupGreeting },
      ...voiceBroadcast === undefined ? {} : { voiceBroadcast },
      ...desktopInteraction === undefined ? {} : { desktopInteraction },
      clickSound, notifications, lockScreen, tray, frequency, physics,
    } as const
  })()
  const surfacedDigestIds = input.surfacedDigestIds === undefined
    ? undefined
    : (() => {
      const rawMap = object(input.surfacedDigestIds)
      const parsed: Record<string, number> = {}
      for (const [rawId, rawAt] of Object.entries(rawMap)) {
        if (rawId === '__proto__' || rawId === 'prototype' || rawId === 'constructor') {
          throw new Error('pet: invalid surfaced digest id')
        }
        const cleanId = text(rawId, 256)
        if (typeof rawAt !== 'number' || !Number.isFinite(rawAt) || rawAt < 0) {
          throw new Error('pet: invalid surfaced digest timestamp')
        }
        parsed[cleanId] = rawAt
      }
      return pruneSurfacedDigestIds(parsed)
    })()
  return {
    format: 1, revision: integer(input.revision), enabled: boolean(input.enabled), boundSessionId: bound === null ? null : SessionId(bound),
    profile,
    appearance: selected === null ? null : { id: text(selected.id), version: text(selected.version), revision: integer(selected.revision) },
    growth: { enabled: boolean(growth.enabled), currentStageId, stages }, processedGrowthEvents: events,
    placement: { x: Number(placement.x), y: Number(placement.y), width: Number(placement.width), height: Number(placement.height) },
    ...(surfacedDigestIds === undefined ? {} : { surfacedDigestIds }),
  }
}
/**
 * Apply a pet settings update to an independent candidate state.
 * @param before 已锁定的旧状态。
 * @param update owner设定变更。
 * @returns 候选状态，切形仍需渲染确认。
 */
export function updateState(before: PetState, update: PetUpdate): PetState {
  const next = structuredClone(before)
  if (update.enabled !== undefined) next.enabled = update.enabled
  if (update.boundSessionId !== undefined) next.boundSessionId = update.boundSessionId
  if (update.profile !== undefined) next.profile = { ...next.profile, ...update.profile }
  if (update.placement !== undefined) next.placement = update.placement
  if (update.growth !== undefined) next.growth = { ...next.growth, ...update.growth }
  const selectedAppearance = update.appearance
  if (selectedAppearance !== undefined) {
    next.appearance = { ...selectedAppearance, revision: (before.appearance?.revision ?? 0) + 1 }
    const matching = next.growth.stages.filter(stage => (
      stage.appearanceId === selectedAppearance.id && stage.appearanceVersion === selectedAppearance.version
    ))
    next.growth.currentStageId = update.growth?.currentStageId === null ? null
      : matching.find(stage => stage.id === before.growth.currentStageId)?.id ?? matching[0]?.id ?? null
  }
  const requestedStage = update.growth?.currentStageId !== undefined
    ? update.growth.currentStageId
    : update.growth?.stages !== undefined ? next.growth.currentStageId : undefined
  if (requestedStage !== undefined && requestedStage !== null) {
    const stage = next.growth.stages.find(row => row.id === requestedStage)
    if (!stage) throw new Error('pet: unknown stage')
    next.growth.currentStageId = requestedStage
    next.appearance = { id: stage.appearanceId, version: stage.appearanceVersion, revision: (before.appearance?.revision ?? 0) + 1 }
  }
  return next
}
