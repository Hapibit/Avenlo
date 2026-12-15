/** Owner-only root Session status and user-confirmed practice release. */
import { lstat, readdir, readFile, realpath, stat } from 'node:fs/promises'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { SessionId } from '@deepseek-ai/dsh-session'
import { Remote, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import { evaluatePathProtection, compileGlob } from './matcher.ts'
import { inspectFileSlots } from './slots.ts'
import { resolveOwningRootAgent, resolvePracticeWorkspaceRoot, type PracticeBoundaryController } from './tools.ts'
import type { PracticeBoundaryState, PracticeUiStatus, SlotInspectionSummary } from './types.ts'

const SLOT_SCAN_SKIP_DIRS = new Set([
  '.git', 'node_modules', 'dist', '.next', '.vite', 'coverage',
  'target', 'build', 'out', '.turbo', '.cache', '__pycache__',
  '.venv', 'venv', '.pytest_cache', '.mypy_cache', '.gradle',
  '.nuxt', '.svelte-kit', '.parcel-cache', '.tox',
])
const MAX_SLOT_SCAN_FILES = 200
const MAX_SLOT_SCAN_RESULTS = 50
const MAX_SLOT_SCAN_FILE_BYTES = 262_144
interface ProtectedDirPrefixRule {
  readonly dirPrefix: string
  readonly allowsNestedBelowPrefix: boolean
}

function buildProtectedDirPrefixRules(protectedGlobs: readonly string[]): readonly ProtectedDirPrefixRule[] {
  const caseInsensitive = process.platform === 'win32'
  const rules: ProtectedDirPrefixRule[] = []
  for (const rawGlob of protectedGlobs) {
    const clean = rawGlob.trim().replaceAll('\\', '/')
      .replace(/^(?:\.\/)+/u, '')
      .replace(/^\/+/u, '')
    if (clean.length === 0) continue
    const segments = clean.split('/').filter(Boolean)
    let firstWildcard = -1
    for (let i = 0; i < segments.length; i += 1) {
      const seg = segments[i]
      if (seg !== undefined && /[*?{}]/u.test(seg)) {
        firstWildcard = i
        break
      }
    }
    const literalSegments = firstWildcard === -1
      ? segments.slice(0, -1)
      : segments.slice(0, firstWildcard)
    const dirPrefixRaw = literalSegments.join('/')
    const dirPrefix = caseInsensitive ? dirPrefixRaw.toLowerCase() : dirPrefixRaw
    const remainder = firstWildcard === -1 ? '' : segments.slice(firstWildcard).join('/')
    const allowsNestedBelowPrefix = remainder.includes('**')
      || remainder.includes('/')
      || remainder.includes('{')
    rules.push({ dirPrefix, allowsNestedBelowPrefix })
  }
  return rules
}

function shouldDescendProtectedDir(
  relDirPosix: string,
  rules: readonly ProtectedDirPrefixRule[],
): boolean {
  if (rules.length === 0) return false
  const candidate = process.platform === 'win32' ? relDirPosix.toLowerCase() : relDirPosix
  for (const rule of rules) {
    if (rule.dirPrefix.length === 0) {
      if (rule.allowsNestedBelowPrefix) return true
      continue
    }
    if (rule.dirPrefix === candidate || rule.dirPrefix.startsWith(`${candidate}/`)) {
      return true
    }
    if (rule.allowsNestedBelowPrefix && candidate.startsWith(`${rule.dirPrefix}/`)) {
      return true
    }
  }
  return false
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Owner's live practice boundary status and confirmation entry. */
    avenloPracticeUi: PracticeUiRemote
  }
}

function publicStatus(state: PracticeBoundaryState, controller: PracticeBoundaryController): PracticeUiStatus {
  const active = state.mode === 'protected-core'
  if (!active) return { active: false, protectedGlobs: [], updatedAt: null }
  const truncated = controller.truncatedProtectedCountForSession(state.sessionId)
  const turnLease = controller.activeTurnLease(state.sessionId)
  return {
    active: true,
    protectedGlobs: [...state.protectedGlobs],
    ...(state.allowGlobs.length > 0 ? { allowGlobs: [...state.allowGlobs] } : {}),
    ...(truncated > 0 ? { truncatedProtectedCount: truncated } : {}),
    ...(turnLease !== undefined ? { turnLease } : {}),
    updatedAt: state.updatedAt ?? null,
  }
}

