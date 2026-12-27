/** Dedicated `tool.call.toolview` cards for the 11 Avenlo observation tools and `avenlo_voice_hangup`. */
import { memo, useCallback, useMemo, type ReactNode } from 'react'
import {
  AvenloKeyValueCard, AvenloScriptCard, AvenloVisualCaptureCard, extractFirstTextContent,
  extractImageAttachments, isPlainRecord, parseToolJsonObject, truncateInline,
  type AvenloKeyValueField, type AvenloKeyValueListItem, type AvenloToolStatus,
  type AvenloVisualBadge, type AvenloVisualImageSource,
} from '@deepseek-ai/dsh-client-ui-avenlo-kit/client'
import type {
  MessageImageLoader, PreparingToolCall, StartedToolCall, ToolResultNode,
} from '@deepseek-ai/dsh-client-ui-conversation/client'
import {
  IconBrowseOutlineRegular, IconCodeOutlineRegular, IconCursorOutlineRegular, IconLayersOutlineRegular,
  IconPlayOutlineRegular, IconRemoteConnectionOutlineRegular, IconSaveOutlineRegular,
  IconScreenshotOutlineRegular, IconSearchOutlineRegular, IconShieldOutlineRegular,
  IconSkillOutlineRegular, IconWindowOutlineRegular, type IconProps,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { NS } from './locales.ts'
import type { ObservationToolViewKey } from './observation-toolview-locales.ts'

/** Wire tool names registered by `@deepseek-ai/dsh-client-ui-avenlo-observation` on `'tool.call.toolview'`. */
export const OBSERVATION_TOOLVIEW_NAMES = [
  'avenlo_observe_screen', 'avenlo_observe_zoom', 'avenlo_observe_act', 'avenlo_observe_ptc',
  'avenlo_observe_windows', 'avenlo_observe_clear', 'avenlo_browser_act', 'avenlo_observe_list_skills',
  'avenlo_observe_save_skill', 'avenlo_observe_replay_skill', 'avenlo_observe_l1', 'avenlo_voice_hangup',
] as const

/** Union of all 12 wire tool names rendered by {@link ObservationToolView}. */
export type ObservationToolName = (typeof OBSERVATION_TOOLVIEW_NAMES)[number]

/** Disclosure hook signature provided by `ui-tool` to every `tool.call.toolview` entry. */
export type ObservationToolUseDisclosure = () => {
  readonly expanded: boolean
  readonly setExpanded: (open: boolean) => void
  readonly toggle: () => void
}

/** Complete props supplied to {@link ObservationToolView} via Cordis keyed slot `'tool.call.toolview'`. */
export type ObservationToolViewProps = {
  readonly useDisclosure: ObservationToolUseDisclosure
  readonly callId: string
  readonly toolName: string
  readonly cwd?: string | undefined
  readonly home?: string | undefined
  readonly loadImage?: MessageImageLoader | undefined
  readonly inspect?: (() => void) | undefined
} & (
  | { readonly phase: 'preparing'; readonly block: PreparingToolCall }
  | { readonly phase: 'start'; readonly block: StartedToolCall }
  | { readonly phase: 'result'; readonly block: ToolResultNode }
) & PropsLocale<typeof NS>

type TranslateFn = (key: ObservationToolViewKey, params?: Record<string, string | number>) => string
type ImageAttachmentParam = Parameters<MessageImageLoader>[0]

interface ParsedToolContext {
  readonly props: ObservationToolViewProps
  readonly status: AvenloToolStatus
  readonly args: Record<string, unknown> | null
  readonly resultObj: Record<string, unknown> | null
  readonly images: readonly AvenloVisualImageSource[]
  readonly t: TranslateFn
}

interface VisualCardModel {
  readonly title: string
  readonly summary?: string | undefined
  readonly badges?: readonly AvenloVisualBadge[] | undefined
  readonly fields?: readonly AvenloKeyValueField[] | undefined
}

interface KeyValueCardModel {
  readonly title: string
  readonly summary?: string | undefined
  readonly fields?: readonly AvenloKeyValueField[] | undefined
  readonly items?: readonly AvenloKeyValueListItem[] | undefined
  readonly note?: string | undefined
}

const IMAGE_MEDIA_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif'])
const VISUAL_TOOL_NAMES = new Set(['avenlo_observe_screen', 'avenlo_observe_zoom', 'avenlo_observe_act'])
const MAX_VISIBLE_WINDOWS = 12
const MAX_PTC_OUTPUT_CHARS = 1200
const PTC_EMPTY_SENTINEL_RE = /^\(avenlo_observe_ptc\s[^)]+\)$/u
const UUID_RE = /(?<![0-9a-f])[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?![0-9a-f])/giu
const HEX64_RE = /(?<![0-9a-f])[0-9a-f]{64}(?![0-9a-f])/giu

