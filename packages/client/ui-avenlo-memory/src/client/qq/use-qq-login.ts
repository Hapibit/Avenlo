import { useCallback, useEffect, useRef, useState } from 'react'
import type {
  QqCompanionUiRemote,
  QqLoginActionInput,
  QqLoginActionKind,
  QqLoginPhase,
  QqLoginStateSnapshot,
  RpcResult,
} from './qq-contract.ts'

/** Active NapCat install poll interval while downloading/extracting. */
export const INSTALL_POLL_MS = 1500
/** Active QQ QR poll interval while waiting for scan or login confirmation. */
export const QQ_POLL_MS = 2500
/** Active Bilibili QR poll interval while waiting for scan or confirmation. */
export const BILI_POLL_MS = 2500
/** Gentle background heartbeat while QQ is logged in so disconnects are noticed. */
export const QQ_HEARTBEAT_MS = 20_000
/** Maximum consecutive polling errors before stopping automatic retries. */
export const MAX_POLL_ERRORS = 4
const MAX_ACTIVE_POLL_BACKOFF_MS = 20_000
const MAX_HEARTBEAT_BACKOFF_MS = 60_000

const ACTIVE_QQ_POLL_PHASES: ReadonlySet<QqLoginPhase> = new Set([
  'generating_qrcode',
  'waiting_qrcode',
  'qrcode_scanned',
  'initializing',
  'reconnecting',
])

const CONFIG_MUTATING_LOGIN_ACTIONS: ReadonlySet<QqLoginActionKind> = new Set([
  'ack_safety',
  'qq_set_mode',
])

const INTERRUPT_QQ_ACTIONS: ReadonlySet<QqLoginActionKind> = new Set([
  'qq_stop',
  'qq_install_cancel',
])

type QqBusyLockValue = QqLoginActionKind | 'import_local'

function releaseLockIfOwned<T extends string>(ref: { current: T | null }, owner: T): void {
  if (ref.current === owner) ref.current = null
}

const BILI_ACTIONS: ReadonlySet<QqLoginActionKind> = new Set([
  'bili_qr_start',
  'bili_qr_poll',
  'bili_logout',
])

/** Unified login session state and guarded dispatchers shared across QQ & Bilibili UI sections. */
export interface QqLoginSession {
  readonly snapshot: QqLoginStateSnapshot | null
  readonly qqBusyAction: QqLoginActionKind | null
  readonly importingLocal: boolean
  readonly biliBusyAction: QqLoginActionKind | null
  readonly qqError: string | null
  readonly localImportError: string | null
  readonly advancedError: string | null
  readonly biliError: string | null
  readonly mirrorBaseInput: string
  readonly setMirrorBaseInput: (value: string) => void
  readonly clearLocalImportError: () => void
  readonly refreshLoginState: () => Promise<void>
  readonly runQqAction: (input: QqLoginActionInput) => Promise<boolean>
  readonly importLocalNapCat: (sourcePath: string) => Promise<boolean>
  readonly runBiliAction: (input: QqLoginActionInput) => Promise<boolean>
}

interface BackoffPollOptions {
  readonly baseMs: number
  readonly maxBackoffMs: number
  readonly seqRef: { readonly current: number }
  readonly mountedRef: { readonly current: boolean }
  readonly skipWhenHidden?: boolean | undefined
  readonly tick: () => Promise<RpcResult<QqLoginStateSnapshot>>
  readonly onSuccess: (snapshot: QqLoginStateSnapshot) => void
  readonly onExhausted: (errorCodeOrMessage: string) => void
  readonly logLabel: string
}

