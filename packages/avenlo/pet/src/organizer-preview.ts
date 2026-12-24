/**
 * Pure and filesystem-safe R1 (exact-undo reversible) preview builder for the pet desktop file organizer.
 * Evaluates candidate file moves, target relative paths, category summaries, and filename collisions
 * without creating folders, opening SQLite, or modifying any files on disk.
 */
import { basename, dirname, extname, isAbsolute, join, normalize } from 'node:path'
import {
  classifyRestrictedPath,
  defaultPetWarehouseDir,
  evaluateOrganizeCandidate,
  isRestrictedOrganizerPath,
  pathDedupKey,
  resolveNonOverwritingDest,
  resolveOrganizeTarget,
  resolvePetDefaultWarehouseDir,
  sameDirectory,
  warmWindowsCloudPlaceholderCache,
} from './file-organizer.ts'
import {
  findMatchingOrganizeExclusion,
  normalizeOrganizeUserRules,
  type NormalizedOrganizeUserRules,
  type PetOrganizePreviewItem,
  type PetOrganizePreviewSkipItem,
  type PetOrganizeSkipReason,
  type PetOrganizeUserRules,
} from './file-organizer-rules.ts'
import {
  assertSafeWarehouseRealPath,
  isUncOrDevicePath,
  validateExplicitWarehouseDir,
} from './file-organizer-security.ts'
import { hasAsciiControl, isRecord } from './shared.ts'
import type { PetFileSniffResult } from './types.ts'
import { WindowsDesktopEnvironment, type CloudPlaceholderDetector } from './windows-known-folders.ts'

type PreviewCandidateEval =
  | { readonly kind: 'duplicate' }
  | {
    readonly kind: 'skip'
    readonly sourcePath: string
    readonly reason: PetOrganizeSkipReason
    readonly previewDetail: string
  }
  | {
    readonly kind: 'ready'
    readonly sourcePath: string
    readonly destDir: string
    readonly targetCategory: string
    readonly reason: string
    readonly matchedCustomRule: boolean
  }

/** Reversibility level guaranteed by the pet organizer ledger before applying any move. */
export type FileOrganizeReversibilityLevel = 'R1_EXACT_UNDO'

/** Single planned file move inside an R1 organizer preview plan. */
export interface FileOrganizePreviewPlanItem {
  readonly sourcePath: string
  readonly fileName: string
  readonly category: string
  readonly targetRelativePath: string
  readonly plannedDestPath: string
  readonly conflict: boolean
  readonly reason: string
  readonly matchedCustomRule: boolean
}

/** Structured R1 dry-run preview plan produced before mutating any file on disk. */
export interface FileOrganizePreviewPlan {
  readonly warehouseDir: string
  readonly items: readonly FileOrganizePreviewPlanItem[]
  readonly skippedItems: readonly PetOrganizePreviewSkipItem[]
  readonly summaryByCategory: Readonly<Record<string, number>>
  readonly reversibility: FileOrganizeReversibilityLevel
  readonly skippedCount: number
  readonly conflictCount: number
  readonly totalCount: number
}

/** Input options for {@link buildFileOrganizePreview}. */
export interface BuildFileOrganizePreviewOptions {
  readonly warehouseDir?: string | undefined
  readonly fallbackWarehouseDir?: string | undefined
  readonly resolveDefaultWarehouseDir?: ((signal?: AbortSignal) => Promise<string>) | undefined
  readonly rules?: PetOrganizeUserRules | NormalizedOrganizeUserRules | undefined
  readonly existingTargetPaths?: ReadonlySet<string> | readonly string[] | undefined
  readonly sniffOverride?: ((filePath: string) => PetFileSniffResult | undefined) | undefined
  readonly isCloudPlaceholder?: CloudPlaceholderDetector | undefined
  readonly env?: WindowsDesktopEnvironment | undefined
  readonly pure?: boolean | undefined
  readonly signal?: AbortSignal | undefined
}

/** Validated batch organize request shape shared across remote handlers. */
export interface OrganizeRequestArgsInput {
  readonly petId?: string | undefined
  readonly paths: readonly string[]
  readonly warehouseDir?: string | undefined
  readonly rules?: PetOrganizeUserRules | undefined
}

