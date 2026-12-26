import type React from 'react'
import { useCallback, useEffect, useRef, useState, type ChangeEvent, type DragEvent, type KeyboardEvent, type SyntheticEvent } from 'react'
import { Button, Input, Pill } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { HomeCard } from '../HomeCard.tsx'
import lifeCss from '../LifestylePanels.module.css'
import {
  QQ_STICKER_TAG_CHIPS,
  translateQqErrorCode,
  type QqLocale,
  type QqTranslator,
} from './locales.ts'
import type { QqCompanionUiRemote, QqStickerFilter, QqStickerRecord } from './qq-contract.ts'
import { stickerMatchesFilter } from './qq-ui-controller.ts'
import qqCss from './QqCompanionPane.module.css'
import stCss from './QqStickersPanel.module.css'

/** Client-side maximum upload file size (8 MiB), matching consumer gallery guardrails. */
export const MAX_STICKER_UPLOAD_BYTES = 8 * 1024 * 1024

const UPLOAD_ACCEPT = 'image/png,image/jpeg,image/gif,image/webp'
const ALLOWED_UPLOAD_MIMES: ReadonlySet<string> = new Set([
  'image/png',
  'image/jpeg',
  'image/jpg',
  'image/gif',
  'image/webp',
])
const ALLOWED_UPLOAD_EXT_RE = /\.(?:png|jpe?g|gif|webp)$/iu
const FORBIDDEN_UPLOAD_EXT_RE = /\.(?:svg|svgz|html?|xhtml|xml|js|mjs|cjs|ts|exe|bat|cmd|ps1|sh)$/iu
const SAFE_PREVIEW_PREFIX_RE = /^data:image\/(?:png|jpeg|jpg|gif|webp);base64,/iu
const INVALID_BASE64_CHAR_RE = /[^A-Za-z0-9+/=\s]/u

const UPLOAD_PRESET_CHIPS = QQ_STICKER_TAG_CHIPS.filter(chip => chip.filterValue !== '')

function parseInlineTagsInput(raw: string): string[] {
  const out: string[] = []
  for (const piece of raw.split(/[,，、\s]+/u)) {
    const clean = piece.trim()
    if (!clean || out.includes(clean)) continue
    out.push(clean)
    if (out.length >= 6) break
  }
  return out
}

type StickerValidationErrorKey =
  | 'qq.err.sticker_unsupported_type'
  | 'qq.err.sticker_empty_file'
  | 'qq.err.sticker_too_large'

function isSafeStickerPreviewUrl(url: string | undefined): url is string {
  if (typeof url !== 'string') return false
  const trimmed = url.trim()
  const match = SAFE_PREVIEW_PREFIX_RE.exec(trimmed)
  if (!match) return false
  const payload = trimmed.slice(match[0].length)
  return payload.length > 0 && !INVALID_BASE64_CHAR_RE.test(payload)
}

function validateStickerFile(file: File): StickerValidationErrorKey | null {
  const name = file.name.trim()
  if (FORBIDDEN_UPLOAD_EXT_RE.test(name)) return 'qq.err.sticker_unsupported_type'
  const mime = file.type.trim().toLowerCase()
  if (mime.length > 0) {
    if (!ALLOWED_UPLOAD_MIMES.has(mime)) return 'qq.err.sticker_unsupported_type'
  } else if (!ALLOWED_UPLOAD_EXT_RE.test(name)) {
    return 'qq.err.sticker_unsupported_type'
  }
  if (file.size <= 0) return 'qq.err.sticker_empty_file'
  if (file.size > MAX_STICKER_UPLOAD_BYTES) return 'qq.err.sticker_too_large'
  return null
}

function readFileAsBase64Payload(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => {
      const raw = typeof reader.result === 'string' ? reader.result.trim() : ''
      if (!raw) {
        reject(new Error('qq.err.sticker_read_failed'))
        return
      }
      if (SAFE_PREVIEW_PREFIX_RE.test(raw)) {
        resolve(raw)
        return
      }
      const comma = raw.indexOf(',')
      const stripped = comma >= 0 ? raw.slice(comma + 1).trim() : raw
      if (!stripped) {
        reject(new Error('qq.err.sticker_read_failed'))
        return
      }
      resolve(stripped)
    }
    reader.onerror = () => {
      reject(new Error('qq.err.sticker_read_failed'))
    }
    reader.readAsDataURL(file)
  })
}

