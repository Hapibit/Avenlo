import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

const rmSpy = vi.hoisted(() => vi.fn())

vi.mock('node:fs/promises', async () => {
  const actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')
  rmSpy.mockImplementation(actual.rm)
  return {
    ...actual,
    rm: rmSpy,
  }
})

import { discardOriginal } from '../src/raglite/originals.ts'

describe('discardOriginal Windows EBUSY retry options', () => {
  const tempDirs: string[] = []

  afterEach(async () => {
    for (const dir of tempDirs.splice(0, tempDirs.length)) {
      await rm(dir, { recursive: true, force: true })
    }
    rmSpy.mockClear()
  })

  it('passes recursive, force, maxRetries, and retryDelay to rm after confinement check', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'avenlo-originals-retry-'))
    tempDirs.push(dir)
    const slot = `.original-${randomUUID()}`
    const slotDir = join(dir, slot)
    await mkdir(slotDir, { recursive: true })
    await writeFile(join(slotDir, 'doc.txt'), 'locked-content', 'utf8')

    await discardOriginal(dir, slot)

    expect(rmSpy).toHaveBeenCalledTimes(1)
    expect(rmSpy).toHaveBeenCalledWith(slotDir, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 50,
    })

    await expect(discardOriginal(dir, '../escape')).rejects.toThrow()
    expect(rmSpy).toHaveBeenCalledTimes(1)
  })
})
