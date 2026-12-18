/** Avenlo's shipped Alibaba chat route and knowledge/voice acceptance. */
import { createHash, randomInt } from 'node:crypto'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'
import { chromium, type Page } from 'playwright'
import { expect, it, onTestFinished } from 'vitest'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import type { KnowledgeReadResult, KnowledgeSearchHit, KnowledgeSearchResponse } from '@deepseek-ai/dsh-avenlo-knowledge/types'
import { credentialKey } from '@deepseek-ai/dsh-credentials'
import { createAliyunAsr } from '../../../packages/avenlo/voice/src/aliyun/asr.ts'
import { readStoredProviderConfig, resolveAliyunConfigFor } from '../../../packages/avenlo/voice/src/settings.ts'
import { launchWebScaffold, type WebScaffold } from './scaffold.ts'
import { newEnglishPage, openSettings, writeComposerDraft } from './support.ts'

const PROVIDER = 'aliyun-bailian'
const MODEL = 'qwen-plus'
const DIGITS = '零一二三四五六七八九'

// Written Chinese and Arabic digits encode the same audible value. No room name
// can be distinguished by the written character alone when two names are homophones.
function spokenNumbers(text: string): string {
  return text.replace(/[零一二三四五六七八九两]/gu, char => char === '两' ? '2' : String(DIGITS.indexOf(char))).replace(/\s+/gu, '')
}

it('offers a selectable Bailian tool-calling model in the shipped workspace chat', async () => {
  const scaffold = await launchWebScaffold()
  onTestFinished(() => scaffold.close())
  expect(scaffold.ctx.llm.listProviders().map(provider => provider.id)).toContain(PROVIDER)
  // The directory lists usable models only. A credential scoped to this disposable fixture
  // exercises the normal model-selection path without sending an inference request.
  await scaffold.ctx.credentials.modifyRecord(credentialKey('avenlo-voice', 'aliyun'), async () => ({
    kind: 'api-key', key: 'synthetic-directory-test',
  }))
  expect(await scaffold.ctx.llm.listModels(PROVIDER)).toEqual(expect.arrayContaining([
    expect.objectContaining({ id: MODEL }),
  ]))
})

declare global {
  interface Window {
    feedKnowledgeQuestion: (wav: string) => Promise<void>
  }
}

// Only the microphone source is synthetic. The product still captures, resamples,
// sends, synthesizes and schedules the incoming audio through its normal browser path.
async function installTestMicrophone(page: Page): Promise<void> {
  await page.addInitScript(() => {
    let capture: AudioContext | undefined
    let destination: MediaStreamAudioDestinationNode | undefined
    Object.defineProperty(navigator.mediaDevices, 'getUserMedia', { value: async () => {
      capture = new AudioContext()
      destination = capture.createMediaStreamDestination()
      await capture.resume()
      return destination.stream
    } })
    window.feedKnowledgeQuestion = async (wav) => {
      if (capture === undefined || destination === undefined) throw new Error('Microphone is not ready')
      const bytes = Uint8Array.from(atob(wav), char => char.charCodeAt(0))
      const audio = capture.createBufferSource()
      audio.buffer = await capture.decodeAudioData(bytes.buffer)
      audio.connect(destination)
      audio.start()
    }
  })
}

function asWav(pcm: Buffer): Buffer {
  const header = Buffer.alloc(44)
  header.write('RIFF', 0)
  header.writeUInt32LE(36 + pcm.length, 4)
  header.write('WAVEfmt ', 8)
  header.writeUInt32LE(16, 16)
  header.writeUInt16LE(1, 20)
  header.writeUInt16LE(1, 22)
  header.writeUInt32LE(24_000, 24)
  header.writeUInt32LE(48_000, 28)
  header.writeUInt16LE(2, 32)
  header.writeUInt16LE(16, 34)
  header.write('data', 36)
  header.writeUInt32LE(pcm.length, 40)
  return Buffer.concat([header, pcm])
}

