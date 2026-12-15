/**
 * Isolated `DesktopSkillStore` persisting parameterized desktop automation recipes at
 * `$DSH_HOME/avenlo/observation/skills/<skillId>.json` (strictly isolated from `avenlo/memory` and `pluginState`).
 * Enforces user-confirmed save gates, PII/secret stripping, `{{param}}` parameterization,
 * 0-LLM `< 0.5 s` UIA/`verify_state` replay, 3-stage deterministic single-step self-healing,
 * and mandatory R2 highlighted target screenshot confirmation before any R2 step.
 * @module @deepseek-ai/dsh-avenlo-observation/src/skill-store
 */

import { randomBytes } from 'node:crypto'
import { chmod, mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ExtendedObservationBackend } from './backend.ts'
import { filterTargetWindows } from './backend.ts'
import { classifyObservationRisk, PASSWORD_GUARDED_ACTIONS } from './consent.ts'
import type { AuthorizeRiskContext, ObservationConsentManager } from './consent.ts'
import { parseScreenScope } from './screen-target.ts'
import { ObservationError, toAbortedObservationError } from './types.ts'
import type {
  DesktopSkillRecipe,
  DesktopSkillRecipeStep,
  DesktopSkillReplayResult,
  DesktopSkillStoreLike,
  ObservationAtomicAction,
  ObservationBackend,
  ObservationRiskTier,
  OcrProvider,
  OcrTextLine,
  UiElementNode,
} from './types.ts'
import { assertSignalNotAborted, isPlainObject, sanitizeUiText, scrubUiSecretValue } from './ui-tree-utils.ts'

const DSH_HOME_DIR_NAME = '.dsh'
const DSH_HOME_ENV = 'DSH_HOME'
const SKILL_FILE_MODE = 0o600
const SKILL_DIR_MODE = 0o700
const SKILL_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/iu
const TEMPLATE_PARAM_RE = /\{\{\s*([a-zA-Z0-9_.-]{1,64})\s*\}\}/gu
const EMAIL_PII_RE = /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/giu
const PHONE_PII_RE = /(?:\+?\d{1,3}[-.\s]?)?(?:\(?\d{2,4}\)?[-.\s]?)\d{3,4}[-.\s]?\d{4}\b/gu
const LONG_DIGIT_ID_RE = /\b\d{12,19}[0-9Xx]?\b/gu
const PASSWORD_SELECTOR_RE = /(?:password|passcode|passwd|pwd|pin|密码|口令|密钥)/iu
const WINDOWS_TRANSIENT_RENAME_ERRORS: ReadonlySet<string> = new Set(['EACCES', 'EBUSY', 'EPERM'])
const DEFAULT_STEP_BUDGET_MS = 500
const OCR_FUZZY_MIN_SCORE = 0.6

/** Filesystem options configuring {@link DesktopSkillStore} and {@link resolveObservationSkillsDir}. */
export interface DesktopSkillStoreOptions {
  /** Explicit `$DSH_HOME` directory override. */
  readonly dshHome?: string
  /** Environment dictionary inspected for `DSH_HOME` (defaults to `process.env`). */
  readonly env?: Readonly<Record<string, string | undefined>>
  /** Explicit skills directory override used by isolated unit tests. */
  readonly skillsDir?: string
  /** Optional default replay runtime mounted for `replaySkill` calls without explicit runtime override. */
  readonly defaultReplayRuntime?: DesktopSkillReplayRuntime
}

/** Optional bounded single-step LLM recovery callback (invoked at most once on UIA+OCR miss). */
export interface SingleStepLlmRecoveryContext {
  readonly skillId: string
  readonly step: DesktopSkillRecipeStep
  readonly resolvedTarget: string
  readonly attempt: 1
  readonly reason: string
}

/** Recovered single-step dispatch instruction returned by an optional bounded LLM recovery callback. */
export interface SingleStepLlmRecoveryResult {
  readonly action?: ObservationAtomicAction
  readonly x?: number
  readonly y?: number
  readonly elementName?: string
  readonly automationId?: string
}

/** Runtime capabilities passed into {@link DesktopSkillStore.replaySkill}. */
export interface DesktopSkillReplayRuntime {
  /** Backend executing UIA inspection, `verifyState`, and `performAction` / `performExtendedAction`. */
  readonly backend: ObservationBackend
  /** Optional Dual-Layer OCR provider used for OCR fallback when UIA `query` misses. */
  readonly ocrProvider?: OcrProvider
  /** Optional consent manager enforcing R2 highlighted target confirmation via `ctx.userQuestions`. */
  readonly consent?: ObservationConsentManager
  /** Live root Agent required when `consent` prompts `ctx.userQuestions`. */
  readonly agent?: Agent
  /** Optional standalone R2 confirmation callback (used when `consent`/`agent` are not mounted in unit tests). */
  readonly onR2Confirm?: (context: {
    readonly skillId: string
    readonly step: DesktopSkillRecipeStep
    readonly target: string
    readonly triggerReason: string
    readonly screenshotPng?: Uint8Array
    readonly bounds?: { readonly x: number; readonly y: number; readonly w: number; readonly h: number }
  }) => Promise<boolean>
  /** Optional bounded single-step LLM recovery callback (`maxRetries: 1`). */
  readonly llmRecovery?: (
    ctx: SingleStepLlmRecoveryContext,
    signal: AbortSignal,
  ) => Promise<SingleStepLlmRecoveryResult | null>
  /** Per-step local replay latency budget in milliseconds (default 500ms). */
  readonly stepBudgetMs?: number
  /** Cached password-protected UI nodes from prior observations so password guards hold without re-matching. */
  readonly cachedPasswordNodes?: readonly UiElementNode[]
}

/** Options for {@link DesktopSkillStore.confirmAndSaveSkill}. */
export interface ConfirmAndSaveSkillOptions {
  readonly recipe: DesktopSkillRecipe
  readonly parameterValues?: Readonly<Record<string, string>>
  readonly confirmToken?: string
  readonly expectedConfirmToken?: string
  readonly ctx?: Context
  readonly agent?: Agent
  readonly signal?: AbortSignal
}

function expandHomePrefix(rawPath: string): string {
  if (rawPath === '~') return homedir()
  if (rawPath.startsWith('~/') || rawPath.startsWith('~\\')) {
    return join(homedir(), rawPath.slice(2))
  }
  return rawPath
}

function isTransientWindowsRenameError(error: unknown): boolean {
  if (process.platform !== 'win32') return false
  const code = (error as NodeJS.ErrnoException | null)?.code ?? ''
  return WINDOWS_TRANSIENT_RENAME_ERRORS.has(code)
}

