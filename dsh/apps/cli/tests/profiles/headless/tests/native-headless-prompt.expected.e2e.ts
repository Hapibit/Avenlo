/** Verify the Headless Session's prompt without the snapshot suite's custom persona override. */
import { mkdir, readFile, readdir } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { expect, it } from 'vitest'
import { applyEntryPatches } from '@deepseek-ai/cordis-plugin-include'
import { loadOverlayPatches } from '@deepseek-ai/dsh-app-boot'
import { runLoaderSmoke, LOADER_SMOKE_TEST_TIMEOUT_MS } from '@deepseek-ai/dsh-loader-smoke'
import { parseSessionLog } from '@deepseek-ai/dsh-llm-replay'
import { materializeProfilePatch } from '@deepseek-ai/dsh-session-snapshot'
import { TEACHING_POLICY_TEXT } from '@deepseek-ai/dsh-system-prompt/teaching-policy'

const root = fileURLToPath(new URL('../../../../../../', import.meta.url))
const scenario = join(root, 'snapshots/session/teaching-task-policy')
const replayProvider = 'deepseek-official'
const replayModel = 'deepseek-v4-flash'

function flattenEntries(entries: ReturnType<typeof applyEntryPatches>): ReturnType<typeof applyEntryPatches> {
  return entries.flatMap((entry) => {
    const config: unknown = entry.config
    if (!entry.group || !Array.isArray(config)) return [entry]
    const children: unknown[] = config
    const groupEntries = children.map((child) => {
      if (typeof child !== 'object' || child === null || !('id' in child) || typeof child.id !== 'string'
        || !('name' in child) || typeof child.name !== 'string') {
        throw new Error('Headless profile contains an invalid group entry')
      }
      return { ...child, id: child.id, name: child.name }
    })
    return [entry, ...flattenEntries(groupEntries)]
  })
}

