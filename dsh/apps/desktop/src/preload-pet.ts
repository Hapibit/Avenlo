/** 专用桌宠文档的最小沙箱入口，不注入主应用API或Host认证。 */
import * as electron from 'electron'
import type { PetDesktopMessage, PetRendererApi } from '@deepseek-ai/dsh-avenlo-pet/desktop'
import { PET_IPC } from './pet-ipc.ts'

const { contextBridge, ipcRenderer } = electron

function resolveFilePath(file: File): string {
  const rawUtils: unknown = Reflect.get(electron, 'webUtils')
  if (typeof rawUtils !== 'object' || rawUtils === null || !('getPathForFile' in rawUtils)) return ''
  const fn = rawUtils.getPathForFile
  return typeof fn === 'function' ? String(fn.call(rawUtils, file) ?? '') : ''
}

/** 只有精确静态文档的主frame获得动作、命中、拖入取径和几何回传能力。 */
export function installPetRendererApi(): void {
  if (location.href !== 'dsh-app://pet/index.html' || !process.isMainFrame) return
  const api: PetRendererApi = {
    ready: () => ipcRenderer.invoke(PET_IPC.rendererReady),
    report: event => ipcRenderer.invoke(PET_IPC.rendererReport, event),
    input: (generation, state) => ipcRenderer.invoke(PET_IPC.rendererInput, { generation, state }),
    move: (generation, bounds, options) => ipcRenderer.invoke(PET_IPC.rendererMove, { generation, bounds, ...(options ?? {}) }),
    getPathForFile: file => resolveFilePath(file),
    subscribe(listener) {
      const handle = (_event: Electron.IpcRendererEvent, message: PetDesktopMessage): void => { listener(message) }
      ipcRenderer.on(PET_IPC.message, handle)
      return () => { ipcRenderer.off(PET_IPC.message, handle) }
    },
  }
  contextBridge.exposeInMainWorld('dshPet', api)
}
installPetRendererApi()
