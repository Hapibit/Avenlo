/**
 * Mini 6-turn desktop chat log overlay helper extracted from `pet-document.ts`.
 * Supports file-attachment badges, inline thinking indicator, and one-click local history clear.
 */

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

function isUnknownArray(value: unknown): value is readonly unknown[] {
  return Array.isArray(value)
}

function loadStoredTurns(doc: Document, maxRows: number): PetChatLogEntry[] {
  try {
    const raw = doc.defaultView?.sessionStorage.getItem(MINI_CHAT_STORAGE_KEY)
    if (!raw) return []
    const parsed: unknown = JSON.parse(raw)
    if (!isUnknownArray(parsed)) return []
    const valid: PetChatLogEntry[] = []
    for (const item of parsed) {
      if (typeof item !== 'object' || item === null || isUnknownArray(item)) continue
      let role: unknown
      let text: unknown
      let rawAtt: unknown
      for (const [key, value] of Object.entries(item)) {
        if (key === 'role') role = value
        else if (key === 'text') text = value
        else if (key === 'attachments') rawAtt = value
      }
      if ((role !== 'user' && role !== 'pet') || typeof text !== 'string') continue
      const attachments = isUnknownArray(rawAtt)
        ? rawAtt.filter((entry): entry is string => typeof entry === 'string' && entry.length > 0).slice(0, 4)
        : undefined
      valid.push({
        role,
        text,
        ...(attachments !== undefined && attachments.length > 0 ? { attachments } : {}),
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
    if (turns.length === 0) {
      storage.removeItem(MINI_CHAT_STORAGE_KEY)
    } else {
      storage.setItem(MINI_CHAT_STORAGE_KEY, JSON.stringify(turns))
    }
  } catch {
    // Ignore storage quota or sandbox restrictions.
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

  const renderChatLog = (options?: RenderChatLogOptions): void => {
    const scrollToBottom = options?.scrollToBottom ?? true
    const focusKey = options?.focusKey
    const prevScrollTop = chatLog.scrollTop
    const visible = !composer.hidden && (recentTurns.length > 0 || pendingReply)
    if (!visible) {
      confirmingClear = false
      chatLog.replaceChildren()
      chatLog.hidden = true
      return
    }
    const header = document.createElement('div')
    header.className = 'pet-chat-log-head'
    const headTitle = document.createElement('span')
    headTitle.className = 'pet-chat-log-title'
    headTitle.textContent = '对话'
    const actionsWrap = document.createElement('div')
    actionsWrap.className = 'pet-chat-log-actions'
    if (recentTurns.length > 0 && onPromoteToMain !== undefined && !confirmingClear) {
      const promoteBtn = document.createElement('button')
      promoteBtn.type = 'button'
      promoteBtn.className = 'pet-chat-log-promote'
      promoteBtn.dataset.petChatPromote = ''
      promoteBtn.textContent = '展开主窗'
      promoteBtn.title = '在主窗口展开同一段对话与工作台'
      promoteBtn.setAttribute('aria-label', '在主窗口展开同一段对话与工作台')
      promoteBtn.addEventListener('pointerdown', (event) => { event.stopPropagation() })
      promoteBtn.addEventListener('click', (event) => {
        event.stopPropagation()
        onPromoteToMain()
      })
      actionsWrap.append(promoteBtn)
    }
    if (confirmingClear) {
      const confirmBtn = document.createElement('button')
      confirmBtn.type = 'button'
      confirmBtn.className = 'pet-chat-log-clear'
      confirmBtn.dataset.petChatClearConfirm = ''
      confirmBtn.textContent = '确认清空'
      confirmBtn.setAttribute('aria-label', '确认清空桌边对话记录')
      confirmBtn.addEventListener('pointerdown', (event) => { event.stopPropagation() })
      confirmBtn.addEventListener('click', (event) => {
        event.stopPropagation()
        confirmingClear = false
        recentTurns.length = 0
        pendingReply = false
        persistTurns(document, recentTurns)
        renderChatLog()
        onLayoutChange?.()
      })
      const cancelBtn = document.createElement('button')
      cancelBtn.type = 'button'
      cancelBtn.className = 'pet-chat-log-clear'
      cancelBtn.dataset.petChatClearCancel = ''
      cancelBtn.textContent = '取消'
      cancelBtn.addEventListener('pointerdown', (event) => { event.stopPropagation() })
      cancelBtn.addEventListener('click', (event) => {
        event.stopPropagation()
        confirmingClear = false
        renderChatLog({ scrollToBottom: false })
      })
      actionsWrap.append(confirmBtn, cancelBtn)
    } else {
      const clearBtn = document.createElement('button')
      clearBtn.type = 'button'
      clearBtn.className = 'pet-chat-log-clear'
      clearBtn.dataset.petChatClear = ''
      clearBtn.textContent = '清空'
      clearBtn.setAttribute('aria-label', '清空桌边对话记录')
      clearBtn.addEventListener('pointerdown', (event) => { event.stopPropagation() })
      clearBtn.addEventListener('click', (event) => {
        event.stopPropagation()
        confirmingClear = true
        renderChatLog({ scrollToBottom: false })
      })
      actionsWrap.append(clearBtn)
    }
    header.append(headTitle, actionsWrap)

    const body = document.createElement('div')
    body.className = 'pet-chat-log-body'
    let focusTarget: HTMLButtonElement | undefined
    for (const [index, entry] of recentTurns.entries()) {
      const row = document.createElement('div')
      row.className = `pet-chat-log-row is-${entry.role}`
      const roleSpan = document.createElement('span')
      roleSpan.className = 'pet-chat-role'
      roleSpan.textContent = entry.role === 'user' ? '我：' : `${resolvePetName()}：`
      row.append(roleSpan)
      if (entry.text.length > 0) {
        const chars = Array.from(entry.text)
        const truncatable = chars.length > PREVIEW_CHAR_LIMIT
        const expanded = truncatable && expandedTurns.has(entry)
        const msgSpan = document.createElement('span')
        msgSpan.className = 'pet-chat-bubble-msg'
        msgSpan.textContent = truncatable && !expanded
          ? `${chars.slice(0, PREVIEW_CHAR_LIMIT).join('')}…`
          : entry.text
        row.append(msgSpan)
        if (truncatable) {
          const expandFocusKey = `expand-${String(index)}`
          const toggleBtn = document.createElement('button')
          toggleBtn.type = 'button'
          toggleBtn.className = 'pet-chat-expand'
          toggleBtn.dataset.petChatExpand = ''
          toggleBtn.textContent = expanded ? '收起' : '展开'
          toggleBtn.setAttribute('aria-expanded', String(expanded))
          toggleBtn.addEventListener('pointerdown', (event) => { event.stopPropagation() })
          toggleBtn.addEventListener('click', (event) => {
            event.stopPropagation()
            if (expanded) expandedTurns.delete(entry)
            else expandedTurns.add(entry)
            renderChatLog({ scrollToBottom: false, focusKey: expandFocusKey })
            onLayoutChange?.()
          })
          if (focusKey === expandFocusKey) {
            focusTarget = toggleBtn
          }
          row.append(toggleBtn)
        }
      }
      if (entry.attachments !== undefined && entry.attachments.length > 0) {
        const fileList = document.createElement('div')
        fileList.className = 'pet-chat-attachments'
        for (const name of entry.attachments.slice(0, 4)) {
          const pill = document.createElement('span')
          pill.className = 'pet-chat-file-pill'
          pill.textContent = name
          fileList.append(pill)
        }
        row.append(fileList)
      }
      body.append(row)
    }
    if (pendingReply) {
      const row = document.createElement('div')
      row.className = 'pet-chat-log-row is-pet is-thinking'
      row.dataset.petChatPending = 'true'
      const roleSpan = document.createElement('span')
      roleSpan.className = 'pet-chat-role'
      roleSpan.textContent = `${resolvePetName()}：`
      const dots = document.createElement('span')
      dots.className = 'pet-chat-bubble-msg pet-chat-thinking-dots'
      dots.setAttribute('aria-label', '正在思考回复')
      dots.append(document.createElement('i'), document.createElement('i'), document.createElement('i'))
      row.append(roleSpan, dots)
      body.append(row)
    }

    chatLog.replaceChildren(header, body)
    chatLog.hidden = false
    chatLog.scrollTop = scrollToBottom ? chatLog.scrollHeight : prevScrollTop
    focusTarget?.focus({ preventScroll: true })
  }

  const pushChatTurn = (role: 'user' | 'pet', rawText: string, attachments?: readonly string[]): void => {
    const clean = rawText.replace(/\s+/gu, ' ').trim()
    const cleanFiles = (attachments ?? [])
      .map(name => name.replace(/\s+/gu, ' ').trim())
      .filter(name => name.length > 0)
      .slice(0, 4)
    if (!clean && cleanFiles.length === 0) return
    const chars = Array.from(clean)
    const bounded = chars.length > MAX_STORED_TURN_CHARS ? `${chars.slice(0, MAX_STORED_TURN_CHARS).join('')}…` : clean
    const prev = recentTurns[recentTurns.length - 1]
    const sameFiles = (prev?.attachments?.join('|') ?? '') === cleanFiles.join('|')
    if (prev !== undefined && prev.role === role && prev.text === bounded && sameFiles) return
    confirmingClear = false
    if (role === 'pet') pendingReply = false
    recentTurns.push({
      role,
      text: bounded,
      ...(cleanFiles.length > 0 ? { attachments: cleanFiles } : {}),
    })
    while (recentTurns.length > maxRows) recentTurns.shift()
    persistTurns(document, recentTurns)
    renderChatLog()
  }

  const setPending = (pending: boolean): void => {
    if (pendingReply === pending) return
    pendingReply = pending
    renderChatLog()
  }

  const toggleComposer = (): boolean => {
    composer.hidden = !composer.hidden
    renderChatLog()
    return !composer.hidden
  }

  const reset = (): void => {
    confirmingClear = false
    recentTurns.length = 0
    pendingReply = false
    persistTurns(document, recentTurns)
    renderChatLog()
  }

  return {
    renderChatLog,
    pushChatTurn,
    setPending,
    toggleComposer,
    reset,
  }
}
