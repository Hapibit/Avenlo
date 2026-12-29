/** Compact pre-Turn-1 per-session memory lens switcher mounted in `conversation.hero.options`. */
import type React from 'react'
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { SessionMemoryLens } from '@deepseek-ai/dsh-avenlo-memory/types'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { MemoryKey, NS } from './locales.ts'
import css from './HeroMemoryLensOption.module.css'

const OPTIONS: readonly { readonly value: SessionMemoryLens; readonly labelKey: MemoryKey; readonly descKey: MemoryKey }[] = [
  { value: 'full', labelKey: 'capsuleMemoryLensFull', descKey: 'capsuleMemoryLensDescFull' },
  { value: 'workspace', labelKey: 'capsuleMemoryLensWorkspace', descKey: 'capsuleMemoryLensDescWorkspace' },
  { value: 'incognito', labelKey: 'capsuleMemoryLensIncognito', descKey: 'capsuleMemoryLensDescIncognito' },
]

/** Injected props supplied by `mount.ts` for the blank-session hero memory lens selector. */
export interface HeroMemoryLensOptionInjected {
  readonly sessionId: SessionId
  readonly getLens: () => SessionMemoryLens
  readonly subscribeLens: (listener: () => void) => () => void
  readonly hydratePolicy?: ((signal: AbortSignal) => Promise<void>) | undefined
  readonly setSessionLens: (sessionId: SessionId, lens: SessionMemoryLens, signal: AbortSignal) => Promise<void>
}

/** Full props for {@link HeroMemoryLensOption}. */
export type HeroMemoryLensOptionProps = HeroMemoryLensOptionInjected & PropsLocale<typeof NS>

/**
 * Render a compact 28px-tall `懂我 / 仅本项目 / 无痕` pill group on the New Session hero row
 * so users can enable incognito or workspace-only memory mode before sending Turn 1.
 * @param props - Session id, live lens store hooks, translator, and Host setter.
 * @returns Accessible compact segmented group matching hero option geometry.
 */
export function HeroMemoryLensOption({
  t,
  sessionId,
  getLens,
  subscribeLens,
  hydratePolicy,
  setSessionLens,
}: HeroMemoryLensOptionProps): React.JSX.Element {
  const liveLens = useSyncExternalStore(subscribeLens, getLens, getLens)
  const [optimisticLens, setOptimisticLens] = useState<SessionMemoryLens | undefined>(undefined)
  const [busy, setBusy] = useState(false)
  const mountedRef = useRef(true)
  const activeSessionRef = useRef<SessionId>(sessionId)
  const controllerRef = useRef<AbortController | null>(null)

  useEffect(() => {
    mountedRef.current = true
    activeSessionRef.current = sessionId
    setOptimisticLens(undefined)
    setBusy(false)
    const hydrateController = new AbortController()
    if (hydratePolicy !== undefined) {
      void hydratePolicy(hydrateController.signal).catch((error: unknown) => {
        if (!hydrateController.signal.aborted) {
          console.warn('[avenlo-memory] Failed to hydrate hero session memory lens', error instanceof Error ? error.name : 'unknown')
        }
      })
    }
    return () => {
      mountedRef.current = false
      hydrateController.abort()
      controllerRef.current?.abort()
      controllerRef.current = null
    }
  }, [hydratePolicy, sessionId])

  const activeLens = optimisticLens ?? liveLens

  const handleSelect = useCallback((nextLens: SessionMemoryLens): void => {
    if (busy || nextLens === activeLens) return
    controllerRef.current?.abort()
    const controller = new AbortController()
    controllerRef.current = controller
    const targetSessionId = sessionId
    const previous = optimisticLens
    setOptimisticLens(nextLens)
    setBusy(true)
    void setSessionLens(targetSessionId, nextLens, controller.signal).then(
      () => {
        if (controllerRef.current === controller) controllerRef.current = null
        if (!mountedRef.current || controller.signal.aborted || activeSessionRef.current !== targetSessionId) return
        setOptimisticLens(undefined)
        setBusy(false)
      },
      () => {
        if (controllerRef.current === controller) controllerRef.current = null
        if (!mountedRef.current || controller.signal.aborted || activeSessionRef.current !== targetSessionId) return
        setOptimisticLens(previous)
        setBusy(false)
      },
    )
  }, [activeLens, busy, optimisticLens, sessionId, setSessionLens])

  return (
    <div
      className={css.group}
      role="group"
      aria-label={t('capsuleMemoryLensTitle')}
      data-avenlo-hero-memory-lens={activeLens}
    >
      {OPTIONS.map(option => (
        <button
          key={option.value}
          type="button"
          className={css.option}
          data-lens={option.value}
          aria-pressed={activeLens === option.value}
          title={t(option.descKey)}
          disabled={busy}
          onClick={() => { handleSelect(option.value) }}
        >
          {t(option.labelKey)}
        </button>
      ))}
    </div>
  )
}
