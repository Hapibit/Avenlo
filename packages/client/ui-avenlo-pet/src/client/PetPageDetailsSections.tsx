/**
 * Collection switcher card, size/margins section, startup greeting section, and physics/global
 * preference sections extracted from `PetPage.tsx` to keep the page cleanly below its ceiling.
 */
import { useState, type ChangeEvent, type ReactNode, type SyntheticEvent } from 'react'
import { Button, Input, Switch } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { PetProfile, PetView } from '@deepseek-ai/dsh-avenlo-pet/types'
import type { NS, PetKey } from './locales.ts'
import { DEFAULT_PET_SIZE_PX } from './pet-size.ts'
import { PetSelectMenu } from './PetSelectMenu.tsx'
import type { PetCollectionView, StartupGreetingStatus } from './types.ts'
import css from './PetPage.module.css'

export function PetCollectionStripCard({
  collection,
  petId,
  data,
  ready,
  collectionBusy,
  collectionFailure,
  adding,
  newPetName,
  confirmingPetRemoval,
  fieldId,
  t,
  onChoosePet,
  onStartAddPet,
  onStartRemovePet,
  onSubmitAddPet,
  onNewPetNameChange,
  onCancelAddPet,
  onConfirmRemovePet,
  onCancelRemovePet,
}: {
  readonly collection: PetCollectionView
  readonly petId: string
  readonly data: PetView | undefined
  readonly ready: boolean
  readonly collectionBusy: boolean
  readonly collectionFailure: string | null
  readonly adding: boolean
  readonly newPetName: string
  readonly confirmingPetRemoval: boolean
  readonly fieldId: string
  readonly t: TranslateNS<typeof NS>
  readonly onChoosePet: (petId: string) => void
  readonly onStartAddPet: () => void
  readonly onStartRemovePet: () => void
  readonly onSubmitAddPet: () => void
  readonly onNewPetNameChange: (event: ChangeEvent<HTMLInputElement>) => void
  readonly onCancelAddPet: () => void
  readonly onConfirmRemovePet: () => void
  readonly onCancelRemovePet: () => void
}): React.JSX.Element {
  return (
    <section className={`${css.card} ${css.petStripCard}`} aria-labelledby="pet-list-title">
      <div className={css.petStripRow}>
        <h2 id="pet-list-title" className={css.petStripTitle}>{t('petList')}</h2>
        <div className={css.petTabs}>
          {collection.pets.map(pet => <button
            key={pet.petId}
            type="button"
            className={pet.petId === petId ? css.petTabActive : css.petTab}
            aria-pressed={pet.petId === petId}
            aria-label={`${t('selectPet')} ${pet.name}`}
            onClick={() => { onChoosePet(pet.petId) }}
          >
            {t('petTabLabel', { name: pet.name })}
          </button>)}
          <button
            type="button"
            className={css.tabAdd}
            disabled={!ready || collectionBusy}
            onClick={onStartAddPet}
          >
            {t('addPet')}
          </button>
        </div>
        {data !== undefined && <div className={css.cardActions}>
          <Button
            size="sm"
            variant="outline"
            className={css.deletePetButton}
            disabled={collectionBusy || !ready || collection.pets.length <= 1}
            title={collection.pets.length <= 1 ? t('disabledHintKeepAtLeastOnePet') : undefined}
            aria-label={`${t('deletePet')} ${data.profile.name}`}
            onClick={onStartRemovePet}
          >
            {t('deletePet')}
          </Button>
        </div>}
      </div>
      {collectionFailure !== null && <p role="alert" className={css.feedback}>{t('petCollectionFailed')} {collectionFailure}</p>}
      {adding && <form className={css.stageForm} onSubmit={(event) => { event.preventDefault(); onSubmitAddPet() }}>
        <p className={css.hint}>{t('addPetHint')}</p>
        <label htmlFor={`${fieldId}-new-pet-name`}>
          {t('newPetName')}
          <Input
            id={`${fieldId}-new-pet-name`}
            value={newPetName}
            disabled={collectionBusy || !ready}
            onChange={onNewPetNameChange}
          />
        </label>
        <div className={css.toolbar}>
          <Button
            size="sm"
            variant="primary"
            type="submit"
            disabled={collectionBusy || !ready || !newPetName.trim()}
            title={!newPetName.trim() ? t('disabledHintEnterContentToAdd') : undefined}
          >
            {t('confirmAddPet')}
          </Button>
          <Button size="sm" variant="outline" disabled={collectionBusy} onClick={onCancelAddPet}>
            {t('cancel')}
          </Button>
        </div>
      </form>}
      {confirmingPetRemoval && data !== undefined && <div className={css.stageConfirm}>
        <p className={css.hint}>{t('deletePetHint')}</p>
        <div className={css.toolbar}>
          <Button
            size="sm"
            variant="outline"
            className={css.dangerButton}
            data-danger-confirm=""
            disabled={collectionBusy || !ready || collection.pets.length <= 1}
            title={collection.pets.length <= 1 ? t('disabledHintKeepAtLeastOnePet') : undefined}
            aria-label={`${t('confirmDeletePet')} ${data.profile.name}`}
            onClick={onConfirmRemovePet}
          >
            {t('confirmDeletePet')}
          </Button>
          <Button
            size="sm"
            variant="outline"
            disabled={collectionBusy}
            onClick={onCancelRemovePet}
          >
            {t('cancel')}
          </Button>
        </div>
      </div>}
    </section>
  )
}