async function writeSkillFileAtomic(targetPath: string, content: string): Promise<void> {
  await mkdir(dirname(targetPath), { recursive: true, mode: SKILL_DIR_MODE })
  const tempPath = `${targetPath}.${String(process.pid)}.${randomBytes(6).toString('hex')}.tmp`
  try {
    await writeFile(tempPath, content, { encoding: 'utf8', mode: SKILL_FILE_MODE, flag: 'wx' })
    if (process.platform !== 'win32') {
      await chmod(tempPath, SKILL_FILE_MODE)
    }
    let delayMs = 20
    for (let attempt = 0; ; attempt += 1) {
      try {
        await rename(tempPath, targetPath)
        return
      } catch (error: unknown) {
        if (!isTransientWindowsRenameError(error) || attempt >= 8) throw error
      }
      await new Promise<void>((done) => { setTimeout(done, delayMs) })
      delayMs = Math.min(delayMs * 2, 200)
    }
  } catch (error: unknown) {
    await rm(tempPath, { force: true })
    throw error
  }
}

/**
 * Resolve `$DSH_HOME/avenlo/observation/skills` following `home-paths` precedence:
 * explicit `skillsDir`, explicit `dshHome`, non-blank `$DSH_HOME`, then `~/.dsh`.
 * @param options - Optional directory or `$DSH_HOME` overrides.
 * @returns Normalized absolute skills directory path.
 */
export function resolveObservationSkillsDir(options: DesktopSkillStoreOptions = {}): string {
  if (options.skillsDir !== undefined && options.skillsDir.trim().length > 0) {
    return resolve(expandHomePrefix(options.skillsDir.trim()))
  }
  const env = options.env ?? process.env
  const configuredHome = options.dshHome !== undefined && options.dshHome.trim().length > 0
    ? options.dshHome.trim()
    : undefined
  const envHome = env[DSH_HOME_ENV]
  const rootRaw = configuredHome
    ?? (envHome !== undefined && envHome.trim().length > 0 ? envHome.trim() : join(homedir(), DSH_HOME_DIR_NAME))
  return join(resolve(expandHomePrefix(rootRaw)), 'avenlo', 'observation', 'skills')
}

/**
 * Validate a skill identifier (`[a-zA-Z0-9_-]{1,64}`) to prevent path traversal.
 * @param skillId - Candidate recipe ID.
 * @returns Trimmed validated skill ID.
 */
function validateSkillId(skillId: string): string {
  const trimmed = skillId.trim()
  if (!SKILL_ID_RE.test(trimmed)) {
    throw new ObservationError(
      'INVALID_ACTION',
      `observation: 非法技能标识符 "${skillId}"（仅允许字母、数字、下划线或连字符，长度 1–64）`,
    )
  }
  return trimmed
}

/**
 * Scrub obvious PII (emails, phone numbers, long numeric IDs) and credentials/tokens from a recipe string.
 * @param input - Raw string captured during demonstration.
 * @returns Redacted string safe for recipe storage.
 */
function scrubSkillPii(input: string): string {
  return scrubUiSecretValue(input)
    .replace(EMAIL_PII_RE, '[EMAIL_REDACTED]')
    .replace(PHONE_PII_RE, (match) => {
      const digits = match.replace(/\D/gu, '')
      return digits.length >= 7 ? '[PHONE_REDACTED]' : match
    })
    .replace(LONG_DIGIT_ID_RE, '[PII_REDACTED]')
}

function parameterizeText(
  raw: string,
  parameterValues: Readonly<Record<string, string>> | undefined,
  discoveredParams: Set<string>,
): string {
  let out = raw
  if (parameterValues !== undefined) {
    const entries = Object.entries(parameterValues)
      .filter(([key, val]) => key.trim().length > 0 && val.length > 0)
      .sort((a, b) => b[1].length - a[1].length)
    for (const [key, literal] of entries) {
      const paramName = key.trim()
      if (out.includes(literal)) {
        out = out.split(literal).join(`{{${paramName}}}`)
        discoveredParams.add(paramName)
      }
    }
  }
  out = scrubSkillPii(out)
  for (const match of out.matchAll(TEMPLATE_PARAM_RE)) {
    const paramName = match[1]
    if (paramName !== undefined) {
      discoveredParams.add(paramName)
    }
  }
  return out
}

function isPointInPasswordNodeBounds(
  point: { readonly x: number; readonly y: number },
  node: UiElementNode,
): boolean {
  const { x, y, w, h } = node.bounds
  return w > 0 && h > 0 && point.x >= x && point.x <= x + w && point.y >= y && point.y <= y + h
}

function isPasswordSelector(selector?: DesktopSkillRecipeStep['elementSelector']): boolean {
  if (selector === undefined) return false
  const joined = [selector.role ?? '', selector.name ?? '', selector.automationId ?? ''].join(' ')
  return PASSWORD_SELECTOR_RE.test(joined)
}

function resolveStepRiskTier(step: DesktopSkillRecipeStep): ObservationRiskTier {
  if (step.riskTier === 'R2' || isPasswordSelector(step.elementSelector)) {
    return 'R2'
  }
  const classified = classifyObservationRisk({
    tier: 'control',
    ...(step.targetSelector === undefined ? {} : { rawTarget: step.targetSelector }),
    actionKind: step.action,
    ...(step.elementSelector?.name === undefined ? {} : { elementName: step.elementSelector.name }),
    ...(step.elementSelector?.automationId === undefined ? {} : { automationId: step.elementSelector.automationId }),
    ...(step.keys === undefined ? {} : { keys: step.keys }),
    skillStepRiskTier: step.riskTier,
  })
  return classified.rule.tier === 'R2' ? 'R2' : step.riskTier
}

/**
 * Strip PII/passwords/tokens, parameterize literal values into `{{param}}`, and upgrade any
 * step matching R2 semantic/privilege rules to `riskTier: 'R2'`.
 * @param recipe - Candidate desktop skill recipe.
 * @param parameterValues - Optional `{ paramName: literalValue }` map to templatize.
 * @returns Sanitized, parameterized {@link DesktopSkillRecipe}.
 */
