import { PassThrough } from 'node:stream'
import { afterEach, expect, it, vi } from 'vitest'
import type { SubprocessHandle, SubprocessOutcome } from '@deepseek-ai/dsh-subprocess'
import { drainOutput, terminateProcess } from '../src/output-stream.ts'

afterEach(() => vi.useRealTimers())

it('waits for queued output and accepts an already ended or absent stream', async () => {
  const stream = new PassThrough()
  const chunks: string[] = []
  stream.on('data', chunk => chunks.push(String(chunk)))
  const pending = drainOutput(stream, 1000)
  stream.end('last output')
  expect(await pending).toBe(true)
  expect(chunks).toEqual(['last output'])
  expect(await drainOutput(stream, 1000)).toBe(true)
  expect(await drainOutput(undefined, 1000)).toBe(true)
})

it('bounds an output descriptor retained after the process exits', async () => {
  vi.useFakeTimers()
  const stream = new PassThrough()
  const pending = drainOutput(stream, 100)
  await vi.advanceTimersByTimeAsync(100)
  expect(await pending).toBe(false)
  stream.destroy()
  expect(await drainOutput(stream, 100)).toBe(false)
})

it.each(['close', 'error'])('reports incomplete output on %s', async (event) => {
  const stream = new PassThrough()
  const pending = drainOutput(stream, 1000)
  stream.emit(event, new Error('pipe failed'))
  expect(await pending).toBe(false)
  stream.destroy()
})

it.each([
  { exited: true, drain: true, expected: true },
  { exited: false, drain: true, expected: false },
  { exited: true, drain: false, expected: false },
])('terminateProcess returns $expected when waitForExit=$exited and drained=$drain', async ({ exited, drain, expected }) => {
  vi.useFakeTimers()
  const stdout = new PassThrough()
  const stderr = new PassThrough()
  const done = Promise.withResolvers<SubprocessOutcome>()
  const handle: SubprocessHandle = {
    stdin: undefined,
    stdout,
    stderr,
    control: undefined,
    collected: {},
    done: done.promise,
    terminate: vi.fn(() => {
      if (drain) {
        stdout.end()
        stderr.end()
      }
      done.resolve({ exitCode: 0, signal: null })
    }),
    waitForExit: vi.fn(async () => exited),
  }
  const pending = terminateProcess(handle, 50)
  if (!drain) await vi.advanceTimersByTimeAsync(50)
  expect(await pending).toBe(expected)
  expect(stdout.destroyed).toBe(true)
  expect(stderr.destroyed).toBe(true)
})
