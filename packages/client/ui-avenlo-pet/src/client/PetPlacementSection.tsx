/** Collapsible desktop window placement coordinate editor for `PetPage`. */
import { Button, Input } from '@deepseek-ai/dsh-client-ui-primitives'
import type { PetPlacement, PetUpdate } from '@deepseek-ai/dsh-avenlo-pet/types'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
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

/**
 * Render the desktop placement (`x` / `y`) editor card inside `PetPage`.
 * @param props Placement draft state, save action, and locale translator.
 * @returns Collapsible placement details section.
 */
export function PetPlacementSection({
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
          {(['x', 'y'] as const).map(field => <label key={field} htmlFor={`${fieldId}-placement-${field}`}>
            {t(field)}
            <Input
              id={`${fieldId}-placement-${field}`} type="number" step={1} disabled={!ready}
              value={placementDraftText[field] ?? String((placement ?? savedPlacement)[field])}
              onChange={(event) => {
                const raw = event.target.value
                setPlacementDraftText({ ...placementDraftText, [field]: raw })
                const trimmed = raw.trim()
                const parsed = trimmed.length > 0 ? Number(trimmed) : Number.NaN
                setPlacement({ ...(placement ?? savedPlacement), [field]: parsed })
              }}
              onBlur={() => {
                const raw = placementDraftText[field]
                if (raw === undefined) return
                const trimmed = raw.trim()
                if (trimmed.length > 0 && Number.isFinite(Number(trimmed))) {
                  setPlacementDraftText({
                    ...(field !== 'x' && placementDraftText.x !== undefined ? { x: placementDraftText.x } : {}),
                    ...(field !== 'y' && placementDraftText.y !== undefined ? { y: placementDraftText.y } : {}),
                  })
                }
              }}
            />
          </label>)}
        </div>
        <div className={css.toolbar}>
          <Button
            size="sm" variant="primary"
            disabled={!ready || placement === null || !Object.values(placement).every(Number.isInteger)
              || placement.width <= 0 || placement.height <= 0}
            title={placement === null ? t('disabledHintModifyPlacementToSave') : undefined}
            onClick={() => {
              if (placement === null) return
              void update({ placement }).then((ok) => {
                if (ok) {
                  setPlacement(null)
                  setPlacementDraftText({})
                }
              })
            }}
          >
            {t('savePlacement')}
          </Button>
        </div>
      </div>
    </details>
  )
}
