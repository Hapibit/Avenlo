/**
 * Presentational avatar preview, built-in fallback box, growth stage row, and custom appearance
 * row subcomponents extracted from `PetAppearanceSection.tsx`.
 */
import { useCallback } from 'react'
import { Button, Tag } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { PetCustomAppearance, PetView } from '@deepseek-ai/dsh-avenlo-pet/types'
import type { NS } from './locales.ts'
import type { PetAppearanceController } from './PetAppearanceSection.tsx'
import css from './PetPage.module.css'

const BUILTIN_APPEARANCE_ID = 'dsh-pet-original'

function formatAppearanceName(id: string, t: TranslateNS<typeof NS>): string {
  if (id === BUILTIN_APPEARANCE_ID) return t('builtin')
  const cleaned = id.replace(/[-_]+/gu, ' ').trim()
  return cleaned.length > 0 ? cleaned : id
}

/**
 * Animated idle clip preview and fallback avatar tile shown inside the pet profile card.
 * @param props Active pet view, preview object URL state, and locale translator.
 * @returns Avatar preview block.
 */
export function PetAvatarPreview({
  data,
  controller,
  t,
}: {
  readonly data: PetView
  readonly controller: PetAppearanceController
  readonly t: TranslateNS<typeof NS>
}): React.JSX.Element {
  const { preview, previewKey, previewFailed, setPreviewFailed } = controller
  return <div className={css.avatarPreview}>
    <div className={css.avatarViewport} data-empty={preview?.key !== previewKey || previewFailed === previewKey}>
      {preview?.key === previewKey && previewFailed !== previewKey
        ? <video
          className={css.avatarVideo}
          src={preview.url}
          autoPlay
          muted
          loop
          playsInline
          aria-label={data.profile.name.trim() || t('currentAppearance')}
          onError={() => { setPreviewFailed(previewKey) }}
        />
        : <span className={css.avatarPlaceholder} aria-hidden="true">{Array.from((data.profile.name.trim() || t('title')).trim())[0] ?? ''}</span>}
    </div>
    {data.appearance !== null && previewFailed === previewKey && (
      <small className={css.avatarMeta}>{t('previewUnavailable')}</small>
    )}
    <small className={css.avatarMeta} title={data.appearance !== null ? `${data.appearance.id} · ${data.appearance.version}` : undefined}>
      <span>{data.appearance === null
        ? t('noAppearance')
        : data.appearance.id === BUILTIN_APPEARANCE_ID
          ? t('builtin')
          : t('customAppearanceVersion', { version: data.appearance.version })}</span>
      {data.growth.currentStageId !== null && (
        <span>{data.growth.stages.find(stage => stage.id === data.growth.currentStageId)?.label ?? t('growthOff')}</span>
      )}
    </small>
  </div>
}

/**
 * Built-in appearance fallback button shown when a custom or partial appearance is active.
 * @param props Active pet view, controller, availability flags, and locale translator.
 * @returns Built-in restoration box, or `null` when already using the built-in pack.
 */
export function PetBuiltinBox({
  data,
  controller,
  ready,
  desktopAvailable,
  t,
}: {
  readonly data: PetView
  readonly controller: PetAppearanceController
  readonly ready: boolean
  readonly desktopAvailable: boolean
  readonly t: TranslateNS<typeof NS>
}): React.JSX.Element | null {
  if (controller.isBuiltinAppearance) return null
  return <div className={css.builtinBox}>
    <div className={css.builtinTop}>
      <p className={css.hint}>{t('currentActionCount')} {data.appearance?.actions.length ?? 0}</p>
      <Button
        size="sm"
        variant="outline"
        disabled={!ready || !desktopAvailable || data.pendingAppearance !== null}
        title={!desktopAvailable ? t('disabledHintDesktopOnly') : undefined}
        onClick={controller.importBuiltin}
      >
        {t('useBuiltinActions')}
      </Button>
    </div>
    {data.growth.currentStageId !== null && <p className={css.hint}>{t('builtinGrowthHint')}</p>}
  </div>
}