it('records the shipped headless prefix and teaching policy in a CLI Session', async () => {
  let prefix: string | undefined
  const sources = [
    join(scenario, 'cordis.snapshot.yml'),
    join(root, 'snapshots/session/text-turn/model.cordis.yml'),
    join(scenario, 'runtime.cordis.yml'),
  ]
  const patches = sources.map((source, index) => join('.snapshot-patches', `${index}-${basename(source)}`))

  const result = await runLoaderSmoke({
    label: 'original Headless prompt',
    tempDirPrefix: 'dsh-native-prompt-',
    mode: 'lib',
    tsconfigPath: join(root, 'tsconfig.json'),
    binScript: join(root, 'apps/cli/src/bin.ts'),
    configPath: join(scenario, 'cordis.snapshot.yml'),
    binArgs: [
      '--profile', 'headless',
      ...patches.flatMap(path => ['--patch', path]),
      '请只解释：为什么请求示范不等于独立掌握？',
    ],
    env: {
      DSH_SNAPSHOT: 'replay',
      DSH_SNAPSHOT_FILE: join(scenario, 'session.v4.jsonl'),
      DSH_SNAPSHOT_PROVIDER: replayProvider,
      DSH_SNAPSHOT_MODEL: replayModel,
      DSH_TELEMETRY_DISABLED: '1',
    },
    prepare: async (cwd) => {
      const directory = join(cwd, '.snapshot-patches')
      await mkdir(directory, { recursive: true })
      sources.forEach((source, index) => materializeProfilePatch(source, cwd, 'headless', directory, index))

      const overlays = patches.flatMap(path => loadOverlayPatches('native-headless-prompt', join(cwd, path)))
      const headlessPatches = loadOverlayPatches('native-headless-prompt', join(root, 'packages/bundle/headless/cordis.patch.yml'))
      const native = headlessPatches.find(row => row.id === 'system-prompt')
      const config = native?.config as { personaPrefix?: unknown } | undefined
      if (typeof config?.personaPrefix !== 'string') throw new Error('native Headless prefix must be literal text')
      prefix = config.personaPrefix

      // These checks constrain known routes and overlays; they are not a network sandbox.
      const protectedIds = new Set(['llm-deepseek-account', 'llm-pi-ai', 'deepseek-account', 'credentials', 'authorization'])
      const allowedInserts = new Map([
        ['llm-replay', '@deepseek-ai/dsh-llm-replay'],
        ['teaching-task-policy-fixture', pathToFileURL(join(scenario, 'fixture.mjs')).href],
      ])
      for (const patch of overlays) {
        expect(protectedIds.has(patch.id ?? '')).toBe(false)
        expect(patch.group ?? false).toBe(false)
        expect(Array.isArray(patch.config)).toBe(false)
        for (const entry of patch.insert ?? []) {
          expect(allowedInserts.has(entry.id)).toBe(true)
          expect(allowedInserts.get(entry.id)).toBe(entry.name)
          expect(entry.group ?? false).toBe(false)
        }
      }

      const entries = flattenEntries(applyEntryPatches([], [
        ...loadOverlayPatches('native-headless-prompt', join(root, 'packages/bundle/base/cordis.patch.yml')),
        ...headlessPatches,
        ...overlays,
      ], () => {}))
      const realProvider = '@deepseek-ai/dsh-llm-deepseek-api-key'
      expect(entries.filter(entry => entry.id === 'llm-deepseek' || entry.name === realProvider)).toEqual([
        expect.objectContaining({ id: 'llm-deepseek', name: realProvider, disabled: true }),
      ])
      const replayEntries = entries.filter(entry => entry.id === 'llm-replay' || entry.name === '@deepseek-ai/dsh-llm-replay')
      expect(replayEntries).toHaveLength(1)
      const replay = replayEntries[0]
      expect(replay).toMatchObject({ id: 'llm-replay', name: '@deepseek-ai/dsh-llm-replay' })
      expect(replay?.disabled ?? false).toBe(false)
      expect(replay?.group ?? false).toBe(false)
      const replayConfig: unknown = replay?.config
      if (typeof replayConfig !== 'object' || replayConfig === null || !('providers' in replayConfig)
        || !Array.isArray(replayConfig.providers)) throw new Error('replay provider configuration is missing')
      const providers: unknown[] = replayConfig.providers
      const routes = providers.filter(provider => typeof provider === 'object' && provider !== null
        && 'id' in provider && provider.id === replayProvider)
      expect(routes).toHaveLength(1)
      const route: unknown = routes[0]
      if (typeof route !== 'object' || route === null || !('models' in route)
        || !Array.isArray(route.models)) throw new Error('replay model configuration is missing')
      const models: unknown[] = route.models
      expect(models.some(model => typeof model === 'object' && model !== null
        && 'id' in model && model.id === replayModel)).toBe(true)
      const defaults = entries.filter(entry => entry.id === 'agent-default-model')
      expect(defaults).toHaveLength(1)
      expect(defaults[0]?.name).toBe('@deepseek-ai/dsh-agent-default-model')
      const defaultConfig: unknown = defaults[0]?.config
      expect(defaultConfig).toMatchObject({
        provider: { __jsExpr: 'process.env.DSH_SNAPSHOT_PROVIDER' },
        model: { __jsExpr: 'process.env.DSH_SNAPSHOT_MODEL' },
      })
      expect(entries.filter(entry => entry.id === 'session-title-llm')).toEqual([
        expect.objectContaining({ disabled: true }),
      ])
    },
    inspect: async (cwd) => {
      const sessions = join(cwd, '.dsh/sessions')
      const files = (await readdir(sessions, { recursive: true })).filter(name => name.endsWith('.jsonl'))
      expect(files).toHaveLength(1)
      const events = parseSessionLog(await readFile(join(sessions, files[0]!), 'utf8'))
      const system = events.find(event => event.type === 'system/message')
      if (system?.type !== 'system/message') throw new Error('Session has no system message')
      const block = system.data.message.content[0]
      if (block?.type !== 'text') throw new Error('system message must contain text')
      if (prefix === undefined) throw new Error('Headless prefix was not checked')
      expect(block.text).toContain(prefix.replaceAll('{{model}}', replayModel))
      expect(block.text).toContain(TEACHING_POLICY_TEXT)
      expect(block.text).not.toContain('任务理解与执行规则：')
      expect(events.some(event => event.type === 'request/header')).toBe(true)
    },
  })
  expect(result.stdout).toBe('POLICY_FRAME_VERIFIED\n')
}, LOADER_SMOKE_TEST_TIMEOUT_MS)
