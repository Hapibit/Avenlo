/**
 * Mini 6-turn desktop chat log overlay helper extracted from `pet-document.ts`.
 * Supports file-attachment badges, inline thinking indicator, and one-click local history clear.
 */
import { el, pickDefined, stopProp } from './pet-document-types.ts'

const MINI_CHAT_STORAGE_KEY = 'avenlo.pet.mini-chat.v1'
const PREVIEW_CHAR_LIMIT = 96
const MAX_STORED_TURN_CHARS = 2_000

export interface PetChatLogEntry {
  readonly role: 'user' | 'pet'
  readonly text: string
  readonly attachments?: readonly string[]
}

export interface RenderChatLogOptions {
  readonly scrollToBottom?: boolean
  readonly focusKey?: string
}

export interface PetChatOverlayController {
  readonly renderChatLog: (options?: RenderChatLogOptions) => void
  readonly pushChatTurn: (role: 'user' | 'pet', rawText: string, attachments?: readonly string[]) => void
  readonly setPending: (pending: boolean) => void
  readonly toggleComposer: () => boolean
  readonly reset: () => void
}

function loadStoredTurns(doc: Document, maxRows: number): PetChatLogEntry[] {
  try {
    const raw = doc.defaultView?.sessionStorage.getItem(MINI_CHAT_STORAGE_KEY)
    if (!raw) return []
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    const valid: PetChatLogEntry[] = []
    for (const item of parsed) {
      if (typeof item !== 'object' || item === null || Array.isArray(item)) continue
      const role: unknown = Reflect.get(item, 'role')
      const text: unknown = Reflect.get(item, 'text')
      const rawAtt: unknown = Reflect.get(item, 'attachments')
      if ((role !== 'user' && role !== 'pet') || typeof text !== 'string') continue
      const attachments = Array.isArray(rawAtt)
        ? rawAtt.filter((entry): entry is string => typeof entry === 'string' && entry.length > 0).slice(0, 4)
        : undefined
      valid.push({
        role,
        text,
        ...pickDefined({ attachments: attachments !== undefined && attachments.length > 0 ? attachments : undefined }),
      })
    }
    return valid.slice(-maxRows)
  } catch {
    return []
  }
}

function persistTurns(doc: Document, turns: readonly PetChatLogEntry[]): void {
  try {
    const storage = doc.defaultView?.sessionStorage
    if (!storage) return
    if (turns.length === 0) storage.removeItem(MINI_CHAT_STORAGE_KEY)
    else storage.setItem(MINI_CHAT_STORAGE_KEY, JSON.stringify(turns))
  } catch (error: unknown) {
    // Ignore storage quota or sandbox restrictions.
    if (!(error instanceof DOMException || error instanceof TypeError)) {
      console.warn('pet-chat-overlay: storage persist failed', error instanceof Error ? error.name : typeof error)
    }
  }
}

