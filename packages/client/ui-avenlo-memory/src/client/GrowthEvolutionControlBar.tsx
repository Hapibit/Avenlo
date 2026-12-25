/** First-screen cross-device growth evolution control bar and shared trait metadata badges. */
import type React from 'react'
import { useEffect, useId, useRef, useState } from 'react'
import { Button, Input, isImeComposing, Switch } from '@deepseek-ai/dsh-client-ui-primitives'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import type { GrowthId, GrowthNodeLayer, GrowthTrait } from '@deepseek-ai/dsh-avenlo-companion/types'
import type { CompanionEditDrafts } from './types.ts'
import { GrowthEvidenceStatusTag } from './CompanionPersonaTreePanel.tsx'
import { detectLocaleFromCopy, tp, type PersonaUiKey, type PersonaUiLocale } from './companion-persona-locales.ts'
import {
  GROWTH_AUTO_EVOLVE_MAX_TURNS,
  GROWTH_AUTO_EVOLVE_MIN_TURNS,
  classifyGrowthOrigin,
  countGrowthEvidence,
  formatGrowthTimestamp,
  parseGrowthEveryTurnsInput,
  readGrowthAutoEvolution,
  summarizeGrowthEvolutionRoots,
  type GrowthEvolutionStatusState,
  type GrowthOriginKind,
  type PersonaRecordWithGrowthMeta,
} from './growth-evolution-helpers.ts'
import type { MemoryKey, NS } from './locales.ts'
import { formatFriendlyMemoryError } from './ui-helpers.ts'
import css from './MemoryEntry.module.css'
import settings from './CompanionSettings.module.css'
import evo from './GrowthEvolution.module.css'

const LAYER_KEYS: Readonly<Record<GrowthNodeLayer, PersonaUiKey>> = {
  trait: 'personaTreeLayerTrait',
  pattern: 'personaTreeLayerPattern',
  evidence: 'personaTreeLayerEvidence',
}

const ORIGIN_KEYS: Readonly<Record<GrowthOriginKind, MemoryKey>> = {
  evolved: 'growthOriginEvolved',
  manual: 'growthOriginManual',
  legacy_preset: 'growthOriginLegacyPreset',
}

/** Shared dot-separated metadata row (origin, layer/stream, evidence status, pinned/disabled) for a growth item. */
export function GrowthTraitMetaRow({
  trait,
  t,
  locale,
}: {
  readonly trait: GrowthTrait
  readonly t: PropsLocale<typeof NS>['t']
  readonly locale: PersonaUiLocale
}): React.JSX.Element {
  const origin = classifyGrowthOrigin(trait)
  const originClass = origin === 'evolved'
    ? evo.originEvolved
    : origin === 'manual'
      ? evo.originManual
      : evo.originLegacy
  const evidenceCount = countGrowthEvidence(trait)
  const layerKey: PersonaUiKey | undefined = trait.stream === 'subjective_insight'
    ? 'personaTreeStreamInsight'
    : trait.layer !== undefined
      ? LAYER_KEYS[trait.layer]
      : undefined

  return (
    <div className={evo.metaLine} data-growth-origin={origin}>
      <span className={originClass}>{t(ORIGIN_KEYS[origin])}</span>
      {layerKey !== undefined && <span>{tp(locale, layerKey)}</span>}
      {trait.evidenceStatus === 'needs_review' || trait.evidenceStatus === 'demoted'
        ? <GrowthEvidenceStatusTag status={trait.evidenceStatus} locale={locale} />
        : trait.evidenceStatus === 'grounded'
          ? <span className={evo.groundedBadge}>{t('growthEvidenceGroundedBadge')}</span>
          : null}
      {evidenceCount > 0 && <span>{t('growthEvidenceCountBadge', { count: evidenceCount })}</span>}
      {trait.pinned && <span className={evo.pinnedBadge}>{t('pinTrait')}</span>}
      {!trait.enabled && <span>{t('off')}</span>}
    </div>
  )
}

