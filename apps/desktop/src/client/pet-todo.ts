/** 桌宠个人待办面板，数据由宿主回调提供。 */
import { TODO_TEXT_MAX } from '@deepseek-ai/dsh-avenlo-pet/todo-constraints'
import { resolveDesktopPetLocale, type DesktopPetLocale } from './pet-bubble-history.ts'

export interface PetTodoItem { id: string; text: string; done: boolean; dueAt: number | null; updatedAt: number }
/** 创建或修改待办的字段。 */
export interface PetTodoDraft { text: string; dueAt: number | null }
/** 宿主负责存储，并在失败时拒绝 Promise。 */
export interface PetTodoCallbacks {
  list: () => Promise<readonly PetTodoItem[]>
  add: (draft: PetTodoDraft) => Promise<unknown>
  update: (id: string, patch: Partial<PetTodoDraft & { done: boolean }>, expectedUpdatedAt: number) => Promise<unknown>
  remove: (id: string, expectedUpdatedAt: number) => Promise<unknown>
  onClose?: () => void
}
/** 可挂载面板及其生命周期。 */
export interface PetTodoPanel {
  el: HTMLElement
  refresh: () => Promise<void>
  syncLocale: () => void
  dispose: () => void
}

interface PetTodoCopy {
  readonly heading: string
  readonly closeAria: string
  readonly textLabel: string
  readonly textPlaceholder: string
  readonly dueLabel: string
  readonly add: string
  readonly save: string
  readonly cancelEdit: string
  readonly rebase: string
  readonly loading: string
  readonly empty: string
  readonly loadFailed: string
  readonly operationFailed: string
  readonly errorWithDetail: (detail: string) => string
  readonly completeAria: (text: string) => string
  readonly dueText: (formatted: string) => string
  readonly confirmDelete: string
  readonly cancelDelete: string
  readonly edit: string
  readonly remove: string
  readonly refreshFailedSuffix: string
  readonly textTooLong: (max: number) => string
  readonly invalidDue: string
  readonly reopenBeforeSave: string
  readonly deletedKeepDraft: string
  readonly versionRefreshed: string
}

const TODO_COPY: Readonly<Record<DesktopPetLocale, PetTodoCopy>> = {
  zh: {
    heading: '个人待办',
    closeAria: '关闭待办',
    textLabel: '待办内容',
    textPlaceholder: '添加一件待办',
    dueLabel: '截止时间',
    add: '添加',
    save: '保存',
    cancelEdit: '取消编辑',
    rebase: '刷新版本，保留草稿',
    loading: '加载中…',
    empty: '还没有待办',
    loadFailed: '加载失败',
    operationFailed: '操作失败，请重试',
    errorWithDetail: detail => `操作失败：${detail}`,
    completeAria: text => `完成 ${text}`,
    dueText: formatted => `截止：${formatted}`,
    confirmDelete: '确认删除',
    cancelDelete: '取消',
    edit: '编辑',
    remove: '删除',
    refreshFailedSuffix: '刷新待办失败，列表可能已过期。',
    textTooLong: max => `待办内容最多 ${String(max)} 个字符。`,
    invalidDue: '截止时间无效',
    reopenBeforeSave: '请重新打开这条待办再保存',
    deletedKeepDraft: '待办已删除，请保留草稿并新建',
    versionRefreshed: '已刷新版本，请核对列表与草稿后再保存。',
  },
  en: {
    heading: 'Personal Todos',
    closeAria: 'Close todos',
    textLabel: 'Todo text',
    textPlaceholder: 'Add a todo',
    dueLabel: 'Due time',
    add: 'Add',
    save: 'Save',
    cancelEdit: 'Cancel edit',
    rebase: 'Refresh version, keep draft',
    loading: 'Loading…',
    empty: 'No todos yet',
    loadFailed: 'Failed to load',
    operationFailed: 'Operation failed, please retry',
    errorWithDetail: detail => `Operation failed: ${detail}`,
    completeAria: text => `Complete ${text}`,
    dueText: formatted => `Due: ${formatted}`,
    confirmDelete: 'Confirm delete',
    cancelDelete: 'Cancel',
    edit: 'Edit',
    remove: 'Delete',
    refreshFailedSuffix: 'Failed to refresh todos; the list may be outdated.',
    textTooLong: max => `Todo text can be at most ${String(max)} characters.`,
    invalidDue: 'Invalid due time',
    reopenBeforeSave: 'Please reopen this todo before saving',
    deletedKeepDraft: 'This todo was deleted; keep your draft and create a new one',
    versionRefreshed: 'Version refreshed. Review the list and your draft before saving.',
  },
}