const ICON_COMPONENTS: Readonly<Record<string, (props: IconProps) => ReactNode>> = {
  avenlo_observe_screen: IconScreenshotOutlineRegular, avenlo_observe_zoom: IconSearchOutlineRegular,
  avenlo_observe_act: IconCursorOutlineRegular, avenlo_observe_ptc: IconCodeOutlineRegular,
  avenlo_observe_windows: IconWindowOutlineRegular, avenlo_observe_clear: IconShieldOutlineRegular,
  avenlo_browser_act: IconBrowseOutlineRegular, avenlo_observe_list_skills: IconSkillOutlineRegular,
  avenlo_observe_save_skill: IconSaveOutlineRegular, avenlo_observe_replay_skill: IconPlayOutlineRegular,
  avenlo_observe_l1: IconLayersOutlineRegular, avenlo_voice_hangup: IconRemoteConnectionOutlineRegular,
}

const ACTION_VERB_KEYS: ReadonlyMap<string, ObservationToolViewKey> = new Map([
  ['click', 'toolActClick'], ['double_click', 'toolActDoubleClick'], ['triple_click', 'toolActTripleClick'],
  ['hover', 'toolActHover'], ['mouse_move', 'toolActHover'], ['drag', 'toolActDrag'], ['scroll', 'toolActScroll'],
  ['type_text', 'toolActTypeText'], ['press_key', 'toolActPressKey'], ['hotkey', 'toolActHotkey'],
  ['invoke_element', 'toolActInvokeElement'], ['set_value', 'toolActSetValue'], ['wait', 'toolActWait'],
  ['open_url', 'toolActOpenUrl'], ['annotate', 'toolActAnnotate'],
])

const BROWSER_VERB_KEYS: Readonly<Record<string, ObservationToolViewKey>> = {
  get_browser_state: 'toolBrowserState', browser_navigate: 'toolBrowserNavigate',
  browser_click: 'toolBrowserClick', browser_type: 'toolBrowserType',
  browser_dialog: 'toolBrowserDialog', browser_set_input_files: 'toolBrowserFiles',
  browser_download: 'toolBrowserDownload', browser_pointer: 'toolBrowserPointer',
  browser_prepare: 'toolBrowserPrepare',
}

const PAGE_ACTION_KEYS: Readonly<Record<string, ObservationToolViewKey>> = {
  new: 'toolBrowserTabNew', switch: 'toolBrowserTabSwitch', close: 'toolBrowserTabClose',
}

const L1_OP_KEYS: ReadonlyMap<string, ObservationToolViewKey> = new Map([
  ['read_range', 'toolL1OpReadRange'], ['list_sheets', 'toolL1OpListSheets'], ['get_workbook_info', 'toolL1OpWorkbookInfo'],
  ['set_cell_value', 'toolL1OpSetCell'], ['write_range', 'toolL1OpWriteRange'], ['save_workbook', 'toolL1OpSaveWorkbook'],
  ['read_document_text', 'toolL1OpReadDoc'], ['get_document_info', 'toolL1OpDocInfo'], ['insert_document_text', 'toolL1OpInsertDoc'],
  ['save_document', 'toolL1OpSaveDoc'], ['export_pdf', 'toolL1OpExportPdf'], ['save_as_overwrite', 'toolL1OpSaveAs'],
])

const STATUS_LABEL_KEYS: Readonly<Partial<Record<AvenloToolStatus, ObservationToolViewKey>>> = {
  preparing: 'toolStatusPreparing', running: 'toolStatusRunning',
  stopped: 'toolStatusStopped', error: 'toolStatusError',
}

const L1_APP_LITERALS: Readonly<Record<string, string>> = {
  excel: 'Excel', word: 'Word', powerpoint: 'PowerPoint', ppt: 'PowerPoint',
}
const L1_APP_KEYS: Readonly<Record<string, ObservationToolViewKey>> = {
  wps_et: 'toolL1AppWpsSpreadsheets', wps_writer: 'toolL1AppWpsWriter', wps_wpp: 'toolL1AppWpsPresentation',
}

function readStr(obj: Record<string, unknown> | null, ...keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const val = obj?.[key]
    if (typeof val === 'string' && val.trim().length > 0) return val.trim()
  }
  return undefined
}

function readNum(obj: Record<string, unknown> | null, ...keys: readonly string[]): number | undefined {
  for (const key of keys) {
    const val = obj?.[key]
    if (typeof val === 'number' && Number.isFinite(val)) return val
  }
  return undefined
}

function readBool(obj: Record<string, unknown> | null, ...keys: readonly string[]): boolean | undefined {
  for (const key of keys) {
    const val = obj?.[key]
    if (typeof val === 'boolean') return val
  }
  return undefined
}

function readRec(obj: Record<string, unknown> | null, key: string): Record<string, unknown> | null {
  return obj !== null && isPlainRecord(obj[key]) ? obj[key] : null
}

function readStrings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string' && item.length > 0) : []
}

function pushField(out: AvenloKeyValueField[], label: string, value: string | undefined, mono?: boolean): void {
  if (value !== undefined && value.length > 0) out.push({ label, value, mono })
}

