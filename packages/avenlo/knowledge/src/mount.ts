import { lstat } from 'node:fs/promises'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { WorkspaceKnowledgeAccess, WorkspaceKnowledgeAccessManager } from './access.ts'
import { debugKnowledgeOptionalError, emitKnowledgeRevisionChanged } from './events.ts'
import { readSessionMemoryLens, type SessionMemoryLens } from './memory-lens.ts'
import { KnowledgeUiRemote, type RagflowSettingsAccess } from './remote.ts'
import { isLiveRootAgent, registerKnowledgeTools, resolveRootAgent } from './tools.ts'
import { KbTurnCoordinator, type KbTurnCoordinationService } from './turn-coordination.ts'
import type { KnowledgeFileDetail, KnowledgeLocalPdfOcrStatus } from './types.ts'
import { resolveOptionalAgentWorkspaceRoot } from './workspace.ts'

export { readSessionMemoryLens, type SessionMemoryLens }

const MAX_MANIFEST_SCAN = 30
const MAX_MANIFEST_ITEMS = 15
const MAX_MANIFEST_BYTES = 600
const MAX_MANIFEST_PATH_CHARS = 96
const MANIFEST_PREFETCH_TIMEOUT_MS = 250

interface ManifestEntry {
  dirty: boolean
  text: string
  lens?: SessionMemoryLens
  cacheKey?: string
  store?: WorkspaceKnowledgeAccess
  stopWatch?: () => void
  inFlight: number
}

function escapeManifestXml(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('\uFF1C', '&lt;')
    .replaceAll('\uFF1E', '&gt;')
}

function sliceUtf16Safe(text: string, maxCodeUnits: number): string {
  if (text.length <= maxCodeUnits) return text
  let end = Math.max(0, maxCodeUnits)
  if (end > 0) {
    const lastUnit = text.charCodeAt(end - 1)
    if (lastUnit >= 0xD800 && lastUnit <= 0xDBFF) end -= 1
  }
  return text.slice(0, end)
}

function sanitizeManifestPath(rawPath: string): string {
  const cleaned = rawPath
    .replaceAll(/[\r\n\u2028\u2029\p{Cc}\p{Cf}]+/gu, ' ')
    .trim()
  if (cleaned.length === 0) return ''
  const bounded = cleaned.length <= MAX_MANIFEST_PATH_CHARS
    ? cleaned
    : `${sliceUtf16Safe(cleaned, MAX_MANIFEST_PATH_CHARS - 1)}…`
  return escapeManifestXml(bounded)
}

/**
 * Format indexed workspace files into a compact, byte-bounded XML manifest for system prompt awareness.
 * @param items - Scanned file detail slice from the workspace knowledge store.
 * @param total - Total tracked files in the workspace index.
 * @returns `<workspace_knowledge>` manifest block within byte cap, or `""` when nothing is indexed.
 */
export function formatWorkspaceKnowledgeManifest(items: readonly KnowledgeFileDetail[], total: number): string {
  const indexed = items.filter(item => item.status === 'indexed')
  if (indexed.length === 0) return ''

  const multiLibrary = new Set(indexed.map(item => item.libraryId).filter((id): id is string => id !== undefined)).size > 1
  const truncatedByScan = total > items.length
  const countLabel = truncatedByScan ? `至少 ${String(indexed.length)}` : String(indexed.length)
  const header = `当前工作区知识库已索引 ${countLabel} 份资料（回答相关问题请调用 avenlo_kb_search / avenlo_kb_read 核对原文与页码）：`
  const tail = '… 及更多资料（可用 avenlo_kb_status 查看全部）'
  const renderBlock = (itemLines: readonly string[], hasOmitted: boolean): string => {
    const body = hasOmitted ? [header, ...itemLines, tail] : [header, ...itemLines]
    return `<workspace_knowledge>\n${body.join('\n')}\n</workspace_knowledge>`
  }

  const lines: string[] = []
  let omitted = truncatedByScan || indexed.length > MAX_MANIFEST_ITEMS
  const capped = indexed.slice(0, MAX_MANIFEST_ITEMS)
  for (const [i, item] of capped.entries()) {
    const safePath = sanitizeManifestPath(item.path)
    if (!safePath) continue
    const safeLib = multiLibrary && item.libraryName ? sanitizeManifestPath(item.libraryName) : ''
    const label = safeLib ? `[${safeLib}] ${safePath}` : safePath
    const line = `- ${label} (${item.format})`
    const nextLines = [...lines, line]
    const willOmitRemaining = truncatedByScan || indexed.length > i + 1
    if (Buffer.byteLength(renderBlock(nextLines, willOmitRemaining), 'utf8') > MAX_MANIFEST_BYTES) {
      omitted = true
      break
    }
    lines.push(line)
  }
  if (lines.length === 0) return ''
  return renderBlock(lines, omitted)
}

