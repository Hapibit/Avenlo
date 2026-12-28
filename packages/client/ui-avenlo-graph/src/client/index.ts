/** Register the Avenlo graph workbench as a right-sidebar page type and header entry. */
import type { Context } from '@deepseek-ai/cordis'
import graphRemote from '@deepseek-ai/dsh-avenlo-graph/remote'
import type {} from '@deepseek-ai/dsh-api-remotes/client'
import type { SessionBinding, SessionFace } from '@deepseek-ai/dsh-api-session-controller/client'
import { registerAvenloToolViews } from '@deepseek-ai/dsh-client-ui-avenlo-kit/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-session/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar-right/client'
import type {} from '@deepseek-ai/dsh-client-ui-slots/client'
import { createElement, lazy, Suspense, type ComponentProps, type JSX } from 'react'
import { ExecutionGraphButton, type ExecutionGraphButtonInjected } from './ExecutionGraphButton.tsx'
import { ExecutionGraphTab, type ExecutionGraphTabInjected } from './ExecutionGraphTab.tsx'
import { GraphButton, type GraphButtonInjected } from './GraphButton.tsx'
import { GraphIcon } from './GraphIcon.tsx'
import { GraphSelectionChip } from './GraphSelectionChip.tsx'
import { GRAPH_TOOLVIEW_REGISTRATIONS } from './graph-toolviews.tsx'
import { HotInjectDock, type HotInjectDockInjected } from './HotInjectDock.tsx'
import type { GraphPanel as GraphPanelComponent } from './GraphPanel.tsx'
import type { GraphSelectionRemote } from './selection-remote.ts'
import { sendToSession, setSessionDrafter, setSessionSender } from './session-send.ts'
import type { GraphTab as GraphTabComponent } from './GraphTab.tsx'
import {
  setEdgeViewLabels,
  setFrameViewLabels,
  setMathViewLabels,
  setNodeViewLabels,
} from './view-labels.ts'
import {
  clearPendingDistillContextFromEvent,
  DISTILL_GRAPH_CLEAR_EVENT,
  DISTILL_GRAPH_EVENT,
  recordPendingDistillContext,
} from './distill-context.ts'
import {
  EXEC_GRAPH_NS,
  executionGraphEn,
  executionGraphZh,
  type ExecutionGraphKey,
} from './execution-graph-locales.ts'
import type { HotInjectQueueItemId } from './hot-inject-state.ts'
import { en, zh, type GraphKey } from './locales.ts'
import {
  ensureMemoryGraphQueueInstalled,
  hasPendingMemoryGraphs,
  subscribePendingMemoryGraphs,
} from './memory-graph-queue.ts'
import { superviseGraphWrites } from './write-supervisor.ts'

export {
  applyMemorySnapshotToStore,
  buildMemoryGraphDocument,
  dispatchMemoryGraphProjection,
  MEMORY_GRAPH_PROJECT_EVENT,
  MemoryGraphViewButton,
  type MemoryGraphProjectEventDetail,
  type MemoryGraphViewButtonProps,
} from './MemoryGraphViewButton.tsx'
export {
  buildGraphTemplate,
  GRAPH_TEMPLATES,
  type BuiltGraphTemplate,
  type GraphTemplateDefinition,
  type GraphTemplateId,
  type GraphTemplateLocale,
} from './graph-templates.ts'

