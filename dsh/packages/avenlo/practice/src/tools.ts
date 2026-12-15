/**
 * Session-scoped `avenlo-practice` `pluginState` registry, root-lineage resolver,
 * user-confirmed boundary controller, monotonic tool guard, and `avenlo_practice_boundary`
 * tool definition.
 *
 * @module @deepseek-ai/dsh-avenlo-practice/tools
 */

import { existsSync, lstatSync, readFileSync } from 'node:fs'
import { unlink } from 'node:fs/promises'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { Session, SessionEvent, SessionSeq } from '@deepseek-ai/dsh-session'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { ToolDefinition, ToolGuard } from '@deepseek-ai/dsh-tools'
import type { AskUserQuestionAnswer } from '@deepseek-ai/dsh-user-questions'
import type {} from './mandate.ts'
import {
  detectTestWeakening,
  evaluatePathProtection,
  extractCommandTextFromArgs,
  extractMutatedFilePaths,
  findMatchingGlob,
  isBoundaryRelaxation,
  isPureTestCommand,
  isRawProcessTool,
  isTestFilePath,
  normalizeGlobList,
  withPracticeFsProbeCache,
} from './matcher.ts'
import {
  evaluateOwnerTurnHandoffEvent,
  isVoiceDelegationSource,
  resolveVerifiedVoiceDelegationHandoff,
  type CurrentTurnOwnerHandoff,
} from './handoff.ts'
import { validateProtectedFileEdit } from './slots.ts'
import { PracticeBoundaryStore } from './store.ts'
import {
  isRawTestWorkdirAllowed,
  reconstructCandidateContent,
  resolveWorkspaceFileStatus,
} from './tools-patch.ts'
import {
  assertDirectLiveRootAgent,
  fitPracticeSnapshot,
  isDirectLiveRootAgent,
  isPlainRecord,
  MAX_NOTE_CODEPOINTS,
  PracticeStateRegistry,
  recordSubagentLineage,
  resolveAgentWorkingDirectory,
  resolveAncestorLineage,
  resolveOwningRootAgent,
  resolveOwningRootLineage,
  resolveOwningRootSessionId,
  resolvePracticeWorkspaceRoot,
  truncateCodepoints,
  type OwningRootLineage,
} from './tools-state.ts'
import {
  CONFIRM_CLEAR_LABEL,
  CONFIRM_PROTECT_LABEL,
  CONFIRM_RELAX_LABEL,
  KEEP_BOUNDARY_LABEL,
  PRACTICE_BOUNDARY_TOOL,
  PRACTICE_CORRUPT_NOTE,
  PracticeError,
} from './types.ts'
import type {
  PracticeBlockedDetail,
  PracticeBoundaryAction,
  PracticeBoundaryState,
  PracticeScaffoldingProjection,
} from './types.ts'

export {
  fitPracticeSnapshot,
  PracticeStateRegistry,
  recordSubagentLineage,
  resolveAgentWorkingDirectory,
  resolveOwningRootAgent,
  resolveOwningRootLineage,
  resolveOwningRootSessionId,
  resolvePracticeWorkspaceRoot,
  type OwningRootLineage,
}
export {
  isRawTestWorkdirAllowed,
  reconstructCandidateContent,
}

const CONFIRMATIONS = {
  protect: {
    id: 'avenlo-practice-protect',
    label: CONFIRM_PROTECT_LABEL,
    question: '确认以下具体路径由你亲手完成吗？',
  },
  relax: {
    id: 'avenlo-practice-relax',
    label: CONFIRM_RELAX_LABEL,
    question: '是否同意按以下路径调整本会话的实践分工？',
  },
  clear: {
    id: 'avenlo-practice-clear',
    label: CONFIRM_CLEAR_LABEL,
    question: '是否解除当前会话的核心代码实践保护边界？',
  },
} as const
const DEFAULT_CONFIRM_QUESTIONS: Readonly<Record<'zh' | 'en', string>> = {
  zh: '这是你的练习区，需要我改吗？',
  en: 'This is your practice area — would you like me to modify it?',
}

const GUARD_CONFIRM_QUESTION_CACHE = new Map<'zh' | 'en', { readonly locale: 'zh' | 'en'; readonly text: string }>()

function resolveGuardConfirmQuestion(locale?: 'zh' | 'en'): { readonly locale: 'zh' | 'en'; readonly text: string } {
  const effectiveLocale = locale ?? (process.env.DSH_LOCALE?.toLowerCase().startsWith('en') ? 'en' : 'zh')
  const cached = GUARD_CONFIRM_QUESTION_CACHE.get(effectiveLocale)
  if (cached !== undefined) return cached
  try {
    const raw = readFileSync(new URL(`../locale/${effectiveLocale}.json`, import.meta.url), 'utf8')
    const parsed: unknown = JSON.parse(raw)
    if (isPlainRecord(parsed) && isPlainRecord(parsed.guard) && typeof parsed.guard.confirmQuestion === 'string') {
      const resolved = { locale: effectiveLocale, text: parsed.guard.confirmQuestion } as const
      GUARD_CONFIRM_QUESTION_CACHE.set(effectiveLocale, resolved)
      return resolved
    }
  } catch {
    // Fall back to static default strings if bundled locale JSON cannot be read.
  }
  const fallback = { locale: effectiveLocale, text: DEFAULT_CONFIRM_QUESTIONS[effectiveLocale] } as const
  GUARD_CONFIRM_QUESTION_CACHE.set(effectiveLocale, fallback)
  return fallback
}

/** Input fields accepted by {@link PracticeBoundaryController.protect}. */
export interface ProtectBoundaryInput {
  /** Glob patterns identifying core files reserved for user authoring. */
  readonly protectedGlobs: readonly string[]
  /** Optional glob patterns explicitly permitted for AI edits (e.g. tests). */
  readonly allowGlobs?: readonly string[]
  /** Optional short collaboration note. */
  readonly note?: string
}

const RECENT_HANDOFF_FILE_TOOLS = new Set([
  'read',
  'edit',
  'write',
  'multi_edit',
  'multiedit',
  'str_replace_editor',
])

function normalizeRelTargetPath(raw: string): string {
  return raw.replaceAll('\\', '/').replace(/^(?:\.\/)+|^\/+/u, '')
}

function sameNormalizedRelTarget(a: string, b: string): boolean {
  const left = normalizeRelTargetPath(a)
  const right = normalizeRelTargetPath(b)
  return process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right
}

function matchesHandoffPathHint(targetNorm: string, lowerHint: string): boolean {
  const lowerTarget = normalizeRelTargetPath(targetNorm).toLowerCase()
  const basename = lowerTarget.split('/').pop() ?? lowerTarget
  return lowerTarget === lowerHint || lowerTarget.endsWith(`/${lowerHint}`) || basename === lowerHint
}

function matchesHandoffSymbolHint(absPath: string, targetNorm: string, symbolHints: readonly string[]): boolean {
  const basename = normalizeRelTargetPath(targetNorm).split('/').pop()?.toLowerCase() ?? ''
  const stem = basename.replace(/\.[^.]+$/u, '')
  for (const sym of symbolHints) {
    if (sym.toLowerCase() === basename || sym.toLowerCase() === stem) return true
  }
  try {
    if (!existsSync(absPath)) return false
    const stats = lstatSync(absPath)
    if (stats.isSymbolicLink() || !stats.isFile()) return false
    const content = readFileSync(absPath, 'utf8')
    for (const sym of symbolHints) {
      const escaped = sym.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
      if (new RegExp(`\\b${escaped}\\b`, 'u').test(content)) return true
    }
  } catch {
    return false
  }
  return false
}

function extractRecentToolTargetPaths(toolName: string, argsText: string): string[] {
  let parsed: unknown
  try {
    parsed = JSON.parse(argsText)
  } catch {
    return []
  }
  if (!isPlainRecord(parsed)) return []
  const normalized = toolName.trim().toLowerCase()
  if (!RECENT_HANDOFF_FILE_TOOLS.has(normalized)) return []
  if (normalized === 'read' || normalized === 'str_replace_editor') {
    const direct = parsed.file_path ?? parsed.filePath ?? parsed.path
    return typeof direct === 'string' && direct.trim().length > 0 ? [direct.trim()] : []
  }
  return extractMutatedFilePaths(toolName, parsed)
}

/**
 * Owns per-root-session practice boundaries (default `'free'`), enforces human confirmation
 * via `ctx.userQuestions` before model-initiated `clear` or relaxation, and syncs `pluginState`.
 */
