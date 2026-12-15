/**
 * Optional session-scoped practice division-of-work boundary guard (`@deepseek-ai/dsh-avenlo-practice`).
 * Defaults to `mode: 'free'` with zero friction; when `protected-core` is agreed for a root Session,
 * enforces allow-first file-path protection across the root Agent and all owned subagents/workflows
 * while projecting bounded state to `avenlo-practice` `pluginState`.
 *
 * @module @deepseek-ai/dsh-avenlo-practice
 */

import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { lstat, mkdir, readdir, readFile, rm, unlink, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-sandbox-policy'
import type {} from '@deepseek-ai/dsh-plugin-state'
import type { Session, SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-user-questions'
import {
  canonicalRealpathSync,
  compileGlob,
  detectTestWeakening,
  evaluatePathProtection,
  extractCommandTextFromArgs,
  extractMutatedFilePaths,
  extractPatchTargetPaths,
  findMatchingGlob,
  inspectWindowsPathPrefix,
  isBoundaryRelaxation,
  isPureTestCommand,
  isRawProcessTool,
  isTestFilePath,
  PRACTICE_DIRECT_FILE_TOOLS,
  normalizeGlobList,
  normalizeGlobPattern,
  toWorkspaceRelativeCandidates,
} from './matcher.ts'
import type { PathProtectionVerdict, TestWeakeningVerdict, WindowsPathInspection } from './matcher.ts'
import {
  evaluateOwnerTurnHandoffEvent,
  isPracticeOwnerSource,
  parseExplicitHandoffDirective,
  resolveTurnOwnerHandoffFromEvents,
} from './handoff.ts'
import type { CurrentTurnOwnerHandoff, ExplicitHandoffDirective } from './handoff.ts'
import {
  inspectFileSlots,
  MAX_GO_OUTER_FUNCTION_LINES,
  MAX_SCAFFOLD_FUNCTION_LOGIC_LINES,
  MAX_SCAFFOLD_LINE_CHARS,
  validateProtectedFileEdit,
} from './slots.ts'
import type { FileSlotInspection, FileSlotRegion, ProtectedEditValidation } from './slots.ts'
import {
  buildPracticeBoundaryToolDefinition,
  fitPracticeSnapshot,
  isRawTestWorkdirAllowed,
  PRACTICE_BOUNDARY_TOOL_KEYWORDS,
  PracticeBoundaryController,
  PracticeStateRegistry,
  reconstructCandidateContent,
  recordSubagentLineage,
  registerPracticeBoundaryTool,
  resolveAgentWorkingDirectory,
  resolveOwningRootAgent,
  resolveOwningRootLineage,
  resolveOwningRootSessionId,
  resolvePracticeWorkspaceRoot,
  createPracticeToolGuard,
} from './tools.ts'
import type {
  OptionalPracticeToolDeferralService,
  OwningRootLineage,
  ProtectBoundaryInput,
} from './tools.ts'
import {
  buildTransferCheckEvent,
  createInitialPedagogyState,
  diagnoseLearnerBlocker,
  PEDAGOGY_ANTI_GHOSTWRITING_RULE,
  PEDAGOGY_CONSECUTIVE_FAILURE_THRESHOLD,
  PEDAGOGY_HINT_TIER_KINDS,
  resolveNextHintStep,
} from './pedagogy.ts'
import type {
  DiagnoseLearnerBlockerInput,
  LearnerBlockerDiagnosis,
  LearnerBlockerKind,
  PedagogyFsrsRating,
  PedagogyFsrsRatingLabel,
  PedagogyHintStepResolution,
  PedagogyHintTier,
  PedagogyHintTierKind,
  PedagogyScaffoldState,
  PedagogyTransferCheckContext,
  PedagogyTransferCheckEvent,
  PedagogyTransferCheckSlotSummary,
  ResolveNextHintInput,
} from './pedagogy.ts'
import { PracticeUiRemote } from './remote.ts'
import {
  createMandateToolGuard,
  findStaleMandateDomains,
  PolicyRevisionTracker,
  TaskMandateRegistry,
} from './mandate.ts'
import type {
  AttentionGateEscalationRecord,
  OptionalAttentionGateService,
  PolicyRevisionDomain,
  PolicyRevisionVector,
  TaskMandate,
} from './mandate.ts'
import { PracticeBoundaryStore, resolvePracticeSessionFilePath, resolvePracticeStoreDir } from './store.ts'
import type { LoadedBoundaryRecord } from './store.ts'
import {
  CONFIRM_CLEAR_LABEL,
  CONFIRM_PROTECT_LABEL,
  CONFIRM_RELAX_LABEL,
  KEEP_BOUNDARY_LABEL,
  PRACTICE_BOUNDARY_TOOL,
  PRACTICE_CORRUPT_NOTE,
  PRACTICE_GUIDANCE_NOTE,
  PRACTICE_MAX_BYTES,
  PRACTICE_STATE_DOMAIN,
  PracticeError,
} from './types.ts'
import type {
  PracticeBlockedDetail,
  PracticeBoundaryAction,
  PracticeBoundaryState,
  PracticeErrorCode,
  PracticeLimits,
  PracticeMode,
  PracticePluginStateSnapshot,
  PracticeScaffoldingProjection,
  PracticeUiStatus,
  PracticeVerificationFailureReason,
  PracticeVerifiedEvent,
  PracticeVerifiedSlotSummary,
  SlotInspectionSummary,
} from './types.ts'

declare module '@deepseek-ai/cordis' {
  interface Events {
    /**
     * Broadcast structured verification results after a whitelisted test run settles
     * under `'protected-core'` practice protection (on both pass and failure).
     * @param payload - Verified paths, slot completion snapshot, and pass/fail verdict.
     * @mode emit
     */
    'avenlo/practice-verified'(payload: PracticeVerifiedEvent): void
    /**
     * Read-only pedagogical transfer-check and FSRS-6 review rating signal broadcast after
     * `avenlo/practice-verified` settles under `'protected-core'`. Never writes directly
     * into `memory` or `graph` stores.
     * @param payload - Suggested FSRS-6 rating (`again`/`hard`/`good`/`easy`) and protected topic summary.
     * @mode emit
     */
    'avenlo/pedagogy-transfer-check'(payload: PedagogyTransferCheckEvent): void
  }
}

export { PracticeUiRemote } from './remote.ts'

export {
  buildPracticeBoundaryToolDefinition,
  buildTransferCheckEvent,
  canonicalRealpathSync,
  compileGlob,
  CONFIRM_CLEAR_LABEL,
  CONFIRM_PROTECT_LABEL,
  CONFIRM_RELAX_LABEL,
  createInitialPedagogyState,
  createMandateToolGuard,
  createPracticeToolGuard,
  detectTestWeakening,
  diagnoseLearnerBlocker,
  evaluateOwnerTurnHandoffEvent,
  evaluatePathProtection,
  extractCommandTextFromArgs,
  extractMutatedFilePaths,
  extractPatchTargetPaths,
  findMatchingGlob,
  findStaleMandateDomains,
  fitPracticeSnapshot,
  inspectFileSlots,
  inspectWindowsPathPrefix,
  isBoundaryRelaxation,
  isPracticeOwnerSource,
  isPureTestCommand,
  isRawProcessTool,
  isTestFilePath,
  KEEP_BOUNDARY_LABEL,
  MAX_GO_OUTER_FUNCTION_LINES,
  MAX_SCAFFOLD_FUNCTION_LOGIC_LINES,
  MAX_SCAFFOLD_LINE_CHARS,
  normalizeGlobList,
  normalizeGlobPattern,
  parseExplicitHandoffDirective,
  PEDAGOGY_ANTI_GHOSTWRITING_RULE,
  PEDAGOGY_CONSECUTIVE_FAILURE_THRESHOLD,
  PEDAGOGY_HINT_TIER_KINDS,
  PRACTICE_BOUNDARY_TOOL,
  PRACTICE_BOUNDARY_TOOL_KEYWORDS,
  PRACTICE_CORRUPT_NOTE,
  PRACTICE_GUIDANCE_NOTE,
  PRACTICE_MAX_BYTES,
  PRACTICE_STATE_DOMAIN,
  PolicyRevisionTracker,
  PracticeBoundaryController,
  PracticeBoundaryStore,
  PracticeError,
  PracticeStateRegistry,
  TaskMandateRegistry,
  reconstructCandidateContent,
  registerPracticeBoundaryTool,
  resolveNextHintStep,
  resolveOwningRootAgent,
  resolveOwningRootLineage,
  resolveOwningRootSessionId,
  resolvePracticeSessionFilePath,
  resolvePracticeStoreDir,
  resolveTurnOwnerHandoffFromEvents,
  toWorkspaceRelativeCandidates,
  validateProtectedFileEdit,
}

export type {
  AttentionGateEscalationRecord,
  CurrentTurnOwnerHandoff,
  DiagnoseLearnerBlockerInput,
  ExplicitHandoffDirective,
  FileSlotInspection,
  FileSlotRegion,
  LearnerBlockerDiagnosis,
  LearnerBlockerKind,
  LoadedBoundaryRecord,
  OptionalAttentionGateService,
  OptionalPracticeToolDeferralService,
  OwningRootLineage,
  PathProtectionVerdict,
  PedagogyFsrsRating,
  PedagogyFsrsRatingLabel,
  PedagogyHintStepResolution,
  PedagogyHintTier,
  PedagogyHintTierKind,
  PedagogyScaffoldState,
  PedagogyTransferCheckContext,
  PedagogyTransferCheckEvent,
  PedagogyTransferCheckSlotSummary,
  PolicyRevisionDomain,
  PolicyRevisionVector,
  PracticeBlockedDetail,
  PracticeBoundaryAction,
  PracticeBoundaryState,
  PracticeErrorCode,
  PracticeLimits,
  PracticeMode,
  PracticePluginStateSnapshot,
  PracticeScaffoldingProjection,
  PracticeUiStatus,
  PracticeVerificationFailureReason,
  PracticeVerifiedEvent,
  PracticeVerifiedSlotSummary,
  ProtectBoundaryInput,
  ProtectedEditValidation,
  ResolveNextHintInput,
  SlotInspectionSummary,
  TaskMandate,
  TestWeakeningVerdict,
  WindowsPathInspection,
}

/** Validated deployment configuration for `@deepseek-ai/dsh-avenlo-practice`. */
export interface Config extends PracticeLimits {}

/** Schemastery schema validating `@deepseek-ai/dsh-avenlo-practice` configuration fields. */
export const Config: z<Config> = z.object({
  maxStateBytes: z.number().step(1).min(512).max(PRACTICE_MAX_BYTES).default(PRACTICE_MAX_BYTES),
  dshHome: z.string().min(1),
  locale: z.union(['zh', 'en'] as const),
})

/** Cordis plugin name. */
export const name = 'avenlo-practice'

/** Required Host services injected before activation. */
export const inject = ['tools']

const SKIP_SCAN_DIRS = new Set([
  '.git', 'node_modules', 'dist', '.next', '.vite', 'coverage',
  'target', 'build', 'out', '.turbo', '.cache', '__pycache__',
  '.venv', 'venv', '.pytest_cache', '.mypy_cache', '.gradle',
  '.nuxt', '.svelte-kit', '.parcel-cache', '.tox',
])
const MAX_PROTECTED_SNAPSHOT_FILES = 2000
const MAX_SNAPSHOT_FILE_BYTES = 1_048_576
const MAX_SNAPSHOT_TOTAL_BYTES = 33_554_432
const SNAPSHOT_IO_CONCURRENCY = 16

interface ProtectedFileSnapshotEntry {
  readonly absPath: string
  readonly bytes: Buffer | undefined
  readonly sha256: string
  readonly mtimeMs: number
  readonly ctimeMs: number
  readonly size: number
}

function sha256Buffer(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex')
}

function sha256File(absPath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256')
    const stream = createReadStream(absPath)
    stream.on('data', (chunk) => { hash.update(chunk) })
    stream.on('error', reject)
    stream.on('end', () => { resolve(hash.digest('hex')) })
  })
}

