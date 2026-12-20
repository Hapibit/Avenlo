import { EventEmitter } from 'node:events'
import type { BrowserWindow, Session, WebContents } from 'electron'
import { beforeEach, describe, expect, it, vi } from 'vitest'

type BeforeRequestHandler = (
  details: { url: string },
  callback: (response: { cancel: boolean }) => void,
) => void

const electronMock = vi.hoisted(() => {
  const beforeRequestHandlers = new Map<string, BeforeRequestHandler>()
  const sessions = new Map<string, Session>()
  const fromPartition = (partition: string): Session => {
    const existing = sessions.get(partition)
    if (existing !== undefined) return existing
    const fakeSession = {
      setPermissionRequestHandler: vi.fn(),
      setPermissionCheckHandler: vi.fn(),
      setDevicePermissionHandler: vi.fn(),
      setDisplayMediaRequestHandler: vi.fn(),
      on: vi.fn(),
      webRequest: {
        onBeforeRequest: (handler: BeforeRequestHandler) => {
          beforeRequestHandlers.set(partition, handler)
        },
      },
    }
    const typed: Session = fakeSession as never
    sessions.set(partition, typed)
    return typed
  }
  return { beforeRequestHandlers, sessions, fromPartition }
})

vi.mock('electron', () => ({
  app: { isPackaged: true },
  session: { fromPartition: electronMock.fromPartition },
}))

import { DesktopBrowserGuests, isLoopbackHost } from '../src/browser-guests.ts'

function createFakeOwner(): {
  window: BrowserWindow
  contents: EventEmitter & Pick<WebContents, 'send' | 'isDestroyed'>
} {
  const contents = Object.assign(new EventEmitter(), {
    send: vi.fn(),
    isDestroyed: () => false,
  })
  const window: BrowserWindow = { webContents: contents } as never
  return { window, contents }
}

function createFakeGuest(initialUrl: string): EventEmitter & {
  getURL: () => string
  close: ReturnType<typeof vi.fn>
  isDestroyed: () => boolean
  setWindowOpenHandler: ReturnType<typeof vi.fn>
} {
  let destroyed = false
  const guest = Object.assign(new EventEmitter(), {
    getURL: () => initialUrl,
    close: vi.fn(() => {
      if (!destroyed) {
        destroyed = true
        guest.emit('destroyed')
      }
    }),
    isDestroyed: () => destroyed,
    setWindowOpenHandler: vi.fn(),
  })
  return guest
}

describe('DesktopBrowserGuests security & lifecycle regressions', () => {
  beforeEach(() => {
    electronMock.beforeRequestHandlers.clear()
    electronMock.sessions.clear()
  })

  it('recognizes loopback host aliases and rejects non-loopback domains', () => {
    for (const host of [
      'localhost',
      'localhost.',
      'LOCALHOST..',
      'sub.localhost',
      'sub.localhost.',
      '127.0.0.1',
      '127.0.0.2',
      '127.255.255.254',
      '0.0.0.0',
      '::1',
      '[::1]',
      '[0:0:0:0:0:0:0:1]',
      '[::]',
      '[::ffff:7f00:1]',
      '[::ffff:127.0.0.1]',
      '[::ffff:0:0]',
      '[::ffff:0:1]',
      '[::7f00:1]',
      '[0:0:0:0:0:0:7f00:1]',
      '[0::1]',
      '[0:0::1]',
      '[::ffff:0.0.0.0]',
      '[::0.0.0.0]',
      '[0::ffff:127.0.0.1]',
    ]) {
      expect(isLoopbackHost(host), `expected loopback: ${host}`).toBe(true)
    }
    for (const host of [
      'example.com',
      '127.example.com',
      'localhost.example.com',
      '192.168.1.1',
      '[::ffff:0.0.5.1]',
      '[0:0:0:0:0:ffff:ffff:7f00:1]',
    ]) {
      expect(isLoopbackHost(host), `expected non-loopback: ${host}`).toBe(false)
    }
  })

  it('cancels malformed URLs and loopback host bypasses in onBeforeRequest', () => {
    const guests = new DesktopBrowserGuests(() => 'http://127.0.0.1:4310')
    const { contents } = createFakeOwner()
    const { partition } = guests.acquire(contents as never, 'ws-1')
    const handler = electronMock.beforeRequestHandlers.get(partition)
    expect(handler).toBeDefined()

    const check = (url: string): boolean => {
      let cancelled: boolean | undefined
      handler!({ url }, (response) => { cancelled = response.cancel })
      if (cancelled === undefined) throw new Error(`onBeforeRequest did not invoke callback for ${url}`)
      return cancelled
    }

    expect(check('http://[invalid')).toBe(true)
    expect(check('not-a-valid-url')).toBe(true)
    expect(check('http://localhost.:4310/api/health')).toBe(true)
    expect(check('http://127.0.0.2:4310/api/health')).toBe(true)
    expect(check('http://0.0.0.0:4310/api/health')).toBe(true)
    expect(check('http://[::ffff:127.0.0.1]:4310/api/health')).toBe(true)
    expect(check('http://[::127.0.0.1]:4310/api/health')).toBe(true)
    expect(check('http://[::ffff:0:1]:4310/api/health')).toBe(true)
    expect(check('http://sub.localhost:4310/api/health')).toBe(true)
    expect(check('https://example.com/')).toBe(false)
    expect(check('http://127.0.0.1:9999/other-port')).toBe(false)
  })

  it('cleans up leases when a guest is destroyed before dom-ready', async () => {
    const guests = new DesktopBrowserGuests(() => 'http://127.0.0.1:4310')
    const { window, contents } = createFakeOwner()
    const otherOwner = createFakeOwner().contents
    const attachInput = vi.fn(() => vi.fn())
    guests.bind(window, attachInput)

    const { lease, partition } = guests.acquire(contents as never, 'ws-cleanup')
    const attachEvent = { preventDefault: vi.fn() }
    contents.emit('will-attach-webview', attachEvent, {}, { src: `about:blank#${lease}`, partition })
    expect(attachEvent.preventDefault).not.toHaveBeenCalled()

    const guest = createFakeGuest(`about:blank#${lease}`)
    contents.emit('did-attach-webview', {}, guest)
    guest.emit('destroyed')

    // Because the lease was deleted on pre-dom-ready destroy, release by another owner is a no-op instead of throwing.
    await expect(guests.release(otherOwner as never, lease)).resolves.toBeUndefined()
    expect(attachInput).not.toHaveBeenCalled()
  })

  it('bounds cached workspace partitions to 64 entries by evicting oldest unused partitions', async () => {
    const guests = new DesktopBrowserGuests(() => 'http://127.0.0.1:4310')
    const { contents } = createFakeOwner()
    const owner: WebContents = contents as never

    const firstPartitions = new Map<string, string>()
    for (let i = 0; i < 70; i += 1) {
      const workspace = `ws-${i}`
      const reservation = guests.acquire(owner, workspace)
      firstPartitions.set(workspace, reservation.partition)
      await guests.release(owner, reservation.lease)
    }

    // Oldest workspace (ws-0) was evicted so re-acquiring allocates a new partition; newest (ws-69) stays cached.
    const reacquiredOld = guests.acquire(owner, 'ws-0')
    const reacquiredNew = guests.acquire(owner, 'ws-69')
    expect(reacquiredOld.partition).not.toBe(firstPartitions.get('ws-0'))
    expect(reacquiredNew.partition).toBe(firstPartitions.get('ws-69'))
    await guests.release(owner, reacquiredOld.lease)
    await guests.release(owner, reacquiredNew.lease)
  })
})
