/** 专用桌宠文档的最小沙箱入口，不注入主应用API或Host认证。 */
import * as electron from 'electron'
import type { PetDesktopBounds, PetDesktopMessage, PetRendererApi } from '@deepseek-ai/dsh-avenlo-pet/desktop'
import { DESKTOP_IPC, PET_DOCUMENT_URL } from './ipc.ts'
import { PET_IPC, type DesktopPetHudMessage } from './pet-ipc.ts'

const { contextBridge, ipcRenderer } = electron

interface DesktopPetRendererApi extends PetRendererApi {
  getCursorScreenPoint?(this: void, generation: number): Promise<{ x: number; y: number } | undefined>
}

function resolveFilePath(file: File): string {
  const rawUtils: unknown = Reflect.get(electron, 'webUtils')
  if (typeof rawUtils !== 'object' || rawUtils === null || !('getPathForFile' in rawUtils)) return ''
  const fn = rawUtils.getPathForFile
  return typeof fn === 'function' ? String(fn.call(rawUtils, file) ?? '') : ''
}

function isViewportRect(value: unknown): value is PetDesktopBounds {
  if (typeof value !== 'object' || value === null) return false
  const x: unknown = Reflect.get(value, 'x')
  const y: unknown = Reflect.get(value, 'y')
  const width: unknown = Reflect.get(value, 'width')
  const height: unknown = Reflect.get(value, 'height')
  return typeof x === 'number' && Number.isFinite(x)
    && typeof y === 'number' && Number.isFinite(y)
    && typeof width === 'number' && Number.isFinite(width) && width > 0
    && typeof height === 'number' && Number.isFinite(height) && height > 0
}

function readViewportResult(result: unknown): PetDesktopBounds | undefined {
  if (typeof result !== 'object' || result === null) return undefined
  const viewport: unknown = Reflect.get(result, 'viewport')
  return isViewportRect(viewport) ? viewport : undefined
}

function readCursorPointResult(result: unknown): { x: number; y: number } | undefined {
  if (typeof result !== 'object' || result === null) return undefined
  const cursor: unknown = Reflect.get(result, 'cursor')
  if (typeof cursor !== 'object' || cursor === null) return undefined
  const x: unknown = Reflect.get(cursor, 'x')
  const y: unknown = Reflect.get(cursor, 'y')
  if (typeof x !== 'number' || !Number.isFinite(x) || typeof y !== 'number' || !Number.isFinite(y)) return undefined
  return { x, y }
}

function viewportsEqual(a: PetDesktopBounds | undefined, b: PetDesktopBounds): boolean {
  return a !== undefined && a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height
}

/** 只有精确静态文档的主frame获得动作、命中、拖入取径和几何回传能力。 */
export function installPetRendererApi(): void {
  if (location.href !== PET_DOCUMENT_URL || !process.isMainFrame) return
  const listeners = new Set<(message: PetDesktopMessage) => void>()
  let moveSeq = 0
  let lastViewport: PetDesktopBounds | undefined
  let lastViewportGeneration: number | undefined
  const api: DesktopPetRendererApi = {
    ready: async () => {
      moveSeq += 1
      lastViewport = undefined
      lastViewportGeneration = undefined
      if (typeof ipcRenderer.send === 'function') ipcRenderer.send(DESKTOP_IPC.petLocaleSync)
      const raw: unknown = await ipcRenderer.invoke(PET_IPC.rendererReady)
      if (typeof raw === 'object' && raw !== null) {
        const layout: unknown = Reflect.get(raw, 'layout')
        const generation: unknown = Reflect.get(raw, 'generation')
        const viewport = readViewportResult(layout)
        if (viewport !== undefined && typeof generation === 'number') {
          lastViewport = { ...viewport }
          lastViewportGeneration = generation
        }
      }
      return raw as Awaited<ReturnType<PetRendererApi['ready']>>
    },
    report: event => ipcRenderer.invoke(PET_IPC.rendererReport, event),
    input: (generation, state) => ipcRenderer.invoke(PET_IPC.rendererInput, { generation, state }),
    move: async (generation, bounds, options) => {
      const seq = ++moveSeq
      const result: unknown = await ipcRenderer.invoke(PET_IPC.rendererMove, { generation, bounds, ...(options ?? {}) })
      if (options?.transient !== true || seq !== moveSeq) return
      const viewport = readViewportResult(result)
      if (viewport === undefined) return
      if (lastViewportGeneration === generation && viewportsEqual(lastViewport, viewport)) return
      lastViewport = { ...viewport }
      lastViewportGeneration = generation
      const message: DesktopPetHudMessage = { type: 'viewport', generation, viewport }
      for (const listener of [...listeners]) Reflect.apply(listener, undefined, [message])
    },
    getCursorScreenPoint: async (generation) => {
      const result: unknown = await ipcRenderer.invoke(PET_IPC.rendererMove, { generation, cursorOnly: true })
      return readCursorPointResult(result)
    },
    getPathForFile: file => resolveFilePath(file),
    subscribe(listener) {
      const handle = (_event: Electron.IpcRendererEvent, message: PetDesktopMessage | DesktopPetHudMessage): void => {
        if (message.type === 'layout' || message.type === 'init') {
          moveSeq += 1
          if (message.layout !== undefined && isViewportRect(message.layout.viewport)) {
            lastViewport = { ...message.layout.viewport }
            lastViewportGeneration = message.generation
          }
        } else if (message.type === 'viewport') {
          moveSeq += 1
          if (isViewportRect(message.viewport)) {
            lastViewport = { ...message.viewport }
            lastViewportGeneration = message.generation
          }
        }
        Reflect.apply(listener, undefined, [message])
      }
      listeners.add(listener)
      ipcRenderer.on(PET_IPC.message, handle)
      return () => {
        listeners.delete(listener)
        ipcRenderer.off(PET_IPC.message, handle)
      }
    },
  }
  contextBridge.exposeInMainWorld('dshPet', api)
}
installPetRendererApi()