/**
 * Attach the owner Remote and root Agent registrations to the active backend.
 * @param ctx - Host plugin context.
 * @param manager - Workspace knowledge store manager.
 * @param lifetime - Plugin fiber cancellation signal.
 * @param backend - Optional RAGFlow settings access or `'raglite'` mode marker.
 * @param localPdfOcrStatus - Optional live resolver for active local PDF OCR source and built-in availability.
 */
export async function registerWorkspaceKnowledge(
  ctx: Context,
  manager: WorkspaceKnowledgeAccessManager,
  lifetime: AbortSignal,
  backend?: RagflowSettingsAccess | 'raglite',
  localPdfOcrStatus?: () => KnowledgeLocalPdfOcrStatus,
): Promise<void> {
  const manifestByAgent = new Map<Agent, ManifestEntry>()
  const coordinator = new KbTurnCoordinator()
  const knowledgeService: KbTurnCoordinationService = {
    hasActiveKbTurnContext: (sessionId: string) => coordinator.hasActiveKbTurnContext(sessionId),
    matchesRecentKbExcerpt: (sessionId: string, candidateText: string) =>
      coordinator.matchesRecentKbExcerpt(sessionId, candidateText),
  }
  ctx.provide('avenloKnowledge', knowledgeService)
  ctx.on('session/event', (session, event) => {
    if (lifetime.aborted) return
    if (event.type === 'turn/end') {
      coordinator.clearTurnActivity(session.id)
    }
  }, { global: true })
  ctx.on('session/disposed', (session) => {
    coordinator.forgetSession(session.id)
  }, { global: true })
  ctx.effect(() => () => {
    coordinator.clear()
  })
  const invalidateManifests = (targetStore?: WorkspaceKnowledgeAccess): void => {
    for (const entry of manifestByAgent.values()) {
      if (targetStore === undefined || entry.store === targetStore) {
        entry.dirty = true
      }
    }
  }
  const clearManifests = (): void => {
    for (const entry of manifestByAgent.values()) entry.stopWatch?.()
    manifestByAgent.clear()
  }
  new KnowledgeUiRemote(
    ctx,
    manager,
    lifetime,
    backend === 'raglite' ? undefined : backend,
    localPdfOcrStatus,
    () => { invalidateManifests() },
  )
  const isRemoteRagflow = backend !== undefined && backend !== 'raglite'
  ctx.inject(['systemPrompt'], (scope) => {
    const readManifestText = (agent: Agent | undefined): string => {
      const agents = scope.get('agents')
      if (agent === undefined || agents === undefined || !isLiveRootAgent(agents, agent)) return ''
      const entry = manifestByAgent.get(agent)
      const lens = readSessionMemoryLens(scope, agent.session.id)
      if (lens === 'incognito' || entry === undefined || entry.lens !== lens) return ''
      return entry.text
    }
    scope.on('system-prompt/assemble', async (assembly, context, next) => {
      if (lifetime.aborted || isRemoteRagflow) return next()
      const agent = context.agent
      const agents = scope.get('agents')
      if (agent === undefined || agents === undefined || !isLiveRootAgent(agents, agent)) return next()
      const signals: AbortSignal[] = [lifetime, AbortSignal.timeout(MANIFEST_PREFETCH_TIMEOUT_MS)]
      if (context.signal !== undefined) signals.push(context.signal)
      const signal = AbortSignal.any(signals)
      const lens = readSessionMemoryLens(scope, agent.session.id)
      const syncManifestContext = (): void => {
        const idx = assembly.contexts.findIndex(item => item.name === 'avenlo-knowledge:manifest')
        if (idx >= 0) {
          assembly.contexts[idx] = { name: 'avenlo-knowledge:manifest', text: readManifestText(agent) }
        }
      }
      const isAgentStillLive = (): boolean => !lifetime.aborted && isLiveRootAgent(agents, agent)
      const disposeAgentManifest = (): void => {
        const current = manifestByAgent.get(agent)
        if (current !== undefined) {
          current.stopWatch?.()
          manifestByAgent.delete(agent)
        }
      }
      const disposeEntryIfCurrent = (target: ManifestEntry): void => {
        target.stopWatch?.()
        if (manifestByAgent.get(agent) === target) {
          manifestByAgent.delete(agent)
        }
      }
      if (lens === 'incognito') {
        disposeAgentManifest()
        syncManifestContext()
        return next()
      }
      let activeEntry: ManifestEntry | undefined
      let trackingInFlight = false
      const releaseInFlight = (): void => {
        if (trackingInFlight && activeEntry !== undefined) {
          trackingInFlight = false
          activeEntry.inFlight = Math.max(0, activeEntry.inFlight - 1)
        }
      }
      try {
        const workspace = await resolveOptionalAgentWorkspaceRoot(agent)
        if (!isAgentStillLive()) {
          disposeAgentManifest()
          syncManifestContext()
          return await next()
        }
        const currentLensAfterWorkspace = readSessionMemoryLens(scope, agent.session.id)
        if (currentLensAfterWorkspace !== lens) {
          if (currentLensAfterWorkspace === 'incognito') disposeAgentManifest()
          syncManifestContext()
          return await next()
        }
        const isUnboundRaglite = backend === 'raglite'
          && manager.forGlobal !== undefined
          && (workspace === null || workspace.workspaceId === undefined)
        const isGlobalMode = lens === 'full' && isUnboundRaglite
        const cacheKey = `${lens}\0${isGlobalMode
          ? 'global'
          : (workspace === null || isUnboundRaglite
            ? 'none'
            : `${workspace.workspaceRoot}\0${workspace.workspaceHash}\0${workspace.workspaceId ?? ''}`)}`
        const cached = manifestByAgent.get(agent)
        if (cached !== undefined && !cached.dirty && cached.cacheKey === cacheKey && cached.lens === lens) {
          syncManifestContext()
          return await next()
        }

        let store: WorkspaceKnowledgeAccess | null = null
        if (isGlobalMode && manager.forGlobal !== undefined) {
          store = manager.forGlobal()
        } else if (workspace !== null && !isUnboundRaglite) {
          const stat = await lstat(workspace.workspaceRoot, { bigint: true })
          if (!isAgentStillLive()) {
            disposeAgentManifest()
            syncManifestContext()
            return await next()
          }
          const currentLensAfterStat = readSessionMemoryLens(scope, agent.session.id)
          if (currentLensAfterStat !== lens) {
            if (currentLensAfterStat === 'incognito') disposeAgentManifest()
            syncManifestContext()
            return await next()
          }
          if (!stat.isDirectory()) {
            disposeAgentManifest()
            syncManifestContext()
            return await next()
          }
          store = manager.forCanonicalWorkspace(
            workspace.workspaceRoot,
            workspace.workspaceHash,
            workspace.workspaceId,
            undefined,
            { lens },
          )
        }
        if (!isAgentStillLive() || store === null) {
          disposeAgentManifest()
          syncManifestContext()
          return await next()
        }

        // Re-read LIVE map entry right before mutating or starting watchStatus so
        // concurrent overlapping assemble calls never orphan a superseded watcher.
        const live = manifestByAgent.get(agent)
        let entry: ManifestEntry
        if (live !== undefined && live.store === store) {
          entry = live
        } else {
          live?.stopWatch?.()
          entry = {
            dirty: true,
            text: live !== undefined && live.lens === lens ? live.text : '',
            ...(live !== undefined && live.lens === lens ? { lens: live.lens } : {}),
            store,
            inFlight: 0,
          }
          manifestByAgent.set(agent, entry)
          if (typeof store.watchStatus === 'function') {
            const watchAc = new AbortController()
            const watchSignal = AbortSignal.any([lifetime, watchAc.signal])
            entry.stopWatch = () => { watchAc.abort() }
            let sawInitial = false
            let lastStatusJson: string | undefined
            void (async () => {
              try {
                for await (const status of store.watchStatus(watchSignal)) {
                  if (watchSignal.aborted) break
                  const nextJson = JSON.stringify(status)
                  if (!sawInitial) {
                    sawInitial = true
                    lastStatusJson = nextJson
                    continue
                  }
                  if (nextJson !== lastStatusJson) {
                    lastStatusJson = nextJson
                    entry.dirty = true
                  }
                }
              } catch (watchError: unknown) {
                // 监听结束或瞬时异常不影响主装配，由后续写入或重挂载恢复
                if (!watchSignal.aborted) {
                  debugKnowledgeOptionalError(ctx, 'manifest-watch-status', watchError)
                }
              }
            })()
          }
        }
        activeEntry = entry
        entry.inFlight += 1
        trackingInFlight = true

        const page = await store.files(0, MAX_MANIFEST_SCAN, signal)
        releaseInFlight()
        if (!isAgentStillLive()) {
          disposeEntryIfCurrent(entry)
          disposeAgentManifest()
          syncManifestContext()
          return await next()
        }
        if (manifestByAgent.get(agent) !== entry) {
          entry.stopWatch?.()
          syncManifestContext()
          return await next()
        }
        const currentLensAfterFiles = readSessionMemoryLens(scope, agent.session.id)
        if (currentLensAfterFiles !== lens) {
          if (currentLensAfterFiles === 'incognito' || (entry.inFlight === 0 && (entry.lens !== lens || entry.text.length === 0))) {
            disposeEntryIfCurrent(entry)
          }
          syncManifestContext()
          return await next()
        }
        if (signal.aborted) {
          if (entry.lens === lens && entry.text.length > 0) {
            entry.dirty = true
          } else if (entry.inFlight === 0) {
            disposeEntryIfCurrent(entry)
          }
          syncManifestContext()
          return await next()
        }
        entry.lens = lens
        entry.cacheKey = cacheKey
        entry.text = formatWorkspaceKnowledgeManifest(page.items, page.total)
        entry.dirty = false
      } catch (prefetchError: unknown) {
        releaseInFlight()
        if (!signal.aborted) {
          debugKnowledgeOptionalError(ctx, 'manifest-prefetch', prefetchError)
        }
        if (!isAgentStillLive()) {
          activeEntry?.stopWatch?.()
          disposeAgentManifest()
        } else if (activeEntry !== undefined) {
          if (manifestByAgent.get(agent) !== activeEntry) {
            activeEntry.stopWatch?.()
          } else if (activeEntry.lens === lens && activeEntry.text.length > 0) {
            // 预取目录失败或超时：仅在同一隐私滤镜下保留已有摘要（stale-while-revalidate）
            activeEntry.dirty = true
          } else if (activeEntry.inFlight === 0) {
            disposeEntryIfCurrent(activeEntry)
          }
        } else {
          const current = manifestByAgent.get(agent)
          if (current !== undefined && current.lens === lens && current.text.length > 0) {
            current.dirty = true
          } else if (current !== undefined && current.inFlight === 0) {
            disposeEntryIfCurrent(current)
          }
        }
      }
      syncManifestContext()
      return next()
    })
    scope.systemPrompt.context({
      name: 'avenlo-knowledge:manifest',
      order: 235,
      required: true,
      interpolate: false,
      text: context => readManifestText(context.agent),
    })
    scope.effect(() => clearManifests)
  })
  await ctx.inject(['agents', 'tools'], (scope) => {
    const installed = new Map<Agent, () => void>()
    // Synchronously register static KB tools on every live agent (both `standard` and `chat`
    // presets) at `agent/created` so mid-session document uploads are immediately searchable
    // without mutating the tool table or busting KV-Cache.
    const install = (agent: Agent): void => {
      if (installed.has(agent)) return
      const isRoot = isLiveRootAgent(scope.agents, agent)
      if (!isRoot && resolveRootAgent(scope.agents, agent) === undefined) return
      installed.set(agent, registerKnowledgeTools(
        agent,
        manager,
        lifetime,
        backend === 'raglite' ? backend : backend !== undefined,
        {
          readOnly: !isRoot,
          onSynced: (store, workspaceId) => {
            invalidateManifests(store)
            emitKnowledgeRevisionChanged(ctx, {
              ...(workspaceId === undefined ? {} : { workspaceId }),
              reason: 'workspace-synced',
            })
          },
          onKbRetrieval: (sessionId, excerpts) => {
            coordinator.recordKbRetrieval(sessionId, excerpts)
          },
        },
      ))
    }

    for (const agent of scope.agents.list()) install(agent)
    scope.on('agent/created', ({ agent }) => { install(agent) })
    scope.on('agent/disposed', ({ agent }) => {
      coordinator.forgetSession(agent.session.id)
      manifestByAgent.get(agent)?.stopWatch?.()
      manifestByAgent.delete(agent)
      try {
        installed.get(agent)?.()
      } finally {
        installed.delete(agent)
        manager.pruneUnregistered?.()
      }
    })
    scope.effect(() => () => {
      clearManifests()
      for (const dispose of installed.values()) dispose()
      installed.clear()
    })
  })
}
