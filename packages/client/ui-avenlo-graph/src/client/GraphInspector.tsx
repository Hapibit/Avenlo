/** Floating node property inspector sidebar and edge kind/label editor menu. */
import {
  AVENLO_OPEN_KNOWLEDGE_EVENT,
  AVENLO_STUDY_PROMPT_EVENT,
  type StudyOpenKnowledgeDetail,
  type StudyPromptEventDetail,
} from '@deepseek-ai/dsh-client-ui-avenlo-kit/client'
import { useCallback, useEffect, useRef, useState } from 'react'
import type * as React from 'react'
import { EdgeKindMenu } from './EdgeKindMenu.tsx'
import {
  formatSourceRef,
  isMaterialNode,
  isNodeCertainty,
  linkedWorkspaceGraph,
  readNodeMemoryMeta,
  type AnyGraphNode,
  type EdgeKind,
  type GraphEdge,
  type GraphSourceKind,
  type GraphSourceRef,
  type NodeCertainty,
} from './graph.ts'
import type { GraphKey } from './locales.ts'
import type { GraphSelectionRemote } from './selection-remote.ts'
import { reportOptionalGraphError } from './session-store-helpers.ts'
import { SequenceEditor } from './SequenceEditor.tsx'
import {
  buildKnowledgeOpenDetail,
  buildNodeStudyPromptDetail,
  formatStudyMasteryAria,
  formatStudyNextReview,
  graphSourceFromMemorySourceRef,
  hasInspectableStudyMeta,
  masteryLevelLocaleKey,
  resolveStudyMasterySummary,
  studyMasteryStatusText,
  type StudyMasteryCopyGetters,
  type StudyMasteryTier,
} from './study-mastery.ts'
import css from './GraphTab.module.css'

const SOURCE_COPY_RECEIPT_MS = 2000

function sourceKindLabelKey(kind: GraphSourceKind): GraphKey {
  switch (kind) {
    case 'kb': return 'sourceKindKb'
    case 'file': return 'sourceKindFile'
    case 'url': return 'sourceKindUrl'
    case 'session': return 'sourceKindSession'
  }
}

/** Patch payload emitted when editing node fields inside {@link GraphInspector}. */
export interface GraphInspectorNodePatch {
  label?: string
  description?: string
  attributes?: string[]
  methods?: string[]
  participants?: string[]
  messages?: string[]
  certainty?: NodeCertainty | undefined
}

/** Props for {@link GraphInspector}. */
export interface GraphInspectorProps {
  readonly t: (key: GraphKey) => string
  readonly fieldIdPrefix: string
  readonly selected: AnyGraphNode
  readonly collapsed: boolean
  readonly labelInputRef: React.RefObject<HTMLInputElement | null>
  readonly selection?: GraphSelectionRemote | undefined
  readonly sessionId?: string | undefined
  readonly workspaceFilePath?: string | undefined
  readonly onToggleCollapsed: (collapsed: boolean) => void
  readonly onResetEditHistory: () => void
  readonly onBeginEdit: () => void
  readonly onUpdateSelected: (patch: GraphInspectorNodePatch) => void
  readonly onOpenLinkedGraph: (path: string, nodeId: string) => void
  readonly onExpandSubgraphWithAi: (nodeId: string) => void
  readonly onCreateChildGraph: (nodeId: string) => void
  readonly onExplainInteractive: (nodeId: string) => void
  readonly onAskAboutSource?: (nodeId: string, source: GraphSourceRef) => void
  readonly onOpenKnowledgeSource?: (source: GraphSourceRef) => void
  readonly onStudyPrompt?: (detail: StudyPromptEventDetail) => void
}

function inspectorMasteryBadgeClass(tier: StudyMasteryTier): string {
  switch (tier) {
    case 'error': return css.studyBadgeError ?? ''
    case 'review': return css.studyBadgeReview ?? ''
    case 'consolidating': return css.studyBadgeConsolidating ?? ''
    case 'solid': return css.studyBadgeSolid ?? ''
  }
}

