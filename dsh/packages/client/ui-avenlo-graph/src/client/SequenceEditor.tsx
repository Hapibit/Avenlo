/** Structured editor for a sequence node: participant chips and 2-row compact message cards. */
import { useRef, useState } from 'react'
import type * as React from 'react'
import { isImeComposing } from '@deepseek-ai/dsh-client-ui-avenlo-kit/client'
import { parseMessages, type SequenceMessage } from './sequence.ts'
import css from './SequenceEditor.module.css'

export interface SequenceEditorLabels {
  participants: string
  messages: string
  addParticipant: string
  participantPlaceholder: string
  addMessage: string
  messageLabel: string
  dashed: string
  remove: string
  fromAria?: string
  toAria?: string
}

export interface SequenceEditorProps {
  participants: readonly string[]
  messages: readonly string[]
  labels: SequenceEditorLabels
  onChange: (next: { participants: string[]; messages: string[] }) => void
  /** Called once when an actual sequence edit begins, so the owner can open one history step. */
  onEditStart?: () => void
  /** Called when focus enters or moves within the editor, to reset one-step history coalescing. */
  onResetEditHistory?: () => void
}

/** Render one message line back into the stored `from -> to: label` form. */
function lineOf(message: SequenceMessage): string {
  return `${message.from} ${message.dashed ? '-->' : '->'} ${message.to}: ${message.label}`
}

/** Replace one message row and report the whole list. */
function withMessage(
  messages: readonly SequenceMessage[],
  index: number,
  patch: Partial<SequenceMessage>,
): string[] {
  return messages.map((message, at) => lineOf(at === index ? { ...message, ...patch } : message))
}

function CloseSmallIcon(): React.JSX.Element {
  return (
    <svg width="11" height="11" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" aria-hidden="true" focusable="false">
      <path d="M12 4 4 12M4 4l8 8" />
    </svg>
  )
}

function SelectChevronIcon(): React.JSX.Element {
  return (
    <svg className={css.selectChevron} width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
      <path d="m4.5 6.5 3.5 3.5 3.5-3.5" />
    </svg>
  )
}

function RouteArrowIcon({ dashed }: { dashed: boolean }): React.JSX.Element {
  return (
    <svg className={css.routeArrow} width="14" height="12" viewBox="0 0 16 12" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
      <path d="M1.5 6h12" strokeDasharray={dashed ? '2.5 2' : undefined} />
      <path d="m10.5 3 3.5 3-3.5 3" />
    </svg>
  )
}