/** Shared live feedback line for completed or failed manual/global growth evolution runs. */
export function GrowthEvolutionOutcomeLine({
  status,
  t,
}: {
  readonly status: Exclude<GrowthEvolutionStatusState, null>
  readonly t: PropsLocale<typeof NS>['t']
}): React.JSX.Element {
  if (status.kind === 'failed') {
    const base = t('growthEvolveFailed')
    const rawDetail = status.detail.trim()
    const detail = rawDetail === '' ? '' : formatFriendlyMemoryError(new Error(rawDetail), base)
    const text = detail === '' || detail === base ? base : `${base} ${detail}`
    return (
      <p className={evo.feedbackLine} data-kind="failed" role="alert">
        {text}
      </p>
    )
  }
  const { failures, skipped } = summarizeGrowthEvolutionRoots(status)
  const parts: string[] = []
  if (status.added > 0) {
    parts.push(t('growthEvolved', { count: status.added }))
  } else if (status.notRetained === undefined && failures === 0) {
    parts.push(t('growthEvolveNoChange'))
  }
  if (status.notRetained !== undefined) {
    parts.push(t('growthNotRetained', { count: status.notRetained }))
  }
  if (failures > 0) {
    parts.push(t('growthRootsFailed', { count: failures }))
  }
  if (skipped > 0) {
    parts.push(t('growthRootsSkipped', { count: skipped }))
  }
  return (
    <p className={evo.feedbackLine} data-kind="done" role="status">
      {parts.join(' ')}
    </p>
  )
}

/** Props for {@link GrowthEvolutionControlBar}. */
export interface GrowthEvolutionControlBarProps {
  readonly persona: PersonaRecordWithGrowthMeta
  readonly t: PropsLocale<typeof NS>['t']
  readonly available: boolean
  readonly evolving: boolean
  readonly canEvolveGlobal: boolean
  readonly canEvolveCurrent: boolean
  readonly canClear: boolean
  readonly canConfigureAuto: boolean
  readonly growthStatus: GrowthEvolutionStatusState
  readonly onSaveAutoEvolution: (enabled: boolean, everyTurns: number) => Promise<boolean>
  readonly onEvolveGlobal: () => void
  readonly onEvolveCurrent: () => void
  readonly onRequestClear: () => void
}

/**
 * First-screen growth evolution control bar in `CompanionSettings`: auto-evolution switch,
 * validated turn cadence (`10-500`), turn progress & last run summary, and one-click cross-device evolution.
 */