export function createPetChatOverlayController(
  document: Document,
  chatLog: HTMLElement,
  composer: HTMLFormElement,
  maxRows = 6,
  onLayoutChange?: () => void,
  getPetName?: () => string,
  onPromoteToMain?: () => void,
): PetChatOverlayController {
  const resolvePetName = (): string => getPetName?.().trim() || '大肥鱼'
  const recentTurns: PetChatLogEntry[] = loadStoredTurns(document, maxRows)
  const expandedTurns = new WeakSet<PetChatLogEntry>()
  let pendingReply = false
  let confirmingClear = false

  const actButton = (
    className: string,
    dataset: Record<string, string>,
    text: string,
    onClick: () => void,
    opts?: { title?: string; attrs?: Record<string, string> },
  ): HTMLButtonElement => {
    const button = el(document, 'button', {
      className,
      text,
      dataset,
      attrs: { type: 'button', ...opts?.attrs },
      ...(opts?.title !== undefined ? { title: opts.title } : {}),
    })
    button.addEventListener('pointerdown', stopProp)
    button.addEventListener('click', (event) => {
      stopProp(event)
      onClick()
    })
    return button
  }

  const renderChatLog = (options?: RenderChatLogOptions): void => {
    const scrollToBottom = options?.scrollToBottom ?? true
    const focusKey = options?.focusKey
    const prevScrollTop = chatLog.scrollTop
    if (composer.hidden || (recentTurns.length === 0 && !pendingReply)) {
      confirmingClear = false
      chatLog.replaceChildren()
      chatLog.hidden = true
      return
    }
    const actionButtons: HTMLElement[] = []
    if (recentTurns.length > 0 && onPromoteToMain !== undefined && !confirmingClear) {
      actionButtons.push(actButton('pet-chat-log-promote', { petChatPromote: '' }, '展开主窗', onPromoteToMain, {
        title: '在主窗口展开同一段对话与工作台',
        attrs: { 'aria-label': '在主窗口展开同一段对话与工作台' },
      }))
    }
    if (confirmingClear) {
      actionButtons.push(
        actButton('pet-chat-log-clear', { petChatClearConfirm: '' }, '确认清空', () => {
          confirmingClear = false
          recentTurns.length = 0
          pendingReply = false
          persistTurns(document, recentTurns)
          renderChatLog()
          onLayoutChange?.()
        }, { attrs: { 'aria-label': '确认清空桌边对话记录' } }),
        actButton('pet-chat-log-clear', { petChatClearCancel: '' }, '取消', () => {
          confirmingClear = false
          renderChatLog({ scrollToBottom: false })
        }),
      )
    } else {
      actionButtons.push(actButton('pet-chat-log-clear', { petChatClear: '' }, '清空', () => {
        confirmingClear = true
        renderChatLog({ scrollToBottom: false })
      }, { attrs: { 'aria-label': '清空桌边对话记录' } }))
    }
    const header = el(document, 'div', {
      className: 'pet-chat-log-head',
      children: [
        el(document, 'span', { className: 'pet-chat-log-title', text: '对话' }),
        el(document, 'div', { className: 'pet-chat-log-actions', children: actionButtons }),
      ],
    })

    const bodyChildren: HTMLElement[] = []
    let focusTarget: HTMLButtonElement | undefined
    for (const [index, entry] of recentTurns.entries()) {
      const rowChildren: HTMLElement[] = [
        el(document, 'span', { className: 'pet-chat-role', text: entry.role === 'user' ? '我：' : `${resolvePetName()}：` }),
      ]
      if (entry.text.length > 0) {
        const chars = Array.from(entry.text)
        const truncatable = chars.length > PREVIEW_CHAR_LIMIT
        const expanded = truncatable && expandedTurns.has(entry)
        rowChildren.push(el(document, 'span', {
          className: 'pet-chat-bubble-msg',
          text: truncatable && !expanded ? `${chars.slice(0, PREVIEW_CHAR_LIMIT).join('')}…` : entry.text,
        }))
        if (truncatable) {
          const expandFocusKey = `expand-${String(index)}`
          const toggleBtn = actButton('pet-chat-expand', { petChatExpand: '' }, expanded ? '收起' : '展开', () => {
            if (expanded) expandedTurns.delete(entry)
            else expandedTurns.add(entry)
            renderChatLog({ scrollToBottom: false, focusKey: expandFocusKey })
            onLayoutChange?.()
          }, { attrs: { 'aria-expanded': String(expanded) } })
          if (focusKey === expandFocusKey) focusTarget = toggleBtn
          rowChildren.push(toggleBtn)
        }
      }
      if (entry.attachments !== undefined && entry.attachments.length > 0) {
        rowChildren.push(el(document, 'div', {
          className: 'pet-chat-attachments',
          children: entry.attachments.slice(0, 4).map(name => el(document, 'span', { className: 'pet-chat-file-pill', text: name })),
        }))
      }
      bodyChildren.push(el(document, 'div', { className: `pet-chat-log-row is-${entry.role}`, children: rowChildren }))
    }
    if (pendingReply) {
      const dots = el(document, 'span', {
        className: 'pet-chat-bubble-msg pet-chat-thinking-dots',
        attrs: { 'aria-label': '正在思考回复' },
        children: [document.createElement('i'), document.createElement('i'), document.createElement('i')],
      })
      bodyChildren.push(el(document, 'div', {
        className: 'pet-chat-log-row is-pet is-thinking',
        dataset: { petChatPending: 'true' },
        children: [el(document, 'span', { className: 'pet-chat-role', text: `${resolvePetName()}：` }), dots],
      }))
    }

    chatLog.replaceChildren(header, el(document, 'div', { className: 'pet-chat-log-body', children: bodyChildren }))
    chatLog.hidden = false
    chatLog.scrollTop = scrollToBottom ? chatLog.scrollHeight : prevScrollTop
    focusTarget?.focus({ preventScroll: true })
  }

  const pushChatTurn = (role: 'user' | 'pet', rawText: string, attachments?: readonly string[]): void => {
    const clean = rawText.replace(/\s+/gu, ' ').trim()
    const cleanFiles = (attachments ?? []).map(n => n.replace(/\s+/gu, ' ').trim()).filter(Boolean).slice(0, 4)
    if (!clean && cleanFiles.length === 0) return
    const chars = Array.from(clean)
    const bounded = chars.length > MAX_STORED_TURN_CHARS ? `${chars.slice(0, MAX_STORED_TURN_CHARS).join('')}…` : clean
    const prev = recentTurns[recentTurns.length - 1]
    if (prev !== undefined && prev.role === role && prev.text === bounded && (prev.attachments?.join('|') ?? '') === cleanFiles.join('|')) {
      return
    }
    confirmingClear = false
    if (role === 'pet') pendingReply = false
    recentTurns.push({
      role,
      text: bounded,
      ...pickDefined({ attachments: cleanFiles.length > 0 ? cleanFiles : undefined }),
    })
    while (recentTurns.length > maxRows) recentTurns.shift()
    persistTurns(document, recentTurns)
    renderChatLog()
  }

  return {
    renderChatLog,
    pushChatTurn,
    setPending: (pending) => {
      if (pendingReply === pending) return
      pendingReply = pending
      renderChatLog()
    },
    toggleComposer: () => {
      composer.hidden = !composer.hidden
      renderChatLog()
      return !composer.hidden
    },
    reset: () => {
      confirmingClear = false
      recentTurns.length = 0
      pendingReply = false
      persistTurns(document, recentTurns)
      renderChatLog()
    },
  }
}
