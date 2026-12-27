/** Memoized QQ sticker tile isolating inline caption/tag editing from sibling thumbnail renders. */
import type React from 'react'
import { memo, useCallback, type ChangeEvent, type KeyboardEvent, type RefObject, type SyntheticEvent } from 'react'
import { Button, Input } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { QqTranslator } from './locales.ts'
import type { QqStickerRecord } from './qq-contract.ts'
import qqCss from './QqCompanionPane.module.css'
import stCss from './QqStickersPanel.module.css'

/** Vector placeholder rendered when a sticker has no preview image or fails decoding. */
export function StickerPlaceholderIcon({ size }: { readonly size: number }): React.JSX.Element {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <rect x="3" y="4" width="18" height="16" rx="2.5" />
      <circle cx="9" cy="10" r="1.5" />
      <path d="M21 15.5l-4.5-4.5-5.5 5.5-2.5-2.5L3 19" />
    </svg>
  )
}

/** Props accepted by {@link QqStickerCard}. */
export interface QqStickerCardProps {
  readonly sticker: QqStickerRecord
  readonly t: QqTranslator
  readonly canEdit: boolean
  readonly busy: boolean
  readonly isEditing: boolean
  readonly savingEdit: boolean
  readonly previewUrl: string | undefined
  readonly editCaption: string
  readonly editTagsText: string
  readonly editError: string | null
  readonly editCaptionInputRef: RefObject<HTMLInputElement | null> | undefined
  readonly onMarkPreviewBroken: (url: string) => void
  readonly onEditCaptionChange: (event: ChangeEvent<HTMLInputElement>) => void
  readonly onEditTagsChange: (event: ChangeEvent<HTMLInputElement>) => void
  readonly onEditKeyDown: (event: KeyboardEvent<HTMLInputElement>) => void
  readonly onSubmitEdit: (sticker: QqStickerRecord) => void
  readonly onCancelEdit: () => void
  readonly onTogglePin: (sticker: QqStickerRecord) => void
  readonly onToggleNoRandom: (sticker: QqStickerRecord) => void
  readonly onStartEdit: (sticker: QqStickerRecord) => void
  readonly onDeleteSticker: (sticker: QqStickerRecord) => void
}

/**
 * Memoized sticker card avoiding base64 thumbnail re-renders across sibling tiles while editing one card.
 * @param props - Sticker record, editing slice, preview status, and stable action callbacks.
 * @returns Rendered sticker card tile.
 */
