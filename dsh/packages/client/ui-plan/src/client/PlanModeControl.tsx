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
 * Plan-mode status over the host-computed `plan` projection. The chip renders
 * while either this session's own target (`pending ? !active : active`) or a
 * live parent session's inherited plan restriction (`inheritedActive`) is in
 * force; pure inherited restrictions disable the button so clicks never dispatch
 * a misleading no-op `/plan off` in the child session.
 *
 * @param props - Slot runtime props, exit callback, and localized `plan` strings.
 * @returns Rendered plan status chip, or `null` when plan mode is inactive.
 */
export function PlanChip({ useProjection, locked, exitPlanMode, t }: PlanChipProps): React.JSX.Element | null {
  const plan = useProjection('plan')
  const [leaving, setLeaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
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
  if (!effectiveTarget) return null

  const off = (): void => {
    // No leaving/locked/inheritedOnly guard: all disable the button, so no click arrives.
    setLeaving(true)
    setError(null)
    void exitPlanMode().then((failure) => {
      if (!aliveRef.current) return
      setLeaving(false)
      setError(failure)
    }, (reason: unknown) => {
      if (!aliveRef.current) return
      setLeaving(false)
      setError(reason instanceof Error ? reason.message : String(reason))
    })
  }

  return (
    <span className={css.wrap}>
      <button
        type="button"
        className={css.chip}
        aria-label={t(inheritedOnly ? 'chip.inherited.aria' : 'chip.on.aria')}
        title={t(inheritedOnly ? 'chip.inherited.title' : 'chip.on.title')}
        disabled={locked || leaving || inheritedOnly}
        onClick={off}
      >
        <span className={css.glyph} aria-hidden>
          <IconPlanOutlineRegular className={css.restGlyph} size={14} />
          <IconCloseCircleFillRegular className={css.hoverGlyph} size={14} />
        </span>
        {t('chip.label')}
      </button>
      {error !== null && <span className={css.error} role="status" title={error}>{t('chip.exitFailed')}</span>}
    </span>
  )
}