export class PracticeBoundaryController {
  private readonly boundaryListeners = new Map<SessionId, Set<() => void>>()
  private readonly activating = new Map<SessionId, PracticeBoundaryState>()
  private readonly rawExecutions = new Map<SessionId, Set<symbol>>()
  private readonly boundaries = new Map<SessionId, PracticeBoundaryState>()
  private readonly turnLeases = new Map<SessionId, {
    readonly expiresAt: number
    readonly updatedAt?: string
    readonly targetPaths?: readonly string[]
  }>()
  private readonly turnHandoffs = new Map<SessionId, CurrentTurnOwnerHandoff>()
  private readonly pendingVoiceDelegations = new Map<SessionId, { readonly seq: SessionSeq; readonly messageId: string }>()
  private readonly turnHandoffLocks = new Map<SessionId, { readonly seq: number; readonly target: string }>()
  private readonly recentProtectedTargets = new Map<SessionId, string>()
  private readonly scaffoldingBySession = new Map<SessionId, PracticeScaffoldingProjection>()
  private readonly queues = new Map<SessionId, Promise<void>>()
  private readonly disposedSessions = new Set<SessionId>()
  private readonly sessionEpochs = new Map<SessionId, number>()
  private readonly disposedAgents = new WeakSet<Agent>()
  private readonly lifetime = new AbortController()

  /**
   * Listen for committed or recovered changes to one root Session boundary.
   * @param sessionId - Root Session selected by the authorized consumer.
   * @param listener - A wakeup callback. Read the current value separately.
   * @returns Idempotent removal of the registered listener.
   */
  subscribeBoundary(sessionId: SessionId, listener: () => void): () => void {
    const listeners = this.boundaryListeners.get(sessionId) ?? new Set<() => void>()
    listeners.add(listener)
    this.boundaryListeners.set(sessionId, listeners)
    return () => {
      listeners.delete(listener)
      if (listeners.size === 0 && this.boundaryListeners.get(sessionId) === listeners) this.boundaryListeners.delete(sessionId)
    }
  }

  private notifyBoundary(sessionId: SessionId): void {
    for (const listener of this.boundaryListeners.get(sessionId) ?? []) {
      try { listener() } catch (error: unknown) {
        this.ctx.logger.warn('Practice boundary listener failed (%s)', error instanceof Error ? error.name : typeof error)
      }
    }
  }

  private emitBoundaryChanged(sessionId: SessionId): void {
    this.ctx.emit('avenlo/practice-boundary-changed', { sessionId: String(sessionId) })
  }

  /**
   * Read effective admission policy while a new protection boundary is being installed.
   * @param sessionId - Governing root Session.
   * @returns Staged conservative protection or the committed state.
   */
  guardBoundary(sessionId: SessionId): PracticeBoundaryState {
    return this.activating.get(sessionId) ?? this.boundaryForSession(sessionId)
  }

  /**
   * Restrict a raw executor for a live root or any nested child (`depth >= 1`) governed by the same root.
   * @param session - Session presented by sandbox-policy.
   * @returns Whether a raw program must run fully read-only.
   */
  requiresReadOnlyProcess(session: Session): boolean {
    const caller = this.ctx.get('agents')?.get(session.id)
    const lineage = resolveAncestorLineage(this.ctx, session, caller)
    if (!lineage.verified) return true
    return this.guardBoundary(lineage.rootSessionId).mode === 'protected-core'
  }

  /**
   * Read active non-expired turn-scoped collaborative lease metadata for `sessionId`.
   * @param sessionId - Root Session identifier.
   * @returns Active lease state, or `undefined` when absent or expired.
   */
  activeTurnLease(sessionId: SessionId): { active: boolean; expiresAt: number } | undefined {
    const entry = this.turnLeases.get(sessionId)
    if (entry === undefined) return undefined
    if (entry.expiresAt <= Date.now()) {
      this.turnLeases.delete(sessionId)
      return undefined
    }
    return { active: true, expiresAt: entry.expiresAt }
  }

  /**
   * Compute how many protected globs would be truncated from `pluginState` for `sessionId`.
   * @param sessionId - Root Session identifier.
   * @returns Count of omitted `protectedGlobs` (`0` when free or fits within budget).
   */
  truncatedProtectedCountForSession(sessionId: SessionId): number {
    const state = this.boundaryForSession(sessionId)
    if (state.mode !== 'protected-core') return 0
    const lease = this.activeTurnLease(sessionId)
    try {
      const fitted = fitPracticeSnapshot(sessionId, state, this.states.configuredMaxBytes, lease)
      return Math.max(0, state.protectedGlobs.length - fitted.protectedGlobs.length)
    } catch {
      return 0
    }
  }

  /**
   * Install a time-bounded turn-scoped collaborative lease on an active `'protected-core'` Session.
   * @param caller - Live root Agent.
   * @param ttlMs - Lease lifetime in milliseconds (clamped between 5s and 60m).
   * @param targetPaths - Optional workspace-relative paths/globs scoping this explicit lease.
   * @returns Active lease metadata, or `undefined` when the Session is in `'free'` mode.
   */
  async grantTurnLease(
    caller: Agent | undefined,
    ttlMs = 15 * 60_000,
    targetPaths?: readonly string[],
  ): Promise<{ active: boolean; expiresAt: number } | undefined> {
    const root = assertDirectLiveRootAgent(this.ctx, caller)
    const sessionId = root.session.id
    const current = this.boundaryForSession(sessionId)
    if (current.mode !== 'protected-core') return undefined
    const boundedTtl = Math.min(60 * 60_000, Math.max(5_000, Math.trunc(ttlMs)))
    const normalizedTargets = targetPaths !== undefined && targetPaths.length > 0
      ? normalizeGlobList(targetPaths, { requiredNonEmpty: true })
      : undefined
    const lease = { active: true, expiresAt: Date.now() + boundedTtl }
    this.turnLeases.set(sessionId, {
      expiresAt: lease.expiresAt,
      ...(current.updatedAt === undefined ? {} : { updatedAt: current.updatedAt }),
      ...(normalizedTargets === undefined ? {} : { targetPaths: normalizedTargets }),
    })
    await this.states.syncProtected(current, lease, this.scaffoldingBySession.get(sessionId))
    this.notifyBoundary(sessionId)
    return lease
  }

  /**
   * Immediately revoke any active turn-scoped collaborative lease or pending turn handoff
   * on a live root Session while preserving its `'protected-core'` boundary.
   * @param caller - Live root Agent.
   * @param signal - Optional cancellation signal from the caller.
   * @returns Current boundary state after lease revocation.
   */
  async revokeTurnLease(
    caller: Agent | undefined,
    signal?: AbortSignal,
  ): Promise<PracticeBoundaryState> {
    const root = assertDirectLiveRootAgent(this.ctx, caller)
    const sessionId = root.session.id
    if (this.disposedAgents.has(root) || this.disposedSessions.has(sessionId)) {
      throw new PracticeError('CALLER_NOT_LIVE', 'practice: 调用方所属会话已卸载')
    }
    const startEpoch = this.sessionEpochs.get(sessionId) ?? 0
    const hadSession = this.ctx.get('sessions')?.get(sessionId) !== undefined
    const combined = signal === undefined ? this.lifetime.signal : AbortSignal.any([this.lifetime.signal, signal])
    combined.throwIfAborted()

    return this.runSerially(sessionId, async () => {
      combined.throwIfAborted()
      if (this.isRootSessionGone(root, startEpoch, hadSession)) {
        this.boundaries.delete(sessionId)
        throw new PracticeError('CALLER_NOT_LIVE', 'practice: 调用方不是当前存活的会话 Agent')
      }
      assertDirectLiveRootAgent(this.ctx, root)
      this.turnLeases.delete(sessionId)
      this.turnHandoffs.delete(sessionId)
      this.pendingVoiceDelegations.delete(sessionId)
      this.turnHandoffLocks.delete(sessionId)
      const current = this.boundaryForSession(sessionId)
      if (current.mode === 'protected-core') {
        await this.states.syncProtected(current, undefined, this.scaffoldingBySession.get(sessionId))
      }
      this.notifyBoundary(sessionId)
      return current
    })
  }