/** Resolve the effective warehouse root without touching the filesystem; throws on invalid explicit override. */
export function resolvePreviewWarehouseRoot(
  overrideDir?: string,
  fallbackDir?: string,
  env?: WindowsDesktopEnvironment,
): string {
  if (overrideDir !== undefined) {
    return validateExplicitWarehouseDir(overrideDir, isRestrictedOrganizerPath)
  }
  const trimmedFallback = fallbackDir?.trim()
  if (trimmedFallback !== undefined && trimmedFallback.length > 0) {
    return validateExplicitWarehouseDir(trimmedFallback, isRestrictedOrganizerPath)
  }
  return normalize(defaultPetWarehouseDir(undefined, env))
}

/**
 * Resolve the effective warehouse root asynchronously, honoring Windows OneDrive / redirected
 * `MyDocuments\Avenlo大肥鱼仓库` when neither `overrideDir` nor `fallbackDir` is provided.
 */
export async function resolvePreviewWarehouseRootAsync(
  overrideDir?: string,
  fallbackDir?: string,
  options?: {
    readonly signal?: AbortSignal | undefined
    readonly resolveDefaultWarehouseDir?: ((signal?: AbortSignal) => Promise<string>) | undefined
    readonly env?: WindowsDesktopEnvironment | undefined
  },
): Promise<string> {
  if (overrideDir !== undefined) {
    return validateExplicitWarehouseDir(overrideDir, isRestrictedOrganizerPath)
  }
  const trimmedFallback = fallbackDir?.trim()
  if (trimmedFallback !== undefined && trimmedFallback.length > 0) {
    return validateExplicitWarehouseDir(trimmedFallback, isRestrictedOrganizerPath)
  }
  const customResolver = options?.resolveDefaultWarehouseDir
  const resolved = customResolver !== undefined
    ? await customResolver(options?.signal)
    : await resolvePetDefaultWarehouseDir(options?.signal, options?.env)
  return normalize(resolved)
}

/** Validate and normalize a remote organize/preview request using saved pet settings as defaults. */
export function resolveOrganizeRequestArgs<TPetId extends string = string>(
  request: OrganizeRequestArgsInput,
  defaultPetId: (petId?: string) => TPetId,
  resolveDesktop: (petId: TPetId) => {
    readonly warehouseDir: string
    readonly organizeRules: NormalizedOrganizeUserRules
  },
): {
  readonly petId: TPetId
  readonly warehouseDir?: string
  readonly rules: NormalizedOrganizeUserRules
} {
  const rawRequest: unknown = request
  if (!isRecord(rawRequest)) throw new Error('pet: organize request must be an object')
  if (!Array.isArray(request.paths)) throw new Error('pet: organize paths must be an array')
  if (request.paths.length > 200) throw new Error('pet: organize paths exceed maximum batch size (200)')
  if (request.warehouseDir !== undefined && typeof request.warehouseDir !== 'string') {
    throw new Error('pet: warehouseDir must be a string')
  }
  if (request.warehouseDir !== undefined) {
    validateExplicitWarehouseDir(request.warehouseDir, isRestrictedOrganizerPath)
  }
  const petId = defaultPetId(request.petId)
  const desktop = resolveDesktop(petId)
  const configuredWarehouse = (request.warehouseDir ?? desktop.warehouseDir).trim()
  if (configuredWarehouse.length > 0) {
    validateExplicitWarehouseDir(configuredWarehouse, isRestrictedOrganizerPath)
  }
  const rules = request.rules === undefined ? desktop.organizeRules : normalizeOrganizeUserRules(request.rules)
  return {
    petId,
    ...(configuredWarehouse.length > 0 ? { warehouseDir: configuredWarehouse } : {}),
    rules,
  }
}

function resolvePureNonOverwritingDest(
  destDir: string,
  fileName: string,
  reservedKeys: Set<string>,
): string {
  const ext = extname(fileName)
  const stem = ext ? fileName.slice(0, -ext.length) : fileName
  for (let idx = 1; idx <= 999; idx += 1) {
    const candidateName = idx === 1 ? fileName : `${stem} (${String(idx)})${ext}`
    const candidatePath = join(destDir, candidateName)
    const key = pathDedupKey(candidatePath)
    if (reservedKeys.has(key)) continue
    reservedKeys.add(key)
    return candidatePath
  }
  const fallback = join(destDir, `${stem}-overflow${ext}`)
  reservedKeys.add(pathDedupKey(fallback))
  return fallback
}

