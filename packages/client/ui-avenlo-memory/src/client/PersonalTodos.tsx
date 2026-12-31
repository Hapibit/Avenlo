/** 个人待办界面，记录和写入均由桌宠 Host 持有。 */
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Button, Checkbox, IconChecklistOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { isImeComposing, useAvenloVirtualizer } from '@deepseek-ai/dsh-client-ui-avenlo-kit/client'
import { resolveDiaryLocale, translateDiary } from './companion-diary-locales.ts'
import type { MemoryKey } from './locales.ts'
import type { MemoryChangeSubscription, PersonalTodo, PersonalTodoActions } from './types.ts'
import { formatFriendlyMemoryError } from './ui-helpers.ts'
import css from './PersonalTodos.module.css'

/** Maximum to-do text length in Unicode code points across client and Host. */
export const TODO_TEXT_MAX = 200

interface Props {
  active: boolean
  locale?: string | undefined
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

const EMPTY_KEEP_MOUNTED_INDICES: readonly number[] = []
const TODO_VIRTUAL_THRESHOLD = 40
const TODO_ESTIMATED_ROW_HEIGHT = 48
const TODO_VIRTUAL_OVERSCAN = 8
const TODO_INITIAL_VIEWPORT_HEIGHT = 600

const TODO_DUE_FORMATTER = new Intl.DateTimeFormat(undefined, {
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
})

const TODO_DUE_WITH_YEAR_FORMATTER = new Intl.DateTimeFormat(undefined, {
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
})

function formatTodoDue(dueAt: number, nowMs: number): string {
  const target = new Date(dueAt)
  return target.getFullYear() === new Date(nowMs).getFullYear()
    ? TODO_DUE_FORMATTER.format(target)
    : TODO_DUE_WITH_YEAR_FORMATTER.format(target)
}

const TodoRow = memo(function TodoRow({
  item, t, busy, editing, overdue, nowMs, confirmingDelete, virtualTop, virtualIndex, measureElement,
  onToggle, onEdit, onRequestRemove, onCancelRemove, onConfirmRemove,
}: {
  item: PersonalTodo
  t: Translate
  busy: boolean
  editing: boolean
  overdue: boolean
  nowMs: number
  confirmingDelete: boolean
  virtualTop?: number | undefined
  virtualIndex?: number | undefined
  measureElement?: ((node: Element | null) => void) | undefined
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
  const virtualStyle = useMemo(
    () => (virtualTop === undefined
      ? undefined
      : { position: 'absolute' as const, top: 0, left: 0, width: '100%', transform: `translateY(${String(virtualTop)}px)` }),
    [virtualTop],
  )
  const dueAt = item.dueAt
  const due = dueAt === null ? null : formatTodoDue(dueAt, nowMs)
  const dueLabel = t('todoDue')
  const dueText = due === null ? null : (/[\u4e00-\u9fff]/.test(dueLabel) ? `${dueLabel}：${due}` : `${dueLabel}: ${due}`)
  return <li
    ref={measureElement}
    data-index={virtualIndex}
    style={virtualStyle}
    className={virtualTop === undefined ? css.row : `${css.row} ${css.virtualRow}`}
    data-done={item.done}
    data-editing={editing}
    data-overdue={overdue ? 'true' : undefined}
  >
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
})

/** @param props 待办 Host 回调与页面可见状态。 @returns 同一份个人待办的用户界面。 */
export function PersonalTodos({ active, locale = 'zh', t, actions, refreshKey, subscribeChanges }: Props) {
  const [items, setItems] = useState<readonly PersonalTodo[]>([])
  const [nowMs, setNowMs] = useState(() => Date.now())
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
    setNowMs(Date.now())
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
  useEffect(() => {
    if (!active) return
    const timer = setInterval(() => {
      if (!document.hidden) setNowMs(Date.now())
    }, 60_000)
    return () => { clearInterval(timer) }
  }, [active])
  const diaryLocale = useMemo(() => resolveDiaryLocale(locale), [locale])
  const pending = useMemo(
    () => sortPendingTodos(items.filter(item => !item.done), nowMs),
    [items, nowMs],
  )
  const overdueCount = useMemo(
    () => pending.filter(item => item.dueAt !== null && item.dueAt < nowMs).length,
    [pending, nowMs],
  )
  const done = useMemo(() => items.filter(item => item.done), [items])
  const pendingScrollRef = useRef<HTMLDivElement | null>(null)
  const doneScrollRef = useRef<HTMLDivElement | null>(null)
  const getPendingScrollElement = useCallback(() => pendingScrollRef.current, [])
  const getDoneScrollElement = useCallback(() => doneScrollRef.current, [])
  const estimateTodoSize = useCallback(() => TODO_ESTIMATED_ROW_HEIGHT, [])
  const pendingKeepMounted = useMemo(() => {
    if (editing === null && confirmDeleteId === null) return EMPTY_KEEP_MOUNTED_INDICES
    const indices: number[] = []
    if (editing !== null) {
      const idx = pending.findIndex(item => item.id === editing)
      if (idx >= 0) indices.push(idx)
    }
    if (confirmDeleteId !== null && confirmDeleteId !== editing) {
      const idx = pending.findIndex(item => item.id === confirmDeleteId)
      if (idx >= 0) indices.push(idx)
    }
    return indices.length === 0 ? EMPTY_KEEP_MOUNTED_INDICES : indices
  }, [pending, editing, confirmDeleteId])
  const doneKeepMounted = useMemo(() => {
    if (editing === null && confirmDeleteId === null) return EMPTY_KEEP_MOUNTED_INDICES
    const indices: number[] = []
    if (editing !== null) {
      const idx = done.findIndex(item => item.id === editing)
      if (idx >= 0) indices.push(idx)
    }
    if (confirmDeleteId !== null && confirmDeleteId !== editing) {
      const idx = done.findIndex(item => item.id === confirmDeleteId)
      if (idx >= 0) indices.push(idx)
    }
    return indices.length === 0 ? EMPTY_KEEP_MOUNTED_INDICES : indices
  }, [done, editing, confirmDeleteId])
  const pendingVirtual = useAvenloVirtualizer({
    count: pending.length,
    getScrollElement: getPendingScrollElement,
    estimateSize: estimateTodoSize,
    threshold: TODO_VIRTUAL_THRESHOLD,
    overscan: TODO_VIRTUAL_OVERSCAN,
    initialViewportHeight: TODO_INITIAL_VIEWPORT_HEIGHT,
    keepMountedIndices: pendingKeepMounted,
  })
  const doneVirtual = useAvenloVirtualizer({
    count: done.length,
    getScrollElement: getDoneScrollElement,
    estimateSize: estimateTodoSize,
    threshold: TODO_VIRTUAL_THRESHOLD,
    overscan: TODO_VIRTUAL_OVERSCAN,
    initialViewportHeight: TODO_INITIAL_VIEWPORT_HEIGHT,
    keepMountedIndices: doneKeepMounted,
  })
  const measurePendingElement = useCallback((node: Element | null): void => {
    if (node !== null && node.getBoundingClientRect().height <= 0) return
    pendingVirtual.measureElement(node)
  }, [pendingVirtual.measureElement])
  const measureDoneElement = useCallback((node: Element | null): void => {
    if (node !== null && node.getBoundingClientRect().height <= 0) return
    doneVirtual.measureElement(node)
  }, [doneVirtual.measureElement])
  if (!active) return null
  if (state === 'unavailable') return <section className={css.card}><p role="status" className={css.status}>{t('todoUnavailable')}</p></section>
  const rowBusy = busy || state !== 'ready'
  const renderRow = (
    item: PersonalTodo,
    virtualTop?: number,
    virtualIndex?: number,
    measureElement?: (node: Element | null) => void,
  ) => (
    <TodoRow
      key={item.id}
      item={item}
      t={t}
      busy={rowBusy}
      editing={editing === item.id}
      overdue={!item.done && item.dueAt !== null && item.dueAt < nowMs}
      nowMs={nowMs}
      confirmingDelete={confirmDeleteId === item.id}
      virtualTop={virtualTop}
      virtualIndex={virtualIndex}
      measureElement={measureElement}
      onToggle={handleToggleTodo}
      onEdit={handleEditTodo}
      onRequestRemove={handleRequestRemove}
      onCancelRemove={handleCancelRemove}
      onConfirmRemove={handleConfirmRemove}
    />
  )
  const emptyText = t('todoEmpty')
  const emptyEnterHint = /[\u4e00-\u9fff]/u.test(emptyText)
    ? '在上方输入待办后按回车，即可快速添加'
    : 'Type a to-do above and press Enter to add it quickly.'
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
    {state === 'ready' && items.length === 0 && (
      <div className={css.empty}>
        <span aria-hidden="true"><IconChecklistOutlineRegular size={26} /></span>
        <p className={css.emptyTitle}>{emptyText}</p>
        <p className={css.emptyHint}>{emptyEnterHint}</p>
      </div>
    )}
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
      {pendingVirtual.enabled ? (
        <div ref={pendingScrollRef} className={css.virtualScroll} data-avenlo-virtual-list="pending">
          <ul
            className={`${css.list} ${css.virtualList}`}
            style={{ height: pendingVirtual.totalSize, position: 'relative' }}
          >
            {pendingVirtual.virtualItems.map((vItem) => {
              const item = pending[vItem.index]
              if (item === undefined) return null
              return renderRow(item, vItem.start, vItem.index, measurePendingElement)
            })}
          </ul>
        </div>
      ) : (
        <ul className={css.list}>{pending.map(item => renderRow(item))}</ul>
      )}
    </section>}
    {done.length > 0 && <section className={css.group} aria-label={t('lifeDone')}>
      <div className={css.groupHeader}><span className={css.groupLabel}>{t('lifeDone')}</span><span className={css.groupCount}>{done.length}</span></div>
      {doneVirtual.enabled ? (
        <div ref={doneScrollRef} className={css.virtualScroll} data-avenlo-virtual-list="done">
          <ul
            className={`${css.list} ${css.virtualList}`}
            style={{ height: doneVirtual.totalSize, position: 'relative' }}
          >
            {doneVirtual.virtualItems.map((vItem) => {
              const item = done[vItem.index]
              if (item === undefined) return null
              return renderRow(item, vItem.start, vItem.index, measureDoneElement)
            })}
          </ul>
        </div>
      ) : (
        <ul className={css.list}>{done.map(item => renderRow(item))}</ul>
      )}
    </section>}
  </section>
}
