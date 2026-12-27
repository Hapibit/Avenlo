/**
 * Context-menu tree building, multi-column viewport layout, keep-alive corridor
 * computation, hover navigation, and menu action dispatch extracted from `pet-document.ts`.
 */
import type { PetActionMeta } from '@deepseek-ai/dsh-avenlo-pet/types'
import type { PetDesktopEvent } from '@deepseek-ai/dsh-avenlo-pet/desktop'
import type { Rect } from './pet-motion/index.ts'
import { el, pickWorkArea } from './pet-document-types.ts'
import { PET_MEMES } from './memes.ts'

export type MenuNode =
  | { kind: 'leaf'; element: HTMLButtonElement }
  | { kind: 'branch'; label: string; children: MenuNode[]; element: HTMLButtonElement }
  | { kind: 'divider' }

export type MenuBranchNode = Extract<MenuNode, { kind: 'branch' }>

function requireMenuItem<T>(item: T | undefined): T {
  if (item === undefined) throw new Error('pet: missing internal layout item')
  return item
}

export interface PetContextMenuHost {
  readonly document: Document
  readonly view: Window & typeof globalThis
  readonly container: HTMLElement
  readonly body: HTMLElement
  readonly menu: HTMLDetailsElement
  readonly actions: HTMLElement
  readonly stopButton: HTMLButtonElement
  readonly hideButton: HTMLButtonElement
  readonly valid: () => boolean
  readonly isDisposed: () => boolean
  readonly getGeometry: () => {
    normalScreen: { x: number; y: number }
    normalWindow: { width: number; height: number }
    viewport: { x: number; y: number; width: number; height: number }
  }
  readonly workAreas: () => Rect[]
  readonly getShapeState: () => {
    generation: number
    sleeping: boolean
    actions: readonly PetActionMeta[]
  } | undefined
  readonly canWhisper: () => boolean
  readonly isCallRequested: () => boolean
  readonly syncDockQuickButtons: () => void
  readonly requestInputSync: () => void
  readonly onMenuClosedResume: () => void
  readonly report: (event: PetDesktopEvent) => void
  readonly onToggleSleep: () => void
  readonly onRequestWhisper: (boundGeneration: number, meme?: string) => void
  readonly onPanicToggle: (boundGeneration: number) => void
  readonly onBalanceRequest: (boundGeneration: number) => void
  readonly onShowTodo: () => void
  readonly onShowHistory?: () => void
  readonly getHistoryCount?: () => number
  readonly onResetHome: () => void
  readonly onShowChat: () => void
  readonly onToggleCall: () => void
  readonly onUserGesture?: () => void
}

export interface PetContextMenuController {
  readonly layoutMenu: () => void
  readonly renderMenuLevel: () => void
  readonly renderActions: () => void
  readonly resetMenu: () => void
  readonly closeMenu: () => void
  readonly clearStackOnly: () => void
  readonly openAt: (pointerY?: number) => void
  readonly getKeepAliveRects: () => readonly { x: number; y: number; width: number; height: number }[]
  readonly bind: (
    on: (target: EventTarget, name: string, listener: EventListener, capture?: boolean) => void,
    boundGeneration: number,
  ) => void
}

const MEME_NAMES = [
  '吃白饭的大肥鱼', '大的要来啦', '大的药来了', '要不直接骂他', '死掉了', '深度睡眠', '大烧货',
  '先养着吧', '吃饱饱摸肚子', '誓死践行开源精神', '电死你', '可爱', 'token给妈妈保管', '假如给我三天多模态',
  '厉害了我的鲸', '哦鲸鲸', '压力一只大肥鱼', '黎曼猜想没证明喵', '除了调情没啥用', '我不更新你们用什么',
  '哪来的电脑病毒', '鱼片有资源吗', '大师这个区是什么意思', '就骚了怎么滴吧', '完蛋了把黄油删了', '就一碗', 'Ciallo',
] as const