function evaluatePureCandidate(
  rawPath: string,
  warehouseRoot: string,
  normalizedRules: NormalizedOrganizeUserRules,
  seenBatchPaths: Set<string>,
  sniffOverride?: (filePath: string) => PetFileSniffResult | undefined,
): PreviewCandidateEval {
  const candidate = typeof rawPath === 'string' ? rawPath.trim() : ''
  if (!candidate || hasAsciiControl(candidate) || isUncOrDevicePath(candidate) || !isAbsolute(candidate)) {
    return {
      kind: 'skip',
      sourcePath: candidate || '(empty)',
      reason: 'invalid-path',
      previewDetail: '仅支持本地有效绝对路径文件',
    }
  }
  const dedupKey = pathDedupKey(candidate)
  if (seenBatchPaths.has(dedupKey)) return { kind: 'duplicate' }
  seenBatchPaths.add(dedupKey)

  const restrictedKind = classifyRestrictedPath(candidate)
  if (restrictedKind === 'restricted') {
    return {
      kind: 'skip',
      sourcePath: candidate,
      reason: 'restricted',
      previewDetail: '安全策略拦截敏感凭据、密钥或系统文件',
    }
  }
  if (restrictedKind === 'transient') {
    return {
      kind: 'skip',
      sourcePath: candidate,
      reason: 'transient',
      previewDetail: '下载中或临时锁文件，跳过整理',
    }
  }

  const matchedExclusion = findMatchingOrganizeExclusion(candidate, normalizedRules.excludePatterns)
  if (matchedExclusion !== undefined) {
    return {
      kind: 'skip',
      sourcePath: candidate,
      reason: 'excluded-by-rule',
      previewDetail: `已匹配排除白名单规则「${matchedExclusion}」`,
    }
  }

  const name = basename(candidate)
  const sniff = sniffOverride?.(candidate) ?? {
    name,
    ext: extname(name).toLowerCase(),
    size: 128,
    isEmpty: false,
    isImageNoText: false,
  }
  const target = resolveOrganizeTarget(sniff, normalizedRules)
  const destDir = join(warehouseRoot, target.category)
  if (sameDirectory(dirname(candidate), destDir)) {
    return {
      kind: 'skip',
      sourcePath: candidate,
      reason: 'already-in-warehouse',
      previewDetail: `文件已在「${target.category}」目录中，无需重复归档`,
    }
  }

  return {
    kind: 'ready',
    sourcePath: candidate,
    destDir,
    targetCategory: target.category,
    reason: target.reason,
    matchedCustomRule: target.matchedCustomRule,
  }
}

