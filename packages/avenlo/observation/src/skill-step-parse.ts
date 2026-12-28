/**
 * Strict schema validation and normalization for desktop skill recipe steps and scalar parameter records.
 * @module @deepseek-ai/dsh-avenlo-observation/src/skill-step-parse
 */
import { ToolArgsError } from '@deepseek-ai/dsh-tools'
import { z } from 'zod'
import { MAX_WAIT_DURATION_MS, MIN_WAIT_DURATION_MS } from './backend.ts'
import { pickDefined } from './internal-utils.ts'
import { ObservationError } from './types.ts'
import type { DesktopSkillRecipeStep, MouseButton, ObservationRiskTier } from './types.ts'
import { isPlainObject } from './ui-tree-utils.ts'

/** Supported atomic desktop action kinds shared across `avenlo_observe_act` and skill recipes. */
export const SKILL_ATOMIC_ACTIONS = [
  'click', 'double_click', 'triple_click', 'hover', 'drag', 'scroll',
  'type_text', 'press_key', 'hotkey', 'invoke_element', 'set_value', 'wait', 'open_url',
] as const

const skillActionEnum = z.enum(SKILL_ATOMIC_ACTIONS)
const mouseButtonEnum = z.enum(['left', 'right', 'middle'])
const TEMPLATE_TOKEN_RE = /\{\{\s*[a-zA-Z0-9_.-]{1,64}\s*\}\}/gu

const ALLOWED_SKILL_STEP_KEYS: ReadonlySet<string> = new Set([
  'action', 'riskTier', 'targetSelector', 'elementSelector', 'coords', 'toCoords',
  'button', 'deltaX', 'deltaY', 'durationMs', 'textTemplate', 'keys', 'expectedState',
])

const SKILL_STEP_KEY_HINTS: Readonly<Record<string, string>> = {
  x: '请改用 coords: { x, y }',
  y: '请改用 coords: { x, y }',
  key: '请改用 keys: ["..."]',
  text: '请改用 textTemplate',
  url: '请改用 textTemplate',
  target: '请改用 targetSelector',
}

function isValidUrlOrTemplate(raw: string): boolean {
  const trimmed = raw.trim()
  if (trimmed.length === 0) return false
  if (/^\{\{\s*[a-zA-Z0-9_.-]{1,64}\s*\}\}$/u.test(trimmed)) return true
  const candidate = trimmed.replace(TEMPLATE_TOKEN_RE, 'example.com')
  try {
    const parsed = new URL(candidate)
    return parsed.protocol === 'http:' || parsed.protocol === 'https:'
  } catch {
    return false
  }
}

function assertValidSkillStepKeys(rawStep: Readonly<Record<string, unknown>>, stepNum: string): void {
  const unknown = Object.keys(rawStep).filter(k => rawStep[k] !== undefined && !ALLOWED_SKILL_STEP_KEYS.has(k))
  if (unknown.length === 0) return
  const hints: string[] = []
  for (const key of unknown) {
    const hint = SKILL_STEP_KEY_HINTS[key]
    if (hint !== undefined) {
      const msg = `${key} -> ${hint}`
      if (!hints.includes(msg)) hints.push(msg)
    }
  }
  const suffix = hints.length > 0 ? `；修复提示：${hints.join('，')}` : ''
  throw new ToolArgsError([
    `observation (avenlo_observe_save_skill): 技能第 ${stepNum} 步包含不支持的参数字段 ${unknown.join(', ')}（可用：${[...ALLOWED_SKILL_STEP_KEYS].join(', ')}）${suffix}`,
  ])
}

function parseOptionalCoords(
  value: unknown,
  field: string,
  stepNum: string,
): { readonly x: number; readonly y: number } | undefined {
  if (value === undefined) return undefined
  if (!isPlainObject(value) || typeof value.x !== 'number' || !Number.isFinite(value.x) || typeof value.y !== 'number' || !Number.isFinite(value.y)) {
    throw new ToolArgsError([`observation: 技能第 ${stepNum} 步参数 ${field} 必须为包含有限数值 x、y 的对象`])
  }
  return { x: value.x, y: value.y }
}

/**
 * Convert a flat parameter record into string values, stringifying finite numbers and booleans
 * while rejecting nested objects, arrays, `null`, or non-finite numbers with {@link ToolArgsError}.
 * @param raw - Unknown parameter record supplied by tool callers.
 * @returns Normalized flat string record.
 */
export function collectStringRecord(raw: unknown): Record<string, string> {
  const out: Record<string, string> = {}
  if (raw === undefined) return out
  if (!isPlainObject(raw)) {
    throw new ToolArgsError(['observation: 参数映射必须为平面键值对象'])
  }
  for (const [k, v] of Object.entries(raw)) {
    if (v === undefined) continue
    if (typeof v === 'string') out[k] = v
    else if (typeof v === 'number' && Number.isFinite(v)) out[k] = String(v)
    else if (typeof v === 'boolean') out[k] = String(v)
    else {
      throw new ToolArgsError([`observation: 参数 "${k}" 必须为字符串、有限数字或布尔值（不支持嵌套对象、数组或 null）`])
    }
  }
  return out
}

