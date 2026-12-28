/**
 * Owner-only Remote helper utilities backing `ObservationUiRemote`'s desktop skill recipe
 * inspection and deletion methods without expanding `remote.ts` or `skill-store.ts`.
 * @module @deepseek-ai/dsh-avenlo-observation/src/skills-remote-helpers
 */

import { pickDefined } from './internal-utils.ts'
import {
  ObservationError,
  type DesktopSkillRecipe,
  type DesktopSkillRecipeStep,
  type DesktopSkillStoreLike,
  type ObservationAtomicAction,
  type ObservationRiskTier,
} from './types.ts'
import { assertSignalNotAborted, sanitizeUiText, scrubUiSecretValue } from './ui-tree-utils.ts'

const REMOTE_SKILL_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/iu

/** UI-safe, JSON-serializable desktop skill step projection without unconstrained `unknown` fields. */
export interface DesktopSkillRecipeStepView {
  readonly stepIndex: number
  readonly action: ObservationAtomicAction['kind']
  readonly riskTier: ObservationRiskTier
  readonly targetSelector?: string
  readonly elementSelector?: {
    readonly role?: string
    readonly name?: string
    readonly automationId?: string
  }
  readonly textTemplate?: string
  readonly keys?: readonly string[]
  readonly coords?: { readonly x: number; readonly y: number }
  readonly expectedStateSummary?: string
}

/** UI-safe saved desktop skill recipe snapshot exposed to the owner Settings UI over Typert Remote. */
export interface DesktopSkillRecipeView {
  readonly id: string
  readonly name: string
  readonly description: string
  readonly parameters: readonly string[]
  readonly steps: readonly DesktopSkillRecipeStepView[]
  readonly createdAt: string
  readonly updatedAt: string
}

/**
 * Validate a caller-supplied skill recipe identifier before store lookup or deletion.
 * @param rawSkillId - Candidate recipe ID from a Remote call.
 * @returns Trimmed, safe recipe identifier.
 * @throws {ObservationError} When the identifier is empty or contains invalid path characters.
 */
export function validateRemoteSkillId(rawSkillId: unknown): string {
  const trimmed = typeof rawSkillId === 'string' ? rawSkillId.trim() : ''
  if (!REMOTE_SKILL_ID_RE.test(trimmed)) {
    throw new ObservationError(
      'INVALID_ACTION',
      `observation: 非法技能标识符 "${String(rawSkillId)}"（仅允许字母、数字、下划线或连字符，长度 1–64）`,
    )
  }
  return trimmed
}

function summarizeExpectedState(expectedState: Readonly<Record<string, unknown>> | undefined): string | undefined {
  if (expectedState === undefined) return undefined
  const entries = Object.entries(expectedState)
  if (entries.length === 0) return undefined
  const formatted = entries
    .slice(0, 4)
    .map(([key, value]) => {
      const safeKey = sanitizeUiText(key, 48)
      const safeVal = typeof value === 'string'
        ? sanitizeUiText(scrubUiSecretValue(value), 64)
        : typeof value === 'number' || typeof value === 'boolean'
          ? String(value)
          : '...'
      return `${safeKey}=${safeVal}`
    })
    .join(', ')
  return formatted.length > 0 ? formatted : undefined
}

function sanitizeStepForUi(step: DesktopSkillRecipeStep): DesktopSkillRecipeStepView {
  const elementSelector = step.elementSelector === undefined
    ? undefined
    : pickDefined({
      role: step.elementSelector.role === undefined ? undefined : sanitizeUiText(step.elementSelector.role, 64),
      name: step.elementSelector.name === undefined ? undefined : sanitizeUiText(scrubUiSecretValue(step.elementSelector.name), 160),
      automationId: step.elementSelector.automationId === undefined
        ? undefined
        : sanitizeUiText(scrubUiSecretValue(step.elementSelector.automationId), 160),
    })
  return {
    stepIndex: step.stepIndex,
    action: step.action,
    riskTier: step.riskTier,
    ...pickDefined({
      targetSelector: step.targetSelector === undefined ? undefined : sanitizeUiText(scrubUiSecretValue(step.targetSelector), 160),
      elementSelector,
      textTemplate: step.textTemplate === undefined ? undefined : sanitizeUiText(scrubUiSecretValue(step.textTemplate), 240),
      keys: step.keys === undefined ? undefined : step.keys.map(key => sanitizeUiText(key, 32)),
      coords: step.coords === undefined ? undefined : { x: Math.round(step.coords.x), y: Math.round(step.coords.y) },
      expectedStateSummary: summarizeExpectedState(step.expectedState),
    }),
  }
}

