/**
 * Reading packed npm tarballs and the order file that accompanies them.
 *
 * The release steps after pack treat a directory of tarballs as the unit of
 * work, so they read what a tarball declares rather than what the checkout
 * currently says.
 */

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { gunzipSync } from 'node:zlib'

/** Name of the file recording the order in which a packed family uploads. */
export const PUBLISH_ORDER_FILE = 'publish-order.txt'

/** What a packed tarball calls itself. */
export interface PackedIdentity {
  /** Package name from the packed manifest. */
  readonly name: string
  /** Package version from the packed manifest. */
  readonly version: string
}

interface TarEntry {
  readonly path: string
  readonly body: Buffer
}

function readCString(buffer: Buffer, start: number, end: number): string {
  const zero = buffer.indexOf(0, start)
  const limit = zero !== -1 && zero < end ? zero : end
  return buffer.subarray(start, limit).toString('utf8')
}

function parseTarSize(buffer: Buffer, offset: number): number {
  const first = buffer[offset]
  if (first !== undefined && (first & 0x80) !== 0) {
    let value = 0
    for (let index = offset + 1; index < offset + 12; index++) {
      value = value * 256 + (buffer[index] ?? 0)
    }
    return value
  }
  const raw = readCString(buffer, offset, offset + 12).trim()
  return raw === '' ? 0 : Number.parseInt(raw, 8)
}

function parsePaxHeaders(payload: Buffer): Readonly<Record<string, string>> {
  const fields: Record<string, string> = {}
  let cursor = 0
  while (cursor < payload.length) {
    const space = payload.indexOf(0x20, cursor)
    if (space === -1) break
    const recordLength = Number.parseInt(payload.subarray(cursor, space).toString('ascii'), 10)
    if (!Number.isFinite(recordLength) || recordLength <= 0 || cursor + recordLength > payload.length) break
    const line = payload.subarray(space + 1, cursor + recordLength).toString('utf8').replace(/\n$/u, '')
    const eq = line.indexOf('=')
    if (eq > 0) fields[line.slice(0, eq)] = line.slice(eq + 1)
    cursor += recordLength
  }
  return fields
}

function isZeroBlock(buffer: Buffer, offset: number): boolean {
  const end = Math.min(offset + 512, buffer.length)
  for (let index = offset; index < end; index++) {
    if (buffer[index] !== 0) return false
  }
  return true
}

function readTarEntries(tarball: string): TarEntry[] {
  const raw = readFileSync(tarball)
  const archive = raw.length >= 2 && raw[0] === 0x1f && raw[1] === 0x8b ? gunzipSync(raw) : raw
  const entries: TarEntry[] = []
  let offset = 0
  let globalPax: Readonly<Record<string, string>> = {}
  let nextPax: Readonly<Record<string, string>> | undefined
  let nextLongName: string | undefined

  while (offset + 512 <= archive.length) {
    if (isZeroBlock(archive, offset)) break
    const name = readCString(archive, offset, offset + 100)
    const headerSize = parseTarSize(archive, offset + 124)
    const typeFlag = String.fromCharCode(archive[offset + 156] ?? 0)
    const prefix = readCString(archive, offset + 345, offset + 500)
    const paxSizeRaw = nextPax?.size ?? globalPax.size
    const size = paxSizeRaw !== undefined && /^\d+$/u.test(paxSizeRaw)
      ? Number.parseInt(paxSizeRaw, 10)
      : headerSize
    const bodyStart = offset + 512
    const bodyEnd = Math.min(bodyStart + size, archive.length)
    const body = archive.subarray(bodyStart, bodyEnd)
    offset = bodyStart + Math.ceil(size / 512) * 512

    if (typeFlag === 'x') {
      nextPax = parsePaxHeaders(body)
      continue
    }
    if (typeFlag === 'g') {
      globalPax = { ...globalPax, ...parsePaxHeaders(body) }
      continue
    }
    if (typeFlag === 'L') {
      nextLongName = body.toString('utf8').replace(/\0+$/u, '')
      continue
    }
    if (typeFlag === 'K' || typeFlag === 'V') {
      nextPax = undefined
      nextLongName = undefined
      continue
    }

    const entryPath = nextPax?.path ?? nextLongName ?? (prefix !== '' ? `${prefix}/${name}` : name)
    nextPax = undefined
    nextLongName = undefined
    if (entryPath !== '') entries.push({ path: entryPath, body })
  }
  return entries
}

/**
 * List a tarball's members using OS-locale-independent UTF-8 tar parsing.
 * @param tarball - absolute tarball path.
 * @returns Every path inside the archive.
 */
export function tarballFiles(tarball: string): string[] {
  return readTarEntries(tarball).map(entry => entry.path)
}

/**
 * Read the manifest contained in a packed tarball, without consulting the checkout.
 * @param tarball - Absolute tarball path.
 * @returns The packed package.json object.
 */
export function packedManifest(tarball: string): Record<string, unknown> {
  const entry = readTarEntries(tarball).find(item => item.path === 'package/package.json' || item.path === './package/package.json')
  if (entry === undefined) throw new Error(`${tarball} has no manifest`)
  const manifest: unknown = JSON.parse(entry.body.toString('utf8'))
  if (manifest === null || typeof manifest !== 'object' || Array.isArray(manifest)) throw new Error(`${tarball} has no manifest`)
  return manifest as Record<string, unknown>
}

/**
 * Read a packed tarball's own identity.
 * @param tarball - Absolute tarball path.
 * @returns The name and version the tarball declares.
 */
export function packedIdentity(tarball: string): PackedIdentity {
  const { name, version } = packedManifest(tarball)
  if (typeof name !== 'string' || typeof version !== 'string') throw new Error(`${tarball} manifest lacks name/version`)
  return { name, version }
}

/**
 * Read a packed directory's upload order.
 * @param directory - absolute path of a pack output directory.
 * @returns Tarball filenames in upload order.
 */
export function readPublishOrder(directory: string): string[] {
  return readFileSync(join(directory, PUBLISH_ORDER_FILE), 'utf8').split('\n').filter(line => line !== '')
}