async function safeReadDirEntries(dir: string) {
  try {
    return await readdir(dir, { withFileTypes: true })
  } catch {
    return undefined
  }
}

async function safeLstat(fullPath: string) {
  try {
    return await lstat(fullPath)
  } catch {
    return undefined
  }
}

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return []
  const results = new Array<R>(items.length)
  let nextIndex = 0
  const limit = Math.max(1, Math.min(concurrency, items.length))
  const runWorker = async () => {
    while (nextIndex < items.length) {
      const idx = nextIndex
      nextIndex += 1
      const item = items[idx]
      if (item === undefined) continue
      results[idx] = await worker(item, idx)
    }
  }
  await Promise.all(Array.from({ length: limit }, () => runWorker()))
  return results
}

function buildDirectoryReachabilityPredicate(protectedGlobs: readonly string[]): (relDirPosix: string) => boolean {
  if (protectedGlobs.length === 0) return () => false
  const caseInsensitive = process.platform === 'win32'
  const prefixes: string[][] = []
  for (const rawGlob of protectedGlobs) {
    const clean = rawGlob
      .trim()
      .replaceAll('\\', '/')
      .replace(/^(?:\.\/)+/u, '')
      .replace(/^\/+/u, '')
      .replace(/\/+$/u, '')
    if (clean.length === 0) return () => true
    const segments = clean.split('/').filter(Boolean)
    const staticSegments: string[] = []
    for (const seg of segments) {
      if (/[*?{}[\]!()]/u.test(seg)) break
      staticSegments.push(caseInsensitive ? seg.toLowerCase() : seg)
    }
    if (staticSegments.length === 0) return () => true
    prefixes.push(staticSegments)
  }
  return (relDirPosix: string): boolean => {
    const dirSegments = relDirPosix.split('/').filter(Boolean)
    const normalizedDir = caseInsensitive ? dirSegments.map(s => s.toLowerCase()) : dirSegments
    for (const prefix of prefixes) {
      const sharedLen = Math.min(normalizedDir.length, prefix.length)
      let match = true
      for (let i = 0; i < sharedLen; i += 1) {
        if (normalizedDir[i] !== prefix[i]) {
          match = false
          break
        }
      }
      if (match) return true
    }
    return false
  }
}

