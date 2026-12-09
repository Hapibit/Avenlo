/**
 * One plugin's settings form as its page on the Plugins page shows it: the
 * read-only notice when the deployment stores settings read-only, the
 * plugin's controls, and the save that writes every staged edit. The page
 * draws the plugin's title and one-liner itself.
 *
 * Only a save writes. Leaving the page drops every staged edit, so the form
 * discards on unmount and offers no discard control. A form whose namespace
 * the Host stopped serving says so in place of its controls rather than
 * showing fields nothing would accept.
 */

import { useEffect, useRef, useState, type ReactNode } from 'react'
import type { SettingsFormShell } from './form-model.ts'
import { defaultSavedCopy } from './locales.ts'
import css from './SettingsForm.module.css'

const SAVED_NOTICE_DURATION_MS = 2800

/** The copy the form frame renders, from the owning plugin's dictionary. */
export interface SettingsFormLabels {
  /** Shown in place of the controls while the namespace is not served. */
  unavailable: string
  /** Shown over the controls while the document is read-only. */
  readOnly: string
  /** Shown beside the save after a save the Host did not accept. */
  saveFailed: string
  /** Shown briefly beside the save after a save succeeds; defaults to localized "Saved". */
  saved?: string
  /** The save control. */
  save: string
  /** The save control while a save is crossing the wire. */
  saving: string
}

/** Form chrome shared by every settings page. */
export interface SettingsFormProps {
  /** The frame's copy. */
  labels: SettingsFormLabels
  /** The form state: availability, writability, and what a save would do. */
  state: SettingsFormShell
  /** Write every staged edit. */
  onSave: () => void
  /** Drop every staged edit; the form calls it when it leaves the page. */
  onDiscard: () => void
  /** The plugin's controls. */
  children: ReactNode
}

/**
 * Render one plugin's settings form.
 * @param props - the form's copy and state, its controls, and the save and discard actions.
 * @returns the form, or the unavailable line while the namespace is not served.
 */
export function SettingsForm(props: SettingsFormProps) {
  const { state, labels } = props
  const discard = useRef(props.onDiscard)
  discard.current = props.onDiscard
  const [savedVisible, setSavedVisible] = useState(false)
  const savePending = useRef(false)
  const wasSaving = useRef(state.saving)
  const savedTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)

  const clearSavedTimer = (): void => {
    if (savedTimer.current !== undefined) {
      clearTimeout(savedTimer.current)
      savedTimer.current = undefined
    }
  }

  useEffect(() => () => {
    clearSavedTimer()
    discard.current()
  }, [])

  useEffect(() => {
    const finishedSaving = (wasSaving.current || savePending.current) && !state.saving
    wasSaving.current = state.saving

    if (!state.available || state.failed || state.dirty || state.saving) {
      if (state.failed || !state.available) savePending.current = false
      setSavedVisible(false)
      clearSavedTimer()
      return
    }

    if (finishedSaving) {
      savePending.current = false
      setSavedVisible(true)
      clearSavedTimer()
      savedTimer.current = setTimeout(() => {
        savedTimer.current = undefined
        setSavedVisible(false)
      }, SAVED_NOTICE_DURATION_MS)
    }
  }, [state.available, state.dirty, state.failed, state.saving])

  if (!state.available) return <p className={css.unavailable} role="status">{labels.unavailable}</p>
  const blocked = !state.dirty || state.invalid || state.saving
  const handleSave = (): void => {
    savePending.current = true
    props.onSave()
  }
  const savedCopy = labels.saved ?? defaultSavedCopy(labels.save, labels.saving)
  return (
    <div className={css.form}>
      {!state.writable ? <p className={css.readOnly} role="status">{labels.readOnly}</p> : null}
      {props.children}
      <div className={css.footer}>
        {state.failed ? (
          <p className={css.failed} role="status">{labels.saveFailed}</p>
        ) : savedVisible ? (
          <p className={css.saved} role="status">
            <svg
              className={css.savedIcon}
              viewBox="0 0 16 16"
              width="13"
              height="13"
              fill="none"
              aria-hidden="true"
            >
              <path
                d="M3.5 8.5L6.5 11.5L12.5 4.5"
                stroke="currentColor"
                strokeWidth="1.6"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </svg>
            <span>{savedCopy}</span>
          </p>
        ) : null}
        <button
          type="button"
          className={css.save}
          disabled={blocked}
          onClick={handleSave}
        >
          {state.saving ? labels.saving : labels.save}
        </button>
      </div>
    </div>
  )
}
