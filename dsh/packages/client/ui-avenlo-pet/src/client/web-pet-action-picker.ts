/** Categorized, searchable floating action picker popover for the Web pet carrier. */
import type { PetActionMeta } from '@deepseek-ai/dsh-avenlo-pet/types'
import type { PetCopy } from './web-pet-carrier-bubble.ts'

const SVG_NS = 'http://www.w3.org/2000/svg'

/** One navigable action category tab inside the Web pet action picker. */
export interface PetActionGroup {
  readonly id: string
  readonly label: string
  readonly actions: readonly PetActionMeta[]
}

/** Callbacks and state hooks required by {@link createPetActionPicker}. */
export interface WebPetActionPickerHost {
  readonly copy: PetCopy
  readonly root: HTMLDivElement
  getActions(): readonly PetActionMeta[]
  isSleeping(): boolean
  isVisible(): boolean
  onPlayNamed(actionName: string): boolean
  onPlayRandom(): string | undefined
  onOpenChange?(open: boolean): void
}

/** Floating action picker controller exposed to the Web pet panel. */
export interface WebPetActionPickerController {
  readonly element: HTMLDivElement
  isOpen(): boolean
  open(): void
  close(): void
  toggle(): void
  refresh(): void
  setActiveAction(actionName: string | undefined): void
}

/**
 * Group a pet appearance's actions into user-friendly tabs matching desktop categories.
 * Every playable action in the catalog appears under `all` plus its dedicated category tab.
 * @param actions Full action catalog for the active appearance.
 * @param copy Localized pet copy table.
 * @returns Ordered list of non-empty category groups, starting with `all`.
 */
export function buildActionGroups(
  actions: readonly PetActionMeta[],
  copy: PetCopy,
): readonly PetActionGroup[] {
  const deduped: PetActionMeta[] = []
  const seen = new Set<string>()
  for (const action of actions) {
    if (seen.has(action.name)) continue
    seen.add(action.name)
    deduped.push(action)
  }
  if (deduped.length === 0) return []

  const groups: PetActionGroup[] = []
  const categoryOrder: string[] = []
  const byCategory = new Map<string, PetActionMeta[]>()
  const baifan: PetActionMeta[] = []
  const events: PetActionMeta[] = []
  const basic: PetActionMeta[] = []

  for (const action of deduped) {
    if (action.pool === 'category' && action.category !== undefined && action.category.trim() !== '') {
      const key = action.category.trim()
      let bucket = byCategory.get(key)
      if (bucket === undefined) {
        bucket = []
        byCategory.set(key, bucket)
        categoryOrder.push(key)
      }
      bucket.push(action)
    } else if (action.pool === 'baifan') {
      baifan.push(action)
    } else if (action.pool === 'event') {
      events.push(action)
    } else {
      basic.push(action)
    }
  }

  // Build display order for "All" tab: featured categories first, then mealtime, reactions, basic.
  const orderedAll: PetActionMeta[] = []
  for (const key of categoryOrder) orderedAll.push(...(byCategory.get(key) ?? []))
  orderedAll.push(...baifan, ...events, ...basic)

  groups.push({ id: 'all', label: copy.webActionPickerAll, actions: orderedAll })
  for (const key of categoryOrder) {
    const items = byCategory.get(key)
    if (items !== undefined && items.length > 0) {
      groups.push({ id: `cat:${key}`, label: key, actions: items })
    }
  }
  if (baifan.length > 0) {
    groups.push({ id: 'baifan', label: copy.webActionPickerBaifan, actions: baifan })
  }
  if (events.length > 0) {
    groups.push({ id: 'event', label: copy.webActionPickerEvents, actions: events })
  }
  if (basic.length > 0) {
    groups.push({ id: 'basic', label: copy.webActionPickerBasic, actions: basic })
  }
  return groups
}

/**
 * Create the frosted-glass categorized action picker popover for one Web pet slot.
 * Positions itself beside the pet so users can watch every animation play unobstructed.
 * @param host Carrier callbacks and active catalog accessors.
 * @returns Popover DOM element and lifecycle controller.
 */
