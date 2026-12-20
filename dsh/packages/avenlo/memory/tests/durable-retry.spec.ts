import { afterEach, describe, expect, it, vi } from 'vitest'

const { readFileMock } = vi.hoisted(() => ({
  readFileMock: vi.fn<(path: string, encoding: BufferEncoding) => Promise<string>>(),
}))

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  return {
    ...actual,
    readFile: readFileMock,
  }
})

import { parseMemories, readDocument, type MemoryDocument } from '../src/durable.ts'

function makeEmptyDoc(): MemoryDocument {
  return { format: 2, drafts: [], records: [], approvals: [], evolutions: [], cautious: false }
}

function fsError(code: string, message = `mock ${code}`): Error & { code: string } {
  return Object.assign(new Error(message), { code })
}

afterEach(() => {
  readFileMock.mockReset()
  vi.restoreAllMocks()
})

describe('readDocument Windows transient lock retry', () => {
  it('retries EBUSY/EPERM/EACCES/UNKNOWN up to 3 times with 10/25/50ms backoff and parses once lock clears', async () => {
    const expected = makeEmptyDoc()
    const validPayload = JSON.stringify(expected)

    // Case 1: EBUSY -> UNKNOWN -> EPERM -> success on 4th attempt
    const timeoutSpy = vi.spyOn(globalThis, 'setTimeout')
    readFileMock
      .mockRejectedValueOnce(fsError('EBUSY'))
      .mockRejectedValueOnce(fsError('UNKNOWN'))
      .mockRejectedValueOnce(fsError('EPERM'))
      .mockResolvedValueOnce(validPayload)

    const loaded = await readDocument('C:/fake/memories.json', parseMemories, makeEmptyDoc)
    expect(loaded).toEqual(expected)
    expect(readFileMock).toHaveBeenCalledTimes(4)
    expect(timeoutSpy.mock.calls.map(call => call[1])).toEqual([10, 25, 50])

    // Case 2: EACCES transient error also recovers cleanly
    readFileMock.mockReset()
    readFileMock
      .mockRejectedValueOnce(fsError('EACCES'))
      .mockResolvedValueOnce(validPayload)
    await expect(readDocument('C:/fake/memories.json', parseMemories, makeEmptyDoc)).resolves.toEqual(expected)
    expect(readFileMock).toHaveBeenCalledTimes(2)
  })

  it('rethrows transient lock errors after exhausting 3 retries, and never retries ENOENT or SyntaxError', async () => {
    // 4 consecutive EBUSY -> fails on 4th attempt (1 initial + 3 retries)
    readFileMock
      .mockRejectedValueOnce(fsError('EBUSY'))
      .mockRejectedValueOnce(fsError('EBUSY'))
      .mockRejectedValueOnce(fsError('EBUSY'))
      .mockRejectedValueOnce(fsError('EBUSY', 'still locked'))

    await expect(readDocument('C:/fake/memories.json', parseMemories, makeEmptyDoc)).rejects.toThrow('still locked')
    expect(readFileMock).toHaveBeenCalledTimes(4)

    // ENOENT returns empty() immediately on first attempt
    readFileMock.mockReset()
    readFileMock.mockRejectedValueOnce(fsError('ENOENT'))
    await expect(readDocument('C:/fake/memories.json', parseMemories, makeEmptyDoc)).resolves.toEqual(makeEmptyDoc())
    expect(readFileMock).toHaveBeenCalledTimes(1)

    // Corrupt JSON fails immediately without retrying
    readFileMock.mockReset()
    readFileMock.mockResolvedValueOnce('{broken json')
    await expect(readDocument('C:/fake/memories.json', parseMemories, makeEmptyDoc)).rejects.toThrow(SyntaxError)
    expect(readFileMock).toHaveBeenCalledTimes(1)
  })
})
