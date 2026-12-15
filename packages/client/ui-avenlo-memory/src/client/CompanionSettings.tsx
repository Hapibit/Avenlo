/** Adapted from dsh-dafeiyu-home@1.3.4 client.js PersonaTab (5090+)
 * and PersonaEvoCard (4478–4647), Copyright (c) 2026 xingzhu, MIT.
 * Retains editable drafts, save/cancel and per-trait actions; uses the existing Host.
 */
import type React from 'react'
import { useEffect, useId, useRef, useState, type Dispatch, type SetStateAction } from 'react'
import { Button, Input, isImeComposing, Modal, Switch, Tag } from '@deepseek-ai/dsh-client-ui-primitives'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import type {
  PersonaRecord,
  PersonaBaseline,
  CompanionStyle,
  GrowthId,
  GrowthEvolutionResult,
  GrowthEvolutionScope,
  UserAddressEntry,
  UserAddressScene,
} from '@deepseek-ai/dsh-avenlo-companion/types'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { CompanionEditDrafts, CompanionHumanActions, CompanionPageView, CompanionPersonaBase } from './types.ts'
import { CompanionSummary } from './CompanionSummary.tsx'
import { HomeCard, HomeChoices, HomeField, HomeTabs } from './HomeCard.tsx'
import { buildLiveTonePreview } from './live-tone-preview.ts'
import { en, zh, type NS, type MemoryKey } from './locales.ts'
import {
  COMPANION_CARD_MAX_BYTES,
  COMPANION_CARD_MAX_USER_ADDRESSES,
  COMPANION_CARD_MAX_USER_ADDRESS_BYTES,
  USER_ADDRESS_SCENES,
  buildCompanionCardFilename,
  parseCompanionPersonaCard,
  sassFromPlayfulness,
  serializeCompanionPersonaCard,
  utf8ByteLength,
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
  readonly identityNameKey: MemoryKey
  readonly descriptionKey: MemoryKey
  readonly customPromptKey: MemoryKey
  readonly style: Readonly<Omit<CompanionStyle, 'custom'>>
}

/** Four curated companion starting archetypes; applying only fills editable drafts. */
export const COMPANION_ARCHETYPE_PRESETS: readonly CompanionArchetypePreset[] = [
  {
    id: 'dafeiyu-desk',
    labelKey: 'archetypeDafeiyuName',
    tagKey: 'archetypeDafeiyuTag',
    identityNameKey: 'archetypeDafeiyuIdentityName',
    descriptionKey: 'archetypeDafeiyuDescription',
    customPromptKey: 'archetypeDafeiyuCustomPrompt',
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
    },
  },
  {
    id: 'calm-architect',
    labelKey: 'archetypeArchitectName',
    tagKey: 'archetypeArchitectTag',
    identityNameKey: 'archetypeArchitectIdentityName',
    descriptionKey: 'archetypeArchitectDescription',
    customPromptKey: 'archetypeArchitectCustomPrompt',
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
    },
  },
  {
    id: 'sharp-buddy',
    labelKey: 'archetypeSharpBuddyName',
    tagKey: 'archetypeSharpBuddyTag',
    identityNameKey: 'archetypeSharpBuddyIdentityName',
    descriptionKey: 'archetypeSharpBuddyDescription',
    customPromptKey: 'archetypeSharpBuddyCustomPrompt',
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
    },
  },
  {
    id: 'gentle-study',
    labelKey: 'archetypeGentleStudyName',
    tagKey: 'archetypeGentleStudyTag',
    identityNameKey: 'archetypeGentleStudyIdentityName',
    descriptionKey: 'archetypeGentleStudyDescription',
    customPromptKey: 'archetypeGentleStudyCustomPrompt',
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
    },
  },
] as const

function resolveArchetypeStyle(
  preset: CompanionArchetypePreset,
  resolveCopy: (key: MemoryKey) => string,
): CompanionStyle {
  return {
    ...preset.style,
    swearWords: [...preset.style.swearWords],
    custom: resolveCopy(preset.customPromptKey),
  }
}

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
export { sassFromPlayfulness }

/** Copy the committed base so drafts never retain a Host object reference. */
export function personaBaseOf(persona: Base): Base {
  return structuredClone({ name: persona.name, description: persona.description, style: persona.style })
}
/** Whether the identity card's own committed fields still match the current base. */
export function samePersonaIdentity(left: Base, right: Base): boolean {
  return left.name === right.name && left.description === right.description
}
const ADDRESS_SCENE_LABELS: Readonly<Record<UserAddressScene, MemoryKey>> = {
  default: 'userAddressesSceneDefault',
  casual: 'userAddressesSceneCasual',
  focus: 'userAddressesSceneFocus',
  late_night: 'userAddressesSceneLateNight',
  hype: 'userAddressesSceneHype',
}
type CompanionSettingsSection = 'identity' | 'expression' | 'growth'

function normalizeAddressList(entries: readonly UserAddressEntry[] | undefined): readonly UserAddressEntry[] {
  if (entries === undefined || entries.length === 0) return []
  return entries
    .map(entry => ({
      name: entry.name.trim(),
      ...(entry.scene === undefined || entry.scene === 'default' ? {} : { scene: entry.scene }),
    }))
    .filter(entry => entry.name.length > 0)
}

function sameUserAddresses(left: readonly UserAddressEntry[] | undefined, right: readonly UserAddressEntry[] | undefined): boolean {
  const a = normalizeAddressList(left)
  const b = normalizeAddressList(right)
  return a.length === b.length && a.every((entry, idx) => {
    const other = b[idx]
    return other !== undefined && entry.name === other.name && entry.scene === other.scene
  })
}

