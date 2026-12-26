/** 个人待办界面，记录和写入均由桌宠 Host 持有。 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { Button, Checkbox, IconChecklistOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { isImeComposing } from '@deepseek-ai/dsh-client-ui-avenlo-kit/client'
import { detectDiaryLocale, translateDiary } from './companion-diary-locales.ts'
import type { MemoryKey } from './locales.ts'
import type { MemoryChangeSubscription, PersonalTodo, PersonalTodoActions } from './types.ts'
import { formatFriendlyMemoryError } from './ui-helpers.ts'
import css from './PersonalTodos.module.css'

/** Maximum to-do text length in Unicode code points across client and Host. */
export const TODO_TEXT_MAX = 200

interface Props {
  active: boolean
  t: (key: MemoryKey) => string
  actions?: PersonalTodoActions
  refreshKey?: number
  subscribeChanges?: MemoryChangeSubscription | undefined
}
type Translate = Props['t']
function localDate(value: number): string {
  const date = new Date(value), pad = (n: number) => String(n).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`
}

function endOfLocalDayMs(nowMs: number): number {
  const now = new Date(nowMs)
  return new Date(now.getFullYear(), now.getMonth(), now.getDate(), 23, 59, 59, 999).getTime()
}

function pendingTodoBucket(dueAt: number | null, nowMs: number, endTodayMs: number): 0 | 1 | 2 | 3 {
  if (dueAt === null) return 3
  if (dueAt < nowMs) return 0
  if (dueAt <= endTodayMs) return 1
  return 2
}

/** Sort pending todos deterministically: overdue (oldest first) > due today > future (soonest first) > no due date. */
export function sortPendingTodos(items: readonly PersonalTodo[], nowMs: number = Date.now()): readonly PersonalTodo[] {
  const endTodayMs = endOfLocalDayMs(nowMs)
  return items.slice().sort((a, b) => {
    const bucketDiff = pendingTodoBucket(a.dueAt, nowMs, endTodayMs) - pendingTodoBucket(b.dueAt, nowMs, endTodayMs)
    if (bucketDiff !== 0) return bucketDiff
    if (a.dueAt !== null && b.dueAt !== null && a.dueAt !== b.dueAt) {
      return a.dueAt - b.dueAt
    }
    return 0
  })
}

function TodoRow({
  item, t, busy, editing, overdue, confirmingDelete, onToggle, onEdit, onRequestRemove, onCancelRemove, onConfirmRemove,
}: {
  item: PersonalTodo
  t: Translate
  busy: boolean
  editing: boolean
  overdue: boolean
  confirmingDelete: boolean
  onToggle: (item: PersonalTodo, done: boolean) => void
  onEdit: (item: PersonalTodo) => void
  onRequestRemove: (id: string) => void
  onCancelRemove: () => void
  onConfirmRemove: (item: PersonalTodo) => void
}) {
  const handleToggle = useCallback((done: boolean) => { onToggle(item, done) }, [item, onToggle])
  const handleEdit = useCallback(() => { onEdit(item) }, [item, onEdit])
  const handleRequestRemove = useCallback(() => { onRequestRemove(item.id) }, [item.id, onRequestRemove])
  const handleConfirmRemove = useCallback(() => { onConfirmRemove(item) }, [item, onConfirmRemove])
  const dueAt = item.dueAt
  const due = dueAt === null ? null : new Date(dueAt).toLocaleString()
  const dueLabel = t('todoDue')
  const dueText = due === null ? null : (/[\u4e00-\u9fff]/.test(dueLabel) ? `${dueLabel}：${due}` : `${dueLabel}: ${due}`)
  return <li className={css.row} data-done={item.done} data-editing={editing} data-overdue={overdue ? 'true' : undefined}>
    <Checkbox
      className={css.check}
      checked={item.done}
      disabled={busy}
      label={item.text}
      onChange={handleToggle}
    />
    <div className={css.rowMeta}>
      {dueAt !== null && due !== null && dueText !== null && (
        <span
          role="note"
          className={css.dueChip}
          data-overdue={overdue}
          aria-label={dueText}
          title={dueText}
        >
          {due}
        </span>
      )}
      <div className={css.rowActions}>
        <Button size="sm" variant="ghost" className={css.compactAction} disabled={busy} onClick={handleEdit}>{t('todoEdit')}</Button>
        {confirmingDelete ? <>
          <Button size="sm" variant="ghost" className={`${css.compactAction} ${css.dangerAction}`} disabled={busy} onClick={handleConfirmRemove}>{t('confirmRemove')}</Button>
          <Button size="sm" variant="ghost" className={css.compactAction} disabled={busy} onClick={onCancelRemove}>{t('cancelSettings')}</Button>
        </> : <Button size="sm" variant="ghost" className={`${css.compactAction} ${css.dangerAction}`} disabled={busy} onClick={handleRequestRemove}>{t('todoDelete')}</Button>}
      </div>
    </div>
  </li>
}

/** @param props 待办 Host 回调与页面可见状态。 @returns 同一份个人待办的用户界面。 */
export function PersonalTodos({ active, t, actions, refreshKey, subscribeChanges }: Props) {
  const [items, setItems] = useState<readonly PersonalTodo[]>([])
  const [state, setState] = useState<'loading' | 'ready' | 'unavailable' | 'error'>('loading')
  const [text, setText] = useState(''), [due, setDue] = useState(''), [editing, setEditing] = useState<string | null>(null)
  const [duePickerOpen, setDuePickerOpen] = useState(false)
  const [editingVersion, setEditingVersion] = useState<number | null>(null)
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null)
  const [busy, setBusy] = useState(false), [revision, setRevision] = useState(0)
  const [writeError, setWriteError] = useState<string | null>(null)
  const composingRef = useRef(false)
  const shouldRebase = useRef(false)
  const editingRef = useRef<string | null>(null)
  editingRef.current = editing
  const drafting = editing !== null || text !== '' || due !== ''
  const draftingRef = useRef(false)
  draftingRef.current = drafting
  const pendingPollRef = useRef<AbortController | null>(null)
  const write = useRef<AbortController | null>(null)
  const tRef = useRef(t)
  tRef.current = t

  const applyLoadedList = useCallback((value: readonly PersonalTodo[]) => {
    setItems(value)
    setState('ready')
    const currentEditing = editingRef.current
    if (currentEditing !== null) {
      const current = value.find(item => item.id === currentEditing)
      if (current === undefined) {
        setWriteError(tRef.current('todoGone'))
        setEditingVersion(null)
      } else if (shouldRebase.current) {
        setEditingVersion(current.updatedAt)
      }
    }
    shouldRebase.current = false
  }, [])

  useEffect(() => {
    void revision
    void refreshKey
    if (!active) return
    if (!actions || !actions.available()) { setState('unavailable'); return }
    if (write.current !== null) return
    const controller = new AbortController()
    void actions.list(controller.signal).then((value) => {
      if (controller.signal.aborted || write.current !== null) return
      applyLoadedList(value)
    }, () => { if (!controller.signal.aborted) setState('error') })
    return () => { controller.abort() }
  }, [active, actions, revision, refreshKey, applyLoadedList])
  useEffect(() => {
    void actions
    setBusy(false)
    return () => { write.current?.abort(); write.current = null }
  }, [actions])
  useEffect(() => {
    if (!active || subscribeChanges === undefined || !actions || !actions.available()) return
    const subController = new AbortController()
    let debounceTimer: ReturnType<typeof setTimeout> | null = null
    let syncController: AbortController | null = null
    const triggerSync = (): void => {
      if (subController.signal.aborted || write.current !== null) return
      syncController?.abort()
      const controller = new AbortController()
      syncController = controller
      void actions.list(controller.signal).then((value) => {
        if (controller.signal.aborted || subController.signal.aborted || write.current !== null) return
        applyLoadedList(value)
      }, () => {
        if (!controller.signal.aborted && !subController.signal.aborted) setState('error')
      }).finally(() => {
        if (syncController === controller) syncController = null
      })
    }
    subscribeChanges(() => {
      if (subController.signal.aborted) return
      if (debounceTimer !== null) clearTimeout(debounceTimer)
      debounceTimer = setTimeout(() => {
        debounceTimer = null
        triggerSync()
      }, 100)
    }, subController.signal)
    return () => {
      if (debounceTimer !== null) clearTimeout(debounceTimer)
      syncController?.abort()
      syncController = null
      subController.abort()
    }
  }, [active, actions, subscribeChanges, applyLoadedList])
  useEffect(() => {
    if (!drafting) return
    pendingPollRef.current?.abort()
    pendingPollRef.current = null
  }, [drafting])
  useEffect(() => {
    void revision
    void refreshKey
    if (!active || !actions || state !== 'ready' || busy) return
    const timer = setInterval(() => {
      if (document.hidden || pendingPollRef.current !== null || write.current !== null || draftingRef.current) return
      const controller = new AbortController()
      pendingPollRef.current = controller
      void actions.list(controller.signal).then((value) => {
        if (!controller.signal.aborted && write.current === null && !draftingRef.current) applyLoadedList(value)
      }, () => { if (!controller.signal.aborted) setState('error') })
        .finally(() => { if (pendingPollRef.current === controller) pendingPollRef.current = null })
    }, 5000)
    return () => {
      clearInterval(timer)
      pendingPollRef.current?.abort()
      pendingPollRef.current = null
    }
  }, [active, actions, state, busy, revision, refreshKey, applyLoadedList])
  const perform = useCallback(async (task: (signal: AbortSignal) => Promise<void>, reset = false): Promise<void> => {
    if (!actions || write.current !== null) return
    const controller = new AbortController(); write.current = controller; setBusy(true); setWriteError(null)
    try {
      await task(controller.signal)
      if (!controller.signal.aborted) {
        if (reset) { setText(''); setDue(''); setDuePickerOpen(false); setEditing(null); setEditingVersion(null) }
      }
    } catch (error) {
      if (!controller.signal.aborted) setWriteError(formatFriendlyMemoryError(error, tRef.current('todoFailure')))
    } finally {
      if (write.current === controller) {
        write.current = null
        setBusy(false)
        setRevision(value => value + 1)
      }
    }
  }, [actions])
  const handleToggleTodo = useCallback((item: PersonalTodo, value: boolean) => {
    if (actions) void perform(signal => actions.update(item.id, { done: value }, item.updatedAt, signal))
  }, [actions, perform])
  const handleEditTodo = useCallback((item: PersonalTodo) => {
    setConfirmDeleteId(null)
    setEditing(item.id)
    setEditingVersion(item.updatedAt)
    setText(item.text)
    setDue(item.dueAt === null ? '' : localDate(item.dueAt))
  }, [])
  const handleRequestRemove = useCallback((id: string) => { setConfirmDeleteId(id) }, [])
  const handleCancelRemove = useCallback(() => { setConfirmDeleteId(null) }, [])
  const handleConfirmRemove = useCallback((item: PersonalTodo) => {
    setConfirmDeleteId(null)
    if (actions) void perform(signal => actions.remove(item.id, item.updatedAt, signal), editingRef.current === item.id)
  }, [actions, perform])
  const handleRetryLoad = useCallback(() => {
    shouldRebase.current = true
    setWriteError(null)
    setRevision(value => value + 1)
  }, [])
  const handleDismissWriteError = useCallback(() => { setWriteError(null) }, [])
  const handleCancelEdit = useCallback(() => {
    setEditing(null)
    setEditingVersion(null)
    setText('')
    setDue('')
    setDuePickerOpen(false)
    setWriteError(null)
  }, [])
  if (!active) return null
  if (state === 'unavailable') return <section className={css.card}><p role="status" className={css.status}>{t('todoUnavailable')}</p></section>
  const nowMs = Date.now()
  const diaryLocale = detectDiaryLocale(t('close'))
  const pending = sortPendingTodos(items.filter(item => !item.done), nowMs)
  const overdueCount = pending.filter(item => item.dueAt !== null && item.dueAt < nowMs).length
  const done = items.filter(item => item.done)
  const row = (item: PersonalTodo) => (
    <TodoRow
      key={item.id}
      item={item}
      t={t}
      busy={busy || state !== 'ready'}
      editing={editing === item.id}
      overdue={!item.done && item.dueAt !== null && item.dueAt < nowMs}
      confirmingDelete={confirmDeleteId === item.id}
      onToggle={handleToggleTodo}
      onEdit={handleEditTodo}
      onRequestRemove={handleRequestRemove}
      onCancelRemove={handleCancelRemove}
      onConfirmRemove={handleConfirmRemove}
    />
  )
  const clean = text.trim()
  const tooLong = Array.from(clean).length > TODO_TEXT_MAX
  const dueAt = due ? new Date(due).getTime() : null
  const invalid = clean === '' || tooLong || (dueAt !== null && !Number.isFinite(dueAt)) || (editing !== null && editingVersion === null)
  const showDueInput = duePickerOpen || due !== '' || editing !== null
  return <section className={css.workspace} aria-label={t('todoTab')}>
    <h2 className={css.srOnly}>{t('todoTab')}</h2>
    {(state === 'error' || writeError !== null) && <div className={css.alert} role="alert">
      <div><strong>{t('todoFailure')}</strong><p>{writeError ?? t('todoConflictHint')}</p></div>
      <div className={css.composerActions}>
        <Button size="sm" variant="outline" disabled={busy} onClick={handleRetryLoad}>{t('retry')}</Button>
        {writeError !== null && state !== 'error' && (
          <Button size="sm" variant="ghost" disabled={busy} onClick={handleDismissWriteError}>{t('close')}</Button>
        )}
      </div>
    </div>}
    <form className={css.composer} onSubmit={(event) => {
      event.preventDefault()
      if (composingRef.current || invalid || !actions || state !== 'ready') return
      if (editing === null) void perform(signal => actions.add({ text: clean, dueAt }, signal), true)
      else if (editingVersion !== null) {
        void perform(signal => actions.update(editing, { text: clean, dueAt }, editingVersion, signal), true)
      }
    }}>
      <label className={css.field}>
        <span className={css.srOnly}>{t('todoText')}</span>
        <input
          className={css.quickInput}
          placeholder={t('todoQuickPlaceholder')}
          value={text}
          aria-invalid={tooLong || undefined}
          onCompositionStart={() => { composingRef.current = true }}
          onCompositionEnd={() => { composingRef.current = false }}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && isImeComposing(event)) {
              event.preventDefault()
            }
          }}
          onChange={(event) => { setText(event.currentTarget.value) }}
          required
        />
      </label>
      {showDueInput ? (
        <label className={`${css.field} ${css.dueField}`}>
          <span className={css.srOnly}>{t('todoDue')}</span>
          <input
            className={`${css.input} ${css.dateInput}`}
            type="datetime-local"
            title={t('todoDue')}
            value={due}
            onChange={(event) => { setDue(event.currentTarget.value) }}
          />
        </label>
      ) : (
        <button
          type="button"
          className={css.dueTrigger}
          disabled={busy || state !== 'ready'}
          onClick={() => { setDuePickerOpen(true) }}
        >
          {t('todoDue')}
        </button>
      )}
      <div className={css.composerActions}>
        <Button
          type="submit"
          size="sm"
          variant="outline"
          className={css.submitBtn}
          disabled={invalid || busy || state !== 'ready'}
          title={clean === '' ? t('todoInputRequiredHint') : tooLong ? t('todoTooLong').replace('{count}', String(TODO_TEXT_MAX)) : undefined}
        >
          {t(editing === null ? 'todoAdd' : 'todoSave')}
        </Button>
        {editing !== null && <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={handleCancelEdit}>{t('cancel')}</Button>}
      </div>
    </form>
    {tooLong && <p className={css.status} role="alert">{t('todoTooLong').replace('{count}', String(TODO_TEXT_MAX))}</p>}
    {state === 'loading' && <p role="status" className={css.status}>{t('loading')}</p>}
    {state === 'ready' && items.length === 0 && <div className={css.empty}>
      <span aria-hidden="true"><IconChecklistOutlineRegular size={26} /></span>
      <p>{t('todoEmpty')}</p></div>}
    {pending.length > 0 && <section className={css.group} aria-label={t('lifePending')}>
      <div className={css.groupHeader}>
        <span className={css.groupTitleMeta}>
          <span className={css.groupLabel}>{t('lifePending')}</span>
          {overdueCount > 0 && (
            <span className={css.overdueBadge} data-avenlo-todo-overdue-badge="">
              {translateDiary(diaryLocale, 'todoOverdueCount', { count: overdueCount })}
            </span>
          )}
        </span>
        <span className={css.groupCount}>{pending.length}</span>
      </div>
      <ul className={css.list}>{pending.map(row)}</ul>
    </section>}
    {done.length > 0 && <section className={css.group} aria-label={t('lifeDone')}>
      <div className={css.groupHeader}><span className={css.groupLabel}>{t('lifeDone')}</span><span className={css.groupCount}>{done.length}</span></div>
      <ul className={css.list}>{done.map(row)}</ul>
    </section>}
  </section>
}