export function GrowthEvolutionControlBar({
  persona,
  t,
  available,
  evolving,
  canEvolveGlobal,
  canEvolveCurrent,
  canClear,
  canConfigureAuto,
  growthStatus,
  onSaveAutoEvolution,
  onEvolveGlobal,
  onEvolveCurrent,
  onRequestClear,
}: GrowthEvolutionControlBarProps): React.JSX.Element {
  const autoState = readGrowthAutoEvolution(persona)
  const [optimisticEnabled, setOptimisticEnabled] = useState<boolean>(autoState.enabled)
  const [optimisticEvery, setOptimisticEvery] = useState<number>(autoState.everyTurns)
  const [turnsInput, setTurnsInput] = useState<string>(String(autoState.everyTurns))
  const [validationError, setValidationError] = useState<MemoryKey | null>(null)
  const [autoBusy, setAutoBusy] = useState(false)
  const [autoNotice, setAutoNotice] = useState<{ readonly kind: 'done' | 'failed'; readonly text: string } | null>(null)
  const submittingAutoRef = useRef(false)
  const mountedRef = useRef(true)
  const cadenceInputId = useId()
  const locale = detectLocaleFromCopy(t('close'))

  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false }
  }, [])

  useEffect(() => {
    setOptimisticEnabled(autoState.enabled)
  }, [autoState.enabled])

  useEffect(() => {
    setOptimisticEvery(autoState.everyTurns)
    setTurnsInput(String(autoState.everyTurns))
    setValidationError(null)
  }, [autoState.everyTurns])

  useEffect(() => {
    if (growthStatus !== null) setAutoNotice(null)
  }, [growthStatus])

  const commitAutoSettings = async (nextEnabled: boolean, nextEvery: number): Promise<void> => {
    if (!canConfigureAuto || submittingAutoRef.current || !available || !persona.growthEnabled) return
    submittingAutoRef.current = true
    setAutoBusy(true)
    setAutoNotice(null)
    try {
      const ok = await onSaveAutoEvolution(nextEnabled, nextEvery)
      if (!mountedRef.current) return
      if (ok) {
        setOptimisticEnabled(nextEnabled)
        setOptimisticEvery(nextEvery)
        setTurnsInput(String(nextEvery))
        setValidationError(null)
        setAutoNotice({ kind: 'done', text: t('growthAutoSaved') })
      } else {
        setAutoNotice({ kind: 'failed', text: t('growthAutoSaveFailed') })
      }
    } catch (cause) {
      if (!mountedRef.current) return
      const detail = formatFriendlyMemoryError(cause, t('growthAutoSaveFailed'))
      setAutoNotice({ kind: 'failed', text: detail })
    } finally {
      submittingAutoRef.current = false
      if (mountedRef.current) setAutoBusy(false)
    }
  }

  const submitCadenceFromInput = (): void => {
    const parsed = parseGrowthEveryTurnsInput(turnsInput)
    if (!parsed.ok) {
      setValidationError('growthAutoEveryInvalid')
      return
    }
    setValidationError(null)
    if (parsed.value === optimisticEvery) return
    void commitAutoSettings(optimisticEnabled, parsed.value)
  }

  const parsedDraft = parseGrowthEveryTurnsInput(turnsInput)
  const cadenceDirty = parsedDraft.ok ? parsedDraft.value !== optimisticEvery : turnsInput.trim() !== String(optimisticEvery)
  const lastRunAt = formatGrowthTimestamp(autoState.lastEvolvedAt)
  const statusKind: 'active' | 'paused' | 'disabled' = !persona.growthEnabled
    ? 'disabled'
    : optimisticEnabled
      ? 'active'
      : 'paused'
  const controlsDisabled = !available || !persona.growthEnabled || !canConfigureAuto || autoBusy

  return (
    <section
      className={evo.controlBar}
      aria-label={t('growthAutoSectionAria')}
      data-growth-evolution-controls="true"
    >
      <div className={evo.autoConfigRow}>
        <div className={evo.autoConfigMeta}>
          <span className={evo.autoConfigTitle}>{t('growthAutoToggleLabel')}</span>
          <small className={evo.autoConfigHint}>{t('growthAutoToggleHint')}</small>
        </div>
        <Switch
          checked={optimisticEnabled}
          label={t('growthAutoToggleLabel')}
          disabled={controlsDisabled}
          onChange={(nextEnabled) => {
            const targetEvery = parsedDraft.ok ? parsedDraft.value : optimisticEvery
            void commitAutoSettings(nextEnabled, targetEvery)
          }}
        />
      </div>

      <div className={evo.cadenceRow}>
        <label className={evo.cadenceField} htmlFor={cadenceInputId}>
          <span>{t('growthAutoEveryPrefix')}</span>
          <input
            id={cadenceInputId}
            className={evo.cadenceInput}
            type="number"
            inputMode="numeric"
            min={GROWTH_AUTO_EVOLVE_MIN_TURNS}
            max={GROWTH_AUTO_EVOLVE_MAX_TURNS}
            step={1}
            aria-label={t('growthAutoEveryInputAria')}
            aria-invalid={validationError !== null ? 'true' : undefined}
            value={turnsInput}
            disabled={controlsDisabled}
            onChange={(event) => {
              const next = event.currentTarget.value
              setTurnsInput(next)
              if (validationError !== null && parseGrowthEveryTurnsInput(next).ok) {
                setValidationError(null)
              }
            }}
            onBlur={(event) => {
              const related = event.relatedTarget
              if (related instanceof HTMLElement && related.dataset.growthAutoSave === 'true') return
              if (turnsInput.trim() !== String(optimisticEvery)) submitCadenceFromInput()
            }}
            onKeyDown={(event) => {
              if (event.key === 'Enter') {
                event.preventDefault()
                submitCadenceFromInput()
              }
            }}
          />
          <span>{t('growthAutoEverySuffix')}</span>
          {cadenceDirty && canConfigureAuto && (
            <Button
              size="sm"
              variant="outline"
              data-growth-auto-save="true"
              disabled={controlsDisabled}
              onClick={submitCadenceFromInput}
            >
              {t('growthAutoSaveBtn')}
            </Button>
          )}
        </label>

        <div className={evo.cadenceTelemetry}>
          <span className={evo.statusReadout} data-state={statusKind}>
            <span>{t('growthAutoProgressReadout', { turns: autoState.turnsSince, every: optimisticEvery })}</span>
          </span>
          <span className={evo.lastRunMeta}>
            {lastRunAt !== null ? t('growthHubLastRun', { at: lastRunAt }) : t('growthHubLastRunNever')}
          </span>
        </div>
      </div>

      {persona.growthEnabled && optimisticEnabled && (
        <progress className={evo.turnProgress} value={autoState.turnsSince} max={optimisticEvery} aria-label={t('growthAutoSectionAria')} />
      )}
      {!canConfigureAuto && (
        <p className={evo.feedbackLine}>{t('growthAutoUnavailableHint')}</p>
      )}
      {autoState.lastSummary !== undefined && (
        <p className={evo.lastSummaryLine}>{autoState.lastSummary}</p>
      )}
      {validationError !== null && (
        <p className={evo.feedbackLine} data-kind="failed" role="alert">
          {t(validationError)}
        </p>
      )}
      {autoNotice !== null && (
        <p
          className={evo.feedbackLine}
          data-kind={autoNotice.kind}
          role={autoNotice.kind === 'failed' ? 'alert' : 'status'}
        >
          {autoNotice.text}
        </p>
      )}

      <div className={evo.controlActionRow}>
        <div className={evo.controlActionGroup}>
          <Button
            size="sm"
            variant="primary"
            className={evo.hubPrimaryBtn}
            disabled={!available || !persona.growthEnabled || !canEvolveGlobal}
            onClick={onEvolveGlobal}
          >
            {evolving ? t('growthHubEvolvingBtn') : t('growthEvolveGlobalBtn')}
          </Button>
          <Button
            size="sm"
            variant="outline"
            disabled={!available || !persona.growthEnabled || !canEvolveCurrent}
            title={canEvolveCurrent ? t('growthEvolveCurrentSessionHint') : tp(locale, 'growthChooseConversation')}
            onClick={onEvolveCurrent}
          >
            {t('growthEvolve')}
          </Button>
        </div>

        <div className={evo.controlActionGroup}>
          <span className={evo.controlDivider} aria-hidden="true" />
          <Button
            size="sm"
            variant="ghost"
            className={evo.dangerGhostBtn}
            disabled={!available || !canClear}
            onClick={onRequestClear}
          >
            {t('growthClear')}
          </Button>
        </div>
      </div>

      {growthStatus !== null
        ? <GrowthEvolutionOutcomeLine status={growthStatus} t={t} />
        : <p className={evo.feedbackLine}>{t('growthEvolveGlobalHint')}</p>}
    </section>
  )
}

