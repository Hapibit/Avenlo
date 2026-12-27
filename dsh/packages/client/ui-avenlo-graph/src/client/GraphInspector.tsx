/** Floating node property inspector sidebar and edge kind/label editor menu. */
import { useCallback, useEffect, useRef, useState } from 'react'
import type * as React from 'react'
import { EdgeKindMenu } from './EdgeKindMenu.tsx'
import {
  formatSourceRef,
  isMaterialNode,
  isNodeCertainty,
  linkedWorkspaceGraph,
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
    onAskAboutSource, onOpenKnowledgeSource,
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
      const query = (src.path ?? src.label).trim()
      window.dispatchEvent(new CustomEvent('avenlo:open-knowledge-entry', {
        detail: {
          ...(sessionId === undefined ? {} : { sessionId }),
          open: true,
          ...(query === '' ? {} : { query }),
        },
      }))
    }
  }

  const standardSelected = selected.type === 'graph' ? selected : undefined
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
            </div>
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
