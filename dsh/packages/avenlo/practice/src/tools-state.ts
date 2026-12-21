/**
 * Session-scoped `avenlo-practice` `pluginState` registry, bounded snapshot fitting,
 * root-agent/session lineage resolvers, and workspace working-directory helpers.
 *
 * @module @deepseek-ai/dsh-avenlo-practice/tools-state
 */

import { isAbsolute } from 'node:path'
import type { Context, Fiber } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { DomainHandle } from '@deepseek-ai/dsh-plugin-state'
import type { Session } from '@deepseek-ai/dsh-session'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type {} from '@deepseek-ai/dsh-session-projection'
import type {} from '@deepseek-ai/dsh-working-directory'
import type {} from '@deepseek-ai/dsh-workspace'
import { debugPracticeFallback, isPlainRecord, lruSet, pickDefined } from './shared.ts'
import { PRACTICE_GUIDANCE_NOTE, PRACTICE_MAX_BYTES, PRACTICE_STATE_DOMAIN, PracticeError } from './types.ts'
import type { PracticeBoundaryState, PracticePluginStateSnapshot, PracticeScaffoldingProjection } from './types.ts'

export { isPlainRecord }
type DomainJsonValue = Parameters<DomainHandle['write']>[0]

export const MAX_NOTE_CODEPOINTS = 240

export function truncateCodepoints(text: string, maxCodepoints: number): string {
  const chars = Array.from(text)
  if (chars.length <= maxCodepoints) return text
  if (maxCodepoints <= 1) return chars.slice(0, Math.max(0, maxCodepoints)).join('')
  return `${chars.slice(0, maxCodepoints - 1).join('')}…`
}

function snapshotToJson(snapshot: PracticePluginStateSnapshot): DomainJsonValue {
  return {
    mode: snapshot.mode,
    protectedGlobs: [...snapshot.protectedGlobs],
    allowGlobs: [...snapshot.allowGlobs],
    ...pickDefined({
      truncatedAllowCount: snapshot.truncatedAllowCount,
      truncatedProtectedCount: snapshot.truncatedProtectedCount,
      turnLease: snapshot.turnLease === undefined ? undefined : { active: true },
      note: snapshot.note,
      scaffolding: snapshot.scaffolding === undefined ? undefined : {
        tier: snapshot.scaffolding.tier,
        tierKind: snapshot.scaffolding.tierKind,
        blocker: snapshot.scaffolding.blocker,
        consecutiveFailures: snapshot.scaffolding.consecutiveFailures,
        diagnosticPrompt: snapshot.scaffolding.diagnosticPrompt,
      },
    }),
    guidance: snapshot.guidance,
  }
}

function measureEnvelopeBytes(sessionId: SessionId, snapshot: PracticePluginStateSnapshot): number {
  return Buffer.byteLength(
    JSON.stringify({ domain: PRACTICE_STATE_DOMAIN, scope: { kind: 'session', id: sessionId }, value: snapshotToJson(snapshot) }),
    'utf8',
  )
}

