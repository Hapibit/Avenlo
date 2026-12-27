/**
 * Global Command Palette model, fuzzy ranking, grouping, and runtime adapter.
 * Connects strictly to live runtime services (sessions, workspaces, layout,
 * settings shell, theme, and registered slash commands).
 */
import type { ComponentType } from 'react'
import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type { ISessions, SessionSummary } from '@deepseek-ai/dsh-api-session-controller/client'
import type { TranslateNS } from '@deepseek-ai/dsh-client-locale/client'
import type { IconProps } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { resolveSlotLabel } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { CommandKey } from './locales.ts'
import type { CommandUiRuntime, PaletteSlashCommand } from './service.ts'

/** Logical category of one palette entry. */
export type PaletteCategory = 'quick' | 'navigation' | 'workspaces' | 'sessions' | 'commands' | 'theme'

/** Theme preference values supported by the runtime theme service. */
export type PaletteThemePreference = 'light' | 'dark' | 'system'

/** Built-in icon kind rendered by the palette row when no custom icon is supplied. */
export type PaletteIconKind =
  | 'new-session' | 'companion' | 'schedules' | 'graph' | 'plugins' | 'mcp'
  | 'settings-general' | 'settings-models' | 'settings-voice' | 'settings-pet'
  | 'settings-knowledge' | 'settings-memory'
  | 'workspace' | 'session' | 'command'
  | 'theme-light' | 'theme-dark' | 'theme-system'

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

/** Live slot registration metadata projected from `sidebar.panellist` or `settings.section`. */
export interface PaletteSlotDescriptor {
  readonly id: string
  readonly label?: string
  readonly order?: number
}

/** Runtime snapshot read by the Command Palette on every render / update. */
export interface CommandPaletteSnapshot {
  readonly activeSessionId: SessionId | undefined
  readonly activePanelId: string | null
  readonly mainPanels: ReadonlySet<string>
  readonly settingsSections: ReadonlySet<string>
  readonly sidebarPanels?: readonly PaletteSlotDescriptor[]
  readonly settingsSectionEntries?: readonly PaletteSlotDescriptor[]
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
  warm?(): void
  readonly actions: CommandPaletteActions
}

const CATEGORY_ORDER: readonly PaletteCategory[] = [
  'quick', 'navigation', 'workspaces', 'sessions', 'commands', 'theme',
]

const GROUP_LABEL_KEYS: Readonly<Record<PaletteCategory, CommandKey>> = {
  quick: 'palette.group.quick',
  navigation: 'palette.group.navigation',
  workspaces: 'palette.group.workspaces',
  sessions: 'palette.group.sessions',
  commands: 'palette.group.commands',
  theme: 'palette.group.theme',
}

const MAX_RECENT_SESSIONS = 12

interface CuratedPanelMeta {
  readonly panelId: string
  readonly id: string
  readonly titleKey: CommandKey
  readonly descKey: CommandKey
  readonly keywordsKey: CommandKey
  readonly iconKind: PaletteIconKind
  readonly quickOrder?: number
}

const PANEL_CATALOG: readonly CuratedPanelMeta[] = [
  {
    panelId: 'avenlo-companion', id: 'nav:companion',
    titleKey: 'palette.nav.companion', descKey: 'palette.nav.companionDesc',
    keywordsKey: 'palette.nav.companionKeywords', iconKind: 'companion', quickOrder: 2,
  },
  {
    panelId: 'avenlo-token-usage', id: 'nav:token-usage',
    titleKey: 'palette.nav.tokenUsage', descKey: 'palette.nav.tokenUsageDesc',
    keywordsKey: 'palette.nav.tokenUsageKeywords', iconKind: 'settings-models',
  },
  {
    panelId: 'schedules', id: 'nav:schedules',
    titleKey: 'palette.nav.schedules', descKey: 'palette.nav.schedulesDesc',
    keywordsKey: 'palette.nav.schedulesKeywords', iconKind: 'schedules',
  },
  {
    panelId: 'avenlo-graph-panel', id: 'nav:graph',
    titleKey: 'palette.nav.graph', descKey: 'palette.nav.graphDesc',
    keywordsKey: 'palette.nav.graphKeywords', iconKind: 'graph',
  },
  {
    panelId: 'plugins', id: 'nav:plugins',
    titleKey: 'palette.nav.plugins', descKey: 'palette.nav.pluginsDesc',
    keywordsKey: 'palette.nav.pluginsKeywords', iconKind: 'plugins', quickOrder: 3,
  },
]

