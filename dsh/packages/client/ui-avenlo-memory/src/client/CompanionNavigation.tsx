import type React from 'react'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots/client'
import {
  Button,
  IconChevronLeftOutlineRegular,
  IconListPenOutlineRegular,
  IconSettingsOutlineRegular,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { MemoryKey, NS } from './locales.ts'
import { HomeTabs } from './HomeCard.tsx'
import css from './MemoryEntry.module.css'

const TAB_LABELS = {
  companion: 'companionTab',
  lifestyle: 'lifeLifestyleTab',
  qq: 'lifeQqCompanion',
  current: 'currentTab',
  history: 'historyTab',
  todo: 'todoTab',
} as const satisfies Record<string, MemoryKey>
export type BookTab = keyof typeof TAB_LABELS
export const OWNER_TAB_ORDER: readonly BookTab[] = ['companion', 'lifestyle', 'qq', 'current', 'history', 'todo']
export const SESSION_TAB_ORDER: readonly BookTab[] = ['current', 'history', 'companion']

/** Keep everyday navigation and the explicit settings entry on one toolbar. */
export function CompanionNavigation({
  t, title, owner, tab, tabId, hasCompanion, hasQq = false, settingsOpen, dirty, onSettings, onDiary, onSelect,
}: PropsLocale<typeof NS> & {
  title: string
  owner: boolean
  tab: BookTab
  tabId: string
  hasCompanion: boolean
  hasQq?: boolean | undefined
  settingsOpen: boolean
  dirty: boolean
  onSettings: () => void
  onDiary: () => void
  onSelect: (tab: BookTab) => void
}): React.JSX.Element {
  return (
    <header className={css.homeNavBar}>
      <div className={css.homeNavInner}>
        <div className={css.homeTitleBar}>
          <h1>{title}</h1>
          <div className={css.homeHeaderActions}>
            {owner && tab === 'companion' && (
              <Button size="sm" variant="outline" aria-label={t(settingsOpen ? 'backToCompanion' : 'openCompanionSettings')}
                aria-description={!settingsOpen && dirty ? t('homeUnsaved') : undefined}
                icon={settingsOpen ? <IconChevronLeftOutlineRegular size={16} /> : <IconSettingsOutlineRegular size={16} />}
                onClick={onSettings}>
                {t(settingsOpen ? 'backToCompanion' : 'openCompanionSettings')}
                {!settingsOpen && dirty
                  && <span className={css.unsavedMark} aria-hidden="true" />}
              </Button>
            )}
            {owner && hasCompanion && tab === 'companion' && settingsOpen && (
              <Button size="sm" variant="outline" icon={<IconListPenOutlineRegular size={16} />} onClick={onDiary}>
                {t('viewDiary')}
              </Button>
            )}
          </div>
        </div>
        <HomeTabs
          className={css.studioTabs}
          label={t('title')}
          value={tab}
          onChange={onSelect}
          items={(owner ? OWNER_TAB_ORDER : SESSION_TAB_ORDER)
            .filter(key => (hasCompanion || key !== 'companion') && (hasQq || key !== 'qq'))
            .map(key => ({
              value: key,
              label: t(TAB_LABELS[key]),
              id: `${tabId}-${key}`,
              panelId: `${tabId}-${key}-panel`,
            }))}
        />
      </div>
    </header>
  )
}
