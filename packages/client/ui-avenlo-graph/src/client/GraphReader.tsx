/**
 * Avenlo graph reader: docked/overlay stored-content reader for notes, files, and links.
 * Replaces blocking window.confirm with an inline discard banner and stays above the toolbar (z-index 35).
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import type * as React from 'react'
import type { MaterialKind } from './graph.ts'
import { MathInlineText } from './MathInlineText.tsx'
import css from './GraphReader.module.css'

/** One stored material, as the owner passes it to the reader. */
export interface ReaderMaterial {
  id: string
  label: string
  material: MaterialKind
  content?: string
  href?: string
  fileName?: string
  mime?: string
}

/** All copy the reader renders; the owner localizes it. */
export interface GraphReaderLabels {
  title: string
  edit: string
  save: string
  cancel: string
  close: string
  empty: string
  openLink: string
  copy: string
  copied: string
  previous: string
  next: string
  /** Confirmation before discarding an edited note without saving. */
  discardConfirm: string
  /** Label for confirming discard in the inline banner. */
  discardAction: string
  /** Contains {index} and {total}, for example "{index}/{total}". */
  position: string
  download?: string
}

export interface GraphReaderProps {
  material: ReaderMaterial
  /** 0-based position of this material in the owner's readable list. */
  index: number
  total: number
  labels: GraphReaderLabels
  onClose: () => void
  onPrevious: () => void
  onNext: () => void
  onSave: (content: string) => void
  onDownload?: () => void
}

function StickyNoteIcon(): React.JSX.Element {
  return (
    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
      <path d="M16 3H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h11l5-5V5a2 2 0 0 0-2-2Z" />
      <path d="M15 3v4a2 2 0 0 0 2 2h4" />
    </svg>
  )
}

function FileTextIcon(): React.JSX.Element {
  return (
    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
      <path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z" />
      <path d="M14 2v4a2 2 0 0 0 2 2h4" />
      <path d="M10 9H8" />
      <path d="M16 13H8" />
      <path d="M16 17H8" />
    </svg>
  )
}

function LinkIcon(): React.JSX.Element {
  return (
    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
      <path d="M9 17H7A5 5 0 0 1 7 7h2" />
      <path d="M15 7h2a5 5 0 1 1 0 10h-2" />
      <line x1="8" x2="16" y1="12" y2="12" />
    </svg>
  )
}

function ChevronUpIcon(): React.JSX.Element {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
      <path d="m18 15-6-6-6 6" />
    </svg>
  )
}

function ChevronDownIcon(): React.JSX.Element {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
      <path d="m6 9 6 6 6-6" />
    </svg>
  )
}

function CloseIcon(): React.JSX.Element {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
      <path d="M18 6 6 18" />
      <path d="m6 6 12 12" />
    </svg>
  )
}

function MaterialIcon({ kind }: { kind: MaterialKind }): React.JSX.Element {
  if (kind === 'note') return <StickyNoteIcon />
  if (kind === 'file') return <FileTextIcon />
  return <LinkIcon />
}

const BADGE_CLASS: Record<MaterialKind, string> = {
  note: css.badgeNote ?? '',
  file: css.badgeFile ?? '',
  link: css.badgeLink ?? '',
}

/**
 * The reader panel. It renders only the passed material and reports intent;
 * it never edits `material` itself — a save reaches the owner, which updates
 * the stored data and passes it back down.
 */