interface ProtectedSnapshotResult {
  readonly entries: Map<string, ProtectedFileSnapshotEntry>
  readonly truncated: boolean
}

interface ProtectedCandidateFile {
  readonly relPosix: string
  readonly absPath: string
}

/** Read-only metrics captured from the latest workspace snapshot scan. */
export interface PracticeSnapshotDiagnostics {
  readonly dirsVisited: number
  readonly lstatCount: number
  readonly hashedFiles: number
  readonly mtimeCacheHits: number
}

let lastSnapshotDiagnostics: PracticeSnapshotDiagnostics = {
  dirsVisited: 0,
  lstatCount: 0,
  hashedFiles: 0,
  mtimeCacheHits: 0,
}

/**
 * Return read-only directory-pruning and `(mtimeMs, size)` hash-skip metrics from the last snapshot scan.
 * @returns Latest snapshot scan directory, lstat, hash, and mtime-cache hit counters.
 */
export function getLastPracticeSnapshotStats(): PracticeSnapshotDiagnostics {
  return lastSnapshotDiagnostics
}

async function snapshotProtectedFiles(
  workspaceRoot: string,
  protectedGlobs: readonly string[],
  allowGlobs: readonly string[],
  captureBytes = true,
  previousEntries?: ReadonlyMap<string, ProtectedFileSnapshotEntry>,
): Promise<ProtectedSnapshotResult> {
  const result = new Map<string, ProtectedFileSnapshotEntry>()
  const canVisitDir = buildDirectoryReachabilityPredicate(protectedGlobs)
  const candidates: ProtectedCandidateFile[] = []
  let dirsVisited = 0
  let lstatCount = 0
  let hashedFiles = 0
  let mtimeCacheHits = 0
  let truncated = false
  let currentLevelDirs: Array<{ readonly abs: string; readonly relPrefix: string }> = [
    { abs: workspaceRoot, relPrefix: '' },
  ]

  while (currentLevelDirs.length > 0 && !truncated) {
    currentLevelDirs.sort((a, b) => a.relPrefix.localeCompare(b.relPrefix))
    dirsVisited += currentLevelDirs.length
    const listedDirs = await mapWithConcurrency(
      currentLevelDirs,
      SNAPSHOT_IO_CONCURRENCY,
      async dirInfo => ({
        dirInfo,
        entries: await safeReadDirEntries(dirInfo.abs),
      }),
    )
    const nextLevelDirs: Array<{ readonly abs: string; readonly relPrefix: string }> = []
    for (const { dirInfo, entries } of listedDirs) {
      if (entries === undefined) continue
      entries.sort((a, b) => a.name.localeCompare(b.name))
      for (const entry of entries) {
        if (entry.isSymbolicLink()) continue
        const fullPath = join(dirInfo.abs, entry.name)
        const relPosix = dirInfo.relPrefix === '' ? entry.name : `${dirInfo.relPrefix}/${entry.name}`
        let isDir = entry.isDirectory()
        let isFile = entry.isFile()
        if (!isDir && !isFile) {
          lstatCount += 1
          const fallbackStats = await safeLstat(fullPath)
          if (fallbackStats === undefined || fallbackStats.isSymbolicLink()) continue
          isDir = fallbackStats.isDirectory()
          isFile = fallbackStats.isFile()
        }
        if (isDir) {
          if (!SKIP_SCAN_DIRS.has(entry.name) && canVisitDir(relPosix)) {
            nextLevelDirs.push({ abs: fullPath, relPrefix: relPosix })
          }
          continue
        }
        if (!isFile) continue
        if (findMatchingGlob(relPosix, allowGlobs) !== undefined) continue
        if (findMatchingGlob(relPosix, protectedGlobs) === undefined && !/[*?]/u.test(relPosix)) continue
        const verdict = evaluatePathProtection(relPosix, workspaceRoot, protectedGlobs, allowGlobs)
        if (!verdict.protected) continue
        if (candidates.length >= MAX_PROTECTED_SNAPSHOT_FILES) {
          truncated = true
          break
        }
        candidates.push({ relPosix, absPath: fullPath })
      }
      if (truncated) break
    }
    currentLevelDirs = nextLevelDirs
  }

  let totalBufferedBytes = 0
  const snapshotted = await mapWithConcurrency(
    candidates,
    SNAPSHOT_IO_CONCURRENCY,
    async (candidate): Promise<{ readonly relPosix: string; readonly entry: ProtectedFileSnapshotEntry } | undefined> => {
      lstatCount += 1
      const stats = await safeLstat(candidate.absPath)
      if (stats === undefined || stats.isSymbolicLink() || !stats.isFile()) return undefined
      const prev = !captureBytes ? previousEntries?.get(candidate.relPosix) : undefined
      if (
        prev !== undefined
        && stats.mtimeMs === prev.mtimeMs
        && stats.ctimeMs === prev.ctimeMs
        && stats.size === prev.size
      ) {
        mtimeCacheHits += 1
        return {
          relPosix: candidate.relPosix,
          entry: {
            absPath: candidate.absPath,
            bytes: undefined,
            sha256: prev.sha256,
            mtimeMs: stats.mtimeMs,
            ctimeMs: stats.ctimeMs,
            size: stats.size,
          },
        }
      }
      try {
        if (captureBytes && stats.size <= MAX_SNAPSHOT_FILE_BYTES && totalBufferedBytes + stats.size <= MAX_SNAPSHOT_TOTAL_BYTES) {
          totalBufferedBytes += stats.size
          hashedFiles += 1
          const bytes = await readFile(candidate.absPath)
          return {
            relPosix: candidate.relPosix,
            entry: {
              absPath: candidate.absPath,
              bytes,
              sha256: sha256Buffer(bytes),
              mtimeMs: stats.mtimeMs,
              ctimeMs: stats.ctimeMs,
              size: stats.size,
            },
          }
        }
        hashedFiles += 1
        const sha256 = await sha256File(candidate.absPath)
        return {
          relPosix: candidate.relPosix,
          entry: {
            absPath: candidate.absPath,
            bytes: undefined,
            sha256,
            mtimeMs: stats.mtimeMs,
            ctimeMs: stats.ctimeMs,
            size: stats.size,
          },
        }
      } catch {
        return undefined
      }
    },
  )

  for (const item of snapshotted) {
    if (item !== undefined) result.set(item.relPosix, item.entry)
  }
  lastSnapshotDiagnostics = { dirsVisited, lstatCount, hashedFiles, mtimeCacheHits }
  return { entries: result, truncated }
}