export function PetGrowthStageRow({
  stage,
  isCurrentStage,
  isBinding,
  bindingRevision,
  isRemoving,
  ready,
  desktopAvailable,
  hasPendingAppearance,
  currentAppearance,
  currentRevision,
  t,
  onApplyStage,
  onStartBindStage,
  onEditStage,
  onStartRemoveStage,
  onConfirmBindStage,
  onCancelBindStage,
  onConfirmRemoveStage,
  onCancelRemoveStage,
}: {
  readonly stage: PetView['growth']['stages'][number]
  readonly isCurrentStage: boolean
  readonly isBinding: boolean
  readonly bindingRevision: number | null
  readonly isRemoving: boolean
  readonly ready: boolean
  readonly desktopAvailable: boolean
  readonly hasPendingAppearance: boolean
  readonly currentAppearance: PetView['appearance']
  readonly currentRevision: number
  readonly t: TranslateNS<typeof NS>
  readonly onApplyStage: (stageId: string) => void
  readonly onStartBindStage: (stageId: string) => void
  readonly onEditStage: (stageId: string, label: string) => void
  readonly onStartRemoveStage: (stageId: string) => void
  readonly onConfirmBindStage: (stageId: string, revision: number) => void
  readonly onCancelBindStage: () => void
  readonly onConfirmRemoveStage: (stageId: string) => void
  readonly onCancelRemoveStage: () => void
}): React.JSX.Element {
  const handleApply = useCallback(() => { onApplyStage(stage.id) }, [onApplyStage, stage.id])
  const handleStartBind = useCallback(() => { onStartBindStage(stage.id) }, [onStartBindStage, stage.id])
  const handleEdit = useCallback(() => { onEditStage(stage.id, stage.label) }, [onEditStage, stage.id, stage.label])
  const handleStartRemove = useCallback(() => { onStartRemoveStage(stage.id) }, [onStartRemoveStage, stage.id])
  const handleConfirmBind = useCallback(() => {
    if (bindingRevision !== null) onConfirmBindStage(stage.id, bindingRevision)
  }, [bindingRevision, onConfirmBindStage, stage.id])
  const handleConfirmRemove = useCallback(() => { onConfirmRemoveStage(stage.id) }, [onConfirmRemoveStage, stage.id])

  const alreadyBound = currentAppearance !== null
    && stage.appearanceId === currentAppearance.id
    && stage.appearanceVersion === currentAppearance.version

  return (
    <li>
      <div className={css.stageDetails}>
        {stage.label}
        {isCurrentStage && <Tag>{t('currentStage')}</Tag>}
      </div>
      <div className={css.toolbar}>
        <Button
          size="sm"
          variant="outline"
          disabled={!ready || !desktopAvailable || hasPendingAppearance}
          title={!desktopAvailable ? t('disabledHintDesktopOnly') : undefined}
          aria-label={`${t('applyStage')} ${stage.label}`}
          onClick={handleApply}
        >
          {t('applyStage')}
        </Button>
        <Button
          size="sm"
          variant="outline"
          disabled={!ready || hasPendingAppearance || currentAppearance === null || alreadyBound}
          title={
            currentAppearance === null
              ? t('disabledHintNeedsAppearance')
              : alreadyBound
                ? t('disabledHintAlreadyBound')
                : undefined
          }
          aria-label={`${t('useCurrentStageAppearance')} ${stage.label}`}
          onClick={handleStartBind}
        >
          {t('useCurrentStageAppearance')}
        </Button>
        <Button
          size="sm"
          variant="outline"
          disabled={!ready}
          aria-label={`${t('editStage')} ${stage.label}`}
          onClick={handleEdit}
        >
          {t('editStage')}
        </Button>
        <Button
          size="sm"
          variant="outline"
          disabled={!ready}
          aria-label={`${t('deleteStage')} ${stage.label}`}
          onClick={handleStartRemove}
        >
          {t('deleteStage')}
        </Button>
      </div>
      {isBinding && bindingRevision !== null && <div className={css.stageConfirm}>
        <p className={css.hint}>{t('bindStageHint')}</p>
        {bindingRevision !== currentRevision && <p role="status" className={css.hint}>{t('staleStageBinding')}</p>}
        <details>
          <summary>{t('previousAppearanceDetails')}</summary>
          <p title={`${stage.appearanceId} · ${stage.appearanceVersion}`}>
            {formatAppearanceName(stage.appearanceId, t)}
            {stage.appearanceId !== BUILTIN_APPEARANCE_ID ? ` · ${t('customAppearanceShortVersion', { version: stage.appearanceVersion })}` : ''}
          </p>
        </details>
        <div className={css.toolbar}>
          <Button
            size="sm"
            variant="primary"
            disabled={!ready || hasPendingAppearance || currentAppearance === null || bindingRevision !== currentRevision}
            aria-label={`${t('confirmBindStage')} ${stage.label}`}
            onClick={handleConfirmBind}
          >
            {t('confirmBindStage')}
          </Button>
          <Button size="sm" variant="outline" onClick={onCancelBindStage}>{t('cancel')}</Button>
        </div>
      </div>}
      {isRemoving && <div className={css.stageConfirm}>
        <p className={css.hint}>{t('deleteStageHint')}</p>
        <div className={css.toolbar}>
          <Button
            size="sm"
            variant="outline"
            className={css.dangerButton}
            data-danger-confirm=""
            disabled={!ready}
            aria-label={`${t('confirmDeleteStage')} ${stage.label}`}
            onClick={handleConfirmRemove}
          >
            {t('confirmDeleteStage')}
          </Button>
          <Button size="sm" variant="outline" disabled={!ready} onClick={onCancelRemoveStage}>
            {t('cancel')}
          </Button>
        </div>
      </div>}
    </li>
  )
}

