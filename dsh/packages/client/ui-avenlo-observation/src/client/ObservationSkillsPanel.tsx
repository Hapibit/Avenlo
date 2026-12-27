/** Transparent saved desktop skill & recipe manager with step timeline, parameter preview, and confirmed delete. */
import { memo, useCallback, useEffect, useRef, useState } from 'react'
import type * as React from 'react'
import type {
  DesktopSkillRecipeStepView,
  DesktopSkillRecipeView,
  ObservationAtomicAction,
  ObservationRiskTier,
} from '@deepseek-ai/dsh-avenlo-observation/types'
import { Button, Input, StateDot, Tag, type TagTone } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { useAbortableResource } from '@deepseek-ai/dsh-client-ui-avenlo-kit/client'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { NS, ObservationUiKey } from './locales.ts'
import css from './ObservationSkillsPanel.module.css'

/** Props accepted by {@link ObservationSkillsPanel}. */
export interface ObservationSkillsPanelProps {
  /** Localized copy formatter bound to the `avenloObservation` namespace. */
  readonly t: PropsLocale<typeof NS>['t']
  /** Owner Remote call listing persisted desktop skill recipes. */
  readonly listDesktopSkills: (signal?: AbortSignal) => Promise<readonly DesktopSkillRecipeView[]>
  /** Optional owner Remote call loading the full latest snapshot for one recipe. */
  readonly getDesktopSkill?: ((skillId: string, signal?: AbortSignal) => Promise<DesktopSkillRecipeView | null>) | undefined
  /** Optional owner Remote call deleting one persisted recipe by identifier. */
  readonly deleteDesktopSkill?: ((
    skillId: string,
    signal?: AbortSignal,
  ) => Promise<{ readonly deleted: boolean; readonly skillId: string }>) | undefined
  /** Optional connection reset subscription refreshing listed recipes on reconnect. */
  readonly subscribeReset?: ((listener: () => void) => () => void) | undefined
}

const ACTION_LOCALE_KEYS = new Map<ObservationAtomicAction['kind'], ObservationUiKey>([
  ['click', 'skillsActionClick'],
  ['double_click', 'skillsActionDoubleClick'],
  ['triple_click', 'skillsActionTripleClick'],
  ['hover', 'skillsActionHover'],
  ['drag', 'skillsActionDrag'],
  ['scroll', 'skillsActionScroll'],
  ['type_text', 'skillsActionTypeText'],
  ['press_key', 'skillsActionPressKey'],
  ['hotkey', 'skillsActionHotkey'],
  ['invoke_element', 'skillsActionInvokeElement'],
  ['set_value', 'skillsActionSetValue'],
  ['wait', 'skillsActionWait'],
])

const RISK_BADGE_META: Readonly<Record<ObservationRiskTier, { readonly key: ObservationUiKey; readonly tone: TagTone }>> = {
  R0: { key: 'skillsRiskR0', tone: 'neutral' },
  R1: { key: 'skillsRiskR1', tone: 'info' },
  R2: { key: 'skillsRiskR2', tone: 'warning' },
}

const PARAM_TOKEN_RE = /\{\{\s*([a-zA-Z0-9_.-]{1,64})\s*\}\}/gu

function applyPreviewParameters(
  raw: string,
  previewValues: Readonly<Record<string, string>> | undefined,
): string {
  if (previewValues === undefined) return raw
  return raw.replace(PARAM_TOKEN_RE, (full, rawName: string) => {
    const val = previewValues[rawName.trim()]
    return val !== undefined && val.length > 0 ? val : full
  })
}