const EVENT_LABELS: Record<string, string> = { balance: '余额档位', whisper: '碎碎念', workStatus: '工作状态' }
const INTERNAL_POOLS = [['待机', 'idle'], ['转向', 'turn'], ['拖拽', 'drag'], ['点击回应', 'click'], ['移动', 'move']] as const

export function createPetContextMenuController(host: PetContextMenuHost): PetContextMenuController {
  const {
    document, view, container, body, menu, actions, stopButton, hideButton,
    valid, isDisposed, getGeometry, workAreas, getShapeState, canWhisper, isCallRequested,
    syncDockQuickButtons, requestInputSync, onMenuClosedResume, report,
    onToggleSleep, onRequestWhisper, onPanicToggle, onBalanceRequest, onShowTodo, onShowHistory,
    getHistoryCount, onResetHome, onShowChat, onToggleCall, onUserGesture,
  } = host

  const MENU_GAP = 4
  const branchOf = new WeakMap<HTMLButtonElement, MenuBranchNode>()
  let menuNodes: MenuNode[] = []
  let menuStack: MenuBranchNode[] = []
  let menuPointerY: number | undefined
  let compactHoverOrigin: { x: number; y: number } | undefined
  let menuKeepAlive: { x: number; y: number; width: number; height: number }[] = []

  const layoutMenu = (): void => {
    if (!menu.open || isDisposed()) return
    const { normalScreen, normalWindow, viewport } = getGeometry()
    const areas = workAreas()
    const area = requireMenuItem(pickWorkArea(areas, normalScreen.x + normalWindow.width / 2, normalScreen.y + normalWindow.height / 2))
    const minX = Math.max(0, area.x - viewport.x) + MENU_GAP
    const minY = Math.max(0, area.y - viewport.y) + MENU_GAP
    const maxX = Math.min(viewport.width, area.x + area.width - viewport.x) - MENU_GAP
    const maxY = Math.min(viewport.height, area.y + area.height - viewport.y) - MENU_GAP
    const measured = body.getBoundingClientRect()
    const hit = measured.width > 0 ? measured : {
      left: normalScreen.x - viewport.x + normalWindow.width * 0.3125,
      right: normalScreen.x - viewport.x + normalWindow.width * 0.6875,
      top: normalScreen.y - viewport.y + normalWindow.height * 0.25,
      height: normalWindow.height * 0.5,
    }
    const placed: { left: number; right: number; top: number; bottom: number }[] = []
    const allColumns = Array.from(actions.querySelectorAll<HTMLElement>('.pet-menu-column'))
    for (const column of allColumns) column.hidden = false
    const groupWidth = allColumns.reduce((sum, col) => sum + (col.offsetWidth || 212), 0)
      + Math.max(0, allColumns.length - 1) * MENU_GAP
    const rootWidth = allColumns[0]?.offsetWidth || 212
    const rightSpace = maxX - hit.right - 6
    const leftSpace = hit.left - 6 - minX
    const rootOnLeft = rightSpace < rootWidth
    const compact = allColumns.length > 1 && groupWidth > (rootOnLeft ? leftSpace : rightSpace)
    for (const [colIdx, column] of allColumns.entries()) column.hidden = compact && colIdx !== allColumns.length - 1
    const columns = allColumns.filter(column => !column.hidden)
    const preferLeft = hit.right + 6 + groupWidth > maxX && hit.left - 6 - groupWidth >= minX
    for (const [level, column] of columns.entries()) {
      column.style.maxWidth = `${Math.max(1, maxX - minX)}px`
      column.style.maxHeight = `${Math.max(1, Math.min(440, maxY - minY))}px`
      const width = column.offsetWidth || 212
      const height = column.offsetHeight || Math.min(440, maxY - minY)
      const clampX = (x: number): number => Math.max(minX, Math.min(x, maxX - width))
      const clampY = (y: number): number => Math.max(minY, Math.min(y, maxY - height))
      let left: number
      let top: number
      if (level === 0) {
        top = clampY(Math.max(hit.top, Math.min(menuPointerY ?? hit.top, hit.top + hit.height * 0.6)))
        left = clampX(rootOnLeft ? hit.left - width - 6 : hit.right + 6)
      } else {
        const parent = requireMenuItem(placed[level - 1])
        top = clampY(parent.top)
        const right = parent.right + MENU_GAP
        const leftSide = parent.left - width - MENU_GAP
        const candidates = [
          ...(preferLeft ? [leftSide, right] : [right, leftSide]),
          Math.min(...placed.map(rect => rect.left)) - width - MENU_GAP,
          Math.max(...placed.map(rect => rect.right)) + MENU_GAP,
          hit.left - width - 6,
          hit.right + 6,
        ]
        const free = (x: number): boolean => ![
          ...placed,
          { left: hit.left, right: hit.right, top: hit.top, bottom: hit.top + hit.height },
        ].some(rect => x < rect.right && x + width > rect.left && top < rect.bottom && top + height > rect.top)
        const ideal = candidates.find(x => x >= minX && x + width <= maxX && free(x))
        left = ideal ?? candidates.map(clampX).find(free) ?? clampX(requireMenuItem(candidates[0]))
      }
      column.style.left = `${left}px`
      column.style.top = `${top}px`
      placed.push({ left, top, right: left + width, bottom: top + height })
    }
    menuKeepAlive = []
    const previous = [{ left: hit.left, right: hit.right, top: hit.top, bottom: hit.top + hit.height }, ...placed]
    for (let idx = 1; idx < previous.length; idx++) {
      const a = requireMenuItem(previous[idx - 1])
      const b = requireMenuItem(previous[idx])
      const x = Math.min(a.right, b.right)
      const right = Math.max(a.left, b.left)
      const y = Math.max(a.top, b.top)
      const bottom = Math.min(a.bottom, b.bottom)
      const width = right - x
      const height = bottom - y
      if (Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(width) && Number.isFinite(height)
        && width > 0 && height > 0 && (width <= 16 || height <= 16)) {
        menuKeepAlive.push({ x, y, width, height })
      }
    }
    requestInputSync()
  }

  const renderMenuLevel = (): void => {
    const scrollPositions = Array.from(actions.querySelectorAll<HTMLElement>('.pet-menu-column'), column => column.scrollTop)
    const focused = document.activeElement instanceof view.HTMLButtonElement ? document.activeElement : undefined
    const levels = [menuNodes, ...menuStack.map(node => node.children)]
    const columns = levels.map((level, index) => {
      const children: HTMLElement[] = []
      if (index > 0) {
        const back = el(document, 'button', {
          className: 'pet-menu-back',
          attrs: { type: 'button' },
          dataset: { petMenuBack: '' },
          children: [
            el(document, 'span', { className: 'pet-menu-label', text: '返回' }),
            el(document, 'span', { className: 'pet-shortcut', text: requireMenuItem(menuStack[index - 1]).label }),
          ],
        })
        children.push(back)
      }
      for (const node of level) {
        if (node.kind === 'divider') {
          children.push(el(document, 'div', { className: 'pet-menu-divider', attrs: { role: 'separator' } }))
        } else {
          if (node.kind === 'branch') node.element.setAttribute('aria-expanded', String(menuStack[index] === node))
          children.push(node.element)
        }
      }
      return el(document, 'div', { className: 'pet-menu-column', children })
    })
    actions.replaceChildren(...columns)
    for (const [index, column] of columns.entries()) column.scrollTop = scrollPositions[index] ?? 0
    if (focused && actions.contains(focused)) focused.focus({ preventScroll: true })
    actions.scrollTop = 0
    layoutMenu()
  }

  const resetMenu = (): void => {
    menuStack = []
    compactHoverOrigin = undefined
    renderMenuLevel()
  }

  const closeMenu = (): void => {
    menu.open = false
    delete container.dataset.menuOpen
    menuStack = []
    compactHoverOrigin = undefined
    menuKeepAlive = []
    renderMenuLevel()
    requestInputSync()
    onMenuClosedResume()
  }

  const makeButton = (
    label: string,
    dataset: Record<string, string>,
    opts?: { disabled?: boolean; shortcut?: string; title?: string; attrs?: Record<string, string> },
  ): HTMLButtonElement => {
    const children: HTMLElement[] = [el(document, 'span', { className: 'pet-menu-label', text: label })]
    if (opts?.shortcut !== undefined) children.push(el(document, 'span', { className: 'pet-shortcut', text: opts.shortcut }))
    const button = el(document, 'button', {
      attrs: { type: 'button', ...opts?.attrs },
      dataset,
      children,
      ...(opts?.title !== undefined ? { title: opts.title } : {}),
    })
    button.disabled = opts?.disabled ?? false
    return button
  }

  const leaf = (element: HTMLButtonElement): MenuNode => ({ kind: 'leaf', element })
  const divider = (): MenuNode => ({ kind: 'divider' })
  const actionButton = (action: PetActionMeta): MenuNode => leaf(makeButton(action.name, { action: action.name }))
  const menuItem = (
    label: string,
    attribute: string,
    disabled = false,
    shortcut?: string,
    disabledReason?: string,
  ): MenuNode => leaf(makeButton(label, { [attribute]: '' }, {
    disabled,
    ...(shortcut !== undefined ? { shortcut } : {}),
    ...(disabled && disabledReason ? { title: disabledReason } : {}),
  }))

  const submenu = (label: string, children: MenuNode[]): MenuNode => {
    const element = makeButton(label, { petSubmenu: label }, { attrs: { 'aria-haspopup': 'true' } })
    const node: MenuBranchNode = { kind: 'branch', label, children, element }
    branchOf.set(element, node)
    return node
  }

  const actionSubmenus = (catalog: readonly PetActionMeta[]): MenuNode[] => {
    const primary: MenuNode[] = []
    const pushCategoryPool = (pool: PetActionMeta['pool'], labels?: Record<string, string>): void => {
      const cats = new Set(catalog.filter(a => a.pool === pool).map(a => a.category))
      for (const cat of cats) {
        if (cat === undefined) continue
        const rows = catalog.filter(a => a.pool === pool && a.category === cat)
        if (rows.length > 0) primary.push(submenu(labels?.[cat] ?? cat, rows.map(actionButton)))
      }
    }
    pushCategoryPool('category')
    const baifanRows = catalog.filter(action => action.pool === 'baifan')
    if (baifanRows.length > 0) primary.push(submenu('吃白饭', baifanRows.map(actionButton)))
    pushCategoryPool('event', EVENT_LABELS)
    const internal: MenuNode[] = []
    for (const [label, pool] of INTERNAL_POOLS) {
      const rows = catalog.filter(action => action.pool === pool)
      if (rows.length > 0) internal.push(submenu(label, rows.map(actionButton)))
    }
    return primary.length > 0 && internal.length > 0 ? [...primary, divider(), ...internal] : [...primary, ...internal]
  }

  const renderActions = (): void => {
    syncDockQuickButtons()
    const shape = getShapeState()
    if (shape === undefined) { menuNodes = []; closeMenu(); return }
    const catalog = shape.actions
    const whisperAllowed = canWhisper() && !shape.sleeping && !container.hidden && !document.hidden
    const whisperDisabledReason = shape.sleeping ? '睡觉中暂不可碎碎念' : !canWhisper() ? '当前暂不可碎碎念' : undefined
    const memeLeaf = (imageName: string): MenuNode[] => {
      const meme = PET_MEMES.find(item => item.name === imageName)
      if (meme === undefined) return []
      const image = el(document, 'img', {
        className: 'pet-menu-thumb',
        attrs: { src: meme.url, alt: '', loading: 'lazy', decoding: 'async' },
      })
      image.draggable = false
      const button = el(document, 'button', {
        className: 'pet-menu-pic',
        attrs: { type: 'button' },
        dataset: { petMeme: meme.name },
        children: [image, el(document, 'span', { className: 'pet-menu-label', text: meme.name })],
        ...(!whisperAllowed && whisperDisabledReason !== undefined ? { title: whisperDisabledReason } : {}),
      })
      button.disabled = !whisperAllowed
      return [leaf(button)]
    }
    const historyCount = getHistoryCount?.() ?? 0
    const historyLabel = historyCount > 0 ? `最近消息 (${String(historyCount)})` : '最近消息'
    menuNodes = [
      menuItem('对话', 'petChatItem', false, 'L 键'),
      menuItem(isCallRequested() ? '结束通话' : '语音通话', 'petCallItem'),
      menuItem('待办事项', 'petTodo', false, 'D 键'),
      ...(onShowHistory !== undefined ? [menuItem(historyLabel, 'petHistory')] : []),
      menuItem('碎碎念', 'petWhisper', !whisperAllowed, undefined, whisperDisabledReason),
      divider(),
      ...(catalog.some(action => action.pool === 'sleep')
        ? [menuItem(shape.sleeping ? '起来' : '睡觉', 'petSleep', false, 'Z 键')]
        : []),
      submenu('动作', actionSubmenus(catalog)),
      submenu('配图', [
        submenu('纳入对话的配图', MEME_NAMES.slice(0, 20).flatMap(memeLeaf)),
        submenu('其他', MEME_NAMES.slice(20).flatMap(memeLeaf)),
      ]),
      divider(),
      menuItem('查看余额', 'petBalance'),
      menuItem('一键静默 / 暂停打扰', 'petPanic'),
      menuItem('回到初始位置', 'petReset'),
      leaf(stopButton),
      leaf(hideButton),
    ]
    resetMenu()
  }

  const openAt = (pointerY?: number): void => {
    menuPointerY = pointerY
    menuStack = []
    compactHoverOrigin = undefined
    menu.open = true
    container.dataset.menuOpen = 'true'
    renderActions()
  }

  const bind = (
    on: (target: EventTarget, name: string, listener: EventListener, capture?: boolean) => void,
    boundGeneration: number,
  ): void => {
    const hoverMenu = (event: Event): void => {
      if (!valid() || !(event.target instanceof view.HTMLElement) || !menu.open) return
      if (event instanceof view.MouseEvent && compactHoverOrigin) {
        if (event.clientX === compactHoverOrigin.x && event.clientY === compactHoverOrigin.y) return
        compactHoverOrigin = undefined
      }
      const button = event.target.closest<HTMLButtonElement>('button')
      const column = button?.closest<HTMLElement>('.pet-menu-column')
      const level = column ? Array.from(actions.children).indexOf(column) : -1
      if (!button || level < 0 || button.disabled || button.hasAttribute('data-pet-menu-back')) return
      if (event instanceof view.MouseEvent && event.relatedTarget instanceof view.Node && button.contains(event.relatedTarget)) return
      const branch = branchOf.get(button)
      if (branch && menuStack[level] !== branch) {
        menuStack = [...menuStack.slice(0, level), branch]
        renderMenuLevel()
        if (event instanceof view.MouseEvent && actions.querySelector('.pet-menu-column[hidden]')) {
          compactHoverOrigin = { x: event.clientX, y: event.clientY }
        }
      } else if (!branch && menuStack.length > level) {
        menuStack = menuStack.slice(0, level)
        renderMenuLevel()
      }
    }
    on(actions, 'mouseover', hoverMenu)
    on(actions, 'mousemove', (event) => { if (compactHoverOrigin) hoverMenu(event) })
    on(actions, 'click', (event) => {
      if (!(event instanceof view.MouseEvent) || event.detail === 0 || !compactHoverOrigin) return
      if (event.clientX === compactHoverOrigin.x && event.clientY === compactHoverOrigin.y) {
        compactHoverOrigin = undefined
        event.preventDefault()
        event.stopImmediatePropagation()
        return
      }
      compactHoverOrigin = undefined
    }, true)
    const directCommands: ReadonlyArray<readonly [string, () => void]> = [
      ['[data-pet-sleep]', onToggleSleep],
      ['[data-pet-panic]', () => { closeMenu(); onPanicToggle(boundGeneration) }],
      ['[data-pet-balance]', () => { closeMenu(); onBalanceRequest(boundGeneration) }],
      ['[data-pet-todo]', onShowTodo],
      ['[data-pet-history]', () => { onShowHistory?.() }],
      ['[data-pet-reset]', onResetHome],
      ['[data-pet-chat-item]', onShowChat],
      ['[data-pet-call-item]', onToggleCall],
    ]
    on(actions, 'click', (event) => {
      const shape = getShapeState()
      if (!valid() || !(event.target instanceof view.HTMLElement) || shape?.generation !== boundGeneration) return
      const action = event.target.closest<HTMLButtonElement>('[data-action]')
      const name = action?.dataset.action
      if (action && name !== undefined && !action.disabled) {
        onUserGesture?.()
        report({ type: 'action-request', generation: boundGeneration, name })
        closeMenu()
        return
      }
      const clickedButton = event.target.closest<HTMLButtonElement>('button')
      if (clickedButton !== null && !clickedButton.disabled) onUserGesture?.()
      const column = event.target.closest<HTMLElement>('.pet-menu-column')
      const level = column === null ? -1 : Array.from(actions.children).indexOf(column)
      if (event.target.closest('[data-pet-menu-back]')) {
        if (level > 0) {
          const parentButton = menuStack[level - 1]?.element
          const wasCompact = actions.querySelector('.pet-menu-column[hidden]') !== null
          menuStack = menuStack.slice(0, level - 1)
          renderMenuLevel()
          compactHoverOrigin = wasCompact && event instanceof view.MouseEvent && event.detail > 0
            ? { x: event.clientX, y: event.clientY }
            : undefined
          if (event instanceof view.MouseEvent && event.detail === 0 && parentButton?.isConnected) {
            parentButton.focus({ preventScroll: true })
          }
        }
        return
      }
      const branchElement = event.target.closest<HTMLButtonElement>('[data-pet-submenu]')
      const branch = branchElement ? branchOf.get(branchElement) : undefined
      if (branch && level >= 0) {
        menuStack = [...menuStack.slice(0, level), branch]
        renderMenuLevel()
        if (event instanceof view.MouseEvent && event.detail === 0 && branchElement?.closest('.pet-menu-column[hidden]')) {
          actions.querySelector<HTMLButtonElement>('.pet-menu-column:not([hidden]) [data-pet-menu-back]')?.focus({ preventScroll: true })
        }
        return
      }
      const meme = event.target.closest<HTMLButtonElement>('[data-pet-meme]')?.dataset.petMeme
      if (event.target.closest('[data-pet-whisper]') || meme !== undefined) {
        if (!canWhisper() || shape.sleeping || container.hidden || document.hidden
          || (meme !== undefined && !PET_MEMES.some(item => item.name === meme))) return
        onRequestWhisper(boundGeneration, meme)
        closeMenu()
        return
      }
      for (const [selector, handler] of directCommands) {
        if (event.target.closest(selector)) { handler(); return }
      }
    })
  }

  return {
    layoutMenu,
    renderMenuLevel,
    renderActions,
    resetMenu,
    closeMenu,
    clearStackOnly: resetMenu,
    openAt,
    getKeepAliveRects: () => menuKeepAlive,
    bind,
  }
}
