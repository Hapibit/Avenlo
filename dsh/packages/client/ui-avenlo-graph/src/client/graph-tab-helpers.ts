/** Pure layout, geometry, tree-building, prompt-formatting, and graph-manipulation helpers for `GraphTab`. */
import { defaultNodeBox, layoutCompoundGraph } from '@deepseek-ai/dsh-avenlo-graph/compound-layout'
import type { GraphSummaryItem, GraphType } from '@deepseek-ai/dsh-avenlo-graph/types'
import type { PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { GraphFlowHighlight } from './canvas-actions.ts'
import { alignNodes, distributeNodes } from './arrange.ts'
import {
  fromGraph, isFrameNode, isMaterialNode, isSafeRelativeSourcePath, nextGraphId,
  type AnyGraphNode, type GraphDocumentMeta, type GraphEdge, type GraphNode, type NodeShape,
} from './graph.ts'
import type { GraphExportDocument } from './graph-export.ts'
import type { GraphKey } from './locales.ts'
import type { SendTargetGroup } from './SendMenu.tsx'
import type { GraphStatusNotice, PickedFileHandle } from './session-store.ts'

/** Window extension for File System Access API pickers when running in Chromium/Electron. */
export interface PickerWindow extends Window {
  showOpenFilePicker?: (options?: unknown) => Promise<PickedFileHandle[]>
  showSaveFilePicker?: (options?: unknown) => Promise<PickedFileHandle>
}

/** First-use Workspace title; the sidebar localizes this protocol sentinel too. */
export const DEFAULT_WORKSPACE_TITLE = 'default-workspace'
/** File picker MIME-to-extension filter for `.graph.json` and `.json` files. */
export const PICKER_ACCEPT = { 'application/json': ['.graph.json', '.json'] } as const

/** Viewport padding applied when fitting graph nodes into the canvas. */
export const FIT_PADDING = { top: '64px', right: '24px', bottom: '24px', left: '24px' } as const
/** Default React Flow `fitView` options used by `GraphTab`. */
export const FIT_VIEW_OPTIONS = { padding: FIT_PADDING, maxZoom: 0.85 } as const
/** Delay in milliseconds before running initial viewport fit after graph updates. */
export const FIT_DELAY = 150
/** Estimated width in pixels of the overflow "more" menu for viewport clamping. */
export const MORE_MENU_WIDTH = 228
/** Estimated height in pixels of the overflow "more" menu for viewport clamping. */
export const MORE_MENU_HEIGHT = 640
/** Estimated width in pixels of the layout-direction switcher menu for viewport clamping. */
export const LAYOUT_MENU_WIDTH = 216
/** Estimated height in pixels of the layout-direction switcher menu for viewport clamping. */
export const LAYOUT_MENU_HEIGHT = 128
/** Estimated width in pixels of the offline export menu for viewport clamping. */
export const EXPORT_MENU_WIDTH = 236
/** Estimated height in pixels of the offline export menu for viewport clamping. */
export const EXPORT_MENU_HEIGHT = 176
/** Estimated width in pixels of the workspace graph switcher menu. */
export const GRAPH_MENU_WIDTH = 288
/** Estimated height in pixels of the workspace graph switcher menu. */
export const GRAPH_MENU_HEIGHT = 360
/** Minimum pixel margin kept between floating graph menus and viewport edges. */
export const VIEWPORT_MARGIN = 8
/** Debounce delay in milliseconds before auto-saving dirty workspace graphs. */
export const AUTO_SAVE_DEBOUNCE_MS = 300
/** Maximum container width in pixels treated as a narrow workbench layout. */
export const NARROW_WORKBENCH_MAX_PX = 760
/** `localStorage` key storing inspector collapse preference on wide viewports. */
export const INSPECTOR_PREF_WIDE_KEY = 'avenlo.graph.inspectorCollapsed.wide'
/** `localStorage` key storing inspector collapse preference on narrow viewports. */
export const INSPECTOR_PREF_NARROW_KEY = 'avenlo.graph.inspectorCollapsed.narrow'

/** State backing the workspace graph rename dialog. */
export interface RenameTarget {
  readonly path?: string
  readonly name: string
  readonly stem: string
  readonly hash?: string
  readonly workspaceId?: string
  readonly stemTouched: boolean
}

/** Breadcrumb entry representing one ancestor graph above the current canvas. */
export interface BreadcrumbStep {
  readonly path: string
  readonly title: string
  readonly focusNodeId?: string
  readonly trailIndex?: number
}

/** Flattened tree item used by the multi-graph switcher menu. */
export interface GraphTreeEntry {
  readonly item: GraphSummaryItem
  readonly depth: number
}

/** Guided-practice file protection scope collected from selected graph nodes. */
export interface PracticeScope {
  readonly targetNodes: readonly AnyGraphNode[]
  readonly protectedGlobs: string[]
  readonly allowGlobs: string[] | undefined
  readonly prompts: readonly string[]
}

/** Navigation trail step recorded during subgraph drill-down. */
export interface TrailStep {
  readonly id: string
  readonly path: string
  readonly focus?: string
}

/**
 * Clamp fixed overlay menu coordinates within the visible browser viewport.
 * @param x - Desired left offset in pixels.
 * @param y - Desired top offset in pixels.
 * @param width - Overlay width in pixels.
 * @param height - Overlay height in pixels.
 * @returns Clamped `{ left, top }` coordinates.
 */
export function clampOverlayMenu(
  x: number,
  y: number,
  width = MORE_MENU_WIDTH,
  height = MORE_MENU_HEIGHT,
): { left: number; top: number } {
  if (typeof window === 'undefined') return { left: x, top: y }
  return {
    left: Math.max(VIEWPORT_MARGIN, Math.min(x, window.innerWidth - width - VIEWPORT_MARGIN)),
    top: Math.max(VIEWPORT_MARGIN, Math.min(y, window.innerHeight - height - VIEWPORT_MARGIN)),
  }
}

/**
 * Check whether a keyboard event is part of an active IME composition session.
 * @param event - DOM or React keyboard event to inspect.
 * @returns True when `isComposing` is active or legacy IME `keyCode === 229` is reported.
 */
export function isImeComposing(event: {
  readonly isComposing?: boolean
  readonly keyCode?: number
  readonly nativeEvent?: {
    readonly isComposing?: boolean
    readonly keyCode?: number
  }
}): boolean {
  return event.isComposing === true
    || event.keyCode === 229
    || event.nativeEvent?.isComposing === true
    || event.nativeEvent?.keyCode === 229
}

/**
 * Handle roving `ArrowUp` / `ArrowDown` / `Home` / `End` focus movement across enabled items inside a menu surface.
 * @param container - Menu or listbox root element containing focusable button items.
 * @param event - Keyboard event to inspect and prevent default on when handled.
 * @param itemSelector - Optional CSS selector overriding the default `button:not(:disabled)` query.
 * @returns True when focus navigation consumed the key press.
 */
export function moveMenuFocus(
  container: HTMLElement | null,
  event: {
    readonly key: string
    readonly target: EventTarget | null
    readonly isComposing?: boolean
    readonly keyCode?: number
    readonly nativeEvent?: { readonly isComposing?: boolean; readonly keyCode?: number }
    preventDefault: () => void
  },
  itemSelector = 'button:not(:disabled)',
): boolean {
  if (container === null || isImeComposing(event)) return false
  const { key } = event
  if (key !== 'ArrowDown' && key !== 'ArrowUp' && key !== 'Home' && key !== 'End') return false
  const target = event.target
  const inTextEntry = target instanceof HTMLElement
    && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)
  if (inTextEntry && (key === 'Home' || key === 'End')) return false
  const items = Array.from(container.querySelectorAll<HTMLElement>(itemSelector))
    .filter(el => !el.hasAttribute('disabled') && el.getAttribute('aria-disabled') !== 'true')
  if (items.length === 0) return false
  const active = document.activeElement
  const currentIndex = active instanceof HTMLElement ? items.indexOf(active) : -1
  let nextIndex = 0
  if (key === 'Home') {
    nextIndex = 0
  } else if (key === 'End') {
    nextIndex = items.length - 1
  } else if (key === 'ArrowDown') {
    nextIndex = currentIndex < 0 ? 0 : (currentIndex + 1) % items.length
  } else {
    nextIndex = currentIndex <= 0 ? items.length - 1 : currentIndex - 1
  }
  event.preventDefault()
  items[nextIndex]?.focus({ preventScroll: false })
  return true
}