export {
  EXEC_GRAPH_NS,
  executionGraphEn,
  executionGraphZh,
  type ExecutionGraphKey,
} from './execution-graph-locales.ts'
export {
  computeKvCacheMetrics,
  foldExecutionCapsuleView,
  foldExecutionGraph,
  layoutExecutionGraph,
  listFoldableAssistantIds,
  parseTokenUsageProjection,
  type ExecutionFoldCapsuleNode,
  type ExecutionGraphEdge,
  type ExecutionGraphKpi,
  type ExecutionGraphLayout,
  type ExecutionGraphModel,
  type ExecutionGraphNode,
  type ExecutionTokenUsage,
  type FoldedExecutionGraphView,
  type KvCacheMetrics,
  type PositionedExecutionNode,
} from './execution-graph-model.ts'
export { ExecutionGraphButton, type ExecutionGraphButtonInjected } from './ExecutionGraphButton.tsx'
export { ExecutionGraphTab, type ExecutionGraphTabInjected, type ExecutionGraphTabProps } from './ExecutionGraphTab.tsx'
export {
  GRAPH_TOOLVIEW_REGISTRATIONS,
  GraphPatchToolView,
  GraphReadMaterialToolView,
  GraphReadToolView,
  GraphWriteToolView,
  type GraphToolCallViewProps,
  type GraphToolUseDisclosure,
} from './graph-toolviews.tsx'
export { HotInjectDock, type HotInjectDockInjected, type HotInjectDockProps } from './HotInjectDock.tsx'
export {
  canSubmitHotInject,
  parseInboxProjection,
  reconcileRevokeMap,
  shouldShowHotInjectDock,
  type HotInjectQueueAction,
  type HotInjectQueueItem,
  type HotInjectQueueItemId,
  type HotInjectRevokeEntry,
  type HotInjectRevokeMap,
  type HotInjectSendState,
} from './hot-inject-state.ts'

/** Locale namespace owned by this plugin. */
export const NS = 'avenloGraph'
const TAB_ID = '@deepseek-ai/dsh-client-ui-avenlo-graph'
const TAB_KIND = 'avenlo-graph'
const EXEC_TAB_ID = '@deepseek-ai/dsh-client-ui-avenlo-graph:execution-graph'
const EXEC_TAB_KIND = 'avenlo-execution-graph'
const HOT_INJECT_SLOT_ID = 'avenlo-hot-inject'
const PANEL_ID = 'avenlo-graph-panel'

const LazyGraphTab = lazy(() => import('./GraphTab.tsx').then(mod => ({ default: mod.GraphTab })))
const LazyGraphPanel = lazy(() => import('./GraphPanel.tsx').then(mod => ({ default: mod.GraphPanel })))

function GraphTabEntry(props: ComponentProps<typeof GraphTabComponent>): JSX.Element {
  return createElement(Suspense, { fallback: null }, createElement(LazyGraphTab, props))
}

function GraphPanelEntry(props: ComponentProps<typeof GraphPanelComponent>): JSX.Element {
  return createElement(Suspense, { fallback: null }, createElement(LazyGraphPanel, props))
}

declare module '@deepseek-ai/dsh-client-ui-slots/client' {
  interface LocaleNamespaceMap {
    /** Graph workbench copy. */
    avenloGraph: GraphKey
    /** Real-time Execution Graph and HotInject copy. */
    avenloExecutionGraph: ExecutionGraphKey
  }
}

declare module '@deepseek-ai/dsh-api-session-controller/client' {
  interface SessionReferenceSourceMap {
    /** Graph workbench sending a composed prompt into its Session. */
    avenloGraph: unknown
  }
}

export const inject = ['remote', 'slots', 'locale', 'sessions', 'uiSession', 'sidebarRight', 'sidebarRightTabs']

/**
 * Register the graph tab type, its Session-header opener, and the kernel selection bridge.
 * @param ctx - Client plugin Cordis context.
 */
export function apply(ctx: Context): void {
  ctx.effect(async () => {
    const disposeRemote = await ctx.remote.$mount(graphRemote)
    try {
      const ui = ctx.inject(['remote:avenloGraph'], registerGraphUi)
      try { await ui } catch (error) { await ui.dispose(); throw error }
      return async () => { await ui.dispose(); await disposeRemote() }
    } catch (error) {
      await disposeRemote()
      throw error
    }
  }, 'avenlo-graph: mount remote and UI')
}

interface LayoutServiceHandle {
  readonly panelInfo?: {
    getSnapshot(): { readonly activePanelId?: string | null | undefined } | undefined
  } | undefined
  selectPanel?(panelId: string | null): void
}

const isLayoutServiceHandle = (value: unknown): value is LayoutServiceHandle => (
  typeof value === 'object' && value !== null
)

