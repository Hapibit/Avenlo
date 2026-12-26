/** Cohesive presentational chrome bands extracted from {@link CompanionSettings}. */
import type React from 'react'
import { Button, Input } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { UserAddressEntry, UserAddressScene } from '@deepseek-ai/dsh-avenlo-companion/types'
import {
  COMPANION_CARD_MAX_USER_ADDRESSES,
  USER_ADDRESS_SCENES,
} from './companion-card.ts'
import { ADDRESS_SCENE_LABELS } from './companion-settings-helpers.tsx'
import type { MemoryKey, NS } from './locales.ts'
import type { CompanionSettingsSection } from './types.ts'
import css from './MemoryEntry.module.css'
import settings from './CompanionSettings.module.css'

type TranslateFn = PropsLocale<typeof NS>['t']

/** Props for {@link CompanionUserAddressesBand}. */
export interface CompanionUserAddressesBandProps {
  readonly t: TranslateFn
  readonly available: boolean
  readonly addressPoolFull: boolean
  readonly addressInput: string
  readonly addressScene: UserAddressScene
  readonly addressError: MemoryKey | null
  readonly currentUserAddresses: readonly UserAddressEntry[]
  readonly onInputChange: React.ChangeEventHandler<HTMLInputElement>
  readonly onInputKeyDown: (event: React.KeyboardEvent<HTMLInputElement>) => void
  readonly onSelectScene: (scene: UserAddressScene) => void
  readonly onAddAddress: () => void
  readonly onCycleScene: (name: string) => void
  readonly onRemoveAddress: (name: string) => void
}

/** Render the scene-tagged user-address composer and editable chip list. */
export function CompanionUserAddressesBand({
  t,
  available,
  addressPoolFull,
  addressInput,
  addressScene,
  addressError,
  currentUserAddresses,
  onInputChange,
  onInputKeyDown,
  onSelectScene,
  onAddAddress,
  onCycleScene,
  onRemoveAddress,
}: CompanionUserAddressesBandProps): React.JSX.Element {
  return (
    <div className={settings.addressBand}>
      <div className={settings.addressHead}>
        <div className={settings.addressTitleRow}>
          <span className={settings.addressTitle}>{t('userAddressesTitle')}</span>
          <span className={settings.addressCount}>
            {currentUserAddresses.length} / {COMPANION_CARD_MAX_USER_ADDRESSES}
          </span>
        </div>
        <p className={settings.cardHint}>{t('userAddressesHint')}</p>
      </div>
      <div className={settings.addressComposer}>
        <Input
          className={[css.homeInput ?? '', settings.addressInput ?? ''].filter(Boolean).join(' ')}
          aria-label={t('userAddressesTitle')}
          placeholder={t('userAddressesPlaceholder')}
          value={addressInput}
          disabled={!available || addressPoolFull}
          onChange={onInputChange}
          onKeyDown={onInputKeyDown}
        />
        <div className={settings.addressSceneRow} role="group" aria-label={t('userAddressesSceneAria')}>
          <span className={settings.addressScenePrefix}>{t('userAddressesScenePrefix')}</span>
          {USER_ADDRESS_SCENES.map((sceneKey) => {
            const selected = addressScene === sceneKey
            return (
              <button
                key={sceneKey}
                type="button"
                className={settings.addressSceneChip}
                aria-pressed={selected}
                disabled={!available || addressPoolFull}
                onClick={() => { onSelectScene(sceneKey) }}
              >
                {t(ADDRESS_SCENE_LABELS[sceneKey])}
              </button>
            )
          })}
        </div>
        <Button
          size="sm"
          variant={addressInput.trim().length > 0 ? 'primary' : 'outline'}
          className={settings.addressAddBtn ?? ''}
          disabled={!available || addressInput.trim().length === 0 || addressPoolFull}
          onClick={onAddAddress}
        >
          {t('userAddressesAdd')}
        </Button>
      </div>
      {addressError !== null && (
        <small className={settings.addressError} role="alert">{t(addressError)}</small>
      )}
      {currentUserAddresses.length === 0 ? (
        <p className={settings.addressEmpty}>{t('userAddressesEmpty')}</p>
      ) : (
        <ul className={settings.addressList}>
          {currentUserAddresses.map((entry) => {
            const sceneKey: UserAddressScene = entry.scene ?? 'default'
            const sceneLabel = t(ADDRESS_SCENE_LABELS[sceneKey])
            return (
              <li key={entry.name} className={settings.addressChip}>
                <span className={settings.addressChipName}>{entry.name}</span>
                <button
                  type="button"
                  className={settings.addressChipScene}
                  disabled={!available}
                  aria-label={t('userAddressesSceneCycleAria', { name: entry.name, scene: sceneLabel })}
                  onClick={() => { onCycleScene(entry.name) }}
                >
                  <span key={sceneKey} className={settings.addressSceneLabelPop}>{sceneLabel}</span>
                </button>
                <button
                  type="button"
                  className={settings.addressChipRemove}
                  disabled={!available}
                  aria-label={t('userAddressesRemoveAria', { name: entry.name })}
                  onClick={() => { onRemoveAddress(entry.name) }}
                >
                  ×
                </button>
              </li>
            )
          })}
        </ul>
      )}
    </div>
  )
}