/** Fit an active `'protected-core'` boundary into a lossless JSON snapshot within `maxBytes`. */
export function fitPracticeSnapshot(
  sessionId: SessionId,
  state: PracticeBoundaryState,
  maxBytes: number = PRACTICE_MAX_BYTES,
  turnLease?: { readonly active: boolean; readonly expiresAt?: number },
  scaffolding?: PracticeScaffoldingProjection,
): PracticePluginStateSnapshot {
  const budget = Math.min(PRACTICE_MAX_BYTES, Math.max(512, Math.trunc(maxBytes)))
  let protectedGlobs = [...state.protectedGlobs]
  let allowGlobs = [...state.allowGlobs]
  let truncatedAllowCount = 0
  let truncatedProtectedCount = 0
  let note = state.note === undefined || state.note.trim() === '' ? undefined : truncateCodepoints(state.note.trim(), MAX_NOTE_CODEPOINTS)
  let boundedScaffolding: PracticeScaffoldingProjection | undefined = scaffolding === undefined
    ? undefined
    : { ...scaffolding, diagnosticPrompt: truncateCodepoints(scaffolding.diagnosticPrompt.trim(), 160) }

  const build = (): PracticePluginStateSnapshot => ({
    mode: 'protected-core',
    protectedGlobs,
    allowGlobs,
    ...pickDefined({
      truncatedAllowCount: truncatedAllowCount > 0 ? truncatedAllowCount : undefined,
      truncatedProtectedCount: truncatedProtectedCount > 0 ? truncatedProtectedCount : undefined,
      turnLease: turnLease?.active === true ? ({ active: true as const }) : undefined,
      note,
      scaffolding: boundedScaffolding,
    }),
    guidance: PRACTICE_GUIDANCE_NOTE,
  })

  let candidate = build()
  while (measureEnvelopeBytes(sessionId, candidate) > budget && note !== undefined) {
    const chars = Array.from(note)
    note = chars.length <= 24 ? undefined : truncateCodepoints(note, Math.floor(chars.length * 0.6))
    candidate = build()
  }
  if (measureEnvelopeBytes(sessionId, candidate) > budget && boundedScaffolding !== undefined) {
    boundedScaffolding = undefined
    candidate = build()
  }
  while (measureEnvelopeBytes(sessionId, candidate) > budget && allowGlobs.length > 0) {
    allowGlobs = allowGlobs.slice(0, -1)
    truncatedAllowCount += 1
    candidate = build()
  }
  while (measureEnvelopeBytes(sessionId, candidate) > budget && protectedGlobs.length > 1) {
    protectedGlobs = protectedGlobs.slice(0, -1)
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

/** Owns per-session `avenlo-practice` `pluginState` child fibers and handles. */
export class PracticeStateRegistry {
  private readonly entries = new Map<SessionId, SessionDomainEntry>()
  private readonly lastSerialized = new Map<SessionId, string>()
  private readonly queues = new Map<SessionId, Promise<void>>()
  private disposed = false
  private readonly maxBytes: number

  constructor(private readonly ctx: Context, maxBytes: number = PRACTICE_MAX_BYTES) {
    this.maxBytes = Math.min(PRACTICE_MAX_BYTES, Math.max(512, Math.trunc(maxBytes)))
  }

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
            scope: { kind: 'session', id: sessionId }, maxBytes, inheritToSubagents: true,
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

  async syncProtected(
    state: PracticeBoundaryState,
    turnLease?: { readonly active: boolean; readonly expiresAt?: number },
    scaffolding?: PracticeScaffoldingProjection,
  ): Promise<PracticePluginStateSnapshot> {
    const snapshot = fitPracticeSnapshot(state.sessionId, state, this.maxBytes, turnLease, scaffolding)
    await this.attach(state.sessionId)
    const entry = this.entries.get(state.sessionId)
    if (entry !== undefined) {
      const payload = snapshotToJson(snapshot)
      const serialized = JSON.stringify(payload)
      if (this.lastSerialized.get(state.sessionId) !== serialized) {
        entry.handle.write(payload)
        this.lastSerialized.set(state.sessionId, serialized)
      }
    }
    return snapshot
  }

  get configuredMaxBytes(): number { return this.maxBytes }

  clear(sessionId: SessionId): void {
    this.lastSerialized.delete(sessionId)
    const entry = this.entries.get(sessionId)
    if (entry === undefined) return
    try { entry.handle.clear() } catch (error: unknown) {
      // Host teardown can unload the underlying domain handle concurrently.
      debugPracticeFallback(this.ctx, 'practice: domain handle clear after unload (%s)', error)
    }
  }

  async detach(sessionId: SessionId): Promise<void> {
    this.clear(sessionId)
    await this.runSerially(sessionId, async () => {
      const entry = this.entries.get(sessionId)
      if (entry === undefined) return
      this.entries.delete(sessionId)
      try { entry.handle.clear() } catch (error: unknown) {
        // Host teardown can unload the underlying domain handle concurrently.
        debugPracticeFallback(this.ctx, 'practice: domain handle detach clear after unload (%s)', error)
      }
      await entry.fiber.dispose()
      while (entry.fiber.inertia !== undefined) await entry.fiber.inertia
    })
  }

  async dispose(): Promise<void> {
    this.disposed = true
    const sessionIds = new Set<SessionId>([...this.entries.keys(), ...this.queues.keys()])
    await Promise.all([...sessionIds].map(sessionId => this.detach(sessionId)))
  }

  private isDisposed(): boolean { return this.disposed }

  private async runSerially(sessionId: SessionId, task: () => Promise<void>): Promise<void> {
    const previous = this.queues.get(sessionId) ?? Promise.resolve()
    const current = previous.then(task, task)
    this.queues.set(sessionId, current)
    try { await current } finally {
      if (this.queues.get(sessionId) === current) this.queues.delete(sessionId)
    }
  }
}

const MAX_LINEAGE_DEPTH = 16
const MAX_RECORDED_LINEAGE_LINKS = 1024
const recordedParentLinksByCtx = new WeakMap<Context, Map<SessionId, SessionId>>()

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
    if (owner !== undefined) { current = owner; continue }
    let cursorSession: Session | undefined = current.session
    while (cursorSession !== undefined && cursorSession.header.origin === 'subagent' && cursorSession.header.parentSession !== undefined) {
      if (visitedSessionIds.has(cursorSession.id)) break
      visitedSessionIds.add(cursorSession.id)
      const parentId: SessionId = cursorSession.header.parentSession
      const parentAgent = agents.get(parentId)
      if (parentAgent !== undefined) { current = parentAgent; break }
      cursorSession = sessions?.get(parentId)
    }
    if (cursorSession !== current.session && agents.get(current.id) === current && !seen.has(current)) continue
    return current
  }
  return current
}

