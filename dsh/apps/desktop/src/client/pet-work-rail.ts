/**
 * Multi-session parallel work subtitle rail extracted from `pet-document.ts`.
 * Displays concurrent active sessions as clickable frosted cards beside the pet,
 * renders a live parallel header when 2+ sessions run simultaneously, and supports
 * expanding/collapsing overflow sessions inline.
 */
import type { PetWorkSessionItem } from '@deepseek-ai/dsh-avenlo-pet/desktop'
import { el, stopProp } from './pet-document-types.ts'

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

  const bindIsolatedClick = <T extends HTMLElement>(node: T, onClick: () => void): T => {
    node.addEventListener('pointerdown', stopProp)
    node.addEventListener('click', (event) => {
      stopProp(event)
      onClick()
    })
    return node
  }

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

    let entry = pillNodes.get(item.sessionId)
    if (entry === undefined) {
      const titleEl = el(document, 'span', { className: 'pet-work-title' })
      const stateTagEl = el(document, 'span', { className: 'pet-work-state-tag' })
      const bodyEl = el(document, 'span', {
        className: 'pet-work-body',
        children: [el(document, 'span', { className: 'pet-work-top', children: [titleEl, stateTagEl] })],
      })
      const button = bindIsolatedClick(el(document, 'button', {
        className: 'pet-work-pill is-entering',
        attrs: { type: 'button' },
        dataset: { petWorkSession: item.sessionId },
        children: [
          el(document, 'span', { className: 'pet-work-dot', attrs: { 'aria-hidden': 'true' } }),
          bodyEl,
          el(document, 'span', { className: 'pet-work-jump', text: '→', attrs: { 'aria-hidden': 'true' } }),
        ],
      }), () => { onOpenSession(item.sessionId) })
      entry = { button, titleEl, stateTagEl, bodyEl, subEl: null }
      pillNodes.set(item.sessionId, entry)
    } else {
      entry.button.classList.remove('is-entering')
    }

    entry.button.dataset.state = item.state
    entry.titleEl.textContent = titleText
    entry.stateTagEl.textContent = stateLabel
    if (!redundantTask) {
      if (entry.subEl === null) {
        entry.subEl = el(document, 'span', { className: 'pet-work-sub' })
        entry.bodyEl.append(entry.subEl)
      }
      entry.subEl.textContent = trimmedTask
    } else if (entry.subEl !== null) {
      entry.subEl.remove()
      entry.subEl = null
    }
    const isTerminal = item.state === 'success' || item.state === 'error'
    entry.button.title = isTerminal
      ? `${titleText}：${detailLabel}（点击切回对话，右侧 × 可收起）`
      : `${titleText}：${detailLabel}（点击切换过去）`
    if (!isTerminal) return entry.button

    const dismissBtn = bindIsolatedClick(el(document, 'button', {
      className: 'pet-work-dismiss',
      text: '×',
      title: '收起这条已结束状态',
      attrs: { type: 'button', 'aria-label': `收起「${titleText}」状态卡片` },
      dataset: { petWorkDismiss: item.sessionId },
    }), () => {
      dismissedTerminals.set(item.sessionId, terminalVersionKey(item))
      render()
      onLayoutChange?.()
    })
    return el(document, 'div', { className: 'pet-work-item', children: [entry.button, dismissBtn] })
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
    if (sessions.length <= DEFAULT_VISIBLE_SESSIONS) expanded = false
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
      nodes.push(el(document, 'div', {
        className: 'pet-work-rail-head',
        children: [
          el(document, 'span', { className: 'pet-work-rail-count', text: `${String(sessions.length)} 个会话并行` }),
          ...(waitingCount > 0 ? [el(document, 'span', { className: 'pet-work-rail-alert', text: `${String(waitingCount)} 待确认` })] : []),
        ],
      }))
    } else {
      delete rail.dataset.multiSession
    }

    for (const [index, item] of visible.entries()) nodes.push(getOrCreatePill(item, index))

    if (sessions.length > DEFAULT_VISIBLE_SESSIONS) {
      nodes.push(bindIsolatedClick(el(document, 'button', {
        className: 'pet-work-more',
        text: expanded ? '收起部分会话' : `展开其余 +${String(sessions.length - DEFAULT_VISIBLE_SESSIONS)} 个会话`,
        attrs: { type: 'button', 'aria-expanded': String(expanded) },
        dataset: { petWorkMore: '' },
      }), () => {
        expanded = !expanded
        render()
        onLayoutChange?.()
      }))
    }

    rail.replaceChildren(...nodes)
    rail.hidden = false
  }

  return {
    update: (sessions) => {
      for (const item of sessions) {
        const dismissedKey = dismissedTerminals.get(item.sessionId)
        if (dismissedKey === undefined) continue
        if ((item.state !== 'success' && item.state !== 'error') || dismissedKey !== terminalVersionKey(item)) {
          dismissedTerminals.delete(item.sessionId)
        }
      }
      latestSessions = sessions
      render()
    },
    clear,
  }
}
