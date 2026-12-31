/**
 * Regressions for NapCat primary sidecar digest lookup, pinned `v4.18.42` fallback when
 * `releases/latest` moves past pinned digests, and fail-closed SHA-256 enforcement.
 */
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { listPinnedNapcatTags, PINNED_NAPCAT_SHA256 } from '../src/napcat-digest.ts'
import { NapCatInstallError, NapCatProvisioner } from '../src/runtime.ts'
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
        writeFileSync(join(inner, 'napcat.mjs'), 'export default {}\n')
      }
      cb(null, '', '')
      return
    }
    cb(new Error(`unexpected exec: ${file}`), '', '')
  }
}

describe('NapCat P0 pinned tag fallback & primary API sidecar digest', () => {
  it('lists pinned tags newest-first for a given repo and asset', () => {
    expect(listPinnedNapcatTags('XingYunStar/NapCatQQ', 'NapCat.Shell.Windows.Node.zip', PINNED_NAPCAT_SHA256))
      .toEqual(['v4.18.42'])
    expect(listPinnedNapcatTags('XingYunStar/NapCatQQ', 'NapCat.Shell.Windows.Node.zip', {
      'XingYunStar/NapCatQQ/v4.18.9/NapCat.Shell.Windows.Node.zip': 'a'.repeat(64),
      'XingYunStar/NapCatQQ/v4.18.42/NapCat.Shell.Windows.Node.zip': 'b'.repeat(64),
      'XingYunStar/NapCatQQ/v4.19.0/NapCat.Shell.Windows.Node.zip': 'invalid',
      'Other/Repo/v9.0.0/NapCat.Shell.Windows.Node.zip': 'c'.repeat(64),
    })).toEqual(['v4.18.42', 'v4.18.9'])
  })

  it('resolves sidecar SHA256SUMS when primary NapNeko API returns 200 without asset digest', async () => {
    const validZipBuf = makeValidInstallZipBuf(1024 * 1024 + 64, 0x71)
    const validHash = sha256Hex(validZipBuf)
    const prov = new NapCatProvisioner({
      stateDir: makeTempDir('avenlo-qq-primary-api-sidecar-'),
      platform: 'win32',
      qqCommonPaths: [],
      resolveHostIps: async () => ['1.1.1.1'],
      fetchImpl: async (input) => {
        const url = typeof input === 'string' ? input : (input instanceof URL ? input.toString() : input.url)
        if (url === 'https://api.github.com/repos/NapNeko/NapCatQQ/releases/latest') {
          return new Response(JSON.stringify({
            tag_name: 'v4.19.5',
            assets: [{
              name: 'NapCat.Shell.Windows.Node.zip',
              size: validZipBuf.length,
              browser_download_url: 'https://github.com/NapNeko/NapCatQQ/releases/download/v4.19.5/NapCat.Shell.Windows.Node.zip',
            }],
          }), { status: 200 })
        }
        if (url.endsWith('/v4.19.5/SHA256SUMS')) {
          return new Response(`${validHash}  NapCat.Shell.Windows.Node.zip\n`, { status: 200 })
        }
        if (url.endsWith('.sha256') || url.endsWith('/SHA256SUMS.txt')) {
          return new Response('not found', { status: 404 })
        }
        if (url.includes('/NapNeko/NapCatQQ/releases/download/v4.19.5/NapCat.Shell.Windows.Node.zip')) {
          return new Response(new Uint8Array(validZipBuf), {
            status: 200,
            headers: { 'content-length': String(validZipBuf.length) },
          })
        }
        return new Response('not found', { status: 404 })
      },
      execFileImpl: makeTarStub(),
    })
    const installed = await prov.install(await allocateClosedEphemeralPortPair())
    expect(installed.ok).toBe(true)
    expect(installed.version).toBe('4.19.5')
    prov.dispose()
  })

  it('falls back to verified pinned v4.18.42 when releases/latest moves past pinned digests and still rejects tampering', async () => {
    const validZipBuf = makeValidInstallZipBuf(1024 * 1024 + 64, 0x72)
    const tamperedZipBuf = makeValidInstallZipBuf(1024 * 1024 + 64, 0x73)
    const validHash = sha256Hex(validZipBuf)
    const pinnedTable = { 'XingYunStar/NapCatQQ/v4.18.42/NapCat.Shell.Windows.Node.zip': validHash }

    const makeFetch = (archive: Buffer): typeof fetch => async (input) => {
      const url = typeof input === 'string' ? input : (input instanceof URL ? input.toString() : input.url)
      if (url === 'https://api.github.com/repos/NapNeko/NapCatQQ/releases/latest') {
        return new Response(JSON.stringify({
          tag_name: 'v4.19.9',
          assets: [{
            name: 'NapCat.Shell.Windows.Node.zip',
            size: archive.length,
            browser_download_url: 'https://github.com/NapNeko/NapCatQQ/releases/download/v4.19.9/NapCat.Shell.Windows.Node.zip',
          }],
        }), { status: 200 })
      }
      if (url === 'https://api.github.com/repos/XingYunStar/NapCatQQ/releases/latest') {
        return new Response(JSON.stringify({
          tag_name: 'v4.18.43',
          assets: [{
            name: 'NapCat.Shell.Windows.Node.zip',
            size: archive.length,
            browser_download_url: 'https://github.com/XingYunStar/NapCatQQ/releases/download/v4.18.43/NapCat.Shell.Windows.Node.zip',
          }],
        }), { status: 200 })
      }
      if (url.includes('/XingYunStar/NapCatQQ/releases/download/v4.18.42/NapCat.Shell.Windows.Node.zip')) {
        return new Response(new Uint8Array(archive), {
          status: 200,
          headers: { 'content-length': String(archive.length) },
        })
      }
      return new Response('not found', { status: 404 })
    }

    const okProv = new NapCatProvisioner({
      stateDir: makeTempDir('avenlo-qq-pinned-fallback-ok-'),
      platform: 'win32',
      qqCommonPaths: [],
      resolveHostIps: async () => ['1.1.1.1'],
      fetchImpl: makeFetch(validZipBuf),
      execFileImpl: makeTarStub(),
    })
    const installed = await okProv.install({
      pinnedDigests: pinnedTable,
      ...(await allocateClosedEphemeralPortPair()),
    })
    expect(installed.ok).toBe(true)
    expect(installed.version).toBe('4.18.42')
    okProv.dispose()

    const badProv = new NapCatProvisioner({
      stateDir: makeTempDir('avenlo-qq-pinned-fallback-tampered-'),
      platform: 'win32',
      qqCommonPaths: [],
      resolveHostIps: async () => ['1.1.1.1'],
      fetchImpl: makeFetch(tamperedZipBuf),
      execFileImpl: makeTarStub(),
    })
    await expect(badProv.install({
      pinnedDigests: pinnedTable,
      ...(await allocateClosedEphemeralPortPair()),
    })).rejects.toSatisfy((err: unknown) => err instanceof NapCatInstallError && err.code === 'SHA256_MISMATCH')
    badProv.dispose()
  })
})
