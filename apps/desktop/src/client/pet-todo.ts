/** 桌宠个人待办面板，数据由宿主回调提供。 */
import { TODO_TEXT_MAX } from '@deepseek-ai/dsh-avenlo-pet/todo-constraints'

export interface PetTodoItem { id: string; text: string; done: boolean; dueAt: number | null; updatedAt: number }
/** 创建或修改待办的字段。 */
export interface PetTodoDraft { text: string; dueAt: number | null }
/** 宿主负责存储，并在失败时拒绝 Promise。 */
export interface PetTodoCallbacks {
  list: () => Promise<readonly PetTodoItem[]>
  add: (draft: PetTodoDraft) => Promise<unknown>
  update: (id: string, patch: Partial<PetTodoDraft & { done: boolean }>, expectedUpdatedAt: number) => Promise<unknown>
  remove: (id: string, expectedUpdatedAt: number) => Promise<unknown>
}
/** 可挂载面板及其生命周期。 */
export interface PetTodoPanel { el: HTMLElement; refresh: () => Promise<void>; dispose: () => void }

/** 创建个人待办面板；调用方挂载元素并在关闭时清理。
 * @param callbacks - 宿主待办读写方法。
 * @returns 面板元素、刷新及清理方法。
 */
export function createPetTodoPanel(callbacks: PetTodoCallbacks): PetTodoPanel {
  const root = document.createElement('section')
  root.className = 'pet-todo-panel'
  root.innerHTML = `
    <h3>个人待办</h3>
    <form>
      <input name="text" aria-label="待办内容" placeholder="添加一件待办" required>
      <input name="due" aria-label="截止时间" type="datetime-local">
      <div class="actions">
        <button type="submit">添加</button>
        <button type="button" data-action="cancel" hidden>取消编辑</button>
        <button type="button" data-action="rebase" hidden>刷新版本，保留草稿</button>
      </div>
    </form>
    <p class="error" role="alert" hidden></p><p class="empty">加载中…</p><ul></ul>`
  const form = root.querySelector('form')
  const text = root.querySelector<HTMLInputElement>('[name=text]')
  const due = root.querySelector<HTMLInputElement>('[name=due]')
  const submit = root.querySelector<HTMLButtonElement>('[type=submit]')
  const cancel = root.querySelector<HTMLButtonElement>('[data-action=cancel]')
  const rebase = root.querySelector<HTMLButtonElement>('[data-action=rebase]')
  const error = root.querySelector<HTMLElement>('.error')
  const empty = root.querySelector<HTMLElement>('.empty')
  const list = root.querySelector('ul')
  if (!form || !text || !due || !submit || !cancel || !rebase || !error || !empty || !list) {
    throw new Error('Pet todo panel markup is incomplete')
  }
  let editing: string | null = null
  let editingVersion: number | null = null
  let confirmingDeleteId: string | null = null
  let lastItems: readonly PetTodoItem[] = []
  let loaded = false
  let disposed = false
  let busy = false
  let generation = 0
  let reads = 0
  const canRender = (readGeneration = generation): boolean => !disposed && readGeneration === generation
  const showMessage = (message: string): void => {
    error.textContent = message
    error.hidden = false
  }
  const showError = (reason: unknown): void => {
    showMessage(reason instanceof Error ? reason.message : '操作失败，请重试')
  }
  const reset = (): void => {
    const hadConfirm = confirmingDeleteId !== null
    editing = null; editingVersion = null; confirmingDeleteId = null; form.reset(); submit.textContent = '添加'; cancel.hidden = true; rebase.hidden = true
    if (hadConfirm && loaded) render(lastItems)
  }
  const render = (items: readonly PetTodoItem[]): void => {
    loaded = true
    lastItems = items
    list.replaceChildren()
    empty.hidden = items.length > 0
    empty.textContent = '还没有待办'
    for (const item of items) {
      const row = document.createElement('li')
      const check = document.createElement('input'); check.type = 'checkbox'; check.checked = item.done; check.setAttribute('aria-label', `完成 ${item.text}`)
      check.addEventListener('change', () => {
        const done = check.checked
        check.checked = item.done
        void mutate(() => callbacks.update(item.id, { done }, item.updatedAt))
      })
      const content = document.createElement('span'); content.className = `todo-content${item.done ? ' done' : ''}`; content.textContent = item.text
      if (item.dueAt !== null) { const date = document.createElement('small'); date.textContent = `截止：${new Date(item.dueAt).toLocaleString()}`; content.append(date) }
      const edit = document.createElement('button'); edit.type = 'button'; edit.dataset.action = 'edit'; edit.textContent = '编辑'
      edit.addEventListener('click', () => {
        const hadConfirm = confirmingDeleteId !== null
        generation++; confirmingDeleteId = null; editing = item.id; editingVersion = item.updatedAt; rebase.hidden = true; text.value = item.text; due.value = item.dueAt === null ? '' : localDate(item.dueAt); submit.textContent = '保存'; cancel.hidden = false
        if (hadConfirm && loaded) render(lastItems)
        text.focus()
      })
      if (confirmingDeleteId === item.id) {
        const confirmRemove = document.createElement('button')
        confirmRemove.type = 'button'
        confirmRemove.dataset.action = 'confirm-delete'
        confirmRemove.textContent = '确认删除'
        confirmRemove.addEventListener('click', () => {
          confirmingDeleteId = null
          void mutate(() => callbacks.remove(item.id, item.updatedAt), () => { if (editing === item.id) reset() })
        })
        const cancelRemove = document.createElement('button')
        cancelRemove.type = 'button'
        cancelRemove.dataset.action = 'cancel-delete'
        cancelRemove.textContent = '取消'
        cancelRemove.addEventListener('click', () => {
          confirmingDeleteId = null
          render(lastItems)
        })
        row.append(check, content, confirmRemove, cancelRemove)
      } else {
        const remove = document.createElement('button'); remove.type = 'button'; remove.dataset.action = 'delete'; remove.textContent = '删除'
        remove.addEventListener('click', () => {
          confirmingDeleteId = item.id
          render(lastItems)
        })
        row.append(check, content, edit, remove)
      }
      list.append(row)
    }
  }
  const refresh = async (): Promise<void> => {
    const current = ++generation
    reads++
    try {
      const items = await callbacks.list()
      if (canRender(current)) { error.hidden = true; render(items) }
    } catch (reason) {
      if (canRender(current)) { empty.textContent = '加载失败'; showError(reason) }
    }
    finally { reads-- }
  }
  const setControlsDisabled = (disabled: boolean): void => {
    for (const element of root.querySelectorAll<HTMLInputElement | HTMLButtonElement>('button,input')) element.disabled = disabled
  }
  const mutate = async (operation: () => Promise<unknown>, success?: () => void): Promise<void> => {
    if (busy || disposed) return
    generation++
    busy = true
    setControlsDisabled(true)
    error.hidden = true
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
      if (canRender()) setControlsDisabled(false)
    }
  }
  const refreshAfterFailure = async (): Promise<void> => {
    const current = ++generation
    try {
      const items = await callbacks.list()
      if (canRender(current)) render(items)
    } catch {
      if (canRender(current)) {
        showMessage(`${error.textContent} 刷新待办失败，列表可能已过期。`)
      }
    }
  }
  form.addEventListener('submit', (event) => {
    event.preventDefault()
    const value = text.value.trim()
    if (!value) { text.focus(); return }
    if (Array.from(value).length > TODO_TEXT_MAX) {
      showMessage(`待办内容最多 ${TODO_TEXT_MAX} 个字符。`)
      text.focus()
      return
    }
    const timestamp = due.value ? new Date(due.value).getTime() : null
    if (timestamp !== null && !Number.isFinite(timestamp)) { showMessage('截止时间无效'); return }
    const draft = { text: value, dueAt: timestamp }
    const id = editing, version = editingVersion
    if (id === null) void mutate(() => callbacks.add(draft), reset)
    else if (version !== null) void mutate(() => callbacks.update(id, draft, version), reset)
    else showMessage('请重新打开这条待办再保存')
  })
  rebase.addEventListener('click', () => { void (async () => {
    const id = editing
    if (disposed || busy || id === null) return
    const generationAtStart = ++generation
    try {
      const items = await callbacks.list()
      if (!canRender(generationAtStart) || editing !== id) return
      const current = items.find(item => item.id === id)
      if (!current) throw new Error('待办已删除，请保留草稿并新建')
      editingVersion = current.updatedAt; render(items); rebase.hidden = true
      error.textContent = '已刷新版本，请核对列表与草稿后再保存。'; error.hidden = false
    } catch (reason) {
      if (canRender(generationAtStart) && editing === id) showError(reason)
    }
  })() })
  cancel.addEventListener('click', reset)
  text.addEventListener('input', () => { if (loaded) generation++ })
  due.addEventListener('input', () => { if (loaded) generation++ })
  const timer = setInterval(() => {
    if (!disposed && root.isConnected && !document.hidden && !busy && reads === 0
      && editing === null && confirmingDeleteId === null && text.value === '' && due.value === '') void refresh()
  }, 5000)
  return { el: root, refresh, dispose: () => { disposed = true; generation++; clearInterval(timer); root.remove() } }
}

function localDate(timestamp: number): string {
  const date = new Date(timestamp)
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`
}