function InspectorMasteryIcon({ tier }: { tier: StudyMasteryTier }): React.JSX.Element {
  return (
    <svg
      className={css.studyBadgeIcon}
      width="11"
      height="11"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
      data-study-mastery-icon={tier}
    >
      {tier === 'solid' && <path d="m3.5 8.5 3 3 6-6.5" />}
      {tier === 'consolidating' && (
        <>
          <circle cx="8" cy="8" r="5.5" />
          <path d="M8 5v3.2l2.2 1.3" />
        </>
      )}
      {tier === 'review' && (
        <>
          <path d="M13.5 8a5.5 5.5 0 1 1-1.6-3.9L13.5 5.7" />
          <path d="M13.5 2.5v3.2h-3.2" />
        </>
      )}
      {tier === 'error' && (
        <>
          <path d="M8 2.5 14 13H2L8 2.5Z" />
          <path d="M8 6.5v2.8" />
          <circle cx="8" cy="11.2" r="0.5" fill="currentColor" stroke="none" />
        </>
      )}
    </svg>
  )
}

function InspectorChevron({ collapsed }: { collapsed: boolean }): React.JSX.Element {
  return (
    <svg
      className={`${css.inspectorChevron ?? ''}${collapsed ? ` ${css.inspectorChevronCollapsed ?? ''}` : ''}`}
      width="14"
      height="14"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      <path d="m4.5 6 3.5 3.5L11.5 6" />
    </svg>
  )
}

/**
 * Floating property inspector card for the currently selected node or frame.
 * @param props - Selected node state, collapse controls, and property/hierarchy callbacks.
 * @returns Inspector `<aside>` panel.
 */
