// The composer remains in ConversationRoot so switching out of the blank-draft
// phase does not remount its textarea.

import { useId, useState } from 'react'
import type { ReactNode, Ref } from 'react'
import {
  FISH_LOGO_PATH, FISH_LOGO_VIEWBOX, IconChevronDownOutlineRegular, IconFolderCloseRegular, IconFolderOpenRegular,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import { workspaceTitleOf } from '@deepseek-ai/dsh-util-workspace-path'
import type { ConversationContentProps } from '../contract/slots.ts'
import css from './HeroShell.module.css'

/** The owner's locale seat type, passed to hero chrome as a plain prop. */
type HeroTranslate = ConversationContentProps['t']

/**
 * Basename label for the workspace chip (the shared derivation);
 * separator-only paths echo the raw cwd.
 * @param cwd - workspace directory path (non-empty).
 * @returns chip label.
 */
export function workspaceLabel(cwd: string): string {
  const base = workspaceTitleOf(cwd)
  return base !== '' ? base : cwd
}

/**
 * The workspace chip (folder + label + chevron), always interactive: before
 * the first message the workspace stays switchable — picking another one
 * moves the New Session flow to that workspace's blank session. Without a
 * label the chip renders its placeholder state: closed folder + the
 * "Choose workspace" call to action.
 * @param props.label - chip label (see {@link workspaceLabel}); omitted → placeholder.
 * @param props.menuOpen - menu expansion echo.
 * @param props.onClick - menu toggle.
 * @returns the chip button element.
 */
export function WorkspaceChip({
  buttonRef, label, renderSlot, marked = false, menuOpen = false, onClick, t,
}: {
  buttonRef?: Ref<HTMLButtonElement>
  label?: string | undefined
  renderSlot: ConversationContentProps['renderSlot']
  marked?: boolean
  menuOpen?: boolean
  onClick?: () => void
  t: HeroTranslate
}) {
  const id = useId()
  const markId = `${id}-mark`
  return (
    <button
      ref={buttonRef}
      type="button"
      className={css.workspace}
      aria-label={t('hero.chooseWorkspace')}
      // The name reads the marks and then the button's own label; a list whose marks render nothing adds nothing.
      {...marked ? { id, 'aria-labelledby': `${markId} ${id}` } : {}}
      aria-haspopup="menu"
      aria-expanded={menuOpen}
      onClick={onClick}
    >
      {marked && <span id={markId} className={css.workspaceMarks}>{renderSlot('conversation.hero.workspace.mark', {})}</span>}
      {label === undefined
        ? <IconFolderCloseRegular className={css.folder} size={16} />
        : <IconFolderOpenRegular className={css.folder} size={16} />}
      <span className={css.workspaceLabel}>{label ?? t('hero.chooseWorkspace')}</span>
      <IconChevronDownOutlineRegular className={css.chevron} size={12} />
    </button>
  )
}

/** Hero chrome props. The workspace row rides the InputBar accessory hole, not here. */
export interface HeroShellProps {
  /** The owner's locale seat, passed down as a plain prop. */
  t: HeroTranslate
  /** Authorized renderer for the hero brand-mark slot. */
  renderSlot: ConversationContentProps['renderSlot']
  /** Text shown instead of the default headline. */
  headline?: string | undefined
  /** True for the standalone home, whose default headline text passes through the headline slot. */
  standalone?: boolean
  /** Overlay content after the stack (modals). */
  children?: ReactNode
}

/* Hover morph targets: the resting FISH_LOGO_PATH with matching command
   structure (M/C/L/Z) so SMIL can smoothly interpolate `d` on hover. Rise
   gently lifts the outer Avenlo chevron arch while expanding the central
   4-point companion spark; Settle softly relaxes both back toward rest. */
const HERO_HOVER_RISE_PATH =
  'M10.18 1.46C10.76 0.44 12.40 0.44 12.98 1.46L20.62 14.52C21.04 15.25 20.51 16.11 19.66 16.11L18.42 16.11C17.82 16.11 17.28 15.77 17.00 15.24L12.14 6.02C11.88 5.52 11.28 5.52 11.02 6.02L6.16 15.24C5.88 15.77 5.34 16.11 4.74 16.11L3.50 16.11C2.65 16.11 2.12 15.25 2.54 14.52L10.18 1.46ZM11.58 8.22C12.02 10.38 13.10 11.46 15.26 11.90C13.10 12.34 12.02 13.42 11.58 15.58C11.14 13.42 10.06 12.34 7.90 11.90C10.06 11.46 11.14 10.38 11.58 8.22Z'
const HERO_HOVER_SETTLE_PATH =
  'M10.18 2.04C10.76 1.02 12.40 1.02 12.98 2.04L20.22 14.95C20.64 15.68 20.11 16.54 19.26 16.54L18.08 16.54C17.48 16.54 16.94 16.20 16.66 15.67L12.14 6.64C11.88 6.14 11.28 6.14 11.02 6.64L6.50 15.67C6.22 16.20 5.68 16.54 5.08 16.54L3.90 16.54C3.05 16.54 2.52 15.68 2.94 14.95L10.18 2.04ZM11.58 9.84C11.91 11.50 12.74 12.33 14.40 12.66C12.74 12.99 11.91 13.82 11.58 15.48C11.25 13.82 10.42 12.99 8.76 12.66C10.42 12.33 11.25 11.50 11.58 9.84Z'

/**
 * The hero Avenlo geometric brand mark (34px wide), static at rest. Hovering
 * breathes the outer chevron and central companion spark via SMIL `d`
 * interpolation on a 1.6s period. Decorative — hidden from the accessibility
 * tree; reduced motion keeps the static filled logo on hover.
 * @param props.hovering - driven by the hitbox parent's pointer state.
 * @returns the hero brand mark svg element.
 */
function HeroFish({ hovering }: { hovering: boolean }) {
  return (
    <svg
      className={css.fish}
      width={34}
      height={(34 * FISH_LOGO_VIEWBOX.height) / FISH_LOGO_VIEWBOX.width}
      viewBox={`0 0 ${FISH_LOGO_VIEWBOX.width} ${FISH_LOGO_VIEWBOX.height}`}
      fill="none"
      aria-hidden="true"
    >
      <path d={FISH_LOGO_PATH} fill="currentColor">
        {hovering && (
          <animate
            attributeName="d"
            values={`${FISH_LOGO_PATH};${HERO_HOVER_RISE_PATH};${FISH_LOGO_PATH};${HERO_HOVER_SETTLE_PATH};${FISH_LOGO_PATH}`}
            keyTimes="0;0.35;0.55;0.75;1"
            calcMode="spline"
            keySplines="0.45 0 0.55 1;0.45 0 0.55 1;0.45 0 0.55 1;0.45 0 0.55 1"
            dur="1.6s"
            repeatCount="indefinite"
          />
        )}
      </path>
    </svg>
  )
}

/**
 * Render the hero chrome (headline only; no composer, no workspace row).
 * @param props - see {@link HeroShellProps}.
 * @returns the centered hero element tree.
 */
export function HeroShell({ t, renderSlot, headline, standalone = false, children }: HeroShellProps) {
  const [hovering, setHovering] = useState(false)
  let title: ReactNode
  if (headline !== undefined) {
    title = <span>{headline}</span>
  } else {
    const defaultHeadline = <span>{t('hero.headline')}</span>
    title = standalone ? renderSlot('conversation.hero.headline', {}, { children: defaultHeadline }) : defaultHeadline
  }
  return (
    <div className={css.root}>
      <div className={css.stack}>
        <div className={css.headline}>
          {/* figma 34:10412: fish 34×25 leading the headline, gap 10. */}
          <span
            className={css.fishHitbox}
            onMouseEnter={() => {
              if (window.matchMedia('(hover: hover) and (prefers-reduced-motion: no-preference)').matches) {
                setHovering(true)
              }
            }}
            onMouseLeave={() => { setHovering(false) }}
          >
            {renderSlot('conversation.hero.brand.mark', { size: 34, className: css.fish }, {
              fallback: <HeroFish hovering={hovering} />,
            })}
          </span>
          <span className={css.titleGroup}>
            {title}
          </span>
        </div>
        <div className={css.body}>
          {/* The composer remains mounted outside this component. */}
        </div>
      </div>
      {children}
    </div>
  )
}
