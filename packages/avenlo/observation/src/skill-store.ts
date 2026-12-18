/**
 * Isolated `DesktopSkillStore` persisting parameterized desktop automation recipes at
 * `$DSH_HOME/avenlo/observation/skills/<skillId>.json` (strictly isolated from `avenlo/memory` and `pluginState`).
 * Enforces user-confirmed save gates, PII/secret stripping, `{{param}}` parameterization,
 * 0-LLM `< 0.5 s` UIA/`verify_state` replay, 3-stage deterministic single-step self-healing,
 * and mandatory R2 highlighted target screenshot confirmation before any R2 step.
 * @module @deepseek-ai/dsh-avenlo-observation/src/skill-store
 */

import { readdir, readFile, rm, stat } from 'node:fs/promises'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { filterTargetWindows } from './backend.ts'
import { isExtendedBackend } from './tools-capture.ts'
import { classifyObservationRisk, PASSWORD_GUARDED_ACTIONS } from './consent.ts'
import type { AuthorizeRiskContext, ObservationConsentManager } from './consent.ts'
import { clampInt, errorMessage, pickDefined, resolveObservationDataSubpath, writeSecureFileAtomic } from './internal-utils.ts'
import { parseScreenScope } from './screen-target.ts'
import {
  buildAtomicActionsFromStep,
  matchOcrLineFuzzy,
  matchUiElement,
  parseSkillRecipeJson,
  SKILL_ID_RE,
} from './skill-store-helpers.ts'
import { ObservationError, toAbortedObservationError } from './types.ts'
import { reportObservationUnexpectedFallback } from './ui-tree-utils.ts'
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
import { assertSignalNotAborted, sanitizeUiText, scrubUiSecretValue } from './ui-tree-utils.ts'

const TEMPLATE_PARAM_RE = /\{\{\s*([a-zA-Z0-9_.-]{1,64})\s*\}\}/gu
const EMAIL_PII_RE = /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/giu
const PHONE_PII_RE = /(?:\+?\d{1,3}[-.\s]?)?(?:\(?\d{2,4}\)?[-.\s]?)\d{3,4}[-.\s]?\d{4}\b/gu
const LONG_DIGIT_ID_RE = /\b\d{12,19}[0-9Xx]?\b/gu
const PASSWORD_SELECTOR_RE = /(?:password|passcode|passwd|pwd|pin|密码|口令|密钥)/iu
const DEFAULT_STEP_BUDGET_MS = 500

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