function formatUserAddressesSummary(entries: readonly UserAddressEntry[] | undefined, t: Props['t']): string {
  const list = normalizeAddressList(entries)
  if (list.length === 0) return t('userAddressesPreviewEmpty')
  return list.map((entry) => {
    const scene = entry.scene
    return scene === undefined ? entry.name : `${entry.name}（${t(ADDRESS_SCENE_LABELS[scene])}）`
  }).join('、')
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
    && sameUserAddresses(left.userAddresses, right.userAddresses)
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

/** Quiet normal-flow card footer: preserves per-card sync state and independent cancel/save actions. */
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
  return <div className={`${css.homeSaveRow} ${settings.actionBar}`} data-dirty={dirty ? 'true' : undefined}>
    <div className={settings.syncMeta}>
      <small className={settings.syncState} data-dirty={dirty}>{t(dirty ? 'homeUnsaved' : 'homeSynced')}</small>
      {draftHint !== undefined && <small className={settings.baselineDraftHint}>{draftHint}</small>}
    </div>
    <span className={settings.actionButtons}>
      <Button size="sm" variant="ghost" className={settings.quietActionBtn} disabled={disabled} onClick={onCancel}>
        {t('cancelSettings')}
      </Button>
      <Button size="sm" variant="outline" className={settings.quietSaveBtn} disabled={saveDisabled} onClick={onSave}>
        {saveLabel}
      </Button>
    </span>
  </div>
}

function formatCuteValue(cute: number, t: Props['t']): string {
  return cute === 0 ? t('styleCuteOff') : cute === 1 ? t('styleSometimes') : cute === 2 ? t('styleMore') : String(cute)
}

function formatActionValue(action: number, t: Props['t']): string {
  return action === 0 ? t('styleActionOff') : action === 1 ? t('styleSometimes') : action === 2 ? t('styleActionMore') : String(action)
}

function IdentityPreviewBlock({ value, compare, t }: { value: Base; compare?: Base | undefined; t: Props['t'] }): React.JSX.Element {
  const nameChanged = compare !== undefined && compare.name !== value.name
  const descChanged = compare !== undefined && compare.description !== value.description
  return <>
    <strong data-changed={nameChanged || undefined}>{value.name}</strong>
    <p data-changed={descChanged || undefined}>{value.description || t('descriptionEmpty')}</p>
  </>
}

function StylePreviewBlock({ value, compare, t }: { value: Base; compare?: Base | undefined; t: Props['t'] }): React.JSX.Element {
  const style = value.style
  const prevStyle = compare?.style
  const playfulness = normalizePlayfulness(style)
  const prevPlayfulness = prevStyle === undefined ? playfulness : normalizePlayfulness(prevStyle)
  const proactivity = normalizeProactivity(style)
  const prevProactivity = prevStyle === undefined ? proactivity : normalizeProactivity(prevStyle)
  const band = sassFromPlayfulness(playfulness)
  const bandLabel = band === 0 ? t('styleGentle') : band === 1 ? t('normal') : t('styleSassy')
  const rows: readonly { label: string; text: string; changed: boolean }[] = [
    { label: t('length'), text: t(style.length), changed: prevStyle !== undefined && prevStyle.length !== style.length },
    { label: t('sass'), text: `${playfulness} · ${bandLabel}`, changed: prevStyle !== undefined && prevPlayfulness !== playfulness },
    { label: t('proactivity'), text: String(proactivity), changed: prevStyle !== undefined && prevProactivity !== proactivity },
    { label: t('cute'), text: formatCuteValue(style.cute, t), changed: prevStyle !== undefined && prevStyle.cute !== style.cute },
    { label: t('action'), text: formatActionValue(style.action, t), changed: prevStyle !== undefined && prevStyle.action !== style.action },
    {
      label: t('swearLevel'),
      text: t(style.swearLevel === 'custom' ? 'customLevel' : style.swearLevel),
      changed: prevStyle !== undefined && prevStyle.swearLevel !== style.swearLevel,
    },
    {
      label: t('words'),
      text: style.swearWords.join('、') || t('noWords'),
      changed: prevStyle !== undefined && !sameWords(prevStyle.swearWords, style.swearWords),
    },
    { label: t('filler'), text: t(style.filler ? 'on' : 'off'), changed: prevStyle !== undefined && prevStyle.filler !== style.filler },
    {
      label: t('selfMock'),
      text: t(style.selfMock ? 'on' : 'off'),
      changed: prevStyle !== undefined && prevStyle.selfMock !== style.selfMock,
    },
    {
      label: t('userAddressesTitle'),
      text: formatUserAddressesSummary(style.userAddresses, t),
      changed: prevStyle !== undefined && !sameUserAddresses(prevStyle.userAddresses, style.userAddresses),
    },
    {
      label: t('customStyle'),
      text: style.custom || t('noWords'),
      changed: prevStyle !== undefined && prevStyle.custom !== style.custom,
    },
  ]
  return <dl className={settings.previewValues}>
    {rows.map(row => <div key={row.label} className={settings.previewPair} data-changed={row.changed || undefined}>
      <dt>{row.label}</dt><dd>{row.text}</dd>
    </div>)}
  </dl>
}

