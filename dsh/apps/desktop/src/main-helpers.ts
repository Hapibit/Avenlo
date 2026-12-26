/** Pure and IPC helper functions extracted from the desktop Electron main entrypoint. */

import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { app, globalShortcut, net, type MenuItemConstructorOptions } from 'electron'
import { SCHEME } from './ipc.ts'
import type { resolveDesktopLocale } from './locale.ts'
import { type DesktopHibernateReason } from './memory-hygiene.ts'
import { type DesktopPetBroker } from './pet-desktop.ts'
import { forwardWebRequest, serveWebDocument } from './web-document.ts'

/** Paths to Node, pnpm, native addons, and embedded workspace resources used by the desktop main process. */
export interface RuntimeResources {
  readonly frameReceiverPath: string
  readonly nodeBin: string
  readonly node: string
  readonly pnpm: string
  readonly dsh: string
}

/** Resolve packaged or unpacked development runtime resource paths. */
export function resolveRuntimeResources(): RuntimeResources {
  const development = !app.isPackaged
  const nativeRoot = development ? app.getAppPath() : join(process.resourcesPath, 'app.asar.unpacked')
  return {
    node: process.execPath,
    nodeBin: development ? join(app.getAppPath(), 'scripts', 'node-bin') : join(process.resourcesPath, 'runtime', 'bin'),
    pnpm: (development ? process.env.DSH_DESKTOP_PNPM_ENTRY : undefined)
      ?? (development ? join(app.getAppPath(), 'node_modules', 'pnpm', 'bin', 'pnpm.mjs')
        : join(process.resourcesPath, 'runtime', 'primary-runtime', 'dependencies', 'pnpm', 'bin', 'pnpm.mjs')),
    dsh: (development ? process.env.DSH_DESKTOP_DSH_DIR : undefined)
      ?? (development ? join(app.getAppPath(), '.desktop-build', 'development', 'project') : join(app.getAppPath(), 'dsh')),
    frameReceiverPath: join(nativeRoot, 'lib', 'native', `${process.platform}-${process.arch}`, 'frame-forwarding.node'),
  }
}

/** Return the required primary runtime directory in unpackaged development runs. */
export function developmentPrimaryRuntime(): string {
  const directory = process.env.DSH_DESKTOP_PRIMARY_RUNTIME_DIR
  if (!directory) throw new Error('dsh desktop: DSH_DESKTOP_PRIMARY_RUNTIME_DIR is required for an unpackaged launch')
  return directory
}

/** Validate optional Node debugger port for unpackaged development launches. */
export function developmentHostInspectPort(enabled: boolean): number | undefined {
  const configured = process.env.DSH_DESKTOP_HOST_INSPECT_PORT
  if (!enabled || !configured) return undefined
  const port = Number(configured)
  if (!Number.isSafeInteger(port) || port < 1 || port > 65_535) {
    throw new Error('dsh desktop: DSH_DESKTOP_HOST_INSPECT_PORT must be an integer from 1 through 65535')
  }
  return port
}

/** Validate iframe navigation destinations against the desktop shell origin policy. */
export function isAllowedSubframeUrl(rawUrl: string, currentUrl: string): boolean {
  try {
    const destination = new URL(rawUrl)
    const currentOrigin = currentUrl ? new URL(currentUrl).origin : undefined
    return rawUrl === 'about:blank'
      || rawUrl === 'about:srcdoc'
      || destination.protocol === `${SCHEME}:`
      || destination.protocol === 'blob:'
      || destination.protocol === 'data:'
      || (destination.protocol === 'http:' && currentOrigin !== undefined && destination.origin === currentOrigin)
  } catch {
    return false
  }
}

/** Manage registration and teardown of the global voice toggle hotkey. */
export function createVoiceHotkeyController(onTrigger: () => void): {
  apply(rawHotkey: string): void
  unregister(): void
} {
  let current: string | null = null
  const tryBind = (combo: string, verb: string): boolean => {
    try {
      if (globalShortcut.register(combo, onTrigger)) {
        current = combo
        return true
      }
      console.warn('pet: voice hotkey unavailable', combo)
    } catch (error: unknown) {
      console.warn(`pet: failed to ${verb} voice hotkey`, error instanceof Error ? error.name : typeof error)
    }
    return false
  }
  const unregister = (): void => {
    if (current === null) return
    const active = current
    current = null
    try { globalShortcut.unregister(active) } catch (error: unknown) {
      console.warn('pet: failed to unregister voice hotkey', error instanceof Error ? error.name : typeof error)
    }
  }
  return {
    unregister,
    apply(rawHotkey: string): void {
      const normalized = rawHotkey.trim()
      if (normalized === (current ?? '')) return
      const previous = current
      unregister()
      if (!normalized || tryBind(normalized, 'register')) return
      current = null
      if (previous !== null) tryBind(previous, 'restore')
    },
  }
}

