/**
 * Global Command Palette model, fuzzy ranking, grouping, and runtime adapter.
 * Connects strictly to live runtime services (sessions, workspaces, layout,
 * settings shell, theme, and registered slash commands) with zero fake data.
 */
import type { ComponentType } from 'react'
import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type { ISessions, SessionSummary } from '@deepseek-ai/dsh-api-session-controller/client'
import type { TranslateNS } from '@deepseek-ai/dsh-client-locale/client'
import type { IconProps } from '@deepseek-ai/dsh-client-ui-primitives'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { CommandKey } from './locales.ts'
import type { CommandUiRuntime, PaletteSlashCommand } from './service.ts'

/** Logical category of one palette entry. */
export type PaletteCategory = 'quick' | 'navigation' | 'workspaces' | 'sessions' | 'commands' | 'theme'

/** Theme preference values supported by the runtime theme service. */
export type PaletteThemePreference = 'light' | 'dark' | 'system'

/** Built-in icon kind rendered by the palette row when no custom icon is supplied. */
export type PaletteIconKind =
  | 'new-session'
  | 'companion'
  | 'schedules'
  | 'graph'
  | 'plugins'
  | 'mcp'
  | 'settings-general'
  | 'settings-models'
  | 'settings-voice'
  | 'settings-pet'
  | 'settings-knowledge'
  | 'settings-memory'
  | 'workspace'
  | 'session'
  | 'command'
  | 'theme-light'
  | 'theme-dark'
  | 'theme-system'

/** One actionable row inside the Command Palette. */
export interface PaletteItem {
  readonly id: string
  readonly category: Exclude<PaletteCategory, 'quick'>
  readonly title: string
  readonly subtitle?: string
  readonly badge?: string
  readonly active?: boolean
  readonly slashHint?: string
  readonly iconKind: PaletteIconKind
  readonly icon?: ComponentType<IconProps>
  readonly searchTerms: readonly string[]
  /** Priority for empty-search Quick Actions (lower ranks earlier); undefined stays in its own category. */
  readonly quickOrder?: number
  readonly run: () => void | Promise<void>
}

/** One rendered group inside the palette result list. */
export interface PaletteGroup {
  readonly id: PaletteCategory
  readonly heading: string
  readonly items: readonly PaletteItem[]
}

/** Live workspace summary read from the runtime workspace controller. */
export interface PaletteWorkspaceRecord {
  readonly workspaceId: string
  readonly title: string
  readonly directory?: string
  readonly sessionIds: readonly SessionId[]
}

/** Runtime snapshot read by the Command Palette on every render / update. */
export interface CommandPaletteSnapshot {
  readonly activeSessionId: SessionId | undefined
  readonly activePanelId: string | null
  readonly mainPanels: ReadonlySet<string>
  readonly settingsSections: ReadonlySet<string>
  readonly hasSettingsShell: boolean
  readonly hasNewSession: boolean
  readonly hasPluginMcpEntry: boolean
  readonly workspaces: readonly PaletteWorkspaceRecord[]
  readonly sessions: readonly SessionSummary[]
  readonly archivedSessionIds: ReadonlySet<SessionId>
  readonly commands: readonly PaletteSlashCommand[]
  readonly themePreference: PaletteThemePreference | undefined
}

/** Actions the Command Palette invokes against the live client runtime. */
export interface CommandPaletteActions {
  startSession(workspaceId?: string): void
  openPanel(panelId: string | null): void
  openMcpServers(): void
  openSettings(sectionId?: string): void
  openWorkspace(workspaceId: string): void
  openSession(sessionId: SessionId): void
  invokeCommand(sessionId: SessionId | undefined, name: string): boolean
  setTheme(preference: PaletteThemePreference): void
}

/** Reactive runtime adapter passed into the Command Palette component. */
export interface CommandPaletteAdapter {
  getSnapshot(): CommandPaletteSnapshot
  subscribe(listener: () => void): () => void
  /** Optional hook triggered whenever the palette opens to refresh live data and prewarm commands. */
  warm?(): void
  readonly actions: CommandPaletteActions
}

const CATEGORY_ORDER: readonly PaletteCategory[] = [
  'quick',
  'navigation',
  'workspaces',
  'sessions',
  'commands',
  'theme',
]

const GROUP_LABEL_KEYS: Readonly<Record<PaletteCategory, CommandKey>> = {
  quick: 'palette.group.quick',
  navigation: 'palette.group.navigation',
  workspaces: 'palette.group.workspaces',
  sessions: 'palette.group.sessions',
  commands: 'palette.group.commands',
  theme: 'palette.group.theme',
}

