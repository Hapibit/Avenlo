/** Main-process ownership and fixed isolation policy for Sidebar webview guests. */
import { randomUUID } from 'node:crypto'
import { isIP } from 'node:net'
import { app, session, type BrowserWindow, type Session, type WebContents } from 'electron'
import type { DesktopBrowserLeaseId, DesktopBrowserOpenRequest, DesktopBrowserReservation } from '@deepseek-ai/dsh-client-ui-sidebar-browser/types'
import { DESKTOP_IPC } from './ipc.ts'

interface GuestLease {
  readonly owner: WebContents
  readonly partition: string
  attached: boolean
  guest?: WebContents
  releaseInput?: () => void
}

const MAX_PARTITIONS = 64

function parseIpv4Octets(raw: string): readonly [number, number, number, number] | undefined {
  if (isIP(raw) !== 4) return undefined
  const parts = raw.split('.').map(Number)
  if (parts.length !== 4) return undefined
  const [a, b, c, d] = parts
  return a !== undefined && b !== undefined && c !== undefined && d !== undefined ? [a, b, c, d] : undefined
}

type Ipv6Words = readonly [number, number, number, number, number, number, number, number]

function parseIpv6Words(raw: string): Ipv6Words | undefined {
  if (isIP(raw) !== 6) return undefined
  const zoneAt = raw.indexOf('%')
  let addr = zoneAt === -1 ? raw : raw.slice(0, zoneAt)
  const lastColon = addr.lastIndexOf(':')
  if (lastColon !== -1 && addr.slice(lastColon + 1).includes('.')) {
    const v4 = parseIpv4Octets(addr.slice(lastColon + 1))
    if (v4 === undefined) return undefined
    const hi = ((v4[0] << 8) | v4[1]).toString(16)
    const lo = ((v4[2] << 8) | v4[3]).toString(16)
    addr = `${addr.slice(0, lastColon + 1)}${hi}:${lo}`
  }
  const halves = addr.split('::')
  if (halves.length > 2) return undefined
  const left = halves[0] ? halves[0].split(':') : []
  const right = halves[1] ? halves[1].split(':') : []
  const missing = halves.length === 2 ? 8 - left.length - right.length : 0
  if (missing < 0 || (halves.length === 1 && left.length !== 8)) return undefined
  const words = [...left, ...Array.from({ length: missing }, () => '0'), ...right].map(w => Number.parseInt(w, 16))
  if (words.length !== 8 || !words.every(w => Number.isInteger(w) && w >= 0 && w <= 0xffff)) return undefined
  const [w0, w1, w2, w3, w4, w5, w6, w7] = words
  return w0 !== undefined && w1 !== undefined && w2 !== undefined && w3 !== undefined
    && w4 !== undefined && w5 !== undefined && w6 !== undefined && w7 !== undefined
    ? [w0, w1, w2, w3, w4, w5, w6, w7]
    : undefined
}

/** Matches loopback/unspecified hostnames including trailing-dot localhost, 127/8, 0.0.0.0, ::, ::1, and mapped/compat IPv6. */
export function isLoopbackHost(hostname: string): boolean {
  const normalized = hostname.replace(/\.+$/u, '').toLowerCase()
  const host = normalized.startsWith('[') && normalized.endsWith(']') ? normalized.slice(1, -1) : normalized
  if (host === 'localhost' || host.endsWith('.localhost')) return true
  const v4 = parseIpv4Octets(host)
  if (v4 !== undefined) return v4[0] === 127 || (v4[0] === 0 && v4[1] === 0 && v4[2] === 0 && v4[3] === 0)
  const v6 = parseIpv6Words(host)
  if (v6 === undefined) return false
  if (v6[0] !== 0 || v6[1] !== 0 || v6[2] !== 0 || v6[3] !== 0 || v6[4] !== 0) return false
  if (v6[5] === 0) {
    if (v6[6] === 0 && (v6[7] === 0 || v6[7] === 1)) return true
    return (v6[6] >> 8) === 127
  }
  if (v6[5] === 0xffff) {
    if ((v6[6] >> 8) === 127) return true
    return v6[6] === 0 && (v6[7] === 0 || v6[7] === 1)
  }
  return false
}

/** Owns workspace storage partitions independently from individual tab guests. */
export class DesktopBrowserGuests {
  private readonly partitions = new Map<string, string>()
  private readonly leases = new Map<DesktopBrowserLeaseId, GuestLease>()

