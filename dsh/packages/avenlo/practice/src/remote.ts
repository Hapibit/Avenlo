/** Owner-only root Session status and user-confirmed practice release. */
import { lstat, readdir, readFile, realpath, stat } from 'node:fs/promises'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { SessionId } from '@deepseek-ai/dsh-session'
import { Remote, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import { evaluatePathProtection, findMatchingGlob } from './matcher.ts'
import { errnoCode, pickDefined } from './shared.ts'
import { inspectFileSlots } from './slots.ts'
import { isTopLevelBuildOutputDir, shouldSkipPracticeScanDir } from './snapshot.ts'
import { resolveOwningRootAgent, resolvePracticeWorkspaceRoot, type PracticeBoundaryController } from './tools.ts'
import type { PracticeBoundaryState, PracticeUiStatus, SlotInspectionSummary } from './types.ts'

const MAX_SLOT_SCAN_FILES = 200
const MAX_SLOT_SCAN_RESULTS = 50
const MAX_SLOT_SCAN_FILE_BYTES = 262_144

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Owner's live practice boundary status and confirmation entry. */
    avenloPracticeUi: PracticeUiRemote
  }
}

function publicStatus(state: PracticeBoundaryState, controller: PracticeBoundaryController): PracticeUiStatus {
  if (state.mode !== 'protected-core') return { active: false, protectedGlobs: [], updatedAt: null }
  const truncated = controller.truncatedProtectedCountForSession(state.sessionId)
  const turnLease = controller.activeTurnLease(state.sessionId)
  return {
    active: true,
    protectedGlobs: [...state.protectedGlobs],
    ...pickDefined({
      allowGlobs: state.allowGlobs.length > 0 ? [...state.allowGlobs] : undefined,
      truncatedProtectedCount: truncated > 0 ? truncated : undefined,
      turnLease,
    }),
    updatedAt: state.updatedAt ?? null,
  }
}

async function ownerPathRule(root: string, path: string): Promise<string> {
  const input = path.trim()
  if (input.length === 0) throw new Error('practice: 请输入有效的相对路径或通配符规则。')
  const absolute = isAbsolute(input)
  if (!absolute && /[*?{}]/u.test(input)) return input

  let canonicalTarget: string
  try {
    canonicalTarget = await realpath(resolve(root, input))
  } catch (error) {
    // A relative literal can still name a file the owner intends to create.
    if (!absolute && !/[\\/]$/u.test(input) && errnoCode(error) === 'ENOENT') return input
    throw error
  }
  const canonicalRoot = await realpath(root)
  const workspacePath = relative(canonicalRoot, canonicalTarget).split(sep).join('/')
  if (isAbsolute(workspacePath) || workspacePath === '..' || workspacePath.startsWith('../')) {
    throw new Error('practice: 请选择当前工作区内的目录。')
  }
  if (/[*?{}]/u.test(workspacePath)) throw new Error('practice: 所选目录名称不能作为安全的保护规则。')
  if ((await stat(canonicalTarget)).isDirectory()) return workspacePath === '' ? '**' : `${workspacePath}/**`
  if (absolute) throw new Error('practice: 请选择有效的文件夹。')
  return workspacePath
}

function toSlotSummary(filePath: string, inspection: ReturnType<typeof inspectFileSlots>): SlotInspectionSummary {
  return {
    filePath,
    hasMarkers: inspection.hasMarkers,
    humanSlotIds: inspection.humanSlots.map(slot => slot.id),
    aiSlotIds: inspection.aiSlots.map(slot => slot.id),
    malformed: inspection.malformed,
  }
}

/** Projects only the current root's protection data and routes release through existing confirmation. */
export class PracticeUiRemote extends TypertRemoteService {
  /**
   * @param ctx - Practice Host plugin context.
   * @param controller - Owning root boundary controller.
   * @param lifetime - Plugin shutdown signal.
   */
  constructor(ctx: Context, private readonly controller: PracticeBoundaryController, private readonly lifetime: AbortSignal) {
    super(ctx, 'avenloPracticeUi', { namespace: 'avenloPractice' })
  }

  private owner(signal: AbortSignal): AbortSignal {
    if (this.ctx.invocation?.peer.principal.kind !== 'owner') throw new Error('Practice status requires the owner')
    const combined = AbortSignal.any([this.lifetime, signal])
    combined.throwIfAborted()
    return combined
  }

