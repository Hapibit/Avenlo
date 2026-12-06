/** 隔离诊断：比较 pet.json 不同大小时同步 viewFor 读取成本；不读取实际 DSH_HOME。 */
import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { performance } from 'node:perf_hooks'
import { brandString } from '@deepseek-ai/dsh-brand'
import { initialState } from '../src/state.ts'
import { PetStore } from '../src/store.ts'
import type { PetId } from '../src/types.ts'

const legacy = brandString<PetId>('avenlo-pet')
const iterations = 200, warmup = 20
const measurements: {
  fileBytes: number
  iterations: number
  totalMs: number
  p50Ms: number
  p95Ms: number
  maxMs: number
  rssBefore: number
  rssPeak: number
  rssAfter: number
}[] = []

for (const paddingBytes of [0, 1024 * 1024, 8 * 1024 * 1024]) {
  const root = await mkdtemp(join(tmpdir(), 'avenlo-pet-read-perf-'))
  const path = join(root, 'pet.json')
  let store: PetStore | undefined
  try {
    const pet = { ...initialState(), diagnosticPadding: 'x'.repeat(paddingBytes) }
    await writeFile(path, JSON.stringify({ format: 2, revision: 0, pets: { 'avenlo-pet': pet } }))
    const fileBytes = (await stat(path)).size
    store = await PetStore.open(path)
    for (let index = 0; index < warmup; index++) store.viewFor(legacy)
    globalThis.gc?.()
    const rssBefore = process.memoryUsage().rss
    let rssPeak = rssBefore
    const samples: number[] = []
    const start = performance.now()
    for (let index = 0; index < iterations; index++) {
      const at = performance.now()
      store.viewFor(legacy)
      samples.push(performance.now() - at)
      rssPeak = Math.max(rssPeak, process.memoryUsage().rss)
    }
    const totalMs = performance.now() - start
    globalThis.gc?.()
    const rssAfter = process.memoryUsage().rss
    samples.sort((left, right) => left - right)
    measurements.push({ fileBytes, iterations, totalMs, p50Ms: samples[Math.ceil(iterations * 0.5) - 1]!,
      p95Ms: samples[Math.ceil(iterations * 0.95) - 1]!, maxMs: samples[iterations - 1]!, rssBefore, rssPeak, rssAfter })
  } finally {
    await store?.close()
    if (!resolve(root).startsWith(resolve(tmpdir()) + sep + 'avenlo-pet-read-perf-')) throw new Error('cleanup outside fixture')
    await rm(root, { recursive: true, force: true })
  }
}
process.stdout.write(JSON.stringify({ node: process.version, platform: process.platform, arch: process.arch, warmup, measurements }, null, 2) + '\n')