  /** @param hostUrl - current authenticated DSH Host, which guests cannot request. */
  constructor(private readonly hostUrl: () => string | undefined) {}

  /**
   * Reserve one guest in a workspace's process-lifetime partition.
   * @param owner - authenticated primary application WebContents.
   * @param workspace - workspace identity received over IPC.
   * @returns opaque lease and the partition approved for it.
   */
  acquire(owner: WebContents, workspace: unknown): DesktopBrowserReservation {
    if (typeof workspace !== 'string' || workspace.length === 0 || workspace.length > 4096) {
      throw new Error('desktop browser: a workspace storage identity is required')
    }
    let partition = this.partitions.get(workspace)
    if (partition !== undefined) {
      this.partitions.delete(workspace)
      this.partitions.set(workspace, partition)
    } else {
      if (this.partitions.size >= MAX_PARTITIONS) {
        const activePartitions = new Set<string>()
        for (const lease of this.leases.values()) activePartitions.add(lease.partition)
        for (const [oldWorkspace, oldPartition] of this.partitions) {
          if (!activePartitions.has(oldPartition)) {
            this.partitions.delete(oldWorkspace)
            break
          }
        }
        if (this.partitions.size >= MAX_PARTITIONS) {
          throw new Error('desktop browser: workspace partition limit reached')
        }
      }
      partition = `dsh-sidebar-browser-${randomUUID()}`
      this.configureSession(session.fromPartition(partition))
      this.partitions.set(workspace, partition)
    }
    const lease = randomUUID() as DesktopBrowserLeaseId
    this.leases.set(lease, { owner, partition, attached: false })
    return { lease, partition }
  }

  /**
   * Release only a lease issued to this application window; workspace storage survives.
   * @param owner - authenticated IPC sender.
   * @param id - lease received over IPC.
   */
  async release(owner: WebContents, id: unknown): Promise<void> {
    if (typeof id !== 'string') throw new Error('desktop browser: invalid guest lease')
    const key = id as DesktopBrowserLeaseId
    const lease = this.leases.get(key)
    if (lease === undefined) return
    if (lease.owner !== owner) throw new Error('desktop browser: guest belongs to another window')
    lease.releaseInput?.()
    this.leases.delete(key)
    const guest = lease.guest
    if (guest !== undefined && !guest.isDestroyed()) {
      const destroyed = new Promise<void>((resolve) => { guest.once('destroyed', resolve) })
      guest.close({ waitForBeforeUnload: false })
      await destroyed
    }
  }