const PANEL_CATALOG_BY_ID: ReadonlyMap<string, CuratedPanelMeta> = new Map(
  PANEL_CATALOG.map(entry => [entry.panelId, entry]),
)

interface CuratedSettingsMeta {
  readonly sectionId: string
  readonly titleKey: CommandKey
  readonly descKey: CommandKey
  readonly keywordsKey: CommandKey
  readonly iconKind: PaletteIconKind
  readonly quickOrder?: number
}

const SETTINGS_CATALOG: readonly CuratedSettingsMeta[] = [
  { sectionId: 'general', titleKey: 'palette.nav.settingsGeneral', descKey: 'palette.nav.settingsGeneralDesc', keywordsKey: 'palette.nav.settingsGeneralKeywords', iconKind: 'settings-general', quickOrder: 5 },
  { sectionId: 'models', titleKey: 'palette.nav.settingsModels', descKey: 'palette.nav.settingsModelsDesc', keywordsKey: 'palette.nav.settingsModelsKeywords', iconKind: 'settings-models' },
  { sectionId: 'agent-presets', titleKey: 'palette.nav.settingsAgentPresets', descKey: 'palette.nav.settingsAgentPresetsDesc', keywordsKey: 'palette.nav.settingsAgentPresetsKeywords', iconKind: 'command' },
  { sectionId: 'remote-connection', titleKey: 'palette.nav.settingsRemoteConnection', descKey: 'palette.nav.settingsRemoteConnectionDesc', keywordsKey: 'palette.nav.settingsRemoteConnectionKeywords', iconKind: 'mcp' },
  { sectionId: 'avenlo-voice', titleKey: 'palette.nav.settingsVoice', descKey: 'palette.nav.settingsVoiceDesc', keywordsKey: 'palette.nav.settingsVoiceKeywords', iconKind: 'settings-voice' },
  { sectionId: 'avenlo-pet', titleKey: 'palette.nav.settingsPet', descKey: 'palette.nav.settingsPetDesc', keywordsKey: 'palette.nav.settingsPetKeywords', iconKind: 'settings-pet' },
  { sectionId: 'avenlo-knowledge', titleKey: 'palette.nav.settingsKnowledge', descKey: 'palette.nav.settingsKnowledgeDesc', keywordsKey: 'palette.nav.settingsKnowledgeKeywords', iconKind: 'settings-knowledge' },
  { sectionId: 'avenlo-memory', titleKey: 'palette.nav.settingsMemory', descKey: 'palette.nav.settingsMemoryDesc', keywordsKey: 'palette.nav.settingsMemoryKeywords', iconKind: 'settings-memory' },
  { sectionId: 'avenlo-observation', titleKey: 'palette.nav.settingsObservation', descKey: 'palette.nav.settingsObservationDesc', keywordsKey: 'palette.nav.settingsObservationKeywords', iconKind: 'settings-general' },
]

const SETTINGS_CATALOG_BY_ID: ReadonlyMap<string, CuratedSettingsMeta> = new Map(
  SETTINGS_CATALOG.map(entry => [entry.sectionId, entry]),
)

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
    if (matched) bestWordScore = Math.max(bestWordScore, Math.max(12, 40 - Math.min(gaps, 28)))
  }
  return bestWordScore
}

