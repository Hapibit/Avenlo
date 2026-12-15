/** The normal voice routes, Session Agent and RAGLite with local protocol doubles only. */
import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium } from 'playwright'
import { expect, it, onTestFinished, vi } from 'vitest'
import type {} from '@deepseek-ai/dsh-agent-default-model'
import type { KnowledgeReadResult, KnowledgeSearchResponse } from '@deepseek-ai/dsh-avenlo-knowledge/types'
import { LlmAdapter, ToolCallId, type GenerateOptions, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { buildTestPdf } from '../../../packages/avenlo/knowledge/tests/fixtures.ts'
import { createAliyunAsr } from '../../../packages/avenlo/voice/src/aliyun/asr.ts'
import { createAliyunTts } from '../../../packages/avenlo/voice/src/aliyun/tts.ts'
import { LiveCallRegistry } from '../../../packages/avenlo/voice/src/controller.ts'
import { LIVE_CALLS_PATH, LIVE_STOP_PATH } from '../../../packages/avenlo/voice/src/ids.ts'
import { AliyunSessionVoiceProvider } from '../../../packages/avenlo/voice/src/provider/aliyun-asr-tts.ts'
import { registerLiveVoiceRoutes } from '../../../packages/avenlo/voice/src/routes.ts'
import { launchWebScaffold, webSnapshotMode } from './scaffold.ts'
import { newEnglishPage } from './support.ts'

const FILE = 'offline-lodging-manual.pdf'
const PATH = `.avenlo/knowledge/${FILE}`
const QUESTION = '查一下合成手册，每晚住宿报销上限是多少？'
const QUERY = 'lodging allowance'
const PROVIDER = 'offline-raglite-voice'
const MODEL = 'synthetic-logic'
const SEARCH = ToolCallId('voice-offline-search')
const READ = ToolCallId('voice-offline-read')
const IN_PCM = [16, 0, 32, 0]
const OUT_PCM = [48, 0, 64, 0]

interface TaskCommand {
  readonly header: { readonly action: string; readonly task_id: string }
  readonly payload: { readonly task?: string; readonly input?: { readonly text?: string } }
}

const sockets = vi.hoisted(() => ({ asr: undefined as FixtureSocket | undefined, tts: [] as FixtureSocket[] }))

class FixtureSocket extends EventEmitter {
  readonly commands: TaskCommand[] = []
  readonly frames: Buffer[] = []
  constructor(private readonly kind: 'asr' | 'tts') {
    super()
    queueMicrotask(() => { this.emit('open') })
  }

  send(data: string | Buffer): void {
    if (Buffer.isBuffer(data)) {
      this.frames.push(data)
      return
    }
    const command = JSON.parse(data) as TaskCommand
    this.commands.push(command)
    if (command.header.action === 'run-task') {
      if (command.payload.task !== this.kind) throw new Error('Unexpected fixture voice task')
      queueMicrotask(() => { this.reply('task-started') })
    }
    if (command.header.action === 'finish-task') {
      queueMicrotask(() => {
        if (this.kind === 'tts') this.emit('message', Buffer.from(OUT_PCM), true)
        this.reply('task-finished')
      })
    }
  }

  close(): void { this.emit('close') }

  reply(event: string, payload: object = {}): void {
    const id = this.commands[0]?.header.task_id
    if (id === undefined) throw new Error('Missing synthetic task identity')
    this.emit('message', Buffer.from(JSON.stringify({ header: { task_id: id, event }, payload })), false)
  }
}

vi.mock(import('../../../packages/avenlo/voice/src/aliyun/asr.ts'), async (original) => {
  const module = await original()
  return {
    ...module,
    createAliyunAsr: vi.fn<typeof createAliyunAsr>(options => module.createAliyunAsr({ ...options, socketFactory: () => {
      const socket = new FixtureSocket('asr')
      sockets.asr = socket
      return socket
    } })),
  }
})

vi.mock(import('../../../packages/avenlo/voice/src/aliyun/tts.ts'), async (original) => {
  const module = await original()
  return {
    ...module,
    createAliyunTts: vi.fn<typeof createAliyunTts>(options => module.createAliyunTts({ ...options, socketFactory: () => {
      const socket = new FixtureSocket('tts')
      sockets.tts.push(socket)
      return socket
    } })),
  }
})

function* call(id: ToolCallId, name: string, arguments_: object): Iterable<StreamChunk> {
  const args = JSON.stringify(arguments_)
  yield { type: 'block-start', index: 0, blockType: 'tool-call' }
  yield { type: 'tool-call-delta', index: 0, id, name, argumentsDelta: args }
  yield { type: 'block-end', index: 0, block: { type: 'tool-call', id, name, arguments: args } }
  yield { type: 'finish', reason: { kind: 'tool-calls' } }
}

function toolPayload(messages: GenerateOptions['messages'], callId: ToolCallId): string | undefined {
  const reply = messages.findLast(message => message.role === 'tool' && message.toolCallId === callId)
  if (reply === undefined) return undefined
  if (reply.role !== 'tool' || reply.isError === true || reply.content[0]?.type !== 'text') throw new Error('Knowledge tool failed')
  return reply.content[0].text
}

class OfflineVoiceModel extends LlmAdapter {
  readonly reads: KnowledgeReadResult[] = []
  override async listModels(provider: string) { return [{ provider, id: MODEL, name: MODEL }] }

  override async *stream({ messages, tools }: GenerateOptions): AsyncIterable<StreamChunk> {
    const read = toolPayload(messages, READ)
    if (read !== undefined) {
      const original = JSON.parse(read) as KnowledgeReadResult
      this.reads.push(original)
      const amount = /Lodging allowance (\d+)/iu.exec(original.content)?.[1]
      if (original.stale || amount === undefined || original.page === undefined) throw new Error('No verified original for spoken answer')
      const text = `**口述答案：** 每晚住宿报销上限是 ${amount} 元。\n\n出处：${FILE}，第 ${original.page} 页。`
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text }
      yield { type: 'block-end', index: 0, block: { type: 'text', text } }
      yield { type: 'finish', reason: { kind: 'stop' } }
      return
    }
    const search = toolPayload(messages, SEARCH)
    if (search === undefined) {
      const user = messages.findLast(message => message.role === 'user' && message.source?.kind === 'user')
      if (user?.content[0]?.type !== 'text' || user.content[0].text !== QUESTION) throw new Error('Voice input did not reach this Session')
      if (tools !== undefined && (!tools.some(tool => tool.name === 'avenlo_kb_search') || !tools.some(tool => tool.name === 'avenlo_kb_read'))) {
        throw new Error(`Expected prewarmed KB tools for voice question, got: ${tools.map(tool => tool.name).join(', ')}`)
      }
      yield* call(SEARCH, 'avenlo_kb_search', { query: QUERY })
      return
    }
    const response = JSON.parse(search) as KnowledgeSearchResponse
    const hit = response.hits.find(item => item.path === PATH && item.page === 2)
    if (hit?.sha256 === undefined || hit.revisionId === undefined) throw new Error('No indexed PDF page')
    yield* call(READ, 'avenlo_kb_read', { path: hit.path, page: hit.page, expected_sha256: hit.sha256, expected_revision_id: hit.revisionId })
  }
}

