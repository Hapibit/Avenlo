/** Profile identity header, numeric field grid, and save bar for the pet settings page. */
import { memo, useCallback, type ChangeEvent } from 'react'
import { Button, Input, Switch } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { PetProfile, PetView } from '@deepseek-ai/dsh-avenlo-pet/types'
import type { NS, PetKey } from './locales.ts'
import { DEFAULT_PET_SIZE_PX } from './pet-size.ts'
import { PetAvatarPreview, type usePetAppearanceController } from './PetAppearanceSection.tsx'
import { PetSelectMenu } from './PetSelectMenu.tsx'
import css from './PetPage.module.css'

export interface PetNumericGridFieldSpec {
  readonly key: string
  readonly labelKey: PetKey
  readonly id: string
  readonly value: number
  readonly min?: number | undefined
  readonly max?: number | undefined
  readonly step?: number | undefined
}

const PetNumericGridField = memo(function PetNumericGridField({
  fieldKey,
  id,
  label,
  value,
  min,
  max,
  step,
  disabled,
  onFieldChange,
  onFieldBlur,
}: {
  readonly fieldKey: string
  readonly id: string
  readonly label: string
  readonly value: string
  readonly min?: number | undefined
  readonly max?: number | undefined
  readonly step?: number | undefined
  readonly disabled: boolean
  readonly onFieldChange: (fieldKey: string, raw: string) => void
  readonly onFieldBlur: (fieldKey: string) => void
}): React.JSX.Element {
  const handleChange = useCallback((event: ChangeEvent<HTMLInputElement>) => {
    onFieldChange(fieldKey, event.target.value)
  }, [fieldKey, onFieldChange])
  const handleBlur = useCallback(() => {
    onFieldBlur(fieldKey)
  }, [fieldKey, onFieldBlur])
  return (
    <label htmlFor={id} className={css.field}>
      <span className={css.fieldLabel}>{label}</span>
      <Input
        id={id}
        type="number"
        min={min}
        max={max}
        step={step}
        value={value}
        disabled={disabled}
        onChange={handleChange}
        onBlur={handleBlur}
      />
    </label>
  )
})

export function PetNumericFieldGrid({
  fields,
  fieldId,
  gridDrafts,
  ready,
  t,
  onFieldChange,
  onFieldBlur,
}: {
  readonly fields: readonly PetNumericGridFieldSpec[]
  readonly fieldId: string
  readonly gridDrafts: Readonly<Partial<Record<string, string>>>
  readonly ready: boolean
  readonly t: TranslateNS<typeof NS>
  readonly onFieldChange: (fieldKey: string, raw: string) => void
  readonly onFieldBlur: (fieldKey: string) => void
}): React.JSX.Element {
  return (
    <div className={css.fieldGrid}>
      {fields.map(field => (
        <PetNumericGridField
          key={field.key}
          fieldKey={field.key}
          id={`${fieldId}-${field.id}`}
          label={t(field.labelKey)}
          value={gridDrafts[field.key] ?? (Number.isFinite(field.value) ? String(field.value) : '')}
          min={field.min}
          max={field.max}
          step={field.step}
          disabled={!ready}
          onFieldChange={onFieldChange}
          onFieldBlur={onFieldBlur}
        />
      ))}
    </div>
  )
}

