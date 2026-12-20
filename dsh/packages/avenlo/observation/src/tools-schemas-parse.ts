/**
 * Action parameter schemas, snake/camel normalization, and validation parsers
 * for `@deepseek-ai/dsh-avenlo-observation` tools.
 */
import { ToolArgsError } from '@deepseek-ai/dsh-tools'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { z } from 'zod'
import {
  assertWindowScopedHotkeyAllowed,
  MAX_BATCH_STEPS,
  MAX_UI_IDENTIFIER_CODEPOINTS,
  MAX_WAIT_DURATION_MS,
  MIN_WAIT_DURATION_MS,
  normalizeHotkeyVirtualKeys,
  normalizeSinglePressKey,
  scrubUiSecretValue,
} from './backend.ts'
import { normalizeObservationTarget } from './consent.ts'
import { pickDefined } from './internal-utils.ts'
import { validateSafeHttpsUrl } from './open-url-launcher.ts'
import { parseScreenScope } from './screen-target.ts'
import { ObservationError } from './types.ts'
import type {
  CoordinateSpace,
  DesktopSkillRecipeStep,
  InvokeElementPattern,
  L1ConnectorAction,
  MouseButton,
  ObservationAction,
  ObservationAtomicAction,
  ObservationRiskTier,
} from './types.ts'
import { isPlainObject } from './ui-tree-utils.ts'

/** Raw tool or programmatic input parameters accepted by {@link parseObservationAction}. */
export interface RawActionInput {
  readonly action: string
  readonly target?: string
  readonly element_id?: string
  readonly elementId?: string
  readonly element_token?: string
  readonly elementToken?: string
  readonly snapshot_id?: string
  readonly snapshotId?: string
  readonly from_zoom?: boolean
  readonly fromZoom?: boolean
  readonly zoom_id?: string
  readonly zoomId?: string
  readonly delivery_mode?: string
  readonly deliveryMode?: string
  readonly dryRun?: boolean
  readonly dry_run?: boolean
  readonly mouseSpeed?: string
  readonly mouse_speed?: string
  readonly return_screenshot?: string
  readonly returnScreenshot?: string
  readonly inter_key_ms?: number
  readonly interKeyMs?: number
  readonly stop_on_no_change?: boolean
  readonly stopOnNoChange?: boolean
  readonly x?: number
  readonly y?: number
  readonly to_x?: number
  readonly to_y?: number
  readonly toX?: number
  readonly toY?: number
  readonly button?: string
  readonly delta_x?: number
  readonly delta_y?: number
  readonly deltaX?: number
  readonly deltaY?: number
  readonly text?: string
  readonly key?: string
  readonly keys?: readonly string[]
  readonly duration_ms?: number
  readonly durationMs?: number
  readonly url?: string
  readonly coordinate_space?: string
  readonly coordinateSpace?: string
  readonly automation_id?: string
  readonly automationId?: string
  readonly name?: string
  readonly control_type?: string
  readonly controlType?: string
  readonly pattern?: string
  readonly steps?: readonly RawActionInput[]
}

const MAX_SET_VALUE_CODEPOINTS = 16_384
const DISALLOWED_TEXT_CONTROL_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u

/** Supported atomic desktop action kinds shared across `avenlo_observe_act` and skill recipes. */
export const SKILL_ATOMIC_ACTIONS = [
  'click', 'double_click', 'triple_click', 'hover', 'drag', 'scroll',
  'type_text', 'press_key', 'hotkey', 'invoke_element', 'set_value', 'wait', 'open_url',
] as const

const READ_ONLY_WINCOM_OPERATIONS = new Set([
  'read_range',
  'list_sheets',
  'get_workbook_info',
  'read_document_text',
  'get_document_info',
])

const finiteNumSchema = z.number()
const coordPairSchema = z.object({ x: finiteNumSchema, y: finiteNumSchema })
const dragCoordsSchema = z.object({
  x: finiteNumSchema,
  y: finiteNumSchema,
  toX: finiteNumSchema,
  toY: finiteNumSchema,
})
const waitDurationSchema = z.number().int().min(MIN_WAIT_DURATION_MS).max(MAX_WAIT_DURATION_MS)
const mouseButtonSchema = z.enum(['left', 'right', 'middle'])
const coordSpaceSchema = z.enum(['screen', 'image'])
const deliveryModeSchema = z.enum(['background', 'foreground'])
const invokePatternSchema = z.enum(['invoke', 'toggle', 'select', 'expand'])
const setValueTextSchema = z.string()
  .refine(s => !DISALLOWED_TEXT_CONTROL_RE.test(s), { message: 'control_chars' })
  .refine(s => Array.from(s).length <= MAX_SET_VALUE_CODEPOINTS, { message: 'too_long' })

function parseEnumOrThrow<T extends z.ZodType>(schema: T, raw: unknown, message: string): z.infer<T> {
  const parsed = schema.safeParse(raw)
  if (!parsed.success) throw new ObservationError('INVALID_ACTION', message)
  return parsed.data
}