  private rootId(sessionId: string): SessionId {
    const id = SessionId(sessionId)
    const agents = this.ctx.get('agents')
    const agent = agents?.get(id)
    const session = agent?.session ?? this.ctx.get('sessions')?.get(id)
    if (session === undefined || session.header.origin === 'subagent'
      || (agent !== undefined && resolveOwningRootAgent(this.ctx, agent) !== agent)) {
      throw new Error('Practice status requires an open root Session')
    }
    return id
  }

  private liveRoot(sessionId: string, verb: string): { readonly id: SessionId; readonly agent: Agent } {
    const id = this.rootId(sessionId)
    const agents = this.ctx.get('agents')
    const agent = agents?.get(id)
    if (agent === undefined || !agents?.roots().includes(agent)) {
      throw new Error(`Practice ${verb} requires a live root Session`)
    }
    return { id, agent }
  }

  /**
   * Subscribe to protection status updates for an open root Session.
   * @param sessionId - Target open root Session identifier.
   * @param signal - Stream cancellation signal.
   * @returns Async iterable yielding the initial and updated {@link PracticeUiStatus} snapshots.
   */
  @Remote({ mode: 'stream' })
  async *watchStatus(sessionId: string, signal: AbortSignal): AsyncIterable<PracticeUiStatus> {
    const combined = this.owner(signal)
    const id = this.rootId(sessionId)
    const cancelled = () => combined.aborted
    let revision = 0
    let wake: (() => void) | undefined
    const abort = () => { wake?.() }
    const unsubscribe = this.controller.subscribeBoundary(id, () => { revision++; wake?.() })
    combined.addEventListener('abort', abort, { once: true })
    try {
      while (!cancelled()) {
        this.rootId(sessionId)
        const seen = revision
        yield publicStatus(this.controller.boundaryForSession(id), this.controller)
        if (!cancelled() && seen === revision) await new Promise<void>((resolve) => { wake = resolve })
        wake = undefined
      }
    } finally {
      combined.removeEventListener('abort', abort)
      unsubscribe()
    }
  }

  /**
   * Enable or update practice path protection rules for a live root Session.
   * @param sessionId - Target live root Session identifier.
   * @param protectedGlobs - Workspace-relative paths or glob patterns to protect.
   * @param allowGlobs - Optional explicit allowlist globs exempted from protection.
   * @param signal - Request cancellation signal.
   * @returns Updated {@link PracticeUiStatus} snapshot.
   */
  @Remote
  async protect(
    sessionId: string, protectedGlobs: string[], allowGlobs: string[] | undefined, signal: AbortSignal,
  ): Promise<PracticeUiStatus> {
    const combined = this.owner(signal)
    const { id, agent } = this.liveRoot(sessionId, 'protection')
    const workspaceRoot = resolvePracticeWorkspaceRoot(this.ctx, id)
    if (workspaceRoot === undefined) {
      throw new Error('practice: 当前会话没有可用的工作区目录，无法设置保护路径')
    }
    const rules = await Promise.all(protectedGlobs.map(path => ownerPathRule(workspaceRoot, path)))
    combined.throwIfAborted()
    return publicStatus(
      await this.controller.protect(agent, { protectedGlobs: rules, ...pickDefined({ allowGlobs }) }, combined, 'owner-ui'),
      this.controller,
    )
  }

  /**
   * Clear practice protection after the standard release check matching `expectedUpdatedAt`.
   * @param sessionId - Target live root Session identifier.
   * @param expectedUpdatedAt - Optimistic concurrency timestamp shown in the owner UI.
   * @param signal - Request cancellation signal.
   * @returns Updated {@link PracticeUiStatus} snapshot.
   */
  @Remote
  async clear(sessionId: string, expectedUpdatedAt: string, signal: AbortSignal): Promise<PracticeUiStatus> {
    const combined = this.owner(signal)
    const { agent } = this.liveRoot(sessionId, 'release')
    return publicStatus(await this.controller.clear(agent, combined, expectedUpdatedAt), this.controller)
  }

