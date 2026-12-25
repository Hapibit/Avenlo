/**
 * Stateless JSON schema parsing, UIA/OCR selector matching, and atomic action synthesis
 * helpers backing {@link DesktopSkillStore}.
 * @module @deepseek-ai/dsh-avenlo-observation/src/skill-store-helpers
 */

import { z } from 'zod'
import { pickDefined } from './internal-utils.ts'
import { SKILL_ATOMIC_ACTIONS } from './tools-schemas-parse.ts'
import { ObservationError } from './types.ts'
import type {
  DesktopSkillRecipe,
  DesktopSkillRecipeStep,
  ObservationAtomicAction,
  OcrTextLine,
  UiElementNode,
} from './types.ts'

/** Valid skill identifier pattern (`[a-z0-9][a-z0-9_-]{0,63}`, case-insensitive). */
export const SKILL_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/iu

const OCR_FUZZY_MIN_SCORE = 0.6

const skillStepJsonSchema = z.object({
  stepIndex: z.number().int().min(0),
  action: z.enum(SKILL_ATOMIC_ACTIONS),
  riskTier: z.enum(['R0', 'R1', 'R2']),
  elementSelector: z.object({
    role: z.string().optional(),
    name: z.string().optional(),
    automationId: z.string().optional(),
  }).optional(),
  keys: z.array(z.string()).optional(),
  coords: z.object({ x: z.number(), y: z.number() }).optional(),
  toCoords: z.object({ x: z.number(), y: z.number() }).optional(),
  button: z.enum(['left', 'right', 'middle']).optional(),
  deltaX: z.number().optional(),
  deltaY: z.number().optional(),
  durationMs: z.number().int().min(50).max(5000).optional(),
  targetSelector: z.string().optional(),
  textTemplate: z.string().optional(),
  expectedState: z.record(z.string(), z.unknown()).optional(),
})

const skillRecipeJsonSchema = z.object({
  id: z.string().refine(v => SKILL_ID_RE.test(v.trim())),
  name: z.string(),
  description: z.string(),
  parameters: z.array(z.string()),
  steps: z.array(skillStepJsonSchema),
  createdAt: z.string(),
  updatedAt: z.string(),
})

/** Parse and validate a persisted `<skillId>.json` string into a typed {@link DesktopSkillRecipe}, or `null` on invalid JSON/schema. */
export function parseSkillRecipeJson(raw: string): DesktopSkillRecipe | null {
  let rawParsed: unknown
  try {
    rawParsed = JSON.parse(raw)
  } catch {
    return null
  }
  const checked = skillRecipeJsonSchema.safeParse(rawParsed)
  if (!checked.success) return null
  const data = checked.data
  return {
    id: data.id,
    name: data.name,
    description: data.description,
    parameters: data.parameters,
    steps: data.steps.map((s): DesktopSkillRecipeStep => ({
      stepIndex: s.stepIndex,
      action: s.action,
      riskTier: s.riskTier,
      ...pickDefined({
        targetSelector: s.targetSelector,
        textTemplate: s.textTemplate,
        keys: s.keys,
        coords: s.coords,
        toCoords: s.toCoords,
        button: s.button,
        deltaX: s.deltaX,
        deltaY: s.deltaY,
        durationMs: s.durationMs,
        expectedState: s.expectedState,
        elementSelector: s.elementSelector === undefined ? undefined : pickDefined(s.elementSelector),
      }),
    })),
    createdAt: data.createdAt,
    updatedAt: data.updatedAt,
  }
}

function normalizeFuzzyText(text: string): string {
  return text.trim().toLowerCase().replace(/\s+/gu, ' ')
}

function bigramDiceSimilarity(left: string, right: string): number {
  const a = normalizeFuzzyText(left)
  const b = normalizeFuzzyText(right)
  if (a.length === 0 || b.length === 0) return 0
  if (a === b) return 1
  if (a.includes(b) || b.includes(a)) {
    return Math.max(0.85, Math.min(a.length, b.length) / Math.max(a.length, b.length))
  }
  if (a.length < 2 || b.length < 2) return 0
  const gramsA = new Map<string, number>()
  for (let i = 0; i < a.length - 1; i += 1) {
    const g = a.slice(i, i + 2)
    gramsA.set(g, (gramsA.get(g) ?? 0) + 1)
  }
  let intersection = 0
  for (let i = 0; i < b.length - 1; i += 1) {
    const g = b.slice(i, i + 2)
    const count = gramsA.get(g) ?? 0
    if (count > 0) {
      intersection += 1
      gramsA.set(g, count - 1)
    }
  }
  return (2 * intersection) / ((a.length - 1) + (b.length - 1))
}

/**
 * Find the best fuzzy OCR text line match (`ocr_<n>`) for a target control label.
 * @param lines - OCR text lines from Dual-Layer OCR.
 * @param needle - Expected UI label text.
 * @returns Best matching OCR line meeting threshold, or `undefined`.
 */
export function matchOcrLineFuzzy(
  lines: readonly OcrTextLine[],
  needle: string,
): OcrTextLine | undefined {
  const trimmed = normalizeFuzzyText(needle)
  if (trimmed.length === 0) return undefined
  let bestLine: OcrTextLine | undefined
  let bestScore = 0
  for (const line of lines) {
    const score = bigramDiceSimilarity(line.text, trimmed)
    if (score >= OCR_FUZZY_MIN_SCORE && score > bestScore) {
      bestScore = score
      bestLine = line
    }
  }
  return bestLine
}