interface ProtectedVerificationResult {
  readonly error?: string
  readonly tamperedPaths: readonly string[]
  readonly truncated: boolean
}

const MAX_VERIFIED_SLOT_FILES = 200
const MAX_VERIFIED_SLOT_FILE_BYTES = 262_144

async function verifyAndRestoreProtectedFiles(
  workspaceRoot: string,
  protectedGlobs: readonly string[],
  allowGlobs: readonly string[],
  before: ProtectedSnapshotResult,
): Promise<ProtectedVerificationResult> {
  const after = await snapshotProtectedFiles(workspaceRoot, protectedGlobs, allowGlobs, false, before.entries)
  const tampered: string[] = []
  let hasUnbufferedTamper = false

  for (const [relPath, baseline] of before.entries) {
    const current = after.entries.get(relPath)
    if (current === undefined || current.sha256 !== baseline.sha256) {
      tampered.push(relPath)
      if (baseline.bytes === undefined) {
        hasUnbufferedTamper = true
        continue
      }
      try {
        await mkdir(dirname(baseline.absPath), { recursive: true })
        if ((await safeLstat(baseline.absPath))?.isSymbolicLink() === true) {
          await unlink(baseline.absPath)
        }
        await writeFile(baseline.absPath, baseline.bytes)
      } catch {
        // Best-effort restore before surfacing tamper rejection.
      }
    }
  }
  for (const [relPath, added] of after.entries) {
    if (!before.entries.has(relPath)) {
      tampered.push(relPath)
      if (!before.truncated && !after.truncated) {
        try {
          await rm(added.absPath, { force: true })
        } catch {
          // Best-effort cleanup of newly created file inside protected path.
        }
      }
    }
  }
  if (tampered.length === 0 && !after.truncated) {
    return { tamperedPaths: [], truncated: false }
  }
  if (tampered.length === 0) {
    return {
      error: 'practice: 受保护文件数超过快照上限，已拒绝信任本次测试执行状态。',
      tamperedPaths: [],
      truncated: true,
    }
  }
  if (hasUnbufferedTamper) {
    return {
      error: `practice: 测试命令执行期间检测到受保护核心文件被篡改（超大文件超出内存快照上限，已跳过自动覆盖：${tampered.join(', ')}）。`,
      tamperedPaths: tampered,
      truncated: after.truncated,
    }
  }
  return {
    error: `practice: 测试命令执行期间检测到受保护核心文件被篡改并已自动还原（${tampered.join(', ')}）。`,
    tamperedPaths: tampered,
    truncated: after.truncated,
  }
}