const readLayoutService = (source: Context): LayoutServiceHandle | undefined => {
  const raw: unknown = source.get('layout')
  return isLayoutServiceHandle(raw) ? raw : undefined
}

/**
 * Safely reveal the Avenlo Graph surface for memory projections:
 * opens the right-sidebar tab when a Session surface is mounted and not covered by a global panel,
 * otherwise switches the main column to the Graph panel (`PANEL_ID`).
 * @param ctx - Client plugin Cordis context providing sidebar and layout services.
 */
export function openMemoryGraphSurface(ctx: Context): void {
  const layout = readLayoutService(ctx)
  const activePanelId = layout?.panelInfo?.getSnapshot()?.activePanelId ?? null
  if (ctx.sidebarRight.mounted.getSnapshot() !== undefined && activePanelId === null) {
    try {
      ctx.sidebarRight.openTab(TAB_KIND)
      return
    } catch (error: unknown) {
      ctx.logger.warn(
        'avenlo-graph: sidebarRight.openTab failed, falling back to main panel: %s',
        error instanceof Error ? error.message : String(error),
      )
    }
  }
  if (typeof layout?.selectPanel === 'function') {
    try {
      layout.selectPanel(PANEL_ID)
    } catch (error: unknown) {
      ctx.logger.warn(
        'avenlo-graph: layout.selectPanel(%s) failed: %s',
        PANEL_ID,
        error instanceof Error ? error.message : String(error),
      )
    }
  }
}

interface ThemeServiceHandle {
  getTheme?(): { readonly active?: { readonly colorScheme?: 'light' | 'dark' | undefined } | undefined } | undefined
}

const isThemeServiceHandle = (value: unknown): value is ThemeServiceHandle => (
  typeof value === 'object' && value !== null
)

