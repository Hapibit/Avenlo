/** Dedicated sandboxed preload for the click-through Ghost Spotlight overlay. */
import { contextBridge, ipcRenderer } from 'electron'
import {
  SPOTLIGHT_DOCUMENT_URL,
  SPOTLIGHT_UPDATE_CHANNEL,
  type GhostSpotlightViewState,
} from './ghost-spotlight-protocol.ts'

if (process.isMainFrame && location.href === SPOTLIGHT_DOCUMENT_URL) {
  contextBridge.exposeInMainWorld('dshSpotlight', {
    subscribe(listener: (state: GhostSpotlightViewState) => void): () => void {
      const receive = (_event: Electron.IpcRendererEvent, state: GhostSpotlightViewState): void => {
        listener(state)
      }
      ipcRenderer.on(SPOTLIGHT_UPDATE_CHANNEL, receive)
      return () => {
        ipcRenderer.off(SPOTLIGHT_UPDATE_CHANNEL, receive)
      }
    },
  })
}
