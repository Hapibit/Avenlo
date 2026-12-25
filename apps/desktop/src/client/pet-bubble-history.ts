/**
 * Recent bubble history ring buffer (last 20 non-empty bubbles, deduplicated against consecutive
 * identical text) and lightweight floating recall popover for `apps/desktop/src/client/`.
 */
import type { PetBubbleInteractiveMeta } from './pet-bubble-view.ts'
import { el, pickDefined, stopProp } from './pet-document-types.ts'

/** Supported display locales for desktop pet auxiliary popovers. */
export type DesktopPetLocale = 'zh' | 'en'

function parseDesktopPetLocaleTag(tag: string | undefined): DesktopPetLocale | undefined {
  const normalized = tag?.trim().toLowerCase() ?? ''
  if (normalized.length === 0) return undefined
  return normalized.startsWith('zh') ? 'zh' : 'en'
}

/**
 * Resolve the active desktop pet UI locale (`zh` or `en`) from `<html lang>` first,
 * falling back to `navigator.language` in real browsers (or when explicitly stubbed in tests)
 * and defaulting to `'zh'` to match `pet.html`.
 */
export function resolveDesktopPetLocale(doc?: Document): DesktopPetLocale {
  const targetDoc = doc ?? (typeof document !== 'undefined' ? document : undefined)
  const fromDocument = parseDesktopPetLocaleTag(targetDoc?.documentElement.lang)
  if (fromDocument !== undefined) return fromDocument

  const nav = targetDoc?.defaultView?.navigator ?? (typeof navigator !== 'undefined' ? navigator : undefined)
  if (nav !== undefined && typeof nav.language === 'string') {
    const isSyntheticJsdomDefault =
      typeof nav.userAgent === 'string'
      && /jsdom/iu.test(nav.userAgent)
      && !Object.hasOwn(nav, 'language')
    if (!isSyntheticJsdomDefault) {
      const fromNavigator = parseDesktopPetLocaleTag(nav.language)
      if (fromNavigator !== undefined) return fromNavigator
    }
  }
  return 'zh'
}

/** Logical producer category attached to a recorded desktop pet bubble. */
export type PetBubbleHistorySource = 'proactive' | 'reply' | 'whisper' | 'reminder' | 'system'

/** Single retained bubble snapshot stored in the recent-history ring buffer. */
export interface PetBubbleHistoryEntry {
  readonly id: string
  readonly text: string
  readonly timestamp: number
  readonly source: PetBubbleHistorySource
  readonly ttl: number
  readonly detail?: string
  readonly image?: string
  readonly interactiveMeta?: PetBubbleInteractiveMeta
}

/** Input accepted when recording a newly presented bubble into recent history. */
export interface PetBubbleHistoryRecordInput {
  readonly text: string
  readonly timestamp?: number
  readonly source?: PetBubbleHistorySource
  readonly ttl: number
  readonly detail?: string
  readonly image?: string
  readonly interactiveMeta?: PetBubbleInteractiveMeta
  readonly ephemeral?: boolean
}

/** Bounded ring-buffer store retaining recent non-empty pet bubbles across auto-dismissal. */
export interface PetBubbleHistoryStore {
  record(input: PetBubbleHistoryRecordInput): PetBubbleHistoryEntry | undefined
  list(): readonly PetBubbleHistoryEntry[]
  count(): number
  clear(): void
}

/** Floating popover handle mounted inside the desktop pet anchor. */
export interface PetBubbleHistoryPanel {
  readonly el: HTMLDivElement
  refresh(): void
  focusPrimary(): void
  dispose(): void
}

/** Options configuring {@link createPetBubbleHistoryPanel}. */
export interface PetBubbleHistoryPanelOptions {
  readonly document: Document
  readonly getEntries: () => readonly PetBubbleHistoryEntry[]
  readonly onSelect: (entry: PetBubbleHistoryEntry) => void
  readonly onClear: () => void
  readonly onClose: () => void
  readonly onAfterRefresh?: () => void
  readonly now?: () => number
  readonly locale?: DesktopPetLocale
}