function StickerPlaceholderIcon({ size }: { readonly size: number }): React.JSX.Element {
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

function DisclosureChevron(): React.JSX.Element {
  return (
    <svg
      className={stCss.disclosureChevron}
      width={12}
      height={12}
      viewBox="0 0 12 12"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M2.75 4.5L6 7.75L9.25 4.5" />
    </svg>
  )
}

/** Props accepted by `QqStickersPanel`. */
export interface QqStickersPanelProps {
  readonly panelId: string
  readonly tabId: string
  readonly remote?: QqCompanionUiRemote | undefined
  readonly locale: QqLocale
  readonly t: QqTranslator
  readonly stickers: readonly QqStickerRecord[]
  readonly stickersTotal: number
  readonly stickerFilter: QqStickerFilter
  readonly busyStickerIds: ReadonlySet<string>
  readonly onSelectFilterTag: (tag: string) => void
  readonly onTogglePin: (sticker: QqStickerRecord) => void
  readonly onToggleNoRandom: (sticker: QqStickerRecord) => void
  readonly onDeleteSticker: (sticker: QqStickerRecord) => void
  readonly onStickerUpdated: (sticker: QqStickerRecord) => void
  readonly onStickerUploaded: (sticker: QqStickerRecord) => void
  readonly onUploadBatchComplete: (count: number, hiddenByFilter: boolean) => void
}

/**
 * Consumer-grade QQ Sticker gallery with visual thumbnails, multi-file upload,
 * drag-and-drop support, optional preset upload tags, and per-card pin/random/delete controls.
 * @param props - Panel identity, Remote bridge, translator, sticker state, and action callbacks.
 * @returns Stickers tabpanel element.
 */
export function QqStickersPanel(props: QqStickersPanelProps): React.JSX.Element {
  const {
    panelId,
    tabId,
    remote,
    locale,
    t,
    stickers,
    stickersTotal,
    stickerFilter,
    busyStickerIds,
    onSelectFilterTag,
    onTogglePin,
    onToggleNoRandom,
    onDeleteSticker,
    onStickerUpdated,
    onStickerUploaded,
    onUploadBatchComplete,
  } = props

  const [selectedUploadTags, setSelectedUploadTags] = useState<readonly string[]>([])
  const [uploading, setUploading] = useState(false)
  const [isDragOver, setIsDragOver] = useState(false)
  const [uploadError, setUploadError] = useState<string | null>(null)
  const [brokenPreviewUrls, setBrokenPreviewUrls] = useState<ReadonlySet<string>>(() => new Set())
  const [editingStickerId, setEditingStickerId] = useState<string | null>(null)
  const [editCaption, setEditCaption] = useState('')
  const [editTagsText, setEditTagsText] = useState('')
  const [savingEdit, setSavingEdit] = useState(false)
  const [editError, setEditError] = useState<string | null>(null)

  const fileInputRef = useRef<HTMLInputElement | null>(null)
  const editCaptionInputRef = useRef<HTMLInputElement | null>(null)
  const dragDepthRef = useRef(0)
  const uploadingRef = useRef(false)
  const savingEditRef = useRef(false)
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false }
  }, [])

  useEffect(() => {
    if (editingStickerId !== null) {
      editCaptionInputRef.current?.focus()
    }
  }, [editingStickerId])

  const activeTag = stickerFilter.tag ?? ''
  const isFiltered = activeTag.length > 0
    || Boolean(stickerFilter.query?.trim())
    || Boolean(stickerFilter.onlyPinned)
    || Boolean(stickerFilter.onlyNoRandom)
  const pinnedCount = stickers.filter(s => s.pinManual).length
  const activeTagChip = QQ_STICKER_TAG_CHIPS.find(c => c.filterValue === activeTag)
  const activeTagDisplay = activeTagChip ? t.stickerChip(activeTagChip) : activeTag
  const selectedTagDisplays = selectedUploadTags.map((tag) => {
    const chip = UPLOAD_PRESET_CHIPS.find(c => c.filterValue === tag)
    return chip ? t.stickerChip(chip) : tag
  })

  const openFilePicker = useCallback((): void => {
    if (uploadingRef.current || !remote) return
    fileInputRef.current?.click()
  }, [remote])

  const toggleUploadTag = (tagValue: string): void => {
    setSelectedUploadTags(prev =>
      (prev.includes(tagValue) ? prev.filter(item => item !== tagValue) : [...prev, tagValue]),
    )
  }

  const handleFiles = async (files: readonly File[]): Promise<void> => {
    if (files.length === 0 || !remote || uploadingRef.current) return
    uploadingRef.current = true
    setUploading(true)
    setUploadError(null)

    const tagsSnapshot = [...selectedUploadTags]
    const filterSnapshot = stickerFilter
    let uploadedCount = 0
    let visibleCount = 0
    const errors: string[] = []

    try {
      for (const file of files) {
        const validationKey = validateStickerFile(file)
        if (validationKey !== null) {
          const reason = translateQqErrorCode(validationKey, locale)
          errors.push(files.length > 1 ? t.stickers.fileErrorPrefix(file.name, reason) : reason)
          continue
        }
        try {
          const dataBase64 = await readFileAsBase64Payload(file)
          const res = await remote.uploadSticker({
            fileName: file.name,
            dataBase64,
            ...(tagsSnapshot.length > 0 ? { tags: tagsSnapshot } : {}),
          })
          if (!mountedRef.current) return
          if (res.ok) {
            uploadedCount += 1
            if (stickerMatchesFilter(res.value, filterSnapshot)) visibleCount += 1
            onStickerUploaded(res.value)
          } else {
            const reason = translateQqErrorCode(res.message || res.code, locale)
            errors.push(files.length > 1 ? t.stickers.fileErrorPrefix(file.name, reason) : reason)
          }
        } catch (err: unknown) {
          if (!mountedRef.current) return
          const raw = err instanceof Error ? err.message : 'qq.err.sticker_upload_failed'
          const reason = translateQqErrorCode(raw, locale)
          errors.push(files.length > 1 ? t.stickers.fileErrorPrefix(file.name, reason) : reason)
        }
      }
      if (!mountedRef.current) return
      if (uploadedCount > 0) {
        onUploadBatchComplete(uploadedCount, visibleCount === 0)
      }
      if (errors.length > 0) {
        const firstError = errors[0] ?? translateQqErrorCode('qq.err.sticker_upload_failed', locale)
        setUploadError(
          uploadedCount > 0
            ? t.stickers.uploadPartialSummary(uploadedCount, errors.length, firstError)
            : firstError,
        )
      }
    } finally {
      uploadingRef.current = false
      if (mountedRef.current) setUploading(false)
    }
  }

  const onFileInputChange = (event: ChangeEvent<HTMLInputElement>): void => {
    const picked = event.target.files ? Array.from(event.target.files) : []
    event.target.value = ''
    if (picked.length > 0) void handleFiles(picked)
  }

  const hasDraggedFiles = (event: DragEvent<HTMLDivElement>): boolean => {
    const types = event.dataTransfer.types
    return types.length === 0 || Array.from(types).includes('Files')
  }

  const onDragEnter = (event: DragEvent<HTMLDivElement>): void => {
    if (!hasDraggedFiles(event)) return
    event.preventDefault()
    dragDepthRef.current += 1
    setIsDragOver(true)
  }

  const onDragOver = (event: DragEvent<HTMLDivElement>): void => {
    if (!hasDraggedFiles(event)) return
    event.preventDefault()
    event.dataTransfer.dropEffect = 'copy'
  }

  const onDragLeave = (event: DragEvent<HTMLDivElement>): void => {
    if (!hasDraggedFiles(event)) return
    event.preventDefault()
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1)
    if (dragDepthRef.current === 0) setIsDragOver(false)
  }

  const onDrop = (event: DragEvent<HTMLDivElement>): void => {
    event.preventDefault()
    dragDepthRef.current = 0
    setIsDragOver(false)
    const dropped = Array.from(event.dataTransfer.files)
    if (dropped.length > 0) void handleFiles(dropped)
  }

  const markPreviewBroken = (url: string): void => {
    setBrokenPreviewUrls((prev) => {
      if (prev.has(url)) return prev
      const next = new Set(prev)
      next.add(url)
      return next
    })
  }

  const startEditSticker = useCallback((sticker: QqStickerRecord): void => {
    if (savingEditRef.current) return
    setEditingStickerId(sticker.id)
    setEditCaption(sticker.caption)
    setEditTagsText(sticker.tags.join(', '))
    setEditError(null)
  }, [])

  const cancelEditSticker = useCallback((): void => {
    if (savingEditRef.current) return
    setEditingStickerId(null)
    setEditCaption('')
    setEditTagsText('')
    setEditError(null)
  }, [])

  const submitEditSticker = async (sticker: QqStickerRecord): Promise<void> => {
    if (!remote || savingEditRef.current) return
    const trimmedCaption = editCaption.trim()
    if (!trimmedCaption) {
      setEditError(translateQqErrorCode('qq.err.sticker_caption_required', locale))
      return
    }
    const nextTags = parseInlineTagsInput(editTagsText)
    savingEditRef.current = true
    setSavingEdit(true)
    setEditError(null)
    try {
      const res = await remote.updateSticker(sticker.id, {
        caption: trimmedCaption,
        tags: nextTags,
      })
      if (!mountedRef.current) return
      if (res.ok) {
        onStickerUpdated(res.value)
        setEditingStickerId(null)
        setEditCaption('')
        setEditTagsText('')
        setEditError(null)
      } else {
        setEditError(translateQqErrorCode(res.message || res.code, locale))
      }
    } catch (err: unknown) {
      if (!mountedRef.current) return
      const msg = err instanceof Error ? err.message : 'qq.err.sticker_update_failed'
      setEditError(translateQqErrorCode(msg, locale))
    } finally {
      savingEditRef.current = false
      if (mountedRef.current) setSavingEdit(false)
    }
  }

  const onEditFormSubmit = (event: SyntheticEvent<HTMLFormElement>, sticker: QqStickerRecord): void => {
    event.preventDefault()
    void submitEditSticker(sticker)
  }

  const onEditKeyDown = useCallback((event: KeyboardEvent<HTMLInputElement>): void => {
    if (event.key === 'Escape') {
      event.preventDefault()
      cancelEditSticker()
    }
  }, [cancelEditSticker])

  const handleFilterTagClick = useCallback((event: React.MouseEvent<HTMLButtonElement>) => {
    const tag = event.currentTarget.dataset.filterTag ?? ''
    setUploadError(null)
    onSelectFilterTag(tag)
  }, [onSelectFilterTag])

  const handleShowAllClick = useCallback(() => {
    setUploadError(null)
    onSelectFilterTag('')
  }, [onSelectFilterTag])

  const handleEditCaptionChange = useCallback((event: ChangeEvent<HTMLInputElement>) => {
    setEditCaption(event.currentTarget.value)
    setEditError(prev => (prev ? null : prev))
  }, [])

  const handleEditTagsChange = useCallback((event: ChangeEvent<HTMLInputElement>) => {
    setEditTagsText(event.currentTarget.value)
    setEditError(prev => (prev ? null : prev))
  }, [])

  const handleTogglePinClick = useCallback((event: React.MouseEvent<HTMLButtonElement>) => {
    const id = event.currentTarget.dataset.stickerId
    const sticker = stickers.find(item => item.id === id)
    if (sticker !== undefined) onTogglePin(sticker)
  }, [onTogglePin, stickers])

  const handleToggleNoRandomClick = useCallback((event: React.MouseEvent<HTMLButtonElement>) => {
    const id = event.currentTarget.dataset.stickerId
    const sticker = stickers.find(item => item.id === id)
    if (sticker !== undefined) onToggleNoRandom(sticker)
  }, [onToggleNoRandom, stickers])

  const handleStartEditClick = useCallback((event: React.MouseEvent<HTMLButtonElement>) => {
    const id = event.currentTarget.dataset.stickerId
    const sticker = stickers.find(item => item.id === id)
    if (sticker !== undefined) startEditSticker(sticker)
  }, [startEditSticker, stickers])

  const handleDeleteStickerClick = useCallback((event: React.MouseEvent<HTMLButtonElement>) => {
    const id = event.currentTarget.dataset.stickerId
    const sticker = stickers.find(item => item.id === id)
    if (sticker !== undefined) onDeleteSticker(sticker)
  }, [onDeleteSticker, stickers])

  return (
    <div
      id={panelId}
      role="tabpanel"
      aria-labelledby={tabId}
      className={stCss.dropSurface}
      data-drag-over={isDragOver ? 'true' : 'false'}
      onDragEnter={onDragEnter}
      onDragOver={onDragOver}
      onDragLeave={onDragLeave}
      onDrop={onDrop}
    >
      <input
        ref={fileInputRef}
        type="file"
        multiple
        accept={UPLOAD_ACCEPT}
        aria-label={t.stickers.uploadInputAria}
        className={stCss.hiddenInput}
        disabled={uploading || !remote}
        onChange={onFileInputChange}
      />

      <HomeCard
        {...(stCss.dropCard ? { className: stCss.dropCard } : {})}
        title={t.stickersCardTitle}
        subtitle={t.stickers.summarySubtitle(stickers.length, pinnedCount, stickersTotal, isFiltered)}
        extra={(
          <Button
            size="sm"
            variant="primary"
            disabled={uploading || !remote}
            onClick={openFilePicker}
          >
            {uploading ? t.stickers.uploadingButton : t.stickers.uploadButton}
          </Button>
        )}
      >
        <div className={stCss.filterBar} role="group" aria-label={t.stickers.filterGroupAria}>
          {QQ_STICKER_TAG_CHIPS.map((chip) => {
            const selected = activeTag === chip.filterValue
            return (
              <Pill
                key={chip.filterValue || 'all'}
                active={selected}
                aria-pressed={selected}
                data-active={selected ? 'true' : 'false'}
                data-filter-tag={chip.filterValue}
                className={stCss.filterChip}
                onClick={handleFilterTagClick}
              >
                {t.stickerChip(chip)}
              </Pill>
            )
          })}
        </div>

        <div className={stCss.uploadToolbar}>
          <details className={stCss.uploadTagsDisclosure}>
            <summary
              className={stCss.uploadTagsSummary}
              data-has-tags={selectedUploadTags.length > 0 ? 'true' : 'false'}
            >
              <span>{t.stickers.uploadTagsSummary(selectedTagDisplays)}</span>
              <DisclosureChevron />
            </summary>
            <div className={stCss.uploadTagsBody}>
              <p className={lifeCss.note}>{t.stickers.uploadTagsHint}</p>
              <div className={stCss.uploadTagsRow} role="group" aria-label={t.stickers.uploadTagsGroupAria}>
                {UPLOAD_PRESET_CHIPS.map((chip) => {
                  const checked = selectedUploadTags.includes(chip.filterValue)
                  return (
                    <label
                      key={chip.filterValue}
                      className={stCss.uploadTagOption}
                      data-checked={checked ? 'true' : 'false'}
                    >
                      <input
                        type="checkbox"
                        className={qqCss.srOnly}
                        checked={checked}
                        disabled={uploading}
                        onChange={() => { toggleUploadTag(chip.filterValue) }}
                      />
                      <span>{t.stickerChip(chip)}</span>
                    </label>
                  )
                })}
                {selectedUploadTags.length > 0 && (
                  <button
                    type="button"
                    className={qqCss.inlineLink}
                    disabled={uploading}
                    onClick={() => { setSelectedUploadTags([]) }}
                  >
                    {t.stickers.uploadTagsClear}
                  </button>
                )}
              </div>
            </div>
          </details>
          {stickers.length > 0 && (
            <span className={stCss.dropHintText}>{t.stickers.dropHintInline}</span>
          )}
        </div>

        {isDragOver && (
          <div className={stCss.dropBanner} aria-live="polite">
            {t.stickers.dropOverlayText}
          </div>
        )}

        {uploadError && (
          <p role="alert" className={qqCss.errorCallout}>
            {uploadError}
          </p>
        )}

        {stickers.length === 0 ? (
          isFiltered ? (
            <div className={stCss.filteredEmpty}>
              <p className={lifeCss.note}>{t.stickers.filteredEmptyBody(activeTagDisplay)}</p>
              <Button
                size="sm"
                variant="outline"
                onClick={handleShowAllClick}
              >
                {t.stickers.showAllButton}
              </Button>
            </div>
          ) : (
            <div className={stCss.emptyDropzone}>
              <span className={stCss.emptyIcon}>
                <StickerPlaceholderIcon size={20} />
              </span>
              <h3 className={stCss.emptyHeading}>{t.stickers.emptyTitle}</h3>
              <p className={stCss.emptyCopy}>{t.stickers.emptyBody}</p>
              <p className={stCss.emptyFormatHint}>{t.stickers.emptyFormatHint}</p>
              <Button
                size="sm"
                variant="outline"
                disabled={uploading || !remote}
                onClick={openFilePicker}
              >
                {uploading ? t.stickers.uploadingButton : t.stickers.emptyUploadButton}
              </Button>
            </div>
          )
        ) : (
          <div className={stCss.stickerGrid}>
            {stickers.map((st) => {
              const isEditing = editingStickerId === st.id
              const stickerBusy = busyStickerIds.has(st.id) || (isEditing && savingEdit)
              const captionText = st.caption || t.unnamedSticker
              const metaText = t.stickerMeta(st.tags, st.sizeBytes, st.usageCount)
              const previewUrl = isSafeStickerPreviewUrl(st.previewDataUrl)
                && !brokenPreviewUrls.has(st.previewDataUrl)
                ? st.previewDataUrl
                : undefined
              return (
                <div
                  key={st.id}
                  className={stCss.stickerCard}
                  data-pinned={st.pinManual ? 'true' : 'false'}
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
                        onError={() => { markPreviewBroken(previewUrl) }}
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
                      onSubmit={(e) => { onEditFormSubmit(e, st) }}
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
                          onChange={handleEditCaptionChange}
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
                          onChange={handleEditTagsChange}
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
                          disabled={savingEdit || !remote}
                        >
                          {savingEdit ? t.stickers.editSavingButton : t.stickers.editSaveButton}
                        </Button>
                        <Button
                          size="sm"
                          variant="outline"
                          className={stCss.stickerActionBtn}
                          disabled={savingEdit}
                          onClick={cancelEditSticker}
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
                          {st.pinManual && (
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
                          aria-pressed={st.pinManual}
                          disabled={stickerBusy}
                          data-sticker-id={st.id}
                          onClick={handleTogglePinClick}
                        >
                          {st.pinManual ? t.unpinButton : t.pinButton}
                        </Button>
                        <Button
                          size="sm"
                          variant="outline"
                          className={stCss.stickerActionBtn}
                          aria-pressed={st.noRandom}
                          data-active={st.noRandom ? 'true' : 'false'}
                          data-tone="warn"
                          disabled={stickerBusy}
                          data-sticker-id={st.id}
                          onClick={handleToggleNoRandomClick}
                        >
                          {st.noRandom ? t.noRandomLockedButton : t.allowRandomButton}
                        </Button>
                        <Button
                          size="sm"
                          variant="outline"
                          className={stCss.stickerActionBtn}
                          disabled={stickerBusy || !remote}
                          data-sticker-id={st.id}
                          onClick={handleStartEditClick}
                        >
                          {t.stickers.editButton}
                        </Button>
                        <Button
                          size="sm"
                          variant="ghost"
                          className={`${stCss.stickerActionBtn ?? ''} ${stCss.stickerDeleteBtn ?? ''}`}
                          disabled={stickerBusy}
                          data-sticker-id={st.id}
                          onClick={handleDeleteStickerClick}
                        >
                          {t.deleteButton}
                        </Button>
                      </div>
                    </>
                  )}
                </div>
              )
            })}
          </div>
        )}
      </HomeCard>
    </div>
  )
}
