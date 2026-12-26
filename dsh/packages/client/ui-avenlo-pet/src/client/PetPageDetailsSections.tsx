/**
 * Collection switcher card, size/margins details, startup greeting details, and physics/global
 * preference details extracted from `PetPage.tsx` to keep the page cleanly below its ceiling.
 */
import type { ChangeEvent, ReactNode } from 'react'
import { Button, Checkbox, Input } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { PetProfile, PetView } from '@deepseek-ai/dsh-avenlo-pet/types'
import type { NS, PetKey } from './locales.ts'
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
  fieldId,
  profileDraft,
  numericProfileDrafts,
  validSizePercent,
  validOffsetX,
  validOffsetY,
  ready,
  t,
  onSizePercentChange,
  onSizePercentBlur,
  onOffsetXChange,
  onOffsetXBlur,
  onOffsetYChange,
  onOffsetYBlur,
}: {
  readonly fieldId: string
  readonly profileDraft: PetProfile
  readonly numericProfileDrafts: Readonly<Partial<Record<'sizePercent' | 'offsetX' | 'offsetY', string>>>
  readonly validSizePercent: boolean
  readonly validOffsetX: boolean
  readonly validOffsetY: boolean
  readonly ready: boolean
  readonly t: TranslateNS<typeof NS>
  readonly onSizePercentChange: (event: ChangeEvent<HTMLInputElement>) => void
  readonly onSizePercentBlur: () => void
  readonly onOffsetXChange: (event: ChangeEvent<HTMLInputElement>) => void
  readonly onOffsetXBlur: () => void
  readonly onOffsetYChange: (event: ChangeEvent<HTMLInputElement>) => void
  readonly onOffsetYBlur: () => void
}): React.JSX.Element {
  return (
    <details className={css.detailsCard} data-invalid={!validSizePercent || !validOffsetX || !validOffsetY || undefined}>
      <summary>{t('sizeAndMargins')}</summary>
      <div className={css.detailsBody}>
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
    <details className={css.detailsCard} data-invalid={greetingLineError !== undefined || undefined}>
      <summary>
        {t('startupGreetingFeature')}
        <span className={css.summaryValue}>
          {t(greetingMode === 'off' ? 'startupGreetingOff' : greetingMode === 'display' ? 'startupGreetingDisplay' : 'startupGreetingSpeak')}
        </span>
      </summary>
      <div className={css.detailsBody}>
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
    </details>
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
      <details className={css.detailsCard} data-invalid={!validPhysics || !validFrequency || undefined}>
        <summary>{t('physicsTitle')}</summary>
        <div className={css.detailsBody}>
          {profileDraft !== null && <>
            {physicsGrid}
            <div className={css.checkGrid}>
              {([
                { key: 'topBounce', labelKey: 'topBounce', checked: profileDraft.physics.topBounce, onChange: onTopBounceChange },
                { key: 'collisionShake', labelKey: 'collisionShake', checked: profileDraft.physics.collisionShake, onChange: onCollisionShakeChange },
              ] as const).map(item => (
                <Checkbox
                  key={item.key}
                  label={t(item.labelKey)}
                  checked={item.checked}
                  disabled={!ready}
                  onChange={item.onChange}
                />
              ))}
            </div>
          </>}
          <h2>{t('frequencyTitle')}</h2>
          {profileDraft !== null && frequencyGrid}
        </div>
      </details>

      <details className={css.detailsCard} data-pet-desktop-only={isWebCarrier ? 'true' : undefined}>
        <summary>
          <span>{t('globalTitle')}</span>
          {isWebCarrier && (
            <span className={`${css.statusPill} ${css.webDesktopSummaryBadge}`}>{t('webDesktopOnlyBadge')}</span>
          )}
        </summary>
        <div className={css.detailsBody}>
          {profileDraft !== null && (
            <div className={css.checkGrid}>
              {([
                { key: 'notifications', labelKey: 'systemNotify', checked: profileDraft.notifications, onChange: onNotificationsChange },
                { key: 'clickSound', labelKey: 'clickSound', checked: profileDraft.clickSound, onChange: onClickSoundChange },
                { key: 'lockScreen', labelKey: 'lockScreen', checked: profileDraft.lockScreen, onChange: onLockScreenChange },
              ] as const).map(item => (
                <Checkbox
                  key={item.key}
                  label={t(item.labelKey)}
                  checked={item.checked}
                  disabled={!ready}
                  onChange={item.onChange}
                />
              ))}
            </div>
          )}
        </div>
      </details>
    </>
  )
}