/**
 * Compute fuzzy relevance score for one palette item against a search query.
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
      const score = Math.max(scoreToken(token, field), stripped !== token ? scoreToken(stripped, field) : 0) * weight
      if (score > best) best = score
    }
    if (best === 0) return 0
    total += best
  }
  return total * (normalized.startsWith('/') && item.slashHint !== undefined ? 1.25 : 1)
}

/**
 * Build ordered actionable palette items from the live runtime snapshot.
 * @param snapshot - current runtime snapshot for navigation, workspaces, sessions, commands, and theme.
 * @param actions - runtime callbacks bound to each palette item's `run` handler.
 * @param t - translator bound to the `command` locale namespace.
 * @returns ordered palette items ready for fuzzy filtering and grouping.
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

  if (snapshot.hasNewSession) {
    items.push({
      id: 'nav:new-session', category: 'navigation',
      title: t('palette.nav.newSession'), subtitle: t('palette.nav.newSessionDesc'),
      iconKind: 'new-session', searchTerms: [t('palette.nav.newSessionKeywords')], quickOrder: 1,
      run: () => { actions.startSession() },
    })
  }
  const pushPanelItem = (panelId: string, slotLabel?: string): void => {
    const curated = PANEL_CATALOG_BY_ID.get(panelId)
    if (curated !== undefined) {
      const title = t(curated.titleKey)
      items.push({
        id: curated.id, category: 'navigation',
        title, subtitle: t(curated.descKey), iconKind: curated.iconKind,
        active: snapshot.activePanelId === panelId,
        searchTerms: [
          t(curated.keywordsKey),
          panelId,
          ...(slotLabel !== undefined && slotLabel !== title ? [slotLabel] : []),
        ],
        ...(curated.quickOrder === undefined ? {} : { quickOrder: curated.quickOrder }),
        run: () => { actions.openPanel(panelId) },
      })
      return
    }
    const label = slotLabel !== undefined && slotLabel.trim() !== '' ? slotLabel.trim() : panelId
    items.push({
      id: `nav:${panelId}`, category: 'navigation',
      title: label, subtitle: t('palette.nav.panelDynamicDesc'), iconKind: 'plugins',
      active: snapshot.activePanelId === panelId,
      searchTerms: [t('palette.nav.panelDynamicKeywords'), panelId, label],
      run: () => { actions.openPanel(panelId) },
    })
  }

  const emittedPanelIds = new Set<string>()
  if (snapshot.sidebarPanels !== undefined && snapshot.sidebarPanels.length > 0) {
    for (const panel of snapshot.sidebarPanels) {
      if (emittedPanelIds.has(panel.id)) continue
      emittedPanelIds.add(panel.id)
      pushPanelItem(panel.id, panel.label)
    }
    for (const curated of PANEL_CATALOG) {
      if (emittedPanelIds.has(curated.panelId) || !snapshot.mainPanels.has(curated.panelId)) continue
      emittedPanelIds.add(curated.panelId)
      pushPanelItem(curated.panelId)
    }
  } else {
    for (const curated of PANEL_CATALOG) {
      if (!snapshot.mainPanels.has(curated.panelId)) continue
      emittedPanelIds.add(curated.panelId)
      pushPanelItem(curated.panelId)
    }
  }
  if (snapshot.hasPluginMcpEntry) {
    items.push({
      id: 'nav:mcp-servers', category: 'navigation',
      title: t('palette.nav.mcpServers'), subtitle: t('palette.nav.mcpServersDesc'),
      iconKind: 'mcp', searchTerms: [t('palette.nav.mcpServersKeywords'), 'mcp-servers'], quickOrder: 4,
      run: () => { actions.openMcpServers() },
    })
  }

  if (snapshot.hasSettingsShell) {
    const emittedSectionIds = new Set<string>()
    const pushSettingsItem = (sectionId: string, slotLabel?: string): void => {
      if (emittedSectionIds.has(sectionId)) return
      emittedSectionIds.add(sectionId)
      const curated = SETTINGS_CATALOG_BY_ID.get(sectionId)
      if (curated !== undefined) {
        const title = t(curated.titleKey)
        items.push({
          id: `settings:${sectionId}`, category: 'navigation',
          title, subtitle: t(curated.descKey), iconKind: curated.iconKind,
          searchTerms: [
            t(curated.keywordsKey),
            sectionId,
            ...(slotLabel !== undefined && slotLabel !== title ? [slotLabel] : []),
          ],
          ...(curated.quickOrder === undefined ? {} : { quickOrder: curated.quickOrder }),
          run: () => { actions.openSettings(sectionId) },
        })
        return
      }
      const label = slotLabel !== undefined && slotLabel.trim() !== '' ? slotLabel.trim() : sectionId
      items.push({
        id: `settings:${sectionId}`, category: 'navigation',
        title: t('palette.nav.settingsDynamic', { label }),
        subtitle: t('palette.nav.settingsGenericDesc'),
        iconKind: 'settings-general',
        searchTerms: [t('palette.nav.settingsGenericKeywords'), sectionId, label],
        run: () => { actions.openSettings(sectionId) },
      })
    }

    if (snapshot.settingsSectionEntries !== undefined && snapshot.settingsSectionEntries.length > 0) {
      for (const section of snapshot.settingsSectionEntries) {
        pushSettingsItem(section.id, section.label)
      }
      for (const sectionId of snapshot.settingsSections) {
        pushSettingsItem(sectionId)
      }
    } else {
      for (const curated of SETTINGS_CATALOG) {
        if (!snapshot.settingsSections.has(curated.sectionId)) continue
        pushSettingsItem(curated.sectionId)
      }
      for (const sectionId of snapshot.settingsSections) {
        pushSettingsItem(sectionId)
      }
    }
    if (emittedSectionIds.size === 0) {
      items.push({
        id: 'settings:open', category: 'navigation',
        title: t('palette.nav.settingsGeneric'), subtitle: t('palette.nav.settingsGenericDesc'),
        iconKind: 'settings-general', searchTerms: [t('palette.nav.settingsGenericKeywords')], quickOrder: 5,
        run: () => { actions.openSettings() },
      })
    }
  }

  for (const ws of snapshot.workspaces) {
    items.push({
      id: `workspace:${ws.workspaceId}`, category: 'workspaces', title: ws.title,
      subtitle: ws.directory !== undefined && ws.directory !== '' ? ws.directory : t('palette.workspace.switchDesc'),
      iconKind: 'workspace', searchTerms: [t('palette.workspace.keywords'), ws.workspaceId, ...(ws.directory ? [ws.directory] : [])],
      run: () => { actions.openWorkspace(ws.workspaceId) },
    })
  }

  const recentSessions = snapshot.sessions
    .filter(row => row.parentId === undefined && row.origin !== 'subagent' && !snapshot.archivedSessionIds.has(row.id))
    .sort((left, right) => right.updatedAt - left.updatedAt || left.id.localeCompare(right.id))
    .slice(0, MAX_RECENT_SESSIONS)
  for (const row of recentSessions) {
    const ownerWorkspace = workspaceBySession.get(row.id)
    const isCurrent = row.id === snapshot.activeSessionId && snapshot.activePanelId === null
    items.push({
      id: `session:${row.id}`, category: 'sessions',
      title: row.displayTitle.trim() !== '' ? row.displayTitle.trim() : t('palette.session.untitled'),
      subtitle: ownerWorkspace?.title ?? t('palette.session.switchDesc'),
      ...(isCurrent ? { badge: t('palette.session.currentTag'), active: true } : {}),
      iconKind: 'session',
      searchTerms: [t('palette.session.keywords'), row.id, ...(ownerWorkspace ? [ownerWorkspace.title] : [])],
      run: () => { actions.openSession(row.id) },
    })
  }

  for (const cmd of snapshot.commands) {
    const slashHint = `/${cmd.name}`
    items.push({
      id: `command:${cmd.name}`, category: 'commands', title: cmd.label,
      subtitle: cmd.description ?? (cmd.needsInput ? t('palette.command.fillDesc') : t('palette.command.runDesc')),
      slashHint, iconKind: 'command', ...(cmd.icon === undefined ? {} : { icon: cmd.icon }),
      searchTerms: [t('palette.command.keywords'), cmd.name, slashHint],
      run: () => { actions.invokeCommand(snapshot.activeSessionId, cmd.name) },
    })
  }

  if (snapshot.themePreference !== undefined) {
    const themes: readonly {
      preference: PaletteThemePreference
      titleKey: CommandKey
      descKey: CommandKey
      keywordsKey: CommandKey
      iconKind: PaletteIconKind
    }[] = [
      {
        preference: 'light', titleKey: 'palette.theme.light',
        descKey: 'palette.theme.lightDesc', keywordsKey: 'palette.theme.lightKeywords', iconKind: 'theme-light',
      },
      {
        preference: 'dark', titleKey: 'palette.theme.dark',
        descKey: 'palette.theme.darkDesc', keywordsKey: 'palette.theme.darkKeywords', iconKind: 'theme-dark',
      },
      {
        preference: 'system', titleKey: 'palette.theme.system',
        descKey: 'palette.theme.systemDesc', keywordsKey: 'palette.theme.systemKeywords', iconKind: 'theme-system',
      },
    ]
    for (const theme of themes) {
      const active = snapshot.themePreference === theme.preference
      items.push({
        id: `theme:${theme.preference}`, category: 'theme',
        title: t(theme.titleKey), subtitle: t(theme.descKey),
        ...(active ? { badge: t('palette.theme.activeTag'), active: true } : {}),
        iconKind: theme.iconKind, searchTerms: [t(theme.keywordsKey), theme.preference],
        run: () => { actions.setTheme(theme.preference) },
      })
    }
  }

  return items
}

/**
 * Filter and group palette items for display.
 * @param items - candidate palette items produced from the current snapshot.
 * @param query - raw user search query; an empty query surfaces quick items first.
 * @param t - translator bound to the `command` locale namespace for group headings.
 * @returns non-empty palette groups ordered by default category order or best match score.
 */