function parseUiaSelectorField(
  actionName: string,
  fieldName: string,
  raw: string | undefined,
  maxCodepoints: number,
): string | undefined {
  if (raw === undefined) return undefined
  if (typeof raw !== 'string') {
    throw new ObservationError('INVALID_ACTION', `observation: ${actionName} 参数 ${fieldName} 必须是字符串`)
  }
  const trimmed = raw.trim()
  if (trimmed.length === 0) {
    throw new ObservationError('INVALID_ACTION', `observation: ${actionName} 参数 ${fieldName} 不能为空`)
  }
  if (/[\p{Cc}]/u.test(trimmed)) {
    throw new ObservationError('INVALID_ACTION', `observation: ${actionName} 参数 ${fieldName} 不能包含控制字符`)
  }
  if (Array.from(trimmed).length > maxCodepoints) {
    throw new ObservationError(
      'INVALID_ACTION',
      `observation: ${actionName} 参数 ${fieldName} 长度不能超过 ${String(maxCodepoints)} 个字符`,
    )
  }
  return trimmed
}

function parseUiaTargetIdentifiers(actionName: string, raw: RawActionInput): {
  readonly automationId?: string
  readonly name?: string
  readonly controlType?: string
} {
  const automationId = parseUiaSelectorField(
    actionName,
    'automationId',
    raw.automationId ?? raw.automation_id,
    MAX_UI_IDENTIFIER_CODEPOINTS,
  )
  const name = parseUiaSelectorField(actionName, 'name', raw.name, MAX_UI_IDENTIFIER_CODEPOINTS)
  if (automationId === undefined && name === undefined) {
    throw new ObservationError(
      'INVALID_ACTION',
      `observation: ${actionName} 动作至少需要提供 automationId 或 name 之一（或提供有效 element_id）`,
    )
  }
  const controlType = parseUiaSelectorField(actionName, 'controlType', raw.controlType ?? raw.control_type, 64)
  return pickDefined({ automationId, name, controlType })
}

/**
 * Extract string-valued properties from an arbitrary object record.
 * @param raw - Unknown value to scan for string entries.
 * @returns Shallow map containing only string-valued properties.
 */
export function collectStringRecord(raw: unknown): Record<string, string> {
  const out: Record<string, string> = {}
  if (!isPlainObject(raw)) return out
  for (const [k, v] of Object.entries(raw)) {
    if (typeof v === 'string') out[k] = v
  }
  return out
}

function parseMouseButton(button: string | undefined): MouseButton {
  return button === undefined
    ? 'left'
    : parseEnumOrThrow(mouseButtonSchema, button, `observation: 不支持的鼠标按键 "${button}"`)
}

function parseOptionalCoordinateSpace(rawSpace: string | undefined): CoordinateSpace | undefined {
  return rawSpace === undefined
    ? undefined
    : parseEnumOrThrow(coordSpaceSchema, rawSpace, `observation: 不支持的坐标系 "${rawSpace}"（仅支持 "screen" 或 "image"）`)
}

/**
 * Validate and normalize an optional action delivery mode (`'background'` or `'foreground'`).
 * @param rawMode - Raw string delivery mode passed by tool callers.
 * @returns Validated delivery mode or `undefined`.
 */
export function parseOptionalDeliveryMode(rawMode: string | undefined): 'background' | 'foreground' | undefined {
  return rawMode === undefined
    ? undefined
    : parseEnumOrThrow(
      deliveryModeSchema,
      rawMode,
      `observation: 不支持的 delivery_mode "${rawMode}"（仅支持 "background" 或 "foreground"）`,
    )
}

const POINTER_SPACE_ACTIONS = new Set(['click', 'double_click', 'triple_click', 'hover', 'mouse_move', 'drag', 'scroll'])

function assertScreenOnlySpace(action: string, coordSpace: CoordinateSpace | undefined): void {
  if (coordSpace === 'image') {
    throw new ObservationError('INVALID_ACTION', `observation: ${action} 动作不支持 image 坐标系`)
  }
}

