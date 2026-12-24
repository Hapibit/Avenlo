/** 固定桌宠频道；沙箱preload不能选择任意IPC名称。 */
export const PET_IPC = {
  claimOwner: 'dsh:pet:claim-owner',
  open: 'dsh:pet:open', hide: 'dsh:pet:hide', present: 'dsh:pet:present',
  preview: 'dsh:pet:preview',
  presentBegin: 'dsh:pet:present-begin', presentAsset: 'dsh:pet:present-asset',
  presentFinish: 'dsh:pet:present-finish', presentAbort: 'dsh:pet:present-abort',
  activate: 'dsh:pet:activate', discard: 'dsh:pet:discard',
  command: 'dsh:pet:command', notice: 'dsh:pet:notice', event: 'dsh:pet:event',
  reminderAttention: 'dsh:pet:reminder-attention',
  setVoiceHotkey: 'dsh:pet:set-voice-hotkey',
  focusMainWindow: 'dsh:pet:focus-main-window',
  coDrive: 'dsh:pet:co-drive',
  r2Confirm: 'dsh:pet:r2-confirm',
  r2Decision: 'dsh:pet:r2-decision',
  rendererReady: 'dsh:pet:renderer-ready', rendererReport: 'dsh:pet:renderer-report',
  rendererInput: 'dsh:pet:renderer-input', rendererMove: 'dsh:pet:renderer-move',
  message: 'dsh:pet:message',
} as const

/** Co-driving phase surfaced on Pet HUD and Ghost Spotlight. */
export type PetCoDrivePhase = 'background' | 'spotlight' | 'paused' | 'escalate_prompt'

/** Co-driving HUD update forwarded from Electron main process to `DesktopPetBroker`. */
export interface PetCoDriveHudEvent {
  readonly active: boolean
  readonly sessionId: string
  readonly phase: PetCoDrivePhase
  readonly targetRect?: { readonly x: number; readonly y: number; readonly w: number; readonly h: number }
  readonly label?: string
  readonly reason?: string
  readonly hudText?: string
}

/** R2 high-risk confirmation payload rendered on Pet HUD with highlighted target PNG. */
export interface PetR2ConfirmPayload {
  readonly token: string
  readonly eventId?: string
  readonly sessionId: string
  readonly actionSummary: string
  readonly targetLabel: string
  readonly detail?: string
  readonly previewDataUrl?: string
  readonly approveOnceLabel?: string
  readonly approveSessionLabel?: string
  readonly denyLabel?: string
}

/** Decision emitted from Pet HUD when the user approves or denies an R2 confirmation card. */
export interface PetR2DecisionEvent {
  readonly token: string
  readonly eventId?: string
  readonly sessionId: string
  readonly decision: 'allow-once' | 'allow-session' | 'deny'
}

/** Additional main-to-pet HUD messages routed over `PET_IPC.message`. */
export type DesktopPetHudMessage =
  | {
    readonly type: 'co-drive'
    readonly generation: number
    readonly active: boolean
    readonly phase: PetCoDrivePhase
    readonly nx?: number
    readonly ny?: number
    readonly label?: string
    readonly reason?: string
  }
  | {
    readonly type: 'r2-confirm'
    readonly generation: number
    readonly payload: PetR2ConfirmPayload | null
  }
  | {
    readonly type: 'viewport'
    readonly generation: number
    readonly viewport: { readonly x: number; readonly y: number; readonly width: number; readonly height: number }
  }
  | {
    readonly type: 'skydive-passive'
    readonly generation: number
    readonly passive: boolean
  }

/**
 * Report unexpected desktop main-process fallback errors while letting benign window/socket/Win32
 * teardown races stay silent unless a runtime programming fault occurs.
 */
export function reportDesktopMainFallback(scope: string, error: unknown, benign = false): void {
  if (benign && !(error instanceof TypeError || error instanceof ReferenceError || error instanceof SyntaxError)) return
  console.warn(`desktop: unexpected ${scope} fallback`, error instanceof Error ? error.name : typeof error)
}

/**
 * Run a benign Electron window, WebContents, or Win32 handle teardown callback while ensuring
 * unexpected TypeError/ReferenceError bugs are still logged.
 */
export function runDesktopTeardown(scope: string, action: () => void): void {
  try {
    action()
  } catch (error: unknown) {
    reportDesktopMainFallback(scope, error, true)
  }
}