function PersonaPreview({ value, section, compare, t }: {
  value: Base
  section: 'identity' | 'style' | 'all'
  compare?: Base
  t: Props['t']
}): React.JSX.Element {
  if (section === 'identity') {
    return <div className={settings.previewBody}><IdentityPreviewBlock value={value} compare={compare} t={t} /></div>
  }
  if (section === 'style') {
    return <div className={settings.previewBody}><StylePreviewBlock value={value} compare={compare} t={t} /></div>
  }
  return <div className={settings.previewBody}>
    <div className={settings.previewGroup}>
      <span className={settings.previewGroupLabel}>{t('confirmAllIdentityTitle')}</span>
      <IdentityPreviewBlock value={value} compare={compare} t={t} />
    </div>
    <div className={settings.previewGroup}>
      <span className={settings.previewGroupLabel}>{t('confirmAllStyleTitle')}</span>
      <StylePreviewBlock value={value} compare={compare} t={t} />
    </div>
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
  const [confirm, setConfirm] = useState<'identity' | 'style' | 'all' | null>(null)
  const [savedPillVisible, setSavedPillVisible] = useState(false)
  const savedPillTimerRef = useRef<number | null>(null)
  const clearSavedPill = (): void => {
    if (savedPillTimerRef.current !== null) {
      window.clearTimeout(savedPillTimerRef.current)
      savedPillTimerRef.current = null
    }
    setSavedPillVisible(false)
  }
  const showSavedPillBriefly = (): void => {
    clearSavedPill()
    setSavedPillVisible(true)
    savedPillTimerRef.current = window.setTimeout(() => {
      savedPillTimerRef.current = null
      setSavedPillVisible(false)
    }, 1400)
  }
  useEffect(() => {
    if (anyDirty && savedPillVisible) clearSavedPill()
  }, [anyDirty, savedPillVisible])
  useEffect(() => () => {
    if (savedPillTimerRef.current !== null) {
      window.clearTimeout(savedPillTimerRef.current)
      savedPillTimerRef.current = null
    }
  }, [])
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
  const discardAll = () => {
    setDrafts(previous => ({ ...previous, identity: null, style: null }))
    setImportedCardName(null)
    setError(null)
    setConfirm(null)
  }
  const applyArchetype = (preset: CompanionArchetypePreset) => {
    const resolvedStyle = resolveArchetypeStyle(preset, key => t(key))
    setDrafts(previous => ({
      ...previous,
      identity: {
        expected: previous.identity?.expected ?? committed,
        value: {
          name: t(preset.identityNameKey),
          description: t(preset.descriptionKey),
        },
      },
      style: {
        expected: previous.style?.expected ?? committed,
        value: resolvedStyle,
        words: resolvedStyle.swearWords.join('、'),
      },
    }))
    setImportedCardName(null)
    setError(null)
    setFeedback(null)
    setConfirm(null)
  }
  const matchesArchetypeWith = (preset: CompanionArchetypePreset, resolveCopy: (key: MemoryKey) => string): boolean => (
    identity.name === resolveCopy(preset.identityNameKey)
    && identity.description === resolveCopy(preset.descriptionKey)
    && sameCompanionStyle({ ...style, swearWords: parsedWords }, resolveArchetypeStyle(preset, resolveCopy))
  )
  const matchedDraftArchetype = identityDraft !== null && styleDraft !== null
    ? COMPANION_ARCHETYPE_PRESETS.find(preset =>
      matchesArchetypeWith(preset, key => t(key))
      || matchesArchetypeWith(preset, key => zh[key])
      || matchesArchetypeWith(preset, key => en[key]))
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
  const [addressInput, setAddressInput] = useState('')
  const [addressScene, setAddressScene] = useState<UserAddressScene>('default')
  const [previewAddressScene, setPreviewAddressScene] = useState<UserAddressScene | undefined>(undefined)
  const [addressError, setAddressError] = useState<MemoryKey | null>(null)
  const sectionNavId = useId()
  const [selectedSection, setSelectedSection] = useState<CompanionSettingsSection>(
    actions?.savePersona !== undefined ? 'identity' : 'growth',
  )
  const [sectionNavDir, setSectionNavDir] = useState<'none' | 'forward' | 'backward'>('none')
  const prevSectionIndexRef = useRef<number>(actions?.savePersona !== undefined ? 0 : 2)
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
  const currentUserAddresses = normalizeAddressList(style.userAddresses)
  const addressPoolFull = currentUserAddresses.length >= COMPANION_CARD_MAX_USER_ADDRESSES
  const addUserAddress = (): void => {
    const trimmed = addressInput.replace(/\s+/gu, ' ').trim()
    if (trimmed.length === 0) return
    if (utf8ByteLength(trimmed) > COMPANION_CARD_MAX_USER_ADDRESS_BYTES) {
      setAddressError('userAddressesTooLongHint')
      return
    }
    if (addressPoolFull) {
      setAddressError('userAddressesMaxHint')
      return
    }
    const dedupKey = trimmed.toLocaleLowerCase()
    if (currentUserAddresses.some(entry => entry.name.toLocaleLowerCase() === dedupKey)) {
      setAddressError('userAddressesDuplicateHint')
      return
    }
    const nextEntry: UserAddressEntry = addressScene === 'default'
      ? { name: trimmed }
      : { name: trimmed, scene: addressScene }
    updateStyle(previous => ({ ...previous, userAddresses: [...normalizeAddressList(previous.userAddresses), nextEntry] }))
    setAddressInput('')
    setAddressError(null)
  }
  const removeUserAddress = (targetName: string): void => {
    updateStyle((previous) => {
      const next = normalizeAddressList(previous.userAddresses).filter(entry => entry.name !== targetName)
      return { ...previous, userAddresses: next }
    })
    setAddressError(null)
  }
  const cycleUserAddressScene = (targetName: string): void => {
    updateStyle((previous) => {
      const next = normalizeAddressList(previous.userAddresses).map((entry) => {
        if (entry.name !== targetName) return entry
        const currentIdx = USER_ADDRESS_SCENES.indexOf(entry.scene ?? 'default')
        const nextScene = USER_ADDRESS_SCENES[(currentIdx + 1) % USER_ADDRESS_SCENES.length] ?? 'default'
        return nextScene === 'default' ? { name: entry.name } : { name: entry.name, scene: nextScene }
      })
      return { ...previous, userAddresses: next }
    })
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
  const requestSaveAll = () => {
    if (identityDirty && styleDirty) {
      if (!identity.name.trim()) return
      if (!samePersonaIdentity(identityDraft.expected, committed) || !samePersonaStyle(styleDraft.expected, committed)) {
        setError({ title: t('personaSectionConflict'), detail: t('personaSectionConflictHint') })
        return
      }
      setConfirm('all')
      return
    }
    if (identityDirty) {
      requestIdentitySave()
      return
    }
    if (styleDirty) requestStyleSave()
  }
  const confirmSave = () => {
    const save = actions?.savePersona
    if (save === undefined || confirm === null) return
    const expected = committed
    if (confirm === 'all') {
      if (
        identityDraft === null
        || styleDraft === null
        || !samePersonaIdentity(identityDraft.expected, committed)
        || !samePersonaStyle(styleDraft.expected, committed)
      ) {
        setError({ title: t('personaSectionConflict'), detail: t('personaSectionConflictHint') }); setConfirm(null); return
      }
      const playfulness = normalizePlayfulness(style)
      const proactivity = normalizeProactivity(style)
      const update = {
        name: identity.name,
        description: identity.description,
        style: {
          ...style,
          playfulness,
          proactivity,
          sass: sassFromPlayfulness(playfulness),
          swearWords: parsedWords,
        },
      }
      void run(signal => save(update, expected, signal), (saved) => {
        baseBeforePending.current = committed; setPendingBase(personaBaseOf(saved))
        setDrafts(previous => ({ ...previous, identity: null, style: null }))
        setImportedCardName(null)
        setConfirm(null)
        showSavedPillBriefly()
      })
    } else if (confirm === 'identity') {
      if (identityDraft === null || !samePersonaIdentity(identityDraft.expected, committed)) {
        setError({ title: t('personaSectionConflict'), detail: t('personaSectionConflictHint') }); setConfirm(null); return
      }
      const update = { name: identity.name, description: identity.description }
      void run(signal => save(update, expected, signal), (saved) => {
        baseBeforePending.current = committed; setPendingBase(personaBaseOf(saved))
        setDrafts(previous => ({ ...previous, identity: null })); setConfirm(null)
        if (!styleDirty) showSavedPillBriefly()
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
        if (!identityDirty) showSavedPillBriefly()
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
  const canEditPersona = actions?.savePersona !== undefined
  const canEditGrowth = actions?.addGrowth !== undefined
  const sectionTabs = [
    ...(canEditPersona ? [
      {
        value: 'identity' as const,
        label: t('companionSectionIdentity'),
        id: `${sectionNavId}-identity`,
        panelId: `${sectionNavId}-identity-panel`,
        dirty: identityDirty,
      },
      {
        value: 'expression' as const,
        label: t('companionSectionExpression'),
        id: `${sectionNavId}-expression`,
        panelId: `${sectionNavId}-expression-panel`,
        dirty: styleDirty,
      },
    ] : []),
    ...(canEditGrowth ? [{
      value: 'growth' as const,
      label: t('companionSectionGrowth'),
      id: `${sectionNavId}-growth`,
      panelId: `${sectionNavId}-growth-panel`,
    }] : []),
  ]
  const activeSection: CompanionSettingsSection = sectionTabs.some(item => item.value === selectedSection)
    ? selectedSection
    : (sectionTabs[0]?.value ?? 'identity')
  const selectSection = (next: CompanionSettingsSection): void => {
    const nextIdx = sectionTabs.findIndex(item => item.value === next)
    const prevIdx = prevSectionIndexRef.current
    if (nextIdx >= 0 && nextIdx !== prevIdx) {
      setSectionNavDir(nextIdx > prevIdx ? 'forward' : 'backward')
      prevSectionIndexRef.current = nextIdx
    } else {
      setSectionNavDir('none')
    }
    setSelectedSection(next)
  }
  const dirtyChangeCount = (identity.name !== committed.name ? 1 : 0)
    + (identity.description !== committed.description ? 1 : 0)
    + (style.length !== committed.style.length ? 1 : 0)
    + (playfulnessValue !== normalizePlayfulness(committed.style) ? 1 : 0)
    + (proactivityValue !== normalizeProactivity(committed.style) ? 1 : 0)
    + (style.cute !== committed.style.cute ? 1 : 0)
    + (style.action !== committed.style.action ? 1 : 0)
    + (style.swearLevel !== committed.style.swearLevel ? 1 : 0)
    + (!sameWords(parsedWords, committed.style.swearWords) ? 1 : 0)
    + (style.filler !== committed.style.filler ? 1 : 0)
    + (style.selfMock !== committed.style.selfMock ? 1 : 0)
    + (!sameUserAddresses(style.userAddresses, committed.style.userAddresses) ? 1 : 0)
    + (style.custom !== committed.style.custom ? 1 : 0)
  const livePreview = buildLiveTonePreview({
    companionName: identity.name,
    style,
    playfulness: playfulnessValue,
    proactivity: proactivityValue,
    swearWords: parsedWords,
    addresses: currentUserAddresses,
    previewScene: previewAddressScene,
  }, t)
  const previewScenes = USER_ADDRESS_SCENES.filter(
    scene => currentUserAddresses.some(entry => (entry.scene ?? 'default') === scene),
  )
  const saveAllDisabled = !available || !anyDirty || (identityDirty && !identity.name.trim())
  const dirtySummaryKey: MemoryKey = identityDirty && styleDirty
    ? 'floatingUnsavedBoth'
    : identityDirty
      ? 'floatingUnsavedIdentity'
      : 'floatingUnsavedStyle'
  const trialDirtyHintKey: MemoryKey = identityDirty && styleDirty
    ? 'trialSaveBothHint'
    : identityDirty
      ? 'trialSaveIdentityHint'
      : 'trialSaveStyleHint'
  const showFloatingBar = canEditPersona && anyDirty
  const previewBase: Base = confirm === 'all'
    ? {
      ...committed,
      name: identity.name,
      description: identity.description,
      style: {
        ...style,
        playfulness: playfulnessValue,
        proactivity: proactivityValue,
        sass: sassFromPlayfulness(playfulnessValue),
        swearWords: parsedWords,
      },
    }
    : confirm === 'identity'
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
  return <div
    className={[css.homeStack, settings.settings].join(' ')}
    data-has-floating-bar={showFloatingBar ? 'true' : undefined}
  >
    {error && (
      <p className={settings.notice} role="alert">
        <strong>{error.title}</strong>
        {error.detail && error.detail !== error.title ? ` ${error.detail}` : ''}
      </p>
    )}
    {feedback && <p className={settings.notice} role="status">{t(feedback)}</p>}

    {sectionTabs.length >= 2 && (
      <div className={settings.sectionNavBar}>
        <HomeTabs
          label={t('companionSectionNavAria')}
          value={activeSection}
          items={sectionTabs}
          onChange={selectSection}
        />
      </div>
    )}

    <div className={settings.studioGrid} data-single={hasRightRail ? undefined : 'true'}>
      <div className={settings.studioMain}>
        {canEditPersona && (
          <div
            id={`${sectionNavId}-identity-panel`}
            role="tabpanel"
            aria-labelledby={`${sectionNavId}-identity`}
            className={settings.sectionPanel}
            data-section-active={activeSection === 'identity' ? 'true' : 'false'}
            data-nav-dir={activeSection === 'identity' ? sectionNavDir : undefined}
          >
            <HomeCard
              title={t('archetypeSectionTitle')}
              subtitle={<span className={settings.archetypeTag}>{t('archetypeSectionHint')}</span>}
              className={settings.templateSection ?? ''}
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
                      <span className={settings.archetypeHead}>
                        <span className={settings.archetypeName}>{t(preset.labelKey)}</span>
                      </span>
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
            </HomeCard>
            <HomeCard title={t('homePersonaTitle')} className={settings.editorCard ?? ''}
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
            </HomeCard>
          </div>
        )}

        {canEditPersona && (
          <div
            id={`${sectionNavId}-expression-panel`}
            role="tabpanel"
            aria-labelledby={`${sectionNavId}-expression`}
            className={settings.sectionPanel}
            data-section-active={activeSection === 'expression' ? 'true' : 'false'}
            data-nav-dir={activeSection === 'expression' ? sectionNavDir : undefined}
          >
            <HomeCard title={t('style')} className={settings.editorCard ?? ''}>
              <div className={settings.cardBody}>
                <div
                  className={settings.livePreviewCard}
                  data-avenlo-live-preview=""
                  data-dragging={draggingSlider !== null ? 'true' : undefined}
                  style={{
                    '--preview-playfulness': `${playfulnessValue}%`,
                    '--preview-proactivity': `${proactivityValue}%`,
                    '--wave-1': String(livePreview.waveBars[0]),
                    '--wave-2': String(livePreview.waveBars[1]),
                    '--wave-3': String(livePreview.waveBars[2]),
                  } as React.CSSProperties}
                >
                  <div className={settings.livePreviewHeader}>
                    <div className={settings.livePreviewIdentity}>
                      <span className={settings.livePreviewDot} aria-hidden="true" />
                      <strong className={settings.livePreviewSpeaker}>{livePreview.speaker}</strong>
                      <span className={settings.livePreviewMood}>{t(livePreview.moodWordKey)}</span>
                      <span className={settings.livePreviewBadge}>{t('livePreviewBadge')}</span>
                    </div>
                    <div className={settings.livePreviewWave} aria-hidden="true">
                      <span className={settings.livePreviewWaveBar} />
                      <span className={settings.livePreviewWaveBar} />
                      <span className={settings.livePreviewWaveBar} />
                    </div>
                  </div>
                  <p key={livePreview.fingerprint} className={settings.livePreviewMessage}>
                    {livePreview.message}
                  </p>
                  {(livePreview.customExcerpt !== undefined || previewScenes.length > 1) && (
                    <div className={settings.livePreviewFooter}>
                      {previewScenes.length > 1 && (
                        <div className={settings.livePreviewScenes} role="group" aria-label={t('livePreviewSceneAria')}>
                          {previewScenes.map((scene) => {
                            const active = livePreview.activeScene === scene
                            return (
                              <button
                                key={scene}
                                type="button"
                                className={settings.livePreviewSceneBtn}
                                aria-pressed={active}
                                onClick={() => { setPreviewAddressScene(scene) }}
                              >
                                {t(ADDRESS_SCENE_LABELS[scene])}
                              </button>
                            )
                          })}
                        </div>
                      )}
                      {livePreview.customExcerpt !== undefined && (
                        <span className={settings.livePreviewCustomTag}>
                          {t('livePreviewCustomActive', { excerpt: livePreview.customExcerpt })}
                        </span>
                      )}
                    </div>
                  )}
                </div>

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
                    <div
                      className={settings.sliderTrackWrap}
                      style={{ '--slider-fill': `${playfulnessValue}%` } as React.CSSProperties}
                    >
                      <span className={settings.sliderBubble} aria-hidden="true">{playfulnessValue}</span>
                      <input
                        className={settings.sliderInput}
                        type="range"
                        min={0}
                        max={100}
                        step={1}
                        aria-label={t('sass')}
                        value={playfulnessValue}
                        disabled={!available}
                        style={{ '--slider-fill': `${playfulnessValue}%` } as React.CSSProperties}
                        onPointerDown={() => { setDraggingSlider('playfulness') }}
                        onPointerUp={() => { setDraggingSlider(null) }}
                        onPointerCancel={() => { setDraggingSlider(null) }}
                        onBlur={() => { setDraggingSlider(null) }}
                        onChange={(event) => {
                          const next = Number(event.currentTarget.value)
                          updateStyle(previous => ({ ...previous, playfulness: next, sass: sassFromPlayfulness(next) }))
                        }}
                      />
                    </div>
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
                    <div
                      className={settings.sliderTrackWrap}
                      style={{ '--slider-fill': `${proactivityValue}%` } as React.CSSProperties}
                    >
                      <span className={settings.sliderBubble} aria-hidden="true">{proactivityValue}</span>
                      <input
                        className={settings.sliderInput}
                        type="range"
                        min={0}
                        max={100}
                        step={1}
                        aria-label={t('proactivity')}
                        value={proactivityValue}
                        disabled={!available}
                        style={{ '--slider-fill': `${proactivityValue}%` } as React.CSSProperties}
                        onPointerDown={() => { setDraggingSlider('proactivity') }}
                        onPointerUp={() => { setDraggingSlider(null) }}
                        onPointerCancel={() => { setDraggingSlider(null) }}
                        onBlur={() => { setDraggingSlider(null) }}
                        onChange={(event) => {
                          const next = Number(event.currentTarget.value)
                          updateStyle(previous => ({ ...previous, proactivity: next }))
                        }}
                      />
                    </div>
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
                  <div className={settings.settingSwitchRow}>
                    <div className={settings.settingSwitchMeta}>
                      <strong>{t('filler')}</strong>
                      <small>{t('styleFillerHint')}</small>
                    </div>
                    <Switch checked={style.filler} label={t('filler')} disabled={!available} onChange={(value) => { setStyle('filler', value) }} />
                  </div>
                  <div className={settings.settingSwitchRow}>
                    <div className={settings.settingSwitchMeta}>
                      <strong>{t('selfMock')}</strong>
                      <small>{t('styleSelfMockHint')}</small>
                    </div>
                    <Switch checked={style.selfMock} label={t('selfMock')} disabled={!available} onChange={(value) => { setStyle('selfMock', value) }} />
                  </div>
                  <div className={settings.wordBand}>
                    <HomeChoices className={settings.settingRowChoices} label={t('swearLevel')} value={style.swearLevel} disabled={!available} onChange={(value) => { setStyle('swearLevel', value) }}
                      items={[{ value: 'off', label: t('styleSwearOff') }, { value: 'light', label: t('light') }, { value: 'mid', label: t('styleSwearMid') }, { value: 'custom', label: t('customLevel') }]} />
                    {style.swearLevel !== 'off' && <div className={settings.wordsRow}>
                      <HomeField label={t('words')}><Input className={css.homeInput ?? ''} aria-label={t('words')} value={words} disabled={!available}
                        onChange={(event) => { setWords(event.currentTarget.value) }} /></HomeField>
                    </div>}
                  </div>
                </div>

                <div className={settings.addressBand}>
                  <div className={settings.addressHead}>
                    <div className={settings.addressTitleRow}>
                      <span className={settings.addressTitle}>{t('userAddressesTitle')}</span>
                      <span className={settings.addressCount}>
                        {currentUserAddresses.length} / {COMPANION_CARD_MAX_USER_ADDRESSES}
                      </span>
                    </div>
                    <p className={settings.cardHint}>{t('userAddressesHint')}</p>
                  </div>
                  <div className={settings.addressComposer}>
                    <Input
                      className={[css.homeInput ?? '', settings.addressInput ?? ''].filter(Boolean).join(' ')}
                      aria-label={t('userAddressesTitle')}
                      placeholder={t('userAddressesPlaceholder')}
                      value={addressInput}
                      disabled={!available || addressPoolFull}
                      onChange={(event) => {
                        setAddressInput(event.currentTarget.value)
                        if (addressError !== null) setAddressError(null)
                      }}
                      onKeyDown={(event) => {
                        const composing = isImeComposing(event)
                        if (event.key === 'Enter' && !composing && available) {
                          event.preventDefault()
                          addUserAddress()
                        }
                      }}
                    />
                    <div className={settings.addressSceneRow} role="group" aria-label={t('userAddressesSceneAria')}>
                      <span className={settings.addressScenePrefix}>{t('userAddressesScenePrefix')}</span>
                      {USER_ADDRESS_SCENES.map((sceneKey) => {
                        const selected = addressScene === sceneKey
                        return (
                          <button
                            key={sceneKey}
                            type="button"
                            className={settings.addressSceneChip}
                            aria-pressed={selected}
                            disabled={!available || addressPoolFull}
                            onClick={() => { setAddressScene(sceneKey) }}
                          >
                            {t(ADDRESS_SCENE_LABELS[sceneKey])}
                          </button>
                        )
                      })}
                    </div>
                    <Button
                      size="sm"
                      variant={addressInput.trim().length > 0 ? 'primary' : 'outline'}
                      className={settings.addressAddBtn ?? ''}
                      disabled={!available || addressInput.trim().length === 0 || addressPoolFull}
                      onClick={addUserAddress}
                    >
                      {t('userAddressesAdd')}
                    </Button>
                  </div>
                  {addressError !== null && (
                    <small className={settings.addressError} role="alert">{t(addressError)}</small>
                  )}
                  {currentUserAddresses.length === 0 ? (
                    <p className={settings.addressEmpty}>{t('userAddressesEmpty')}</p>
                  ) : (
                    <ul className={settings.addressList}>
                      {currentUserAddresses.map((entry) => {
                        const sceneKey: UserAddressScene = entry.scene ?? 'default'
                        const sceneLabel = t(ADDRESS_SCENE_LABELS[sceneKey])
                        return (
                          <li key={entry.name} className={settings.addressChip}>
                            <span className={settings.addressChipName}>{entry.name}</span>
                            <button
                              type="button"
                              className={settings.addressChipScene}
                              disabled={!available}
                              aria-label={t('userAddressesSceneCycleAria', { name: entry.name, scene: sceneLabel })}
                              onClick={() => { cycleUserAddressScene(entry.name) }}
                            >
                              <span key={sceneKey} className={settings.addressSceneLabelPop}>{sceneLabel}</span>
                            </button>
                            <button
                              type="button"
                              className={settings.addressChipRemove}
                              disabled={!available}
                              aria-label={t('userAddressesRemoveAria', { name: entry.name })}
                              onClick={() => { removeUserAddress(entry.name) }}
                            >
                              ×
                            </button>
                          </li>
                        )
                      })}
                    </ul>
                  )}
                </div>

                <details className={settings.customDisclosure}>
                  <summary className={settings.customDisclosureSummary}>
                    <div className={settings.customDisclosureMeta}>
                      <strong>{t('customStyleDisclosure')}</strong>
                      <small>{t('customStyleSummaryHint')}</small>
                    </div>
                  </summary>
                  <div className={settings.customDisclosureBody}>
                    <HomeField label={t('customStyle')}>
                      <textarea
                        className={[css.textareaInput ?? '', settings.customTextarea ?? ''].filter(Boolean).join(' ')}
                        rows={3}
                        aria-label={t('customStyle')}
                        value={style.custom}
                        disabled={!available}
                        onChange={(event) => { setStyle('custom', event.currentTarget.value) }}
                      />
                    </HomeField>
                  </div>
                </details>

                <div className={settings.trialRow}>
                  <div>
                    <strong>{t('tryStyleTitle')}</strong>
                    {(trialSessionId === undefined || anyDirty) && (
                      <p className={settings.trialBlockedLine}>
                        <span>{t(trialSessionId === undefined ? 'trialChooseSession' : trialDirtyHintKey)}</span>
                        {trialSessionId !== undefined && anyDirty && (
                          <button
                            type="button"
                            className={settings.trialQuickSaveLink}
                            disabled={saveAllDisabled}
                            onClick={requestSaveAll}
                          >
                            {t('trialSaveNowAction')}
                          </button>
                        )}
                      </p>
                    )}
                  </div>
                  <Button
                    variant="outline"
                    className={css.homeButton}
                    disabled={!available || anyDirty || trialSessionId === undefined || actions.tryStyle === undefined}
                    onClick={() => {
                      if (trialSessionId === undefined || actions.tryStyle === undefined) return
                      const trial = actions.tryStyle
                      setTrialPreview(null)
                      void submit(signal => trial(trialSessionId, signal), (outcome) => {
                        if ('message' in outcome) setError({ title: t('trialFailed'), detail: outcome.message })
                        else setTrialPreview({ sessionId: trialSessionId, text: outcome.value, base: committed })
                      })
                    }}
                  >
                    {t('tryStyle')}
                  </Button>
                </div>
                {!anyDirty
                  && trialPreview !== null
                  && trialPreview.sessionId === trialSessionId
                  && samePersonaBase(trialPreview.base, committed)
                  && <blockquote className={settings.trialQuote} role="status">{trialPreview.text}</blockquote>}
              </div>
              <EditorBar t={t} dirty={styleDirty} disabled={!available || styleDraft === null} saveDisabled={!available || !styleDirty} saveLabel={t('homeSaveStyle')}
                onCancel={cancelStyle} onSave={requestStyleSave} />
            </HomeCard>
          </div>
        )}

        {canEditGrowth && (
          <div
            id={`${sectionNavId}-growth-panel`}
            role="tabpanel"
            aria-labelledby={`${sectionNavId}-growth`}
            className={settings.sectionPanel}
            data-section-active={activeSection === 'growth' ? 'true' : 'false'}
            data-nav-dir={activeSection === 'growth' ? sectionNavDir : undefined}
          >
            <HomeCard
              title={t('growth')}
              subtitle={t('growthLimits')}
              className={settings.editorCard ?? ''}
              extra={<div className={settings.growthHeaderControls}>
                <span className={settings.addressCount}>
                  {persona.growth.filter(item => item.enabled).length} / {persona.growth.length}
                </span>
                {changeGrowth && (
                  <Switch
                    checked={persona.growthEnabled}
                    label={t('growthToggle')}
                    disabled={!available}
                    onChange={changeGrowth}
                  />
                )}
              </div>}
            >
              <div className={settings.cardBody}>
                <div className={settings.traitComposer}>
                  <Input
                    className={css.homeInput ?? ''}
                    aria-label={t('addTrait')}
                    placeholder={t('addTrait')}
                    value={trait}
                    disabled={!available || !persona.growthEnabled}
                    onChange={(event) => { setTrait(event.currentTarget.value) }}
                    onKeyDown={(event) => {
                      const composing = isImeComposing(event)
                      if (event.key === 'Enter' && !composing && available && persona.growthEnabled && trait.trim()) addTrait()
                    }}
                  />
                  <Button
                    variant={trait.trim().length > 0 ? 'primary' : 'outline'}
                    disabled={!available || !persona.growthEnabled || !trait.trim()}
                    onClick={addTrait}
                  >
                    {t('addTraitAction')}
                  </Button>
                </div>
                <div className={settings.growthAssistBar}>
                  <div className={settings.growthAssistCopy}>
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
                  </div>
                  <div className={settings.growthTools}>
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={
                        !available || !persona.growthEnabled
                        || evolutionSessionId === undefined || actions.evolveGrowth === undefined
                      }
                      onClick={() => { evolveGrowth('current') }}
                    >
                      {t('growthEvolve')}
                    </Button>
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={
                        !available || !persona.growthEnabled
                        || evolutionSessionId === undefined || actions.evolveGrowth === undefined
                      }
                      title={t('growthEvolveAllHint')}
                      onClick={() => { evolveGrowth('all') }}
                    >
                      {t('growthEvolveAll')}
                    </Button>
                    <span className={settings.growthDangerDivider} aria-hidden="true" />
                    <Button
                      size="sm"
                      variant="ghost"
                      className={settings.dangerAction}
                      disabled={!available || actions.clearGrowth === undefined}
                      onClick={() => { setClearGrowthOpen(true) }}
                    >
                      {t('growthClear')}
                    </Button>
                  </div>
                </div>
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
                    <Button size="sm" variant="ghost" disabled={!available || !persona.growthEnabled} onClick={() => { setTraitEdit({ id: item.id, text: item.text }) }}>{t('editTrait')}</Button>
                    <Button size="sm" variant="ghost" disabled={!available || !persona.growthEnabled || editGrowth === undefined}
                      onClick={() => {
                        if (editGrowth !== undefined) {
                          void run(signal => editGrowth(item.id, { pinned: !item.pinned }, signal))
                        }
                      }}>
                      {t(item.pinned ? 'unpinTrait' : 'pinTrait')}
                    </Button>
                    <Button size="sm" variant="ghost" disabled={!available || !persona.growthEnabled || editGrowth === undefined}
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
            </HomeCard>
          </div>
        )}
        {!canEditPersona && !canEditGrowth && (
          <CompanionSummary persona={persona} current={current} t={t} ready={available}
            {...changeGrowth === undefined ? {} : { onGrowthEnabled: changeGrowth }}
            hideTelemetry hidePosture hideMood={hideMood} hideVitals={hideVitals} />
        )}
      </div>

      {hasRightRail && <aside className={settings.studioRail}>
        {showSilentCard && <section className={settings.silentCard} data-silent={isSilent} aria-label={t('silentTitle')}>
          <div className={settings.silentRow}>
            <div className={settings.settingSwitchMeta}>
              <strong>{t('silentTitle')}</strong>
              <small>{t('silentHint')}</small>
            </div>
            <Switch
              checked={isSilent}
              label={t('silentTitle')}
              disabled={!available}
              onChange={(nextSilent) => {
                void run(signal => setSilent(nextSilent, signal), () => nextSilent ? 'silentOn' : 'silentOff')
              }}
            />
          </div>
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

    {showFloatingBar && (
      <div
        className={settings.floatingSaveBar}
        data-single={hasRightRail ? undefined : 'true'}
        role="region"
        aria-label={t('floatingSaveBarAria')}
        data-avenlo-floating-save-bar=""
      >
        <div className={settings.floatingSaveMeta}>
          <span className={settings.floatingDirtyDot} aria-hidden="true" />
          <span className={settings.floatingDirtyLabel}>{t(dirtySummaryKey)}</span>
          {dirtyChangeCount > 0 && (
            <span key={dirtyChangeCount} className={settings.floatingCountBadge} data-avenlo-dirty-count="">
              {t('floatingChangeCount', { count: dirtyChangeCount })}
            </span>
          )}
          {activeSection !== 'identity' && identityDirty && (
            <button
              type="button"
              className={settings.floatingJumpBtn}
              onClick={() => { selectSection('identity') }}
            >
              {t('floatingJumpIdentity')}
            </button>
          )}
          {activeSection !== 'expression' && styleDirty && (
            <button
              type="button"
              className={settings.floatingJumpBtn}
              onClick={() => { selectSection('expression') }}
            >
              {t('floatingJumpExpression')}
            </button>
          )}
        </div>
        <div className={settings.floatingSaveActions}>
          <Button size="sm" variant="ghost" disabled={!available} onClick={discardAll}>
            {t('floatingDiscardAll')}
          </Button>
          <Button
            size="sm"
            variant="primary"
            className={settings.floatingSavePrimary ?? ''}
            disabled={saveAllDisabled}
            onClick={requestSaveAll}
          >
            {t('floatingSaveAll')}
          </Button>
        </div>
      </div>
    )}

    {canEditPersona && !anyDirty && savedPillVisible && (
      <div className={settings.floatingSavedPill} data-avenlo-floating-saved-pill="" aria-hidden="true">
        <span className={settings.floatingSavedCheck}>✓</span>
        <span>{t('floatingSavedDone')}</span>
      </div>
    )}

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
