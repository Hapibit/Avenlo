/**
 * Canvas searchlight bar: query input, hit counter, previous/next arrows, and close.
 */
import { useEffect, useRef, type KeyboardEvent } from 'react'
import type * as React from 'react'
import { isImeComposing } from '@deepseek-ai/dsh-client-ui-primitives'
import css from './GraphSearch.module.css'

export interface GraphSearchLabels {
  placeholder: string
  noResults: string
  /** Contains {index} and {total}, for example "{index}/{total}". */
  resultCount: string
  next: string
  previous: string
  close: string
}

export interface GraphSearchProps {
  query: string
  /** Total matched nodes; 0 shows the no-results copy. */
  hits: number
  /** 0-based active hit; 0 when hits === 0. */
  activeIndex: number
  labels: GraphSearchLabels
  onQuery: (value: string) => void
  onNext: () => void
  onPrevious: () => void
  onClose: () => void
}

function SearchIcon(): React.JSX.Element {
  return (
    <svg className={css.icon} width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
      <circle cx="11" cy="11" r="8" />
      <path d="m21 21-4.3-4.3" />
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

export function GraphSearch({
  query, hits, activeIndex, labels, onQuery, onNext, onPrevious, onClose,
}: GraphSearchProps): React.JSX.Element {
  const inputRef = useRef<HTMLInputElement>(null)
  useEffect(() => {
    inputRef.current?.focus()
  }, [])

  const count = hits === 0
    ? labels.noResults
    : labels.resultCount.replace('{index}', String(activeIndex + 1)).replace('{total}', String(hits))

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
    // Enter during IME composition commits the composition, not the search.
    if (isImeComposing(event)) return
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      event.nativeEvent.stopImmediatePropagation()
      onClose()
      return
    }
    if (event.key === 'Enter') {
      event.preventDefault()
      if (hits === 0) return
      if (event.shiftKey) onPrevious()
      else onNext()
    }
  }

  return (
    <div className={css.card}>
      <SearchIcon />
      <input
        ref={inputRef}
        className={css.input}
        type="text"
        value={query}
        placeholder={labels.placeholder}
        aria-label={labels.placeholder}
        onChange={(event) => { onQuery(event.target.value) }}
        onKeyDown={onKeyDown}
      />
      {query.trim() !== '' && (
        <span role="status" className={hits === 0 ? `${css.count} ${css.countEmpty}` : css.count}>{count}</span>
      )}
      <button type="button" className={css.button} title={labels.previous} aria-label={labels.previous} disabled={hits === 0} onClick={onPrevious}>
        <ChevronUpIcon />
      </button>
      <button type="button" className={css.button} title={labels.next} aria-label={labels.next} disabled={hits === 0} onClick={onNext}>
        <ChevronDownIcon />
      </button>
      <button type="button" className={css.button} title={labels.close} aria-label={labels.close} onClick={onClose}>
        <CloseIcon />
      </button>
    </div>
  )
}
