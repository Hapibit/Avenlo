/** Visual-capture tool card archetype with lazy abortable thumbnail loading. */
import { memo, useEffect, useState, type ReactNode } from 'react'
import clsx from 'clsx'
import type { AvenloKeyValueField } from './AvenloKeyValueCard.tsx'
import { AvenloToolRow, useDisclosureState, type AvenloToolStatus } from './AvenloToolRow.tsx'
import { isSafeVisualImageUrl, type AvenloVisualImageSource } from './tool-card-helpers.ts'
import css from './AvenloToolCard.module.css'

export type { AvenloVisualImageSource } from './tool-card-helpers.ts'

/** Badge descriptor rendered above visual capture thumbnails. */
export interface AvenloVisualBadge {
  readonly label: string
  readonly tone?: 'neutral' | 'accent' | 'warn' | undefined
}

/** Props for {@link AvenloVisualCaptureCard}. */
export interface AvenloVisualCaptureCardProps {
  /** Machine tool identifier stamped on `data-avenlo-tool-card`. */
  readonly toolName: string
  /** Leading 16px tool glyph. */
  readonly icon: ReactNode
  /** Localized primary row title. */
  readonly title: string
  /** Optional inline summary text. */
  readonly summary?: string | undefined
  /** Current execution lifecycle status. */
  readonly status: AvenloToolStatus
  /** Optional localized status pill text. */
  readonly statusLabel?: string | undefined
  /** Image sources to resolve lazily when the card is open. */
  readonly images: readonly AvenloVisualImageSource[]
  /** Abort-aware loader resolving an image source into a renderable URL. */
  readonly loadImage: (source: AvenloVisualImageSource, signal: AbortSignal) => Promise<string>
  /** Localized fallback `alt` text when an image source carries no name. */
  readonly altText: string
  /** Localized loading placeholder label while thumbnail resolution is in flight. */
  readonly loadingLabel: string
  /** Localized failure label when thumbnail resolution fails. */
  readonly imageFailedLabel: string
  /** Optional compact badges describing capture metadata (display, mode, resolution). */
  readonly badges?: readonly AvenloVisualBadge[] | undefined
  /** Optional key-value metadata fields beneath thumbnails. */
  readonly fields?: readonly AvenloKeyValueField[] | undefined
  /** Optional error text shown inside an alert box. */
  readonly errorText?: string | undefined
  /** Optional inline header accessory rendered beside the status pill. */
  readonly headerAccessory?: ReactNode
  /** Optional inspector callback. */
  readonly inspect?: (() => void) | undefined
  /** Localized inspector button label. */
  readonly inspectLabel?: string | undefined
  /** Controlled expanded state. */
  readonly open?: boolean | undefined
  /** Initial expanded state when uncontrolled. */
  readonly defaultOpen?: boolean | undefined
  /** Toggle notification callback. */
  readonly onToggle?: (() => void) | undefined
  /** Optional extra class merged onto the card root. */
  readonly className?: string | undefined
}

type ThumbnailResolution =
  | { readonly key: string; readonly status: 'ready'; readonly url: string }
  | { readonly key: string; readonly status: 'failed' }

function imageSourceKey(source: AvenloVisualImageSource): string {
  return source.kind === 'attachment' ? `attachment:${source.id}` : `preview:${source.url}`
}

interface ThumbnailProps {
  readonly source: AvenloVisualImageSource
  readonly loadImage: (source: AvenloVisualImageSource, signal: AbortSignal) => Promise<string>
  readonly altText: string
  readonly loadingLabel: string
  readonly imageFailedLabel: string
}

