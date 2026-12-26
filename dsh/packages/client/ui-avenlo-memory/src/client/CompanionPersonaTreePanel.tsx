/** Surface PersonaTree evidence-review (`needs_review` / `demoted`) growth traits with honest confirm/remove actions. */
import type React from 'react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Button } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type {
  CompanionService,
  GrowthEvidenceStatus,
  GrowthId,
  GrowthNodeLayer,
  GrowthTrait,
} from '@deepseek-ai/dsh-avenlo-companion/types'
import { tp, type PersonaUiKey, type PersonaUiLocale } from './companion-persona-locales.ts'
import insights from './CompanionPersonaInsights.module.css'

/** Exact read-only PersonaTree projection inferred from {@link CompanionService.personaTree}. */
export type PersonaTreeView = ReturnType<NonNullable<CompanionService['personaTree']>>

/** Optional PersonaTree review actions structurally compatible with {@link CompanionHumanActions}. */
export interface PersonaTreeReviewActions {
  readonly getPersonaTree?: ((signal: AbortSignal) => Promise<PersonaTreeView>) | undefined
  readonly resolveGrowthReview?: ((id: GrowthId, action: 'confirm' | 'remove', signal: AbortSignal) => Promise<unknown>) | undefined
}

/** Props for {@link CompanionPersonaTreePanel}. */
export interface CompanionPersonaTreePanelProps {
  readonly active: boolean
  readonly ready: boolean
  readonly locale: PersonaUiLocale
  readonly growth: readonly GrowthTrait[]
  readonly refreshSignal: number
  readonly getPersonaTree?: ((signal: AbortSignal) => Promise<PersonaTreeView>) | undefined
  readonly resolveGrowthReview?: ((id: GrowthId, action: 'confirm' | 'remove', signal: AbortSignal) => Promise<unknown>) | undefined
  readonly onResolved: () => void
}

const LAYER_LABELS: Readonly<Record<GrowthNodeLayer, PersonaUiKey>> = {
  trait: 'personaTreeLayerTrait',
  pattern: 'personaTreeLayerPattern',
  evidence: 'personaTreeLayerEvidence',
}

function isAbortError(error: unknown): boolean {
  return (error instanceof Error || (typeof DOMException !== 'undefined' && error instanceof DOMException))
    && error.name === 'AbortError'
}

function isPersonaTreeView(value: unknown): value is PersonaTreeView {
  if (value === null || typeof value !== 'object') return false
  return 'roots' in value
    && Array.isArray(value.roots)
    && 'traits' in value
    && Array.isArray(value.traits)
    && 'patterns' in value
    && Array.isArray(value.patterns)
    && 'evidences' in value
    && Array.isArray(value.evidences)
    && 'needsReviewCount' in value
    && typeof value.needsReviewCount === 'number'
    && 'demotedCount' in value
    && typeof value.demotedCount === 'number'
}

function extractTreeFromResolveResult(value: unknown): PersonaTreeView | undefined {
  if (isPersonaTreeView(value)) return value
  if (value !== null && typeof value === 'object' && 'tree' in value && isPersonaTreeView(value.tree)) {
    return value.tree
  }
  return undefined
}

function inferLayer(trait: Pick<GrowthTrait, 'layer' | 'parentId'>): GrowthNodeLayer {
  if (trait.layer !== undefined) return trait.layer
  if (trait.parentId !== undefined) return 'pattern'
  return 'trait'
}

function fallbackTreeFromGrowth(growth: readonly GrowthTrait[]): PersonaTreeView {
  const traits: GrowthTrait[] = []
  const patterns: GrowthTrait[] = []
  const evidences: GrowthTrait[] = []
  const subjectiveInsights: GrowthTrait[] = []
  let needsReviewCount = 0
  let demotedCount = 0
  for (const item of growth) {
    const layer = inferLayer(item)
    if (layer === 'evidence') evidences.push(item)
    else if (layer === 'pattern') patterns.push(item)
    else traits.push(item)
    if (item.stream === 'subjective_insight') subjectiveInsights.push(item)
    if (item.evidenceStatus === 'needs_review') needsReviewCount += 1
    else if (item.evidenceStatus === 'demoted') demotedCount += 1
  }
  return {
    roots: [],
    traits,
    patterns,
    evidences,
    subjectiveInsights,
    needsReviewCount,
    demotedCount,
  }
}