function readPartialArg(props: ObservationToolViewProps, ...keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const val = props.block.args.text(key)
    if (typeof val === 'string' && val.length > 0) return val
  }
  return undefined
}

function readCallArgs(props: ObservationToolViewProps): Record<string, unknown> | null {
  if (props.phase === 'start') return parseToolJsonObject(props.block.argsRaw)
  if (props.phase === 'result' && props.block.call !== null) return parseToolJsonObject(props.block.call.argsRaw)
  return null
}

function readArgText(
  props: ObservationToolViewProps,
  args: Record<string, unknown> | null,
  ...keys: readonly string[]
): string | undefined {
  return readStr(args, ...keys) ?? readPartialArg(props, ...keys)?.trim()
}

function resolveStatus(props: ObservationToolViewProps): AvenloToolStatus {
  if (props.phase === 'preparing') return 'preparing'
  if (props.phase === 'start') return 'running'
  if (props.block.error?.code === 'interrupted') return 'stopped'
  return props.block.isError ? 'error' : 'done'
}

function sanitizeVisibleText(raw: string): string {
  return raw
    .replace(/<\/?spoken>/giu, '')
    .replace(/警告：uiTree[^\n]*/gu, '')
    .replace(/untrusted external desktop UI content[^\n]*/giu, '')
    .trim()
}

function truncateMultiline(raw: string, maxChars: number): string {
  const clean = sanitizeVisibleText(raw)
  if (clean.length <= maxChars) return clean
  let end = maxChars - 1
  const lastUnit = clean.charCodeAt(end - 1)
  if (lastUnit >= 0xD800 && lastUnit <= 0xDBFF) end -= 1
  return `${clean.slice(0, end).trimEnd()}…`
}

function sanitizeErrorText(raw: string): string | undefined {
  const visible = sanitizeVisibleText(raw)
  if (visible.length === 0 || visible.startsWith('{') || visible.startsWith('[')) return undefined
  const stripped = visible
    .replace(UUID_RE, '')
    .replace(HEX64_RE, '')
    .replace(/\s+/gu, ' ')
    .trim()
  return stripped.length > 0 ? truncateInline(stripped, 240) : undefined
}

function resolveErrorText(
  props: ObservationToolViewProps,
  status: AvenloToolStatus,
  resultObj: Record<string, unknown> | null,
  rawText: string,
  t: TranslateFn,
): string | undefined {
  if (status !== 'error' || props.phase !== 'result') return undefined
  const reason = props.block.error?.reason
  if (typeof reason === 'string') {
    const cleanReason = sanitizeErrorText(reason)
    if (cleanReason !== undefined) return cleanReason
  }
  const fromJson = readStr(resultObj, 'error', 'message')
  if (fromJson !== undefined) {
    const cleanFromJson = sanitizeErrorText(fromJson)
    if (cleanFromJson !== undefined) return cleanFromJson
  }
  if (resultObj === null) {
    const cleanRaw = sanitizeErrorText(rawText)
    if (cleanRaw !== undefined) return cleanRaw
  }
  return t('toolErrorFallback')
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0
}

function readArrayLength(...values: readonly unknown[]): number | undefined {
  for (const value of values) {
    if (Array.isArray(value)) return value.length
  }
  return undefined
}

function extractAttachmentRefMap(content: readonly unknown[] | undefined): ReadonlyMap<string, ImageAttachmentParam> {
  const map = new Map<string, ImageAttachmentParam>()
  for (const part of content ?? []) {
    if (!isPlainRecord(part) || part.type !== 'image' || !isPlainRecord(part.attachment)) continue
    const att = part.attachment
    const id = readStr(att, 'attachmentId')
    const mediaType = typeof att.mediaType === 'string' && IMAGE_MEDIA_TYPES.has(att.mediaType)
      ? (att.mediaType as ImageAttachmentParam['mediaType']) : undefined
    const { bytes, width, height } = att
    if (
      id === undefined
      || mediaType === undefined
      || !isPositiveInteger(bytes)
      || !isPositiveInteger(width)
      || !isPositiveInteger(height)
    ) continue
    const orig = isPlainRecord(att.originalDimensions)
      && typeof att.originalDimensions.width === 'number' && typeof att.originalDimensions.height === 'number'
      ? { width: att.originalDimensions.width, height: att.originalDimensions.height } : undefined
    map.set(id, {
      attachmentId: id as ImageAttachmentParam['attachmentId'],
      mediaType,
      bytes,
      width,
      height,
      ...(typeof att.name === 'string' ? { name: att.name } : {}),
      ...(orig === undefined ? {} : { originalDimensions: orig }),
    })
  }
  return map
}

