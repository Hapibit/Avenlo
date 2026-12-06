/**
 * Session-scoped `avenlo-practice` `pluginState` registry, root-lineage resolver,
 * user-confirmed boundary controller, monotonic tool guard, and `avenlo_practice_boundary`
 * tool definition.
 *
 * @module @deepseek-ai/dsh-avenlo-practice/tools
 */

import { existsSync, lstatSync, readFileSync } from 'node:fs'
import { unlink } from 'node:fs/promises'
import { dirname, isAbsolute, posix as posixPath, relative, resolve, sep } from 'node:path'
import type { Context, Fiber } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { DomainHandle } from '@deepseek-ai/dsh-plugin-state'
import type { Session, SessionEvent, SessionSeq } from '@deepseek-ai/dsh-session'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type {} from '@deepseek-ai/dsh-session-projection'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { ToolGuard } from '@deepseek-ai/dsh-tools'
import type { AskUserQuestionAnswer } from '@deepseek-ai/dsh-user-questions'
import type {} from '@deepseek-ai/dsh-working-directory'
import type {} from '@deepseek-ai/dsh-workspace'
import type {} from './mandate.ts'
import {
  canonicalRealpathSync,
  detectTestWeakening,
  evaluatePathProtection,
  extractCommandTextFromArgs,
  extractMutatedFilePaths,
  findMatchingGlob,
  inspectWindowsPathPrefix,
  isBoundaryRelaxation,
  isPureTestCommand,
  isRawProcessTool,
  isTestFilePath,
  normalizeGlobList,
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
  PracticePluginStateSnapshot,
} from './types.ts'

type DomainJsonValue = Parameters<DomainHandle['write']>[0]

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
const MAX_NOTE_CODEPOINTS = 240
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

function isPlainRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function truncateCodepoints(text: string, maxCodepoints: number): string {
  const chars = Array.from(text)
  if (chars.length <= maxCodepoints) return text
  if (maxCodepoints <= 1) return chars.slice(0, Math.max(0, maxCodepoints)).join('')
  return `${chars.slice(0, maxCodepoints - 1).join('')}…`
}

function snapshotToJson(snapshot: PracticePluginStateSnapshot): DomainJsonValue {
  return {
    mode: snapshot.mode,
    updatedAt: snapshot.updatedAt,
    protectedGlobs: [...snapshot.protectedGlobs],
    allowGlobs: [...snapshot.allowGlobs],
    ...(snapshot.truncatedAllowCount === undefined
      ? {}
      : { truncatedAllowCount: snapshot.truncatedAllowCount }),
    ...(snapshot.truncatedProtectedCount === undefined
      ? {}
      : { truncatedProtectedCount: snapshot.truncatedProtectedCount }),
    ...(snapshot.turnLease === undefined
      ? {}
      : { turnLease: { active: snapshot.turnLease.active, expiresAt: snapshot.turnLease.expiresAt } }),
    ...(snapshot.note === undefined ? {} : { note: snapshot.note }),
    guidance: snapshot.guidance,
  }
}

function measureEnvelopeBytes(sessionId: SessionId, snapshot: PracticePluginStateSnapshot): number {
  return Buffer.byteLength(
    JSON.stringify({
      domain: PRACTICE_STATE_DOMAIN,
      scope: { kind: 'session', id: sessionId },
      value: snapshotToJson(snapshot),
    }),
    'utf8',
  )
}

/**
 * Fit an active `'protected-core'` boundary into a lossless JSON snapshot guaranteed
 * to stay within `maxBytes` (hard ceiling 4096 UTF-8 bytes) for `ctx.pluginState`.
 * @param sessionId - Owning root Session identity.
 * @param state - Active `'protected-core'` boundary state.
 * @param maxBytes - Configured byte ceiling (512 to 4096, default 4096).
 * @param turnLease - Optional active turn-scoped collaborative lease metadata.
 * @returns Bounded snapshot ready for `DomainHandle.write`.
 */
export function fitPracticeSnapshot(
  sessionId: SessionId,
  state: PracticeBoundaryState,
  maxBytes: number = PRACTICE_MAX_BYTES,
  turnLease?: { readonly active: boolean; readonly expiresAt: number },
): PracticePluginStateSnapshot {
  const budget = Math.min(PRACTICE_MAX_BYTES, Math.max(512, Math.trunc(maxBytes)))
  const updatedAt = state.updatedAt ?? new Date().toISOString()
  let protectedGlobs = [...state.protectedGlobs]
  let allowGlobs = [...state.allowGlobs]
  let truncatedAllowCount = 0
  let truncatedProtectedCount = 0
  let note = state.note === undefined || state.note.trim() === ''
    ? undefined
    : truncateCodepoints(state.note.trim(), MAX_NOTE_CODEPOINTS)

  const build = (): PracticePluginStateSnapshot => ({
    mode: 'protected-core',
    updatedAt,
    protectedGlobs,
    allowGlobs,
    ...(truncatedAllowCount > 0 ? { truncatedAllowCount } : {}),
    ...(truncatedProtectedCount > 0 ? { truncatedProtectedCount } : {}),
    ...(turnLease?.active === true ? { turnLease } : {}),
    ...(note === undefined ? {} : { note }),
    guidance: PRACTICE_GUIDANCE_NOTE,
  })

  let candidate = build()
  while (measureEnvelopeBytes(sessionId, candidate) > budget && note !== undefined) {
    const chars = Array.from(note)
    note = chars.length <= 24 ? undefined : truncateCodepoints(note, Math.floor(chars.length * 0.6))
    candidate = build()
  }
  while (measureEnvelopeBytes(sessionId, candidate) > budget && allowGlobs.length > 0) {
    allowGlobs = allowGlobs.slice(0, allowGlobs.length - 1)
    truncatedAllowCount += 1
    candidate = build()
  }
  while (measureEnvelopeBytes(sessionId, candidate) > budget && protectedGlobs.length > 1) {
    protectedGlobs = protectedGlobs.slice(0, protectedGlobs.length - 1)
    truncatedProtectedCount += 1
    candidate = build()
  }
  if (measureEnvelopeBytes(sessionId, candidate) > budget) {
    throw new PracticeError('INVALID_BOUNDARY', 'practice: 保护规则长度超出 4 KiB 状态域上限，请精简 glob 列表')
  }
  return candidate
}

interface SessionDomainEntry {
  readonly handle: DomainHandle
  readonly fiber: Fiber
}

/**
 * Owns per-session `avenlo-practice` `pluginState` child fibers and handles.
 * Projects JSON only while `mode === 'protected-core'` and clears on `'free'` or disposal.
 */