export function groupPaletteItems(
  items: readonly PaletteItem[],
  query: string,
  t: TranslateNS<'command'>,
): readonly PaletteGroup[] {
  const trimmed = query.trim()
  const buckets: Record<PaletteCategory, PaletteItem[]> = {
    quick: [], navigation: [], workspaces: [], sessions: [], commands: [], theme: [],
  }
  const groupBestScore = new Map<PaletteCategory, number>()

  if (trimmed === '') {
    const quick = items
      .filter(item => item.quickOrder !== undefined)
      .sort((a, b) => (a.quickOrder ?? 999) - (b.quickOrder ?? 999))
    const quickIds = new Set(quick.map(item => item.id))
    buckets.quick.push(...quick)
    for (const item of items) {
      if (!quickIds.has(item.id)) buckets[item.category].push(item)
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
    if (list.length > 0) groups.push({ id: category, heading: t(GROUP_LABEL_KEYS[category]), items: list })
  }
  return groups
}

interface RuntimeObservable<T> {
  getSnapshot(): T
  subscribe(listener: () => void): () => void
}
interface RuntimeLayoutService {
  readonly raw: object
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
  readonly raw: object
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
interface RuntimeSlotEntry {
  readonly options: {
    readonly id?: string
    readonly key?: string
    readonly order?: number
    readonly label?: string | (() => string)
  }
  readonly store?: { readonly create?: () => RuntimeSettingsStoreInstance }
}

const OPTIONAL_PALETTE_SERVICES: ReadonlySet<string> = new Set(['layout', 'workspaces', 'uiWorkspace', 'theme', 'pluginNavigation'])
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null
const isSessionId = (value: unknown): value is SessionId => typeof value === 'string'
const isThemePreference = (value: string): value is PaletteThemePreference =>
  value === 'light' || value === 'dark' || value === 'system'

function readBoundMethod(
  target: Record<string, unknown>,
  key: string,
): ((...args: unknown[]) => unknown) | undefined {
  const candidate: unknown = Reflect.get(target, key)
  if (typeof candidate !== 'function') return undefined
  return (...args: unknown[]) => {
    const result: unknown = Reflect.apply(candidate, target, args)
    return result
  }
}

function adaptObservable<T>(
  value: unknown,
  parseSnapshot: (raw: unknown) => T,
): RuntimeObservable<T> | undefined {
  if (!isObject(value)) return undefined
  const getSnap = readBoundMethod(value, 'getSnapshot')
  const subscribe = readBoundMethod(value, 'subscribe')
  if (getSnap === undefined || subscribe === undefined) return undefined
  return {
    getSnapshot: () => parseSnapshot(getSnap()),
    subscribe: (listener) => {
      const dispose = subscribe(listener)
      return typeof dispose === 'function' ? () => { Reflect.apply(dispose, undefined, []) } : () => {}
    },
  }
}

function parseWorkspaceSnapshot(raw: unknown): RuntimeWorkspaceSnapshot {
  if (!isObject(raw)) return { items: [], archivedSessionIds: [] }
  const items: RuntimeWorkspaceSnapshot['items'][number][] = []
  if (Array.isArray(raw.items)) {
    for (const entry of raw.items) {
      if (!isObject(entry) || typeof entry.workspaceId !== 'string') continue
      const sessionIds = Array.isArray(entry.sessionIds) ? entry.sessionIds.filter(isSessionId) : undefined
      items.push({
        workspaceId: entry.workspaceId,
        ...(typeof entry.title === 'string' ? { title: entry.title } : {}),
        ...(typeof entry.name === 'string' ? { name: entry.name } : {}),
        ...(typeof entry.directory === 'string' ? { directory: entry.directory } : {}),
        ...(typeof entry.path === 'string' ? { path: entry.path } : {}),
        ...(sessionIds !== undefined ? { sessionIds } : {}),
      })
    }
  }
  const archivedSessionIds = Array.isArray(raw.archivedSessionIds) ? raw.archivedSessionIds.filter(isSessionId) : []
  return { items, archivedSessionIds }
}

function readService(ctx: ClientContext, name: string): unknown {
  const getFn: unknown = Reflect.get(ctx, 'get')
  if (typeof getFn !== 'function') return undefined
  const result: unknown = Reflect.apply(getFn, ctx, [name])
  return result
}
const readLayoutService = (ctx: ClientContext): RuntimeLayoutService | undefined => {
  const v = readService(ctx, 'layout')
  if (!isObject(v)) return undefined
  const selectPanel = readBoundMethod(v, 'selectPanel')
  const panelInfo = adaptObservable(v.panelInfo, raw => ({
    activePanelId: isObject(raw) && typeof raw.activePanelId === 'string' ? raw.activePanelId : null,
  }))
  if (selectPanel === undefined || panelInfo === undefined) return undefined
  return {
    raw: v,
    panelInfo,
    selectPanel: (panelId) => { selectPanel(panelId) },
  }
}
const readWorkspacesService = (ctx: ClientContext): RuntimeWorkspacesService | undefined => {
  const v = readService(ctx, 'workspaces')
  if (!isObject(v)) return undefined
  const list = adaptObservable(v.list, parseWorkspaceSnapshot)
  return list === undefined ? undefined : { raw: v, list }
}
const readUiWorkspaceService = (ctx: ClientContext): RuntimeUiWorkspaceService | undefined => {
  const v = readService(ctx, 'uiWorkspace')
  if (!isObject(v)) return undefined
  const startSession = readBoundMethod(v, 'startSession')
  const openSession = readBoundMethod(v, 'openSession')
  const openWorkspace = readBoundMethod(v, 'openWorkspace')
  if (startSession === undefined || openSession === undefined || openWorkspace === undefined) return undefined
  return {
    startSession: (workspaceId) => { startSession(workspaceId) },
    openSession: (sessionId) => { openSession(sessionId) },
    openWorkspace: workspaceId => Promise.resolve(openWorkspace(workspaceId)).then(() => undefined),
  }
}
const readThemeService = (ctx: ClientContext): RuntimeThemeService | undefined => {
  const v = readService(ctx, 'theme')
  if (!isObject(v)) return undefined
  const getTheme = readBoundMethod(v, 'getTheme')
  const setTheme = readBoundMethod(v, 'setTheme')
  if (getTheme === undefined || setTheme === undefined) return undefined
  return {
    getTheme: () => {
      const raw = getTheme()
      return { preference: isObject(raw) && typeof raw.preference === 'string' ? raw.preference : '' }
    },
    setTheme: (id) => { setTheme(id) },
  }
}
const readPluginNavService = (ctx: ClientContext): RuntimePluginNavigationService | undefined => {
  const v = readService(ctx, 'pluginNavigation')
  if (!isObject(v)) return undefined
  const openList = readBoundMethod(v, 'openList')
  if (openList === undefined) return undefined
  const rawOpenMcp: unknown = Reflect.get(v, 'openMcp')
  if (rawOpenMcp !== undefined && typeof rawOpenMcp !== 'function') return undefined
  const openMcp = readBoundMethod(v, 'openMcp')
  return {
    openList: () => { openList() },
    ...(openMcp === undefined ? {} : { openMcp: () => { openMcp() } }),
  }
}

function readSlotEntries(ctx: ClientContext, slotName: string): readonly RuntimeSlotEntry[] {
  const slots = readService(ctx, 'slots')
  if (!isObject(slots)) return []
  const entriesFn: unknown = Reflect.get(slots, 'entries')
  if (typeof entriesFn !== 'function') return []
  const result: unknown = Reflect.apply(entriesFn, slots, [slotName])
  return Array.isArray(result) ? result.filter((item): item is RuntimeSlotEntry => isObject(item) && isObject(item.options)) : []
}

function subscribeSlot(ctx: ClientContext, slotName: string, listener: () => void): () => void {
  const slots = readService(ctx, 'slots')
  if (!isObject(slots)) return () => {}
  const subscribeFn: unknown = Reflect.get(slots, 'subscribe')
  if (typeof subscribeFn !== 'function') return () => {}
  const dispose: unknown = Reflect.apply(subscribeFn, slots, [slotName, listener])
  return typeof dispose === 'function' ? () => { Reflect.apply(dispose, undefined, []) } : () => {}
}

function subscribeThemeChange(ctx: ClientContext, listener: () => void): () => void {
  const onFn: unknown = Reflect.get(ctx, 'on')
  if (typeof onFn !== 'function') return () => {}
  const dispose: unknown = Reflect.apply(onFn, ctx, ['theme/change', listener])
  return typeof dispose === 'function' ? () => { Reflect.apply(dispose, undefined, []) } : () => {}
}

function subscribeLocaleChange(ctx: ClientContext, listener: () => void): () => void {
  const locale = readService(ctx, 'locale')
  if (!isObject(locale)) return () => {}
  const subscribeFn: unknown = Reflect.get(locale, 'subscribe')
  if (typeof subscribeFn !== 'function') return () => {}
  const dispose: unknown = Reflect.apply(subscribeFn, locale, [listener])
  return typeof dispose === 'function' ? () => { Reflect.apply(dispose, undefined, []) } : () => {}
}

function projectOrderedSlotDescriptors(entries: readonly RuntimeSlotEntry[]): readonly PaletteSlotDescriptor[] {
  const projected: PaletteSlotDescriptor[] = []
  for (const entry of entries) {
    if (typeof entry.options.id !== 'string' || entry.options.id === '') continue
    const resolvedLabel = resolveSlotLabel(entry.options.label)
    projected.push({
      id: entry.options.id,
      ...(resolvedLabel === undefined ? {} : { label: resolvedLabel }),
      ...(typeof entry.options.order === 'number' ? { order: entry.options.order } : {}),
    })
  }
  return projected.sort((a, b) => (a.order ?? 0) - (b.order ?? 0))
}

/**
 * Create the live runtime adapter connecting the Command Palette to Cordis services.
 * @param ctx - client Cordis context providing optional layout, workspace, theme, slot, and plugin services.
 * @param commandUi - command UI runtime supplying slash commands and palette subscriptions.
 * @param sessions - session controller service providing the live session list.
 * @returns reactive adapter exposing snapshots, subscriptions, warmup, and runtime actions.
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
    const allSessions = Object.values(sessions.list.getSnapshot().byId)
    const activeMain = allSessions.find(row => (row.retainedBy.mainView ?? 0) > 0 && row.parentId === undefined && row.origin !== 'subagent')
      ?? allSessions.find(row => (row.retainedBy.mainView ?? 0) > 0)
    const activeSessionId = activeMain?.id
    const mainPanels = new Set<string>()
    for (const entry of readSlotEntries(ctx, 'main')) {
      if (typeof entry.options.key === 'string') mainPanels.add(entry.options.key)
    }
    const sidebarPanels = projectOrderedSlotDescriptors(readSlotEntries(ctx, 'sidebar.panellist'))
    const settingsSectionEntries = projectOrderedSlotDescriptors(readSlotEntries(ctx, 'settings.section'))
    const settingsSections = new Set<string>(settingsSectionEntries.map(entry => entry.id))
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
    const rawPref = theme?.getTheme().preference
    return {
      activeSessionId,
      activePanelId: layout?.panelInfo.getSnapshot().activePanelId ?? null,
      mainPanels,
      settingsSections,
      sidebarPanels,
      settingsSectionEntries,
      hasSettingsShell: readSlotEntries(ctx, 'sidebar.settings').length > 0,
      hasNewSession: uiWorkspace !== undefined,
      hasPluginMcpEntry: readPluginNavService(ctx)?.openMcp !== undefined,
      workspaces,
      sessions: allSessions,
      archivedSessionIds: new Set<SessionId>(rawWorkspaces?.archivedSessionIds ?? []),
      commands: commandUi.paletteCommands(activeSessionId),
      themePreference: typeof rawPref === 'string' && isThemePreference(rawPref) ? rawPref : undefined,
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
    let boundLayoutRaw: object | undefined
    let offWorkspaces: (() => void) | undefined
    let boundWorkspacesRaw: object | undefined
    const syncLayout = (): void => {
      const next = readLayoutService(ctx)
      if (next?.raw === boundLayoutRaw) return
      offLayout?.()
      boundLayoutRaw = next?.raw
      offLayout = next?.panelInfo.subscribe(refresh)
    }
    const syncWorkspaces = (): void => {
      const next = readWorkspacesService(ctx)
      if (next?.raw === boundWorkspacesRaw) return
      offWorkspaces?.()
      boundWorkspacesRaw = next?.raw
      offWorkspaces = next?.list.subscribe(refresh)
    }
    syncLayout()
    syncWorkspaces()
    activeDisposers = [
      sessions.list.subscribe(refresh),
      commandUi.subscribePalette(refresh),
      subscribeSlot(ctx, 'main', refresh),
      subscribeSlot(ctx, 'sidebar.panellist', refresh),
      subscribeSlot(ctx, 'settings.section', refresh),
      subscribeSlot(ctx, 'sidebar.settings', refresh),
      subscribeLocaleChange(ctx, refresh),
      subscribeThemeChange(ctx, refresh),
      ctx.on('internal/service', (name) => {
        if (name === 'layout') { syncLayout(); refresh() }
        else if (name === 'workspaces') { syncWorkspaces(); refresh() }
        else if (OPTIONAL_PALETTE_SERVICES.has(name)) refresh()
      }),
      () => {
        offLayout?.(); offLayout = undefined; boundLayoutRaw = undefined
        offWorkspaces?.(); offWorkspaces = undefined; boundWorkspacesRaw = undefined
      },
    ]
  }
  const stopWatching = (): void => {
    for (const dispose of activeDisposers) dispose()
    activeDisposers = []
  }
  ctx.effect(() => stopWatching, 'ui-commands: palette watchers')

  const withSettingsStore = (run: (actions: NonNullable<RuntimeSettingsStoreInstance['actions']>) => void): void => {
    const instance = readSlotEntries(ctx, 'sidebar.settings')[0]?.store?.create?.()
    if (instance === undefined) return
    try {
      if (instance.actions !== undefined) run(instance.actions)
    } finally {
      instance.dispose?.()
    }
  }
  const openSettings = (sectionId?: string): void => {
    withSettingsStore((storeActions) => {
      if (sectionId !== undefined && typeof storeActions.openSection === 'function') {
        storeActions.openSection(sectionId)
        return
      }
      storeActions.open?.()
    })
  }
  const closeSettings = (): void => {
    withSettingsStore((storeActions) => { storeActions.close?.() })
  }

  const actions: CommandPaletteActions = {
    startSession: (workspaceId) => {
      closeSettings()
      const uiWorkspace = readUiWorkspaceService(ctx)
      if (uiWorkspace !== undefined) { uiWorkspace.startSession(workspaceId); return }
      readLayoutService(ctx)?.selectPanel(null)
    },
    openPanel: (panelId) => {
      closeSettings()
      const layout = readLayoutService(ctx)
      if (layout === undefined) return
      if (panelId === 'plugins') {
        const pluginNav = readPluginNavService(ctx)
        if (pluginNav !== undefined) { pluginNav.openList(); return }
      }
      try {
        layout.selectPanel(panelId)
      } catch (error: unknown) {
        ctx.logger.warn('command palette: selectPanel(%s) failed', panelId ?? 'null')
        ctx.logger.warn(error)
      }
    },
    openMcpServers: () => { closeSettings(); readPluginNavService(ctx)?.openMcp?.() },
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
      readLayoutService(ctx)?.selectPanel(null)
      readUiWorkspaceService(ctx)?.openSession(sessionId)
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
    warm: () => { refresh() },
    actions,
  }
}
