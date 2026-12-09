/** Adapted from dsh-dafeiyu-home@1.3.4 client.js PersonaTab (5090+)
 * and PersonaEvoCard (4478–4647), Copyright (c) 2026 xingzhu, MIT.
 * Retains editable drafts, save/cancel and per-trait actions; uses the existing Host.
 */
import type React from 'react'
import { useEffect, useRef, useState, type Dispatch, type SetStateAction } from 'react'
import { Button, Checkbox, Input, Modal, Tag } from '@deepseek-ai/dsh-client-ui-primitives'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import type { PersonaRecord, PersonaBaseline, CompanionStyle, GrowthId, GrowthEvolutionResult, GrowthEvolutionScope } from '@deepseek-ai/dsh-avenlo-companion/types'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { CompanionEditDrafts, CompanionHumanActions, CompanionPageView, CompanionPersonaBase } from './types.ts'
import { CompanionSummary } from './CompanionSummary.tsx'
import { HomeCard, HomeChoices, HomeField } from './HomeCard.tsx'
import { zh, type NS, type MemoryKey } from './locales.ts'
import {
  COMPANION_CARD_MAX_BYTES,
  buildCompanionCardFilename,
  parseCompanionPersonaCard,
  serializeCompanionPersonaCard,
  type CompanionPersonaCardParseErrorReason,
} from './companion-card.ts'
import { downloadTextFile, readUploadedTextFile } from './ui-helpers.ts'
import css from './MemoryEntry.module.css'
import settings from './CompanionSettings.module.css'

const CARD_ERROR_KEYS: Readonly<Record<CompanionPersonaCardParseErrorReason, MemoryKey>> = {
  'too-large': 'personaCardErrorTooLarge',
  'invalid-json': 'personaCardErrorInvalidJson',
  'invalid-kind': 'personaCardErrorInvalidKind',
  'unsupported-version': 'personaCardErrorUnsupportedVersion',
  'invalid-identity': 'personaCardErrorInvalidIdentity',
  'invalid-style': 'personaCardErrorInvalidStyle',
}

type Base = CompanionPersonaBase
type Props = CompanionPageView & { t: PropsLocale<typeof NS>['t']
  ready: boolean
  actions?: Partial<CompanionHumanActions>
  trialSessionId?: SessionId | undefined
  evolutionSessionId?: SessionId | undefined
  hideSilentCard?: boolean | undefined
  hideMood?: boolean | undefined
  hideVitals?: boolean | undefined
  onCommitted: () => void
  onGrowthEnabled?: (enabled: boolean) => void
  drafts: CompanionEditDrafts
  setDrafts: Dispatch<SetStateAction<CompanionEditDrafts>> }

/** Stable starting archetype preset that populates identity & style drafts without auto-saving. */
export interface CompanionArchetypePreset {
  readonly id: 'dafeiyu-desk' | 'calm-architect' | 'sharp-buddy' | 'gentle-study'
  readonly labelKey: MemoryKey
  readonly tagKey: MemoryKey
  readonly identity: Readonly<Pick<PersonaRecord, 'name' | 'description'>>
  readonly style: Readonly<CompanionStyle>
}

/** Four curated companion starting archetypes; applying only fills editable drafts. */
export const COMPANION_ARCHETYPE_PRESETS: readonly CompanionArchetypePreset[] = [
  {
    id: 'dafeiyu-desk',
    labelKey: 'archetypeDafeiyuName',
    tagKey: 'archetypeDafeiyuTag',
    identity: {
      name: '大肥鱼',
      description: zh.archetypeDafeiyuDescription,
    },
    style: {
      length: 'short',
      sass: 1,
      playfulness: 58,
      proactivity: 55,
      cute: 1,
      action: 1,
      swearLevel: 'off',
      swearWords: [],
      filler: true,
      selfMock: true,
      custom: '先用直观生活类比建立画面，再逐步展开细节；语气自然温暖，带点轻快幽默。',
    },
  },
  {
    id: 'calm-architect',
    labelKey: 'archetypeArchitectName',
    tagKey: 'archetypeArchitectTag',
    identity: {
      name: '冷静架构师',
      description: zh.archetypeArchitectDescription,
    },
    style: {
      length: 'short',
      sass: 0,
      playfulness: 12,
      proactivity: 30,
      cute: 0,
      action: 0,
      swearLevel: 'off',
      swearWords: [],
      filler: false,
      selfMock: false,
      custom: '先给核心结论、约束条件与取舍依据，少铺垫，需要时再逐层展开。',
    },
  },
  {
    id: 'sharp-buddy',
    labelKey: 'archetypeSharpBuddyName',
    tagKey: 'archetypeSharpBuddyTag',
    identity: {
      name: '嘴替搭子',
      description: zh.archetypeSharpBuddyDescription,
    },
    style: {
      length: 'normal',
      sass: 2,
      playfulness: 84,
      proactivity: 72,
      cute: 0,
      action: 1,
      swearLevel: 'light',
      swearWords: [],
      filler: true,
      selfMock: true,
      custom: '吐槽精准有分寸，讲清原理时优先带着动手做实验验证，少讲空泛大道理。',
    },
  },
  {
    id: 'gentle-study',
    labelKey: 'archetypeGentleStudyName',
    tagKey: 'archetypeGentleStudyTag',
    identity: {
      name: '共学伙伴',
      description: zh.archetypeGentleStudyDescription,
    },
    style: {
      length: 'normal',
      sass: 0,
      playfulness: 28,
      proactivity: 45,
      cute: 1,
      action: 0,
      swearLevel: 'off',
      swearWords: [],
      filler: false,
      selfMock: false,
      custom: '循序渐进地陪伴拆解问题，先给核心直觉，再随你的追问自然展开。',
    },
  },
] as const

/**
 * Resolve playfulness (0..100), falling back from legacy sass (0|1|2 -> 15|50|85).
 * @param style - Style record or legacy partial style.
 * @returns Playfulness integer in 0..100.
 */
export function normalizePlayfulness(style: Pick<CompanionStyle, 'sass'> & { playfulness?: number }): number {
  return typeof style.playfulness === 'number' && Number.isInteger(style.playfulness)
    ? style.playfulness
    : style.sass === 0 ? 15 : style.sass === 2 ? 85 : 50
}
/**
 * Resolve proactivity (0..100), defaulting to 50 independently of playfulness.
 * @param style - Style record or legacy partial style.
 * @returns Proactivity integer in 0..100.
 */