export function SequenceEditor({
  participants,
  messages,
  labels,
  onChange,
  onEditStart,
  onResetEditHistory,
}: SequenceEditorProps): React.JSX.Element {
  const [draft, setDraft] = useState('')
  const composing = useRef(false)
  const nextRowIdRef = useRef(0)
  const rowIdsRef = useRef<string[]>([])
  const mintRowId = (): string => {
    nextRowIdRef.current += 1
    return `seq-row-${String(nextRowIdRef.current)}`
  }
  const rows = parseMessages(messages)
  if (rowIdsRef.current.length > rows.length) {
    rowIdsRef.current.length = rows.length
  } else {
    while (rowIdsRef.current.length < rows.length) {
      rowIdsRef.current.push(mintRowId())
    }
  }
  const keyedRows = rows.map((message, index) => ({
    message,
    index,
    rowKey: rowIdsRef.current[index] ?? `seq-row-fallback-${String(index)}`,
  }))
  const first = participants[0] ?? ''
  const second = participants[1] ?? first

  const addParticipant = (): void => {
    const name = draft.trim()
    if (name === '' || participants.includes(name)) return
    onEditStart?.()
    onChange({ participants: [...participants, name], messages: [...messages] })
    setDraft('')
  }

  const removeParticipant = (name: string): void => {
    rowIdsRef.current = rowIdsRef.current.filter((_, at) => {
      const row = rows[at]
      return row !== undefined && row.from !== name && row.to !== name
    })
    const kept = participants.filter(participant => participant !== name)
    const remaining = rows.filter(message => message.from !== name && message.to !== name).map(lineOf)
    onEditStart?.()
    onChange({ participants: kept, messages: remaining })
  }

  return (
    <div className={css.root} onFocusCapture={onResetEditHistory}>
      <div className={css.group}>
        <span className={css.groupTitle}>{labels.participants}</span>
        <div className={css.chips}>
          {participants.map(name => (
            <span key={name} className={css.chip}>
              <span className={css.chipName}>{name}</span>
              <button
                type="button"
                className={css.chipRemove}
                title={`${labels.remove} ${name}`}
                aria-label={`${labels.remove} ${name}`}
                onClick={() => { removeParticipant(name) }}
              >
                <CloseSmallIcon />
              </button>
            </span>
          ))}
        </div>
        <div className={css.participantEntry}>
          <input
            className={css.chipInput}
            value={draft}
            placeholder={labels.participantPlaceholder}
            aria-label={labels.participantPlaceholder}
            onChange={(event) => { setDraft(event.target.value) }}
            onCompositionStart={() => { composing.current = true }}
            onCompositionEnd={() => { composing.current = false }}
            onKeyDown={(event) => {
              if (composing.current || isImeComposing(event)) return
              if (event.key === 'Enter') { event.preventDefault(); addParticipant() }
            }}
          />
          <button type="button" className={css.addButton} onClick={addParticipant}>+ {labels.addParticipant}</button>
        </div>
      </div>

      <div className={css.group}>
        <span className={css.groupTitle}>{labels.messages}</span>
        <div className={css.rows}>
          {keyedRows.map(({ message, index, rowKey }) => {
            const options = [...new Set([...participants, message.from, message.to])]
            return (
              <div key={rowKey} className={css.messageCard}>
                <div className={css.messageRoute}>
                  <div className={css.selectWrap}>
                    <select
                      className={css.select}
                      value={message.from}
                      aria-label={labels.fromAria ?? labels.participants}
                      onChange={(event) => {
                        onEditStart?.()
                        onChange({ participants: [...participants], messages: withMessage(rows, index, { from: event.target.value }) })
                      }}
                    >
                      {options.map(name => <option key={name} value={name}>{name}</option>)}
                    </select>
                    <SelectChevronIcon />
                  </div>
                  <RouteArrowIcon dashed={message.dashed} />
                  <div className={css.selectWrap}>
                    <select
                      className={css.select}
                      value={message.to}
                      aria-label={labels.toAria ?? labels.participants}
                      onChange={(event) => {
                        onEditStart?.()
                        onChange({ participants: [...participants], messages: withMessage(rows, index, { to: event.target.value }) })
                      }}
                    >
                      {options.map(name => <option key={name} value={name}>{name}</option>)}
                    </select>
                    <SelectChevronIcon />
                  </div>
                  <button
                    type="button"
                    className={css.remove}
                    title={labels.remove}
                    aria-label={labels.remove}
                    onClick={() => {
                      rowIdsRef.current.splice(index, 1)
                      onEditStart?.()
                      onChange({ participants: [...participants], messages: rows.filter((_, at) => at !== index).map(lineOf) })
                    }}
                  >
                    <CloseSmallIcon />
                  </button>
                </div>
                <div className={css.messageBottom}>
                  <input
                    className={css.labelInput}
                    value={message.label}
                    placeholder={labels.messageLabel}
                    aria-label={labels.messageLabel}
                    onChange={(event) => {
                      onEditStart?.()
                      onChange({ participants: [...participants], messages: withMessage(rows, index, { label: event.target.value }) })
                    }}
                  />
                  <label className={css.dashed}>
                    <input
                      type="checkbox"
                      className={css.checkbox}
                      checked={message.dashed}
                      onChange={(event) => {
                        onEditStart?.()
                        onChange({ participants: [...participants], messages: withMessage(rows, index, { dashed: event.target.checked }) })
                      }}
                    />
                    <span>{labels.dashed}</span>
                  </label>
                </div>
              </div>
            )
          })}
        </div>
        <button
          type="button"
          className={css.addButton}
          disabled={participants.length === 0}
          onClick={() => {
            rowIdsRef.current.push(mintRowId())
            onEditStart?.()
            onChange({
              participants: [...participants],
              messages: [...messages, lineOf({ from: first, to: second, label: '', dashed: false })],
            })
          }}
        >+ {labels.addMessage}</button>
      </div>
    </div>
  )
}