function registerGraphUi(ctx: Context): void {
  ensureMemoryGraphQueueInstalled()
  // Access to ctx.remote.avenloGraph stays strictly inside ctx.inject(['remote:avenloGraph'], ...).
  let workspaceFiles: Context['remote']['workspaceFiles'] | undefined
  ctx.inject(['remote:workspaceFiles'], (scope) => {
    workspaceFiles = scope.remote.workspaceFiles
    scope.effect(() => () => { workspaceFiles = undefined })
  })
  let themeService: ThemeServiceHandle | undefined
  ctx.inject(['theme'], (scope) => {
    const raw: unknown = scope.get('theme')
    themeService = isThemeServiceHandle(raw) ? raw : undefined
    scope.effect(() => () => { themeService = undefined })
  })
  const getThemeColorScheme = (): 'light' | 'dark' | undefined => {
    const scheme = themeService?.getTheme?.()?.active?.colorScheme
    return scheme === 'dark' || scheme === 'light' ? scheme : undefined
  }
  const selection: Context['remote']['avenloGraph'] & GraphSelectionRemote = {
    clear: (...args) => ctx.remote.avenloGraph.clear(...args),
    createChildGraph: (...args) => ctx.remote.avenloGraph.createChildGraph(...args),
    current: (...args) => ctx.remote.avenloGraph.current(...args),
    listGraphs: (...args) => ctx.remote.avenloGraph.listGraphs(...args),
    listGraphSummaries: (...args) => ctx.remote.avenloGraph.listGraphSummaries(...args),
    prepareEdit: (...args) => ctx.remote.avenloGraph.prepareEdit(...args),
    readAttachment: (...args) => ctx.remote.avenloGraph.readAttachment(...args),
    readGraph: (...args) => ctx.remote.avenloGraph.readGraph(...args),
    renameGraph: (...args) => ctx.remote.avenloGraph.renameGraph(...args),
    storeAttachment: (...args) => ctx.remote.avenloGraph.storeAttachment(...args),
    update: (...args) => ctx.remote.avenloGraph.update(...args),
    watch: (...args) => ctx.remote.avenloGraph.watch(...args),
    watchWrites: (...args) => ctx.remote.avenloGraph.watchWrites(...args),
    writeGraph: (...args) => ctx.remote.avenloGraph.writeGraph(...args),
    async listFiles(sessionId, signal) {
      if (typeof ctx.remote.avenloGraph.listGraphs === 'function') {
        const listed = await ctx.remote.avenloGraph.listGraphs(sessionId, signal ?? new AbortController().signal)
        if (listed.ok) return [...listed.value]
      }
      const files = workspaceFiles
      if (files === undefined) return []
      const locations = ['', '.avenlo/graphs/']
      const results = await Promise.allSettled(locations.map(async (path) => {
        const result = await files.list(sessionId as SessionId, path || '.', signal)
        if (!result.ok) return []
        return result.value.entries.flatMap(entry => entry.type === 'file' && /\.graph\.json$/iu.test(entry.name) ? [`${path}${entry.name}`] : [])
      }))
      return results.flatMap(result => result.status === 'fulfilled' ? result.value : [])
    },
  }
  const subscribeReconnect = (listener: () => void, sessionId: string): (() => void) => {
    const list = ctx.sessions.list, id = sessionId as SessionId
    let running = list.getSnapshot().byId[id]?.running === true
    const offReset = ctx.on('connection/reset', listener)
    const offList = list.subscribe(() => {
      const next = list.getSnapshot().byId[id]?.running === true
      if (next && !running) listener()
      running = next
    })
    return () => { offReset(); offList() }
  }
  const selectionInjected = (): {
    selection: GraphSelectionRemote
    managedWrites: true
    subscribeReconnect: typeof subscribeReconnect
    getThemeColorScheme: typeof getThemeColorScheme
  } => ({
    selection,
    managedWrites: true,
    subscribeReconnect,
    getThemeColorScheme,
  })
  ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'avenlo-graph: dictionaries')
  ctx.effect(
    () => ctx.locale.register(EXEC_GRAPH_NS, { zh: executionGraphZh, en: executionGraphEn }),
    'avenlo-execution-graph: dictionaries',
  )
  const t = ctx.locale.bind(NS)
  const te = ctx.locale.bind(EXEC_GRAPH_NS)
  setSessionSender(async (sessionId, text) => {
    await ctx.sessions.using(sessionId as SessionId, { source: 'avenloGraph' }, async (reference) => {
      const result = await reference.binding.session.prompt([{ type: 'text', text }], 'queue')
      if (!result.ok) throw new Error(result.error.message)
    })
  })
  setSessionDrafter(async (sessionId, draft, options) => {
    const conversation = ctx.get('conversation')
    if (conversation !== undefined) {
      await ctx.sessions.using(sessionId as SessionId, { source: 'avenloGraph' }, (reference) => {
        const result = conversation.input.requestDraftInitialization(reference.binding, {
          prompt: draft,
          whenDraftExists: 'append',
        })
        if (options?.allowSendFallback === false && result !== 'applied') {
          throw new Error('graph: composer could not apply the draft')
        }
        try {
          conversation.input.for(reference.binding.ctx).focus()
        } catch (error: unknown) {
          ctx.logger.debug('avenlo-graph: composer focus skipped (%s)', error instanceof Error ? error.message : String(error))
        }
        return Promise.resolve()
      })
      return 'drafted'
    }
    if (options?.allowSendFallback === false) throw new Error('graph: session composer unavailable')
    await sendToSession(sessionId, draft)
    return 'sent'
  })
  ctx.effect(() => () => {
    setSessionSender(undefined)
    setSessionDrafter(undefined)
  })
  setFrameViewLabels({
    placeholder: () => t('frameTitlePlaceholder'),
    carryOn: () => t('frameCarryOn'),
    carryOff: () => t('frameCarryOff'),
    collapse: () => t('frameCollapse'),
    expand: () => t('frameExpand'),
    hiddenCount: () => t('frameHiddenCount'),
    delete: () => t('frameDelete'),
    subgraphBadge: () => t('subgraphBadge'),
    openSubgraph: () => t('openLinkedGraph'),
    colors: {
      gray: () => t('colorGray'),
      violet: () => t('colorViolet'),
      amber: () => t('colorAmber'),
      green: () => t('colorGreen'),
      sky: () => t('colorSky'),
      rose: () => t('colorRose'),
    },
  })
  setEdgeViewLabels({
    deleteEdge: () => t('deleteEdge'),
    deleteEdgeNamed: () => t('deleteEdgeNamed'),
    editProperties: () => t('editProperties'),
    doubleClickEditEdge: () => t('doubleClickEditEdge'),
  })
  setNodeViewLabels({
    verified: () => t('certaintyVerified'),
    inferred: () => t('certaintyInferred'),
    uncertain: () => t('certaintyUncertain'),
    sourcesCount: () => t('sourcesCountBadge'),
    collapse: () => t('collapse'),
    expand: () => t('expand'),
    subgraphBadge: () => t('subgraphBadge'),
    openSubgraph: () => t('openLinkedGraph'),
  })
  setMathViewLabels({
    surfaceZRange: () => t('mathSurfaceZRange'),
    dragOrbit3d: () => t('dragOrbit3d'),
    plotAria: () => t('mathPlotAria'),
    tangentReadout: () => t('mathTangentReadout'),
    probReadout: () => t('mathProbReadout'),
    tangentVar: () => t('mathTangentVar'),
  })
  ctx.effect(() => ctx.sidebarRightTabs.register({
    id: TAB_ID,
    kind: TAB_KIND,
    priority: 'builtin',
    title: () => t('title'),
  }), 'avenlo-graph: tab type')
  ctx.effect(() => ctx.sidebarRightTabs.register({
    id: EXEC_TAB_ID,
    kind: EXEC_TAB_KIND,
    priority: 'builtin',
    title: () => te('tabTitle'),
  }), 'avenlo-execution-graph: tab type')
  ctx.effect(() => superviseGraphWrites(ctx, selection, () => t('fileName'), () => {
    ctx.sidebarRight.openTab(TAB_KIND)
  }), 'avenlo-graph: watch Session writes')
  ctx.effect(() => {
    if (typeof window === 'undefined') return () => {}
    const onDistillGraph = (event: Event): void => {
      if ('detail' in event) {
        recordPendingDistillContext((event as CustomEvent<unknown>).detail)
      }
      ctx.sidebarRight.openTab(TAB_KIND)
    }
    const onDistillGraphClear = (event: Event): void => {
      if ('detail' in event) {
        clearPendingDistillContextFromEvent((event as CustomEvent<unknown>).detail)
      }
    }
    const onOpenGraphTab = (): void => {
      openMemoryGraphSurface(ctx)
    }
    if (hasPendingMemoryGraphs()) {
      openMemoryGraphSurface(ctx)
    }
    const unsubscribeMemoryQueue = subscribePendingMemoryGraphs(() => {
      openMemoryGraphSurface(ctx)
    })
    window.addEventListener(DISTILL_GRAPH_EVENT, onDistillGraph)
    window.addEventListener(DISTILL_GRAPH_CLEAR_EVENT, onDistillGraphClear)
    window.addEventListener('avenlo:open-graph-tab', onOpenGraphTab)
    return () => {
      unsubscribeMemoryQueue()
      window.removeEventListener(DISTILL_GRAPH_EVENT, onDistillGraph)
      window.removeEventListener(DISTILL_GRAPH_CLEAR_EVENT, onDistillGraphClear)
      window.removeEventListener('avenlo:open-graph-tab', onOpenGraphTab)
    }
  }, 'avenlo-graph: open sidebar on explain distill')
  const resolveBinding = (sessionId: SessionId): SessionBinding | undefined => (
    typeof ctx.sessions.binding === 'function' ? ctx.sessions.binding(sessionId) : undefined
  )
  const subscribeBinding = (sessionId: SessionId, listener: () => void): (() => void) => {
    const disposers: Array<() => void> = []
    if (typeof ctx.sessions.retainInfo === 'function') {
      disposers.push(ctx.sessions.retainInfo(sessionId).subscribe(listener))
    }
    if (typeof ctx.sessions.list.subscribe === 'function') {
      let prevBinding = resolveBinding(sessionId)
      disposers.push(ctx.sessions.list.subscribe(() => {
        const nextBinding = resolveBinding(sessionId)
        if (nextBinding !== prevBinding) {
          prevBinding = nextBinding
          listener()
        }
      }))
    }
    return () => {
      for (const dispose of disposers) dispose()
    }
  }
  const resolveSession = (sessionId: SessionId): SessionFace | undefined => resolveBinding(sessionId)?.session
  const executionGraphInjected = (): ExecutionGraphTabInjected => ({
    resolveBinding,
    subscribeBinding,
  })
  const hotInjectInjected = (): HotInjectDockInjected => ({
    resolveSession,
    sendSteer: async (sessionId: SessionId, text: string) => {
      const bound = resolveSession(sessionId)
      if (bound !== undefined) {
        return bound.prompt([{ type: 'text', text }], 'steer')
      }
      return ctx.sessions.using(sessionId, { source: 'avenloGraph' }, reference => (
        reference.binding.session.prompt([{ type: 'text', text }], 'steer')
      ))
    },
    revokeItem: async (sessionId: SessionId, itemId: HotInjectQueueItemId) => {
      const bound = resolveSession(sessionId)
      if (bound !== undefined) {
        return bound.updateQueue(itemId, { kind: 'remove' })
      }
      return ctx.sessions.using(sessionId, { source: 'avenloGraph' }, reference => (
        reference.binding.session.updateQueue(itemId, { kind: 'remove' })
      ))
    },
  })
  ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register({
    name: 'sidebar.right.pane.tab', key: TAB_ID, locale: NS, inject: selectionInjected,
  }, GraphTabEntry))
  ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register({
    name: 'sidebar.right.pane.tab', key: EXEC_TAB_ID, locale: EXEC_GRAPH_NS, inject: executionGraphInjected,
  }, ExecutionGraphTab))
  // A left-sidebar entry above More, opening the same workbench on the main column.
  const currentSession = ctx.uiSession.adapter.current
  const mountedSession = {
    getSnapshot: () => currentSession.getSnapshot().key,
    subscribe: (listener: () => void) => currentSession.subscribe(listener),
  }
  ctx.slots.inject('main', () => ctx.slots.register({
    name: 'main', key: PANEL_ID, locale: NS, inject: () => ({ ...selectionInjected(), mountedSession }),
  }, GraphPanelEntry))
  ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
    name: 'sidebar.panellist', id: PANEL_ID, order: 25, locale: NS, label: () => t('title'),
  }, GraphIcon))
  const injectButton = (): GraphButtonInjected => ({
    openGraph: () => { ctx.sidebarRight.openTab(TAB_KIND) },
    t: (key: GraphKey) => t(key),
  })
  const injectExecutionButton = (): ExecutionGraphButtonInjected => ({
    openExecutionGraph: () => { ctx.sidebarRight.openTab(EXEC_TAB_KIND) },
    t: (key: ExecutionGraphKey) => te(key),
  })
  ctx.slots.inject('conversation.session.header.utilities', () => ctx.slots.register({
    name: 'conversation.session.header.utilities', id: 'avenlo-graph-entry', order: -7, locale: NS,
    inject: injectButton,
  }, GraphButton))
  ctx.slots.inject('conversation.session.header.utilities', () => ctx.slots.register({
    name: 'conversation.session.header.utilities', id: 'avenlo-execution-graph-entry', order: -5, locale: EXEC_GRAPH_NS,
    inject: injectExecutionButton,
  }, ExecutionGraphButton))
  // A compact, session-scoped reminder of the selection already projected to the model.
  ctx.slots.inject('conversation.input.left', () => ctx.slots.register({
    name: 'conversation.input.left', id: 'avenlo-graph-selection', order: 26, locale: NS,
    inject: selectionInjected,
  }, GraphSelectionChip))
  ctx.slots.inject('conversation.composer.dock', () => ctx.slots.register({
    name: 'conversation.composer.dock', id: HOT_INJECT_SLOT_ID, order: 10, locale: EXEC_GRAPH_NS,
    inject: hotInjectInjected,
  }, HotInjectDock))
  registerAvenloToolViews(ctx.slots, NS, GRAPH_TOOLVIEW_REGISTRATIONS)
}