/**
 * Strip leading directories and `.graph.json`/`.json` suffixes from a graph filename or path.
 * @param raw - Raw filename or relative path.
 * @returns Trimmed stem without graph extensions.
 */
export function stripGraphExt(raw: string): string {
  return raw.replace(/^.*\//u, '').replace(/\.graph\.json$/iu, '').replace(/\.json$/iu, '').trim()
}

/**
 * Detect whether a stem is an auto-generated `session-*` or UUID identifier rather than a human title.
 * @param value - Candidate graph stem or name.
 * @returns `true` if `value` matches a legacy session slug or UUID.
 */
export function isLegacySessionSlug(value: string): boolean {
  const trimmed = value.trim()
  return /^session-[a-z0-9_-]{8,}$/iu.test(trimmed)
    || /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(trimmed)
}

/**
 * Sanitize a display title into a filesystem-safe `.graph.json` file stem.
 * @param raw - User-entered title or stem.
 * @param fallback - Localized fallback stem when `raw` normalizes to empty or a legacy slug.
 * @returns Safe lowercase stem up to 48 characters.
 */
export function slugifyGraphStem(raw: string, fallback: string): string {
  const stem = raw
    .trim()
    .toLowerCase()
    .replace(/\.graph\.json$/iu, '')
    .replace(/\.json$/iu, '')
    .replace(/[^\p{L}\p{N}_-]+/gu, '-')
    .replace(/^-+|-+$/gu, '')
    .slice(0, 48)
  return stem !== '' && !isLegacySessionSlug(stem) ? stem : fallback
}

/**
 * Resolve a readable graph display title while hiding legacy UUID/session filenames.
 * @param metaName - Explicit `name` from graph metadata.
 * @param fileName - Current store filename.
 * @param filePath - Workspace-relative file path when bound.
 * @param sessionFallback - Localized fallback label.
 * @returns Display title suitable for headers, breadcrumbs, and menus.
 */
export function friendlyGraphTitle(
  metaName: string | undefined,
  fileName: string,
  filePath: string | undefined,
  sessionFallback: string,
): string {
  const trimmedMeta = metaName?.trim()
  if (trimmedMeta !== undefined && trimmedMeta !== '' && !isLegacySessionSlug(stripGraphExt(trimmedMeta))) {
    return trimmedMeta
  }
  const fromFileName = stripGraphExt(fileName)
  if (fromFileName !== '' && !isLegacySessionSlug(fromFileName)) {
    return fromFileName
  }
  if (filePath !== undefined) {
    const fromPath = stripGraphExt(filePath)
    if (fromPath !== '' && !isLegacySessionSlug(fromPath)) return fromPath
  }
  return sessionFallback
}

/**
 * Compute the default `.avenlo/graphs/<stem>.graph.json` path for binding an unbound graph.
 * @param params - Display title, session metadata, and localized fallback stems.
 * @returns Workspace-relative `.graph.json` path.
 */
export function defaultWorkspaceGraphPath(params: {
  readonly displayTitle: string
  readonly untitledTitle: string
  readonly sessionFallback: string
  readonly sessionTitle?: string | undefined
  readonly sessionId: string
  readonly untitledStem: string
}): string {
  const { displayTitle, untitledTitle, sessionFallback, sessionTitle, sessionId, untitledStem } = params
  const hasExplicitTitle = displayTitle !== untitledTitle && displayTitle !== sessionFallback
  if (hasExplicitTitle) {
    return `.avenlo/graphs/${slugifyGraphStem(displayTitle, untitledStem)}.graph.json`
  }
  if (sessionTitle !== undefined && sessionTitle.trim() !== '') {
    return `.avenlo/graphs/${slugifyGraphStem(sessionTitle, untitledStem)}.graph.json`
  }
  return `.avenlo/graphs/${slugifyGraphStem(sessionId, untitledStem)}.graph.json`
}

/**
 * Resolve the target `.graph.json` path inside the same directory for a rename operation.
 * @param currentPath - Existing workspace-relative path.
 * @param stemInput - New user-edited stem.
 * @param untitledStem - Localized fallback stem.
 * @returns Normalized target path preserving directory prefix.
 */
export function resolveRenameTargetPath(currentPath: string, stemInput: string, untitledStem: string): string {
  const cleanStem = slugifyGraphStem(stemInput, untitledStem)
  const slash = currentPath.lastIndexOf('/')
  const dir = slash >= 0 ? currentPath.slice(0, slash) : ''
  return dir !== '' ? `${dir}/${cleanStem}.graph.json` : `${cleanStem}.graph.json`
}

/**
 * Map a {@link NodeShape} to its localized default-label key.
 * @param shape - Selected diagram shape.
 * @returns Corresponding `GraphKey`.
 */
export function shapeLabelKey(shape: NodeShape): GraphKey {
  switch (shape) {
    case 'card': return 'shapeCard'
    case 'process': return 'shapeProcess'
    case 'decision': return 'shapeDecision'
    case 'startend': return 'shapeStartend'
    case 'state': return 'shapeState'
    case 'class': return 'shapeClass'
    case 'entity': return 'shapeEntity'
    case 'sequence': return 'shapeSequence'
    case 'actor': return 'shapeActor'
    case 'usecase': return 'shapeUsecase'
    case 'component': return 'shapeComponent'
    case 'database': return 'shapeDatabase'
    case 'server': return 'shapeServer'
    case 'cloud': return 'shapeCloud'
  }
}

/**
 * Interpolate a {@link GraphStatusNotice} into a localized status string.
 * @param t - Locale lookup function.
 * @param notice - Active store status notice.
 * @returns Formatted message or `undefined`.
 */
export function formatStatus(t: (key: GraphKey) => string, notice: GraphStatusNotice | undefined): string | undefined {
  if (notice === undefined) return undefined
  let text = t(notice.key)
  if (notice.params !== undefined) {
    for (const [param, value] of Object.entries(notice.params)) {
      text = text.replace(`{${param}}`, value)
    }
  }
  return text
}

/**
 * Format a follow-up question draft referencing currently selected nodes and edges.
 * @param t - Locale lookup function.
 * @param graphTitle - Current graph title.
 * @param nodes - Current canvas nodes.
 * @param edges - Current canvas edges.
 * @returns Prompt draft string ready for Session input insertion.
 */
export function formatAskSelectionDraft(
  t: (key: GraphKey) => string,
  graphTitle: string,
  nodes: readonly AnyGraphNode[],
  edges: readonly GraphEdge[],
): string {
  const selectedNodes = nodes.filter(node => node.selected)
  const selectedEdges = edges.filter(edge => edge.selected)
  const hint = t('askExplainHint')
  if (selectedNodes.length === 0 && selectedEdges.length === 0) {
    const base = t('promptAskSelection').replace('{name}', graphTitle).replace('{selection}', t('selectionNone'))
    return `${hint}\n${base}`
  }
  const cjk = /[\u4e00-\u9fff]/u.test(t('title'))
  const itemJoiner = cjk ? '、' : ', '
  const formatItem = (itemName: string, id: string): string => (cjk ? `「${itemName}」(${id})` : `“${itemName}” (${id})`)
  const nodeItems = selectedNodes.map((node) => {
    const rawName = node.data.label.trim() || node.type
    return formatItem(rawName, node.id)
  })
  if (selectedNodes.length > 0 && selectedEdges.length === 0) {
    const base = t('promptAskSelectionNodes')
      .replace('{name}', graphTitle)
      .replace('{nodes}', nodeItems.join(itemJoiner))
    return `${hint}\n${base}`
  }
  const edgeItems = selectedEdges.map((edge) => {
    const rawEdge = typeof edge.label === 'string' ? edge.label.trim() : ''
    return rawEdge !== '' ? formatItem(rawEdge, edge.id) : edge.id
  })
  const sections: string[] = []
  if (nodeItems.length > 0) sections.push(`${t('selectionNodes')}${nodeItems.join(itemJoiner)}`)
  if (edgeItems.length > 0) sections.push(`${t('selectionEdges')}${edgeItems.join(itemJoiner)}`)
  const base = t('promptAskSelection')
    .replace('{name}', graphTitle)
    .replace('{selection}', sections.join(cjk ? '；' : '; '))
  return `${hint}\n${base}`
}

/**
 * Collect file-protection globs and guided-practice prompts from selected nodes or selected edge endpoints.
 * @param nodes - Current canvas nodes.
 * @param edges - Current canvas edges.
 * @returns Validated {@link PracticeScope}.
 */
export function collectPracticeScope(nodes: readonly AnyGraphNode[], edges: readonly GraphEdge[]): PracticeScope {
  const directNodes = nodes.filter(node => node.selected)
  const edgeEndpoints = directNodes.length > 0
    ? []
    : edges.filter(edge => edge.selected).flatMap(edge => [edge.source, edge.target])
  const endpointSet = new Set(edgeEndpoints)
  const targetNodes = directNodes.length > 0 ? directNodes : nodes.filter(node => endpointSet.has(node.id))
  const globs = new Set<string>()
  const allow = new Set<string>()
  const prompts: string[] = []
  for (const node of targetNodes) {
    if (isMaterialNode(node)) continue
    const target = node.data.practiceTarget
    if (target !== undefined) {
      for (const glob of target.globs) {
        if (isSafeRelativeSourcePath(glob)) globs.add(glob)
      }
      for (const glob of target.allowGlobs ?? []) {
        if (isSafeRelativeSourcePath(glob)) allow.add(glob)
      }
      const trimmedPrompt = target.prompt?.trim()
      if (trimmedPrompt !== undefined && trimmedPrompt !== '') {
        prompts.push(trimmedPrompt)
      }
      continue
    }
    for (const source of node.data.sources ?? []) {
      if (
        source.kind === 'file'
        && source.path !== undefined
        && !/\.graph\.json$/iu.test(source.path)
        && isSafeRelativeSourcePath(source.path)
      ) {
        globs.add(source.path)
      }
    }
  }
  return {
    targetNodes,
    protectedGlobs: [...globs],
    allowGlobs: allow.size > 0 ? [...allow] : undefined,
    prompts,
  }
}

/**
 * Format a guided-practice prompt draft from a {@link PracticeScope}.
 * @param t - Locale lookup function.
 * @param graphTitle - Current graph title.
 * @param scope - Practice protection scope.
 * @returns Localized prompt draft.
 */
export function buildPracticeDraft(
  t: (key: GraphKey) => string,
  graphTitle: string,
  scope: PracticeScope,
): string {
  const cjk = /[\u4e00-\u9fff]/u.test(t('title'))
  const itemJoiner = cjk ? '、' : ', '
  const formatItem = (itemName: string, id: string): string => (cjk ? `「${itemName}」(${id})` : `“${itemName}” (${id})`)
  const nodePart = scope.targetNodes.length > 0
    ? scope.targetNodes.map(node => formatItem(node.data.label.trim() || node.type, node.id)).join(itemJoiner)
    : t('selectionNone')
  const targetsPart = scope.protectedGlobs.length > 0
    ? scope.protectedGlobs.join(', ')
    : t('practiceDefaultScope')
  const hintPart = scope.prompts.length > 0 ? `\n${scope.prompts.join('\n')}` : ''
  return t('practicePromptDraft')
    .replace('{name}', graphTitle)
    .replace('{nodes}', nodePart)
    .replace('{targets}', targetsPart)
    .replace('{hint}', hintPart)
}

/**
 * Validate a relative `.graph.json` or `.json` path string.
 * @param raw - Candidate path.
 * @returns Trimmed safe path or `undefined`.
 */
export function isSafeGraphRelPath(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined
  const trimmed = raw.trim()
  return /\.graph\.json$|\.json$/iu.test(trimmed) && isSafeRelativeSourcePath(trimmed) ? trimmed : undefined
}

/**
 * Build a prompt draft asking AI to expand a selected card or frame into a linked child subgraph.
 * @param params - Locale function, parent graph info, and target node.
 * @returns Localized prompt string.
 */
export function buildExpandSubgraphDraft(params: {
  readonly t: (key: GraphKey) => string
  readonly graphTitle: string
  readonly filePath?: string | undefined
  readonly node: AnyGraphNode
}): string {
  const { t, graphTitle, filePath, node } = params
  const nodeLabel = node.data.label.trim() || node.id
  const template = filePath !== undefined ? t('promptExpandSubgraph') : t('promptExpandSubgraphUnbound')
  return template
    .replace('{graphName}', graphTitle)
    .replace('{filePath}', filePath ?? '')
    .replace('{nodeLabel}', nodeLabel)
    .replace('{nodeId}', node.id)
}

/**
 * Build an interactive-explanation prompt draft for selected nodes and their 1-hop neighbors.
 * @param params - Locale function, graph info, target nodes, and full node/edge sets.
 * @returns Localized prompt string.
 */
export function buildInteractiveExplainDraft(params: {
  readonly t: (key: GraphKey) => string
  readonly graphTitle: string
  readonly filePath?: string | undefined
  readonly targetNodes: readonly AnyGraphNode[]
  readonly allNodes: readonly AnyGraphNode[]
  readonly allEdges: readonly GraphEdge[]
}): string {
  const { t, graphTitle, filePath, targetNodes, allNodes, allEdges } = params
  const cjk = /[\u4e00-\u9fff]/u.test(t('title'))
  const joiner = cjk ? '、' : ', '
  const fmt = (itemName: string, id: string): string => (
    cjk ? `「${itemName}」(${id})` : `“${itemName}” (${id})`
  )
  const targetIds = new Set(targetNodes.map(node => node.id))
  const neighborIds = new Set<string>()
  for (const edge of allEdges) {
    if (targetIds.has(edge.source) && !targetIds.has(edge.target)) neighborIds.add(edge.target)
    if (targetIds.has(edge.target) && !targetIds.has(edge.source)) neighborIds.add(edge.source)
  }
  const neighbors = allNodes
    .filter(node => neighborIds.has(node.id) && !isMaterialNode(node))
    .slice(0, 8)
    .map(node => fmt(node.data.label.trim() || node.id, node.id))
  const nodePart = targetNodes.length > 0
    ? targetNodes.map(node => fmt(node.data.label.trim() || node.id, node.id)).join(joiner)
    : t('selectionNone')
  const filePart = filePath !== undefined ? ` (${filePath}) ` : ''
  const neighborsPart = neighbors.length > 0
    ? t('explainNeighborsPrefix').replace('{neighbors}', neighbors.join(joiner))
    : ''
  const mathHints = targetNodes
    .map((node) => {
      if (isFrameNode(node) || isMaterialNode(node)) return ''
      return node.data.mathPlot?.formula ?? node.data.mathPlot?.surface3d?.expr ?? ''
    })
    .filter(item => item !== '')
  const mathSuffix = mathHints.length > 0
    ? (cjk
      ? `（当前数学公式/模型：${mathHints.join('；')}，可结合 window.avenloMath.render2D/render3D 构建推演）`
      : ` (math formulas: ${mathHints.join('; ')}; use window.avenloMath.render2D/render3D)`)
    : ''
  return `${t('promptInteractiveExplain')
    .replace('{graphName}', graphTitle)
    .replace('{filePart}', filePart)
    .replace('{nodePart}', nodePart)
    .replace('{neighborsPart}', neighborsPart)}${mathSuffix}`
}

/**
 * Build a depth-first hierarchy list of workspace graph summaries for the switcher menu.
 * @param items - Unordered graph summary entries.
 * @param resolveParent - Function returning a safe parent graph path for an item.
 * @returns Depth-annotated tree entries with cycle guard.
 */
export function buildGraphHierarchyTree(
  items: readonly GraphSummaryItem[],
  resolveParent: (item: GraphSummaryItem) => string | undefined,
): GraphTreeEntry[] {
  const byPath = new Map(items.map(item => [item.filePath, item]))
  const compareItems = (a: GraphSummaryItem, b: GraphSummaryItem): number =>
    b.updatedAt - a.updatedAt || a.filePath.localeCompare(b.filePath)
  const childrenByParent = new Map<string, GraphSummaryItem[]>()
  const roots: GraphSummaryItem[] = []
  for (const item of items) {
    const parent = resolveParent(item)
    if (parent !== undefined && parent !== item.filePath && byPath.has(parent)) {
      const group = childrenByParent.get(parent)
      if (group !== undefined) group.push(item)
      else childrenByParent.set(parent, [item])
    } else {
      roots.push(item)
    }
  }
  roots.sort(compareItems)
  for (const group of childrenByParent.values()) group.sort(compareItems)
  const visited = new Set<string>()
  const ordered: GraphTreeEntry[] = []
  const visit = (item: GraphSummaryItem, depth: number): void => {
    if (visited.has(item.filePath)) return
    visited.add(item.filePath)
    ordered.push({ item, depth })
    if (depth >= 8) return
    for (const child of childrenByParent.get(item.filePath) ?? []) {
      visit(child, depth + 1)
    }
  }
  for (const rootItem of roots) visit(rootItem, 0)
  const remaining = items.filter(item => !visited.has(item.filePath)).sort(compareItems)
  for (const cycleItem of remaining) visit(cycleItem, 0)
  return ordered
}

/**
 * Read persisted inspector collapsed preference for narrow or wide layout modes.
 * @param narrow - Whether the workbench is currently in narrow mode.
 * @returns Collapsed state boolean.
 */
export function readInspectorPreference(narrow: boolean): boolean {
  const key = narrow ? INSPECTOR_PREF_NARROW_KEY : INSPECTOR_PREF_WIDE_KEY
  try {
    const stored = localStorage.getItem(key)
    if (stored === '1') return true
    if (stored === '0') return false
  } catch {
    // Storage unavailable; fall back to layout default.
  }
  return narrow
}

/**
 * Persist inspector collapsed preference for narrow or wide layout modes.
 * @param narrow - Whether the workbench is currently in narrow mode.
 * @param collapsed - Collapsed state to persist.
 */
export function writeInspectorPreference(narrow: boolean, collapsed: boolean): void {
  const key = narrow ? INSPECTOR_PREF_NARROW_KEY : INSPECTOR_PREF_WIDE_KEY
  try {
    localStorage.setItem(key, collapsed ? '1' : '0')
  } catch {
    // Storage unavailable; keep session-local state only.
  }
}

/**
 * Measure the effective container width for responsive narrow-pane detection.
 * @param el - Root section element.
 * @returns Measured pixel width, falling back to `window.innerWidth` or `1024`.
 */
export function readEffectiveContainerWidth(el: HTMLElement | null): number {
  if (el !== null) {
    const rectWidth = el.getBoundingClientRect().width
    if (rectWidth > 0) return rectWidth
    if (el.clientWidth > 0) return el.clientWidth
  }
  return typeof window !== 'undefined' && window.innerWidth > 0 ? window.innerWidth : 1024
}

/**
 * Merge remote graph summaries, local workspace paths, and active child link, sorting the active file first.
 * @param graphSummaries - Summaries fetched from remote.
 * @param workspaceGraphPaths - Cached workspace graph paths from the store.
 * @param linkedGraph - Currently selected node's child subgraph path, if any.
 * @param activeFilePath - Currently open workspace graph path.
 * @returns Deduplicated, sorted summary list.
 */
export function mergeGraphSummaries(
  graphSummaries: readonly GraphSummaryItem[],
  workspaceGraphPaths: readonly string[],
  linkedGraph: string | undefined,
  activeFilePath: string | undefined,
): GraphSummaryItem[] {
  const byPath = new Map<string, GraphSummaryItem>()
  for (const item of graphSummaries) byPath.set(item.filePath, item)
  for (const path of workspaceGraphPaths) {
    if (!byPath.has(path)) byPath.set(path, { filePath: path, nodeCount: 0, edgeCount: 0, updatedAt: 0 })
  }
  if (linkedGraph !== undefined && !byPath.has(linkedGraph)) {
    byPath.set(linkedGraph, { filePath: linkedGraph, nodeCount: 0, edgeCount: 0, updatedAt: 0 })
  }
  return [...byPath.values()].sort((a, b) => {
    if (a.filePath === activeFilePath) return -1
    if (b.filePath === activeFilePath) return 1
    return b.updatedAt - a.updatedAt || a.filePath.localeCompare(b.filePath)
  })
}

/**
 * Reconstruct the breadcrumb ancestor chain from persisted `parentGraph` links or the live drill-down trail.
 * @param params - Current summaries, parent metadata, navigation trail, and metadata lookup callback.
 * @returns Ordered root-to-parent breadcrumb steps (max 8).
 */
export function computeBreadcrumbAncestors(params: {
  readonly mergedGraphSummaries: readonly GraphSummaryItem[]
  readonly parentGraphPath: string | undefined
  readonly parentNodeId: string | undefined
  readonly workspaceFilePath: string | undefined
  readonly trail: readonly TrailStep[]
  readonly peekMeta: (path: string) => {
    readonly name?: string | undefined
    readonly parentGraph?: string | undefined
    readonly parentNodeId?: string | undefined
  } | undefined
  readonly sessionFallback: string
}): BreadcrumbStep[] {
  const { mergedGraphSummaries, parentGraphPath, parentNodeId, workspaceFilePath, trail, peekMeta, sessionFallback } = params
  const summaryByPath = new Map(mergedGraphSummaries.map(item => [item.filePath, item]))
  const trailByPath = new Map<string, { focus?: string; index: number }>()
  for (let idx = 0; idx < trail.length; idx += 1) {
    const step = trail[idx]
    if (step !== undefined) {
      trailByPath.set(step.path, { ...(step.focus === undefined ? {} : { focus: step.focus }), index: idx })
    }
  }
  if (parentGraphPath !== undefined) {
    const visited = new Set<string>()
    if (workspaceFilePath !== undefined) visited.add(workspaceFilePath)
    const chain: BreadcrumbStep[] = []
    let cursor: string | undefined = parentGraphPath
    let childFocus: string | undefined = parentNodeId
    while (cursor !== undefined && chain.length < 8 && !visited.has(cursor)) {
      visited.add(cursor)
      const summary = summaryByPath.get(cursor)
      const cached = peekMeta(cursor)
      const trailEntry = trailByPath.get(cursor)
      const title = friendlyGraphTitle(summary?.name ?? cached?.name, cursor, cursor, sessionFallback)
      const focusNodeId = childFocus ?? trailEntry?.focus
      chain.push({
        path: cursor,
        title,
        ...(focusNodeId === undefined ? {} : { focusNodeId }),
        ...(trailEntry === undefined ? {} : { trailIndex: trailEntry.index }),
      })
      const rawNextParent = summary?.parentGraph ?? cached?.parentGraph
      const rawNextFocus = summary?.parentNodeId ?? cached?.parentNodeId
      childFocus = rawNextFocus?.trim() || undefined
      cursor = isSafeGraphRelPath(rawNextParent)
    }
    return chain.reverse()
  }
  if (trail.length === 0) return []
  const sliceOffset = Math.max(0, trail.length - 8)
  return trail.slice(-8).map((step, index) => {
    const summary = summaryByPath.get(step.path)
    const cached = peekMeta(step.path)
    return {
      path: step.path,
      title: friendlyGraphTitle(summary?.name ?? cached?.name, step.path, step.path, sessionFallback),
      ...(step.focus === undefined ? {} : { focusNodeId: step.focus }),
      trailIndex: sliceOffset + index,
    }
  })
}

type SessionsSnapshot = Parameters<Parameters<PropsRuntime<'sidebar.right.pane.tab'>['useSessions']>[0]>[0]
type WorkspacesSnapshot = Parameters<Parameters<PropsRuntime<'sidebar.right.pane.tab'>['useWorkspaces']>[0]>[0]

/**
 * Group non-subagent Sessions by workspace for the Send-to-Session target picker.
 * @param sessions - Sessions store snapshot.
 * @param workspaces - Workspaces store snapshot.
 * @param sessionId - Owning Session identifier.
 * @param t - Locale lookup function.
 * @returns Ordered {@link SendTargetGroup} list.
 */
export function buildSendTargetGroups(
  sessions: SessionsSnapshot,
  workspaces: WorkspacesSnapshot,
  sessionId: string,
  t: (key: GraphKey) => string,
): SendTargetGroup[] {
  const titleOf = (id: SessionId): { title: string; updatedAt: number } | undefined => {
    const summary = sessions.byId[id]
    if (summary === undefined || summary.origin === 'subagent') return undefined
    const values: Readonly<Record<string, unknown>> = sessions.projectionsBySession[id]?.values ?? {}
    const raw = values.title
    const title = typeof raw === 'string' ? raw.trim() : ''
    return {
      title: title !== '' ? title : summary.blank ? t('sendNewSession') : t('sendUntitled'),
      updatedAt: summary.updatedAt,
    }
  }
  const groups: SendTargetGroup[] = []
  const seen = new Set<string>()
  const add = (id: SessionId, group: SendTargetGroup): void => {
    const info = titleOf(id)
    if (info === undefined || seen.has(id)) return
    seen.add(id)
    group.sessions.push({ sessionId: id, title: info.title, updatedAt: info.updatedAt })
  }
  for (const workspace of workspaces.items) {
    const title = workspace.title === DEFAULT_WORKSPACE_TITLE ? t('sendDefaultWorkspace') : workspace.title
    const group: SendTargetGroup = { id: workspace.workspaceId, title, sessions: [] }
    for (const id of workspace.sessionIds) add(id, group)
    if (group.sessions.length > 0) groups.push(group)
  }
  const ungrouped: SendTargetGroup = { id: 'ungrouped', title: t('sendUngrouped'), sessions: [] }
  for (const id of sessions.ids) add(id, ungrouped)
  if (ungrouped.sessions.length > 0) groups.push(ungrouped)
  if (!seen.has(sessionId)) {
    const info = titleOf(sessionId as SessionId)
    if (info !== undefined) {
      groups.unshift({
        id: 'current',
        title: t('sendCurrentSession'),
        sessions: [{ sessionId, title: info.title, updatedAt: info.updatedAt }],
      })
    }
  }
  return groups
}

/**
 * Compute 2-hop upstream/downstream focus highlighting around hovered or selected non-frame nodes.
 * @param projectedNodes - Visible/collapsed-projected canvas nodes.
 * @param projectedEdges - Visible/collapsed-projected canvas edges.
 * @param hoveredNodeId - Currently hovered node id or `null`.
 * @param query - Active search query (disables focus dimming when non-empty).
 * @returns Computed {@link GraphFlowHighlight}.
 */
export function computeFlowHighlight(
  projectedNodes: readonly AnyGraphNode[],
  projectedEdges: readonly GraphEdge[],
  hoveredNodeId: string | null,
  query: string,
): GraphFlowHighlight {
  if (query.trim() !== '') return { active: false, connectedNodes: new Set(), connectedEdges: new Set() }
  const selectedIds = projectedNodes.filter(node => node.selected && !isFrameNode(node)).map(node => node.id)
  const anchors = hoveredNodeId !== null
    ? [hoveredNodeId]
    : selectedIds.length >= 1 && selectedIds.length <= 2
      ? selectedIds
      : []
  if (anchors.length === 0 || projectedEdges.length === 0) {
    return { active: false, connectedNodes: new Set(), connectedEdges: new Set() }
  }
  const connectedNodes = new Set<string>(anchors)
  const connectedEdges = new Set<string>()
  let frontierUp = new Set<string>(anchors)
  for (let hop = 0; hop < 2 && frontierUp.size > 0; hop += 1) {
    const nextUp = new Set<string>()
    for (const edge of projectedEdges) {
      if (edge.hidden) continue
      if (frontierUp.has(edge.target)) {
        connectedEdges.add(edge.id)
        if (!connectedNodes.has(edge.source)) {
          connectedNodes.add(edge.source)
          nextUp.add(edge.source)
        }
      }
    }
    frontierUp = nextUp
  }
  let frontierDown = new Set<string>(anchors)
  for (let hop = 0; hop < 2 && frontierDown.size > 0; hop += 1) {
    const nextDown = new Set<string>()
    for (const edge of projectedEdges) {
      if (edge.hidden) continue
      if (frontierDown.has(edge.source)) {
        connectedEdges.add(edge.id)
        if (!connectedNodes.has(edge.target)) {
          connectedNodes.add(edge.target)
          nextDown.add(edge.target)
        }
      }
    }
    frontierDown = nextDown
  }
  if (connectedEdges.size === 0) {
    return { active: false, connectedNodes: new Set(), connectedEdges: new Set() }
  }
  return { active: true, connectedNodes, connectedEdges }
}

/**
 * Project canvas nodes for React Flow rendering: strip `parentId` (keeping absolute coordinates)
 * and attach search or flow-highlight CSS classes.
 * @param projectedNodes - Nodes after collapsed-frame projection.
 * @param query - Active search query.
 * @param hitIds - Set of matching search hit node IDs.
 * @param activeHitId - Currently focused search hit ID.
 * @param flowHighlight - Current 2-hop flow-highlight state.
 * @returns Render-ready React Flow node array.
 */
export function computeViewNodes(
  projectedNodes: readonly AnyGraphNode[],
  query: string,
  hitIds: ReadonlySet<string>,
  activeHitId: string | undefined,
  flowHighlight: GraphFlowHighlight,
): AnyGraphNode[] {
  const hasSearch = query.trim() !== ''
  return projectedNodes.map((node) => {
    // Store and host tools treat node.position as absolute canvas coordinates; strip React Flow's
    // relative-offset parentId here so nested layer children stay aligned with their frame.
    const base = node.parentId === undefined ? node : (() => {
      const { parentId: _rfParentId, ...rest } = node
      return rest as AnyGraphNode
    })()
    if (hasSearch) {
      return {
        ...base,
        className: hitIds.has(node.id)
          ? (node.id === activeHitId ? 'avenlo-graph-hit' : 'avenlo-graph-match')
          : 'avenlo-graph-dim',
      }
    }
    if (flowHighlight.active && !isFrameNode(base)) {
      return {
        ...base,
        className: flowHighlight.connectedNodes.has(node.id)
          ? 'avenlo-graph-flow-lit'
          : 'avenlo-graph-flow-dim',
      }
    }
    return base
  })
}

/**
 * Strip `parentId` from nodes whose parent frame/node was removed.
 * @param nodes - Remaining graph nodes.
 * @param removedIds - Set of deleted node IDs.
 * @returns Updated node list with dangling `parentId` properties removed.
 */
export function detachRemovedParents(nodes: readonly AnyGraphNode[], removedIds: ReadonlySet<string>): AnyGraphNode[] {
  return nodes
    .filter(node => !removedIds.has(node.id))
    .map((node) => {
      if (node.parentId !== undefined && removedIds.has(node.parentId)) {
        const { parentId: _removed, ...rest } = node
        return rest
      }
      return node
    })
}

/**
 * Clone a selected subset of nodes and internal edges with fresh IDs and a `(32, 32)` offset.
 * @param picked - Nodes selected for duplication.
 * @param allEdges - Full graph edge list.
 * @returns Cloned nodes and internal edges with `selected: false`.
 */
export function cloneGraphSelection(
  picked: readonly AnyGraphNode[],
  allEdges: readonly GraphEdge[],
): { readonly clones: AnyGraphNode[]; readonly clonedEdges: GraphEdge[] } {
  const idMap = new Map<string, string>()
  for (const node of picked) {
    idMap.set(node.id, nextGraphId('n'))
  }
  const clones = picked.map((node) => {
    const id = idMap.get(node.id) ?? nextGraphId('n')
    const nextParentId = node.parentId === undefined ? undefined : (idMap.get(node.parentId) ?? node.parentId)
    return {
      ...node,
      id,
      ...(nextParentId === undefined ? {} : { parentId: nextParentId }),
      selected: false,
      position: { x: node.position.x + 32, y: node.position.y + 32 },
      data: { ...node.data },
    } as AnyGraphNode
  })
  const clonedEdges = allEdges
    .filter(edge => idMap.has(edge.source) && idMap.has(edge.target))
    .map(edge => ({
      ...edge,
      id: nextGraphId('e'),
      source: idMap.get(edge.source) ?? edge.source,
      target: idMap.get(edge.target) ?? edge.target,
      selected: false,
    }))
  return { clones, clonedEdges }
}

/**
 * Align or distribute selected nodes while keeping unselected nodes unchanged.
 * @param nodes - Full node array.
 * @param mode - Alignment axis or horizontal distribution mode.
 * @returns Updated node array, or `undefined` when selection count is below minimum.
 */
export function applySelectionArrangement(
  nodes: readonly AnyGraphNode[],
  mode: 'left' | 'top' | 'distribute',
): AnyGraphNode[] | undefined {
  const picked = nodes.filter(node => node.selected)
  if (mode === 'distribute' ? picked.length < 3 : picked.length < 2) return undefined
  const arranged = mode === 'distribute' ? distributeNodes(picked, 'horizontal') : alignNodes(picked, mode)
  const byId = new Map(arranged.map(node => [node.id, node]))
  return nodes.map(node => byId.get(node.id) ?? node)
}

/**
 * Create a new typed shape node with shape-specific default attributes or sequence entries.
 * @param params - Shape variant, canvas center, localized labels, and optional carried metadata.
 * @returns Initialized {@link GraphNode}.
 */
export function buildShapeNode(params: {
  readonly shape: NodeShape
  readonly center: { readonly x: number; readonly y: number }
  readonly label: string
  readonly seqParticipantA: string
  readonly seqParticipantB: string
  readonly seqMsgReq: string
  readonly seqMsgRes: string
  readonly carried: Pick<GraphNode['data'], 'carried'>
}): GraphNode {
  const { shape, center, label, seqParticipantA, seqParticipantB, seqMsgReq, seqMsgRes, carried } = params
  return {
    id: nextGraphId('s'),
    type: 'graph',
    position: { x: center.x - 110, y: center.y - 60 },
    data: {
      label,
      shape,
      ...(shape === 'class' ? { attributes: ['+ id: string'], methods: ['+ save(): void'] } : {}),
      ...(shape === 'sequence'
        ? {
          participants: [seqParticipantA, seqParticipantB],
          messages: [seqMsgReq, seqMsgRes],
        }
        : {}),
      ...(shape === 'component' ? { attributes: ['«component»'] } : {}),
      ...(shape === 'database' ? { attributes: ['id: uuid'] } : {}),
      ...(shape === 'entity' ? { attributes: ['id: uuid'] } : {}),
      ...carried,
    },
  }
}

/** Outcome of {@link computeAutoLayoutGraph}. */
export interface AutoLayoutOutcome {
  readonly nodesChanged: boolean
  readonly edgesChanged: boolean
  readonly nextNodes: AnyGraphNode[]
  readonly nextEdges: GraphEdge[]
}

/**
 * Compute compound layout coordinates, frame sizes, and vertical/horizontal edge port handles.
 * @param currentNodes - Current canvas nodes.
 * @param currentEdges - Current canvas edges.
 * @param graphType - Optional top-level graph category influencing default layout direction.
 * @param direction - Explicit direction override or `'auto'`.
 * @returns Updated nodes/edges and change flags.
 */
export function computeAutoLayoutGraph(
  currentNodes: readonly AnyGraphNode[],
  currentEdges: readonly GraphEdge[],
  graphType: GraphType | undefined,
  direction: 'auto' | 'TB' | 'LR',
): AutoLayoutOutcome {
  const boxInputById = new Map<string, { readonly width: number; readonly height: number }>()
  const inputs = currentNodes.map((node) => {
    const isFrame = isFrameNode(node)
    const isMaterial = isMaterialNode(node)
    const kind = isFrame ? 'frame' : isMaterial ? node.data.material : undefined
    const shape = !isFrame && !isMaterial ? node.data.shape : undefined
    const collapsed = isMaterial ? undefined : node.data.collapsed
    const rawWidth = collapsed === true ? (node.width ?? node.measured?.width) : (node.measured?.width ?? node.width)
    const rawHeight = collapsed === true ? (node.height ?? node.measured?.height) : (node.measured?.height ?? node.height)
    const canonical = defaultNodeBox({
      ...(kind === undefined ? {} : { kind }),
      ...(shape === undefined ? {} : { shape }),
      ...(collapsed === undefined ? {} : { collapsed }),
    })
    const width = !isFrame && collapsed !== true
      ? Math.max(canonical.width, rawWidth ?? 0)
      : rawWidth
    const height = !isFrame && collapsed !== true
      ? Math.max(canonical.height, rawHeight ?? 0)
      : rawHeight
    const resolved = defaultNodeBox({
      ...(kind === undefined ? {} : { kind }),
      ...(shape === undefined ? {} : { shape }),
      ...(width === undefined ? {} : { width }),
      ...(height === undefined ? {} : { height }),
      ...(collapsed === undefined ? {} : { collapsed }),
    })
    boxInputById.set(node.id, resolved)
    return {
      id: node.id,
      x: node.position.x,
      y: node.position.y,
      ...(width === undefined ? {} : { width }),
      ...(height === undefined ? {} : { height }),
      ...(kind === undefined ? {} : { kind }),
      ...(shape === undefined ? {} : { shape }),
      ...(node.parentId === undefined ? {} : { parentId: node.parentId }),
      ...(collapsed === undefined ? {} : { collapsed }),
    }
  })

  const outputs = layoutCompoundGraph(
    {
      nodes: inputs,
      edges: currentEdges.map(edge => ({ id: edge.id, source: edge.source, target: edge.target })),
    },
    { direction, ...(graphType === undefined ? {} : { graphType }) },
  )
  const byId = new Map(outputs.map(item => [item.id, item]))

  let nodesChanged = false
  const nextNodes: AnyGraphNode[] = []
  for (const node of currentNodes) {
    const next = byId.get(node.id)
    if (next === undefined) {
      nextNodes.push(node)
      continue
    }
    if (isFrameNode(node)) {
      const collapsed = node.data.collapsed === true
      const nextW = collapsed ? node.width : (next.width ?? node.width)
      const nextH = collapsed ? node.height : (next.height ?? node.height)
      if (
        node.position.x !== next.x
        || node.position.y !== next.y
        || nextW !== node.width
        || nextH !== node.height
      ) {
        nodesChanged = true
      }
      if (collapsed) {
        nextNodes.push({ ...node, position: { x: next.x, y: next.y } })
        continue
      }
      nextNodes.push({
        ...node,
        position: { x: next.x, y: next.y },
        ...(nextW === undefined ? {} : { width: nextW }),
        ...(nextH === undefined ? {} : { height: nextH }),
        ...(nextW === undefined && nextH === undefined
          ? {}
          : {
            style: {
              ...(node.style ?? {}),
              ...(nextW === undefined ? {} : { width: nextW }),
              ...(nextH === undefined ? {} : { height: nextH }),
            },
          }),
        ...(node.measured !== undefined && nextW !== undefined && nextH !== undefined
          ? { measured: { width: nextW, height: nextH } }
          : {}),
      })
      continue
    }
    if (node.position.x !== next.x || node.position.y !== next.y) {
      nodesChanged = true
    }
    nextNodes.push({
      ...node,
      position: { x: next.x, y: next.y },
    })
  }

  const centerById = new Map<string, { readonly cx: number; readonly cy: number }>()
  for (const node of nextNodes) {
    const fallback = boxInputById.get(node.id)
    const width = isFrameNode(node)
      ? (node.width ?? node.measured?.width ?? fallback?.width ?? 520)
      : (node.measured?.width ?? node.width ?? fallback?.width ?? 340)
    const height = isFrameNode(node)
      ? (node.height ?? node.measured?.height ?? fallback?.height ?? 240)
      : (node.measured?.height ?? node.height ?? fallback?.height ?? 150)
    centerById.set(node.id, {
      cx: node.position.x + width / 2,
      cy: node.position.y + height / 2,
    })
  }

  let edgesChanged = false
  const nextEdges: GraphEdge[] = []
  for (const edge of currentEdges) {
    const src = centerById.get(edge.source)
    const tgt = centerById.get(edge.target)
    if (src === undefined || tgt === undefined) {
      nextEdges.push(edge)
      continue
    }
    const dx = tgt.cx - src.cx
    const dy = tgt.cy - src.cy
    const downward = dy > Math.abs(dx) * 0.55 && dy > 24
    if (downward) {
      if (edge.sourceHandle === 'bottom' && edge.targetHandle === 'top') {
        nextEdges.push(edge)
        continue
      }
      edgesChanged = true
      nextEdges.push({ ...edge, sourceHandle: 'bottom', targetHandle: 'top' })
      continue
    }
    if (edge.sourceHandle === undefined && edge.targetHandle === undefined) {
      nextEdges.push(edge)
      continue
    }
    edgesChanged = true
    const { sourceHandle: _removedSource, targetHandle: _removedTarget, ...rest } = edge
    nextEdges.push(rest)
  }

  return { nodesChanged, edgesChanged, nextNodes, nextEdges }
}

const GRAPH_ERROR_STATUS_KEYS: ReadonlySet<GraphKey> = new Set([
  'saveFailed',
  'attachmentFailed',
  'sendFailed',
  'openFailed',
  'invalid',
  'saveFailedDownloaded',
  'renameFailed',
  'exportFailed',
  'exportCopyFailed',
  'exportGraphFailed',
])

const GRAPH_WARNING_STATUS_KEYS: ReadonlySet<GraphKey> = new Set([
  'externalChange',
  'externalConflict',
  'workspaceTargetExists',
])

/**
 * Determine whether a store status notice key should be styled as an error in the footer.
 * @param key - Active localized status key, if any.
 * @returns `true` when the key represents a failure notice.
 */
export function isGraphStatusError(key: GraphKey | undefined): boolean {
  return key !== undefined && GRAPH_ERROR_STATUS_KEYS.has(key)
}

/**
 * Determine whether a store status notice key should be styled as a warning in the footer.
 * @param key - Active localized status key, if any.
 * @returns `true` when the key represents a conflict or overwrite warning.
 */
export function isGraphStatusWarning(key: GraphKey | undefined): boolean {
  return key !== undefined && GRAPH_WARNING_STATUS_KEYS.has(key)
}

/**
 * Check whether a DOM event target is a native or content-editable text entry element.
 * @param target - Event target or active element to test.
 * @returns `true` when keyboard/paste shortcuts should yield to text editing.
 */
export function isEditableElementTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false
  if (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT') {
    return true
  }
  if (target.isContentEditable) return true
  const editableAttr = target.getAttribute('contenteditable')
  if (editableAttr !== null && editableAttr.toLowerCase() !== 'false') return true
  if (target.closest('[contenteditable=""], [contenteditable="true"], [contenteditable="plaintext-only"]') !== null) {
    return true
  }
  return false
}