/** Maximum number of recent sessions surfaced in the palette to keep scanning crisp. */
const MAX_RECENT_SESSIONS = 12

/**
 * Score one query token against one normalized candidate string.
 * Exact > prefix > word boundary > contiguous substring > single-word ordered subsequence.
 */
function scoreToken(token: string, candidate: string): number {
  if (candidate === '') return 0
  if (candidate === token) return 100
  if (candidate.startsWith(token)) return 85
  const idx = candidate.indexOf(token)
  if (idx !== -1) {
    const prev = candidate[idx - 1]
    const boundary = prev === ' ' || prev === '/' || prev === '-' || prev === '_' || prev === '·' || prev === '.'
    return boundary ? 72 : Math.max(48, 65 - Math.min(idx, 16))
  }
  // Subsequence match runs within individual words/segments so unrelated words
  // cannot accidentally string letters together across spaces.
  let bestWordScore = 0
  for (const word of candidate.split(/[\s/·]+/u)) {
    if (word.length < token.length) continue
    let pos = 0
    let gaps = 0
    let last = -1
    let matched = true
    for (let i = 0; i < token.length; i += 1) {
      const found = word.indexOf(token.charAt(i), pos)
      if (found === -1) { matched = false; break }
      if (last !== -1 && found > last + 1) gaps += found - last - 1
      last = found
      pos = found + 1
    }
    if (!matched) continue
    const score = Math.max(12, 40 - Math.min(gaps, 28))
    if (score > bestWordScore) bestWordScore = score
  }
  return bestWordScore
}

/**
 * Compute fuzzy relevance score for one palette item against a search query.
 * Every whitespace-separated token must match at least one searchable field.
 * @param item - candidate palette item.
 * @param rawQuery - user search text.
 * @returns positive score on match, or 0 when excluded.
 */
