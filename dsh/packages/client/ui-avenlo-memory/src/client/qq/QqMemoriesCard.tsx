import type React from 'react'
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import { Button, Input, SegmentedControl } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { useAvenloVirtualizer } from '@deepseek-ai/dsh-client-ui-avenlo-kit/client'
import { HomeCard } from '../HomeCard.tsx'
import lifeCss from '../LifestylePanels.module.css'
import { createQqTranslator, translateQqErrorCode, type QqLocale } from './locales.ts'
import {
  createQqMemoriesTranslator,
  translateExtractMemoryReason,
  type QqMemoryScopeFilter,
} from './locales/proactive.ts'
import { formatSurfWatchTime } from './locales/surf.ts'
import type {
  QqCompanionUiRemote,
  QqConversationSummary,
  QqLearnedMemoryItem,
} from './qq-contract.ts'
import qqCss from './QqCompanionPane.module.css'
import memCss from './QqMemoriesCard.module.css'
import proCss from './QqProactiveAndMemories.module.css'

const MEMORY_VIRTUAL_THRESHOLD = 30
const MEMORY_ROW_ESTIMATE_PX = 84
const MEMORY_VIEWPORT_HEIGHT_PX = 480

interface VirtualPosition {
  readonly index: number
  readonly start: number
}

/** Preserve the saved text and separate known transport markers only for display. */
function memoryDisplay(content: string) {
  const assistant = /^\[assistant\]\s*/iu.test(content)
  const body = assistant ? content.replace(/^\[assistant\]\s*/iu, '') : content
  const voice = /^\[(?:voice|语音转文字)[:：]\s*([\s\S]*)\]$/iu.exec(body)
  const text = voice?.[1] ?? (assistant ? body.replace(/<(voice|spoken)>([\s\S]*?)<\/\1>/giu, '$2') : body)
  return { assistant, voice: voice !== null || text !== body, text: text.trim() || content }
}

const SCOPE_FILTERS: readonly QqMemoryScopeFilter[] = ['all', 'owner_main', 'social_dm', 'social_group']

interface ExtractTargetOption {
  readonly scopeKey: string
  readonly displayName: string
  readonly scopeType: 'owner_main' | 'social_dm' | 'social_group'
}

function SelectChevron(): React.JSX.Element {
  return (
    <svg
      className={proCss.selectChevron}
      width={12}
      height={12}
      viewBox="0 0 12 12"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M3 4.5 6 7.5 9 4.5" />
    </svg>
  )
}

function inferScopeType(convo: QqConversationSummary): 'owner_main' | 'social_dm' | 'social_group' {
  if (convo.scopeKey === 'owner_main' || convo.isOwner === true) return 'owner_main'
  return convo.targetType === 'group' ? 'social_group' : 'social_dm'
}

/** Props accepted by `QqMemoriesCard`. */
export interface QqMemoriesCardProps {
  readonly remote?: QqCompanionUiRemote | undefined
  readonly locale: QqLocale
}

/**
 * Render the QQ learned memories & impressions card inside Activity & Friends with search,
 * scope filter, on-demand memory extraction from conversations, desktop Memory Book bridge readout, and delete.
 * @param props - Optional `avenloQq` Remote bridge and active UI locale.
 * @returns Flush `HomeCard` for QQ learned memories.
 */