  /**
   * Directly clear practice protection from the owner UI matching `expectedUpdatedAt`.
   * @param sessionId - Target live root Session identifier.
   * @param expectedUpdatedAt - Optimistic concurrency timestamp shown in the owner UI.
   * @param signal - Request cancellation signal.
   * @returns Updated {@link PracticeUiStatus} snapshot.
   */
  @Remote
  async clearDirect(sessionId: string, expectedUpdatedAt: string, signal: AbortSignal): Promise<PracticeUiStatus> {
    const combined = this.owner(signal)
    const { agent } = this.liveRoot(sessionId, 'release')
    return publicStatus(await this.controller.clearDirect(agent, combined, expectedUpdatedAt), this.controller)
  }

  /**
   * Add a workspace-relative allowlist path or glob under the active protection boundary.
   * @param sessionId - Target live root Session identifier.
   * @param pathOrGlob - Workspace-relative file, directory, or glob rule to allow.
   * @param expectedUpdatedAt - Optimistic concurrency timestamp shown in the owner UI.
   * @param signal - Request cancellation signal.
   * @returns Updated {@link PracticeUiStatus} snapshot.
   */
  @Remote
  async grantAllowPath(
    sessionId: string, pathOrGlob: string, expectedUpdatedAt: string, signal: AbortSignal,
  ): Promise<PracticeUiStatus> {
    const combined = this.owner(signal)
    const { id, agent } = this.liveRoot(sessionId, 'allow-path')
    const workspaceRoot = resolvePracticeWorkspaceRoot(this.ctx, id)
    if (workspaceRoot === undefined) {
      throw new Error('practice: 当前会话没有可用的工作区目录，无法添加放行路径。')
    }
    const rule = await ownerPathRule(workspaceRoot, pathOrGlob)
    combined.throwIfAborted()
    return publicStatus(await this.controller.grantAllowPath(agent, rule, combined, expectedUpdatedAt), this.controller)
  }

  /**
   * Inspect collaboration slot markers inside one regular workspace file.
   * @param sessionId - Target open root Session identifier.
   * @param filePath - Workspace-relative path of the file to inspect.
   * @param signal - Request cancellation signal.
   * @returns Slot inspection summary for the requested file.
   */
  @Remote
  async inspectSlots(sessionId: string, filePath: string, signal: AbortSignal): Promise<SlotInspectionSummary> {
    const combined = this.owner(signal)
    const id = this.rootId(sessionId)
    const workspaceRoot = resolvePracticeWorkspaceRoot(this.ctx, id)
    if (workspaceRoot === undefined) throw new Error('practice: 当前会话没有可用的工作区目录，无法检查协作槽位。')
    const trimmed = filePath.trim()
    if (trimmed.length === 0) throw new Error('practice: 请指定工作区相对文件路径。')
    const canonicalRoot = await realpath(workspaceRoot)
    const target = resolve(canonicalRoot, trimmed)
    const rel = relative(canonicalRoot, target).split(sep).join('/')
    if (isAbsolute(rel) || rel === '..' || rel.startsWith('../')) throw new Error('practice: 目标文件超出当前工作区范围。')
    combined.throwIfAborted()
    try {
      const targetStat = await lstat(target)
      if (targetStat.isSymbolicLink() || !targetStat.isFile()) throw new Error('practice: 仅支持检查工作区内的普通文件。')
      if (targetStat.size > 1_048_576) throw new Error('practice: 目标文件超过 1 MiB 槽位检查上限。')
      const canonicalFile = await realpath(target)
      const canonicalRel = relative(canonicalRoot, canonicalFile).split(sep).join('/')
      if (isAbsolute(canonicalRel) || canonicalRel === '..' || canonicalRel.startsWith('../')) {
        throw new Error('practice: 目标文件超出当前工作区范围。')
      }
      return toSlotSummary(canonicalRel, inspectFileSlots(await readFile(canonicalFile, 'utf8'), { filePath: canonicalRel }))
    } catch (error: unknown) {
      if (errnoCode(error) === 'ENOENT') return { filePath: rel, hasMarkers: false, humanSlotIds: [], aiSlotIds: [], malformed: [] }
      throw error
    }
  }

  /**
   * Revoke any active turn-scoped write lease for the live root Session.
   * @param sessionId - Target live root Session identifier.
   * @param signal - Request cancellation signal.
   * @returns Updated {@link PracticeUiStatus} snapshot.
   */
  @Remote
  async revokeTurnLease(sessionId: string, signal: AbortSignal): Promise<PracticeUiStatus> {
    const combined = this.owner(signal)
    const { agent } = this.liveRoot(sessionId, 'lease revocation')
    return publicStatus(await this.controller.revokeTurnLease(agent, combined), this.controller)
  }