function parseAtomicObservationAction(raw: RawActionInput, targetLabel: string): ObservationAtomicAction {
  const coordSpace = parseOptionalCoordinateSpace(raw.coordinate_space ?? raw.coordinateSpace)
  switch (raw.action) {
    case 'click':
    case 'double_click':
    case 'triple_click': {
      const { x, y } = parseEnumOrThrow(
        coordPairSchema,
        { x: raw.x, y: raw.y },
        `observation: ${raw.action} 动作必须提供有限数值坐标 x 和 y（或提供有效 element_id）`,
      )
      return {
        kind: raw.action,
        target: targetLabel,
        x,
        y,
        button: parseMouseButton(raw.button),
        ...pickDefined({ coordinateSpace: coordSpace }),
      }
    }
    case 'hover':
    case 'mouse_move': {
      const { x, y } = parseEnumOrThrow(
        coordPairSchema,
        { x: raw.x, y: raw.y },
        'observation: hover 动作必须提供有限数值坐标 x 和 y（或提供有效 element_id）',
      )
      return { kind: 'hover', target: targetLabel, x, y, ...pickDefined({ coordinateSpace: coordSpace }) }
    }
    case 'drag': {
      const coords = parseEnumOrThrow(
        dragCoordsSchema,
        { x: raw.x, y: raw.y, toX: raw.to_x ?? raw.toX, toY: raw.to_y ?? raw.toY },
        'observation: drag 动作必须提供有限数值起止坐标 x、y 与 to_x、to_y',
      )
      return {
        kind: 'drag',
        target: targetLabel,
        ...coords,
        button: parseMouseButton(raw.button),
        ...pickDefined({ coordinateSpace: coordSpace }),
      }
    }
    case 'scroll': {
      if ((raw.x !== undefined) !== (raw.y !== undefined)) {
        throw new ObservationError('INVALID_ACTION', 'observation: scroll 动作若指定坐标，必须同时提供有限数值 x 和 y')
      }
      const pos = raw.x !== undefined
        ? parseEnumOrThrow(coordPairSchema, { x: raw.x, y: raw.y }, 'observation: scroll 动作坐标 x 和 y 必须是有限数值')
        : undefined
      if (coordSpace === 'image' && pos === undefined) {
        throw new ObservationError('INVALID_ACTION', 'observation: scroll 使用 image 坐标系时必须提供 x 和 y 坐标')
      }
      const rawDeltaX = raw.delta_x ?? raw.deltaX
      const rawDeltaY = raw.delta_y ?? raw.deltaY
      const deltaX = rawDeltaX === undefined
        ? undefined
        : parseEnumOrThrow(finiteNumSchema, rawDeltaX, 'observation: scroll 动作 delta_x 必须是有限数值')
      const deltaY = rawDeltaY === undefined
        ? undefined
        : parseEnumOrThrow(finiteNumSchema, rawDeltaY, 'observation: scroll 动作 delta_y 必须是有限数值')
      if ((deltaX ?? 0) === 0 && (deltaY ?? 0) === 0) {
        throw new ObservationError('INVALID_ACTION', 'observation: scroll 动作必须提供非零的 delta_x 或 delta_y')
      }
      return { kind: 'scroll', target: targetLabel, ...pos, ...pickDefined({ deltaX, deltaY, coordinateSpace: coordSpace }) }
    }
    case 'type_text': {
      if (typeof raw.text !== 'string' || raw.text.length === 0) {
        throw new ObservationError('INVALID_ACTION', 'observation: type_text 动作必须提供非空 text')
      }
      return { kind: 'type_text', target: targetLabel, text: raw.text }
    }
    case 'press_key': {
      if (typeof raw.key !== 'string' || (raw.key !== ' ' && raw.key.trim().length === 0)) {
        throw new ObservationError('INVALID_ACTION', 'observation: press_key 动作必须提供非空 key')
      }
      const keyValue = raw.key === ' ' ? ' ' : raw.key.trim()
      normalizeSinglePressKey(keyValue)
      return { kind: 'press_key', target: targetLabel, key: keyValue }
    }
    case 'hotkey': {
      if (!Array.isArray(raw.keys)) {
        throw new ObservationError('INVALID_ACTION', 'observation: hotkey 动作必须提供非空字符串数组 keys')
      }
      const normalizedKeys = parseEnumOrThrow(
        z.array(z.string()),
        raw.keys,
        'observation: hotkey 按键名称必须是字符串',
      ).map(k => k.trim())
      const resolvedVks = normalizeHotkeyVirtualKeys(normalizedKeys)
      if (parseScreenScope(targetLabel) === undefined) assertWindowScopedHotkeyAllowed(resolvedVks)
      return { kind: 'hotkey', target: targetLabel, keys: normalizedKeys }
    }
    case 'invoke_element': {
      assertScreenOnlySpace('invoke_element', coordSpace)
      const selectors = parseUiaTargetIdentifiers('invoke_element', raw)
      let pattern: InvokeElementPattern | undefined
      if (raw.pattern !== undefined) {
        if (typeof raw.pattern !== 'string') {
          throw new ObservationError('INVALID_ACTION', 'observation: invoke_element 参数 pattern 必须是字符串')
        }
        pattern = parseEnumOrThrow(
          invokePatternSchema,
          raw.pattern.trim().toLowerCase(),
          `observation: invoke_element 不支持的 pattern "${raw.pattern}"（仅支持 invoke / toggle / select / expand）`,
        )
      }
      return { kind: 'invoke_element', target: targetLabel, ...selectors, ...pickDefined({ pattern }) }
    }
    case 'set_value': {
      assertScreenOnlySpace('set_value', coordSpace)
      const selectors = parseUiaTargetIdentifiers('set_value', raw)
      if (typeof raw.text !== 'string') {
        throw new ObservationError('INVALID_ACTION', 'observation: set_value 动作必须提供字符串参数 text')
      }
      const textCheck = setValueTextSchema.safeParse(raw.text)
      if (!textCheck.success) {
        throw new ObservationError(
          'INVALID_ACTION',
          textCheck.error.issues[0]?.message === 'control_chars'
            ? 'observation: set_value 参数 text 不能包含非法控制字符'
            : `observation: set_value 参数 text 长度不能超过 ${String(MAX_SET_VALUE_CODEPOINTS)} 个字符`,
        )
      }
      return { kind: 'set_value', target: targetLabel, ...selectors, text: raw.text }
    }
    case 'wait': {
      assertScreenOnlySpace('wait', coordSpace)
      const durationMs = parseEnumOrThrow(
        waitDurationSchema,
        raw.duration_ms ?? raw.durationMs,
        `observation: wait 动作 duration_ms 必须是 ${String(MIN_WAIT_DURATION_MS)}..${String(MAX_WAIT_DURATION_MS)} 之间的整数毫秒`,
      )
      return { kind: 'wait', target: targetLabel, durationMs }
    }
    case 'open_url': {
      assertScreenOnlySpace('open_url', coordSpace)
      if (typeof raw.url !== 'string') {
        throw new ObservationError('INVALID_ACTION', 'observation: open_url 动作必须提供字符串参数 url（仅限 https://）')
      }
      const validatedUrl = validateSafeHttpsUrl(raw.url)
      return { kind: 'open_url', target: targetLabel, url: validatedUrl.toString() }
    }
    case 'batch':
      throw new ObservationError('INVALID_ACTION', 'observation: batch 动作禁止嵌套 batch')
    default:
      throw new ObservationError('INVALID_ACTION', `observation: 未知控制动作 "${raw.action}"`)
  }
}