  /**
   * Incrementally maintain active owner turn-handoff state and recent protected file target
   * from live committed Session events (avoiding deprecated synchronous full-log reads).
   * @param session - Session emitting `event`.
   * @param event - Newly committed Session event.
   */
  onSessionEvent(session: Session, event: SessionEvent): void {
    if (this.lifetime.signal.aborted || session.header.origin === 'subagent') return
    if (this.disposedSessions.has(session.id)) return

    const handoffUpdate = evaluateOwnerTurnHandoffEvent(session, event, this.ctx)
    if (handoffUpdate.handled) {
      this.turnHandoffLocks.delete(session.id)
      this.pendingVoiceDelegations.delete(session.id)
      if (handoffUpdate.handoff === undefined) {
        this.turnHandoffs.delete(session.id)
      } else {
        this.turnHandoffs.set(session.id, handoffUpdate.handoff)
      }
      return
    }
    if (event.type === 'user/message' && session.isOwnSeq(event.seq) && isVoiceDelegationSource(event.data.source)) {
      this.turnHandoffs.delete(session.id)
      this.turnHandoffLocks.delete(session.id)
      this.pendingVoiceDelegations.set(session.id, { seq: event.seq, messageId: String(event.data.id) })
      return
    }

    if (event.type !== 'tool/call') return
    const boundary = this.guardBoundary(session.id)
    if (boundary.mode !== 'protected-core') return
    const workspaceRoot = resolvePracticeWorkspaceRoot(this.ctx, session.id)
    if (workspaceRoot === undefined) return
    const candidates = extractRecentToolTargetPaths(event.data.name, event.data.arguments)
    for (const rawCandidate of candidates) {
      const verdict = evaluatePathProtection(
        rawCandidate,
        workspaceRoot,
        boundary.protectedGlobs,
        boundary.allowGlobs,
      )
      const label = verdict.matchedPath ?? rawCandidate
      if (verdict.protected && !isTestFilePath(label)) {
        this.recentProtectedTargets.set(session.id, normalizeRelTargetPath(label))
        return
      }
    }
  }

  /**
   * Determine whether a protected non-test target path is covered either by an active
   * explicit turn lease or by a verified owner natural-language handoff imperative in the
   * current Session turn (scoped by path/symbol hints or locked to one deictic file target).
   * @param rootSessionId - Governing root Session identity.
   * @param targetLabel - Workspace-relative normalized label for the candidate file.
   * @param resolvedAbsPath - Containment-verified absolute file path inside the workspace.
   * @returns True only when a non-expired turn lease or verified turn handoff permits this target.
   */
  isProtectedTargetAllowedByTurnLease(
    rootSessionId: SessionId,
    targetLabel: string,
    resolvedAbsPath: string,
  ): boolean {
    const targetNorm = normalizeRelTargetPath(targetLabel)
    const boundary = this.guardBoundary(rootSessionId)
    if (boundary.mode !== 'protected-core') return false

    const explicit = this.turnLeases.get(rootSessionId)
    if (explicit !== undefined) {
      if (explicit.expiresAt <= Date.now()) {
        this.turnLeases.delete(rootSessionId)
      } else if (explicit.updatedAt === undefined || explicit.updatedAt === boundary.updatedAt) {
        if (explicit.targetPaths === undefined || explicit.targetPaths.length === 0) return true
        if (findMatchingGlob(targetNorm, explicit.targetPaths) !== undefined) return true
      }
    }

    let handoff = this.turnHandoffs.get(rootSessionId)
    if (handoff === undefined) {
      const pendingVoice = this.pendingVoiceDelegations.get(rootSessionId)
      if (pendingVoice !== undefined) {
        const resolved = resolveVerifiedVoiceDelegationHandoff(
          String(rootSessionId),
          pendingVoice.seq,
          pendingVoice.messageId,
          this.ctx,
        )
        if (resolved !== undefined) {
          this.pendingVoiceDelegations.delete(rootSessionId)
          this.turnHandoffs.set(rootSessionId, resolved)
          handoff = resolved
        }
      }
    }
    if (handoff === undefined) {
      this.turnHandoffLocks.delete(rootSessionId)
      return false
    }

    if (handoff.pathHints.length > 0) {
      return handoff.pathHints.some(hint => matchesHandoffPathHint(targetNorm, hint))
    }

    if (handoff.symbolHints.length > 0) {
      return matchesHandoffSymbolHint(resolvedAbsPath, targetNorm, handoff.symbolHints)
    }

    const existing = this.turnHandoffLocks.get(rootSessionId)
    if (existing !== undefined && existing.seq === handoff.seq) {
      return sameNormalizedRelTarget(existing.target, targetNorm)
    }

    const lockedTarget = this.recentProtectedTargets.get(rootSessionId) ?? targetNorm
    this.turnHandoffLocks.set(rootSessionId, { seq: handoff.seq, target: lockedTarget })
    return sameNormalizedRelTarget(lockedTarget, targetNorm)
  }

  /**
   * Track a raw tool use whose provider cannot independently certify read-only execution.
   * @param caller - Exact Agent invoking the tool.
   * @returns Release callback for the complete foreground invocation.
   */
  trackRawExecution(caller: Agent): () => void {
    const id = resolveOwningRootSessionId(this.ctx, caller)
    const active = this.rawExecutions.get(id) ?? new Set<symbol>()
    const token = Symbol('practice raw execution')
    active.add(token)
    this.rawExecutions.set(id, active)
    return () => {
      active.delete(token)
      if (active.size === 0 && this.rawExecutions.get(id) === active) this.rawExecutions.delete(id)
    }
  }

  private assertRawWorkSettled(root: Agent): void {
    const sessionId = root.session.id
    if (this.rawExecutions.has(sessionId)) {
      throw new PracticeError('INVALID_BOUNDARY', 'practice: 请先结束主会话或子任务中的原始程序，再开启核心文件保护。')
    }
    const sessions = [root, ...(this.ctx.get('agents')?.list() ?? [])
      .filter(agent => agent !== root && resolveOwningRootSessionId(this.ctx, agent) === sessionId)]
    const terminal = this.ctx.get('terminals') as { hasOwnerActivity(owner: Agent): boolean } | undefined
    const jobs = this.ctx.get('jobs') as {
      list(caller: SessionId): readonly { owner?: SessionId; status: string; kind: string }[]
    } | undefined
    const policy = this.ctx.get('sandboxPolicy')
    const unfinished = sessions.some(agent => (
      (typeof policy?.hasUnrestrictedProcess === 'function' && policy.hasUnrestrictedProcess(agent.session.id))
      || terminal?.hasOwnerActivity(agent) === true
      || jobs?.list(agent.session.id).some(job => job.owner === agent.session.id
        && (job.status === 'running' || job.status === 'stopping')
        && ['bash', 'pwsh', 'pty', 'terminal', 'workflow'].includes(job.kind)) === true
    ))
    if (unfinished) throw new PracticeError('INVALID_BOUNDARY', 'practice: 请先结束未受只读保护的原始程序、后台任务或交互终端。')
  }

  /**
   * Construct a practice boundary controller.
   * @param ctx - Host plugin context.
   * @param states - Session-scoped `pluginState` registry.
   * @param store - Persistent per-session boundary store (defaults to `$DSH_HOME/avenlo/practice`).
   */
  constructor(
    private readonly ctx: Context,
    private readonly states: PracticeStateRegistry,
    private readonly store: PracticeBoundaryStore = new PracticeBoundaryStore(),
    private readonly onBoundaryCleared?: (sessionId: SessionId) => void,
  ) {}

  /**
   * Read the current boundary state for `rootSessionId` (`mode: 'free'` when unset).
   * Restores synchronously from `$DSH_HOME/avenlo/practice/<sessionId>.json` on cache miss
   * and fails closed if the persisted file is corrupt.
   * @param rootSessionId - Root Session identifier.
   * @returns Immutable boundary state snapshot.
   */
  boundaryForSession(rootSessionId: SessionId): PracticeBoundaryState {
    const cached = this.boundaries.get(rootSessionId)
    if (cached !== undefined) return cached
    const loaded = this.store.loadSync(rootSessionId)
    if (this.lifetime.signal.aborted || this.disposedSessions.has(rootSessionId)) {
      return loaded.state
    }
    this.boundaries.set(rootSessionId, loaded.state)
    if (loaded.state.mode === 'protected-core'
      && (this.ctx.get('agents')?.get(rootSessionId) !== undefined
        || this.ctx.get('sessions')?.get(rootSessionId) !== undefined)) {
      const lease = this.activeTurnLease(rootSessionId)
      const scaffolding = this.scaffoldingBySession.get(rootSessionId)
      void this.states.syncProtected(loaded.state, lease, scaffolding).catch((error: unknown) => {
        if (!this.lifetime.signal.aborted) {
          const kind = error instanceof Error ? error.name : typeof error
          this.ctx.logger.warn('Practice boundary projection failed for %s (%s)', rootSessionId, kind)
        }
      })
    }
    return loaded.state
  }

