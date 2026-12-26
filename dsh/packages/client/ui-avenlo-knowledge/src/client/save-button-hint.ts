/** Shared effect synchronizing disabled Save button tooltip hints for staged settings cards. */
import { useEffect, type RefObject } from 'react'

/** Options for {@link useDisabledSaveButtonHint}. */
export interface DisabledSaveButtonHintOptions {
  /** Container ref enclosing the settings card's Save button. */
  readonly sectionRef: RefObject<HTMLElement | null>
  /** Localized idle Save button label. */
  readonly saveText: string
  /** Localized saving progress button label. */
  readonly savingText: string
  /** Localized hint displayed when settings cannot be modified. */
  readonly readOnlyHint: string
  /** Localized hint displayed when form validation fails. */
  readonly invalidHint: string
  /** Localized hint displayed when the form has no unsaved edits. */
  readonly cleanHint: string
  /** Whether settings are currently writable. */
  readonly writable: boolean
  /** Whether a save operation is in progress. */
  readonly saving: boolean
  /** Whether form fields contain validation errors. */
  readonly invalid: boolean
  /** Whether form fields differ from saved values. */
  readonly dirty: boolean
  /** Whether the settings store is available and rendered. */
  readonly available: boolean
}

/**
 * Keep the `title` attribute on a disabled `SettingsForm` Save button in sync with the active guard reason.
 * @param options - Section reference, button labels, localized hints, and form state flags.
 */
export function useDisabledSaveButtonHint({
  sectionRef,
  saveText,
  savingText,
  readOnlyHint,
  invalidHint,
  cleanHint,
  writable,
  saving,
  invalid,
  dirty,
  available,
}: DisabledSaveButtonHintOptions): void {
  useEffect(() => {
    const section = sectionRef.current
    if (section === null) return
    const saveButton = [...section.querySelectorAll<HTMLButtonElement>('button')].find(
      button => button.textContent === saveText || button.textContent === savingText,
    )
    if (saveButton === undefined) return
    const hint = !writable
      ? readOnlyHint
      : saving
        ? savingText
        : invalid
          ? invalidHint
          : !dirty
            ? cleanHint
            : undefined
    if (hint !== undefined && saveButton.disabled) saveButton.title = hint
    else saveButton.removeAttribute('title')
  }, [available, cleanHint, dirty, invalid, invalidHint, readOnlyHint, saveText, saving, savingText, sectionRef, writable])
}