export function sanitizeAndParameterizeRecipe(
  recipe: DesktopSkillRecipe,
  parameterValues?: Readonly<Record<string, string>>,
): DesktopSkillRecipe {
  const id = validateSkillId(recipe.id)
  const discoveredParams = new Set<string>(
    recipe.parameters.map(p => p.trim()).filter(p => p.length > 0),
  )

  const sanitizedSteps: DesktopSkillRecipeStep[] = recipe.steps.map((step, idx) => {
    const passwordTarget = isPasswordSelector(step.elementSelector)
    const targetSelector = step.targetSelector === undefined
      ? undefined
      : parameterizeText(step.targetSelector, parameterValues, discoveredParams)
    const elementSelector = step.elementSelector === undefined
      ? undefined
      : {
        ...(step.elementSelector.role === undefined ? {} : { role: sanitizeUiText(step.elementSelector.role, 64) }),
        ...(step.elementSelector.name === undefined
          ? {}
          : { name: parameterizeText(step.elementSelector.name, parameterValues, discoveredParams) }),
        ...(step.elementSelector.automationId === undefined
          ? {}
          : { automationId: parameterizeText(step.elementSelector.automationId, parameterValues, discoveredParams) }),
      }
    const textTemplate = passwordTarget
      ? ''
      : (step.textTemplate === undefined
        ? undefined
        : parameterizeText(step.textTemplate, parameterValues, discoveredParams))
    const sanitizedStep: DesktopSkillRecipeStep = {
      stepIndex: idx,
      action: step.action,
      riskTier: 'R1',
      ...(targetSelector === undefined ? {} : { targetSelector }),
      ...(elementSelector === undefined ? {} : { elementSelector }),
      ...(textTemplate === undefined ? {} : { textTemplate }),
      ...(step.keys === undefined ? {} : { keys: [...step.keys] }),
      ...(step.coords === undefined ? {} : { coords: { x: Math.round(step.coords.x), y: Math.round(step.coords.y) } }),
      ...(step.expectedState === undefined ? {} : { expectedState: step.expectedState }),
    }
    return {
      ...sanitizedStep,
      riskTier: resolveStepRiskTier(sanitizedStep),
    }
  })

  const now = new Date().toISOString()
  return {
    id,
    name: sanitizeUiText(scrubSkillPii(recipe.name), 120) || id,
    description: sanitizeUiText(scrubSkillPii(recipe.description), 400),
    parameters: [...discoveredParams],
    steps: sanitizedSteps,
    createdAt: recipe.createdAt || now,
    updatedAt: now,
  }
}

function renderTemplate(
  template: string,
  params: Readonly<Record<string, string>>,
): string {
  return template.replace(TEMPLATE_PARAM_RE, (_full, rawName: string) => {
    const name = rawName.trim()
    if (!Object.hasOwn(params, name)) {
      throw new ObservationError('INVALID_ACTION', `observation: 缺少技能回放参数 "{{${name}}}"`)
    }
    return params[name] ?? ''
  })
}

const VALID_ATOMIC_ACTIONS = new Set<ObservationAtomicAction['kind']>([
  'click',
  'double_click',
  'triple_click',
  'hover',
  'drag',
  'scroll',
  'type_text',
  'press_key',
  'hotkey',
  'invoke_element',
  'set_value',
  'wait',
])

function parseSkillStepJson(raw: unknown): DesktopSkillRecipeStep | null {
  if (!isPlainObject(raw)) return null
  if (typeof raw.stepIndex !== 'number' || !Number.isInteger(raw.stepIndex) || raw.stepIndex < 0) return null
  if (typeof raw.action !== 'string' || !VALID_ATOMIC_ACTIONS.has(raw.action as ObservationAtomicAction['kind'])) return null
  if (raw.riskTier !== 'R0' && raw.riskTier !== 'R1' && raw.riskTier !== 'R2') return null

  let elementSelector: DesktopSkillRecipeStep['elementSelector']
  if (raw.elementSelector !== undefined) {
    if (!isPlainObject(raw.elementSelector)) return null
    if (raw.elementSelector.role !== undefined && typeof raw.elementSelector.role !== 'string') return null
    if (raw.elementSelector.name !== undefined && typeof raw.elementSelector.name !== 'string') return null
    if (raw.elementSelector.automationId !== undefined && typeof raw.elementSelector.automationId !== 'string') return null
    elementSelector = {
      ...(typeof raw.elementSelector.role === 'string' ? { role: raw.elementSelector.role } : {}),
      ...(typeof raw.elementSelector.name === 'string' ? { name: raw.elementSelector.name } : {}),
      ...(typeof raw.elementSelector.automationId === 'string'
        ? { automationId: raw.elementSelector.automationId }
        : {}),
    }
  }

  let keys: readonly string[] | undefined
  if (raw.keys !== undefined) {
    if (!Array.isArray(raw.keys) || !raw.keys.every(k => typeof k === 'string')) return null
    keys = [...raw.keys]
  }

  let coords: { readonly x: number; readonly y: number } | undefined
  if (raw.coords !== undefined) {
    if (
      !isPlainObject(raw.coords)
      || typeof raw.coords.x !== 'number'
      || !Number.isFinite(raw.coords.x)
      || typeof raw.coords.y !== 'number'
      || !Number.isFinite(raw.coords.y)
    ) {
      return null
    }
    coords = { x: raw.coords.x, y: raw.coords.y }
  }

  if (raw.targetSelector !== undefined && typeof raw.targetSelector !== 'string') return null
  if (raw.textTemplate !== undefined && typeof raw.textTemplate !== 'string') return null
  if (raw.expectedState !== undefined && !isPlainObject(raw.expectedState)) return null

  return {
    stepIndex: raw.stepIndex,
    action: raw.action as ObservationAtomicAction['kind'],
    riskTier: raw.riskTier,
    ...(typeof raw.targetSelector === 'string' ? { targetSelector: raw.targetSelector } : {}),
    ...(elementSelector === undefined ? {} : { elementSelector }),
    ...(typeof raw.textTemplate === 'string' ? { textTemplate: raw.textTemplate } : {}),
    ...(keys === undefined ? {} : { keys }),
    ...(coords === undefined ? {} : { coords }),
    ...(isPlainObject(raw.expectedState) ? { expectedState: raw.expectedState } : {}),
  }
}