function formatTargetLabel(raw: string | undefined, t: TranslateFn): string | undefined {
  if (raw === undefined || raw.length === 0) return undefined
  if (raw === 'screen') return t('toolTargetPrimaryScreen')
  if (raw === 'screen:all') return t('toolTargetAllScreens')
  const match = /^screen:(\d+)$/u.exec(raw)
  return match?.[1] !== undefined ? t('toolTargetDisplayN', { index: match[1] }) : truncateInline(raw, 60)
}

function formatDimensions(resultObj: Record<string, unknown> | null, images: readonly AvenloVisualImageSource[]): string | undefined {
  const geom = readRec(resultObj, 'captureGeometry')
  const w = readNum(geom, 'outputWidth') ?? images[0]?.width
  const h = readNum(geom, 'outputHeight') ?? images[0]?.height
  return w !== undefined && h !== undefined ? `${String(Math.round(w))} × ${String(Math.round(h))}` : undefined
}

function countUiTreeElements(resultObj: Record<string, unknown> | null): number {
  const uiTree = readRec(resultObj, 'uiTree')
  if (uiTree === null) return 0
  if (Array.isArray(uiTree.elements) && uiTree.elements.length > 0) return uiTree.elements.length
  if (Array.isArray(uiTree.elementsCompact) && uiTree.elementsCompact.length > 0) return uiTree.elementsCompact.length
  return Array.isArray(uiTree.added) ? uiTree.added.length : 0
}

function formatActVerb(action: string | undefined, stepCount: number | undefined, t: TranslateFn): string | undefined {
  if (action === undefined) return undefined
  if (action === 'batch') return stepCount !== undefined && stepCount > 0 ? t('toolActBatch', { count: stepCount }) : t('toolObserveActTitle')
  const key = ACTION_VERB_KEYS.get(action)
  return key !== undefined ? t(key) : truncateInline(action, 32)
}

function formatBrowserVerb(toolName: string | undefined, subArgs: Record<string, unknown> | null, t: TranslateFn): string | undefined {
  if (toolName === undefined) return undefined
  if (toolName === 'page') return t(PAGE_ACTION_KEYS[readStr(subArgs, 'action') ?? ''] ?? 'toolBrowserTabList')
  const key = BROWSER_VERB_KEYS[toolName]
  return key !== undefined ? t(key) : truncateInline(toolName, 40)
}

function formatL1AppTarget(raw: string | undefined, t: TranslateFn): string | undefined {
  if (raw === undefined) return undefined
  const lower = raw.toLowerCase()
  const literal = L1_APP_LITERALS[lower]
  if (literal !== undefined) return literal
  const key = L1_APP_KEYS[lower]
  return key !== undefined ? t(key) : truncateInline(raw, 40)
}

function formatL1ResultSummary(resultObj: Record<string, unknown> | null, t: TranslateFn): string | undefined {
  if (resultObj === null) return undefined
  if (resultObj.lane === 'gui_fallback') return t('toolL1GuiFallback')
  const data = readRec(readRec(resultObj, 'result'), 'data')
  if (data === null) return undefined
  const sheets = readStrings(data.sheets).slice(0, 5)
  if (sheets.length > 0) return truncateInline(sheets.join(', '), 100)
  const text = readStr(data, 'text', 'value', 'outputPath', 'workbookName', 'documentName')
  if (text !== undefined) return truncateInline(text, 100)
  if (Array.isArray(data.values)) {
    return `${String(data.values.length)} × ${String(Array.isArray(data.values[0]) ? data.values[0].length : 0)}`
  }
  return undefined
}

function formatL1Operation(rawOp: string | undefined, t: TranslateFn): string | undefined {
  if (rawOp === undefined) return undefined
  const opKey = L1_OP_KEYS.get(rawOp)
  if (opKey !== undefined) return t(opKey)
  return truncateInline(rawOp, 48)
}

function formatSkillDetail(params: readonly string[], desc: string | undefined, t: TranslateFn): string | undefined {
  if (params.length > 0) return t('toolSkillParamsList', { params: params.join(', ') })
  if (desc !== undefined) return truncateInline(desc, 100)
  return undefined
}

function formatVoiceHangupSummary(
  status: AvenloToolStatus,
  noActiveCall: boolean,
  isImmediate: boolean,
  t: TranslateFn,
): string | undefined {
  if (status === 'error' || status === 'stopped') return undefined
  if (noActiveCall) return t('toolVoiceHangupNoActiveCall')
  if (isImmediate) return t('toolVoiceHangupImmediate')
  return t('toolVoiceHangupAfterFarewell')
}

function joinSummary(...parts: readonly (string | undefined)[]): string | undefined {
  const valid = parts.filter((part): part is string => part !== undefined && part.length > 0)
  return valid.length > 0 ? truncateInline(valid.join(' · '), 72) : undefined
}