export function PetSizeAndMarginsDetails({
  petId,
  fieldId,
  profileDraft,
  displayedSizeText,
  parsedSizePx,
  validSizePx,
  numericProfileDrafts,
  validSizePercent,
  validOffsetX,
  validOffsetY,
  ready,
  t,
  onSizePxChange,
  onRestoreDefaultSize,
  onSizePercentChange,
  onSizePercentBlur,
  onOffsetXChange,
  onOffsetXBlur,
  onOffsetYChange,
  onOffsetYBlur,
}: {
  readonly petId: string
  readonly fieldId: string
  readonly profileDraft: PetProfile
  readonly displayedSizeText: string
  readonly parsedSizePx: number
  readonly validSizePx: boolean
  readonly numericProfileDrafts: Readonly<Partial<Record<'sizePercent' | 'offsetX' | 'offsetY', string>>>
  readonly validSizePercent: boolean
  readonly validOffsetX: boolean
  readonly validOffsetY: boolean
  readonly ready: boolean
  readonly t: TranslateNS<typeof NS>
  readonly onSizePxChange: (event: ChangeEvent<HTMLInputElement>) => void
  readonly onRestoreDefaultSize: () => void
  readonly onSizePercentChange: (event: ChangeEvent<HTMLInputElement>) => void
  readonly onSizePercentBlur: () => void
  readonly onOffsetXChange: (event: ChangeEvent<HTMLInputElement>) => void
  readonly onOffsetXBlur: () => void
  readonly onOffsetYChange: (event: ChangeEvent<HTMLInputElement>) => void
  readonly onOffsetYBlur: () => void
}): React.JSX.Element {
  const hasInvalid = !validSizePx || !validSizePercent || !validOffsetX || !validOffsetY
  const [expanded, setExpanded] = useState(hasInvalid)
  const isOpen = expanded || hasInvalid
  const handleToggle = (event: SyntheticEvent<HTMLDetailsElement>): void => {
    setExpanded(event.currentTarget.open)
  }
  const summaryReadout = `${displayedSizeText || String(profileDraft.sizePx)}${t('sizeUnitPx')} · ${String(profileDraft.sizePercent)}% · ${String(profileDraft.offsetX)} / ${String(profileDraft.offsetY)}`

  return (
    <details
      className={css.advancedDisclosure}
      data-pet-size-margins-details=""
      data-invalid={hasInvalid || undefined}
      open={isOpen}
      onToggle={handleToggle}
    >
      <summary className={css.advancedDisclosureSummary}>
        <span className={css.sectionTitle}>{t('sizeAndMargins')}</span>
        <span className={css.advancedDisclosureMeta}>
          <span>{summaryReadout}</span>
          <svg
            className={css.advancedDisclosureChevron}
            width="14"
            height="14"
            viewBox="0 0 16 16"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <path d="M4.5 6.25 8 9.75l3.5-3.5" />
          </svg>
        </span>
      </summary>
      <div className={css.advancedDisclosureBody}>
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
        <div className={css.fieldGridThree}>
          <label htmlFor={`${fieldId}-screen-limit`} className={css.field}>
            <span className={css.fieldLabel}>{t('screenLimit')}</span>
            <Input
              id={`${fieldId}-screen-limit`}
              type="number"
              min={1}
              max={100}
              aria-invalid={!validSizePercent || undefined}
              value={numericProfileDrafts.sizePercent ?? String(profileDraft.sizePercent)}
              disabled={!ready}
              onChange={onSizePercentChange}
              onBlur={onSizePercentBlur}
            />
            {!validSizePercent && <small className={css.hint} role="alert">{t('invalidScreenLimit')}</small>}
          </label>
          <label htmlFor={`${fieldId}-offset-x`} className={css.field}>
            <span className={css.fieldLabel}>{t('offsetX')}</span>
            <Input
              id={`${fieldId}-offset-x`}
              type="number"
              aria-invalid={!validOffsetX || undefined}
              value={numericProfileDrafts.offsetX ?? String(profileDraft.offsetX)}
              disabled={!ready}
              onChange={onOffsetXChange}
              onBlur={onOffsetXBlur}
            />
            {!validOffsetX && <small className={css.hint} role="alert">{t('invalidOffset')}</small>}
          </label>
          <label htmlFor={`${fieldId}-offset-y`} className={css.field}>
            <span className={css.fieldLabel}>{t('offsetY')}</span>
            <Input
              id={`${fieldId}-offset-y`}
              type="number"
              aria-invalid={!validOffsetY || undefined}
              value={numericProfileDrafts.offsetY ?? String(profileDraft.offsetY)}
              disabled={!ready}
              onChange={onOffsetYChange}
              onBlur={onOffsetYBlur}
            />
            {!validOffsetY && <small className={css.hint} role="alert">{t('invalidOffset')}</small>}
          </label>
        </div>
      </div>
    </details>
  )
}

