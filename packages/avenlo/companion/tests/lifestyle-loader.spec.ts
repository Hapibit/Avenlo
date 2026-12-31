import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'
import { runLoaderSmoke } from '@deepseek-ai/dsh-loader-smoke'
import { closeAllCompanionCoreDbs, openCompanionCoreDb } from '../src/core-db-client.ts'

const repository = fileURLToPath(new URL('../../../../', import.meta.url))
const llmModule = new URL('../../../llm/llm/src/index.ts', import.meta.url).href
const pluginStateModule = new URL('../../plugin-state/src/index.ts', import.meta.url).href
const companionModule = new URL('../src/index.ts', import.meta.url).href
const profileModule = new URL('../../../test-support/loader-smoke/tests/fixtures/production-profile.ts', import.meta.url).href

// Fixture files live in an isolated temporary directory, and the Loader still mounts
// the real profile and product entries. The only replacement is the model adapter.
const adapterSource = String.raw`
import assert from 'node:assert/strict'
import { LlmAdapter, ToolCallId } from __LLM_MODULE__
export const name = 'avenlo-lifestyle-fake'
export const inject = ['llm']
class Adapter extends LlmAdapter {
  counts = new Map()
  resolveModel(provider, model) { return Promise.resolve({ provider, id: model, name: model, context: { contextWindow: 128000 } }) }
  async *stream(request) {
    if (request.sessionId === undefined) {
      assert.equal(request.tools, undefined)
      const prompt = request.messages.at(-1)?.content.map(part => part.type === 'text' ? part.text : '').join('') ?? ''
      assert(prompt.includes('已保存的人设'))
      assert(prompt.includes('大肥鱼'))
      assert(!prompt.includes('Loader 身体说明'))
      yield { type: 'text-delta', index: 0, text: '合成试说' }
      yield { type: 'finish', reason: { kind: 'stop' } }
      return
    }
    assert.equal(request.sessionId, process.env.AVENLO_LIFESTYLE_SESSION)
    const input = request.messages.findLast(message => message.role === 'user' && (message.source?.kind === 'user' || message.source?.kind === 'avenlo-companion-generation'))
    const text = input?.content.map(part => part.type === 'text' ? part.text : '').join('') ?? ''
    const runtime = request.messages.findLast(message => message.role === 'user' && message.source?.kind === 'runtime-context')
    const context = runtime?.content.map(part => part.type === 'text' ? part.text : '').join('') ?? ''
    if (input?.source?.kind === 'avenlo-companion-generation' && input.source.purpose === 'growth-evolution') {
      const requestId = input.source.requestId
      assert(!context.includes('Loader 身体说明'), 'growth must not attach a lifestyle task context')
      assert(request.tools?.some(tool => tool.name === 'avenlo_companion_growth'))
      if (!this.counts.has(requestId)) {
        this.counts.set(requestId, 1)
        yield { type: 'block-start', index: 0, blockType: 'tool-call' }
        yield { type: 'block-end', index: 0, block: { type: 'tool-call', id: ToolCallId('growth-' + requestId), name: 'avenlo_companion_growth',
          arguments: JSON.stringify({ action: 'add', text: '先用短句交代结论再展开' }),
        } }
        yield { type: 'finish', reason: { kind: 'tool-calls' } }
        return
      }
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: '成长已保存' } }
      yield { type: 'finish', reason: { kind: 'stop' } }
      return
    }
    assert(context.includes('Loader 身体说明'), 'actual request must contain current body data')
    assert(!text.includes('Loader 身体说明'), 'body data must not become a user-authored message')
    const requestId = /request_id 为 ([0-9a-f-]+)/u.exec(context)?.[1]
    const date = /目标日期是 (\d{4}-\d{2}-\d{2})/u.exec(text)?.[1]
    assert(requestId && date, 'fake must extract the real request token and target date')
    assert(request.tools?.some(tool => tool.name === 'avenlo_companion_life'))
    const step = this.counts.get(requestId) ?? 0
    this.counts.set(requestId, step + 1)
    assert(context.includes(requestId), 'actual request must contain its claimed task')
    if (date === '2026-11-13') {
      assert(context.includes('Loader 目标日程'), 'actual request must contain the target day plan')
      assert(!text.includes('Loader 目标日程'))
      if (step > 0) assert(context.includes('合成角色日记'), 'context must outlive consumed write authorization')
    }
    if (step === 0 && date !== '2026-11-14') {
      const token = date === '2026-11-15' ? requestId + '-forged' : requestId
      yield { type: 'block-start', index: 0, blockType: 'tool-call' }
      yield { type: 'block-end', index: 0, block: { type: 'tool-call', id: ToolCallId('life-' + date), name: 'avenlo_companion_life', arguments: JSON.stringify({
        action: 'write', request_id: token, command: { kind: 'diary', date, text: '合成角色日记' },
      }) } }
      yield { type: 'finish', reason: { kind: 'tool-calls' } }
      return
    }
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: '合成回复' } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}
export function apply(ctx) { ctx.llm.registerAdapter(['avenlo-lifestyle-fake'], new Adapter()) }
`.replace('__LLM_MODULE__', JSON.stringify(llmModule))

