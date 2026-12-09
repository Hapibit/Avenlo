/** Custom desktop file organizer rules editor (exclusions, extension/keyword overrides) and dry-run preview panel. */
import { useEffect, useMemo, useRef, useState } from 'react'
import { Button, Input } from '@deepseek-ai/dsh-client-ui-primitives'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
import type {
  PetOrganizePreviewItem,
  PetOrganizeSkipReason,
  PetOrganizeUserRules,
} from '@deepseek-ai/dsh-avenlo-pet/types'
import type { NS, PetKey } from './locales.ts'
import { usePetDraft } from './PetAppearanceSection.tsx'
import type { PetPageInjected } from './types.ts'
import css from './PetPage.module.css'

const MAX_RULES_PER_COLLECTION = 64
const MAX_PATTERN_LENGTH = 128
const MAX_KEYWORD_LENGTH = 64
const MAX_EXTENSION_LENGTH = 24
const MAX_CATEGORY_LENGTH = 48
const MAX_PREVIEW_PATHS = 200
const WINDOWS_RESERVED_NAME_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu
const VALID_EXTENSION_BARE_RE = /^[a-z0-9][a-z0-9_+-]*$/u
const ILLEGAL_CATEGORY_CHARS_RE = /[<>:"/\\|?*]/u

const SKIP_REASON_KEYS: Readonly<Record<PetOrganizeSkipReason, PetKey>> = {
  restricted: 'organizerSkipReasonRestricted',
  'excluded-by-rule': 'organizerSkipReasonExcluded',
  missing: 'organizerSkipReasonMissing',
  'not-a-file': 'organizerSkipReasonNotAFile',
  'too-large': 'organizerSkipReasonTooLarge',
  'already-in-warehouse': 'organizerSkipReasonAlreadyInWarehouse',
  transient: 'organizerSkipReasonTransient',
  'invalid-path': 'organizerSkipReasonInvalidPath',
}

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

function isComposingKey(event: React.KeyboardEvent): boolean {
  return event.nativeEvent.isComposing || Reflect.get(event.nativeEvent, 'keyCode') === 229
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
}: PetOrganizerRulesSectionProps): React.JSX.Element {
  const savedDraft = useMemo(() => draftFromSaved(savedRules), [savedRules])
  const [rulesDraft, setRulesDraft] = usePetDraft<OrganizerRulesDraft | null>(petId, null)
  const [excludeInput, setExcludeInput] = usePetDraft<string>(petId, '')
  const [extInput, setExtInput] = usePetDraft<string>(petId, '')
  const [extCategoryInput, setExtCategoryInput] = usePetDraft<string>(petId, '')
  const [keywordInput, setKeywordInput] = usePetDraft<string>(petId, '')
  const [keywordCategoryInput, setKeywordCategoryInput] = usePetDraft<string>(petId, '')
  const [previewInput, setPreviewInput] = usePetDraft<string>(petId, '')
  const [previewItems, setPreviewItems] = usePetDraft<readonly PetOrganizePreviewItem[] | null>(petId, null)

  const [validationError, setValidationError] = useState<PetKey | null>(null)
  const [saveStatus, setSaveStatus] = useState<'idle' | 'saved' | 'error'>('idle')
  const [previewBusy, setPreviewBusy] = useState(false)
  const [previewError, setPreviewError] = useState<string | null>(null)
  const [previewValidationError, setPreviewValidationError] = useState<PetKey | null>(null)

  const mountedRef = useRef(true)
  const previewAbortRef = useRef<AbortController | null>(null)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      previewAbortRef.current?.abort()
      previewAbortRef.current = null
    }
  }, [])

  useEffect(() => {
    previewAbortRef.current?.abort()
    previewAbortRef.current = null
    setValidationError(null)
    setSaveStatus('idle')
    setPreviewBusy(false)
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

  const handlePreview = async (): Promise<void> => {
    if (!ready || previewOrganizeFiles === undefined || parsedPreviewPaths.length === 0) return
    if (parsedPreviewPaths.length > MAX_PREVIEW_PATHS) {
      setPreviewValidationError('organizerPreviewTooManyPaths')
      return
    }
    previewAbortRef.current?.abort()
    const controller = new AbortController()
    previewAbortRef.current = controller
    setPreviewBusy(true)
    setPreviewError(null)
    setPreviewValidationError(null)
    try {
      const trimmedWarehouse = warehouseDir.trim()
      const items = await previewOrganizeFiles(
        {
          petId,
          paths: parsedPreviewPaths,
          ...(trimmedWarehouse.length > 0 ? { warehouseDir: trimmedWarehouse } : {}),
          rules: draftToUserRules(activeDraft),
        },
        controller.signal,
      )
      if (controller.signal.aborted || !mountedRef.current) return
      setPreviewItems(items)
    } catch (error) {
      if (controller.signal.aborted || !mountedRef.current) return
      setPreviewError(error instanceof Error ? error.message : String(error))
    } finally {
      if (previewAbortRef.current === controller) {
        previewAbortRef.current = null
      }
      if (mountedRef.current) {
        setPreviewBusy(false)
      }
    }
  }

  const moveCount = previewItems?.filter(item => item.action === 'move').length ?? 0
  const skipCount = previewItems?.filter(item => item.action === 'skip').length ?? 0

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
            onChange={(event) => { setExcludeInput(event.target.value) }}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && !isComposingKey(event)) {
                event.preventDefault()
                handleAddExclude()
              }
            }}
          />
          <Button
            size="sm"
            variant="outline"
            disabled={!ready || excludeInput.trim().length === 0}
            title={excludeInput.trim().length === 0 ? t('disabledHintEnterContentToAdd') : undefined}
            onClick={handleAddExclude}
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
                <li key={pattern} className={css.organizerRuleRow}>
                  <code className={css.organizerRuleText}>{pattern}</code>
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={!ready}
                    aria-label={t('organizerRemoveRuleAria', { item: pattern })}
                    onClick={() => { handleRemoveExclude(pattern) }}
                  >
                    {t('organizerRuleRemove')}
                  </Button>
                </li>
              ))}
            </ul>
          )}
      </div>

      <div className={css.organizerRuleGroup}>
        <label htmlFor={`${fieldId}-organizer-ext-key`} className={css.fieldLabel}>
          {t('organizerExtLabel')}
        </label>
        <div className={css.organizerPairRow}>
          <Input
            id={`${fieldId}-organizer-ext-key`}
            type="text"
            value={extInput}
            placeholder={t('organizerExtPlaceholder')}
            aria-label={t('organizerExtPlaceholder')}
            disabled={!ready}
            onChange={(event) => { setExtInput(event.target.value) }}
          />
          <Input
            id={`${fieldId}-organizer-ext-category`}
            type="text"
            value={extCategoryInput}
            placeholder={t('organizerCategoryPlaceholder')}
            aria-label={t('organizerCategoryPlaceholder')}
            disabled={!ready}
            onChange={(event) => { setExtCategoryInput(event.target.value) }}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && !isComposingKey(event)) {
                event.preventDefault()
                handleAddExtension()
              }
            }}
          />
          <Button
            size="sm"
            variant="outline"
            disabled={!ready || extInput.trim().length === 0 || extCategoryInput.trim().length === 0}
            title={(extInput.trim().length === 0 || extCategoryInput.trim().length === 0) ? t('disabledHintEnterContentToAdd') : undefined}
            onClick={handleAddExtension}
          >
            {t('organizerRuleAdd')}
          </Button>
        </div>
        <small className={css.hint}>{t('organizerExtHint')}</small>
        {activeDraft.extensionRows.length === 0
          ? <small className={css.hint}>{t('organizerExtEmpty')}</small>
          : (
            <ul className={css.organizerRuleList} aria-label={t('organizerExtLabel')}>
              {activeDraft.extensionRows.map((row) => {
                const mappingText = t('organizerRuleMapping', { key: row.ext, category: row.category })
                return (
                  <li key={row.ext} className={css.organizerRuleRow}>
                    <span className={css.organizerRuleText}>{mappingText}</span>
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={!ready}
                      aria-label={t('organizerRemoveRuleAria', { item: mappingText })}
                      onClick={() => { handleRemoveExtension(row.ext) }}
                    >
                      {t('organizerRuleRemove')}
                    </Button>
                  </li>
                )
              })}
            </ul>
          )}
      </div>

      <div className={css.organizerRuleGroup}>
        <label htmlFor={`${fieldId}-organizer-kw-key`} className={css.fieldLabel}>
          {t('organizerKeywordLabel')}
        </label>
        <div className={css.organizerPairRow}>
          <Input
            id={`${fieldId}-organizer-kw-key`}
            type="text"
            value={keywordInput}
            placeholder={t('organizerKeywordPlaceholder')}
            aria-label={t('organizerKeywordPlaceholder')}
            disabled={!ready}
            onChange={(event) => { setKeywordInput(event.target.value) }}
          />
          <Input
            id={`${fieldId}-organizer-kw-category`}
            type="text"
            value={keywordCategoryInput}
            placeholder={t('organizerCategoryPlaceholder')}
            aria-label={t('organizerCategoryPlaceholder')}
            disabled={!ready}
            onChange={(event) => { setKeywordCategoryInput(event.target.value) }}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && !isComposingKey(event)) {
                event.preventDefault()
                handleAddKeyword()
              }
            }}
          />
          <Button
            size="sm"
            variant="outline"
            disabled={!ready || keywordInput.trim().length === 0 || keywordCategoryInput.trim().length === 0}
            title={(keywordInput.trim().length === 0 || keywordCategoryInput.trim().length === 0) ? t('disabledHintEnterContentToAdd') : undefined}
            onClick={handleAddKeyword}
          >
            {t('organizerRuleAdd')}
          </Button>
        </div>
        <small className={css.hint}>{t('organizerKeywordHint')}</small>
        {activeDraft.keywordRows.length === 0
          ? <small className={css.hint}>{t('organizerKeywordEmpty')}</small>
          : (
            <ul className={css.organizerRuleList} aria-label={t('organizerKeywordLabel')}>
              {activeDraft.keywordRows.map((row) => {
                const mappingText = t('organizerRuleMapping', { key: row.keyword, category: row.category })
                return (
                  <li key={row.keyword} className={css.organizerRuleRow}>
                    <span className={css.organizerRuleText}>{mappingText}</span>
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={!ready}
                      aria-label={t('organizerRemoveRuleAria', { item: mappingText })}
                      onClick={() => { handleRemoveKeyword(row.keyword) }}
                    >
                      {t('organizerRuleRemove')}
                    </Button>
                  </li>
                )
              })}
            </ul>
          )}
      </div>

      {validationError !== null && (
        <p role="alert" className={css.feedback}>{t(validationError)}</p>
      )}

      <div className={css.toolbar}>
        <Button
          size="sm"
          variant="primary"
          disabled={!ready || !isDirty}
          title={!isDirty ? t('disabledHintModifyRulesToSave') : undefined}
          onClick={() => { void handleSaveRules() }}
        >
          {t('organizerRulesSave')}
        </Button>
        {isDirty && (
          <Button
            size="sm"
            variant="outline"
            disabled={!ready}
            onClick={() => {
              setRulesDraft(null)
              setValidationError(null)
              setSaveStatus('idle')
            }}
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
          {failureDetail !== undefined && failureDetail !== null && (
            <span data-pet-organizer-failure-detail=""> {failureDetail}</span>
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
            disabled={!ready || previewBusy || previewOrganizeFiles === undefined}
            onChange={(event) => {
              setPreviewInput(event.target.value)
              if (previewValidationError !== null) setPreviewValidationError(null)
            }}
          />
        </label>
        <div className={css.toolbar}>
          <Button
            size="sm"
            variant="outline"
            disabled={!ready || previewBusy || previewOrganizeFiles === undefined || parsedPreviewPaths.length === 0}
            title={
              previewOrganizeFiles === undefined
                ? t('disabledHintDesktopOnly')
                : parsedPreviewPaths.length === 0
                  ? t('disabledHintEnterPathsToPreview')
                  : undefined
            }
            onClick={() => { void handlePreview() }}
          >
            {t(previewBusy ? 'organizerPreviewRunning' : 'organizerPreviewRun')}
          </Button>
        </div>
        {previewOrganizeFiles === undefined && (
          <small className={css.hint}>{t('organizerPreviewUnavailable')}</small>
        )}
        {previewValidationError !== null && (
          <p role="alert" className={css.feedback}>{t(previewValidationError)}</p>
        )}
        {previewError !== null && (
          <p role="alert" className={css.feedback}>{t('organizerPreviewFailed')} {previewError}</p>
        )}
        {previewItems !== null && previewItems.length === 0 && (
          <p role="status" className={css.hint}>{t('organizerPreviewEmpty')}</p>
        )}
        {previewItems !== null && previewItems.length > 0 && (
          <>
            <p role="status" className={css.hint}>
              {t('organizerPreviewSummary', {
                total: previewItems.length,
                moveCount,
                skipCount,
              })}
            </p>
            <ul className={css.organizerPreviewList} aria-label={t('organizerPreviewTitle')}>
              {previewItems.map((item, index) => (
                <li
                  key={`${item.action}:${item.sourcePath}:${String(index)}`}
                  className={css.organizerPreviewItem}
                  data-preview-action={item.action}
                >
                  <div className={css.organizerPreviewHead}>
                    <span className={item.action === 'move' ? css.organizerBadgeMove : css.organizerBadgeSkip}>
                      {t(item.action === 'move' ? 'organizerPreviewActionMove' : 'organizerPreviewActionSkip')}
                    </span>
                    {item.action === 'move' && item.matchedCustomRule && (
                      <span className={css.organizerBadgeCustom}>{t('organizerPreviewCustomRuleBadge')}</span>
                    )}
                    {item.action === 'skip' && (
                      <span className={css.organizerPreviewMeta}>{t(SKIP_REASON_KEYS[item.reason])}</span>
                    )}
                  </div>
                  <code className={css.organizerPath}>{item.sourcePath}</code>
                  {item.action === 'move'
                    ? (
                      <>
                        <span className={css.organizerPreviewMeta}>
                          {t('organizerPreviewTargetCategory', { category: item.targetCategory })}
                        </span>
                        <code className={css.organizerPath}>
                          {t('organizerPreviewPlannedDest', { path: item.plannedDestPath })}
                        </code>
                        <small className={css.hint}>{item.reason}</small>
                      </>
                    )
                    : (
                      item.detail.trim().length > 0 && <small className={css.hint}>{item.detail}</small>
                    )}
                </li>
              ))}
            </ul>
          </>
        )}
      </div>
    </div>
  )
}
