/** Custom desktop file organizer rules editor (exclusions, extension/keyword overrides) and dry-run preview panel. */
import { useCallback, useEffect, useMemo, useRef, useState, type ChangeEvent, type KeyboardEvent } from 'react'
import { isImeComposing } from '@deepseek-ai/dsh-client-ui-avenlo-kit/client'
import { Button, Input } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots/client'
import type {
  FileOrganizePreviewPlan,
  PetOrganizeUserRules,
} from '@deepseek-ai/dsh-avenlo-pet/types'
import type { NS, PetKey } from './locales.ts'
import { usePetDraft } from './PetAppearanceSection.tsx'
import { formatPetFailureDetail } from './pet-error.ts'
import { PetOrganizerPreviewCard, previewItemsToR1Plan } from './PetOrganizerPreviewCard.tsx'
import type { PetPageInjected } from './types.ts'
import css from './PetPage.module.css'

const MAX_RULES_PER_COLLECTION = 64
const MAX_PATTERN_LENGTH = 128
const MAX_KEYWORD_LENGTH = 64
const MAX_EXTENSION_LENGTH = 24
const MAX_CATEGORY_LENGTH = 48
const MAX_PREVIEW_PATHS = 200
const WINDOWS_RESERVED_NAME_RE = /^(?:con|prn|aux|nul|conin\$|conout\$|com[0-9¹²³]|lpt[0-9¹²³])\s*(?:\.|$)/iu
const VALID_EXTENSION_BARE_RE = /^[a-z0-9][a-z0-9_+-]*$/u
const ILLEGAL_CATEGORY_CHARS_RE = /[<>:"/\\|?*]/u

interface ExtensionRuleRow {
  readonly ext: string
  readonly category: string
}

interface KeywordRuleRow {
  readonly keyword: string
  readonly category: string
}

interface OrganizerRulesDraft {
  readonly excludePatterns: readonly string[]
  readonly extensionRows: readonly ExtensionRuleRow[]
  readonly keywordRows: readonly KeywordRuleRow[]
}

/** Props consumed by {@link PetOrganizerRulesSection}. */
export interface PetOrganizerRulesSectionProps {
  readonly petId: string
  readonly fieldId: string
  readonly ready: boolean
  readonly savedRules?: PetOrganizeUserRules | undefined
  readonly warehouseDir: string
  readonly t: TranslateNS<typeof NS>
  readonly failureDetail?: string | null | undefined
  readonly onSaveRules: (rules: PetOrganizeUserRules) => Promise<boolean>
  readonly previewOrganizeFiles?: PetPageInjected['previewOrganizeFiles'] | undefined
  readonly previewOrganizePlan?: PetPageInjected['previewOrganizePlan'] | undefined
  readonly organizeFiles?: PetPageInjected['organizeFiles'] | undefined
  readonly undoOrganizedEntry?: PetPageInjected['undoOrganizedEntry'] | undefined
}

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    if (code <= 31 || code === 127) return true
  }
  return false
}

function isValidCategoryName(raw: string): boolean {
  const trimmed = raw.trim()
  return trimmed.length > 0
    && trimmed.length <= MAX_CATEGORY_LENGTH
    && !hasControlChars(trimmed)
    && !ILLEGAL_CATEGORY_CHARS_RE.test(trimmed)
    && trimmed !== '.'
    && trimmed !== '..'
    && !trimmed.endsWith('.')
    && !WINDOWS_RESERVED_NAME_RE.test(trimmed)
}

function normalizeExtensionInput(raw: string): string | undefined {
  const trimmed = raw.trim().toLowerCase()
  if (trimmed.length === 0 || hasControlChars(trimmed)) return undefined
  const bare = trimmed.startsWith('.') ? trimmed.slice(1) : trimmed
  if (bare.length === 0 || bare.length > MAX_EXTENSION_LENGTH || !VALID_EXTENSION_BARE_RE.test(bare)) {
    return undefined
  }
  return `.${bare}`
}

