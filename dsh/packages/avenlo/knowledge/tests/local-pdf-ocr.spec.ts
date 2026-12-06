import { createHash } from 'node:crypto'
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, test, vi } from 'vitest'
import { createLocalPdfOcr } from '../src/local-pdf-ocr.ts'

const unavailableDirectory = join(tmpdir(), 'avenlo-absent-local-pdf-ocr')
const unavailable = createLocalPdfOcr({ runtimeDirectory: unavailableDirectory, modelDirectory: unavailableDirectory })
const bytes = Uint8Array.of(1)

const testRuntimeVersions = {
  'mupdf': '1.28.0',
  'ppu-paddle-ocr': '6.4.0',
  'onnxruntime-node': '1.31.1',
  'onnxruntime-common': '1.31.1',
  'ppu-ocv': '4.0.0',
  '@napi-rs/canvas': '1.0.6',
  '@techstark/opencv-js': '5.0.0-release.1',
}

async function writeStalledRuntime(directory: string, versions = testRuntimeVersions): Promise<void> {
  for (const [name, version] of Object.entries(versions)) {
    const packageDirectory = join(directory, 'node_modules', name)
    await mkdir(packageDirectory, { recursive: true })
    await writeFile(join(packageDirectory, 'package.json'), JSON.stringify({ name, version, type: 'module', main: './index.js' }))
    await writeFile(join(packageDirectory, 'index.js'), name === 'mupdf' ? `
      import { appendFileSync } from 'node:fs'
      appendFileSync(new URL('../../started', import.meta.url), process.pid + '\\n')
      setInterval(() => {}, 1000)
      await new Promise(() => {})
    ` : '')
  }
}

async function waitForPids(directory: string, count: number): Promise<number[]> {
  const marker = join(directory, 'started')
  return await vi.waitUntil(async () => {
    const value = await readFile(marker, 'utf8').catch(() => '')
    const pids = value.trim().split(/\s+/).filter(Boolean).map(Number)
    return pids.length === count && pids
  }, { timeout: 5_000 })
}

describe('local PDF OCR', () => {
  test('does not start OCR for an empty page request', async () => {
    await expect(unavailable.recognizePages(bytes, [])).resolves.toEqual([])
  })

  test.each([
    { name: 'page zero', pages: [0] },
    { name: 'fractional page', pages: [1.5] },
    { name: 'duplicate pages', pages: [1, 1] },
    { name: 'page beyond index limit', pages: [501] },
    { name: 'too many pages', pages: Array.from({ length: 101 }, (_, offset) => offset + 1) },
  ])(
    'rejects $name before opening the runtime',
    async ({ pages }) => {
      await expect(unavailable.recognizePages(bytes, pages)).rejects.toThrow('page request')
    },
  )

  test('rejects oversized PDF bytes before opening the runtime', async () => {
    await expect(unavailable.recognizePages(new Uint8Array(100 * 1024 * 1024 + 1), [1])).rejects.toThrow('byte limit')
  })

  test('rejects an already cancelled request with its owning reason', async () => {
    const reason = new Error('index was cancelled')
    await expect(unavailable.recognizePages(bytes, [1], AbortSignal.abort(reason))).rejects.toBe(reason)
  })

  test('rejects a missing local runtime even when the request itself is valid', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'avenlo-local-pdf-ocr-'))
    try {
      const provider = createLocalPdfOcr({ runtimeDirectory: directory, modelDirectory: directory })
      await expect(provider.recognizePages(bytes, [1])).rejects.toThrow('Local PDF OCR failed')
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })

  test.each(['cancelled', 'timed out'] as const)('reaps a running subprocess when the request is %s', async (mode) => {
    const directory = await mkdtemp(join(tmpdir(), 'avenlo-blocked-local-pdf-ocr-'))
    const controller = new AbortController()
    let recognition: Promise<unknown> | undefined
    try {
      await writeStalledRuntime(directory)
      if (mode === 'timed out') vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      const provider = createLocalPdfOcr({ runtimeDirectory: directory, modelDirectory: directory })
      recognition = provider.recognizePages(bytes, [1], controller.signal)
      void recognition.catch(() => {})
      const [pid] = await waitForPids(directory, 1)
      if (mode === 'timed out') {
        await vi.advanceTimersByTimeAsync(120_000)
        await expect(recognition).rejects.toThrow('Local PDF OCR timed out')
      } else {
        const reason = new Error('index cancelled while OCR was running')
        controller.abort(reason)
        await expect(recognition).rejects.toBe(reason)
      }
      expect(() => { process.kill(pid!, 0) }).toThrow(/ESRCH/)
    } finally {
      controller.abort()
      await recognition?.catch(() => {})
      vi.useRealTimers()
      await rm(directory, { recursive: true, force: true })
    }
  }, 10_000)

  test('rejects an incompatible ONNX version before importing native code', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'avenlo-incompatible-pdf-ocr-'))
    try {
      await writeStalledRuntime(directory, { ...testRuntimeVersions, 'onnxruntime-node': '1.23.2' })
      const provider = createLocalPdfOcr({ runtimeDirectory: directory, modelDirectory: directory })
      await expect(provider.recognizePages(bytes, [1], AbortSignal.timeout(2_000)))
        .rejects.toThrow('install onnxruntime-node@1.31.1 in the configured runtime directory')
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })

  test('bounds waiting requests and releases their places on cancellation', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'avenlo-queued-local-pdf-ocr-'))
    const active = new AbortController()
    const queued = new AbortController()
    const pending: Promise<unknown>[] = []
    try {
      await writeStalledRuntime(directory)
      const provider = createLocalPdfOcr({ runtimeDirectory: directory, modelDirectory: directory })
      const start = (controller: AbortController) => {
        const operation = provider.recognizePages(bytes, [1], controller.signal)
        pending.push(operation)
        void operation.catch(() => {})
        return operation
      }
      const first = start(active)
      const [firstPid] = await waitForPids(directory, 1)
      const requests = Array.from({ length: 4 }, () => start(queued))
      await expect(provider.recognizePages(bytes, [1], AbortSignal.timeout(500))).rejects.toThrow('queue is full')
      const reason = new Error('aborted without waiting for the active PDF')
      queued.abort(reason)
      for (const request of requests) await expect(request).rejects.toBe(reason)
      expect(await readFile(join(directory, 'started'), 'utf8')).toBe(`${firstPid}\n`)
      const next = new AbortController()
      try {
        void start(next)
        active.abort(reason)
        await expect(first).rejects.toBe(reason)
        await waitForPids(directory, 2)
        expect(() => { process.kill(firstPid!, 0) }).toThrow(/ESRCH/)
      } finally {
        next.abort()
      }
    } finally {
      active.abort()
      queued.abort()
      await Promise.allSettled(pending)
      await rm(directory, { recursive: true, force: true })
    }
  }, 10_000)
})