function formatStepTargetParts(
  step: DesktopSkillRecipeStepView,
  t: ObservationSkillsPanelProps['t'],
  previewValues: Readonly<Record<string, string>> | undefined,
): string {
  const parts: string[] = []
  const rawTarget = step.targetSelector !== undefined && step.targetSelector.trim().length > 0
    ? applyPreviewParameters(step.targetSelector.trim(), previewValues)
    : t('skillsDefaultTargetScreen')
  const selectorName = step.elementSelector?.name?.trim()
  const selectorRole = step.elementSelector?.role?.trim()
  const selectorAutoId = step.elementSelector?.automationId?.trim()
  const controlParts = [
    selectorRole,
    selectorName !== undefined && selectorName.length > 0 ? applyPreviewParameters(selectorName, previewValues) : undefined,
    selectorAutoId !== undefined && selectorAutoId.length > 0 ? applyPreviewParameters(selectorAutoId, previewValues) : undefined,
  ].filter((part): part is string => part !== undefined && part.length > 0)
  const targetDetail = controlParts.length > 0 ? `${rawTarget} · ${controlParts.join(' / ')}` : rawTarget
  parts.push(`${t('skillsTargetPrefix')}${targetDetail}`)

  if (step.textTemplate !== undefined && step.textTemplate.length > 0) {
    parts.push(`${t('skillsInputPrefix')}${applyPreviewParameters(step.textTemplate, previewValues)}`)
  }
  if (step.keys !== undefined && step.keys.length > 0) {
    parts.push(`${t('skillsKeysPrefix')}${step.keys.join(' + ')}`)
  }
  if (step.coords !== undefined) {
    parts.push(t('skillsCoordsSummary', { x: Math.round(step.coords.x), y: Math.round(step.coords.y) }))
  }
  return parts.join(' · ')
}

function isAbortError(error: unknown): boolean {
  return error instanceof DOMException && error.name === 'AbortError'
}

interface SkillParamFieldProps {
  readonly skillId: string
  readonly param: string
  readonly value: string
  readonly t: ObservationSkillsPanelProps['t']
  readonly onParamChange: (skillId: string, paramName: string, nextValue: string) => void
}

const SkillParamField = memo(function SkillParamField({
  skillId,
  param,
  value,
  t,
  onParamChange,
}: SkillParamFieldProps): React.JSX.Element {
  const handleChange = useCallback((event: React.ChangeEvent<HTMLInputElement>): void => {
    onParamChange(skillId, param, event.target.value)
  }, [onParamChange, param, skillId])

  return (
    <label className={css.paramField}>
      <span className={css.paramFieldName}>{`{{${param}}}`}</span>
      <Input
        type="text"
        value={value}
        placeholder={t('skillsParameterInputPlaceholder', { name: param })}
        aria-label={t('skillsParameterInputAria', { name: param })}
        data-avenlo-skill-param-input={`${skillId}:${param}`}
        onChange={handleChange}
      />
    </label>
  )
})

interface SkillRecipeCardProps {
  readonly skill: DesktopSkillRecipeView
  readonly t: ObservationSkillsPanelProps['t']
  readonly expanded: boolean
  readonly confirmingDelete: boolean
  readonly isDeletingThis: boolean
  readonly anyDeleting: boolean
  readonly canDelete: boolean
  readonly skillParamDrafts: Readonly<Record<string, string>> | undefined
  readonly onToggleExpand: (skill: DesktopSkillRecipeView) => void
  readonly onRequestDelete: (skillId: string) => void
  readonly onCancelDelete: () => void
  readonly onConfirmDelete: (skill: DesktopSkillRecipeView) => Promise<void>
  readonly onParamChange: (skillId: string, paramName: string, nextValue: string) => void
}