function parseOptionalFiniteNumber(value: unknown, field: string, stepNum: string): number | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new ToolArgsError([`observation: 技能第 ${stepNum} 步参数 ${field} 必须为有限数值`])
  }
  return value
}

function assertRequiredFieldsForAction(step: DesktopSkillRecipeStep, stepNum: string): void {
  const hasPointerTarget = step.coords !== undefined || step.elementSelector !== undefined
  switch (step.action) {
    case 'click':
    case 'double_click':
    case 'triple_click':
    case 'hover':
      if (!hasPointerTarget) {
        throw new ObservationError('INVALID_ACTION', `observation: 技能第 ${stepNum} 步 ${step.action} 必须提供 coords 或 elementSelector`)
      }
      return
    case 'drag':
      if (!hasPointerTarget || step.toCoords === undefined) {
        throw new ObservationError('INVALID_ACTION', `observation: 技能第 ${stepNum} 步 drag 必须提供 coords（或 elementSelector）及 toCoords`)
      }
      return
    case 'scroll':
      if ((step.deltaX ?? 0) === 0 && (step.deltaY ?? 0) === 0) {
        throw new ObservationError('INVALID_ACTION', `observation: 技能第 ${stepNum} 步 scroll 必须提供非零 deltaX 或 deltaY`)
      }
      return
    case 'type_text':
      if (step.textTemplate === undefined || step.textTemplate.length === 0) {
        throw new ObservationError('INVALID_ACTION', `observation: 技能第 ${stepNum} 步 type_text 必须提供非空 textTemplate`)
      }
      return
    case 'press_key': {
      const firstKey = step.keys?.[0]
      if (step.keys === undefined || step.keys.length === 0 || (firstKey !== ' ' && (firstKey?.trim().length ?? 0) === 0)) {
        throw new ObservationError('INVALID_ACTION', `observation: 技能第 ${stepNum} 步 press_key 必须提供非空 keys 数组（例如 ["Enter"]）`)
      }
      return
    }
    case 'hotkey':
      if (step.keys === undefined || step.keys.length === 0 || step.keys.some(k => k.trim().length === 0)) {
        throw new ObservationError('INVALID_ACTION', `observation: 技能第 ${stepNum} 步 hotkey 必须提供非空 keys 字符串数组`)
      }
      return
    case 'invoke_element':
    case 'set_value':
      if (
        step.elementSelector === undefined
        || (!step.elementSelector.name && !step.elementSelector.automationId && !step.elementSelector.role)
      ) {
        throw new ObservationError('INVALID_ACTION', `observation: 技能第 ${stepNum} 步 ${step.action} 必须提供有效的 elementSelector`)
      }
      if (step.action === 'set_value' && step.textTemplate === undefined) {
        throw new ObservationError('INVALID_ACTION', `observation: 技能第 ${stepNum} 步 set_value 必须提供 textTemplate`)
      }
      return
    case 'open_url':
      if (step.textTemplate === undefined || !isValidUrlOrTemplate(step.textTemplate)) {
        throw new ObservationError('INVALID_ACTION', `observation: 技能第 ${stepNum} 步 open_url 必须提供合法 http(s):// 地址或 {{param}} 模板的 textTemplate`)
      }
      return
    case 'wait':
      return
  }
}

/**
 * Validate raw desktop skill steps into normalized {@link DesktopSkillRecipeStep} entries.
 * Rejects unknown keys with repair hints, wrong-typed subfields, and missing per-action required fields.
 * @param steps - Raw step objects passed to `avenlo_observe_save_skill`.
 * @returns Validated recipe step definitions.
 */