const STEP_STRING_KEYS = [
  'target', 'element_id', 'elementId', 'element_token', 'elementToken',
  'snapshot_id', 'snapshotId', 'delivery_mode', 'deliveryMode', 'zoom_id', 'zoomId',
  'button', 'text', 'key', 'url', 'coordinate_space', 'coordinateSpace',
  'automation_id', 'automationId', 'name', 'control_type', 'controlType', 'pattern',
] as const

const STEP_NUMBER_KEYS = [
  'x', 'y', 'to_x', 'to_y', 'toX', 'toY', 'delta_x', 'delta_y', 'deltaX', 'deltaY', 'duration_ms', 'durationMs',
] as const

const STEP_BOOL_KEYS = ['from_zoom', 'fromZoom'] as const

const rawStepSchema = z.object({
  action: z.string(),
  keys: z.array(z.string()).optional(),
  ...Object.fromEntries([
    ...STEP_STRING_KEYS.map(k => [k, z.string().optional()] as const),
    ...STEP_NUMBER_KEYS.map(k => [k, z.number().optional()] as const),
    ...STEP_BOOL_KEYS.map(k => [k, z.boolean().optional()] as const),
  ]),
})

const STEP_ALLOWED_KEYS: ReadonlySet<string> = new Set([
  'action', 'keys', ...STEP_STRING_KEYS, ...STEP_NUMBER_KEYS, ...STEP_BOOL_KEYS,
])

const STEP_SNAKE_CAMEL_PAIRS: ReadonlyArray<readonly [string, string]> = [
  ['element_id', 'elementId'],
  ['element_token', 'elementToken'],
  ['snapshot_id', 'snapshotId'],
  ['from_zoom', 'fromZoom'],
  ['zoom_id', 'zoomId'],
  ['delivery_mode', 'deliveryMode'],
  ['to_x', 'toX'],
  ['to_y', 'toY'],
  ['coordinate_space', 'coordinateSpace'],
  ['delta_x', 'deltaX'],
  ['delta_y', 'deltaY'],
  ['duration_ms', 'durationMs'],
  ['automation_id', 'automationId'],
  ['control_type', 'controlType'],
]

/**
 * Extract and validate one raw batch step object into a normalized {@link RawActionInput}.
 * @param candidate - Unvalidated step element from `raw.steps`.
 * @param stepIndex - Zero-based step index used in validation error messages.
 * @returns Normalized {@link RawActionInput} for the batch step.
 */
export function extractBatchStepRaw(candidate: unknown, stepIndex: number): RawActionInput {
  const stepNum = stepIndex + 1
  if (!isPlainObject(candidate) || typeof candidate.action !== 'string') {
    throw new ObservationError('INVALID_ACTION', `observation: batch 第 ${String(stepNum)} 步缺少有效 action 字段`)
  }
  if (candidate.action === 'batch') {
    throw new ObservationError('INVALID_ACTION', 'observation: batch 动作禁止嵌套 batch')
  }
  const unknownStepKeys = Object.keys(candidate).filter(k => candidate[k] !== undefined && !STEP_ALLOWED_KEYS.has(k))
  if (unknownStepKeys.length > 0) {
    const hints: string[] = []
    if (unknownStepKeys.includes('coordinates') || unknownStepKeys.includes('coords')) hints.push('坐标请分别传数值 x 与 y')
    if (unknownStepKeys.includes('selector')) hints.push('控件定位请传 element_id / automation_id / name')
    const suffix = hints.length > 0 ? `；提示：${hints.join('，')}` : ''
    throw new ToolArgsError([
      `observation (avenlo_observe_act): batch 第 ${String(stepNum)} 步包含不支持的参数字段 ${unknownStepKeys.join(', ')}${suffix}`,
    ])
  }
  for (const [snake, camel] of STEP_SNAKE_CAMEL_PAIRS) {
    if (candidate[snake] !== undefined && candidate[camel] !== undefined) {
      throw new ToolArgsError([
        `observation (avenlo_observe_act): batch 第 ${String(stepNum)} 步请勿同时传入 ${snake} 与别名 ${camel}`,
      ])
    }
  }
  const fields: Record<string, unknown> = { action: candidate.action }
  for (const k of STEP_STRING_KEYS) {
    const val = candidate[k]
    if (val === undefined) continue
    if (typeof val !== 'string') {
      throw new ToolArgsError([`observation: batch 第 ${String(stepNum)} 步参数 ${k} 必须为字符串`])
    }
    fields[k] = val
  }
  for (const k of STEP_NUMBER_KEYS) {
    const val = candidate[k]
    if (val === undefined) continue
    if (typeof val !== 'number') {
      throw new ToolArgsError([`observation: batch 第 ${String(stepNum)} 步参数 ${k} 必须为数字`])
    }
    fields[k] = val
  }
  if (candidate.keys !== undefined) {
    if (!Array.isArray(candidate.keys) || candidate.keys.some(item => typeof item !== 'string')) {
      throw new ToolArgsError([`observation: batch 第 ${String(stepNum)} 步参数 keys 必须为字符串数组`])
    }
    fields.keys = candidate.keys
  }
  for (const k of STEP_BOOL_KEYS) {
    const val = candidate[k]
    if (val === undefined) continue
    if (typeof val !== 'boolean') {
      throw new ToolArgsError([`observation: batch 第 ${String(stepNum)} 步参数 ${k} 必须为布尔值`])
    }
    fields[k] = val
  }
  const parsed = rawStepSchema.safeParse(fields)
  if (!parsed.success) {
    const detail = parsed.error.issues.map(issue => `${issue.path.join('.') || 'step'}: ${issue.message}`).join('; ')
    throw new ToolArgsError([`observation: batch 第 ${String(stepNum)} 步参数校验失败（${detail}）`])
  }
  return { ...pickDefined(parsed.data), action: candidate.action }
}

