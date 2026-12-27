import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { deflateSync } from 'node:zlib'
import { afterEach, describe, expect, it, vi } from 'vitest'

const psExecMock = vi.hoisted(() => ({
  handler: undefined as ((extraEnv: Readonly<Record<string, string>>) => string) | undefined,
}))
vi.mock('node:child_process', async () => {
  const actual = await vi.importActual<typeof import('node:child_process')>('node:child_process')
  return {
    ...actual,
    execFile(
      file: string,
      args: readonly string[],
      options: { readonly env?: Readonly<Record<string, string>> },
      cb: (err: Error | null, stdout: string, stderr: string) => void,
    ) {
      if (file === 'powershell.exe' && psExecMock.handler !== undefined) {
        try {
          const out = psExecMock.handler(options.env ?? {})
          queueMicrotask(() => { cb(null, out, '') })
        } catch (err) {
          queueMicrotask(() => { cb(err instanceof Error ? err : new Error(String(err)), '', String(err)) })
        }
        return {
          stdin: { end: () => {} },
          once: () => {},
          kill: () => true,
        }
      }
      return actual.execFile(file, [...args], options, cb)
    },
  }
})
import { desktopRuntimeFileExclusion } from '../../../../apps/desktop/scripts/runtime-file-policy.ts'
import { createLinuxObservationBackend, probeLinuxDesktopCapabilities } from '../src/backend-linux.ts'
import { checkMacOsTccPermissions, createMacOsObservationBackend } from '../src/backend-macos.ts'
import {
  createWin11McpL1Connector,
  createWinComL1Connector,
  discoverWin11McpCapabilities,
  routeL1OrFallback,
} from '../src/l1-connectors.ts'
import type { CuaDriverModule } from '../src/types.ts'

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff
  for (let i = 0; i < bytes.length; i += 1) {
    c ^= bytes[i] ?? 0
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1)
    }
  }
  return (c ^ 0xffffffff) >>> 0
}