export function GraphInspector(props: GraphInspectorProps): React.JSX.Element {
  const {
    t, fieldIdPrefix, selected, collapsed, labelInputRef, selection, sessionId, workspaceFilePath,
    onToggleCollapsed, onResetEditHistory, onBeginEdit, onUpdateSelected,
    onOpenLinkedGraph, onExpandSubgraphWithAi, onCreateChildGraph, onExplainInteractive,
    onAskAboutSource, onOpenKnowledgeSource, onStudyPrompt,
  } = props

  const [expandedSourceKey, setExpandedSourceKey] = useState<string | null>(null)
  const [copiedSourceKey, setCopiedSourceKey] = useState<string | null>(null)
  const [copyFailedSourceKey, setCopyFailedSourceKey] = useState<string | null>(null)
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current)
        copyTimerRef.current = null
      }
    }
  }, [])

  useEffect(() => {
    setExpandedSourceKey(null)
  }, [selected.id])

  const handleCopySource = async (sourceKey: string, src: GraphSourceRef, location: string): Promise<void> => {
    const text = location === src.label ? location : `${src.label} (${location})`
    let copied = false
    try {
      const clipboard: Partial<Clipboard> | undefined = typeof navigator === 'undefined' ? undefined : navigator.clipboard
      if (typeof clipboard?.writeText === 'function') {
        await clipboard.writeText(text)
        copied = true
      }
    } catch (error: unknown) {
      reportOptionalGraphError('inspectorCopySource', error)
      copied = false
    }
    if (!mountedRef.current) return
    if (copyTimerRef.current !== null) {
      clearTimeout(copyTimerRef.current)
      copyTimerRef.current = null
    }
    setCopiedSourceKey(copied ? sourceKey : null)
    setCopyFailedSourceKey(copied ? null : sourceKey)
    copyTimerRef.current = setTimeout(() => {
      copyTimerRef.current = null
      if (!mountedRef.current) return
      setCopiedSourceKey(prev => (prev === sourceKey ? null : prev))
      setCopyFailedSourceKey(prev => (prev === sourceKey ? null : prev))
    }, SOURCE_COPY_RECEIPT_MS)
  }

  const handleOpenKbSource = (src: GraphSourceRef): void => {
    if (onOpenKnowledgeSource !== undefined) {
      onOpenKnowledgeSource(src)
      return
    }
    if (typeof window !== 'undefined' && typeof CustomEvent === 'function') {
      const detail = buildKnowledgeOpenDetail(src, sessionId)
      window.dispatchEvent(new CustomEvent<StudyOpenKnowledgeDetail>(AVENLO_OPEN_KNOWLEDGE_EVENT, {
        detail,
        cancelable: true,
      }))
    }
  }

  const standardSelected = selected.type === 'graph' ? selected : undefined
  const selectedMemoryMeta = standardSelected === undefined ? undefined : readNodeMemoryMeta(standardSelected.data)
  const selectedMasterySummary = resolveStudyMasterySummary(selectedMemoryMeta)
  const directMemorySource = graphSourceFromMemorySourceRef(selectedMemoryMeta?.sourceRef)
  const showStudyMasterySection = standardSelected !== undefined && hasInspectableStudyMeta(selectedMemoryMeta)
  const formattedNextReview = formatStudyNextReview(selectedMemoryMeta?.nextReviewAt)
  const masteryCopyGetters: StudyMasteryCopyGetters = {
    studyMasteryError: () => t('studyMasteryError'),
    studyMasteryReview: () => t('studyMasteryReview'),
    studyMasteryConsolidating: () => t('studyMasteryConsolidating'),
    studyMasterySolid: () => t('studyMasterySolid'),
    studyMasteryAria: () => t('studyMasteryAria'),
    studyMasteryAriaWithError: () => t('studyMasteryAriaWithError'),
    studyMasteryAriaNoPct: () => t('studyMasteryAriaNoPct'),
    studyMasteryAriaErrorNoPct: () => t('studyMasteryAriaErrorNoPct'),
  }
  const masteryLevelRaw = selectedMemoryMeta?.mastery?.trim()
  const masteryLevelKey = masteryLevelRaw === undefined ? undefined : masteryLevelLocaleKey(masteryLevelRaw)
  const masteryLevelDisplay = masteryLevelKey === undefined ? masteryLevelRaw : t(masteryLevelKey)
  const retentionDisplay = typeof selectedMemoryMeta?.fsrsRetrievability === 'number'
    && Number.isFinite(selectedMemoryMeta.fsrsRetrievability)
    ? `${String(Math.round(Math.min(1, Math.max(0, selectedMemoryMeta.fsrsRetrievability)) * 100))}%`
    : undefined
  const errorTagDisplay = selectedMemoryMeta?.errorTag?.trim() || undefined

  const handleTriggerStudyPrompt = (kind: 'quiz' | 'variant'): void => {
    if (standardSelected === undefined) return
    const detail = buildNodeStudyPromptDetail({
      kind,
      t,
      nodeId: standardSelected.id,
      label: standardSelected.data.label,
      description: standardSelected.data.description,
      memoryMeta: selectedMemoryMeta,
      sources: standardSelected.data.sources,
      sessionId,
      workspaceFilePath,
    })
    let cancelled = false
    if (typeof window !== 'undefined' && typeof CustomEvent === 'function') {
      const event = new CustomEvent<StudyPromptEventDetail>(AVENLO_STUDY_PROMPT_EVENT, {
        detail,
        cancelable: true,
      })
      cancelled = !window.dispatchEvent(event)
    }
    if (!cancelled && onStudyPrompt !== undefined) {
      onStudyPrompt(detail)
    }
  }
  const isHierarchyCapableSelected = !isMaterialNode(selected)
  const selectedLinkedGraph = isHierarchyCapableSelected ? linkedWorkspaceGraph(selected) : undefined
  const selectedShape = standardSelected?.data.shape
  const showMemberFields = selectedShape === 'class'
    || selectedShape === 'entity'
    || selectedShape === 'component'
    || selectedShape === 'database'
    || selectedShape === 'server'
    || selectedShape === 'cloud'
    || selectedShape === 'sequence'

  const nodeLabelId = `${fieldIdPrefix}-node-label`
  const nodeDescId = `${fieldIdPrefix}-node-desc`
  const nodeAttrId = `${fieldIdPrefix}-node-attr`
  const nodeMethodId = `${fieldIdPrefix}-node-method`

  return (
    <aside className={css.inspector} data-collapsed={collapsed ? '' : undefined}>
      {collapsed ? (
        <div className={css.inspectorHead}>
          <div className={css.inspectorSummaryInfo}>
            <span className={css.inspectorTitleText}>{t('inspectorTitle')}</span>
            <span
              className={css.inspectorSummaryLabel}
              title={selected.data.label.trim() || selected.id}
            >
              {selected.data.label.trim() || selected.id}
            </span>
          </div>
          <button
            type="button"
            className={css.inspectorEditBtn}
            aria-label={t('expandInspector')}
            aria-expanded={false}
            title={t('expandInspector')}
            onClick={() => { onToggleCollapsed(false) }}
          >
            <span>{t('editProperties')}</span>
            <InspectorChevron collapsed />
          </button>
        </div>
      ) : (
        <div className={css.inspectorHead}>
          <span className={css.inspectorTitleText}>{t('inspectorTitle')}</span>
          <button
            type="button"
            className={css.inspectorToggle}
            aria-label={t('collapse')}
            aria-expanded
            title={t('collapse')}
            onClick={() => { onToggleCollapsed(true) }}
          >
            <InspectorChevron collapsed={false} />
          </button>
        </div>
      )}
      {!collapsed && (
        <div className={css.inspectorBody}>
          <label className={css.inspectorWide} htmlFor={nodeLabelId}>
            {t('nodeLabel')}
            <input
              id={nodeLabelId}
              ref={labelInputRef}
              value={selected.data.label}
              onFocus={onResetEditHistory}
              onChange={(event) => { onBeginEdit(); onUpdateSelected({ label: event.target.value }) }}
            />
          </label>
          {standardSelected !== undefined && (
            <label className={css.inspectorWide} htmlFor={nodeDescId}>
              {t('nodeDescription')}
              <textarea
                id={nodeDescId}
                className={css.descriptionField}
                rows={3}
                value={standardSelected.data.description ?? ''}
                placeholder={t('nodeDescriptionPlaceholder')}
                onFocus={onResetEditHistory}
                onChange={(event) => {
                  onBeginEdit()
                  onUpdateSelected({ description: event.target.value })
                }}
              />
            </label>
          )}
          {isHierarchyCapableSelected && (
            <div className={css.inspectorActionGroup}>
              {selection !== undefined
                && selectedLinkedGraph !== undefined
                && selectedLinkedGraph !== workspaceFilePath ? (
                  <button
                    type="button"
                    className={css.inspectorPrimaryBtn}
                    onClick={() => {
                      onOpenLinkedGraph(selectedLinkedGraph, selected.id)
                    }}
                  >
                    {t('openSubgraphAction')}
                  </button>
                ) : (
                  <div className={css.inspectorActionRow}>
                    <button
                      type="button"
                      className={css.inspectorPrimaryBtn}
                      onClick={() => { onExpandSubgraphWithAi(selected.id) }}
                    >
                      {t('expandSubgraphAi')}
                    </button>
                    {selection?.createChildGraph !== undefined
                      && workspaceFilePath !== undefined
                      && selectedLinkedGraph === undefined
                      && (
                        <button
                          type="button"
                          className={css.inspectorSecondaryBtn}
                          onClick={() => { onCreateChildGraph(selected.id) }}
                        >
                          {t('createBlankSubgraph')}
                        </button>
                      )}
                  </div>
                )}
              <button
                type="button"
                className={css.inspectorSecondaryBtn}
                onClick={() => { onExplainInteractive(selected.id) }}
              >
                {t('interactiveExplain')}
              </button>
              {standardSelected !== undefined && (
                <div className={css.inspectorActionRow} data-avenlo-graph-study-actions="">
                  <button
                    type="button"
                    className={css.inspectorSecondaryBtn}
                    data-avenlo-graph-quiz-node=""
                    onClick={() => { handleTriggerStudyPrompt('quiz') }}
                  >
                    {t('studyQuizNode')}
                  </button>
                  <button
                    type="button"
                    className={css.inspectorSecondaryBtn}
                    data-avenlo-graph-variant-node=""
                    onClick={() => { handleTriggerStudyPrompt('variant') }}
                  >
                    {t('studyVariantPractice')}
                  </button>
                </div>
              )}
            </div>
          )}
          {showStudyMasterySection && (
            <section
              className={css.studyMasteryPanel}
              aria-label={t('studyMasterySection')}
              data-avenlo-graph-study-mastery=""
            >
              <div className={css.studyMasteryHeader}>
                <span className={css.fieldLabel}>{t('studyMasterySection')}</span>
                {selectedMasterySummary !== undefined && (
                  <span
                    className={`${css.studyBadge ?? ''} ${inspectorMasteryBadgeClass(selectedMasterySummary.tier)}`}
                    aria-label={formatStudyMasteryAria(selectedMasterySummary, masteryCopyGetters)}
                    data-study-mastery={selectedMasterySummary.tier}
                  >
                    <InspectorMasteryIcon tier={selectedMasterySummary.tier} />
                    <span>{studyMasteryStatusText(selectedMasterySummary.tier, masteryCopyGetters)}</span>
                    {selectedMasterySummary.retentionPct !== undefined && (
                      <span className={css.studyBadgePct}>{`${String(selectedMasterySummary.retentionPct)}%`}</span>
                    )}
                  </span>
                )}
              </div>
              {(masteryLevelDisplay !== undefined
                || retentionDisplay !== undefined
                || formattedNextReview !== undefined
                || errorTagDisplay !== undefined) && (
                <dl className={css.studyMetaGrid}>
                  {masteryLevelDisplay !== undefined && (
                    <div className={css.studyMetaRow} data-study-field="mastery">
                      <dt className={css.studyMetaTerm}>{t('studyFieldMastery')}</dt>
                      <dd className={css.studyMetaValue}>{masteryLevelDisplay}</dd>
                    </div>
                  )}
                  {retentionDisplay !== undefined && (
                    <div className={css.studyMetaRow} data-study-field="retrievability">
                      <dt className={css.studyMetaTerm}>{t('studyFieldRetrievability')}</dt>
                      <dd className={`${css.studyMetaValue ?? ''} ${css.studyMetaNumeric ?? ''}`}>{retentionDisplay}</dd>
                    </div>
                  )}
                  {formattedNextReview !== undefined && (
                    <div className={css.studyMetaRow} data-study-field="next-review">
                      <dt className={css.studyMetaTerm}>{t('studyFieldNextReview')}</dt>
                      <dd
                        className={`${css.studyMetaValue ?? ''} ${css.studyMetaNumeric ?? ''}`}
                        title={selectedMemoryMeta?.nextReviewAt}
                      >
                        {formattedNextReview}
                      </dd>
                    </div>
                  )}
                  {errorTagDisplay !== undefined && (
                    <div className={css.studyMetaRow} data-study-field="error-tag">
                      <dt className={css.studyMetaTerm}>{t('studyFieldErrorTag')}</dt>
                      <dd className={css.studyMetaValue}>
                        <span className={css.studyErrorTagBadge} title={errorTagDisplay}>
                          {errorTagDisplay}
                        </span>
                      </dd>
                    </div>
                  )}
                </dl>
              )}
              {directMemorySource !== undefined && (
                <button
                  type="button"
                  className={css.studyDirectSourceBtn}
                  data-avenlo-graph-study-source-open=""
                  title={formatSourceRef(directMemorySource)}
                  onClick={() => { handleOpenKbSource(directMemorySource) }}
                >
                  <span className={css.studyDirectSourceAction}>{t('studyOpenDirectSource')}</span>
                  <span className={css.studyDirectSourcePath}>{formatSourceRef(directMemorySource)}</span>
                </button>
              )}
            </section>
          )}
          {standardSelected !== undefined && (
            <div className={css.inspectorField}>
              <span className={css.fieldLabel}>{t('certaintyLabel')}</span>
              <fieldset className={css.certaintyBar} aria-label={t('certaintyLabel')}>
                {([
                  ['', t('certaintyNone')],
                  ['verified', t('certaintyVerified')],
                  ['inferred', t('certaintyInferred')],
                  ['uncertain', t('certaintyUncertain')],
                ] as const).map(([value, optionText]) => {
                  const active = (standardSelected.data.certainty ?? '') === value
                  const cls = `${css.certaintyOption ?? ''}${active ? ` ${css.certaintyOptionActive ?? ''}` : ''}`
                  return (
                    <button
                      key={value || 'none'}
                      type="button"
                      aria-pressed={active}
                      className={cls}
                      data-certainty-value={value || 'none'}
                      onClick={() => {
                        onResetEditHistory()
                        onBeginEdit()
                        onUpdateSelected({ certainty: isNodeCertainty(value) ? value : undefined })
                      }}
                    >
                      {optionText}
                    </button>
                  )
                })}
              </fieldset>
            </div>
          )}
          {standardSelected !== undefined && (standardSelected.data.sources?.length ?? 0) > 0 && (
            <div className={css.sourcesBlock}>
              <span className={css.sourcesHeading}>{t('sourcesLabel')}</span>
              <ul className={css.sourcesList}>
                {(standardSelected.data.sources ?? []).map((src) => {
                  const location = formatSourceRef(src)
                  const safeUrl = src.href !== undefined && /^https?:\/\//i.test(src.href.trim())
                    ? src.href.trim()
                    : undefined
                  const sourceKey = `${src.kind}:${src.label}:${location}`
                  const isInteractive = safeUrl === undefined && (src.kind === 'kb' || src.kind === 'file')
                  const isExpanded = expandedSourceKey === sourceKey
                  const isCopied = copiedSourceKey === sourceKey
                  const isCopyFailed = copyFailedSourceKey === sourceKey
                  const kindText = t(sourceKindLabelKey(src.kind))
                  return (
                    <li key={sourceKey} className={css.sourceItem} data-source-kind={src.kind}>
                      <span className={css.sourceKind}>{kindText}</span>
                      <div className={css.sourceBody}>
                        {isInteractive ? (
                          <>
                            <button
                              type="button"
                              className={css.sourceCardTrigger}
                              aria-expanded={isExpanded}
                              title={isExpanded ? t('sourceHideSummary') : t('sourceViewSummary')}
                              data-avenlo-graph-source-trigger=""
                              onClick={() => {
                                setExpandedSourceKey(prev => (prev === sourceKey ? null : sourceKey))
                              }}
                            >
                              <span className={css.sourceTitle}>{src.label}</span>
                              <span className={css.sourceLocationLine}>{location}</span>
                            </button>
                            {isExpanded && (
                              <div className={css.sourceDetailPanel} data-avenlo-graph-source-detail="">
                                <div className={css.sourceDetailPath}>
                                  {t('sourceSummaryPath').replaceAll('{location}', location)}
                                </div>
                                <div className={css.sourceActions}>
                                  <button
                                    type="button"
                                    className={css.sourceActionBtn}
                                    data-avenlo-graph-source-copy=""
                                    data-copied={isCopied ? 'true' : undefined}
                                    onClick={() => { void handleCopySource(sourceKey, src, location) }}
                                  >
                                    {isCopied
                                      ? t('sourceCopied')
                                      : isCopyFailed
                                        ? t('sourceCopyFailed')
                                        : t('sourceCopyRef')}
                                  </button>
                                  {src.kind === 'kb' && (
                                    <button
                                      type="button"
                                      className={css.sourceActionBtn}
                                      data-avenlo-graph-source-open-kb=""
                                      onClick={() => { handleOpenKbSource(src) }}
                                    >
                                      {t('sourceOpenKnowledge')}
                                    </button>
                                  )}
                                  {onAskAboutSource !== undefined && (
                                    <button
                                      type="button"
                                      className={css.sourceActionBtn}
                                      data-avenlo-graph-source-ask=""
                                      onClick={() => { onAskAboutSource(selected.id, src) }}
                                    >
                                      {t('sourceAskAi')}
                                    </button>
                                  )}
                                </div>
                              </div>
                            )}
                          </>
                        ) : (
                          <>
                            <span className={css.sourceTitle}>{src.label}</span>
                            {safeUrl !== undefined ? (
                              <a className={css.sourceLink} href={safeUrl} target="_blank" rel="noreferrer">
                                {location}
                              </a>
                            ) : (
                              <button
                                type="button"
                                className={css.sourceCardTrigger}
                                data-avenlo-graph-source-copy=""
                                onClick={() => { void handleCopySource(sourceKey, src, location) }}
                              >
                                <span className={css.sourceLocationLine}>
                                  {isCopied ? t('sourceCopied') : location}
                                </span>
                              </button>
                            )}
                          </>
                        )}
                      </div>
                    </li>
                  )
                })}
              </ul>
            </div>
          )}
          {standardSelected !== undefined && showMemberFields && (
            <div className={css.inspectorDivider} aria-hidden="true" />
          )}
          {standardSelected !== undefined && showMemberFields && selectedShape !== 'sequence' && (
            <label className={css.inspectorWide} htmlFor={nodeAttrId}>
              {t('attributes')}
              <textarea
                id={nodeAttrId}
                className={css.memberField}
                rows={3}
                value={(standardSelected.data.attributes ?? []).join('\n')}
                onFocus={onResetEditHistory}
                onChange={(event) => {
                  onBeginEdit()
                  onUpdateSelected({ attributes: event.target.value.split('\n') })
                }}
              />
            </label>
          )}
          {standardSelected !== undefined && selectedShape === 'sequence' && (
            <div className={css.inspectorWide}>
              <SequenceEditor
                key={selected.id}
                participants={standardSelected.data.participants ?? []}
                messages={standardSelected.data.messages ?? []}
                labels={{
                  participants: t('participants'),
                  messages: t('messages'),
                  addParticipant: t('addParticipant'),
                  participantPlaceholder: t('participantPlaceholder'),
                  addMessage: t('addMessage'),
                  messageLabel: t('messageLabel'),
                  dashed: t('dashedLabel'),
                  remove: t('removeItem'),
                  fromAria: t('seqFromAria'),
                  toAria: t('seqToAria'),
                }}
                onChange={onUpdateSelected}
                onResetEditHistory={onResetEditHistory}
                onEditStart={onBeginEdit}
              />
            </div>
          )}
          {standardSelected !== undefined && selectedShape === 'class' && (
            <label className={css.inspectorWide} htmlFor={nodeMethodId}>
              {t('methods')}
              <textarea
                id={nodeMethodId}
                className={css.memberField}
                rows={3}
                value={(standardSelected.data.methods ?? []).join('\n')}
                onFocus={onResetEditHistory}
                onChange={(event) => {
                  onBeginEdit()
                  onUpdateSelected({ methods: event.target.value.split('\n') })
                }}
              />
            </label>
          )}
        </div>
      )}
    </aside>
  )
}

