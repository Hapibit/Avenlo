/** Inline `tool.call.toolview` card summarizing memory writes with one-click undo. */
import { useRef, useState } from 'react'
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

/** Runtime shape passed by `ui-tool` to `tool.call.toolview` plus injected undo callback. */
export interface MemoryToolChipProps {
  readonly phase: 'preparing' | 'start' | 'result'
  readonly toolName: string
  readonly block: ToolBlockLike
  readonly sessionId: SessionId
  readonly t: (key: MemoryKey) => string
  readonly undoMemoryWrite: (sessionId: SessionId, memoryId: string, signal: AbortSignal) => Promise<void>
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
    } catch {
      // Ignore plain-text responses gracefully.
    }
  }
  return {}
}

/**
 * Compact inline chip rendered inside conversation turns for `avenlo_memory_remember`,
 * `avenlo_memory_correct`, and `avenlo_memory_forget`.
 * @param props - Tool call stage props and injected Session undo handler.
 * @returns Compact inline memory status chip with optional `[撤销]` action.
 */
export function MemoryToolChip({ phase, toolName, block, sessionId, t, undoMemoryWrite }: MemoryToolChipProps) {
  const [undoState, setUndoState] = useState<'idle' | 'busy' | 'undone' | 'failed'>('idle')
  const controllerRef = useRef<AbortController | null>(null)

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