export function PetStartupGreetingDetails({
  petId,
  ready,
  desktopAvailable,
  greetingMode,
  greetingLines,
  greetingHelpId,
  greetingLineError,
  startupStatus,
  t,
  onGreetingModeChange,
  onGreetingLinesChange,
  onPreviewStartupGreeting,
}: {
  readonly petId: string
  readonly ready: boolean
  readonly desktopAvailable: boolean
  readonly greetingMode: 'off' | 'display' | 'speak'
  readonly greetingLines: readonly string[]
  readonly greetingHelpId: string
  readonly greetingLineError: PetKey | undefined
  readonly startupStatus: StartupGreetingStatus | undefined
  readonly t: TranslateNS<typeof NS>
  readonly onGreetingModeChange: (value: 'off' | 'display' | 'speak') => void
  readonly onGreetingLinesChange: (lines: string[]) => void
  readonly onPreviewStartupGreeting: () => void
}): React.JSX.Element {
  void petId
  return (
    <section className={css.flatSection} data-invalid={greetingLineError !== undefined || undefined}>
      <div className={css.sectionHeader}>
        <h3 className={css.sectionTitle}>{t('startupGreetingFeature')}</h3>
        <span className={css.sectionValue}>
          {t(greetingMode === 'off' ? 'startupGreetingOff' : greetingMode === 'display' ? 'startupGreetingDisplay' : 'startupGreetingSpeak')}
        </span>
      </div>
      <div className={css.sectionBody}>
        <div className={css.settingMeta}>
          <PetSelectMenu<'off' | 'display' | 'speak'>
            label={t('startupGreetingFeature')}
            disabled={!ready}
            value={greetingMode}
            onChange={onGreetingModeChange}
            options={[
              { value: 'off', label: t('startupGreetingOff') },
              { value: 'display', label: t('startupGreetingDisplay') },
              { value: 'speak', label: t('startupGreetingSpeak') },
            ]}
          />
          <label className={css.field}>
            <span className={css.fieldLabel}>{t('startupGreetingLines')}</span>
            <textarea
              className={css.greetingInput}
              disabled={!ready}
              rows={2}
              aria-describedby={greetingHelpId}
              aria-invalid={greetingLineError !== undefined}
              value={greetingLines.join('\n')}
              placeholder={t('startupGreetingDefault')}
              onChange={(event) => { onGreetingLinesChange(event.target.value.split('\n')) }}
            />
          </label>
          <small id={greetingHelpId} className={`${css.hint} ${css.greetingHelp}`} role={greetingLineError === undefined ? undefined : 'alert'}>
            {t(greetingLineError ?? 'startupGreetingLimits')}
          </small>
          <Button
            size="sm"
            variant="outline"
            disabled={!ready || !desktopAvailable || greetingLineError !== undefined}
            title={
              !desktopAvailable
                ? t('disabledHintDesktopOnly')
                : greetingLineError !== undefined
                  ? t(greetingLineError)
                  : undefined
            }
            onClick={onPreviewStartupGreeting}
          >
            {t('startupGreetingPreview')}
          </Button>
          {startupStatus !== undefined && <small role="status" className={css.hint}>{t(`startupStatus_${startupStatus}`)}</small>}
        </div>
      </div>
    </section>
  )
}