function buildVisualCardModel({ props, args, resultObj, images, t }: ParsedToolContext): VisualCardModel {
  if (props.toolName === 'avenlo_observe_screen') {
    const activeWin = readRec(resultObj, 'activeWindow')
    const winTitle = readStr(activeWin, 'title')
    const targetLabel = formatTargetLabel(readStr(resultObj, 'target') ?? readArgText(props, args, 'target'), t)
    const badges: AvenloVisualBadge[] = []
    if (readBool(resultObj, 'somAnnotated') === true) badges.push({ label: t('toolBadgeSom'), tone: 'accent' })
    const uiaCount = countUiTreeElements(resultObj)
    if (uiaCount > 0) badges.push({ label: t('toolBadgeUiaCount', { count: uiaCount }), tone: 'neutral' })
    const ocrCount = Array.isArray(resultObj?.ocrLines) ? resultObj.ocrLines.length : 0
    if (ocrCount > 0) badges.push({ label: t('toolBadgeOcrCount', { count: ocrCount }), tone: 'neutral' })
    if (readBool(resultObj, 'screenshotUnchanged') === true) badges.push({ label: t('toolBadgeUnchanged'), tone: 'neutral' })
    const fields: AvenloKeyValueField[] = []
    pushField(fields, t('toolFieldWindow'), winTitle !== undefined ? truncateInline(winTitle, 100) : undefined)
    pushField(fields, t('toolFieldApp'), readStr(activeWin, 'processName'))
    if (winTitle === undefined) pushField(fields, t('toolFieldTarget'), targetLabel)
    pushField(fields, t('toolFieldDimensions'), formatDimensions(resultObj, images), true)
    return { title: t('toolObserveScreenTitle'), summary: winTitle !== undefined ? truncateInline(winTitle, 64) : targetLabel, badges, fields }
  }

  if (props.toolName === 'avenlo_observe_zoom') {
    const [x1, y1, x2, y2] = [readNum(args, 'x1'), readNum(args, 'y1'), readNum(args, 'x2'), readNum(args, 'y2')]
    const region = x1 !== undefined && y1 !== undefined && x2 !== undefined && y2 !== undefined
      ? `(${String(Math.round(x1))},${String(Math.round(y1))})-(${String(Math.round(x2))},${String(Math.round(y2))})`
      : undefined
    const targetLabel = formatTargetLabel(readStr(resultObj, 'target') ?? readArgText(props, args, 'target'), t)
    const query = readArgText(props, args, 'description', 'query', 'instruction')
    const grounded = readRec(resultObj, 'grounded')
    const groundedOk = readBool(grounded, 'ok') === true
    const badges: AvenloVisualBadge[] = []
    if (groundedOk) badges.push({ label: t('toolBadgeGrounded'), tone: 'accent' })
    const ocrCount = Array.isArray(resultObj?.ocrLines) ? resultObj.ocrLines.length : 0
    if (ocrCount > 0) badges.push({ label: t('toolBadgeOcrCount', { count: ocrCount }), tone: 'neutral' })
    const fields: AvenloKeyValueField[] = []
    pushField(fields, t('toolFieldTarget'), targetLabel)
    pushField(fields, t('toolFieldRegion'), region, true)
    pushField(fields, t('toolFieldQuery'), query !== undefined ? truncateInline(query, 100) : undefined)
    const [gx, gy] = [readNum(grounded, 'x'), readNum(grounded, 'y')]
    if (groundedOk && gx !== undefined && gy !== undefined) {
      const conf = readNum(grounded, 'confidence')
      const point = `(${String(Math.round(gx))}, ${String(Math.round(gy))})`
      pushField(fields, t('toolFieldGroundedTarget'), conf !== undefined ? `${point} · ${String(Math.round(conf * 100))}%` : point, true)
    }
    pushField(fields, t('toolFieldDimensions'), formatDimensions(resultObj, images), true)
    return {
      title: t('toolObserveZoomTitle'),
      summary: joinSummary(targetLabel, region ?? (query !== undefined ? truncateInline(query, 40) : undefined)),
      badges,
      fields,
    }
  }

  const actionKind = readArgText(props, args, 'action') ?? readStr(resultObj, 'plannedAction')
  const totalSteps = readNum(resultObj, 'totalSteps') ?? (Array.isArray(args?.steps) ? args.steps.length : undefined)
  const completedCount = readNum(resultObj, 'completedCount')
  const verb = formatActVerb(actionKind, totalSteps, t)
  const targetLabel = formatTargetLabel(readStr(resultObj, 'targetSummary') ?? readArgText(props, args, 'name', 'target'), t)
  const hotkeyText = readStrings(args?.keys).join('+') || undefined
  const singleKey = readArgText(props, args, 'key')
  const typedText = readArgText(props, args, 'text')
  const openUrl = readArgText(props, args, 'url')
  const waitMs = readNum(args, 'duration_ms')
  const postDiff = readRec(resultObj, 'postActionDiff')
  const badges: AvenloVisualBadge[] = []
  if (readBool(resultObj, 'dryRun') === true || readBool(args, 'dryRun') === true) badges.push({ label: t('toolBadgeDryRun'), tone: 'warn' })
  if (readBool(resultObj, 'redirected') === true) badges.push({ label: t('toolBadgeRedirected'), tone: 'warn' })
  if (readBool(postDiff, 'changed') === true) badges.push({ label: t('toolBadgeVerified'), tone: 'accent' })
  const fields: AvenloKeyValueField[] = []
  pushField(fields, t('toolFieldAction'), verb)
  pushField(fields, t('toolFieldTarget'), targetLabel)
  pushField(fields, t('toolFieldKeys'), hotkeyText ?? singleKey, true)
  pushField(fields, t('toolFieldInput'), typedText !== undefined ? truncateInline(typedText, 96) : undefined)
  pushField(fields, t('toolFieldUrl'), openUrl !== undefined ? truncateInline(openUrl, 120) : undefined, true)
  pushField(fields, t('toolFieldDuration'), waitMs !== undefined ? `${String(Math.round(waitMs))} ms` : undefined, true)
  if (actionKind === 'batch' && completedCount !== undefined && totalSteps !== undefined) {
    pushField(fields, t('toolFieldProgress'), `${String(completedCount)} / ${String(totalSteps)}`, true)
  }
  const activeAfter = readStr(postDiff, 'activeWindowAfter')
  pushField(fields, t('toolFieldActiveWindow'), activeAfter !== undefined ? truncateInline(activeAfter, 80) : undefined)
  const detail = hotkeyText ?? singleKey ?? (openUrl !== undefined ? truncateInline(openUrl, 44) : undefined)
    ?? (typedText !== undefined ? `"${truncateInline(typedText, 28)}"` : undefined) ?? targetLabel
  return { title: t('toolObserveActTitle'), summary: joinSummary(verb, detail), badges, fields }
}