function collectVerifiedSlotSummaries(before: ProtectedSnapshotResult): {
  readonly slots: readonly PracticeVerifiedSlotSummary[]
  readonly remainingHumanSlotCount: number
  readonly allHumanSlotsCompleted: boolean
} {
  const slots: PracticeVerifiedSlotSummary[] = []
  let remainingHumanSlotCount = 0
  let hasMalformed = false
  const sortedPaths = [...before.entries.keys()].sort((a, b) => a.localeCompare(b))
  for (const relPath of sortedPaths) {
    if (slots.length >= MAX_VERIFIED_SLOT_FILES) break
    const entry = before.entries.get(relPath)
    if (entry === undefined || entry.bytes === undefined) continue
    if (entry.bytes.byteLength > MAX_VERIFIED_SLOT_FILE_BYTES || entry.bytes.includes(0)) continue
    const inspection = inspectFileSlots(entry.bytes.toString('utf8'))
    const remainingHumanSlotIds = inspection.humanSlots.map(slot => slot.id)
    remainingHumanSlotCount += remainingHumanSlotIds.length
    if (inspection.malformed.length > 0) hasMalformed = true
    slots.push({
      filePath: relPath,
      hasMarkers: inspection.hasMarkers,
      remainingHumanSlotIds,
      aiSlotIds: inspection.aiSlots.map(slot => slot.id),
      malformed: inspection.malformed,
    })
  }
  return {
    slots,
    remainingHumanSlotCount,
    allHumanSlotsCompleted: remainingHumanSlotCount === 0 && !hasMalformed,
  }
}

function isFailedTestToolResult(result: unknown): boolean {
  if (!isPlainRecord(result)) return false
  if (result.isError === true) return true
  if (isPlainRecord(result.value)) {
    const exitCode = result.value.exitCode
    if (typeof exitCode === 'number' && Number.isFinite(exitCode) && exitCode !== 0) return true
    if (result.value.ok === false || result.value.passed === false) return true
  }
  return false
}

interface SessionVerificationTracker {
  consecutiveFailures: number
  priorFailures: number
  scaffoldState?: PedagogyScaffoldState
}

function extractToolErrorSignals(result: unknown, failureReason?: PracticeVerificationFailureReason): string[] {
  const signals: string[] = []
  if (failureReason !== undefined) signals.push(failureReason)
  if (!isPlainRecord(result)) return signals
  if (Array.isArray(result.content)) {
    for (const block of result.content) {
      if (!isPlainRecord(block) || typeof block.text !== 'string') continue
      for (const rawLine of block.text.split(/\r?\n/u)) {
        const trimmed = rawLine.trim()
        if (trimmed.length > 0) {
          signals.push(trimmed.slice(0, 200))
          if (signals.length >= 4) return signals
        }
      }
    }
  }
  return signals
}

const INITIAL_SCAFFOLD_STATE: PedagogyScaffoldState = {
  currentTier: 1,
  attemptsAtTier: 0,
  totalAttempts: 0,
  consecutiveFailures: 0,
  consecutiveSuccesses: 0,
  hintsIssued: 0,
}

function emitPracticeVerified(
  ctx: Context,
  payload: PracticeVerifiedEvent,
  trackers: Map<SessionId, SessionVerificationTracker>,
  controller: PracticeBoundaryController,
  locale?: 'zh' | 'en',
  errorSignals?: readonly string[],
): void {
  try {
    if (typeof ctx.emit === 'function') {
      ctx.emit('avenlo/practice-verified', payload)
    }
  } catch (error: unknown) {
    const kind = error instanceof Error ? error.name : typeof error
    ctx.logger.warn('Practice verification listener failed for %s (%s)', payload.sessionId, kind)
  }

  const tracker = trackers.get(payload.sessionId) ?? { consecutiveFailures: 0, priorFailures: 0 }
  const currentScaffold = tracker.scaffoldState ?? INITIAL_SCAFFOLD_STATE
  const priorHintsUsed = currentScaffold.hintsIssued
  let transferEvent: PedagogyTransferCheckEvent
  if (payload.passed) {
    const priorFailures = tracker.priorFailures
    tracker.consecutiveFailures = 0
    if (payload.allHumanSlotsCompleted) {
      tracker.priorFailures = 0
    }
    const step = resolveNextHintStep(currentScaffold, {
      outcome: 'passed',
      consecutiveFailures: 0,
      remainingHumanSlotCount: payload.remainingHumanSlotCount,
      protectedPaths: payload.protectedPaths,
      ...(locale === undefined ? {} : { locale }),
    })
    tracker.scaffoldState = step.nextState
    trackers.set(payload.sessionId, tracker)
    controller.updateSessionScaffolding(payload.sessionId, {
      tier: step.tier,
      tierKind: step.tierKind,
      blocker: step.diagnosis.blocker,
      consecutiveFailures: step.nextState.consecutiveFailures,
      diagnosticPrompt: step.diagnosis.diagnosticPrompt,
    })
    transferEvent = buildTransferCheckEvent(payload, {
      priorFailures,
      consecutiveFailures: 0,
      ...(priorHintsUsed > 0 ? { hintsUsed: priorHintsUsed } : {}),
    })
  } else {
    tracker.consecutiveFailures += 1
    tracker.priorFailures += 1
    const step = resolveNextHintStep(currentScaffold, {
      outcome: 'failed',
      consecutiveFailures: tracker.consecutiveFailures,
      remainingHumanSlotCount: payload.remainingHumanSlotCount,
      protectedPaths: payload.protectedPaths,
      ...(errorSignals !== undefined && errorSignals.length > 0 ? { errorSignals } : {}),
      ...(locale === undefined ? {} : { locale }),
    })
    tracker.scaffoldState = step.nextState
    trackers.set(payload.sessionId, tracker)
    controller.updateSessionScaffolding(payload.sessionId, {
      tier: step.tier,
      tierKind: step.tierKind,
      blocker: step.diagnosis.blocker,
      consecutiveFailures: step.nextState.consecutiveFailures,
      diagnosticPrompt: step.diagnosis.diagnosticPrompt,
    })
    transferEvent = buildTransferCheckEvent(payload, {
      priorFailures: Math.max(0, tracker.priorFailures - 1),
      consecutiveFailures: tracker.consecutiveFailures,
      ...(priorHintsUsed > 0 ? { hintsUsed: priorHintsUsed } : {}),
    })
  }

  try {
    if (typeof ctx.emit === 'function') {
      ctx.emit('avenlo/pedagogy-transfer-check', transferEvent)
    }
  } catch (error: unknown) {
    const kind = error instanceof Error ? error.name : typeof error
    ctx.logger.warn('Pedagogy transfer-check listener failed for %s (%s)', payload.sessionId, kind)
  }
}