declare global {
  interface Window { offlineVoiceFixture?: { socket: WebSocket; pcm: number[] } }
}

interface Receipt { readonly ok: boolean; readonly value?: { readonly file: { readonly sha256: string; readonly revisionId: string } } }

const SKIP = webSnapshotMode() === 'record'

it.skipIf(SKIP)('routes synthetic speech through the original Session and speaks one verified RAGLite answer', async () => {
  expect(vi.isMockFunction(createAliyunAsr)).toBe(true)
  expect(vi.isMockFunction(createAliyunTts)).toBe(true)
  const temporary = await mkdtemp(join(tmpdir(), 'avenlo-voice-offline-'))
  onTestFinished(() => rm(temporary, { recursive: true, force: true }))
  const overlay = join(temporary, 'offline-voice.patch.yml')
  await writeFile(overlay, '- id: avenlo-voice\n  disabled: true\n')
  const nativeFetch = globalThis.fetch
  vi.stubGlobal('fetch', async (input: Request | string | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input)
    if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1') throw new Error('Offline voice fixture forbids external HTTP')
    return nativeFetch(input, { ...init, redirect: 'manual' })
  })
  onTestFinished(() => { vi.unstubAllGlobals() })
  const scaffold = await launchWebScaffold({ firstUse: true, knowledgeBackend: 'raglite', deepSeekMissingCredential: true, extraOverlayPath: overlay })
  onTestFinished(() => scaffold.close())
  const model = new OfflineVoiceModel()
  scaffold.ctx.effect(() => scaffold.ctx.llm.registerAdapter([PROVIDER], model))
  await scaffold.ctx.agentDefaultModel.saveSelection({ provider: PROVIDER, model: MODEL })
  const provider = new AliyunSessionVoiceProvider({
    resolveConfig: () => ({ baseUrl: 'https://dashscope.aliyuncs.com', apiKey: 'offline-synthetic-key' }),
    resolveVoice: () => 'longanhuan_v3',
  })
  const registry = new LiveCallRegistry(id => scaffold.ctx.agents.roots().find(agent => agent.session.id === id), {
    ctx: scaffold.ctx, aliyun: provider, turnSettleMs: 0,
  })
  const routes = scaffold.ctx.plugin((ctx) => {
    ctx.effect(() => () => registry.closeAll())
    registerLiveVoiceRoutes(ctx, registry)
  })
  await routes
  onTestFinished(() => routes.dispose())
  const browser = await chromium.launch()
  onTestFinished(() => browser.close())
  const page = await newEnglishPage(browser)
  await page.context().route('**/*', (route) => {
    const url = new URL(route.request().url())
    return url.protocol === 'http:' && url.hostname === '127.0.0.1' ? route.continue() : route.abort()
  })
  await page.goto(scaffold.authenticatedUrl)
  await page.locator('[data-composer-input][contenteditable="true"]').first().waitFor()
  const [workspace] = scaffold.ctx.workspaceRegistry.list()
  const [session] = scaffold.ctx.sessions.list()
  if (workspace === undefined || session === undefined || !workspace.sessionIds.includes(session.id)) throw new Error('Original Session missing')
  const upload = async (amount: number, previous?: NonNullable<Receipt['value']>['file']) => {
    const pdf = buildTestPdf(['Synthetic manual cover', `Lodging allowance ${amount}`])
    const params = new URLSearchParams({ workspaceId: workspace.id, name: FILE })
    if (previous !== undefined) {
      params.set('expectedSha256', previous.sha256)
      params.set('expectedRevisionId', previous.revisionId)
    }
    const response = await scaffold.hostFetch(`/api/avenlo/knowledge/upload?${params}`, {
      method: 'POST', headers: { 'content-type': 'application/octet-stream' }, body: Uint8Array.from(pdf),
    })
    const receipt = await response.json() as Receipt
    if (!response.ok || !receipt.ok || receipt.value === undefined) throw new Error('Fixture PDF was not uploaded')
    expect(receipt.value.file.sha256).toBe(createHash('sha256').update(pdf).digest('hex'))
    return { pdf, ...receipt.value.file }
  }
  const original = await upload(460)
  const updated = await upload(620, original)
  expect(updated.revisionId).not.toBe(original.revisionId)
  const response = await scaffold.hostFetch(LIVE_CALLS_PATH, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sessionId: session.id }),
  })
  expect(response.status).toBe(200)
  const live = await response.json() as { readonly callToken: string; readonly audioPath: string; readonly transport: string }
  expect(live.transport).toBe('aliyun-websocket')
  await page.evaluate(({ audioPath, callToken }) => new Promise<void>((resolve, reject) => {
    const url = new URL(audioPath, document.baseURI)
    url.protocol = 'ws:'
    url.searchParams.set('call', callToken)
    const socket = new WebSocket(url)
    socket.binaryType = 'arraybuffer'
    const pcms: number[] = []
    socket.addEventListener('message', (event: MessageEvent<unknown>) => {
      if (event.data instanceof ArrayBuffer) pcms.push(...new Uint8Array(event.data))
    })
    socket.addEventListener('open', () => { window.offlineVoiceFixture = { socket, pcm: pcms }; resolve() }, { once: true })
    socket.addEventListener('error', () => { reject(new Error('Fixture audio connection failed')) }, { once: true })
  }), live)
  await expect.poll(() => sockets.asr?.commands[0]?.header.action).toBe('run-task')
  await page.evaluate(input => window.offlineVoiceFixture?.socket.send(Uint8Array.from(input)), IN_PCM)
  await expect.poll(() => sockets.asr?.frames.map(frame => [...frame])).toContainEqual(IN_PCM)
  const asr = sockets.asr
  if (asr === undefined) throw new Error('Fixture ASR did not start')
  const since = session.snapshotEvents().length
  const finished = scaffold.whenTurnSettled(30_000)
  const transcript = { output: { sentence: { sentence_id: 1, sentence_end: true, text: QUESTION } } }
  asr.reply('result-generated', transcript)
  asr.reply('result-generated', transcript)
  expect(await finished).toBe(session.id)
  const spoken = () => sockets.tts.flatMap(socket => socket.commands.filter(item => item.header.action === 'continue-task')
    .map(item => item.payload.input?.text))
  const shortAnswer = '每晚住宿报销上限是 620 元。'
  await expect.poll(spoken).toEqual([shortAnswer])
  await expect.poll(() => page.evaluate(() => window.offlineVoiceFixture?.pcm)).toEqual(OUT_PCM)
  expect(sockets.tts).toHaveLength(1)
  expect(model.reads).toMatchObject([{ path: PATH, currentSha256: updated.sha256, revisionId: updated.revisionId, page: 2, stale: false }])
  expect(model.reads[0]?.content).toContain('620')
  expect(model.reads[0]?.content).not.toContain('460')
  const events = session.snapshotEvents().slice(since)
  const userInputs = events.filter(event => event.type === 'user/message').filter(event => event.data.source.kind === 'user')
  expect(userInputs.map(event => event.data.content)).toEqual([[{ type: 'text', text: QUESTION }]])
  expect(events.filter(event => event.type === 'turn/end')).toHaveLength(1)
  const sourceText = `出处：${FILE}，第 2 页。`
  await page.locator('[data-chat-following-tail]').getByText(sourceText, { exact: true }).waitFor()
  const citation = page.locator('[data-turn-tail]').getByRole('button', { name: `${FILE} · Page 2`, exact: true })
  const [pdfResponse] = await Promise.all([
    page.waitForResponse(candidate => new URL(candidate.url()).pathname === '/api/avenlo/knowledge/original'), citation.click(),
  ])
  expect(new URL(pdfResponse.url()).searchParams.get('sessionId')).toBe(session.id)
  expect(await pdfResponse.body()).toEqual(Buffer.from(updated.pdf))
  const preview = page.getByRole('dialog', { name: `${FILE} · Original page 2`, exact: true })
  await preview.locator('canvas[data-knowledge-pdf-page="2"]:not([hidden])').waitFor({ state: 'visible' })
  const stopped = await scaffold.hostFetch(LIVE_STOP_PATH, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ callToken: live.callToken, requireConfirmation: true }),
  })
  expect(await stopped.json()).toEqual({ stopped: true, confirmation: 'provider-close-v1' })
  expect(spoken()).toEqual([shortAnswer])
  expect(scaffold.ctx.sessions.list().map(item => item.id)).toEqual([session.id])

  const directory = process.env.AVENLO_RAGLITE_VOICE_OFFLINE_EVIDENCE
  if (directory !== undefined) {
    await mkdir(directory, { recursive: true })
    await page.screenshot({ path: join(directory, 'verified-page.png') })
    await writeFile(join(directory, 'evidence.json'), JSON.stringify({ transport: live.transport, session: String(session.id),
      oldAmount: 460, currentAmount: 620, page: 2, sha256: updated.sha256, revisionId: updated.revisionId, source: PATH,
      recognition: 'synthetic ASR socket', model: MODEL, asrFinalFrames: 2, acceptedUserMessages: 1,
      ttsRequests: spoken(), syntheticPcmReturned: OUT_PCM.length, visibleSourceText: sourceText,
      browserCitedExactBytes: true, providerCloseConfirmed: true,
    }, null, 2))
  }
}, 90_000)