function buildKeyValueCardModel({ props, status, args, resultObj, t }: ParsedToolContext): KeyValueCardModel {
  const { toolName, phase } = props

  if (toolName === 'avenlo_observe_windows') {
    const rawWindows = Array.isArray(resultObj?.windows) ? resultObj.windows : []
    const totalCount = readNum(resultObj, 'windowCount') ?? rawWindows.length
    const items: AvenloKeyValueListItem[] = []
    for (const entry of rawWindows.slice(0, MAX_VISIBLE_WINDOWS)) {
      if (!isPlainRecord(entry)) continue
      const [title, proc, fg] = [readStr(entry, 'title'), readStr(entry, 'processName'), readBool(entry, 'isForeground') === true]
      const itemTitle = title ?? proc
      if (itemTitle === undefined) continue
      const meta = [proc !== undefined && proc !== itemTitle ? proc : undefined, fg ? t('toolWindowForeground') : undefined]
        .filter((part): part is string => part !== undefined).join(' · ')
      items.push({ title: truncateInline(itemTitle, 80), meta: meta.length > 0 ? meta : undefined, tone: fg ? 'success' : 'neutral' })
    }
    const omitted = Math.max(0, rawWindows.length - MAX_VISIBLE_WINDOWS)
    return {
      title: t('toolObserveWindowsTitle'),
      summary: phase === 'result' && status === 'done' ? t('toolWindowsCountSummary', { count: totalCount }) : undefined,
      items,
      note: omitted > 0 ? t('toolWindowsMoreNote', { count: omitted }) : undefined,
    }
  }

  if (toolName === 'avenlo_observe_clear') {
    return { title: t('toolObserveClearTitle'), summary: status === 'done' ? t('toolObserveClearReceipt') : undefined }
  }

  if (toolName === 'avenlo_browser_act') {
    const subArgs = readRec(args, 'args')
    const verb = formatBrowserVerb(readArgText(props, args, 'tool_name', 'toolName'), subArgs, t)
    const data = readRec(resultObj, 'data')
    const [url, selector, inputText] = [readStr(subArgs, 'url') ?? readStr(data, 'url'), readStr(subArgs, 'selector'), readStr(subArgs, 'text')]
    const resultText = readStr(resultObj, 'text') ?? readStr(data, 'title')
    const cleanResult = resultText !== undefined ? truncateInline(sanitizeVisibleText(resultText), 200) : undefined
    const fields: AvenloKeyValueField[] = []
    pushField(fields, t('toolFieldAction'), verb)
    pushField(fields, t('toolFieldUrl'), url !== undefined ? truncateInline(url, 120) : undefined, true)
    pushField(fields, t('toolFieldSelector'), selector !== undefined ? truncateInline(selector, 100) : undefined, true)
    pushField(fields, t('toolFieldInput'), inputText !== undefined ? truncateInline(inputText, 80) : undefined)
    return {
      title: t('toolBrowserActTitle'),
      summary: joinSummary(verb, url ?? selector ?? (cleanResult !== undefined ? truncateInline(cleanResult, 40) : undefined)),
      fields,
      note: status === 'done' ? cleanResult : undefined,
    }
  }

  if (toolName === 'avenlo_observe_list_skills') {
    const rawSkills = Array.isArray(resultObj?.skills) ? resultObj.skills : []
    const count = readNum(resultObj, 'count') ?? rawSkills.length
    const items: AvenloKeyValueListItem[] = []
    for (const entry of rawSkills) {
      if (!isPlainRecord(entry)) continue
      const name = readStr(entry, 'name')
      if (name === undefined) continue
      const stepCount = readNum(entry, 'stepCount')
      const params = readStrings(entry.parameters)
      const desc = readStr(entry, 'description')
      items.push({
        title: truncateInline(name, 80),
        meta: stepCount !== undefined ? t('toolSkillStepsCount', { count: stepCount }) : undefined,
        detail: formatSkillDetail(params, desc, t),
      })
    }
    return {
      title: t('toolListSkillsTitle'),
      summary: phase === 'result' && status === 'done' ? t('toolSkillsCountSummary', { count }) : undefined,
      items,
    }
  }

  if (toolName === 'avenlo_observe_save_skill') {
    const skillName = readStr(resultObj, 'name') ?? readArgText(props, args, 'name')
    const stepsLen = readArrayLength(resultObj?.steps, args?.steps)
    const paramNames = readStrings(resultObj?.parameters ?? args?.parameters)
    const fields: AvenloKeyValueField[] = []
    pushField(fields, t('toolFieldSkillName'), skillName !== undefined ? truncateInline(skillName, 80) : undefined)
    pushField(fields, t('toolFieldSteps'), stepsLen !== undefined ? t('toolSkillStepsCount', { count: stepsLen }) : undefined)
    pushField(fields, t('toolFieldParams'), paramNames.length > 0 ? paramNames.join(', ') : undefined, true)
    return {
      title: t('toolSaveSkillTitle'),
      summary: joinSummary(skillName, stepsLen !== undefined ? t('toolSkillStepsCount', { count: stepsLen }) : undefined),
      fields,
    }
  }

  if (toolName === 'avenlo_observe_replay_skill') {
    const skillName = readStr(resultObj, 'skillName', 'name')
    const [completed, total, pendingR2] = [readNum(resultObj, 'completedSteps'), readNum(resultObj, 'totalSteps'), readNum(resultObj, 'pendingR2StepIndex')]
    const selfHealed = readBool(resultObj, 'selfHealed') === true || (readNum(resultObj, 'healedSteps') ?? 0) > 0
    const elapsedMs = readNum(resultObj, 'elapsedMs')
    const fields: AvenloKeyValueField[] = []
    pushField(fields, t('toolFieldSkillName'), skillName !== undefined ? truncateInline(skillName, 80) : undefined)
    if (completed !== undefined && total !== undefined) pushField(fields, t('toolFieldProgress'), `${String(completed)} / ${String(total)}`, true)
    if (pendingR2 !== undefined) pushField(fields, t('toolFieldStatus'), t('toolReplayPendingR2', { step: pendingR2 + 1 }))
    else if (readBool(resultObj, 'ok') === true) pushField(fields, t('toolFieldStatus'), t('toolReplayCompleted'))
    if (selfHealed) pushField(fields, t('toolFieldSelfHeal'), t('toolReplaySelfHealed'))
    pushField(fields, t('toolFieldDuration'), elapsedMs !== undefined ? `${String(Math.round(elapsedMs))} ms` : undefined, true)
    return {
      title: t('toolReplaySkillTitle'),
      summary: joinSummary(skillName, completed !== undefined && total !== undefined ? t('toolReplayProgressSummary', { completed, total }) : undefined),
      fields,
    }
  }

  if (toolName === 'avenlo_observe_l1') {
    const connector = readArgText(props, args, 'connector')
    const appLabel = formatL1AppTarget(readArgText(props, args, 'target'), t)
    const opLabel = formatL1Operation(readArgText(props, args, 'operation'), t)
    const location = readStr(readRec(args, 'params'), 'range', 'cell', 'sheet', 'outputPath')
    const fields: AvenloKeyValueField[] = []
    pushField(fields, t('toolFieldApp'), appLabel)
    pushField(fields, t('toolFieldOperation'), opLabel)
    pushField(fields, t('toolFieldRange'), location !== undefined ? truncateInline(location, 80) : undefined, true)
    pushField(fields, t('toolFieldResult'), formatL1ResultSummary(resultObj, t))
    if (connector !== undefined) {
      pushField(fields, t('toolFieldConnector'), connector === 'wincom' ? 'Office COM (wincom)' : 'Windows MCP (win11_mcp)', true)
    }
    return {
      title: t('toolObserveL1Title'),
      summary: joinSummary(appLabel, opLabel, location !== undefined ? truncateInline(location, 28) : undefined),
      fields,
    }
  }

  // `avenlo_voice_hangup`: 1-line receipt strictly hiding internal `note` / `<spoken>` prompt markup.
  const noActiveCall = phase === 'result' && readBool(resultObj, 'ok') === false
  const isImmediate = readStr(resultObj, 'mode') === 'immediate' || readBool(args, 'immediate') === true
  return {
    title: t('toolVoiceHangupTitle'),
    summary: formatVoiceHangupSummary(status, noActiveCall, isImmediate, t),
  }
}