function parseSkillRecipeJson(raw: string): DesktopSkillRecipe | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return null
  }
  if (!isPlainObject(parsed)) return null
  if (
    typeof parsed.id !== 'string'
    || typeof parsed.name !== 'string'
    || typeof parsed.description !== 'string'
    || !Array.isArray(parsed.parameters)
    || !parsed.parameters.every(p => typeof p === 'string')
    || !Array.isArray(parsed.steps)
    || typeof parsed.createdAt !== 'string'
    || typeof parsed.updatedAt !== 'string'
  ) {
    return null
  }
  if (!SKILL_ID_RE.test(parsed.id.trim())) return null
  const steps: DesktopSkillRecipeStep[] = []
  for (const rawStep of parsed.steps) {
    const parsedStep = parseSkillStepJson(rawStep)
    if (parsedStep === null) return null
    steps.push(parsedStep)
  }
  return {
    id: parsed.id,
    name: parsed.name,
    description: parsed.description,
    parameters: [...parsed.parameters],
    steps,
    createdAt: parsed.createdAt,
    updatedAt: parsed.updatedAt,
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
function matchOcrLineFuzzy(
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

function matchUiElement(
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

function isExtendedBackend(backend: ObservationBackend): backend is ExtendedObservationBackend {
  return 'performExtendedAction' in backend || 'verifyState' in backend
}

function buildAtomicActionsFromStep(
  step: DesktopSkillRecipeStep,
  target: string,
  textValue: string | undefined,
  coords: { readonly x: number; readonly y: number } | undefined,
  selector: DesktopSkillRecipeStep['elementSelector'],
  matchedUiaElement: boolean,
): readonly ObservationAtomicAction[] {
  switch (step.action) {
    case 'click':
    case 'double_click':
    case 'triple_click':
      return [{
        kind: step.action,
        target,
        x: coords?.x ?? 0,
        y: coords?.y ?? 0,
        button: 'left',
      }]
    case 'hover':
      return [{
        kind: 'hover',
        target,
        x: coords?.x ?? 0,
        y: coords?.y ?? 0,
      }]
    case 'drag':
      return [{
        kind: 'drag',
        target,
        x: coords?.x ?? 0,
        y: coords?.y ?? 0,
        toX: coords?.x ?? 0,
        toY: coords?.y ?? 0,
        button: 'left',
      }]
    case 'scroll':
      return [{
        kind: 'scroll',
        target,
        ...(coords === undefined ? {} : { x: coords.x, y: coords.y }),
        deltaY: -3,
      }]
    case 'type_text':
      return [{
        kind: 'type_text',
        target,
        text: textValue ?? '',
      }]
    case 'press_key':
      return [{
        kind: 'press_key',
        target,
        key: step.keys?.[0] ?? 'Enter',
      }]
    case 'hotkey':
      return [{
        kind: 'hotkey',
        target,
        keys: step.keys ?? ['Enter'],
      }]
    case 'invoke_element':
      return [{
        kind: 'invoke_element',
        target,
        ...(selector?.automationId === undefined ? {} : { automationId: selector.automationId }),
        ...(selector?.name === undefined ? {} : { name: selector.name }),
        ...(selector?.role === undefined ? {} : { controlType: selector.role }),
      }]
    case 'set_value':
      if (!matchedUiaElement && coords !== undefined) {
        return [
          {
            kind: 'click',
            target,
            x: coords.x,
            y: coords.y,
            button: 'left',
          },
          {
            kind: 'type_text',
            target,
            text: textValue ?? '',
          },
        ]
      }
      return [{
        kind: 'set_value',
        target,
        ...(selector?.automationId === undefined ? {} : { automationId: selector.automationId }),
        ...(selector?.name === undefined ? {} : { name: selector.name }),
        ...(selector?.role === undefined ? {} : { controlType: selector.role }),
        text: textValue ?? '',
      }]
    case 'wait':
      return [{
        kind: 'wait',
        target,
        durationMs: 100,
      }]
  }
}

/**
 * Isolated desktop skill recipe store backed by `$DSH_HOME/avenlo/observation/skills/<skillId>.json`.
 * Implements {@link DesktopSkillStoreLike} for mounting into `ObservationExtensionHub`.
 */
export class DesktopSkillStore implements DesktopSkillStoreLike {
  private readonly dirPath: string
  private readonly defaultReplayRuntime: DesktopSkillReplayRuntime | undefined
  private writeQueue: Promise<void> = Promise.resolve()
  private skillsCache: readonly DesktopSkillRecipe[] | null = null
  private readonly skillEntryCache = new Map<string, {
    readonly mtimeMs: number
    readonly size: number
    readonly recipe: DesktopSkillRecipe | null
  }>()

  constructor(options: DesktopSkillStoreOptions = {}) {
    this.dirPath = resolveObservationSkillsDir(options)
    this.defaultReplayRuntime = options.defaultReplayRuntime
  }

  /**
   * Return the resolved `$DSH_HOME/avenlo/observation/skills` directory path.
   * @returns Absolute skills directory path.
   */
  skillsDir(): string {
    return this.dirPath
  }

  /**
   * Resolve the file path for `<skillId>.json` after validating `skillId`.
   * @param skillId - Validated skill recipe identifier.
   * @returns Absolute filesystem path for `<skillId>.json`.
   */
  skillFilePath(skillId: string): string {
    const validated = validateSkillId(skillId)
    return join(this.dirPath, `${validated}.json`)
  }

  /** List all persisted {@link DesktopSkillRecipe} entries in deterministic order. */
  async listSkills(): Promise<readonly DesktopSkillRecipe[]> {
    if (this.skillsCache !== null) {
      return this.skillsCache
    }
    let entries: string[]
    try {
      entries = await readdir(this.dirPath)
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException | null)?.code === 'ENOENT') {
        this.skillsCache = []
        return []
      }
      throw error
    }
    const recipes: DesktopSkillRecipe[] = []
    for (const name of entries.sort()) {
      if (!name.endsWith('.json')) continue
      try {
        const filePath = join(this.dirPath, name)
        const fileStat = await stat(filePath)
        const id = name.slice(0, -5)
        const cachedEntry = this.skillEntryCache.get(id)
        let parsed: DesktopSkillRecipe | null
        if (cachedEntry !== undefined && cachedEntry.mtimeMs === fileStat.mtimeMs && cachedEntry.size === fileStat.size) {
          parsed = cachedEntry.recipe
        } else {
          const raw = await readFile(filePath, 'utf8')
          parsed = parseSkillRecipeJson(raw)
          this.skillEntryCache.set(id, { mtimeMs: fileStat.mtimeMs, size: fileStat.size, recipe: parsed })
        }
        if (parsed !== null) {
          recipes.push(parsed)
        }
      } catch {
        // Ignore unreadable or malformed recipe files rather than crashing listing.
      }
    }
    this.skillsCache = recipes
    return recipes
  }

  /** Load a single {@link DesktopSkillRecipe} by ID using `stat`-validated cache, or `null` if missing/corrupt. */
  async getSkill(skillId: string): Promise<DesktopSkillRecipe | null> {
    const validatedId = validateSkillId(skillId)
    const path = join(this.dirPath, `${validatedId}.json`)
    try {
      const fileStat = await stat(path)
      const cached = this.skillEntryCache.get(validatedId)
      if (cached !== undefined && cached.mtimeMs === fileStat.mtimeMs && cached.size === fileStat.size) {
        return cached.recipe
      }
      const raw = await readFile(path, 'utf8')
      const recipe = parseSkillRecipeJson(raw)
      this.skillEntryCache.set(validatedId, { mtimeMs: fileStat.mtimeMs, size: fileStat.size, recipe })
      return recipe
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException | null)?.code === 'ENOENT') {
        this.skillEntryCache.delete(validatedId)
        this.skillsCache = null
        return null
      }
      throw error
    }
  }

  /**
   * Persist a recipe ONLY when `confirmedByUser === true`. Never auto-saves.
   * Strips PII/passwords/tokens, extracts `{{param}}` variables, and enforces R2 tags before atomic write.
   * @param recipe - Candidate desktop skill recipe.
   * @param confirmedByUser - Explicit user-confirmation boolean gate (`false` always rejects).
   * @returns Sanitized persisted recipe.
   */
  async saveSkill(recipe: DesktopSkillRecipe, confirmedByUser: boolean): Promise<DesktopSkillRecipe> {
    if (!confirmedByUser) {
      throw new ObservationError(
        'CONTROL_DENIED',
        'observation: DesktopSkillStore 禁止自动保存技能配方，必须经用户显式确认（confirmedByUser=true）',
      )
    }
    const sanitized = sanitizeAndParameterizeRecipe(recipe)
    const targetPath = this.skillFilePath(sanitized.id)
    const runWrite = async (): Promise<DesktopSkillRecipe> => {
      this.skillsCache = null
      this.skillEntryCache.delete(sanitized.id)
      await writeSkillFileAtomic(targetPath, `${JSON.stringify(sanitized, null, 2)}\n`)
      this.skillsCache = null
      const fileStat = await stat(targetPath).catch(() => undefined)
      if (fileStat !== undefined) {
        this.skillEntryCache.set(sanitized.id, { mtimeMs: fileStat.mtimeMs, size: fileStat.size, recipe: sanitized })
      }
      return sanitized
    }
    const next = this.writeQueue.then(runWrite, runWrite)
    this.writeQueue = next.then(() => undefined, () => undefined)
    return next
  }

  /**
   * User-confirmed save helper accepting either a verified explicit confirm token OR interactive
   * `ctx.userQuestions.ask` approval, stripping PII and parameterizing `{{param}}` before save.
   * @param options - Candidate recipe, parameter values, and confirmation channel.
   * @returns Sanitized persisted recipe.
   */
  async confirmAndSaveSkill(options: ConfirmAndSaveSkillOptions): Promise<DesktopSkillRecipe> {
    const sanitized = sanitizeAndParameterizeRecipe(options.recipe, options.parameterValues)
    if (
      options.confirmToken !== undefined
      && options.expectedConfirmToken !== undefined
      && options.confirmToken.length > 0
      && options.confirmToken === options.expectedConfirmToken
    ) {
      return this.saveSkill(sanitized, true)
    }

    const questions = options.ctx?.get('userQuestions')
    if (questions === undefined || options.agent === undefined) {
      throw new ObservationError(
        'CONTROL_DENIED',
        'observation: 保存桌面技能配方需要用户显式确认令牌或 userQuestions 交互确认',
      )
    }

    const paramList = sanitized.parameters.length > 0 ? sanitized.parameters.join(', ') : '无'
    const approveLabel = '确认保存技能配方 (Save skill recipe)'
    const denyLabel = '拒绝 (Deny)'
    const answerBatch = await questions.ask({
      agent: options.agent,
      signal: options.signal ?? new AbortController().signal,
      questions: [
        {
          id: 'avenlo-skill-save-confirm',
          header: '保存自动化技能配方',
          question: `是否将「${sanitized.name}」保存为可复用的桌面技能配方（共 ${String(sanitized.steps.length)} 步）？`,
          detail: `技能 ID：${sanitized.id}；已脱敏并提取参数：${paramList}。高风险 R2 步骤回放时仍会强制暂停并要求截图确认。`,
          options: [
            { label: approveLabel },
            { label: denyLabel },
          ],
        },
      ],
    })
    const chosen = answerBatch.answers[0]?.selected[0]
    if (chosen !== approveLabel) {
      throw new ObservationError('CONTROL_DENIED', 'observation: 用户取消了保存桌面技能配方')
    }
    return this.saveSkill(sanitized, true)
  }

  /** Delete a persisted recipe by ID. Returns `true` if deleted, `false` if absent. */
  async deleteSkill(skillId: string): Promise<boolean> {
    const validatedId = validateSkillId(skillId)
    const path = join(this.dirPath, `${validatedId}.json`)
    try {
      await rm(path)
      this.skillsCache = null
      this.skillEntryCache.delete(validatedId)
      return true
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException | null)?.code === 'ENOENT') {
        this.skillEntryCache.delete(validatedId)
        return false
      }
      throw error
    }
  }

  /**
   * Replay a stored recipe with 0 LLM calls (`< 500 ms` local step budget) via `CuaDriver` UIA selector
   * + `verify_state`, enforcing an R2 highlighted screenshot confirmation before ANY R2 step,
   * and running deterministic single-step mismatch self-healing (`get_window_state(query)` ->
   * Dual-Layer OCR `ocr_<n>` fuzzy match -> 1 bounded single-step LLM recovery callback).
   * @param skillId - Stored skill identifier.
   * @param params - Runtime parameter substitutions for `{{param}}` placeholders.
   * @param signal - Per-run cancellation signal.
   * @param runtimeOverride - Optional replay runtime overriding `defaultReplayRuntime`.
   * @returns Structured replay summary.
   */
  async replaySkill(
    skillId: string,
    params: Readonly<Record<string, string>>,
    signal: AbortSignal,
    runtimeOverride?: DesktopSkillReplayRuntime,
  ): Promise<DesktopSkillReplayResult> {
    const startedAt = Date.now()
    if (signal.aborted) {
      throw toAbortedObservationError(signal.reason)
    }
    const recipe = await this.getSkill(skillId)
    if (recipe === null) {
      return {
        ok: false,
        skillId,
        completedSteps: 0,
        totalSteps: 0,
        elapsedMs: Math.max(0, Date.now() - startedAt),
        error: `observation: 未找到技能配方 "${skillId}"`,
      }
    }

    const runtime = runtimeOverride ?? this.defaultReplayRuntime
    if (runtime === undefined) {
      return {
        ok: false,
        skillId: recipe.id,
        completedSteps: 0,
        totalSteps: recipe.steps.length,
        elapsedMs: Math.max(0, Date.now() - startedAt),
        error: 'observation: 未提供桌面技能回放执行后端 (DesktopSkillReplayRuntime)',
      }
    }

    const totalSteps = recipe.steps.length
    const stepBudgetMs = Math.max(50, runtime.stepBudgetMs ?? DEFAULT_STEP_BUDGET_MS)
    const initialControlGen = runtime.consent !== undefined && runtime.agent !== undefined
      ? runtime.consent.controlGeneration(runtime.agent.session.id)
      : 0

    interface ReplayWindowMeta {
      readonly pid?: number
      readonly windowId?: string
      readonly exePath?: string
      readonly title?: string
      readonly processName?: string
    }
    let completedSteps = 0
    let cachedWindowsTarget: string | undefined
    let cachedActiveWindowMeta: ReplayWindowMeta = {}
    const resolveWindowMetaForTarget = async (
      target: string,
      stepSignal: AbortSignal,
    ): Promise<ReplayWindowMeta> => {
      const windows = await runtime.backend.listWindows(stepSignal)
      const candidates = target !== 'screen'
        ? (() => {
          try {
            return filterTargetWindows(windows, target)
          } catch {
            return []
          }
        })()
        : windows
      const matchedWindow = candidates.find(w => w.isForeground === true) ?? candidates[0]
      if (matchedWindow === undefined) return {}
      return {
        pid: matchedWindow.id,
        ...(matchedWindow.windowId === undefined ? {} : { windowId: matchedWindow.windowId }),
        ...(matchedWindow.exePath === undefined ? {} : { exePath: matchedWindow.exePath }),
        title: matchedWindow.title,
        processName: matchedWindow.processName,
      }
    }
    const doesMetaCoverTarget = (meta: ReplayWindowMeta, target: string): boolean => {
      if (meta.pid === undefined) return false
      if (target === 'screen') return true
      try {
        return filterTargetWindows(
          [{
            id: meta.pid,
            processName: meta.processName ?? '',
            title: meta.title ?? '',
            ...(meta.windowId === undefined ? {} : { windowId: meta.windowId }),
            ...(meta.exePath === undefined ? {} : { exePath: meta.exePath }),
          }],
          target,
        ).length > 0
      } catch {
        return false
      }
    }
    const knownPasswordNodes: UiElementNode[] = [
      ...(runtime.cachedPasswordNodes ?? []).filter(node => node.isPassword === true),
    ]
    const inspectedTargetsForPassword = new Set<string>()
    const recordPasswordNodes = (elements: readonly UiElementNode[] | undefined): void => {
      if (elements === undefined) return
      for (const el of elements) {
        if (el.isPassword !== true) continue
        const duplicate = knownPasswordNodes.some(existing =>
          (el.elementToken !== undefined && existing.elementToken === el.elementToken)
          || (
            existing.bounds.x === el.bounds.x
            && existing.bounds.y === el.bounds.y
            && existing.bounds.w === el.bounds.w
            && existing.bounds.h === el.bounds.h
            && existing.name === el.name
          ),
        )
        if (!duplicate) {
          knownPasswordNodes.push(el)
        }
      }
    }

    for (const step of recipe.steps) {
      assertSignalNotAborted(signal)
      if (
        runtime.consent !== undefined
        && runtime.agent !== undefined
        && runtime.consent.controlGeneration(runtime.agent.session.id) !== initialControlGen
      ) {
        return {
          ok: false,
          skillId: recipe.id,
          completedSteps,
          totalSteps,
          elapsedMs: Math.max(0, Date.now() - startedAt),
          error: 'observation: 控制权限已在技能回放期间被撤销，已停止后续步骤',
        }
      }

      const stepStartedAt = Date.now()
      const stepSignal = AbortSignal.any([signal])

      let targetLabel: string
      let renderedText: string | undefined
      let renderedSelector: DesktopSkillRecipeStep['elementSelector']
      try {
        targetLabel = step.targetSelector !== undefined && step.targetSelector.trim().length > 0
          ? renderTemplate(step.targetSelector, params)
          : 'screen'
        renderedText = step.textTemplate === undefined ? undefined : renderTemplate(step.textTemplate, params)
        renderedSelector = step.elementSelector === undefined
          ? undefined
          : {
            ...(step.elementSelector.role === undefined ? {} : { role: step.elementSelector.role }),
            ...(step.elementSelector.name === undefined ? {} : { name: renderTemplate(step.elementSelector.name, params) }),
            ...(step.elementSelector.automationId === undefined
              ? {}
              : { automationId: renderTemplate(step.elementSelector.automationId, params) }),
          }
      } catch (err: unknown) {
        return {
          ok: false,
          skillId: recipe.id,
          completedSteps,
          totalSteps,
          elapsedMs: Math.max(0, Date.now() - startedAt),
          error: err instanceof Error ? err.message : String(err),
        }
      }

      let matchedElement: UiElementNode | undefined
      let matchedOcrLine: OcrTextLine | undefined
      let resolvedCoords = step.coords
      let recoveredAction: ObservationAtomicAction | undefined
      if (cachedWindowsTarget !== targetLabel) {
        cachedActiveWindowMeta = await resolveWindowMetaForTarget(targetLabel, stepSignal)
        cachedWindowsTarget = targetLabel
      }

      if (renderedSelector !== undefined) {
        const uiQuery = renderedSelector.name ?? renderedSelector.automationId ?? renderedSelector.role
        const initialInspect = await runtime.backend.inspectScreen(
          {
            target: targetLabel,
            includeScreenshot: false,
            includeUiTree: true,
            ...(uiQuery === undefined ? {} : { uiQuery }),
          },
          stepSignal,
        )
        recordPasswordNodes(initialInspect.uiTree?.elements)
        if (initialInspect.uiTree !== undefined) {
          matchedElement = matchUiElement(initialInspect.uiTree.elements, renderedSelector)
        }

        if (matchedElement === undefined && uiQuery !== undefined) {
          const broadInspect = await runtime.backend.inspectScreen(
            {
              target: targetLabel,
              includeScreenshot: false,
              includeUiTree: true,
            },
            stepSignal,
          )
          recordPasswordNodes(broadInspect.uiTree?.elements)
          if (broadInspect.uiTree !== undefined) {
            matchedElement = matchUiElement(broadInspect.uiTree.elements, renderedSelector)
          }
        } else if (uiQuery === undefined) {
          inspectedTargetsForPassword.add(targetLabel)
        }

        if (matchedElement === undefined && runtime.ocrProvider !== undefined && renderedSelector.name !== undefined) {
          const ocrShot = await runtime.backend.inspectScreen(
            { target: targetLabel, includeScreenshot: true, includeUiTree: false },
            stepSignal,
          )
          if (ocrShot.screenshotPng !== undefined && ocrShot.screenshotPng.byteLength > 0) {
            const ocrRes = await runtime.ocrProvider.recognizePng(ocrShot.screenshotPng, stepSignal)
            if (ocrRes.ok) {
              matchedOcrLine = matchOcrLineFuzzy(ocrRes.lines, renderedSelector.name)
            }
          }
        }

        if (matchedElement === undefined && matchedOcrLine === undefined) {
          if (runtime.llmRecovery === undefined) {
            return {
              ok: false,
              skillId: recipe.id,
              completedSteps,
              totalSteps,
              elapsedMs: Math.max(0, Date.now() - startedAt),
              error: `observation: 技能「${recipe.id}」第 ${String(step.stepIndex + 1)} 步元素未匹配且无自愈恢复器`,
            }
          }
          const recovered = await runtime.llmRecovery(
            {
              skillId: recipe.id,
              step,
              resolvedTarget: targetLabel,
              attempt: 1,
              reason: 'uia_and_ocr_selector_miss',
            },
            stepSignal,
          )
          if (recovered === null) {
            return {
              ok: false,
              skillId: recipe.id,
              completedSteps,
              totalSteps,
              elapsedMs: Math.max(0, Date.now() - startedAt),
              error: `observation: 技能「${recipe.id}」第 ${String(step.stepIndex + 1)} 步单步自愈恢复失败`,
            }
          }
          if (recovered.action !== undefined) {
            recoveredAction = recovered.action
          }
          if (recovered.x !== undefined && recovered.y !== undefined) {
            resolvedCoords = { x: Math.round(recovered.x), y: Math.round(recovered.y) }
          }
          if (recovered.elementName !== undefined || recovered.automationId !== undefined) {
            renderedSelector = {
              ...renderedSelector,
              ...(recovered.elementName === undefined ? {} : { name: recovered.elementName }),
              ...(recovered.automationId === undefined ? {} : { automationId: recovered.automationId }),
            }
          }
        }

        if (matchedElement !== undefined) {
          resolvedCoords = matchedElement.center
        } else if (matchedOcrLine !== undefined) {
          resolvedCoords = matchedOcrLine.center
        }
      } else if (PASSWORD_GUARDED_ACTIONS.has(step.action) && !inspectedTargetsForPassword.has(targetLabel)) {
        inspectedTargetsForPassword.add(targetLabel)
        const passwordScan = await runtime.backend.inspectScreen(
          { target: targetLabel, includeScreenshot: false, includeUiTree: true },
          stepSignal,
        ).catch(() => undefined)
        recordPasswordNodes(passwordScan?.uiTree?.elements)
      }

      const effectiveTarget = recoveredAction !== undefined
        && 'target' in recoveredAction
        && typeof recoveredAction.target === 'string'
        && recoveredAction.target.trim().length > 0
        ? recoveredAction.target.trim()
        : targetLabel
      const effectiveActionKind = recoveredAction?.kind ?? step.action
      const effectiveKeys = recoveredAction?.kind === 'hotkey'
        ? recoveredAction.keys
        : step.keys
      const effectiveElementName = (recoveredAction !== undefined && 'name' in recoveredAction && typeof recoveredAction.name === 'string'
        ? recoveredAction.name
        : undefined) ?? matchedElement?.name ?? renderedSelector?.name
      const effectiveAutomationId = (recoveredAction !== undefined && 'automationId' in recoveredAction && typeof recoveredAction.automationId === 'string'
        ? recoveredAction.automationId
        : undefined) ?? matchedElement?.automationId ?? renderedSelector?.automationId
      const effectiveCoords = recoveredAction !== undefined
        && 'x' in recoveredAction
        && typeof recoveredAction.x === 'number'
        && 'y' in recoveredAction
        && typeof recoveredAction.y === 'number'
        ? { x: Math.round(recoveredAction.x), y: Math.round(recoveredAction.y) }
        : resolvedCoords

      if (
        effectiveTarget !== targetLabel
        && PASSWORD_GUARDED_ACTIONS.has(effectiveActionKind)
        && !inspectedTargetsForPassword.has(effectiveTarget)
      ) {
        inspectedTargetsForPassword.add(effectiveTarget)
        const recoveredScan = await runtime.backend.inspectScreen(
          { target: effectiveTarget, includeScreenshot: false, includeUiTree: true },
          stepSignal,
        ).catch(() => undefined)
        recordPasswordNodes(recoveredScan?.uiTree?.elements)
      }

      const isPasswordGuardedAction = PASSWORD_GUARDED_ACTIONS.has(effectiveActionKind)
        || PASSWORD_GUARDED_ACTIONS.has(step.action)
      const hitsKnownPasswordBox = effectiveCoords !== undefined
        && knownPasswordNodes.some(node => isPointInPasswordNodeBounds(effectiveCoords, node))
      const selectorAutomationIds = new Set<string>(
        [effectiveAutomationId, renderedSelector?.automationId]
          .filter((v): v is string => v !== undefined && v.trim().length > 0)
          .map(v => v.trim()),
      )
      const selectorNamesLower = new Set<string>(
        [effectiveElementName, renderedSelector?.name]
          .filter((v): v is string => v !== undefined && v.trim().length > 0)
          .map(v => v.trim().toLowerCase()),
      )
      const matchesKnownPasswordSelector = (selectorAutomationIds.size > 0 || selectorNamesLower.size > 0)
        && knownPasswordNodes.some((node) => {
          if (node.automationId !== undefined && selectorAutomationIds.has(node.automationId.trim())) {
            return true
          }
          const nodeNameLower = node.name.trim().toLowerCase()
          if (nodeNameLower.length > 0 && selectorNamesLower.has(nodeNameLower)) {
            return true
          }
          return false
        })
      const matchesPasswordSemantic = isPasswordSelector(renderedSelector)
        || (effectiveElementName !== undefined && PASSWORD_SELECTOR_RE.test(effectiveElementName))
        || (effectiveAutomationId !== undefined && PASSWORD_SELECTOR_RE.test(effectiveAutomationId))

      if (
        isPasswordGuardedAction
        && (matchedElement?.isPassword === true || hitsKnownPasswordBox || matchesKnownPasswordSelector || matchesPasswordSemantic)
      ) {
        return {
          ok: false,
          skillId: recipe.id,
          completedSteps,
          totalSteps,
          elapsedMs: Math.max(0, Date.now() - startedAt),
          pendingR2StepIndex: step.stepIndex,
          error: 'observation: 密码框禁止自动回放操作 (CONTROL_DENIED)',
        }
      }

      let activeWindowMeta = cachedActiveWindowMeta
      if (
        effectiveTarget !== targetLabel
        || effectiveTarget !== cachedWindowsTarget
        || (
          recoveredAction !== undefined
          && (!doesMetaCoverTarget(activeWindowMeta, effectiveTarget) || parseScreenScope(effectiveTarget) !== undefined)
        )
      ) {
        activeWindowMeta = await resolveWindowMetaForTarget(effectiveTarget, stepSignal)
        cachedWindowsTarget = effectiveTarget
        cachedActiveWindowMeta = activeWindowMeta
      }

      const riskInput = {
        tier: 'control' as const,
        rawTarget: effectiveTarget,
        actionKind: effectiveActionKind,
        ...(effectiveElementName === undefined ? {} : { elementName: effectiveElementName }),
        ...(effectiveAutomationId === undefined ? {} : { automationId: effectiveAutomationId }),
        ...(matchedOcrLine !== undefined ? { ocrText: matchedOcrLine.text } : {}),
        ...(activeWindowMeta.title !== undefined ? { windowTitle: activeWindowMeta.title } : {}),
        ...(activeWindowMeta.processName !== undefined ? { processName: activeWindowMeta.processName } : {}),
        ...(effectiveKeys !== undefined ? { keys: effectiveKeys } : {}),
        skillStepRiskTier: step.riskTier,
      }
      const riskEval = classifyObservationRisk(riskInput)

      if (riskEval.rule.tier === 'R2') {
        const previewShot = await runtime.backend.inspectScreen(
          { target: effectiveTarget, includeScreenshot: true, includeUiTree: false },
          stepSignal,
        ).catch(() => undefined)
        const targetBounds = matchedElement?.bounds
          ?? matchedOcrLine?.bounds
          ?? (effectiveCoords !== undefined
            ? { x: Math.max(0, effectiveCoords.x - 24), y: Math.max(0, effectiveCoords.y - 14), w: 48, h: 28 }
            : undefined)
        const triggerReason = riskEval.triggerReason ?? '技能步骤标记为高风险 R2'

        const snippetText = matchedOcrLine?.text ?? effectiveElementName
        if (runtime.consent !== undefined && runtime.agent !== undefined) {
          const authCtx: AuthorizeRiskContext = {
            riskInput: {
              ...riskInput,
              skillStepRiskTier: 'R2',
            },
            actionSummary: `技能回放 R2 确认：${recipe.name} 第 ${String(step.stepIndex + 1)} 步 (${effectiveActionKind})`,
            ...(activeWindowMeta.windowId === undefined ? {} : { windowId: activeWindowMeta.windowId }),
            ...(activeWindowMeta.pid === undefined ? {} : { pid: activeWindowMeta.pid }),
            ...(activeWindowMeta.exePath === undefined ? {} : { exePath: activeWindowMeta.exePath }),
            ...(effectiveElementName === undefined ? {} : { controlName: effectiveElementName }),
            ...(targetBounds === undefined ? {} : { bounds: targetBounds }),
            ...(snippetText === undefined ? {} : { ocrOrUiaSnippet: snippetText }),
            ...(previewShot?.screenshotPng === undefined ? {} : { screenshotPng: previewShot.screenshotPng }),
            ...(previewShot?.captureGeometry === undefined ? {} : { screenshotGeometry: previewShot.captureGeometry }),
          }
          try {
            await runtime.consent.authorize(runtime.agent, 'control', effectiveTarget, stepSignal, authCtx)
          } catch (err: unknown) {
            return {
              ok: false,
              skillId: recipe.id,
              completedSteps,
              totalSteps,
              elapsedMs: Math.max(0, Date.now() - startedAt),
              pendingR2StepIndex: step.stepIndex,
              error: err instanceof Error ? err.message : String(err),
            }
          }
        } else if (runtime.onR2Confirm !== undefined) {
          const approved = await runtime.onR2Confirm({
            skillId: recipe.id,
            step,
            target: effectiveTarget,
            triggerReason,
            ...(previewShot?.screenshotPng === undefined ? {} : { screenshotPng: previewShot.screenshotPng }),
            ...(targetBounds === undefined ? {} : { bounds: targetBounds }),
          })
          if (!approved) {
            return {
              ok: false,
              skillId: recipe.id,
              completedSteps,
              totalSteps,
              elapsedMs: Math.max(0, Date.now() - startedAt),
              pendingR2StepIndex: step.stepIndex,
              error: `observation: 技能第 ${String(step.stepIndex + 1)} 步 R2 确认被拒绝 (${triggerReason})`,
            }
          }
        } else {
          return {
            ok: false,
            skillId: recipe.id,
            completedSteps,
            totalSteps,
            elapsedMs: Math.max(0, Date.now() - startedAt),
            pendingR2StepIndex: step.stepIndex,
            error: `observation: 技能第 ${String(step.stepIndex + 1)} 步为 R2 高风险操作（${triggerReason}），已强制暂停等待截图确认`,
          }
        }
      } else if (runtime.consent !== undefined && runtime.agent !== undefined) {
        try {
          await runtime.consent.authorize(runtime.agent, 'control', effectiveTarget, stepSignal, {
            riskInput,
            actionSummary: `技能回放控制：${recipe.name} 第 ${String(step.stepIndex + 1)} 步 (${effectiveActionKind})`,
            ...(activeWindowMeta.windowId === undefined ? {} : { windowId: activeWindowMeta.windowId }),
            ...(activeWindowMeta.pid === undefined ? {} : { pid: activeWindowMeta.pid }),
            ...(activeWindowMeta.exePath === undefined ? {} : { exePath: activeWindowMeta.exePath }),
            ...(effectiveElementName === undefined ? {} : { controlName: effectiveElementName }),
          })
        } catch (err: unknown) {
          return {
            ok: false,
            skillId: recipe.id,
            completedSteps,
            totalSteps,
            elapsedMs: Math.max(0, Date.now() - startedAt),
            error: err instanceof Error ? err.message : String(err),
          }
        }
      }

      const actionsToDispatch: readonly ObservationAtomicAction[] = recoveredAction !== undefined
        ? [recoveredAction]
        : buildAtomicActionsFromStep(
          step,
          effectiveTarget,
          renderedText,
          effectiveCoords,
          renderedSelector,
          matchedElement !== undefined,
        )

      for (const atomicAction of actionsToDispatch) {
        assertSignalNotAborted(stepSignal)
        let dispatchReceipt: Readonly<Record<string, unknown>>
        if (isExtendedBackend(runtime.backend) && runtime.backend.performExtendedAction !== undefined) {
          dispatchReceipt = await runtime.backend.performExtendedAction(
            atomicAction,
            {
              deliveryMode: 'background',
              ...(matchedElement?.elementToken === undefined ? {} : { elementToken: matchedElement.elementToken }),
              ...(matchedElement?.snapshotId === undefined ? {} : { snapshotId: matchedElement.snapshotId }),
            },
            stepSignal,
          )
        } else if (runtime.backend.performAction !== undefined) {
          dispatchReceipt = await runtime.backend.performAction(atomicAction, stepSignal)
        } else {
          return {
            ok: false,
            skillId: recipe.id,
            completedSteps,
            totalSteps,
            elapsedMs: Math.max(0, Date.now() - startedAt),
            error: 'observation: 当前后端未挂载 performAction 控制执行驱动',
          }
        }
        if (dispatchReceipt.escalated === true) {
          const escReason = typeof dispatchReceipt.escalationReason === 'string'
            ? dispatchReceipt.escalationReason
            : 'route_unavailable'
          return {
            ok: false,
            skillId: recipe.id,
            completedSteps,
            totalSteps,
            elapsedMs: Math.max(0, Date.now() - startedAt),
            error: `observation: 技能第 ${String(step.stepIndex + 1)} 步触发 ActionEscalation (${escReason})，已中止回放`,
          }
        }
      }

      if (
        step.expectedState !== undefined
        && isExtendedBackend(runtime.backend)
        && runtime.backend.verifyState !== undefined
        && activeWindowMeta.pid !== undefined
        && activeWindowMeta.windowId !== undefined
      ) {
        const verifyOut = await runtime.backend.verifyState(
          {
            pid: activeWindowMeta.pid,
            windowId: activeWindowMeta.windowId,
            expect: [step.expectedState],
            timeoutMs: Math.min(stepBudgetMs, DEFAULT_STEP_BUDGET_MS),
            stableSamples: 1,
          },
          stepSignal,
        )
        if (!verifyOut.ok) {
          return {
            ok: false,
            skillId: recipe.id,
            completedSteps,
            totalSteps,
            elapsedMs: Math.max(0, Date.now() - startedAt),
            error: `observation: 第 ${String(step.stepIndex + 1)} 步状态校验未通过 (${verifyOut.reason ?? 'verify_state_failed'})`,
          }
        }
      }

      void stepStartedAt
      completedSteps += 1
    }

    return {
      ok: true,
      skillId: recipe.id,
      completedSteps,
      totalSteps,
      elapsedMs: Math.max(0, Date.now() - startedAt),
    }
  }
}

/**
 * Create a {@link DesktopSkillStore} implementing {@link DesktopSkillStoreLike}.
 * @param options - Optional directory, `$DSH_HOME`, and default replay runtime configuration.
 * @returns Configured desktop skill store.
 */
export function createDesktopSkillStore(options: DesktopSkillStoreOptions = {}): DesktopSkillStore {
  return new DesktopSkillStore(options)
}
