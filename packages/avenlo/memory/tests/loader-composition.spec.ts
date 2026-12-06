import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'
import { runLoaderSmoke } from '@deepseek-ai/dsh-loader-smoke'
import { parseMemories, parseRecent } from '../src/durable.ts'

const repository = fileURLToPath(new URL('../../../../', import.meta.url))
const configPath = fileURLToPath(new URL('./fixtures/product.patch.yml', import.meta.url))
const driver = join(repository, 'packages/test-support/loader-smoke/tests/fixtures/headless-driver.ts')

it('boots both products from the shipped base through the real Loader and persists an approved tool round trip', async () => {
  const result = await runLoaderSmoke({
    label: 'avenlo-memory-companion', tempDirPrefix: 'avenlo-products-smoke-',
    binScript: driver, libBinScript: driver, configPath,
    binArgs: [configPath, 'Exercise the synthetic Avenlo memory and companion tool chain。用户喜欢用图解释（LOADER_USER_FACT）。LOADER_TOOL_RECENT'],
    tsconfigPath: join(repository, 'tsconfig.json'), mode: 'src', sourceImport: 'tsx/esm',
    processTimeoutMs: 60_000, env: { DSH_TELEMETRY_DISABLED: '1' },
    prepare: async (cwd) => {
      const directory = join(cwd, '.dsh', 'avenlo', 'memory')
      await mkdir(directory, { recursive: true })
      await writeFile(join(directory, 'recent.json'), JSON.stringify({ format: 1, notes: [{
        id: 'synthetic-source-note', at: '2026-11-11T00:00:00.000Z', text: 'LOADER_RECENT_SEED',
        source: { sessionId: 'fixture-origin', seqs: [1], detail: 'Synthetic authorized source event', nature: 'observed' },
        sharing: 'shared', shadowedSeqs: [],
      }] }))
    },
    inspect: async (cwd) => {
      const memory = parseMemories(JSON.parse(await readFile(join(cwd, '.dsh', 'avenlo', 'memory', 'memories.json'), 'utf8')))
      expect(memory.drafts).toEqual([])
      expect(memory.records).toEqual(expect.arrayContaining([expect.objectContaining({ category: 'user_fact', status: 'active', text: '用户喜欢用图解释（LOADER_USER_FACT）' })]))
      expect(memory.approvals).toHaveLength(1)
      const recent = parseRecent(JSON.parse(await readFile(join(cwd, '.dsh', 'avenlo', 'memory', 'recent.json'), 'utf8')))
      expect(recent.notes.some((item: { text: string }) => item.text === 'LOADER_TOOL_RECENT')).toBe(true)
      const companion: unknown = JSON.parse(await readFile(join(cwd, '.dsh', 'avenlo', 'companion', 'persona.json'), 'utf8'))
      expect(companion).toHaveProperty('persona.name', 'AVENLO_SMOKE_COMPANION')
      expect(companion).not.toHaveProperty('mood')
    },
  })
  expect(result.stdout).toContain('AVENLO_MEMORY_COMPANION_SMOKE_OK')
  for (const name of ['avenlo_companion_profile_set', 'avenlo_memory_draft', 'avenlo_memory_review', 'avenlo_memory_search', 'avenlo_recent_note']) expect(result.stdout).toContain(name)
}, 75_000)

it('uses the default active-memory path and global companion through the shipped Loader composition', async () => {
  const result = await runLoaderSmoke({
    label: 'avenlo-direct-memory', tempDirPrefix: 'avenlo-direct-smoke-', binScript: driver, libBinScript: driver, configPath,
    binArgs: [configPath, '记住用户喜欢用图解释（LOADER_DIRECT_FACT）'],
    tsconfigPath: join(repository, 'tsconfig.json'), mode: 'src', sourceImport: 'tsx/esm', processTimeoutMs: 60_000,
    env: { DSH_TELEMETRY_DISABLED: '1' },
    prepare: async (cwd) => {
      const directory = join(cwd, '.dsh', 'avenlo', 'memory'); await mkdir(directory, { recursive: true })
      await writeFile(join(directory, 'recent.json'), JSON.stringify({ format: 1, notes: [{ id: 'seed', at: '2026-11-11T00:00:00.000Z', text: 'LOADER_RECENT_SEED',
        source: { sessionId: 'fixture-origin', seqs: [1], detail: 'Synthetic authorized source event', nature: 'observed' }, sharing: 'shared', shadowedSeqs: [] }] }))
    },
    inspect: async (cwd) => {
      const memory = parseMemories(JSON.parse(await readFile(join(cwd, '.dsh', 'avenlo', 'memory', 'memories.json'), 'utf8')))
      expect(memory.drafts).toEqual([])
      expect(memory.records).toHaveLength(1)
      expect(memory.records[0]).toMatchObject({ status: 'active', scope: { kind: 'global' }, text: '用户喜欢用图解释（LOADER_DIRECT_FACT）', useCount: 1 })
      const persona: unknown = JSON.parse(await readFile(join(cwd, '.dsh', 'avenlo', 'companion', 'persona.json'), 'utf8'))
      expect(persona).toHaveProperty('persona.growthEnabled', true)
      const mood: unknown = JSON.parse(await readFile(join(cwd, '.dsh', 'avenlo', 'companion', 'mood.json'), 'utf8'))
      expect(mood).toHaveProperty('mood.lastSource', null)
    },
  })
  expect(result.stdout).toContain('AVENLO_DIRECT_MEMORY_SMOKE_OK')
}, 75_000)
