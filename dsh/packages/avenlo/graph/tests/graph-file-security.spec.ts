import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { resolveInside } from '../src/graph-file.ts'
import { resolveCanonicalInside } from '../src/tools.ts'

const tempDirs: string[] = []

afterEach(async () => {
  for (const dir of tempDirs.splice(0).reverse()) {
    if (!resolve(dir).startsWith(resolve(tmpdir()) + sep + 'avenlo-graph-sec-')) {
      throw new Error('unexpected cleanup path')
    }
    await rm(dir, { recursive: true, force: true })
  }
})

const BLOCKED_DEVICE_AND_UNC_PATHS = [
  '\\??\\C:\\a.json',
  '/??/C:/a.json',
  '\\\\?\\C:\\a.json',
  '\\\\.\\pipe\\foo',
  '\\\\server\\share\\a.json',
  '//server/share/a.json',
  '  \\??\\C:\\a.json',
  '  /??/C:/a.json',
  '\\??',
  '/??',
  'a.graph.json\0.txt',
]

describe('graph path security: Windows NT device & UNC prefix guard', () => {
  it.each(BLOCKED_DEVICE_AND_UNC_PATHS)(
    'resolveInside rejects %s even when cwd is a Windows drive root (D:\\)',
    (candidate) => {
      expect(() => resolveInside('D:\\', candidate)).toThrow(/设备路径|UNC|空字符/)
    },
  )

  it.each(BLOCKED_DEVICE_AND_UNC_PATHS)(
    'resolveCanonicalInside rejects %s even when cwd is a Windows drive root (D:\\)',
    async (candidate) => {
      await expect(resolveCanonicalInside('D:\\', candidate)).rejects.toThrow(/设备路径|UNC|空字符/)
    },
  )

  it('still permits valid relative paths inside a workspace directory', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'avenlo-graph-sec-'))
    tempDirs.push(dir)

    const lexical = resolveInside(dir, 'maps/arch.graph.json')
    expect(lexical).toBe(resolve(dir, 'maps', 'arch.graph.json'))

    const canonical = await resolveCanonicalInside(dir, 'maps/arch.graph.json')
    expect(canonical.endsWith(join('maps', 'arch.graph.json'))).toBe(true)
  })
})