export function QqMemoriesCard(props: QqMemoriesCardProps): React.JSX.Element {
  const { remote, locale } = props
  const copy = createQqMemoriesTranslator(locale)
  const t = createQqTranslator(locale)
  const [showAll, setShowAll] = useState(false)
  const extractSelectId = useId()
  const scopeFilterId = useId()

  const [loading, setLoading] = useState(Boolean(remote))
  const [memories, setMemories] = useState<readonly QqLearnedMemoryItem[]>([])
  const [conversations, setConversations] = useState<readonly QqConversationSummary[]>([])
  const [searchQuery, setSearchQuery] = useState('')
  const [scopeFilter, setScopeFilter] = useState<QqMemoryScopeFilter>('all')
  const [extractScopeKey, setExtractScopeKey] = useState('owner_main')
  const [extracting, setExtracting] = useState(false)
  const [deletingIds, setDeletingIds] = useState<ReadonlySet<number>>(() => new Set())
  const [statusNotice, setStatusNotice] = useState<{
    readonly tone: 'success' | 'warning'
    readonly text: string
  } | null>(null)
  const [errorText, setErrorText] = useState<string | null>(null)

  const loadSeqRef = useRef(0)
  const extractingRef = useRef(false)
  const deletingIdsRef = useRef<Set<number>>(new Set())
  const mountedRef = useRef(true)
  const memoryScrollRef = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false }
  }, [])

  const loadMemories = useCallback(async (includeConversations: boolean): Promise<boolean> => {
    if (!remote) return false
    const seq = ++loadSeqRef.current
    try {
      const [memRes, convoRes] = await Promise.all([
        remote.listQqMemories(),
        includeConversations ? remote.listConversations() : Promise.resolve(null),
      ])
      if (!mountedRef.current || seq !== loadSeqRef.current) return false
      if (memRes.ok) {
        setMemories(memRes.value)
        setErrorText(null)
      } else {
        setErrorText(translateQqErrorCode(memRes.message || memRes.code, locale))
      }
      if (convoRes && convoRes.ok) {
        setConversations(convoRes.value)
      }
      setLoading(false)
      return memRes.ok
    } catch (err) {
      if (!mountedRef.current || seq !== loadSeqRef.current) return false
      setErrorText(translateQqErrorCode(err instanceof Error ? err.message : 'qq.err.memories_load_failed', locale))
      setLoading(false)
      return false
    }
  }, [remote, locale])

  useEffect(() => {
    if (!remote) {
      setLoading(false)
      return
    }
    setLoading(true)
    void loadMemories(true)
  }, [remote, loadMemories])

  const extractOptions = useMemo<readonly ExtractTargetOption[]>(() => {
    const byKey = new Map<string, ExtractTargetOption>()
    byKey.set('owner_main', {
      scopeKey: 'owner_main',
      displayName: copy.ownerDefaultName,
      scopeType: 'owner_main',
    })
    for (const convo of conversations) {
      byKey.set(convo.scopeKey, {
        scopeKey: convo.scopeKey,
        displayName: convo.displayName,
        scopeType: inferScopeType(convo),
      })
    }
    for (const mem of memories) {
      if (!byKey.has(mem.scopeKey)) {
        byKey.set(mem.scopeKey, {
          scopeKey: mem.scopeKey,
          displayName: mem.displayName,
          scopeType: mem.scopeType,
        })
      }
    }
    return [...byKey.values()]
  }, [conversations, memories, copy.ownerDefaultName])

  const counts = useMemo<Readonly<Record<QqMemoryScopeFilter, number>>>(() => ({
    all: memories.length,
    owner_main: memories.filter(m => m.scopeType === 'owner_main').length,
    social_dm: memories.filter(m => m.scopeType === 'social_dm').length,
    social_group: memories.filter(m => m.scopeType === 'social_group').length,
  }), [memories])

  const trimmedQuery = searchQuery.trim().toLowerCase()
  const filteredMemories = useMemo(() => memories.filter((item) => {
    if (scopeFilter !== 'all' && item.scopeType !== scopeFilter) return false
    if (!trimmedQuery) return true
    const inContent = item.content.toLowerCase().includes(trimmedQuery)
    const inName = item.displayName.toLowerCase().includes(trimmedQuery)
    const inTags = item.tags.some(tag => tag.toLowerCase().includes(trimmedQuery))
    return inContent || inName || inTags
  }), [memories, scopeFilter, trimmedQuery])

  const isFiltered = scopeFilter !== 'all' || trimmedQuery.length > 0

  const getMemoryScrollElement = useCallback(() => memoryScrollRef.current, [])
  const estimateMemorySize = useCallback(() => MEMORY_ROW_ESTIMATE_PX, [])
  const memoryVirtualizer = useAvenloVirtualizer({
    count: showAll ? filteredMemories.length : 0,
    getScrollElement: getMemoryScrollElement,
    estimateSize: estimateMemorySize,
    threshold: MEMORY_VIRTUAL_THRESHOLD,
    overscan: 6,
    initialViewportHeight: MEMORY_VIEWPORT_HEIGHT_PX,
  })
  const rawMeasureMemoryRow = memoryVirtualizer.measureElement
  const measureMemoryRow = useCallback((node: Element | null): void => {
    if (node !== null && node.getBoundingClientRect().height <= 0) return
    rawMeasureMemoryRow(node)
  }, [rawMeasureMemoryRow])

  const handleExtract = useCallback((): void => {
    if (!remote || extractingRef.current || !extractScopeKey) return
    extractingRef.current = true
    setExtracting(true)
    setErrorText(null)
    const isMounted = (): boolean => mountedRef.current
    void remote.extractQqMemoriesNow({ scopeKey: extractScopeKey })
      .then(async (res) => {
        if (!isMounted()) return
        if (!res.ok) {
          setStatusNotice(null)
          setErrorText(translateQqErrorCode(res.message || res.code, locale))
          return
        }
        const refreshed = await loadMemories(false)
        if (!isMounted()) return
        if (!refreshed && res.value.items.length > 0) {
          setMemories((prev) => {
            const seen = new Set(prev.map(item => item.id))
            const fresh = res.value.items.filter(item => !seen.has(item.id))
            return [...fresh, ...prev]
          })
        }
        if (res.value.extracted > 0) {
          setStatusNotice({ tone: 'success', text: copy.extractSuccessStatus(res.value.extracted) })
        } else {
          setStatusNotice({
            tone: 'warning',
            text: copy.extractSkippedStatus(translateExtractMemoryReason(res.value.reason, locale)),
          })
        }
      })
      .catch((err: unknown) => {
        if (!mountedRef.current) return
        setStatusNotice(null)
        setErrorText(translateQqErrorCode(err instanceof Error ? err.message : 'qq.err.memories_extract_failed', locale))
      })
      .finally(() => {
        extractingRef.current = false
        if (mountedRef.current) setExtracting(false)
      })
  }, [copy, extractScopeKey, loadMemories, locale, remote])

  const handleDelete = useCallback((item: QqLearnedMemoryItem): void => {
    if (!remote || deletingIdsRef.current.has(item.id)) return
    deletingIdsRef.current.add(item.id)
    setDeletingIds(new Set(deletingIdsRef.current))
    setErrorText(null)
    void remote.deleteQqMemory({ id: item.id })
      .then((res) => {
        if (!mountedRef.current) return
        if (res.ok && res.value.deleted) {
          setMemories(prev => prev.filter(row => row.id !== item.id))
          setStatusNotice({ tone: 'success', text: copy.deleteSuccessStatus })
        } else if (res.ok) {
          setStatusNotice(null)
          setErrorText(copy.deleteNotFoundError)
        } else {
          setStatusNotice(null)
          setErrorText(translateQqErrorCode(res.message || res.code, locale))
        }
      })
      .catch((err: unknown) => {
        if (!mountedRef.current) return
        setStatusNotice(null)
        setErrorText(translateQqErrorCode(err instanceof Error ? err.message : 'qq.err.memories_delete_failed', locale))
      })
      .finally(() => {
        deletingIdsRef.current.delete(item.id)
        if (mountedRef.current) setDeletingIds(new Set(deletingIdsRef.current))
      })
  }, [copy.deleteNotFoundError, copy.deleteSuccessStatus, locale, remote])

  const handleSearchChange = useCallback((event: React.ChangeEvent<HTMLInputElement>) => {
    setSearchQuery(event.currentTarget.value)
    setShowAll(false)
  }, [])
  const handleScopeFilterChange = useCallback((next: QqMemoryScopeFilter) => {
    setScopeFilter(next)
    setShowAll(false)
  }, [])
  const handleClearFilters = useCallback(() => {
    setSearchQuery('')
    setScopeFilter('all')
  }, [])
  const handleDeleteClick = useCallback((event: React.MouseEvent<HTMLButtonElement>) => {
    const rawId = event.currentTarget.dataset.memoryId
    if (rawId === undefined) return
    const item = filteredMemories.find(row => String(row.id) === rawId)
    if (item !== undefined) handleDelete(item)
  }, [filteredMemories, handleDelete])
  const handleToggleShowAll = useCallback(() => { setShowAll(prev => !prev) }, [])

  const renderMemoryRow = (
    item: QqLearnedMemoryItem,
    virtualRow?: VirtualPosition,
  ): React.JSX.Element => {
    const display = memoryDisplay(item.content)
    const busy = deletingIds.has(item.id)
    const createdText = formatSurfWatchTime(item.createdAtMs)
    const rowClassName = virtualRow !== undefined
      ? `${proCss.memoryRow ?? ''} ${memCss.memoryVirtualRow ?? ''}`
      : proCss.memoryRow
    let dataLast: 'true' | 'false' | undefined
    if (virtualRow !== undefined) {
      dataLast = virtualRow.index === filteredMemories.length - 1 ? 'true' : 'false'
    }
    return (
      <li
        key={item.id}
        className={rowClassName}
        data-index={virtualRow?.index}
        data-last={dataLast}
        ref={virtualRow !== undefined ? measureMemoryRow : undefined}
        style={virtualRow !== undefined ? { transform: `translateY(${String(virtualRow.start)}px)` } : undefined}
      >
        <div className={proCss.memoryBody}>
          <p className={proCss.memoryContent}>{display.text}</p>
          <div className={proCss.memoryDotMeta}>
            {display.assistant && <span>{copy.assistantLabel}</span>}
            {display.voice && <span>{copy.voiceLabel}</span>}
            <span>{copy.scopeTargetMeta(item.displayName, item.scopeType)}</span>
            {createdText && <span>{createdText}</span>}
            {item.bridgedToCore && (
              <span className={proCss.bridgedInk}>{copy.bridgedToCoreLabel}</span>
            )}
          </div>
        </div>
        {remote && (
          <Button
            size="sm"
            variant="outline"
            disabled={busy}
            data-memory-id={String(item.id)}
            onClick={handleDeleteClick}
          >
            {busy ? copy.deletingButton : copy.deleteButton}
          </Button>
        )}
      </li>
    )
  }

  let memoryListBody: React.JSX.Element
  if (loading) {
    memoryListBody = (
      <div className={proCss.emptyBlock}>
        <p className={lifeCss.note}>{copy.loadingNote}</p>
      </div>
    )
  } else if (filteredMemories.length === 0) {
    memoryListBody = (
      <div className={proCss.emptyBlock}>
        {memories.length === 0 ? (
          <>
            <span className={proCss.emptyTitle}>{copy.emptyTitle}</span>
            <p className={lifeCss.note}>{copy.emptyBody}</p>
          </>
        ) : (
          <>
            <p className={lifeCss.note}>{copy.emptyFilteredBody}</p>
            <Button
              size="sm"
              variant="outline"
              onClick={handleClearFilters}
            >
              {copy.clearFilterButton}
            </Button>
          </>
        )}
      </div>
    )
  } else if (memoryVirtualizer.enabled) {
    memoryListBody = (
      <div ref={memoryScrollRef} className={memCss.memoryScroll}>
        <ul
          className={memCss.memoryVirtualList}
          aria-label={copy.listAria}
          style={{ height: memoryVirtualizer.totalSize }}
        >
          {memoryVirtualizer.virtualItems.map((virtualRow) => {
            const item = filteredMemories[virtualRow.index]
            if (!item) return null
            return renderMemoryRow(item, virtualRow)
          })}
        </ul>
      </div>
    )
  } else {
    const visibleItems = showAll ? filteredMemories : filteredMemories.slice(0, 6)
    memoryListBody = (
      <ul className={proCss.memoryList} aria-label={copy.listAria}>
        {visibleItems.map(item => renderMemoryRow(item))}
      </ul>
    )
  }

  return (
    <HomeCard
      title={copy.cardTitle}
      extra={(
        <span className={qqCss.statusReadout} data-tone="info">
          {copy.countReadout(memories.length, filteredMemories.length, isFiltered)}
        </span>
      )}
    >
      <div role="search" className={proCss.memoryToolbar}>
        <div className={proCss.memoryFilterRow}>
          <Input
            type="search"
            className={proCss.searchInput ?? ''}
            aria-label={copy.searchLabel}
            placeholder={copy.searchPlaceholder}
            value={searchQuery}
            onChange={handleSearchChange}
          />
          <div className={proCss.scopeFilterWrap}>
            <SegmentedControl<QqMemoryScopeFilter>
              id={scopeFilterId}
              label={copy.scopeFilterAria}
              value={scopeFilter}
              options={SCOPE_FILTERS.map(filter => ({
                value: filter,
                label: copy.scopeFilterLabel(filter, counts[filter]),
              }))}
              onChange={handleScopeFilterChange}
              className={proCss.scopeFilterControl}
            />
          </div>
        </div>

        {remote && (
          <div className={proCss.extractBar}>
            <div className={proCss.extractScopeField}>
              <label htmlFor={extractSelectId} className={proCss.extractScopeLabel}>
                {copy.extractScopeLabel}
              </label>
              <span className={proCss.selectWrap}>
                <select
                  id={extractSelectId}
                  className={proCss.nativeSelect}
                  value={extractScopeKey}
                  disabled={extracting}
                  onChange={(event) => { setExtractScopeKey(event.currentTarget.value) }}
                >
                  {extractOptions.map(opt => (
                    <option key={opt.scopeKey} value={opt.scopeKey}>
                      {copy.extractOptionLabel(opt.displayName, opt.scopeType)}
                    </option>
                  ))}
                </select>
                <SelectChevron />
              </span>
            </div>
            <Button
              size="sm"
              variant="outline"
              disabled={extracting || !extractScopeKey}
              onClick={handleExtract}
            >
              {extracting ? copy.extractingButton : copy.extractButton}
            </Button>
          </div>
        )}
      </div>

      {statusNotice && (
        <p role="status" className={proCss.inlineReceipt} data-tone={statusNotice.tone}>
          {statusNotice.text}
        </p>
      )}
      {errorText && (
        <p role="alert" className={qqCss.errorCallout}>{errorText}</p>
      )}

      {memoryListBody}
      {filteredMemories.length > 6 && (
        <div className={qqCss.moreRow}>
          <Button variant="ghost" size="sm" aria-expanded={showAll} onClick={handleToggleShowAll}>
            {showAll ? t.collapseList : t.expandList(filteredMemories.length - 6)}
          </Button>
        </div>
      )}
    </HomeCard>
  )
}