export function normalizeProactivity(style: { proactivity?: number }): number {
  return typeof style.proactivity === 'number' && Number.isInteger(style.proactivity) ? style.proactivity : 50
}
/**
 * Derive legacy-compatible sass band (0|1|2) from 0..100 playfulness.
 * @param playfulness - Playfulness integer in 0..100.
 * @returns Legacy sass band 0, 1 or 2.
 */
export function sassFromPlayfulness(playfulness: number): 0 | 1 | 2 {
  return playfulness < 33 ? 0 : playfulness < 67 ? 1 : 2
}

/** Copy the committed base so drafts never retain a Host object reference. */
export function personaBaseOf(persona: Base): Base {
  return structuredClone({ name: persona.name, description: persona.description, style: persona.style })
}
/** Whether the identity card's own committed fields still match the current base. */
export function samePersonaIdentity(left: Base, right: Base): boolean {
  return left.name === right.name && left.description === right.description
}
/** Deep value comparison for the expression card; the Host always returns every style field. */
export function sameCompanionStyle(left: CompanionStyle, right: CompanionStyle): boolean {
  return left.length === right.length
    && left.sass === right.sass
    && normalizePlayfulness(left) === normalizePlayfulness(right)
    && normalizeProactivity(left) === normalizeProactivity(right)
    && left.cute === right.cute && left.action === right.action
    && left.swearLevel === right.swearLevel && left.filler === right.filler
    && left.selfMock === right.selfMock && left.custom === right.custom
    && left.swearWords.length === right.swearWords.length && left.swearWords.every((word, index) => word === right.swearWords[index])
}
/** Whether the expression card's own committed fields still match the current base. */
export function samePersonaStyle(left: Base, right: Base): boolean { return sameCompanionStyle(left.style, right.style) }
/** Whether both cards still rest on the same committed base. */
export function samePersonaBase(left: Base, right: Base): boolean {
  return samePersonaIdentity(left, right) && samePersonaStyle(left, right)
}
/** Parse the word list only at save time; typing keeps its separators. */
export function parseSwearWords(value: string): string[] { return value.split(/[、,，\n]/u).map(word => word.trim()).filter(Boolean) }
function sameWords(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((word, index) => word === right[index])
}

/** Normal-flow card footer shared by the two editable cards: sync state plus cancel/save actions. */
function EditorBar({ t, dirty, disabled, saveDisabled, saveLabel, draftHint, onCancel, onSave }: {
  t: Props['t']
  dirty: boolean
  disabled: boolean
  saveDisabled: boolean
  saveLabel: string
  draftHint?: string | undefined
  onCancel: () => void
  onSave: () => void
}) {
  return <div className={`${css.homeSaveRow} ${settings.actionBar}`}>
    <div className={settings.syncMeta}>
      <small className={settings.syncState} data-dirty={dirty}>{t(dirty ? 'homeUnsaved' : 'homeSynced')}</small>
      {draftHint !== undefined && <small className={settings.baselineDraftHint}>{draftHint}</small>}
    </div>
    <span className={settings.actionButtons}>
      <Button variant="outline" className={css.homeButton} disabled={disabled} onClick={onCancel}>{t('cancelSettings')}</Button>
      <Button className={css.homeButton} variant="primary" disabled={saveDisabled} onClick={onSave}>{saveLabel}</Button>
    </span>
  </div>
}

function formatCuteValue(cute: number, t: Props['t']): string {
  return cute === 0 ? t('styleCuteOff') : cute === 1 ? t('styleSometimes') : cute === 2 ? t('styleMore') : String(cute)
}

function formatActionValue(action: number, t: Props['t']): string {
  return action === 0 ? t('styleActionOff') : action === 1 ? t('styleSometimes') : action === 2 ? t('styleActionMore') : String(action)
}

function PersonaPreview({ value, section, compare, t }: { value: Base; section: 'identity' | 'style'; compare?: Base; t: Props['t'] }): React.JSX.Element {
  if (section === 'identity') {
    const nameChanged = compare !== undefined && compare.name !== value.name
    const descChanged = compare !== undefined && compare.description !== value.description
    return <div className={settings.previewBody}>
      <strong data-changed={nameChanged || undefined}>{value.name}</strong>
      <p data-changed={descChanged || undefined}>{value.description || t('descriptionEmpty')}</p>
    </div>
  }
  const style = value.style
  const prevStyle = compare?.style
  const playfulness = normalizePlayfulness(style)
  const prevPlayfulness = prevStyle === undefined ? playfulness : normalizePlayfulness(prevStyle)
  const proactivity = normalizeProactivity(style)
  const prevProactivity = prevStyle === undefined ? proactivity : normalizeProactivity(prevStyle)
  const band = sassFromPlayfulness(playfulness)
  const rows: readonly { label: string; text: string; changed: boolean }[] = [
    { label: t('length'), text: t(style.length), changed: prevStyle !== undefined && prevStyle.length !== style.length },
    { label: t('sass'), text: `${playfulness} · ${band === 0 ? t('styleGentle') : band === 1 ? t('normal') : t('styleSassy')}`, changed: prevStyle !== undefined && prevPlayfulness !== playfulness },
    { label: t('proactivity'), text: String(proactivity), changed: prevStyle !== undefined && prevProactivity !== proactivity },
    { label: t('cute'), text: formatCuteValue(style.cute, t), changed: prevStyle !== undefined && prevStyle.cute !== style.cute },
    { label: t('action'), text: formatActionValue(style.action, t), changed: prevStyle !== undefined && prevStyle.action !== style.action },
    { label: t('swearLevel'), text: t(style.swearLevel === 'custom' ? 'customLevel' : style.swearLevel), changed: prevStyle !== undefined && prevStyle.swearLevel !== style.swearLevel },
    { label: t('words'), text: style.swearWords.join('、') || t('noWords'), changed: prevStyle !== undefined && !sameWords(prevStyle.swearWords, style.swearWords) },
    { label: t('filler'), text: t(style.filler ? 'on' : 'off'), changed: prevStyle !== undefined && prevStyle.filler !== style.filler },
    { label: t('selfMock'), text: t(style.selfMock ? 'on' : 'off'), changed: prevStyle !== undefined && prevStyle.selfMock !== style.selfMock },
    { label: t('customStyle'), text: style.custom || t('noWords'), changed: prevStyle !== undefined && prevStyle.custom !== style.custom },
  ]
  return <div className={settings.previewBody}>
    <dl className={settings.previewValues}>
      {rows.map(row => <div key={row.label} className={settings.previewPair} data-changed={row.changed || undefined}>
        <dt>{row.label}</dt><dd>{row.text}</dd>
      </div>)}
    </dl>
  </div>
}