/** Props for {@link CompanionFloatingSaveBar}. */
export interface CompanionFloatingSaveBarProps {
  readonly t: TranslateFn
  readonly hasRightRail: boolean
  readonly error: { readonly title: string; readonly detail: string } | null
  readonly dirtySummaryKey: MemoryKey
  readonly dirtyChangeCount: number
  readonly activeSection: CompanionSettingsSection
  readonly identityDirty: boolean
  readonly styleDirty: boolean
  readonly available: boolean
  readonly saveAllDisabled: boolean
  readonly onSelectSection: (section: CompanionSettingsSection) => void
  readonly onDiscardAll: () => void
  readonly onSaveAll: () => void
}

/** Render the bottom sticky dirty-draft summary and batch save/discard bar. */
export function CompanionFloatingSaveBar({
  t,
  hasRightRail,
  error,
  dirtySummaryKey,
  dirtyChangeCount,
  activeSection,
  identityDirty,
  styleDirty,
  available,
  saveAllDisabled,
  onSelectSection,
  onDiscardAll,
  onSaveAll,
}: CompanionFloatingSaveBarProps): React.JSX.Element {
  return (
    <div
      className={settings.floatingSaveBar}
      data-single={hasRightRail ? undefined : 'true'}
      role="region"
      aria-label={t('floatingSaveBarAria')}
      data-avenlo-floating-save-bar=""
    >
      {error !== null && (
        <p className={settings.floatingSaveError} aria-hidden="true">
          <strong>{error.title}</strong>
          {error.detail && error.detail !== error.title ? ` ${error.detail}` : ''}
        </p>
      )}
      <div className={settings.floatingSaveMeta}>
        <span className={settings.floatingDirtyLabel}>{t(dirtySummaryKey)}</span>
        {dirtyChangeCount > 0 && (
          <span key={dirtyChangeCount} className={settings.floatingCountBadge} data-avenlo-dirty-count="">
            {t('floatingChangeCount', { count: dirtyChangeCount })}
          </span>
        )}
        {activeSection !== 'identity' && identityDirty && (
          <button
            type="button"
            className={settings.floatingJumpBtn}
            onClick={() => { onSelectSection('identity') }}
          >
            {t('floatingJumpIdentity')}
          </button>
        )}
        {activeSection !== 'expression' && styleDirty && (
          <button
            type="button"
            className={settings.floatingJumpBtn}
            onClick={() => { onSelectSection('expression') }}
          >
            {t('floatingJumpExpression')}
          </button>
        )}
      </div>
      <div className={settings.floatingSaveActions}>
        <Button size="sm" variant="ghost" disabled={!available} onClick={onDiscardAll}>
          {t('floatingDiscardAll')}
        </Button>
        <Button
          size="sm"
          variant="primary"
          className={settings.floatingSavePrimary ?? ''}
          disabled={saveAllDisabled}
          onClick={onSaveAll}
        >
          {t('floatingSaveAll')}
        </Button>
      </div>
    </div>
  )
}