interface PetBubbleHistoryCopy {
  readonly title: string
  readonly titleWithCount: (count: number) => string
  readonly clear: string
  readonly clearAria: string
  readonly closeAria: string
  readonly dialogAria: string
  readonly empty: string
  readonly justNow: string
  readonly minutesAgo: (minutes: number) => string
  readonly sources: Readonly<Record<PetBubbleHistorySource, string>>
}

const BUBBLE_HISTORY_COPY: Readonly<Record<DesktopPetLocale, PetBubbleHistoryCopy>> = {
  zh: {
    title: '最近消息',
    titleWithCount: count => `最近消息 (${String(count)})`,
    clear: '清空',
    clearAria: '清空最近消息',
    closeAria: '关闭最近消息',
    dialogAria: '最近消息',
    empty: '最近还没有桌宠消息～',
    justNow: '刚刚',
    minutesAgo: minutes => `${String(minutes)} 分钟前`,
    sources: {
      proactive: '主动提醒',
      reply: '对话回复',
      whisper: '碎碎念',
      reminder: '日程提醒',
      system: '状态',
    },
  },
  en: {
    title: 'Recent messages',
    titleWithCount: count => `Recent messages (${String(count)})`,
    clear: 'Clear',
    clearAria: 'Clear recent messages',
    closeAria: 'Close recent messages',
    dialogAria: 'Recent messages',
    empty: 'No recent pet messages yet',
    justNow: 'Just now',
    minutesAgo: minutes => `${String(minutes)} min ago`,
    sources: {
      proactive: 'Reminder',
      reply: 'Reply',
      whisper: 'Whisper',
      reminder: 'Schedule',
      system: 'Status',
    },
  },
}

const DEFAULT_MAX_HISTORY = 20

const TRANSIENT_PLACEHOLDER_TEXTS = new Set([
  // zh
  '等待所属会话连接桌宠。',
  '正在准备形象。',
  '形象已准备，等待保存确认。',
  '正在想…',
  '正在想一想…',
  '正在查询余额…',
  '正在识别发送…',
  '正在按住对讲，松开即发送…',
  '已松开对讲，正在处理…',
  '我想想跟你说什么好…',
  // en
  'Waiting for the owning session to connect.',
  'Connecting…',
  'Connecting...',
  'Preparing appearance.',
  'Appearance ready; waiting for save confirmation.',
  'Thinking…',
  'Thinking...',
  'Let me think…',
  'Let me think...',
  'Checking balance…',
  'Checking balance...',
  'Transcribing and sending…',
  'Transcribing and sending...',
  'Holding to talk — release to send…',
  'Holding to talk — release to send...',
  'Released; processing…',
  'Released; processing...',
  'Thinking of what to say…',
  'Thinking of what to say...',
])

/** Infer a concise history source category from notice metadata when no explicit source was provided. */
export function inferBubbleHistorySource(
  noticeId: string | undefined,
  explicitSource?: PetBubbleHistorySource,
): PetBubbleHistorySource {
  if (explicitSource !== undefined) return explicitSource
  if (noticeId !== undefined) {
    if (
      noticeId.startsWith('proactive-')
      || noticeId.startsWith('inner-')
      || noticeId.startsWith('flow-break-')
      || noticeId.startsWith('desktop-watch-')
    ) {
      return 'proactive'
    }
    if (noticeId.startsWith('chat-reply-') || noticeId.startsWith('drop-reply-')) return 'reply'
  }
  return 'system'
}

function formatHistoryTime(timestamp: number, nowMs: number, copy: PetBubbleHistoryCopy): string {
  const diffMs = Math.max(0, nowMs - timestamp)
  if (diffMs < 60_000) return copy.justNow
  if (diffMs < 60 * 60_000) return copy.minutesAgo(Math.floor(diffMs / 60_000))
  const date = new Date(timestamp)
  const hh = String(date.getHours()).padStart(2, '0')
  const mm = String(date.getMinutes()).padStart(2, '0')
  return `${hh}:${mm}`
}

/**
 * Create a bounded in-memory ring buffer holding the last `maxEntries` (default 20) non-empty bubbles,
 * deduplicated against identical consecutive text.
 */
