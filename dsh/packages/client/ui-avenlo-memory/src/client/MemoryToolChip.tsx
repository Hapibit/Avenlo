/** Inline `tool.call.toolview` card summarizing memory writes with one-click undo and search recall attribution. */
import { useEffect, useRef, useState } from 'react'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { MemoryKey } from './locales.ts'
import css from './MemoryToolChip.module.css'

interface ToolResultBlockLike {
  readonly type?: unknown
  readonly text?: unknown
}

interface ToolBlockLike {
  readonly args?: { text?: (key: string) => string | undefined }
  readonly content?: readonly ToolResultBlockLike[]
  readonly isError?: boolean
}

interface RecalledItemSummary {
  readonly id: string
  readonly text: string
}

/** Runtime shape passed by `ui-tool` to `tool.call.toolview` plus injected undo and session-mute callbacks. */
export interface MemoryToolChipProps {
  readonly phase: 'preparing' | 'start' | 'result'
  readonly toolName: string
  readonly block: ToolBlockLike
  readonly sessionId: SessionId
  readonly t: (key: MemoryKey, params?: Record<string, string | number>) => string
  readonly undoMemoryWrite: (sessionId: SessionId, memoryId: string, signal: AbortSignal) => Promise<void>
  readonly muteMemoryForSession?: ((sessionId: SessionId, memoryId: string, signal: AbortSignal) => Promise<void>) | undefined
  readonly openMemoryPanel?: ((sessionId: SessionId) => void) | undefined
}

function readArgText(block: ToolBlockLike): string {
  const args = block.args
  if (args === undefined || typeof args.text !== 'function') return ''
  return args.text('text')?.trim() ?? ''
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function readNonEmptyId(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value : undefined
}

function cleanRecalledCopy(raw: string): string {
  return raw
    .replace(/^\[CODE_DRIFTED\]\s*/u, '')
    .replace(/^\[OTHER_WORKSPACE_REFERENCE:[^\]]*\]\s*/u, '')
    .trim()
}

function extractWriteId(fields: ReadonlyMap<string, unknown>, state: unknown): string | undefined {
  const topId = readNonEmptyId(fields.get('id'))
  if (topId !== undefined) return topId
  const nestedKeys = state === 'draft' ? (['draft', 'record'] as const) : (['record', 'draft'] as const)
  for (const key of nestedKeys) {
    const nested = fields.get(key)
    if (!isPlainRecord(nested)) continue
    const nestedId = readNonEmptyId(nested.id)
    if (nestedId !== undefined) return nestedId
  }
  return undefined
}

function readRecordFields(obj: object): ReadonlyMap<string, unknown> {
  return new Map(Object.entries(obj))
}

function parseWritePayload(block: ToolBlockLike): { state?: string; id?: string; duplicate?: boolean } {
  const content = block.content
  if (content === undefined) return {}
  for (const item of content) {
    if (item.type !== 'text' || typeof item.text !== 'string') continue
    try {
      const parsed: unknown = JSON.parse(item.text)
      if (!isPlainRecord(parsed)) continue
      const fields = readRecordFields(parsed)
      const state = fields.get('state')
      const id = extractWriteId(fields, state)
      const duplicate = fields.get('duplicate')
      return {
        ...(typeof state === 'string' ? { state } : {}),
        ...(id !== undefined ? { id } : {}),
        ...(typeof duplicate === 'boolean' ? { duplicate } : {}),
      }
    } catch (error: unknown) {
      if (!(error instanceof SyntaxError)) {
        console.warn('[avenlo-memory] unexpected write payload parse error:', error instanceof Error ? error.name : typeof error)
      }
    }
  }
  return {}
}

function parseRecalledItems(block: ToolBlockLike): readonly RecalledItemSummary[] {
  const content = block.content
  if (content === undefined) return []
  for (const item of content) {
    if (item.type !== 'text' || typeof item.text !== 'string') continue
    try {
      const parsed: unknown = JSON.parse(item.text)
      if (!isPlainRecord(parsed) || !Array.isArray(parsed.records)) continue
      const items: RecalledItemSummary[] = []
      const seen = new Set<string>()
      for (const entry of parsed.records) {
        if (!isPlainRecord(entry)) continue
        const id = readNonEmptyId(entry.id)
        const text = typeof entry.text === 'string' ? cleanRecalledCopy(entry.text) : ''
        if (id === undefined || text.length === 0 || seen.has(id)) continue
        seen.add(id)
        items.push({ id, text })
      }
      return items
    } catch (error: unknown) {
      if (!(error instanceof SyntaxError)) {
        console.warn('[avenlo-memory] unexpected recall payload parse error:', error instanceof Error ? error.name : typeof error)
      }
    }
  }
  return []
}

/**
 * Compact inline chip rendered inside conversation turns for `avenlo_memory_search`,
 * `avenlo_memory_remember`, `avenlo_memory_correct`, and `avenlo_memory_forget`.
 * @param props - Tool call stage props and injected Session undo/mute handlers.
 * @returns Collapsed attribution disclosure for memory searches, or compact status chip with `[撤销]` for writes.
 */
