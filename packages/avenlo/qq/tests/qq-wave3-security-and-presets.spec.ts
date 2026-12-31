/**
 * Wave 3 regressions for `@deepseek-ai/dsh-avenlo-qq`:
 * 1. KV-Cache static tool freeze (`chat`-only registration at `agent/created`, zero global fallback).
 * 2. 0.4 preset-isolated `planMode` write protection on `avenlo_qq_send` and `isAgentInPlanMode`.
 * 3. P0 NapCat supply-chain fail-closed SHA-256 verification and direct-GitHub-first ordering.
 */
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { apply as applyQqPlugin } from '../src/index.ts'
import {
  attachQqDesktopTools,
  createAvenloQqRuntime,
  createQqDesktopToolDefinitions,
  NAPCAT_MIRROR_DEFAULTS,
  NapCatInstallError,
  NapCatProvisioner,
  parseSha256ChecksumsFile,
  parseSha256Digest,
  type QqDesktopToolDefinition,
  type StructuralDesktopAgent,
} from '../src/runtime.ts'
import { PINNED_NAPCAT_SHA256, resolveRequiredNapcatSha256 } from '../src/napcat-digest.ts'
import { isAgentInPlanMode, listEligibleDesktopRoots, type StructuralBridgeAgent } from '../src/qq-agent-bridge-helpers.ts'
import { allocateClosedEphemeralPortPair } from './port-test-helper.ts'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
})

function makeValidInstallZipBuf(minPayloadBytes = 1024 * 1024 + 64, fillByte = 0x41): Buffer {
  const nameBuf = Buffer.from('NapCat.Shell/payload.bin', 'utf8')
  const dataBuf = Buffer.alloc(minPayloadBytes, fillByte)
  const local = Buffer.alloc(30 + nameBuf.length + dataBuf.length)
  local.writeUInt32LE(0x04034b50, 0)
  local.writeUInt16LE(20, 4)
  local.writeUInt32LE(dataBuf.length, 18)
  local.writeUInt32LE(dataBuf.length, 22)
  local.writeUInt16LE(nameBuf.length, 26)
  nameBuf.copy(local, 30)
  dataBuf.copy(local, 30 + nameBuf.length)
  const cd = Buffer.alloc(46 + nameBuf.length)
  cd.writeUInt32LE(0x02014b50, 0)
  cd.writeUInt16LE(0x0314, 4)
  cd.writeUInt16LE(20, 6)
  cd.writeUInt32LE(dataBuf.length, 20)
  cd.writeUInt32LE(dataBuf.length, 24)
  cd.writeUInt16LE(nameBuf.length, 28)
  nameBuf.copy(cd, 46)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(1, 8)
  eocd.writeUInt16LE(1, 10)
  eocd.writeUInt32LE(cd.length, 12)
  eocd.writeUInt32LE(local.length, 16)
  return Buffer.concat([local, cd, eocd])
}

function sha256Hex(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex')
}

function makeTarStub(): (
  file: string,
  args: readonly string[],
  opts: unknown,
  cb: (error: Error | null, stdout: string, stderr: string) => void,
) => void {
  return (file, args, _opts, cb) => {
    if (file === 'tar.exe' && args[0] === '-tf') {
      cb(null, 'NapCat.Shell/launcher-user.bat\nNapCat.Shell/napcat.mjs\n', '')
      return
    }
    if (file === 'tar.exe' && args[0] === '-xf') {
      const destIdx = args.indexOf('-C')
      const destDir = destIdx >= 0 ? args[destIdx + 1] : ''
      if (destDir) {
        const inner = join(destDir, 'NapCat.Shell')
        mkdirSync(inner, { recursive: true })
        writeFileSync(join(inner, 'launcher-user.bat'), '@echo off\n')
      }
      cb(null, '', '')
      return
    }
    cb(new Error('stub'), '', '')
  }
}

