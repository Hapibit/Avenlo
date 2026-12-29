/**
 * Collection switcher card extracted from `PetPage.tsx` to keep the page readable.
 */
import type { ChangeEvent } from 'react'
import { Button, Input } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { PetView } from '@deepseek-ai/dsh-avenlo-pet/types'
import type { NS } from './locales.ts'
import type { PetCollectionView } from './types.ts'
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
