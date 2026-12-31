/** Collapsible desktop window placement coordinate editor for `PetPage`. */
import { memo, useCallback, type ChangeEvent } from 'react'
import { Button, Input } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { PetPlacement, PetUpdate } from '@deepseek-ai/dsh-avenlo-pet/types'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { NS, PetKey } from './locales.ts'
import css from './PetPage.module.css'

export interface PetPlacementSectionProps {
  readonly fieldId: string
  readonly isWebCarrier: boolean
  readonly ready: boolean
  readonly savedPlacement: PetPlacement
  readonly placement: PetPlacement | null
  readonly placementDraftText: Partial<Record<'x' | 'y', string>>
  readonly setPlacement: (value: PetPlacement | null) => void
  readonly setPlacementDraftText: (value: Partial<Record<'x' | 'y', string>>) => void
  readonly update: (
    value: PetUpdate,
    success?: PetKey,
    scope?: 'page' | 'growth',
    expectedRevision?: number,
  ) => Promise<boolean>
  readonly t: PropsLocale<typeof NS>['t']
}

function PlacementAxisField({
  field,
  fieldId,
  label,
  disabled,
  value,
  onChangeField,
  onBlurField,
}: {
  readonly field: 'x' | 'y'
  readonly fieldId: string
  readonly label: string
  readonly disabled: boolean
  readonly value: string
  readonly onChangeField: (field: 'x' | 'y', raw: string) => void
  readonly onBlurField: (field: 'x' | 'y') => void
}): React.JSX.Element {
  const handleChange = useCallback((event: ChangeEvent<HTMLInputElement>) => {
    onChangeField(field, event.target.value)
  }, [field, onChangeField])
  const handleBlur = useCallback(() => {
    onBlurField(field)
  }, [field, onBlurField])

  return (
    <label htmlFor={`${fieldId}-placement-${field}`}>
      {label}
      <Input
        id={`${fieldId}-placement-${field}`}
        type="number"
        step={1}
        disabled={disabled}
        value={value}
        onChange={handleChange}
        onBlur={handleBlur}
      />
    </label>
  )
}

/**
 * Render the desktop placement (`x` / `y`) editor card inside `PetPage`.
 * @param props Placement draft state, save action, and locale translator.
 * @returns Collapsible placement details section.
 */
export const PetPlacementSection = memo(function PetPlacementSection({
  fieldId,
  isWebCarrier,
  ready,
  savedPlacement,
  placement,
  placementDraftText,
  setPlacement,
  setPlacementDraftText,
  update,
  t,
}: PetPlacementSectionProps): React.JSX.Element {
  const handleChangeField = useCallback((field: 'x' | 'y', raw: string) => {
    setPlacementDraftText({ ...placementDraftText, [field]: raw })
    const trimmed = raw.trim()
    const parsed = trimmed.length > 0 ? Number(trimmed) : Number.NaN
    setPlacement({ ...(placement ?? savedPlacement), [field]: parsed })
  }, [placement, placementDraftText, savedPlacement, setPlacement, setPlacementDraftText])

  const handleBlurField = useCallback((field: 'x' | 'y') => {
    const raw = placementDraftText[field]
    if (raw === undefined) return
    const trimmed = raw.trim()
    if (trimmed.length > 0 && Number.isFinite(Number(trimmed))) {
      setPlacementDraftText({
        ...(field !== 'x' && placementDraftText.x !== undefined ? { x: placementDraftText.x } : {}),
        ...(field !== 'y' && placementDraftText.y !== undefined ? { y: placementDraftText.y } : {}),
      })
    }
  }, [placementDraftText, setPlacementDraftText])

  const handleSavePlacement = useCallback(() => {
    if (placement === null) return
    void update({ placement }).then((ok) => {
      if (ok) {
        setPlacement(null)
        setPlacementDraftText({})
      }
    })
  }, [placement, setPlacement, setPlacementDraftText, update])

  const placementDisabled = !ready || isWebCarrier

  return (
    <details className={css.detailsCard} data-pet-desktop-only={isWebCarrier ? 'true' : undefined}>
      <summary>
        <span>{t('placement')}</span>
        {isWebCarrier && (
          <span className={`${css.statusPill} ${css.webDesktopSummaryBadge}`}>{t('webDesktopOnlyBadge')}</span>
        )}
      </summary>
      <div className={css.detailsBody}>
        <span className={css.hint}>{t('placementHint')}</span>
        <div className={css.form}>
          {(['x', 'y'] as const).map(field => (
            <PlacementAxisField
              key={field}
              field={field}
              fieldId={fieldId}
              label={t(field)}
              disabled={placementDisabled}
              value={placementDraftText[field] ?? String((placement ?? savedPlacement)[field])}
              onChangeField={handleChangeField}
              onBlurField={handleBlurField}
            />
          ))}
        </div>
        <div className={css.toolbar}>
          <Button
            size="sm" variant="primary"
            disabled={placementDisabled || placement === null || !Object.values(placement).every(Number.isInteger)
              || placement.width <= 0 || placement.height <= 0}
            title={
              isWebCarrier
                ? t('disabledHintDesktopOnly')
                : placement === null
                  ? t('disabledHintModifyPlacementToSave')
                  : undefined
            }
            onClick={handleSavePlacement}
          >
            {t('savePlacement')}
          </Button>
        </div>
      </div>
    </details>
  )
})
