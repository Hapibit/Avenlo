import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { SessionId } from '@deepseek-ai/dsh-session'
import { expect, it } from 'vitest'
import { runLoaderSmoke } from '@deepseek-ai/dsh-loader-smoke'
import { openCoreDb } from '../src/core-db.ts'
import { commitRecentNotesDiffInTx, loadCoreMemoryState } from '../src/core-memory-dao.ts'

const repository = fileURLToPath(new URL('../../../../', import.meta.url))
const configPath = fileURLToPath(new URL('./fixtures/product.patch.yml', import.meta.url))
const driver = join(repository, 'packages/test-support/loader-smoke/tests/fixtures/headless-driver.ts')

function seedLoaderRecentNote(cwd: string, id: string): void {
  const coreDb = openCoreDb(join(cwd, '.dsh', 'avenlo', 'avenlo-core.sqlite'))
  try {
    coreDb.withImmediateTx((_db, prepare) => {
      commitRecentNotesDiffInTx(prepare, [], [{
        id,
        at: '2026-11-11T00:00:00.000Z',
        text: 'LOADER_RECENT_SEED',
        source: { sessionId: SessionId('fixture-origin'), seqs: [1], detail: 'Synthetic authorized source event', nature: 'observed' },
        sharing: 'shared',
        shadowedSeqs: [],
      }])
    })
  } finally {
    coreDb.close()
  }
}

function readCompanionKvJson(coreDb: ReturnType<typeof openCoreDb>, key: string): unknown {
  return coreDb.withRead((_db, prepare) => {
    const row = prepare('SELECT value_json FROM companion_kv WHERE key = ?').get(key) as { value_json?: string } | undefined
    if (typeof row?.value_json !== 'string') return undefined
    const parsed: unknown = JSON.parse(row.value_json)
    return parsed
  }, undefined)
}

it('boots both products from the shipped base through the real Loader and persists an approved tool round trip', async () => {
  const result = await runLoaderSmoke({
    label: 'avenlo-memory-companion', tempDirPrefix: 'avenlo-products-smoke-',
    binScript: driver, libBinScript: driver, configPath,
    binArgs: [configPath, 'Exercise the synthetic Avenlo memory and companion tool chain。用户喜欢用图解释（LOADER_USER_FACT）。LOADER_TOOL_RECENT'],
    tsconfigPath: join(repository, 'tsconfig.json'), mode: 'src', sourceImport: 'tsx/esm',
    processTimeoutMs: 60_000, env: { DSH_TELEMETRY_DISABLED: '1' },
    prepare: (cwd) => {
      seedLoaderRecentNote(cwd, 'synthetic-source-note')
    },
    inspect: (cwd) => {
      const coreDb = openCoreDb(join(cwd, '.dsh', 'avenlo', 'avenlo-core.sqlite'))
      try {
        const state = loadCoreMemoryState(coreDb)
        expect(state.memories.drafts).toEqual([])
        expect(state.memories.records).toEqual(expect.arrayContaining([expect.objectContaining({ category: 'user_fact', status: 'active', text: '用户喜欢用图解释（LOADER_USER_FACT）' })]))
        expect(state.memories.approvals).toHaveLength(1)
        expect(state.recent.notes.some((item: { text: string }) => item.text === 'LOADER_TOOL_RECENT')).toBe(true)
        const companion = readCompanionKvJson(coreDb, 'persona_base')
        expect(companion).toHaveProperty('persona.name', 'AVENLO_SMOKE_COMPANION')
        expect(companion).not.toHaveProperty('mood')
      } finally {
        coreDb.close()
      }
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
    prepare: (cwd) => {
      seedLoaderRecentNote(cwd, 'seed')
    },
    inspect: (cwd) => {
      const coreDb = openCoreDb(join(cwd, '.dsh', 'avenlo', 'avenlo-core.sqlite'))
      try {
        const state = loadCoreMemoryState(coreDb)
        expect(state.memories.drafts).toEqual([])
        expect(state.memories.records).toHaveLength(1)
        expect(state.memories.records[0]).toMatchObject({ status: 'active', scope: { kind: 'global' }, text: '用户喜欢用图解释（LOADER_DIRECT_FACT）', useCount: 1 })
        const persona = readCompanionKvJson(coreDb, 'persona_base')
        expect(persona).toHaveProperty('persona.growthEnabled', true)
        const mood = readCompanionKvJson(coreDb, 'mood')
        expect(mood).toHaveProperty('mood.lastSource', null)
      } finally {
        coreDb.close()
      }
    },
  })
  expect(result.stdout).toContain('AVENLO_DIRECT_MEMORY_SMOKE_OK')
}, 75_000)