// Independently recognize what the browser actually received. This second ASR
// task has no Session or response model and cannot produce another answer.
async function hearSynthesizedAnswer(scaffold: WebScaffold, pcm24k: Buffer): Promise<string> {
  const voiceScope = [...scaffold.ctx.loader.entries()].find(entry => entry.options.id === 'avenlo-voice')?.ctx
  if (voiceScope === undefined) throw new Error('Missing voice provider')
  const config = await resolveAliyunConfigFor(voiceScope)
  const ready = Promise.withResolvers<undefined>()
  const result = Promise.withResolvers<string>()
  void result.promise.catch(() => {})
  const lines: string[] = []
  const asr = createAliyunAsr({
    ...config, baseUrl: config.inferenceBaseUrl ?? config.baseUrl,
    onReady: () => { ready.resolve(undefined) }, onFinished: () => { result.resolve(lines.join('')) },
    onFinal: (text) => { lines.push(text) },
    onError: (error) => { ready.reject(error); result.reject(error) },
  })
  try {
    await ready.promise
    const samples = Math.floor(pcm24k.length / 3)
    const pcm16k = Buffer.alloc(samples * 2)
    for (let index = 0; index < samples; index++) {
      const position = index * 1.5
      const offset = Math.floor(position) * 2
      const first = pcm24k.readInt16LE(offset)
      const second = pcm24k.readInt16LE(Math.min(offset + 2, pcm24k.length - 2))
      pcm16k.writeInt16LE(Math.round(first + (second - first) * (position % 1)), index * 2)
    }
    for (let offset = 0; offset < pcm16k.length; offset += 3200) {
      asr.appendPcm(pcm16k.subarray(offset, offset + 3200))
      await delay(100)
    }
    asr.finish()
    return await result.promise
  } finally {
    await asr.close()
  }
}

function verifyRetrieval(events: readonly SessionEvent[], filename: string, content: string) {
  const calls = events.filter(event => event.type === 'tool/call')
  const results = events.filter(event => event.type === 'tool/result')
  const findResult = (tool: string) => {
    const ids = new Set(calls.filter(event => event.data.name === tool).map(event => event.data.callId))
    return results.filter(event => ids.has(event.data.message.source.callId) && event.data.message.isError !== true)
      .flatMap(event => event.data.message.content.filter(block => block.type === 'text').map(block => block.text))
  }
  const sha256 = createHash('sha256').update(content).digest('hex')
  type ModelSearch = Omit<KnowledgeSearchResponse, 'hits'> & {
    hits: (KnowledgeSearchHit & { verifiedSource?: KnowledgeReadResult })[]
  }
  const path = '.avenlo/knowledge/' + filename
  const result = findResult('avenlo_kb_search').map(raw => JSON.parse(raw) as ModelSearch)
    .find(search => ['hybrid', 'vector'].includes(search.retrievalMode ?? '')
      && search.hits.some(hit => hit.path === path && hit.sha256 === sha256))
  const expectedLine = content.trimEnd().split('\n').at(-1)!
  const matchesOriginal = (source: KnowledgeReadResult | undefined) => source !== undefined
    && source.path === path && source.currentSha256 === sha256 && !source.stale
    && source.content.includes(expectedLine)
  const explicit = findResult('avenlo_kb_read').map(raw => JSON.parse(raw) as KnowledgeReadResult).find(matchesOriginal)
  const inline = result?.hits.map(hit => hit.verifiedSource).find(matchesOriginal)
  // The model may open a known file directly. Both paths must deliver its verified original;
  // a keyword preview or a model answer that happens to contain the right value is insufficient.
  expect(explicit ?? inline, 'Model received verified original text, its hash and coordinates').toBeDefined()
  return {
    tools: calls.map(event => event.data.name), filename, sha256, retrievalMode: result?.retrievalMode ?? 'direct-source-read',
    sourceRead: explicit !== undefined ? 'avenlo_kb_read' : 'avenlo_kb_search.verifiedSource',
    startLine: (explicit ?? inline)?.startLine, endLine: (explicit ?? inline)?.endLine,
  }
}

