/**
 * Font-size preference row: title + role description + stepper pill (centered value; hover
 * reveals the up/down arrow column anchored to the pill's right edge) + a px
 * unit label after the pill. The text row is registered into the General
 * section item slot; the code and terminal rows render inside the font
 * settings group. The displayed value follows the persisted setting, never the
 * click echo.
 */
import type { PropsLocale, PropsRuntime, PropsStore } from '@deepseek-ai/dsh-client-ui-slots/client'
import { FONT_SIZE_SPECS, type FontRole } from '../theme-settings.ts'
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
import type { createFontRowStore } from './settings-store.ts'
import css from './FontSizeRow.module.css'

/** Injected business face: the row's font role and its write (t rides the standard locale seat). */
export interface FontSizeRowInjected {
  /** Font role this row edits. */
  role: FontRole
  /** Change this role's font size (integer px within its FONT_SIZE_SPECS range). */
  setFontSize: (px: number) => void
}

/** Full component props: runtime share + store share + locale seat + injected face. */
export type FontSizeRowComponentProps =
  PropsRuntime<'settings.general.item'> & PropsStore<ReturnType<typeof createFontRowStore>>
  & PropsLocale<'settings.theme'> & FontSizeRowInjected & {
    /** Disclosure button after the unit label; the font settings group passes it for the text row. */
    expander?: FontSizeRowExpander | undefined
  }

/** Controlled disclosure state for the button that expands more font settings. */
export interface FontSizeRowExpander {
  /** Whether the controlled region is shown. */
  open: boolean
  /** Id of the controlled region. */
  controls: string
  /** Toggle the region. */
  onToggle: () => void
}

/**
 * Render the font-size row.
 * @param props - composed slot props.
 * @returns the row element tree.
 */
export function FontSizeRow({ t, role, setFontSize, useStore, expander }: FontSizeRowComponentProps) {
  const fontSize = useStore(s => s.fontSizes[role])
  const { min, max } = FONT_SIZE_SPECS[role]
  return (
    <div className={css.row}>
      <div className={css.rowText}>
        <div className={css.title}>{t(`fontSize.${role}.title`)}</div>
        <div className={css.desc}>{t(`fontSize.${role}.description`)}</div>
      </div>
      <div className={css.control}>
        <div className={css.stepper}>
          <button
            type="button"
            className={css.stepBtn}
            aria-label={t(`fontSize.${role}.decrease`)}
            title={t(`fontSize.${role}.decrease`)}
            disabled={fontSize <= min}
            onClick={() => { setFontSize(fontSize - 1) }}
          >
            <svg width={12} height={12} viewBox="0 0 12 12" fill="none" aria-hidden="true">
              <path d="M2.5 6h7" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
            </svg>
          </button>
          <span className={css.readout}>
            <span className={css.value}>{fontSize}</span>
            <span className={css.unit}>{t('fontSize.unit')}</span>
          </span>
          <button
            type="button"
            className={css.stepBtn}
            aria-label={t(`fontSize.${role}.increase`)}
            title={t(`fontSize.${role}.increase`)}
            disabled={fontSize >= max}
            onClick={() => { setFontSize(fontSize + 1) }}
          >
            <svg width={12} height={12} viewBox="0 0 12 12" fill="none" aria-hidden="true">
              <path d="M6 2.5v7M2.5 6h7" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
            </svg>
          </button>
        </div>
        {expander !== undefined && (
          <button
            type="button"
            className={css.expander}
            aria-label={t('fontSize.more')}
            title={t('fontSize.more')}
            aria-expanded={expander.open}
            aria-controls={expander.controls}
            onClick={expander.onToggle}
          >
            <svg width={12} height={12} viewBox="0 0 12 12" fill="none" aria-hidden="true">
              <path d="M3 4.5L6 7.5L9 4.5" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
          </button>
        )}
      </div>
    </div>
  )
}
