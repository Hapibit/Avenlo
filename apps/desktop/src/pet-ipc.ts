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
  rendererReady: 'dsh:pet:renderer-ready', rendererReport: 'dsh:pet:renderer-report',
  rendererInput: 'dsh:pet:renderer-input', rendererMove: 'dsh:pet:renderer-move',
  message: 'dsh:pet:message',
} as const