export class PracticeStateRegistry {
  private readonly entries = new Map<SessionId, SessionDomainEntry>()
  private readonly queues = new Map<SessionId, Promise<void>>()
  private disposed = false
  private readonly maxBytes: number

  /**
   * Create a `pluginState` registry for root Sessions.
   * @param ctx - Host plugin context.
   * @param maxBytes - Maximum UTF-8 bytes per session domain (default 4096).
   */
  constructor(
    private readonly ctx: Context,
    maxBytes: number = PRACTICE_MAX_BYTES,
  ) {
    this.maxBytes = Math.min(PRACTICE_MAX_BYTES, Math.max(512, Math.trunc(maxBytes)))
  }

  /**
   * Ensure the dedicated disposable `pluginState` child fiber is attached for `sessionId`.
   * @param sessionId - Root Session identity.
   * @returns Completion once the handle is available (no-op when `pluginState` is absent).
   */
  async attach(sessionId: SessionId): Promise<void> {
    if (this.ctx.get('pluginState') === undefined) return
    await this.runSerially(sessionId, async () => {
      if (this.disposed || this.entries.has(sessionId) || this.ctx.get('pluginState') === undefined) return
      const maxBytes = this.maxBytes
      const holder: { handle?: DomainHandle } = {}
      const fiber = await this.ctx.plugin({
        inject: ['pluginState'],
        apply(owner: Context) {
          holder.handle = owner.pluginState.register(PRACTICE_STATE_DOMAIN, {
            scope: { kind: 'session', id: sessionId },
            maxBytes,
            inheritToSubagents: true,
          })
        },
      })
      if (this.isDisposed() || holder.handle === undefined) {
        await fiber.dispose()
        while (fiber.inertia !== undefined) await fiber.inertia
        return
      }
      this.entries.set(sessionId, { handle: holder.handle, fiber })
    })
  }

  /**
   * Project an active `'protected-core'` boundary into the session's `avenlo-practice` domain.
   * @param state - Active `'protected-core'` boundary state.
   * @param turnLease - Optional active turn-scoped collaborative lease metadata.
   * @returns Completion once the snapshot is written (or no-op when `pluginState` is absent).
   */
  async syncProtected(
    state: PracticeBoundaryState,
    turnLease?: { readonly active: boolean; readonly expiresAt: number },
  ): Promise<PracticePluginStateSnapshot> {
    const snapshot = fitPracticeSnapshot(state.sessionId, state, this.maxBytes, turnLease)
    await this.attach(state.sessionId)
    const entry = this.entries.get(state.sessionId)
    entry?.handle.write(snapshotToJson(snapshot))
    return snapshot
  }

  /** Configured byte budget for snapshot truncation calculations. */
  get configuredMaxBytes(): number {
    return this.maxBytes
  }

  /**
   * Clear the projected `avenlo-practice` `pluginState` value for `sessionId`.
   * @param sessionId - Root Session identity returning to `'free'` mode.
   */
  clear(sessionId: SessionId): void {
    const entry = this.entries.get(sessionId)
    if (entry === undefined) return
    try {
      entry.handle.clear()
    } catch (error: unknown) {
      // Host teardown can unload the underlying domain handle concurrently.
      void error
    }
  }

  /**
   * Clear and dispose the session's `pluginState` child fiber when the root Session disposes.
   * @param sessionId - Root Session identity to detach.
   * @returns Completion once the child fiber has unloaded.
   */
  async detach(sessionId: SessionId): Promise<void> {
    this.clear(sessionId)
    await this.runSerially(sessionId, async () => {
      const entry = this.entries.get(sessionId)
      if (entry === undefined) return
      this.entries.delete(sessionId)
      try {
        entry.handle.clear()
      } catch (error: unknown) {
        // Host teardown can unload the underlying domain handle concurrently.
        void error
      }
      await entry.fiber.dispose()
      while (entry.fiber.inertia !== undefined) await entry.fiber.inertia
    })
  }

  /**
   * Clear and detach all tracked session `pluginState` child fibers on plugin unload.
   * @returns Completion once all fibers are disposed.
   */
  async dispose(): Promise<void> {
    this.disposed = true
    const sessionIds = new Set<SessionId>([...this.entries.keys(), ...this.queues.keys()])
    await Promise.all([...sessionIds].map(sessionId => this.detach(sessionId)))
  }

  private isDisposed(): boolean {
    return this.disposed
  }

  private async runSerially(sessionId: SessionId, task: () => Promise<void>): Promise<void> {
    const previous = this.queues.get(sessionId) ?? Promise.resolve()
    const current = previous.then(task, task)
    this.queues.set(sessionId, current)
    try {
      await current
    } finally {
      if (this.queues.get(sessionId) === current) {
        this.queues.delete(sessionId)
      }
    }
  }
}

/**
 * Walk `ctx.agents` runtime ownership (`isOwnedBy`) and subagent parent lineage upward
 * to find the live root Agent governing `caller`.
 * @param ctx - Host or Agent Cordis context.
 * @param caller - Executing Agent or delegated child Agent.
 * @returns The live root Agent, or `undefined` when `caller` is absent or stale.
 */
export function resolveOwningRootAgent(ctx: Context, caller: Agent | undefined): Agent | undefined {
  if (caller === undefined) return undefined
  const agents = ctx.get('agents')
  if (agents === undefined) return caller
  if (agents.get(caller.id) !== caller) return undefined

  const sessions = ctx.get('sessions')
  const seen = new Set<Agent>()
  const visitedSessionIds = new Set<SessionId>()
  let current: Agent = caller
  while (!seen.has(current) && seen.size < MAX_LINEAGE_DEPTH) {
    seen.add(current)
    const childId = current.id
    const owner = agents.list().find(candidate => agents.isOwnedBy(childId, candidate))
    if (owner !== undefined) {
      current = owner
      continue
    }
    let cursorSession: Session | undefined = current.session
    while (cursorSession !== undefined && cursorSession.header.origin === 'subagent' && cursorSession.header.parentSession !== undefined) {
      if (visitedSessionIds.has(cursorSession.id)) break
      visitedSessionIds.add(cursorSession.id)
      const parentId: SessionId = cursorSession.header.parentSession
      const parentAgent = agents.get(parentId)
      if (parentAgent !== undefined) {
        current = parentAgent
        break
      }
      cursorSession = sessions?.get(parentId)
    }
    if (cursorSession !== current.session && agents.get(current.id) === current) {
      if (!seen.has(current)) continue
    }
    return current
  }
  return current
}

/**
 * Resolve the root `SessionId` governing `caller`, walking live `isOwnedBy` ancestors first
 * and falling back to subagent `header.parentSession` lineage so subagents never escape
 * their root session's boundary even if an intermediate parent is mid-transition.
 * @param ctx - Host Cordis context.
 * @param caller - Executing Agent.
 * @returns Governing root `SessionId`.
 */