export const QqStickerCard = memo(function QqStickerCard({
  sticker,
  t,
  canEdit,
  busy,
  isEditing,
  savingEdit,
  previewUrl,
  editCaption,
  editTagsText,
  editError,
  editCaptionInputRef,
  onMarkPreviewBroken,
  onEditCaptionChange,
  onEditTagsChange,
  onEditKeyDown,
  onSubmitEdit,
  onCancelEdit,
  onTogglePin,
  onToggleNoRandom,
  onStartEdit,
  onDeleteSticker,
}: QqStickerCardProps): React.JSX.Element {
  const captionText = sticker.caption || t.unnamedSticker
  const metaText = t.stickerMeta(sticker.tags, sticker.sizeBytes, sticker.usageCount)

  const handleImageError = useCallback(() => {
    if (previewUrl !== undefined) onMarkPreviewBroken(previewUrl)
  }, [onMarkPreviewBroken, previewUrl])

  const handleFormSubmit = useCallback((event: SyntheticEvent<HTMLFormElement>) => {
    event.preventDefault()
    onSubmitEdit(sticker)
  }, [onSubmitEdit, sticker])

  const handleTogglePin = useCallback(() => { onTogglePin(sticker) }, [onTogglePin, sticker])
  const handleToggleNoRandom = useCallback(() => { onToggleNoRandom(sticker) }, [onToggleNoRandom, sticker])
  const handleStartEdit = useCallback(() => { onStartEdit(sticker) }, [onStartEdit, sticker])
  const handleDelete = useCallback(() => { onDeleteSticker(sticker) }, [onDeleteSticker, sticker])

  return (
    <div
      className={stCss.stickerCard}
      data-pinned={sticker.pinManual ? 'true' : 'false'}
      data-editing={isEditing ? 'true' : 'false'}
    >
      <div className={stCss.stickerThumb}>
        {previewUrl ? (
          <img
            src={previewUrl}
            alt={captionText}
            className={stCss.stickerImage}
            loading="lazy"
            decoding="async"
            onError={handleImageError}
          />
        ) : (
          <div className={stCss.stickerThumbFallback}>
            <StickerPlaceholderIcon size={22} />
            <span>{t.stickers.noPreviewLabel}</span>
          </div>
        )}
      </div>
      {isEditing ? (
        <form
          className={stCss.stickerEditForm}
          aria-label={t.stickers.editFormAria}
          onSubmit={handleFormSubmit}
        >
          <label className={stCss.stickerEditField}>
            <span className={stCss.stickerEditLabel}>{t.stickers.editCaptionLabel}</span>
            <Input
              ref={editCaptionInputRef}
              type="text"
              className={stCss.stickerEditInput ?? ''}
              maxLength={48}
              placeholder={t.stickers.editCaptionPlaceholder}
              value={editCaption}
              disabled={savingEdit}
              onChange={onEditCaptionChange}
              onKeyDown={onEditKeyDown}
            />
          </label>
          <label className={stCss.stickerEditField}>
            <span className={stCss.stickerEditLabel}>{t.stickers.editTagsLabel}</span>
            <Input
              type="text"
              className={stCss.stickerEditInput ?? ''}
              maxLength={96}
              placeholder={t.stickers.editTagsPlaceholder}
              value={editTagsText}
              disabled={savingEdit}
              onChange={onEditTagsChange}
              onKeyDown={onEditKeyDown}
            />
          </label>
          {editError && (
            <p role="alert" className={stCss.stickerEditError}>{editError}</p>
          )}
          <div className={stCss.stickerEditActions}>
            <Button
              type="submit"
              size="sm"
              variant="primary"
              className={stCss.stickerActionBtn}
              disabled={savingEdit || !canEdit}
            >
              {savingEdit ? t.stickers.editSavingButton : t.stickers.editSaveButton}
            </Button>
            <Button
              size="sm"
              variant="outline"
              className={stCss.stickerActionBtn}
              disabled={savingEdit}
              onClick={onCancelEdit}
            >
              {t.stickers.editCancelButton}
            </Button>
          </div>
        </form>
      ) : (
        <>
          <div className={stCss.stickerMeta}>
            <span className={stCss.stickerTitleRow}>
              <span className={stCss.stickerCaption} title={captionText}>
                {captionText}
              </span>
              {sticker.pinManual && (
                <span className={qqCss.statusReadout} data-tone="success">
                  {t.pinnedTag}
                </span>
              )}
            </span>
            <span className={stCss.stickerMetaLine} title={metaText}>
              {metaText}
            </span>
          </div>
          <div className={stCss.stickerActions}>
            <Button
              size="sm"
              variant="outline"
              className={stCss.stickerActionBtn}
              aria-pressed={sticker.pinManual}
              disabled={busy}
              onClick={handleTogglePin}
            >
              {sticker.pinManual ? t.unpinButton : t.pinButton}
            </Button>
            <Button
              size="sm"
              variant="outline"
              className={stCss.stickerActionBtn}
              aria-pressed={sticker.noRandom}
              data-active={sticker.noRandom ? 'true' : 'false'}
              data-tone="warn"
              disabled={busy}
              onClick={handleToggleNoRandom}
            >
              {sticker.noRandom ? t.noRandomLockedButton : t.allowRandomButton}
            </Button>
            <Button
              size="sm"
              variant="outline"
              className={stCss.stickerActionBtn}
              disabled={busy || !canEdit}
              onClick={handleStartEdit}
            >
              {t.stickers.editButton}
            </Button>
            <Button
              size="sm"
              variant="ghost"
              className={`${stCss.stickerActionBtn ?? ''} ${stCss.stickerDeleteBtn ?? ''}`}
              disabled={busy}
              onClick={handleDelete}
            >
              {t.deleteButton}
            </Button>
          </div>
        </>
      )}
    </div>
  )
})
