/** Workspace save/replace/conflict recovery bars and rename graph modal for `GraphToolbarOverlays`. */
import { isImeComposing } from '@deepseek-ai/dsh-client-ui-avenlo-kit/client'
import { Button, Input, Modal } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { useCallback } from 'react'
import type * as React from 'react'
import { resolveRenameTargetPath, slugifyGraphStem, type RenameTarget } from './graph-tab-helpers.ts'
import type { GraphFile } from './graph.ts'
import type { GraphKey } from './locales.ts'
import type { GraphMergeConflict } from './merge.ts'
import type { GraphSelectionRemote } from './selection-remote.ts'
import css from './GraphTab.module.css'

/** Props for {@link GraphRecoveryBanners}. */
export interface GraphRecoveryBannersProps {
  readonly t: (key: GraphKey) => string
  readonly workspacePathId: string
  readonly workspacePathInput?: string | undefined
  readonly workspaceSaving: boolean
  readonly pendingReplace: boolean
  readonly externalText?: string | undefined
  readonly casConflict: boolean
  readonly conflictDetails: readonly GraphMergeConflict[]
  readonly conflictPreview?: GraphFile | undefined
  readonly onWorkspacePathChange: (value: string) => void
  readonly onWorkspaceSaveSubmit: () => void
  readonly onWorkspaceSaveCancel: () => void
  readonly onConfirmPendingReplace: () => void
  readonly onCancelPendingReplace: () => void
  readonly onLoadExternal: () => void
  readonly onAcceptNonConflicting: () => void
  readonly onKeepLocal: () => void
}

/**
 * Workspace save prompt, replace confirmation alert, and external change / conflict merge recovery banner.
 * @param props - Banner visibility flags, conflict details, and recovery action callbacks.
 * @returns Rendered recovery bars.
 */
export function GraphRecoveryBanners({
  t,
  workspacePathId,
  workspacePathInput,
  workspaceSaving,
  pendingReplace,
  externalText,
  casConflict,
  conflictDetails,
  conflictPreview,
  onWorkspacePathChange,
  onWorkspaceSaveSubmit,
  onWorkspaceSaveCancel,
  onConfirmPendingReplace,
  onCancelPendingReplace,
  onLoadExternal,
  onAcceptNonConflicting,
  onKeepLocal,
}: GraphRecoveryBannersProps): React.JSX.Element {
  const conflictSummaryInfo = conflictDetails.length > 0
    ? t('conflictItemsLabel').replace(
      '{items}',
      conflictDetails.map(item => `${item.label} (${item.id})`).join('、'),
    )
    : undefined

  return (
    <>
      {workspacePathInput !== undefined && (
        <form
          className={css.proposal}
          aria-label={t('saveWorkspace')}
          onKeyDown={(event) => {
            if (event.key === 'Escape' && !isImeComposing(event)) {
              event.preventDefault()
              event.stopPropagation()
              onWorkspaceSaveCancel()
            }
          }}
          onSubmit={(event) => {
            event.preventDefault()
            onWorkspaceSaveSubmit()
          }}
        >
          <label htmlFor={workspacePathId}>
            {t('workspaceGraphPath')}
            <input
              id={workspacePathId}
              required
              aria-label={t('workspaceGraphPath')}
              value={workspacePathInput}
              onChange={(event) => { onWorkspacePathChange(event.target.value) }}
              onKeyDown={(event) => {
                if (event.key === 'Enter' && isImeComposing(event)) {
                  event.preventDefault()
                }
              }}
              disabled={workspaceSaving}
            />
          </label>
          <div className={css.proposalActions}>
            <button type="submit" disabled={workspaceSaving}>{t('saveWorkspace')}</button>
            <button
              type="button"
              disabled={workspaceSaving}
              onClick={onWorkspaceSaveCancel}
            >{t('cancel')}</button>
          </div>
        </form>
      )}
      {pendingReplace && (
        <div
          className={css.proposal}
          role="alert"
          onKeyDown={(event) => {
            if (event.key === 'Escape' && !isImeComposing(event)) {
              event.preventDefault()
              event.stopPropagation()
              onCancelPendingReplace()
            }
          }}
        >
          <span>{t('confirmReplace')}</span>
          <div className={css.proposalActions}>
            <button type="button" onClick={onConfirmPendingReplace}>{t('replaceConfirm')}</button>
            <button type="button" onClick={onCancelPendingReplace}>{t('cancel')}</button>
          </div>
        </div>
      )}
      {(externalText !== undefined || casConflict) && (
        <div className={css.proposal} role="status">
          <div className={css.proposalText}>
            <span>
              {conflictDetails.length > 0 || casConflict ? t('externalConflict') : t('externalChange')}
            </span>
            {conflictSummaryInfo !== undefined && (
              <span className={css.conflictList}>{conflictSummaryInfo}</span>
            )}
            {conflictPreview !== undefined && (
              <span className={css.conflictList}>
                {t('partialMergePreview')
                  .replace('{nodes}', String(conflictPreview.nodes.length))
                  .replace('{edges}', String(conflictPreview.edges.length))}
              </span>
            )}
          </div>
          <div className={css.proposalActions}>
            <button type="button" onClick={onLoadExternal}>{t('loadExternal')}</button>
            {conflictPreview !== undefined && (
              <button type="button" onClick={onAcceptNonConflicting}>
                {t('mergeNonConflicting')}
              </button>
            )}
            <button type="button" onClick={onKeepLocal}>{t('keepMine')}</button>
          </div>
        </div>
      )}
    </>
  )
}