function parentLinkMap(ctx: Context): Map<SessionId, SessionId> {
  const key = ctx.root
  let map = recordedParentLinksByCtx.get(key)
  if (map === undefined) {
    map = new Map<SessionId, SessionId>()
    recordedParentLinksByCtx.set(key, map)
  }
  return map
}

export function recordSubagentLineage(ctx: Context, session: Session): void {
  if (session.header.origin !== 'subagent' || session.header.parentSession === undefined) return
  lruSet(parentLinkMap(ctx), MAX_RECORDED_LINEAGE_LINKS, session.id, session.header.parentSession)
}

export interface OwningRootLineage {
  readonly rootSessionId: SessionId
  readonly verified: boolean
}

export function resolveAncestorLineage(ctx: Context, startSession: Session, caller?: Agent): OwningRootLineage {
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
    if (visited.has(currentId)) return { rootSessionId: currentId, verified: false }
    visited.add(currentId)
    if (currentSession !== undefined) recordSubagentLineage(ctx, currentSession)
    const parentId: SessionId | undefined = (currentSession?.header.origin === 'subagent'
      ? currentSession.header.parentSession
      : undefined) ?? recordedLinks.get(currentId)
    if (parentId === undefined) {
      const verified = startedAsSubagent
        ? currentSession !== undefined && currentSession.header.origin !== 'subagent'
          && (agents === undefined || agents.get(currentId) !== undefined || sessions?.get(currentId) !== undefined)
        : currentSession !== undefined && currentSession.header.origin !== 'subagent'
      return { rootSessionId: currentId, verified }
    }
    const parentAgent: Agent | undefined = agents?.get(parentId)
    if (parentAgent !== undefined) {
      recordSubagentLineage(ctx, parentAgent.session)
      const resolved: Agent = resolveOwningRootAgent(ctx, parentAgent) ?? parentAgent
      currentId = resolved.session.id
      currentSession = resolved.session
      continue
    }
    currentId = parentId
    currentSession = sessions?.get(parentId)
  }
  return { rootSessionId: currentId, verified: false }
}

export function resolveOwningRootLineage(ctx: Context, caller: Agent): OwningRootLineage {
  return resolveAncestorLineage(ctx, caller.session, caller)
}

export function resolveOwningRootSessionId(ctx: Context, caller: Agent): SessionId {
  return resolveAncestorLineage(ctx, caller.session, caller).rootSessionId
}

export function isDirectLiveRootAgent(ctx: Context, caller: Agent | undefined): caller is Agent {
  const agents = ctx.get('agents')
  if (caller === undefined || (agents !== undefined && agents.get(caller.id) !== caller)) return false
  return resolveOwningRootAgent(ctx, caller) === caller
    && caller.session.header.origin !== 'subagent'
    && (agents === undefined || agents.roots().includes(caller))
}

export function assertDirectLiveRootAgent(ctx: Context, caller: Agent | undefined): Agent {
  const agents = ctx.get('agents')
  if (caller === undefined || (agents !== undefined && agents.get(caller.id) !== caller)) {
    throw new PracticeError('CALLER_NOT_LIVE', 'practice: 调用方不是当前存活的会话 Agent')
  }
  if (resolveOwningRootAgent(ctx, caller) !== caller
    || caller.session.header.origin === 'subagent'
    || (agents !== undefined && !agents.roots().includes(caller))) {
    throw new PracticeError(
      'SUBAGENT_DENIED',
      'practice: 委托子任务（subagent/workflow）继承所属主会话边界，无权自行修改或解除实践保护范围',
    )
  }
  return caller
}

export function resolveAgentWorkingDirectory(ctx: Context, agent: Agent): string | undefined {
  const projected = ctx.get('sessionProjections')?.stateOf(agent.session, 'workingDirectory')
  if (typeof projected === 'string' && projected.trim().length > 0) return projected
  const fromService = ctx.get('workingDirectory')?.get(agent.session)
  if (typeof fromService === 'string' && fromService.trim().length > 0) return fromService
  if (typeof agent.session.header.cwd === 'string' && agent.session.header.cwd.trim().length > 0) return agent.session.header.cwd
  const workspace = ctx.get('workspaceRegistry')?.list().find(item => item.sessionIds.includes(agent.session.id))
  return workspace !== undefined && workspace.path.trim().length > 0 ? workspace.path : undefined
}

export function resolvePracticeWorkspaceRoot(ctx: Context, rootSessionId: SessionId): string | undefined {
  const session = ctx.get('agents')?.get(rootSessionId)?.session ?? ctx.get('sessions')?.get(rootSessionId)
  if (session?.header.origin === 'subagent') return undefined
  const initialDirectory = session?.header.cwd
  if (initialDirectory !== undefined && isAbsolute(initialDirectory)) return initialDirectory
  const workspaces = ctx.get('workspaceRegistry')?.list().filter(item => item.sessionIds.includes(rootSessionId))
  const path = workspaces?.length === 1 ? workspaces[0]?.path : undefined
  return path !== undefined && isAbsolute(path) ? path : undefined
}