/**
 * Validate raw model tool parameters into a strictly typed {@link ObservationAction}.
 * @param raw - Raw parameters passed to `avenlo_observe_act`.
 * @param targetLabel - Normalized target label resolved during consent.
 * @returns Validated action ready for backend dispatch.
 */
export function parseObservationAction(raw: RawActionInput, targetLabel: string): ObservationAction {
  if (raw.action === 'batch') {
    const coordSpace = parseOptionalCoordinateSpace(raw.coordinate_space ?? raw.coordinateSpace)
    const rawSteps: readonly unknown[] | undefined = Array.isArray(raw.steps) ? raw.steps : undefined
    if (rawSteps === undefined || rawSteps.length < 1 || rawSteps.length > MAX_BATCH_STEPS) {
      throw new ObservationError(
        'INVALID_ACTION',
        `observation: batch 动作必须提供 1 到 ${String(MAX_BATCH_STEPS)} 个原子步骤的 steps 数组`,
      )
    }
    const outerTargetKey = normalizeObservationTarget(targetLabel).key
    const steps: ObservationAtomicAction[] = []
    for (let idx = 0; idx < rawSteps.length; idx += 1) {
      const stepRaw = extractBatchStepRaw(rawSteps[idx], idx)
      if (stepRaw.target !== undefined && stepRaw.target.trim().length > 0) {
        const stepTargetKey = normalizeObservationTarget(stepRaw.target).key
        if (stepTargetKey !== outerTargetKey) {
          throw new ObservationError(
            'INVALID_ACTION',
            `observation: batch 第 ${String(idx + 1)} 步 target「${stepRaw.target}」必须与外层 target「${targetLabel}」一致`,
          )
        }
      }
      const inheritSpace = coordSpace !== undefined && stepRaw.coordinate_space === undefined
        && stepRaw.coordinateSpace === undefined && typeof stepRaw.action === 'string' && POINTER_SPACE_ACTIONS.has(stepRaw.action)
        && (stepRaw.action !== 'scroll' || stepRaw.x !== undefined || stepRaw.y !== undefined)
      steps.push(parseAtomicObservationAction(inheritSpace ? { ...stepRaw, coordinate_space: coordSpace } : stepRaw, targetLabel))
    }
    return {
      kind: 'batch',
      target: targetLabel,
      steps,
    }
  }
  return parseAtomicObservationAction(raw, targetLabel)
}

/**
 * Determine whether an L1 connector operation is read-only (Tier 1 observe) vs mutating (Tier 2 control).
 * @param connector - L1 connector identifier (`'wincom'` or `'win11_mcp'`).
 * @param operation - Trimmed connector operation name.
 * @returns `true` when the operation is strictly read-only.
 */
export function isReadOnlyL1Operation(connector: L1ConnectorAction['connector'], operation: string): boolean {
  return connector === 'wincom' && READ_ONLY_WINCOM_OPERATIONS.has(operation)
}

const MAX_ZOOM_INSTRUCTION_CODEPOINTS = 200

/**
 * Pick the first non-blank grounding instruction, strip control chars, scrub secrets, and cap length.
 * @param candidates - Ordered candidate instruction values to inspect.
 * @returns Sanitized instruction string, or `undefined` if all candidates are blank.
 */
export function sanitizeZoomInstruction(candidates: readonly unknown[]): string | undefined {
  for (const raw of candidates) {
    if (typeof raw !== 'string') continue
    const cleaned = raw.replace(DISALLOWED_TEXT_CONTROL_RE, ' ').replace(/\s+/gu, ' ').trim()
    if (cleaned.length === 0) continue
    const scrubbed = scrubUiSecretValue(cleaned)
    return Array.from(scrubbed).slice(0, MAX_ZOOM_INSTRUCTION_CODEPOINTS).join('')
  }
  return undefined
}

/**
 * Strictly resolve an optional boolean parameter with a camelCase alias (rejects wrong types & dual keys).
 * @param raw - Raw tool argument object.
 * @param primaryKey - Canonical snake_case parameter name.
 * @param aliasKey - Accepted camelCase alias name.
 * @returns Resolved boolean value, or `undefined` when omitted.
 */