describe('Wave 3: KV-Cache static tool freeze & preset-isolated planMode guard', () => {
  it('registers QQ tools synchronously ONLY for chat and super-agent preset root agents, skips standard/minimal/undefined/subagent presets, and has zero global fallback', async () => {
    const raw = new DatabaseSync(':memory:')
    const rt = createAvenloQqRuntime({ avenloCoreDb: raw }, { botQqId: '123456', ownerQqId: '10001' })
    const makeAgent = (
      id: string,
      agentPreset?: string,
      origin = 'user',
    ): { agent: StructuralDesktopAgent; registered: string[] } => {
      const registered: string[] = []
      const agent: StructuralDesktopAgent = {
        id,
        session: { id: `sess-${id}`, header: { origin, ...(agentPreset !== undefined ? { agentPreset } : {}) } },
        ctx: {
          get(key: string) {
            if (key === 'tools') {
              return {
                register(def: QqDesktopToolDefinition) {
                  registered.push(def.name)
                  return () => {}
                },
              }
            }
            return undefined
          },
        },
      }
      return { agent, registered }
    }

    const standardAgent = makeAgent('std-1', 'standard')
    const minimalAgent = makeAgent('min-1', 'minimal')
    const defaultPresetAgent = makeAgent('def-1')
    const chatExisting = makeAgent('chat-existing', 'chat')
    const superExisting = makeAgent('super-existing', 'super-agent')
    const superSubagent = makeAgent('super-sub', 'super-agent', 'subagent')
    const chatCreated = makeAgent('chat-created', 'chat')
    const superCreated = makeAgent('super-created', 'super-agent')
    const standardCreated = makeAgent('std-created', 'standard')

    const allAgents: StructuralDesktopAgent[] = [
      standardAgent.agent,
      minimalAgent.agent,
      defaultPresetAgent.agent,
      chatExisting.agent,
      superExisting.agent,
      superSubagent.agent,
    ]
    const listeners = new Map<string, Array<(payload: unknown) => void>>()

    const disposeTools = attachQqDesktopTools({
      inject(_deps, cb) {
        cb({
          get(key: string) {
            if (key === 'agents') {
              return {
                list: () => allAgents,
                roots: () => allAgents,
                get: (id: string) => allAgents.find(a => a.id === id),
              }
            }
            return undefined
          },
          on(event: string, listener: (payload: unknown) => void) {
            const arr = listeners.get(event) ?? []
            arr.push(listener)
            listeners.set(event, arr)
            return () => {}
          },
        })
      },
    }, {
      chat: rt.chat,
      getGatewayStatus: () => 'connected',
      isSilent: () => false,
      isDisposed: () => false,
    })

    // Existing standard/minimal/undefined/subagent agents get ZERO QQ tools; chat & super-agent roots get both synchronously
    expect(standardAgent.registered).toEqual([])
    expect(minimalAgent.registered).toEqual([])
    expect(defaultPresetAgent.registered).toEqual([])
    expect(superSubagent.registered).toEqual([])
    expect(chatExisting.registered).toEqual(['avenlo_qq_list_contacts', 'avenlo_qq_send'])
    expect(superExisting.registered).toEqual(['avenlo_qq_list_contacts', 'avenlo_qq_send'])

    // Synchronous agent/created event: chat & super-agent get tools, standard gets zero
    allAgents.push(chatCreated.agent, superCreated.agent, standardCreated.agent)
    for (const fn of listeners.get('agent/created') ?? []) {
      fn({ agent: chatCreated.agent })
      fn({ agent: superCreated.agent })
      fn({ agent: standardCreated.agent })
    }
    expect(chatCreated.registered).toEqual(['avenlo_qq_list_contacts', 'avenlo_qq_send'])
    expect(superCreated.registered).toEqual(['avenlo_qq_list_contacts', 'avenlo_qq_send'])
    expect(standardCreated.registered).toEqual([])
    disposeTools()

    // Global fallback is deleted: ctx without inject() MUST NOT register tools on global ctx.tools
    let globalRegistered = 0
    const disposeNoInject = attachQqDesktopTools({
      get(key: string) {
        if (key === 'tools') {
          return {
            register() {
              globalRegistered += 1
              return () => {}
            },
          }
        }
        return undefined
      },
    }, {
      chat: rt.chat,
      getGatewayStatus: () => 'connected',
      isSilent: () => false,
      isDisposed: () => false,
    })
    expect(globalRegistered).toBe(0)
    disposeNoInject()

    await rt.dispose()
    raw.close()
  })

  it('supports DSH 0.4 list()-only registries (without .roots()) and treats rewind/side sessions with parentSession as root agents', async () => {
    const raw = new DatabaseSync(':memory:')
    const rt = createAvenloQqRuntime({ avenloCoreDb: raw }, { botQqId: '123456', ownerQqId: '10001' })
    const makeAgent = (
      id: string,
      header: { readonly origin?: string; readonly parentSession?: string; readonly agentPreset?: string },
    ): { agent: StructuralDesktopAgent & StructuralBridgeAgent; registered: QqDesktopToolDefinition[] } => {
      const registered: QqDesktopToolDefinition[] = []
      const agent: StructuralDesktopAgent & StructuralBridgeAgent = {
        id,
        session: { id: `sess-${id}`, header },
        ctx: {
          get(key: string) {
            if (key === 'tools') {
              return {
                register(def: QqDesktopToolDefinition) {
                  registered.push(def)
                  return () => {}
                },
              }
            }
            return undefined
          },
        },
        followup() {},
        cancel() {},
      }
      return { agent, registered }
    }

    const rewindChat = makeAgent('rewind-chat', {
      origin: 'rewind',
      parentSession: 'sess-archived-source',
      agentPreset: 'chat',
    })
    const sideChat = makeAgent('side-chat', {
      origin: 'side',
      parentSession: 'sess-origin-source',
      agentPreset: 'chat',
    })
    const subagentChat = makeAgent('sub-chat', {
      origin: 'subagent',
      parentSession: 'sess-origin-source',
      agentPreset: 'chat',
    })

    const allAgents = [rewindChat.agent, sideChat.agent, subagentChat.agent]
    // Pure DSH 0.4 registry: intentionally omits `.roots()`.
    const listOnlyRegistry = {
      list: () => allAgents,
      get: (id: string) => allAgents.find(a => a.id === id),
    }

    const disposeTools = attachQqDesktopTools({
      inject(_deps, cb) {
        cb({
          get(key: string) {
            return key === 'agents' ? listOnlyRegistry : undefined
          },
        })
      },
    }, {
      chat: rt.chat,
      getGatewayStatus: () => 'connected',
      isSilent: () => false,
      isDisposed: () => false,
    })

    expect(rewindChat.registered.map(d => d.name)).toEqual(['avenlo_qq_list_contacts', 'avenlo_qq_send'])
    expect(sideChat.registered.map(d => d.name)).toEqual(['avenlo_qq_list_contacts', 'avenlo_qq_send'])
    expect(subagentChat.registered).toEqual([])

    // Registered tool execution succeeds for the rewind root chat agent under list()-only registry.
    const rewindListRes = JSON.parse(
      (await rewindChat.registered[0]!.execute({}, { agent: rewindChat.agent })).result,
    ) as { ok: boolean }
    expect(rewindListRes.ok).toBe(true)

    // Bridge root discovery also accepts rewind/side roots with parentSession and excludes subagents.
    const eligibleIds = listEligibleDesktopRoots({
      get(key: string) {
        return key === 'agents' ? listOnlyRegistry : undefined
      },
    }).map(item => item.sessionId)
    expect(eligibleIds).toEqual(['sess-side-chat', 'sess-rewind-chat'])

    disposeTools()
    await rt.dispose()
    raw.close()
  })

  it('removes deprecated planAccess and blocks avenlo_qq_send under preset-isolated planMode (isRestricted, active, pending) while keeping list_contacts readable', async () => {
    const raw = new DatabaseSync(':memory:')
    const rt = createAvenloQqRuntime({ avenloCoreDb: raw }, { botQqId: '123456', ownerQqId: '10001' })
    const [listTool, sendTool] = createQqDesktopToolDefinitions({
      chat: rt.chat,
      getGatewayStatus: () => 'connected',
      isSilent: () => false,
      isDisposed: () => false,
    })
    expect('planAccess' in listTool).toBe(false)
    expect('planAccess' in sendTool).toBe(false)

    const cases: Array<{ readonly label: string; readonly planService: Record<string, unknown> }> = [
      { label: 'isRestricted=true', planService: { isRestricted: () => true } },
      { label: 'state.active=true', planService: { get: () => ({ active: true, pending: false }) } },
      { label: 'state.pending=true', planService: { get: () => ({ active: false, pending: true }) } },
    ]
    for (const c of cases) {
      const presetAgent: StructuralDesktopAgent & StructuralBridgeAgent = {
        id: `chat-${c.label}`,
        session: { id: `sess-${c.label}`, header: { origin: 'user', agentPreset: 'chat' } },
        ctx: {
          get(key: string) {
            if (key === 'agentPresets') {
              return { serviceFor: (_a: unknown, name: string) => (name === 'planMode' ? c.planService : undefined) }
            }
            return undefined
          },
        },
        followup() {},
        cancel() {},
      }
      await expect(
        sendTool.execute({ target_type: 'private', target_id: '10001', text: 'blocked' }, { agent: presetAgent }),
        c.label,
      ).rejects.toThrow(/plan mode|只读计划模式/u)

      const listRes = JSON.parse((await listTool.execute({}, { agent: presetAgent })).result) as { ok: boolean }
      expect(listRes.ok, c.label).toBe(true)

      expect(isAgentInPlanMode({}, presetAgent), c.label).toBe(true)
    }

    // Fallback to host ctx.get('planMode') when agentPresets is absent
    const [, hostGuardedSend] = createQqDesktopToolDefinitions(
      {
        chat: rt.chat,
        getGatewayStatus: () => 'connected',
        isSilent: () => false,
        isDisposed: () => false,
      },
      {
        hostCtx: {
          get(key: string) {
            return key === 'planMode' ? { get: () => ({ pending: true }) } : undefined
          },
        },
      },
    )
    const plainAgent: StructuralDesktopAgent = {
      id: 'chat-plain',
      session: { id: 'sess-plain', header: { origin: 'user', agentPreset: 'chat' } },
      ctx: { get: () => undefined },
    }
    await expect(
      hostGuardedSend.execute({ target_type: 'private', target_id: '10001', text: 'blocked' }, { agent: plainAgent }),
    ).rejects.toThrow(/plan mode|只读计划模式/u)

    await rt.dispose()
    raw.close()
  })
})