const AvenloVisualThumbnail = memo(function AvenloVisualThumbnail({
  source,
  loadImage,
  altText,
  loadingLabel,
  imageFailedLabel,
}: ThumbnailProps) {
  const sourceKey = imageSourceKey(source)
  const [resolution, setResolution] = useState<ThumbnailResolution | null>(null)

  useEffect(() => {
    const controller = new AbortController()
    let active = true
    void new Promise<string>((resolve) => {
      resolve(loadImage(source, controller.signal))
    }).then(
      (url) => {
        if (!active || controller.signal.aborted) return
        if (isSafeVisualImageUrl(url)) {
          setResolution({ key: sourceKey, status: 'ready', url })
        } else {
          setResolution({ key: sourceKey, status: 'failed' })
        }
      },
      (error: unknown) => {
        if (!active || controller.signal.aborted) return
        if (error instanceof DOMException && error.name === 'AbortError') return
        setResolution({ key: sourceKey, status: 'failed' })
      },
    )
    return () => {
      active = false
      controller.abort()
    }
  }, [loadImage, source, sourceKey])

  const current = resolution?.key === sourceKey ? resolution : null
  const label = source.name !== undefined && source.name.length > 0 ? source.name : altText

  return (
    <div className={css.thumbnailCard} data-image-status={current === null ? 'loading' : current.status}>
      {current === null && (
        <span className={css.thumbnailStatus}>{loadingLabel}</span>
      )}
      {current?.status === 'failed' && (
        <span className={clsx(css.thumbnailStatus, css.thumbnailStatusError)} role="status">
          {imageFailedLabel}
        </span>
      )}
      {current?.status === 'ready' && (
        <img
          src={current.url}
          alt={label}
          width={source.width}
          height={source.height}
          loading="lazy"
          decoding="async"
          className={css.thumbnailImage}
        />
      )}
    </div>
  )
})

/**
 * Render a visual-capture tool card composing {@link AvenloToolRow} with abort-safe lazy thumbnails,
 * optional badges, metadata fields, and error output.
 * @param props - Capture sources, loader callback, localized labels, and disclosure controls.
 * @returns Memoized visual-capture tool card element.
 */
export const AvenloVisualCaptureCard = memo(function AvenloVisualCaptureCard({
  toolName,
  icon,
  title,
  summary,
  status,
  statusLabel,
  images,
  loadImage,
  altText,
  loadingLabel,
  imageFailedLabel,
  badges,
  fields,
  errorText,
  headerAccessory,
  inspect,
  inspectLabel,
  open: controlledOpen,
  defaultOpen,
  onToggle,
  className,
}: AvenloVisualCaptureCardProps) {
  const [open, handleToggle] = useDisclosureState(controlledOpen, defaultOpen, onToggle)
  const hasImages = images.length > 0
  const hasBadges = badges !== undefined && badges.length > 0
  const hasFields = fields !== undefined && fields.length > 0
  const hasError = errorText !== undefined && errorText.length > 0
  const expandable = hasImages || hasBadges || hasFields || hasError

  return (
    <AvenloToolRow
      toolName={toolName}
      icon={icon}
      title={title}
      summary={summary}
      status={status}
      statusLabel={statusLabel}
      open={open}
      expandable={expandable}
      onToggle={handleToggle}
      headerAccessory={headerAccessory}
      inspect={inspect}
      inspectLabel={inspectLabel}
      className={className}
    >
      {expandable && (
        <>
          {hasBadges && (
            <div className={css.badgeRow}>
              {badges.map((badge, index) => (
                <span key={`${badge.label}-${index}`} className={css.badge} data-tone={badge.tone ?? 'neutral'}>
                  {badge.label}
                </span>
              ))}
            </div>
          )}
          {hasImages && (
            <div className={css.thumbnailGrid}>
              {images.map((source, index) => (
                <AvenloVisualThumbnail
                  key={`${imageSourceKey(source)}-${index}`}
                  source={source}
                  loadImage={loadImage}
                  altText={altText}
                  loadingLabel={loadingLabel}
                  imageFailedLabel={imageFailedLabel}
                />
              ))}
            </div>
          )}
          {hasFields && (
            <dl className={css.kvGrid}>
              {fields.map((field, index) => (
                <div key={`${field.label}-${index}`} className={css.kvRow}>
                  <dt className={css.kvLabel}>{field.label}</dt>
                  <dd className={clsx(css.kvValue, field.mono === true && css.mono)}>{field.value}</dd>
                </div>
              ))}
            </dl>
          )}
          {hasError && <div className={css.errorBox} role="alert">{errorText}</div>}
        </>
      )}
    </AvenloToolRow>
  )
})