function startBackoffPoll(opts: BackoffPollOptions): () => void {
  let cancelled = false
  let timerId: number | null = null
  let consecutiveErrors = 0

  const schedule = (delayMs: number): void => {
    if (cancelled) return
    timerId = window.setTimeout(() => {
      timerId = null
      if (cancelled) return
      if (opts.skipWhenHidden && typeof document !== 'undefined' && document.visibilityState === 'hidden') {
        schedule(opts.baseMs)
        return
      }
      const seq = opts.seqRef.current
      void opts.tick().then(
        (res) => {
          if (cancelled || !opts.mountedRef.current) return
          if (seq !== opts.seqRef.current) {
            schedule(opts.baseMs)
            return
          }
          if (res.ok) {
            consecutiveErrors = 0
            opts.onSuccess(res.value)
            schedule(opts.baseMs)
            return
          }
          consecutiveErrors += 1
          if (consecutiveErrors >= MAX_POLL_ERRORS) {
            opts.onExhausted(res.message || res.code || 'qq.err.poll_stopped')
            return
          }
          const nextDelay = Math.min(opts.baseMs * (2 ** consecutiveErrors), opts.maxBackoffMs)
          schedule(nextDelay)
        },
        (err: unknown) => {
          if (cancelled || !opts.mountedRef.current) return
          if (seq !== opts.seqRef.current) {
            schedule(opts.baseMs)
            return
          }
          const msg = err instanceof Error ? err.message : String(err)
          console.warn(`[ui-avenlo-memory] ${opts.logLabel} failed:`, msg)
          consecutiveErrors += 1
          if (consecutiveErrors >= MAX_POLL_ERRORS) {
            opts.onExhausted(err instanceof Error ? err.message : 'qq.err.poll_stopped')
            return
          }
          const nextDelay = Math.min(opts.baseMs * (2 ** consecutiveErrors), opts.maxBackoffMs)
          schedule(nextDelay)
        },
      )
    }, delayMs)
  }

  schedule(opts.baseMs)
  return () => {
    cancelled = true
    if (timerId !== null) window.clearTimeout(timerId)
  }
}

/**
 * Manage QQ NapCat provisioning, QQ QR login, logged-in heartbeat, mirrorBase hydration,
 * and Bilibili QR login state with bounded-backoff polling and synchronous per-domain action locks.
 * @param remote - Optional bound `QqCompanionUiRemote`.
 * @param active - Whether the QQ Companion pane is currently visible.
 * @param onLoginSynced - Callback invoked when login status or Host config mutates.
 * @returns Shared `QqLoginSession` controller.
 */