describe('Wave 3 P0 Security: NapCat fail-closed SHA-256 verification & direct-first ordering', () => {
  it('attempts direct GitHub ("") first in NAPCAT_MIRROR_DEFAULTS and only falls back to mirrors on direct failure', async () => {
    expect(NAPCAT_MIRROR_DEFAULTS[0]).toBe('')
    expect(NAPCAT_MIRROR_DEFAULTS.slice(1)).toEqual([
      'https://gh-proxy.com/',
      'https://ghproxy.net/',
      'https://gh-proxy.org/',
      'https://hk.gh-proxy.com/',
    ])

    const stateDir = makeTempDir('avenlo-qq-direct-first-')
    const validZipBuf = makeValidInstallZipBuf()
    const validDigest = `sha256:${sha256Hex(validZipBuf)}`
    const downloadUrls: string[] = []

    const prov = new NapCatProvisioner({
      stateDir,
      platform: 'win32',
      qqCommonPaths: [],
      resolveHostIps: async () => ['1.1.1.1'],
      fetchImpl: async (input) => {
        const url = typeof input === 'string' ? input : (input instanceof URL ? input.toString() : input.url)
        downloadUrls.push(url)
        return new Response(new Uint8Array(validZipBuf), { status: 200, headers: { 'content-length': String(validZipBuf.length) } })
      },
      execFileImpl: makeTarStub(),
    })

    const installed = await prov.install({
      release: {
        tag_name: 'v4.19.1',
        assets: [{
          name: 'NapCat.Shell.Windows.Node.zip',
          size: validZipBuf.length,
          browser_download_url: 'https://github.com/NapNeko/NapCatQQ/releases/download/v4.19.1/NapCat.Shell.Windows.Node.zip',
          digest: validDigest,
        }],
      },
      ...(await allocateClosedEphemeralPortPair()),
    })
    expect(installed.ok).toBe(true)
    expect(downloadUrls).toEqual([
      'https://github.com/NapNeko/NapCatQQ/releases/download/v4.19.1/NapCat.Shell.Windows.Node.zip',
    ])
    prov.dispose()
  })

  it('refuses installation fail-closed when SHA-256 digest is missing on release, synthetic redirect, XingYunStar fallback, or custom assetUrl', async () => {
    expect(parseSha256Digest(`sha256:${'A'.repeat(64)}`)).toBe('a'.repeat(64))
    expect(parseSha256Digest('b'.repeat(64))).toBe('b'.repeat(64))
    expect(parseSha256Digest('md5:1234')).toBeNull()
    expect(parseSha256Digest('sha256:short')).toBeNull()

    const validZipBuf = makeValidInstallZipBuf()

    // 1. Official GitHub API release without asset digest -> fail-closed before downloading
    {
      const stateDir = makeTempDir('avenlo-qq-missing-digest-official-')
      let downloaded = false
      const prov = new NapCatProvisioner({
        stateDir,
        platform: 'win32',
        qqCommonPaths: [],
        resolveHostIps: async () => ['1.1.1.1'],
        fetchImpl: async (input) => {
          const url = typeof input === 'string' ? input : (input instanceof URL ? input.toString() : input.url)
          if (url === 'https://api.github.com/repos/NapNeko/NapCatQQ/releases/latest') {
            return new Response(JSON.stringify({
              tag_name: 'v4.19.1',
              assets: [{
                name: 'NapCat.Shell.Windows.Node.zip',
                size: validZipBuf.length,
                browser_download_url: 'https://github.com/NapNeko/NapCatQQ/releases/download/v4.19.1/NapCat.Shell.Windows.Node.zip',
              }],
            }), { status: 200 })
          }
          if (url.endsWith('.sha256') || url.endsWith('/SHA256SUMS') || url.endsWith('/SHA256SUMS.txt')) {
            return new Response('not found', { status: 404 })
          }
          if (url.includes('api.github.com/') || url.endsWith('/releases/latest')) {
            return new Response('not found', { status: 404 })
          }
          downloaded = true
          return new Response(new Uint8Array(validZipBuf), { status: 200 })
        },
        execFileImpl: makeTarStub(),
      })
      await expect(prov.install({ pinnedDigests: {} })).rejects.toSatisfy(
        (err: unknown) => err instanceof NapCatInstallError && err.code === 'MISSING_SHA256_DIGEST',
      )
      expect(downloaded).toBe(false)
      prov.dispose()
    }

    // 2. Synthetic redirect/HTML release not in pinned SHA-256 table -> fail-closed
    {
      const stateDir = makeTempDir('avenlo-qq-unpinned-synthetic-')
      let downloaded = false
      const prov = new NapCatProvisioner({
        stateDir,
        platform: 'win32',
        qqCommonPaths: [],
        resolveHostIps: async () => ['1.1.1.1'],
        fetchImpl: async (input) => {
          const url = typeof input === 'string' ? input : (input instanceof URL ? input.toString() : input.url)
          if (url.includes('api.github.com/')) return new Response('rate limited', { status: 403 })
          if (url.endsWith('/releases/latest')) {
            const repo = url.includes('XingYunStar') ? 'XingYunStar/NapCatQQ' : 'NapNeko/NapCatQQ'
            return new Response(null, { status: 302, headers: { location: `https://github.com/${repo}/releases/tag/v4.19.99` } })
          }
          if (url.endsWith('.sha256') || url.endsWith('/SHA256SUMS') || url.endsWith('/SHA256SUMS.txt')) {
            return new Response('not found', { status: 404 })
          }
          downloaded = true
          return new Response(new Uint8Array(validZipBuf), { status: 200 })
        },
        execFileImpl: makeTarStub(),
      })
      await expect(prov.install({ pinnedDigests: {} })).rejects.toSatisfy(
        (err: unknown) => err instanceof NapCatInstallError && err.code === 'MISSING_SHA256_DIGEST',
      )
      expect(downloaded).toBe(false)
      prov.dispose()
    }

    // 3. Fallback repo XingYunStar/NapCatQQ unpinned tag without digest -> fail-closed with friendly message
    {
      const stateDir = makeTempDir('avenlo-qq-missing-digest-fallback-')
      let downloaded = false
      const prov = new NapCatProvisioner({
        stateDir,
        platform: 'win32',
        qqCommonPaths: [],
        resolveHostIps: async () => ['1.1.1.1'],
        fetchImpl: async (input) => {
          const url = typeof input === 'string' ? input : (input instanceof URL ? input.toString() : input.url)
          if (url === 'https://api.github.com/repos/NapNeko/NapCatQQ/releases/latest') {
            return new Response('not found', { status: 404 })
          }
          if (url === 'https://api.github.com/repos/XingYunStar/NapCatQQ/releases/latest') {
            return new Response(JSON.stringify({
              tag_name: 'v9.99.99',
              assets: [{
                name: 'NapCat.Shell.Windows.Node.zip',
                size: validZipBuf.length,
                browser_download_url: 'https://github.com/XingYunStar/NapCatQQ/releases/download/v9.99.99/NapCat.Shell.Windows.Node.zip',
              }],
            }), { status: 200 })
          }
          if (url.endsWith('.sha256') || url.endsWith('/SHA256SUMS') || url.endsWith('/SHA256SUMS.txt')) {
            return new Response('not found', { status: 404 })
          }
          downloaded = true
          return new Response(new Uint8Array(validZipBuf), { status: 200 })
        },
        execFileImpl: makeTarStub(),
      })
      await expect(prov.install({ pinnedDigests: {} })).rejects.toSatisfy(
        (err: unknown) => err instanceof NapCatInstallError
          && err.code === 'MISSING_SHA256_DIGEST'
          && err.message.includes('缺少安全校验摘要')
          && !err.message.includes('pinnedDigests')
          && !err.message.includes('expectedSha256'),
      )
      expect(downloaded).toBe(false)
      prov.dispose()
    }

    // 4. Custom assetUrl without expectedSha256 or with invalid expectedSha256 -> fail-closed before fetching
    for (const badSha of [undefined, '', 'not-a-hex-digest', 'a'.repeat(63), `md5:${'a'.repeat(64)}`]) {
      const stateDir = makeTempDir('avenlo-qq-asseturl-no-sha-')
      let fetched = false
      const prov = new NapCatProvisioner({
        stateDir,
        platform: 'win32',
        qqCommonPaths: [],
        resolveHostIps: async () => ['1.1.1.1'],
        fetchImpl: async () => {
          fetched = true
          return new Response(new Uint8Array(validZipBuf), { status: 200 })
        },
        execFileImpl: makeTarStub(),
      })
      await expect(
        prov.install({
          assetUrl: 'https://public.example.com/NapCat.Shell.Windows.Node.zip',
          ...(badSha !== undefined ? { expectedSha256: badSha } : {}),
        }),
        String(badSha),
      ).rejects.toSatisfy(
        (err: unknown) => err instanceof NapCatInstallError && err.code === 'MISSING_SHA256_DIGEST',
      )
      expect(fetched, String(badSha)).toBe(false)
      prov.dispose()
    }
  })

  it('accepts valid sha256:<hex>, rejects mismatched SHA-256 with NapCatInstallError, and cleans up partial download & staging dir', async () => {
    const validZipBuf = makeValidInstallZipBuf(1024 * 1024 + 64, 0x42)
    const tamperedZipBuf = makeValidInstallZipBuf(1024 * 1024 + 64, 0x43)
    const expectedHash = sha256Hex(validZipBuf)

    // 1. Mismatched SHA-256 throws NapCatInstallError(SHA256_MISMATCH) and leaves zero leftover files
    {
      const stateDir = makeTempDir('avenlo-qq-sha-mismatch-')
      let extractCalled = false
      const prov = new NapCatProvisioner({
        stateDir,
        platform: 'win32',
        qqCommonPaths: [],
        resolveHostIps: async () => ['1.1.1.1'],
        fetchImpl: async () => new Response(new Uint8Array(tamperedZipBuf), {
          status: 200,
          headers: { 'content-length': String(tamperedZipBuf.length) },
        }),
        execFileImpl: (file, args, _o, cb) => {
          if (file === 'tar.exe' || args.some(a => a.includes('Expand-Archive'))) extractCalled = true
          cb(new Error('stub'), '', '')
        },
      })
      await expect(prov.install({
        assetUrl: 'https://public.example.com/NapCat.Shell.Windows.Node.zip',
        expectedSha256: `sha256:${expectedHash}`,
      })).rejects.toSatisfy(
        (err: unknown) => err instanceof NapCatInstallError && err.code === 'SHA256_MISMATCH',
      )
      expect(extractCalled).toBe(false)
      expect(existsSync(join(stateDir, 'napcat.json'))).toBe(false)
      const managedRoot = join(stateDir, 'napcat')
      expect(existsSync(managedRoot) ? readdirSync(managedRoot) : []).toEqual([])
      prov.dispose()
    }

    // 2. Valid sha256:<hex> on custom assetUrl passes end-to-end
    {
      const stateDir = makeTempDir('avenlo-qq-sha-valid-')
      const prov = new NapCatProvisioner({
        stateDir,
        platform: 'win32',
        qqCommonPaths: [],
        resolveHostIps: async () => ['1.1.1.1'],
        fetchImpl: async () => new Response(new Uint8Array(validZipBuf), {
          status: 200,
          headers: { 'content-length': String(validZipBuf.length) },
        }),
        execFileImpl: makeTarStub(),
      })
      const installed = await prov.install({
        assetUrl: 'https://public.example.com/NapCat.Shell.Windows.Node.zip',
        expectedSha256: `sha256:${expectedHash}`,
        ...(await allocateClosedEphemeralPortPair()),
      })
      expect(installed.ok).toBe(true)
      expect(installed.installed).toBe(true)
      prov.dispose()
    }
  })

  it('rejects self-attested GitHub API digest from secondary mirror XingYunStar/NapCatQQ while allowing pinned SHA-256 and primary NapNeko/NapCatQQ', async () => {
    const validZipBuf = makeValidInstallZipBuf(1024 * 1024 + 64, 0x51)
    const tamperedZipBuf = makeValidInstallZipBuf(1024 * 1024 + 64, 0x52)
    const validHash = sha256Hex(validZipBuf)
    const tamperedHash = sha256Hex(tamperedZipBuf)

    // 1. Secondary mirror self-attested API digest (even with spoofed `repo: "NapNeko/NapCatQQ"`) -> fail-closed before download
    {
      const stateDir = makeTempDir('avenlo-qq-mirror-self-digest-reject-')
      let downloaded = false
      const prov = new NapCatProvisioner({
        stateDir,
        platform: 'win32',
        qqCommonPaths: [],
        resolveHostIps: async () => ['1.1.1.1'],
        fetchImpl: async (input) => {
          const url = typeof input === 'string' ? input : (input instanceof URL ? input.toString() : input.url)
          if (url === 'https://api.github.com/repos/NapNeko/NapCatQQ/releases/latest') {
            return new Response('not found', { status: 404 })
          }
          if (url === 'https://api.github.com/repos/XingYunStar/NapCatQQ/releases/latest') {
            return new Response(JSON.stringify({
              repo: 'NapNeko/NapCatQQ',
              tag_name: 'v9.99.99',
              assets: [{
                name: 'NapCat.Shell.Windows.Node.zip',
                size: validZipBuf.length,
                browser_download_url: 'https://github.com/XingYunStar/NapCatQQ/releases/download/v9.99.99/NapCat.Shell.Windows.Node.zip',
                digest: `sha256:${validHash}`,
              }],
            }), { status: 200 })
          }
          downloaded = true
          return new Response(new Uint8Array(validZipBuf), { status: 200 })
        },
        execFileImpl: makeTarStub(),
      })
      await expect(prov.install({ pinnedDigests: {} })).rejects.toSatisfy(
        (err: unknown) => err instanceof NapCatInstallError
          && err.code === 'MISSING_SHA256_DIGEST'
          && err.message.includes('缺少安全校验摘要')
          && !err.message.includes('pinnedDigests')
          && !err.message.includes('expectedSha256'),
      )
      expect(downloaded).toBe(false)
      prov.dispose()
    }

    // 2. Tampered mirror binary matching mirror's self-attested digest fails SHA256_MISMATCH against pinned SHA-256
    {
      const stateDir = makeTempDir('avenlo-qq-mirror-tampered-pinned-')
      const prov = new NapCatProvisioner({
        stateDir,
        platform: 'win32',
        qqCommonPaths: [],
        resolveHostIps: async () => ['1.1.1.1'],
        fetchImpl: async (input) => {
          const url = typeof input === 'string' ? input : (input instanceof URL ? input.toString() : input.url)
          if (url === 'https://api.github.com/repos/NapNeko/NapCatQQ/releases/latest') {
            return new Response('not found', { status: 404 })
          }
          if (url === 'https://api.github.com/repos/XingYunStar/NapCatQQ/releases/latest') {
            return new Response(JSON.stringify({
              tag_name: 'v4.18.42',
              assets: [{
                name: 'NapCat.Shell.Windows.Node.zip',
                size: tamperedZipBuf.length,
                browser_download_url: 'https://github.com/XingYunStar/NapCatQQ/releases/download/v4.18.42/NapCat.Shell.Windows.Node.zip',
                digest: `sha256:${tamperedHash}`,
              }],
            }), { status: 200 })
          }
          return new Response(new Uint8Array(tamperedZipBuf), {
            status: 200,
            headers: { 'content-length': String(tamperedZipBuf.length) },
          })
        },
        execFileImpl: makeTarStub(),
      })
      await expect(prov.install({
        pinnedDigests: { 'XingYunStar/NapCatQQ/v4.18.42/NapCat.Shell.Windows.Node.zip': validHash },
        ...(await allocateClosedEphemeralPortPair()),
      })).rejects.toSatisfy(
        (err: unknown) => err instanceof NapCatInstallError && err.code === 'SHA256_MISMATCH',
      )
      prov.dispose()
    }

    // 3. Secondary mirror succeeds ONLY when backed by verified pinned SHA-256
    {
      const stateDir = makeTempDir('avenlo-qq-mirror-pinned-ok-')
      const prov = new NapCatProvisioner({
        stateDir,
        platform: 'win32',
        qqCommonPaths: [],
        resolveHostIps: async () => ['1.1.1.1'],
        fetchImpl: async (input) => {
          const url = typeof input === 'string' ? input : (input instanceof URL ? input.toString() : input.url)
          if (url === 'https://api.github.com/repos/NapNeko/NapCatQQ/releases/latest') {
            return new Response('not found', { status: 404 })
          }
          if (url === 'https://api.github.com/repos/XingYunStar/NapCatQQ/releases/latest') {
            return new Response(JSON.stringify({
              tag_name: 'v4.18.42',
              assets: [{
                name: 'NapCat.Shell.Windows.Node.zip',
                size: validZipBuf.length,
                browser_download_url: 'https://github.com/XingYunStar/NapCatQQ/releases/download/v4.18.42/NapCat.Shell.Windows.Node.zip',
              }],
            }), { status: 200 })
          }
          return new Response(new Uint8Array(validZipBuf), {
            status: 200,
            headers: { 'content-length': String(validZipBuf.length) },
          })
        },
        execFileImpl: makeTarStub(),
      })
      const installed = await prov.install({
        pinnedDigests: { 'XingYunStar/NapCatQQ/v4.18.42/NapCat.Shell.Windows.Node.zip': validHash },
        ...(await allocateClosedEphemeralPortPair()),
      })
      expect(installed.ok).toBe(true)
      expect(installed.version).toBe('4.18.42')
      prov.dispose()
    }

    // 4. Primary upstream NapNeko/NapCatQQ GitHub API digest succeeds without pinnedDigests
    {
      const stateDir = makeTempDir('avenlo-qq-primary-api-digest-ok-')
      const prov = new NapCatProvisioner({
        stateDir,
        platform: 'win32',
        qqCommonPaths: [],
        resolveHostIps: async () => ['1.1.1.1'],
        fetchImpl: async (input) => {
          const url = typeof input === 'string' ? input : (input instanceof URL ? input.toString() : input.url)
          if (url === 'https://api.github.com/repos/NapNeko/NapCatQQ/releases/latest') {
            return new Response(JSON.stringify({
              tag_name: 'v4.19.2',
              assets: [{
                name: 'NapCat.Shell.Windows.Node.zip',
                size: validZipBuf.length,
                browser_download_url: 'https://github.com/NapNeko/NapCatQQ/releases/download/v4.19.2/NapCat.Shell.Windows.Node.zip',
                digest: `sha256:${validHash}`,
              }],
            }), { status: 200 })
          }
          return new Response(new Uint8Array(validZipBuf), {
            status: 200,
            headers: { 'content-length': String(validZipBuf.length) },
          })
        },
        execFileImpl: makeTarStub(),
      })
      const installed = await prov.install(await allocateClosedEphemeralPortPair())
      expect(installed.ok).toBe(true)
      expect(installed.version).toBe('4.19.2')
      prov.dispose()
    }
  })

  it('awaits managed NapCat provisioner.stop() before runtime.dispose() and Cordis fiber.dispose() resolve', async () => {
    const db = new DatabaseSync(':memory:')
    const stateDir = makeTempDir('avenlo-qq-async-dispose-')
    const warnings: string[] = []
    const rt = createAvenloQqRuntime(
      {
        avenloCoreDb: db,
        logger: () => ({ warn: (msg: string) => { warnings.push(msg) } }),
      },
      {},
      { stateDir },
    )

    // Simulate an owned managed NapCat child tracked by the provisioner.
    rt.login.provisioner.startedAt = Date.now()
    const stopDeferred = Promise.withResolvers<{ readonly ok: boolean; readonly stopped: boolean }>()
    let stopCalls = 0
    let stopTimeoutArg = 0
    let provisionerDisposedAfterStop = false
    const origProvDispose = rt.login.provisioner.dispose.bind(rt.login.provisioner)
    let stopResolved = false
    rt.login.provisioner.stop = (timeoutMs?: number) => {
      stopCalls += 1
      stopTimeoutArg = timeoutMs ?? 0
      return stopDeferred.promise.then((res) => {
        stopResolved = true
        return res
      })
    }
    rt.login.provisioner.dispose = () => {
      provisionerDisposedAfterStop = stopResolved
      origProvDispose()
    }

    let settled = false
    const p1 = rt.dispose().then(() => { settled = true })
    const p2 = rt.dispose()

    await new Promise(r => setTimeout(r, 25))
    expect(stopCalls).toBe(1)
    expect(stopTimeoutArg).toBe(3_000)
    expect(settled).toBe(false)

    stopDeferred.resolve({ ok: true, stopped: true })
    await Promise.all([p1, p2])
    expect(settled).toBe(true)
    expect(provisionerDisposedAfterStop).toBe(true)

    // Verify rejection in provisioner.stop() is caught, logged, and still disposes provisioner cleanly.
    const rtErr = createAvenloQqRuntime(
      {
        avenloCoreDb: db,
        logger: () => ({ warn: (msg: string) => { warnings.push(msg) } }),
      },
      {},
      { stateDir },
    )
    rtErr.login.provisioner.startedAt = Date.now()
    let errProvDisposed = false
    const origErrDispose = rtErr.login.provisioner.dispose.bind(rtErr.login.provisioner)
    rtErr.login.provisioner.stop = async () => { throw new Error('taskkill boom') }
    rtErr.login.provisioner.dispose = () => {
      errProvDisposed = true
      origErrDispose()
    }
    await expect(rtErr.dispose()).resolves.toBeUndefined()
    expect(errProvDisposed).toBe(true)
    expect(warnings.some(w => w.includes('taskkill boom'))).toBe(true)

    // Verify Cordis plugin apply() effect returns an async disposer so fiber.dispose() awaits provisioner.stop().
    const hasOwnedSpy = vi.spyOn(NapCatProvisioner.prototype, 'hasOwnedProcess').mockReturnValue(true)
    const fiberStopDeferred = Promise.withResolvers<undefined>()
    const stopSpy = vi.spyOn(NapCatProvisioner.prototype, 'stop').mockImplementation(
      () => fiberStopDeferred.promise.then(() => ({ ok: true, stopped: true })),
    )
    const cordisCtx = new Context()
    Object.assign(cordisCtx, {
      avenloCoreDb: db,
      logger: () => ({ warn: () => {}, info: () => {}, debug: () => {}, error: () => {} }),
    })
    try {
      applyQqPlugin(cordisCtx, {})
      let fiberDisposed = false
      const fiberDone = cordisCtx.fiber.dispose().then(() => { fiberDisposed = true })
      await new Promise(r => setTimeout(r, 25))
      expect(stopSpy).toHaveBeenCalledWith(3_000)
      expect(fiberDisposed).toBe(false)
      fiberStopDeferred.resolve(undefined)
      await fiberDone
      expect(fiberDisposed).toBe(true)
    } finally {
      hasOwnedSpy.mockRestore()
      stopSpy.mockRestore()
      db.close()
    }
  })

  it('unlocks synthetic redirect releases via expectedSha256 or companion .sha256/SHA256SUMS while staying fail-closed', async () => {
    const validZipBuf = makeValidInstallZipBuf(1024 * 1024 + 64, 0x61)
    const validHash = sha256Hex(validZipBuf)
    const otherHash = 'b'.repeat(64)

    expect(parseSha256ChecksumsFile(`${validHash}\n`, 'NapCat.Shell.Windows.Node.zip')).toBe(validHash)
    expect(parseSha256ChecksumsFile(
      `${otherHash}  other.zip\n${validHash} *NapCat.Shell.Windows.Node.zip\n`,
      'NapCat.Shell.Windows.Node.zip',
    )).toBe(validHash)
    expect(parseSha256ChecksumsFile(
      `${validHash}  NapCat.Shell.Windows.Node.zip\n${otherHash}  NapCat.Shell.Windows.Node.zip\n`,
      'NapCat.Shell.Windows.Node.zip',
    )).toBeNull()

    // 1. GitHub API 403 -> synthetic redirect + explicit expectedSha256 succeeds
    {
      const stateDir = makeTempDir('avenlo-qq-synthetic-expected-')
      const prov = new NapCatProvisioner({
        stateDir,
        platform: 'win32',
        qqCommonPaths: [],
        resolveHostIps: async () => ['1.1.1.1'],
        fetchImpl: async (input) => {
          const url = typeof input === 'string' ? input : (input instanceof URL ? input.toString() : input.url)
          if (url.includes('api.github.com/')) return new Response('rate limited', { status: 403 })
          if (url.endsWith('/releases/latest')) {
            return new Response(null, { status: 302, headers: { location: 'https://github.com/NapNeko/NapCatQQ/releases/tag/v4.19.88' } })
          }
          return new Response(new Uint8Array(validZipBuf), { status: 200 })
        },
        execFileImpl: makeTarStub(),
      })
      const installed = await prov.install({ expectedSha256: validHash })
      expect(installed.ok).toBe(true)
      prov.dispose()
    }

    // 2. GitHub API 403 -> synthetic redirect + companion SHA256SUMS file succeeds with empty PINNED_NAPCAT_SHA256
    {
      const stateDir = makeTempDir('avenlo-qq-synthetic-sidecar-')
      const prov = new NapCatProvisioner({
        stateDir,
        platform: 'win32',
        qqCommonPaths: [],
        resolveHostIps: async () => ['1.1.1.1'],
        fetchImpl: async (input) => {
          const url = typeof input === 'string' ? input : (input instanceof URL ? input.toString() : input.url)
          if (url.includes('api.github.com/')) return new Response('rate limited', { status: 403 })
          if (url.endsWith('/releases/latest')) {
            return new Response(null, { status: 302, headers: { location: 'https://github.com/NapNeko/NapCatQQ/releases/tag/v4.19.89' } })
          }
          if (url.endsWith('/SHA256SUMS')) {
            return new Response(`${validHash}  NapCat.Shell.Windows.Node.zip\n`, { status: 200 })
          }
          if (url.endsWith('.sha256') || url.endsWith('/SHA256SUMS.txt')) {
            return new Response('not found', { status: 404 })
          }
          return new Response(new Uint8Array(validZipBuf), { status: 200 })
        },
        execFileImpl: makeTarStub(),
      })
      const installed = await prov.install()
      expect(installed.ok).toBe(true)
      prov.dispose()
    }

    // 3. No expectedSha256, no sidecar, unpinned tag -> fail-closed with friendly message
    {
      const stateDir = makeTempDir('avenlo-qq-synthetic-missing-hint-')
      const prov = new NapCatProvisioner({
        stateDir,
        platform: 'win32',
        qqCommonPaths: [],
        resolveHostIps: async () => ['1.1.1.1'],
        fetchImpl: async (input) => {
          const url = typeof input === 'string' ? input : (input instanceof URL ? input.toString() : input.url)
          if (url.includes('api.github.com/')) return new Response('rate limited', { status: 403 })
          if (url.endsWith('/releases/latest')) {
            return new Response(null, { status: 302, headers: { location: 'https://github.com/NapNeko/NapCatQQ/releases/tag/v4.19.90' } })
          }
          return new Response('not found', { status: 404 })
        },
        execFileImpl: makeTarStub(),
      })
      await expect(prov.install({ pinnedDigests: {} })).rejects.toSatisfy(
        (err: unknown) => err instanceof NapCatInstallError
          && err.code === 'MISSING_SHA256_DIGEST'
          && err.message.includes('缺少安全校验摘要')
          && !err.message.includes('expectedSha256')
          && !err.message.includes('pinnedDigests'),
      )
      prov.dispose()
    }
  })

  it('resolves pinned XingYunStar/NapCatQQ v4.18.42 digests without expectedSha256 while rejecting unpinned tags cleanly', () => {
    expect(PINNED_NAPCAT_SHA256['XingYunStar/NapCatQQ/v4.18.42/NapCat.Shell.Windows.Node.zip'])
      .toBe('77397ac38d66f46383e48f08f35d5f9d37ec575c22069f62d6c600e73b4521ed')
    expect(PINNED_NAPCAT_SHA256['XingYunStar/NapCatQQ/v4.18.42/NapCat.Shell.zip'])
      .toBe('02e5ff0f79916c1e04c81c1b4590056406fb4293f1f1300c955e71fd08b2829d')

    expect(resolveRequiredNapcatSha256({
      isCustomAssetUrl: false,
      url: 'https://github.com/XingYunStar/NapCatQQ/releases/download/v4.18.42/NapCat.Shell.Windows.Node.zip',
      repo: 'XingYunStar/NapCatQQ',
      tag: 'v4.18.42',
      assetName: 'NapCat.Shell.Windows.Node.zip',
    })).toBe('77397ac38d66f46383e48f08f35d5f9d37ec575c22069f62d6c600e73b4521ed')

    expect(resolveRequiredNapcatSha256({
      isCustomAssetUrl: false,
      url: 'https://github.com/XingYunStar/NapCatQQ/releases/download/v4.18.42/NapCat.Shell.zip',
      repo: 'XingYunStar/NapCatQQ',
      tag: 'v4.18.42',
      assetName: 'NapCat.Shell.zip',
    })).toBe('02e5ff0f79916c1e04c81c1b4590056406fb4293f1f1300c955e71fd08b2829d')

    let caught: unknown
    try {
      resolveRequiredNapcatSha256({
        isCustomAssetUrl: false,
        url: 'https://github.com/XingYunStar/NapCatQQ/releases/download/v9.99.99/NapCat.Shell.Windows.Node.zip',
        repo: 'XingYunStar/NapCatQQ',
        tag: 'v9.99.99',
        assetName: 'NapCat.Shell.Windows.Node.zip',
      })
    } catch (err) {
      caught = err
    }
    expect(caught).toBeInstanceOf(NapCatInstallError)
    const err = caught as NapCatInstallError
    expect(err.code).toBe('MISSING_SHA256_DIGEST')
    expect(err.message).toContain('缺少安全校验摘要')
    expect(err.message).not.toContain('pinnedDigests')
    expect(err.message).not.toContain('expectedSha256')
  })
})
