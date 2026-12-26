import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { isKoffiModule, loadWin32KoffiModule, resolveKoffiWorkspaceEntry } from '../src/cua-driver-loader.ts'
import * as observation from './_test-barrel.ts'
import type { CuaDriverModule } from './_test-barrel.ts'

const tempDirs: string[] = []
afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true })
  }
})

function createStubModule(): CuaDriverModule {
  return {
    CuaDriver: {
      create: () => ({
        isAvailable: () => true,
        metadata: async () => ({ driverVersion: '0.28.0', contractVersion: '1' }),
        listToolsJson: async () => '{"tools":[]}',
        listWindows: async () => ({ windows: [] }),
        getWindowState: async input => ({ pid: input.pid, windowId: input.windowId, images: [] }),
        click: async () => ({ effect: 0, route: 0 }),
        drag: async () => ({ text: 'ok', rawJson: '{}', isError: false }),
        typeText: async () => ({ text: 'ok', rawJson: '{}', isError: false }),
        pressKey: async () => ({ text: 'ok', rawJson: '{}', isError: false }),
        hotkey: async () => ({ text: 'ok', rawJson: '{}', isError: false }),
        scroll: async () => ({ text: 'ok', rawJson: '{}', isError: false }),
        moveCursor: async () => ({ text: 'ok', rawJson: '{}', isError: false }),
        callTool: async () => ({ text: 'ok', rawJson: '{}', isError: false }),
        shutdown: async () => {},
      }),
    },
    ActionTarget: {
      Window: class { constructor(readonly inner: { readonly pid: number; readonly windowId: bigint }) {} },
      Desktop: class { constructor(readonly inner: { readonly displayId: string }) {} },
    },
    ClickPosition: {
      Element: class { constructor(readonly inner: { readonly elementToken: string }) {} },
      Coordinates: class { constructor(readonly inner: { readonly x: number; readonly y: number }) {} },
    },
    InputDeliveryMode: { Background: 0, Foreground: 1 },
  }
}

describe('cua-driver-loader', () => {
  it('supports explicit loadCuaDriver injection seam and rejects malformed injected modules', async () => {
    const stub = createStubModule()
    const loaded = await observation.loadCuaDriverModule({ loadCuaDriver: async () => stub })
    expect(loaded).toBe(stub)

    const invalidMod = JSON.parse('{}') as CuaDriverModule
    await expect(
      observation.loadCuaDriverModule({
        loadCuaDriver: async () => invalidMod,
      }),
    ).rejects.toMatchObject({ code: 'ACTION_DRIVER_UNAVAILABLE' })
  })

  it('falls back to upward node_modules/.pnpm/@trycua+cua-driver@0.28.0* when direct import fails and fails cleanly when absent', async () => {
    const workspaceEntry = observation.resolveCuaDriverWorkspaceEntry()
    expect(typeof workspaceEntry).toBe('string')
    expect(workspaceEntry).toContain('@trycua+cua-driver@0.28.0')
    expect(workspaceEntry).not.toContain('experimental')

    if (process.platform === 'win32') {
      const loaded = await observation.loadCuaDriverModule({
        directImport: async () => {
          const err = new Error("Cannot find package '@trycua/cua-driver'")
          Object.assign(err, { code: 'ERR_MODULE_NOT_FOUND' })
          throw err
        },
      })
      expect(observation.isCuaDriverModule(loaded)).toBe(true)
    }

    const emptyRoot = await mkdtemp(join(tmpdir(), 'cua-loader-empty-'))
    tempDirs.push(emptyRoot)
    await expect(
      observation.loadCuaDriverModule({
        startDir: emptyRoot,
        directImport: async () => {
          const err = new Error("Cannot find package '@trycua/cua-driver'")
          Object.assign(err, { code: 'ERR_MODULE_NOT_FOUND' })
          throw err
        },
      }),
    ).rejects.toMatchObject({ code: 'ACTION_DRIVER_UNAVAILABLE' })
  })

  it('loads koffi via loadWin32KoffiModule without Module._load hooks on Windows and returns null when absent', async () => {
    const emptyKoffiDir = await mkdtemp(join(tmpdir(), 'cua-koffi-empty-'))
    tempDirs.push(emptyKoffiDir)
    expect(resolveKoffiWorkspaceEntry(emptyKoffiDir)).toBeUndefined()
    const missing = loadWin32KoffiModule({
      startDir: emptyKoffiDir,
      directRequire: () => {
        const err = new Error("Cannot find module 'koffi'")
        Object.assign(err, { code: 'MODULE_NOT_FOUND' })
        throw err
      },
    })
    expect(missing).toBeNull()

    if (process.platform === 'win32') {
      const entry = resolveKoffiWorkspaceEntry()
      expect(typeof entry).toBe('string')
      expect(entry).toContain('koffi@')
      const koffiMod = loadWin32KoffiModule()
      expect(isKoffiModule(koffiMod)).toBe(true)
      expect(typeof koffiMod?.load).toBe('function')
    }
  })

  it('stops upward walk at pnpm-workspace boundary and rejects corrupt workspace candidate', async () => {

    // Workspace boundary stop: pnpm-workspace.yaml / .git halts upward walk cleanly.
    const repoBoundRoot = await mkdtemp(join(tmpdir(), 'cua-loader-bound-'))
    tempDirs.push(repoBoundRoot)
    const nestedStart = join(repoBoundRoot, 'packages', 'sub')
    await mkdir(nestedStart, { recursive: true })
    await writeFile(join(repoBoundRoot, 'pnpm-workspace.yaml'), 'packages:\n  - packages/*\n', 'utf8')
    expect(observation.resolveCuaDriverWorkspaceEntry(nestedStart)).toBeUndefined()

    // Corrupt candidate module in node_modules/.pnpm throws ACTION_DRIVER_UNAVAILABLE.
    const corruptBase = join(repoBoundRoot, 'corrupt-case')
    const corruptPkg = join(
      corruptBase,
      'node_modules',
      '.pnpm',
      '@trycua+cua-driver@0.28.0_corrupt',
      'node_modules',
      '@trycua',
      'cua-driver',
      'dist',
    )
    await mkdir(corruptPkg, { recursive: true })
    await writeFile(join(corruptPkg, 'index.js'), 'throw new Error("corrupt native addon")', 'utf8')
    await expect(
      observation.loadCuaDriverModule({
        startDir: corruptBase,
        directImport: async () => { throw new Error('direct missing') },
      }),
    ).rejects.toMatchObject({ code: 'ACTION_DRIVER_UNAVAILABLE' })
  })
})