const MAX_LINEAGE_DEPTH = 16
const MAX_RECORDED_LINEAGE_LINKS = 1024
const recordedParentLinksByCtx = new WeakMap<Context, Map<SessionId, SessionId>>()

function parentLinkMap(ctx: Context): Map<SessionId, SessionId> {
  const key = ctx.root
  let map = recordedParentLinksByCtx.get(key)
  if (map === undefined) {
    map = new Map<SessionId, SessionId>()
    recordedParentLinksByCtx.set(key, map)
  }
  return map
}

/**
 * Remember an observed `subagent -> parentSession` edge on `ctx` so nested grandchildren
 * (`depth >= 2`) cannot escape their root boundary even after an intermediate subagent disposes.
 * @param ctx - Host Cordis context.
 * @param session - Session whose `parentSession` should be recorded.
 */
export function recordSubagentLineage(ctx: Context, session: Session): void {
  if (session.header.origin !== 'subagent' || session.header.parentSession === undefined) return
  const map = parentLinkMap(ctx)
  if (!map.has(session.id) && map.size >= MAX_RECORDED_LINEAGE_LINKS) {
    const oldest = map.keys().next().value
    if (oldest !== undefined) map.delete(oldest)
  }
  map.set(session.id, session.header.parentSession)
}

/** Outcome of resolving a Session/Agent's owning root Session with fail-closed lineage verification. */
export interface OwningRootLineage {
  /** Best-effort resolved root `SessionId` (or starting session when lineage cannot be verified). */
  readonly rootSessionId: SessionId
  /** True only when a non-subagent root Session was unambiguously confirmed without cycles or depth overflow. */
  readonly verified: boolean
}

function resolveAncestorLineage(ctx: Context, startSession: Session, caller?: Agent): OwningRootLineage {
  recordSubagentLineage(ctx, startSession)
  const agents = ctx.get('agents')
  const sessions = ctx.get('sessions')
  const recordedLinks = parentLinkMap(ctx)
  const rootAgent = caller !== undefined ? resolveOwningRootAgent(ctx, caller) : undefined
  let currentId: SessionId = rootAgent?.session.id ?? startSession.id
  let currentSession: Session | undefined = rootAgent?.session ?? startSession
  const startedAsSubagent = startSession.header.origin === 'subagent' || recordedLinks.has(startSession.id)
  const visited = new Set<SessionId>()
  for (let depth = 0; depth < MAX_LINEAGE_DEPTH; depth += 1) {
    if (visited.has(currentId)) {
      return { rootSessionId: currentId, verified: false }
    }
    visited.add(currentId)
    if (currentSession !== undefined) recordSubagentLineage(ctx, currentSession)
    const parentId: SessionId | undefined = (
      currentSession?.header.origin === 'subagent' ? currentSession.header.parentSession : undefined
    ) ?? recordedLinks.get(currentId)
    if (parentId === undefined) {
      if (!startedAsSubagent) {
        const verified = currentSession !== undefined && currentSession.header.origin !== 'subagent'
        return { rootSessionId: currentId, verified }
      }
      const verified = currentSession !== undefined
        && currentSession.header.origin !== 'subagent'
        && (agents === undefined || agents.get(currentId) !== undefined || sessions?.get(currentId) !== undefined)
      return { rootSessionId: currentId, verified }
    }
    const parentAgent: Agent | undefined = agents?.get(parentId)
    if (parentAgent !== undefined) {
      recordSubagentLineage(ctx, parentAgent.session)
      const nextRoot = resolveOwningRootAgent(ctx, parentAgent)
      const resolved: Agent = nextRoot ?? parentAgent
      currentId = resolved.session.id
      currentSession = resolved.session
      continue
    }
    const parentSession: Session | undefined = sessions?.get(parentId)
    currentId = parentId
    currentSession = parentSession
  }
  return { rootSessionId: currentId, verified: false }
}

/**
 * Resolve the root `SessionId` governing `caller` together with a fail-closed `verified` flag.
 * Returns `verified: false` when a subagent has no parentSession, hits a lineage cycle, exceeds
 * maximum lineage depth, or terminates at an unresolvable/non-root ancestor.
 * @param ctx - Host Cordis context.
 * @param caller - Executing Agent.
 * @returns Resolved governing root `SessionId` and verification status.
 */
export function resolveOwningRootLineage(ctx: Context, caller: Agent): OwningRootLineage {
  return resolveAncestorLineage(ctx, caller.session, caller)
}

/**
 * Resolve the root `SessionId` governing `caller`, walking live `isOwnedBy` ancestors first
 * and continuing across nested subagent `header.parentSession` chains (`depth >= 2`) via both
 * `agents` and `sessions` so grandchild tasks never escape their root session's boundary.
 * @param ctx - Host Cordis context.
 * @param caller - Executing Agent.
 * @returns Governing root `SessionId`.
 */
export function resolveOwningRootSessionId(ctx: Context, caller: Agent): SessionId {
  return resolveAncestorLineage(ctx, caller.session, caller).rootSessionId
}

function isDirectLiveRootAgent(ctx: Context, caller: Agent | undefined): caller is Agent {
  const agents = ctx.get('agents')
  if (caller === undefined || (agents !== undefined && agents.get(caller.id) !== caller)) {
    return false
  }
  const root = resolveOwningRootAgent(ctx, caller)
  if (root !== caller || caller.session.header.origin === 'subagent' || (agents !== undefined && !agents.roots().includes(caller))) {
    return false
  }
  return true
}

function assertDirectLiveRootAgent(ctx: Context, caller: Agent | undefined): Agent {
  const agents = ctx.get('agents')
  if (caller === undefined || (agents !== undefined && agents.get(caller.id) !== caller)) {
    throw new PracticeError('CALLER_NOT_LIVE', 'practice: 调用方不是当前存活的会话 Agent')
  }
  const root = resolveOwningRootAgent(ctx, caller)
  if (root !== caller || caller.session.header.origin === 'subagent' || (agents !== undefined && !agents.roots().includes(caller))) {
    throw new PracticeError(
      'SUBAGENT_DENIED',
      'practice: 委托子任务（subagent/workflow）继承所属主会话边界，无权自行修改或解除实践保护范围',
    )
  }
  return caller
}

/**
 * Resolve the effective working directory of `agent` from projections, services, header, or workspace.
 * @param ctx - Host Cordis context.
 * @param agent - Executing Agent.
 * @returns Effective working directory path, or `undefined` when unavailable.
 */