async function verifyUploadedEmbedding(home: string, filename: string, content: string): Promise<void> {
  const dir = join(home, 'avenlo', 'knowledge')
  const indexes = (await readdir(dir, { recursive: true })).filter(path => path.endsWith('raglite-sqlite-v1.sqlite'))
  expect(indexes).toHaveLength(1)
  const db = new DatabaseSync(join(dir, indexes[0]!), { readOnly: true })
  try {
    const actual = db.prepare(`
      SELECT e.model_key, length(e.vector) AS bytes
      FROM raglite_embeddings e
      JOIN raglite_chunks c ON c.chunk_id = e.chunk_id
      JOIN raglite_documents d ON d.doc_id = c.doc_id
      WHERE d.path = ? AND d.sha256 = ?
    `).all('.avenlo/knowledge/' + filename, createHash('sha256').update(content).digest('hex'))
    expect(actual.length).toBeGreaterThan(0)
    expect(actual.every(row =>
      row.model_key === JSON.stringify(['bailian', 'beijing', 'text-embedding-v4', 1024])
      && row.bytes === 1024 * Float32Array.BYTES_PER_ELEMENT,
    )).toBe(true)
  } finally {
    db.close()
  }
}

const live = process.env.AVENLO_BAILIAN_LIVE === '1'
const voiceOnly = process.env.AVENLO_BAILIAN_LIVE_FOCUS === 'voice'