export function resolveObsBoolAlias(
  raw: Record<string, unknown>,
  primaryKey: string,
  aliasKey: string,
): boolean | undefined {
  const hasPrimary = Object.hasOwn(raw, primaryKey) && raw[primaryKey] !== undefined
  const hasAlias = Object.hasOwn(raw, aliasKey) && raw[aliasKey] !== undefined
  if (hasPrimary && hasAlias) {
    throw new ToolArgsError([`observation: 请勿同时传入 ${primaryKey} 与别名 ${aliasKey}`])
  }
  const value = hasPrimary ? raw[primaryKey] : raw[aliasKey]
  if (value === undefined) return undefined
  if (typeof value !== 'boolean') {
    throw new ToolArgsError([`observation: 参数 ${primaryKey} 必须为布尔值`])
  }
  return value
}

/**
 * Strictly resolve an optional string parameter with a camelCase alias (rejects wrong types & dual keys).
 * @param raw - Raw tool argument object.
 * @param primaryKey - Canonical snake_case parameter name.
 * @param aliasKey - Accepted camelCase alias name.
 * @returns Resolved string value, or `undefined` when omitted.
 */
export function resolveObsStringAlias(
  raw: Record<string, unknown>,
  primaryKey: string,
  aliasKey: string,
): string | undefined {
  const hasPrimary = Object.hasOwn(raw, primaryKey) && raw[primaryKey] !== undefined
  const hasAlias = Object.hasOwn(raw, aliasKey) && raw[aliasKey] !== undefined
  if (hasPrimary && hasAlias) {
    throw new ToolArgsError([`observation: 请勿同时传入 ${primaryKey} 与别名 ${aliasKey}`])
  }
  const value = hasPrimary ? raw[primaryKey] : raw[aliasKey]
  if (value === undefined) return undefined
  if (typeof value !== 'string') {
    throw new ToolArgsError([`observation: 参数 ${primaryKey} 必须为字符串`])
  }
  return value
}

/**
 * Resolve `avenlo_browser_act` arguments, safely accepting flat top-level fields when `args` is omitted.
 * @param raw - Raw argument object supplied to `avenlo_browser_act`.
 * @param toolName - Target browser action tool name.
 * @returns Normalized nested browser tool argument record.
 */
export function resolveBrowserActArgs(raw: Record<string, unknown>, toolName: string): Record<string, unknown> {
  const hasNestedArgs = Object.hasOwn(raw, 'args') && raw['args'] !== undefined
  const flatEntries: [string, unknown][] = []
  for (const [k, v] of Object.entries(raw)) {
    if (k === 'tool_name' || k === 'toolName' || k === 'args' || v === undefined) continue
    flatEntries.push([k, v])
  }
  if (hasNestedArgs && !isPlainObject(raw['args'])) {
    throw new ObservationError('INVALID_ACTION', 'observation: avenlo_browser_act 的 args 必须为对象')
  }
  if (hasNestedArgs && flatEntries.length > 0) {
    throw new ObservationError('INVALID_ACTION', 'observation: 请勿同时在 args 与顶层传递浏览器参数，请统一放入 args 对象')
  }
  const resolved: Record<string, unknown> = hasNestedArgs
    ? { ...(raw['args'] as Record<string, unknown>) }
    : Object.fromEntries(flatEntries)
  if (toolName === 'browser_dialog' && resolved['action'] === undefined && resolved['accept'] === undefined) {
    throw new ObservationError('INVALID_ACTION', 'observation: browser_dialog 必须显式指定 args.action（"accept" 或 "dismiss"）')
  }
  return resolved
}

const skillActionEnum = z.enum(SKILL_ATOMIC_ACTIONS)
const skillStepSchema = z.looseObject({
  riskTier: z.enum(['R0', 'R1', 'R2']).optional(),
  targetSelector: z.string().optional(),
  textTemplate: z.string().optional(),
  keys: z.array(z.unknown()).optional(),
  coords: z.object({ x: z.number(), y: z.number() }).optional(),
  elementSelector: z.object({
    role: z.string().optional(),
    name: z.string().optional(),
    automationId: z.string().optional(),
  }).optional(),
  expectedState: z.record(z.string(), z.unknown()).optional(),
})

/**
 * Validate raw desktop skill steps into normalized {@link DesktopSkillRecipeStep} entries.
 * @param steps - Raw step objects passed to `avenlo_observe_save_skill`.
 * @returns Validated recipe step definitions.
 */
export function parseDesktopSkillSteps(steps: readonly Record<string, unknown>[]): DesktopSkillRecipeStep[] {
  if (steps.length === 0) {
    throw new ObservationError('INVALID_ACTION', 'observation: 保存技能配方至少需要 1 个步骤')
  }
  return steps.map((rawStep, idx) => {
    const actionRaw = typeof rawStep.action === 'string' ? rawStep.action.trim() : ''
    const resolved = skillActionEnum.safeParse(actionRaw)
    if (!resolved.success) {
      throw new ObservationError('INVALID_ACTION', `observation: 技能第 ${String(idx + 1)} 步包含非法动作 "${actionRaw}"`)
    }
    const riskRaw = rawStep.riskTier
    const riskTier: ObservationRiskTier = riskRaw === 'R0' || riskRaw === 'R1' || riskRaw === 'R2' ? riskRaw : 'R1'
    const parsed = skillStepSchema.safeParse(rawStep)
    const keys = Array.isArray(rawStep.keys) ? rawStep.keys.filter((k): k is string => typeof k === 'string') : undefined
    const sel = isPlainObject(rawStep.elementSelector)
      ? pickDefined({
        role: typeof rawStep.elementSelector.role === 'string' ? rawStep.elementSelector.role : undefined,
        name: typeof rawStep.elementSelector.name === 'string' ? rawStep.elementSelector.name : undefined,
        automationId: typeof rawStep.elementSelector.automationId === 'string'
          ? rawStep.elementSelector.automationId
          : undefined,
      })
      : undefined
    const rawCoords = isPlainObject(rawStep.coords) && typeof rawStep.coords.x === 'number' && typeof rawStep.coords.y === 'number'
      ? { x: rawStep.coords.x, y: rawStep.coords.y }
      : undefined
    return {
      stepIndex: idx,
      action: resolved.data,
      riskTier,
      ...(typeof rawStep.targetSelector === 'string' ? { targetSelector: rawStep.targetSelector } : {}),
      ...(sel !== undefined ? { elementSelector: sel } : {}),
      ...(typeof rawStep.textTemplate === 'string' ? { textTemplate: rawStep.textTemplate } : {}),
      ...(keys !== undefined ? { keys } : {}),
      ...(rawCoords !== undefined ? { coords: rawCoords } : {}),
      ...(parsed.success && isPlainObject(rawStep.expectedState) ? { expectedState: rawStep.expectedState } : {}),
    }
  })
}

