/** Web runtime URL publication, exposure warnings, and Loader/browser handoff readiness. */

import { EventEmitter } from 'node:events'
import { spawn, type ChildProcess } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { PassThrough } from 'node:stream'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import * as AppBoot from '@deepseek-ai/dsh-app-boot'
import { createLaunchEnvironmentSnapshot, DSH_LAUNCH_ENVIRONMENT_KEY } from '@deepseek-ai/dsh-launch-environment'
import { bindUrlHost, type WebServer } from '@deepseek-ai/dsh-host-webserver'
import { apply, Config, internals } from '../src/index.ts'

vi.mock('node:child_process', async importOriginal => ({
  ...await importOriginal<typeof import('node:child_process')>(),
  spawn: vi.fn(),
}))

let dist: string | undefined

beforeEach(() => {
  vi.stubEnv('SSH_CONNECTION', '')
  vi.stubEnv('SSH_TTY', '')
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.mocked(spawn).mockReset()
  vi.unstubAllEnvs()
  internals.resolveDistIndex = originalResolve
  internals.openBrowser = originalOpenBrowser
  if (dist !== undefined) rmSync(dist, { recursive: true, force: true })
  dist = undefined
})

const originalResolve = internals.resolveDistIndex
const originalOpenBrowser = internals.openBrowser

type BrowserLauncher = ChildProcess & { stderr: PassThrough }

/** Minimal browser-launcher process for the native handoff adapter. */
function launcher(): BrowserLauncher {
  return Object.assign(new EventEmitter(), { stderr: new PassThrough() }) as BrowserLauncher
}

/** Stage a dist fixture and point the bundle's resolver at it. */
function stageDist(): string {
  dist = mkdtempSync(join(tmpdir(), 'dsh-web-app-'))
  mkdirSync(join(dist, 'dist'))
  const index = join(dist, 'dist', 'index.html')
  writeFileSync(index, '<head></head><body>shell</body>')
  internals.resolveDistIndex = () => index
  return index
}

/** Web carrier without a network listener. */
function fakeHttpServer(host = '127.0.0.1'): { server: WebServer } {
  const server: Pick<WebServer, 'host' | 'port' | 'protocol' | 'getOrigin' | 'registerFallback' | 'renderIndex'> = {
    host,
    port: 4567,
    protocol: 'http:',
    getOrigin() { return `http://${bindUrlHost(host) ?? ''}:${String(this.port)}` },
    registerFallback: () => () => {},
    renderIndex: (html: string) => html,
  }
  return { server: server as WebServer }
}

/** Deterministic Host Connection face for URL publication and frontend injection. */
function provideConnection(ctx: Context): void {
  ctx.provide('connection', {
    // Adds the process token to the given canonical root, preserving any
    // public mount prefix the caller passed.
    authenticatedUrl(baseUrl: string) {
      const url = new URL(baseUrl)
      url.searchParams.set('token', 'test-token')
      return url.href
    },
    authorizeIndex: () => true,
    requestRejection: () => undefined,
    rpc: {},
  } as never)
}

/** A fake Loader whose settlement the test controls (the URL line waits on it). */
function provideLoader(ctx: Context, settle: () => Promise<void> = async () => {}): void {
  ctx.provide('loader', { await: settle, entries: () => [] } as never)
}

interface BashContribution {
  name: string
  variables: Record<string, { description: string }>
  resolve: () => Record<string, string>
}