export function parseDesktopSkillSteps(steps: readonly Record<string, unknown>[]): DesktopSkillRecipeStep[] {
  if (steps.length === 0) {
    throw new ObservationError('INVALID_ACTION', 'observation: 保存技能配方至少需要 1 个步骤')
  }
  return steps.map((rawStep, idx) => {
    const stepNum = String(idx + 1)
    assertValidSkillStepKeys(rawStep, stepNum)
    const actionRaw = typeof rawStep.action === 'string' ? rawStep.action.trim() : ''
    const resolved = skillActionEnum.safeParse(actionRaw)
    if (!resolved.success) {
      throw new ObservationError('INVALID_ACTION', `observation: 技能第 ${stepNum} 步包含非法动作 "${actionRaw}"`)
    }
    const riskRaw = rawStep.riskTier
    if (riskRaw !== undefined && riskRaw !== 'R0' && riskRaw !== 'R1' && riskRaw !== 'R2') {
      throw new ToolArgsError([`observation: 技能第 ${stepNum} 步参数 riskTier 仅支持 "R0" | "R1" | "R2"`])
    }
    const riskTier: ObservationRiskTier = riskRaw ?? 'R1'
    if (rawStep.targetSelector !== undefined && typeof rawStep.targetSelector !== 'string') {
      throw new ToolArgsError([`observation: 技能第 ${stepNum} 步参数 targetSelector 必须为字符串`])
    }
    if (rawStep.textTemplate !== undefined && typeof rawStep.textTemplate !== 'string') {
      throw new ToolArgsError([`observation: 技能第 ${stepNum} 步参数 textTemplate 必须为字符串`])
    }
    let keys: string[] | undefined
    if (rawStep.keys !== undefined) {
      if (!Array.isArray(rawStep.keys) || rawStep.keys.some(k => typeof k !== 'string')) {
        throw new ToolArgsError([`observation: 技能第 ${stepNum} 步参数 keys 必须为字符串数组`])
      }
      keys = rawStep.keys
    }
    let sel: { readonly role?: string; readonly name?: string; readonly automationId?: string } | undefined
    if (rawStep.elementSelector !== undefined) {
      if (!isPlainObject(rawStep.elementSelector)) {
        throw new ToolArgsError([`observation: 技能第 ${stepNum} 步参数 elementSelector 必须为对象`])
      }
      const { role, name, automationId } = rawStep.elementSelector
      if (role !== undefined && typeof role !== 'string') throw new ToolArgsError([`observation: 技能第 ${stepNum} 步参数 elementSelector.role 必须为字符串`])
      if (name !== undefined && typeof name !== 'string') throw new ToolArgsError([`observation: 技能第 ${stepNum} 步参数 elementSelector.name 必须为字符串`])
      if (automationId !== undefined && typeof automationId !== 'string') throw new ToolArgsError([`observation: 技能第 ${stepNum} 步参数 elementSelector.automationId 必须为字符串`])
      sel = pickDefined({
        role: typeof role === 'string' ? role : undefined,
        name: typeof name === 'string' ? name : undefined,
        automationId: typeof automationId === 'string' ? automationId : undefined,
      })
    }
    const rawCoords = parseOptionalCoords(rawStep.coords, 'coords', stepNum)
    const toCoords = parseOptionalCoords(rawStep.toCoords, 'toCoords', stepNum)
    let button: MouseButton | undefined
    if (rawStep.button !== undefined) {
      const parsedBtn = mouseButtonEnum.safeParse(rawStep.button)
      if (!parsedBtn.success) {
        throw new ToolArgsError([`observation: 技能第 ${stepNum} 步参数 button 仅支持 "left" | "right" | "middle"`])
      }
      button = parsedBtn.data
    }
    const deltaX = parseOptionalFiniteNumber(rawStep.deltaX, 'deltaX', stepNum)
    const deltaY = parseOptionalFiniteNumber(rawStep.deltaY, 'deltaY', stepNum)
    let durationMs: number | undefined
    if (rawStep.durationMs !== undefined) {
      if (
        typeof rawStep.durationMs !== 'number'
        || !Number.isInteger(rawStep.durationMs)
        || rawStep.durationMs < MIN_WAIT_DURATION_MS
        || rawStep.durationMs > MAX_WAIT_DURATION_MS
      ) {
        throw new ToolArgsError([
          `observation: 技能第 ${stepNum} 步参数 durationMs 必须为 ${String(MIN_WAIT_DURATION_MS)}..${String(MAX_WAIT_DURATION_MS)} 之间的整数`,
        ])
      }
      durationMs = rawStep.durationMs
    }
    if (rawStep.expectedState !== undefined && !isPlainObject(rawStep.expectedState)) {
      throw new ToolArgsError([`observation: 技能第 ${stepNum} 步参数 expectedState 必须为对象`])
    }
    const step: DesktopSkillRecipeStep = {
      stepIndex: idx,
      action: resolved.data,
      riskTier,
      ...(typeof rawStep.targetSelector === 'string' ? { targetSelector: rawStep.targetSelector } : {}),
      ...(sel !== undefined ? { elementSelector: sel } : {}),
      ...(typeof rawStep.textTemplate === 'string' ? { textTemplate: rawStep.textTemplate } : {}),
      ...(keys !== undefined ? { keys } : {}),
      ...(rawCoords !== undefined ? { coords: rawCoords } : {}),
      ...(toCoords !== undefined ? { toCoords } : {}),
      ...(button !== undefined ? { button } : {}),
      ...(deltaX !== undefined ? { deltaX } : {}),
      ...(deltaY !== undefined ? { deltaY } : {}),
      ...(durationMs !== undefined ? { durationMs } : {}),
      ...(isPlainObject(rawStep.expectedState) ? { expectedState: rawStep.expectedState } : {}),
    }
    assertRequiredFieldsForAction(step, stepNum)
    return step
  })
}