export function createPetBubbleHistoryStore(
  maxEntries = DEFAULT_MAX_HISTORY,
  now: () => number = Date.now,
): PetBubbleHistoryStore {
  const cap = Math.max(1, Math.trunc(maxEntries))
  const entries: PetBubbleHistoryEntry[] = []
  let seq = 0

  return {
    record(input) {
      if (input.ephemeral === true) return undefined
      const normalized = input.text.trim()
      if (normalized.length === 0 || TRANSIENT_PLACEHOLDER_TEXTS.has(normalized)) return undefined
      const timestamp = input.timestamp ?? now()
      const source = inferBubbleHistorySource(input.interactiveMeta?.noticeId, input.source)
      const previous = entries[0]
      if (previous !== undefined && previous.text === normalized) {
        const merged: PetBubbleHistoryEntry = {
          id: previous.id,
          text: normalized,
          timestamp,
          source: input.source !== undefined ? source : (previous.source === 'system' ? source : previous.source),
          ttl: input.ttl,
          ...pickDefined({
            detail: input.detail ?? previous.detail,
            image: input.image ?? previous.image,
            interactiveMeta: input.interactiveMeta ?? previous.interactiveMeta,
          }),
        }
        entries[0] = merged
        return merged
      }
      const next: PetBubbleHistoryEntry = {
        id: `bubble-hist-${String(++seq)}`,
        text: normalized,
        timestamp,
        source,
        ttl: input.ttl,
        ...pickDefined({
          detail: input.detail,
          image: input.image,
          interactiveMeta: input.interactiveMeta,
        }),
      }
      entries.unshift(next)
      if (entries.length > cap) entries.length = cap
      return next
    },

    list: () => entries.slice(),
    count: () => entries.length,
    clear: () => { entries.length = 0 },
  }
}

/** Create the floating recent-messages recall popover mounted inside `.pet-anchor`. */
export function createPetBubbleHistoryPanel(options: PetBubbleHistoryPanelOptions): PetBubbleHistoryPanel {
  const { document: doc, getEntries, onSelect, onClear, onClose, onAfterRefresh } = options
  const now = options.now ?? Date.now
  const activeCopy = (): PetBubbleHistoryCopy => BUBBLE_HISTORY_COPY[options.locale ?? resolveDesktopPetLocale(doc)]
  const initialCopy = activeCopy()

  const titleEl = el(doc, 'h3', { className: 'pet-history-title', text: initialCopy.title })
  const clearBtn = el(doc, 'button', {
    className: 'pet-history-action',
    text: initialCopy.clear,
    dataset: { petHistoryClear: '' },
    attrs: { type: 'button', 'aria-label': initialCopy.clearAria },
  })
  const closeBtn = el(doc, 'button', {
    className: 'pet-history-close',
    text: '×',
    dataset: { petHistoryClose: '' },
    attrs: { type: 'button', 'aria-label': initialCopy.closeAria },
  })
  const head = el(doc, 'div', {
    className: 'pet-history-head',
    children: [
      titleEl,
      el(doc, 'div', { className: 'pet-history-head-actions', children: [clearBtn, closeBtn] }),
    ],
  })
  const body = el(doc, 'div', { className: 'pet-history-body' })
  const root = el(doc, 'div', {
    className: 'pet-history-panel',
    dataset: { petHistoryPanel: '' },
    attrs: { role: 'dialog', 'aria-label': initialCopy.dialogAria },
    children: [head, body],
  })

  root.addEventListener('pointerdown', stopProp)
  root.addEventListener('click', stopProp)
  clearBtn.addEventListener('click', (event) => {
    event.stopPropagation()
    onClear()
    closeBtn.focus({ preventScroll: true })
  })
  closeBtn.addEventListener('click', (event) => {
    event.stopPropagation()
    onClose()
  })

  const renderEntries = (): void => {
    const copy = activeCopy()
    const entries = getEntries()
    const nowMs = now()
    titleEl.textContent = entries.length > 0 ? copy.titleWithCount(entries.length) : copy.title
    clearBtn.textContent = copy.clear
    clearBtn.setAttribute('aria-label', copy.clearAria)
    closeBtn.setAttribute('aria-label', copy.closeAria)
    root.setAttribute('aria-label', copy.dialogAria)
    clearBtn.hidden = entries.length === 0
    if (entries.length === 0) {
      body.replaceChildren(el(doc, 'p', { className: 'pet-history-empty', text: copy.empty }))
      return
    }
    const list = el(doc, 'ul', { className: 'pet-history-list' })
    for (const entry of entries) {
      const metaRow = el(doc, 'div', {
        className: 'pet-history-meta',
        children: [
          el(doc, 'span', {
            className: `pet-history-source is-source-${entry.source}`,
            text: copy.sources[entry.source],
          }),
          el(doc, 'span', { className: 'pet-history-time', text: formatHistoryTime(entry.timestamp, nowMs, copy) }),
        ],
      })
      const textNode = el(doc, 'span', { className: 'pet-history-text', text: entry.text })
      const children: HTMLElement[] = [metaRow, textNode]
      if (entry.detail !== undefined && entry.detail.trim().length > 0) {
        children.push(el(doc, 'span', { className: 'pet-history-detail', text: entry.detail }))
      }
      const btn = el(doc, 'button', {
        className: 'pet-history-item',
        title: entry.text,
        dataset: { petHistoryItem: entry.id, petHistorySource: entry.source },
        attrs: { type: 'button' },
        children,
      })
      btn.addEventListener('click', (event) => {
        event.stopPropagation()
        onSelect(entry)
      })
      list.append(el(doc, 'li', { children: [btn] }))
    }
    body.replaceChildren(list)
  }

  const refresh = (): void => {
    renderEntries()
    onAfterRefresh?.()
  }

  const focusPrimary = (): void => {
    const firstItem = body.querySelector<HTMLButtonElement>('.pet-history-item')
    ;(firstItem ?? closeBtn).focus({ preventScroll: true })
  }

  renderEntries()

  return {
    el: root,
    refresh,
    focusPrimary,
    dispose: () => { root.remove() },
  }
}