const ACT_SNAKE_CAMEL_ALIASES: ReadonlyArray<readonly [keyof RawActionInput, keyof RawActionInput]> = [
  ['element_id', 'elementId'],
  ['element_token', 'elementToken'],
  ['snapshot_id', 'snapshotId'],
  ['from_zoom', 'fromZoom'],
  ['zoom_id', 'zoomId'],
  ['delivery_mode', 'deliveryMode'],
  ['to_x', 'toX'],
  ['to_y', 'toY'],
  ['coordinate_space', 'coordinateSpace'],
  ['delta_x', 'deltaX'],
  ['delta_y', 'deltaY'],
  ['duration_ms', 'durationMs'],
  ['automation_id', 'automationId'],
  ['control_type', 'controlType'],
  ['return_screenshot', 'returnScreenshot'],
  ['inter_key_ms', 'interKeyMs'],
  ['stop_on_no_change', 'stopOnNoChange'],
]

const rawActionInputSchema = rawStepSchema.extend({
  dryRun: z.boolean().optional(),
  dry_run: z.boolean().optional(),
  mouseSpeed: z.string().optional(),
  mouse_speed: z.string().optional(),
  return_screenshot: z.string().optional(),
  returnScreenshot: z.string().optional(),
  inter_key_ms: z.number().optional(),
  interKeyMs: z.number().optional(),
  stop_on_no_change: z.boolean().optional(),
  stopOnNoChange: z.boolean().optional(),
  steps: z.array(z.custom<RawActionInput>()).optional(),
})

/**
 * Reject unrecognized top-level keys on observation tools so misnamed options are never silently dropped.
 * @param raw - Raw argument object supplied to the observation tool.
 * @param allowed - Complete list of permitted canonical and alias keys.
 * @param canonical - Canonical key names displayed in error guidance.
 * @param toolName - Observation tool name included in error messages.
 */
export function assertNoUnknownObsKeys(
  raw: Record<string, unknown>,
  allowed: readonly string[],
  canonical: readonly string[],
  toolName: string,
): void {
  const allowedSet = new Set(allowed)
  const unknown = Object.keys(raw).filter(key => raw[key] !== undefined && !allowedSet.has(key))
  if (unknown.length > 0) {
    const hints: string[] = []
    if (unknown.includes('coordinates') || unknown.includes('coords')) hints.push('坐标请分别传数值 x 与 y')
    if (unknown.includes('selector')) hints.push('控件定位请传 element_id / automation_id / name')
    const suffix = hints.length > 0 ? `；提示：${hints.join('，')}` : ''
    throw new ToolArgsError([
      `observation (${toolName}): 不支持的参数字段 ${unknown.join(', ')}${canonical.length > 0 ? `（可用：${canonical.join(', ')}）` : '（该工具不接受参数）'}${suffix}`,
    ])
  }
}

/**
 * Strictly normalize known snake_case aliases inside `avenlo_observe_l1` `params`.
 * @param rawParams - Raw `params` payload supplied to `avenlo_observe_l1`.
 * @returns Normalized connector parameter object with canonical camelCase keys.
 */
export function normalizeL1ConnectorParams(rawParams: unknown): Record<string, unknown> {
  const params: Record<string, unknown> = isPlainObject(rawParams) ? { ...rawParams } : {}
  const normalizeAlias = (camel: string, snake: string, expectedType: 'number' | 'string'): void => {
    const hasCamel = Object.hasOwn(params, camel) && params[camel] !== undefined
    const hasSnake = Object.hasOwn(params, snake) && params[snake] !== undefined
    if (hasCamel && hasSnake) {
      throw new ToolArgsError([`observation (avenlo_observe_l1): params 请勿同时传入 ${camel} 与别名 ${snake}`])
    }
    if (!hasCamel && hasSnake) {
      const candidate = params[snake]
      if (typeof candidate !== expectedType || (expectedType === 'number' && !Number.isFinite(candidate))) {
        throw new ToolArgsError([`observation (avenlo_observe_l1): params.${camel} 必须为${expectedType === 'number' ? '有限数字' : '字符串'}`])
      }
      params[camel] = candidate
      Reflect.deleteProperty(params, snake)
    }
  }
  normalizeAlias('maxChars', 'max_chars', 'number')
  normalizeAlias('outputPath', 'output_path', 'string')
  return params
}

