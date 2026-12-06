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
import { dirname, join, relative, sep } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type {} from '@deepseek-ai/dsh-agent'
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
  fitPracticeSnapshot,
  isRawTestWorkdirAllowed,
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
import type { OwningRootLineage, ProtectBoundaryInput } from './tools.ts'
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
  PracticeUiStatus,
  SlotInspectionSummary,
} from './types.ts'

export { PracticeUiRemote } from './remote.ts'

export {
  canonicalRealpathSync,
  compileGlob,
  CONFIRM_CLEAR_LABEL,
  CONFIRM_PROTECT_LABEL,
  CONFIRM_RELAX_LABEL,
  createMandateToolGuard,
  createPracticeToolGuard,
  detectTestWeakening,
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
  PRACTICE_BOUNDARY_TOOL,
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
  ExplicitHandoffDirective,
  FileSlotInspection,
  FileSlotRegion,
  LoadedBoundaryRecord,
  OptionalAttentionGateService,
  OwningRootLineage,
  PathProtectionVerdict,
  PolicyRevisionDomain,
  PolicyRevisionVector,
  PracticeBlockedDetail,
  PracticeBoundaryAction,
  PracticeBoundaryState,
  PracticeErrorCode,
  PracticeLimits,
  PracticeMode,
  PracticePluginStateSnapshot,
  PracticeUiStatus,
  ProtectBoundaryInput,
  ProtectedEditValidation,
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

interface ProtectedFileSnapshotEntry {
  readonly absPath: string
  readonly bytes: Buffer | undefined
  readonly sha256: string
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

interface ProtectedSnapshotResult {
  readonly entries: Map<string, ProtectedFileSnapshotEntry>
  readonly truncated: boolean
}

async function snapshotProtectedFiles(
  workspaceRoot: string,
  protectedGlobs: readonly string[],
  allowGlobs: readonly string[],
  captureBytes = true,
): Promise<ProtectedSnapshotResult> {
  const result = new Map<string, ProtectedFileSnapshotEntry>()
  const stack: string[] = [workspaceRoot]
  let truncated = false
  let totalBufferedBytes = 0
  while (stack.length > 0) {
    const dir = stack.pop()
    if (dir === undefined) break
    const entries = await safeReadDirEntries(dir)
    if (entries === undefined) continue
    entries.sort((a, b) => a.name.localeCompare(b.name))
    for (const entry of entries) {
      const fullPath = join(dir, entry.name)
      const stats = await safeLstat(fullPath)
      if (stats === undefined) continue
      if (stats.isSymbolicLink()) continue
      if (stats.isDirectory()) {
        if (!SKIP_SCAN_DIRS.has(entry.name)) stack.push(fullPath)
        continue
      }
      if (!stats.isFile()) continue
      const relPosix = relative(workspaceRoot, fullPath).split(sep).join('/')
      const verdict = evaluatePathProtection(relPosix, workspaceRoot, protectedGlobs, allowGlobs)
      if (!verdict.protected) continue
      if (result.size >= MAX_PROTECTED_SNAPSHOT_FILES) {
        truncated = true
        return { entries: result, truncated }
      }
      try {
        if (captureBytes && stats.size <= MAX_SNAPSHOT_FILE_BYTES && totalBufferedBytes + stats.size <= MAX_SNAPSHOT_TOTAL_BYTES) {
          const bytes = await readFile(fullPath)
          totalBufferedBytes += bytes.byteLength
          result.set(relPosix, { absPath: fullPath, bytes, sha256: sha256Buffer(bytes) })
        } else {
          const sha256 = await sha256File(fullPath)
          result.set(relPosix, { absPath: fullPath, bytes: undefined, sha256 })
        }
      } catch {
        continue
      }
    }
  }
  return { entries: result, truncated }
}

async function verifyAndRestoreProtectedFiles(
  workspaceRoot: string,
  protectedGlobs: readonly string[],
  allowGlobs: readonly string[],
  before: ProtectedSnapshotResult,
): Promise<string | undefined> {
  const after = await snapshotProtectedFiles(workspaceRoot, protectedGlobs, allowGlobs, false)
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
  if (tampered.length === 0 && !after.truncated) return undefined
  if (tampered.length === 0) {
    return 'practice: 受保护文件数超过快照上限，已拒绝信任本次测试执行状态。'
  }
  if (hasUnbufferedTamper) {
    return `practice: 测试命令执行期间检测到受保护核心文件被篡改（超大文件超出内存快照上限，已跳过自动覆盖：${tampered.join(', ')}）。`
  }
  return `practice: 测试命令执行期间检测到受保护核心文件被篡改并已自动还原（${tampered.join(', ')}）。`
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
  const controller = new PracticeBoundaryController(ctx, states, store)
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
      const jobsService = peekJobsService(ctx)
      const beforeActiveJobs = new Set(listActiveJobIds(jobsService, caller.session.id))
      const release = controller.trackRawExecution(caller)
      let result: Awaited<ReturnType<typeof next>>
      try {
        result = await next()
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
        const rollbackDetail = await verifyAndRestoreProtectedFiles(
          workspaceRoot,
          boundary.protectedGlobs,
          boundary.allowGlobs,
          baseline,
        )
        const jobList = [...jobsToKill].join(', ')
        const suffix = rollbackDetail === undefined ? '' : `；${rollbackDetail}`
        throw new PracticeError(
          'INVALID_BOUNDARY',
          `practice: 测试命令超时晋升或转入后台执行（${promotedInfo?.kind ?? 'background'}${jobList.length > 0 ? `: ${jobList}` : ''}），已终止后台任务并按失败回滚${suffix}。`,
        )
      }
      const tamperError = await verifyAndRestoreProtectedFiles(
        workspaceRoot,
        boundary.protectedGlobs,
        boundary.allowGlobs,
        baseline,
      )
      if (tamperError !== undefined) {
        throw new PracticeError('INVALID_BOUNDARY', tamperError)
      }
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
  ctx.effect(
    () => registerPracticeBoundaryTool(ctx, controller, lifetime.signal),
    'dsh-avenlo-practice: boundary tool',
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
    revisions.deleteSession(session.id)
    void controller.teardownSession(session.id)
  })
  ctx.inject(['agents'], (agentsCtx) => {
    for (const rootAgent of agentsCtx.agents.roots()) {
      restoreSession(rootAgent.session.id)
    }
    for (const existingAgent of agentsCtx.agents.list()) {
      if (existingAgent.session.header.origin === 'subagent') {
        mandates.issueForSubagent(existingAgent)
      }
    }
    agentsCtx.on('agent/created', ({ agent }) => {
      if (agent.session.header.origin === 'subagent') {
        recordSubagentLineage(ctx, agent.session)
        mandates.issueForSubagent(agent)
        return
      }
      restoreSession(agent.session.id)
    })
    agentsCtx.on('agent/disposed', ({ agent }) => {
      if (agent.session.header.origin === 'subagent') {
        mandates.delete(agent.session.id)
        return
      }
      if (agentsCtx.get('sessions')?.get(agent.session.id) !== undefined) return
      revisions.deleteSession(agent.session.id)
      void controller.teardownSession(agent.session.id)
    })
  })

  ctx.effect(() => async () => {
    lifetime.abort(new PracticeError('CONFIRMATION_REQUIRED', 'avenlo-practice disposed'))
    mandates.clear()
    revisions.dispose()
    controller.dispose()
    await states.dispose()
  }, 'dsh-avenlo-practice: lifetime')
}

/** Cordis plugin definition for `@deepseek-ai/dsh-avenlo-practice`. */
export default { name, inject, Config, apply }