const driverSource = String.raw`
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
import { bootProductionProfile } from __PROFILE_MODULE__

const ctx = await bootProductionProfile({ binName: 'avenlo-lifestyle-loader', profile: 'headless', overlayPaths: [process.argv[2]] })
const controller = new AbortController()
function readDiarySnapshot() {
  const db = new DatabaseSync(join(process.env.DSH_HOME, 'avenlo', 'avenlo-core.sqlite'), { readOnly: true })
  try {
    return JSON.stringify(db.prepare('SELECT payload_json FROM companion_diary ORDER BY created_at ASC, rowid ASC').all().map(row => JSON.parse(row.payload_json)))
  } finally {
    db.close()
  }
}
try {
  const rootHandle = await ctx.agents.create({
    sessionId: 'main',
    agentOptions: { provider: 'avenlo-lifestyle-fake', model: 'avenlo-lifestyle-fake' },
    meta: { agentPreset: 'chat', cwd: process.cwd() },
  })
  const roots = ctx.agents.list().filter(candidate => candidate.session.header.origin !== 'subagent')
  assert.equal(roots.length, 1)
  const agent = rootHandle.agent
  await agent.whenIdle()
  process.env.AVENLO_LIFESTYLE_SESSION = agent.session.id
  assert.equal(ctx.agents.list().length, 1)
  assert.equal([...ctx.loader.entries()].filter(entry => entry.options.id === 'agent-loop').length, 1)
  const signal = controller.signal
  const invocation = principal => ({
    request: { namespace: 'avenloCompanion', method: 'enqueueGeneration', args: {} }, service: 'avenloCompanionUi',
    peer: { id: 'synthetic-peer', ctx, principal, interactions: 'none', signal, dispose: async () => {} },
    signal, uplink: () => ({ [Symbol.asyncIterator]: () => ({ next: async () => ({ done: true, value: undefined }) }) }),
  })
  const owner = ctx.extend({ invocation: invocation({ kind: 'owner' }) }).avenloCompanionUi
  const guest = ctx.extend({ invocation: invocation({ kind: 'synthetic-guest' }) }).avenloCompanionUi
  const global = owner.globalCurrent(signal)
  assert.equal(global.persona.name, '大肥鱼')
  assert(global.persona.description.includes('虚拟小屋'))
  assert(global.persona.style.custom.length > 0)
  assert.equal(global.persona.growth.length, 0)
  assert.equal(global.current.persona.name, global.persona.name)
  const stream = owner.watchLifestyle('2026-11-13', '2026-11', signal)
  assert.equal((await stream.next()).value.life.diary.length, 0)
  await owner.applyLife({ kind: 'dayplan', date: '2026-11-13', title: 'Loader 目标日程', mood: '', items: [{ start: '00:00', end: '24:00', activity: '读书', location: '家', detail: '', with: '' }] }, signal)
  await owner.updateBody({ note: 'Loader 身体说明' }, signal)
  await assert.rejects(guest.enqueueGeneration(agent, 'diary', '2026-11-13', signal), /拥有者/)
  await assert.rejects(guest.enqueueStyleTrial(agent, signal), /拥有者/)
  await assert.rejects(guest.requestGrowthEvolution(agent, 'current', signal), /拥有者/)
  const growthBefore = owner.persona(signal).growth.length
  const eventsBefore = agent.session.snapshotEvents().length
  const evolved = await owner.requestGrowthEvolution(agent, 'current', signal).catch(error => {
    const reason = agent.session.snapshotEvents().slice(eventsBefore).findLast(event => event.type === 'turn/end')?.data.reason
    throw new Error('Growth fixture turn failed: ' + JSON.stringify(reason), { cause: error })
  })
  assert.equal(evolved.added, 1)
  assert.equal(owner.persona(signal).growth.length, growthBefore + 1)
  const growthEvents = agent.session.snapshotEvents().slice(eventsBefore)
  const growthInput = growthEvents.find(event => event.type === 'user/message' && event.data.source.kind === 'avenlo-companion-generation')
  assert.equal(evolved.receipt.requestId, growthInput?.data.source.requestId)
  assert.equal(evolved.receipt.entries[0].sourceSeq, growthInput?.seq)
  const persistedTrait = owner.persona(signal).growth.find(row => row.id === evolved.receipt.entries[0].id)
  assert.equal(evolved.receipt.entries[0].revision, persistedTrait.updatedAt)
  assert(growthEvents.some(event => event.type === 'tool/result' && event.data.message.isError === false))
  const child = await ctx.agents.create({ sessionId: 'lifestyle-loader-child', agentOptions: { provider: 'avenlo-lifestyle-fake', model: 'avenlo-lifestyle-fake' }, meta: { origin: 'subagent', parentSession: agent.session.id } })
  try {
    await assert.rejects(owner.enqueueStyleTrial(child.agent, signal), /主会话/)
    await assert.rejects(owner.requestGrowthEvolution(child.agent, 'current', signal), /主会话/)
  } finally { await child.dispose() }
  const before = agent.session.snapshotEvents().length
  const receipt = await owner.enqueueGeneration(agent, 'diary', '2026-11-13', signal)
  assert.equal(receipt.queued, true)
  await agent.whenIdle()
  const events = agent.session.snapshotEvents().slice(before)
  assert(events.some(event => event.type === 'user/message' && event.data.source.kind === 'avenlo-companion-generation' && event.data.source.requestId === receipt.requestId))
  assert(events.some(event => event.type === 'tool/call' && event.data.name === 'avenlo_companion_life'))
  assert(events.some(event => event.type === 'tool/result' && event.data.message.isError === false))
  assert.equal(events.findLast(event => event.type === 'turn/end')?.data.reason.kind, 'completed')
  const frame = (await stream.next()).value
  assert(frame.life.diary.some(entry => entry.date === '2026-11-13' && entry.text === '合成角色日记'))
  const written = readDiarySnapshot()
  assert(JSON.parse(written).some(entry => entry.date === '2026-11-13' && entry.text === '合成角色日记'))
  for (const date of ['2026-11-14', '2026-11-15']) {
    const count = agent.session.snapshotEvents().length
    await owner.enqueueGeneration(agent, 'diary', date, signal)
    await agent.whenIdle()
    const turn = agent.session.snapshotEvents().slice(count)
    const results = turn.filter(event => event.type === 'tool/result')
    if (date === '2026-11-14') assert.equal(results.length, 0)
    else assert(results.some(event => event.data.message.isError === true))
    assert.equal(readDiarySnapshot(), written)
    assert(!owner.lifeOverview(date, signal).diary.some(entry => entry.date === date))
  }
  const beforeTrial = agent.session.snapshotEvents().length
  const trial = await owner.enqueueStyleTrial(agent, signal)
  assert.equal(trial.text, '合成试说')
  assert.equal(agent.session.snapshotEvents().length, beforeTrial)
  assert.equal(readDiarySnapshot(), written)
  assert.equal(ctx.agents.list().filter(candidate => candidate.session.header.origin !== 'subagent').length, 1)
  assert.equal(ctx.agents.list().length, 1)
  assert.equal(ctx.agents.list()[0], agent)
  assert.equal(agent.session.id, roots[0].session.id)
  await stream.return()
  const companion = [...ctx.loader.entries()].find(entry => entry.options.id === 'avenlo-companion')
  assert(companion?.fiber)
  assert(agent.ctx.tools.get('avenlo_companion_life', agent))
  assert(agent.ctx.tools.get('avenlo_companion_body', agent))
  await companion.fiber.dispose()
  assert.equal(agent.ctx.tools.get('avenlo_companion_life', agent), undefined)
  assert.equal(agent.ctx.tools.get('avenlo_companion_body', agent), undefined)
  await assert.rejects(owner.enqueueGeneration(agent, 'diary', '2026-11-16', signal), /disposed/)
  await assert.rejects(owner.enqueueStyleTrial(agent, signal), /disposed/)
  await assert.rejects(owner.requestGrowthEvolution(agent, 'current', signal), /disposed/)
  const unregister = ctx.systemPrompt.context({ name: 'avenlo-companion:task', order: 240, text: 'fixture' })
  unregister()
  await rootHandle.dispose()
  process.stdout.write('AVENLO_LIFESTYLE_LOADER_OK\n')
} finally {
  controller.abort()
  await ctx.fiber.dispose()
}
`.replace('__PROFILE_MODULE__', JSON.stringify(profileModule))