/**
 * Normalize snake/camel alias parameters accepted by `avenlo_observe_act` (rejecting dual conflicts and unknown keys).
 * @param args - Raw `avenlo_observe_act` tool arguments.
 * @returns Canonicalized and validated {@link RawActionInput}.
 */
export function normalizeActToolArgs(args: RawActionInput): RawActionInput {
  const rawRecord: Record<string, unknown> = { ...args }
  const allowedActKeys = [
    'action', 'target', 'x', 'y', 'button', 'text', 'key', 'keys', 'url', 'name', 'pattern', 'steps',
    'dryRun', 'dry_run', 'mouseSpeed', 'mouse_speed',
    ...ACT_SNAKE_CAMEL_ALIASES.flatMap(([snake, camel]) => [snake, camel]),
  ]
  assertNoUnknownObsKeys(
    rawRecord,
    allowedActKeys,
    ['action', 'target', 'element_id', 'x', 'y', 'text', 'key', 'keys', 'steps', 'coordinate_space', 'dryRun', 'mouseSpeed'],
    'avenlo_observe_act',
  )
  const camelSet = new Set<string>(ACT_SNAKE_CAMEL_ALIASES.map(([, c]) => c))
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(rawRecord)) {
    if (value !== undefined && !camelSet.has(key) && key !== 'dry_run' && key !== 'mouse_speed') {
      out[key] = value
    }
  }
  for (const [snake, camel] of ACT_SNAKE_CAMEL_ALIASES) {
    const snakeKey = snake
    const camelKey = camel
    const hasSnake = out[snakeKey] !== undefined
    const hasCamel = rawRecord[camelKey] !== undefined
    if (hasSnake && hasCamel) {
      throw new ToolArgsError([`observation (avenlo_observe_act): 请勿同时传入 ${snakeKey} 与别名 ${camelKey}`])
    }
    if (!hasSnake && hasCamel) out[snakeKey] = rawRecord[camelKey]
  }
  if (out.dryRun !== undefined && rawRecord['dry_run'] !== undefined) {
    throw new ToolArgsError(['observation (avenlo_observe_act): 请勿同时传入 dryRun 与别名 dry_run'])
  }
  if (out.dryRun === undefined && rawRecord['dry_run'] !== undefined) out.dryRun = rawRecord['dry_run']
  if (out.mouseSpeed !== undefined && rawRecord['mouse_speed'] !== undefined) {
    throw new ToolArgsError(['observation (avenlo_observe_act): 请勿同时传入 mouseSpeed 与别名 mouse_speed'])
  }
  if (out.mouseSpeed === undefined && rawRecord['mouse_speed'] !== undefined) out.mouseSpeed = rawRecord['mouse_speed']
  const parsed = rawActionInputSchema.safeParse(out)
  if (!parsed.success) {
    const detail = parsed.error.issues.map(issue => `${issue.path.join('.') || 'arguments'}: ${issue.message}`).join('; ')
    throw new ToolArgsError([`observation (avenlo_observe_act): 参数类型校验失败（${detail}）`])
  }
  return { ...pickDefined(parsed.data), action: args.action }
}

/**
 * Wrap a {@link ToolDefinition} so camelCase alias keys normalize into canonical snake_case keys
 * before `defineTool`'s schema validator runs, while rejecting dual-key conflicts with {@link ToolArgsError}.
 * @param tool - Constructed tool definition to wrap.
 * @param aliases - Mapping from camelCase alias key to canonical snake_case key.
 * @param label - Tool name used in conflict error messages.
 * @returns Wrapped {@link ToolDefinition} with identical schema and normalized execution.
 */
function normalizeObsAliasRecord(
  rawArgs: unknown,
  aliases: Readonly<Record<string, string>>,
  label: string,
  strictConflict: boolean,
): unknown {
  if (!isPlainObject(rawArgs)) return rawArgs
  const next: Record<string, unknown> = { ...rawArgs }
  for (const [alias, canonical] of Object.entries(aliases)) {
    if (!Object.hasOwn(next, alias) || next[alias] === undefined) continue
    if (Object.hasOwn(next, canonical) && next[canonical] !== undefined) {
      if (strictConflict) {
        throw new ToolArgsError([`observation (${label}): 请勿同时传入 ${canonical} 与别名 ${alias}`])
      }
      continue
    }
    next[canonical] = next[alias]
    Reflect.deleteProperty(next, alias)
  }
  return next
}

export function withObsKeyAliases(
  tool: ToolDefinition,
  aliases: Readonly<Record<string, string>>,
  label: string,
): ToolDefinition {
  return {
    ...tool,
    ...(typeof tool.planAccess === 'function'
      ? {
        planAccess(rawArgs) {
          return typeof tool.planAccess === 'function'
            ? tool.planAccess(normalizeObsAliasRecord(rawArgs, aliases, label, false))
            : undefined
        },
      }
      : {}),
    ...(typeof tool.isConcurrencySafe === 'function'
      ? {
        isConcurrencySafe(rawArgs) {
          return typeof tool.isConcurrencySafe === 'function'
            ? tool.isConcurrencySafe(normalizeObsAliasRecord(rawArgs, aliases, label, false))
            : false
        },
      }
      : {}),
    execute(rawArgs, exec) {
      return tool.execute(normalizeObsAliasRecord(rawArgs, aliases, label, true), exec)
    },
  }
}