export function PetCustomAppearanceRow({
  entry,
  isConfirmingRemove,
  ready,
  desktopAvailable,
  hasPendingAppearance,
  t,
  onUseEntry,
  onStartRemove,
  onConfirmRemove,
  onCancelRemove,
}: {
  readonly entry: PetCustomAppearance
  readonly isConfirmingRemove: boolean
  readonly ready: boolean
  readonly desktopAvailable: boolean
  readonly hasPendingAppearance: boolean
  readonly t: TranslateNS<typeof NS>
  readonly onUseEntry: (id: string, version: string) => void
  readonly onStartRemove: (entry: PetCustomAppearance) => void
  readonly onConfirmRemove: (entry: PetCustomAppearance) => void
  readonly onCancelRemove: () => void
}): React.JSX.Element {
  const handleUse = useCallback(() => { onUseEntry(entry.id, entry.version) }, [entry.id, entry.version, onUseEntry])
  const handleStartRemove = useCallback(() => { onStartRemove(entry) }, [entry, onStartRemove])
  const handleConfirmRemove = useCallback(() => { onConfirmRemove(entry) }, [entry, onConfirmRemove])

  const displayName = formatAppearanceName(entry.id, t)
  const rawMeta = `${entry.id} · ${entry.version}`

  return (
    <li>
      <div className={css.stageDetails} title={rawMeta}>
        <span>{displayName}</span>
        {entry.id !== BUILTIN_APPEARANCE_ID && (
          <small>{t('customAppearanceShortVersion', { version: entry.version })}</small>
        )}
        <small>{t('customAppearanceSize', { kb: Math.ceil(entry.bytes / 1024) })}</small>
        {entry.used && <Tag>{t('customAppearanceUsed')}</Tag>}
      </div>
      <div className={css.toolbar}>
        <Button
          size="sm"
          variant="outline"
          disabled={!ready || !desktopAvailable || hasPendingAppearance}
          title={!desktopAvailable ? t('disabledHintDesktopOnly') : undefined}
          onClick={handleUse}
        >
          {t('useCustomAppearance')}
        </Button>
        <Button
          size="sm"
          variant="outline"
          disabled={!ready || entry.used}
          title={entry.used ? t('disabledHintInUseCannotDelete') : undefined}
          aria-label={t('removeCustomAppearanceNamed', { id: entry.id, version: entry.version })}
          onClick={handleStartRemove}
        >
          {t('removeCustomAppearance')}
        </Button>
      </div>
      {isConfirmingRemove && <div className={css.stageConfirm}>
        <p className={css.hint}>{t('removeCustomAppearanceHint')}</p>
        <div className={css.toolbar}>
          <Button
            size="sm"
            variant="outline"
            className={css.dangerButton}
            data-danger-confirm=""
            disabled={!ready || entry.used}
            title={entry.used ? t('disabledHintInUseCannotDelete') : undefined}
            onClick={handleConfirmRemove}
          >
            {t('confirmRemoveCustomAppearance')}
          </Button>
          <Button size="sm" variant="outline" onClick={onCancelRemove}>{t('cancel')}</Button>
        </div>
      </div>}
    </li>
  )
}