  /**
   * Restore persisted boundary state for `sessionId` and project active protection to `pluginState`.
   * @param sessionId - Root Session identifier.
   * @returns Restored boundary state snapshot.
   */
  async restoreSession(sessionId: SessionId): Promise<PracticeBoundaryState> {
    if (this.lifetime.signal.aborted) return this.boundaryForSession(sessionId)
    const startEpoch = this.sessionEpochs.get(sessionId) ?? 0
    const invalidated = () => this.lifetime.signal.aborted || (this.sessionEpochs.get(sessionId) ?? 0) !== startEpoch
    return this.runSerially(sessionId, async () => {
      if (invalidated()) {
        return this.boundaryForSession(sessionId)
      }
      this.disposedSessions.delete(sessionId)
      const cached = this.boundaries.get(sessionId)
      const state = cached ?? this.store.loadSync(sessionId).state
      if (state.mode === 'protected-core') {
        await this.states.syncProtected(state, this.activeTurnLease(sessionId), this.scaffoldingBySession.get(sessionId))
        if (invalidated() || this.disposedSessions.has(sessionId)) {
          this.boundaries.delete(sessionId)
          await this.states.detach(sessionId)
          return state
        }
      }
      this.boundaries.set(sessionId, state)
      this.notifyBoundary(sessionId)
      return state
    })
  }

  /**
   * Read the effective boundary governing `caller` (root Agent or any owned descendant).
   * @param caller - Live root or delegated child Agent.
   * @returns Effective boundary state inherited from the owning root Session.
   */
  status(caller: Agent | undefined): PracticeBoundaryState {
    const agents = this.ctx.get('agents')
    if (caller === undefined || (agents !== undefined && agents.get(caller.id) !== caller)) {
      throw new PracticeError('CALLER_NOT_LIVE', 'practice: 调用方不是当前存活的会话 Agent')
    }
    const rootSessionId = resolveOwningRootSessionId(this.ctx, caller)
    return this.boundaryForSession(rootSessionId)
  }

  /**
   * Activate or update `'protected-core'` on a live root Session.
   * Ask the owner to confirm model-proposed restrictions or any relaxation.
   * @param caller - Live root Agent.
   * @param input - Requested `protectedGlobs`, optional `allowGlobs`, and optional `note`.
   * @param signal - Cancellation signal from the calling tool execution.
   * @param source - Validated explicit owner UI action or a model proposal.
   * @returns Updated `'protected-core'` boundary state.
   */
  async protect(
    caller: Agent | undefined,
    input: ProtectBoundaryInput,
    signal: AbortSignal,
    source: 'tool' | 'owner-ui' = 'tool',
  ): Promise<PracticeBoundaryState> {
    const root = assertDirectLiveRootAgent(this.ctx, caller)
    const sessionId = root.session.id
    if (this.disposedAgents.has(root) || this.disposedSessions.has(sessionId)) {
      throw new PracticeError('CALLER_NOT_LIVE', 'practice: 调用方所属会话已卸载')
    }
    const startEpoch = this.sessionEpochs.get(sessionId) ?? 0
    const hadSession = this.ctx.get('sessions')?.get(sessionId) !== undefined
    const protectedGlobs = normalizeGlobList(input.protectedGlobs, { requiredNonEmpty: true })
    const allowGlobs = normalizeGlobList(input.allowGlobs)
    const note = input.note === undefined || input.note.trim() === ''
      ? undefined
      : truncateCodepoints(input.note.trim(), MAX_NOTE_CODEPOINTS)
    const combined = AbortSignal.any([this.lifetime.signal, signal])
    combined.throwIfAborted()

    return this.runSerially(sessionId, async () => {
      combined.throwIfAborted()
      if (this.isRootSessionGone(root, startEpoch, hadSession)) {
        this.boundaries.delete(sessionId)
        throw new PracticeError('CALLER_NOT_LIVE', 'practice: 调用方不是当前存活的会话 Agent')
      }
      assertDirectLiveRootAgent(this.ctx, root)
      const current = this.boundaryForSession(sessionId)
      const addsProtection = current.mode === 'free'
        || protectedGlobs.some(path => !current.protectedGlobs.includes(path))
        || current.allowGlobs.some(path => !allowGlobs.includes(path))
      const confirmation = isBoundaryRelaxation(current, protectedGlobs, allowGlobs)
        ? 'relax'
        : source === 'tool' && addsProtection ? 'protect' : undefined
      if (confirmation !== undefined) {
        await this.confirmWithUser(root, confirmation, {
          current,
          nextProtectedGlobs: protectedGlobs,
          nextAllowGlobs: allowGlobs,
        }, combined)
        combined.throwIfAborted()
        if (this.isRootSessionGone(root, startEpoch, hadSession)) {
          this.boundaries.delete(sessionId)
          throw new PracticeError('CALLER_NOT_LIVE', 'practice: 调用方不是当前存活的会话 Agent')
        }
        assertDirectLiveRootAgent(this.ctx, root)
      }
      const next: PracticeBoundaryState = {
        sessionId,
        mode: 'protected-core',
        protectedGlobs,
        allowGlobs,
        updatedAt: new Date().toISOString(),
        ...(note === undefined ? {} : { note }),
      }
      if (current.mode === 'free') this.activating.set(sessionId, next)
      try {
        if (current.mode === 'free') this.assertRawWorkSettled(root)
        await this.store.write(next)
        if (this.isRootSessionGone(root, startEpoch, hadSession)) {
          await this.purgeDisposedSessionArtifact(sessionId)
          throw new PracticeError('CALLER_NOT_LIVE', 'practice: 会话在持久化期间已卸载，已清理磁盘残留')
        }
        if (this.lifetime.signal.aborted) {
          this.boundaries.delete(sessionId)
          this.lifetime.signal.throwIfAborted()
        }
        await this.states.syncProtected(next, this.activeTurnLease(sessionId), this.scaffoldingBySession.get(sessionId))
        if (this.isRootSessionGone(root, startEpoch, hadSession)) {
          await this.purgeDisposedSessionArtifact(sessionId)
          await this.states.detach(sessionId)
          throw new PracticeError('CALLER_NOT_LIVE', 'practice: 会话在状态同步期间已卸载，已清理磁盘残留')
        }
        if (this.lifetime.signal.aborted) {
          this.boundaries.delete(sessionId)
          await this.states.detach(sessionId)
          this.lifetime.signal.throwIfAborted()
        }
        this.boundaries.set(sessionId, next)
        this.notifyBoundary(sessionId)
        this.emitBoundaryChanged(sessionId)
        combined.throwIfAborted()
        return next
      } finally {
        if (this.activating.get(sessionId) === next) this.activating.delete(sessionId)
      }
    })
  }

  /**
   * Clear an active `'protected-core'` boundary back to `'free'` after one-click user confirmation.
   * When the session is already `'free'`, returns idempotently without prompting.
   * @param caller - Live root Agent.
   * @param signal - Cancellation signal from the calling tool execution.
   * @param expectedUpdatedAt - Optional version seen by the owner before asking for confirmation.
   * @returns Cleared `'free'` boundary state.
   */
  async clear(caller: Agent | undefined, signal: AbortSignal, expectedUpdatedAt?: string): Promise<PracticeBoundaryState> {
    return this.performClear(caller, signal, true, expectedUpdatedAt)
  }

  /**
   * Release an active `'protected-core'` boundary directly from an authenticated owner UI action
   * without triggering a redundant model confirmation prompt.
   * @param caller - Live root Agent.
   * @param signal - Cancellation signal from the owner RPC call.
   * @param expectedUpdatedAt - Version currently shown in the owner UI before clicking release.
   * @returns Cleared `'free'` boundary state.
   */
  async clearDirect(caller: Agent | undefined, signal: AbortSignal, expectedUpdatedAt?: string): Promise<PracticeBoundaryState> {
    return this.performClear(caller, signal, false, expectedUpdatedAt)
  }

