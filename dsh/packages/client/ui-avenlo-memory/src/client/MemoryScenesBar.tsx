/** 自然涌现主题场景（MemScenes）筛选芯片条与因果波纹/整理摘要提示条。 */
import type React from 'react'
import { useCallback } from 'react'
import { Button } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { CausalRippleAlert, MemorySceneSummary } from '@deepseek-ai/dsh-avenlo-memory/types'
import type { NS } from './locales.ts'
import v3Css from './MemoryV3.module.css'

/** {@link MemoryScenesBar} 组件属性。 */
export interface MemoryScenesBarProps {
  readonly t: TranslateNS<typeof NS>
  readonly scenes: readonly MemorySceneSummary[]
  readonly selectedScene: string
  readonly onSelectScene: (sceneId: string) => void
  readonly duplicatesCount?: number
  readonly conflictsCount?: number
  readonly rippleAlerts?: readonly CausalRippleAlert[]
  readonly onInspectHygiene?: () => void
  readonly onJumpToText?: (queryText: string) => void
}

/** 渲染零配置的自然涌现 MemScenes 筛选胶囊与待整理/因果波纹摘要条。 */
export function MemoryScenesBar(props: MemoryScenesBarProps): React.ReactElement | null {
  const { t, scenes, selectedScene, onSelectScene } = props
  if (!scenes.length) return <MemoryHygieneNotice {...props} />
  return (
    <div className={v3Css.scenesWrap} data-avenlo-mem-scenes="">
      <div className={v3Css.scenesRow} role="group" aria-label={t('memScenesLabel')}>
        <span className={v3Css.scenesTitle}>{t('memoryTopicFilter')}</span>
        <button
          type="button"
          className={v3Css.sceneChip}
          aria-pressed={selectedScene === 'all' || selectedScene === ''}
          onClick={() => { onSelectScene('all') }}
        >
          {t('memScenesAll')}
        </button>
        {scenes.map((scene) => {
          const label = scene.label === 'autonomous-recovery' ? t('memoryRecoveryTopic') : scene.label
          const active = selectedScene === scene.id || selectedScene === scene.label
          return (
            <button
              key={scene.id}
              type="button"
              className={v3Css.sceneChip}
              aria-pressed={active}
              aria-label={t('memScenesChipAria', { label, count: scene.count })}
              title={scene.topTags.length > 0 ? scene.topTags.join(' · ') : label}
              onClick={() => { onSelectScene(active ? 'all' : scene.id) }}
            >
              <span>{label}</span>
              <span className={v3Css.sceneCount}>{scene.count}</span>
            </button>
          )
        })}
      </div>
      <MemoryHygieneNotice {...props} />
    </div>
  )
}

/** Warnings stay visible when the user collapses optional filters. */
export function MemoryHygieneNotice(props: Omit<MemoryScenesBarProps, 'scenes' | 'selectedScene' | 'onSelectScene'>): React.ReactElement | null {
  const { t, onInspectHygiene, onJumpToText } = props
  const duplicatesCount = props.duplicatesCount ?? 0
  const conflictsCount = props.conflictsCount ?? 0
  const rippleAlerts = props.rippleAlerts ?? []
  const rippleProposalCount = rippleAlerts.reduce((sum, item) => sum + item.proposals.length, 0)
  const hasHygieneIssues = duplicatesCount > 0 || conflictsCount > 0

  const firstRippleTarget = rippleAlerts[0]?.proposals[0]?.targetText
  const handleInspect = useCallback(() => {
    if (onInspectHygiene !== undefined && hasHygieneIssues) {
      onInspectHygiene()
    } else if (onJumpToText !== undefined && firstRippleTarget !== undefined) {
      onJumpToText(firstRippleTarget.slice(0, 32))
    }
  }, [firstRippleTarget, hasHygieneIssues, onInspectHygiene, onJumpToText])
  if (!hasHygieneIssues && rippleProposalCount === 0) return null
  return (
    <div
      className={v3Css.summaryStrip}
      role="region"
      aria-label={t('hygieneQuickInspect')}
      data-avenlo-hygiene-summary=""
    >
      <div className={v3Css.summaryText}>
        {hasHygieneIssues && (
          <span>{t('hygieneSummaryAlert', { duplicates: duplicatesCount, conflicts: conflictsCount })}</span>
        )}
        {rippleProposalCount > 0 && (
          <span className={v3Css.summarySub}>{t('rippleSummaryAlert', { count: rippleProposalCount })}</span>
        )}
      </div>
      {(onInspectHygiene !== undefined || (onJumpToText !== undefined && firstRippleTarget !== undefined)) && (
        <Button
          size="sm"
          variant="outline"
          onClick={handleInspect}
        >
          {t('hygieneQuickInspect')}
        </Button>
      )}
    </div>
  )
}