export function resolveAgentWorkingDirectory(ctx: Context, agent: Agent): string | undefined {
  const projected = ctx.get('sessionProjections')?.stateOf(agent.session, 'workingDirectory')
  if (typeof projected === 'string' && projected.trim().length > 0) return projected
  const fromService = ctx.get('workingDirectory')?.get(agent.session)
  if (typeof fromService === 'string' && fromService.trim().length > 0) return fromService
  if (typeof agent.session.header.cwd === 'string' && agent.session.header.cwd.trim().length > 0) {
    return agent.session.header.cwd
  }
  const workspace = ctx.get('workspaceRegistry')?.list().find(item => item.sessionIds.includes(agent.session.id))
  return workspace !== undefined && workspace.path.trim().length > 0 ? workspace.path : undefined
}

/** Resolve the directory that owns the root Session's workspace-relative protection rules.
 * @param ctx - Host with access to Session headers and official Workspace registrations.
 * @param rootSessionId - Governing root Session identity.
 * @returns Stable root directory, or undefined when no unambiguous root is available.
 */
export function resolvePracticeWorkspaceRoot(ctx: Context, rootSessionId: SessionId): string | undefined {
  const session = ctx.get('agents')?.get(rootSessionId)?.session ?? ctx.get('sessions')?.get(rootSessionId)
  if (session?.header.origin === 'subagent') return undefined
  const initialDirectory = session?.header.cwd
  if (initialDirectory !== undefined && isAbsolute(initialDirectory)) return initialDirectory
  const workspaces = ctx.get('workspaceRegistry')?.list().filter(item => item.sessionIds.includes(rootSessionId))
  const path = workspaces?.length === 1 ? workspaces[0]?.path : undefined
  return path !== undefined && isAbsolute(path) ? path : undefined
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
    await this.states.syncProtected(current, lease)
    this.notifyBoundary(sessionId)
    return lease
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
      void this.states.syncProtected(loaded.state, this.activeTurnLease(rootSessionId)).catch((error: unknown) => {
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
        await this.states.syncProtected(state, this.activeTurnLease(sessionId))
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
        await this.states.syncProtected(next, this.activeTurnLease(sessionId))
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
      await this.states.syncProtected(next, this.activeTurnLease(sessionId))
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
        this.states.clear(sessionId)
        this.lifetime.signal.throwIfAborted()
      }
      this.turnLeases.delete(sessionId)
      this.turnHandoffs.delete(sessionId)
      this.pendingVoiceDelegations.delete(sessionId)
      this.turnHandoffLocks.delete(sessionId)
      this.recentProtectedTargets.delete(sessionId)
      this.boundaries.set(sessionId, freeState)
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
    this.boundaryListeners.clear()
    this.queues.clear()
    this.disposedSessions.clear()
    this.sessionEpochs.clear()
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

/**
 * Create the monotonic `ToolGuard` enforcing the root Session's `'protected-core'`
 * boundary across the main Agent and all `subagent` / `subagent_fork` / `workflow` children.
 * @param ctx - Host plugin context.
 * @param controller - Root-session practice boundary controller.
 * @param locale - Optional guard message locale (`'zh'` default or `'en'`).
 * @returns Monotonic `ToolGuard` returning a guidance message when a protected path is targeted.
 */
function isInsideLexicalRoot(root: string, candidate: string): boolean {
  const rel = relative(root, candidate)
  return rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
}

function resolveWorkspaceFileStatus(
  workspaceRoot: string,
  callerCwd: string | undefined,
  rawPath: string,
): { readonly absPath: string; readonly throughSymlink: boolean } | undefined {
  const rawInspection = inspectWindowsPathPrefix(rawPath)
  if (rawInspection.normalizedPath.length === 0 || rawInspection.isUnsafeDevice || rawInspection.hasNtfsAds) {
    return undefined
  }
  const rootInspection = inspectWindowsPathPrefix(workspaceRoot)
  if (rootInspection.normalizedPath.length === 0 || rootInspection.isUnsafeDevice) {
    return undefined
  }
  if (rawInspection.isUnc && !rootInspection.isUnc) {
    return undefined
  }

  let effectiveCallerCwd: string | undefined
  if (callerCwd !== undefined && callerCwd.trim().length > 0) {
    const cwdInspection = inspectWindowsPathPrefix(callerCwd)
    if (cwdInspection.isUnsafeDevice || cwdInspection.hasNtfsAds || (cwdInspection.isUnc && !rootInspection.isUnc)) {
      return undefined
    }
    effectiveCallerCwd = cwdInspection.normalizedPath
  }

  const trimmed = rawInspection.normalizedPath
  const lexicalRoot = resolve(rootInspection.normalizedPath)
  const baseDir = effectiveCallerCwd !== undefined && isInsideLexicalRoot(lexicalRoot, resolve(effectiveCallerCwd))
    ? resolve(effectiveCallerCwd)
    : lexicalRoot

  let candidateAbs: string
  if (isAbsolute(trimmed)) {
    const abs = resolve(trimmed)
    if (isInsideLexicalRoot(lexicalRoot, abs)) {
      candidateAbs = abs
    } else if (trimmed.startsWith('/') && !trimmed.startsWith('//')) {
      candidateAbs = resolve(lexicalRoot, trimmed.replace(/^\/+/u, ''))
    } else {
      return undefined
    }
  } else {
    candidateAbs = resolve(baseDir, trimmed)
  }
  if (!isInsideLexicalRoot(lexicalRoot, candidateAbs)) return undefined

  let canonicalRoot: string
  try {
    canonicalRoot = canonicalRealpathSync(lexicalRoot)
  } catch {
    canonicalRoot = lexicalRoot
  }

  let throughSymlink = false
  let cursor = candidateAbs
  let canonicalCandidateAbs: string | undefined
  while (true) {
    try {
      const stats = lstatSync(cursor)
      if (stats.isSymbolicLink()) throughSymlink = true
      if (!throughSymlink) {
        const real = canonicalRealpathSync(cursor)
        if (!isInsideLexicalRoot(canonicalRoot, real)) return undefined
        if (cursor === candidateAbs) {
          canonicalCandidateAbs = real
        }
      }
      if (relative(lexicalRoot, cursor) === '') break
    } catch (error: unknown) {
      const code = typeof error === 'object' && error !== null && 'code' in error ? error.code : undefined
      if (code !== 'ENOENT' && code !== 'ENOTDIR') return undefined
    }
    const parent = dirname(cursor)
    if (parent === cursor) break
    cursor = parent
  }

  return { absPath: canonicalCandidateAbs ?? candidateAbs, throughSymlink }
}

/**
 * Verify that an explicit raw-process invocation (`bash`/`pwsh`) does not specify a working
 * directory escaping the root workspace or resolving through symlinks/junctions.
 * @param workspaceRoot - Canonicalized or resolved root workspace path for the session.
 * @param callerCwd - Effective working directory of the invoking agent/subagent.
 * @param args - Tool argument payload (optionally carrying `workdir` or `cwd`).
 * @returns True only when caller and explicit workdir stay strictly inside `workspaceRoot`.
 */
export function isRawTestWorkdirAllowed(
  workspaceRoot: string | undefined,
  callerCwd: string | undefined,
  args: unknown,
): boolean {
  if (workspaceRoot === undefined) return false
  if (callerCwd !== undefined) {
    const callerStatus = resolveWorkspaceFileStatus(workspaceRoot, undefined, callerCwd)
    if (callerStatus === undefined || callerStatus.throughSymlink) return false
  }
  if (typeof args !== 'object' || args === null || Array.isArray(args)) return true
  const record = args as Record<string, unknown>
  for (const key of ['workdir', 'cwd'] as const) {
    const rawDir = record[key]
    if (rawDir === undefined) continue
    if (typeof rawDir !== 'string' || rawDir.trim().length === 0) return false
    const resolved = resolveWorkspaceFileStatus(workspaceRoot, callerCwd, rawDir)
    if (resolved === undefined || resolved.throughSymlink) return false
  }
  return true
}

function buildLfNormalizedIndex(raw: string): {
  readonly normalized: string
  readonly rawOffsets: readonly number[]
} {
  let normalized = ''
  const rawOffsets: number[] = []
  for (let i = 0; i < raw.length; i += 1) {
    rawOffsets.push(i)
    if (raw[i] === '\r' && raw[i + 1] === '\n') {
      normalized += '\n'
      i += 1
    } else {
      normalized += raw[i] ?? ''
    }
  }
  rawOffsets.push(raw.length)
  return { normalized, rawOffsets }
}

function applyStringReplace(
  content: string,
  oldText: string,
  newText: string,
  replaceAll: boolean,
): string | undefined {
  if (oldText.length === 0) return undefined
  if (content.includes(oldText)) {
    const firstIdx = content.indexOf(oldText)
    if (!replaceAll && content.indexOf(oldText, firstIdx + oldText.length) !== -1) {
      return undefined
    }
    if (replaceAll) return content.split(oldText).join(newText)
    return content.slice(0, firstIdx) + newText + content.slice(firstIdx + oldText.length)
  }

  if (!content.includes('\r\n') && !oldText.includes('\r\n')) {
    return undefined
  }
  const { normalized, rawOffsets } = buildLfNormalizedIndex(content)
  const normOld = oldText.replaceAll('\r\n', '\n')
  if (normOld.length === 0 || !normalized.includes(normOld)) return undefined

  const matches: Array<{ readonly start: number; readonly end: number }> = []
  let searchFrom = 0
  while (searchFrom <= normalized.length - normOld.length) {
    const found = normalized.indexOf(normOld, searchFrom)
    if (found === -1) break
    matches.push({ start: found, end: found + normOld.length })
    searchFrom = found + normOld.length
  }
  if (matches.length === 0 || (!replaceAll && matches.length > 1)) return undefined

  const useCrlf = content.includes('\r\n')
  const normNew = newText.replaceAll('\r\n', '\n')
  const adaptedNew = useCrlf ? normNew.replaceAll('\n', '\r\n') : normNew

  let out = ''
  let rawCursor = 0
  for (const span of replaceAll ? matches : matches.slice(0, 1)) {
    const rawStart = rawOffsets[span.start] ?? rawCursor
    const rawEnd = rawOffsets[span.end] ?? content.length
    out += content.slice(rawCursor, rawStart) + adaptedNew
    rawCursor = rawEnd
  }
  out += content.slice(rawCursor)
  return out
}

function splitLinesWithEndings(content: string): Array<{ text: string; eol: string }> {
  const segments: Array<{ text: string; eol: string }> = []
  let lineStart = 0
  for (let i = 0; i < content.length; i += 1) {
    if (content[i] === '\r' && content[i + 1] === '\n') {
      segments.push({ text: content.slice(lineStart, i), eol: '\r\n' })
      i += 1
      lineStart = i + 1
    } else if (content[i] === '\n') {
      segments.push({ text: content.slice(lineStart, i), eol: '\n' })
      lineStart = i + 1
    }
  }
  segments.push({ text: content.slice(lineStart), eol: '' })
  return segments
}

function applyLineInsert(oldContent: string, insertLine: number, newStr: string): string | undefined {
  if (!Number.isSafeInteger(insertLine) || insertLine < 0) return undefined
  const segments = splitLinesWithEndings(oldContent)
  if (insertLine > segments.length) return undefined
  const defaultEol = oldContent.includes('\r\n') ? '\r\n' : '\n'
  const insertedTexts = newStr.replaceAll('\r\n', '\n').split('\n')

  if (insertLine === segments.length) {
    const lastExisting = segments[segments.length - 1]
    if (lastExisting !== undefined) {
      lastExisting.eol = defaultEol
    }
    const appended = insertedTexts.map((text, idx) => ({
      text,
      eol: idx < insertedTexts.length - 1 ? defaultEol : '',
    }))
    segments.push(...appended)
  } else {
    const middle = insertedTexts.map(text => ({ text, eol: defaultEol }))
    segments.splice(insertLine, 0, ...middle)
  }
  return segments.map(seg => seg.text + seg.eol).join('')
}

function normalizePatchFilePath(raw: string): string {
  const withoutTab = raw.split('\t')[0] ?? raw
  const cleaned = withoutTab.trim().replace(/^["']|["']$/gu, '').replace(/\\/gu, '/').replace(/^[ab]\//u, '').replace(/^(?:\.\/)+/u, '').replace(/^\/+/u, '')
  if (cleaned.length === 0) return ''
  const normalized = posixPath.normalize(cleaned).replace(/^\/+/u, '')
  return normalized === '.' ? '' : normalized
}

function patchMatchesTargetPath(patchPath: string, absPath: string): boolean {
  const normPatch = normalizePatchFilePath(patchPath)
  const normAbs = absPath.replace(/\\/gu, '/')
  if (normPatch.length === 0) return false
  if (process.platform === 'win32') {
    const pLower = normPatch.toLowerCase()
    const aLower = normAbs.toLowerCase()
    return aLower === pLower || aLower.endsWith(`/${pLower}`)
  }
  return normAbs === normPatch || normAbs.endsWith(`/${normPatch}`)
}

function resolveSiblingPathFromTarget(
  sourceRaw: string,
  targetRaw: string,
  targetAbsPath: string,
): string | undefined {
  const normSrc = normalizePatchFilePath(sourceRaw)
  const normDst = normalizePatchFilePath(targetRaw)
  if (normSrc.length === 0 || normDst.length === 0 || normSrc === '..' || normSrc.startsWith('../')) return undefined
  if (normDst === '..' || normDst.startsWith('../')) return undefined
  const normAbs = targetAbsPath.replace(/\\/gu, '/')
  const cmpAbs = process.platform === 'win32' ? normAbs.toLowerCase() : normAbs
  const cmpDst = process.platform === 'win32' ? normDst.toLowerCase() : normDst
  let rootPrefix: string | undefined
  if (cmpAbs.endsWith(`/${cmpDst}`)) {
    rootPrefix = targetAbsPath.slice(0, targetAbsPath.length - normDst.length - 1)
  } else if (cmpAbs === cmpDst) {
    rootPrefix = dirname(targetAbsPath)
  }
  if (rootPrefix === undefined || rootPrefix.length === 0) return undefined
  const candidate = resolve(rootPrefix, normSrc)
  const rel = relative(rootPrefix, candidate)
  if (rel === '..' || rel.startsWith(`..${sep}`) || rel.startsWith('../') || isAbsolute(rel)) return undefined
  try {
    const realRoot = canonicalRealpathSync(rootPrefix)
    if (!existsSync(candidate)) return undefined
    const stats = lstatSync(candidate)
    if (stats.isSymbolicLink() || !stats.isFile()) return undefined
    const realCandidate = canonicalRealpathSync(candidate)
    const realRel = relative(realRoot, realCandidate)
    if (realRel === '..' || realRel.startsWith(`..${sep}`) || realRel.startsWith('../') || isAbsolute(realRel)) return undefined
    return realCandidate
  } catch {
    return undefined
  }
}

interface ParsedPatchHunk {
  readonly oldStart?: number
  readonly hasCounts: boolean
  oldRemaining: number
  newRemaining: number
  readonly ops: Array<{ readonly kind: ' ' | '-' | '+'; readonly text: string }>
}

function parseHunkHeader(line: string): ParsedPatchHunk | undefined {
  const countsMatch = /^@@\s+-(\d+)(?:,(\d+))?\s+\+(\d+)(?:,(\d+))?\s+@@/u.exec(line)
  if (countsMatch !== null) {
    const oldStart = Number.parseInt(countsMatch[1] ?? '1', 10)
    const oldCount = countsMatch[2] === undefined ? 1 : Number.parseInt(countsMatch[2], 10)
    const newCount = countsMatch[4] === undefined ? 1 : Number.parseInt(countsMatch[4], 10)
    return { oldStart, hasCounts: true, oldRemaining: oldCount, newRemaining: newCount, ops: [] }
  }
  if (/^@@(?:\s|$)/u.test(line)) {
    return { hasCounts: false, oldRemaining: 0, newRemaining: 0, ops: [] }
  }
  return undefined
}

function applyParsedHunks(
  oldContent: string,
  hunks: readonly ParsedPatchHunk[],
): string | undefined {
  if (hunks.length === 0) return oldContent
  const lineSep = oldContent.includes('\r\n') ? '\r\n' : '\n'
  const hadTrailingNewline = /\r?\n$/u.test(oldContent)
  const lines = oldContent.split(/\r?\n/u)
  if (hadTrailingNewline && lines[lines.length - 1] === '') lines.pop()

  let cursor = 0
  let offsetDelta = 0
  for (const hunk of hunks) {
    const oldSeq: string[] = []
    const newSeq: string[] = []
    for (const op of hunk.ops) {
      if (op.kind === ' ' || op.kind === '-') oldSeq.push(op.text)
      if (op.kind === ' ' || op.kind === '+') newSeq.push(op.text)
    }
    let matchIndex = -1
    if (oldSeq.length === 0) {
      matchIndex = hunk.oldStart === undefined
        ? cursor
        : Math.max(0, Math.min(lines.length, hunk.oldStart - 1 + offsetDelta))
    } else if (hunk.oldStart !== undefined) {
      const expected = Math.max(0, hunk.oldStart - 1 + offsetDelta)
      if (
        expected + oldSeq.length <= lines.length
        && oldSeq.every((expectedLine, idx) => lines[expected + idx] === expectedLine)
      ) {
        matchIndex = expected
      }
    } else {
      const matches: number[] = []
      for (let idx = cursor; idx <= lines.length - oldSeq.length; idx += 1) {
        if (oldSeq.every((expectedLine, j) => lines[idx + j] === expectedLine)) {
          matches.push(idx)
          if (matches.length > 1) break
        }
      }
      if (matches.length === 1 && matches[0] !== undefined) {
        matchIndex = matches[0]
      }
    }
    if (matchIndex < cursor || matchIndex < 0 || matchIndex + oldSeq.length > lines.length) {
      return undefined
    }
    lines.splice(matchIndex, oldSeq.length, ...newSeq)
    offsetDelta += newSeq.length - oldSeq.length
    cursor = matchIndex + newSeq.length
  }
  const joined = lines.join(lineSep)
  return hadTrailingNewline ? `${joined}${lineSep}` : joined
}

function reconstructPatchContent(
  patchText: string,
  oldContent: string | undefined,
  absPath: string,
): { readonly known: true; readonly oldContent: string | undefined; readonly newContent: string } | { readonly known: false } {
  const lines = patchText.split(/\r?\n/u)
  let inTargetSection = false
  let sectionKind: 'delete' | 'add' | 'update' | undefined
  let sawTargetSection = false
  const addedLines: string[] = []
  const hunks: ParsedPatchHunk[] = []
  let activeHunk: ParsedPatchHunk | undefined
  let moveTarget: string | undefined
  let moveSourceTarget: string | undefined
  let sectionSourceTarget: string | undefined
  let renameFromTarget: string | undefined
  let pendingGitSectionReset = false

  const closeHunk = (): void => {
    if (activeHunk !== undefined) {
      hunks.push(activeHunk)
      activeHunk = undefined
    }
  }
  const resetSection = (): void => {
    closeHunk()
    inTargetSection = false
    sectionKind = undefined
    sectionSourceTarget = undefined
    renameFromTarget = undefined
  }

  for (const line of lines) {
    if (activeHunk !== undefined && activeHunk.hasCounts && (activeHunk.oldRemaining > 0 || activeHunk.newRemaining > 0)) {
      if (line.startsWith(' ')) {
        if (activeHunk.oldRemaining <= 0 || activeHunk.newRemaining <= 0) return { known: false }
        activeHunk.oldRemaining -= 1
        activeHunk.newRemaining -= 1
        activeHunk.ops.push({ kind: ' ', text: line.slice(1) })
        continue
      }
      if (line.startsWith('-')) {
        if (activeHunk.oldRemaining <= 0) return { known: false }
        activeHunk.oldRemaining -= 1
        activeHunk.ops.push({ kind: '-', text: line.slice(1) })
        continue
      }
      if (line.startsWith('+')) {
        if (activeHunk.newRemaining <= 0) return { known: false }
        activeHunk.newRemaining -= 1
        activeHunk.ops.push({ kind: '+', text: line.slice(1) })
        continue
      }
      if (line.startsWith('\\')) continue
      return { known: false }
    }
    closeHunk()

    if (line.startsWith('*** Delete File:')) {
      resetSection()
      const target = line.slice('*** Delete File:'.length).trim()
      inTargetSection = patchMatchesTargetPath(target, absPath)
      if (inTargetSection) {
        sawTargetSection = true
        sectionKind = 'delete'
        sectionSourceTarget = target
      }
      continue
    }
    if (line.startsWith('*** Add File:')) {
      resetSection()
      const target = line.slice('*** Add File:'.length).trim()
      inTargetSection = patchMatchesTargetPath(target, absPath)
      if (inTargetSection) {
        sawTargetSection = true
        sectionKind = 'add'
        sectionSourceTarget = target
      }
      continue
    }
    if (line.startsWith('*** Update File:') || line.startsWith('*** Rename File:')) {
      resetSection()
      const prefix = line.startsWith('*** Update File:') ? '*** Update File:' : '*** Rename File:'
      const target = line.slice(prefix.length).trim()
      inTargetSection = patchMatchesTargetPath(target, absPath)
      if (inTargetSection) {
        sawTargetSection = true
        sectionKind = 'update'
        sectionSourceTarget = target
      }
      continue
    }
    if (line.startsWith('*** Move to:')) {
      const dest = line.slice('*** Move to:'.length).trim()
      if (inTargetSection) {
        moveTarget = dest
        moveSourceTarget = sectionSourceTarget
      } else if (patchMatchesTargetPath(dest, absPath)) {
        return { known: false }
      }
      continue
    }
    if (line.startsWith('*** End Patch') || line.startsWith('diff --git ')) {
      resetSection()
      pendingGitSectionReset = line.startsWith('diff --git ')
      continue
    }
    if (line.startsWith('rename from ')) {
      renameFromTarget = line.slice('rename from '.length).trim()
      if (patchMatchesTargetPath(renameFromTarget, absPath)) {
        inTargetSection = true
        sawTargetSection = true
        sectionKind = 'update'
        sectionSourceTarget = renameFromTarget
      } else {
        inTargetSection = false
        sectionSourceTarget = undefined
      }
      continue
    }
    if (line.startsWith('rename to ')) {
      const dest = line.slice('rename to '.length).trim()
      if (inTargetSection) {
        moveTarget = dest
        moveSourceTarget = sectionSourceTarget
      } else if (patchMatchesTargetPath(dest, absPath)) {
        if (renameFromTarget === undefined) return { known: false }
        const srcAbs = resolveSiblingPathFromTarget(renameFromTarget, dest, absPath)
        if (srcAbs === undefined) return { known: false }
        try {
          return { known: true, oldContent, newContent: readFileSync(srcAbs, 'utf8') }
        } catch {
          return { known: false }
        }
      }
      continue
    }
    if (line.startsWith('--- ')) {
      const target = line.slice(4).trim()
      pendingGitSectionReset = false
      if (target !== '/dev/null' && patchMatchesTargetPath(target, absPath)) {
        inTargetSection = true
        sawTargetSection = true
        sectionKind = 'update'
        sectionSourceTarget = target
      } else {
        inTargetSection = false
        sectionKind = undefined
        sectionSourceTarget = undefined
      }
      continue
    }
    if (line.startsWith('+++ ')) {
      const target = line.slice(4).trim()
      if (target === '/dev/null' && inTargetSection) {
        sectionKind = 'delete'
      } else if (target !== '/dev/null' && patchMatchesTargetPath(target, absPath)) {
        inTargetSection = true
        sawTargetSection = true
        sectionKind ??= oldContent === undefined ? 'add' : 'update'
        sectionSourceTarget ??= target
      } else {
        inTargetSection = false
        sectionKind = undefined
        sectionSourceTarget = undefined
      }
      pendingGitSectionReset = false
      continue
    }
    if (pendingGitSectionReset) continue
    if (!inTargetSection) continue

    const parsedHunk = parseHunkHeader(line)
    if (parsedHunk !== undefined) {
      if (parsedHunk.hasCounts && parsedHunk.oldRemaining === 0 && parsedHunk.newRemaining === 0) {
        hunks.push(parsedHunk)
        activeHunk = undefined
      } else {
        activeHunk = parsedHunk
      }
      continue
    }

    if (sectionKind === 'add') {
      if (line.startsWith('+') && !line.startsWith('+++')) {
        addedLines.push(line.slice(1))
      }
      continue
    }

    if (line.startsWith(' ') || line.startsWith('-') || line.startsWith('+')) {
      activeHunk ??= { hasCounts: false, oldRemaining: 0, newRemaining: 0, ops: [] }
      if (line.startsWith(' ')) {
        activeHunk.ops.push({ kind: ' ', text: line.slice(1) })
      } else if (line.startsWith('-')) {
        activeHunk.ops.push({ kind: '-', text: line.slice(1) })
      } else {
        activeHunk.ops.push({ kind: '+', text: line.slice(1) })
      }
    }
  }
  closeHunk()

  if (!sawTargetSection) return { known: false }
  if (sectionKind === 'delete') {
    return { known: true, oldContent, newContent: '' }
  }
  if (
    moveTarget !== undefined
    && (
      moveSourceTarget === undefined
      || !isTestFilePath(normalizePatchFilePath(moveSourceTarget))
      || !isTestFilePath(normalizePatchFilePath(moveTarget))
    )
  ) {
    return { known: true, oldContent, newContent: '' }
  }
  if (sectionKind === 'add') {
    return { known: true, oldContent, newContent: addedLines.join('\n') }
  }
  if (oldContent === undefined) return { known: false }
  const applied = applyParsedHunks(oldContent, hunks)
  if (applied === undefined) return { known: false }
  return { known: true, oldContent, newContent: applied }
}

/**
 * Reconstruct the candidate post-edit UTF-8 text of a target file before executing
 * `write`/`edit`/`multi_edit`/`str_replace_editor`/`delete_file`/`rename_file`/`move_file`/`copy_file`/`apply_patch`,
 * preserving CRLF/LF line endings and rejecting ambiguous or out-of-range edits fail-closed (`{ known: false }`).
 * @param toolName - Invoked mutation tool name.
 * @param args - Raw tool arguments.
 * @param absPath - Resolved workspace-contained absolute target path.
 * @returns Reconstructed `oldContent` and `newContent` when deterministic, otherwise `{ known: false }`.
 */
export function reconstructCandidateContent(
  toolName: string,
  args: unknown,
  absPath: string,
): { readonly known: true; readonly oldContent: string | undefined; readonly newContent: string } | { readonly known: false } {
  if (!isPlainRecord(args)) return { known: false }
  let oldContent: string | undefined
  try {
    if (existsSync(absPath)) {
      const stats = lstatSync(absPath)
      if (stats.isSymbolicLink() || !stats.isFile()) return { known: false }
      oldContent = readFileSync(absPath, 'utf8')
    }
  } catch {
    return { known: false }
  }

  const normalized = toolName.trim().toLowerCase()
  if (normalized === 'delete_file' || normalized === 'remove_file' || normalized === 'unlink') {
    return { known: true, oldContent, newContent: '' }
  }

  const isRenameOrMove = normalized === 'rename_file' || normalized === 'move_file' || normalized === 'rename' || normalized === 'mv'
  const isCopy = normalized === 'copy_file' || normalized === 'cp'
  if (isRenameOrMove || isCopy) {
    const srcRaw = args.old_path ?? args.oldPath ?? args.source ?? args.source_path ?? args.sourcePath ?? args.from ?? args.src
    const dstRaw = args.new_path
      ?? args.newPath
      ?? args.destination
      ?? args.destination_path
      ?? args.destinationPath
      ?? args.to
      ?? args.target
      ?? args.target_path
      ?? args.targetPath
      ?? args.dest
    if (typeof srcRaw !== 'string' || typeof dstRaw !== 'string') return { known: false }
    if (patchMatchesTargetPath(dstRaw, absPath)) {
      const srcAbs = resolveSiblingPathFromTarget(srcRaw, dstRaw, absPath)
      if (srcAbs === undefined) return { known: false }
      try {
        return { known: true, oldContent, newContent: readFileSync(srcAbs, 'utf8') }
      } catch {
        return { known: false }
      }
    }
    if (patchMatchesTargetPath(srcRaw, absPath)) {
      if (isCopy) return { known: true, oldContent, newContent: oldContent ?? '' }
      if (!isTestFilePath(srcRaw) || !isTestFilePath(dstRaw)) {
        return { known: true, oldContent, newContent: '' }
      }
      return { known: true, oldContent, newContent: oldContent ?? '' }
    }
    return { known: false }
  }

  if (normalized === 'apply_patch' || normalized === 'patch') {
    const patchText = args.patch ?? args.diff ?? args.input ?? args.text
    if (typeof patchText !== 'string') return { known: false }
    return reconstructPatchContent(patchText, oldContent, absPath)
  }

  if (normalized === 'write' || normalized === 'create_file' || normalized === 'replace_file') {
    const content = args.content ?? args.file_text
    if (typeof content !== 'string') return { known: false }
    return { known: true, oldContent, newContent: content }
  }

  if (normalized === 'edit') {
    if (oldContent === undefined) return { known: false }
    const oldText = args.old_string ?? args.oldText
    const newText = args.new_string ?? args.newText
    if (typeof oldText !== 'string' || typeof newText !== 'string') return { known: false }
    const next = applyStringReplace(oldContent, oldText, newText, args.replace_all === true)
    if (next === undefined) return { known: false }
    return { known: true, oldContent, newContent: next }
  }

  if (normalized === 'multi_edit' || normalized === 'multiedit') {
    if (oldContent === undefined || !Array.isArray(args.edits)) return { known: false }
    let next = oldContent
    for (const item of args.edits) {
      if (!isPlainRecord(item)) return { known: false }
      const oldText = item.old_string ?? item.oldText
      const newText = item.new_string ?? item.newText
      if (typeof oldText !== 'string' || typeof newText !== 'string') return { known: false }
      const updated = applyStringReplace(next, oldText, newText, item.replace_all === true)
      if (updated === undefined) return { known: false }
      next = updated
    }
    return { known: true, oldContent, newContent: next }
  }

  if (normalized === 'str_replace_editor') {
    const command = typeof args.command === 'string' ? args.command.trim().toLowerCase() : ''
    if (command === 'create') {
      const content = args.file_text ?? args.content
      if (typeof content !== 'string') return { known: false }
      return { known: true, oldContent, newContent: content }
    }
    if (command === 'str_replace') {
      if (oldContent === undefined) return { known: false }
      const oldText = args.old_str ?? args.old_string
      const newText = args.new_str ?? args.new_string
      if (typeof oldText !== 'string' || typeof newText !== 'string') return { known: false }
      const next = applyStringReplace(oldContent, oldText, newText, false)
      if (next === undefined) return { known: false }
      return { known: true, oldContent, newContent: next }
    }
    if (command === 'insert') {
      if (oldContent === undefined || typeof args.insert_line !== 'number' || typeof args.new_str !== 'string') {
        return { known: false }
      }
      const inserted = applyLineInsert(oldContent, args.insert_line, args.new_str)
      if (inserted === undefined) return { known: false }
      return { known: true, oldContent, newContent: inserted }
    }
  }

  return { known: false }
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
          const candidate = reconstructCandidateContent(exec.name, exec.arguments, resolved.absPath)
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
          const candidate = reconstructCandidateContent(exec.name, exec.arguments, resolved.absPath)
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

      if (!raw && resolved !== undefined && !resolved.throughSymlink && isTestFilePath(targetLabel)) {
        const candidate = reconstructCandidateContent(exec.name, exec.arguments, resolved.absPath)
        if (!candidate.known) {
          if (existsSync(resolved.absPath)) {
            const msg = confirmPrompt.locale === 'en'
              ? `Practice guard blocked unverified mutation "${exec.name}" on existing test file "${targetLabel}": `
                + 'use structured edit/write tools so test integrity can be verified.'
              : `自主实践保护已拦截对既有测试文件「${targetLabel}」的不可验证修改 "${exec.name}"：请改用结构化编辑工具以便校验测试完整性。`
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

/**
 * Register the `avenlo_practice_boundary` model-facing tool on `ctx.tools`.
 * @param ctx - Host context providing `tools`.
 * @param controller - Practice boundary controller.
 * @param lifetime - Plugin lifetime signal.
 * @returns Disposer removing the tool registration.
 */
export function registerPracticeBoundaryTool(
  ctx: Context,
  controller: PracticeBoundaryController,
  lifetime: AbortSignal,
): () => void {
  return ctx.tools.register(defineTool({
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
  }))
}
