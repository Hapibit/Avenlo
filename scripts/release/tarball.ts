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
  readonly content: Buffer
}

const TAR_BLOCK = 512

function readNulString(buf: Buffer, start: number, end: number): string {
  const nul = buf.indexOf(0, start)
  const limit = nul === -1 || nul > end ? end : nul
  return buf.subarray(start, limit).toString('utf8')
}

function readTarSize(header: Buffer): number {
  const first = header[124] ?? 0
  if ((first & 0x80) !== 0) {
    let value = 0
    for (let i = 125; i < 136; i += 1) value = value * 256 + (header[i] ?? 0)
    return value
  }
  const raw = readNulString(header, 124, 136).trim()
  return raw === '' ? 0 : Number.parseInt(raw, 8)
}

function parsePaxRecords(data: Buffer): Map<string, string> {
  const fields = new Map<string, string>()
  let pos = 0
  while (pos < data.length) {
    const sp = data.indexOf(0x20, pos)
    if (sp === -1) break
    const len = Number.parseInt(data.subarray(pos, sp).toString('ascii'), 10)
    if (!Number.isSafeInteger(len) || len <= sp - pos + 1 || pos + len > data.length) break
    const record = data.subarray(sp + 1, pos + len - (data[pos + len - 1] === 0x0a ? 1 : 0)).toString('utf8')
    const eq = record.indexOf('=')
    if (eq !== -1) fields.set(record.slice(0, eq), record.slice(eq + 1))
    pos += len
  }
  return fields
}

function readTarEntries(tarball: string, wantPath?: string): TarEntry[] {
  const raw = gunzipSync(readFileSync(tarball))
  const entries: TarEntry[] = []
  let globalPax = new Map<string, string>()
  let nextPax: Map<string, string> | undefined
  let nextGnuLongName: string | undefined
  let offset = 0

  while (offset + TAR_BLOCK <= raw.length) {
    const header = raw.subarray(offset, offset + TAR_BLOCK)
    offset += TAR_BLOCK
    if (header.every(byte => byte === 0)) break

    const typeflag = String.fromCharCode(header[156] ?? 0)
    const headerSize = readTarSize(header)
    const paxSizeRaw = nextPax?.get('size') ?? globalPax.get('size')
    const size = paxSizeRaw !== undefined && typeflag !== 'x' && typeflag !== 'g' && typeflag !== 'L'
      ? Number.parseInt(paxSizeRaw, 10)
      : headerSize
    if (!Number.isSafeInteger(size) || size < 0 || offset + size > raw.length) {
      throw new Error(`${tarball}: malformed tar entry size ${String(size)}`)
    }
    const content = raw.subarray(offset, offset + size)
    offset += Math.ceil(size / TAR_BLOCK) * TAR_BLOCK

    if (typeflag === 'x') {
      nextPax = parsePaxRecords(content)
      continue
    }
    if (typeflag === 'g') {
      globalPax = parsePaxRecords(content)
      continue
    }
    if (typeflag === 'L') {
      nextGnuLongName = readNulString(content, 0, content.length)
      continue
    }
    if (typeflag === 'K') continue

    const ustarName = readNulString(header, 0, 100)
    const ustarPrefix = readNulString(header, 345, 500)
    const defaultPath = ustarPrefix !== '' ? `${ustarPrefix}/${ustarName}` : ustarName
    const entryPath = nextPax?.get('path') ?? nextGnuLongName ?? globalPax.get('path') ?? defaultPath
    nextPax = undefined
    nextGnuLongName = undefined

    if (wantPath !== undefined) {
      if (entryPath === wantPath || entryPath === `./${wantPath}`) {
        entries.push({ path: entryPath, content })
        return entries
      }
      continue
    }
    if (entryPath !== '') entries.push({ path: entryPath, content: Buffer.alloc(0) })
  }
  return entries
}

/**
 * List a tarball's members (UTF-8 safe across all Windows codepages without spawning `tar`).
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
  const found = readTarEntries(tarball, 'package/package.json')[0]
  if (found === undefined) throw new Error(`${tarball} has no manifest`)
  const manifest: unknown = JSON.parse(found.content.toString('utf8'))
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