async function ownerPathRule(root: string, path: string): Promise<string> {
  const input = path.trim()
  if (input.length === 0) throw new Error('practice: 请输入有效的相对路径或通配符规则。')
  const absolute = isAbsolute(input)
  if (!absolute && /[*?{}]/u.test(input)) return input

  const target = resolve(root, input)
  let canonicalTarget: string
  try {
    canonicalTarget = await realpath(target)
  } catch (error) {
    // A relative literal can still name a file the owner intends to create.
    if (!absolute && !/[\\/]$/u.test(input) && typeof error === 'object' && error !== null
      && 'code' in error && error.code === 'ENOENT') return input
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

  /**
   * Stream the committed practice boundary for an open root Session.
   * @param sessionId - Exact root Session selected by the owner.
   * @param signal - Subscription cancellation signal.
   * @returns Initial state and subsequent committed updates until cancellation.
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
   * Activate or tighten the visible root Session's protection directly from the owner UI.
   * Initial activation does not require a model turn; relaxing an active boundary still
   * goes through the controller's existing user-confirmation path.
   * @param sessionId - Exact live root Session selected by the owner.
   * @param protectedGlobs - Selected workspace directories, relative files, or relative globs the user keeps for themself.
   * @param allowGlobs - Optional workspace-relative paths or globs AI may still edit.
   * @param signal - Request and confirmation cancellation signal.
   * @returns The committed protection status.
   */
  @Remote
  async protect(
    sessionId: string,
    protectedGlobs: string[],
    allowGlobs: string[] | undefined,
    signal: AbortSignal,
  ): Promise<PracticeUiStatus> {
    const combined = this.owner(signal)
    const id = this.rootId(sessionId)
    const agents = this.ctx.get('agents')
    const agent = agents?.get(id)
    if (agent === undefined || !agents?.roots().includes(agent)) {
      throw new Error('Practice protection requires a live root Session')
    }
    const workspaceRoot = resolvePracticeWorkspaceRoot(this.ctx, id)
    if (workspaceRoot === undefined) {
      throw new Error('practice: 当前会话没有可用的工作区目录，无法设置保护路径')
    }
    const rules = await Promise.all(protectedGlobs.map(path => ownerPathRule(workspaceRoot, path)))
    combined.throwIfAborted()
    return publicStatus(await this.controller.protect(agent, {
      protectedGlobs: rules,
      ...(allowGlobs === undefined ? {} : { allowGlobs }),
    }, combined, 'owner-ui'), this.controller)
  }

  /**
   * Ask the owner to confirm release of the exact visible active boundary.
   * @param sessionId - Exact live root Session selected by the owner.
   * @param expectedUpdatedAt - Protection version shown in the header before clicking release.
   * @param signal - Request and confirmation cancellation signal.
   * @returns The committed status after user confirmation.
   */
  @Remote
  async clear(sessionId: string, expectedUpdatedAt: string, signal: AbortSignal): Promise<PracticeUiStatus> {
    const combined = this.owner(signal)
    const id = this.rootId(sessionId)
    const agents = this.ctx.get('agents')
    const agent = agents?.get(id)
    if (agent === undefined || !agents?.roots().includes(agent)) throw new Error('Practice release requires a live root Session')
    return publicStatus(await this.controller.clear(agent, combined, expectedUpdatedAt), this.controller)
  }

  /**
   * Directly release the visible active boundary on an explicit owner-UI click without a second prompt.
   * @param sessionId - Exact live root Session selected by the owner.
   * @param expectedUpdatedAt - Protection version currently displayed in the owner UI.
   * @param signal - Cancellation signal.
   * @returns The committed `'free'` protection status.
   */
  @Remote
  async clearDirect(sessionId: string, expectedUpdatedAt: string, signal: AbortSignal): Promise<PracticeUiStatus> {
    const combined = this.owner(signal)
    const id = this.rootId(sessionId)
    const agents = this.ctx.get('agents')
    const agent = agents?.get(id)
    if (agent === undefined || !agents?.roots().includes(agent)) throw new Error('Practice release requires a live root Session')
    return publicStatus(await this.controller.clearDirect(agent, combined, expectedUpdatedAt), this.controller)
  }

  /**
   * Allow one normalized workspace path or glob for AI edits while preserving active core protection.
   * @param sessionId - Exact live root Session selected by the owner.
   * @param pathOrGlob - Workspace-relative file, folder, or glob to permit.
   * @param expectedUpdatedAt - Protection version currently displayed in the owner UI.
   * @param signal - Cancellation signal.
   * @returns The updated committed protection status.
   */
  @Remote
  async grantAllowPath(
    sessionId: string,
    pathOrGlob: string,
    expectedUpdatedAt: string,
    signal: AbortSignal,
  ): Promise<PracticeUiStatus> {
    const combined = this.owner(signal)
    const id = this.rootId(sessionId)
    const agents = this.ctx.get('agents')
    const agent = agents?.get(id)
    if (agent === undefined || !agents?.roots().includes(agent)) {
      throw new Error('Practice allow-path requires a live root Session')
    }
    const workspaceRoot = resolvePracticeWorkspaceRoot(this.ctx, id)
    if (workspaceRoot === undefined) {
      throw new Error('practice: 当前会话没有可用的工作区目录，无法添加放行路径。')
    }
    const rule = await ownerPathRule(workspaceRoot, pathOrGlob)
    combined.throwIfAborted()
    return publicStatus(
      await this.controller.grantAllowPath(agent, rule, combined, expectedUpdatedAt),
      this.controller,
    )
  }

  /**
   * Inspect collaboration slots (`AVENLO:HUMAN-*`, `AVENLO:AI-*`, `TODO(human)`) in one workspace file.
   * @param sessionId - Exact live root Session selected by the owner.
   * @param filePath - Relative path inside the Session workspace.
   * @param signal - Cancellation signal.
   * @returns Parsed slot summary for UI or diagnostics.
   */
  @Remote
  async inspectSlots(sessionId: string, filePath: string, signal: AbortSignal): Promise<SlotInspectionSummary> {
    const combined = this.owner(signal)
    const id = this.rootId(sessionId)
    const workspaceRoot = resolvePracticeWorkspaceRoot(this.ctx, id)
    if (workspaceRoot === undefined) {
      throw new Error('practice: 当前会话没有可用的工作区目录，无法检查协作槽位。')
    }
    const trimmed = filePath.trim()
    if (trimmed.length === 0) throw new Error('practice: 请指定工作区相对文件路径。')
    const canonicalRoot = await realpath(workspaceRoot)
    const target = resolve(canonicalRoot, trimmed)
    const rel = relative(canonicalRoot, target).split(sep).join('/')
    if (isAbsolute(rel) || rel === '..' || rel.startsWith('../')) {
      throw new Error('practice: 目标文件超出当前工作区范围。')
    }
    combined.throwIfAborted()
    try {
      const targetStat = await lstat(target)
      if (targetStat.isSymbolicLink() || !targetStat.isFile()) {
        throw new Error('practice: 仅支持检查工作区内的普通文件。')
      }
      if (targetStat.size > 1_048_576) {
        throw new Error('practice: 目标文件超过 1 MiB 槽位检查上限。')
      }
      const canonicalFile = await realpath(target)
      const canonicalRel = relative(canonicalRoot, canonicalFile).split(sep).join('/')
      if (isAbsolute(canonicalRel) || canonicalRel === '..' || canonicalRel.startsWith('../')) {
        throw new Error('practice: 目标文件超出当前工作区范围。')
      }
      const content = await readFile(canonicalFile, 'utf8')
      const inspection = inspectFileSlots(content)
      return {
        filePath: canonicalRel,
        hasMarkers: inspection.hasMarkers,
        humanSlotIds: inspection.humanSlots.map(slot => slot.id),
        aiSlotIds: inspection.aiSlots.map(slot => slot.id),
        malformed: inspection.malformed,
      }
    } catch (error: unknown) {
      if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT') {
        return { filePath: rel, hasMarkers: false, humanSlotIds: [], aiSlotIds: [], malformed: [] }
      }
      throw error
    }
  }

  /**
   * Immediately revoke any active temporary AI turn lease on the root Session while keeping
   * the current `'protected-core'` boundary intact.
   * @param sessionId - Exact live root Session selected by the owner.
   * @param signal - Cancellation signal.
   * @returns Updated practice protection status with `turnLease` cleared.
   */
  @Remote
  async revokeTurnLease(sessionId: string, signal: AbortSignal): Promise<PracticeUiStatus> {
    const combined = this.owner(signal)
    const id = this.rootId(sessionId)
    const agents = this.ctx.get('agents')
    const agent = agents?.get(id)
    if (agent === undefined || !agents?.roots().includes(agent)) {
      throw new Error('Practice lease revocation requires a live root Session')
    }
    return publicStatus(await this.controller.revokeTurnLease(agent, combined), this.controller)
  }

  /**
   * Scan protected workspace files for pending human collaboration slots (`TODO(human)` and
   * `AVENLO:HUMAN-*`) within strict file-count and byte bounds.
   * @param sessionId - Exact live root Session selected by the owner.
   * @param signal - Cancellation signal.
   * @returns Sorted list of protected files containing pending human slots or malformed markers.
   */
  @Remote
  async listProtectedSlots(sessionId: string, signal: AbortSignal): Promise<SlotInspectionSummary[]> {
    const combined = this.owner(signal)
    const id = this.rootId(sessionId)
    const state = this.controller.boundaryForSession(id)
    if (state.mode !== 'protected-core') return []
    const workspaceRoot = resolvePracticeWorkspaceRoot(this.ctx, id)
    if (workspaceRoot === undefined) return []
    let canonicalRoot: string
    try {
      canonicalRoot = await realpath(workspaceRoot)
    } catch {
      return []
    }
    const protectedCompiled = state.protectedGlobs.map(glob => compileGlob(glob))
    const allowCompiled = state.allowGlobs.map(glob => compileGlob(glob))
    const dirRules = buildProtectedDirPrefixRules(state.protectedGlobs)
    const isRelProtected = (relPosix: string): boolean => {
      const clean = relPosix.replaceAll('\\', '/')
        .replace(/^(?:\.\/)+/u, '')
        .replace(/^\/+/u, '')
      if (clean.length === 0) return false
      if (/[*?{}]/u.test(clean)) {
        return evaluatePathProtection(clean, canonicalRoot, state.protectedGlobs, state.allowGlobs).protected
      }
      for (const allowRe of allowCompiled) {
        if (allowRe.test(clean)) return false
      }
      for (const protRe of protectedCompiled) {
        if (protRe.test(clean)) return true
      }
      return false
    }
    const summaries: SlotInspectionSummary[] = []
    const stack: Array<{ readonly absDir: string; readonly relDir: string }> = [{ absDir: canonicalRoot, relDir: '' }]
    let scannedFiles = 0
    while (stack.length > 0 && scannedFiles < MAX_SLOT_SCAN_FILES && summaries.length < MAX_SLOT_SCAN_RESULTS) {
      combined.throwIfAborted()
      const current = stack.pop()
      if (current === undefined) break
      let entries
      try {
        entries = await readdir(current.absDir, { withFileTypes: true })
      } catch {
        continue
      }
      entries.sort((a, b) => a.name.localeCompare(b.name))
      for (const entry of entries) {
        if (scannedFiles >= MAX_SLOT_SCAN_FILES || summaries.length >= MAX_SLOT_SCAN_RESULTS) break
        combined.throwIfAborted()
        if (entry.isSymbolicLink()) continue
        const fullPath = join(current.absDir, entry.name)
        const relPosix = current.relDir.length === 0 ? entry.name : `${current.relDir}/${entry.name}`
        if (entry.isDirectory()) {
          if (!SLOT_SCAN_SKIP_DIRS.has(entry.name) && shouldDescendProtectedDir(relPosix, dirRules)) {
            stack.push({ absDir: fullPath, relDir: relPosix })
          }
          continue
        }
        if (entry.isFile()) {
          if (!isRelProtected(relPosix)) continue
          let stats
          try {
            stats = await lstat(fullPath)
          } catch {
            continue
          }
          if (stats.isSymbolicLink() || !stats.isFile() || stats.size > MAX_SLOT_SCAN_FILE_BYTES) continue
          scannedFiles += 1
          let bytes: Buffer
          try {
            bytes = await readFile(fullPath)
          } catch {
            continue
          }
          if (bytes.includes(0)) continue
          const inspection = inspectFileSlots(bytes.toString('utf8'))
          if (inspection.humanSlots.length > 0 || inspection.malformed.length > 0) {
            summaries.push({
              filePath: relPosix,
              hasMarkers: inspection.hasMarkers,
              humanSlotIds: inspection.humanSlots.map(slot => slot.id),
              aiSlotIds: inspection.aiSlots.map(slot => slot.id),
              malformed: inspection.malformed,
            })
          }
          continue
        }
        let stats
        try {
          stats = await lstat(fullPath)
        } catch {
          continue
        }
        if (stats.isSymbolicLink()) continue
        if (stats.isDirectory()) {
          if (!SLOT_SCAN_SKIP_DIRS.has(entry.name) && shouldDescendProtectedDir(relPosix, dirRules)) {
            stack.push({ absDir: fullPath, relDir: relPosix })
          }
          continue
        }
        if (!stats.isFile() || stats.size > MAX_SLOT_SCAN_FILE_BYTES) continue
        if (!isRelProtected(relPosix)) continue
        scannedFiles += 1
        let bytes: Buffer
        try {
          bytes = await readFile(fullPath)
        } catch {
          continue
        }
        if (bytes.includes(0)) continue
        const inspection = inspectFileSlots(bytes.toString('utf8'))
        if (inspection.humanSlots.length > 0 || inspection.malformed.length > 0) {
          summaries.push({
            filePath: relPosix,
            hasMarkers: inspection.hasMarkers,
            humanSlotIds: inspection.humanSlots.map(slot => slot.id),
            aiSlotIds: inspection.aiSlots.map(slot => slot.id),
            malformed: inspection.malformed,
          })
        }
      }
    }
    summaries.sort((a, b) => a.filePath.localeCompare(b.filePath))
    return summaries
  }
}
