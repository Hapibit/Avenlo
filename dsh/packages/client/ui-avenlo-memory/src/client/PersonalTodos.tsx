/** 个人待办界面，记录和写入均由桌宠 Host 持有。 */
import { useEffect, useRef, useState } from 'react'
import { Button, isImeComposing } from '@deepseek-ai/dsh-client-ui-primitives'
import { TODO_TEXT_MAX } from '@deepseek-ai/dsh-avenlo-pet/todo-constraints'
import type { MemoryKey } from './locales.ts'
import type { PersonalTodo, PersonalTodoActions } from './types.ts'
import { formatFriendlyMemoryError } from './ui-helpers.ts'
import css from './PersonalTodos.module.css'

interface Props { active: boolean; t: (key: MemoryKey) => string; actions?: PersonalTodoActions; refreshKey?: number }
type Translate = Props['t']
function localDate(value: number): string {
  const date = new Date(value), pad = (n: number) => String(n).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`
}

function TodoRow({ item, t, busy, editing, confirmingDelete, onToggle, onEdit, onRequestRemove, onCancelRemove, onConfirmRemove }: {
  item: PersonalTodo
  t: Translate
  busy: boolean
  editing: boolean
  confirmingDelete: boolean
  onToggle: (done: boolean) => void
  onEdit: () => void
  onRequestRemove: () => void
  onCancelRemove: () => void
  onConfirmRemove: () => void
}) {
  const dueAt = item.dueAt
  const due = dueAt === null ? null : new Date(dueAt).toLocaleString()
  return <li className={css.row} data-done={item.done} data-editing={editing}>
    <label className={css.check}>
      <input type="checkbox" aria-label={`${t('todoComplete')}：${item.text}`} checked={item.done} disabled={busy}
        onChange={(event) => { onToggle(event.currentTarget.checked) }} />
      <span className={css.text}>{item.text}</span>
    </label>
    <div className={css.rowMeta}>
      {dueAt !== null && due !== null && (
        <span
          role="note"
          className={css.dueChip}
          data-overdue={!item.done && dueAt < Date.now()}
          aria-label={`${t('todoDue')}：${due}`}
          title={`${t('todoDue')}：${due}`}
        >
          {due}
        </span>
      )}
      <div className={css.rowActions}>
        <Button size="sm" variant="ghost" className={css.compactAction} disabled={busy} onClick={onEdit}>{t('todoEdit')}</Button>
        {confirmingDelete ? <>
          <Button size="sm" variant="ghost" className={`${css.compactAction} ${css.dangerAction}`} disabled={busy} onClick={onConfirmRemove}>{t('confirmRemove')}</Button>
          <Button size="sm" variant="ghost" className={css.compactAction} disabled={busy} onClick={onCancelRemove}>{t('cancelSettings')}</Button>
        </> : <Button size="sm" variant="ghost" className={`${css.compactAction} ${css.dangerAction}`} disabled={busy} onClick={onRequestRemove}>{t('todoDelete')}</Button>}
      </div>
    </div>
  </li>
}

/** @param props 待办 Host 回调与页面可见状态。 @returns 同一份个人待办的用户界面。 */
export function PersonalTodos({ active, t, actions, refreshKey }: Props) {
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
  const draftActive = editing !== null || text !== '' || due !== ''
  const draftActiveRef = useRef(false)
  draftActiveRef.current = draftActive
  const pendingPollRef = useRef<AbortController | null>(null)
  const write = useRef<AbortController | null>(null)
  useEffect(() => {
    void revision
    void refreshKey
    if (!active) return
    if (!actions || !actions.available()) { setState('unavailable'); return }
    if (write.current !== null) return
    const controller = new AbortController()
    void actions.list(controller.signal).then((value) => {
      if (controller.signal.aborted || write.current !== null) return
      setItems(value)
      setState('ready')
      const currentEditing = editingRef.current
      if (currentEditing !== null) {
        const current = value.find(item => item.id === currentEditing)
        if (current === undefined) {
          setWriteError(t('todoGone'))
          setEditingVersion(null)
        } else if (shouldRebase.current) setEditingVersion(current.updatedAt)
      }
      shouldRebase.current = false
    }, () => { if (!controller.signal.aborted) setState('error') })
    return () => { controller.abort() }
  }, [active, actions, revision, refreshKey, t])
  useEffect(() => {
    void actions
    setBusy(false)
    return () => { write.current?.abort(); write.current = null }
  }, [actions])
  useEffect(() => {
    if (!draftActive) return
    pendingPollRef.current?.abort()
    pendingPollRef.current = null
  }, [draftActive])
  useEffect(() => {
    void revision
    void refreshKey
    if (!active || !actions || state !== 'ready' || busy) return
    const timer = setInterval(() => {
      if (document.hidden || pendingPollRef.current !== null || draftActiveRef.current) return
      const controller = new AbortController()
      pendingPollRef.current = controller
      void actions.list(controller.signal).then((value) => {
        if (!controller.signal.aborted && !draftActiveRef.current && write.current === null) setItems(value)
      }, () => { if (!controller.signal.aborted && !draftActiveRef.current) setState('error') })
        .finally(() => { if (pendingPollRef.current === controller) pendingPollRef.current = null })
    }, 5000)
    return () => {
      clearInterval(timer)
      pendingPollRef.current?.abort()
      pendingPollRef.current = null
    }
  }, [active, actions, state, busy, revision, refreshKey])
  const perform = async (task: (signal: AbortSignal) => Promise<void>, reset = false): Promise<void> => {
    if (!actions || write.current !== null) return
    const controller = new AbortController(); write.current = controller; setBusy(true); setWriteError(null)
    try {
      await task(controller.signal)
      if (!controller.signal.aborted) {
        if (reset) { setText(''); setDue(''); setDuePickerOpen(false); setEditing(null); setEditingVersion(null) }
      }
    } catch (error) {
      if (!controller.signal.aborted) setWriteError(formatFriendlyMemoryError(error, t('todoFailure')))
    } finally {
      if (write.current === controller) {
        write.current = null
        setBusy(false)
        setRevision(value => value + 1)
      }
    }
  }
  if (!active) return null
  if (state === 'unavailable') return <section className={css.card}><p role="status" className={css.status}>{t('todoUnavailable')}</p></section>
  const pending = items.filter(item => !item.done)
  const done = items.filter(item => item.done)
  const toggle = (item: PersonalTodo, value: boolean) => {
    if (actions) void perform(signal => actions.update(item.id, { done: value }, item.updatedAt, signal))
  }
  const edit = (item: PersonalTodo) => { setEditing(item.id); setEditingVersion(item.updatedAt); setText(item.text); setDue(item.dueAt === null ? '' : localDate(item.dueAt)) }
  const removeItem = (item: PersonalTodo) => {
    setConfirmDeleteId(null)
    if (actions) void perform(signal => actions.remove(item.id, item.updatedAt, signal), editing === item.id)
  }
  const row = (item: PersonalTodo) => <TodoRow key={item.id} item={item} t={t} busy={busy || state !== 'ready'} editing={editing === item.id}
    confirmingDelete={confirmDeleteId === item.id}
    onToggle={(value) => { toggle(item, value) }} onEdit={() => { setConfirmDeleteId(null); edit(item) }}
    onRequestRemove={() => { setConfirmDeleteId(item.id) }}
    onCancelRemove={() => { setConfirmDeleteId(null) }}
    onConfirmRemove={() => { removeItem(item) }} />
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
        <Button size="sm" variant="outline" disabled={busy} onClick={() => { shouldRebase.current = true; setWriteError(null); setRevision(value => value + 1) }}>{t('retry')}</Button>
        {writeError !== null && state !== 'error' && (
          <Button size="sm" variant="ghost" disabled={busy} onClick={() => { setWriteError(null) }}>{t('close')}</Button>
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
        {editing !== null && <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => { setEditing(null); setEditingVersion(null); setText(''); setDue(''); setDuePickerOpen(false); setWriteError(null) }}>{t('cancel')}</Button>}
      </div>
    </form>
    {tooLong && <p className={css.status} role="alert">{t('todoTooLong').replace('{count}', String(TODO_TEXT_MAX))}</p>}
    {state === 'loading' && <p role="status" className={css.status}>{t('loading')}</p>}
    {state === 'ready' && items.length === 0 && <div className={css.empty}><p>{t('todoEmpty')}</p></div>}
    {pending.length > 0 && <section className={css.group} aria-label={t('lifePending')}>
      <div className={css.groupHeader}><span className={css.groupLabel}>{t('lifePending')}</span><span className={css.groupCount}>{pending.length}</span></div>
      <ul className={css.list}>{pending.map(row)}</ul>
    </section>}
    {done.length > 0 && <section className={css.group} aria-label={t('lifeDone')}>
      <div className={css.groupHeader}><span className={css.groupLabel}>{t('lifeDone')}</span><span className={css.groupCount}>{done.length}</span></div>
      <ul className={css.list}>{done.map(row)}</ul>
    </section>}
  </section>
}