/**
 * Normalize and defensively scrub a {@link DesktopSkillRecipe} before returning it over the owner Remote boundary.
 * @param recipe - Persisted desktop skill recipe.
 * @returns Deterministic, UI-safe recipe snapshot without unconstrained `unknown` fields.
 */
export function sanitizeSkillRecipeForUi(recipe: DesktopSkillRecipe): DesktopSkillRecipeView {
  const params: string[] = []
  const seenParams = new Set<string>()
  for (const rawParam of recipe.parameters) {
    const cleanParam = rawParam.trim()
    if (cleanParam.length > 0 && !seenParams.has(cleanParam)) {
      seenParams.add(cleanParam)
      params.push(cleanParam)
    }
  }
  const steps = [...recipe.steps]
    .sort((left, right) => left.stepIndex - right.stepIndex)
    .map(sanitizeStepForUi)
  return {
    id: recipe.id,
    name: sanitizeUiText(scrubUiSecretValue(recipe.name), 120) || recipe.id,
    description: sanitizeUiText(scrubUiSecretValue(recipe.description), 400),
    parameters: params,
    steps,
    createdAt: recipe.createdAt,
    updatedAt: recipe.updatedAt,
  }
}

/**
 * List persisted desktop skill recipes from {@link DesktopSkillStoreLike} for owner UI display.
 * @param skillStore - Mounted desktop skill store, or `undefined` when unavailable.
 * @param signal - Request cancellation signal.
 * @returns Sanitized recipes sorted deterministically by `id`.
 */
export async function listDesktopSkillsFromStore(
  skillStore: DesktopSkillStoreLike | undefined,
  signal: AbortSignal,
): Promise<readonly DesktopSkillRecipeView[]> {
  assertSignalNotAborted(signal)
  if (skillStore === undefined) return []
  const recipes = await skillStore.listSkills()
  assertSignalNotAborted(signal)
  return recipes
    .map(sanitizeSkillRecipeForUi)
    .sort((left, right) => left.id.localeCompare(right.id))
}

/**
 * Fetch a single persisted desktop skill recipe by identifier for owner UI inspection.
 * @param skillStore - Mounted desktop skill store, or `undefined` when unavailable.
 * @param rawSkillId - Requested recipe identifier.
 * @param signal - Request cancellation signal.
 * @returns Sanitized recipe when present, or `null` when absent.
 */
export async function getDesktopSkillFromStore(
  skillStore: DesktopSkillStoreLike | undefined,
  rawSkillId: string,
  signal: AbortSignal,
): Promise<DesktopSkillRecipeView | null> {
  const skillId = validateRemoteSkillId(rawSkillId)
  assertSignalNotAborted(signal)
  if (skillStore === undefined) return null
  const recipe = await skillStore.getSkill(skillId)
  assertSignalNotAborted(signal)
  return recipe === null ? null : sanitizeSkillRecipeForUi(recipe)
}

/**
 * Delete a persisted desktop skill recipe by identifier on behalf of the owner UI.
 * @param skillStore - Mounted desktop skill store, or `undefined` when unavailable.
 * @param rawSkillId - Recipe identifier to delete.
 * @param signal - Request cancellation signal.
 * @returns Deletion receipt `{ deleted, skillId }`.
 */
export async function deleteDesktopSkillFromStore(
  skillStore: DesktopSkillStoreLike | undefined,
  rawSkillId: string,
  signal: AbortSignal,
): Promise<{ readonly deleted: boolean; readonly skillId: string }> {
  const skillId = validateRemoteSkillId(rawSkillId)
  assertSignalNotAborted(signal)
  if (skillStore === undefined) return { deleted: false, skillId }
  const deleted = await skillStore.deleteSkill(skillId)
  assertSignalNotAborted(signal)
  return { deleted, skillId }
}