it.runIf(live)(voiceOnly
  ? 'uses explicit Codfish to verify a real Bailian spoken answer and citation'
  : 'uses shipped RAGLite to answer distinct text and spoken questions with real Bailian services in one chat', async () => {
  const wavPath = process.env.AVENLO_BAILIAN_QUESTION_WAV
  const evidenceDir = process.env.AVENLO_BAILIAN_EVIDENCE_DIR
  if (!wavPath || !evidenceDir) throw new Error('Provide a synthetic duty-manual question WAV and an evidence directory')
  const wav = await readFile(wavPath)
  await mkdir(evidenceDir, { recursive: true })
  const home = await mkdtemp(join(tmpdir(), 'avenlo-bailian-live-'))
  onTestFinished(() => rm(home, { recursive: true, force: true }))
  const credentialFile = process.env.AVENLO_BAILIAN_READONLY_CREDENTIAL_FILE
  const voiceMode = process.env.AVENLO_BAILIAN_VOICE_MODE === 'omni' ? 'omni' : 'asr-tts'
  const savedRoute = voiceMode === 'omni' && process.env.AVENLO_BAILIAN_USE_SAVED_OMNI_ROUTE === '1'
    ? await readStoredProviderConfig() : undefined
  const scaffold = await launchWebScaffold({
    harnessHome: home, firstUse: true, knowledgeBackend: 'raglite',
    ...(credentialFile === undefined ? {} : { readOnlyBailianCredentialFile: credentialFile }),
  })
  onTestFinished(() => scaffold.close())
  if (voiceMode === 'omni') {
    const workspaceId = savedRoute?.workspaceId ?? process.env.DASHSCOPE_WORKSPACE_ID
    if (!workspaceId) throw new Error('The official Omni route needs a Model Studio workspace')
    if (savedRoute?.region === 'singapore') throw new Error('This acceptance fixture is scoped to Beijing')
    const saved = await scaffold.hostFetch('/plugins/avenlo-voice/settings', {
      method: 'PUT', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ transportMode: 'omni', region: 'beijing', workspaceId, model: 'qwen3.8-omni-flash-realtime' }),
    })
    expect(saved.status).toBe(200)
  }
  const names = new Set(['avenlo_kb_search', 'avenlo_kb_read', 'avenlo_kb_status'])
  // Use the production tool catalog. This paid acceptance run may execute only reads of its synthetic sources.
  const removeGuard = scaffold.ctx.tools.guard(exec => names.has(exec.name) ? undefined : 'This test allows only workspace knowledge queries.')
  onTestFinished(removeGuard)
  const browser = await chromium.launch()
  onTestFinished(() => browser.close())
  const page = await newEnglishPage(browser)
  await installTestMicrophone(page)
  const output: Buffer[] = []
  const trace = new Set<string>()
  page.on('console', (message) => {
    const match = /\[avenlo-voice\].*?stage=(dial_ready|client_play_start|client_audible)\b/u.exec(message.text())
    if (match?.[1] !== undefined) trace.add(match[1])
  })
  page.on('websocket', (socket) => {
    if (new URL(socket.url()).pathname !== '/plugins/avenlo-voice/audio') return
    socket.on('framereceived', (frame) => { if (Buffer.isBuffer(frame.payload)) output.push(frame.payload) })
  })
  await page.goto(scaffold.authenticatedUrl)
  const composer = page.locator('[data-composer-input][contenteditable="true"]').first()
  await composer.waitFor()
  const modelPicker = page.getByRole('button', { name: /^Select model, current/u })
  await modelPicker.click()
  await page.getByRole('menuitem', { name: /^Model\b/u }).click()
  await page.getByRole('menuitemradio', { name: 'Qwen Plus', exact: true }).click()
  await expect.poll(() => modelPicker.getAttribute('aria-label')).toContain('Qwen Plus')
  const [workspace] = scaffold.ctx.workspaceRegistry.list()
  const [session] = scaffold.ctx.sessions.list()
  if (workspace === undefined || session === undefined || !workspace.sessionIds.includes(session.id)) {
    throw new Error('Test workspace and its chat are not ready')
  }
  const chat = page.locator('[data-chat-following-tail]')
  const textFact = 'FL-' + String(randomInt(10_000, 100_000))
  const voiceFact = DIGITS.charAt(randomInt(2, 10)) + '楼' + DIGITS.charAt(randomInt(1, 10)) + '号'
  const textDocument = '# 风铃验收\n\n风铃项目的最终验收编号为 ' + textFact + '。\n'
  const voiceDocument = '# 云杉值班手册\n\n周末值班在' + voiceFact + '会议室集合。\n'
  const proof: Record<string, unknown> = { provider: PROVIDER, model: MODEL, voiceMode, embedding: 'text-embedding-v4' }
  let stage = 'workspace'
  try {
    const upload = async (name: string, content: string, configure: boolean) => {
      await openSettings(page, 'en')
      const panel = page.getByRole('dialog', { name: 'Settings', exact: true })
      await panel.getByRole('button', { name: 'Knowledge Base', exact: true }).click()
      const selected = panel.locator('#knowledge-workspace-select')
      await expect.poll(() => selected.getAttribute('data-selected-value')).toBe(workspace.id)
      if (configure) {
        await panel.locator('#knowledge-embedding-provider-bailian').click()
        await panel.locator('#knowledge-bailian-region').click()
        await page.getByRole('menuitem', { name: 'China (Beijing)', exact: true }).click()
        await panel.locator('#knowledge-bailian-model').click()
        await page.getByRole('menuitem', { name: 'text-embedding-v4', exact: true }).click()
        await panel.locator('#knowledge-bailian-workspace').check()
        const save = panel.getByRole('button', { name: 'Save embedding settings', exact: true })
        await save.click()
        await expect.poll(() => save.isDisabled(), { timeout: 15_000 }).toBe(true)
      }
      const [chooser] = await Promise.all([
        page.waitForEvent('filechooser'), panel.getByRole('button', { name: 'Upload files', exact: true }).click(),
      ])
      await chooser.setFiles({ name, mimeType: 'text/markdown', buffer: Buffer.from(content) })
      await panel.getByText('Indexed and searchable in this workspace’s chats.', { exact: true }).waitFor()
      await verifyUploadedEmbedding(scaffold.harnessHome, name, content)
      await panel.getByRole('button', { name: 'Close', exact: true }).last().click()
    }

    if (!voiceOnly) {
      stage = 'text-upload-and-cloud-index'
      await upload('风铃验收.md', textDocument, true)
      stage = 'qwen-text-answer'
      const textStart = session.snapshotEvents().length
      await writeComposerDraft(page, composer, '请查工作区知识库，风铃项目的最终验收编号是什么？核对原文，注明文件名和行号。')
      const [textSession] = await Promise.all([scaffold.whenTurnSettled(110_000), page.getByRole('button', { name: 'Send message', exact: true }).click()])
      expect(textSession).toBe(session.id)
      await expect.poll(() => chat.innerText(), { timeout: 12_000 }).toContain(textFact)
      expect(await chat.innerText()).toContain('风铃验收.md')
      proof.text = verifyRetrieval(session.snapshotEvents().slice(textStart), '风铃验收.md', textDocument)
      await chat.screenshot({ path: join(evidenceDir, 'text-answer.png') })
    }

    stage = 'voice-upload-and-cloud-index'
    await upload('云杉值班手册.md', voiceDocument, voiceOnly)
    stage = 'aliyun-voice-connect'
    const voiceStart = session.snapshotEvents().length
    await page.getByRole('button', { name: 'Start Avenlo voice call', exact: true }).click()
    await expect.poll(() => trace.has('dial_ready'), { timeout: 25_000 }).toBe(true)
    stage = 'aliyun-speech-to-session'
    const [voiceSession] = await Promise.all([
      scaffold.whenTurnSettled(120_000),
      page.evaluate(data => window.feedKnowledgeQuestion(data), wav.toString('base64')),
    ])
    expect(voiceSession).toBe(session.id)
    const voiceEvents = session.snapshotEvents().slice(voiceStart)
    const finalAssistant = voiceEvents.filter(event => event.type === 'assistant/message')
      .map(event => event.data.message.content.filter(block => block.type === 'text').map(block => block.text).join(''))
      .findLast(text => text.length > 0)
    proof.syntheticDisplayAnswer = finalAssistant?.slice(0, 4000)
    const voiceMessages = voiceEvents.filter(event => event.type === 'user/message')
      .filter(event => event.data.source.kind === 'user')
      .map(event => event.data.content.filter(block => block.type === 'text').map(block => block.text).join(''))
    proof.syntheticTranscripts = voiceMessages
    expect.soft(voiceMessages, 'The complete synthetic spoken question is submitted once').toHaveLength(1)
    await expect.poll(async () => spokenNumbers(await chat.innerText()), { timeout: 12_000 }).toContain(spokenNumbers(voiceFact))
    expect(await chat.innerText()).toContain('云杉值班手册.md')
    proof.voice = verifyRetrieval(voiceEvents, '云杉值班手册.md', voiceDocument)
    stage = 'cosyvoice-playback'
    await expect.poll(() => trace.has('client_audible') && output.length > 1, { timeout: 35_000 }).toBe(true)
    // Keep receiving through the end of the utterance, before sending the hang-up action.
    await expect.poll(async () => {
      const count = output.length
      await new Promise(resolve => setTimeout(resolve, 1_500))
      return count === output.length
    }, { timeout: 30_000 }).toBe(true)
    const pcm = Buffer.concat(output)
    expect(pcm.length).toBeGreaterThan(4800)
    expect(pcm.some(byte => byte !== 0)).toBe(true)
    await writeFile(join(evidenceDir, 'voice-answer.wav'), asWav(pcm))
    proof.pcmBytes = pcm.length
    await chat.screenshot({ path: join(evidenceDir, 'voice-answer.png') })
    await page.locator('[data-live-voice-orb][data-phase="listening"]').waitFor({ state: 'attached', timeout: 45_000 })
    await page.getByRole('button', { name: /End live call|End Avenlo voice call/u }).first().click()
    stage = 'verify-spoken-answer'
    const spoken = await hearSynthesizedAnswer(scaffold, pcm)
    proof.expectedPlace = voiceFact
    proof.spokenTranscript = spoken
    expect(spokenNumbers(spoken)).toContain(spokenNumbers(voiceFact))
    proof.spokenAnswerVerified = true
    stage = voiceMessages.length === 1 ? 'passed' : 'duplicate-speech-submission'
  } finally {
    // Save only synthetic evidence and status. Auth URLs and model request bodies never enter this report.
    const recent = session.snapshotEvents().slice(-32)
    proof.stage = stage
    proof.audioStages = [...trace]
    proof.recentEvents = recent.map(event => event.type === 'tool/call' ? event.data.name : event.type)
    await writeFile(join(evidenceDir, 'live-evidence.json'), JSON.stringify(proof, null, 2))
  }
}, 290_000)