  /**
   * Install attachment checks before the application document can create a webview.
   * @param window - primary application window.
   * @param attachInput - attaches native input after guest ownership is verified and returns its disposer.
   */
  bind(window: BrowserWindow, attachInput: (guest: WebContents, name: DesktopBrowserLeaseId) => () => void): void {
    const owner = window.webContents
    const pendingAttach: DesktopBrowserLeaseId[] = []
    owner.on('will-attach-webview', (event, preferences, params) => {
      const id = typeof params.src === 'string' && params.src.startsWith('about:blank#')
        ? params.src.slice('about:blank#'.length) : ''
      const lease = this.leases.get(id as DesktopBrowserLeaseId)
      if (lease === undefined || lease.owner !== owner || lease.attached || params.partition !== lease.partition) {
        event.preventDefault()
        return
      }
      lease.attached = true
      pendingAttach.push(id as DesktopBrowserLeaseId)
      // Keep Electron's allowpopups dispatch flag; the guest handler still denies native windows.
      for (const key of Object.keys(preferences)) {
        if (key !== 'disablePopups') Reflect.deleteProperty(preferences, key)
      }
      Object.assign(preferences, {
        partition: lease.partition,
        nodeIntegration: false, nodeIntegrationInWorker: false, nodeIntegrationInSubFrames: false,
        contextIsolation: true, sandbox: true, webSecurity: true, allowRunningInsecureContent: false,
        webviewTag: false, plugins: false, navigateOnDragDrop: false, disableDialogs: true,
        devTools: !app.isPackaged,
      })
      params.httpreferrer = ''
    })
    owner.on('did-attach-webview', (_event, guest) => {
      let attachedLease: DesktopBrowserLeaseId | undefined
      const initialUrl = typeof guest.getURL === 'function' ? guest.getURL() : ''
      const initialFromUrl = initialUrl.startsWith('about:blank#')
        ? initialUrl.slice('about:blank#'.length) as DesktopBrowserLeaseId
        : undefined
      let initialLease: DesktopBrowserLeaseId | undefined
      if (initialFromUrl !== undefined) {
        initialLease = initialFromUrl
        const idx = pendingAttach.indexOf(initialFromUrl)
        if (idx >= 0) pendingAttach.splice(idx, 1)
      } else {
        initialLease = pendingAttach.shift()
      }
      // Always bind destruction cleanup immediately so pre-dom-ready failures cannot leak leases.
      guest.once('destroyed', () => {
        const targetId = attachedLease ?? initialLease
        if (targetId === undefined) return
        const lease = this.leases.get(targetId)
        if (lease !== undefined && lease.owner === owner && (lease.guest === undefined || lease.guest === guest)) {
          if (this.leases.delete(targetId)) lease.releaseInput?.()
        }
      })
      // The first document is an inert about:blank carrying the approved lease.
      // Bind on the main-process event before the renderer can navigate the ready guest.
      guest.once('dom-ready', () => {
        const url = guest.getURL()
        const id = (url.startsWith('about:blank#') ? url.slice('about:blank#'.length) : '') as DesktopBrowserLeaseId
        const lease = this.leases.get(id)
        if (lease === undefined || lease.owner !== owner || lease.guest !== undefined) {
          guest.close({ waitForBeforeUnload: false })
          return
        }
        lease.guest = guest
        attachedLease = id
        lease.releaseInput = attachInput(guest, id)
      })
      guest.setWindowOpenHandler(({ url, postBody }) => {
        const lease = attachedLease === undefined ? undefined : this.leases.get(attachedLease)
        if (attachedLease !== undefined && lease?.guest === guest && lease.owner === owner && !owner.isDestroyed()
          && postBody === undefined && this.allowedNavigation(url)) {
          const request: DesktopBrowserOpenRequest = { lease: attachedLease, url: new URL(url).href }
          owner.send(DESKTOP_IPC.browserOpenRequested, request)
        }
        return { action: 'deny' }
      })
      guest.on('will-frame-navigate', (event) => {
        if (event.isMainFrame && !this.allowedNavigation(event.url)) event.preventDefault()
      })
      guest.on('will-redirect', (event, url, _inPlace, mainFrame) => {
        if (mainFrame && !this.allowedNavigation(url)) event.preventDefault()
      })
      guest.on('will-attach-webview', (event) => { event.preventDefault() })
      guest.on('login', (event, _details, _authInfo, callback) => { event.preventDefault(); callback() })
    })
    const releaseAll = (): void => {
      for (const [id, lease] of this.leases) {
        if (lease.owner === owner) void this.release(owner, id).catch((error: unknown) => { console.error(error) })
      }
    }
    owner.on('did-start-navigation', (_event, _url, inPlace, mainFrame) => {
      if (mainFrame && !inPlace) releaseAll()
    })
    owner.on('render-process-gone', releaseAll)
    owner.once('destroyed', releaseAll)
  }

  private configureSession(browserSession: Session): void {
    browserSession.setPermissionRequestHandler((_contents, _permission, callback) => { callback(false) })
    browserSession.setPermissionCheckHandler(() => false)
    browserSession.setDevicePermissionHandler(() => false)
    browserSession.setDisplayMediaRequestHandler((_request, callback) => { callback({}) })
    browserSession.on('will-download', (event) => { event.preventDefault() })
    browserSession.webRequest.onBeforeRequest((details, callback) => {
      if (!URL.canParse(details.url)) {
        callback({ cancel: true })
        return
      }
      const url = new URL(details.url)
      const network = ['http:', 'https:', 'ws:', 'wss:'].includes(url.protocol)
      callback({ cancel: network
        ? url.username !== '' || url.password !== '' || this.isApplicationHost(url)
        : !['about:', 'data:', 'blob:'].includes(url.protocol) })
    })
  }

  private allowedNavigation(value: string): boolean {
    if (!URL.canParse(value)) return false
    const url = new URL(value)
    return ['http:', 'https:'].includes(url.protocol) && url.username === '' && url.password === ''
      && !this.isApplicationHost(url)
  }

  private isApplicationHost(url: URL): boolean {
    const value = this.hostUrl()
    if (value === undefined || !URL.canParse(value)) return false
    const host = new URL(value)
    return url.port === host.port
      && (url.hostname === host.hostname || isLoopbackHost(url.hostname))
  }
}
