/**
 * Shared legacy foreground dispatch when three-plane `fastInput`/`capabilities` are not wired
 * (retained solely for standalone unit-test harnesses; production always routes via three-plane `fastInput`).
 * @module @deepseek-ai/dsh-avenlo-observation/src/skydive-legacy-foreground
 */
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { ExtendedObservationBackend } from './backend.ts'
import type { ObservationCaptureStore } from './capture-store.ts'
import type { ObservationConsentManager } from './consent.ts'
import type { InFlightControlRedirector } from './in-flight-redirect.ts'
import {
  isCommandSurfaceTarget,
  isFocusedPasswordProbe,
  isFocusPasswordProtectedAction,
} from './skydive-security.ts'
import type { CoDriveEvent, ObservationAction, ObservationBackend } from './types.ts'

/** Execute one verified foreground action when three-plane `fastInput` is absent. */
export async function executeLegacyForegroundAction(input: {
  readonly resolveBackend: () => ObservationBackend
  readonly consent: Pick<ObservationConsentManager, 'getControlSignal' | 'hasSessionGrant'>
  readonly redirector: Pick<InFlightControlRedirector, 'begin'>
  readonly captureStore?: ObservationCaptureStore | undefined
  readonly sessionId: SessionId
  readonly target: string
  readonly action: ObservationAction
  readonly expectedPerformed: string
  readonly isHeld: (sessionId: SessionId) => boolean
  readonly isUnavailable: (sessionId: SessionId) => boolean
  readonly snapLiveVision: (sessionId: SessionId) => void
  readonly waitCoDriveReady?: ((sessionId: SessionId, signal: AbortSignal) => Promise<void>) | undefined
  readonly publishCoDrive?: ((event: CoDriveEvent) => void) | undefined
  readonly platform?: NodeJS.Platform | undefined
  readonly mouseSpeed?: 'instant' | undefined
  readonly invalidateOcr?: boolean
  readonly publishConfirmedPointer?: boolean
}): Promise<{ readonly ok: true; readonly fastKeyboard: boolean } | { readonly ok: false; readonly reason: string }> {
  const backend: ObservationBackend & Partial<ExtendedObservationBackend> = input.resolveBackend()
  const execute = backend.performExtendedAction
  if (!execute || !('verifiedPointer' in execute) || execute.verifiedPointer !== true) {
    return { ok: false, reason: 'driver_unavailable' }
  }
  const inflight = input.redirector.begin(input.sessionId)
  try {
    const signal = AbortSignal.any([input.consent.getControlSignal(input.sessionId), inflight.signal])
    await input.waitCoDriveReady?.(input.sessionId, signal)
    signal.throwIfAborted()
    if (input.isHeld(input.sessionId) || input.isUnavailable(input.sessionId)
      || !input.consent.hasSessionGrant(input.sessionId, 'control', input.target)) {
      return { ok: false, reason: 'control_stopped' }
    }
    const fgWin = input.captureStore?.getLastWindows(input.sessionId).find(w => w.isForeground === true)
    if (
      isCommandSurfaceTarget(input.target)
      || isCommandSurfaceTarget(fgWin?.title)
      || isCommandSurfaceTarget(fgWin?.processName)
      || isCommandSurfaceTarget(fgWin?.exePath)
    ) {
      return { ok: false, reason: 'blocked_command_surface' }
    }
    if (isFocusPasswordProtectedAction(input.action.kind)) {
      const ui = input.captureStore?.getUiTree(input.sessionId)
      if (ui) {
        for (const el of ui.elementsById.values()) {
          if (el.isPassword === true && el.isFocused === true) return { ok: false, reason: 'password_blocked' }
        }
      }
      if (backend.probeFocusedElement
        && isFocusedPasswordProbe(await backend.probeFocusedElement({ target: input.target }, signal).catch(() => null))) {
        return { ok: false, reason: 'password_blocked' }
      }
    }
    const options = {
      deliveryMode: 'foreground' as const,
      skydivePointer: true,
      ...(input.mouseSpeed === undefined ? {} : { mouseSpeed: input.mouseSpeed }),
    }
    const delivered = await execute(input.action, options, signal)
    const { observedCursorX: cursorX, observedCursorY: cursorY, ...result } = delivered
    if (signal.aborted || result.performed !== input.expectedPerformed || result.escalated === true) {
      return { ok: false, reason: 'unconfirmed_input' }
    }
    if (input.invalidateOcr) input.captureStore?.invalidateSessionScreenshotOcr(input.sessionId)
    if (
      input.publishConfirmedPointer
      && (input.platform ?? process.platform) === 'win32'
      && result.fastMouse === true && result.deliveryMode === 'foreground'
      && typeof cursorX === 'number' && typeof cursorY === 'number'
      && Number.isSafeInteger(cursorX) && Number.isSafeInteger(cursorY)
      && !input.isHeld(input.sessionId)
    ) {
      input.publishCoDrive?.({
        active: true, sessionId: input.sessionId, phase: 'spotlight', mode: 'live',
        point: { x: cursorX, y: cursorY }, pointerConfirmed: true,
        ripple: input.action.kind === 'click' || input.action.kind === 'double_click',
      })
    }
    input.snapLiveVision(input.sessionId)
    return { ok: true, fastKeyboard: result.fastKeyboard === true }
  } catch (error: unknown) {
    return { ok: false, reason: error instanceof Error ? error.message : 'unconfirmed_input' }
  } finally {
    inflight.done()
  }
}