async function computePreviewOutcome(
  filePaths: readonly string[],
  options: BuildFileOrganizePreviewOptions,
  env?: WindowsDesktopEnvironment,
): Promise<{
  readonly plan: FileOrganizePreviewPlan
  readonly orderedItems: readonly PetOrganizePreviewItem[]
}> {
  options.signal?.throwIfAborted()
  const usePureEvaluation = options.pure === true || options.sniffOverride !== undefined
  const desktopEnv = env ?? options.env ?? (usePureEvaluation ? undefined : new WindowsDesktopEnvironment())
  const warehouseDir = usePureEvaluation && options.resolveDefaultWarehouseDir === undefined
    ? resolvePreviewWarehouseRoot(options.warehouseDir, options.fallbackWarehouseDir, desktopEnv)
    : await resolvePreviewWarehouseRootAsync(options.warehouseDir, options.fallbackWarehouseDir, {
      signal: options.signal,
      resolveDefaultWarehouseDir: options.resolveDefaultWarehouseDir,
      env: desktopEnv,
    })
  const normalizedRules = normalizeOrganizeUserRules(options.rules)
  const realWarehouseDir = usePureEvaluation
    ? undefined
    : await assertSafeWarehouseRealPath(warehouseDir, isRestrictedOrganizerPath)
  if (!usePureEvaluation && options.isCloudPlaceholder === undefined) {
    await warmWindowsCloudPlaceholderCache(filePaths, options.signal, desktopEnv)
  }

  const seenBatchPaths = new Set<string>()
  const plannedDestKeys = new Set<string>()
  if (options.existingTargetPaths !== undefined) {
    for (const targetPath of options.existingTargetPaths) {
      plannedDestKeys.add(pathDedupKey(targetPath))
    }
  }

  const items: FileOrganizePreviewPlanItem[] = []
  const skippedItems: PetOrganizePreviewSkipItem[] = []
  const orderedItems: PetOrganizePreviewItem[] = []
  const summaryByCategory: Record<string, number> = {}
  let conflictCount = 0

  for (const rawPath of filePaths) {
    options.signal?.throwIfAborted()
    const evaluated: PreviewCandidateEval = usePureEvaluation
      ? evaluatePureCandidate(rawPath, warehouseDir, normalizedRules, seenBatchPaths, options.sniffOverride)
      : await evaluateOrganizeCandidate(
        rawPath,
        warehouseDir,
        normalizedRules,
        seenBatchPaths,
        realWarehouseDir,
        { isCloudPlaceholder: options.isCloudPlaceholder, signal: options.signal, env: desktopEnv },
      )

    if (evaluated.kind === 'duplicate') continue
    if (evaluated.kind === 'skip') {
      const skipped: PetOrganizePreviewSkipItem = {
        action: 'skip',
        sourcePath: evaluated.sourcePath,
        reason: evaluated.reason,
        detail: evaluated.previewDetail,
      }
      skippedItems.push(skipped)
      orderedItems.push(skipped)
      continue
    }

    const fileName = basename(evaluated.sourcePath)
    const preferredKey = pathDedupKey(join(evaluated.destDir, fileName))
    const plannedDestPath = usePureEvaluation
      ? resolvePureNonOverwritingDest(evaluated.destDir, fileName, plannedDestKeys)
      : await resolveNonOverwritingDest(evaluated.destDir, fileName, plannedDestKeys)
    const conflict = pathDedupKey(plannedDestPath) !== preferredKey
    if (conflict) conflictCount += 1

    const plannedFileName = basename(plannedDestPath)
    const targetRelativePath = `${evaluated.targetCategory}/${plannedFileName}`
    summaryByCategory[evaluated.targetCategory] = (summaryByCategory[evaluated.targetCategory] ?? 0) + 1

    items.push({
      sourcePath: evaluated.sourcePath,
      fileName,
      category: evaluated.targetCategory,
      targetRelativePath,
      plannedDestPath,
      conflict,
      reason: evaluated.reason,
      matchedCustomRule: evaluated.matchedCustomRule,
    })
    orderedItems.push({
      action: 'move',
      sourcePath: evaluated.sourcePath,
      targetCategory: evaluated.targetCategory,
      plannedDestPath,
      reason: evaluated.reason,
      matchedCustomRule: evaluated.matchedCustomRule,
    })
  }

  return {
    plan: {
      warehouseDir,
      items,
      skippedItems,
      summaryByCategory,
      reversibility: 'R1_EXACT_UNDO',
      skippedCount: skippedItems.length,
      conflictCount,
      totalCount: items.length + skippedItems.length,
    },
    orderedItems,
  }
}

/**
 * Build a structured R1 dry-run organize preview plan with category counts, relative target paths,
 * and filename collision metadata without touching disk or creating the SQLite undo ledger.
 * @param filePaths - Candidate local file paths to evaluate.
 * @param options - Optional warehouse root, custom rules, existing targets, and pure-mode hooks.
 * @returns Structured R1 preview plan safe for review before confirming moves.
 */
export async function buildFileOrganizePreview(
  filePaths: readonly string[],
  options: BuildFileOrganizePreviewOptions = {},
  env?: WindowsDesktopEnvironment,
): Promise<FileOrganizePreviewPlan> {
  const { plan } = await computePreviewOutcome(filePaths, options, env)
  return plan
}

/**
 * Produce flat legacy `PetOrganizePreviewItem[]` dry-run output using the shared R1 preview engine.
 * @param filePaths - Candidate local file paths to evaluate.
 * @param options - Optional warehouse root, custom rules, and cancellation signal.
 * @param env - Optional isolated Windows desktop environment instance.
 * @returns Read-only discriminated preview outcomes in input order.
 */
export async function previewOrganizeItems(
  filePaths: readonly string[],
  options: BuildFileOrganizePreviewOptions = {},
  env?: WindowsDesktopEnvironment,
): Promise<readonly PetOrganizePreviewItem[]> {
  const { orderedItems } = await computePreviewOutcome(filePaths, options, env)
  return orderedItems
}

/** Run an async organizer operation and sanitize any thrown error via `sanitize`. */
export async function runOrganizerSanitized<T>(
  op: () => Promise<T>,
  sanitize: (rawDetail: string) => string,
): Promise<T> {
  try {
    return await op()
  } catch (error) {
    throw new Error(sanitize(error instanceof Error ? error.message : String(error)))
  }
}