/** Props for {@link GraphEdgeInspector}. */
export interface GraphEdgeInspectorProps {
  readonly t: (key: GraphKey) => string
  readonly edgeMenu: { readonly x: number; readonly y: number; readonly edgeId: string }
  readonly edges: readonly GraphEdge[]
  readonly onLabelChange: (edgeId: string, value: string) => void
  readonly onPickKind: (edgeId: string, kind: EdgeKind) => void
  readonly onClose: () => void
}

/**
 * Edge relationship kind and label editor context menu.
 * @param props - Edge menu coordinates, edges collection, and update handlers.
 * @returns Configured {@link EdgeKindMenu}.
 */
export function GraphEdgeInspector(props: GraphEdgeInspectorProps): React.JSX.Element {
  const { t, edgeMenu, edges, onLabelChange, onPickKind, onClose } = props
  const targetEdge = edges.find(edge => edge.id === edgeMenu.edgeId)
  const rawLabel = targetEdge?.label
  const handleLabelChange = useCallback(
    (value: string) => { onLabelChange(edgeMenu.edgeId, value) },
    [edgeMenu.edgeId, onLabelChange],
  )
  const handlePickKind = useCallback(
    (kind: EdgeKind) => { onPickKind(edgeMenu.edgeId, kind) },
    [edgeMenu.edgeId, onPickKind],
  )
  return (
    <EdgeKindMenu
      x={edgeMenu.x}
      y={edgeMenu.y}
      current={targetEdge?.data?.kind}
      label={typeof rawLabel === 'string' ? rawLabel : ''}
      onLabelChange={handleLabelChange}
      labels={{
        title: t('edgeKindTitle'),
        association: t('edgeAssociation'),
        inheritance: t('edgeInheritance'),
        aggregation: t('edgeAggregation'),
        composition: t('edgeComposition'),
        dependency: t('edgeDependency'),
        labelPlaceholder: t('edgeLabelPlaceholder'),
      }}
      onPick={handlePickKind}
      onClose={onClose}
    />
  )
}
