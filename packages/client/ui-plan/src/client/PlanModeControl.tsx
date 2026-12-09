import { useEffect, useRef, useState } from 'react'
import type React from 'react'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import { IconCloseCircleFillRegular, IconPlanOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives'
// Type-only: pulls the ui-conversation SlotMap merge (the input.plan seat and
// its {locked} owner share).
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { PlanChipInjected } from './index.ts'
import css from './PlanModeControl.module.css'

/** Full plan-seat component props: runtime share (standard kit + locked owner prop) & injected share & the locale seat. */
export type PlanChipProps =
  PropsRuntime<'conversation.input.plan'> & InjectFace<PlanChipInjected> & PropsLocale<'plan'>

/**
 * Persistent plan-mode toggle over the host-computed `plan` projection.
 * Renders nothing only when the host does not compose the `plan` capability.
 * When inactive, clicking enters plan mode (`/plan`); when active (or pending
 * entry), it highlights and clicking exits (`/plan off`), while pure inherited
 * parent restrictions remain disabled so child sessions never dispatch a no-op.
 *
 * @param props - Slot runtime props, enter/exit callbacks, and localized `plan` strings.
 * @returns Rendered plan toggle chip, or `null` when the plan capability is absent.
 */
export function PlanChip({ useProjection, locked, enterPlanMode, exitPlanMode, t }: PlanChipProps): React.JSX.Element | null {
  const plan = useProjection('plan')
  const [toggling, setToggling] = useState(false)
  const [error, setError] = useState<{ readonly action: 'enter' | 'exit'; readonly detail: string } | null>(null)
  const aliveRef = useRef(true)

  useEffect(() => {
    aliveRef.current = true
    return () => {
      aliveRef.current = false
    }
  }, [])

  if (plan === undefined) return null
  const ownTarget = plan.pending ? !plan.active : plan.active
  const inheritedOnly = plan.inheritedActive === true && !ownTarget
  const effectiveTarget = plan.effectiveActive ?? (ownTarget || plan.inheritedActive === true)

  const toggle = (): void => {
    const action: 'enter' | 'exit' = effectiveTarget ? 'exit' : 'enter'
    const run = effectiveTarget ? exitPlanMode : enterPlanMode
    if (run === undefined) return
    setToggling(true)
    setError(null)
    void run().then((failure) => {
      if (!aliveRef.current) return
      setToggling(false)
      setError(failure === null ? null : { action, detail: failure })
    }, (reason: unknown) => {
      if (!aliveRef.current) return
      setToggling(false)
      setError({ action, detail: reason instanceof Error ? reason.message : String(reason) })
    })
  }

  const disabled = locked || toggling || (effectiveTarget ? inheritedOnly : enterPlanMode === undefined)
  const ariaLabel = effectiveTarget
    ? t(inheritedOnly ? 'chip.inherited.aria' : 'chip.on.aria')
    : t('chip.off.aria')
  const title = effectiveTarget
    ? t(inheritedOnly ? 'chip.inherited.title' : 'chip.on.title')
    : t('chip.off.title')

  return (
    <span className={css.wrap}>
      <button
        type="button"
        className={`${css.chip} ${effectiveTarget ? css.chipActive : css.chipIdle}`}
        aria-label={ariaLabel}
        aria-pressed={effectiveTarget}
        data-plan-active={effectiveTarget ? 'true' : 'false'}
        title={title}
        disabled={disabled}
        onClick={toggle}
      >
        <span className={css.glyph} aria-hidden>
          <IconPlanOutlineRegular className={effectiveTarget ? css.restGlyph : undefined} size={14} />
          {effectiveTarget && <IconCloseCircleFillRegular className={css.hoverGlyph} size={14} />}
        </span>
        {t('chip.label')}
      </button>
      {error !== null && (
        <span className={css.error} role="status" title={error.detail}>
          {t(error.action === 'enter' ? 'chip.enterFailed' : 'chip.exitFailed')}
        </span>
      )}
    </span>
  )
}
