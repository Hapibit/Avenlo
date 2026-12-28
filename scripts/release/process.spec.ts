import { execFileSync } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { gzipSync } from 'node:zlib'
import { afterEach, describe, expect, it } from 'vitest'
import { capture, pnpmCommand } from './process.ts'
import { packedIdentity, tarballFiles } from './tarball.ts'

const directories: string[] = []

afterEach(async () => {
  for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true })
})

/**
 * Pack one manifest into a tarball shaped like `npm pack` output.
 * @returns Absolute path of the archive.
 */
async function packedTarball(name: string, version: string): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-tarball-'))
  directories.push(directory)
  const contents = join(directory, 'package')
  await import('node:fs/promises').then(async fs => fs.mkdir(contents))
  await writeFile(join(contents, 'package.json'), JSON.stringify({ name, version }))
  await writeFile(join(contents, 'index.js'), '')
  const archive = join(directory, `${name.replaceAll('/', '-').replace('@', '')}-${version}.tgz`)
  execFileSync('tar', ['-czf', basename(archive), 'package'], { cwd: dirname(archive) })
  return archive
}

describe('release process helpers', () => {
  it('runs pnpm through a JavaScript entry, which spawnSync can start on Windows', () => {
    const [command, ...args] = pnpmCommand()
    expect(command === 'pnpm' || /node(?:\.exe)?$/iu.test(command)).toBe(true)
    if (command !== 'pnpm') expect(args[0]).toMatch(/pnpm/u)
    expect(capture(command, [...args, '--version'])).toMatch(/^\d+\.\d+\.\d+/u)
  })
})

describe('release tarball readers', () => {
  it('lists members of an archive under an absolute path', async () => {
    // GNU tar reads the colon in a Windows drive path as a remote host, so the readers run beside the archive.
    const archive = await packedTarball('@deepseek-ai/dsh-probe', '1.2.3')
    expect(tarballFiles(archive)).toEqual(expect.arrayContaining(['package/package.json', 'package/index.js']))
  })

  it('reads what an archive declares about itself', async () => {
    const archive = await packedTarball('@deepseek-ai/dsh-probe', '1.2.3')
    expect(packedIdentity(archive)).toEqual({ name: '@deepseek-ai/dsh-probe', version: '1.2.3' })
  })

  it('lists UTF-8 PAX non-ASCII member paths reliably without Windows bsdtar codepage failures', async () => {
    const makeHeader = (name: string, typeflag: string, size: number): Buffer => {
      const header = Buffer.alloc(512, 0)
      header.write(name.slice(0, 100), 0, 'utf8')
      header.write('0000644\0', 100, 'ascii')
      header.write('0000000\0', 108, 'ascii')
      header.write('0000000\0', 116, 'ascii')
      header.write(`${size.toString(8).padStart(11, '0')}\0`, 124, 'ascii')
      header.write('00000000000\0', 136, 'ascii')
      header.fill(0x20, 148, 156)
      header.write(typeflag, 156, 'ascii')
      header.write('ustar\0', 257, 'ascii')
      header.write('00', 263, 'ascii')
      let sum = 0
      for (const byte of header) sum += byte
      header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 'ascii')
      return header
    }
    const pad = (buf: Buffer): Buffer => {
      const rem = buf.length % 512
      return rem === 0 ? buf : Buffer.concat([buf, Buffer.alloc(512 - rem, 0)])
    }
    const utf8Path = 'package/assets/dsh-pet/三球抛接.webm'
    const paxBody = ` path=${utf8Path}\n`
    let paxLen = Buffer.byteLength(paxBody, 'utf8') + 2
    while (paxLen !== Buffer.byteLength(`${String(paxLen)}${paxBody}`, 'utf8')) {
      paxLen = Buffer.byteLength(`${String(paxLen)}${paxBody}`, 'utf8')
    }
    const paxBuf = Buffer.from(`${String(paxLen)}${paxBody}`, 'utf8')
    const manifestBuf = Buffer.from(JSON.stringify({ name: '@deepseek-ai/dsh-avenlo-pet', version: '0.4.0-alpha.1' }), 'utf8')
    const assetBuf = Buffer.from('webm', 'ascii')
    const tarBuf = Buffer.concat([
      makeHeader('package/package.json', '0', manifestBuf.length), pad(manifestBuf),
      makeHeader('PaxHeader/asset', 'x', paxBuf.length), pad(paxBuf),
      makeHeader('package/assets/dsh-pet/asset.webm', '0', assetBuf.length), pad(assetBuf),
      Buffer.alloc(1024, 0),
    ])
    const directory = await mkdtemp(join(tmpdir(), 'dsh-tarball-utf8-'))
    directories.push(directory)
    const archive = join(directory, 'utf8-pax.tgz')
    await writeFile(archive, gzipSync(tarBuf))
    expect(tarballFiles(archive)).toEqual(['package/package.json', utf8Path])
    expect(packedIdentity(archive)).toEqual({ name: '@deepseek-ai/dsh-avenlo-pet', version: '0.4.0-alpha.1' })
  })
})