interface OptionalJobViewLike {
  readonly id?: unknown
  readonly status?: unknown
}

interface OptionalJobsServiceLike {
  list?(owner?: SessionId): readonly OptionalJobViewLike[]
  kill?(id: string, caller?: SessionId, reason?: string): unknown
}

function isPlainRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function peekJobsService(ctx: object): OptionalJobsServiceLike | undefined {
  const getter: unknown = Reflect.get(ctx, 'get')
  if (typeof getter !== 'function') return undefined
  const service: unknown = Reflect.apply(getter, ctx, ['jobs'])
  if (typeof service !== 'object' || service === null) return undefined
  return service
}

function isActiveBackgroundJobStatus(status: unknown): boolean {
  if (typeof status !== 'string') return true
  const normalized = status.trim().toLowerCase()
  return normalized !== 'completed' && normalized !== 'failed' && normalized !== 'killed' && normalized !== 'aborted'
}

function listActiveJobIds(jobs: OptionalJobsServiceLike | undefined, owner: SessionId): string[] {
  if (jobs === undefined || typeof jobs.list !== 'function') return []
  try {
    const items = jobs.list(owner)
    const ids: string[] = []
    for (const item of items) {
      if (typeof item.id === 'string' && item.id.trim().length > 0 && isActiveBackgroundJobStatus(item.status)) {
        ids.push(item.id.trim())
      }
    }
    return ids
  } catch {
    return []
  }
}

function killBackgroundJobBestEffort(jobs: OptionalJobsServiceLike | undefined, jobId: string, owner: SessionId): void {
  if (jobs === undefined || typeof jobs.kill !== 'function') return
  const reason = 'practice: blocked background promotion during protected-core test execution'
  try {
    jobs.kill(jobId, owner, reason)
    return
  } catch {
    // Fall back to host-level kill if ownership differs across delegated scopes.
  }
  try {
    jobs.kill(jobId, undefined, reason)
  } catch {
    // Best-effort termination before surfacing rollback failure.
  }
}

function extractBackgroundPromotionInfo(result: unknown): { readonly kind: 'promoted' | 'background'; readonly jobId?: string } | undefined {
  if (!isPlainRecord(result) || result.isError === true) return undefined
  if (isPlainRecord(result.value)) {
    const kind = result.value.kind
    const rawJobId = result.value.jobId
    const jobId = typeof rawJobId === 'string' && rawJobId.trim().length > 0 ? rawJobId.trim() : undefined
    if (kind === 'promoted' || kind === 'background') {
      return { kind, ...(jobId === undefined ? {} : { jobId }) }
    }
    if (result.value.promoted === true || result.value.background === true) {
      return { kind: result.value.background === true ? 'background' : 'promoted', ...(jobId === undefined ? {} : { jobId }) }
    }
  }
  if (Array.isArray(result.content)) {
    for (const block of result.content) {
      if (!isPlainRecord(block) || typeof block.text !== 'string') continue
      const match = /moved to background job\s+([^\s\]]+)/iu.exec(block.text)
      if (match !== null) {
        const jobId = match[1]?.trim()
        return { kind: 'promoted', ...(jobId !== undefined && jobId.length > 0 ? { jobId } : {}) }
      }
    }
  }
  return undefined
}

/**
 * Mount the `avenlo_practice_boundary` tool, the inherited monotonic tool guard,
 * and session-scoped `avenlo-practice` `pluginState` lifecycle restoration & cleanup.
 * @param ctx - Host plugin fiber context.
 * @param config - Validated byte-ceiling and persistence configuration.
 */