export function PetProfileIdentityHeader({
  petId,
  fieldId,
  data,
  profileDraft,
  appearance,
  ready,
  followCompanion,
  companionNameValue,
  validPetName,
  displayedSizeText,
  parsedSizePx,
  validSizePx,
  anchorOptions,
  t,
  onFollowCompanionChange,
  onPetNameChange,
  onSizePxChange,
  onRestoreDefaultSize,
  onAnchorChange,
}: {
  readonly petId: string
  readonly fieldId: string
  readonly data: PetView
  readonly profileDraft: PetProfile
  readonly appearance: ReturnType<typeof usePetAppearanceController>
  readonly ready: boolean
  readonly followCompanion: boolean
  readonly companionNameValue: string | undefined
  readonly validPetName: boolean
  readonly displayedSizeText: string
  readonly parsedSizePx: number
  readonly validSizePx: boolean
  readonly anchorOptions: readonly { readonly value: PetProfile['anchor']; readonly label: string }[]
  readonly t: TranslateNS<typeof NS>
  readonly onFollowCompanionChange: (checked: boolean) => void
  readonly onPetNameChange: (event: ChangeEvent<HTMLInputElement>) => void
  readonly onSizePxChange: (event: ChangeEvent<HTMLInputElement>) => void
  readonly onRestoreDefaultSize: () => void
  readonly onAnchorChange: (nextAnchor: PetProfile['anchor']) => void
}): React.JSX.Element {
  return (
    <div className={css.topRow}>
      <PetAvatarPreview data={data} controller={appearance} t={t} />
      <div className={css.profileStack}>
        <div className={css.field}>
          <div className={css.fieldHeaderRow}>
            <label htmlFor={`${fieldId}-pet-name`} className={css.fieldLabel}>{t('petName')}</label>
            <span className={css.inlineSwitch}>
              <span className={css.inlineSwitchLabel}>{t('followCompanionName')}</span>
              <Switch
                label={t('followCompanionName')}
                checked={followCompanion}
                disabled={!ready || !companionNameValue}
                onChange={onFollowCompanionChange}
              />
            </span>
          </div>
          <Input
            id={`${fieldId}-pet-name`}
            aria-invalid={!validPetName || undefined}
            value={profileDraft.name}
            disabled={!ready}
            onChange={onPetNameChange}
          />
        </div>
        <div className={css.profileFields}>
          <div className={css.field}>
            <div className={css.fieldHeaderRow}>
              <label htmlFor={`pet-size-${petId}`} className={css.fieldLabel}>{t('petSize')}</label>
              <button
                type="button"
                className={css.subtleActionBtn}
                disabled={!ready || parsedSizePx === DEFAULT_PET_SIZE_PX}
                onClick={onRestoreDefaultSize}
              >
                {t('restoreDefaultSize')}
              </button>
            </div>
            <div className={css.unitInputRow}>
              <Input
                id={`pet-size-${petId}`}
                className={css.unitInput ?? ''}
                type="number"
                min={1}
                max={2048}
                value={displayedSizeText}
                disabled={!ready}
                onChange={onSizePxChange}
              />
              <span className={css.inputUnit} aria-hidden="true">{t('sizeUnitPx')}</span>
            </div>
            {!validSizePx && <small className={css.hint}>{t('invalidPetSize')}</small>}
          </div>
          <PetSelectMenu<PetProfile['anchor']>
            label={t('positionCorner')}
            value={profileDraft.anchor}
            disabled={!ready}
            onChange={onAnchorChange}
            options={anchorOptions}
          />
        </div>
      </div>
    </div>
  )
}

export function PetSaveBar({
  hasUnsavedChanges,
  ready,
  hasProfileDraft,
  validProfile,
  t,
  onDiscardChanges,
  onSaveProfile,
}: {
  readonly hasUnsavedChanges: boolean
  readonly ready: boolean
  readonly hasProfileDraft: boolean
  readonly validProfile: boolean
  readonly t: TranslateNS<typeof NS>
  readonly onDiscardChanges: () => void
  readonly onSaveProfile: () => void
}): React.JSX.Element {
  return (
    <section
      className={css.saveBar}
      data-pet-save-bar=""
      data-dirty={hasUnsavedChanges ? 'true' : undefined}
      aria-label={hasUnsavedChanges ? t('unsavedChangesTitle') : t('save')}
    >
      {hasUnsavedChanges && (
        <>
          <span className={css.hint}>{t('unsavedChangesTitle')}</span>
          <Button
            size="sm"
            variant="outline"
            disabled={!ready}
            onClick={onDiscardChanges}
          >
            {t('discardChanges')}
          </Button>
        </>
      )}
      <Button
        variant="primary"
        className={css.saveProfile}
        disabled={!ready || !hasProfileDraft || !validProfile}
        title={validProfile ? undefined : t('disabledHintFixInvalidFields')}
        onClick={onSaveProfile}
      >
        {t('save')}
      </Button>
    </section>
  )
}
