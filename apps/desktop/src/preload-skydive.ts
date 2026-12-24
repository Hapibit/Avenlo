/** Dedicated sandboxed surface. Never forward Electron events or the primary app bridge. */
import { contextBridge, ipcRenderer } from 'electron'
import { mountVoiceCloud } from '@deepseek-ai/dsh-client-ui-primitives/src/voice-cloud.ts'
import { SKYDIVE_IPC, SKYDIVE_URL, skydiveState, type SkydiveAction, type SkydiveViewState } from './skydive-protocol.ts'

const SKYDIVE_HOVER_IPC = 'dsh:skydive:hover'

function isTakeover(value: unknown): value is SkydiveViewState['takeover'] {
  return value === 'idle' || value === 'watching' || value === 'unavailable'
    || value === 'background' || value === 'stopping' || value === 'unconfirmed'
}

function parseViewState(raw: unknown): SkydiveViewState | undefined {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined
  try {
    const base = skydiveState(raw)
    const takeover = 'takeover' in raw ? raw.takeover : undefined
    const shortcut = 'shortcut' in raw ? raw.shortcut : undefined
    const pointerAway = 'pointerAway' in raw ? raw.pointerAway : undefined
    if (!isTakeover(takeover) || typeof shortcut !== 'boolean') return undefined
    return { ...base, takeover, shortcut, ...(pointerAway === true ? { pointerAway: true } : {}) }
  } catch {
    return undefined
  }
}

if (process.isMainFrame && location.href === SKYDIVE_URL) {
  contextBridge.exposeInMainWorld('dshSkydive', {
    input: async (action: SkydiveAction): Promise<boolean> => (await ipcRenderer.invoke(SKYDIVE_IPC.input, action)) === true,
    hover: async (hovering: boolean): Promise<boolean> => (await ipcRenderer.invoke(SKYDIVE_HOVER_IPC, hovering)) === true,
    ready: async (): Promise<void> => { await ipcRenderer.invoke(SKYDIVE_IPC.ready) },
    subscribe(listener: (state: SkydiveViewState) => void) {
      let cloud: ReturnType<typeof mountVoiceCloud>
      try {
        const canvas = document.querySelector<HTMLCanvasElement>('#wave canvas')
        if (canvas) cloud = mountVoiceCloud(canvas)
      } catch {
        // Leave the static gradient in place. The call controls must survive a graphics failure.
        console.warn('Skydive cloud animation unavailable')
      }
      const receive = (_event: Electron.IpcRendererEvent, raw: unknown): void => {
        const state = parseViewState(raw)
        if (!state) return
        listener(state)
        cloud?.update(state.voicePhase, state.voiceLevel ?? 0)
      }
      ipcRenderer.on(SKYDIVE_IPC.view, receive)
      return () => {
        ipcRenderer.off(SKYDIVE_IPC.view, receive)
        cloud?.dispose()
      }
    },
  })
}