function draftFromSaved(rules: PetOrganizeUserRules | undefined): OrganizerRulesDraft {
  const excludePatterns: string[] = []
  const seenPatterns = new Set<string>()
  for (const raw of rules?.excludePatterns ?? []) {
    const trimmed = raw.trim()
    const key = trimmed.toLowerCase()
    if (!trimmed || seenPatterns.has(key)) continue
    seenPatterns.add(key)
    excludePatterns.push(trimmed)
  }

  const extensionRows: ExtensionRuleRow[] = []
  const seenExts = new Set<string>()
  if (rules?.extensionOverrides !== undefined) {
    for (const [rawExt, rawCategory] of Object.entries(rules.extensionOverrides)) {
      const ext = normalizeExtensionInput(rawExt)
      const category = rawCategory.trim()
      if (ext === undefined || seenExts.has(ext) || !isValidCategoryName(category)) continue
      seenExts.add(ext)
      extensionRows.push({ ext, category })
    }
  }

  const keywordRows: KeywordRuleRow[] = []
  const seenKeywords = new Set<string>()
  for (const rawRule of rules?.keywordOverrides ?? []) {
    const keyword = rawRule.keyword.trim()
    const category = rawRule.category.trim()
    const key = keyword.toLowerCase()
    if (!keyword || seenKeywords.has(key) || !isValidCategoryName(category)) continue
    seenKeywords.add(key)
    keywordRows.push({ keyword, category })
  }

  return { excludePatterns, extensionRows, keywordRows }
}

function draftToUserRules(draft: OrganizerRulesDraft): PetOrganizeUserRules {
  const extensionOverrides: Record<string, string> = {}
  for (const row of draft.extensionRows) {
    extensionOverrides[row.ext] = row.category
  }
  return {
    excludePatterns: [...draft.excludePatterns],
    extensionOverrides,
    keywordOverrides: draft.keywordRows.map(row => ({
      keyword: row.keyword,
      category: row.category,
    })),
  }
}

function sameDraft(left: OrganizerRulesDraft, right: OrganizerRulesDraft): boolean {
  if (
    left.excludePatterns.length !== right.excludePatterns.length
    || left.extensionRows.length !== right.extensionRows.length
    || left.keywordRows.length !== right.keywordRows.length
  ) {
    return false
  }
  for (let i = 0; i < left.excludePatterns.length; i += 1) {
    if (left.excludePatterns[i] !== right.excludePatterns[i]) return false
  }
  for (let i = 0; i < left.extensionRows.length; i += 1) {
    const l = left.extensionRows[i]
    const r = right.extensionRows[i]
    if (l?.ext !== r?.ext || l?.category !== r?.category) return false
  }
  for (let i = 0; i < left.keywordRows.length; i += 1) {
    const l = left.keywordRows[i]
    const r = right.keywordRows[i]
    if (l?.keyword !== r?.keyword || l?.category !== r?.category) return false
  }
  return true
}

function OrganizerRuleRemoveRow({
  itemKey,
  label,
  code,
  ready,
  removeLabel,
  removeAriaLabel,
  onRemove,
}: {
  readonly itemKey: string
  readonly label: string
  readonly code?: boolean | undefined
  readonly ready: boolean
  readonly removeLabel: string
  readonly removeAriaLabel: string
  readonly onRemove: (key: string) => void
}): React.JSX.Element {
  const handleRemove = useCallback(() => { onRemove(itemKey) }, [itemKey, onRemove])
  return (
    <li className={css.organizerRuleRow}>
      {code === true
        ? <code className={css.organizerRuleText}>{label}</code>
        : <span className={css.organizerRuleText}>{label}</span>}
      <Button
        size="sm"
        variant="outline"
        disabled={!ready}
        aria-label={removeAriaLabel}
        onClick={handleRemove}
      >
        {removeLabel}
      </Button>
    </li>
  )
}

/**
 * Renders custom organizer exclusion patterns, extension/keyword category overrides,
 * save controls, and a read-only dry-run classification preview panel.
 * @param props Active pet identity, saved organizer rules, warehouse folder, save handler, and preview callback.
 * @returns Organizer rules editor and dry-run preview controls.
 */