  /**
   * Grant one normalized `allowGlob` exception inside an active `'protected-core'` boundary
   * from an authenticated owner UI action while preserving all `protectedGlobs`.
   * @param caller - Live root Agent.
   * @param allowGlob - Normalized workspace-relative path or glob to allow for AI edits.
   * @param signal - Cancellation signal from the owner RPC call.
   * @param expectedUpdatedAt - Optional version CAS guard shown in the owner UI.
   * @returns Committed boundary state including the new `allowGlob`.
   */
  async grantAllowPath(
    caller: Agent | undefined,
    allowGlob: string,
    signal: AbortSignal,
    expectedUpdatedAt?: string,
  ): Promise<PracticeBoundaryState> {
    const normalized = normalizeGlobList([allowGlob], { requiredNonEmpty: true })
    if (normalized.length === 0) {
      throw new PracticeError('INVALID_BOUNDARY', 'practice: allowGlobs 需要至少一条有效相对路径规则')
    }
    const root = assertDirectLiveRootAgent(this.ctx, caller)
    const sessionId = root.session.id
    if (this.disposedAgents.has(root) || this.disposedSessions.has(sessionId)) {
      throw new PracticeError('CALLER_NOT_LIVE', 'practice: 调用方所属会话已卸载')
    }
    const startEpoch = this.sessionEpochs.get(sessionId) ?? 0
    const hadSession = this.ctx.get('sessions')?.get(sessionId) !== undefined
    const combined = AbortSignal.any([this.lifetime.signal, signal])
    combined.throwIfAborted()

    return this.runSerially(sessionId, async () => {
      combined.throwIfAborted()
      if (this.isRootSessionGone(root, startEpoch, hadSession)) {
        this.boundaries.delete(sessionId)
        throw new PracticeError('CALLER_NOT_LIVE', 'practice: 调用方不是当前存活的会话 Agent')
      }
      assertDirectLiveRootAgent(this.ctx, root)
      const current = this.boundaryForSession(sessionId)
      if (current.mode !== 'protected-core') return current
      if (expectedUpdatedAt !== undefined && current.updatedAt !== expectedUpdatedAt) {
        throw new PracticeError('CONFIRMATION_REQUIRED', 'Practice boundary changed. Review the current paths before confirming.')
      }

      const nextAllow = normalizeGlobList([...current.allowGlobs, ...normalized], { requiredNonEmpty: true })
      const next: PracticeBoundaryState = {
        sessionId,
        mode: 'protected-core',
        protectedGlobs: current.protectedGlobs,
        allowGlobs: nextAllow,
        updatedAt: new Date().toISOString(),
        ...(current.note === undefined ? {} : { note: current.note }),
      }
      await this.store.write(next)
      if (this.isRootSessionGone(root, startEpoch, hadSession)) {
        await this.purgeDisposedSessionArtifact(sessionId)
        throw new PracticeError('CALLER_NOT_LIVE', 'practice: 会话在放行路径持久化期间已卸载，已清理磁盘残留')
      }
      await this.states.syncProtected(next, this.activeTurnLease(sessionId), this.scaffoldingBySession.get(sessionId))
      if (this.isRootSessionGone(root, startEpoch, hadSession)) {
        await this.purgeDisposedSessionArtifact(sessionId)
        await this.states.detach(sessionId)
        throw new PracticeError('CALLER_NOT_LIVE', 'practice: 会话在状态同步期间已卸载，已清理磁盘残留')
      }
      this.boundaries.set(sessionId, next)
      this.notifyBoundary(sessionId)
      this.emitBoundaryChanged(sessionId)
      combined.throwIfAborted()
      return next
    })
  }

  private async performClear(
    caller: Agent | undefined,
    signal: AbortSignal,
    requireConfirmation: boolean,
    expectedUpdatedAt?: string,
  ): Promise<PracticeBoundaryState> {
    const root = assertDirectLiveRootAgent(this.ctx, caller)
    const sessionId = root.session.id
    if (this.disposedAgents.has(root) || this.disposedSessions.has(sessionId)) {
      throw new PracticeError('CALLER_NOT_LIVE', 'practice: 调用方所属会话已卸载')
    }
    const startEpoch = this.sessionEpochs.get(sessionId) ?? 0
    const hadSession = this.ctx.get('sessions')?.get(sessionId) !== undefined
    const combined = AbortSignal.any([this.lifetime.signal, signal])
    combined.throwIfAborted()

    return this.runSerially(sessionId, async () => {
      combined.throwIfAborted()
      if (this.isRootSessionGone(root, startEpoch, hadSession)) {
        this.boundaries.delete(sessionId)
        throw new PracticeError('CALLER_NOT_LIVE', 'practice: 调用方不是当前存活的会话 Agent')
      }
      assertDirectLiveRootAgent(this.ctx, root)
      const current = this.boundaryForSession(sessionId)
      if (current.mode === 'free') return current
      if (expectedUpdatedAt !== undefined && current.updatedAt !== expectedUpdatedAt) {
        throw new PracticeError('CONFIRMATION_REQUIRED', 'Practice boundary changed. Review the current paths before confirming.')
      }

      if (requireConfirmation) {
        await this.confirmWithUser(root, 'clear', { current }, combined)
        combined.throwIfAborted()
        if (this.isRootSessionGone(root, startEpoch, hadSession)) {
          this.boundaries.delete(sessionId)
          throw new PracticeError('CALLER_NOT_LIVE', 'practice: 调用方不是当前存活的会话 Agent')
        }
        assertDirectLiveRootAgent(this.ctx, root)
      }

      const freeState: PracticeBoundaryState = {
        sessionId,
        mode: 'free',
        protectedGlobs: [],
        allowGlobs: [],
      }
      await this.store.write(freeState)
      if (this.isRootSessionGone(root, startEpoch, hadSession)) {
        await this.purgeDisposedSessionArtifact(sessionId)
        throw new PracticeError('CALLER_NOT_LIVE', 'practice: 会话在解除保护持久化期间已卸载，已清理磁盘残留')
      }
      if (this.lifetime.signal.aborted) {
        this.boundaries.delete(sessionId)
        this.scaffoldingBySession.delete(sessionId)
        this.states.clear(sessionId)
        this.lifetime.signal.throwIfAborted()
      }
      this.turnLeases.delete(sessionId)
      this.turnHandoffs.delete(sessionId)
      this.pendingVoiceDelegations.delete(sessionId)
      this.turnHandoffLocks.delete(sessionId)
      this.recentProtectedTargets.delete(sessionId)
      this.boundaries.set(sessionId, freeState)
      this.scaffoldingBySession.delete(sessionId)
      this.onBoundaryCleared?.(sessionId)
      this.states.clear(sessionId)
      this.notifyBoundary(sessionId)
      this.emitBoundaryChanged(sessionId)
      combined.throwIfAborted()
      return freeState
    })
  }

  /**
   * Clear boundary state and detach `pluginState` serially when a root Session disposes.
   * @param sessionId - Root Session identity.
   * @returns Completion once queued writes settle and the session `pluginState` fiber is detached.
   */
  async teardownSession(sessionId: SessionId): Promise<void> {
    const currentAgent = this.ctx.get('agents')?.get(sessionId)
    if (currentAgent !== undefined) {
      this.disposedAgents.add(currentAgent)
    }
    const nextEpoch = (this.sessionEpochs.get(sessionId) ?? 0) + 1
    this.sessionEpochs.set(sessionId, nextEpoch)
    this.disposedSessions.add(sessionId)
    this.turnLeases.delete(sessionId)
    this.turnHandoffs.delete(sessionId)
    this.pendingVoiceDelegations.delete(sessionId)
    this.turnHandoffLocks.delete(sessionId)
    this.recentProtectedTargets.delete(sessionId)
    this.scaffoldingBySession.delete(sessionId)
    this.boundaries.delete(sessionId)
    this.notifyBoundary(sessionId)
    await this.runSerially(sessionId, async () => {
      if ((this.sessionEpochs.get(sessionId) ?? 0) === nextEpoch && this.disposedSessions.has(sessionId)) {
        this.boundaries.delete(sessionId)
        await this.states.detach(sessionId)
      }
    })
  }

  /**
   * Abort pending confirmation prompts and clear all in-memory boundaries on plugin unload.
   */
  dispose(): void {
    this.lifetime.abort(new PracticeError('CONFIRMATION_REQUIRED', 'avenlo-practice unloaded'))
    this.boundaries.clear()
    this.turnLeases.clear()
    this.turnHandoffs.clear()
    this.pendingVoiceDelegations.clear()
    this.turnHandoffLocks.clear()
    this.recentProtectedTargets.clear()
    this.scaffoldingBySession.clear()
    this.boundaryListeners.clear()
    this.queues.clear()
    this.disposedSessions.clear()
    this.sessionEpochs.clear()
  }

  /**
   * Update the live 4-tier diagnostic scaffolding projection for an active `'protected-core'` root
   * Session inside the per-session serialized queue and refresh its bounded `avenlo-practice`
   * `pluginState` snapshot.
   * @param sessionId - Root Session identity.
   * @param scaffolding - Compact scaffolding step projection, or `undefined` to clear.
   */
  updateSessionScaffolding(
    sessionId: SessionId,
    scaffolding: PracticeScaffoldingProjection | undefined,
  ): void {
    if (this.lifetime.signal.aborted || this.disposedSessions.has(sessionId)) return
    const startEpoch = this.sessionEpochs.get(sessionId) ?? 0
    void this.runSerially(sessionId, async () => {
      if (
        this.lifetime.signal.aborted
        || this.disposedSessions.has(sessionId)
        || (this.sessionEpochs.get(sessionId) ?? 0) !== startEpoch
      ) {
        return
      }
      const current = this.boundaries.get(sessionId)
      if (current === undefined || current.mode !== 'protected-core') {
        this.scaffoldingBySession.delete(sessionId)
        return
      }
      if (scaffolding === undefined) {
        this.scaffoldingBySession.delete(sessionId)
      } else {
        this.scaffoldingBySession.set(sessionId, scaffolding)
      }
      await this.states.syncProtected(current, this.activeTurnLease(sessionId), scaffolding)
      if (
        this.isAbortedOrDisposed(sessionId)
        || (this.sessionEpochs.get(sessionId) ?? 0) !== startEpoch
        || this.boundaries.get(sessionId)?.mode !== 'protected-core'
      ) {
        this.scaffoldingBySession.delete(sessionId)
        this.states.clear(sessionId)
      }
    }).catch((error: unknown) => {
      if (!this.lifetime.signal.aborted) {
        const kind = error instanceof Error ? error.name : typeof error
        this.ctx.logger.warn('Practice scaffolding projection failed for %s (%s)', sessionId, kind)
      }
    })
  }