const runtimeDirectory = process.env.AVENLO_LOCAL_PDF_OCR_RUNTIME
const modelDirectory = process.env.AVENLO_LOCAL_PDF_OCR_MODELS
const fixturePath = process.env.AVENLO_LOCAL_PDF_OCR_FIXTURE

test.runIf([runtimeDirectory, modelDirectory, fixturePath].some(value => value !== undefined))(
  'recognizes only requested 1-based pages of a local image-only Chinese and English PDF',
  async () => {
    if (runtimeDirectory === undefined || modelDirectory === undefined || fixturePath === undefined) {
      throw new Error('The local PDF OCR integration test requires runtime, model, and fixture paths.')
    }
    const fixture = await readFile(fixturePath)
    expect(createHash('sha256').update(fixture).digest('hex')).toBe('28aa512233c2605e19200833e618ef4729dd960ece7ad4d360851fadf31feb08')
    const provider = createLocalPdfOcr({ runtimeDirectory, modelDirectory })
    const result = await provider.recognizePages(fixture, [2, 1])
    expect(result.map(({ page }) => page)).toEqual([2, 1])
    expect(result[0]?.text).toContain('中文文档扫描识别')
    expect(result[0]?.text).toContain('工作区知识库第二页')
    expect(result[1]?.text).toContain('AVENLO SCAN ALPHA')
    expect(result[1]?.text).toContain('WORKSPACE FIRST PAGE')
    const subset = await provider.recognizePages(fixture, [2])
    expect(subset).toEqual([result[0]])
    await expect(provider.recognizePages(fixture, [3])).rejects.toThrow('Local PDF OCR failed')
  },
  45_000,
)

test.runIf(runtimeDirectory !== undefined && modelDirectory !== undefined && fixturePath !== undefined)(
  'rejects a same-size modification to the provisioned recognition dictionary',
  async () => {
    const directory = await mkdtemp(join(tmpdir(), 'avenlo-local-pdf-ocr-models-'))
    try {
      for (const name of ['ppocrv5_det.onnx', 'ppocrv5_rec.onnx']) {
        await copyFile(join(modelDirectory!, name), join(directory, name))
      }
      const dictionary = await readFile(join(modelDirectory!, 'ppocrv5_dict.txt'))
      dictionary.writeUInt8(dictionary.readUInt8(dictionary.length - 3) ^ 1, dictionary.length - 3)
      await writeFile(join(directory, 'ppocrv5_dict.txt'), dictionary)
      const provider = createLocalPdfOcr({ runtimeDirectory: runtimeDirectory!, modelDirectory: directory })
      await expect(provider.recognizePages(await readFile(fixturePath!), [1])).rejects.toThrow('restore the verified ppocrv5_dict.txt')
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  },
  20_000,
)