export function apply(ctx: Context, config: Config = {}): void {
  const lifetime = new AbortController()
  const states = new PracticeStateRegistry(ctx, config.maxStateBytes ?? PRACTICE_MAX_BYTES)
  const store = new PracticeBoundaryStore(config.dshHome)
  const verificationTrackers = new Map<SessionId, SessionVerificationTracker>()
  const controller = new PracticeBoundaryController(ctx, states, store, (sessionId) => {
    verificationTrackers.delete(sessionId)
  })
  const revisions = new PolicyRevisionTracker()
  const mandates = new TaskMandateRegistry(ctx, revisions)
  new PracticeUiRemote(ctx, controller, lifetime.signal)
  const restoreSession = (sessionId: SessionId): void => {
    revisions.reopenSession(sessionId)
    void controller.restoreSession(sessionId).catch((error: unknown) => {
      if (!lifetime.signal.aborted) {
        ctx.logger.warn('Practice boundary restore failed for %s (%s)', sessionId, error instanceof Error ? error.name : typeof error)
      }
    })
  }

  const unscoped = ctx.root.extend({ [Context.isolate]: ctx[Context.isolate] })
  const policyTools = unscoped.get('tools') ?? ctx.tools
  const guard = createPracticeToolGuard(ctx, controller, config.locale)
  const mandateGuard = createMandateToolGuard(ctx, revisions, mandates, config.locale)

  ctx.effect(
    () => revisions.bindEvents(ctx),
    'dsh-avenlo-practice: policy revision event listeners',
  )

  void ctx.inject(['sandboxPolicy'], (owner) => {
    owner.effect(() => owner.sandboxPolicy.restrictProcesses(
      session => controller.requiresReadOnlyProcess(session),
      [...PRACTICE_DIRECT_FILE_TOOLS, PRACTICE_BOUNDARY_TOOL],
    ))
  })
  ctx.on('tools/execute', async (exec, next) => {
    const caller = exec.agent
    const normalizedToolName = exec.name.trim().toLowerCase()
    if (caller === undefined || !isRawProcessTool(exec.name)
      || ((normalizedToolName === 'run_code' || normalizedToolName === 'avenlo_readonly_ptc')
        && ctx.get('ptcRuntime')?.supportsStrictReadOnlyProcess === true)) return next()
    const lineage = resolveOwningRootLineage(ctx, caller)
    if (!lineage.verified) {
      throw new PracticeError('SUBAGENT_DENIED', 'practice: 无法确认子代理所属根会话血缘，已拒绝执行进程工具。')
    }
    const rootSessionId = lineage.rootSessionId
    const boundary = controller.guardBoundary(rootSessionId)
    const commandText = extractCommandTextFromArgs(exec.name, exec.arguments)
    if (
      boundary.mode === 'protected-core'
      && boundary.note !== PRACTICE_CORRUPT_NOTE
      && commandText !== undefined
      && isPureTestCommand(commandText)
    ) {
      const workspaceRoot = resolvePracticeWorkspaceRoot(ctx, rootSessionId)
      const callerCwd = resolveAgentWorkingDirectory(ctx, caller)
      if (workspaceRoot === undefined || !isRawTestWorkdirAllowed(workspaceRoot, callerCwd, exec.arguments)) {
        throw new PracticeError('INVALID_BOUNDARY', 'practice: 无法确定根会话工作区或测试命令工作目录越界，拒绝执行测试命令。')
      }
      const baseline = await snapshotProtectedFiles(workspaceRoot, boundary.protectedGlobs, boundary.allowGlobs)
      if (baseline.truncated) {
        throw new PracticeError('INVALID_BOUNDARY', 'practice: 受保护文件数超过快照上限，拒绝自动运行测试命令，请缩小保护范围。')
      }
      const protectedPaths = [...baseline.entries.keys()].sort((a, b) => a.localeCompare(b))
      const slotStats = collectVerifiedSlotSummaries(baseline)
      const buildVerifiedEvent = (
        passed: boolean,
        tamperedPaths: readonly string[],
        failureReason?: PracticeVerificationFailureReason,
      ): PracticeVerifiedEvent => ({
        sessionId: rootSessionId,
        workspaceRoot,
        command: commandText,
        passed,
        protectedGlobs: [...boundary.protectedGlobs],
        protectedPaths,
        tamperedPaths: [...tamperedPaths],
        slots: slotStats.slots,
        remainingHumanSlotCount: slotStats.remainingHumanSlotCount,
        allHumanSlotsCompleted: slotStats.allHumanSlotsCompleted,
        verifiedAt: new Date().toISOString(),
        ...(failureReason === undefined ? {} : { failureReason }),
      })
      const jobsService = peekJobsService(ctx)
      const beforeActiveJobs = new Set(listActiveJobIds(jobsService, caller.session.id))
      const release = controller.trackRawExecution(caller)
      let result: Awaited<ReturnType<typeof next>>
      try {
        result = await next()
      } catch (execError: unknown) {
        const rollback = await verifyAndRestoreProtectedFiles(
          workspaceRoot,
          boundary.protectedGlobs,
          boundary.allowGlobs,
          baseline,
        )
        const execErrorMsg = execError instanceof Error ? [execError.message.slice(0, 200)] : []
        emitPracticeVerified(
          ctx,
          buildVerifiedEvent(
            false,
            rollback.tamperedPaths,
            rollback.tamperedPaths.length > 0
              ? 'tampered'
              : rollback.truncated
                ? 'snapshot-overflow'
                : 'test-threw',
          ),
          verificationTrackers,
          controller,
          config.locale,
          execErrorMsg,
        )
        if (rollback.error !== undefined) {
          throw new PracticeError('INVALID_BOUNDARY', rollback.error, { cause: execError })
        }
        throw execError
      } finally {
        release()
      }
      const promotedInfo = extractBackgroundPromotionInfo(result)
      const newActiveJobs = listActiveJobIds(jobsService, caller.session.id).filter(id => !beforeActiveJobs.has(id))
      if (promotedInfo !== undefined || newActiveJobs.length > 0) {
        const jobsToKill = new Set<string>(newActiveJobs)
        if (promotedInfo?.jobId !== undefined) {
          jobsToKill.add(promotedInfo.jobId)
        }
        for (const jobId of jobsToKill) {
          killBackgroundJobBestEffort(jobsService, jobId, caller.session.id)
        }
        const rollback = await verifyAndRestoreProtectedFiles(
          workspaceRoot,
          boundary.protectedGlobs,
          boundary.allowGlobs,
          baseline,
        )
        emitPracticeVerified(
          ctx,
          buildVerifiedEvent(false, rollback.tamperedPaths, 'background-promoted'),
          verificationTrackers,
          controller,
          config.locale,
          ['background-promoted'],
        )
        const jobList = [...jobsToKill].join(', ')
        const suffix = rollback.error === undefined ? '' : `；${rollback.error}`
        throw new PracticeError(
          'INVALID_BOUNDARY',
          `practice: 测试命令超时晋升或转入后台执行（${promotedInfo?.kind ?? 'background'}${jobList.length > 0 ? `: ${jobList}` : ''}），已终止后台任务并按失败回滚${suffix}。`,
        )
      }
      const verification = await verifyAndRestoreProtectedFiles(
        workspaceRoot,
        boundary.protectedGlobs,
        boundary.allowGlobs,
        baseline,
      )
      if (verification.error !== undefined) {
        const failReason = verification.tamperedPaths.length > 0 ? 'tampered' : 'snapshot-overflow'
        emitPracticeVerified(
          ctx,
          buildVerifiedEvent(
            false,
            verification.tamperedPaths,
            failReason,
          ),
          verificationTrackers,
          controller,
          config.locale,
          [failReason],
        )
        throw new PracticeError('INVALID_BOUNDARY', verification.error)
      }
      const testFailed = isFailedTestToolResult(result)
      const failReason = testFailed ? 'test-failed' : undefined
      emitPracticeVerified(
        ctx,
        buildVerifiedEvent(!testFailed, [], failReason),
        verificationTrackers,
        controller,
        config.locale,
        testFailed ? extractToolErrorSignals(result, failReason) : undefined,
      )
      return result
    }
    const release = controller.trackRawExecution(caller)
    try { return await next() }
    finally { release() }
  }, { global: true })

  ctx.effect(
    () => policyTools.guard(guard, { recheckAtDispatch: true, recheckBeforeOutput: true }),
    'dsh-avenlo-practice: inherited practice boundary guard',
  )
  ctx.effect(
    () => policyTools.guard(mandateGuard, { recheckAtDispatch: true, recheckBeforeOutput: true }),
    'dsh-avenlo-practice: subagent task mandate guard',
  )
  let globalToolDisposer: (() => void) | undefined
  if (ctx.get('agents') === undefined) {
    globalToolDisposer = registerPracticeBoundaryTool(ctx, controller, lifetime.signal)
  }
  ctx.effect(
    () => () => {
      globalToolDisposer?.()
      globalToolDisposer = undefined
    },
    'dsh-avenlo-practice: fallback boundary tool',
  )

  for (const rootAgent of ctx.get('agents')?.roots() ?? []) {
    restoreSession(rootAgent.session.id)
  }
  ctx.on('session/created', (session: Session) => {
    if (session.header.origin === 'subagent') {
      recordSubagentLineage(ctx, session)
      return
    }
    restoreSession(session.id)
  })
  ctx.on('session/event', (session, event) => {
    controller.onSessionEvent(session, event)
  })
  ctx.on('session/disposed', (session: Session) => {
    if (session.header.origin === 'subagent') {
      mandates.delete(session.id)
      return
    }
    verificationTrackers.delete(session.id)
    revisions.deleteSession(session.id)
    void controller.teardownSession(session.id)
  })
  ctx.inject(['agents'], (agentsCtx) => {
    globalToolDisposer?.()
    globalToolDisposer = undefined
    const agentToolDisposers = new Map<Agent, () => void>()
    const installAgentTool = (agent: Agent): void => {
      if (lifetime.signal.aborted || agentToolDisposers.has(agent)) return
      agentToolDisposers.set(agent, registerPracticeBoundaryTool(ctx, controller, lifetime.signal, agent))
    }
    const disposeAgentTool = (agent: Agent): void => {
      const dispose = agentToolDisposers.get(agent)
      if (dispose === undefined) return
      agentToolDisposers.delete(agent)
      dispose()
    }

    for (const rootAgent of agentsCtx.agents.roots()) {
      restoreSession(rootAgent.session.id)
    }
    for (const existingAgent of agentsCtx.agents.list()) {
      installAgentTool(existingAgent)
      if (existingAgent.session.header.origin === 'subagent') {
        mandates.issueForSubagent(existingAgent)
      }
    }
    agentsCtx.on('agent/created', ({ agent }) => {
      installAgentTool(agent)
      if (agent.session.header.origin === 'subagent') {
        recordSubagentLineage(ctx, agent.session)
        mandates.issueForSubagent(agent)
        return
      }
      restoreSession(agent.session.id)
    })
    agentsCtx.on('agent/disposed', ({ agent }) => {
      disposeAgentTool(agent)
      if (agent.session.header.origin === 'subagent') {
        mandates.delete(agent.session.id)
        return
      }
      if (agentsCtx.get('sessions')?.get(agent.session.id) !== undefined) return
      verificationTrackers.delete(agent.session.id)
      revisions.deleteSession(agent.session.id)
      void controller.teardownSession(agent.session.id)
    })
    agentsCtx.effect(() => () => {
      for (const dispose of agentToolDisposers.values()) {
        dispose()
      }
      agentToolDisposers.clear()
    }, 'dsh-avenlo-practice: agent boundary tools')
  })

  ctx.effect(() => async () => {
    lifetime.abort(new PracticeError('CONFIRMATION_REQUIRED', 'avenlo-practice disposed'))
    verificationTrackers.clear()
    mandates.clear()
    revisions.dispose()
    controller.dispose()
    await states.dispose()
  }, 'dsh-avenlo-practice: lifetime')
}

/** Cordis plugin definition for `@deepseek-ai/dsh-avenlo-practice`. */
export default { name, inject, Config, apply }