describe('web-app runtime glue', () => {
  it.each([
    '127.0.0.1',
    '::ffff:127.0.0.1',
    '::ffff:7f00:1',
  ])('publishes the URL and surface context for %s before handing it to the browser', async (bind) => {
    stageDist()
    const ctx = new Context()
    onTestFinished(() => ctx.fiber.dispose())
    // Editor markers and a project .env SSH value do not establish a remote launch.
    ctx.provide(DSH_LAUNCH_ENVIRONMENT_KEY, createLaunchEnvironmentSnapshot([
      { source: 'process', values: { VSCODE_IPC_HOOK_CLI: '/tmp/local-vscode-ipc' } },
      { source: 'project-env', path: '/work/.env', values: { SSH_CONNECTION: 'stale-project-value' } },
    ]))
    const { server } = fakeHttpServer(bind)
    ctx.provide('webServer', server)
    provideConnection(ctx)
    const contributions: BashContribution[] = []
    ctx.provide('shellEnv', {
      register: (contribution: BashContribution) => {
        contributions.push(contribution)
        return () => {}
      },
    } as never)
    provideLoader(ctx)
    const lifecycle: string[] = []
    const log = vi.spyOn(console, 'log').mockImplementation((message) => { lifecycle.push(String(message)) })
    const openBrowser = vi.fn(async (url: string) => { lifecycle.push(`open:${url}`) })
    internals.openBrowser = openBrowser
    apply(ctx, new Config({ openBrowser: true, printUrl: true, surfaceContext: true }))
    await vi.waitFor(() => { expect(openBrowser).toHaveBeenCalled() })

    expect(log).toHaveBeenCalledWith('dsh web: http://127.0.0.1:4567/?token=test-token')
    expect(log).toHaveBeenCalledWith('dsh web: opening the default browser; pass --no-open to disable')
    expect(openBrowser).toHaveBeenCalledWith('http://127.0.0.1:4567/?token=test-token')
    expect(lifecycle).toEqual([
      'dsh web: http://127.0.0.1:4567/?token=test-token',
      'dsh web: opening the default browser; pass --no-open to disable',
      'open:http://127.0.0.1:4567/?token=test-token',
    ])
    const webRuntime = contributions.find(contribution => contribution.name === 'web-runtime')
    expect(webRuntime?.resolve()).toEqual({ DSH_WEB_URL: 'http://127.0.0.1:4567' })
    expect(ctx.webApp.getAdvertisedUrl()).toBe('http://127.0.0.1:4567')
  })

  it('advertises and opens the configured public root behind a prefix-stripping proxy', async () => {
    stageDist()
    const ctx = new Context()
    onTestFinished(() => ctx.fiber.dispose())
    const { server } = fakeHttpServer()
    ctx.provide('webServer', server)
    provideConnection(ctx)
    const contributions: BashContribution[] = []
    ctx.provide('shellEnv', {
      register: (contribution: BashContribution) => {
        contributions.push(contribution)
        return () => {}
      },
    } as never)
    provideLoader(ctx)
    const lifecycle: string[] = []
    vi.spyOn(console, 'log').mockImplementation((message) => { lifecycle.push(String(message)) })
    const openBrowser = vi.fn(async (url: string) => { lifecycle.push(`open:${url}`) })
    internals.openBrowser = openBrowser
    apply(ctx, new Config({
      openBrowser: true,
      printUrl: true,
      surfaceContext: true,
      publicUrl: 'https://proxy.example:8443/web',
    }))
    await vi.waitFor(() => { expect(openBrowser).toHaveBeenCalled() })

    expect(lifecycle).toEqual([
      'dsh web: https://proxy.example:8443/web/?token=test-token',
      'dsh web: opening the default browser; pass --no-open to disable',
      'open:https://proxy.example:8443/web/?token=test-token',
    ])
    const urlContribution = contributions.find(contribution => contribution.name === 'web-runtime')
    expect(urlContribution?.resolve()).toEqual({ DSH_WEB_URL: 'https://proxy.example:8443/web/' })
    // The service advertises the row's effective publicUrl, whether it came from --public-url or a profile override.
    expect(ctx.webApp.getAdvertisedUrl()).toBe('https://proxy.example:8443/web/')
  })

  it('publishes no readiness side effect when printing and browser opening are disabled', async () => {
    stageDist()
    const ctx = new Context()
    ctx.provide('webServer', fakeHttpServer().server)
    provideConnection(ctx)
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    const openBrowser = vi.fn(async () => {})
    internals.openBrowser = openBrowser
    apply(ctx, new Config({ openBrowser: false, printUrl: false, surfaceContext: true }))
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(log).not.toHaveBeenCalled()
    expect(openBrowser).not.toHaveBeenCalled()
    await ctx.fiber.dispose()
  })

  it('skips the surface context when disabled (the one-shot layer): no bash variables', async () => {
    stageDist()
    const ctx = new Context()
    ctx.provide('webServer', fakeHttpServer().server)
    provideConnection(ctx)
    const contributions: BashContribution[] = []
    ctx.provide('shellEnv', {
      register: (contribution: BashContribution) => {
        contributions.push(contribution)
        return () => {}
      },
    } as never)
    apply(ctx, new Config({ openBrowser: false, printUrl: false, surfaceContext: false }))
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(contributions).toEqual([])
    await ctx.fiber.dispose()
  })

  it.each([
    { bind: '127.0.0.1', printed: '127.0.0.1' },
    { bind: '::1', printed: '[::1]' },
    { bind: '0:0:0:0:0:ffff:7f08:a', printed: '127.8.0.10' },
    { bind: '::ffff:127.0.0.1%lo', printed: '127.0.0.1' },
    { bind: '::0.0.0.1', printed: '[::1]' },
    { bind: '::0.0.0.1%lo', printed: '[::1]' },
  ])('prints the $bind loopback address without warning or opening a browser', async ({ bind, printed }) => {
    stageDist()
    const ctx = new Context()
    onTestFinished(() => ctx.fiber.dispose())
    ctx.provide('webServer', fakeHttpServer(bind).server)
    provideConnection(ctx)
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const openBrowser = vi.fn(async () => {})
    internals.openBrowser = openBrowser
    apply(ctx, new Config({ openBrowser: false, printUrl: true, surfaceContext: true }))
    await vi.waitFor(() => { expect(log).toHaveBeenCalledWith(`dsh web: http://${printed}:4567/?token=test-token`) })
    expect(warn).not.toHaveBeenCalled()
    expect(openBrowser).not.toHaveBeenCalled()
  })

  it.each([
    { bind: '10.1.2.3', printed: '10.1.2.3' },
    // `::127.0.0.1` names the IPv6 address `::7f00:1`, so the tail spelling an
    // IPv4 loopback address makes it no loopback bind.
    { bind: '::127.0.0.1', printed: '[::7f00:1]' },
  ])('warns and advertises the $bind bind address when the listener is not loopback', async ({ bind, printed }) => {
    stageDist()
    const ctx = new Context()
    onTestFinished(() => ctx.fiber.dispose())
    ctx.provide('webServer', fakeHttpServer(bind).server)
    provideConnection(ctx)
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const openBrowser = vi.fn(async () => {})
    internals.openBrowser = openBrowser
    apply(ctx, new Config({ openBrowser: true, printUrl: true, surfaceContext: false }))
    await vi.waitFor(() => { expect(openBrowser).toHaveBeenCalled() })

    // A non-loopback bind has no loopback listener, so the printed and opened
    // root names the bind address; startup warns that the port is plain HTTP.
    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn).toHaveBeenCalledWith(
      `dsh web: listening on ${bind} over plain HTTP; restrict this port to a trusted proxy or network`,
    )
    expect(log).toHaveBeenCalledWith(`dsh web: http://${printed}:4567/?token=test-token`)
    expect(openBrowser).toHaveBeenCalledWith(`http://${printed}:4567/?token=test-token`)
  })


  it('drops an IPv6 zone id from the advertised URL', async () => {
    stageDist()
    const ctx = new Context()
    onTestFinished(() => ctx.fiber.dispose())
    // `::1%lo` listens on IPv6 loopback, but a zone id cannot appear in a URL;
    // the advertised form must stay a parseable address.
    ctx.provide('webServer', fakeHttpServer('::1%lo').server)
    provideConnection(ctx)
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    apply(ctx, new Config({ openBrowser: false, printUrl: true, surfaceContext: false }))
    await vi.waitFor(() => { expect(log).toHaveBeenCalled() })

    expect(log).toHaveBeenCalledWith('dsh web: http://[::1]:4567/?token=test-token')
  })

  it.each(['fe80::1%lo', '::127.0.0.1%lo'])('refuses its own activation when %s carries an interface zone id', async (bind) => {
    stageDist()
    // A zone id cannot appear in a URL, and a non-loopback bind that names one
    // has no root this runtime can prove reachable: this row must fail rather
    // than let a boot continue without an advertised entry point.
    const ctx = new Context()
    onTestFinished(() => ctx.fiber.dispose())
    ctx.provide('webServer', fakeHttpServer(bind).server)
    expect(() => { apply(ctx, new Config({ openBrowser: false, printUrl: true, surfaceContext: false })) })
      .toThrow(/carries an interface zone id, which no URL can express; pass --public-url/u)

    // A declared root makes the same bind usable.
    const declared = new Context()
    onTestFinished(() => declared.fiber.dispose())
    declared.provide('webServer', fakeHttpServer(bind).server)
    provideConnection(declared)
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    apply(declared, new Config({
      openBrowser: false, printUrl: true, surfaceContext: false, publicUrl: 'https://app.example/ui/',
    }))
    await vi.waitFor(() => { expect(log).toHaveBeenCalled() })
    expect(log).toHaveBeenCalledWith('dsh web: https://app.example/ui/?token=test-token')
  })


  it('does not publish readiness again when Connection reloads', async () => {
    stageDist()
    const ctx = new Context()
    ctx.provide('webServer', fakeHttpServer().server)
    const first = ctx.plugin((connectionCtx: Context) => { provideConnection(connectionCtx) })
    await first
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    apply(ctx, new Config({ openBrowser: false, printUrl: true, surfaceContext: true }))
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(log).toHaveBeenCalledTimes(1)

    await first.dispose()
    await ctx.plugin((connectionCtx: Context) => { provideConnection(connectionCtx) })
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(log).toHaveBeenCalledTimes(1)
    await ctx.fiber.dispose()
  })

  it('advertises the loopback URL when the composition sets publicUrl to null', async () => {
    stageDist()
    const ctx = new Context()
    onTestFinished(() => ctx.fiber.dispose())
    ctx.provide('webServer', fakeHttpServer().server)
    provideConnection(ctx)
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    apply(ctx, new Config({ openBrowser: false, printUrl: true, surfaceContext: false, publicUrl: null as never }))
    await vi.waitFor(() => { expect(log).toHaveBeenCalledWith('dsh web: http://127.0.0.1:4567/?token=test-token') })
  })

  it.each([
    ['SSH_CONNECTION', '10.0.0.2 55000 10.0.0.9 22'],
    ['SSH_TTY', '/dev/pts/3'],
  ] as const)('prints the host URL but skips browser handoff when %s marks an SSH launch', async (name, value) => {
    vi.stubEnv(name, value)
    stageDist()
    const ctx = new Context()
    ctx.provide('webServer', fakeHttpServer().server)
    provideConnection(ctx)
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    const openBrowser = vi.fn(async () => {})
    internals.openBrowser = openBrowser
    apply(ctx, new Config({ openBrowser: true, printUrl: true, surfaceContext: false }))
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(log).toHaveBeenCalledWith('dsh web: http://127.0.0.1:4567/?token=test-token')
    expect(openBrowser).not.toHaveBeenCalled()
    await ctx.fiber.dispose()
  })

  it('defers readiness publication until Loader settlement and drops it on failure or teardown', async () => {
    stageDist()
    const openBrowser = vi.fn(async () => {})
    internals.openBrowser = openBrowser
    // Settlement path: both actions wait for loader.await() so their consumers
    // can request the complete app immediately.
    const settled = new Context()
    settled.provide('webServer', fakeHttpServer().server)
    provideConnection(settled)
    let release: () => void
    const settlement = new Promise<void>((resolve) => { release = resolve })
    provideLoader(settled, () => settlement)
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    apply(settled, new Config({ openBrowser: true, printUrl: true, surfaceContext: true }))
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(log).not.toHaveBeenCalled()
    expect(openBrowser).not.toHaveBeenCalled()
    release!()
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(log).toHaveBeenCalledWith('dsh web: http://127.0.0.1:4567/?token=test-token')
    expect(openBrowser).toHaveBeenCalledWith('http://127.0.0.1:4567/?token=test-token')
    await settled.fiber.dispose()

    // Failed path: Loader reports the sibling failure; the app prints no URL
    // for a process that is about to exit.
    log.mockClear()
    openBrowser.mockClear()
    const failed = new Context()
    failed.provide('webServer', fakeHttpServer().server)
    provideConnection(failed)
    provideLoader(failed, async () => { throw new Error('boot failed') })
    apply(failed, new Config({ openBrowser: true, printUrl: true, surfaceContext: true }))
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(log).not.toHaveBeenCalled()
    expect(openBrowser).not.toHaveBeenCalled()
    await failed.fiber.dispose()

    // Torn-down path: settlement resolves after the webserver is gone — no
    // line, no crash.
    log.mockClear()
    openBrowser.mockClear()
    const torn = new Context()
    const child = torn.plugin((childCtx: Context) => {
      childCtx.provide('webServer', fakeHttpServer().server)
      provideConnection(childCtx)
    })
    await child
    let releaseTorn: () => void
    const tornSettlement = new Promise<void>((resolve) => { releaseTorn = resolve })
    provideLoader(torn, () => tornSettlement)
    apply(torn, new Config({ openBrowser: true, printUrl: true, surfaceContext: true }))
    await new Promise(resolve => setTimeout(resolve, 0))
    await child.dispose() // the webServer service goes away
    releaseTorn!()
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(log).not.toHaveBeenCalled()
    expect(openBrowser).not.toHaveBeenCalled()
    await torn.fiber.dispose()
  })

  it.each([
    { id: 'webserver', announces: false },
    { id: 'modules', announces: false },
    { id: 'connection', announces: false },
    { id: 'optional-tool', announces: true },
  ])('announces readiness=$announces after the $id sibling fails', async ({ id, announces }) => {
    stageDist()
    const ctx = new Context()
    onTestFinished(() => ctx.fiber.dispose())
    ctx.baseUrl = 'file:///'
    ctx.provide('webServer', fakeHttpServer().server)
    provideConnection(ctx)
    await ctx.plugin(Loader)
    ctx.loader.builtins.failure = () => { throw new Error('sibling rejected') }
    await ctx.loader.root.update([{ id, name: 'cordis:failure' }])
    await ctx.loader.await()
    await expect(ctx.loader.resolve(id).fiber?.await()).rejects.toThrow('sibling rejected')
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    const openBrowser = vi.fn(async () => {})
    internals.openBrowser = openBrowser
    const audit = vi.spyOn(AppBoot, 'auditStartupEntries')
    apply(ctx, new Config({ openBrowser: true, printUrl: true, surfaceContext: false }))
    await vi.waitFor(() => { expect(audit).toHaveBeenCalledOnce() })
    await Promise.allSettled(audit.mock.results.map(result => result.value as Promise<void>))
    if (announces) {
      expect(log).toHaveBeenCalledWith('dsh web: http://127.0.0.1:4567/?token=test-token')
      expect(openBrowser).toHaveBeenCalledWith('http://127.0.0.1:4567/?token=test-token')
    } else {
      expect(log).not.toHaveBeenCalled()
      expect(openBrowser).not.toHaveBeenCalled()
    }
  })

  it('anchors the dist index on the frontend package manifest without requiring a built dist', () => {
    // The production resolver (not the test hook): the anchor resolves on any
    // checkout, built or not — dist existence is the fallback owner's
    // request-time concern, so a dist-less composition (the static worker
    // preview ships its own page) still boots.
    expect(originalResolve()).toMatch(/dist[/\\]index\.html$/)
  })

  it.each([
    ['Error', new Error('no desktop'), 'no desktop'],
    ['non-Error', 'desktop unavailable', 'desktop unavailable'],
  ] as const)('keeps the server running and reports the manual URL when a browser failure is %s', async (_kind, failure, reason) => {
    stageDist()
    const ctx = new Context()
    ctx.provide('webServer', fakeHttpServer().server)
    provideConnection(ctx)
    internals.openBrowser = vi.fn(async () => { throw failure })
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    const diagnostic = vi.spyOn(console, 'error').mockImplementation(() => {})
    apply(ctx, new Config({ openBrowser: true, printUrl: false, surfaceContext: false }))
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(log).toHaveBeenCalledWith('dsh web: opening the default browser; pass --no-open to disable')
    expect(diagnostic).toHaveBeenCalledWith(
      `web-app: could not open the default browser because ${reason}; use the dsh web URL printed at startup`,
    )
    expect(ctx.get('webServer')).toBeDefined()
    await ctx.fiber.dispose()
  })

  it('scrubs the helper environment and reports helper spawn or exit failures', async () => {
    vi.stubEnv('DEEPSEEK_API_KEY', 'must-not-reach-browser')
    vi.stubEnv('DSH_HOME', '/must-not-reach-browser')
    const completed = launcher()
    vi.mocked(spawn).mockReturnValueOnce(completed)
    const completion = originalOpenBrowser('http://127.0.0.1:4567')
    const [command, args, options] = vi.mocked(spawn).mock.calls[0]!
    expect(command).toBe(process.execPath)
    expect(args).toEqual([
      '--input-type=module',
      '--eval', expect.stringContaining('await import('),
      '--', 'http://127.0.0.1:4567',
    ])
    expect(args?.[2]).toContain("if (process.platform === 'win32')")
    expect(args?.[2]).toContain('launcher.ref()')
    expect(options?.env).not.toHaveProperty('DEEPSEEK_API_KEY')
    expect(options?.env).not.toHaveProperty('DSH_HOME')
    expect(options?.env?.PATH).toBe(process.env.PATH)
    expect(options?.stdio).toEqual(['ignore', 'inherit', 'pipe'])
    completed.emit('close', 0)
    await expect(completion).resolves.toBeUndefined()
    expect(completed.listenerCount('error')).toBe(0)

    const completedWithStderr = launcher()
    vi.mocked(spawn).mockReturnValueOnce(completedWithStderr)
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
    const completionWithStderr = originalOpenBrowser('http://127.0.0.1:4567')
    completedWithStderr.stderr?.write('launcher note\n')
    completedWithStderr.emit('close', 0)
    await expect(completionWithStderr).resolves.toBeUndefined()
    expect(stderr).toHaveBeenCalledWith('launcher note\n')

    const failedWithReason = launcher()
    vi.mocked(spawn).mockReturnValueOnce(failedWithReason)
    const reasonFailure = originalOpenBrowser('http://127.0.0.1:4567')
    const reasonAssertion = expect(reasonFailure).rejects.toThrow('desktop unavailable')
    failedWithReason.stderr?.write('Error: desktop unavailable\n    at fixture')
    failedWithReason.emit('close', 1)
    await reasonAssertion

    const failed = launcher()
    vi.mocked(spawn).mockReturnValueOnce(failed)
    const failure = originalOpenBrowser('http://127.0.0.1:4567')
    const failureAssertion = expect(failure).rejects.toThrow('exited with code 3')
    await Promise.resolve()
    failed.emit('close', 3)
    await failureAssertion

    const errored = launcher()
    vi.mocked(spawn).mockReturnValueOnce(errored)
    const error = originalOpenBrowser('http://127.0.0.1:4567')
    const errorAssertion = expect(error).rejects.toThrow('spawn failed')
    await Promise.resolve()
    errored.emit('error', new Error('spawn failed'))
    await errorAssertion
    expect(errored.listenerCount('close')).toBe(0)
  })
})