const SkillRecipeCard = memo(function SkillRecipeCard({
  skill,
  t,
  expanded,
  confirmingDelete,
  isDeletingThis,
  anyDeleting,
  canDelete,
  skillParamDrafts,
  onToggleExpand,
  onRequestDelete,
  onCancelDelete,
  onConfirmDelete,
  onParamChange,
}: SkillRecipeCardProps): React.JSX.Element {
  const handleToggle = useCallback((): void => {
    onToggleExpand(skill)
  }, [onToggleExpand, skill])

  const handleRequestDelete = useCallback((): void => {
    onRequestDelete(skill.id)
  }, [onRequestDelete, skill.id])

  const handleConfirmDelete = useCallback((): void => {
    void onConfirmDelete(skill)
  }, [onConfirmDelete, skill])

  return (
    <li className={css.recipeItem} data-avenlo-skill-card={skill.id}>
      <div className={css.recipeTop}>
        <div className={css.recipeSummary}>
          <div className={css.recipeNameRow}>
            <h4 className={css.recipeName}>{skill.name}</h4>
            <Tag tone="outline">{t('skillsStepCount', { count: skill.steps.length })}</Tag>
          </div>
          <p className={css.recipeDesc}>
            {skill.description.trim().length > 0 ? skill.description : t('skillsNoDescription')}
          </p>
        </div>
        <div className={css.recipeActions}>
          <Button
            variant="outline"
            size="sm"
            aria-expanded={expanded}
            data-avenlo-skill-toggle={skill.id}
            onClick={handleToggle}
          >
            {expanded ? t('skillsCollapseSteps') : t('skillsExpandSteps')}
          </Button>
          {canDelete && !confirmingDelete && (
            <Button
              variant="outline"
              size="sm"
              disabled={anyDeleting}
              data-avenlo-skill-delete={skill.id}
              onClick={handleRequestDelete}
            >
              {t('skillsDeleteButton')}
            </Button>
          )}
        </div>
      </div>

      {confirmingDelete && (
        <div className={css.confirmBar} data-avenlo-skill-delete-confirm-bar={skill.id}>
          <p className={css.confirmHint}>{t('skillsDeleteConfirmHint', { name: skill.name })}</p>
          <div className={css.confirmActions}>
            <Button
              variant="outline"
              size="sm"
              disabled={isDeletingThis}
              data-avenlo-skill-delete-cancel={skill.id}
              onClick={onCancelDelete}
            >
              {t('skillsDeleteCancelButton')}
            </Button>
            <Button
              variant="outline"
              size="sm"
              disabled={isDeletingThis}
              data-avenlo-skill-delete-confirm={skill.id}
              onClick={handleConfirmDelete}
            >
              {isDeletingThis ? t('skillsDeletingButton') : t('skillsDeleteConfirmButton')}
            </Button>
          </div>
        </div>
      )}

      {skill.parameters.length > 0 && (
        <div className={css.paramStrip} data-avenlo-skill-params={skill.id}>
          <div className={css.paramStripHeader}>
            <span className={css.paramStripLabel}>{t('skillsParametersLabel')}</span>
            {skill.parameters.map(param => (
              <Tag key={param} tone="outline">
                <span data-avenlo-skill-param={param}>{`{{${param}}}`}</span>
              </Tag>
            ))}
          </div>
          {expanded && (
            <div className={css.paramInputGrid}>
              {skill.parameters.map(param => (
                <SkillParamField
                  key={param}
                  skillId={skill.id}
                  param={param}
                  value={skillParamDrafts?.[param] ?? ''}
                  t={t}
                  onParamChange={onParamChange}
                />
              ))}
            </div>
          )}
        </div>
      )}

      {expanded && (
        <div className={css.timelineSection} data-avenlo-skill-timeline={skill.id}>
          <p className={css.timelineHeading}>{t('skillsStepTimelineTitle')}</p>
          <ol className={css.timelineList}>
            {skill.steps.map((step) => {
              const riskMeta = RISK_BADGE_META[step.riskTier]
              return (
                <li
                  key={step.stepIndex}
                  className={css.stepCard}
                  data-avenlo-skill-step={String(step.stepIndex)}
                  data-risk-tier={step.riskTier}
                >
                  <div className={css.stepHeader}>
                    <div className={css.stepTitleGroup}>
                      <span className={css.stepIndex}>
                        {t('skillsStepIndex', { step: step.stepIndex + 1 })}
                      </span>
                      <span className={css.stepAction}>
                        {t(ACTION_LOCALE_KEYS.get(step.action) ?? 'skillsActionClick')}
                      </span>
                    </div>
                    <Tag tone={riskMeta.tone}>
                      <span className={css.riskBadgeInner} data-avenlo-skill-risk={step.riskTier}>
                        {step.riskTier === 'R2' && <StateDot state="warning" />}
                        <span>{t(riskMeta.key)}</span>
                      </span>
                    </Tag>
                  </div>
                  <p className={css.stepTarget}>
                    {formatStepTargetParts(step, t, skillParamDrafts)}
                  </p>
                </li>
              )
            })}
          </ol>
        </div>
      )}
    </li>
  )
})