/** Notify the desktop Host before memory-hygiene suspension, tolerating older RPC schemas. */
export async function sendHibernateRpc(
  hostUrl: string,
  hostCookie: string,
  acceptsReason: { value: boolean },
  reason: DesktopHibernateReason,
): Promise<void> {
  const endpoint = new URL('/api/avenloObservation/hibernate', new URL(hostUrl).origin).href
  const post = (args: Record<string, unknown>): Promise<Response> => net.fetch(endpoint, {
    method: 'POST',
    redirect: 'error',
    signal: AbortSignal.timeout(3_000),
    headers: { 'content-type': 'application/json', cookie: hostCookie },
    body: JSON.stringify({ type: 'client-request', rpcId: randomUUID(), method: 'avenloObservation/hibernate', payload: { args } }),
  })
  try {
    const response = await post(acceptsReason.value ? { reason } : {})
    if (!response.ok && acceptsReason.value && (await response.text().catch(() => '')).includes('gateway/arguments-invalid')) {
      acceptsReason.value = false
      await post({})
    }
  } catch (error: unknown) {
    // Guarded best-effort RPC: older Hosts may not expose avenloObservation/hibernate.
    if (error instanceof TypeError || error instanceof ReferenceError) console.warn('desktop main: hibernate RPC failed', error.name)
  }
}

/** Rewrite Electron renderer WebSocket upgrade headers onto the authenticated loopback host origin. */
export function rewriteWebSocketHeaders(
  details: Electron.OnBeforeSendHeadersListenerDetails,
  callback: (resp: Electron.BeforeSendResponse) => void,
  owner: Electron.WebContents | undefined,
  hostUrl: string | undefined,
  hostCookie: string | undefined,
): void {
  if (owner === undefined || details.webContentsId !== owner.id || details.frame !== owner.mainFrame) {
    callback({}); return
  }
  const headers = Object.fromEntries(Object.entries(details.requestHeaders).map(([name, value]) => [name.toLowerCase(), value]))
  const rejectIfApp = (): void => { callback(headers.origin === 'dsh-app://app' ? { cancel: true } : {}) }
  if (hostUrl === undefined || hostCookie === undefined) { rejectIfApp(); return }
  const target = new URL(hostUrl)
  const requested = new URL(details.url)
  const validTarget = ['127.0.0.1', '[::1]', 'localhost'].includes(target.hostname)
    && requested.host === target.host
    && requested.protocol === (target.protocol === 'https:' ? 'wss:' : 'ws:')
    && ['/api/remote.mux', '/plugins/avenlo-voice/audio', '/plugins/avenlo-voice/asr-stream'].includes(requested.pathname)
  if (!validTarget || headers.origin !== 'dsh-app://app') {
    if (!validTarget) rejectIfApp()
    else callback({ cancel: true })
    return
  }
  callback({ requestHeaders: { ...headers, origin: target.origin, cookie: hostCookie, 'sec-fetch-site': 'same-origin' } })
}

/** Serve custom-protocol assets, renderer documents, or proxied backend requests. */
export function resolveProtocolRequest(
  request: Request,
  resources: RuntimeResources,
  pet: DesktopPetBroker,
  hasBackend: () => boolean,
  hostUrl: () => string | undefined,
  hostCookie: () => string | undefined,
): Promise<Response> {
  const url = new URL(request.url)
  if (url.hostname === 'shell') {
    return serveWebDocument(request, join(app.getAppPath(), url.pathname === '/design-platform.css' ? 'lib/welcome' : 'renderer'))
  }
  if (url.hostname === 'pet') {
    if (url.pathname === '/assets' || url.pathname.startsWith('/assets/')) return Promise.resolve(pet.serveAsset(request))
    return serveWebDocument(request, join(app.getAppPath(), 'lib', 'pet'), { injectBootReady: false })
  }
  if (url.hostname === 'app') {
    if (url.pathname === '/' || url.pathname === '/index.html' || url.pathname.startsWith('/assets/')
      || ['/favicon.svg', '/manifest.webmanifest'].includes(url.pathname)) {
      return serveWebDocument(request, join(resources.dsh, 'node_modules', '@deepseek-ai', 'dsh-web-frontend', 'dist'))
    }
    const urlValue = hostUrl()
    const cookieValue = hostCookie()
    if (!hasBackend() || urlValue === undefined || cookieValue === undefined) return Promise.resolve(new Response(null, { status: 503 }))
    return forwardWebRequest(request, urlValue, cookieValue)
  }
  return Promise.resolve(new Response(null, { status: 404 }))
}

/** Build the localized Edit menu entries dispatched to desktop editing controls. */
export function buildEditMenuItems(
  messages: ReturnType<typeof resolveDesktopLocale>['messages'],
  sendEditingKey: (keyCode: string, modifiers: Array<'control'>) => void,
): MenuItemConstructorOptions[] {
  const editItem = (label: string, keyCode: string, modifiers: Array<'control'>, accelerator?: string): MenuItemConstructorOptions => ({
    label,
    ...(accelerator === undefined ? {} : { accelerator }),
    click: () => { sendEditingKey(keyCode, modifiers) },
  })
  return [
    editItem(messages.undo, 'Z', ['control'], 'Ctrl+Z'),
    editItem(messages.redo, 'Y', ['control'], 'Ctrl+Y'),
    { type: 'separator' },
    editItem(messages.cut, 'X', ['control'], 'Ctrl+X'),
    editItem(messages.copy, 'C', ['control'], 'Ctrl+C'),
    editItem(messages.paste, 'V', ['control'], 'Ctrl+V'),
    editItem(messages.delete, 'Delete', []),
    { type: 'separator' },
    editItem(messages.selectAll, 'A', ['control'], 'Ctrl+A'),
  ]
}
