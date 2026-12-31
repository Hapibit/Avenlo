/** Adapts home@1.3.4 SafetyTab memories (5871–5920) and LearnTab actions
 * (744–824), Copyright (c) 2026 xingzhu, MIT. Uses the existing Avenlo owners.
 */
import type React from 'react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { MainPanelId } from '@deepseek-ai/dsh-client-ui-layout/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar/client'
import { Button, IconUserOutlineRegular, Modal } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { MemoryId, MemoryOwnerCommand, MemoryOwnerPlan, MemoryRecord, MemoryScope } from '@deepseek-ai/dsh-avenlo-memory/types'
import type { CompanionRootSessionOption, MemoryCorrectionEvolutionIntent, MemoryLocaleHookFace, MemoryOwnerInjected, EntryActionResult } from './types.ts'
import type { ImportedMemoryCandidate } from './memory-export.ts'
import { MemoryEntry } from './MemoryEntry.tsx'
import { buildOwnerCorrectCommand } from './v4-actions.ts'
import { withOccurrenceKeys } from './ui-helpers.ts'
import type { NS, MemoryKey } from './locales.ts'
import css from './MemoryEntry.module.css'

/** Navigation and its main occupant share one official identity. */
export const COMPANION_PANEL_ID = 'avenlo-companion' as MainPanelId
/** Root hooks and human-only actions; no selected Session is required. */
export type CompanionPageProps =
  PropsRuntime<'main'>
  & PropsLocale<typeof NS>
  & MemoryOwnerInjected
  & Partial<InjectFace<MemoryLocaleHookFace>>
const labels: Record<MemoryOwnerCommand['kind'], MemoryKey> = {
  remember: 'save', correct: 'saveCorrection', changeScope: 'scope', forget: 'forget', review: 'ownerReview', undo: 'undo', cautious: 'cautious',
}

/**
 * Resolve the concrete owner `remember` scope without silently falling back to `global`
 * when a `workspace` or `session` write has no bound target.
 * @param scope - Requested scope kind (`undefined` defaults to `global` in the owner view).
 * @param targets - Active workspace and session bindings resolved from the shell.
 * @param t - Localized message lookup for fail-closed target errors.
 * @returns Discriminated concrete {@link MemoryScope} or localized rejection message.
 */
export function resolveOwnerRememberScope(
  scope: MemoryScope['kind'] | undefined,
  targets: {
    readonly actionWorkspaceId?: Extract<MemoryScope, { kind: 'workspace' }>['workspaceId'] | undefined
    readonly actionSessionId?: Extract<MemoryScope, { kind: 'session' }>['sessionId'] | undefined
  },
  t: PropsLocale<typeof NS>['t'],
): { readonly ok: true; readonly scope: MemoryScope } | { readonly ok: false; readonly message: string } {
  if (scope === 'workspace') {
    if (targets.actionWorkspaceId === undefined) {
      return { ok: false, message: t('workspaceNeedsTarget') }
    }
    return { ok: true, scope: { kind: 'workspace', workspaceId: targets.actionWorkspaceId } }
  }
  if (scope === 'session') {
    if (targets.actionSessionId === undefined) {
      return { ok: false, message: t('sessionNeedsTarget') }
    }
    return { ok: true, scope: { kind: 'session', sessionId: targets.actionSessionId } }
  }
  return { ok: true, scope: { kind: 'global' } }
}

/**
 * Manage the one user's library, persona and growth without inventing a Session.
 * @param props - Framework hooks and authenticated owner callbacks.
 * @returns The global page and exact Host-authored confirmation previews.
 */