/**
 * Serialize current React Flow nodes and edges into an offline {@link GraphExportDocument}
 * enriched with measured box dimensions for crisp SVG/Markdown/Mermaid output.
 * @param state - Current nodes, edges, and preserved document metadata.
 * @param displayTitle - Friendly localized graph title for the exported header.
 * @returns Exportable graph document with resolved node sizes.
 */
export function buildGraphExportDocument(
  state: {
    readonly nodes: readonly AnyGraphNode[]
    readonly edges: readonly GraphEdge[]
    readonly documentMeta: GraphDocumentMeta
  },
  displayTitle: string,
): GraphExportDocument {
  const serialized = fromGraph(state.nodes, state.edges, displayTitle, state.documentMeta)
  const sizeById = new Map(
    state.nodes.map(node => [
      node.id,
      {
        width: node.measured?.width ?? node.width,
        height: node.measured?.height ?? node.height,
      },
    ]),
  )
  return {
    ...serialized,
    name: displayTitle,
    nodes: serialized.nodes.map((node) => {
      const size = sizeById.get(node.id)
      const width = node.width ?? size?.width
      const height = node.height ?? size?.height
      return {
        ...node,
        ...(width !== undefined && Number.isFinite(width) && width > 0 ? { width } : {}),
        ...(height !== undefined && Number.isFinite(height) && height > 0 ? { height } : {}),
      }
    }),
  }
}