/**
 * Render a polished Avenlo tool card for the 11 observation tools and `avenlo_voice_hangup`.
 * Strips internal warnings (`untrustedUiWarning`), raw UIA/OCR/geometry dumps, internal IDs,
 * and `<spoken>` prompt markup while loading visual thumbnails lazily via `props.loadImage`.
 * @param props - Cordis `tool.call.toolview` owner props and bound `avenloObservation` locale helper.
 * @returns Memoized tool-card element matching the tool's archetype.
 */
export const ObservationToolView = memo(function ObservationToolView(props: ObservationToolViewProps) {
  const { expanded, toggle } = props.useDisclosure()
  const { toolName, phase, inspect, loadImage, t } = props
  const status = resolveStatus(props)
  const statusKey = STATUS_LABEL_KEYS[status]
  const statusLabel = statusKey !== undefined ? t(statusKey) : undefined
  const inspectLabel = t('toolInspect')
  const icon = useMemo(() => {
    const Icon = ICON_COMPONENTS[toolName] ?? IconScreenshotOutlineRegular
    return <Icon size={15} />
  }, [toolName])
  const args = useMemo(() => readCallArgs(props), [props])
  const content = phase === 'result' ? props.block.content : undefined
  const rawText = useMemo(() => extractFirstTextContent(content), [content])
  const resultObj = useMemo(() => parseToolJsonObject(rawText), [rawText])
  const images = useMemo(() => extractImageAttachments(content), [content])
  const attachmentRefs = useMemo(() => extractAttachmentRefMap(content), [content])
  const errorText = resolveErrorText(props, status, resultObj, rawText, t)

  const resolveVisualImage = useCallback(
    (source: AvenloVisualImageSource, signal: AbortSignal): Promise<string> => {
      if (signal.aborted) return Promise.reject(new DOMException('Aborted', 'AbortError'))
      if (source.kind === 'preview') return Promise.resolve(source.url)
      if (loadImage === undefined) return Promise.resolve('')
      const ref = attachmentRefs.get(source.id)
      return ref !== undefined ? loadImage(ref) : Promise.resolve('')
    },
    [attachmentRefs, loadImage],
  )

  if (VISUAL_TOOL_NAMES.has(toolName)) {
    const model = buildVisualCardModel({ props, status, args, resultObj, images, t })
    return (
      <AvenloVisualCaptureCard
        toolName={toolName} icon={icon} title={model.title} summary={model.summary}
        status={status} statusLabel={statusLabel} images={images} loadImage={resolveVisualImage}
        altText={t('toolImageAlt')} loadingLabel={t('toolImageLoading')} imageFailedLabel={t('toolImageFailed')}
        badges={model.badges} fields={model.fields} errorText={errorText}
        inspect={inspect} inspectLabel={inspectLabel} open={expanded} onToggle={toggle}
      />
    )
  }

  if (toolName === 'avenlo_observe_ptc') {
    const purpose = readArgText(props, args, 'purpose') ?? t('toolObservePtcDefaultPurpose')
    const code = readStr(args, 'code') ?? readPartialArg(props, 'code') ?? ''
    const subCallCount = props.block.subCalls.length > 0 ? props.block.subCalls.length : (readNum(resultObj, 'toolCalls') ?? 0)
    const rawOutput = resultObj === null ? rawText.trim() : (readStr(resultObj, 'output', 'message') ?? '')
    const outputText = status === 'done' && rawOutput.length > 0 && !PTC_EMPTY_SENTINEL_RE.test(rawOutput)
      ? truncateMultiline(rawOutput, MAX_PTC_OUTPUT_CHARS)
      : undefined
    return (
      <AvenloScriptCard
        toolName={toolName} icon={icon} title={t('toolObservePtcTitle')} purpose={truncateInline(purpose, 72)}
        metaLabel={subCallCount > 0 ? t('toolPtcCallCount', { count: subCallCount }) : undefined}
        status={status} statusLabel={statusLabel} code={code} language="typescript" streaming={phase === 'preparing'}
        lineNumbers copyLabel={t('toolCopyCode')} copiedLabel={t('toolCopiedCode')}
        outputLabel={t('toolScriptOutput')} outputText={outputText} errorText={errorText}
        inspect={inspect} inspectLabel={inspectLabel} open={expanded} onToggle={toggle}
      />
    )
  }

  const kvModel = buildKeyValueCardModel({ props, status, args, resultObj, images, t })
  return (
    <AvenloKeyValueCard
      toolName={toolName} icon={icon} title={kvModel.title} summary={kvModel.summary}
      status={status} statusLabel={statusLabel} fields={kvModel.fields} items={kvModel.items}
      note={kvModel.note} errorText={errorText} inspect={inspect} inspectLabel={inspectLabel}
      open={expanded} onToggle={toggle}
    />
  )
})