export function GraphReader({
  material, index, total, labels, onClose, onPrevious, onNext, onSave, onDownload,
}: GraphReaderProps): React.JSX.Element {
  const [editingId, setEditingId] = useState<string | undefined>(undefined)
  const [copiedFor, setCopiedFor] = useState<string | undefined>(undefined)
  const [pendingDiscard, setPendingDiscard] = useState<{ forId: string; run: () => void } | undefined>(undefined)
  const panelRef = useRef<HTMLElement>(null)
  const editorRef = useRef<HTMLTextAreaElement>(null)
  const copiedTimer = useRef<number | undefined>(undefined)

  const editing = editingId === material.id
  const copied = copiedFor === material.id
  const activeDiscard = pendingDiscard?.forId === material.id ? pendingDiscard : undefined
  const editable = material.material !== 'link'
  const content = material.content ?? ''
  const href = material.href ?? ''
  const title = material.label !== '' ? material.label : labels.title
  const position = labels.position.replace('{index}', String(index + 1)).replace('{total}', String(total))
  const meta = material.material === 'file'
    ? [material.fileName, material.mime].filter(part => part !== undefined && part !== '').join(' · ')
    : ''

  const commitEdit = useCallback((): void => {
    const draft = editorRef.current?.value ?? content
    setPendingDiscard(undefined)
    setEditingId(undefined)
    onSave(draft)
  }, [content, onSave])

  const draftDirty = useCallback(
    (): boolean => editing && editorRef.current !== null && editorRef.current.value !== content,
    [content, editing],
  )

  const guardDraft = useCallback((run: () => void): void => {
    if (!draftDirty()) {
      setPendingDiscard(undefined)
      run()
      return
    }
    setPendingDiscard({ forId: material.id, run })
  }, [draftDirty, material.id])

  useEffect(() => {
    const isComposingEvent = (ev: { readonly isComposing?: boolean; readonly keyCode?: number }): boolean =>
      ev.isComposing === true || ev.keyCode === 229
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.defaultPrevented || isComposingEvent(event)) return
      const panel = panelRef.current
      if (panel === null || panel.getClientRects().length === 0) return
      const scope = panel.closest('section') ?? panel
      const focused = document.activeElement
      const target = event.target
      const inScope = (focused instanceof Node && scope.contains(focused))
        || (target instanceof Node && scope.contains(target))
      if (!inScope) return
      const openOverlay = document.querySelector('dialog[open], [aria-modal="true"], [role="menu"], [role="listbox"]')
      if (openOverlay !== null && !panel.contains(openOverlay)) return
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        if (activeDiscard !== undefined) {
          setPendingDiscard(undefined)
          editorRef.current?.focus()
          return
        }
        if (editing && draftDirty()) { guardDraft(() => { setEditingId(undefined) }) }
        else if (editing) setEditingId(undefined)
        else guardDraft(onClose)
        return
      }
      if (editing && event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
        event.preventDefault()
        event.stopPropagation()
        commitEdit()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => { window.removeEventListener('keydown', onKeyDown) }
  }, [activeDiscard, editing, commitEdit, draftDirty, guardDraft, onClose])

  useEffect(() => () => {
    if (copiedTimer.current !== undefined) window.clearTimeout(copiedTimer.current)
  }, [])

  const copyHref = (): void => {
    if (href === '') return
    const clipboard = navigator.clipboard as Clipboard | undefined
    if (clipboard === undefined) return
    void clipboard.writeText(href).then(() => {
      setCopiedFor(material.id)
      if (copiedTimer.current !== undefined) window.clearTimeout(copiedTimer.current)
      copiedTimer.current = window.setTimeout(() => {
        copiedTimer.current = undefined
        setCopiedFor(undefined)
      }, 1500)
    }).catch(() => {
      // Clipboard access can be denied; leave the button label unchanged.
    })
  }

  useEffect(() => {
    if (editing) editorRef.current?.focus()
  }, [editing])

  let body: React.JSX.Element
  if (material.material === 'link') {
    const trimmedHref = href.trim()
    const safeHref = /^https?:\/\//i.test(trimmedHref) ? trimmedHref : undefined
    body = trimmedHref === ''
      ? <div className={css.empty}>{labels.empty}</div>
      : (
        <div>
          <div className={css.linkHref}>{href}</div>
          <div className={css.linkActions}>
            {safeHref !== undefined && (
              <a className={`${css.pill ?? ''} ${css.pillPrimary ?? ''}`} href={safeHref} target="_blank" rel="noreferrer">{labels.openLink}</a>
            )}
            <button type="button" className={css.pill} onClick={copyHref}>{copied ? labels.copied : labels.copy}</button>
          </div>
        </div>
      )
  } else if (editing) {
    body = (
      <textarea
        ref={editorRef}
        className={css.editor}
        defaultValue={content}
        aria-label={labels.edit}
      />
    )
  } else if (content === '') {
    body = <div className={css.empty}>{labels.empty}</div>
  } else {
    body = (
      <>
        <div className={css.content}><MathInlineText text={content} /></div>
        {meta !== '' && <div className={css.meta}>{meta}</div>}
      </>
    )
  }

  return (
    <aside ref={panelRef} className={css.panel} aria-label={labels.title} tabIndex={-1}>
      <header className={css.header}>
        <span className={`${css.badge ?? ''} ${BADGE_CLASS[material.material]}`} aria-hidden="true">
          <MaterialIcon kind={material.material} />
        </span>
        <div className={css.heading}>
          <span className={css.title} title={title}>{title}</span>
          <span className={css.position}>{position}</span>
        </div>
        <div className={css.actions}>
          <button
            type="button"
            className={css.iconButton}
            title={labels.previous}
            aria-label={labels.previous}
            onClick={() => { guardDraft(() => { setEditingId(undefined); onPrevious() }) }}
          >
            <ChevronUpIcon />
          </button>
          <button
            type="button"
            className={css.iconButton}
            title={labels.next}
            aria-label={labels.next}
            onClick={() => { guardDraft(() => { setEditingId(undefined); onNext() }) }}
          >
            <ChevronDownIcon />
          </button>
          {editable && (editing ? (
            <>
              <button type="button" className={`${css.textButton ?? ''} ${css.saveButton ?? ''}`} onClick={commitEdit}>{labels.save}</button>
              <button type="button" className={css.textButton} onClick={() => { guardDraft(() => { setEditingId(undefined) }) }}>{labels.cancel}</button>
            </>
          ) : (
            <button type="button" className={css.textButton} title={labels.edit} onClick={() => { setPendingDiscard(undefined); setEditingId(material.id) }}>{labels.edit}</button>
          ))}
          <button type="button" className={css.iconButton} title={labels.close} aria-label={labels.close} onClick={() => { guardDraft(onClose) }}>
            <CloseIcon />
          </button>
        </div>
      </header>
      {activeDiscard !== undefined && (
        <div className={css.discardBanner} role="alert">
          <span className={css.discardText}>{labels.discardConfirm}</span>
          <div className={css.discardActions}>
            <button
              type="button"
              className={`${css.textButton ?? ''} ${css.discardConfirmButton ?? ''}`}
              onClick={() => {
                const action = activeDiscard.run
                setPendingDiscard(undefined)
                setEditingId(undefined)
                action()
              }}
            >
              {labels.discardAction}
            </button>
            <button
              type="button"
              className={css.textButton}
              onClick={() => {
                setPendingDiscard(undefined)
                editorRef.current?.focus()
              }}
            >
              {labels.cancel}
            </button>
          </div>
        </div>
      )}
      <div key={material.id} className={css.body}>
        {onDownload !== undefined && labels.download !== undefined && <button type="button" className={css.pill} onClick={onDownload}>{labels.download}</button>}
        {content !== '' || onDownload === undefined ? body : null}
      </div>
    </aside>
  )
}