export function useQqLoginSession(
  remote: QqCompanionUiRemote | undefined,
  active: boolean,
  onLoginSynced: () => void,
): QqLoginSession {
  const [snapshot, setSnapshot] = useState<QqLoginStateSnapshot | null>(null)
  const [qqBusyAction, setQqBusyAction] = useState<QqLoginActionKind | null>(null)
  const [importingLocal, setImportingLocal] = useState(false)
  const [biliBusyAction, setBiliBusyAction] = useState<QqLoginActionKind | null>(null)
  const [qqError, setQqError] = useState<string | null>(null)
  const [localImportError, setLocalImportError] = useState<string | null>(null)
  const [advancedError, setAdvancedError] = useState<string | null>(null)
  const [biliError, setBiliError] = useState<string | null>(null)
  const [mirrorBaseInput, setMirrorBaseInput] = useState('')
  const [pollEpoch, setPollEpoch] = useState(0)

  const mountedRef = useRef(true)
  const prevLoggedInRef = useRef<boolean | null>(null)
  const prevMirrorBaseRef = useRef<string | null>(null)
  const onLoginSyncedRef = useRef(onLoginSynced)
  const qqSeqRef = useRef(0)
  const biliSeqRef = useRef(0)
  const qqBusyRef = useRef<QqBusyLockValue | null>(null)
  const biliBusyRef = useRef<QqLoginActionKind | null>(null)

  onLoginSyncedRef.current = onLoginSynced

  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false }
  }, [])

  const applySnapshot = useCallback((next: QqLoginStateSnapshot, forceSync = false): void => {
    const wasLoggedIn = prevLoggedInRef.current
    prevLoggedInRef.current = next.login.isLogin
    const nextMirror = next.napcat.mirrorBase
    if (prevMirrorBaseRef.current !== nextMirror) {
      prevMirrorBaseRef.current = nextMirror
      setMirrorBaseInput(nextMirror)
    }
    setSnapshot(next)
    const loginToggled = wasLoggedIn !== null && wasLoggedIn !== next.login.isLogin
    if (forceSync || loginToggled) {
      onLoginSyncedRef.current()
    }
  }, [])

  const refreshLoginState = useCallback(async (): Promise<void> => {
    if (!remote) return
    const qqSeq = ++qqSeqRef.current
    const biliSeq = ++biliSeqRef.current
    try {
      const res = await remote.getLoginState()
      if (!mountedRef.current || qqSeq !== qqSeqRef.current || biliSeq !== biliSeqRef.current) return
      if (res.ok) {
        setQqError(null)
        setAdvancedError(null)
        applySnapshot(res.value)
        setPollEpoch(n => n + 1)
      } else {
        setQqError(res.message || res.code)
      }
    } catch (err: unknown) {
      if (!mountedRef.current || qqSeq !== qqSeqRef.current) return
      setQqError(err instanceof Error ? err.message : 'qq.err.login_load_failed')
    }
  }, [remote, applySnapshot])

  useEffect(() => {
    if (!active || !remote) return
    void refreshLoginState()
  }, [active, remote, refreshLoginState])

  const runDomainAction = useCallback(async (
    input: QqLoginActionInput,
    domain: 'qq' | 'bili',
  ): Promise<boolean> => {
    if (!remote) return false
    const lockRef = domain === 'bili' ? biliBusyRef : qqBusyRef
    const seqRef = domain === 'bili' ? biliSeqRef : qqSeqRef
    const setBusy = domain === 'bili' ? setBiliBusyAction : setQqBusyAction
    const isInterrupt = domain === 'qq' && INTERRUPT_QQ_ACTIONS.has(input.action)
    const isAdvancedAction = input.action === 'qq_set_mode'
    const setErr = domain === 'bili'
      ? setBiliError
      : isAdvancedAction
        ? setAdvancedError
        : setQqError
    if (lockRef.current !== null && (!isInterrupt || lockRef.current === input.action)) return false

    lockRef.current = input.action
    setBusy(input.action)
    setErr(null)
    const seq = ++seqRef.current
    try {
      const res = await remote.performLoginAction(input)
      if (!mountedRef.current || seq !== seqRef.current) return false
      if (res.ok) {
        applySnapshot(res.value, CONFIG_MUTATING_LOGIN_ACTIONS.has(input.action))
        setPollEpoch(n => n + 1)
        return true
      }
      setErr(res.code === 'SAFETY_REQUIRED' ? res.code : (res.message || res.code))
      return false
    } catch (err: unknown) {
      if (!mountedRef.current || seq !== seqRef.current) return false
      setErr(err instanceof Error ? err.message : 'qq.err.login_action_failed')
      return false
    } finally {
      releaseLockIfOwned(lockRef, input.action)
      if (mountedRef.current) setBusy(prev => (prev === input.action ? null : prev))
    }
  }, [remote, applySnapshot])

  const runQqAction = useCallback(
    (input: QqLoginActionInput): Promise<boolean> =>
      runDomainAction(input, BILI_ACTIONS.has(input.action) ? 'bili' : 'qq'),
    [runDomainAction],
  )
  const clearLocalImportError = useCallback((): void => {
    setLocalImportError(null)
  }, [])
  const importLocalNapCat = useCallback(async (sourcePath: string): Promise<boolean> => {
    if (!remote) return false
    const trimmed = sourcePath.trim()
    if (!trimmed) {
      setLocalImportError('qq.err.local_import_empty')
      return false
    }
    if (qqBusyRef.current !== null) return false
    qqBusyRef.current = 'import_local'
    setImportingLocal(true)
    setLocalImportError(null)
    setQqError(null)
    const seq = ++qqSeqRef.current
    try {
      const res = await remote.importLocalNapCat({ sourcePath: trimmed })
      if (!mountedRef.current || seq !== qqSeqRef.current) return false
      if (res.ok) {
        applySnapshot(res.value, true)
        setPollEpoch(n => n + 1)
        return true
      }
      setLocalImportError(res.message || res.code)
      return false
    } catch (err: unknown) {
      if (!mountedRef.current || seq !== qqSeqRef.current) return false
      setLocalImportError(err instanceof Error ? err.message : 'qq.err.local_import_failed')
      return false
    } finally {
      releaseLockIfOwned(qqBusyRef, 'import_local')
      if (mountedRef.current) setImportingLocal(false)
    }
  }, [remote, applySnapshot])
  const runBiliAction = useCallback(
    (input: QqLoginActionInput): Promise<boolean> => runDomainAction(input, 'bili'),
    [runDomainAction],
  )

  const installRunning = Boolean(active && remote && snapshot?.installJob.state === 'running')
  const startingQq = qqBusyAction === 'qq_connect' || qqBusyAction === 'qq_start'
  const shouldPollQqActive = Boolean(
    active
    && remote
    && snapshot
    && !snapshot.login.isLogin
    && !startingQq
    && ACTIVE_QQ_POLL_PHASES.has(snapshot.login.phase),
  )
  const shouldHeartbeatQq = Boolean(
    active
    && remote
    && snapshot
    && snapshot.login.isLogin
    && snapshot.safetyAcknowledged,
  )
  const biliPollKey = snapshot?.bili.qrKey ?? ''
  const shouldPollBili = Boolean(
    active
    && remote
    && snapshot
    && !snapshot.bili.loggedIn
    && (snapshot.bili.phase === 'waiting' || snapshot.bili.phase === 'scanned'),
  )

  useEffect(() => {
    if (!installRunning || !remote) return
    return startBackoffPoll({
      baseMs: INSTALL_POLL_MS,
      maxBackoffMs: MAX_ACTIVE_POLL_BACKOFF_MS,
      seqRef: qqSeqRef,
      mountedRef,
      tick: () => remote.getLoginState(),
      onSuccess: (next) => { applySnapshot(next) },
      onExhausted: (err) => { setQqError(err) },
      logLabel: 'qq install poll',
    })
  }, [installRunning, remote, applySnapshot, pollEpoch])

  useEffect(() => {
    if (!shouldPollQqActive || !remote) return
    return startBackoffPoll({
      baseMs: QQ_POLL_MS,
      maxBackoffMs: MAX_ACTIVE_POLL_BACKOFF_MS,
      seqRef: qqSeqRef,
      mountedRef,
      tick: () => remote.performLoginAction({ action: 'qq_poll' }),
      onSuccess: (next) => { applySnapshot(next) },
      onExhausted: (err) => { setQqError(err) },
      logLabel: 'qq qr poll',
    })
  }, [shouldPollQqActive, remote, applySnapshot, pollEpoch])

  useEffect(() => {
    if (!shouldHeartbeatQq || !remote) return
    return startBackoffPoll({
      baseMs: QQ_HEARTBEAT_MS,
      maxBackoffMs: MAX_HEARTBEAT_BACKOFF_MS,
      seqRef: qqSeqRef,
      mountedRef,
      skipWhenHidden: true,
      tick: () => remote.performLoginAction({ action: 'qq_poll' }),
      onSuccess: (next) => { applySnapshot(next) },
      onExhausted: (err) => { setQqError(err) },
      logLabel: 'qq status heartbeat',
    })
  }, [shouldHeartbeatQq, remote, applySnapshot, pollEpoch])

  useEffect(() => {
    if (!shouldPollBili || !remote) return
    return startBackoffPoll({
      baseMs: BILI_POLL_MS,
      maxBackoffMs: MAX_ACTIVE_POLL_BACKOFF_MS,
      seqRef: biliSeqRef,
      mountedRef,
      tick: () => remote.performLoginAction({ action: 'bili_qr_poll', ...(biliPollKey ? { qrKey: biliPollKey } : {}) }),
      onSuccess: (next) => { applySnapshot(next) },
      onExhausted: (err) => { setBiliError(err) },
      logLabel: 'bili qr poll',
    })
  }, [shouldPollBili, biliPollKey, remote, applySnapshot, pollEpoch])

  return {
    snapshot,
    qqBusyAction,
    importingLocal,
    biliBusyAction,
    qqError,
    localImportError,
    advancedError,
    biliError,
    mirrorBaseInput,
    setMirrorBaseInput,
    clearLocalImportError,
    refreshLoginState,
    runQqAction,
    importLocalNapCat,
    runBiliAction,
  }
}