/** Props for {@link GraphRenameModal}. */
export interface GraphRenameModalProps {
  readonly t: (key: GraphKey) => string
  readonly fieldIdPrefix: string
  readonly selection?: GraphSelectionRemote | undefined
  readonly renameTarget?: RenameTarget | undefined
  readonly renaming: boolean
  readonly onChangeRenameTarget: React.Dispatch<React.SetStateAction<RenameTarget | undefined>>
  readonly onSubmitRename: () => void
}

/**
 * Rename modal dialog for graph display name and workspace filename stem.
 * @param props - Active rename target, submission flag, and state setters.
 * @returns Rendered modal dialog.
 */
export function GraphRenameModal({
  t,
  fieldIdPrefix,
  selection,
  renameTarget,
  renaming,
  onChangeRenameTarget,
  onSubmitRename,
}: GraphRenameModalProps): React.JSX.Element {
  const renameFormId = `${fieldIdPrefix}-rename-form`
  const renameNameId = `${fieldIdPrefix}-rename-name`
  const renameStemId = `${fieldIdPrefix}-rename-stem`

  const handleCloseRenameModal = useCallback(() => {
    if (!renaming) onChangeRenameTarget(undefined)
  }, [onChangeRenameTarget, renaming])
  const handleCancelRenameModal = useCallback(() => {
    onChangeRenameTarget(undefined)
  }, [onChangeRenameTarget])
  const handleRenameInputKeyDown = useCallback((event: React.KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'Enter' && isImeComposing(event)) {
      event.preventDefault()
    }
  }, [])
  const handleRenameNameChange = useCallback((event: React.ChangeEvent<HTMLInputElement>) => {
    const nextName = event.currentTarget.value
    onChangeRenameTarget((current) => {
      if (current === undefined) return undefined
      return {
        ...current,
        name: nextName,
        stem: current.stemTouched
          ? current.stem
          : slugifyGraphStem(nextName, t('untitledGraphStem')),
      }
    })
  }, [onChangeRenameTarget, t])
  const handleRenameStemChange = useCallback((event: React.ChangeEvent<HTMLInputElement>) => {
    const nextStem = event.currentTarget.value
    onChangeRenameTarget(current => (current === undefined ? undefined : {
      ...current,
      stem: nextStem,
      stemTouched: true,
    }))
  }, [onChangeRenameTarget])

  return (
    <Modal
      open={renameTarget !== undefined}
      onClose={handleCloseRenameModal}
      title={t('renameGraphTitle')}
      closeLabel={t('close')}
      footer={(
        <div className={css.renameFooter}>
          <Button
            variant="outline"
            size="sm"
            disabled={renaming}
            onClick={handleCancelRenameModal}
          >{t('cancel')}</Button>
          <Button
            type="submit"
            form={renameFormId}
            variant="primary"
            size="sm"
            disabled={renaming || (renameTarget?.name.trim() ?? '') === ''}
          >{t('saveRename')}</Button>
        </div>
      )}
    >
      {renameTarget !== undefined && (
        <form
          id={renameFormId}
          className={css.renameForm}
          onSubmit={(event) => {
            event.preventDefault()
            onSubmitRename()
          }}
        >
          <label className={css.renameField} htmlFor={renameNameId}>
            <span>{t('graphDisplayName')}</span>
            <Input
              id={renameNameId}
              data-modal-autofocus
              value={renameTarget.name}
              disabled={renaming}
              maxLength={120}
              placeholder={t('graphDisplayNamePlaceholder')}
              onKeyDown={handleRenameInputKeyDown}
              onChange={handleRenameNameChange}
            />
          </label>
          {renameTarget.path !== undefined && selection?.renameGraph !== undefined && (
            <>
              <label className={css.renameField} htmlFor={renameStemId}>
                <span>{t('graphFileStem')}</span>
                <Input
                  id={renameStemId}
                  value={renameTarget.stem}
                  disabled={renaming}
                  maxLength={80}
                  onKeyDown={handleRenameInputKeyDown}
                  onChange={handleRenameStemChange}
                />
              </label>
              <p className={css.renamePreview}>
                {t('graphFilePreview').replace('{path}', resolveRenameTargetPath(renameTarget.path, renameTarget.stem, t('untitledGraphStem')))}
              </p>
            </>
          )}
        </form>
      )}
    </Modal>
  )
}