/**
 * Edit the one global persona and simulated growth without sending a model prompt.
 * @param props - Original Host values and authenticated human-only callbacks.
 * @returns The reference plugin's settings flow with official DSH controls.
 */
export function CompanionSettings({
  persona,
  current,
  t,
  ready,
  actions,
  trialSessionId,
  evolutionSessionId,
  hideSilentCard = false,
  hideMood = false,
  hideVitals = false,
  onCommitted,
  onGrowthEnabled,
  drafts,
  setDrafts,
}: Props): React.JSX.Element {
  const [pendingBase, setPendingBase] = useState<Base | null>(null)
  const baseBeforePending = useRef<Base | null>(null)
  const propBase = personaBaseOf(persona)
  // A committed Host response is authoritative until the resource read catches up; a later external change wins.
  const committed = pendingBase !== null && baseBeforePending.current !== null && samePersonaBase(propBase, baseBeforePending.current)
    ? pendingBase
    : propBase
  const identityDraft = drafts.identity, styleDraft = drafts.style
  const identity = identityDraft?.value ?? { name: committed.name, description: committed.description }
  const style = styleDraft?.value ?? committed.style
  const words = styleDraft?.words ?? committed.style.swearWords.join('、')
  const parsedWords = parseSwearWords(words)
  const identityDirty = identityDraft !== null && (identity.name !== committed.name || identity.description !== committed.description)
  const styleDirty = styleDraft !== null
    && (!sameCompanionStyle(style, committed.style) || !sameWords(parsedWords, committed.style.swearWords))
  const anyDirty = identityDirty || styleDirty
  const trait = drafts.trait, traitEdit = drafts.traitEdit
  const [confirm, setConfirm] = useState<'identity' | 'style' | null>(null)
  const updateIdentity = (patch: Partial<Pick<PersonaRecord, 'name' | 'description'>>) => { setDrafts((previous) => {
    const existing = previous.identity ?? { expected: committed, value: { name: committed.name, description: committed.description } }
    return { ...previous, identity: { ...existing, value: { ...existing.value, ...patch } } }
  }) }
  const updateStyle = (change: (value: CompanionStyle) => CompanionStyle) => { setDrafts((previous) => {
    if (previous.style !== null) return { ...previous, style: { ...previous.style, value: change(previous.style.value) } }
    return { ...previous, style: { expected: committed, value: change(structuredClone(committed.style)), words: committed.style.swearWords.join('、') } }
  }) }
  const setWords = (value: string) => { setDrafts((previous) => {
    if (previous.style !== null) return { ...previous, style: { ...previous.style, words: value } }
    return { ...previous, style: { expected: committed, value: structuredClone(committed.style), words: value } }
  }) }
  const cancelIdentity = () => { setDrafts(previous => ({ ...previous, identity: null })); setError(null); setConfirm(null) }
  const cancelStyle = () => { setDrafts(previous => ({ ...previous, style: null })); setError(null); setConfirm(null) }
  const applyArchetype = (preset: CompanionArchetypePreset) => {
    setDrafts(previous => ({
      ...previous,
      identity: {
        expected: previous.identity?.expected ?? committed,
        value: { name: preset.identity.name, description: preset.identity.description },
      },
      style: {
        expected: previous.style?.expected ?? committed,
        value: structuredClone(preset.style),
        words: preset.style.swearWords.join('、'),
      },
    }))
    setImportedCardName(null)
    setError(null)
    setFeedback(null)
    setConfirm(null)
  }
  const matchedDraftArchetype = identityDraft !== null && styleDraft !== null
    ? COMPANION_ARCHETYPE_PRESETS.find(preset =>
      identity.name === preset.identity.name
      && identity.description === preset.identity.description
      && sameCompanionStyle({ ...style, swearWords: parsedWords }, preset.style))
    : undefined
  const setTrait = (value: string) => { setDrafts(previous => ({ ...previous, trait: value })) }
  const setTraitEdit = (value: CompanionEditDrafts['traitEdit']) => { setDrafts(previous => ({ ...previous, traitEdit: value })) }
  const [remove, setRemove] = useState<{ id: GrowthId; text: string } | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<{ title: string; detail: string } | null>(null)
  const [feedback, setFeedback] = useState<MemoryKey | null>(null)
  const [importedCardName, setImportedCardName] = useState<string | null>(null)
  const cardFileInputRef = useRef<HTMLInputElement | null>(null)
  const mountedRef = useRef(true)
  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false }
  }, [])
  const [growthStatus, setGrowthStatus] = useState<
    ({ kind: 'done' } & GrowthEvolutionResult) | { kind: 'failed'; detail: string } | null
  >(null)
  const growthFailures = growthStatus?.kind === 'done'
    ? growthStatus.roots?.filter(root => root.status === 'failed' || root.status === 'interrupted').length ?? Number(growthStatus.interrupted === true)
    : 0
  const growthSkipped = growthStatus?.kind === 'done'
    ? (growthStatus.roots?.filter(root => root.status === 'skipped').length ?? 0) + (growthStatus.skippedRoots ?? 0)
    : 0
  const [trialPreview, setTrialPreview] = useState<{ sessionId: SessionId; text: string; base: Base } | null>(null)
  const [baseline, setBaseline] = useState<PersonaBaseline | null | undefined>(undefined)
  const [confirmRestoreBaseline, setConfirmRestoreBaseline] = useState(false)
  const [clearGrowthOpen, setClearGrowthOpen] = useState(false)
  const [draggingSlider, setDraggingSlider] = useState<'playfulness' | 'proactivity' | null>(null)
  const pending = useRef<AbortController | null>(null)
  useEffect(() => () => { pending.current?.abort() }, [])
  useEffect(() => {
    const load = actions?.personaBaseline
    if (load === undefined) return
    const controller = new AbortController()
    void load(controller.signal).then((value) => { if (!controller.signal.aborted) setBaseline(value) },
      () => { if (!controller.signal.aborted) setBaseline(null) })
    return () =>{  controller.abort() }
  }, [actions?.personaBaseline])
  const available = ready && !busy
  const submit = async <T,>(
    operation: (signal: AbortSignal) => Promise<T>, settled: (outcome: { value: T } | { message: string }) => void,
  ): Promise<void> => {
    if (pending.current !== null) return
    const request = new AbortController(); pending.current = request
    setBusy(true); setError(null); setFeedback(null); setGrowthStatus(null)
    try {
      const value = await operation(request.signal)
      if (!request.signal.aborted) settled({ value })
    } catch (cause) {
      if (!request.signal.aborted) settled({ message: cause instanceof Error ? cause.message : '' })
    } finally {
      if (!request.signal.aborted) setBusy(false)
      if (pending.current === request) pending.current = null
    }
  }
  const run = <T,>(operation: (signal: AbortSignal) => Promise<T>, accepted?: (result: T) => MemoryKey | void,
    errorLabel: MemoryKey = 'settingsSaveFailed'): Promise<void> => submit(operation, (outcome) => {
    if ('message' in outcome) {
      setError({ title: t(errorLabel), detail: outcome.message || t(errorLabel) })
      setConfirm(null)
      return
    }
    const notice = accepted?.(outcome.value)
    setFeedback(notice ?? 'settingsSaved')
    onCommitted()
  })
  const setStyle = <K extends keyof CompanionStyle>(key: K, value: CompanionStyle[K]) => {
    updateStyle(previous => ({ ...previous, [key]: value }))
  }
  const setGrowthEnabled = actions?.setGrowthEnabled
  const changeGrowth = setGrowthEnabled === undefined ? onGrowthEnabled
    : (enabled: boolean) => { void run(signal => setGrowthEnabled(enabled, signal)) }
  const addTrait = (): void => {
    const add = actions?.addGrowth
    if (add === undefined) return
    void run(async (signal) => {
      const result = await add(trait.trim(), signal)
      if (!result.retained) throw new Error(t('traitNotRetained'))
      return result
    }, (result) => { setTrait(''); return result.evicted.length > 0 ? 'evictedTrait' : undefined })
  }
  const editGrowth = actions?.editGrowth
  const removeGrowth = actions?.removeGrowth
  const evolveGrowth = (scope: GrowthEvolutionScope) => {
    if (evolutionSessionId === undefined || actions?.evolveGrowth === undefined) return
    const evolve = actions.evolveGrowth
    void submit(signal => evolve(evolutionSessionId, signal, scope), (outcome) => {
      if ('message' in outcome) {
        setGrowthStatus({ kind: 'failed', detail: outcome.message })
        return
      }
      setGrowthStatus({ kind: 'done', ...outcome.value })
      onCommitted()
    })
  }
  const clearAllGrowth = () => {
    const clear = actions?.clearGrowth
    if (clear === undefined) return
    void submit(signal => clear(signal), (outcome) => {
      if ('message' in outcome) {
        setError({ title: t('growthClearFailed'), detail: outcome.message })
        return
      }
      setClearGrowthOpen(false)
      setFeedback('growthCleared')
      onCommitted()
    })
  }
  const saveBaseline = () => {
    const save = actions?.savePersonaBaseline
    if (save === undefined) return
    setConfirmRestoreBaseline(false)
    const draftsOpen = identityDraft !== null || styleDraft !== null
    void submit(signal => save(signal), (outcome) => {
      if ('message' in outcome) {
        setError({ title: t('baselineFailed'), detail: outcome.message })
        return
      }
      setBaseline(committed)
      setFeedback(draftsOpen ? 'baselineSavedDraftsKept' : 'baselineSaved')
    })
  }
  const restoreBaseline = () => {
    const restore = actions?.restorePersonaBaseline
    if (restore === undefined) return
    const draftsOpen = identityDraft !== null || styleDraft !== null
    const previousBase = committed
    void submit(signal => restore(signal), (outcome) => {
      if ('message' in outcome) {
        setError({ title: t('baselineFailed'), detail: outcome.message })
        return
      }
      baseBeforePending.current = previousBase
      setPendingBase(personaBaseOf(outcome.value.persona))
      setDrafts(previous => ({ ...previous, identity: null, style: null }))
      setBaseline(personaBaseOf(outcome.value.persona))
      setImportedCardName(null)
      setConfirm(null)
      setConfirmRestoreBaseline(false)
      setFeedback(draftsOpen ? 'baselineRestoredDraftsCleared' : 'baselineRestored')
      onCommitted()
    })
  }
  const requestIdentitySave = () => {
    if (identityDraft === null || !identityDirty || !identity.name.trim()) return
    if (!samePersonaIdentity(identityDraft.expected, committed)) {
      setError({ title: t('personaSectionConflict'), detail: t('personaSectionConflictHint') })
      return
    }
    setConfirm('identity')
  }
  const requestStyleSave = () => {
    if (styleDraft === null || !styleDirty) return
    if (!samePersonaStyle(styleDraft.expected, committed)) {
      setError({ title: t('personaSectionConflict'), detail: t('personaSectionConflictHint') })
      return
    }
    setConfirm('style')
  }
  const confirmSave = () => {
    const save = actions?.savePersona
    if (save === undefined || confirm === null) return
    const expected = committed
    if (confirm === 'identity') {
      if (identityDraft === null || !samePersonaIdentity(identityDraft.expected, committed)) {
        setError({ title: t('personaSectionConflict'), detail: t('personaSectionConflictHint') }); setConfirm(null); return
      }
      const update = { name: identity.name, description: identity.description }
      void run(signal => save(update, expected, signal), (saved) => {
        baseBeforePending.current = committed; setPendingBase(personaBaseOf(saved))
        setDrafts(previous => ({ ...previous, identity: null })); setConfirm(null)
      })
    } else {
      if (styleDraft === null || !samePersonaStyle(styleDraft.expected, committed)) {
        setError({ title: t('personaSectionConflict'), detail: t('personaSectionConflictHint') }); setConfirm(null); return
      }
      const playfulness = normalizePlayfulness(style)
      const proactivity = normalizeProactivity(style)
      const update = { style: { ...style, playfulness, proactivity, sass: sassFromPlayfulness(playfulness), swearWords: parsedWords } }
      void run(signal => save(update, expected, signal), (saved) => {
        baseBeforePending.current = committed; setPendingBase(personaBaseOf(saved))
        setDrafts(previous => ({ ...previous, style: null })); setConfirm(null)
      })
    }
  }
  const playfulnessValue = normalizePlayfulness(style)
  const proactivityValue = normalizeProactivity(style)
  const exportPersonaCard = () => {
    setError(null)
    setFeedback(null)
    try {
      const exportName = identity.name.trim() || committed.name
      const exportStyle: CompanionStyle = {
        ...style,
        playfulness: playfulnessValue,
        proactivity: proactivityValue,
        sass: sassFromPlayfulness(playfulnessValue),
        swearWords: parsedWords,
      }
      const json = serializeCompanionPersonaCard(
        { name: exportName, description: identity.description },
        exportStyle,
      )
      downloadTextFile(buildCompanionCardFilename(exportName), json, 'application/json;charset=utf-8')
      setFeedback('personaCardExported')
    } catch {
      setError({ title: t('personaCardExportFailed'), detail: t('personaCardExportFailed') })
    }
  }
  const importPersonaCardFile = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const input = event.currentTarget
    const file = input.files?.[0]
    input.value = ''
    if (file === undefined) return
    setError(null)
    setFeedback(null)
    setConfirm(null)
    if (file.size > COMPANION_CARD_MAX_BYTES) {
      setImportedCardName(null)
      setError({ title: t('personaCardImportFailed'), detail: t('personaCardErrorTooLarge') })
      return
    }
    let rawText: string
    try {
      rawText = await readUploadedTextFile(file)
    } catch {
      if (!mountedRef.current) return
      setImportedCardName(null)
      setError({ title: t('personaCardImportFailed'), detail: t('personaCardErrorReadFailed') })
      return
    }
    if (!mountedRef.current) return
    const parsed = parseCompanionPersonaCard(rawText)
    if (!parsed.ok) {
      setImportedCardName(null)
      setError({ title: t('personaCardImportFailed'), detail: t(CARD_ERROR_KEYS[parsed.reason]) })
      return
    }
    const { card } = parsed
    setDrafts(previous => ({
      ...previous,
      identity: {
        expected: previous.identity?.expected ?? committed,
        value: { name: card.identity.name, description: card.identity.description },
      },
      style: {
        expected: previous.style?.expected ?? committed,
        value: structuredClone(card.style),
        words: card.style.swearWords.join('、'),
      },
    }))
    setImportedCardName(card.identity.name)
  }
  const showImportedCardNotice = importedCardName !== null && (identityDraft !== null || styleDraft !== null)
  const savedSilent: unknown = persona.silent
  const isSilent = typeof savedSilent === 'boolean' ? savedSilent : current.silent
  const setSilent = actions?.setSilent
  const showSilentCard = !hideSilentCard && setSilent !== undefined
  const summaryHidePersona = actions?.savePersona !== undefined || actions?.addGrowth === undefined
  const summaryHideGrowth = actions?.addGrowth !== undefined || actions?.savePersona === undefined
  const showSummaryTelemetry = !hideMood || !hideVitals
  const showSummaryPosture = current.posture !== undefined
  const showRightSummary = showSummaryTelemetry || showSummaryPosture || !summaryHidePersona || !summaryHideGrowth
  const hasRightRail = showSilentCard || showRightSummary
  const hasPersonaDraft = identityDraft !== null || styleDraft !== null
  const previewBase: Base = confirm === 'identity'
    ? { ...committed, name: identity.name, description: identity.description }
    : confirm === 'style'
      ? {
        ...committed,
        style: {
          ...style, playfulness: playfulnessValue, proactivity: proactivityValue,
          sass: sassFromPlayfulness(playfulnessValue), swearWords: parsedWords,
        },
      }
      : committed
  return <div className={[css.homeStack, settings.settings].join(' ')}>
    {error && <p className={settings.notice} role="alert"><strong>{error.title}</strong>{error.detail && error.detail !== error.title ? ` ${error.detail}` : ''}</p>}
    {feedback && <p className={settings.notice} role="status">{t(feedback)}</p>}

    <div className={settings.studioGrid} data-single={hasRightRail ? undefined : 'true'}>
      <div className={settings.studioMain}>
        {actions?.savePersona !== undefined && <HomeCard
          title={t('archetypeSectionTitle')}
          className={settings.editorCard ?? ''}
          extra={<div className={settings.cardPortabilityActions}>
            <Button
              size="sm"
              variant="outline"
              disabled={!available}
              title={t('personaCardExportHint')}
              onClick={exportPersonaCard}
            >
              {t('personaCardExport')}
            </Button>
            <Button
              size="sm"
              variant="outline"
              disabled={!available}
              title={t('personaCardImportHint')}
              onClick={() => { cardFileInputRef.current?.click() }}
            >
              {t('personaCardImport')}
            </Button>
            <input
              ref={cardFileInputRef}
              className={settings.hiddenFileInput}
              type="file"
              accept=".json,application/json"
              tabIndex={-1}
              aria-label={t('personaCardImportInputAria')}
              onChange={(event) => { void importPersonaCardFile(event) }}
            />
          </div>}
        >
          <div className={settings.archetypeBody}>
            <p className={settings.cardHint}>{t('archetypeSectionHint')}</p>
            <div className={settings.archetypeGrid} role="group" aria-label={t('archetypeSectionTitle')}>
              {COMPANION_ARCHETYPE_PRESETS.map((preset) => {
                const selected = matchedDraftArchetype?.id === preset.id
                return <button
                  key={preset.id}
                  type="button"
                  className={settings.archetypeButton}
                  aria-pressed={selected}
                  data-selected={selected ? 'true' : undefined}
                  disabled={!available}
                  onClick={() => { applyArchetype(preset) }}
                >
                  <span className={settings.archetypeName}>{t(preset.labelKey)}</span>
                  <span className={settings.archetypeTag}>{t(preset.tagKey)}</span>
                </button>
              })}
            </div>
            {showImportedCardNotice ? (
              <p className={settings.archetypeFeedback} role="status">
                {t('personaCardImportedStatus', { name: importedCardName })}
              </p>
            ) : matchedDraftArchetype !== undefined && (
              <p className={settings.archetypeFeedback} role="status">
                {t('archetypeAppliedStatus', { name: t(matchedDraftArchetype.labelKey) })}
              </p>
            )}
          </div>
        </HomeCard>}
        {actions?.savePersona !== undefined && <HomeCard title={t('homePersonaTitle')} className={settings.editorCard ?? ''}
          extra={actions.savePersonaBaseline !== undefined ? <div className={settings.baselineHeaderActions}>
            <span className={settings.baselineStatus} data-saved={baseline ? 'true' : undefined}>{t(baseline ? 'baselineSaved' : 'baselineEmpty')}</span>
            <Button size="sm" variant="outline" disabled={!available} title={t('baselineHint')} onClick={saveBaseline}>{t('saveBaseline')}</Button>
            {confirmRestoreBaseline ? <>
              <Button size="sm" variant="primary" disabled={!available || baseline === null || baseline === undefined} onClick={restoreBaseline}>{t('confirmRestoreBaseline')}</Button>
              <Button size="sm" variant="outline" disabled={!available} onClick={() => { setConfirmRestoreBaseline(false) }}>{t('cancelSettings')}</Button>
            </> : <Button size="sm" variant="outline" disabled={!available || baseline === null || baseline === undefined} title={t('baselineHint')} onClick={() => { setConfirmRestoreBaseline(true) }}>{t('restoreBaseline')}</Button>}
          </div> : undefined}>
          <div className={settings.cardBody}>
            <div className={settings.identityFields}>
              <div className={settings.identityNameRow}>
                <HomeField label={t('personaName')}><Input className={css.homeInput ?? ''} aria-label={t('personaName')} value={identity.name} disabled={!available}
                  onChange={(event) => { const value = event.currentTarget.value; updateIdentity({ name: value }) }} /></HomeField>
              </div>
              <HomeField label={t('personaDescription')}><textarea className={css.textareaInput} aria-label={t('personaDescription')} value={identity.description} disabled={!available} rows={6}
                onChange={(event) => { const value = event.currentTarget.value; updateIdentity({ description: value }) }} /></HomeField>
            </div>
          </div>
          <EditorBar t={t} dirty={identityDirty} disabled={!available || identityDraft === null} saveDisabled={!available || !identityDirty || !identity.name.trim()} saveLabel={t('savePersona')}
            draftHint={actions.savePersonaBaseline !== undefined && hasPersonaDraft ? t('baselineDraftHint') : undefined}
            onCancel={cancelIdentity} onSave={requestIdentitySave} />
        </HomeCard>}

        {actions?.savePersona !== undefined && <HomeCard title={t('style')} className={settings.editorCard ?? ''}>
          <div className={settings.cardBody}>
            <div className={settings.sliderGrid}>
              <div className={settings.sliderCell} data-dragging={draggingSlider === 'playfulness' ? 'true' : undefined}>
                <div className={settings.sliderHeader}>
                  <span>{t('sass')}</span>
                  <span className={settings.sliderValue}>
                    {playfulnessValue} · {sassFromPlayfulness(playfulnessValue) === 0
                      ? t('styleGentle')
                      : sassFromPlayfulness(playfulnessValue) === 1
                        ? t('normal')
                        : t('styleSassy')}
                  </span>
                </div>
                <input className={settings.sliderInput} type="range" min={0} max={100} step={1} aria-label={t('sass')} value={playfulnessValue} disabled={!available}
                  style={{ '--slider-fill': `${playfulnessValue}%` } as React.CSSProperties}
                  onPointerDown={() => { setDraggingSlider('playfulness') }}
                  onPointerUp={() => { setDraggingSlider(null) }}
                  onPointerCancel={() => { setDraggingSlider(null) }}
                  onBlur={() => { setDraggingSlider(null) }}
                  onChange={(event) => {
                    const next = Number(event.currentTarget.value)
                    updateStyle(previous => ({ ...previous, playfulness: next, sass: sassFromPlayfulness(next) }))
                  }} />
                <div className={settings.sliderScale}><span>{t('styleGentle')}</span><span>{t('normal')}</span><span>{t('styleSassy')}</span></div>
              </div>
              <div className={settings.sliderCell} data-dragging={draggingSlider === 'proactivity' ? 'true' : undefined}>
                <div className={settings.sliderHeader}>
                  <span>{t('proactivity')}</span>
                  <span className={settings.sliderValue}>
                    {proactivityValue} · {proactivityValue < 33
                      ? t('proactivityQuiet')
                      : proactivityValue < 67
                        ? t('normal')
                        : t('proactivityActive')}
                  </span>
                </div>
                <input className={settings.sliderInput} type="range" min={0} max={100} step={1} aria-label={t('proactivity')} value={proactivityValue} disabled={!available}
                  style={{ '--slider-fill': `${proactivityValue}%` } as React.CSSProperties}
                  onPointerDown={() => { setDraggingSlider('proactivity') }}
                  onPointerUp={() => { setDraggingSlider(null) }}
                  onPointerCancel={() => { setDraggingSlider(null) }}
                  onBlur={() => { setDraggingSlider(null) }}
                  onChange={(event) => {
                    const next = Number(event.currentTarget.value)
                    updateStyle(previous => ({ ...previous, proactivity: next }))
                  }} />
                <div className={settings.sliderScale}><span>{t('proactivityQuiet')}</span><span>{t('normal')}</span><span>{t('proactivityActive')}</span></div>
              </div>
            </div>

            <div className={settings.settingRows}>
              <HomeChoices className={settings.settingRowChoices} label={t('length')} value={style.length} disabled={!available} onChange={(value) => { setStyle('length', value) }}
                items={[{ value: 'short', label: t('styleShort') }, { value: 'normal', label: t('normal') }, { value: 'long', label: t('styleLong') }]} />
              <HomeChoices className={settings.settingRowChoices} label={t('cute')} value={style.cute} disabled={!available} onChange={(value) => { setStyle('cute', value) }}
                items={[{ value: 0, label: t('styleCuteOff') }, { value: 1, label: t('styleSometimes') }, { value: 2, label: t('styleMore') }]} />
              <HomeChoices className={settings.settingRowChoices} label={t('action')} value={style.action} disabled={!available} onChange={(value) => { setStyle('action', value) }}
                items={[{ value: 0, label: t('styleActionOff') }, { value: 1, label: t('styleSometimes') }, { value: 2, label: t('styleActionMore') }]} />
            </div>

            <div className={settings.toggleGrid}>
              <div className={settings.toggleItem}>
                <Checkbox label={t('filler')} checked={style.filler} disabled={!available} onChange={(value) => { setStyle('filler', value) }} />
                <small>{t('styleFillerHint')}</small>
              </div>
              <div className={settings.toggleItem}>
                <Checkbox label={t('selfMock')} checked={style.selfMock} disabled={!available} onChange={(value) => { setStyle('selfMock', value) }} />
                <small>{t('styleSelfMockHint')}</small>
              </div>
            </div>

            <div className={settings.wordBand}>
              <HomeChoices className={settings.settingRowChoices} label={t('swearLevel')} value={style.swearLevel} disabled={!available} onChange={(value) => { setStyle('swearLevel', value) }}
                items={[{ value: 'off', label: t('styleSwearOff') }, { value: 'light', label: t('light') }, { value: 'mid', label: t('styleSwearMid') }, { value: 'custom', label: t('customLevel') }]} />
              {style.swearLevel !== 'off' && <div className={settings.wordsRow}>
                <HomeField label={t('words')}><Input className={css.homeInput ?? ''} aria-label={t('words')} value={words} disabled={!available}
                  onChange={(event) => { setWords(event.currentTarget.value) }} /></HomeField>
              </div>}
            </div>

            <div className={settings.customField}><HomeField label={t('customStyle')}><textarea className={css.textareaInput} rows={3} aria-label={t('customStyle')} value={style.custom} disabled={!available} onChange={(event) => { setStyle('custom', event.currentTarget.value) }} /></HomeField></div>

            <div className={settings.trialRow}>
              <div><strong>{t('tryStyleTitle')}</strong>{(trialSessionId === undefined || anyDirty) && <p>{t(trialSessionId === undefined ? 'trialChooseSession' : 'trialSaveFirst')}</p>}</div>
              <Button variant="outline" className={css.homeButton} disabled={!available || anyDirty || trialSessionId === undefined || actions.tryStyle === undefined} onClick={() => {
                if (trialSessionId === undefined || actions.tryStyle === undefined) return
                const trial = actions.tryStyle
                setTrialPreview(null)
                void submit(signal => trial(trialSessionId, signal), (outcome) => {
                  if ('message' in outcome) setError({ title: t('trialFailed'), detail: outcome.message })
                  else setTrialPreview({ sessionId: trialSessionId, text: outcome.value, base: committed })
                })
              }}>{t('tryStyle')}</Button>
            </div>
            {!anyDirty
              && trialPreview !== null
              && trialPreview.sessionId === trialSessionId
              && samePersonaBase(trialPreview.base, committed)
              && <blockquote className={settings.trialQuote} role="status">{trialPreview.text}</blockquote>}
          </div>
          <EditorBar t={t} dirty={styleDirty} disabled={!available || styleDraft === null} saveDisabled={!available || !styleDirty} saveLabel={t('homeSaveStyle')}
            onCancel={cancelStyle} onSave={requestStyleSave} />
        </HomeCard>}

        {actions?.addGrowth !== undefined && <HomeCard title={t('growth')} className={settings.editorCard ?? ''} extra={<Tag tone="info">{persona.growth.filter(item => item.enabled).length} / {persona.growth.length}</Tag>}>
          <div className={settings.cardBody}>
            <div className={settings.growthIntro}>
              <p>{t('growthLimits')}</p>
              {changeGrowth && <Checkbox label={t('growthToggle')} checked={persona.growthEnabled} disabled={!available} onChange={changeGrowth} />}
            </div>
            <div className={settings.traitComposer}>
              <Input className={css.homeInput ?? ''} aria-label={t('addTrait')} placeholder={t('addTrait')} value={trait} disabled={!available || !persona.growthEnabled}
                onChange={(event) => { setTrait(event.currentTarget.value) }} onKeyDown={(event) => {
                  const composing = event.nativeEvent.isComposing || Reflect.get(event.nativeEvent, 'keyCode') === 229
                  if (event.key === 'Enter' && !composing && available && persona.growthEnabled && trait.trim()) addTrait()
                }} />
              <Button variant="outline" disabled={!available || !persona.growthEnabled || !trait.trim()} onClick={addTrait}>{t('addTraitAction')}</Button>
              <Button variant="outline" disabled={!available || !persona.growthEnabled || evolutionSessionId === undefined || actions.evolveGrowth === undefined}
                onClick={() => { evolveGrowth('current') }}>{t('growthEvolve')}</Button>
            </div>
            <div className={settings.growthTools}>
              <Button size="sm" variant="outline" disabled={!available || !persona.growthEnabled || evolutionSessionId === undefined || actions.evolveGrowth === undefined}
                title={t('growthEvolveAllHint')} onClick={() => { evolveGrowth('all') }}>{t('growthEvolveAll')}</Button>
              <Button size="sm" variant="outline" disabled={!available || actions.clearGrowth === undefined} onClick={() => { setClearGrowthOpen(true) }}>{t('growthClear')}</Button>
            </div>
            {growthStatus === null
              ? <small className={settings.growthStatus} data-kind="hint">{t(evolutionSessionId === undefined ? 'growthEvolveChooseSession' : 'growthEvolveHint')}</small>
              : <small className={settings.growthStatus} data-kind={growthStatus.kind} role={growthStatus.kind === 'failed' ? 'alert' : 'status'}>
                {growthStatus.kind === 'failed'
                  ? `${t('growthEvolveFailed')} ${growthStatus.detail}`
                  : growthStatus.added > 0 ? t('growthEvolved', { count: growthStatus.added })
                    : growthStatus.notRetained === undefined && growthFailures === 0 ? t('growthEvolveNoChange') : ''}
                {growthStatus.kind === 'done' && growthStatus.notRetained !== undefined
                  && ` ${t('growthNotRetained', { count: growthStatus.notRetained })}`}
                {growthFailures > 0 && ` ${t('growthRootsFailed', { count: growthFailures })}`}
                {growthSkipped > 0 && ` ${t('growthRootsSkipped', { count: growthSkipped })}`}
              </small>}
            {persona.growth.length === 0 ? <p className={settings.empty}>{t('growthEmpty')}</p> : <ul className={settings.traitList}>{persona.growth.map(item => <li key={item.id} data-enabled={item.enabled}>
              {traitEdit?.id === item.id ? <div className={settings.traitEditor}>
                <Input className={css.homeInput ?? ''} aria-label={t('traitText')} value={traitEdit.text} disabled={!available} onChange={(event) => { setTraitEdit({ id: item.id, text: event.currentTarget.value }) }} />
                <div className={settings.traitActions}>
                  <Button size="sm" variant="primary" disabled={!available || !persona.growthEnabled || !traitEdit.text.trim() || editGrowth === undefined}
                    onClick={() => {
                      if (editGrowth !== undefined) {
                        void run(signal => editGrowth(item.id, { text: traitEdit.text.trim() }, signal), () => { setTraitEdit(null) })
                      }
                    }}>{t('saveTrait')}</Button>
                  <Button size="sm" variant="outline" disabled={busy} onClick={() => { setTraitEdit(null) }}>{t('cancelSettings')}</Button>
                </div>
              </div> : <div className={settings.traitContent}><p>{item.text}</p><div className={settings.traitTags}>
                {item.pinned && <Tag tone="info">{t('pinTrait')}</Tag>}
                {!item.enabled && <Tag tone="neutral">{t('off')}</Tag>}
              </div></div>}
              <div className={settings.traitActions}>
                <Button size="sm" variant="outline" disabled={!available || !persona.growthEnabled} onClick={() => { setTraitEdit({ id: item.id, text: item.text }) }}>{t('editTrait')}</Button>
                <Button size="sm" variant="outline" disabled={!available || !persona.growthEnabled || editGrowth === undefined}
                  onClick={() => {
                    if (editGrowth !== undefined) {
                      void run(signal => editGrowth(item.id, { pinned: !item.pinned }, signal))
                    }
                  }}>
                  {t(item.pinned ? 'unpinTrait' : 'pinTrait')}
                </Button>
                <Button size="sm" variant="outline" disabled={!available || !persona.growthEnabled || editGrowth === undefined}
                  onClick={() => {
                    if (editGrowth !== undefined) {
                      void run(signal => editGrowth(item.id, { enabled: !item.enabled }, signal))
                    }
                  }}>
                  {t(item.enabled ? 'disableTrait' : 'enableTrait')}
                </Button>
                <Button size="sm" variant="ghost" className={settings.dangerAction} disabled={!available || !persona.growthEnabled} onClick={() => { setRemove({ id: item.id, text: item.text }) }}>{t('removeTrait')}</Button>
              </div>
            </li>)}</ul>}
          </div>
        </HomeCard>}
        {actions?.savePersona === undefined && actions?.addGrowth === undefined && (
          <CompanionSummary persona={persona} current={current} t={t} ready={available}
            {...changeGrowth === undefined ? {} : { onGrowthEnabled: changeGrowth }}
            hideTelemetry hidePosture hideMood={hideMood} hideVitals={hideVitals} />
        )}
      </div>

      {hasRightRail && <aside className={settings.studioRail}>
        {showSilentCard && <section className={settings.silentCard} data-silent={isSilent} aria-label={t('silentTitle')}>
          <div className={settings.silentRow}>
            <Checkbox label={t('silentTitle')} checked={isSilent} disabled={!available} onChange={(nextSilent) => {
              void run(signal => setSilent(nextSilent, signal), () => nextSilent ? 'silentOn' : 'silentOff')
            }} />
            {isSilent && <Tag tone="info">{t('silentOn')}</Tag>}
          </div>
          <small className={settings.silentHint}>{t('silentHint')}</small>
        </section>}
        {showRightSummary && <CompanionSummary persona={persona} current={current} t={t} ready={available}
          {...changeGrowth === undefined ? {} : { onGrowthEnabled: changeGrowth }}
          hidePersona={summaryHidePersona}
          hideGrowth={summaryHideGrowth}
          hideMood={hideMood}
          hideVitals={hideVitals}
          hideName />}
      </aside>}
    </div>

    <Modal open={confirm !== null} title={t('confirmPersona')} closeLabel={t('close')} onClose={() => { if (!busy) setConfirm(null) }} description={t('personaImpact')}
      className={settings.confirmModal ?? ''}
      footer={<><Button disabled={busy} onClick={() => { setConfirm(null) }}>{t('cancelSettings')}</Button>
        <Button variant="primary" disabled={!available} onClick={confirmSave}>{t('confirmSave')}</Button></>}>
      {confirm !== null && <div className={settings.preview}>
        <section><h3>{t('beforeChange')}</h3><PersonaPreview value={committed} section={confirm} compare={previewBase} t={t} /></section>
        <section><h3>{t('afterChange')}</h3><PersonaPreview value={previewBase} section={confirm} compare={committed} t={t} /></section>
      </div>}
    </Modal>
    <Modal open={clearGrowthOpen} title={t('growthClearConfirm')} closeLabel={t('close')} onClose={() => { if (!busy) setClearGrowthOpen(false) }}
      footer={<><Button disabled={busy} onClick={() => { setClearGrowthOpen(false) }}>{t('cancelSettings')}</Button>
        <Button variant="outline" className={settings.dangerConfirmBtn} disabled={!available} onClick={clearAllGrowth}>{t('growthClear')}</Button></>}>
      <p>{t('growthClearHint')}</p>
    </Modal>
    <Modal open={remove !== null} title={t('confirmRemoveTrait')} closeLabel={t('close')} onClose={() => { if (!busy) setRemove(null) }}
      footer={<><Button disabled={busy} onClick={() => { setRemove(null) }}>{t('cancelSettings')}</Button>
        <Button variant="outline" className={settings.dangerConfirmBtn} disabled={!available || removeGrowth === undefined} onClick={() => {
          if (remove !== null && removeGrowth !== undefined) void run(signal => removeGrowth(remove.id, signal), () => { setRemove(null) })
        }}>{t('confirmRemove')}</Button></>}>
      <p>{remove?.text}</p>
    </Modal>
  </div>
}