/**
 * Render saved desktop automation skill recipes with transparent step timelines, risk tier badges,
 * interactive parameter preview inputs, and two-step delete confirmation.
 * @param props - Localized copy helper and owner Remote recipe callbacks.
 * @returns Desktop skill manager panel element.
 */
export function ObservationSkillsPanel({
  t,
  listDesktopSkills,
  getDesktopSkill,
  deleteDesktopSkill,
  subscribeReset,
}: ObservationSkillsPanelProps): React.JSX.Element | null {
  const [epoch, setEpoch] = useState(0)
  const [expandedIds, setExpandedIds] = useState<ReadonlySet<string>>(() => new Set())
  const expandedIdsRef = useRef(expandedIds)
  expandedIdsRef.current = expandedIds
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null)
  const [deletingId, setDeletingId] = useState<string | null>(null)
  const deletingIdRef = useRef(deletingId)
  deletingIdRef.current = deletingId
  const [deleteDoneMessage, setDeleteDoneMessage] = useState<string | null>(null)
  const [actionError, setActionError] = useState<string | null>(null)
  const [paramDrafts, setParamDrafts] = useState<Readonly<Record<string, Readonly<Record<string, string>>>>>({})
  const lifetimeRef = useRef<AbortController | null>(null)
  const autoExpandedOnceRef = useRef(false)

  useEffect(() => {
    const controller = new AbortController()
    lifetimeRef.current = controller
    return () => {
      controller.abort()
      if (lifetimeRef.current === controller) lifetimeRef.current = null
    }
  }, [])

  useEffect(() => subscribeReset?.(() => {
    setEpoch(prev => prev + 1)
  }), [subscribeReset])

  const skillsResource = useAbortableResource<readonly DesktopSkillRecipeView[] | null>(
    signal => listDesktopSkills(signal),
    [listDesktopSkills, epoch],
    {
      initialData: null,
      onSuccess: (loaded) => {
        if (loaded === null || autoExpandedOnceRef.current) return
        autoExpandedOnceRef.current = true
        if (loaded.length > 0 && loaded.length <= 3) {
          setExpandedIds(new Set(loaded.map(item => item.id)))
        }
      },
    },
  )
  const { data: skills, loading, error: loadError, refresh, setData: setSkills } = skillsResource

  const handleRefresh = useCallback((): void => {
    setActionError(null)
    setDeleteDoneMessage(null)
    refresh()
  }, [refresh])

  const removeSkillFromUi = useCallback((skillId: string): void => {
    setSkills(current => (current === null ? current : current.filter(item => item.id !== skillId)))
    setExpandedIds((prev) => {
      if (!prev.has(skillId)) return prev
      const next = new Set(prev)
      next.delete(skillId)
      return next
    })
    setConfirmDeleteId(prev => (prev === skillId ? null : prev))
  }, [setSkills])

  const handleToggleExpand = useCallback((skill: DesktopSkillRecipeView): void => {
    const willExpand = !expandedIdsRef.current.has(skill.id)
    setExpandedIds((prev) => {
      const next = new Set(prev)
      if (prev.has(skill.id)) next.delete(skill.id)
      else next.add(skill.id)
      return next
    })
    if (willExpand && getDesktopSkill !== undefined) {
      const controller = lifetimeRef.current
      if (controller === null || controller.signal.aborted) return
      setActionError(null)
      setDeleteDoneMessage(null)
      void getDesktopSkill(skill.id, controller.signal)
        .then((latest) => {
          if (controller.signal.aborted || lifetimeRef.current !== controller) return
          if (latest === null) {
            removeSkillFromUi(skill.id)
            setActionError(t('skillsInspectMissing', { name: skill.name }))
            return
          }
          setSkills(current => (current === null ? current : current.map(item => (item.id === latest.id ? latest : item))))
        })
        .catch((error: unknown) => {
          if (controller.signal.aborted || lifetimeRef.current !== controller || isAbortError(error)) return
          setActionError(t('skillsInspectFailed', { name: skill.name }))
        })
    }
  }, [getDesktopSkill, removeSkillFromUi, setSkills, t])

  const handleParamChange = useCallback((skillId: string, paramName: string, nextValue: string): void => {
    setParamDrafts(prev => ({
      ...prev,
      [skillId]: {
        ...(prev[skillId] ?? {}),
        [paramName]: nextValue,
      },
    }))
  }, [])

  const handleRequestDelete = useCallback((skillId: string): void => {
    setActionError(null)
    setDeleteDoneMessage(null)
    setConfirmDeleteId(skillId)
  }, [])

  const handleCancelDelete = useCallback((): void => {
    setConfirmDeleteId(null)
  }, [])

  const handleConfirmDelete = useCallback(async (skill: DesktopSkillRecipeView): Promise<void> => {
    if (deleteDesktopSkill === undefined || deletingIdRef.current !== null) return
    const controller = lifetimeRef.current
    if (controller === null || controller.signal.aborted) return
    setDeletingId(skill.id)
    setActionError(null)
    setDeleteDoneMessage(null)
    try {
      const receipt = await deleteDesktopSkill(skill.id, controller.signal)
      if (lifetimeRef.current !== controller) return
      if (receipt.deleted) {
        removeSkillFromUi(skill.id)
        setDeleteDoneMessage(t('skillsDeleteDone', { name: skill.name }))
      } else {
        setConfirmDeleteId(null)
        setActionError(t('skillsDeleteNotDeleted', { name: skill.name }))
        refresh()
      }
    } catch {
      if (lifetimeRef.current === controller) {
        setActionError(t('skillsDeleteFailed'))
      }
    } finally {
      if (lifetimeRef.current === controller) {
        setDeletingId(null)
      }
    }
  }, [deleteDesktopSkill, refresh, removeSkillFromUi, t])

  if (skills?.length === 0 && loadError === null && actionError === null) {
    return deleteDoneMessage === null ? null : <p role="status" className={css.notice}>{deleteDoneMessage}</p>
  }

  return (
    <section className={css.panel} aria-label={t('skillsSectionTitle')} data-avenlo-skills-panel="">
      <header className={css.panelHeader}>
        <div className={css.headerMain}>
          <div className={css.titleRow}>
            <h3>{t('skillsSectionTitle')}</h3>
            {skills !== null && (
              <span className={css.countMeta}>{t('skillsCountBadge', { count: skills.length })}</span>
            )}
          </div>
          <p className={css.subtitle}>{t('skillsSectionDesc')}</p>
        </div>
        <div className={css.headerActions}>
          <Button
            variant="outline"
            size="sm"
            disabled={loading || deletingId !== null}
            data-avenlo-skills-refresh=""
            onClick={handleRefresh}
          >
            {t('skillsRefreshButton')}
          </Button>
        </div>
      </header>

      {loading && skills === null && (
        <p role="status" className={css.loadingNotice}>{t('skillsLoading')}</p>
      )}
      {loadError !== null && (
        <div className={css.statusRow}>
          <p role="alert" className={css.errorNotice}>{t('skillsLoadFailed')}</p>
          <Button variant="outline" size="sm" onClick={handleRefresh} disabled={loading}>
            {t('settingsRetryButton')}
          </Button>
        </div>
      )}
      {actionError !== null && (
        <p role="alert" className={css.errorNotice}>{actionError}</p>
      )}
      {deleteDoneMessage !== null && (
        <p role="status" className={css.notice}>{deleteDoneMessage}</p>
      )}

      {skills !== null && skills.length > 0 && (
        <ul className={css.recipeList}>
          {skills.map(skill => (
            <SkillRecipeCard
              key={skill.id}
              skill={skill}
              t={t}
              expanded={expandedIds.has(skill.id)}
              confirmingDelete={confirmDeleteId === skill.id}
              isDeletingThis={deletingId === skill.id}
              anyDeleting={deletingId !== null}
              canDelete={deleteDesktopSkill !== undefined}
              skillParamDrafts={paramDrafts[skill.id]}
              onToggleExpand={handleToggleExpand}
              onRequestDelete={handleRequestDelete}
              onCancelDelete={handleCancelDelete}
              onConfirmDelete={handleConfirmDelete}
              onParamChange={handleParamChange}
            />
          ))}
        </ul>
      )}
    </section>
  )
}