describe('web-app bundle composition', () => {
  it('mounts the moved Avenlo host plugins alongside pet and UI companions across presets', async () => {
    const root = fileURLToPath(new URL('..', import.meta.url))
    const manifest = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8')) as {
      dependencies?: Record<string, string>
      dsh?: { bundle?: { patch?: string | string[] } }
    }
    const patchList = Array.isArray(manifest.dsh?.bundle?.patch)
      ? manifest.dsh.bundle.patch
      : manifest.dsh?.bundle?.patch !== undefined
        ? [manifest.dsh.bundle.patch]
        : []
    expect(patchList[0]).toBe('./cordis.patch.yml')

    const hostRows = AppBoot.loadOverlayPatches('web-app-cordis', resolve(root, 'cordis.patch.yml'))
      .flatMap(patch => patch.insert ?? [])
    for (const [id, pkg, entry = pkg] of [
      ['avenlo-memory', '@deepseek-ai/dsh-avenlo-memory'],
      ['avenlo-graph', '@deepseek-ai/dsh-avenlo-graph'],
      ['avenlo-companion', '@deepseek-ai/dsh-avenlo-companion'],
      ['avenlo-voice', '@deepseek-ai/dsh-avenlo-voice'],
      ['avenlo-pet', '@deepseek-ai/dsh-avenlo-pet'],
      ['avenlo-observation', '@deepseek-ai/dsh-avenlo-observation'],
      ['avenlo-explain', '@deepseek-ai/dsh-avenlo-explain'],
      ['avenlo-practice', '@deepseek-ai/dsh-avenlo-practice'],
      ['avenlo-qq', '@deepseek-ai/dsh-avenlo-qq'],
    ] as const) {
      const row = hostRows.find(candidate => candidate.id === id)
      expect(row, `${id} must be inserted by web-app/cordis.patch.yml so all presets receive it`).toMatchObject({ id, name: entry })
      expect(row?.disabled, `${id} must not be disabled in web-app`).not.toBe(true)
      expect(manifest.dependencies, `${pkg} must be declared in web-app/package.json`).toHaveProperty(pkg)
      for (const presetPatch of patchList.filter(file => file.startsWith('./presets/'))) {
        const entries = AppBoot.loadOverlayPatches('web-app-preset', resolve(root, presetPatch))
          .flatMap(patch => patch.insert ?? [])
        expect(entries).not.toContainEqual(expect.objectContaining({ id }))
      }
    }
    const knowledgeLayer = AppBoot.loadOverlayPatches('avenlo-knowledge', resolve(root, '../../avenlo/knowledge/cordis.patch.yml'))
      .flatMap(patch => patch.insert ?? [])
    expect(hostRows.filter(row => row.id === 'avenlo-knowledge' || row.id === 'ui-avenlo-knowledge')).toEqual([])
    expect(knowledgeLayer).toMatchObject([
      { id: 'avenlo-knowledge', name: '@deepseek-ai/dsh-avenlo-knowledge/raglite' },
      { id: 'ui-avenlo-knowledge', name: '@deepseek-ai/dsh-client-ui-avenlo-knowledge' },
    ])
    expect(hostRows).not.toContainEqual(expect.objectContaining({ name: '@deepseek-ai/dsh-avenlo-knowledge' }))
    expect(hostRows).not.toContainEqual(expect.objectContaining({ name: '@deepseek-ai/dsh-avenlo-knowledge/soren' }))

    const composed = AppBoot.composeEntries(
      patchList.map(file => AppBoot.loadOverlayPatches('web-app-bundle', resolve(root, file))),
    )
    for (const [id, pkg] of [
      ['avenlo-memory', '@deepseek-ai/dsh-avenlo-memory'],
      ['avenlo-graph', '@deepseek-ai/dsh-avenlo-graph'],
      ['avenlo-companion', '@deepseek-ai/dsh-avenlo-companion'],
      ['avenlo-voice', '@deepseek-ai/dsh-avenlo-voice'],
      ['avenlo-pet', '@deepseek-ai/dsh-avenlo-pet'],
      ['avenlo-qq', '@deepseek-ai/dsh-avenlo-qq'],
      ['ui-avenlo-graph', '@deepseek-ai/dsh-client-ui-avenlo-graph'],
      ['ui-avenlo-memory', '@deepseek-ai/dsh-client-ui-avenlo-memory'],
      ['ui-avenlo-pet', '@deepseek-ai/dsh-client-ui-avenlo-pet'],
    ] as const) {
      const entry = composed.find(candidate => candidate.id === id)
      expect(entry, `${id} must be active in composed dsh-web-app`).toMatchObject({ id, name: pkg })
      expect(entry?.disabled, `${id} must not be disabled in composed dsh-web-app`).not.toBe(true)
      expect(manifest.dependencies, `${pkg} must be declared in web-app/package.json`).toHaveProperty(pkg)
    }
    expect(composed.find(candidate => candidate.id === 'avenlo-pet')?.config).toEqual({ autoProvisionBuiltin: true })
    expect(composed.find(candidate => candidate.id === 'preset-standard')?.config).toMatchObject({ id: 'standard', order: 1 })
    expect(composed.find(candidate => candidate.id === 'preset-super-agent')?.config).toMatchObject({ id: 'super-agent', order: 5 })
    const devEntry = composed.find(candidate => candidate.id === 'harness-dev-context')
    expect(devEntry?.disabled).toEqual({ __jsExpr: "process.env.DSH_HARNESS_DEV_CONTEXT !== '1'" })
    expect(devEntry).toBeDefined()
    if (devEntry === undefined) return

    for (const [envValue, expectedDisabled] of [['', true], ['1', false]] as const) {
      vi.stubEnv('DSH_HARNESS_DEV_CONTEXT', envValue)
      const probe = new Context()
      let mounted = false
      probe.baseUrl = 'file:///'
      await probe.plugin(Loader).await()
      probe.loader.builtins['harness-dev-test'] = () => { mounted = true }
      try {
        await probe.loader.root.update([{ ...devEntry, name: 'cordis:harness-dev-test' }])
        await probe.loader.await()
        expect(probe.loader.resolve('harness-dev-context').disabled).toBe(expectedDisabled)
        expect(mounted).toBe(!expectedDisabled)
      } finally {
        await probe.fiber.dispose()
        vi.unstubAllEnvs()
      }
    }
  })
})
