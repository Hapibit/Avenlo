/** Cohesive archetype presets, comparison helpers, and preview blocks extracted from {@link CompanionSettings}. */
import type React from 'react'
import { Button } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots/client'
import type {
  CompanionStyle,
  UserAddressEntry,
  UserAddressScene,
} from '@deepseek-ai/dsh-avenlo-companion/types'
import { sassFromPlayfulness } from './companion-card.ts'
import type { MemoryKey, NS } from './locales.ts'
import type { CompanionPersonaBase } from './types.ts'
import css from './MemoryEntry.module.css'
import settings from './CompanionSettings.module.css'

type TranslateFn = PropsLocale<typeof NS>['t']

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

/** Materialize a localized {@link CompanionStyle} draft from a starting archetype preset. */
export function resolveArchetypeStyle(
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

/** Copy the committed base so drafts never retain a Host object reference. */
export function personaBaseOf(persona: CompanionPersonaBase): CompanionPersonaBase {
  return structuredClone({ name: persona.name, description: persona.description, style: persona.style })
}

/** Whether the identity card's own committed fields still match the current base. */
export function samePersonaIdentity(left: CompanionPersonaBase, right: CompanionPersonaBase): boolean {
  return left.name === right.name && left.description === right.description
}

/** Localized labels for user-address scene tags. */
export const ADDRESS_SCENE_LABELS: Readonly<Record<UserAddressScene, MemoryKey>> = {
  default: 'userAddressesSceneDefault',
  casual: 'userAddressesSceneCasual',
  focus: 'userAddressesSceneFocus',
  late_night: 'userAddressesSceneLateNight',
  hype: 'userAddressesSceneHype',
}

/** Normalize user-address entries by trimming names and omitting default scene markers. */
export function normalizeAddressList(entries: readonly UserAddressEntry[] | undefined): readonly UserAddressEntry[] {
  if (entries === undefined || entries.length === 0) return []
  return entries
    .map(entry => ({
      name: entry.name.trim(),
      ...(entry.scene === undefined || entry.scene === 'default' ? {} : { scene: entry.scene }),
    }))
    .filter(entry => entry.name.length > 0)
}

/** Whether two user-address entry lists normalize to identical entries. */
export function sameUserAddresses(left: readonly UserAddressEntry[] | undefined, right: readonly UserAddressEntry[] | undefined): boolean {
  const a = normalizeAddressList(left)
  const b = normalizeAddressList(right)
  return a.length === b.length && a.every((entry, idx) => {
    const other = b[idx]
    return other !== undefined && entry.name === other.name && entry.scene === other.scene
  })
}

function formatUserAddressesSummary(entries: readonly UserAddressEntry[] | undefined, t: TranslateFn): string {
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
export function samePersonaStyle(left: CompanionPersonaBase, right: CompanionPersonaBase): boolean {
  return sameCompanionStyle(left.style, right.style)
}

/** Whether both cards still rest on the same committed base. */
export function samePersonaBase(left: CompanionPersonaBase, right: CompanionPersonaBase): boolean {
  return samePersonaIdentity(left, right) && samePersonaStyle(left, right)
}

/** Parse the word list only at save time; typing keeps its separators. */
export function parseSwearWords(value: string): string[] {
  return value.split(/[、,，\n]/u).map(word => word.trim()).filter(Boolean)
}

/** Compare two string word lists for exact position-by-position equality. */
export function sameWords(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((word, index) => word === right[index])
}

/** Quiet normal-flow card footer: preserves per-card sync state and independent cancel/save actions. */
export function EditorBar({ t, dirty, disabled, saveDisabled, saveLabel, draftHint, onCancel, onSave }: {
  t: TranslateFn
  dirty: boolean
  disabled: boolean
  saveDisabled: boolean
  saveLabel: string
  draftHint?: string | undefined
  onCancel: () => void
  onSave: () => void
}): React.JSX.Element {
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

function formatCuteValue(cute: number, t: TranslateFn): string {
  return cute === 0 ? t('styleCuteOff') : cute === 1 ? t('styleSometimes') : cute === 2 ? t('styleMore') : String(cute)
}

function formatActionValue(action: number, t: TranslateFn): string {
  return action === 0 ? t('styleActionOff') : action === 1 ? t('styleSometimes') : action === 2 ? t('styleActionMore') : String(action)
}

function IdentityPreviewBlock({
  value, compare, t,
}: { value: CompanionPersonaBase; compare?: CompanionPersonaBase | undefined; t: TranslateFn }): React.JSX.Element {
  const nameChanged = compare !== undefined && compare.name !== value.name
  const descChanged = compare !== undefined && compare.description !== value.description
  return <>
    <strong data-changed={nameChanged || undefined}>{value.name}</strong>
    <p data-changed={descChanged || undefined}>{value.description || t('descriptionEmpty')}</p>
  </>
}

function StylePreviewBlock({
  value, compare, t,
}: { value: CompanionPersonaBase; compare?: CompanionPersonaBase | undefined; t: TranslateFn }): React.JSX.Element {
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

/** Side-by-side persona diff preview rendered inside confirmation dialogs. */
export function PersonaPreview({ value, section, compare, t }: {
  value: CompanionPersonaBase
  section: 'identity' | 'style' | 'all'
  compare?: CompanionPersonaBase
  t: TranslateFn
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