export function MemoryToolChip({
  phase,
  toolName,
  block,
  sessionId,
  t,
  undoMemoryWrite,
  muteMemoryForSession,
  openMemoryPanel,
}: MemoryToolChipProps) {
  const [undoState, setUndoState] = useState<'idle' | 'busy' | 'undone' | 'failed'>('idle')
  const [mutedMap, setMutedMap] = useState<Readonly<Record<string, 'busy' | 'muted' | 'failed'>>>({})
  const controllerRef = useRef<AbortController | null>(null)
  const muteControllersRef = useRef<Set<AbortController>>(new Set())

  useEffect(() => () => {
    controllerRef.current?.abort()
    for (const ctrl of muteControllersRef.current) ctrl.abort()
    muteControllersRef.current.clear()
  }, [])

  if (toolName === 'avenlo_memory_search') {
    if (phase !== 'result' || block.isError) return null
    const items = parseRecalledItems(block)
    if (items.length === 0) return null
    const handleMute = (memoryId: string): void => {
      if (muteMemoryForSession === undefined) return
      const existingState = mutedMap[memoryId]
      if (existingState === 'busy' || existingState === 'muted') return
      const controller = new AbortController()
      muteControllersRef.current.add(controller)
      setMutedMap(prev => ({ ...prev, [memoryId]: 'busy' }))
      void muteMemoryForSession(sessionId, memoryId, controller.signal).then(() => {
        if (!controller.signal.aborted) {
          setMutedMap(prev => ({ ...prev, [memoryId]: 'muted' }))
        }
      }, () => {
        if (!controller.signal.aborted) {
          setMutedMap(prev => ({ ...prev, [memoryId]: 'failed' }))
        }
      }).finally(() => {
        muteControllersRef.current.delete(controller)
      })
    }
    return (
      <details className={css.attribution} data-memory-tool={toolName}>
        <summary className={css.attributionSummary}>
          <span>{t('memoryAttributionSummary', { count: items.length })}</span>
        </summary>
        <ul className={css.attributionList}>
          {items.map((item) => {
            const muteStatus = mutedMap[item.id]
            return (
              <li key={item.id} className={css.attributionItem} data-muted={muteStatus === 'muted' ? 'true' : undefined}>
                <span className={css.attributionText}>{item.text}</span>
                <span className={css.attributionActions}>
                  {muteMemoryForSession !== undefined && muteStatus !== 'muted' && (
                    <button
                      type="button"
                      className={css.inlineActionBtn}
                      disabled={muteStatus === 'busy'}
                      aria-label={t('memoryAttributionMuteAria', { text: item.text })}
                      onClick={() => { handleMute(item.id) }}
                    >
                      {t('memoryAttributionMute')}
                    </button>
                  )}
                  {muteStatus === 'muted' && <span className={css.status}>{t('memoryAttributionMuted')}</span>}
                  {muteStatus === 'failed' && <span className={css.status} role="alert">{t('memoryAttributionMuteFailed')}</span>}
                  {openMemoryPanel !== undefined && (
                    <button
                      type="button"
                      className={css.inlineActionBtn}
                      aria-label={t('memoryAttributionOpenAria')}
                      onClick={() => { openMemoryPanel(sessionId) }}
                    >
                      {t('memoryAttributionEdit')}
                    </button>
                  )}
                </span>
              </li>
            )
          })}
        </ul>
      </details>
    )
  }

  const actionKey: MemoryKey = toolName === 'avenlo_memory_correct'
    ? 'memoryChipCorrect'
    : toolName === 'avenlo_memory_forget'
      ? 'memoryChipForget'
      : 'memoryChipRemember'

  const summary = readArgText(block)
  const payload = phase === 'result' && !block.isError ? parseWritePayload(block) : {}
  const memoryId = payload.id
  const canUndo = phase === 'result'
    && !block.isError
    && (toolName === 'avenlo_memory_remember' || toolName === 'avenlo_memory_correct')
    && memoryId !== undefined
    && payload.duplicate !== true
    && payload.state !== 'draft'
    && payload.state !== 'cancelled'

  const handleUndo = () => {
    if (!canUndo || undoState === 'busy' || undoState === 'undone') return
    controllerRef.current?.abort()
    const controller = new AbortController()
    controllerRef.current = controller
    setUndoState('busy')
    void undoMemoryWrite(sessionId, memoryId, controller.signal).then(() => {
      if (!controller.signal.aborted) setUndoState('undone')
    }, () => {
      if (!controller.signal.aborted) setUndoState('failed')
    })
  }

  return <div className={css.chip} data-memory-tool={toolName}>
    <span className={css.label}>{t(actionKey)}</span>
    {summary !== '' && <span className={css.text} title={summary}>{summary}</span>}
    {payload.state === 'draft' && <span className={css.status}>{t('memoryChipDraft')}</span>}
    {payload.duplicate === true && <span className={css.status}>{t('memoryChipDuplicate')}</span>}
    {canUndo && undoState !== 'undone' && <button type="button" className={css.undoButton} disabled={undoState === 'busy'} onClick={handleUndo}>
      {t('memoryChipUndo')}
    </button>}
    {undoState === 'undone' && <span className={css.status}>{t('memoryChipUndone')}</span>}
    {undoState === 'failed' && <span className={css.status} role="alert">{t('memoryChipUndoFailed')}</span>}
  </div>
}