export function CompanionPage({
  t,
  useResource,
  useLocale,
  useSessions,
  useWorkspaces,
  companionActions,
  todoActions,
  getLifeHeroSnapshot,
  getProactiveBudget,
  setProactiveBudget,
  consolidateNow,
  getCueStatus,
  getPetDigest,
  getDailyBriefing,
  requestReview,
  verifyLedger,
  inspectHealth,
  runDreamHygiene,
  promoteToGlobal,
  reverifyRecord,
  listDueStudyReviews,
  recordStudyReview,
  listPendingSuggestions,
  settlePendingSuggestions,
  dismissPendingSuggestions,
  rollbackCausalClosure,
  subscribeChanges,
  openStudyWorkbench,
  getPendingMemoryFilter,
  clearPendingMemoryFilter,
  listEscalations,
  acknowledgeEscalation,
  prepareMemory,
  commitMemory,
  cancelMemory,
  importOwnerMemory,
  setMemoryPreference,
  removeRecent,
  unshareRecent,
  listProspectiveTriggers,
  addProspectiveTrigger,
  resolveProspectiveTrigger,
  snoozeProspectiveTrigger,
  removeProspectiveTrigger,
  resolveConflictPair,
  loadGraphRecords,
}: CompanionPageProps): React.JSX.Element {
  const actionSessionId = useSessions((list) => {
    const isRoot = (row: (typeof list.byId)[keyof typeof list.byId]) => row.parentId === undefined && row.origin !== 'subagent'
    const active = Object.values(list.byId)
      .filter(row => (row.retainedBy.mainView ?? 0) > 0 && isRoot(row))
      .sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id))
    return active[0]?.id
  })
  const sessionsById = useSessions(list => list.byId)
  const sessionOptions = useMemo<readonly CompanionRootSessionOption[]>(() => (
    Object.values(sessionsById)
      .filter(row => row.parentId === undefined && row.origin !== 'subagent')
      .sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id))
      .map((row) => {
        const title = typeof row.displayTitle === 'string' ? row.displayTitle.trim() : ''
        const live = (row.retainedBy.mainView ?? 0) > 0
        return { id: row.id, label: title.length > 0 ? title : row.id, live }
      })
  ), [sessionsById])
  const actionWorkspaceId = useWorkspaces((list) => {
    if (actionSessionId === undefined) return undefined
    const targets = list.items.filter(workspace => workspace.sessionIds.includes(actionSessionId))
    return targets[0]?.workspaceId
  })
  const [preview, setPreview] = useState<MemoryOwnerPlan | null>(null)
  const rejectingDrafts = preview?.command.kind === 'review' && preview.command.approveIds.length === 0 && preview.command.rejectIds.length > 0
  const pending = useRef<{ answer: (accepted: boolean) => void } | null>(null)
  const pageHostRef = useRef<HTMLDivElement | null>(null)
  useEffect(() => () => { pending.current?.answer(false); pending.current = null }, [])
  useEffect(() => {
    const host = pageHostRef.current
    if (host === null) return undefined
    let scrolled = false
    const onScroll = (): void => {
      const next = host.scrollTop > 8
      if (next === scrolled) return
      scrolled = next
      if (next) host.setAttribute('data-scrolled', 'true')
      else host.removeAttribute('data-scrolled')
    }
    onScroll()
    host.addEventListener('scroll', onScroll, { passive: true })
    return () => { host.removeEventListener('scroll', onScroll) }
  }, [])
  const decide = useCallback((accepted: boolean) => {
    const item = pending.current
    if (item === null) return
    pending.current = null; setPreview(null); item.answer(accepted)
  }, [])
  const execute = useCallback(async (
    command: MemoryOwnerCommand,
    signal: AbortSignal,
    forceConfirm = false,
  ): Promise<EntryActionResult> => {
    const plan = await prepareMemory(command, signal)
    signal.throwIfAborted()
    let accepted = true
    if (plan.requiresConfirmation || forceConfirm) accepted = await new Promise<boolean>((resolve) => {
      const abort = () => { pending.current = null; setPreview(null); resolve(false) }
      const answer = (value: boolean) => { signal.removeEventListener('abort', abort); resolve(value) }
      pending.current = { answer }; setPreview(plan)
      signal.addEventListener('abort', abort, { once: true })
      if (signal.aborted) abort()
    })
    if (!accepted) {
      if (!signal.aborted) await cancelMemory(plan.id, signal)
      signal.throwIfAborted()
      return { cancelled: true }
    }
    signal.throwIfAborted()
    const result = await commitMemory(plan.id, signal)
    return result.write === undefined ? {} : { state: result.write.state }
  }, [cancelMemory, commitMemory, prepareMemory])
  const changeScope = useCallback((id: MemoryId, kind: MemoryScope['kind'], signal: AbortSignal, record?: MemoryRecord): Promise<EntryActionResult> => {
    if (kind === 'global') {
      return execute({ kind: 'changeScope', id, scope: { kind: 'global' } }, signal)
    }
    if (kind === 'session') {
      const targetSessionId = actionSessionId ?? (record?.source.kind !== 'owner-ui' && record?.source.kind !== 'subagent-proposal' ? record?.source.sessionId : undefined)
      if (targetSessionId === undefined) return Promise.reject(new Error(t('scopeNeedsTarget')))
      const crossSessionDowngrade = record !== undefined
        && record.scope.kind === 'global'
        && (record.source.kind === 'owner-ui' || record.source.kind === 'subagent-proposal' || record.source.sessionId !== targetSessionId)
      return execute({ kind: 'changeScope', id, scope: { kind: 'session', sessionId: targetSessionId } }, signal, crossSessionDowngrade)
    }
    if (actionWorkspaceId === undefined) return Promise.reject(new Error(t('workspaceNeedsTarget')))
    return execute({ kind: 'changeScope', id, scope: { kind: 'workspace', workspaceId: actionWorkspaceId } }, signal)
  }, [actionSessionId, actionWorkspaceId, execute, t])
  const handleSetGrowthEnabled = useCallback(async (enabled: boolean, signal: AbortSignal): Promise<EntryActionResult> => {
    await companionActions?.setGrowthEnabled(enabled, signal)
    return {}
  }, [companionActions])
  const handleRemoveRecent = useCallback(async (id: string, signal: AbortSignal): Promise<EntryActionResult> => {
    await removeRecent?.(id, signal)
    return {}
  }, [removeRecent])
  const handleUnshareRecent = useCallback(async (id: string, signal: AbortSignal): Promise<EntryActionResult> => {
    await unshareRecent?.(id, signal)
    return {}
  }, [unshareRecent])
  const handleReview = useCallback((ids: MemoryId[], signal: AbortSignal) => (
    execute({ kind: 'review', approveIds: ids, rejectIds: [] }, signal)
  ), [execute])
  const handleReject = useCallback((ids: MemoryId[], signal: AbortSignal) => (
    execute({ kind: 'review', approveIds: [], rejectIds: ids }, signal)
  ), [execute])
  const handleRemember = useCallback((
    text: string,
    category: Parameters<MemoryOwnerInjected['prepareMemory']>[0] extends never ? never : Extract<MemoryOwnerCommand, { kind: 'remember' }>['category'],
    scope: MemoryScope['kind'] | undefined,
    expiresAt: string | undefined,
    signal: AbortSignal,
  ): Promise<EntryActionResult> => {
    const resolved = resolveOwnerRememberScope(scope, { actionWorkspaceId, actionSessionId }, t)
    if (!resolved.ok) return Promise.reject(new Error(resolved.message))
    return execute({
      kind: 'remember',
      text,
      category,
      scope: resolved.scope,
      ...expiresAt === undefined ? {} : { expiresAt },
    }, signal)
  }, [actionSessionId, actionWorkspaceId, execute, t])
  const handleImportBackupItem = useMemo(() => {
    if (importOwnerMemory === undefined) return undefined
    return (item: ImportedMemoryCandidate, scopeKind: MemoryScope['kind'], signal: AbortSignal): Promise<EntryActionResult> => {
      const resolved = resolveOwnerRememberScope(scopeKind, { actionWorkspaceId, actionSessionId }, t)
      if (!resolved.ok) return Promise.reject(new Error(resolved.message))
      return importOwnerMemory({
        text: item.body,
        category: item.category,
        scope: resolved.scope,
        domain: item.domain,
        ...(item.kind === undefined ? {} : { kind: item.kind }),
        ...(item.topic === undefined ? {} : { topic: item.topic }),
        ...(item.tags === undefined ? {} : { tags: item.tags }),
        pinned: item.pinned,
        ...(item.expiresAt === undefined ? {} : { expiresAt: item.expiresAt }),
      }, signal)
    }
  }, [actionSessionId, actionWorkspaceId, importOwnerMemory, t])
  const handleCorrect = useCallback((id: MemoryId, text: string, expiresAt: string | undefined, signal: AbortSignal) => (
    execute(buildOwnerCorrectCommand(id, text, expiresAt), signal)
  ), [execute])
  const handleCorrectWithIntent = useCallback((
    id: MemoryId,
    text: string,
    expiresAt: string | undefined,
    evolutionIntent: MemoryCorrectionEvolutionIntent,
    signal: AbortSignal,
  ) => (
    execute(buildOwnerCorrectCommand(id, text, expiresAt, evolutionIntent), signal)
  ), [execute])
  const handleForget = useCallback((ids: MemoryId[], signal: AbortSignal) => (
    execute({ kind: 'forget', ids }, signal)
  ), [execute])
  const handleUndo = useCallback((id: string, signal: AbortSignal) => (
    execute({ kind: 'undo', id }, signal)
  ), [execute])
  const handleSetCautious = useCallback((enabled: boolean, signal: AbortSignal) => (
    execute({ kind: 'cautious', enabled }, signal)
  ), [execute])
  const handleDeclinePreview = useCallback(() => { decide(false) }, [decide])
  const handleConfirmPreview = useCallback(() => { decide(true) }, [decide])
  const heroActions = useMemo(() => ({
    ...(getLifeHeroSnapshot === undefined ? {} : { getLifeHeroSnapshot }),
    ...(getProactiveBudget === undefined ? {} : { getProactiveBudget }),
    ...(setProactiveBudget === undefined ? {} : { setProactiveBudget }),
    ...(consolidateNow === undefined ? {} : { consolidateNow }),
    ...(getCueStatus === undefined ? {} : { getCueStatus }),
    ...(getPetDigest === undefined ? {} : { getPetDigest }),
    ...(getDailyBriefing === undefined ? {} : { getDailyBriefing }),
  }), [getLifeHeroSnapshot, getProactiveBudget, setProactiveBudget, consolidateNow, getCueStatus, getPetDigest, getDailyBriefing])
  return <div ref={pageHostRef} className={css.pageHost}><main className={css.pageBody}>
    <MemoryEntry t={t} useResource={useResource} view="owner" presentation="page"
      {...(useLocale === undefined ? {} : { useLocale })}
      {...Object.keys(heroActions).length === 0 ? {} : { heroActions }}
      {...companionActions === undefined ? {} : {
        companionActions,
        setGrowthEnabled: handleSetGrowthEnabled,
      }}
      {...subscribeChanges === undefined ? {} : { subscribeChanges }}
      {...openStudyWorkbench === undefined ? {} : { openStudyWorkbench }}
      {...getPendingMemoryFilter === undefined ? {} : { getPendingMemoryFilter }}
      {...clearPendingMemoryFilter === undefined ? {} : { clearPendingMemoryFilter }}
      {...listEscalations === undefined ? {} : { listEscalations }}
      {...acknowledgeEscalation === undefined ? {} : { acknowledgeEscalation }}
      {...todoActions === undefined ? {} : { todoActions }}
      {...actionSessionId === undefined ? {} : { actionSessionId }}
      {...sessionOptions.length > 0 ? { sessionOptions } : {}}
      {...actionWorkspaceId === undefined ? {} : { actionWorkspaceId }}
      {...requestReview === undefined ? {} : { requestReview }}
      {...verifyLedger === undefined ? {} : { verifyLedger }}
      {...inspectHealth === undefined ? {} : { inspectHealth }}
      {...runDreamHygiene === undefined ? {} : { runDreamHygiene }}
      {...promoteToGlobal === undefined ? {} : { promoteToGlobal }}
      {...reverifyRecord === undefined ? {} : { reverifyRecord }}
      {...listDueStudyReviews === undefined ? {} : { listDueStudyReviews }}
      {...recordStudyReview === undefined ? {} : { recordStudyReview }}
      {...listPendingSuggestions === undefined ? {} : { listPendingSuggestions }}
      {...settlePendingSuggestions === undefined ? {} : { settlePendingSuggestions }}
      {...dismissPendingSuggestions === undefined ? {} : { dismissPendingSuggestions }}
      {...rollbackCausalClosure === undefined ? {} : { rollbackCausalClosure }}
      {...setMemoryPreference === undefined ? {} : { setPreference: setMemoryPreference }}
      {...removeRecent === undefined ? {} : { removeRecent: handleRemoveRecent }}
      {...unshareRecent === undefined ? {} : { unshareRecent: handleUnshareRecent }}
      {...listProspectiveTriggers === undefined ? {} : { listProspectiveTriggers }}
      {...addProspectiveTrigger === undefined ? {} : { addProspectiveTrigger }}
      {...resolveProspectiveTrigger === undefined ? {} : { resolveProspectiveTrigger }}
      {...snoozeProspectiveTrigger === undefined ? {} : { snoozeProspectiveTrigger }}
      {...removeProspectiveTrigger === undefined ? {} : { removeProspectiveTrigger }}
      {...resolveConflictPair === undefined ? {} : { resolveConflictPair }}
      {...loadGraphRecords === undefined ? {} : { loadGraphRecords }}
      review={handleReview}
      reject={handleReject}
      remember={handleRemember}
      {...(handleImportBackupItem === undefined ? {} : { importBackupItem: handleImportBackupItem })}
      correct={handleCorrect}
      correctWithIntent={handleCorrectWithIntent}
      forget={handleForget} changeScope={changeScope}
      undo={handleUndo}
      setCautious={handleSetCautious} />
    <Modal open={preview !== null} title={t('ownerConfirmTitle')} closeLabel={t('close')} onClose={handleDeclinePreview}
      className={css.confirmModal ?? ''}
      description={preview === null ? '' : t(labels[preview.command.kind])}
      footer={<><Button data-modal-autofocus onClick={handleDeclinePreview}>{t('cancelSettings')}</Button>
        <Button variant="primary" onClick={handleConfirmPreview}>{t('confirmMemoryChange')}</Button></>}>
      {preview !== null && <div className={css.settingsPreview} key={preview.id}>
        {preview.before.length > 0 && <section><h3>{t('beforeChange')}</h3><ul className={css.list}>{preview.before.map(record => <li key={record.id}>
          <small>{t(record.category)} · {t(record.scope.kind === 'global' ? 'global' : record.scope.kind === 'workspace' ? 'workspaceMemories' : 'sessionMemories')}</small>
          <p>{record.text}</p><small>{record.source.detail}</small>
        </li>)}</ul></section>}
        {preview.after.length > 0 && <section>
          <h3>{t(rejectingDrafts ? 'rejectSelected' : 'afterChange')}</h3>
          <ul className={css.list}>{withOccurrenceKeys(
            preview.after,
            record => JSON.stringify([record.category, record.scope?.kind ?? 'global', record.text, record.source.detail]),
          ).map(({ item: record, key }) => (
            <li key={key}>
              <small>
                {t(record.category)} ·{' '}
                {t(record.scope?.kind === 'workspace'
                  ? 'workspaceMemories'
                  : record.scope?.kind === 'session'
                    ? 'sessionMemories'
                    : 'global')}
              </small>
              <p>{record.text}</p><small>{record.source.detail}</small>
            </li>
          ))}</ul></section>}
      </div>}
    </Modal>
  </main></div>
}

/**
 * Supply the official sidebar glyph; the shell owns the button and label.
 * @param props - Requested icon size.
 * @returns The standard user icon.
 */
export function CompanionIcon({ size }: PropsRuntime<'sidebar.panellist'>): React.JSX.Element { return <IconUserOutlineRegular size={size} /> }
