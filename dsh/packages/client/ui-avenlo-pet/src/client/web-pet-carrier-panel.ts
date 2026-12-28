/** Dock quick menu, call control bar, chat input bar, and notice handlers for the Web pet carrier. */
import { isImeComposing } from '@deepseek-ai/dsh-client-ui-avenlo-kit/client'
import type { PetDesktopEvent, PetFeedingTreat } from '@deepseek-ai/dsh-avenlo-pet/desktop'
import type { PetActionMeta } from '@deepseek-ai/dsh-avenlo-pet/types'
import { selectFeedingActionsForTreat } from './schedule.ts'
import { randomUUID } from './uuid.ts'
import { createPetActionPicker } from './web-pet-action-picker.ts'
import { formatFriendlyNotice, type PetCopy, type PetDesktopNotice } from './web-pet-carrier-bubble.ts'
import { hasMultiTreatCatalog } from './web-pet-reactions.ts'

const CHAT_TIMEOUT_MS = 120_000
const MAX_CHAT_INPUTS = 24

interface ChatInputEntry {
  text: string
  failed: boolean
  unconfirmed: boolean
  attemptId: string
  attempts: Set<string>
  timer: ReturnType<typeof setTimeout> | undefined
}

/** Carrier state hooks required by a Web pet dock/call/chat panel controller. */
export interface WebPetPanelHost {
  readonly copy: PetCopy
  readonly root: HTMLDivElement
  readonly slotState: {
    readonly generation: number
    readonly visible: boolean
    readonly sleeping: boolean
    readonly clickSound: boolean
    readonly userDragged: boolean
    readonly activeCommandId: string | undefined
    readonly active?: {
      readonly catalog: { readonly actions: readonly PetActionMeta[] }
      readonly actionNames: readonly string[]
    } | undefined
  }
  emitWithOwner(event: PetDesktopEvent): void
  toggleSleep(): void
  feedTreat(treat: PetFeedingTreat): void
  playRandomAction(): string | undefined
  playNamedAction(actionName: string): boolean
  resetPosition?: () => void
  toggleClickSound?: () => void
  onDockOpen?: () => void
  onStartCall(): void
  showBubble(text: string, durationMs?: number, kind?: string): void
}

/** Dock, call control bar, chat input bar, and right-click menu controller for one Web pet slot. */
export interface WebPetPanelController {
  readonly dock: HTMLDivElement
  readonly feedTray: HTMLDivElement
  readonly callBar: HTMLDivElement
  readonly chatBar: HTMLFormElement
  readonly menu: HTMLDivElement
  readonly actionPicker: HTMLDivElement
  isCallOpen(): boolean
  isCallMuted(): boolean
  openDock(): void
  scheduleCloseDock(delayMs?: number): void
  openChatBar(draft?: string): void
  closeContextMenu(): void
  bindSurfaceEvents(surfaces: readonly HTMLElement[], contextTarget: HTMLElement): void
  setMuteButtonState(muted: boolean): void
  resetCallBar(): void
  updateSleepButton(): void
  clearChatInputs(): void
  hide(): void
  applyCallNotice(activeCall: boolean, text: string, muted?: boolean): void
  handleChatNotice(request: PetDesktopNotice): void
}

/**
 * Create the dock quick actions, call controls, and chat input form for one Web pet slot.
 * @param host Carrier callbacks and read-only slot state accessors.
 * @returns The panel DOM elements and interaction controller.
 */
