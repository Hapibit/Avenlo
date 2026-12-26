import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'
import { runLoaderSmoke } from '@deepseek-ai/dsh-loader-smoke'
import type { FixtureTurnResult } from '@deepseek-ai/dsh-loader-smoke'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import type { VitalsState } from '../src/types.ts'
import { readKvSnapshot, writeRawKv } from './fixtures/sqlite-test-helpers.ts'

const repository = fileURLToPath(new URL('../../../../', import.meta.url))
const configPath = fileURLToPath(new URL('./fixtures/vitals.patch.yml', import.meta.url))
const driver = join(repository, 'packages/test-support/loader-smoke/tests/fixtures/headless-driver.ts')

async function runVitals(failAfterOutput = false): Promise<string> {
  type BodyFile = { format: number; vitals: VitalsState }
  let persisted: { body: BodyFile; mood: unknown; persona: unknown } | undefined
  const result = await runLoaderSmoke({
    label: 'avenlo-vitals', tempDirPrefix: 'avenlo-vitals-loader-',
    binScript: driver, libBinScript: driver, configPath, binArgs: [configPath, 'Exercise only the synthetic companion body events.'],
    tsconfigPath: join(repository, 'tsconfig.json'), mode: 'src', sourceImport: 'tsx/esm', processTimeoutMs: 60000,
    env: { DSH_TELEMETRY_DISABLED: '1', DSH_LOADER_SMOKE_REQUIRED_ENTRY_ID: 'avenlo-vitals-test-adapter',
      AVENLO_VITALS_TEST_FAIL_AFTER_OUTPUT: failAfterOutput ? '1' : '0' },
    prepare: async (cwd) => {
      const avenloDir = join(cwd, '.dsh', 'avenlo')
      await mkdir(avenloDir, { recursive: true })
      writeRawKv(join(avenloDir, 'avenlo-core.sqlite'), 'vitals', JSON.stringify({ format: 1, vitals: {
        current: { hunger: 0.35, thirst: 0.25, sleepiness: 0.20 }, updatedAt: new Date(2026, 10, 12, 10).getTime(), lastSource: null,
      } }))
    },
    inspect: async (cwd) => {
      const dbPath = join(cwd, '.dsh', 'avenlo', 'avenlo-core.sqlite')
      const [vitalsRaw, moodRaw, personaRaw] = readKvSnapshot(dbPath, ['vitals', 'mood', 'persona_base'])
      const body = JSON.parse(vitalsRaw!) as BodyFile
      const mood: unknown = JSON.parse(moodRaw!)
      const persona: unknown = JSON.parse(personaRaw!)
      persisted = { body, mood, persona }
    },
  })
  expect(result.stdout).toContain('AVENLO_VITALS_LOADER_OK')
  expect(result.stdout).toContain('avenlo_companion_vitals')
  expect(persisted!.body.format).toBe(1); expect(persisted!.body.vitals.lastSource?.eventNo).toBe(3)
  expect(typeof persisted!.body.vitals.lastSource?.sessionId).toBe('string')
  expect(persisted!.body.vitals.current.hunger).toBeCloseTo(0.13, 4)
  expect(persisted!.body.vitals.current.thirst).toBe(0); expect(persisted!.body.vitals.current.sleepiness).toBe(0)
  expect(persisted!.mood).not.toHaveProperty('vitals')
  expect(persisted!.persona).not.toHaveProperty('vitals'); expect(persisted!.persona).not.toHaveProperty('mood')
  return result.stdout
}
function assertSuccessfulTurn(stdout: string): void {
  const rows = stdout.split(/\r?\n/u).filter(line => line.startsWith('{')).map(line =>
    JSON.parse(line) as FixtureTurnResult | { type: 'session_event'; sessionId: string; event: SessionEvent })
  const result = rows.findLast(row => row.type === 'result')
  expect(result?.output, 'Loader must commit the final assistant output').toBe('AVENLO_VITALS_LOADER_OK')
  const events = rows.flatMap(row => row.type === 'session_event' && row.sessionId === result?.sessionId ? [row.event] : [])
  const end = events.findLast(event => event.type === 'turn/end')
  expect(end?.data.reason.kind, 'Loader turn must finish successfully').toBe('completed')
  const tools = events.filter(event => event.type === 'tool/result')
  expect(tools).toHaveLength(3)
  for (const tool of tools) expect(tool.data.message.isError).toBe(false)
}

it('loads explicit physiology through the shipped profile and real Loader while preserving mood and persona', async () => {
  assertSuccessfulTurn(await runVitals())
}, 75000)

it('rejects a failed Loader turn even when its attempt emitted the success marker and all three writes committed', async () => {
  const stdout = await runVitals(true)
  expect(stdout).toContain('AVENLO_VITALS_LOADER_OK')
  expect(() =>{  assertSuccessfulTurn(stdout) }).toThrow()
}, 75000)