export function scorePaletteItem(item: PaletteItem, rawQuery: string): number {
  const normalized = rawQuery.trim().toLowerCase()
  if (normalized === '') return 1
  const tokens = normalized.split(/\s+/u).filter(Boolean)
  if (tokens.length === 0) return 1

  const fields = [
    item.title.toLowerCase(),
    ...(item.slashHint !== undefined ? [item.slashHint.toLowerCase(), item.slashHint.replace(/^\//u, '').toLowerCase()] : []),
    ...(item.subtitle !== undefined ? [item.subtitle.toLowerCase()] : []),
    ...item.searchTerms.map(term => term.toLowerCase()),
  ]

  let total = 0
  for (const token of tokens) {
    const stripped = token.startsWith('/') && token.length > 1 ? token.slice(1) : token
    let best = 0
    for (const [i, field] of fields.entries()) {
      const weight = i === 0 ? 1.25 : i === 1 ? 1.15 : 1
      const direct = scoreToken(token, field)
      const withoutSlash = stripped !== token ? scoreToken(stripped, field) : 0
      const score = Math.max(direct, withoutSlash) * weight
      if (score > best) best = score
    }
    if (best === 0) return 0
    total += best
  }
  const totalMultiplier = normalized.startsWith('/') && item.slashHint !== undefined ? 1.25 : 1
  return total * totalMultiplier
}

/**
 * Build the complete ordered list of actionable palette items from the live snapshot.
 * @param snapshot - live runtime snapshot.
 * @param actions - runtime invocation handlers.
 * @param t - `command` namespace translator.
 * @returns deduplicated palette items backed solely by live runtime state.
 */
export function buildPaletteItems(
  snapshot: CommandPaletteSnapshot,
  actions: CommandPaletteActions,
  t: TranslateNS<'command'>,
): readonly PaletteItem[] {
  const items: PaletteItem[] = []
  const workspaceBySession = new Map<SessionId, PaletteWorkspaceRecord>()
  for (const ws of snapshot.workspaces) {
    for (const sid of ws.sessionIds) workspaceBySession.set(sid, ws)
  }

  // 1. Navigation & Settings
  if (snapshot.hasNewSession) {
    items.push({
      id: 'nav:new-session',
      category: 'navigation',
      title: t('palette.nav.newSession'),
      subtitle: t('palette.nav.newSessionDesc'),
      iconKind: 'new-session',
      searchTerms: [t('palette.nav.newSessionKeywords')],
      quickOrder: 1,
      run: () => { actions.startSession() },
    })
  }
  if (snapshot.mainPanels.has('avenlo-companion')) {
    items.push({
      id: 'nav:companion',
      category: 'navigation',
      title: t('palette.nav.companion'),
      subtitle: t('palette.nav.companionDesc'),
      iconKind: 'companion',
      active: snapshot.activePanelId === 'avenlo-companion',
      searchTerms: [t('palette.nav.companionKeywords'), 'avenlo-companion'],
      quickOrder: 2,
      run: () => { actions.openPanel('avenlo-companion') },
    })
  }
  if (snapshot.mainPanels.has('schedules')) {
    items.push({
      id: 'nav:schedules',
      category: 'navigation',
      title: t('palette.nav.schedules'),
      subtitle: t('palette.nav.schedulesDesc'),
      iconKind: 'schedules',
      active: snapshot.activePanelId === 'schedules',
      searchTerms: [t('palette.nav.schedulesKeywords'), 'schedules'],
      run: () => { actions.openPanel('schedules') },
    })
  }
  if (snapshot.mainPanels.has('avenlo-graph-panel')) {
    items.push({
      id: 'nav:graph',
      category: 'navigation',
      title: t('palette.nav.graph'),
      subtitle: t('palette.nav.graphDesc'),
      iconKind: 'graph',
      active: snapshot.activePanelId === 'avenlo-graph-panel',
      searchTerms: [t('palette.nav.graphKeywords'), 'avenlo-graph-panel'],
      run: () => { actions.openPanel('avenlo-graph-panel') },
    })
  }
  if (snapshot.mainPanels.has('plugins')) {
    items.push({
      id: 'nav:plugins',
      category: 'navigation',
      title: t('palette.nav.plugins'),
      subtitle: t('palette.nav.pluginsDesc'),
      iconKind: 'plugins',
      active: snapshot.activePanelId === 'plugins',
      searchTerms: [t('palette.nav.pluginsKeywords'), 'plugins'],
      quickOrder: 3,
      run: () => { actions.openPanel('plugins') },
    })
  }
  if (snapshot.hasPluginMcpEntry) {
    items.push({
      id: 'nav:mcp-servers',
      category: 'navigation',
      title: t('palette.nav.mcpServers'),
      subtitle: t('palette.nav.mcpServersDesc'),
      iconKind: 'mcp',
      searchTerms: [t('palette.nav.mcpServersKeywords'), 'mcp-servers'],
      quickOrder: 4,
      run: () => { actions.openMcpServers() },
    })
  }

  const settingsCatalog: readonly {
    readonly sectionId: string
    readonly titleKey: CommandKey
    readonly descKey: CommandKey
    readonly keywordsKey: CommandKey
    readonly iconKind: PaletteIconKind
    readonly quickOrder?: number
  }[] = [
    {
      sectionId: 'general',
      titleKey: 'palette.nav.settingsGeneral',
      descKey: 'palette.nav.settingsGeneralDesc',
      keywordsKey: 'palette.nav.settingsGeneralKeywords',
      iconKind: 'settings-general',
      quickOrder: 5,
    },
    {
      sectionId: 'models',
      titleKey: 'palette.nav.settingsModels',
      descKey: 'palette.nav.settingsModelsDesc',
      keywordsKey: 'palette.nav.settingsModelsKeywords',
      iconKind: 'settings-models',
    },
    {
      sectionId: 'avenlo-voice',
      titleKey: 'palette.nav.settingsVoice',
      descKey: 'palette.nav.settingsVoiceDesc',
      keywordsKey: 'palette.nav.settingsVoiceKeywords',
      iconKind: 'settings-voice',
    },
    {
      sectionId: 'avenlo-pet',
      titleKey: 'palette.nav.settingsPet',
      descKey: 'palette.nav.settingsPetDesc',
      keywordsKey: 'palette.nav.settingsPetKeywords',
      iconKind: 'settings-pet',
    },
    {
      sectionId: 'avenlo-knowledge',
      titleKey: 'palette.nav.settingsKnowledge',
      descKey: 'palette.nav.settingsKnowledgeDesc',
      keywordsKey: 'palette.nav.settingsKnowledgeKeywords',
      iconKind: 'settings-knowledge',
    },
    {
      sectionId: 'avenlo-memory',
      titleKey: 'palette.nav.settingsMemory',
      descKey: 'palette.nav.settingsMemoryDesc',
      keywordsKey: 'palette.nav.settingsMemoryKeywords',
      iconKind: 'settings-memory',
    },
  ]

  let addedAnySettings = false
  if (snapshot.hasSettingsShell) {
    for (const entry of settingsCatalog) {
      if (!snapshot.settingsSections.has(entry.sectionId)) continue
      addedAnySettings = true
      items.push({
        id: `settings:${entry.sectionId}`,
        category: 'navigation',
        title: t(entry.titleKey),
        subtitle: t(entry.descKey),
        iconKind: entry.iconKind,
        searchTerms: [t(entry.keywordsKey), entry.sectionId],
        ...(entry.quickOrder === undefined ? {} : { quickOrder: entry.quickOrder }),
        run: () => { actions.openSettings(entry.sectionId) },
      })
    }
    if (!addedAnySettings) {
      items.push({
        id: 'settings:open',
        category: 'navigation',
        title: t('palette.nav.settingsGeneric'),
        subtitle: t('palette.nav.settingsGenericDesc'),
        iconKind: 'settings-general',
        searchTerms: [t('palette.nav.settingsGenericKeywords')],
        quickOrder: 5,
        run: () => { actions.openSettings() },
      })
    }
  }

  // 2. Workspaces
  for (const ws of snapshot.workspaces) {
    items.push({
      id: `workspace:${ws.workspaceId}`,
      category: 'workspaces',
      title: ws.title,
      subtitle: ws.directory !== undefined && ws.directory !== '' ? ws.directory : t('palette.workspace.switchDesc'),
      iconKind: 'workspace',
      searchTerms: [t('palette.workspace.keywords'), ws.workspaceId, ...(ws.directory ? [ws.directory] : [])],
      run: () => { actions.openWorkspace(ws.workspaceId) },
    })
  }

  // 3. Recent Sessions (non-archived, root user sessions sorted by recency)
  const recentSessions = snapshot.sessions
    .filter(row => row.parentId === undefined && row.origin !== 'subagent' && !snapshot.archivedSessionIds.has(row.id))
    .sort((left, right) => right.updatedAt - left.updatedAt || left.id.localeCompare(right.id))
    .slice(0, MAX_RECENT_SESSIONS)

  for (const row of recentSessions) {
    const rawTitle = row.displayTitle.trim()
    const title = rawTitle !== '' ? rawTitle : t('palette.session.untitled')
    const ownerWorkspace = workspaceBySession.get(row.id)
    const isCurrent = row.id === snapshot.activeSessionId && snapshot.activePanelId === null
    items.push({
      id: `session:${row.id}`,
      category: 'sessions',
      title,
      subtitle: ownerWorkspace?.title ?? t('palette.session.switchDesc'),
      ...(isCurrent ? { badge: t('palette.session.currentTag'), active: true } : {}),
      iconKind: 'session',
      searchTerms: [
        t('palette.session.keywords'),
        row.id,
        ...(ownerWorkspace ? [ownerWorkspace.title] : []),
      ],
      run: () => { actions.openSession(row.id) },
    })
  }

  // 4. High-frequency Slash Commands
  for (const cmd of snapshot.commands) {
    const slashHint = `/${cmd.name}`
    items.push({
      id: `command:${cmd.name}`,
      category: 'commands',
      title: cmd.label,
      subtitle: cmd.description ?? (cmd.needsInput ? t('palette.command.fillDesc') : t('palette.command.runDesc')),
      slashHint,
      iconKind: 'command',
      ...(cmd.icon === undefined ? {} : { icon: cmd.icon }),
      searchTerms: [t('palette.command.keywords'), cmd.name, slashHint],
      run: () => { actions.invokeCommand(snapshot.activeSessionId, cmd.name) },
    })
  }

  // 5. Theme Switching
  if (snapshot.themePreference !== undefined) {
    const themes: readonly {
      readonly preference: PaletteThemePreference
      readonly titleKey: CommandKey
      readonly descKey: CommandKey
      readonly keywordsKey: CommandKey
      readonly iconKind: PaletteIconKind
    }[] = [
      {
        preference: 'light',
        titleKey: 'palette.theme.light',
        descKey: 'palette.theme.lightDesc',
        keywordsKey: 'palette.theme.lightKeywords',
        iconKind: 'theme-light',
      },
      {
        preference: 'dark',
        titleKey: 'palette.theme.dark',
        descKey: 'palette.theme.darkDesc',
        keywordsKey: 'palette.theme.darkKeywords',
        iconKind: 'theme-dark',
      },
      {
        preference: 'system',
        titleKey: 'palette.theme.system',
        descKey: 'palette.theme.systemDesc',
        keywordsKey: 'palette.theme.systemKeywords',
        iconKind: 'theme-system',
      },
    ]
    for (const theme of themes) {
      const active = snapshot.themePreference === theme.preference
      items.push({
        id: `theme:${theme.preference}`,
        category: 'theme',
        title: t(theme.titleKey),
        subtitle: t(theme.descKey),
        ...(active ? { badge: t('palette.theme.activeTag'), active: true } : {}),
        iconKind: theme.iconKind,
        searchTerms: [t(theme.keywordsKey), theme.preference],
        run: () => { actions.setTheme(theme.preference) },
      })
    }
  }

  return items
}

/**
 * Filter and group palette items for display.
 * Empty query elevates the top quick-action entries into the `quick` section
 * while keeping remaining items cleanly grouped with unique IDs.
 * @param items - full live palette item list.
 * @param query - user search input.
 * @param t - `command` namespace translator.
 * @returns non-empty display groups in presentation order.
 */
export function groupPaletteItems(
  items: readonly PaletteItem[],
  query: string,
  t: TranslateNS<'command'>,
): readonly PaletteGroup[] {
  const trimmed = query.trim()
  const buckets: Record<PaletteCategory, PaletteItem[]> = {
    quick: [],
    navigation: [],
    workspaces: [],
    sessions: [],
    commands: [],
    theme: [],
  }

  const groupBestScore = new Map<PaletteCategory, number>()

  if (trimmed === '') {
    const quick = items
      .filter(item => item.quickOrder !== undefined)
      .sort((a, b) => (a.quickOrder ?? 999) - (b.quickOrder ?? 999))
    const quickIds = new Set(quick.map(item => item.id))
    buckets.quick.push(...quick)
    for (const item of items) {
      if (quickIds.has(item.id)) continue
      buckets[item.category].push(item)
    }
  } else {
    const scored = items
      .map((item, index) => ({ item, index, score: scorePaletteItem(item, trimmed) }))
      .filter(entry => entry.score > 0)
      .sort((left, right) => right.score - left.score || left.index - right.index)
    for (const entry of scored) {
      buckets[entry.item.category].push(entry.item)
      const prev = groupBestScore.get(entry.item.category) ?? 0
      if (entry.score > prev) groupBestScore.set(entry.item.category, entry.score)
    }
  }

  const orderedCategories = trimmed === ''
    ? CATEGORY_ORDER
    : [...CATEGORY_ORDER].sort((a, b) => (groupBestScore.get(b) ?? 0) - (groupBestScore.get(a) ?? 0)
      || CATEGORY_ORDER.indexOf(a) - CATEGORY_ORDER.indexOf(b))

  const groups: PaletteGroup[] = []
  for (const category of orderedCategories) {
    const list = buckets[category]
    if (list.length === 0) continue
    groups.push({
      id: category,
      heading: t(GROUP_LABEL_KEYS[category]),
      items: list,
    })
  }
  return groups
}

// ---- Structural runtime service guards (zero cross-package value imports, zero unknown casts) ----

interface RuntimeObservable<T> {
  getSnapshot(): T
  subscribe(listener: () => void): () => void
}

interface RuntimeLayoutService {
  readonly panelInfo: RuntimeObservable<{ readonly activePanelId: string | null }>
  selectPanel(panelId: string | null): void
}

interface RuntimeWorkspaceSnapshot {
  readonly items: readonly {
    readonly workspaceId: string
    readonly title?: string
    readonly name?: string
    readonly directory?: string
    readonly path?: string
    readonly sessionIds?: readonly SessionId[] | undefined
  }[]
  readonly archivedSessionIds: readonly SessionId[]
}

interface RuntimeWorkspacesService {
  readonly list: RuntimeObservable<RuntimeWorkspaceSnapshot>
}

interface RuntimeUiWorkspaceService {
  startSession(workspaceId?: string): void
  openSession(sessionId: SessionId): void
  openWorkspace(workspaceId: string): Promise<void>
}

interface RuntimeThemeService {
  getTheme(): { readonly preference: string }
  setTheme(id: string): void
}

interface RuntimePluginNavigationService {
  openList(): void
  openMcp?(): void
}

interface RuntimeSettingsStoreInstance {
  readonly actions?: {
    open?(): void
    close?(): void
    openSection?(id: string): void
  }
  dispose?(): void
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

function hasObservable(value: unknown): value is RuntimeObservable<unknown> {
  return isObject(value) && typeof value.getSnapshot === 'function' && typeof value.subscribe === 'function'
}

function isRuntimeLayoutService(value: unknown): value is RuntimeLayoutService {
  return isObject(value) && typeof value.selectPanel === 'function' && hasObservable(value.panelInfo)
}

function isRuntimeWorkspacesService(value: unknown): value is RuntimeWorkspacesService {
  return isObject(value) && hasObservable(value.list)
}

function isRuntimeUiWorkspaceService(value: unknown): value is RuntimeUiWorkspaceService {
  return isObject(value)
    && typeof value.startSession === 'function'
    && typeof value.openSession === 'function'
    && typeof value.openWorkspace === 'function'
}

function isRuntimeThemeService(value: unknown): value is RuntimeThemeService {
  return isObject(value) && typeof value.getTheme === 'function' && typeof value.setTheme === 'function'
}

function isRuntimePluginNavigationService(value: unknown): value is RuntimePluginNavigationService {
  return isObject(value) && typeof value.openList === 'function'
    && (value.openMcp === undefined || typeof value.openMcp === 'function')
}

interface RuntimeSlotEntry {
  readonly options: { readonly id?: string; readonly key?: string }
  readonly store?: { readonly create?: () => RuntimeSettingsStoreInstance }
}

function isUnknownArray(value: unknown): value is readonly unknown[] {
  return Array.isArray(value)
}

function isRuntimeSlotEntry(value: unknown): value is RuntimeSlotEntry {
  return isObject(value) && isObject(value.options)
}

const OPTIONAL_PALETTE_SERVICES: ReadonlySet<string> = new Set([
  'layout',
  'workspaces',
  'uiWorkspace',
  'theme',
  'pluginNavigation',
])

function readContextService(ctx: ClientContext, name: string): unknown {
  const value: unknown = ctx.get(name)
  return value
}

function readLayoutService(ctx: ClientContext): RuntimeLayoutService | undefined {
  const value = readContextService(ctx, 'layout')
  return isRuntimeLayoutService(value) ? value : undefined
}

function readWorkspacesService(ctx: ClientContext): RuntimeWorkspacesService | undefined {
  const value = readContextService(ctx, 'workspaces')
  return isRuntimeWorkspacesService(value) ? value : undefined
}

function readUiWorkspaceService(ctx: ClientContext): RuntimeUiWorkspaceService | undefined {
  const value = readContextService(ctx, 'uiWorkspace')
  return isRuntimeUiWorkspaceService(value) ? value : undefined
}

function readThemeService(ctx: ClientContext): RuntimeThemeService | undefined {
  const value = readContextService(ctx, 'theme')
  return isRuntimeThemeService(value) ? value : undefined
}

function readPluginNavigationService(ctx: ClientContext): RuntimePluginNavigationService | undefined {
  const value = readContextService(ctx, 'pluginNavigation')
  return isRuntimePluginNavigationService(value) ? value : undefined
}

function readSlotEntries(ctx: ClientContext, slotName: string): readonly RuntimeSlotEntry[] {
  const slots = readContextService(ctx, 'slots')
  if (!isObject(slots)) return []
  const entriesFn: unknown = Reflect.get(slots, 'entries')
  if (typeof entriesFn !== 'function') return []
  const result: unknown = Reflect.apply(entriesFn, slots, [slotName])
  if (!isUnknownArray(result)) return []
  return result.filter(isRuntimeSlotEntry)
}

function subscribeSlot(ctx: ClientContext, slotName: string, listener: () => void): () => void {
  const slots = readContextService(ctx, 'slots')
  if (!isObject(slots)) return () => {}
  const subscribeFn: unknown = Reflect.get(slots, 'subscribe')
  if (typeof subscribeFn !== 'function') return () => {}
  const dispose: unknown = Reflect.apply(subscribeFn, slots, [slotName, listener])
  if (typeof dispose !== 'function') return () => {}
  return () => { Reflect.apply(dispose, undefined, []) }
}

function subscribeThemeChange(ctx: ClientContext, listener: () => void): () => void {
  const onFn: unknown = Reflect.get(ctx, 'on')
  if (typeof onFn !== 'function') return () => {}
  const dispose: unknown = Reflect.apply(onFn, ctx, ['theme/change', listener])
  if (typeof dispose !== 'function') return () => {}
  return () => { Reflect.apply(dispose, undefined, []) }
}

function isThemePreference(value: string): value is PaletteThemePreference {
  return value === 'light' || value === 'dark' || value === 'system'
}

/**
 * Create the live runtime adapter connecting the Command Palette to Cordis services.
 * Caches its snapshot between change notifications to satisfy `useSyncExternalStore`.
 * @param ctx - client root context.
 * @param commandUi - owning command surface runtime.
 * @param sessions - session controller service.
 * @returns reactive adapter for {@link CommandPalette}.
 */
export function createPaletteAdapter(
  ctx: ClientContext,
  commandUi: CommandUiRuntime,
  sessions: ISessions,
): CommandPaletteAdapter {
  const compute = (): CommandPaletteSnapshot => {
    const layout = readLayoutService(ctx)
    const workspacesService = readWorkspacesService(ctx)
    const uiWorkspace = readUiWorkspaceService(ctx)
    const theme = readThemeService(ctx)

    const sessionList = sessions.list.getSnapshot()
    const allSessions = Object.values(sessionList.byId)
    const activeMain = allSessions.find(row => (row.retainedBy.mainView ?? 0) > 0 && row.parentId === undefined && row.origin !== 'subagent')
      ?? allSessions.find(row => (row.retainedBy.mainView ?? 0) > 0)
    const activeSessionId = activeMain?.id

    const mainPanels = new Set<string>()
    for (const entry of readSlotEntries(ctx, 'main')) {
      if (typeof entry.options.key === 'string') mainPanels.add(entry.options.key)
    }

    const settingsSections = new Set<string>()
    for (const entry of readSlotEntries(ctx, 'settings.section')) {
      if (typeof entry.options.id === 'string') settingsSections.add(entry.options.id)
    }

    const settingsEntries = readSlotEntries(ctx, 'sidebar.settings')
    const hasSettingsShell = settingsEntries.length > 0

    const rawWorkspaces = workspacesService?.list.getSnapshot()
    const workspaces: PaletteWorkspaceRecord[] = (rawWorkspaces?.items ?? []).map((ws) => {
      const title = (ws.title ?? ws.name ?? ws.directory ?? ws.path ?? ws.workspaceId).trim()
      const directory = ws.directory ?? ws.path
      return {
        workspaceId: ws.workspaceId,
        title: title !== '' ? title : ws.workspaceId,
        ...(directory !== undefined ? { directory } : {}),
        sessionIds: ws.sessionIds ?? [],
      }
    })
    const archivedSessionIds = new Set<SessionId>(rawWorkspaces?.archivedSessionIds ?? [])

    const rawPref = theme?.getTheme().preference
    const themePreference = typeof rawPref === 'string' && isThemePreference(rawPref) ? rawPref : undefined

    return {
      activeSessionId,
      activePanelId: layout?.panelInfo.getSnapshot().activePanelId ?? null,
      mainPanels,
      settingsSections,
      hasSettingsShell,
      hasNewSession: uiWorkspace !== undefined,
      hasPluginMcpEntry: readPluginNavigationService(ctx)?.openMcp !== undefined,
      workspaces,
      sessions: allSessions,
      archivedSessionIds,
      commands: commandUi.paletteCommands(activeSessionId),
      themePreference,
    }
  }

  let cached = compute()
  const listeners = new Set<() => void>()
  let activeDisposers: Array<() => void> = []

  const refresh = (): void => {
    cached = compute()
    for (const listener of [...listeners]) listener()
  }

  const startWatching = (): void => {
    cached = compute()
    let offLayout: (() => void) | undefined
    let boundLayout: RuntimeLayoutService | undefined
    let offWorkspaces: (() => void) | undefined
    let boundWorkspaces: RuntimeWorkspacesService | undefined

    const syncLayout = (): void => {
      const next = readLayoutService(ctx)
      if (next === boundLayout) return
      offLayout?.()
      offLayout = undefined
      boundLayout = next
      if (next !== undefined) offLayout = next.panelInfo.subscribe(refresh)
    }

    const syncWorkspaces = (): void => {
      const next = readWorkspacesService(ctx)
      if (next === boundWorkspaces) return
      offWorkspaces?.()
      offWorkspaces = undefined
      boundWorkspaces = next
      if (next !== undefined) offWorkspaces = next.list.subscribe(refresh)
    }

    syncLayout()
    syncWorkspaces()

    const disposers: Array<() => void> = [
      sessions.list.subscribe(refresh),
      commandUi.subscribePalette(refresh),
      subscribeSlot(ctx, 'main', refresh),
      subscribeSlot(ctx, 'settings.section', refresh),
      subscribeSlot(ctx, 'sidebar.settings', refresh),
      subscribeThemeChange(ctx, refresh),
      ctx.on('internal/service', (name) => {
        if (name === 'layout') {
          syncLayout()
          refresh()
        } else if (name === 'workspaces') {
          syncWorkspaces()
          refresh()
        } else if (OPTIONAL_PALETTE_SERVICES.has(name)) {
          refresh()
        }
      }),
      () => {
        offLayout?.()
        offLayout = undefined
        boundLayout = undefined
        offWorkspaces?.()
        offWorkspaces = undefined
        boundWorkspaces = undefined
      },
    ]
    activeDisposers = disposers
  }

  const stopWatching = (): void => {
    for (const dispose of activeDisposers) dispose()
    activeDisposers = []
  }

  ctx.effect(() => stopWatching, 'ui-commands: palette watchers')

  const openSettings = (sectionId?: string): void => {
    const entry = readSlotEntries(ctx, 'sidebar.settings')[0]
    const instance = entry?.store?.create?.()
    if (instance === undefined) return
    try {
      if (sectionId !== undefined && typeof instance.actions?.openSection === 'function') {
        instance.actions.openSection(sectionId)
        return
      }
      if (typeof instance.actions?.open === 'function') {
        instance.actions.open()
      }
    } finally {
      if (typeof instance.dispose === 'function') {
        instance.dispose()
      }
    }
  }

  const closeSettings = (): void => {
    const entry = readSlotEntries(ctx, 'sidebar.settings')[0]
    const instance = entry?.store?.create?.()
    if (instance === undefined) return
    try {
      if (typeof instance.actions?.close === 'function') {
        instance.actions.close()
      }
    } finally {
      if (typeof instance.dispose === 'function') {
        instance.dispose()
      }
    }
  }

  const actions: CommandPaletteActions = {
    startSession: (workspaceId) => {
      closeSettings()
      const uiWorkspace = readUiWorkspaceService(ctx)
      if (uiWorkspace !== undefined) {
        uiWorkspace.startSession(workspaceId)
        return
      }
      readLayoutService(ctx)?.selectPanel(null)
    },
    openPanel: (panelId) => {
      closeSettings()
      const layout = readLayoutService(ctx)
      if (layout === undefined) return
      if (panelId === 'plugins') {
        const pluginNav = readPluginNavigationService(ctx)
        if (pluginNav !== undefined) {
          pluginNav.openList()
          return
        }
      }
      try {
        layout.selectPanel(panelId)
      } catch (error: unknown) {
        ctx.logger.warn('command palette: selectPanel(%s) failed', panelId ?? 'null')
        ctx.logger.warn(error)
      }
    },
    openMcpServers: () => {
      closeSettings()
      readPluginNavigationService(ctx)?.openMcp?.()
    },
    openSettings,
    openWorkspace: (workspaceId) => {
      closeSettings()
      const uiWorkspace = readUiWorkspaceService(ctx)
      if (uiWorkspace === undefined) return
      readLayoutService(ctx)?.selectPanel(null)
      void uiWorkspace.openWorkspace(workspaceId).catch((error: unknown) => {
        ctx.logger.warn('command palette: openWorkspace(%s) failed', workspaceId)
        ctx.logger.warn(error)
      })
    },
    openSession: (sessionId) => {
      closeSettings()
      const uiWorkspace = readUiWorkspaceService(ctx)
      readLayoutService(ctx)?.selectPanel(null)
      uiWorkspace?.openSession(sessionId)
    },
    invokeCommand: (sessionId, name) => {
      closeSettings()
      readLayoutService(ctx)?.selectPanel(null)
      return commandUi.invokeFromPalette(sessionId, name)
    },
    setTheme: (preference) => {
      const theme = readThemeService(ctx)
      if (theme === undefined) return
      try {
        theme.setTheme(preference)
      } catch (error: unknown) {
        ctx.logger.warn('command palette: setTheme(%s) failed', preference)
        ctx.logger.warn(error)
      }
    },
  }

  return {
    getSnapshot: () => cached,
    subscribe: (listener) => {
      const wasEmpty = listeners.size === 0
      listeners.add(listener)
      if (wasEmpty) startWatching()
      return () => {
        listeners.delete(listener)
        if (listeners.size === 0) stopWatching()
      }
    },
    warm: () => {
      refresh()
    },
    actions,
  }
}