export function createPetPanelController(host: WebPetPanelHost): WebPetPanelController {
  const { copy } = host
  let callMuted = false
  let dockHideTimer: ReturnType<typeof setTimeout> | undefined
  let feedTrayHideTimer: ReturnType<typeof setTimeout> | undefined
  let feedTrayHovered = false
  let feedTrayOpenedByHoverAt = 0
  let pendingInput: { text: string; requestId: string } | undefined
  let composing = false
  let contextMenuDismissBound = false
  const cooldownTimers = new Set<ReturnType<typeof setTimeout>>()
  const chatInputs = new Map<string, ChatInputEntry>()

  const menu = document.createElement('div')
  menu.className = 'avenlo-web-pet-menu'
  menu.dataset.petContextMenu = ''
  menu.setAttribute('role', 'menu')
  menu.setAttribute('aria-label', copy.webMenuLabel)
  menu.hidden = true

  const makeMenuItem = (actionId: string, label: string, tone?: 'muted'): HTMLButtonElement => {
    const item = document.createElement('button')
    item.type = 'button'
    item.className = 'avenlo-web-pet-menu-item'
    item.setAttribute('role', 'menuitem')
    item.dataset.petMenuItem = actionId
    if (tone !== undefined) item.dataset.tone = tone
    item.textContent = label
    return item
  }
  const menuChatBtn = makeMenuItem('chat', copy.webMenuChat)
  const menuFeedBtn = makeMenuItem('feed', copy.webMenuFeed)
  const menuActionsBtn = makeMenuItem('actions', copy.webMenuActions)
  const menuSleepBtn = makeMenuItem('sleep', copy.webSleep)
  const menuSep = document.createElement('div')
  menuSep.className = 'avenlo-web-pet-menu-sep'
  menuSep.setAttribute('role', 'separator')
  const menuResetPosBtn = makeMenuItem('reset-pos', copy.webMenuResetPos)
  const menuSoundBtn = makeMenuItem('sound', copy.webMenuClickSoundOff)
  const menuHideBtn = makeMenuItem('hide', copy.webMenuHide, 'muted')
  menu.append(menuChatBtn, menuFeedBtn, menuActionsBtn, menuSleepBtn, menuSep, menuResetPosBtn, menuSoundBtn, menuHideBtn)

  const dock = document.createElement('div')
  dock.className = 'avenlo-web-pet-dock'

  const feedTray = document.createElement('div')
  feedTray.className = 'avenlo-web-pet-feed-tray'
  feedTray.dataset.petFeedTray = ''
  feedTray.hidden = true
  feedTray.setAttribute('role', 'group')
  feedTray.setAttribute('aria-label', copy.webFeedTrayLabel)
  const makeTreatButton = (treat: PetFeedingTreat, label: string): HTMLButtonElement => {
    const btn = document.createElement('button')
    btn.type = 'button'
    btn.className = 'avenlo-web-pet-feed-item'
    btn.dataset.petFeedTreat = treat
    btn.textContent = label
    btn.setAttribute('aria-label', copy.webFeedTreatAria.replace('{label}', label))
    return btn
  }
  const feedMealBtn = makeTreatButton('meal', copy.treatMeal)
  const feedDrinkBtn = makeTreatButton('drink', copy.treatDrink)
  const feedTokenBtn = makeTreatButton('token', copy.treatToken)
  feedTray.append(feedMealBtn, feedDrinkBtn, feedTokenBtn)
  dock.appendChild(feedTray)

  const callBar = document.createElement('div')
  callBar.className = 'avenlo-web-pet-call'
  callBar.dataset.open = 'false'
  callBar.dataset.petCallPanel = ''
  callBar.setAttribute('role', 'group')
  callBar.setAttribute('aria-label', copy.webCallPanelLabel)
  const callStatusLabel = document.createElement('span')
  callStatusLabel.className = 'avenlo-web-pet-call-state'
  callStatusLabel.dataset.petCallState = ''
  const muteBtn = document.createElement('button')
  muteBtn.type = 'button'
  muteBtn.className = 'avenlo-web-pet-btn'
  muteBtn.dataset.petMute = ''
  muteBtn.setAttribute('aria-pressed', 'false')
  muteBtn.textContent = copy.webCallMute
  const hangupBtn = document.createElement('button')
  hangupBtn.type = 'button'
  hangupBtn.className = 'avenlo-web-pet-btn avenlo-web-pet-btn-danger'
  hangupBtn.dataset.petHangup = ''
  hangupBtn.textContent = copy.webCallHangup
  callBar.append(callStatusLabel, muteBtn, hangupBtn)

  const chatBar = document.createElement('form')
  chatBar.className = 'avenlo-web-pet-chat'
  chatBar.dataset.open = 'false'
  const chatInput = document.createElement('input')
  chatInput.className = 'avenlo-web-pet-input'
  chatInput.type = 'text'
  chatInput.placeholder = copy.webInputPlaceholder
  chatInput.setAttribute('aria-label', copy.webInputPlaceholder)
  const sendBtn = document.createElement('button')
  sendBtn.className = 'avenlo-web-pet-btn'
  sendBtn.type = 'submit'
  sendBtn.textContent = copy.webSend
  chatBar.append(chatInput, sendBtn)

  const sleepButton = document.createElement('button')
  sleepButton.type = 'button'
  sleepButton.className = 'avenlo-web-pet-btn'
  sleepButton.dataset.petSleep = ''
  sleepButton.hidden = true
  const todoButton = document.createElement('button')
  todoButton.type = 'button'
  todoButton.className = 'avenlo-web-pet-btn'
  todoButton.dataset.petTodo = ''
  todoButton.textContent = copy.webTodoTitle
  const feedButton = document.createElement('button')
  feedButton.type = 'button'
  feedButton.className = 'avenlo-web-pet-btn'
  feedButton.dataset.petFeed = ''
  feedButton.textContent = copy.webFeed
  feedButton.setAttribute('aria-expanded', 'false')
  feedButton.hidden = true
  dock.append(todoButton, sleepButton, feedButton)

  const clearFeedTrayTimer = (): void => {
    if (feedTrayHideTimer !== undefined) {
      clearTimeout(feedTrayHideTimer)
      feedTrayHideTimer = undefined
    }
  }

  const setFeedTrayOpen = (open: boolean): void => {
    feedTray.hidden = !open
    if (open) {
      feedButton.dataset.active = 'true'
      feedButton.setAttribute('aria-expanded', 'true')
    } else {
      delete feedButton.dataset.active
      feedButton.setAttribute('aria-expanded', 'false')
    }
  }

  const closeFeedTray = (): void => {
    clearFeedTrayTimer()
    feedTrayHovered = false
    feedTrayOpenedByHoverAt = 0
    setFeedTrayOpen(false)
  }

  const scheduleCloseFeedTray = (delayMs = 260): void => {
    clearFeedTrayTimer()
    feedTrayHideTimer = setTimeout(() => {
      feedTrayHideTimer = undefined
      if (!feedTrayHovered) setFeedTrayOpen(false)
    }, delayMs)
  }

  const clearDockHideTimer = (): void => {
    if (dockHideTimer !== undefined) {
      clearTimeout(dockHideTimer)
      dockHideTimer = undefined
    }
  }

  const openDock = (): void => {
    clearDockHideTimer()
    host.onDockOpen?.()
    host.root.dataset.dockOpen = 'true'
  }

  const actionButtonRef: { current: HTMLButtonElement | undefined } = { current: undefined }
  const actionPickerCtrl = createPetActionPicker({
    copy,
    root: host.root,
    getActions: () => host.slotState.active?.catalog.actions ?? [],
    isSleeping: () => host.slotState.sleeping,
    isVisible: () => host.slotState.visible,
    onPlayNamed: actionName => host.playNamedAction(actionName),
    onPlayRandom: () => host.playRandomAction(),
    onOpenChange: (open) => {
      const actionBtn = actionButtonRef.current
      if (actionBtn !== undefined) {
        actionBtn.setAttribute('aria-expanded', String(open))
        if (open) actionBtn.dataset.active = 'true'
        else delete actionBtn.dataset.active
      }
      if (open) openDock()
      else scheduleCloseDock(350)
    },
  })

  const scheduleCloseDock = (delayMs = 450): void => {
    clearDockHideTimer()
    dockHideTimer = setTimeout(() => {
      dockHideTimer = undefined
      if (
        chatBar.dataset.open !== 'true'
        && !feedTrayHovered
        && feedTray.hidden
        && !actionPickerCtrl.isOpen()
        && menu.hidden
        && (document.activeElement === null || !host.root.contains(document.activeElement))
      ) {
        closeFeedTray()
        host.root.dataset.dockOpen = 'false'
      }
    }, delayMs)
  }

  const syncContextMenuItems = (): void => {
    const sleeping = host.slotState.sleeping
    menuChatBtn.disabled = sleeping
    menuFeedBtn.hidden = feedButton.hidden
    menuFeedBtn.disabled = sleeping
    const hasActions = (host.slotState.active?.catalog.actions.length ?? 0) > 0
    menuActionsBtn.hidden = !hasActions
    menuActionsBtn.disabled = sleeping
    menuSleepBtn.hidden = sleepButton.hidden
    menuSleepBtn.textContent = sleeping ? copy.webWake : copy.webSleep
    menuResetPosBtn.disabled = !host.slotState.userDragged
    menuSoundBtn.textContent = host.slotState.clickSound ? copy.webMenuClickSoundOff : copy.webMenuClickSoundOn
  }

  const onWindowMenuDismiss = (event: Event): void => {
    if (menu.hidden) return
    if (event.type === 'keydown') {
      if ((event as KeyboardEvent).key !== 'Escape') return
      event.preventDefault()
      event.stopPropagation()
      closeContextMenu()
      return
    }
    if (event.target instanceof Node && menu.contains(event.target)) return
    closeContextMenu()
  }

  const unbindContextMenuDismiss = (): void => {
    if (!contextMenuDismissBound) return
    contextMenuDismissBound = false
    window.removeEventListener('pointerdown', onWindowMenuDismiss, true)
    window.removeEventListener('keydown', onWindowMenuDismiss, true)
    window.removeEventListener('blur', onWindowMenuDismiss)
  }

  const closeContextMenu = (): void => {
    menu.hidden = true
    unbindContextMenuDismiss()
  }

  const openContextMenu = (clientX: number, clientY: number): void => {
    if (!host.slotState.visible) return
    closeFeedTray()
    syncContextMenuItems()
    menu.hidden = false
    const vw = typeof window !== 'undefined' ? window.innerWidth : 1280
    const vh = typeof window !== 'undefined' ? window.innerHeight : 800
    const menuW = menu.offsetWidth > 0 ? menu.offsetWidth : 164
    const menuH = menu.offsetHeight > 0 ? menu.offsetHeight : 210
    const x = Math.max(8, Math.min(vw - menuW - 8, Math.round(clientX)))
    const y = Math.max(8, Math.min(vh - menuH - 8, Math.round(clientY)))
    menu.style.left = `${String(x)}px`
    menu.style.top = `${String(y)}px`
    if (!contextMenuDismissBound) {
      contextMenuDismissBound = true
      window.addEventListener('pointerdown', onWindowMenuDismiss, true)
      window.addEventListener('keydown', onWindowMenuDismiss, true)
      window.addEventListener('blur', onWindowMenuDismiss)
    }
  }

  menu.addEventListener('pointerdown', (event) => { event.stopPropagation() })
  menu.addEventListener('click', (event) => { event.stopPropagation() })
  menuChatBtn.addEventListener('click', () => {
    closeContextMenu()
    if (!host.slotState.sleeping) {
      chatBar.dataset.open = 'true'
      openDock()
      if (chatInput.isConnected) chatInput.focus()
    }
  })
  menuFeedBtn.addEventListener('click', () => {
    closeContextMenu()
    actionPickerCtrl.close()
    if (!host.slotState.visible || host.slotState.sleeping) return
    const actions = host.slotState.active?.catalog.actions
    if (actions !== undefined && hasMultiTreatCatalog(actions)) {
      openDock()
      setFeedTrayOpen(true)
      feedTrayOpenedByHoverAt = 0
      return
    }
    host.feedTreat('meal')
  })
  menuActionsBtn.addEventListener('click', () => {
    closeContextMenu()
    closeFeedTray()
    if (!host.slotState.visible || host.slotState.sleeping) return
    actionPickerCtrl.open()
  })
  menuSleepBtn.addEventListener('click', () => {
    closeContextMenu()
    host.toggleSleep()
  })
  menuResetPosBtn.addEventListener('click', () => {
    closeContextMenu()
    host.resetPosition?.()
  })
  menuSoundBtn.addEventListener('click', () => {
    closeContextMenu()
    host.toggleClickSound?.()
  })
  menuHideBtn.addEventListener('click', () => {
    closeContextMenu()
    host.emitWithOwner({
      type: 'hide-request',
      generation: host.slotState.generation,
    })
  })

  const clearChatInputs = (): void => {
    for (const item of chatInputs.values()) {
      if (item.timer !== undefined) clearTimeout(item.timer)
    }
    chatInputs.clear()
    pendingInput = undefined
  }

  const setMuteButtonState = (muted: boolean): void => {
    callMuted = muted
    muteBtn.setAttribute('aria-pressed', String(muted))
    muteBtn.dataset.active = String(muted)
    muteBtn.classList.toggle('avenlo-web-pet-btn-active', muted)
    muteBtn.textContent = muted ? copy.webCallUnmute : copy.webCallMute
  }

  const resetCallBar = (): void => {
    callBar.dataset.open = 'false'
    callStatusLabel.textContent = ''
    setMuteButtonState(false)
  }

  const sleepDisabledButtons: HTMLButtonElement[] = [feedButton, todoButton]

  const updateSleepButton = (): void => {
    const actions = host.slotState.active?.catalog.actions
    const sleeping = host.slotState.sleeping
    sleepButton.textContent = sleeping ? copy.webWake : copy.webSleep
    sleepButton.hidden = actions?.some(action => action.pool === 'sleep' && (action.sleepPhase === 'loop' || action.sleepPhase === 'start')) !== true
    const hasAnyFood = actions?.some(action => action.pool === 'baifan' || /吃西瓜|吃冰淇淋融化|吃Token/iu.test(action.name)) === true
    feedButton.hidden = !hasAnyFood
    if (actions !== undefined && !sleeping && hasMultiTreatCatalog(actions)) {
      feedMealBtn.hidden = selectFeedingActionsForTreat(actions, 'meal').length === 0
      feedDrinkBtn.hidden = selectFeedingActionsForTreat(actions, 'drink').length === 0
      feedTokenBtn.hidden = selectFeedingActionsForTreat(actions, 'token').length === 0
    } else {
      closeFeedTray()
    }
    if (sleeping) actionPickerCtrl.close()
    else actionPickerCtrl.refresh()
    for (const btn of sleepDisabledButtons) {
      btn.disabled = sleeping
      btn.title = sleeping ? copy.webSleepingDisabledHint : ''
    }
  }

  const runWithButtonCooldown = (btn: HTMLButtonElement, cooldownMs: number, action: () => void): void => {
    if (btn.disabled || btn.dataset.cooldown === 'true') return
    if (cooldownMs > 0) {
      btn.dataset.cooldown = 'true'
      btn.disabled = true
      btn.setAttribute('aria-busy', 'true')
      const timer = setTimeout(() => {
        cooldownTimers.delete(timer)
        delete btn.dataset.cooldown
        btn.removeAttribute('aria-busy')
        if (!sleepDisabledButtons.includes(btn) || !host.slotState.sleeping) {
          btn.disabled = false
        }
      }, cooldownMs)
      cooldownTimers.add(timer)
    }
    action()
  }

  const addDockButton = (
    label: string,
    onClick: () => void,
    disableWhenSleeping = true,
    cooldownMs = 0,
    extraClass?: string,
  ): HTMLButtonElement => {
    const btn = document.createElement('button')
    btn.type = 'button'
    btn.className = extraClass ? `avenlo-web-pet-btn ${extraClass}` : 'avenlo-web-pet-btn'
    btn.textContent = label
    if (disableWhenSleeping) sleepDisabledButtons.push(btn)
    btn.addEventListener('click', (event) => {
      event.stopPropagation()
      if (disableWhenSleeping && host.slotState.sleeping) return
      runWithButtonCooldown(btn, cooldownMs, onClick)
    })
    dock.appendChild(btn)
    return btn
  }

  const toggleChatBar = (): void => {
    if (host.slotState.sleeping) return
    const open = chatBar.dataset.open === 'true'
    chatBar.dataset.open = open ? 'false' : 'true'
    if (!open) {
      openDock()
      chatInput.focus()
    }
  }

  addDockButton(copy.webQuickChat, toggleChatBar)
  addDockButton(copy.webQuickWhisper, () => {
    host.showBubble(copy.webWhisperThinking, 6000, 'whisper')
    host.emitWithOwner({
      type: 'whisper-request',
      generation: host.slotState.generation,
      requestId: randomUUID(),
    })
  }, true, 500)
  addDockButton(copy.webQuickCall, () => {
    closeFeedTray()
    host.onStartCall()
    host.emitWithOwner({
      type: 'call-request',
      generation: host.slotState.generation,
      requestId: randomUUID(),
    })
  }, true, 500)
  const actionButton = addDockButton(copy.webQuickAction, () => {
    closeFeedTray()
    if ((host.slotState.active?.catalog.actions.length ?? 0) === 0) {
      host.playRandomAction()
      return
    }
    actionPickerCtrl.toggle()
  })
  actionButtonRef.current = actionButton
  actionButton.dataset.petActions = ''
  actionButton.setAttribute('aria-haspopup', 'dialog')
  actionButton.setAttribute('aria-expanded', 'false')
  addDockButton(copy.webQuickHide, () => {
    closeFeedTray()
    actionPickerCtrl.close()
    host.emitWithOwner({
      type: 'hide-request',
      generation: host.slotState.generation,
    })
  }, false, 0, 'avenlo-web-pet-btn-muted')

  muteBtn.addEventListener('click', (event) => {
    event.stopPropagation()
    host.emitWithOwner({
      type: 'call-control',
      generation: host.slotState.generation,
      action: 'mute',
    })
  })

  hangupBtn.addEventListener('click', (event) => {
    event.stopPropagation()
    host.emitWithOwner({
      type: 'call-control',
      generation: host.slotState.generation,
      action: 'hangup',
    })
  })

  chatInput.addEventListener('compositionstart', () => {
    composing = true
  })
  chatInput.addEventListener('compositionend', () => {
    composing = false
  })
  chatInput.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && (composing || isImeComposing(event))) {
      event.preventDefault()
    }
  })

  chatInput.addEventListener('input', () => {
    if (pendingInput !== undefined && chatInput.value !== pendingInput.text) {
      pendingInput = undefined
    }
  })

  chatBar.addEventListener('keydown', (event) => {
    if (composing || isImeComposing(event) || event.key === 'Process') return
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      chatBar.dataset.open = 'false'
      chatInput.blur()
      scheduleCloseDock(250)
    }
  })

  chatBar.addEventListener('submit', (event) => {
    event.preventDefault()
    if (composing) return
    const text = chatInput.value.trim()
    if (!text) return
    const reqId = pendingInput?.text === text ? pendingInput.requestId : randomUUID()
    const attemptId = randomUUID()
    const previous = chatInputs.get(reqId)
    if (previous?.timer !== undefined) clearTimeout(previous.timer)
    const entry: ChatInputEntry = {
      text,
      failed: false,
      unconfirmed: false,
      attemptId,
      attempts: new Set([...(previous?.attempts ?? []), attemptId]),
      timer: setTimeout(() => {
        if (chatInputs.get(reqId) !== entry || entry.failed) return
        entry.timer = undefined
        entry.failed = true
        entry.unconfirmed = true
        if ((pendingInput?.requestId === reqId || pendingInput === undefined) && chatInput.value === '') {
          pendingInput = { text: entry.text, requestId: reqId }
          chatBar.dataset.open = 'true'
          chatInput.value = entry.text
          openDock()
        }
        host.showBubble(copy.webChatTimeout, 6000, 'chat')
      }, CHAT_TIMEOUT_MS),
    }
    if (!chatInputs.has(reqId)) {
      while (chatInputs.size >= MAX_CHAT_INPUTS) {
        let evictKey: string | undefined
        for (const [key, item] of chatInputs) {
          if (item.failed) { evictKey = key; break }
          evictKey ??= key
        }
        if (evictKey === undefined) break
        const evicted = chatInputs.get(evictKey)
        if (evicted?.timer !== undefined) clearTimeout(evicted.timer)
        chatInputs.delete(evictKey)
      }
    }
    pendingInput = { text, requestId: reqId }
    chatInputs.set(reqId, entry)
    chatInput.value = ''
    chatBar.dataset.open = 'false'
    host.emitWithOwner({
      type: 'input-request',
      generation: host.slotState.generation,
      text,
      requestId: reqId,
      attemptId,
    })
  })

  sleepButton.addEventListener('click', (event) => {
    event.stopPropagation()
    closeFeedTray()
    host.toggleSleep()
  })
  feedButton.addEventListener('pointerenter', () => {
    const actions = host.slotState.active?.catalog.actions
    if (!host.slotState.visible || host.slotState.sleeping || actions === undefined || !hasMultiTreatCatalog(actions)) return
    clearFeedTrayTimer()
    openDock()
    if (feedTray.hidden) {
      setFeedTrayOpen(true)
      feedTrayOpenedByHoverAt = Date.now()
    }
  })
  feedButton.addEventListener('pointerleave', () => {
    if (!feedTray.hidden) scheduleCloseFeedTray()
  })
  feedTray.addEventListener('pointerenter', () => {
    clearFeedTrayTimer()
    feedTrayHovered = true
    openDock()
  })
  feedTray.addEventListener('pointerleave', () => {
    feedTrayHovered = false
    scheduleCloseFeedTray()
    scheduleCloseDock(450)
  })
  feedTray.addEventListener('click', (event) => {
    event.stopPropagation()
    if (!host.slotState.visible || host.slotState.sleeping) return
    const target = event.target instanceof HTMLElement ? event.target.closest<HTMLButtonElement>('[data-pet-feed-treat]') : null
    const treat = target?.dataset.petFeedTreat
    if (treat !== 'meal' && treat !== 'drink' && treat !== 'token') return
    closeFeedTray()
    host.feedTreat(treat)
  })
  feedButton.addEventListener('click', (event) => {
    event.stopPropagation()
    const actions = host.slotState.active?.catalog.actions
    if (!host.slotState.visible || host.slotState.sleeping || actions === undefined) return
    if (hasMultiTreatCatalog(actions)) {
      clearFeedTrayTimer()
      openDock()
      if (feedTray.hidden) {
        setFeedTrayOpen(true)
        feedTrayOpenedByHoverAt = 0
      } else if (Date.now() - feedTrayOpenedByHoverAt > 450) {
        closeFeedTray()
      }
      return
    }
    host.feedTreat('meal')
  })
  todoButton.addEventListener('click', (event) => {
    event.stopPropagation()
    closeFeedTray()
    if (!host.slotState.visible || host.slotState.sleeping) return
    runWithButtonCooldown(todoButton, 500, () => {
      host.emitWithOwner({
        type: 'todo-request',
        generation: host.slotState.generation,
        requestId: randomUUID(),
        request: { action: 'list' },
      })
    })
  })

  const restoreChatDraft = (text: string): void => {
    chatInput.value = text
    chatBar.dataset.open = 'true'
    openDock()
    if (chatInput.isConnected) chatInput.focus()
  }

  return {
    dock,
    feedTray,
    callBar,
    chatBar,
    menu,
    actionPicker: actionPickerCtrl.element,
    isCallOpen: () => callBar.dataset.open === 'true',
    isCallMuted: () => callMuted,
    openDock,
    scheduleCloseDock,
    closeContextMenu,
    openChatBar(draft) {
      closeContextMenu()
      closeFeedTray()
      actionPickerCtrl.close()
      chatBar.dataset.open = 'true'
      if (draft !== undefined && draft.trim().length > 0 && chatInput.value.trim() === '') {
        chatInput.value = draft
      }
      openDock()
      if (chatInput.isConnected) chatInput.focus()
    },
    bindSurfaceEvents(surfaces, contextTarget) {
      contextTarget.addEventListener('contextmenu', (event) => {
        event.preventDefault()
        event.stopPropagation()
        actionPickerCtrl.close()
        openContextMenu(event.clientX, event.clientY)
      })
      for (const surface of [...surfaces, dock, feedTray, actionPickerCtrl.element, callBar, chatBar]) {
        surface.addEventListener('pointerenter', () => { openDock() })
        surface.addEventListener('mouseenter', () => { openDock() })
        surface.addEventListener('pointerleave', () => { scheduleCloseDock(450) })
        surface.addEventListener('mouseleave', () => { scheduleCloseDock(450) })
        surface.addEventListener('focusin', () => { openDock() })
        surface.addEventListener('focusout', () => { scheduleCloseDock(250) })
      }
    },
    setMuteButtonState,
    resetCallBar,
    updateSleepButton,
    clearChatInputs,
    hide() {
      closeContextMenu()
      clearDockHideTimer()
      closeFeedTray()
      actionPickerCtrl.close()
      for (const timer of cooldownTimers) clearTimeout(timer)
      cooldownTimers.clear()
      for (const btn of dock.querySelectorAll<HTMLButtonElement>('[data-cooldown="true"]')) {
        delete btn.dataset.cooldown
        btn.removeAttribute('aria-busy')
      }
      composing = false
      chatBar.dataset.open = 'false'
      resetCallBar()
      updateSleepButton()
      host.root.dataset.dockOpen = 'false'
    },
    applyCallNotice(activeCall, text, muted) {
      if (muted !== undefined) setMuteButtonState(muted)
      if (activeCall) {
        callStatusLabel.textContent = formatFriendlyNotice(text, copy) || text
        callBar.dataset.open = 'true'
      } else {
        resetCallBar()
      }
    },
    handleChatNotice(request) {
      const requestId = request.requestId
      if (requestId !== undefined) {
        const item = chatInputs.get(requestId)
        if (item === undefined) return
        if (
          request.attemptId !== undefined
          && (!item.attempts.has(request.attemptId) || (request.chat !== 'sent' && request.attemptId !== item.attemptId))
        ) {
          return
        }
        const isCurrent = pendingInput?.requestId === requestId
        if (request.chat === 'sent') {
          if (item.timer !== undefined) clearTimeout(item.timer)
          chatInputs.delete(requestId)
          if (isCurrent) pendingInput = undefined
        } else if (request.chat === 'failed' || request.chat === 'unconfirmed') {
          if (item.timer !== undefined) clearTimeout(item.timer)
          item.timer = undefined
          item.failed = true
          item.unconfirmed = request.chat === 'unconfirmed'
          if ((isCurrent || pendingInput === undefined) && chatInput.value === '') {
            pendingInput = { text: item.text, requestId }
            restoreChatDraft(item.text)
          }
        }
        if (request.text && (isCurrent || request.chat === 'failed' || request.chat === 'unconfirmed')) {
          host.showBubble(request.text, request.chat === 'sending' ? 8000 : 6000, 'chat')
        }
        return
      }
      if ((request.chat === 'failed' || request.chat === 'unconfirmed') && pendingInput !== undefined && chatInput.value === '') {
        restoreChatDraft(pendingInput.text)
      }
      if (request.text) {
        host.showBubble(request.text, request.chat === 'sending' ? 8000 : 6000, 'chat')
      }
    },
  }
}