export function resolveObservationSkillsDir(options: DesktopSkillStoreOptions = {}): string {
  return resolveObservationDataSubpath(options.skillsDir, 'skills', options)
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

function renderTemplate(template: string, params: Readonly<Record<string, string>>): string {
  return template.replace(TEMPLATE_PARAM_RE, (_full, rawName: string) => {
    const name = rawName.trim()
    if (!Object.hasOwn(params, name)) {
      throw new ObservationError('INVALID_ACTION', `observation: 缺少技能回放参数 "{{${name}}}"`)
    }
    return params[name] ?? ''
  })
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
  private skillsDirMtimeMs: number | null = null
  private readonly skillEntryCache = new Map<string, {
    readonly mtimeMs: number
    readonly size: number
    readonly recipe: DesktopSkillRecipe | null
  }>()

  constructor(options: DesktopSkillStoreOptions = {}) {
    this.dirPath = resolveObservationSkillsDir(options)
    this.defaultReplayRuntime = options.defaultReplayRuntime
  }

  private invalidateDirCache(): void {
    this.skillsCache = null
    this.skillsDirMtimeMs = null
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

  private async readCachedRecipe(id: string, filePath: string): Promise<DesktopSkillRecipe | null> {
    const fileStat = await stat(filePath)
    const cached = this.skillEntryCache.get(id)
    if (cached !== undefined && cached.mtimeMs === fileStat.mtimeMs && cached.size === fileStat.size) return cached.recipe
    const recipe = parseSkillRecipeJson(await readFile(filePath, 'utf8'))
    this.skillEntryCache.set(id, { mtimeMs: fileStat.mtimeMs, size: fileStat.size, recipe })
    return recipe
  }

  private enqueueWrite<T>(task: () => Promise<T>): Promise<T> {
    const next = this.writeQueue.then(task, task)
    this.writeQueue = next.then(() => undefined, () => undefined)
    return next
  }

  private async revalidateCachedList(): Promise<readonly DesktopSkillRecipe[] | null> {
    const previousList = this.skillsCache
    if (previousList === null) return null
    const sortedEntries = [...this.skillEntryCache.entries()].sort(([a], [b]) => a.localeCompare(b))
    try {
      const validated = await Promise.all(sortedEntries.map(async ([id, cached]) => {
        const filePath = join(this.dirPath, `${id}.json`)
        const fileStat = await stat(filePath)
        if (fileStat.mtimeMs === cached.mtimeMs && fileStat.size === cached.size) {
          return { id, entry: cached, changed: false }
        }
        const recipe = parseSkillRecipeJson(await readFile(filePath, 'utf8'))
        const updated = { mtimeMs: fileStat.mtimeMs, size: fileStat.size, recipe }
        return { id, entry: updated, changed: true }
      }))
      let anyChanged = false
      const recipes: DesktopSkillRecipe[] = []
      for (const item of validated) {
        if (item.changed) {
          anyChanged = true
          this.skillEntryCache.set(item.id, item.entry)
        }
        if (item.entry.recipe !== null) recipes.push(item.entry.recipe)
      }
      if (
        !anyChanged
        && recipes.length === previousList.length
        && recipes.every((recipe, idx) => recipe === previousList[idx])
      ) {
        return previousList
      }
      this.skillsCache = recipes
      return recipes
    } catch (error) {
      reportObservationUnexpectedFallback('skill-store listSkills cache revalidation fallback', error, 'fs')
      return null
    }
  }

  /**
   * List all persisted {@link DesktopSkillRecipe} entries in deterministic order, validating
   * cached entry stats on directory `mtimeMs` hits so in-place overwrites are reflected immediately.
   */
  async listSkills(): Promise<readonly DesktopSkillRecipe[]> {
    let dirStat: Awaited<ReturnType<typeof stat>>
    try {
      dirStat = await stat(this.dirPath)
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException | null)?.code === 'ENOENT') {
        this.invalidateDirCache()
        this.skillEntryCache.clear()
        return []
      }
      throw error
    }
    if (this.skillsCache !== null && this.skillsDirMtimeMs === dirStat.mtimeMs) {
      const revalidated = await this.revalidateCachedList()
      if (revalidated !== null) return revalidated
    }
    const entries = await readdir(this.dirPath)
    const activeIds = new Set<string>()
    const recipes: DesktopSkillRecipe[] = []
    for (const name of entries.sort()) {
      if (!name.endsWith('.json')) continue
      const id = name.slice(0, -5)
      activeIds.add(id)
      try {
        const parsed = await this.readCachedRecipe(id, join(this.dirPath, name))
        if (parsed !== null) recipes.push(parsed)
      } catch (error) {
        // Ignore unreadable or malformed recipe files rather than crashing listing.
        reportObservationUnexpectedFallback('skill-store listSkills recipe parse skipped', error, 'fs')
      }
    }
    for (const cachedId of [...this.skillEntryCache.keys()]) {
      if (!activeIds.has(cachedId)) this.skillEntryCache.delete(cachedId)
    }
    this.skillsDirMtimeMs = dirStat.mtimeMs
    this.skillsCache = recipes
    return recipes
  }

  /** Load a single {@link DesktopSkillRecipe} by ID using `stat`-validated cache, or `null` if missing/corrupt. */
  async getSkill(skillId: string): Promise<DesktopSkillRecipe | null> {
    const validatedId = validateSkillId(skillId)
    try {
      return await this.readCachedRecipe(validatedId, join(this.dirPath, `${validatedId}.json`))
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException | null)?.code === 'ENOENT') {
        this.skillEntryCache.delete(validatedId); this.invalidateDirCache(); return null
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
    return this.enqueueWrite(async (): Promise<DesktopSkillRecipe> => {
      this.invalidateDirCache()
      this.skillEntryCache.delete(sanitized.id)
      await writeSecureFileAtomic(targetPath, `${JSON.stringify(sanitized, null, 2)}\n`)
      this.invalidateDirCache()
      const fileStat = await stat(targetPath).catch((error: unknown) => {
        reportObservationUnexpectedFallback('skill-store saveSkill stat probe', error, 'fs')
        return undefined
      })
      if (fileStat !== undefined) {
        this.skillEntryCache.set(sanitized.id, { mtimeMs: fileStat.mtimeMs, size: fileStat.size, recipe: sanitized })
      }
      return sanitized
    })
  }

  /**
   * User-confirmed save helper accepting either a verified explicit confirm token OR interactive
   * `ctx.userQuestions.ask` approval, stripping PII and parameterizing `{{param}}` before save.
   * @param options - Candidate recipe, parameter values, and confirmation channel.
   * @returns Sanitized persisted recipe.
   */
  async confirmAndSaveSkill(options: ConfirmAndSaveSkillOptions): Promise<DesktopSkillRecipe> {
    const sanitized = sanitizeAndParameterizeRecipe(options.recipe, options.parameterValues)
    if (options.confirmToken !== undefined && options.expectedConfirmToken !== undefined
      && options.confirmToken.length > 0 && options.confirmToken === options.expectedConfirmToken) {
      return this.saveSkill(sanitized, true)
    }
    const questions = options.ctx?.get('userQuestions')
    if (questions === undefined || options.agent === undefined) {
      throw new ObservationError('CONTROL_DENIED', 'observation: 保存桌面技能配方需要用户显式确认令牌或 userQuestions 交互确认')
    }
    const paramList = sanitized.parameters.length > 0 ? sanitized.parameters.join(', ') : '无'
    const approveLabel = '确认保存技能配方 (Save skill recipe)'
    const denyLabel = '拒绝 (Deny)'
    const answerBatch = await questions.ask({
      agent: options.agent,
      signal: options.signal ?? new AbortController().signal,
      questions: [{
        id: 'avenlo-skill-save-confirm',
        header: '保存自动化技能配方',
        question: `是否将「${sanitized.name}」保存为可复用的桌面技能配方（共 ${String(sanitized.steps.length)} 步）？`,
        detail: `技能 ID：${sanitized.id}；已脱敏并提取参数：${paramList}。高风险 R2 步骤回放时仍会强制暂停并要求截图确认。`,
        options: [{ label: approveLabel }, { label: denyLabel }],
      }],
    })
    const chosen = answerBatch.answers[0]?.selected[0]
    if (chosen !== approveLabel) throw new ObservationError('CONTROL_DENIED', 'observation: 用户取消了保存桌面技能配方')
    return this.saveSkill(sanitized, true)
  }

  /** Delete a persisted recipe by ID serialized on `writeQueue`. Returns `true` if deleted, `false` if absent. */
  async deleteSkill(skillId: string): Promise<boolean> {
    const validatedId = validateSkillId(skillId)
    const path = join(this.dirPath, `${validatedId}.json`)
    return this.enqueueWrite(async () => {
      try {
        await rm(path)
        this.invalidateDirCache()
        this.skillEntryCache.delete(validatedId)
        return true
      } catch (error: unknown) {
        if ((error as NodeJS.ErrnoException | null)?.code === 'ENOENT') {
          this.invalidateDirCache()
          this.skillEntryCache.delete(validatedId)
          return false
        }
        throw error
      }
    })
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
    if (signal.aborted) throw toAbortedObservationError(signal.reason)
    let completedSteps = 0
    let totalSteps = 0
    let activeSkillId = skillId
    const failReplay = (error: string, pendingR2StepIndex?: number): DesktopSkillReplayResult => ({
      ok: false,
      skillId: activeSkillId,
      completedSteps,
      totalSteps,
      elapsedMs: Math.max(0, Date.now() - startedAt),
      ...(pendingR2StepIndex === undefined ? {} : { pendingR2StepIndex }),
      error,
    })

    const recipe = await this.getSkill(skillId)
    if (recipe === null) return failReplay(`observation: 未找到技能配方 "${skillId}"`)
    activeSkillId = recipe.id
    totalSteps = recipe.steps.length

    const runtime = runtimeOverride ?? this.defaultReplayRuntime
    if (runtime === undefined) return failReplay('observation: 未提供桌面技能回放执行后端 (DesktopSkillReplayRuntime)')

    const stepBudgetMs = clampInt(runtime.stepBudgetMs ?? DEFAULT_STEP_BUDGET_MS, 50, Number.MAX_SAFE_INTEGER)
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
    let cachedWindowsTarget: string | undefined
    let cachedActiveWindowMeta: ReplayWindowMeta = {}
    const resolveWindowMetaForTarget = async (target: string, stepSignal: AbortSignal): Promise<ReplayWindowMeta> => {
      const windows = await runtime.backend.listWindows(stepSignal)
      const candidates = target !== 'screen'
        ? (() => { try { return filterTargetWindows(windows, target) } catch { return [] } })()
        : windows
      const matched = candidates.find(w => w.isForeground === true) ?? candidates[0]
      if (matched === undefined) return {}
      return {
        pid: matched.id,
        title: matched.title,
        processName: matched.processName,
        ...pickDefined({ windowId: matched.windowId, exePath: matched.exePath }),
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
            ...pickDefined({ windowId: meta.windowId, exePath: meta.exePath }),
          }],
          target,
        ).length > 0
      } catch {
        return false
      }
    }
    const knownPasswordNodes: UiElementNode[] = [...(runtime.cachedPasswordNodes ?? []).filter(node => node.isPassword === true)]
    const inspectedTargetsForPassword = new Set<string>()
    const recordPasswordNodes = (elements: readonly UiElementNode[] | undefined): void => {
      if (elements === undefined) return
      for (const el of elements) {
        if (el.isPassword !== true) continue
        const duplicate = knownPasswordNodes.some(existing =>
          (el.elementToken !== undefined && existing.elementToken === el.elementToken)
          || (existing.bounds.x === el.bounds.x && existing.bounds.y === el.bounds.y
            && existing.bounds.w === el.bounds.w && existing.bounds.h === el.bounds.h && existing.name === el.name),
        )
        if (!duplicate) knownPasswordNodes.push(el)
      }
    }
    const preScanPasswordBoxes = async (target: string, stepSignal: AbortSignal, tag: string): Promise<void> => {
      if (inspectedTargetsForPassword.has(target)) return
      inspectedTargetsForPassword.add(target)
      const scan = await runtime.backend.inspectScreen({ target, includeScreenshot: false, includeUiTree: true }, stepSignal)
        .catch((error: unknown) => {
          reportObservationUnexpectedFallback(tag, error, 'policy')
          return undefined
        })
      recordPasswordNodes(scan?.uiTree?.elements)
    }

    for (const step of recipe.steps) {
      assertSignalNotAborted(signal)
      if (
        runtime.consent !== undefined
        && runtime.agent !== undefined
        && runtime.consent.controlGeneration(runtime.agent.session.id) !== initialControlGen
      ) {
        return failReplay('observation: 控制权限已在技能回放期间被撤销，已停止后续步骤')
      }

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
          : pickDefined({
            role: step.elementSelector.role,
            name: step.elementSelector.name === undefined ? undefined : renderTemplate(step.elementSelector.name, params),
            automationId: step.elementSelector.automationId === undefined
              ? undefined
              : renderTemplate(step.elementSelector.automationId, params),
          })
      } catch (err: unknown) {
        return failReplay(errorMessage(err))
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
          { target: targetLabel, includeScreenshot: false, includeUiTree: true, ...pickDefined({ uiQuery }) },
          stepSignal,
        )
        recordPasswordNodes(initialInspect.uiTree?.elements)
        if (initialInspect.uiTree !== undefined) matchedElement = matchUiElement(initialInspect.uiTree.elements, renderedSelector)

        if (matchedElement === undefined && uiQuery !== undefined) {
          const broadInspect = await runtime.backend.inspectScreen(
            { target: targetLabel, includeScreenshot: false, includeUiTree: true },
            stepSignal,
          )
          recordPasswordNodes(broadInspect.uiTree?.elements)
          if (broadInspect.uiTree !== undefined) matchedElement = matchUiElement(broadInspect.uiTree.elements, renderedSelector)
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
            if (ocrRes.ok) matchedOcrLine = matchOcrLineFuzzy(ocrRes.lines, renderedSelector.name)
          }
        }

        if (matchedElement === undefined && matchedOcrLine === undefined) {
          if (runtime.llmRecovery === undefined) {
            return failReplay(`observation: 技能「${recipe.id}」第 ${String(step.stepIndex + 1)} 步元素未匹配且无自愈恢复器`)
          }
          const recovered = await runtime.llmRecovery(
            { skillId: recipe.id, step, resolvedTarget: targetLabel, attempt: 1, reason: 'uia_and_ocr_selector_miss' },
            stepSignal,
          )
          if (recovered === null) return failReplay(`observation: 技能「${recipe.id}」第 ${String(step.stepIndex + 1)} 步单步自愈恢复失败`)
          recoveredAction = recovered.action
          if (recovered.x !== undefined && recovered.y !== undefined) {
            resolvedCoords = { x: Math.round(recovered.x), y: Math.round(recovered.y) }
          }
          if (recovered.elementName !== undefined || recovered.automationId !== undefined) {
            renderedSelector = {
              ...renderedSelector,
              ...pickDefined({ name: recovered.elementName, automationId: recovered.automationId }),
            }
          }
        }
        if (matchedElement !== undefined) resolvedCoords = matchedElement.center
        else if (matchedOcrLine !== undefined) resolvedCoords = matchedOcrLine.center
      } else if (PASSWORD_GUARDED_ACTIONS.has(step.action)) {
        await preScanPasswordBoxes(targetLabel, stepSignal, 'skill-store password box pre-scan')
      }

      const effectiveTarget = recoveredAction !== undefined
        && 'target' in recoveredAction
        && typeof recoveredAction.target === 'string'
        && recoveredAction.target.trim().length > 0
        ? recoveredAction.target.trim()
        : targetLabel
      const effectiveActionKind = recoveredAction?.kind ?? step.action
      const effectiveKeys = recoveredAction?.kind === 'hotkey' ? recoveredAction.keys : step.keys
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

      if (effectiveTarget !== targetLabel && PASSWORD_GUARDED_ACTIONS.has(effectiveActionKind)) {
        await preScanPasswordBoxes(effectiveTarget, stepSignal, 'skill-store recovered password scan')
      }

      const isPasswordGuarded = PASSWORD_GUARDED_ACTIONS.has(effectiveActionKind) || PASSWORD_GUARDED_ACTIONS.has(step.action)
      const selectorAutoIds = new Set(
        [effectiveAutomationId, renderedSelector?.automationId].map(v => v?.trim()).filter((v): v is string => Boolean(v)),
      )
      const selectorNamesLower = new Set(
        [effectiveElementName, renderedSelector?.name].map(v => v?.trim().toLowerCase()).filter((v): v is string => Boolean(v)),
      )
      const hitsPasswordTarget =
        matchedElement?.isPassword === true
        || (effectiveCoords !== undefined && knownPasswordNodes.some(node => isPointInPasswordNodeBounds(effectiveCoords, node)))
        || ((selectorAutoIds.size > 0 || selectorNamesLower.size > 0) && knownPasswordNodes.some(node =>
          (node.automationId !== undefined && selectorAutoIds.has(node.automationId.trim()))
          || (node.name.trim().length > 0 && selectorNamesLower.has(node.name.trim().toLowerCase())),
        ))
        || isPasswordSelector(renderedSelector)
        || (effectiveElementName !== undefined && PASSWORD_SELECTOR_RE.test(effectiveElementName))
        || (effectiveAutomationId !== undefined && PASSWORD_SELECTOR_RE.test(effectiveAutomationId))
      if (isPasswordGuarded && hitsPasswordTarget) {
        return failReplay('observation: 密码框禁止自动回放操作 (CONTROL_DENIED)', step.stepIndex)
      }

      let activeWindowMeta = cachedActiveWindowMeta
      if (
        effectiveTarget !== targetLabel
        || effectiveTarget !== cachedWindowsTarget
        || (recoveredAction !== undefined
          && (!doesMetaCoverTarget(activeWindowMeta, effectiveTarget) || parseScreenScope(effectiveTarget) !== undefined))
      ) {
        activeWindowMeta = await resolveWindowMetaForTarget(effectiveTarget, stepSignal)
        cachedWindowsTarget = effectiveTarget
        cachedActiveWindowMeta = activeWindowMeta
      }

      const riskInput = {
        tier: 'control' as const,
        rawTarget: effectiveTarget,
        actionKind: effectiveActionKind,
        skillStepRiskTier: step.riskTier,
        ...pickDefined({
          elementName: effectiveElementName,
          automationId: effectiveAutomationId,
          ocrText: matchedOcrLine?.text,
          windowTitle: activeWindowMeta.title,
          processName: activeWindowMeta.processName,
          keys: effectiveKeys,
        }),
      }
      const riskEval = classifyObservationRisk(riskInput)
      const isR2 = riskEval.rule.tier === 'R2'
      const previewShot = isR2
        ? await runtime.backend.inspectScreen({ target: effectiveTarget, includeScreenshot: true, includeUiTree: false }, stepSignal)
          .catch((error: unknown) => {
            reportObservationUnexpectedFallback('skill-store R2 preview screenshot', error, 'policy')
            return undefined
          })
        : undefined
      const targetBounds = !isR2 ? undefined : (
        matchedElement?.bounds ?? matchedOcrLine?.bounds
        ?? (effectiveCoords === undefined
          ? undefined
          : { x: Math.max(0, effectiveCoords.x - 24), y: Math.max(0, effectiveCoords.y - 14), w: 48, h: 28 })
      )
      const triggerReason = riskEval.triggerReason ?? '技能步骤标记为高风险 R2'
      if (runtime.consent !== undefined && runtime.agent !== undefined) {
        const authCtx: AuthorizeRiskContext = {
          riskInput: isR2 ? { ...riskInput, skillStepRiskTier: 'R2' } : riskInput,
          actionSummary: `${isR2 ? '技能回放 R2 确认' : '技能回放控制'}：${recipe.name} 第 ${String(step.stepIndex + 1)} 步 (${effectiveActionKind})`,
          ...pickDefined({
            windowId: activeWindowMeta.windowId,
            pid: activeWindowMeta.pid,
            exePath: activeWindowMeta.exePath,
            controlName: effectiveElementName,
            bounds: targetBounds,
            ocrOrUiaSnippet: isR2 ? (matchedOcrLine?.text ?? effectiveElementName) : undefined,
            screenshotPng: previewShot?.screenshotPng,
            screenshotGeometry: previewShot?.captureGeometry,
          }),
        }
        try {
          await runtime.consent.authorize(runtime.agent, 'control', effectiveTarget, stepSignal, authCtx)
        } catch (err: unknown) {
          return failReplay(errorMessage(err), isR2 ? step.stepIndex : undefined)
        }
      } else if (isR2) {
        if (runtime.onR2Confirm !== undefined) {
          const approved = await runtime.onR2Confirm({
            skillId: recipe.id,
            step,
            target: effectiveTarget,
            triggerReason,
            ...pickDefined({ screenshotPng: previewShot?.screenshotPng, bounds: targetBounds }),
          })
          if (!approved) return failReplay(`observation: 技能第 ${String(step.stepIndex + 1)} 步 R2 确认被拒绝 (${triggerReason})`, step.stepIndex)
        } else {
          return failReplay(`observation: 技能第 ${String(step.stepIndex + 1)} 步为 R2 高风险操作（${triggerReason}），已强制暂停等待截图确认`, step.stepIndex)
        }
      }

      const actionsToDispatch = recoveredAction !== undefined
        ? [recoveredAction]
        : buildAtomicActionsFromStep(step, effectiveTarget, renderedText, effectiveCoords, renderedSelector, matchedElement !== undefined)

      for (const atomicAction of actionsToDispatch) {
        assertSignalNotAborted(stepSignal)
        let dispatchReceipt: Readonly<Record<string, unknown>>
        if (isExtendedBackend(runtime.backend) && runtime.backend.performExtendedAction !== undefined) {
          dispatchReceipt = await runtime.backend.performExtendedAction(
            atomicAction,
            {
              deliveryMode: 'background',
              ...pickDefined({ elementToken: matchedElement?.elementToken, snapshotId: matchedElement?.snapshotId }),
            },
            stepSignal,
          )
        } else if (runtime.backend.performAction !== undefined) {
          dispatchReceipt = await runtime.backend.performAction(atomicAction, stepSignal)
        } else {
          return failReplay('observation: 当前后端未挂载 performAction 控制执行驱动')
        }
        if (dispatchReceipt.escalated === true) {
          const escReason = typeof dispatchReceipt.escalationReason === 'string' ? dispatchReceipt.escalationReason : 'route_unavailable'
          return failReplay(`observation: 技能第 ${String(step.stepIndex + 1)} 步触发 ActionEscalation (${escReason})，已中止回放`)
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
          return failReplay(`observation: 第 ${String(step.stepIndex + 1)} 步状态校验未通过 (${verifyOut.reason ?? 'verify_state_failed'})`)
        }
      }

      completedSteps += 1
    }

    return { ok: true, skillId: recipe.id, completedSteps, totalSteps, elapsedMs: Math.max(0, Date.now() - startedAt) }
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