export function PetOrganizerRulesSection({
  petId,
  fieldId,
  ready,
  savedRules,
  warehouseDir,
  t,
  failureDetail,
  onSaveRules,
  previewOrganizeFiles,
  previewOrganizePlan,
  organizeFiles,
  undoOrganizedEntry,
}: PetOrganizerRulesSectionProps): React.JSX.Element {
  const savedDraft = useMemo(() => draftFromSaved(savedRules), [savedRules])
  const [rulesDraft, setRulesDraft] = usePetDraft<OrganizerRulesDraft | null>(petId, null)
  const [excludeInput, setExcludeInput] = usePetDraft<string>(petId, '')
  const [extInput, setExtInput] = usePetDraft<string>(petId, '')
  const [extCategoryInput, setExtCategoryInput] = usePetDraft<string>(petId, '')
  const [keywordInput, setKeywordInput] = usePetDraft<string>(petId, '')
  const [keywordCategoryInput, setKeywordCategoryInput] = usePetDraft<string>(petId, '')
  const [previewInput, setPreviewInput] = usePetDraft<string>(petId, '')
  const [previewPlan, setPreviewPlan] = usePetDraft<FileOrganizePreviewPlan | null>(petId, null)
  const [previewSnapshot, setPreviewSnapshot] = usePetDraft<{
    readonly warehouseDir?: string
    readonly rules: PetOrganizeUserRules
  } | null>(petId, null)
  const [previewGeneration, setPreviewGeneration] = useState(0)

  const [validationError, setValidationError] = useState<PetKey | null>(null)
  const [saveStatus, setSaveStatus] = useState<'idle' | 'saved' | 'error'>('idle')
  const [previewBusy, setPreviewBusy] = useState(false)
  const [applyBusy, setApplyBusy] = useState(false)
  const [previewEmpty, setPreviewEmpty] = useState(false)
  const [previewError, setPreviewError] = useState<string | null>(null)
  const [previewValidationError, setPreviewValidationError] = useState<PetKey | null>(null)

  const mountedRef = useRef(true)
  const previewAbortRef = useRef<AbortController | null>(null)
  const applyAbortRef = useRef<AbortController | null>(null)
  const undoAbortRef = useRef<AbortController | null>(null)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      previewAbortRef.current?.abort()
      previewAbortRef.current = null
      applyAbortRef.current?.abort()
      applyAbortRef.current = null
      undoAbortRef.current?.abort()
      undoAbortRef.current = null
    }
  }, [])

  useEffect(() => {
    previewAbortRef.current?.abort()
    previewAbortRef.current = null
    applyAbortRef.current?.abort()
    applyAbortRef.current = null
    undoAbortRef.current?.abort()
    undoAbortRef.current = null
    setValidationError(null)
    setSaveStatus('idle')
    setPreviewBusy(false)
    setApplyBusy(false)
    setPreviewEmpty(false)
    setPreviewError(null)
    setPreviewValidationError(null)
  }, [petId])

  const activeDraft = rulesDraft ?? savedDraft
  const isDirty = rulesDraft !== null && !sameDraft(rulesDraft, savedDraft)

  const updateDraft = (next: OrganizerRulesDraft): void => {
    setRulesDraft(next)
    setValidationError(null)
    setSaveStatus('idle')
  }

  const handleAddExclude = (): void => {
    const trimmed = excludeInput.trim()
    if (trimmed.length === 0 || trimmed.length > MAX_PATTERN_LENGTH || hasControlChars(trimmed)) {
      setValidationError('organizerValidationPatternInvalid')
      return
    }
    if (activeDraft.excludePatterns.some(item => item.toLowerCase() === trimmed.toLowerCase())) {
      setValidationError('organizerValidationPatternDuplicate')
      return
    }
    if (activeDraft.excludePatterns.length >= MAX_RULES_PER_COLLECTION) {
      setValidationError('organizerValidationLimitReached')
      return
    }
    updateDraft({
      ...activeDraft,
      excludePatterns: [...activeDraft.excludePatterns, trimmed],
    })
    setExcludeInput('')
  }

  const handleRemoveExclude = (pattern: string): void => {
    updateDraft({
      ...activeDraft,
      excludePatterns: activeDraft.excludePatterns.filter(item => item !== pattern),
    })
  }

  const handleAddExtension = (): void => {
    const ext = normalizeExtensionInput(extInput)
    if (ext === undefined) {
      setValidationError('organizerValidationExtInvalid')
      return
    }
    const category = extCategoryInput.trim()
    if (!isValidCategoryName(category)) {
      setValidationError('organizerValidationCategoryInvalid')
      return
    }
    const existingIndex = activeDraft.extensionRows.findIndex(row => row.ext === ext)
    if (existingIndex === -1 && activeDraft.extensionRows.length >= MAX_RULES_PER_COLLECTION) {
      setValidationError('organizerValidationLimitReached')
      return
    }
    const nextRows = existingIndex >= 0
      ? activeDraft.extensionRows.map((row, index) => (index === existingIndex ? { ext, category } : row))
      : [...activeDraft.extensionRows, { ext, category }]
    updateDraft({ ...activeDraft, extensionRows: nextRows })
    setExtInput('')
    setExtCategoryInput('')
  }

  const handleRemoveExtension = (ext: string): void => {
    updateDraft({
      ...activeDraft,
      extensionRows: activeDraft.extensionRows.filter(row => row.ext !== ext),
    })
  }

  const handleAddKeyword = (): void => {
    const keyword = keywordInput.trim()
    if (keyword.length === 0 || keyword.length > MAX_KEYWORD_LENGTH || hasControlChars(keyword)) {
      setValidationError('organizerValidationKeywordInvalid')
      return
    }
    const category = keywordCategoryInput.trim()
    if (!isValidCategoryName(category)) {
      setValidationError('organizerValidationCategoryInvalid')
      return
    }
    const existingIndex = activeDraft.keywordRows.findIndex(
      row => row.keyword.toLowerCase() === keyword.toLowerCase(),
    )
    if (existingIndex === -1 && activeDraft.keywordRows.length >= MAX_RULES_PER_COLLECTION) {
      setValidationError('organizerValidationLimitReached')
      return
    }
    const nextRows = existingIndex >= 0
      ? activeDraft.keywordRows.map((row, index) => (index === existingIndex ? { keyword, category } : row))
      : [...activeDraft.keywordRows, { keyword, category }]
    updateDraft({ ...activeDraft, keywordRows: nextRows })
    setKeywordInput('')
    setKeywordCategoryInput('')
  }

  const handleRemoveKeyword = (keyword: string): void => {
    updateDraft({
      ...activeDraft,
      keywordRows: activeDraft.keywordRows.filter(row => row.keyword !== keyword),
    })
  }

  const handleSaveRules = async (): Promise<void> => {
    if (!ready) return
    setValidationError(null)
    const ok = await onSaveRules(draftToUserRules(activeDraft))
    if (!mountedRef.current) return
    if (ok) {
      setRulesDraft(null)
      setSaveStatus('saved')
    } else {
      setSaveStatus('error')
    }
  }

  const parsedPreviewPaths = useMemo(
    () => previewInput.split(/\r?\n/u).map(line => line.trim()).filter(line => line.length > 0),
    [previewInput],
  )

  const canPreview = previewOrganizePlan !== undefined || previewOrganizeFiles !== undefined

  const handlePreview = async (): Promise<void> => {
    if (!ready || previewBusy || applyBusy || !canPreview || parsedPreviewPaths.length === 0) return
    if (parsedPreviewPaths.length > MAX_PREVIEW_PATHS) {
      setPreviewPlan(null)
      setPreviewSnapshot(null)
      setPreviewEmpty(false)
      setPreviewValidationError('organizerPreviewTooManyPaths')
      return
    }
    previewAbortRef.current?.abort()
    const controller = new AbortController()
    previewAbortRef.current = controller
    setPreviewBusy(true)
    setPreviewPlan(null)
    setPreviewSnapshot(null)
    setPreviewEmpty(false)
    setPreviewError(null)
    setPreviewValidationError(null)
    try {
      const frozenRules = structuredClone(draftToUserRules(activeDraft))
      const trimmedWarehouse = warehouseDir.trim()
      const requestPayload = {
        petId,
        paths: parsedPreviewPaths,
        ...(trimmedWarehouse.length > 0 ? { warehouseDir: trimmedWarehouse } : {}),
        rules: frozenRules,
      }
      let nextPlan: FileOrganizePreviewPlan | null = null
      if (previewOrganizePlan !== undefined) {
        nextPlan = await previewOrganizePlan(requestPayload, controller.signal)
      } else if (previewOrganizeFiles !== undefined) {
        nextPlan = previewItemsToR1Plan(await previewOrganizeFiles(requestPayload, controller.signal), trimmedWarehouse)
      }
      if (controller.signal.aborted || !mountedRef.current) return
      if (nextPlan === null || nextPlan.totalCount === 0) {
        setPreviewSnapshot(null)
        setPreviewPlan(null)
        setPreviewEmpty(true)
        return
      }
      setPreviewSnapshot({
        ...(trimmedWarehouse.length > 0 ? { warehouseDir: trimmedWarehouse } : {}),
        rules: frozenRules,
      })
      setPreviewPlan(nextPlan)
      setPreviewEmpty(false)
      setPreviewGeneration(current => current + 1)
    } catch (error) {
      if (controller.signal.aborted || !mountedRef.current) return
      setPreviewSnapshot(null)
      setPreviewPlan(null)
      setPreviewEmpty(false)
      setPreviewError(formatPetFailureDetail(error, t('organizerPreviewFailed')) ?? t('organizerPreviewFailed'))
    } finally {
      if (previewAbortRef.current === controller) {
        previewAbortRef.current = null
      }
      if (mountedRef.current) {
        setPreviewBusy(false)
      }
    }
  }

  const handleApplyOrganize = organizeFiles === undefined ? undefined : async (paths: readonly string[]) => {
    applyAbortRef.current?.abort()
    const controller = new AbortController()
    applyAbortRef.current = controller
    const frozen = previewSnapshot ?? {
      ...(warehouseDir.trim().length > 0 ? { warehouseDir: warehouseDir.trim() } : {}),
      rules: draftToUserRules(activeDraft),
    }
    try {
      return await organizeFiles({
        petId,
        paths,
        ...(frozen.warehouseDir !== undefined && frozen.warehouseDir.length > 0 ? { warehouseDir: frozen.warehouseDir } : {}),
        rules: frozen.rules,
      }, controller.signal)
    } finally {
      if (applyAbortRef.current === controller) applyAbortRef.current = null
    }
  }

  const handleUndoOrganizedEntry = undoOrganizedEntry === undefined ? undefined : async (entryId: string) => {
    undoAbortRef.current?.abort()
    const controller = new AbortController()
    undoAbortRef.current = controller
    try {
      return await undoOrganizedEntry({ entryId }, controller.signal)
    } finally {
      if (undoAbortRef.current === controller) undoAbortRef.current = null
    }
  }

  const sanitizedFailureDetail = failureDetail !== undefined && failureDetail !== null
    ? formatPetFailureDetail(failureDetail, t('organizerRulesSaveFailed'))
    : null

  const actionsRef = useRef({
    setExcludeInput,
    setExtInput,
    setExtCategoryInput,
    setKeywordInput,
    setKeywordCategoryInput,
    handleAddExclude,
    handleRemoveExclude,
    handleAddExtension,
    handleRemoveExtension,
    handleAddKeyword,
    handleRemoveKeyword,
    handleSaveRules,
    handlePreview,
    handleApplyOrganize,
    handleUndoOrganizedEntry,
    setRulesDraft,
    setValidationError,
    setSaveStatus,
    setPreviewPlan,
    setPreviewSnapshot,
    setPreviewEmpty,
    setApplyBusy,
  })
  actionsRef.current = {
    setExcludeInput,
    setExtInput,
    setExtCategoryInput,
    setKeywordInput,
    setKeywordCategoryInput,
    handleAddExclude,
    handleRemoveExclude,
    handleAddExtension,
    handleRemoveExtension,
    handleAddKeyword,
    handleRemoveKeyword,
    handleSaveRules,
    handlePreview,
    handleApplyOrganize,
    handleUndoOrganizedEntry,
    setRulesDraft,
    setValidationError,
    setSaveStatus,
    setPreviewPlan,
    setPreviewSnapshot,
    setPreviewEmpty,
    setApplyBusy,
  }

  const handlers = useMemo(() => ({
    onExcludeChange: (event: ChangeEvent<HTMLInputElement>) => {
      actionsRef.current.setExcludeInput(event.target.value)
    },
    onExcludeKeyDown: (event: KeyboardEvent<HTMLInputElement>) => {
      if (event.key === 'Enter' && !isImeComposing(event)) {
        event.preventDefault()
        actionsRef.current.handleAddExclude()
      }
    },
    onAddExclude: () => { actionsRef.current.handleAddExclude() },
    onRemoveExclude: (pattern: string) => { actionsRef.current.handleRemoveExclude(pattern) },
    onExtKeyChange: (event: ChangeEvent<HTMLInputElement>) => {
      actionsRef.current.setExtInput(event.target.value)
    },
    onExtCategoryChange: (event: ChangeEvent<HTMLInputElement>) => {
      actionsRef.current.setExtCategoryInput(event.target.value)
    },
    onExtCategoryKeyDown: (event: KeyboardEvent<HTMLInputElement>) => {
      if (event.key === 'Enter' && !isImeComposing(event)) {
        event.preventDefault()
        actionsRef.current.handleAddExtension()
      }
    },
    onAddExt: () => { actionsRef.current.handleAddExtension() },
    onRemoveExt: (ext: string) => { actionsRef.current.handleRemoveExtension(ext) },
    onKwKeyChange: (event: ChangeEvent<HTMLInputElement>) => {
      actionsRef.current.setKeywordInput(event.target.value)
    },
    onKwCategoryChange: (event: ChangeEvent<HTMLInputElement>) => {
      actionsRef.current.setKeywordCategoryInput(event.target.value)
    },
    onKwCategoryKeyDown: (event: KeyboardEvent<HTMLInputElement>) => {
      if (event.key === 'Enter' && !isImeComposing(event)) {
        event.preventDefault()
        actionsRef.current.handleAddKeyword()
      }
    },
    onAddKw: () => { actionsRef.current.handleAddKeyword() },
    onRemoveKw: (keyword: string) => { actionsRef.current.handleRemoveKeyword(keyword) },
    onSaveRulesClick: () => { void actionsRef.current.handleSaveRules() },
    onResetRulesClick: () => {
      actionsRef.current.setRulesDraft(null)
      actionsRef.current.setValidationError(null)
      actionsRef.current.setSaveStatus('idle')
    },
    onPreviewClick: () => { void actionsRef.current.handlePreview() },
    onCancelPreview: () => {
      actionsRef.current.setPreviewPlan(null)
      actionsRef.current.setPreviewSnapshot(null)
      actionsRef.current.setPreviewEmpty(false)
      actionsRef.current.setApplyBusy(false)
    },
  }), [])

  const onApplyPreview = useMemo(() => (
    organizeFiles === undefined
      ? undefined
      : async (paths: readonly string[]) => {
        const applyFn = actionsRef.current.handleApplyOrganize
        if (applyFn === undefined) throw new Error('organizer apply unavailable')
        return await applyFn(paths)
      }
  ), [organizeFiles])
  const onUndoPreviewEntry = useMemo(() => (
    undoOrganizedEntry === undefined
      ? undefined
      : async (entryId: string) => {
        const undoFn = actionsRef.current.handleUndoOrganizedEntry
        if (undoFn === undefined) throw new Error('organizer undo unavailable')
        return await undoFn(entryId)
      }
  ), [undoOrganizedEntry])

  return (
    <div className={css.organizerRulesPanel} data-pet-organizer-rules="">
      <div className={css.organizerRuleGroup}>
        <span className={css.fieldLabel}>{t('organizerRulesTitle')}</span>
        <small className={css.hint}>{t('organizerRulesHint')}</small>
      </div>

      <div className={css.organizerRuleGroup}>
        <label htmlFor={`${fieldId}-organizer-exclude`} className={css.fieldLabel}>
          {t('organizerExcludeLabel')}
        </label>
        <div className={css.organizerSingleRow}>
          <Input
            id={`${fieldId}-organizer-exclude`}
            type="text"
            value={excludeInput}
            placeholder={t('organizerExcludePlaceholder')}
            disabled={!ready}
            onChange={handlers.onExcludeChange}
            onKeyDown={handlers.onExcludeKeyDown}
          />
          <Button
            size="sm"
            variant="outline"
            disabled={!ready || excludeInput.trim().length === 0}
            title={excludeInput.trim().length === 0 ? t('disabledHintEnterContentToAdd') : undefined}
            onClick={handlers.onAddExclude}
          >
            {t('organizerRuleAdd')}
          </Button>
        </div>
        <small className={css.hint}>{t('organizerExcludeHint')}</small>
        {activeDraft.excludePatterns.length === 0
          ? <small className={css.hint}>{t('organizerExcludeEmpty')}</small>
          : (
            <ul className={css.organizerRuleList} aria-label={t('organizerExcludeLabel')}>
              {activeDraft.excludePatterns.map(pattern => (
                <OrganizerRuleRemoveRow
                  key={pattern}
                  itemKey={pattern}
                  label={pattern}
                  code
                  ready={ready}
                  removeLabel={t('organizerRuleRemove')}
                  removeAriaLabel={t('organizerRemoveRuleAria', { item: pattern })}
                  onRemove={handlers.onRemoveExclude}
                />
              ))}
            </ul>
          )}
      </div>

      {([
        {
          idPrefix: 'ext',
          labelKey: 'organizerExtLabel',
          keyPlaceholderKey: 'organizerExtPlaceholder',
          hintKey: 'organizerExtHint',
          emptyKey: 'organizerExtEmpty',
          keyValue: extInput,
          onKeyChange: handlers.onExtKeyChange,
          categoryValue: extCategoryInput,
          onCategoryChange: handlers.onExtCategoryChange,
          onCategoryKeyDown: handlers.onExtCategoryKeyDown,
          rows: activeDraft.extensionRows.map(row => ({ key: row.ext, category: row.category })),
          onAdd: handlers.onAddExt,
          onRemove: handlers.onRemoveExt,
        },
        {
          idPrefix: 'kw',
          labelKey: 'organizerKeywordLabel',
          keyPlaceholderKey: 'organizerKeywordPlaceholder',
          hintKey: 'organizerKeywordHint',
          emptyKey: 'organizerKeywordEmpty',
          keyValue: keywordInput,
          onKeyChange: handlers.onKwKeyChange,
          categoryValue: keywordCategoryInput,
          onCategoryChange: handlers.onKwCategoryChange,
          onCategoryKeyDown: handlers.onKwCategoryKeyDown,
          rows: activeDraft.keywordRows.map(row => ({ key: row.keyword, category: row.category })),
          onAdd: handlers.onAddKw,
          onRemove: handlers.onRemoveKw,
        },
      ] as const).map((group) => {
        const addDisabled = !ready || group.keyValue.trim().length === 0 || group.categoryValue.trim().length === 0
        return (
          <div key={group.idPrefix} className={css.organizerRuleGroup}>
            <label htmlFor={`${fieldId}-organizer-${group.idPrefix}-key`} className={css.fieldLabel}>
              {t(group.labelKey)}
            </label>
            <div className={css.organizerPairRow}>
              <Input
                id={`${fieldId}-organizer-${group.idPrefix}-key`}
                type="text"
                value={group.keyValue}
                placeholder={t(group.keyPlaceholderKey)}
                aria-label={t(group.keyPlaceholderKey)}
                disabled={!ready}
                onChange={group.onKeyChange}
              />
              <Input
                id={`${fieldId}-organizer-${group.idPrefix}-category`}
                type="text"
                value={group.categoryValue}
                placeholder={t('organizerCategoryPlaceholder')}
                aria-label={t('organizerCategoryPlaceholder')}
                disabled={!ready}
                onChange={group.onCategoryChange}
                onKeyDown={group.onCategoryKeyDown}
              />
              <Button
                size="sm"
                variant="outline"
                disabled={addDisabled}
                title={addDisabled ? t('disabledHintEnterContentToAdd') : undefined}
                onClick={group.onAdd}
              >
                {t('organizerRuleAdd')}
              </Button>
            </div>
            <small className={css.hint}>{t(group.hintKey)}</small>
            {group.rows.length === 0
              ? <small className={css.hint}>{t(group.emptyKey)}</small>
              : (
                <ul className={css.organizerRuleList} aria-label={t(group.labelKey)}>
                  {group.rows.map((row) => {
                    const mappingText = t('organizerRuleMapping', { key: row.key, category: row.category })
                    return (
                      <OrganizerRuleRemoveRow
                        key={row.key}
                        itemKey={row.key}
                        label={mappingText}
                        ready={ready}
                        removeLabel={t('organizerRuleRemove')}
                        removeAriaLabel={t('organizerRemoveRuleAria', { item: mappingText })}
                        onRemove={group.onRemove}
                      />
                    )
                  })}
                </ul>
              )}
          </div>
        )
      })}

      {validationError !== null && (
        <p role="alert" className={css.feedback}>{t(validationError)}</p>
      )}

      <div className={css.toolbar}>
        <Button
          size="sm"
          variant="primary"
          disabled={!ready || !isDirty}
          title={!isDirty ? t('disabledHintModifyRulesToSave') : undefined}
          onClick={handlers.onSaveRulesClick}
        >
          {t('organizerRulesSave')}
        </Button>
        {isDirty && (
          <Button
            size="sm"
            variant="outline"
            disabled={!ready}
            onClick={handlers.onResetRulesClick}
          >
            {t('organizerRulesReset')}
          </Button>
        )}
      </div>

      {saveStatus === 'saved' && (
        <p role="status" className={css.feedback}>{t('organizerRulesSaved')}</p>
      )}
      {saveStatus === 'error' && (
        <p role="alert" className={css.feedback}>
          {t('organizerRulesSaveFailed')}
          {sanitizedFailureDetail !== null && (
            <span data-pet-organizer-failure-detail=""> {sanitizedFailureDetail}</span>
          )}
        </p>
      )}

      <div className={css.organizerPreviewBox} data-pet-organizer-preview="">
        <span className={css.fieldLabel}>{t('organizerPreviewTitle')}</span>
        <small className={css.hint}>{t('organizerPreviewHint')}</small>
        <label htmlFor={`${fieldId}-organizer-preview-paths`} className={css.field}>
          <span className={css.fieldLabel}>{t('organizerPreviewPathsLabel')}</span>
          <textarea
            id={`${fieldId}-organizer-preview-paths`}
            className={css.greetingInput}
            rows={3}
            value={previewInput}
            placeholder={t('organizerPreviewPathsPlaceholder')}
            disabled={!ready || previewBusy || applyBusy || !canPreview}
            onChange={(event) => {
              const nextValue = event.target.value
              setPreviewInput(nextValue)
              if (nextValue.trim().length === 0) {
                setPreviewPlan(null)
                setPreviewSnapshot(null)
                setPreviewEmpty(false)
                setPreviewError(null)
              }
              if (previewValidationError !== null) setPreviewValidationError(null)
            }}
          />
        </label>
        <div className={css.toolbar}>
          <Button
            size="sm"
            variant="outline"
            disabled={!ready || previewBusy || applyBusy || !canPreview || parsedPreviewPaths.length === 0}
            title={
              !canPreview
                ? t('disabledHintDesktopOnly')
                : parsedPreviewPaths.length === 0
                  ? t('disabledHintEnterPathsToPreview')
                  : undefined
            }
            onClick={handlers.onPreviewClick}
          >
            {t(previewBusy ? 'organizerPreviewRunning' : 'organizerPreviewRun')}
          </Button>
        </div>
        {!canPreview && (
          <small className={css.hint}>{t('organizerPreviewUnavailable')}</small>
        )}
        {previewValidationError !== null && (
          <p role="alert" className={css.feedback}>{t(previewValidationError)}</p>
        )}
        {previewError !== null && (
          <p role="alert" className={css.feedback}>
            {t('organizerPreviewFailed')}{previewError !== t('organizerPreviewFailed') ? ` ${previewError}` : ''}
          </p>
        )}
        {previewEmpty && (
          <p role="status" className={css.hint}>{t('organizerPreviewEmpty')}</p>
        )}
        {previewPlan !== null && previewPlan.totalCount > 0 && (
          <PetOrganizerPreviewCard
            key={previewGeneration}
            plan={previewPlan}
            ready={ready}
            t={t}
            onApply={onApplyPreview}
            onUndoEntry={onUndoPreviewEntry}
            onBusyChange={setApplyBusy}
            onCancel={handlers.onCancelPreview}
          />
        )}
      </div>
    </div>
  )
}