/** Props for {@link GrowthTraitList}. */
export interface GrowthTraitListProps {
  readonly growth: readonly GrowthTrait[]
  readonly growthEnabled: boolean
  readonly t: PropsLocale<typeof NS>['t']
  readonly locale: PersonaUiLocale
  readonly available: boolean
  readonly busy: boolean
  readonly canEdit: boolean
  readonly trait: string
  readonly traitEdit: CompanionEditDrafts['traitEdit']
  readonly onChangeTrait: (value: string) => void
  readonly onAddTrait: () => void
  readonly onChangeTraitEdit: (value: CompanionEditDrafts['traitEdit']) => void
  readonly onSaveTraitText: (id: GrowthId, text: string) => void
  readonly onTogglePin: (id: GrowthId, nextPinned: boolean) => void
  readonly onToggleEnabled: (id: GrowthId, nextEnabled: boolean) => void
  readonly onRequestRemove: (target: { readonly id: GrowthId; readonly text: string }) => void
}

/** Unified editable list of evolved & manually authored growth impressions (single source of truth). */
export function GrowthTraitList({
  growth,
  growthEnabled,
  t,
  locale,
  available,
  busy,
  canEdit,
  trait,
  traitEdit,
  onChangeTrait,
  onAddTrait,
  onChangeTraitEdit,
  onSaveTraitText,
  onTogglePin,
  onToggleEnabled,
  onRequestRemove,
}: GrowthTraitListProps): React.JSX.Element {
  return (
    <>
      <div className={evo.listHeadingRow}>
        <h3 className={evo.listHeading}>{t('growthListHeading')}</h3>
      </div>
      <div className={settings.traitComposer}>
        <Input
          className={css.homeInput ?? ''}
          aria-label={t('addTrait')}
          placeholder={t('addTrait')}
          value={trait}
          disabled={!available || !growthEnabled}
          onChange={(event) => { onChangeTrait(event.currentTarget.value) }}
          onKeyDown={(event) => {
            const composing = isImeComposing(event)
            if (event.key === 'Enter' && !composing && available && growthEnabled && trait.trim()) onAddTrait()
          }}
        />
        <Button
          variant={trait.trim().length > 0 ? 'primary' : 'outline'}
          disabled={!available || !growthEnabled || !trait.trim()}
          onClick={onAddTrait}
        >
          {t('addTraitAction')}
        </Button>
      </div>
      {growth.length === 0 ? (
        <p className={settings.empty}>
          {t(growthEnabled ? 'growthEmptyFriendly' : 'growthDisabledEmptyHint')}
        </p>
      ) : (
        <ul className={settings.traitList}>
          {growth.map(item => (
            <li key={item.id} data-enabled={item.enabled} data-pinned={item.pinned ? 'true' : undefined}>
              {traitEdit?.id === item.id ? (
                <div className={settings.traitEditor}>
                  <Input
                    className={css.homeInput ?? ''}
                    aria-label={t('traitText')}
                    value={traitEdit.text}
                    disabled={!available}
                    onChange={(event) => { onChangeTraitEdit({ id: item.id, text: event.currentTarget.value }) }}
                  />
                  <div className={settings.traitActions}>
                    <Button
                      size="sm"
                      variant="primary"
                      disabled={!available || !growthEnabled || !traitEdit.text.trim() || !canEdit}
                      onClick={() => { onSaveTraitText(item.id, traitEdit.text.trim()) }}
                    >
                      {t('saveTrait')}
                    </Button>
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={busy}
                      onClick={() => { onChangeTraitEdit(null) }}
                    >
                      {t('cancelSettings')}
                    </Button>
                  </div>
                </div>
              ) : (
                <div className={settings.traitContent}>
                  <p>{item.text}</p>
                  <GrowthTraitMetaRow trait={item} t={t} locale={locale} />
                </div>
              )}
              <div className={settings.traitActions}>
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={!available || !growthEnabled}
                  onClick={() => { onChangeTraitEdit({ id: item.id, text: item.text }) }}
                >
                  {t('editTrait')}
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={!available || !growthEnabled || !canEdit}
                  onClick={() => { onTogglePin(item.id, !item.pinned) }}
                >
                  {t(item.pinned ? 'unpinTrait' : 'pinTrait')}
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={!available || !growthEnabled || !canEdit}
                  onClick={() => { onToggleEnabled(item.id, !item.enabled) }}
                >
                  {t(item.enabled ? 'disableTrait' : 'enableTrait')}
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  className={settings.dangerAction}
                  disabled={!available || !growthEnabled}
                  onClick={() => { onRequestRemove({ id: item.id, text: item.text }) }}
                >
                  {t('removeTrait')}
                </Button>
              </div>
            </li>
          ))}
        </ul>
      )}
    </>
  )
}