const overlay = String.raw`
- id: headless-startup
  disabled: true
- id: headless-runner
  disabled: true
- id: llm-deepseek
  disabled: true
- id: session-title-llm
  disabled: true
- id: auxiliary-model
  config:
    sameProviderSiblings:
      avenlo-lifestyle-fake:
        - '*'
- id: agent-loop
  config:
    agents:
      - id: main
        provider: avenlo-lifestyle-fake
        model: avenlo-lifestyle-fake
        cwd: !!js process.cwd()
- id: shell-env
  config:
    dshHome: './.dsh-home'
- id: agent-instructions
  disabled: true
- id: skill-filesystem
  config:
    dshHome: './.dsh-home'
    agentsHome: './.agents-home'
- id: session-persistence-jsonl
  config:
    root: './.sessions'
- insert:
    - id: plugin-state
      name: __PLUGIN_STATE_MODULE__
    - id: avenlo-companion
      name: __COMPANION_MODULE__
    - id: avenlo-lifestyle-fake
      name: './adapter.ts'
`.replace('__PLUGIN_STATE_MODULE__', JSON.stringify(pluginStateModule)).replace('__COMPANION_MODULE__', JSON.stringify(companionModule))

it('runs owner generation through the real profile, root loop, tool, disk and UI stream', async () => {
  const fixture = await mkdtemp(join(tmpdir(), 'avenlo-lifestyle-fixture-'))
  try {
    const configPath = join(fixture, 'lifestyle.patch.yml'), driver = join(fixture, 'driver.ts')
    await Promise.all([writeFile(configPath, overlay), writeFile(driver, driverSource), writeFile(join(fixture, 'adapter.ts'), adapterSource), writeFile(join(fixture, 'package.json'), '{"type":"module"}')])
    let persisted: { entries: { date: string; text: string }[] } | undefined
    const result = await runLoaderSmoke({
      label: 'avenlo-lifestyle', tempDirPrefix: 'avenlo-lifestyle-loader-', binScript: driver, libBinScript: driver, configPath,
      tsconfigPath: join(repository, 'tsconfig.json'), mode: 'src', sourceImport: 'tsx/esm', processTimeoutMs: 60_000,
      env: { DSH_TELEMETRY_DISABLED: '1' },
      inspect: (cwd) => {
        const db = openCompanionCoreDb(join(cwd, '.dsh', 'avenlo', 'avenlo-core.sqlite'))
        try {
          const rows = db.withRead((_db, prepare) => (
            prepare('SELECT payload_json FROM companion_diary ORDER BY created_at ASC, rowid ASC').all() as { payload_json: string }[]
          ), [])
          persisted = { entries: rows.map(row => JSON.parse(row.payload_json) as { date: string; text: string }) }
        } finally {
          db.close()
          closeAllCompanionCoreDbs()
        }
        return Promise.resolve()
      },
    })
    expect(result.stdout).toContain('AVENLO_LIFESTYLE_LOADER_OK')
    expect(persisted).toEqual(expect.objectContaining({ entries: [expect.objectContaining({ date: '2026-11-13', text: '合成角色日记' })] }))
  } finally {
    if (!resolve(fixture).startsWith(resolve(tmpdir()) + sep + 'avenlo-lifestyle-fixture-')) throw new Error('unexpected cleanup path')
    await rm(fixture, { recursive: true, force: true })
  }
}, 75_000)