export function createPetActionPicker(host: WebPetActionPickerHost): WebPetActionPickerController {
  const { copy } = host
  let openState = false
  let selectedGroupId = 'all'
  let searchQuery = ''
  let activeActionName: string | undefined
  let dismissBound = false

  const picker = document.createElement('div')
  picker.className = 'avenlo-web-pet-action-picker'
  picker.dataset.petActionPicker = ''
  picker.setAttribute('role', 'dialog')
  picker.setAttribute('aria-label', copy.webActionPickerTitle)
  picker.hidden = true

  // Header row: title + count + Random button + Close button
  const header = document.createElement('div')
  header.className = 'avenlo-web-pet-ap-header'

  const titleWrap = document.createElement('div')
  titleWrap.className = 'avenlo-web-pet-ap-title-wrap'
  const titleEl = document.createElement('span')
  titleEl.className = 'avenlo-web-pet-ap-title'
  titleEl.textContent = copy.webActionPickerTitle
  const countEl = document.createElement('span')
  countEl.className = 'avenlo-web-pet-ap-count'
  countEl.dataset.petActionCount = ''
  titleWrap.append(titleEl, countEl)

  const headerActions = document.createElement('div')
  headerActions.className = 'avenlo-web-pet-ap-header-actions'

  const randomBtn = document.createElement('button')
  randomBtn.type = 'button'
  randomBtn.className = 'avenlo-web-pet-ap-random'
  randomBtn.dataset.petActionRandom = ''
  randomBtn.textContent = copy.webActionPickerRandom

  const closeBtn = document.createElement('button')
  closeBtn.type = 'button'
  closeBtn.className = 'avenlo-web-pet-ap-close'
  closeBtn.dataset.petActionClose = ''
  closeBtn.setAttribute('aria-label', copy.webActionPickerClose)
  const closeSvg = document.createElementNS(SVG_NS, 'svg')
  closeSvg.setAttribute('aria-hidden', 'true')
  closeSvg.setAttribute('width', '10')
  closeSvg.setAttribute('height', '10')
  closeSvg.setAttribute('viewBox', '0 0 10 10')
  closeSvg.setAttribute('fill', 'none')
  const closePath = document.createElementNS(SVG_NS, 'path')
  closePath.setAttribute('d', 'M2.2 2.2L7.8 7.8M7.8 2.2L2.2 7.8')
  closePath.setAttribute('stroke', 'currentColor')
  closePath.setAttribute('stroke-width', '1.4')
  closePath.setAttribute('stroke-linecap', 'round')
  closeSvg.appendChild(closePath)
  closeBtn.appendChild(closeSvg)

  headerActions.append(randomBtn, closeBtn)
  header.append(titleWrap, headerActions)

  // Search box
  const searchWrap = document.createElement('div')
  searchWrap.className = 'avenlo-web-pet-ap-search-wrap'
  const searchInput = document.createElement('input')
  searchInput.type = 'search'
  searchInput.className = 'avenlo-web-pet-ap-search'
  searchInput.dataset.petActionSearch = ''
  searchInput.placeholder = copy.webActionPickerSearch
  searchInput.setAttribute('aria-label', copy.webActionPickerSearch)
  searchWrap.appendChild(searchInput)

  // Category tabs bar
  const tabsEl = document.createElement('div')
  tabsEl.className = 'avenlo-web-pet-ap-tabs'
  tabsEl.dataset.petActionTabs = ''
  tabsEl.setAttribute('role', 'tablist')
  tabsEl.setAttribute('aria-label', copy.webActionPickerTitle)

  // Scrollable action grid
  const gridWrap = document.createElement('div')
  gridWrap.className = 'avenlo-web-pet-ap-body'
  const gridEl = document.createElement('div')
  gridEl.className = 'avenlo-web-pet-ap-grid'
  gridEl.dataset.petActionGrid = ''
  gridWrap.appendChild(gridEl)

  picker.append(header, searchWrap, tabsEl, gridWrap)

  const positionPicker = (): void => {
    const vw = typeof window !== 'undefined' && window.innerWidth > 0 ? window.innerWidth : 1280
    const vh = typeof window !== 'undefined' && window.innerHeight > 0 ? window.innerHeight : 800
    const petRect = host.root.getBoundingClientRect()

    // Respect visible left navigation rail (including collapsed 56px icon rail on mobile)
    let safeLeft = 12
    if (typeof document !== 'undefined') {
      const appFrame = document.querySelector<HTMLElement>(
        '[data-sidebar-collapsed], [data-sidebar-overlay], [data-rightbar-collapsed], [data-rightbar-fullscreen]',
      )
      const railCandidates: HTMLElement[] = [
        ...document.querySelectorAll<HTMLElement>('[data-sidebar-col], aside, nav[aria-label], [role="navigation"]'),
      ]
      if (appFrame?.firstElementChild instanceof HTMLElement) {
        railCandidates.unshift(appFrame.firstElementChild)
      }
      for (const navEl of railCandidates) {
        if (navEl.closest('.avenlo-web-pet-root') !== null) continue
        const nRect = navEl.getBoundingClientRect()
        if (
          nRect.width >= 36
          && nRect.width <= Math.floor(vw * 0.45)
          && nRect.height >= Math.min(180, vh * 0.3)
          && nRect.left <= 24
          && nRect.right + 10 > safeLeft
        ) {
          safeLeft = Math.round(nRect.right + 10)
        }
      }
    }

    const composerEl = typeof document !== 'undefined'
      ? document.querySelector<HTMLElement>('[data-composer-card]')
      : null
    const cRect = composerEl !== null ? composerEl.getBoundingClientRect() : null
    const hasComposer = cRect !== null && cRect.width > 0 && cRect.height > 0

    // Mobile / narrow viewport: stay strictly inside main pane (clear of 56px icon rail & bottom edge)
    if (vw <= 640 || petRect.width <= 0) {
      const bottomSafe = 20
      const availW = Math.max(210, vw - safeLeft - 12)
      const pickerW = Math.min(320, availW)
      picker.style.width = `${String(pickerW)}px`
      const maxBelow = hasComposer ? Math.floor(vh - cRect.bottom - 12 - bottomSafe) : 0
      const maxAbove = hasComposer ? Math.floor(cRect.top - 24) : Math.floor(vh - 120)
      let targetMaxH = Math.min(320, vh - 120)
      let y: number
      if (hasComposer && maxBelow >= 210) {
        targetMaxH = Math.min(320, maxBelow)
        y = Math.round(cRect.bottom + 10)
      } else if (hasComposer && maxAbove >= 210) {
        targetMaxH = Math.min(320, maxAbove)
        y = Math.max(12, Math.round(cRect.top - targetMaxH - 10))
      } else {
        const desiredY = petRect.top > 0 ? Math.round(petRect.top - targetMaxH - 12) : vh - targetMaxH - 96
        y = Math.max(12, Math.min(vh - targetMaxH - bottomSafe, desiredY))
      }
      picker.style.maxHeight = `${String(targetMaxH)}px`
      const clampedH = picker.offsetHeight > 0 ? Math.min(picker.offsetHeight, targetMaxH) : targetMaxH
      y = Math.max(12, Math.min(vh - clampedH - bottomSafe, y))
      const x = Math.max(safeLeft, Math.round(safeLeft + (availW - pickerW) / 2))
      picker.style.left = `${String(x)}px`
      picker.style.top = `${String(y)}px`
      return
    }

    // Desktop: position beside the pet without obstructing either the pet or the main composer
    const pickerW = Math.min(352, Math.max(280, vw - safeLeft - 24))
    picker.style.width = `${String(pickerW)}px`
    const petCenterX = petRect.left + petRect.width / 2
    const preferLeft = petCenterX >= vw / 2
    const leftCandidate = Math.round(petRect.left - pickerW - 14)
    const rightCandidate = Math.round(petRect.right + 14)
    let x: number
    if (preferLeft && leftCandidate >= safeLeft) {
      x = leftCandidate
    } else if (!preferLeft && rightCandidate + pickerW <= vw - 12) {
      x = rightCandidate
    } else if (leftCandidate >= safeLeft) {
      x = leftCandidate
    } else if (rightCandidate + pickerW <= vw - 12) {
      x = rightCandidate
    } else {
      x = Math.max(safeLeft, Math.min(vw - pickerW - 12, Math.round(petCenterX - pickerW / 2)))
    }

    let maxH = Math.min(368, vh - 108)
    let y = Math.max(12, Math.min(vh - maxH - 12, Math.round(petRect.bottom - maxH)))
    const horizontalOverlapComposer = hasComposer && x < cRect.right + 6 && x + pickerW > cRect.left - 6
    if (horizontalOverlapComposer && hasComposer) {
      const belowSpace = Math.floor(vh - cRect.bottom - 20)
      const aboveSpace = Math.floor(cRect.top - 24)
      if (belowSpace >= 250) {
        maxH = Math.min(340, belowSpace)
        y = Math.round(cRect.bottom + 10)
      } else if (aboveSpace >= 260) {
        maxH = Math.min(352, aboveSpace)
        y = Math.max(12, Math.round(cRect.top - maxH - 10))
      }
    }
    picker.style.maxHeight = `${String(maxH)}px`
    const actualH = picker.offsetHeight > 0 ? Math.min(picker.offsetHeight, maxH) : maxH
    y = Math.max(12, Math.min(vh - actualH - 12, y))
    picker.style.left = `${String(x)}px`
    picker.style.top = `${String(y)}px`
  }

  const render = (): void => {
    const groups = buildActionGroups(host.getActions(), copy)
    if (groups.length === 0) {
      countEl.textContent = copy.webActionPickerCount.replace('{count}', '0')
      tabsEl.replaceChildren()
      const empty = document.createElement('p')
      empty.className = 'avenlo-web-pet-ap-empty'
      empty.textContent = copy.webActionPickerEmpty
      gridEl.replaceChildren(empty)
      return
    }

    if (!groups.some(group => group.id === selectedGroupId)) {
      selectedGroupId = 'all'
    }

    const query = searchQuery.trim().toLowerCase()
    const activeGroup = groups.find(group => group.id === selectedGroupId) ?? groups[0]!
    const sourceActions = query.length > 0 ? groups[0]!.actions : activeGroup.actions
    const visibleActions = query.length > 0
      ? sourceActions.filter(action =>
        action.name.toLowerCase().includes(query)
        || (action.category?.toLowerCase().includes(query) ?? false),
      )
      : sourceActions

    countEl.textContent = copy.webActionPickerCount.replace('{count}', String(visibleActions.length))

    // Render category tabs
    const tabNodes: HTMLButtonElement[] = []
    for (const group of groups) {
      const tab = document.createElement('button')
      tab.type = 'button'
      tab.className = 'avenlo-web-pet-ap-tab'
      tab.setAttribute('role', 'tab')
      const isSelected = query.length === 0 && group.id === activeGroup.id
      tab.setAttribute('aria-selected', String(isSelected))
      tab.dataset.petActionCategory = group.id
      if (isSelected) tab.dataset.active = 'true'
      tab.textContent = group.label
      tab.addEventListener('click', (event) => {
        event.stopPropagation()
        selectedGroupId = group.id
        if (searchQuery !== '') {
          searchQuery = ''
          searchInput.value = ''
        }
        render()
      })
      tabNodes.push(tab)
    }
    tabsEl.replaceChildren(...tabNodes)

    // Render action chips
    if (visibleActions.length === 0) {
      const empty = document.createElement('p')
      empty.className = 'avenlo-web-pet-ap-empty'
      empty.textContent = copy.webActionPickerEmpty
      gridEl.replaceChildren(empty)
      return
    }

    const itemNodes: HTMLButtonElement[] = []
    for (const action of visibleActions) {
      const btn = document.createElement('button')
      btn.type = 'button'
      btn.className = 'avenlo-web-pet-ap-item'
      btn.dataset.petActionName = action.name
      btn.title = action.name
      if (action.name === activeActionName) btn.dataset.active = 'true'
      btn.textContent = action.name
      btn.addEventListener('click', (event) => {
        event.stopPropagation()
        if (!host.isVisible() || host.isSleeping()) return
        if (host.onPlayNamed(action.name)) {
          activeActionName = action.name
          for (const node of gridEl.querySelectorAll<HTMLButtonElement>('[data-pet-action-name]')) {
            if (node.dataset.petActionName === action.name) node.dataset.active = 'true'
            else delete node.dataset.active
          }
        }
      })
      itemNodes.push(btn)
    }
    gridEl.replaceChildren(...itemNodes)
  }

  const onWindowDismiss = (event: Event): void => {
    if (!openState) return
    if (event.type === 'keydown') {
      if ((event as KeyboardEvent).key !== 'Escape') return
      event.preventDefault()
      event.stopPropagation()
      if (event.target === searchInput && searchQuery !== '') {
        searchQuery = ''
        searchInput.value = ''
        render()
        return
      }
      close()
      return
    }
    if (event.type === 'resize') {
      positionPicker()
      return
    }
    if (event.target instanceof Node) {
      if (picker.contains(event.target)) return
      if (event.target instanceof Element && event.target.closest('[data-pet-actions]') !== null) return
    }
    close()
  }

  const unbindDismiss = (): void => {
    if (!dismissBound) return
    dismissBound = false
    window.removeEventListener('pointerdown', onWindowDismiss, true)
    window.removeEventListener('keydown', onWindowDismiss, true)
    window.removeEventListener('resize', onWindowDismiss)
  }

  const close = (): void => {
    if (!openState && picker.hidden) return
    openState = false
    picker.hidden = true
    delete host.root.dataset.actionPickerOpen
    unbindDismiss()
    host.onOpenChange?.(false)
  }

  const open = (): void => {
    if (!host.isVisible() || host.isSleeping()) return
    openState = true
    host.root.dataset.actionPickerOpen = 'true'
    render()
    picker.hidden = false
    positionPicker()
    if (!dismissBound) {
      dismissBound = true
      window.addEventListener('pointerdown', onWindowDismiss, true)
      window.addEventListener('keydown', onWindowDismiss, true)
      window.addEventListener('resize', onWindowDismiss)
    }
    host.onOpenChange?.(true)
  }

  picker.addEventListener('pointerdown', (event) => { event.stopPropagation() })
  picker.addEventListener('click', (event) => { event.stopPropagation() })

  searchInput.addEventListener('input', () => {
    searchQuery = searchInput.value
    render()
  })
  searchInput.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      if (searchQuery !== '') {
        searchQuery = ''
        searchInput.value = ''
        render()
      } else {
        close()
      }
    }
  })

  randomBtn.addEventListener('click', (event) => {
    event.stopPropagation()
    if (!host.isVisible() || host.isSleeping()) return
    const picked = host.onPlayRandom()
    if (picked !== undefined) {
      activeActionName = picked
      for (const node of gridEl.querySelectorAll<HTMLButtonElement>('[data-pet-action-name]')) {
        if (node.dataset.petActionName === picked) node.dataset.active = 'true'
        else delete node.dataset.active
      }
    }
  })

  closeBtn.addEventListener('click', (event) => {
    event.stopPropagation()
    close()
  })

  return {
    element: picker,
    isOpen: () => openState,
    open,
    close,
    toggle() {
      if (openState) close()
      else open()
    },
    refresh() {
      if (openState) {
        render()
        positionPicker()
      }
    },
    setActiveAction(actionName) {
      activeActionName = actionName
      if (!openState) return
      for (const node of gridEl.querySelectorAll<HTMLButtonElement>('[data-pet-action-name]')) {
        if (actionName !== undefined && node.dataset.petActionName === actionName) node.dataset.active = 'true'
        else delete node.dataset.active
      }
    },
  }
}
