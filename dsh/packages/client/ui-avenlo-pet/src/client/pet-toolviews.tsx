/** Polished `tool.call.toolview` cards for the five `avenlo_pet_*` desktop pet tools. */
import { memo, type ReactNode } from 'react'
import type { Context } from '@deepseek-ai/cordis'
import {
  AvenloKeyValueCard,
  extractFirstTextContent,
  isPlainRecord,
  parseToolJsonObject,
  truncateInline,
  type AvenloKeyValueField,
  type AvenloKeyValueListItem,
  type AvenloToolStatus,
  type ToolTextContentBlock,
} from '@deepseek-ai/dsh-client-ui-avenlo-kit/client'
import {
  IconFlatListOutlineRegular,
  IconInfoOutlineRegular,
  IconPlayOutlineRegular,
  IconSparkleRegular,
  IconStopFillRegular,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots/client'
import { NS, type PetKey } from './locales.ts'

/** Wire names of the five desktop pet tools rendered by {@link PetToolViewCard}. */
export const PET_TOOLVIEW_NAMES = [
  'avenlo_pet_get',
  'avenlo_pet_catalog',
  'avenlo_pet_action',
  'avenlo_pet_stop',
  'avenlo_pet_grow',
] as const

/** Union of the five registered pet wire tool names. */
export type PetToolViewName = (typeof PET_TOOLVIEW_NAMES)[number]

/** Structural partial-argument reader passed by `ui-tool` on tool blocks. */
export interface PetToolArgsReaderLike {
  readonly text?: (key: string) => string | undefined
}

/** Structural runtime block passed to `'tool.call.toolview'` across preparing/start/result stages. */
export interface PetToolBlockLike {
  readonly kind?: string
  readonly phase?: 'preparing' | 'start'
  readonly name?: string
  readonly args?: PetToolArgsReaderLike
  readonly argsRaw?: string
  readonly call?: { readonly name?: string; readonly argsRaw?: string } | null
  readonly content?: readonly ToolTextContentBlock[]
  readonly isError?: boolean
  readonly error?: { readonly name?: string; readonly code?: string; readonly reason?: string } | undefined
}

/** Structural runtime props supplied by `ui-tool` and `locale` to {@link PetToolViewCard}. */
export interface PetToolViewCardProps {
  readonly useDisclosure: () => { readonly expanded: boolean; readonly toggle: () => void }
  readonly callId: string
  readonly toolName: string
  readonly phase: 'preparing' | 'start' | 'result'
  readonly block: PetToolBlockLike
  readonly inspect?: (() => void) | undefined
  readonly t: TranslateNS<typeof NS>
}

interface CardPresentation {
  readonly icon: ReactNode
  readonly title: string
  readonly summary?: string | undefined
  readonly status: AvenloToolStatus
  readonly statusLabel: string
  readonly fields?: readonly AvenloKeyValueField[] | undefined
  readonly items?: readonly AvenloKeyValueListItem[] | undefined
  readonly errorText?: string | undefined
}

const STATUS_LOCALE_KEYS: Readonly<Record<AvenloToolStatus, PetKey>> = {
  preparing: 'petToolPreparing',
  running: 'petToolRunning',
  done: 'petToolDone',
  error: 'petToolError',
  stopped: 'petToolStopped',
}

const POOL_LOCALE_KEYS: Readonly<Record<string, PetKey>> = {
  idle: 'petToolPoolIdle', turn: 'petToolPoolTurn', move: 'petToolPoolMove',
  drag: 'petToolPoolDrag', click: 'petToolPoolClick', category: 'petToolPoolCategory',
  event: 'petToolPoolEvent', sleep: 'petToolPoolSleep', baifan: 'petToolPoolBaifan',
}

const PLAYBACK_STATUS_MAP: Readonly<Record<string, { readonly status: AvenloToolStatus; readonly key: PetKey }>> = {
  ended: { status: 'done', key: 'petToolDeliveryEnded' },
  playing: { status: 'done', key: 'petToolDeliveryPlaying' },
  accepted: { status: 'done', key: 'petToolDeliveryAccepted' },
  cancelled: { status: 'stopped', key: 'petToolDeliveryCancelled' },
  failed: { status: 'error', key: 'petToolDeliveryFailed' },
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

function resolveLifecycleStatus(phase: PetToolViewCardProps['phase'], block: PetToolBlockLike): AvenloToolStatus {
  if (phase === 'preparing') return 'preparing'
  if (phase === 'start') return 'running'
  if (block.error?.code === 'interrupted') return 'stopped'
  if (block.isError === true) return 'error'
  return 'done'
}

function readArgField(block: PetToolBlockLike, key: string): string | undefined {
  const fromReader = nonEmptyString(block.args?.text?.(key))
  if (fromReader !== undefined) return fromReader
  const raw = typeof block.argsRaw === 'string' ? block.argsRaw : block.call?.argsRaw
  if (typeof raw !== 'string') return undefined
  const parsed = parseToolJsonObject(raw)
  return parsed === null ? undefined : nonEmptyString(parsed[key])
}

const UUID_RE = /(?<![0-9a-f])[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?![0-9a-f])/giu
const HEX64_RE = /(?<![0-9a-f])[0-9a-f]{64}(?![0-9a-f])/giu

function sanitizeErrorFragment(raw: string): string | undefined {
  const trimmed = raw.trim()
  if (trimmed.length === 0 || trimmed.startsWith('{') || trimmed.startsWith('[')) return undefined
  const cleaned = trimmed.replace(UUID_RE, '').replace(HEX64_RE, '').replace(/\s+/gu, ' ').trim()
  return cleaned.length > 0 ? truncateInline(cleaned, 240) : undefined
}

function extractCleanError(block: PetToolBlockLike, fallback: string): string {
  const reason = nonEmptyString(block.error?.reason)
  if (reason !== undefined) {
    const cleanReason = sanitizeErrorFragment(reason)
    if (cleanReason !== undefined) return cleanReason
  }
  const rawText = nonEmptyString(extractFirstTextContent(block.content))
  if (rawText === undefined) return fallback
  const parsed = parseToolJsonObject(rawText)
  if (parsed !== null) {
    const nested = nonEmptyString(parsed.reason) ?? nonEmptyString(parsed.message) ?? nonEmptyString(parsed.error)
    if (nested === undefined) return fallback
    return sanitizeErrorFragment(nested) ?? fallback
  }
  return sanitizeErrorFragment(rawText) ?? fallback
}

function resolveCurrentStageLabel(growthValue: unknown): string | undefined {
  if (!isPlainRecord(growthValue)) return undefined
  const currentId = nonEmptyString(growthValue.currentStageId)
  if (currentId === undefined || !Array.isArray(growthValue.stages)) return undefined
  for (const entry of growthValue.stages) {
    if (!isPlainRecord(entry) || nonEmptyString(entry.id) !== currentId) continue
    const label = nonEmptyString(entry.label)
    if (label !== undefined) return truncateInline(label, 64)
  }
  return undefined
}

function buildGetPresentation(
  status: AvenloToolStatus,
  payload: Record<string, unknown> | null,
  errorText: string | undefined,
  t: TranslateNS<typeof NS>,
): CardPresentation {
  const icon = <IconInfoOutlineRegular size={14} />
  const title = t('petToolGetTitle')
  const statusLabel = t(STATUS_LOCALE_KEYS[status])
  if (status !== 'done' || payload === null) return { icon, title, status, statusLabel, errorText }

  const profile = isPlainRecord(payload.profile) ? payload.profile : null
  const petName = profile === null ? undefined : nonEmptyString(profile.name)
  const stageLabel = resolveCurrentStageLabel(payload.growth)
  const appearance = isPlainRecord(payload.appearance) ? payload.appearance : null
  const actionCount = appearance !== null && Array.isArray(appearance.actions) ? appearance.actions.length : 0
  let appearanceSummary = t('noAppearance')
  if (appearance !== null) {
    const rawId = nonEmptyString(appearance.id)
    const kind = rawId === 'builtin' || rawId === 'dafeiyu' ? t('petToolAppearanceBuiltin') : t('petToolAppearanceCustom')
    appearanceSummary = t('petToolAppearanceSummary', { kind, count: actionCount })
  }

  const fields: AvenloKeyValueField[] = []
  if (petName !== undefined) fields.push({ label: t('petToolFieldName'), value: truncateInline(petName, 64) })
  fields.push({ label: t('petToolFieldStage'), value: stageLabel ?? t('growthOff') })
  fields.push({ label: t('petToolFieldAppearance'), value: appearanceSummary })
  if (isPlainRecord(payload.renderer) && typeof payload.renderer.ready === 'boolean') {
    fields.push({ label: t('petToolFieldStatus'), value: payload.renderer.ready ? t('ready') : t('offline') })
  }

  const summaryParts: string[] = []
  if (petName !== undefined) summaryParts.push(truncateInline(petName, 36))
  if (stageLabel !== undefined) summaryParts.push(stageLabel)
  else if (appearance !== null) summaryParts.push(t('petToolActionCount', { count: actionCount }))
  return { icon, title, summary: summaryParts.length > 0 ? summaryParts.join(' · ') : undefined, status, statusLabel, fields }
}

function buildCatalogPresentation(
  status: AvenloToolStatus,
  payload: Record<string, unknown> | null,
  errorText: string | undefined,
  t: TranslateNS<typeof NS>,
): CardPresentation {
  const icon = <IconFlatListOutlineRegular size={14} />
  const title = t('petToolCatalogTitle')
  const statusLabel = t(STATUS_LOCALE_KEYS[status])
  if (status !== 'done' || payload === null) return { icon, title, status, statusLabel, errorText }

  const rawActions = Array.isArray(payload.actions) ? payload.actions : []
  const groups = new Map<string, Set<string>>()
  let totalCount = 0
  for (const entry of rawActions) {
    if (!isPlainRecord(entry)) continue
    const actionName = nonEmptyString(entry.name)
    if (actionName === undefined) continue
    const category = nonEmptyString(entry.category)
    const pool = nonEmptyString(entry.pool)
    const poolKey = pool === undefined ? undefined : POOL_LOCALE_KEYS[pool]
    const groupLabel = category ?? t(poolKey ?? 'petToolPoolOther')
    let names = groups.get(groupLabel)
    if (names === undefined) {
      names = new Set<string>()
      groups.set(groupLabel, names)
    }
    if (!names.has(actionName)) {
      totalCount += 1
      names.add(actionName)
    }
  }

  const summary = totalCount > 0 ? t('petToolActionCount', { count: totalCount }) : t('petToolCatalogEmpty')
  const items: AvenloKeyValueListItem[] = []
  for (const [groupLabel, names] of groups.entries()) {
    items.push({
      title: truncateInline(groupLabel, 48),
      meta: t('webActionPickerCount', { count: names.size }),
      detail: truncateInline([...names].join(' · '), 160),
    })
  }
  return { icon, title, summary, status, statusLabel, items }
}

function buildActionPresentation(
  status: AvenloToolStatus,
  block: PetToolBlockLike,
  payload: Record<string, unknown> | null,
  errorText: string | undefined,
  t: TranslateNS<typeof NS>,
): CardPresentation {
  const icon = <IconPlayOutlineRegular size={14} />
  const rawName = readArgField(block, 'name') ?? (payload === null ? undefined : nonEmptyString(payload.name))
  const actionName = rawName === undefined ? undefined : truncateInline(rawName, 48)
  const title = actionName === undefined ? t('petToolActionTitle') : t('petToolActionTitleNamed', { name: actionName })
  if (status !== 'done' || payload === null) {
    return { icon, title, status, statusLabel: t(STATUS_LOCALE_KEYS[status]), errorText }
  }

  const playbackStatus = nonEmptyString(payload.status)
  const mapped = playbackStatus === undefined ? undefined : PLAYBACK_STATUS_MAP[playbackStatus]
  const nextStatus: AvenloToolStatus = mapped === undefined ? 'done' : mapped.status
  const deliveryLabel = t(mapped === undefined ? 'petToolDone' : mapped.key)
  const rawReason = nonEmptyString(payload.reason)
  const cleanReason = rawReason === undefined ? undefined : truncateInline(rawReason, 160)
  const nextErrorText = nextStatus === 'error' ? (cleanReason ?? t('actionFailed')) : undefined

  const fields: AvenloKeyValueField[] = []
  if (actionName !== undefined) fields.push({ label: t('petToolFieldAction'), value: actionName })
  fields.push({ label: t('petToolFieldDelivery'), value: deliveryLabel })
  if (cleanReason !== undefined && nextStatus !== 'error') {
    fields.push({ label: t('petToolFieldNote'), value: cleanReason })
  }
  return { icon, title, status: nextStatus, statusLabel: deliveryLabel, fields, errorText: nextErrorText }
}

function buildStopPresentation(
  status: AvenloToolStatus,
  rawText: string,
  payload: Record<string, unknown> | null,
  errorText: string | undefined,
  t: TranslateNS<typeof NS>,
): CardPresentation {
  const icon = <IconStopFillRegular size={14} />
  const title = t('petToolStopTitle')
  if (status !== 'done') return { icon, title, status, statusLabel: t(STATUS_LOCALE_KEYS[status]), errorText }
  const stoppedName = payload === null ? undefined : nonEmptyString(payload.name)
  let summary: string | undefined
  if (stoppedName !== undefined) summary = truncateInline(stoppedName, 40)
  else if (rawText.trim() === 'null') summary = t('petToolStopIdle')
  return { icon, title, summary, status, statusLabel: t('petToolStopDone') }
}

function buildGrowPresentation(
  status: AvenloToolStatus,
  payload: Record<string, unknown> | null,
  errorText: string | undefined,
  t: TranslateNS<typeof NS>,
): CardPresentation {
  const icon = <IconSparkleRegular size={14} />
  const title = t('petToolGrowTitle')
  const statusLabel = t(STATUS_LOCALE_KEYS[status])
  if (status !== 'done' || payload === null) return { icon, title, status, statusLabel, errorText }

  const profile = isPlainRecord(payload.profile) ? payload.profile : null
  const petName = profile === null ? undefined : nonEmptyString(profile.name)
  const stageLabel = resolveCurrentStageLabel(payload.growth)
  const pending = isPlainRecord(payload.pendingAppearance)
  const stageCount = isPlainRecord(payload.growth) && Array.isArray(payload.growth.stages)
    ? payload.growth.stages.length
    : undefined

  let summary = t('petToolGrowUpdated')
  if (stageLabel !== undefined) {
    summary = pending
      ? t('petToolGrowPreparingStage', { stage: stageLabel })
      : t('petToolGrowToStage', { stage: stageLabel })
  }

  const fields: AvenloKeyValueField[] = []
  if (petName !== undefined) fields.push({ label: t('petToolFieldName'), value: truncateInline(petName, 64) })
  fields.push({ label: t('petToolFieldResultStage'), value: stageLabel ?? t('growthOff') })
  fields.push({ label: t('petToolFieldTransition'), value: pending ? t('petToolGrowPreparing') : t('petToolGrowApplied') })
  if (stageCount !== undefined && stageCount > 0) {
    fields.push({ label: t('petToolFieldStageCount'), value: t('petToolStageCount', { count: stageCount }) })
  }
  return { icon, title, summary, status, statusLabel, fields }
}

/**
 * Render one compact, user-friendly chat tool card for `avenlo_pet_get`, `avenlo_pet_catalog`,
 * `avenlo_pet_action`, `avenlo_pet_stop`, or `avenlo_pet_grow`, strictly stripping internal IDs,
 * revisions, scheduler weights, and raw JSON payloads.
 * @param props - Tool call stage props, disclosure hook, inspector callback, and localized copy.
 * @returns Memoized structured pet tool card element.
 */
export const PetToolViewCard = memo(function PetToolViewCard(props: PetToolViewCardProps) {
  const { expanded, toggle } = props.useDisclosure()
  const { toolName, phase, block, inspect, t } = props
  const baseStatus = resolveLifecycleStatus(phase, block)
  const rawText = phase === 'result' ? extractFirstTextContent(block.content) : ''
  const payload = phase === 'result' && baseStatus === 'done' ? parseToolJsonObject(rawText) : null
  const errorText = baseStatus === 'error' ? extractCleanError(block, t('petToolErrorFallback')) : undefined

  let presentation: CardPresentation
  if (toolName === 'avenlo_pet_get') presentation = buildGetPresentation(baseStatus, payload, errorText, t)
  else if (toolName === 'avenlo_pet_catalog') presentation = buildCatalogPresentation(baseStatus, payload, errorText, t)
  else if (toolName === 'avenlo_pet_action') presentation = buildActionPresentation(baseStatus, block, payload, errorText, t)
  else if (toolName === 'avenlo_pet_stop') presentation = buildStopPresentation(baseStatus, rawText, payload, errorText, t)
  else presentation = buildGrowPresentation(baseStatus, payload, errorText, t)

  return (
    <AvenloKeyValueCard
      toolName={toolName}
      icon={presentation.icon}
      title={presentation.title}
      summary={presentation.summary}
      status={presentation.status}
      statusLabel={presentation.statusLabel}
      fields={presentation.fields}
      items={presentation.items}
      errorText={presentation.errorText}
      inspect={inspect}
      inspectLabel={t('petToolInspect')}
      open={expanded}
      onToggle={toggle}
    />
  )
})

/**
 * Register all five `avenlo_pet_*` wire names on the Cordis keyed slot `'tool.call.toolview'`.
 * @param ctx - Scoped Client Cordis context owning `slots`.
 */
export function registerPetToolViews(ctx: Context): void {
  const slotInject = Reflect.get(ctx.slots, 'inject')
  const slotRegister = Reflect.get(ctx.slots, 'register')
  if (typeof slotInject !== 'function' || typeof slotRegister !== 'function') return
  Reflect.apply(slotInject, ctx.slots, [
    'tool.call.toolview',
    function* () {
      for (const key of PET_TOOLVIEW_NAMES) {
        yield Reflect.apply(slotRegister, ctx.slots, [
          { name: 'tool.call.toolview', key, locale: NS },
          PetToolViewCard,
        ])
      }
    },
  ])
}
