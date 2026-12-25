import * as fs from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { brandString } from '@deepseek-ai/dsh-brand'
import { createUserMessage, LlmAdapter, type GenerateOptions, type StreamChunk } from '@deepseek-ai/dsh-llm'
import PluginState from '@deepseek-ai/dsh-plugin-state'
import { SessionId } from '@deepseek-ai/dsh-session/types'
import type { PeerId, Principal, RemoteInvocation } from '@deepseek-ai/dsh-typert-protocol'
import * as petPlugin from '../src/index.ts'
import { PetStore } from '../src/store.ts'
import type { PetId } from '../src/types.ts'

vi.mock('node:fs', async (importOriginal) => {
  const original = await importOriginal<typeof fs>()
  return { ...original, readFileSync: vi.fn(original.readFileSync) }
})

let homeDir = ''
let previousHome: string | undefined
const cleanups: (() => Promise<void>)[] = []

beforeEach(async () => {
  homeDir = await mkdtemp(join(tmpdir(), 'avenlo-pet-cached-publish-'))
  previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = homeDir
})

afterEach(async () => {
  vi.restoreAllMocks()
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup()
  }
  if (previousHome === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = previousHome
  if (!resolve(homeDir).startsWith(resolve(tmpdir()) + sep + 'avenlo-pet-cached-publish-')) {
    throw new Error('unexpected temp directory')
  }
  await rm(homeDir, { recursive: true, force: true })
})

class IdleAdapter extends LlmAdapter {
  override async *stream(_request: GenerateOptions): AsyncIterable<StreamChunk> {
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: 'ok' } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

it('builds cachedCollectionView identically to collectionView without readFileSync and skips redundant domain writes on setWork', async () => {
  const storePath = join(homeDir, 'standalone-pet.json')
  const standalone = await PetStore.open(storePath)
  cleanups.push(() => standalone.close())

  const expected = standalone.collectionView()
  vi.mocked(fs.readFileSync).mockClear()
  expect(standalone.cachedCollectionView()).toEqual(expected)
  standalone.setWork('s-work', 'working', '整理索引')
  expect(standalone.cachedCollectionView()).toEqual(expected)
  expect(fs.readFileSync).not.toHaveBeenCalled()

  // Mount full avenlo-pet plugin and verify session/event -> store.setWork -> publish() never invokes readFileSync
  // and skips domain.write when serialized collection summary has not changed.
  const ctx = new Context()
  cleanups.push(() => ctx.fiber.dispose())
  await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
  await ctx.plugin(PluginState)
  ctx.llm.registerAdapter(['mock'], new IdleAdapter())
  const loop = await mountAgentLoopTestHarness(ctx)
  const sid = SessionId('pet-publish-session')
  const agent = await loop.create(sid, { provider: 'mock', model: 'mock' })

  const originalRegister = ctx.pluginState.register.bind(ctx.pluginState)
  let domainWrites = 0
  let lastDomainValue: unknown
  vi.spyOn(ctx.pluginState, 'register').mockImplementation((domain, options) => {
    const handle = originalRegister(domain, options)
    if (domain !== 'avenlo-pet') return handle
    const rawWrite = handle.write.bind(handle)
    return {
      ...handle,
      write(value) {
        domainWrites += 1
        lastDomainValue = value
        rawWrite(value)
      },
    }
  })

  await ctx.plugin(petPlugin)
  expect(domainWrites).toBe(1)
  // LLM-facing pluginState strips volatile placement coordinates and monotonic revision counters.
  expect(lastDomainValue).not.toHaveProperty('revision')
  const publishedPets = (lastDomainValue as { pets: Array<Record<string, unknown>> }).pets
  expect(publishedPets).toHaveLength(1)
  expect(publishedPets[0]).not.toHaveProperty('placement')
  expect(publishedPets[0]).not.toHaveProperty('revision')

  vi.mocked(fs.readFileSync).mockClear()
  agent.followup(createUserMessage({ source: { kind: 'user', rpcId: 'u-work' }, content: [{ type: 'text', text: 'trigger turn work transitions' }] }))
  await agent.whenIdle()

  expect(fs.readFileSync).not.toHaveBeenCalled()
  expect(domainWrites).toBe(1)

  // Dragging pet placement updates UI Remote/IPC views (with new placement & revision) without mutating LLM pluginState!
  const sig = new AbortController().signal
  const principal: Principal = { kind: 'owner' }
  const invocation: RemoteInvocation = {
    request: { namespace: 'avenloPet', method: 'addPet', args: {} },
    service: 'avenloPetUi',
    peer: { id: brandString<PeerId>('pet-pub-peer'), ctx, principal, interactions: 'none', signal: sig, dispose: async () => {} },
    signal: sig,
    uplink: <In>(): AsyncIterable<In> => ({ [Symbol.asyncIterator]: () => ({ next: async () => ({ done: true, value: undefined }) }) }),
  }
  const owner = ctx.extend({ invocation }).avenloPetUi
  const dragged1 = await owner.configure({ placement: { x: 420, y: 310, width: 200, height: 200 } }, 0, sig)
  expect(dragged1.placement).toEqual({ x: 420, y: 310, width: 200, height: 200 })
  expect(dragged1.revision).toBe(1)
  const dragged2 = await owner.configure({ placement: { x: 640, y: 180, width: 220, height: 220 } }, dragged1.revision, sig)
  expect(dragged2.placement).toEqual({ x: 640, y: 180, width: 220, height: 220 })
  expect(dragged2.revision).toBe(2)
  expect(domainWrites).toBe(1)

  // Verify actual collection mutations still publish the updated summary without readFileSync.
  vi.mocked(fs.readFileSync).mockClear()
  await owner.addPet(brandString<PetId>('avenlo-pet'), '新伙伴', 0, sig)
  expect(fs.readFileSync).not.toHaveBeenCalled()
  expect(domainWrites).toBe(2)
})
