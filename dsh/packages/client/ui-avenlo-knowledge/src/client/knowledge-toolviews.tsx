/** Chat `tool.call.toolview` cards for `avenlo_kb_status`, `avenlo_kb_sync`, `avenlo_kb_search`, `avenlo_kb_read`, `avenlo_kb_outline`. */
import { memo, type ComponentType } from 'react'
import type { OpenFileOptions, UseDisclosure } from '@deepseek-ai/dsh-client-ui-chat/client'
import {
  AvenloKeyValueCard,
  AvenloToolRow,
  isPlainRecord,
  truncateInline,
  type AvenloKeyValueField,
  type AvenloKeyValueListItem,
} from '@deepseek-ai/dsh-client-ui-avenlo-kit/client'
import {
  IconDeliverDocRegular,
  IconFlatListOutlineRegular,
  IconInfoOutlineRegular,
  IconRefreshOutlineRegular,
  IconSearchOutlineRegular,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots/client'
import css from './KnowledgeToolViews.module.css'
import type { KNOWLEDGE_TOOLVIEW_NS, KnowledgeToolviewKey } from './knowledge-toolview-locales.ts'
import {
  collectDiagnosticItems,
  extractSafeToolError,
  finiteInt,
  formatKnowledgeLocator,
  formatKnowledgeSyncClock,
  knowledgeStatusPillLabel,
  nonEmptyString,
  positiveInt,
  readToolArgsObject,
  readToolArgString,
  readToolResultPayload,
  resolveKnowledgeToolStatus,
  sanitizeToolMultiline,
  sanitizeToolText,
  type KnowledgeToolPhaseProps,
} from './knowledge-toolview-model.ts'

/** Props passed to every Avenlo knowledge `tool.call.toolview` card. */
export type KnowledgeToolViewProps = KnowledgeToolPhaseProps & PropsLocale<typeof KNOWLEDGE_TOOLVIEW_NS> & {
  readonly useDisclosure: UseDisclosure
  readonly callId: string
  readonly toolName: string
  readonly openFile?: ((path: string, options?: OpenFileOptions) => void) | undefined
  readonly inspect?: (() => void) | undefined
}

const ICON_STATUS = <IconInfoOutlineRegular size={14} />
const ICON_SYNC = <IconRefreshOutlineRegular size={14} />
const ICON_SEARCH = <IconSearchOutlineRegular size={14} />
const ICON_READ = <IconDeliverDocRegular size={14} />
const ICON_OUTLINE = <IconFlatListOutlineRegular size={14} />
const MAX_CHANGED_ITEMS = 10
const MAX_SEARCH_HITS = 10
const MAX_OUTLINE_ITEMS = 24
const MAX_EXCERPT_CHARS = 420

/** Chat tool card for `avenlo_kb_status`. */
export const KnowledgeStatusToolView = memo(function KnowledgeStatusToolView(props: KnowledgeToolViewProps) {
  const { expanded, toggle } = props.useDisclosure()
  const status = resolveKnowledgeToolStatus(props)
  const payload = status === 'done' ? readToolResultPayload(props) : null
  const errorText = extractSafeToolError(props, status, props.t)
  const ragflow = isPlainRecord(payload?.ragflow) ? payload.ragflow : null
  const docs = finiteInt(ragflow?.parsedDocumentCount) ?? finiteInt(payload?.indexedFileCount)
  const chunks = finiteInt(payload?.totalChunks)
  const ocrCount = finiteInt(payload?.ocrRequiredCount)
    ?? (Array.isArray(payload?.ocrRequiredFiles) ? payload.ocrRequiredFiles.length : undefined)
  const errCount = finiteInt(payload?.errorCount)
    ?? (Array.isArray(payload?.errorFiles) ? payload.errorFiles.length : undefined)
  const summary = docs !== undefined && chunks !== undefined ? props.t('statusSummary', { docs, chunks }) : undefined
  const fields: AvenloKeyValueField[] = []
  if (payload !== null) {
    if (docs !== undefined) fields.push({ label: props.t('fieldDocs'), value: String(docs) })
    if (chunks !== undefined) fields.push({ label: props.t('fieldChunks'), value: String(chunks) })
    if (ocrCount !== undefined) fields.push({ label: props.t('fieldOcrPending'), value: String(ocrCount) })
    if (errCount !== undefined) fields.push({ label: props.t('fieldErrors'), value: String(errCount) })
    fields.push({ label: props.t('fieldLastSync'), value: formatKnowledgeSyncClock(payload.lastSyncedAt, props.t) })
  }
  const items: AvenloKeyValueListItem[] = payload === null
    ? []
    : [...collectDiagnosticItems(payload.ocrRequiredFiles, 'warn', 4), ...collectDiagnosticItems(payload.errorFiles, 'error', 4)]

  return (
    <AvenloKeyValueCard
      toolName={props.toolName}
      icon={ICON_STATUS}
      title={props.t('statusTitle')}
      summary={summary}
      status={status}
      statusLabel={knowledgeStatusPillLabel(status, props.t)}
      fields={fields}
      items={items}
      errorText={errorText}
      inspect={props.inspect}
      inspectLabel={props.inspect === undefined ? undefined : props.t('inspectLabel')}
      open={expanded}
      onToggle={toggle}
    />
  )
})

/** Chat tool card for `avenlo_kb_sync`. */
export const KnowledgeSyncToolView = memo(function KnowledgeSyncToolView(props: KnowledgeToolViewProps) {
  const { expanded, toggle } = props.useDisclosure()
  const status = resolveKnowledgeToolStatus(props)
  const payload = status === 'done' ? readToolResultPayload(props) : null
  const errorText = extractSafeToolError(props, status, props.t)
  const argsObj = readToolArgsObject(props)
  const argPaths = Array.isArray(argsObj?.paths)
    ? argsObj.paths.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
    : []
  const addedList = Array.isArray(payload?.added) ? payload.added.filter((v): v is string => typeof v === 'string') : []
  const updatedList = Array.isArray(payload?.updated) ? payload.updated.filter((v): v is string => typeof v === 'string') : []
  const removedList = Array.isArray(payload?.removed) ? payload.removed.filter((v): v is string => typeof v === 'string') : []
  const added = finiteInt(payload?.addedCount) ?? addedList.length
  const updated = finiteInt(payload?.updatedCount) ?? updatedList.length
  const removed = finiteInt(payload?.removedCount) ?? removedList.length
  const ocrCount = finiteInt(payload?.ocrRequiredCount)
    ?? (Array.isArray(payload?.ocrRequired) ? payload.ocrRequired.length : 0)
  const errCount = finiteInt(payload?.errorCount)
    ?? (Array.isArray(payload?.errors) ? payload.errors.length : 0)

  let summary: string | undefined
  if (payload !== null) {
    summary = props.t('syncDeltaSummary', { added, updated, removed })
  } else if (argPaths.length > 0) {
    const target = argPaths.length === 1 ? argPaths[0] : `${argPaths[0]} (+${String(argPaths.length - 1)})`
    summary = props.t('syncTargetPaths', { target: truncateInline(target ?? '', 48) })
  }

  const fields: AvenloKeyValueField[] = []
  if (payload !== null) {
    const docs = finiteInt(payload.indexedFileCount)
    const chunks = finiteInt(payload.totalChunks)
    if (docs !== undefined) fields.push({ label: props.t('fieldDocs'), value: String(docs) })
    if (chunks !== undefined) fields.push({ label: props.t('fieldChunks'), value: String(chunks) })
    fields.push({ label: props.t('fieldOcrPending'), value: String(ocrCount) })
    fields.push({ label: props.t('fieldErrors'), value: String(errCount) })
    fields.push({ label: props.t('fieldLastSync'), value: formatKnowledgeSyncClock(payload.syncedAt, props.t) })
  }

  const items: AvenloKeyValueListItem[] = []
  const pushPaths = (paths: readonly string[], tagKey: KnowledgeToolviewKey, tone: 'success' | 'neutral' | 'warn'): void => {
    for (const filePath of paths) {
      if (items.length >= MAX_CHANGED_ITEMS) break
      const clean = nonEmptyString(filePath)
      if (clean !== undefined) items.push({ title: clean, meta: props.t(tagKey), tone })
    }
  }
  pushPaths(addedList, 'syncAddedTag', 'success')
  pushPaths(updatedList, 'syncUpdatedTag', 'neutral')
  pushPaths(removedList, 'syncRemovedTag', 'warn')
  const overflow = added + updated + removed - items.length
  const note = payload !== null && overflow > 0 ? props.t('syncMoreFiles', { count: overflow }) : undefined

  return (
    <AvenloKeyValueCard
      toolName={props.toolName}
      icon={ICON_SYNC}
      title={props.t('syncTitle')}
      summary={summary}
      status={status}
      statusLabel={knowledgeStatusPillLabel(status, props.t)}
      fields={fields}
      items={items}
      note={note}
      errorText={errorText}
      inspect={props.inspect}
      inspectLabel={props.inspect === undefined ? undefined : props.t('inspectLabel')}
      open={expanded}
      onToggle={toggle}
    />
  )
})

/** Chat tool card for `avenlo_kb_search`. */
export const KnowledgeSearchToolView = memo(function KnowledgeSearchToolView(props: KnowledgeToolViewProps) {
  const { expanded, toggle } = props.useDisclosure()
  const status = resolveKnowledgeToolStatus(props)
  const payload = status === 'done' ? readToolResultPayload(props) : null
  const errorText = extractSafeToolError(props, status, props.t)
  const query = readToolArgString(props, 'query')
  const pathPrefix = readToolArgString(props, 'path_prefix', 'pathPrefix')
  const hits: { path: string; locator: string; startLine?: number; ocr: boolean; snippet?: string }[] = []
  if (Array.isArray(payload?.hits)) {
    for (const entry of payload.hits) {
      if (hits.length >= MAX_SEARCH_HITS || !isPlainRecord(entry)) continue
      const path = nonEmptyString(entry.path)
      if (path === undefined) continue
      const startLine = positiveInt(entry.startLine)
      const locator = formatKnowledgeLocator(props.t, {
        page: positiveInt(entry.page),
        endPage: positiveInt(entry.endPage),
        section: nonEmptyString(entry.section),
        startLine,
        endLine: positiveInt(entry.endLine),
      })
      const rawSnippet = nonEmptyString(entry.snippet)
      hits.push({
        path,
        locator,
        ...(startLine === undefined ? {} : { startLine }),
        ocr: entry.ocr === true,
        ...(rawSnippet === undefined ? {} : { snippet: truncateInline(sanitizeToolText(rawSnippet), 140) }),
      })
    }
  }
  const totalHits = finiteInt(payload?.totalHits) ?? hits.length
  const summaryParts: string[] = []
  if (query !== undefined) summaryParts.push(truncateInline(sanitizeToolText(query), 56))
  if (payload !== null) summaryParts.push(props.t('searchHitsSummary', { count: totalHits }))
  const expandable = payload !== null || errorText !== undefined

  return (
    <AvenloToolRow
      toolName={props.toolName}
      icon={ICON_SEARCH}
      title={props.t('searchTitle')}
      summary={summaryParts.length > 0 ? summaryParts.join(' · ') : undefined}
      status={status}
      statusLabel={knowledgeStatusPillLabel(status, props.t)}
      open={expandable && expanded}
      expandable={expandable}
      onToggle={toggle}
      inspect={props.inspect}
      inspectLabel={props.inspect === undefined ? undefined : props.t('inspectLabel')}
    >
      {pathPrefix !== undefined && (
        <p className={css.note}>{props.t('searchScopeNote', { prefix: truncateInline(pathPrefix, 80) })}</p>
      )}
      {payload?.sourceVerificationFailed === true && <p className={css.note}>{props.t('searchVerificationFailed')}</p>}
      {payload !== null && hits.length === 0 && <p className={css.note}>{props.t('searchNoHits')}</p>}
      {hits.length > 0 && (
        <ul className={css.list}>
          {hits.map((hit, index) => (
            <li key={`${hit.path}:${String(index)}`} className={css.hitRow}>
              <div className={css.hitHeader}>
                {props.openFile !== undefined ? (
                  <button
                    type="button"
                    className={css.pathButton}
                    aria-label={props.t('searchOpenFileAria', { path: hit.path })}
                    onClick={() => {
                      props.openFile?.(hit.path, hit.startLine === undefined ? undefined : { line: hit.startLine })
                    }}
                  >
                    {hit.path}
                  </button>
                ) : (
                  <span className={css.pathText}>{hit.path}</span>
                )}
                <span className={css.metaCluster}>
                  {hit.locator.length > 0 && <span className={css.metaText}>{hit.locator}</span>}
                  {hit.ocr && <span className={`${css.badge} ${css.badgeOcr}`}>{props.t('searchOcrBadge')}</span>}
                </span>
              </div>
              {hit.snippet !== undefined && hit.snippet.length > 0 && <p className={css.snippet}>{hit.snippet}</p>}
            </li>
          ))}
        </ul>
      )}
      {totalHits > hits.length && hits.length > 0 && (
        <p className={css.note}>{props.t('searchMoreHits', { shown: hits.length, total: totalHits })}</p>
      )}
      {errorText !== undefined && <div className={css.errorBox} role="alert">{errorText}</div>}
    </AvenloToolRow>
  )
})

/** Chat tool card for `avenlo_kb_read`. */
export const KnowledgeReadToolView = memo(function KnowledgeReadToolView(props: KnowledgeToolViewProps) {
  const { expanded, toggle } = props.useDisclosure()
  const status = resolveKnowledgeToolStatus(props)
  const payload = status === 'done' ? readToolResultPayload(props) : null
  const errorText = extractSafeToolError(props, status, props.t)
  const argsObj = readToolArgsObject(props)
  const docPath = nonEmptyString(payload?.path) ?? readToolArgString(props, 'path')
  const page = positiveInt(payload?.page) ?? positiveInt(argsObj?.page)
  const sheet = nonEmptyString(payload?.sheet) ?? nonEmptyString(argsObj?.sheet)
  const startLine = positiveInt(payload?.startLine) ?? positiveInt(argsObj?.start_line) ?? positiveInt(argsObj?.startLine)
  const endLine = positiveInt(payload?.endLine) ?? positiveInt(argsObj?.end_line) ?? positiveInt(argsObj?.endLine)
  const locator = formatKnowledgeLocator(props.t, { page, sheet, startLine, endLine })
  const verification = isPlainRecord(payload?.citationVerification) ? payload.citationVerification : null
  const claimVerified = typeof verification?.verified === 'boolean' ? verification.verified : undefined
  const excerpt = sanitizeToolMultiline(typeof payload?.content === 'string' ? payload.content : '', MAX_EXCERPT_CHARS)
  const visualHint = nonEmptyString(payload?.visualHint)
  const summaryParts = [docPath, locator].filter((part): part is string => part !== undefined && part.length > 0)
  const expandable = payload !== null || errorText !== undefined

  return (
    <AvenloToolRow
      toolName={props.toolName}
      icon={ICON_READ}
      title={props.t('readTitle')}
      summary={summaryParts.length > 0 ? summaryParts.join(' · ') : undefined}
      status={status}
      statusLabel={knowledgeStatusPillLabel(status, props.t)}
      open={expandable && expanded}
      expandable={expandable}
      onToggle={toggle}
      inspect={props.inspect}
      inspectLabel={props.inspect === undefined ? undefined : props.t('inspectLabel')}
    >
      {payload !== null && (
        <>
          <div className={css.readHeader}>
            {docPath !== undefined && (props.openFile !== undefined ? (
              <button
                type="button"
                className={css.pathButton}
                aria-label={props.t('searchOpenFileAria', { path: docPath })}
                onClick={() => {
                  props.openFile?.(docPath, startLine === undefined ? undefined : { line: startLine })
                }}
              >
                {docPath}
              </button>
            ) : (
              <span className={css.pathText}>{docPath}</span>
            ))}
            <span className={css.metaCluster}>
              {locator.length > 0 && <span className={css.metaText}>{locator}</span>}
              {payload.ocr === true && <span className={`${css.badge} ${css.badgeOcr}`}>{props.t('searchOcrBadge')}</span>}
              {claimVerified === true && (
                <span className={`${css.badge} ${css.badgeVerified}`}>{props.t('readClaimVerified')}</span>
              )}
              {claimVerified === false && (
                <span className={`${css.badge} ${css.badgeWarn}`}>{props.t('readClaimUnverified')}</span>
              )}
            </span>
          </div>
          {payload.stale === true && <p className={css.note}>{props.t('readStaleNotice')}</p>}
          {excerpt.text.length > 0 ? (
            <div className={css.excerpt}>{excerpt.text}</div>
          ) : (
            <p className={css.note}>{props.t('readExcerptEmpty')}</p>
          )}
          {(excerpt.truncated || payload.truncated === true) && <p className={css.note}>{props.t('readTruncatedHint')}</p>}
          {visualHint !== undefined && <p className={css.note}>{truncateInline(sanitizeToolText(visualHint), 140)}</p>}
        </>
      )}
      {errorText !== undefined && <div className={css.errorBox} role="alert">{errorText}</div>}
    </AvenloToolRow>
  )
})

/** Chat tool card for `avenlo_kb_outline`. */
export const KnowledgeOutlineToolView = memo(function KnowledgeOutlineToolView(props: KnowledgeToolViewProps) {
  const { expanded, toggle } = props.useDisclosure()
  const status = resolveKnowledgeToolStatus(props)
  const payload = status === 'done' ? readToolResultPayload(props) : null
  const errorText = extractSafeToolError(props, status, props.t)
  const docPath = nonEmptyString(payload?.path) ?? readToolArgString(props, 'path')
  const entries: { title: string; depth: number; locator: string; startLine?: number }[] = []
  if (Array.isArray(payload?.entries)) {
    for (const rawEntry of payload.entries) {
      if (entries.length >= MAX_OUTLINE_ITEMS || !isPlainRecord(rawEntry)) continue
      const title = nonEmptyString(rawEntry.title)
      if (title === undefined) continue
      const level = positiveInt(rawEntry.level) ?? 1
      const startLine = positiveInt(rawEntry.startLine)
      entries.push({
        title: truncateInline(sanitizeToolText(title), 120),
        depth: Math.min(Math.max(level - 1, 0), 4),
        locator: formatKnowledgeLocator(props.t, {
          page: positiveInt(rawEntry.page),
          sheet: nonEmptyString(rawEntry.sheet),
          startLine,
          endLine: positiveInt(rawEntry.endLine),
        }),
        ...(startLine === undefined ? {} : { startLine }),
      })
    }
  }
  const totalEntries = finiteInt(payload?.totalEntries) ?? entries.length
  const summaryParts: string[] = []
  if (docPath !== undefined) summaryParts.push(docPath)
  if (payload !== null) summaryParts.push(props.t('outlineEntriesSummary', { count: totalEntries }))
  const expandable = payload !== null || errorText !== undefined

  return (
    <AvenloToolRow
      toolName={props.toolName}
      icon={ICON_OUTLINE}
      title={props.t('outlineTitle')}
      summary={summaryParts.length > 0 ? summaryParts.join(' · ') : undefined}
      status={status}
      statusLabel={knowledgeStatusPillLabel(status, props.t)}
      open={expandable && expanded}
      expandable={expandable}
      onToggle={toggle}
      inspect={props.inspect}
      inspectLabel={props.inspect === undefined ? undefined : props.t('inspectLabel')}
    >
      {payload !== null && entries.length === 0 && <p className={css.note}>{props.t('outlineEmpty')}</p>}
      {entries.length > 0 && (
        <ul className={css.list}>
          {entries.map((entry, index) => {
            const line = entry.startLine
            return (
              <li key={`${entry.title}:${String(index)}`} className={css.outlineItem} data-depth={entry.depth}>
                <div className={css.outlineRow}>
                  {docPath !== undefined && props.openFile !== undefined && line !== undefined ? (
                    <button
                      type="button"
                      className={css.pathButton}
                      onClick={() => { props.openFile?.(docPath, { line }) }}
                    >
                      {entry.title}
                    </button>
                  ) : (
                    <span className={css.outlineTitle}>{entry.title}</span>
                  )}
                  {entry.locator.length > 0 && <span className={css.metaText}>{entry.locator}</span>}
                </div>
              </li>
            )
          })}
        </ul>
      )}
      {(payload?.truncated === true || totalEntries > entries.length) && entries.length > 0 && (
        <p className={css.note}>{props.t('outlineTruncated', { shown: entries.length, total: totalEntries })}</p>
      )}
      {errorText !== undefined && <div className={css.errorBox} role="alert">{errorText}</div>}
    </AvenloToolRow>
  )
})

/** Ordered wire-name to React component registrations for `'tool.call.toolview'`. */
export const KNOWLEDGE_TOOLVIEW_ENTRIES: readonly (readonly [string, ComponentType<KnowledgeToolViewProps>])[] = [
  ['avenlo_kb_status', KnowledgeStatusToolView],
  ['avenlo_kb_sync', KnowledgeSyncToolView],
  ['avenlo_kb_search', KnowledgeSearchToolView],
  ['avenlo_kb_read', KnowledgeReadToolView],
  ['avenlo_kb_outline', KnowledgeOutlineToolView],
]