function makeSolidPng(width: number, height: number): Uint8Array {
  const sig = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  const chunk = (type: string, data: Uint8Array): Uint8Array => {
    const out = new Uint8Array(12 + data.length)
    const view = new DataView(out.buffer)
    view.setUint32(0, data.length, false)
    out[4] = type.charCodeAt(0)
    out[5] = type.charCodeAt(1)
    out[6] = type.charCodeAt(2)
    out[7] = type.charCodeAt(3)
    out.set(data, 8)
    view.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)), false)
    return out
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8
  ihdr[9] = 6
  const stride = width * 4
  const raw = Buffer.alloc(height * (stride + 1))
  for (let y = 0; y < height; y += 1) {
    const row = y * (stride + 1)
    raw[row] = 0
    for (let x = 0; x < width; x += 1) {
      const p = row + 1 + x * 4
      raw[p] = 220
      raw[p + 1] = 230
      raw[p + 2] = 240
      raw[p + 3] = 255
    }
  }
  return Buffer.concat([sig, chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', new Uint8Array(0))])
}

function createFakeCuaModule(options: {
  readonly windowId?: bigint
  readonly escalateClick?: boolean
  readonly onAction?: (kind: string, payload: unknown) => void
} = {}): CuaDriverModule {
  const samplePng = makeSolidPng(160, 100)
  const pngB64 = Buffer.from(samplePng).toString('base64')
  const winId = options.windowId ?? 4201n

  return {
    CuaDriver: {
      create: () => ({
        isAvailable: () => true,
        metadata: async () => ({ driverVersion: '0.28.0', contractVersion: '1' }),
        listToolsJson: async () => '{"tools":[]}',
        listWindows: async () => ({
          windows: [
            {
              windowId: winId,
              pid: 2048,
              appName: 'wps',
              title: 'Q3 Report.xlsx',
              bounds: { x: 10, y: 20, width: 800, height: 600 },
              isOnScreen: true,
              zIndex: 10n,
            },
          ],
        }),
        getWindowState: async input => ({
          pid: 2048,
          windowId: winId,
          snapshotId: 'snap-m4a-1',
          appName: 'wps',
          windowTitle: 'Q3 Report.xlsx',
          screenshotWidth: 160,
          screenshotHeight: 100,
          windowBounds: { x: 10, y: 20, width: 800, height: 600 },
          ...(input.includeAccessibilityTree === false
            ? {}
            : {
              elements: [
                {
                  elementIndex: 1n,
                  role: 'button',
                  depth: 2,
                  elementToken: 'tok-save',
                  label: '保存',
                  enabled: true,
                  actions: ['Invoke'],
                  frame: { x: 40, y: 60, width: 80, height: 30 },
                },
              ],
            }),
          images: [{ mimeType: 'image/png', dataBase64: pngB64 }],
        }),
        click: async (input) => {
          options.onAction?.('click', input)
          if (options.escalateClick) {
            return {
              effect: 4,
              route: 1,
              escalation: { target: 1, reason: 0 },
            }
          }
          return {
            effect: 0,
            route: 0,
            delivery: { mode: input.deliveryMode ?? 0, deliveredCount: 1 },
          }
        },
        drag: async (input) => {
          options.onAction?.('drag', input)
          return { text: 'ok', rawJson: '{}', isError: false }
        },
        typeText: async (input) => {
          options.onAction?.('type_text', input)
          return { text: 'ok', rawJson: '{}', isError: false }
        },
        pressKey: async (input) => {
          options.onAction?.('press_key', input)
          return { text: 'ok', rawJson: '{}', isError: false }
        },
        hotkey: async (input) => {
          options.onAction?.('hotkey', input)
          return { text: 'ok', rawJson: '{}', isError: false }
        },
        scroll: async (input) => {
          options.onAction?.('scroll', input)
          return { text: 'ok', rawJson: '{}', isError: false }
        },
        moveCursor: async (input) => {
          options.onAction?.('hover', input)
          return { text: 'ok', rawJson: '{}', isError: false }
        },
        callTool: async (name, argsJson) => {
          options.onAction?.(name, JSON.parse(argsJson))
          if (name === 'zoom') {
            return {
              text: 'zoom ok',
              rawJson: JSON.stringify({ width: 160, height: 100, pngBase64: pngB64 }),
              isError: false,
            }
          }
          if (name === 'verify_state') {
            return {
              text: 'verified',
              rawJson: JSON.stringify({ status: 0, stable: true, samples: 1 }),
              isError: false,
            }
          }
          return { text: 'ok', rawJson: '{}', isError: false }
        },
        shutdown: async () => {},
      }),
    },
    ActionTarget: {
      Window: class { constructor(readonly inner: unknown) {} },
      Desktop: class { constructor(readonly inner: unknown) {} },
    },
    ClickPosition: {
      Element: class { constructor(readonly inner: unknown) {} },
      Coordinates: class { constructor(readonly inner: unknown) {} },
    },
    InputDeliveryMode: { Background: 0, Foreground: 1 },
    ScrollDirection: { Up: 0, Down: 1, Left: 2, Right: 3 },
  }
}

const tempDirs: string[] = []
afterEach(() => {
  vi.restoreAllMocks()
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('Milestone M4a: WinCOM & Win11 MCP L1 Connectors', () => {
  it('validates WinCOM parameters strictly and blocks injection / arbitrary eval / invalid ranges', async () => {
    const connector = createWinComL1Connector({
      platform: 'win32',
      probeProgId: async cands => cands[0] ?? null,
      executeCom: async () => ({ ok: true }),
    })
    const signal = new AbortController().signal

    await expect(connector.execute(
      { connector: 'wincom', operation: 'run_macro', params: { app: 'excel' } },
      signal,
    )).rejects.toMatchObject({ code: 'INVALID_ACTION' })

    await expect(connector.execute(
      { connector: 'wincom', operation: 'read_range', params: { app: 'excel', range: 'A1; Remove-Item C:\\' } },
      signal,
    )).rejects.toMatchObject({ code: 'INVALID_ACTION' })

    await expect(connector.execute(
      {
        connector: 'wincom',
        operation: 'set_cell_value',
        params: { app: 'excel', cell: 'B2', value: "=CMD|' /C calc'!A0", r1Consented: true },
      },
      signal,
    )).rejects.toMatchObject({ code: 'INVALID_ACTION' })

    await expect(connector.execute(
      {
        connector: 'wincom',
        operation: 'set_cell_value',
        params: { app: 'excel', cell: 'B2', value: '=SUM(A1:A5)', r1Consented: true },
      },
      signal,
    )).rejects.toMatchObject({ code: 'INVALID_ACTION' })

    await expect(connector.execute(
      {
        connector: 'wincom',
        operation: 'export_pdf',
        params: { app: 'word', outputPath: '..\\..\\secret.pdf', r2Confirmed: true },
      },
      signal,
    )).rejects.toMatchObject({ code: 'INVALID_ACTION' })

    await expect(connector.execute(
      { connector: 'wincom', operation: 'read_range', params: { app: 'word', range: 'A1:B2' } },
      signal,
    )).rejects.toMatchObject({ code: 'INVALID_ACTION' })

    // maxChars validation: 0 / >32768 / float reject with INVALID_ACTION.
    for (const badMax of [0, 32_769, 12.5]) {
      await expect(connector.execute(
        { connector: 'wincom', operation: 'read_document_text', params: { app: 'word', maxChars: badMax } },
        signal,
      )).rejects.toMatchObject({ code: 'INVALID_ACTION' })
    }
  })

  it('exercises defaultProbeAndExecuteCom combined PowerShell path, cachedProgIdByApp invalidation, and maxChars pass-through', async () => {
    const seenPayloads: Array<Record<string, unknown>> = []
    let failMode = false
    psExecMock.handler = (env) => {
      const payload = JSON.parse(env.AVENLO_WINCOM_PAYLOAD ?? '{}') as Record<string, unknown>
      seenPayloads.push(payload)
      if (failMode) {
        return JSON.stringify({ ok: false, reason: 'com_progid_absent' })
      }
      return JSON.stringify({ ok: true, progId: 'KWPS.Application', text: 'Document body' })
    }
    try {
      const connector = createWinComL1Connector({ platform: 'win32' })
      const signal = new AbortController().signal
      const ok1 = await connector.execute(
        { connector: 'wincom', operation: 'read_document_text', params: { app: 'wps_writer', maxChars: 256 } },
        signal,
      )
      expect(ok1.ok).toBe(true)
      expect(ok1.data?.progId).toBe('KWPS.Application')
      expect(seenPayloads[0]?.maxChars).toBe(256)
      expect(seenPayloads[0]?.progId).toBeUndefined()

      // Subsequent call reuses cachedProgIdByApp ('KWPS.Application').
      const ok2 = await connector.execute(
        { connector: 'wincom', operation: 'read_document_text', params: { app: 'wps_writer' } },
        signal,
      )
      expect(ok2.ok).toBe(true)
      expect(seenPayloads[1]?.progId).toBe('KWPS.Application')

      // COM absent invalidates cachedProgIdByApp cleanly and falls back to GUI.
      failMode = true
      const absent = await connector.execute(
        { connector: 'wincom', operation: 'read_document_text', params: { app: 'wps_writer' } },
        signal,
      )
      expect(absent.ok).toBe(false)
      expect(absent.handled).toBe(false)
      expect(absent.data?.reason).toBe('com_progid_absent')

      failMode = false
      await connector.execute(
        { connector: 'wincom', operation: 'read_document_text', params: { app: 'wps_writer' } },
        signal,
      )
      expect(seenPayloads[3]?.progId).toBeUndefined()
    } finally {
      psExecMock.handler = undefined
    }
  })

  it('enforces R0/R1/R2 risk gating and executes structured Excel/WPS/Word operations via COM seam', async () => {
    const calls: Array<{ progId: string; op: string }> = []
    const connector = createWinComL1Connector({
      platform: 'win32',
      probeProgId: async cands => (cands.includes('KET.Application') ? 'KET.Application' : (cands[0] ?? null)),
      executeCom: async (input) => {
        calls.push({ progId: input.progId, op: input.payload.operation })
        return { value: [['季度', '收入'], ['Q3', 128000]] }
      },
    })
    const signal = new AbortController().signal

    // R0 read succeeds without control consent.
    const r0 = await connector.execute(
      { connector: 'wincom', operation: 'read_range', params: { app: 'wps_et', sheet: '财报', range: 'A1:B2' } },
      signal,
    )
    expect(r0.ok).toBe(true)
    expect(r0.handled).toBe(true)
    expect(r0.data?.progId).toBe('KET.Application')
    expect(r0.data?.riskTier).toBe('R0')

    // R1 write denied without r1Consented, succeeds with r1Consented.
    await expect(connector.execute(
      { connector: 'wincom', operation: 'set_cell_value', params: { app: 'excel', cell: 'C3', value: 42 } },
      signal,
    )).rejects.toMatchObject({ code: 'CONTROL_DENIED' })

    const r1 = await connector.execute(
      {
        connector: 'wincom',
        operation: 'write_range',
        params: { app: 'excel', range: 'A1:B2', values: [['名称', '数值'], ['测试', 99]], r1Consented: true },
      },
      signal,
    )
    expect(r1.ok).toBe(true)
    expect(r1.data?.progId).toBe('Excel.Application')
    expect(r1.data?.riskTier).toBe('R1')

    // R2 overwrite/export denied without r2Confirmed, succeeds with r2Confirmed.
    await expect(connector.execute(
      {
        connector: 'wincom',
        operation: 'save_as_overwrite',
        params: { app: 'word', outputPath: 'C:\\Reports\\Q3.docx', r1Consented: true },
      },
      signal,
    )).rejects.toMatchObject({ code: 'CONTROL_DENIED' })

    const r2 = await connector.execute(
      {
        connector: 'wincom',
        operation: 'export_pdf',
        params: { app: 'word', outputPath: 'C:\\Reports\\Q3.pdf', r2Confirmed: true },
      },
      signal,
    )
    expect(r2.ok).toBe(true)
    expect(r2.data?.riskTier).toBe('R2')
    expect(calls.map(c => c.op)).toEqual(['read_range', 'write_range', 'export_pdf'])
  })

  it('falls back cleanly when COM ProgID is absent or platform is non-Windows', async () => {
    const signal = new AbortController().signal
    const absentProgId = createWinComL1Connector({
      platform: 'win32',
      probeProgId: async () => null,
    })
    const resAbsent = await absentProgId.execute(
      { connector: 'wincom', operation: 'read_document_text', params: { app: 'wps_writer' } },
      signal,
    )
    expect(resAbsent.ok).toBe(false)
    expect(resAbsent.handled).toBe(false)
    expect(resAbsent.data?.fallback).toBe('gui')
    expect(resAbsent.data?.reason).toBe('com_progid_absent')

    const nonWindows = createWinComL1Connector({ platform: 'darwin' })
    const resMac = await nonWindows.execute(
      { connector: 'wincom', operation: 'read_range', params: { app: 'excel', range: 'A1:A2' } },
      signal,
    )
    expect(resMac.ok).toBe(false)
    expect(resMac.handled).toBe(false)
    expect(resMac.data?.reason).toBe('non_windows_platform')
  })

  it('discovers Windows 11 MCP capabilities read-only, routes matched actions, and falls back to GUI when unmatched', async () => {
    const signal = new AbortController().signal
    const dir = mkdtempSync(join(tmpdir(), 'win11-mcp-manifests-'))
    tempDirs.push(dir)
    writeFileSync(
      join(dir, 'notepad-mcp.json'),
      JSON.stringify({
        appId: 'Microsoft.WindowsNotepad',
        displayName: '记事本\u0007 MCP',
        serverId: 'notepad-local-mcp',
        transport: 'local_rpc',
        tools: [
          { name: 'get_active_tab_text', description: '读取当前标签文本', riskTier: 'R0' },
          { name: 'replace_tab_text', description: '写入标签文本', riskTier: 'R1' },
          { name: 'delete_draft_tab', description: '删除草稿标签', riskTier: 'R2' },
        ],
      }),
    )

    const discovered = await discoverWin11McpCapabilities(
      {
        platform: 'win32',
        readRegistryEntries: async () => [
          {
            keyName: 'Contoso.Mail',
            displayName: 'Contoso Mail',
            transport: 'pipe',
            endpoint: '\\\\.\\pipe\\contoso-mcp',
            tools: [{ name: 'search_inbox', description: '搜索收件箱', riskTier: 'R0' }],
          },
        ],
        manifestDir: dir,
      },
      signal,
    )
    expect(discovered).toHaveLength(2)
    expect(discovered.find(d => d.appId === 'Microsoft.WindowsNotepad')?.displayName).toBe('记事本 MCP')
    expect(await discoverWin11McpCapabilities({ platform: 'linux', manifestDir: dir }, signal)).toEqual([])

    const mcpConnector = createWin11McpL1Connector({
      platform: 'win32',
      readRegistryEntries: async () => [],
      manifestDir: dir,
      invokeMcpTool: async ({ app, tool, params }) => ({
        appId: app.appId,
        toolName: tool.name,
        echo: params.text ?? 'read-ok',
      }),
    })

    // R1 gating check
    await expect(mcpConnector.execute(
      {
        connector: 'win11_mcp',
        target: 'Microsoft.WindowsNotepad',
        operation: 'replace_tab_text',
        params: { text: 'hello' },
      },
      signal,
    )).rejects.toMatchObject({ code: 'CONTROL_DENIED' })

    // L1 handled route
    const l1Route = await routeL1OrFallback(
      [mcpConnector],
      {
        connector: 'win11_mcp',
        target: 'Microsoft.WindowsNotepad',
        operation: 'get_active_tab_text',
        params: {},
      },
      async () => ({ clicked: true }),
      signal,
    )
    expect(l1Route.lane).toBe('l1')
    if (l1Route.lane === 'l1') {
      expect(l1Route.result.data?.appId).toBe('Microsoft.WindowsNotepad')
    }

    // Unmatched app/operation falls back cleanly to GUI lane
    const guiRoute = await routeL1OrFallback(
      [mcpConnector],
      {
        connector: 'win11_mcp',
        target: 'Unknown.CustomApp',
        operation: 'click_toolbar',
        params: {},
      },
      async reason => ({ clickedViaGui: true, reason }),
      signal,
    )
    expect(guiRoute.lane).toBe('gui_fallback')
    if (guiRoute.lane === 'gui_fallback') {
      expect(guiRoute.guiResult.clickedViaGui).toBe(true)
    }

    // R2 gating on delete_draft_tab: denied without r2Confirmed=true, permitted with r2Confirmed=true.
    await expect(mcpConnector.execute(
      { connector: 'win11_mcp', target: 'Microsoft.WindowsNotepad', operation: 'delete_draft_tab', params: {} },
      signal,
    )).rejects.toMatchObject({ code: 'CONTROL_DENIED' })
    const r2Ok = await mcpConnector.execute(
      { connector: 'win11_mcp', target: 'Microsoft.WindowsNotepad', operation: 'delete_draft_tab', params: { r2Confirmed: true } },
      signal,
    )
    expect(r2Ok.ok).toBe(true)
    expect(r2Ok.data?.riskTier).toBe('R2')

    // invokeMcpTool throwing a non-abort error returns structured GUI fallback (mcp_invocation_failed).
    const failingMcp = createWin11McpL1Connector({
      platform: 'win32',
      readRegistryEntries: async () => [],
      manifestDir: dir,
      invokeMcpTool: async () => { throw new Error('named pipe broken') },
    })
    const errFallback = await routeL1OrFallback(
      [failingMcp],
      { connector: 'win11_mcp', target: 'Microsoft.WindowsNotepad', operation: 'get_active_tab_text', params: {} },
      async reason => ({ fallback: reason }),
      signal,
    )
    expect(errFallback.lane).toBe('gui_fallback')
  })
})

describe('Milestone M4a: macOS ObservationBackend Adapter & TCC Guard', () => {
  it('guards non-darwin hosts cleanly without importing @trycua/cua-driver/electron', async () => {
    const loader = vi.fn()
    const tcc = await checkMacOsTccPermissions({ platform: 'win32', loadElectronTcc: loader })
    expect(tcc.granted).toBe(false)
    expect(tcc.reason).toBe('non_darwin_platform')
    expect(loader).not.toHaveBeenCalled()

    const backend = createMacOsObservationBackend({ platform: 'win32', enableControl: true })
    expect(backend.supportsZoom).toBe(false)
    expect(backend.performAction).toBeUndefined()
    const signal = new AbortController().signal
    expect(await backend.listWindows(signal)).toEqual([])
    const inspected = await backend.inspectScreen({ target: 'screen' }, signal)
    expect(inspected.elementsSummary).toContain('非 macOS')
  })

  it('enforces macOS TCC permissions and executes ExtendedObservationBackend with 64-bit CGWindowID precision', async () => {
    const openSettings = vi.fn(async () => {})
    const deniedBackend = createMacOsObservationBackend({
      platform: 'darwin',
      enableControl: true,
      openScreenRecordingSettingsOnDeny: true,
      loadElectronTcc: async () => ({
        hasRequiredMacOSPermissions: s => s.accessibility && s.screenRecording,
        requestMacOSPermissions: () => ({ accessibility: true, screenRecording: false }),
        openMacOSScreenRecordingSettings: openSettings,
      }),
      loadCuaDriver: async () => createFakeCuaModule(),
    })

    const signal = new AbortController().signal
    await expect(deniedBackend.listWindows(signal)).rejects.toMatchObject({ code: 'OBSERVE_DENIED' })
    expect(openSettings).toHaveBeenCalledTimes(1)

    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const openSettingsFailed = vi.fn(async () => { throw new Error('launchservices_unavailable') })
      const failedTcc = await checkMacOsTccPermissions({
        platform: 'darwin',
        openScreenRecordingSettingsOnDeny: true,
        loadElectronTcc: async () => ({
          hasRequiredMacOSPermissions: s => s.accessibility && s.screenRecording,
          requestMacOSPermissions: () => ({ accessibility: true, screenRecording: false }),
          openMacOSScreenRecordingSettings: openSettingsFailed,
        }),
      })
      expect(openSettingsFailed).toHaveBeenCalledTimes(1)
      expect(failedTcc.granted).toBe(false)
      expect(failedTcc.openedSettings).toBe(false)
      expect(warnSpy).toHaveBeenCalledWith(
        '[avenlo-observation] failed to open macOS Screen Recording settings:',
        expect.objectContaining({ message: 'launchservices_unavailable' }),
      )

      const succeededTcc = await checkMacOsTccPermissions({
        platform: 'darwin',
        openScreenRecordingSettingsOnDeny: true,
        loadElectronTcc: async () => ({
          hasRequiredMacOSPermissions: s => s.accessibility && s.screenRecording,
          requestMacOSPermissions: () => ({ accessibility: true, screenRecording: false }),
          openMacOSScreenRecordingSettings: async () => {},
        }),
      })
      expect(succeededTcc.granted).toBe(false)
      expect(succeededTcc.openedSettings).toBe(true)
    } finally {
      warnSpy.mockRestore()
    }

    const largeCgWindowId = 9007199254740993n // > Number.MAX_SAFE_INTEGER
    const actions: Array<{ kind: string; payload: unknown }> = []
    const grantedBackend = createMacOsObservationBackend({
      platform: 'darwin',
      enableControl: true,
      idleTimeoutMs: 0,
      loadElectronTcc: async () => ({
        hasRequiredMacOSPermissions: s => s.accessibility && s.screenRecording,
        requestMacOSPermissions: () => ({ accessibility: true, screenRecording: true }),
        openMacOSScreenRecordingSettings: openSettings,
      }),
      loadCuaDriver: async () => createFakeCuaModule({
        windowId: largeCgWindowId,
        onAction: (kind, payload) => actions.push({ kind, payload }),
      }),
    })

    const windows = await grantedBackend.listWindows(signal)
    expect(windows).toHaveLength(1)
    expect(windows[0]?.windowId).toBe('9007199254740993')

    const screen = await grantedBackend.inspectScreen(
      { target: 'wps', includeScreenshot: true, includeUiTree: true },
      signal,
    )
    expect(screen.screenshotPng).toBeInstanceOf(Uint8Array)
    expect(screen.uiTree?.windowId).toBe('9007199254740993')
    expect(screen.uiTree?.elements[0]?.elementToken).toBe('tok-save')

    const clickReceipt = await grantedBackend.performExtendedAction!(
      { kind: 'click', target: 'wps', x: 60, y: 70, button: 'left' },
      { deliveryMode: 'background', elementToken: 'tok-save', snapshotId: 'snap-m4a-1' },
      signal,
    )
    expect(clickReceipt.performed).toBe('click')
    expect(clickReceipt.platform).toBe('darwin')

    const zoom = await grantedBackend.zoomRegion!({ target: 'wps', x1: 10, y1: 10, x2: 90, y2: 60 }, signal)
    expect(zoom.windowId).toBe('9007199254740993')
    expect(zoom.screenshotPng).toBeInstanceOf(Uint8Array)

    const verify = await grantedBackend.verifyState!(
      { pid: 2048, windowId: '9007199254740993', expect: [{ window: { exists: true } }] },
      signal,
    )
    expect(verify.ok).toBe(true)
    expect(actions.some(a => a.kind === 'click')).toBe(true)

    // Fail-closed targetWindowHandle mismatch on macOS backend rejects with INVALID_TARGET.
    await expect(
      grantedBackend.performExtendedAction!(
        { kind: 'click', target: 'wps', x: 10, y: 10, button: 'left' },
        { targetWindowHandle: { windowId: '9007199254740993', pid: 999999, exePath: 'wps', processName: 'wps', lastTitle: 'WPS', isForeground: true } },
        signal,
      ),
    ).rejects.toMatchObject({ code: 'INVALID_TARGET' })

    // Mid-call AbortSignal rejects cleanly with ABORTED.
    const macAbort = new AbortController()
    macAbort.abort(new Error('mac cancel'))
    await expect(grantedBackend.listWindows(macAbort.signal)).rejects.toMatchObject({ code: 'ABORTED' })
    grantedBackend.dispose?.()
  })
})

describe('Milestone M4a: Linux ObservationBackend Adapter (X11 / Wayland / AT-SPI2)', () => {
  it('probes X11, Wayland, and headless capabilities accurately', async () => {
    const waylandCaps = await probeLinuxDesktopCapabilities({
      platform: 'linux',
      env: {
        XDG_SESSION_TYPE: 'wayland',
        WAYLAND_DISPLAY: 'wayland-0',
        DISPLAY: ':0',
        DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1000/bus',
        XDG_CURRENT_DESKTOP: 'GNOME',
      },
    })
    expect(waylandCaps.displayServer).toBe('wayland')
    expect(waylandCaps.atSpi2Available).toBe(true)
    expect(waylandCaps.xwaylandAvailable).toBe(true)
    expect(waylandCaps.backgroundDeliverySupported).toBe(false)

    const x11Caps = await probeLinuxDesktopCapabilities({
      platform: 'linux',
      env: {
        XDG_SESSION_TYPE: 'x11',
        DISPLAY: ':0',
        NO_AT_BRIDGE: '1',
      },
    })
    expect(x11Caps.displayServer).toBe('x11')
    expect(x11Caps.atSpi2Available).toBe(false)
    expect(x11Caps.backgroundDeliverySupported).toBe(true)
  })

  it('returns structured ActionEscalation when Wayland compositor blocks background delivery, while supporting AT-SPI2 and X11', async () => {
    const signal = new AbortController().signal
    const waylandBackend = createLinuxObservationBackend({
      platform: 'linux',
      enableControl: true,
      idleTimeoutMs: 0,
      probeCapabilities: async () => ({
        displayServer: 'wayland',
        atSpi2Available: true,
        xwaylandAvailable: false,
        compositor: 'gnome-shell',
        backgroundDeliverySupported: false,
      }),
      loadCuaDriver: async () => createFakeCuaModule(),
    })

    // Background pixel click on Wayland returns structured ActionEscalation without stealing focus.
    const escalated = await waylandBackend.performExtendedAction!(
      { kind: 'click', target: 'wps', x: 50, y: 50, button: 'left' },
      { deliveryMode: 'background' },
      signal,
    )
    expect(escalated.escalated).toBe(true)
    expect(escalated.escalationTarget).toBe('foreground')
    expect(escalated.escalationReason).toBe('wayland_compositor_blocked')

    // AT-SPI2 semantic invoke_element succeeds in background on Wayland when AT-SPI2 is available.
    const atSpiAction = await waylandBackend.performExtendedAction!(
      { kind: 'invoke_element', target: 'wps', name: '保存', pattern: 'invoke' },
      { deliveryMode: 'background', elementToken: 'tok-save' },
      signal,
    )
    expect(atSpiAction.performed).toBe('invoke_element')
    expect(atSpiAction.escalated).toBeUndefined()

    // Explicit foreground delivery executes through CuaWorkerClient.
    const fgClick = await waylandBackend.performExtendedAction!(
      { kind: 'click', target: 'wps', x: 50, y: 50, button: 'left' },
      { deliveryMode: 'foreground' },
      signal,
    )
    expect(fgClick.performed).toBe('click')
    expect(fgClick.deliveryMode).toBe('foreground')
    waylandBackend.dispose?.()

    // X11 background delivery forwards driver-level ActionEscalation cleanly if driver reports it.
    const x11Backend = createLinuxObservationBackend({
      platform: 'linux',
      enableControl: true,
      idleTimeoutMs: 0,
      probeCapabilities: async () => ({
        displayServer: 'x11',
        atSpi2Available: false,
        xwaylandAvailable: false,
        compositor: 'xorg',
        backgroundDeliverySupported: true,
      }),
      loadCuaDriver: async () => createFakeCuaModule({ escalateClick: true }),
    })

    const x11Screen = await x11Backend.inspectScreen(
      { target: 'wps', includeScreenshot: true, includeUiTree: true },
      signal,
    )
    expect(x11Screen.screenshotPng).toBeInstanceOf(Uint8Array)
    expect(x11Screen.uiTree?.omittedReason).toBe('at_spi2_unavailable')

    const x11Esc = await x11Backend.performExtendedAction!(
      { kind: 'click', target: 'wps', x: 50, y: 50, button: 'left' },
      { deliveryMode: 'background' },
      signal,
    )
    expect(x11Esc.escalated).toBe(true)
    expect(x11Esc.escalationReason).toBe('route_unavailable')

    // Fail-closed targetWindowHandle mismatch & mid-call abort on Linux backend.
    await expect(
      x11Backend.performExtendedAction!(
        { kind: 'click', target: 'wps', x: 50, y: 50, button: 'left' },
        { targetWindowHandle: { windowId: '999999', pid: 123456, exePath: 'wps', processName: 'wps', lastTitle: 'WPS', isForeground: true } },
        signal,
      ),
    ).rejects.toMatchObject({ code: 'INVALID_TARGET' })

    const linuxAbort = new AbortController()
    linuxAbort.abort(new Error('linux cancel'))
    await expect(x11Backend.listWindows(linuxAbort.signal)).rejects.toMatchObject({ code: 'ABORTED' })
    x11Backend.dispose?.()

    // Headless Linux environment (no DISPLAY, no WAYLAND_DISPLAY) reports headless cleanly.
    const headlessCaps = await probeLinuxDesktopCapabilities({ platform: 'linux', env: {} })
    expect(headlessCaps.displayServer).toBe('headless')
    expect(headlessCaps.backgroundDeliverySupported).toBe(false)
  })
})

describe('Milestone M4a: Desktop Runtime @trycua/cua-driver-* Platform Filter', () => {
  const subpackages = [
    '@trycua/cua-driver-win32-x64-msvc/cua_driver_sdk.dll',
    '@trycua/cua-driver-win32-arm64-msvc/cua_driver_sdk.dll',
    '@trycua/cua-driver-darwin-arm64/cua_driver_node_runtime.node',
    '@trycua/cua-driver-darwin-x64/cua_driver_node_runtime.node',
    '@trycua/cua-driver-linux-x64-gnu/cua_driver_node_runtime.node',
    '@trycua/cua-driver-linux-arm64-gnu/cua_driver_node_runtime.node',
  ] as const

  it.each([
    ['win32', 'x64', '@trycua/cua-driver-win32-x64-msvc/cua_driver_sdk.dll'],
    ['win32', 'arm64', '@trycua/cua-driver-win32-arm64-msvc/cua_driver_sdk.dll'],
    ['darwin', 'arm64', '@trycua/cua-driver-darwin-arm64/cua_driver_node_runtime.node'],
    ['darwin', 'x64', '@trycua/cua-driver-darwin-x64/cua_driver_node_runtime.node'],
    ['linux', 'x64', '@trycua/cua-driver-linux-x64-gnu/cua_driver_node_runtime.node'],
    ['linux', 'arm64', '@trycua/cua-driver-linux-arm64-gnu/cua_driver_node_runtime.node'],
  ] as const)('retains only matching @trycua/cua-driver-* native package for %s/%s', (platform, arch, expected) => {
    const target = { platform, arch }
    expect(desktopRuntimeFileExclusion('@trycua/cua-driver/dist/index.js', target, `${platform}-${arch}`)).toBeUndefined()
    for (const candidate of subpackages) {
      const excluded = desktopRuntimeFileExclusion(candidate, target, `${platform}-${arch}`)
      expect(excluded === undefined, candidate).toBe(candidate === expected)
      const nested = desktopRuntimeFileExclusion(
        `@trycua/cua-driver/node_modules/${candidate}`,
        target,
        `${platform}-${arch}`,
      )
      expect(nested === undefined, `nested:${candidate}`).toBe(candidate === expected)
    }
    expect(
      desktopRuntimeFileExclusion(
        expected.replaceAll('/', '\\'),
        target,
        `${platform}-${arch}`,
      ),
    ).toBeUndefined()
  })
})