  /**
   * Scan protected workspace files for human-owned or malformed collaboration slot markers.
   * @param sessionId - Target open root Session identifier.
   * @param signal - Request cancellation signal.
   * @returns Sorted summaries of protected files containing human or malformed slots.
   */
  @Remote
  async listProtectedSlots(sessionId: string, signal: AbortSignal): Promise<SlotInspectionSummary[]> {
    const combined = this.owner(signal)
    const id = this.rootId(sessionId)
    const state = this.controller.boundaryForSession(id)
    if (state.mode !== 'protected-core') return []
    const workspaceRoot = resolvePracticeWorkspaceRoot(this.ctx, id)
    if (workspaceRoot === undefined) return []
    const canonicalRoot = await realpath(workspaceRoot).catch(() => undefined)
    if (canonicalRoot === undefined) return []

    const isRelProtected = (relPosix: string): boolean => {
      const clean = relPosix.replaceAll('\\', '/').replace(/^(?:\.\/)+/u, '').replace(/^\/+/u, '')
      if (clean.length === 0) return false
      if (/[*?{}]/u.test(clean)) {
        return evaluatePathProtection(clean, canonicalRoot, state.protectedGlobs, state.allowGlobs).protected
      }
      return findMatchingGlob(clean, state.allowGlobs) === undefined
        && findMatchingGlob(clean, state.protectedGlobs) !== undefined
    }

    const summaries: SlotInspectionSummary[] = []
    const queue: Array<{ readonly absDir: string; readonly relDir: string }> = [{ absDir: canonicalRoot, relDir: '' }]
    let scannedFiles = 0
    while (queue.length > 0 && scannedFiles < MAX_SLOT_SCAN_FILES && summaries.length < MAX_SLOT_SCAN_RESULTS) {
      combined.throwIfAborted()
      const current = queue.shift()
      if (current === undefined) break
      const entries = await readdir(current.absDir, { withFileTypes: true }).catch(() => undefined)
      if (entries === undefined) continue
      entries.sort((a, b) => a.name.localeCompare(b.name))
      const deferredBuildDirs: Array<{ readonly absDir: string; readonly relDir: string }> = []
      for (const entry of entries) {
        if (scannedFiles >= MAX_SLOT_SCAN_FILES || summaries.length >= MAX_SLOT_SCAN_RESULTS) break
        combined.throwIfAborted()
        if (entry.isSymbolicLink()) continue
        const fullPath = join(current.absDir, entry.name)
        const relPosix = current.relDir.length === 0 ? entry.name : `${current.relDir}/${entry.name}`
        let isDir = entry.isDirectory()
        let isFile = entry.isFile()
        let stats: Awaited<ReturnType<typeof lstat>> | undefined
        if (!isDir && !isFile) {
          stats = await lstat(fullPath).catch(() => undefined)
          if (stats === undefined || stats.isSymbolicLink()) continue
          isDir = stats.isDirectory()
          isFile = stats.isFile()
        }
        if (isDir) {
          if (!shouldSkipPracticeScanDir(entry.name, relPosix, state.protectedGlobs)) {
            if (isTopLevelBuildOutputDir(entry.name, relPosix)) {
              deferredBuildDirs.push({ absDir: fullPath, relDir: relPosix })
            } else {
              queue.push({ absDir: fullPath, relDir: relPosix })
            }
          }
          continue
        }
        if (!isFile || !isRelProtected(relPosix)) continue
        stats ??= await lstat(fullPath).catch(() => undefined)
        if (stats === undefined || stats.isSymbolicLink() || !stats.isFile() || stats.size > MAX_SLOT_SCAN_FILE_BYTES) continue
        scannedFiles += 1
        const bytes = await readFile(fullPath).catch(() => undefined)
        if (bytes === undefined || bytes.includes(0)) continue
        const inspection = inspectFileSlots(bytes.toString('utf8'), { filePath: relPosix })
        if (inspection.humanSlots.length > 0 || inspection.malformed.length > 0) {
          summaries.push(toSlotSummary(relPosix, inspection))
        }
      }
      queue.push(...deferredBuildDirs)
    }
    return summaries.sort((a, b) => a.filePath.localeCompare(b.filePath))
  }
}