interface FlaggedGrowthEntry {
  readonly trait: GrowthTrait
  readonly layer: GrowthNodeLayer
  readonly status: 'needs_review' | 'demoted'
}

function collectFlaggedEntries(tree: PersonaTreeView): readonly FlaggedGrowthEntry[] {
  const seen = new Set<GrowthId>()
  const entries: FlaggedGrowthEntry[] = []
  const addGroup = (items: readonly GrowthTrait[], fallbackLayer: GrowthNodeLayer): void => {
    for (const item of items) {
      if (seen.has(item.id)) continue
      if (item.evidenceStatus !== 'needs_review' && item.evidenceStatus !== 'demoted') continue
      seen.add(item.id)
      entries.push({
        trait: item,
        layer: item.layer ?? fallbackLayer,
        status: item.evidenceStatus,
      })
    }
  }
  addGroup(tree.traits, 'trait')
  addGroup(tree.patterns, 'pattern')
  addGroup(tree.evidences, 'evidence')
  return entries.sort((a, b) =>
    Number(b.status === 'demoted') - Number(a.status === 'demoted')
    || b.trait.updatedAt - a.trait.updatedAt
    || (a.trait.id < b.trait.id ? -1 : a.trait.id > b.trait.id ? 1 : 0),
  )
}

/**
 * Compact inline status badge rendered on growth rows when a trait is flagged for evidence review or demoted.
 * @param props - Evidence status and active UI locale.
 * @returns Styled inline status tag, or `null` when grounded/absent.
 */
export function GrowthEvidenceStatusTag({
  status,
  locale,
}: {
  readonly status: GrowthEvidenceStatus | undefined
  readonly locale: PersonaUiLocale
}): React.JSX.Element | null {
  if (status !== 'needs_review' && status !== 'demoted') return null
  return (
    <span className={insights.statusTag} data-status={status}>
      {tp(locale, status === 'needs_review' ? 'personaTreeStatusNeedsReview' : 'personaTreeStatusDemoted')}
    </span>
  )
}

/**
 * Loads PersonaTree evidence health for the active Growth section and lets owners confirm or remove flagged traits.
 * @param props - Section activation state, locale, current growth snapshot, refresh signal, and review callbacks.
 * @returns Evidence review banner/list, healthy summary strip, or `null` when neither backend action nor flagged traits exist.
 */