/** Mount, observe resize, lay out, focus, and bind the recent-history popover inside a desktop pet anchor. */
export function mountPetBubbleHistoryOverlay(params: {
  readonly document: Document
  readonly view: Window & typeof globalThis
  readonly valid: () => boolean
  readonly anchor: HTMLElement
  readonly composerHidden: boolean
  readonly state: {
    historyPanel: PetBubbleHistoryPanel | undefined
    historyObserver: ResizeObserver | undefined
  }
  readonly bubbleView: {
    readonly getRecentHistory: () => readonly PetBubbleHistoryEntry[]
    readonly recallHistoryEntry: (entry: PetBubbleHistoryEntry) => void
    readonly clearRecentHistory: () => void
  }
  readonly closeHistory: () => void
  readonly closeTodo: () => void
  readonly hideComposerState: () => void
  readonly closeMenu: () => void
  readonly renderMenuActions: () => void
  readonly layoutPanel: (panel: HTMLElement) => void
  readonly syncInput: () => void
}): PetBubbleHistoryPanel {
  params.closeHistory()
  params.closeTodo()
  if (!params.composerHidden) params.hideComposerState()
  params.closeMenu()
  const relayout = (): void => {
    if (!params.valid() || params.state.historyPanel !== panel) return
    params.layoutPanel(panel.el)
    params.syncInput()
  }
  const panel = createPetBubbleHistoryPanel({
    document: params.document,
    getEntries: () => params.bubbleView.getRecentHistory(),
    onSelect: (entry) => {
      params.closeHistory()
      params.bubbleView.recallHistoryEntry(entry)
      params.syncInput()
    },
    onClear: () => {
      params.bubbleView.clearRecentHistory()
      params.renderMenuActions()
      relayout()
    },
    onClose: () => {
      params.closeHistory()
      params.syncInput()
    },
    onAfterRefresh: relayout,
  })
  params.state.historyPanel = panel
  params.anchor.append(panel.el)
  if (typeof params.view.ResizeObserver === 'function') {
    params.state.historyObserver = new params.view.ResizeObserver(relayout)
    params.state.historyObserver.observe(panel.el)
  }
  relayout()
  panel.focusPrimary()
  return panel
}