  private isAbortedOrDisposed(sessionId: SessionId): boolean {
    return this.lifetime.signal.aborted || this.disposedSessions.has(sessionId)
  }

  private isRootSessionGone(root: Agent, startEpoch: number, hadSession: boolean): boolean {
    const sessionId = root.session.id
    if (this.disposedAgents.has(root) || this.disposedSessions.has(sessionId)) return true
    if ((this.sessionEpochs.get(sessionId) ?? 0) !== startEpoch) return true
    if (!isDirectLiveRootAgent(this.ctx, root)) return true
    if (hadSession && this.ctx.get('sessions')?.get(sessionId) === undefined) return true
    return false
  }

  private async purgeDisposedSessionArtifact(sessionId: SessionId): Promise<void> {
    this.boundaries.delete(sessionId)
    this.scaffoldingBySession.delete(sessionId)
    this.states.clear(sessionId)
    try {
      await unlink(this.store.filePathFor(sessionId))
    } catch (error: unknown) {
      if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT') {
        return
      }
    }
  }

  private async confirmWithUser(
    root: Agent,
    kind: keyof typeof CONFIRMATIONS,
    detailInput: {
      readonly current: PracticeBoundaryState
      readonly nextProtectedGlobs?: readonly string[]
      readonly nextAllowGlobs?: readonly string[]
    },
    signal: AbortSignal,
  ): Promise<void> {
    const questions = this.ctx.get('userQuestions')
    if (questions === undefined) {
      throw new PracticeError(
        'CONFIRMATION_REQUIRED',
        'practice: 当前运行环境没有用户确认通道，已保留现有实践分工',
      )
    }

    const { id: questionId, label: approveLabel, question } = CONFIRMATIONS[kind]
    const currentDesc = detailInput.current.mode === 'free'
      ? '当前会话可自由协作。'
      : `当前由你亲手完成 ${detailInput.current.protectedGlobs.join(', ')}。`
        + (detailInput.current.allowGlobs.length > 0 ? `当前允许 AI 编辑 ${detailInput.current.allowGlobs.join(', ')}。` : '')
    const detail = kind === 'clear'
      ? `${currentDesc}\n确认后本会话恢复自由协作。`
      : `${currentDesc}\n确认后由你亲手完成 ${(detailInput.nextProtectedGlobs ?? []).join(', ')}。`
        + ((detailInput.nextAllowGlobs ?? []).length > 0
          ? `AI 仍可编辑以下放行路径。\n${(detailInput.nextAllowGlobs ?? []).join('\n')}`
          : '') + '\n保护范围之外按原权限协作。'

    let answerBatch: AskUserQuestionAnswer
    try {
      answerBatch = await questions.ask({
        agent: root,
        signal,
        questions: [{
          id: questionId,
          header: '实践分工边界确认',
          question,
          detail,
          options: [
            { label: approveLabel },
            { label: KEEP_BOUNDARY_LABEL },
          ],
        }],
      })
    } catch (error: unknown) {
      const { UserQuestionError } = await import('@deepseek-ai/dsh-user-questions')
      if (error instanceof UserQuestionError) {
        if (error.code === 'DELEGATED_CALLER') {
          throw new PracticeError('SUBAGENT_DENIED', 'practice: 委托子任务无权发起实践分工确认', { cause: error })
        }
        if (error.code === 'NO_PROVIDER') {
          throw new PracticeError('CONFIRMATION_REQUIRED', 'practice: 缺少可用的用户确认通道，已保持当前核心文件保护', { cause: error })
        }
        if (error.code === 'ASK_CANCELLED') {
          throw new PracticeError('CONFIRMATION_DENIED', 'practice: 用户取消了边界变更确认，继续保持当前核心文件保护', { cause: error })
        }
      }
      throw error
    }

    const item = answerBatch.answers.find(entry => entry.id === questionId)
    const chosen = item !== undefined && !item.custom?.trim() && item.selected.length === 1
      ? item.selected[0]
      : undefined
    if (chosen !== approveLabel) {
      throw new PracticeError(
        'CONFIRMATION_DENIED',
        'practice: 用户选择保持当前分工。可继续解释、示范，或编辑现有分工允许的文件',
      )
    }
  }

  private async runSerially<T>(sessionId: SessionId, task: () => Promise<T>): Promise<T> {
    const previous = this.queues.get(sessionId) ?? Promise.resolve()
    const result = previous.then(task, task)
    const settled = result.then(() => undefined, () => undefined)
    this.queues.set(sessionId, settled)
    try {
      return await result
    } finally {
      if (this.queues.get(sessionId) === settled) {
        this.queues.delete(sessionId)
      }
    }
  }
}

function appendBlockedMarker(message: string, detail: PracticeBlockedDetail): string {
  return `${message}\n[avenlo-practice-blocked:${JSON.stringify(detail)}]`
}

function mapSlotReason(reason: ReturnType<typeof validateProtectedFileEdit>['reason']): PracticeBlockedDetail['reason'] {
  if (reason === 'human-slot-modified') return 'human-slot-modified'
  if (reason === 'unmarked-protected-file' || reason === undefined) return 'unmarked-protected-file'
  return 'scaffold-violation'
}

/**
 * Create the monotonic `ToolGuard` enforcing the root Session's `'protected-core'`
 * boundary across the main Agent and all `subagent` / `subagent_fork` / `workflow` children.
 * Supports 4-D collaborative human/AI slot scaffolds while guarding human slots and test integrity.
 * @param ctx - Host plugin context.
 * @param controller - Root-session practice boundary controller.
 * @param locale - Optional guard message locale (`'zh'` default or `'en'`).
 * @returns Monotonic `ToolGuard` returning a guidance message when a protected path is targeted.
 */