export function CompanionPersonaTreePanel({
  active,
  ready,
  locale,
  growth,
  refreshSignal,
  getPersonaTree,
  resolveGrowthReview,
  onResolved,
}: CompanionPersonaTreePanelProps): React.JSX.Element | null {
  const [tree, setTree] = useState<PersonaTreeView | null>(null)
  const [loading, setLoading] = useState(false)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [actionError, setActionError] = useState<string | null>(null)
  const [feedback, setFeedback] = useState<string | null>(null)
  const [resolving, setResolving] = useState<{ readonly id: GrowthId; readonly action: 'confirm' | 'remove' } | null>(null)
  const [reloadNonce, setReloadNonce] = useState(0)
  const actionControllerRef = useRef<AbortController | null>(null)
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      actionControllerRef.current?.abort()
      actionControllerRef.current = null
    }
  }, [])

  const growthSignature = useMemo(
    () => growth.map(item => `${item.id}:${item.updatedAt}:${item.evidenceStatus ?? ''}:${item.enabled}:${item.pinned}`).join('|'),
    [growth],
  )

  useEffect(() => {
    if (!active || getPersonaTree === undefined) return undefined
    const controller = new AbortController()
    setLoading(true)
    setLoadError(null)
    void getPersonaTree(controller.signal).then(
      (result) => {
        if (controller.signal.aborted || !mountedRef.current) return
        setTree(result)
        setLoading(false)
      },
      (cause: unknown) => {
        if (controller.signal.aborted || !mountedRef.current || isAbortError(cause)) return
        setLoadError(cause instanceof Error && cause.message.trim().length > 0
          ? cause.message
          : tp(locale, 'personaTreeLoadFailed'))
        setLoading(false)
      },
    )
    return () => { controller.abort() }
  }, [active, getPersonaTree, growthSignature, refreshSignal, reloadNonce, locale])

  const hasGrowthFlagged = useMemo(
    () => growth.some(item => item.evidenceStatus === 'needs_review' || item.evidenceStatus === 'demoted'),
    [growth],
  )

  const effectiveTree = useMemo<PersonaTreeView | null>(() => {
    if (tree !== null) return tree
    if (hasGrowthFlagged) return fallbackTreeFromGrowth(growth)
    return null
  }, [tree, hasGrowthFlagged, growth])

  const flaggedEntries = useMemo(
    () => (effectiveTree === null ? [] : collectFlaggedEntries(effectiveTree)),
    [effectiveTree],
  )

  const handleResolve = useCallback((id: GrowthId, action: 'confirm' | 'remove'): void => {
    if (resolveGrowthReview === undefined || resolving !== null || !ready) return
    actionControllerRef.current?.abort()
    const controller = new AbortController()
    actionControllerRef.current = controller
    setResolving({ id, action })
    setActionError(null)
    setFeedback(null)

    void resolveGrowthReview(id, action, controller.signal).then(
      (result) => {
        if (actionControllerRef.current === controller) actionControllerRef.current = null
        if (controller.signal.aborted || !mountedRef.current) return
        const returnedTree = extractTreeFromResolveResult(result)
        if (returnedTree !== undefined) {
          setTree(returnedTree)
        } else {
          setReloadNonce(n => n + 1)
        }
        setResolving(null)
        setFeedback(tp(locale, action === 'confirm' ? 'personaTreeKeptFeedback' : 'personaTreeRemovedFeedback'))
        onResolved()
      },
      (cause: unknown) => {
        if (actionControllerRef.current === controller) actionControllerRef.current = null
        if (controller.signal.aborted || !mountedRef.current || isAbortError(cause)) return
        setResolving(null)
        setActionError(cause instanceof Error && cause.message.trim().length > 0
          ? cause.message
          : tp(locale, 'personaTreeActionFailed'))
      },
    )
  }, [resolveGrowthReview, resolving, ready, locale, onResolved])

  const handleRetry = useCallback(() => {
    setReloadNonce(n => n + 1)
  }, [])

  const handleConfirmClick = useCallback((event: React.MouseEvent<HTMLButtonElement>) => {
    const id = event.currentTarget.dataset.traitId as GrowthId | undefined
    if (id !== undefined) handleResolve(id, 'confirm')
  }, [handleResolve])

  const handleRemoveClick = useCallback((event: React.MouseEvent<HTMLButtonElement>) => {
    const id = event.currentTarget.dataset.traitId as GrowthId | undefined
    if (id !== undefined) handleResolve(id, 'remove')
  }, [handleResolve])

  if (getPersonaTree === undefined && !hasGrowthFlagged) return null

  const needsReviewCount = effectiveTree?.needsReviewCount ?? 0
  const demotedCount = effectiveTree?.demotedCount ?? 0
  const totalFlagged = Math.max(flaggedEntries.length, needsReviewCount + demotedCount)

  const breakdownLabel = needsReviewCount > 0 && demotedCount > 0
    ? tp(locale, 'personaTreeReviewBreakdown', { review: needsReviewCount, demoted: demotedCount })
    : needsReviewCount > 0
      ? tp(locale, 'personaTreeReviewOnlyCount', { count: needsReviewCount })
      : tp(locale, 'personaTreeDemotedOnlyCount', { count: demotedCount })

  if (loading && effectiveTree === null) {
    return <p className={insights.mutedLine} role="status">{tp(locale, 'personaTreeLoading')}</p>
  }

  if (loadError !== null && effectiveTree === null) {
    return (
      <div className={insights.inlineAlert} role="alert">
        <span>{loadError}</span>
        <Button size="sm" variant="outline" disabled={!ready} onClick={handleRetry}>
          {tp(locale, 'personaTreeRetry')}
        </Button>
      </div>
    )
  }

  const totalNodes = effectiveTree === null
    ? 0
    : effectiveTree.traits.length
      + effectiveTree.patterns.length
      + effectiveTree.evidences.length
      + effectiveTree.subjectiveInsights.length

  if (totalFlagged === 0) {
    if (totalNodes === 0 && feedback === null && actionError === null) return null
    return (
      <>
        {feedback !== null && <p className={insights.inlineNotice} role="status">{feedback}</p>}
        {actionError !== null && <p className={insights.inlineAlert} role="alert">{actionError}</p>}
        {effectiveTree !== null && totalNodes > 0 && (
          <div className={insights.healthyStrip} data-persona-tree-healthy="true">
            <span className={insights.healthyLabel}>
              {tp(locale, 'personaTreeHealthySummary', {
                traits: effectiveTree.traits.length,
                patterns: effectiveTree.patterns.length,
                evidences: effectiveTree.evidences.length,
              })}
            </span>
          </div>
        )}
      </>
    )
  }

  return (
    <section
      className={insights.reviewPanel}
      aria-label={tp(locale, 'personaTreeRegionAria')}
      data-persona-tree-review="true"
    >
      <div className={insights.reviewHeader}>
        <div className={insights.reviewHeadline}>
          <h3 className={insights.reviewTitle}>
            <span>{tp(locale, 'personaTreeReviewBannerTitle', { count: totalFlagged })}</span>
          </h3>
          <p className={insights.reviewExplain}>{tp(locale, 'personaTreeReviewExplain')}</p>
        </div>
        <span className={insights.reviewCounts}>{breakdownLabel}</span>
      </div>

      {feedback !== null && <p className={insights.inlineNotice} role="status">{feedback}</p>}
      {(actionError !== null || loadError !== null) && (
        <div className={insights.inlineAlert} role="alert">
          <span>{actionError ?? loadError}</span>
          {loadError !== null && (
            <Button size="sm" variant="outline" disabled={!ready} onClick={handleRetry}>
              {tp(locale, 'personaTreeRetry')}
            </Button>
          )}
        </div>
      )}

      {flaggedEntries.length > 0 && (
        <ul className={insights.reviewList}>
          {flaggedEntries.map(({ trait, layer, status }) => {
            const busyThis = resolving?.id === trait.id
            const actionsDisabled = !ready || resolving !== null || resolveGrowthReview === undefined
            const invalidatedCount = trait.invalidatedEvidenceIds?.length ?? 0
            return (
              <li key={trait.id} className={insights.reviewItem} data-evidence-status={status}>
                <div className={insights.reviewItemBody}>
                  <p className={insights.reviewItemText}>{trait.text}</p>
                  <div className={insights.reviewItemMeta}>
                    <span className={insights.layerTag}>{tp(locale, LAYER_LABELS[layer])}</span>
                    {trait.stream === 'subjective_insight' && (
                      <span className={insights.layerTag}>{tp(locale, 'personaTreeStreamInsight')}</span>
                    )}
                    <GrowthEvidenceStatusTag status={status} locale={locale} />
                    {invalidatedCount > 0 && (
                      <span className={insights.invalidatedHint}>
                        {tp(locale, 'personaTreeInvalidatedCount', { count: invalidatedCount })}
                      </span>
                    )}
                  </div>
                </div>
                <div className={insights.reviewItemActions}>
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={actionsDisabled}
                    data-trait-id={trait.id}
                    onClick={handleConfirmClick}
                  >
                    {busyThis && resolving.action === 'confirm'
                      ? tp(locale, 'personaTreeConfirming')
                      : tp(locale, 'personaTreeConfirmKeep')}
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    className={insights.dangerGhostBtn}
                    disabled={actionsDisabled}
                    data-trait-id={trait.id}
                    onClick={handleRemoveClick}
                  >
                    {busyThis && resolving.action === 'remove'
                      ? tp(locale, 'personaTreeRemoving')
                      : tp(locale, 'personaTreeRemove')}
                  </Button>
                </div>
              </li>
            )
          })}
        </ul>
      )}
    </section>
  )
}