export function PetPhysicsAndGlobalDetails({
  profileDraft,
  validPhysics,
  validFrequency,
  ready,
  isWebCarrier,
  physicsGrid,
  frequencyGrid,
  t,
  onTopBounceChange,
  onCollisionShakeChange,
  onNotificationsChange,
  onClickSoundChange,
  onLockScreenChange,
}: {
  readonly profileDraft: PetProfile | null
  readonly validPhysics: boolean
  readonly validFrequency: boolean
  readonly ready: boolean
  readonly isWebCarrier: boolean
  readonly physicsGrid: ReactNode
  readonly frequencyGrid: ReactNode
  readonly t: TranslateNS<typeof NS>
  readonly onTopBounceChange: (checked: boolean) => void
  readonly onCollisionShakeChange: (checked: boolean) => void
  readonly onNotificationsChange: (checked: boolean) => void
  readonly onClickSoundChange: (checked: boolean) => void
  readonly onLockScreenChange: (checked: boolean) => void
}): React.JSX.Element {
  return (
    <>
      <section className={css.flatSection} data-invalid={!validPhysics || !validFrequency || undefined}>
        <div className={css.sectionHeader}>
          <h3 className={css.sectionTitle}>{t('physicsTitle')}</h3>
        </div>
        <div className={css.sectionBody}>
          {profileDraft !== null && <>
            {physicsGrid}
            {([
              { key: 'topBounce', labelKey: 'topBounce', checked: profileDraft.physics.topBounce, onChange: onTopBounceChange },
              { key: 'collisionShake', labelKey: 'collisionShake', checked: profileDraft.physics.collisionShake, onChange: onCollisionShakeChange },
            ] as const).map(item => (
              <div key={item.key} className={css.switchRow}>
                <span className={css.switchTitle}>{t(item.labelKey)}</span>
                <Switch
                  label={t(item.labelKey)}
                  checked={item.checked}
                  disabled={!ready}
                  onChange={item.onChange}
                />
              </div>
            ))}
          </>}
          <h2>{t('frequencyTitle')}</h2>
          {profileDraft !== null && frequencyGrid}
        </div>
      </section>

      {profileDraft !== null && (
        <div className={css.settingItem} data-pet-click-sound-row="">
          <div className={css.switchRow}>
            <span className={css.switchTitle}>{t('clickSound')}</span>
            <Switch
              label={t('clickSound')}
              checked={profileDraft.clickSound}
              disabled={!ready}
              onChange={onClickSoundChange}
            />
          </div>
        </div>
      )}

      {!isWebCarrier && (
        <section className={css.flatSection}>
          <div className={css.sectionHeader}>
            <h3 className={css.sectionTitle}>{t('globalTitle')}</h3>
          </div>
          <div className={css.sectionBody}>
            {profileDraft !== null && ([
              { key: 'notifications', labelKey: 'systemNotify', checked: profileDraft.notifications, onChange: onNotificationsChange },
              { key: 'lockScreen', labelKey: 'lockScreen', checked: profileDraft.lockScreen, onChange: onLockScreenChange },
            ] as const).map(item => (
              <div key={item.key} className={css.switchRow}>
                <span className={css.switchTitle}>{t(item.labelKey)}</span>
                <Switch
                  label={t(item.labelKey)}
                  checked={item.checked}
                  disabled={!ready}
                  onChange={item.onChange}
                />
              </div>
            ))}
          </div>
        </section>
      )}
    </>
  )
}