export function createPracticeToolGuard(
  ctx: Context,
  controller: PracticeBoundaryController,
  locale?: 'zh' | 'en',
): ToolGuard {
  return (exec) => {
    if (exec.agent === undefined) return undefined
    const lineage = resolveOwningRootLineage(ctx, exec.agent)
    if (!lineage.verified) {
      const confirmPrompt = resolveGuardConfirmQuestion(locale)
      const msg = confirmPrompt.locale === 'en'
        ? `Practice boundary guard blocked "${exec.name}" because the subagent's owning root session lineage could not be verified.`
        : `自主实践保护无法确认子代理所属根会话血缘，已拦截工具 "${exec.name}"。请返回主会话重新发起委托。`
      return appendBlockedMarker(msg, {
        marker: 'avenlo-practice-blocked',
        tool: exec.name,
        path: '',
        reason: 'workspace-unknown',
        canRequestOneTimeAllow: false,
      })
    }
    const rootSessionId = lineage.rootSessionId
    const boundary = controller.guardBoundary(rootSessionId)
    if (boundary.mode !== 'protected-core') return undefined

    const raw = isRawProcessTool(exec.name)
    const normalizedExecName = exec.name.trim().toLowerCase()
    const policy = ctx.get('sandboxPolicy')
    if ((normalizedExecName === 'run_code' || normalizedExecName === 'avenlo_readonly_ptc')
      && ctx.get('ptcRuntime')?.supportsStrictReadOnlyProcess === true
      && typeof policy?.requiresReadOnlyProcess === 'function'
      && policy.requiresReadOnlyProcess(exec.agent.session)) return undefined
    const workspaceRoot = resolvePracticeWorkspaceRoot(ctx, rootSessionId)
    const callerCwd = resolveAgentWorkingDirectory(ctx, exec.agent)
    if (raw && boundary.note !== PRACTICE_CORRUPT_NOTE) {
      const commandText = extractCommandTextFromArgs(exec.name, exec.arguments)
      if (
        commandText !== undefined
        && isPureTestCommand(commandText)
        && isRawTestWorkdirAllowed(workspaceRoot, callerCwd, exec.arguments)
      ) {
        return undefined
      }
    }
    const targetPaths = extractMutatedFilePaths(exec.name, exec.arguments)
    if (!raw && targetPaths.length === 0) return undefined

    const normalizedTool = exec.name.trim().toLowerCase()
    const confirmPrompt = resolveGuardConfirmQuestion(locale)
    if (workspaceRoot === undefined) {
      const msg = confirmPrompt.locale === 'en'
        ? 'Practice boundary blocked this write because the root Session has no unambiguous workspace. '
          + 'Reopen the original workspace to continue editing.'
        : '自主实践保护无法确认根会话的工作区，已拦截写入。请重新打开原工作区后继续编辑。'
      return appendBlockedMarker(msg, {
        marker: 'avenlo-practice-blocked',
        tool: exec.name,
        path: targetPaths[0] ?? '',
        reason: 'workspace-unknown',
        canRequestOneTimeAllow: false,
      })
    }

    const candidateCache = new Map<string, ReturnType<typeof reconstructCandidateContent>>()
    const getCandidate = (absPath: string, lexicalAbsPath?: string) => {
      const key = `${absPath}\0${lexicalAbsPath ?? ''}`
      let cached = candidateCache.get(key)
      if (cached === undefined) {
        cached = reconstructCandidateContent(exec.name, exec.arguments, absPath, lexicalAbsPath)
        candidateCache.set(key, cached)
      }
      return cached
    }

    const checkTargetPaths = (): ReturnType<ToolGuard> => {
      for (const rawPath of targetPaths) {
        const verdict = evaluatePathProtection(
          rawPath,
          workspaceRoot,
          boundary.protectedGlobs,
          boundary.allowGlobs,
          callerCwd,
        )
        const targetLabel = verdict.matchedPath ?? rawPath
        const resolved = resolveWorkspaceFileStatus(workspaceRoot, callerCwd, rawPath)

        if (verdict.protected) {
          if (
            boundary.note !== PRACTICE_CORRUPT_NOTE
            && (normalizedTool === 'avenlo_graph_write' || normalizedTool === 'avenlo_graph_patch')
            && (verdict.matchedGlob === '**' || verdict.matchedGlob === '**/*')
            && resolved !== undefined
            && !resolved.throughSymlink
            && resolved.absPath.toLowerCase().endsWith('.graph.json')
          ) {
            continue
          }

          let blockReason: PracticeBlockedDetail['reason'] = 'protected-file'
          let slotIds: readonly string[] | undefined
          let slotDetail: string | undefined

          if (
            !raw
            && boundary.note !== PRACTICE_CORRUPT_NOTE
            && resolved !== undefined
            && !resolved.throughSymlink
            && isTestFilePath(targetLabel)
            && verdict.matchedGlob !== undefined
            && /[*?{]/u.test(verdict.matchedGlob)
          ) {
            const candidate = getCandidate(resolved.absPath)
            if (candidate.known) {
              const weakening = detectTestWeakening(candidate.oldContent ?? '', candidate.newContent)
              if (!weakening.weakened) continue
              const msg = confirmPrompt.locale === 'en'
                ? `Practice guard blocked test-weakening edit on "${targetLabel}": ${weakening.detail ?? 'cannot skip or remove assertions.'}`
                : `自主实践保护已拦截削弱测试的修改「${targetLabel}」：${weakening.detail ?? '禁止跳过用例或删减断言。'}`
              return appendBlockedMarker(msg, {
                marker: 'avenlo-practice-blocked',
                tool: exec.name,
                path: targetLabel,
                reason: 'test-weakening',
                canRequestOneTimeAllow: false,
              })
            }
          }

          if (
            !raw
            && boundary.note !== PRACTICE_CORRUPT_NOTE
            && resolved !== undefined
            && !resolved.throughSymlink
            && !isTestFilePath(targetLabel)
            && controller.isProtectedTargetAllowedByTurnLease(rootSessionId, targetLabel, resolved.absPath)
          ) {
            continue
          }

          if (
            !raw
            && boundary.note !== PRACTICE_CORRUPT_NOTE
            && resolved !== undefined
            && !resolved.throughSymlink
            && !isTestFilePath(targetLabel)
          ) {
            const candidate = getCandidate(resolved.absPath)
            if (candidate.known) {
              const slotCheck = validateProtectedFileEdit(candidate.oldContent, candidate.newContent, {
                allowScaffold: true,
                filePath: targetLabel,
              })
              if (slotCheck.valid) continue
              blockReason = mapSlotReason(slotCheck.reason)
              slotIds = slotCheck.slotIds
              slotDetail = slotCheck.detail
            }
          }

          const slotSuffix = slotDetail === undefined ? '' : ` (${slotDetail})`
          if (confirmPrompt.locale === 'en') {
            const allowHint = boundary.allowGlobs.length > 0
              ? ` You may still edit allowed tests or peripheral files (${boundary.allowGlobs.join(', ')}).`
              : ' You may still inspect code or edit unprotected peripheral and test files.'
            const msg = `Practice boundary guard blocked "${exec.name}" on "${targetLabel}" (matched "${verdict.matchedGlob}")`
              + `${slotSuffix}. ${confirmPrompt.text}${allowHint}`
              + ' If the user assigns this edit to you, keep the protectedGlobs and use '
              + 'avenlo_practice_boundary(action="protect") to request confirmation for only the needed allowGlobs.'
            return appendBlockedMarker(msg, {
              marker: 'avenlo-practice-blocked',
              tool: exec.name,
              path: targetLabel,
              reason: blockReason,
              ...(verdict.matchedGlob === undefined ? {} : { matchedGlob: verdict.matchedGlob }),
              canRequestOneTimeAllow: !raw,
              ...(slotIds === undefined ? {} : { slotIds }),
            })
          }
          const allowHint = boundary.allowGlobs.length > 0
            ? `你仍可编辑放行范围内的测试或外围文件（${boundary.allowGlobs.join(', ')}）。`
            : '你仍可读取代码或编辑未受保护的外围与测试文件。'
          const msg = `自主实践分工保护已拦截工具 "${exec.name}" 对「${targetLabel}」的操作`
            + `（命中保护规则 "${verdict.matchedGlob}"）${slotSuffix}。`
            + confirmPrompt.text
            + `当前用户约定该核心部分由本人亲自编写；请改为解释关键思路、定位具体卡点或提供局部推导反馈。${allowHint}`
            + '若用户委托你修改该文件，请保留现有 protectedGlobs，调用 avenlo_practice_boundary(action="protect")，'
            + '只新增本次文件的 allowGlobs 并请求用户确认。'
          return appendBlockedMarker(msg, {
            marker: 'avenlo-practice-blocked',
            tool: exec.name,
            path: targetLabel,
            reason: blockReason,
            ...(verdict.matchedGlob === undefined ? {} : { matchedGlob: verdict.matchedGlob }),
            canRequestOneTimeAllow: !raw,
            ...(slotIds === undefined ? {} : { slotIds }),
          })
        }

        const targetsTestFile = isTestFilePath(targetLabel)
          || (resolved !== undefined && isTestFilePath(resolved.canonicalRelPath))

        if (!raw && targetsTestFile) {
          if (resolved === undefined) {
            const msg = confirmPrompt.locale === 'en'
              ? `Practice guard blocked unverified mutation "${exec.name}" on test path "${targetLabel}": `
                + 'target path could not be safely resolved inside the workspace.'
              : `自主实践保护已拦截对测试路径「${targetLabel}」的不可验证修改 "${exec.name}"：无法在当前工作区内安全解析目标路径。`
            return appendBlockedMarker(msg, {
              marker: 'avenlo-practice-blocked',
              tool: exec.name,
              path: targetLabel,
              reason: 'test-weakening',
              canRequestOneTimeAllow: false,
            })
          }
          const candidate = getCandidate(resolved.absPath, resolved.lexicalAbsPath)
          if (!candidate.known) {
            const normalizedTool = exec.name.trim().toLowerCase()
            const requiresVerifiedContent = existsSync(resolved.absPath)
              || resolved.throughSymlink
              || normalizedTool === 'apply_patch'
              || normalizedTool === 'patch'
            if (requiresVerifiedContent) {
              const msg = confirmPrompt.locale === 'en'
                ? `Practice guard blocked unverified mutation "${exec.name}" on test file "${targetLabel}": `
                  + 'use structured edit/write tools so test integrity can be verified.'
                : `自主实践保护已拦截对测试文件「${targetLabel}」的不可验证修改 "${exec.name}"：请改用结构化编辑工具以便校验测试完整性。`
              return appendBlockedMarker(msg, {
                marker: 'avenlo-practice-blocked',
                tool: exec.name,
                path: targetLabel,
                reason: 'test-weakening',
                canRequestOneTimeAllow: false,
              })
            }
            continue
          }
          const weakening = detectTestWeakening(candidate.oldContent ?? '', candidate.newContent)
          if (weakening.weakened) {
            const msg = confirmPrompt.locale === 'en'
              ? `Practice guard blocked test-weakening edit on "${targetLabel}": ${weakening.detail ?? 'cannot skip or remove assertions.'}`
              : `自主实践保护已拦截削弱测试的修改「${targetLabel}」：${weakening.detail ?? '禁止跳过用例或删减断言。'}`
            return appendBlockedMarker(msg, {
              marker: 'avenlo-practice-blocked',
              tool: exec.name,
              path: targetLabel,
              reason: 'test-weakening',
              canRequestOneTimeAllow: false,
            })
          }
        }
      }
      return undefined
    }
    const blocked = withPracticeFsProbeCache(checkTargetPaths)
    if (blocked !== undefined) return blocked

    if (raw) {
      const msg = confirmPrompt.locale === 'en'
        ? `Practice boundary guard blocked "${exec.name}": this path cannot guarantee fully read-only process execution. `
          + 'Use structured file tools for allowed tests and peripheral files.'
        : `自主实践保护已阻止原始执行工具 "${exec.name}"，因为无法证明进程受到完整只读限制。`
          + '请使用结构化文件工具处理允许的测试和外围文件。'
      return appendBlockedMarker(msg, {
        marker: 'avenlo-practice-blocked',
        tool: exec.name,
        path: targetPaths[0] ?? '',
        reason: 'raw-process-blocked',
        canRequestOneTimeAllow: false,
      })
    }
    return undefined
  }
}

function isStatusInvocation(args: unknown): boolean {
  return isPlainRecord(args) && args.action === 'status'
}

interface BoundaryToolArgs {
  readonly action: PracticeBoundaryAction
  readonly protectedGlobs?: readonly string[]
  readonly allowGlobs?: readonly string[]
  readonly note?: string
}

/** Bilingual search keywords used when `avenlo_practice_boundary` registers via `ctx.avenloToolDeferral`. */
export const PRACTICE_BOUNDARY_TOOL_KEYWORDS: readonly string[] = [
  '实践保护',
  '防代写',
  'practice',
  'protect',
  'boundary',
] as const

/** Optional deferred tool registration contract satisfied by `ctx.avenloToolDeferral`. */
export interface OptionalPracticeToolDeferralService {
  /**
   * Register a tool on `agent` either eagerly or in that agent's deferred discovery catalog.
   * @param agent - Owning Agent scope.
   * @param definition - Complete tool definition.
   * @param options - Optional domain category, keywords, and eager override.
   * @returns Idempotent disposer removing the registration.
   */
  registerAgentTool(
    agent: Agent,
    definition: ToolDefinition,
    options?: {
      readonly category?: string
      readonly keywords?: readonly string[]
      readonly eager?: boolean
    },
  ): () => void
}

interface OptionalDeferralServiceReader {
  get(name: string, strict?: boolean): unknown
}

function peekPracticeToolDeferral(ctx: Context): OptionalPracticeToolDeferralService | undefined {
  const reader: OptionalDeferralServiceReader = ctx
  const raw = reader.get('avenloToolDeferral')
  if (typeof raw !== 'object' || raw === null) return undefined
  const registerFn: unknown = Reflect.get(raw, 'registerAgentTool')
  if (typeof registerFn !== 'function') return undefined
  return {
    registerAgentTool: (agent, definition, options) => {
      const disposer: unknown = Reflect.apply(registerFn, raw, [agent, definition, options])
      return typeof disposer === 'function'
        ? () => { Reflect.apply(disposer, undefined, []) }
        : () => {}
    },
  }
}

/**
 * Construct the model-facing `avenlo_practice_boundary` {@link ToolDefinition}.
 * @param controller - Practice boundary controller.
 * @param lifetime - Plugin lifetime signal.
 * @returns Complete tool definition for `avenlo_practice_boundary`.
 */
export function buildPracticeBoundaryToolDefinition(
  controller: PracticeBoundaryController,
  lifetime: AbortSignal,
): ToolDefinition {
  return defineTool({
    name: PRACTICE_BOUNDARY_TOOL,
    description: '管理当前根会话的实践分工。用户确认后才将具体路径留给自己编写，其他路径继续按原权限协作。用户委托编辑受保护文件时，可保留原保护并确认新增所需的 allowGlobs。主 Agent 与子任务遵循同一分工。',
    planAccess: (args: unknown) => (isStatusInvocation(args) ? 'read' : 'interaction'),
    isConcurrencySafe: (args: unknown) => isStatusInvocation(args),
    timeoutMs: 15_000,
    parameters: {
      action: {
        type: 'string',
        required: true,
        enum: ['status', 'protect', 'clear'],
        description: 'status 查看当前分工。protect 请求确认保护或调整路径。clear 请求确认恢复整个会话的自由协作。',
      },
      protectedGlobs: {
        type: 'array',
        items: { type: 'string' },
        description: 'action="protect" 时必填：由用户亲自编写的工作区相对路径 glob 列表（如 ["src/core/**", "algorithm.ts"]）。',
      },
      allowGlobs: {
        type: 'array',
        items: { type: 'string' },
        description: 'action="protect" 时可填写允许 AI 编辑的路径。为本次委托放行时保留已有规则，只新增用户交给你的具体文件或目录。',
      },
      note: {
        type: 'string',
        description: 'action="protect" 时可选：简短记录本次约定的分工说明。',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          sessionId: { type: 'string', required: true },
          mode: { type: 'string', required: true, enum: ['free', 'protected-core'] },
          protectedGlobs: { type: 'array', required: true, items: { type: 'string' } },
          allowGlobs: { type: 'array', required: true, items: { type: 'string' } },
          updatedAt: { type: 'string' },
          note: { type: 'string' },
        },
      },
      render: (_args, value) => [{ type: 'text' as const, text: JSON.stringify(value) }],
    },
    async execute(args: BoundaryToolArgs, exec) {
      const signal = AbortSignal.any([lifetime, exec.signal])
      signal.throwIfAborted()
      switch (args.action) {
        case 'status': {
          const state = controller.status(exec.agent)
          return {
            sessionId: state.sessionId,
            mode: state.mode,
            protectedGlobs: [...state.protectedGlobs],
            allowGlobs: [...state.allowGlobs],
            ...(state.updatedAt === undefined ? {} : { updatedAt: state.updatedAt }),
            ...(state.note === undefined ? {} : { note: state.note }),
          }
        }
        case 'protect': {
          const state = await controller.protect(
            exec.agent,
            {
              protectedGlobs: args.protectedGlobs ?? [],
              ...(args.allowGlobs === undefined ? {} : { allowGlobs: args.allowGlobs }),
              ...(args.note === undefined ? {} : { note: args.note }),
            },
            signal,
          )
          return {
            sessionId: state.sessionId,
            mode: state.mode,
            protectedGlobs: [...state.protectedGlobs],
            allowGlobs: [...state.allowGlobs],
            ...(state.updatedAt === undefined ? {} : { updatedAt: state.updatedAt }),
            ...(state.note === undefined ? {} : { note: state.note }),
          }
        }
        case 'clear': {
          const state = await controller.clear(exec.agent, signal)
          return {
            sessionId: state.sessionId,
            mode: state.mode,
            protectedGlobs: [...state.protectedGlobs],
            allowGlobs: [...state.allowGlobs],
          }
        }
      }
    },
  })
}

