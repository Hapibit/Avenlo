import type React from 'react'
import { useCallback, useId } from 'react'
import { Switch } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { HomeChoices } from '../HomeCard.tsx'
import lifeCss from '../LifestylePanels.module.css'
import type { QqLocale } from './locales.ts'
import { createQqBehaviorTranslator } from './qq-chat-locales.ts'
import type { QqGroupReplyMode } from './qq-contract.ts'
import type { QqSettingsDraft } from './qq-ui-controller.ts'
import qqCss from './QqCompanionPane.module.css'

const GROUP_REPLY_MODES: readonly QqGroupReplyMode[] = ['mention', 'smart', 'all']

/** Props accepted by `QqBehaviorSection`. */
export interface QqBehaviorSectionProps {
  readonly locale: QqLocale
  readonly draft: QqSettingsDraft
  readonly disabled: boolean
  readonly onPatch: (patch: Partial<QqSettingsDraft>) => void
}

/**
 * Render consumer-facing QQ auto-reply, group chime-in mode, and playful entertainment controls
 * inside the Connection & Settings sheet using flush hairline dividers.
 * @param props - Active locale, settings draft, disabled state, and draft patch callback.
 * @returns Auto-reply and entertainment controls block.
 */
export function QqBehaviorSection(props: QqBehaviorSectionProps): React.JSX.Element {
  const { locale, draft, disabled, onPatch } = props
  const copy = createQqBehaviorTranslator(locale)
  const sectionHeadingId = useId()
  const entertainmentHeadingId = useId()
  const handleAutoReplyChange = useCallback((autoReplyEnabled: boolean) => { onPatch({ autoReplyEnabled }) }, [onPatch])
  const handleAllowStrangerChange = useCallback((allowStrangerPrivate: boolean) => { onPatch({ allowStrangerPrivate }) }, [onPatch])
  const handleGroupModeChange = useCallback((groupReplyMode: QqGroupReplyMode) => { onPatch({ groupReplyMode }) }, [onPatch])
  const handlePokeBackChange = useCallback((pokeBackEnabled: boolean) => { onPatch({ pokeBackEnabled }) }, [onPatch])
  const handleBiliShareChange = useCallback((biliShareToOwnerEnabled: boolean) => { onPatch({ biliShareToOwnerEnabled }) }, [onPatch])
  const handleBubbleHumanizeChange = useCallback((bubbleHumanizeEnabled: boolean) => { onPatch({ bubbleHumanizeEnabled }) }, [onPatch])

  return (
    <div className={qqCss.sectionDivider} role="group" aria-labelledby={sectionHeadingId}>
      <div className={qqCss.subHeader}>
        <h3 id={sectionHeadingId} className={qqCss.sectionHeading}>{copy.sectionTitle}</h3>
        <p className={lifeCss.note}>{copy.sectionSubtitle}</p>
      </div>

      <div className={qqCss.behaviorCheckGroup}>
        <div className={qqCss.switchRow}>
          <span className={qqCss.switchLabel}>{copy.autoReplyCheck}</span>
          <Switch
            label={copy.autoReplyCheck}
            checked={draft.autoReplyEnabled}
            disabled={disabled}
            onChange={handleAutoReplyChange}
          />
        </div>
        <div className={qqCss.switchRow}>
          <span className={qqCss.switchLabel}>{copy.allowStrangerPrivateCheck}</span>
          <Switch
            label={copy.allowStrangerPrivateCheck}
            checked={draft.allowStrangerPrivate}
            disabled={disabled}
            onChange={handleAllowStrangerChange}
          />
        </div>
      </div>

      <HomeChoices<QqGroupReplyMode>
        label={copy.groupReplyModeLabel}
        hint={copy.groupReplyModeHint}
        value={draft.groupReplyMode}
        items={GROUP_REPLY_MODES.map(value => ({ value, label: copy.groupReplyModeChoice(value) }))}
        disabled={disabled}
        onChange={handleGroupModeChange}
      />

      <div className={qqCss.behaviorSubGroup} role="group" aria-labelledby={entertainmentHeadingId}>
        <h4 id={entertainmentHeadingId} className={qqCss.subHeading}>{copy.entertainmentHeading}</h4>
        <div className={qqCss.behaviorCheckGroup}>
          <div className={qqCss.switchRow}>
            <span className={qqCss.switchLabel}>{copy.pokeBackCheck}</span>
            <Switch
              label={copy.pokeBackCheck}
              checked={draft.pokeBackEnabled}
              disabled={disabled}
              onChange={handlePokeBackChange}
            />
          </div>
          <div className={qqCss.switchRow}>
            <span className={qqCss.switchLabel}>{copy.biliShareToOwnerCheck}</span>
            <Switch
              label={copy.biliShareToOwnerCheck}
              checked={draft.biliShareToOwnerEnabled}
              disabled={disabled}
              onChange={handleBiliShareChange}
            />
          </div>
          <div className={qqCss.switchRow}>
            <span className={qqCss.switchLabel}>{copy.bubbleHumanizeCheck}</span>
            <Switch
              label={copy.bubbleHumanizeCheck}
              checked={draft.bubbleHumanizeEnabled}
              disabled={disabled}
              onChange={handleBubbleHumanizeChange}
            />
          </div>
        </div>
      </div>
    </div>
  )
}