/** Match a UIA tree element using automationId, exact name, partial name, or role fallback. */
export function matchUiElement(
  elements: readonly UiElementNode[],
  selector: NonNullable<DesktopSkillRecipeStep['elementSelector']>,
): UiElementNode | undefined {
  const expectedAutoId = selector.automationId?.trim()
  const expectedName = selector.name?.trim().toLowerCase()
  const expectedRole = selector.role?.trim().toLowerCase()

  if (expectedAutoId !== undefined && expectedAutoId.length > 0) {
    const byId = elements.find(el =>
      el.automationId === expectedAutoId
      && (expectedRole === undefined || el.role.toLowerCase() === expectedRole),
    )
    if (byId !== undefined) return byId
  }

  if (expectedName !== undefined && expectedName.length > 0) {
    const exact = elements.find(el =>
      el.name.trim().toLowerCase() === expectedName
      && (expectedRole === undefined || el.role.toLowerCase() === expectedRole),
    )
    if (exact !== undefined) return exact
    const partial = elements.find(el =>
      el.name.trim().toLowerCase().includes(expectedName)
      && (expectedRole === undefined || el.role.toLowerCase() === expectedRole),
    )
    if (partial !== undefined) return partial
  }

  if (expectedRole !== undefined && expectedAutoId === undefined && expectedName === undefined) {
    return elements.find(el => el.role.toLowerCase() === expectedRole)
  }
  return undefined
}

/** Translate one recipe step and resolved UIA/OCR target into atomic observation actions. */
export function buildAtomicActionsFromStep(
  step: DesktopSkillRecipeStep,
  target: string,
  textValue: string | undefined,
  coords: { readonly x: number; readonly y: number } | undefined,
  selector: DesktopSkillRecipeStep['elementSelector'],
  matchedUiaElement: boolean,
): readonly ObservationAtomicAction[] {
  const stepNum = String(step.stepIndex + 1)
  const requireCoords = (): { readonly x: number; readonly y: number } => {
    if (coords === undefined) {
      throw new ObservationError('INVALID_ACTION', `observation: 技能第 ${stepNum} 步 ${step.action} 缺少有效坐标`)
    }
    return coords
  }
  const uiaFields = pickDefined({
    automationId: selector?.automationId,
    name: selector?.name,
    controlType: selector?.role,
  })
  switch (step.action) {
    case 'click':
    case 'double_click':
    case 'triple_click': {
      const pt = requireCoords()
      return [{ kind: step.action, target, x: pt.x, y: pt.y, button: step.button ?? 'left' }]
    }
    case 'hover': {
      const pt = requireCoords()
      return [{ kind: 'hover', target, x: pt.x, y: pt.y }]
    }
    case 'drag': {
      const pt = requireCoords()
      if (step.toCoords === undefined) {
        throw new ObservationError('INVALID_ACTION', `observation: 技能第 ${stepNum} 步 drag 缺少终点坐标 toCoords`)
      }
      return [{ kind: 'drag', target, x: pt.x, y: pt.y, toX: step.toCoords.x, toY: step.toCoords.y, button: step.button ?? 'left' }]
    }
    case 'scroll': {
      if ((step.deltaX ?? 0) === 0 && (step.deltaY ?? 0) === 0) {
        throw new ObservationError('INVALID_ACTION', `observation: 技能第 ${stepNum} 步 scroll 缺少非零 deltaX 或 deltaY`)
      }
      return [{
        kind: 'scroll',
        target,
        ...(coords === undefined ? {} : { x: coords.x, y: coords.y }),
        ...pickDefined({ deltaX: step.deltaX, deltaY: step.deltaY }),
      }]
    }
    case 'type_text':
      if (textValue === undefined || textValue.length === 0) {
        throw new ObservationError('INVALID_ACTION', `observation: 技能第 ${stepNum} 步 type_text 缺少非空文本 textTemplate`)
      }
      return [{ kind: 'type_text', target, text: textValue }]
    case 'press_key': {
      const key = step.keys?.[0]
      if (key === undefined || (key !== ' ' && key.trim().length === 0)) {
        throw new ObservationError('INVALID_ACTION', `observation: 技能第 ${stepNum} 步 press_key 缺少有效按键 keys[0]`)
      }
      return [{ kind: 'press_key', target, key: key === ' ' ? ' ' : key.trim() }]
    }
    case 'hotkey':
      if (step.keys === undefined || step.keys.length === 0 || step.keys.some(k => k.trim().length === 0)) {
        throw new ObservationError('INVALID_ACTION', `observation: 技能第 ${stepNum} 步 hotkey 缺少有效按键列表 keys`)
      }
      return [{ kind: 'hotkey', target, keys: step.keys }]
    case 'invoke_element':
      return [{ kind: 'invoke_element', target, ...uiaFields }]
    case 'set_value':
      if (!matchedUiaElement && coords !== undefined) {
        return [
          { kind: 'click', target, x: coords.x, y: coords.y, button: step.button ?? 'left' },
          { kind: 'type_text', target, text: textValue ?? '' },
        ]
      }
      return [{ kind: 'set_value', target, ...uiaFields, text: textValue ?? '' }]
    case 'wait':
      return [{ kind: 'wait', target, durationMs: step.durationMs ?? 100 }]
    case 'open_url': {
      const trimmedUrl = textValue?.trim() ?? ''
      if (!/^https?:\/\//iu.test(trimmedUrl)) {
        throw new ObservationError('INVALID_ACTION', `observation: 技能第 ${stepNum} 步 open_url 缺少合法 http(s):// 地址`)
      }
      return [{ kind: 'open_url', target, url: trimmedUrl }]
    }
  }
}
