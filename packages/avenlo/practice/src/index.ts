/**
 * Optional session-scoped practice division-of-work boundary guard (`@deepseek-ai/dsh-avenlo-practice`).
 *
 * @module @deepseek-ai/dsh-avenlo-practice
 */

import { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-sandbox-policy'
import type {} from '@deepseek-ai/dsh-plugin-state'
import type { Session, SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-user-questions'
import { canGlobListMatchInsideDir } from './glob-engine.ts'
import {
  canonicalRealpathSync, compileGlob, detectTestWeakening, evaluatePathProtection,
  extractCommandTextFromArgs, extractMutatedFilePaths, extractPatchTargetPaths,
  findMatchingGlob, findProtectedHardlinkAlias, inspectWindowsPathPrefix, invalidateProtectedInodeCache,
  isBoundaryRelaxation, isPureTestCommand, isRawProcessTool, isTestFilePath, PRACTICE_DIRECT_FILE_TOOLS,
  normalizeGlobList, normalizeGlobPattern, toWorkspaceRelativeCandidates,
} from './matcher.ts'
import type { PathProtectionVerdict, ProtectedHardlinkAliasMatch, TestWeakeningVerdict, WindowsPathInspection } from './matcher.ts'
import {
  evaluateOwnerTurnHandoffEvent, isPracticeOwnerSource, parseExplicitHandoffDirective, resolveTurnOwnerHandoffFromEvents,
} from './handoff.ts'
import type { CurrentTurnOwnerHandoff, ExplicitHandoffDirective } from './handoff.ts'
import {
  inspectFileSlots, MAX_GO_OUTER_FUNCTION_LINES, MAX_SCAFFOLD_FUNCTION_LOGIC_LINES,
  MAX_SCAFFOLD_LINE_CHARS, validateProtectedFileEdit,
} from './slots.ts'
import type { FileSlotInspection, FileSlotRegion, ProtectedEditValidation } from './slots.ts'
import {
  buildPracticeBoundaryToolDefinition, fitPracticeSnapshot, isRawTestWorkdirAllowed,
  PRACTICE_BOUNDARY_TOOL_KEYWORDS, PracticeBoundaryController, PracticeStateRegistry,
  reconstructCandidateContent, recordSubagentLineage, registerPracticeBoundaryTool,
  resolveAgentWorkingDirectory, resolveOwningRootAgent, resolveOwningRootLineage,
  resolveOwningRootSessionId, resolvePracticeWorkspaceRoot, createPracticeToolGuard,
} from './tools.ts'
import type { OptionalPracticeToolDeferralService, OwningRootLineage, ProtectBoundaryInput } from './tools.ts'
import {
  buildTransferCheckEvent, createInitialPedagogyState, diagnoseLearnerBlocker,
  PEDAGOGY_ANTI_GHOSTWRITING_RULE, PEDAGOGY_CONSECUTIVE_FAILURE_THRESHOLD,
  PEDAGOGY_HINT_TIER_KINDS, resolveNextHintStep,
} from './pedagogy.ts'
import type {
  DiagnoseLearnerBlockerInput, LearnerBlockerDiagnosis, LearnerBlockerKind,
  PedagogyFsrsRating, PedagogyFsrsRatingLabel, PedagogyHintStepResolution,
  PedagogyHintTier, PedagogyHintTierKind, PedagogyScaffoldState,
  PedagogyTransferCheckContext, PedagogyTransferCheckEvent,
  PedagogyTransferCheckSlotSummary, ResolveNextHintInput,
} from './pedagogy.ts'
import { PracticeUiRemote } from './remote.ts'
import { createMandateToolGuard, findStaleMandateDomains, PolicyRevisionTracker, TaskMandateRegistry } from './mandate.ts'
import type { AttentionGateEscalationRecord, OptionalAttentionGateService, PolicyRevisionDomain, PolicyRevisionVector, TaskMandate } from './mandate.ts'
import { HARD_SKIP_SCAN_DIRS, isPlainRecord, pickDefined, TOP_LEVEL_BUILD_OUTPUT_DIRS } from './shared.ts'
import {
  collectVerifiedSlotSummaries,
  debugPracticeFallback,
  disposeProtectedSnapshot,
  isTopLevelBuildOutputDir,
  shouldSkipPracticeScanDir,
  snapshotProtectedFiles,
  verifyAndRestoreProtectedFiles,
} from './snapshot.ts'
import type {
  CollectVerifiedSlotsOptions,
  PracticeSnapshotDiagnostics,
  ProtectedFileSnapshotEntry,
  ProtectedRestoreVerdict,
  ProtectedSnapshotResult,
  ProtectedSymlinkSnapshotEntry,
  SnapshotProtectedFilesOptions,
  VerifiedSlotSummaryCollection,
} from './snapshot.ts'
import { PracticeBoundaryStore, resolvePracticeSessionFilePath, resolvePracticeStoreDir } from './store.ts'
import type { LoadedBoundaryRecord } from './store.ts'
import {
  CONFIRM_CLEAR_LABEL, CONFIRM_PROTECT_LABEL, CONFIRM_RELAX_LABEL, KEEP_BOUNDARY_LABEL,
  PRACTICE_BOUNDARY_TOOL, PRACTICE_CORRUPT_NOTE, PRACTICE_GUIDANCE_NOTE, PRACTICE_MAX_BYTES,
  PRACTICE_STATE_DOMAIN, PracticeError,
} from './types.ts'
import type {
  PracticeBlockedDetail, PracticeBoundaryAction, PracticeBoundaryState, PracticeErrorCode,
  PracticeLimits, PracticeMode, PracticePluginStateSnapshot, PracticeScaffoldingProjection,
  PracticeUiStatus, PracticeVerificationFailureReason, PracticeVerifiedEvent,
  PracticeVerifiedSlotSummary, SlotInspectionSummary,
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
  buildPracticeBoundaryToolDefinition, buildTransferCheckEvent, canGlobListMatchInsideDir, canonicalRealpathSync,
  collectVerifiedSlotSummaries, compileGlob, CONFIRM_CLEAR_LABEL, CONFIRM_PROTECT_LABEL, CONFIRM_RELAX_LABEL,
  createInitialPedagogyState, createMandateToolGuard, createPracticeToolGuard,
  detectTestWeakening, diagnoseLearnerBlocker, disposeProtectedSnapshot, evaluateOwnerTurnHandoffEvent,
  evaluatePathProtection, extractCommandTextFromArgs, extractMutatedFilePaths, extractPatchTargetPaths,
  findMatchingGlob, findProtectedHardlinkAlias, findStaleMandateDomains, fitPracticeSnapshot, HARD_SKIP_SCAN_DIRS,
  inspectFileSlots, inspectWindowsPathPrefix, invalidateProtectedInodeCache, isBoundaryRelaxation, isPracticeOwnerSource,
  isPureTestCommand,
  isRawProcessTool, isTestFilePath, isTopLevelBuildOutputDir, KEEP_BOUNDARY_LABEL, MAX_GO_OUTER_FUNCTION_LINES,
  MAX_SCAFFOLD_FUNCTION_LOGIC_LINES, MAX_SCAFFOLD_LINE_CHARS, normalizeGlobList, normalizeGlobPattern,
  parseExplicitHandoffDirective, PEDAGOGY_ANTI_GHOSTWRITING_RULE, PEDAGOGY_CONSECUTIVE_FAILURE_THRESHOLD,
  PEDAGOGY_HINT_TIER_KINDS, PRACTICE_BOUNDARY_TOOL, PRACTICE_BOUNDARY_TOOL_KEYWORDS, PRACTICE_CORRUPT_NOTE,
  PRACTICE_GUIDANCE_NOTE, PRACTICE_MAX_BYTES, PRACTICE_STATE_DOMAIN, PolicyRevisionTracker, PracticeBoundaryController,
  PracticeBoundaryStore, PracticeError, PracticeStateRegistry, TaskMandateRegistry, reconstructCandidateContent,
  registerPracticeBoundaryTool, resolveNextHintStep, resolveOwningRootAgent, resolveOwningRootLineage,
  resolveOwningRootSessionId, resolvePracticeSessionFilePath, resolvePracticeStoreDir, resolveTurnOwnerHandoffFromEvents,
  shouldSkipPracticeScanDir, snapshotProtectedFiles, TOP_LEVEL_BUILD_OUTPUT_DIRS, toWorkspaceRelativeCandidates,
  validateProtectedFileEdit, verifyAndRestoreProtectedFiles,
}
export type {
  AttentionGateEscalationRecord, CollectVerifiedSlotsOptions, CurrentTurnOwnerHandoff, DiagnoseLearnerBlockerInput,
  ExplicitHandoffDirective, FileSlotInspection, FileSlotRegion, LearnerBlockerDiagnosis, LearnerBlockerKind,
  LoadedBoundaryRecord, OptionalAttentionGateService, OptionalPracticeToolDeferralService, OwningRootLineage,
  PathProtectionVerdict, PedagogyFsrsRating, PedagogyFsrsRatingLabel, PedagogyHintStepResolution, PedagogyHintTier,
  PedagogyHintTierKind, PedagogyScaffoldState, PedagogyTransferCheckContext, PedagogyTransferCheckEvent,
  PedagogyTransferCheckSlotSummary, PolicyRevisionDomain, PolicyRevisionVector, PracticeBlockedDetail,
  PracticeBoundaryAction, PracticeBoundaryState, PracticeErrorCode, PracticeLimits, PracticeMode,
  PracticePluginStateSnapshot, PracticeScaffoldingProjection, PracticeSnapshotDiagnostics, PracticeUiStatus,
  PracticeVerificationFailureReason, PracticeVerifiedEvent, PracticeVerifiedSlotSummary, ProtectBoundaryInput,
  ProtectedEditValidation, ProtectedFileSnapshotEntry, ProtectedHardlinkAliasMatch, ProtectedRestoreVerdict,
  ProtectedSnapshotResult,
  ProtectedSymlinkSnapshotEntry, ResolveNextHintInput, SlotInspectionSummary, SnapshotProtectedFilesOptions,
  TaskMandate, TestWeakeningVerdict, VerifiedSlotSummaryCollection, WindowsPathInspection,
}

export interface Config extends PracticeLimits {}
export const Config: z<Config> = z.object({
  maxStateBytes: z.number().step(1).min(512).max(PRACTICE_MAX_BYTES).default(PRACTICE_MAX_BYTES),
  dshHome: z.string().min(1),
  locale: z.union(['zh', 'en'] as const),
})
export const name = 'avenlo-practice'
export const inject = ['tools']

function isFailedTestToolResult(result: unknown): boolean {
  if (!isPlainRecord(result)) return false
  if (result.isError === true) return true
  if (!isPlainRecord(result.value)) return false
  const exitCode = result.value.exitCode
  return (typeof exitCode === 'number' && Number.isFinite(exitCode) && exitCode !== 0)
    || result.value.ok === false || result.value.passed === false
}

interface SessionVerificationTracker {
  consecutiveFailures: number
  priorFailures: number
  scaffoldState?: PedagogyScaffoldState
}

function extractToolErrorSignals(result: unknown, failureReason?: PracticeVerificationFailureReason): string[] {
  const signals: string[] = failureReason === undefined ? [] : [failureReason]
  if (!isPlainRecord(result) || !Array.isArray(result.content)) return signals
  for (const block of result.content) {
    if (!isPlainRecord(block) || typeof block.text !== 'string') continue
    for (const rawLine of block.text.split(/\r?\n/u)) {
      const trimmed = rawLine.trim()
      if (trimmed.length === 0) continue
      signals.push(trimmed.slice(0, 200))
      if (signals.length >= 4) return signals
    }
  }
  return signals
}

const INITIAL_SCAFFOLD_STATE: PedagogyScaffoldState = createInitialPedagogyState()

function emitPracticeVerified(
  ctx: Context, payload: PracticeVerifiedEvent, trackers: Map<SessionId, SessionVerificationTracker>,
  controller: PracticeBoundaryController, locale?: 'zh' | 'en', errorSignals?: readonly string[],
): void {
  try {
    if (typeof ctx.emit === 'function') ctx.emit('avenlo/practice-verified', payload)
  } catch (error: unknown) {
    ctx.logger.warn('Practice verification listener failed for %s (%s)', payload.sessionId, error instanceof Error ? error.name : typeof error)
  }

  const tracker = trackers.get(payload.sessionId) ?? { consecutiveFailures: 0, priorFailures: 0 }
  const currentScaffold = tracker.scaffoldState ?? INITIAL_SCAFFOLD_STATE
  const priorHintsUsed = currentScaffold.hintsIssued
  let priorFailuresForCheck = tracker.priorFailures
  if (payload.passed) {
    tracker.consecutiveFailures = 0
    if (payload.allHumanSlotsCompleted) tracker.priorFailures = 0
  } else {
    tracker.consecutiveFailures += 1
    tracker.priorFailures += 1
    priorFailuresForCheck = Math.max(0, tracker.priorFailures - 1)
  }
  const step = resolveNextHintStep(currentScaffold, {
    outcome: payload.passed ? 'passed' : 'failed',
    consecutiveFailures: payload.passed ? 0 : tracker.consecutiveFailures,
    remainingHumanSlotCount: payload.remainingHumanSlotCount,
    protectedPaths: payload.protectedPaths,
    ...pickDefined({ errorSignals: !payload.passed && errorSignals?.length ? errorSignals : undefined, locale }),
  })
  tracker.scaffoldState = step.nextState
  trackers.set(payload.sessionId, tracker)
  controller.updateSessionScaffolding(payload.sessionId, {
    tier: step.tier, tierKind: step.tierKind, blocker: step.diagnosis.blocker,
    consecutiveFailures: step.nextState.consecutiveFailures, diagnosticPrompt: step.diagnosis.diagnosticPrompt,
  })
  const transferEvent = buildTransferCheckEvent(payload, {
    priorFailures: priorFailuresForCheck,
    consecutiveFailures: payload.passed ? 0 : tracker.consecutiveFailures,
    ...pickDefined({ hintsUsed: priorHintsUsed > 0 ? priorHintsUsed : undefined }),
  })
  try {
    if (typeof ctx.emit === 'function') ctx.emit('avenlo/pedagogy-transfer-check', transferEvent)
  } catch (error: unknown) {
    ctx.logger.warn('Pedagogy transfer-check listener failed for %s (%s)', payload.sessionId, error instanceof Error ? error.name : typeof error)
  }
}

interface OptionalJobsServiceLike {
  list?(owner?: SessionId): readonly { readonly id?: unknown; readonly status?: unknown }[]
  kill?(id: string, caller?: SessionId, reason?: string): unknown
}

interface ContextServiceReader {
  get(name: string): unknown
}

function isContextServiceReader(value: unknown): value is ContextServiceReader {
  return typeof value === 'object' && value !== null && 'get' in value && typeof value.get === 'function'
}

function peekJobsService(ctx: Context): OptionalJobsServiceLike | undefined {
  const rawCtx: unknown = ctx
  const service: unknown = isContextServiceReader(rawCtx) ? rawCtx.get('jobs') : undefined
  return typeof service === 'object' && service !== null ? service : undefined
}

function listActiveJobIds(jobs: OptionalJobsServiceLike | undefined, owner: SessionId): string[] {
  if (typeof jobs?.list !== 'function') return []
  try {
    return jobs.list(owner)
      .filter((item) => {
        if (typeof item.id !== 'string' || item.id.trim().length === 0) return false
        if (typeof item.status !== 'string') return true
        return !['completed', 'failed', 'killed', 'aborted'].includes(item.status.trim().toLowerCase())
      })
      .map(item => String(item.id).trim())
  } catch { return [] }
}

function killBackgroundJobBestEffort(jobs: OptionalJobsServiceLike | undefined, jobId: string, owner: SessionId, ctx?: Context): void {
  if (typeof jobs?.kill !== 'function') return
  const reason = 'practice: blocked background promotion during protected-core test execution'
  try { jobs.kill(jobId, owner, reason); return } catch (error: unknown) {
    debugPracticeFallback(ctx, 'practice: owner-scoped job kill fell back (%s)', error)
  }
  try { jobs.kill(jobId, undefined, reason) } catch (error: unknown) {
    debugPracticeFallback(ctx, 'practice: host-scoped job kill best-effort failed (%s)', error)
  }
}

function extractBackgroundPromotionInfo(result: unknown): { readonly kind: 'promoted' | 'background'; readonly jobId?: string } | undefined {
  if (!isPlainRecord(result) || result.isError === true) return undefined
  if (isPlainRecord(result.value)) {
    const jobId = typeof result.value.jobId === 'string' && result.value.jobId.trim().length > 0 ? result.value.jobId.trim() : undefined
    if (result.value.kind === 'promoted' || result.value.kind === 'background') {
      return { kind: result.value.kind, ...pickDefined({ jobId }) }
    }
    if (result.value.promoted === true || result.value.background === true) {
      return { kind: result.value.background === true ? 'background' : 'promoted', ...pickDefined({ jobId }) }
    }
  }
  if (Array.isArray(result.content)) {
    for (const block of result.content) {
      if (!isPlainRecord(block) || typeof block.text !== 'string') continue
      const match = /moved to background job\s+([^\s\]]+)/iu.exec(block.text)
      if (match !== null) return { kind: 'promoted', ...pickDefined({ jobId: match[1]?.trim() || undefined }) }
    }
  }
  return undefined
}

/** Mount the `avenlo_practice_boundary` tool, guards, and lifecycle cleanup. */
export function apply(ctx: Context, config: Config = {}): void {
  const lifetime = new AbortController()
  const states = new PracticeStateRegistry(ctx, config.maxStateBytes ?? PRACTICE_MAX_BYTES)
  const store = new PracticeBoundaryStore(config.dshHome)
  const verificationTrackers = new Map<SessionId, SessionVerificationTracker>()
  const controller = new PracticeBoundaryController(ctx, states, store, (sessionId) => { verificationTrackers.delete(sessionId) })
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
  const teardownRootSession = (sessionId: SessionId): void => {
    verificationTrackers.delete(sessionId)
    mandates.revokeForRoot(sessionId)
    revisions.deleteSession(sessionId)
    void controller.teardownSession(sessionId).catch((error: unknown) => {
      if (!lifetime.signal.aborted) {
        ctx.logger.warn('Practice boundary teardown failed for %s (%s)', sessionId, error instanceof Error ? error.name : typeof error)
      } else {
        ctx.logger.debug('Practice boundary teardown failed after dispose for %s (%s)', sessionId, error instanceof Error ? error.name : typeof error)
      }
    })
  }

  const unscoped = ctx.root.extend({ [Context.isolate]: ctx[Context.isolate] })
  const policyTools = unscoped.get('tools') ?? ctx.tools
  const guard = createPracticeToolGuard(ctx, controller, config.locale)
  const mandateGuard = createMandateToolGuard(ctx, revisions, mandates, config.locale)
  ctx.effect(() => revisions.bindEvents(ctx), 'dsh-avenlo-practice: policy revision event listeners')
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
    if (!lineage.verified) throw new PracticeError('SUBAGENT_DENIED', 'practice: 无法确认子代理所属根会话血缘，已拒绝执行进程工具。')
    const rootSessionId = lineage.rootSessionId
    const boundary = controller.guardBoundary(rootSessionId)
    const commandText = extractCommandTextFromArgs(exec.name, exec.arguments)

    if (boundary.mode === 'protected-core' && boundary.note !== PRACTICE_CORRUPT_NOTE && commandText !== undefined && isPureTestCommand(commandText)) {
      const workspaceRoot = resolvePracticeWorkspaceRoot(ctx, rootSessionId)
      const callerCwd = resolveAgentWorkingDirectory(ctx, caller)
      if (workspaceRoot === undefined || !isRawTestWorkdirAllowed(workspaceRoot, callerCwd, exec.arguments)) {
        throw new PracticeError('INVALID_BOUNDARY', 'practice: 无法确定根会话工作区或测试命令工作目录越界，拒绝执行测试命令。')
      }
      const baseline = await snapshotProtectedFiles(workspaceRoot, boundary.protectedGlobs, boundary.allowGlobs, { ctx })
      try {
        if (baseline.truncated) {
          throw new PracticeError('INVALID_BOUNDARY', 'practice: 受保护文件数超过快照上限，拒绝自动运行测试命令，请缩小保护范围。')
        }
        const protectedPaths = [...baseline.entries.keys()].sort((a, b) => a.localeCompare(b))
        const slotStats = await collectVerifiedSlotSummaries(baseline, { ctx })
        const emitVerified = (
          passed: boolean,
          tamperedPaths: readonly string[],
          failureReason?: PracticeVerificationFailureReason,
          signals?: readonly string[],
          snapshotDiagnostics?: PracticeSnapshotDiagnostics,
        ) => {
          emitPracticeVerified(ctx, {
            sessionId: rootSessionId, workspaceRoot, command: commandText, passed,
            protectedGlobs: [...boundary.protectedGlobs], protectedPaths, tamperedPaths: [...tamperedPaths],
            slots: slotStats.slots, remainingHumanSlotCount: slotStats.remainingHumanSlotCount,
            allHumanSlotsCompleted: slotStats.allHumanSlotsCompleted, verifiedAt: new Date().toISOString(),
            ...pickDefined({
              failureReason,
              unscannedProtectedFiles: slotStats.unscannedProtectedFiles > 0 ? slotStats.unscannedProtectedFiles : undefined,
              snapshotDiagnostics,
            }),
          }, verificationTrackers, controller, config.locale, signals)
        }
        const jobsService = peekJobsService(ctx)
        const beforeActiveJobs = new Set(listActiveJobIds(jobsService, caller.session.id))
        const release = controller.trackRawExecution(caller)
        let result: Awaited<ReturnType<typeof next>>
        try {
          result = await next()
        } catch (execError: unknown) {
          const rollback = await verifyAndRestoreProtectedFiles(workspaceRoot, boundary.protectedGlobs, boundary.allowGlobs, baseline, ctx)
          emitVerified(
            false,
            rollback.tamperedPaths,
            rollback.tamperedPaths.length > 0 ? 'tampered' : rollback.truncated ? 'snapshot-overflow' : 'test-threw',
            execError instanceof Error ? [execError.message.slice(0, 200)] : [],
            rollback.diagnostics,
          )
          if (rollback.error !== undefined) throw new PracticeError('INVALID_BOUNDARY', rollback.error, { cause: execError })
          throw execError
        } finally {
          release()
        }
        const promotedInfo = extractBackgroundPromotionInfo(result)
        const newActiveJobs = listActiveJobIds(jobsService, caller.session.id).filter(id => !beforeActiveJobs.has(id))
        if (promotedInfo !== undefined || newActiveJobs.length > 0) {
          const jobsToKill = new Set<string>(newActiveJobs)
          if (promotedInfo?.jobId !== undefined) jobsToKill.add(promotedInfo.jobId)
          for (const jobId of jobsToKill) killBackgroundJobBestEffort(jobsService, jobId, caller.session.id, ctx)
          const rollback = await verifyAndRestoreProtectedFiles(workspaceRoot, boundary.protectedGlobs, boundary.allowGlobs, baseline, ctx)
          emitVerified(false, rollback.tamperedPaths, 'background-promoted', ['background-promoted'], rollback.diagnostics)
          const jobList = [...jobsToKill].join(', ')
          const suffix = rollback.error === undefined ? '' : `；${rollback.error}`
          const modeLabel = `${promotedInfo?.kind ?? 'background'}${jobList.length > 0 ? `: ${jobList}` : ''}`
          throw new PracticeError(
            'INVALID_BOUNDARY',
            `practice: 测试命令超时晋升或转入后台执行（${modeLabel}），已终止后台任务并按失败回滚${suffix}。`,
          )
        }
        const verification = await verifyAndRestoreProtectedFiles(
          workspaceRoot,
          boundary.protectedGlobs,
          boundary.allowGlobs,
          baseline,
          ctx,
        )
        if (verification.error !== undefined) {
          const failReason = verification.tamperedPaths.length > 0 ? 'tampered' : 'snapshot-overflow'
          emitVerified(false, verification.tamperedPaths, failReason, [failReason], verification.diagnostics)
          throw new PracticeError('INVALID_BOUNDARY', verification.error)
        }
        const testFailed = isFailedTestToolResult(result)
        const failReason = testFailed ? 'test-failed' : undefined
        emitVerified(
          !testFailed,
          [],
          failReason,
          testFailed ? extractToolErrorSignals(result, failReason) : undefined,
          verification.diagnostics,
        )
        return result
      } finally {
        await disposeProtectedSnapshot(baseline, ctx)
      }
    }
    const release = controller.trackRawExecution(caller)
    try { return await next() } finally { release() }
  }, { global: true })

  ctx.effect(() => policyTools.guard(guard, { recheckAtDispatch: true, recheckBeforeOutput: true }), 'dsh-avenlo-practice: inherited practice boundary guard')
  ctx.effect(() => policyTools.guard(mandateGuard, { recheckAtDispatch: true, recheckBeforeOutput: true }), 'dsh-avenlo-practice: subagent task mandate guard')
  let globalToolDisposer = ctx.get('agents') === undefined ? registerPracticeBoundaryTool(ctx, controller, lifetime.signal) : undefined
  ctx.effect(() => () => { globalToolDisposer?.(); globalToolDisposer = undefined }, 'dsh-avenlo-practice: fallback boundary tool')

  for (const rootAgent of ctx.get('agents')?.roots() ?? []) restoreSession(rootAgent.session.id)
  ctx.on('session/created', (session: Session) => {
    if (session.header.origin === 'subagent') recordSubagentLineage(ctx, session)
    else restoreSession(session.id)
  })
  ctx.on('session/event', (session, event) => { controller.onSessionEvent(session, event) })
  ctx.on('session/disposed', (session: Session) => {
    if (session.header.origin === 'subagent') mandates.delete(session.id)
    else teardownRootSession(session.id)
  })
  ctx.inject(['agents'], (agentsCtx) => {
    globalToolDisposer?.()
    globalToolDisposer = undefined
    const agentToolDisposers = new Map<Agent, () => void>()
    const installAgentTool = (agent: Agent): void => {
      if (lifetime.signal.aborted || agentToolDisposers.has(agent)) return
      agentToolDisposers.set(agent, registerPracticeBoundaryTool(ctx, controller, lifetime.signal, agent))
    }
    for (const rootAgent of agentsCtx.agents.roots()) restoreSession(rootAgent.session.id)
    for (const existingAgent of agentsCtx.agents.list()) {
      installAgentTool(existingAgent)
      if (existingAgent.session.header.origin === 'subagent') mandates.issueForSubagent(existingAgent)
    }
    agentsCtx.on('agent/created', ({ agent }) => {
      installAgentTool(agent)
      if (agent.session.header.origin === 'subagent') {
        recordSubagentLineage(ctx, agent.session)
        mandates.issueForSubagent(agent)
      } else {
        restoreSession(agent.session.id)
      }
    })
    agentsCtx.on('agent/disposed', ({ agent }) => {
      const dispose = agentToolDisposers.get(agent)
      if (dispose !== undefined) { agentToolDisposers.delete(agent); dispose() }
      if (agent.session.header.origin === 'subagent') mandates.delete(agent.session.id)
      else if (agentsCtx.get('sessions')?.get(agent.session.id) === undefined) teardownRootSession(agent.session.id)
    })
    agentsCtx.effect(() => () => {
      for (const dispose of agentToolDisposers.values()) dispose()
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

export default { name, inject, Config, apply }