const KNOWN_HOST_ERRORS: Readonly<Record<string, Readonly<Record<DesktopPetLocale, string>>>> = {
  '待办面板已关闭': { zh: '待办面板已关闭', en: 'Todo panel was closed' },
  '待办不可用': { zh: '待办不可用', en: 'Todos are unavailable' },
  '待办请求超时': { zh: '待办请求超时', en: 'Todo request timed out' },
  '待办连接失败': { zh: '待办连接失败', en: 'Failed to connect to todos' },
  '待办已变化，请刷新后重试': { zh: '待办已变化，请刷新后重试', en: 'Todo changed; refresh and try again' },
  '存储不可用': { zh: '存储不可用', en: 'Todo storage is unavailable' },
}

const CJK_RE = /[\u3400-\u9fff]/u

/** 创建个人待办面板；调用方挂载元素并在关闭时清理。
 * @param callbacks - 宿主待办读写方法。
 * @returns 面板元素、刷新及清理方法。
 */
export function createPetTodoPanel(callbacks: PetTodoCallbacks): PetTodoPanel {
  const root = document.createElement('section')
  root.className = 'pet-todo-panel'
  const activeLocale = (): DesktopPetLocale => resolveDesktopPetLocale(root.ownerDocument)
  const activeCopy = (): PetTodoCopy => TODO_COPY[activeLocale()]

  const head = document.createElement('div')
  head.className = 'pet-todo-head'
  const heading = document.createElement('h3')
  const closeBtn = document.createElement('button')
  closeBtn.type = 'button'
  closeBtn.className = 'pet-todo-close'
  closeBtn.dataset.petTodoClose = ''
  closeBtn.textContent = '×'
  closeBtn.addEventListener('click', () => {
    if (callbacks.onClose !== undefined) {
      callbacks.onClose()
      return
    }
    const win = root.ownerDocument.defaultView
    if (win !== null) {
      root.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
    }
  })
  head.append(heading, closeBtn)
  const form = document.createElement('form')
  const text = document.createElement('input')
  text.name = 'text'
  text.required = true
  const due = document.createElement('input')
  due.name = 'due'
  due.type = 'datetime-local'
  const actions = document.createElement('div')
  actions.className = 'actions'
  const submit = document.createElement('button')
  submit.type = 'submit'
  const cancel = document.createElement('button')
  cancel.type = 'button'
  cancel.dataset.action = 'cancel'
  cancel.hidden = true
  const rebase = document.createElement('button')
  rebase.type = 'button'
  rebase.dataset.action = 'rebase'
  rebase.hidden = true
  actions.append(submit, cancel, rebase)
  form.append(text, due, actions)
  const error = document.createElement('p')
  error.className = 'error'
  error.setAttribute('role', 'alert')
  error.hidden = true
  const empty = document.createElement('p')
  empty.className = 'empty'
  const list = document.createElement('ul')
  root.append(head, form, error, empty, list)

  let editing: string | null = null
  let editingVersion: number | null = null
  let confirmingDeleteId: string | null = null
  let lastItems: readonly PetTodoItem[] = []
  let loaded = false
  let loadFailed = false
  let errorRenderer: ((copy: PetTodoCopy) => string) | null = null
  let disposed = false
  let busy = false
  let generation = 0
  let reads = 0
  const canRender = (readGeneration = generation): boolean => !disposed && readGeneration === generation

  const syncStaticCopy = (): PetTodoCopy => {
    const copy = activeCopy()
    heading.textContent = copy.heading
    closeBtn.setAttribute('aria-label', copy.closeAria)
    closeBtn.title = copy.closeAria
    text.setAttribute('aria-label', copy.textLabel)
    text.placeholder = copy.textPlaceholder
    due.setAttribute('aria-label', copy.dueLabel)
    submit.textContent = editing === null ? copy.add : copy.save
    cancel.textContent = copy.cancelEdit
    rebase.textContent = copy.rebase
    if (!loaded) empty.textContent = loadFailed ? copy.loadFailed : copy.loading
    else empty.textContent = copy.empty
    if (!error.hidden && errorRenderer !== null) error.textContent = errorRenderer(copy)
    return copy
  }
  syncStaticCopy()

  const clearError = (): void => {
    errorRenderer = null
    error.hidden = true
  }
  const showLocalizedMessage = (resolveText: (copy: PetTodoCopy) => string): void => {
    errorRenderer = resolveText
    error.textContent = resolveText(activeCopy())
    error.hidden = false
  }
  const showError = (reason: unknown): void => {
    if (!(reason instanceof Error)) {
      showLocalizedMessage(copy => copy.operationFailed)
      return
    }
    const raw = reason.message.trim().split(/\r?\n/u, 1)[0]?.trim() ?? ''
    if (raw.length === 0) {
      showLocalizedMessage(copy => copy.operationFailed)
      return
    }
    const known = Object.prototype.hasOwnProperty.call(KNOWN_HOST_ERRORS, raw)
      ? KNOWN_HOST_ERRORS[raw]
      : undefined
    if (known !== undefined) {
      showLocalizedMessage(copy => (copy === TODO_COPY.zh ? known.zh : known.en))
      return
    }
    showLocalizedMessage((copy) => {
      const isZh = copy === TODO_COPY.zh
      if (isZh) return CJK_RE.test(raw) ? raw : copy.errorWithDetail(raw)
      return CJK_RE.test(raw) ? copy.operationFailed : copy.errorWithDetail(raw)
    })
  }
  const actBtn = (action: string, label: string, onClick: () => void): HTMLButtonElement => {
    const button = document.createElement('button')
    button.type = 'button'
    button.dataset.action = action
    button.textContent = label
    button.addEventListener('click', onClick)
    return button
  }

  type TodoRowFocusTarget =
    | { readonly id: string; readonly kind: 'checkbox' }
    | { readonly id: string; readonly kind: 'action'; readonly action: string }

  const captureListFocus = (): TodoRowFocusTarget | undefined => {
    const active = root.ownerDocument.activeElement
    if (active === null || !list.contains(active)) return undefined
    const row = active.closest('li[data-todo-id]')
    const id = row?.getAttribute('data-todo-id')
    if (id === null || id === undefined) return undefined
    if (active.tagName === 'INPUT' && active.getAttribute('type') === 'checkbox') {
      return { id, kind: 'checkbox' }
    }
    const action = active.getAttribute('data-action')
    return action !== null ? { id, kind: 'action', action } : undefined
  }

  const restoreListFocus = (target: TodoRowFocusTarget | undefined): void => {
    if (target === undefined) return
    const row = Array.from(list.children).find(node => node.getAttribute('data-todo-id') === target.id)
    if (row === undefined) return
    let nextFocus: Element | null = null
    if (target.kind === 'checkbox') {
      nextFocus = row.querySelector('input[type="checkbox"]')
    } else {
      const fallbackAction = target.action === 'delete'
        ? 'confirm-delete'
        : (target.action === 'cancel-delete' || target.action === 'confirm-delete')
          ? 'delete'
          : undefined
      const byAction = (name: string): Element | null =>
        Array.from(row.querySelectorAll('button[data-action]')).find(btn => btn.getAttribute('data-action') === name) ?? null
      nextFocus = byAction(target.action) ?? (fallbackAction !== undefined ? byAction(fallbackAction) : null)
    }
    if (nextFocus !== null && 'focus' in nextFocus && typeof nextFocus.focus === 'function') {
      ;(nextFocus as HTMLElement).focus({ preventScroll: true })
    }
  }

  const reset = (): void => {
    const hadConfirm = confirmingDeleteId !== null
    editing = null
    editingVersion = null
    confirmingDeleteId = null
    form.reset()
    submit.textContent = activeCopy().add
    cancel.hidden = true
    rebase.hidden = true
    if (hadConfirm && loaded) render(lastItems)
  }
  const render = (items: readonly PetTodoItem[]): void => {
    const focusBeforeRender = captureListFocus()
    const locale = activeLocale()
    loaded = true
    loadFailed = false
    lastItems = items
    const copy = syncStaticCopy()
    list.replaceChildren()
    empty.hidden = items.length > 0
    for (const item of items) {
      const row = document.createElement('li')
      row.dataset.todoId = item.id
      const check = document.createElement('input')
      check.type = 'checkbox'
      check.checked = item.done
      check.setAttribute('aria-label', copy.completeAria(item.text))
      check.addEventListener('change', () => {
        const done = check.checked
        check.checked = item.done
        void mutate(() => callbacks.update(item.id, { done }, item.updatedAt))
      })
      const content = document.createElement('span')
      content.className = `todo-content${item.done ? ' done' : ''}`
      content.textContent = item.text
      if (item.dueAt !== null) {
        const date = document.createElement('small')
        date.textContent = copy.dueText(new Date(item.dueAt).toLocaleString(locale === 'zh' ? 'zh-CN' : 'en-US'))
        content.append(date)
      }
      if (confirmingDeleteId === item.id) {
        row.append(
          check,
          content,
          actBtn('confirm-delete', copy.confirmDelete, () => {
            confirmingDeleteId = null
            void mutate(() => callbacks.remove(item.id, item.updatedAt), () => { if (editing === item.id) reset() })
          }),
          actBtn('cancel-delete', copy.cancelDelete, () => { confirmingDeleteId = null; render(lastItems) }),
        )
      } else {
        row.append(
          check,
          content,
          actBtn('edit', copy.edit, () => {
            const hadConfirm = confirmingDeleteId !== null
            generation++
            confirmingDeleteId = null
            editing = item.id
            editingVersion = item.updatedAt
            rebase.hidden = true
            text.value = item.text
            due.value = item.dueAt === null ? '' : localDate(item.dueAt)
            submit.textContent = activeCopy().save
            cancel.hidden = false
            if (hadConfirm && loaded) render(lastItems)
            text.focus()
          }),
          actBtn('delete', copy.remove, () => { confirmingDeleteId = item.id; render(lastItems) }),
        )
      }
      list.append(row)
    }
    restoreListFocus(focusBeforeRender)
  }
  const syncLocale = (): void => {
    if (disposed) return
    if (loaded) render(lastItems)
    else syncStaticCopy()
  }
  const refresh = async (): Promise<void> => {
    syncStaticCopy()
    const current = ++generation
    reads++
    try {
      const items = await callbacks.list()
      if (canRender(current)) { clearError(); render(items) }
    } catch (reason) {
      if (canRender(current)) {
        loadFailed = true
        empty.textContent = activeCopy().loadFailed
        showError(reason)
      }
    } finally {
      reads--
    }
  }
  const setControlsDisabled = (disabled: boolean): void => {
    for (const element of root.querySelectorAll<HTMLInputElement | HTMLButtonElement>('button,input')) {
      if (element === closeBtn) continue
      element.disabled = disabled
    }
  }
  const refreshAfterFailure = async (): Promise<void> => {
    const current = ++generation
    try {
      const items = await callbacks.list()
      if (canRender(current)) render(items)
    } catch {
      if (canRender(current)) {
        const prevRenderer = errorRenderer
        const prevText = error.textContent
        showLocalizedMessage(copy => `${prevRenderer !== null ? prevRenderer(copy) : prevText} ${copy.refreshFailedSuffix}`)
      }
    }
  }
  const mutate = async (operation: () => Promise<unknown>, success?: () => void): Promise<void> => {
    if (busy || disposed) return
    const focusBeforeMutate = captureListFocus()
    generation++
    busy = true
    setControlsDisabled(true)
    clearError()
    try {
      await operation()
      if (canRender()) { success?.(); await refresh() }
    } catch (reason) {
      if (canRender()) {
        showError(reason)
        if (editing !== null) rebase.hidden = false
        await refreshAfterFailure()
      }
    } finally {
      busy = false
      if (canRender()) {
        setControlsDisabled(false)
        const active = root.ownerDocument.activeElement
        if (focusBeforeMutate !== undefined && (active === null || active === root.ownerDocument.body)) {
          restoreListFocus(focusBeforeMutate)
        }
      }
    }
  }
  form.addEventListener('submit', (event) => {
    event.preventDefault()
    const value = text.value.trim()
    if (!value) { text.focus(); return }
    if (Array.from(value).length > TODO_TEXT_MAX) {
      showLocalizedMessage(copy => copy.textTooLong(TODO_TEXT_MAX))
      text.focus()
      return
    }
    const timestamp = due.value ? new Date(due.value).getTime() : null
    if (timestamp !== null && !Number.isFinite(timestamp)) { showLocalizedMessage(copy => copy.invalidDue); return }
    const draft = { text: value, dueAt: timestamp }
    if (editing === null) void mutate(() => callbacks.add(draft), reset)
    else if (editingVersion !== null) {
      const id = editing, version = editingVersion
      void mutate(() => callbacks.update(id, draft, version), reset)
    } else showLocalizedMessage(copy => copy.reopenBeforeSave)
  })
  rebase.addEventListener('click', () => {
    void (async () => {
      const id = editing
      if (disposed || busy || id === null) return
      const generationAtStart = ++generation
      try {
        const items = await callbacks.list()
        if (!canRender(generationAtStart) || editing !== id) return
        const current = items.find(item => item.id === id)
        if (!current) throw new Error(activeCopy().deletedKeepDraft)
        editingVersion = current.updatedAt
        render(items)
        rebase.hidden = true
        showLocalizedMessage(copy => copy.versionRefreshed)
      } catch (reason) {
        if (canRender(generationAtStart) && editing === id) showError(reason)
      }
    })()
  })
  cancel.addEventListener('click', reset)
  text.addEventListener('input', () => { if (loaded) generation++ })
  due.addEventListener('input', () => { if (loaded) generation++ })
  const timer = setInterval(() => {
    if (!disposed && root.isConnected && !document.hidden && !busy && reads === 0
      && editing === null && confirmingDeleteId === null && text.value === '' && due.value === '') void refresh()
  }, 5000)
  return {
    el: root,
    refresh,
    syncLocale,
    dispose: () => { disposed = true; generation++; clearInterval(timer); root.remove() },
  }
}

function localDate(timestamp: number): string {
  const date = new Date(timestamp)
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`
}
