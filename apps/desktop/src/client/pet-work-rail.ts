/**
 * Multi-session parallel work subtitle rail extracted from `pet-document.ts`.
 * Displays concurrent active sessions as clickable frosted cards beside the pet,
 * renders a live parallel header when 2+ sessions run simultaneously, and supports
 * expanding/collapsing overflow sessions inline.
 */
import type { PetWorkSessionItem } from '@deepseek-ai/dsh-avenlo-pet/desktop'

const WORK_STATE_LABELS: Readonly<Record<PetWorkSessionItem['state'], string>> = {
  thinking: '思考中',
  working: '处理中',
  result: '整理结果',
  waiting: '待确认',
  success: '已完成',
  error: '执行失败',
}

const DEFAULT_VISIBLE_SESSIONS = 3

export interface PetWorkRailHost {
  readonly document: Document
  readonly rail: HTMLElement
  readonly onOpenSession: (sessionId: string) => void
  readonly onLayoutChange?: () => void
}

export interface PetWorkRailController {
  readonly update: (sessions: readonly PetWorkSessionItem[]) => void
  readonly clear: () => void
}

export function createPetWorkRailController(host: PetWorkRailHost): PetWorkRailController {
  const { document, rail, onOpenSession, onLayoutChange } = host
  let latestSessions: readonly PetWorkSessionItem[] = []
  let expanded = false
  let lastRenderKey = ''
  const pillNodes = new Map<string, {
    button: HTMLButtonElement
    titleEl: HTMLSpanElement
    stateTagEl: HTMLSpanElement
    bodyEl: HTMLSpanElement
    subEl: HTMLSpanElement | null
  }>()
  const dismissedTerminals = new Map<string, string>()

  const terminalVersionKey = (item: PetWorkSessionItem): string => `${item.state}:${String(item.updatedAt)}`

  const clear = (): void => {
    latestSessions = []
    expanded = false
    lastRenderKey = ''
    pillNodes.clear()
    dismissedTerminals.clear()
    rail.replaceChildren()
    rail.hidden = true
    delete rail.dataset.multiSession
  }

  const getOrCreatePill = (item: PetWorkSessionItem, index: number): HTMLElement => {
    const titleText = item.title.trim() || `会话 ${String(index + 1)}`
    const stateLabel = WORK_STATE_LABELS[item.state]
    const trimmedTask = item.task?.trim() ?? ''
    const redundantTask = trimmedTask.length === 0
      || trimmedTask === stateLabel
      || (item.state === 'waiting' && (trimmedTask === '等待确认' || trimmedTask === '等待处理'))
    const detailLabel = redundantTask ? stateLabel : `${stateLabel} · ${trimmedTask}`
    const tooltip = `${titleText}：${detailLabel}（点击切换过去）`

    let entry = pillNodes.get(item.sessionId)
    if (entry === undefined) {
      const btn = document.createElement('button')
      btn.type = 'button'
      btn.className = 'pet-work-pill is-entering'
      btn.dataset.petWorkSession = item.sessionId

      const dot = document.createElement('span')
      dot.className = 'pet-work-dot'
      dot.setAttribute('aria-hidden', 'true')

      const body = document.createElement('span')
      body.className = 'pet-work-body'

      const topRow = document.createElement('span')
      topRow.className = 'pet-work-top'

      const title = document.createElement('span')
      title.className = 'pet-work-title'

      const stateTag = document.createElement('span')
      stateTag.className = 'pet-work-state-tag'
      topRow.append(title, stateTag)
      body.append(topRow)

      const jump = document.createElement('span')
      jump.className = 'pet-work-jump'
      jump.setAttribute('aria-hidden', 'true')
      jump.textContent = '→'

      btn.append(dot, body, jump)
      btn.addEventListener('pointerdown', (event) => { event.stopPropagation() })
      btn.addEventListener('click', (event) => {
        event.stopPropagation()
        onOpenSession(item.sessionId)
      })
      entry = { button: btn, titleEl: title, stateTagEl: stateTag, bodyEl: body, subEl: null }
      pillNodes.set(item.sessionId, entry)
    } else {
      entry.button.classList.remove('is-entering')
    }

    entry.button.dataset.state = item.state
    entry.titleEl.textContent = titleText
    entry.stateTagEl.textContent = stateLabel
    if (!redundantTask) {
      if (entry.subEl === null) {
        const sub = document.createElement('span')
        sub.className = 'pet-work-sub'
        entry.bodyEl.append(sub)
        entry.subEl = sub
      }
      entry.subEl.textContent = trimmedTask
    } else if (entry.subEl !== null) {
      entry.subEl.remove()
      entry.subEl = null
    }
    const isTerminal = item.state === 'success' || item.state === 'error'
    entry.button.title = isTerminal
      ? `${titleText}：${detailLabel}（点击切回对话，右侧 × 可收起）`
      : tooltip
    if (!isTerminal) return entry.button

    const row = document.createElement('div')
    row.className = 'pet-work-item'
    const dismissBtn = document.createElement('button')
    dismissBtn.type = 'button'
    dismissBtn.className = 'pet-work-dismiss'
    dismissBtn.dataset.petWorkDismiss = item.sessionId
    dismissBtn.textContent = '×'
    dismissBtn.title = '收起这条已结束状态'
    dismissBtn.setAttribute('aria-label', `收起「${titleText}」状态卡片`)
    dismissBtn.addEventListener('pointerdown', (event) => { event.stopPropagation() })
    dismissBtn.addEventListener('click', (event) => {
      event.stopPropagation()
      dismissedTerminals.set(item.sessionId, terminalVersionKey(item))
      render()
      onLayoutChange?.()
    })
    row.append(entry.button, dismissBtn)
    return row
  }

  const render = (): void => {
    const sessions = latestSessions.filter((item) => {
      if (item.state !== 'success' && item.state !== 'error') return true
      return dismissedTerminals.get(item.sessionId) !== terminalVersionKey(item)
    })
    if (sessions.length === 0) {
      lastRenderKey = ''
      expanded = false
      pillNodes.clear()
      delete rail.dataset.multiSession
      rail.replaceChildren()
      rail.hidden = true
      return
    }
    if (sessions.length <= DEFAULT_VISIBLE_SESSIONS) {
      expanded = false
    }
    const visible = expanded ? sessions : sessions.slice(0, DEFAULT_VISIBLE_SESSIONS)
    const waitingCount = sessions.filter(item => item.state === 'waiting').length
    const renderKey = `${String(expanded)}|${String(sessions.length)}|${String(waitingCount)}|`
      + visible.map(item => `${item.sessionId}\u0001${item.state}\u0001${item.title}\u0001${item.task ?? ''}`).join('\u0002')
    if (renderKey === lastRenderKey && !rail.hidden) return
    lastRenderKey = renderKey

    const visibleIds = new Set(visible.map(item => item.sessionId))
    for (const sid of [...pillNodes.keys()]) {
      if (!visibleIds.has(sid)) pillNodes.delete(sid)
    }

    const nodes: HTMLElement[] = []

    if (sessions.length > 1) {
      rail.dataset.multiSession = 'true'
      const head = document.createElement('div')
      head.className = 'pet-work-rail-head'
      const badge = document.createElement('span')
      badge.className = 'pet-work-rail-count'
      badge.textContent = `${String(sessions.length)} 个会话并行`
      head.append(badge)
      if (waitingCount > 0) {
        const waitTag = document.createElement('span')
        waitTag.className = 'pet-work-rail-alert'
        waitTag.textContent = `${String(waitingCount)} 待确认`
        head.append(waitTag)
      }
      nodes.push(head)
    } else {
      delete rail.dataset.multiSession
    }

    for (const [index, item] of visible.entries()) {
      nodes.push(getOrCreatePill(item, index))
    }

    if (sessions.length > DEFAULT_VISIBLE_SESSIONS) {
      const more = document.createElement('button')
      more.type = 'button'
      more.className = 'pet-work-more'
      more.dataset.petWorkMore = ''
      more.setAttribute('aria-expanded', String(expanded))
      more.textContent = expanded
        ? '收起部分会话'
        : `展开其余 +${String(sessions.length - DEFAULT_VISIBLE_SESSIONS)} 个会话`
      more.addEventListener('pointerdown', (event) => { event.stopPropagation() })
      more.addEventListener('click', (event) => {
        event.stopPropagation()
        expanded = !expanded
        render()
        onLayoutChange?.()
      })
      nodes.push(more)
    }

    rail.replaceChildren(...nodes)
    rail.hidden = false
  }

  const update = (sessions: readonly PetWorkSessionItem[]): void => {
    for (const item of sessions) {
      const dismissedKey = dismissedTerminals.get(item.sessionId)
      if (dismissedKey === undefined) continue
      if ((item.state !== 'success' && item.state !== 'error') || dismissedKey !== terminalVersionKey(item)) {
        dismissedTerminals.delete(item.sessionId)
      }
    }
    latestSessions = sessions
    render()
  }

  return { update, clear }
}