/**
 * Register the `avenlo_practice_boundary` model-facing tool.
 * When `agent` is supplied and optional `ctx.avenloToolDeferral` is mounted, registers as a deferred tool
 * discoverable under `PRACTICE_BOUNDARY_TOOL_KEYWORDS`; otherwise falls back to `agent.ctx.tools.register`
 * (or host-level `ctx.tools.register` when `agent` is omitted).
 * @param ctx - Host context providing `tools` and optional `avenloToolDeferral`.
 * @param controller - Practice boundary controller.
 * @param lifetime - Plugin lifetime signal.
 * @param agent - Optional owning Agent scope for per-agent or deferred registration.
 * @returns Idempotent disposer removing the tool registration.
 */
export function registerPracticeBoundaryTool(
  ctx: Context,
  controller: PracticeBoundaryController,
  lifetime: AbortSignal,
  agent?: Agent,
): () => void {
  const definition = buildPracticeBoundaryToolDefinition(controller, lifetime)
  let disposeInner: () => void
  if (agent !== undefined) {
    const deferral = peekPracticeToolDeferral(agent.ctx) ?? peekPracticeToolDeferral(ctx)
    disposeInner = deferral !== undefined
      ? deferral.registerAgentTool(agent, definition, {
        category: 'practice',
        keywords: PRACTICE_BOUNDARY_TOOL_KEYWORDS,
      })
      : agent.ctx.tools.register(definition)
  } else {
    disposeInner = ctx.tools.register(definition)
  }
  let disposed = false
  return () => {
    if (disposed) return
    disposed = true
    disposeInner()
  }
}
