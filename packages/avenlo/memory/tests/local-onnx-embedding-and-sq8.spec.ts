/** Tests for pure-JS WordPiece tokenizer, SQ8 vector quantization, and isolated local ONNX worker client. */
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { hasBlockedWindowsDevicePrefix } from '@deepseek-ai/dsh-avenlo-contracts'
import { openCoreDb } from '../src/core-db.ts'
import { createMemoryEmbeddingResolver } from '../src/embedding.ts'
import {
  buildCleanOnnxSubprocessEnv,
  LOCAL_ONNX_MODEL_FILENAME,
  LOCAL_ONNX_VOCAB_FILENAME,
  LocalOnnxEmbeddingClient,
  resolveLocalOnnxEmbeddingPaths,
} from '../src/local-onnx-embedding.ts'
import { decodeVectorBlob, encodeSq8Vector, MemoryRuntimeDb } from '../src/runtime-db.ts'
import { DEFAULT_WORDPIECE_MAX_LENGTH, WordPieceTokenizer } from '../src/wordpiece-tokenizer.ts'

const tempDirs: string[] = []
const activeClients: LocalOnnxEmbeddingClient[] = []
const activeDbs: MemoryRuntimeDb[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function cosineSimilarity(a: readonly number[], b: readonly number[]): number {
  let dot = 0
  let normA = 0
  let normB = 0
  for (let i = 0; i < a.length; i += 1) {
    const x = a[i] ?? 0
    const y = b[i] ?? 0
    dot += x * y
    normA += x * x
    normB += y * y
  }
  if (normA === 0 || normB === 0) return 0
  return dot / (Math.sqrt(normA) * Math.sqrt(normB))
}

function seededNormalizedVector(dims: number, seed: number): number[] {
  let state = seed >>> 0
  const raw: number[] = []
  let sumSq = 0
  for (let i = 0; i < dims; i += 1) {
    state = (state * 1_664_525 + 1_013_904_223) >>> 0
    const val = (state / 0xffffffff) * 2 - 1
    raw.push(val)
    sumSq += val * val
  }
  const norm = Math.sqrt(sumSq)
  return raw.map(v => v / norm)
}

function createSyntheticVocab(): WordPieceTokenizer {
  const lines = [
    '[PAD]',
    '[UNK]',
    '[CLS]',
    '[SEP]',
    'hello',
    'world',
    'un',
    '##happ',
    '##y',
    'play',
    '##ing',
    '你',
    '好',
    '世',
    '界',
    '记',
    '忆',
    '，',
    '！',
    ',',
    '.',
    'cafe',
  ]
  return WordPieceTokenizer.fromVocabText(lines.join('\n'))
}

function writeMockWorkerFixture(dir: string, behavior: 'normal' | 'slow' | 'idle-exit'): {
  readonly workerPath: string
  readonly modelPath: string
  readonly vocabPath: string
} {
  const vocabPath = join(dir, LOCAL_ONNX_VOCAB_FILENAME)
  const modelPath = join(dir, LOCAL_ONNX_MODEL_FILENAME)
  const workerPath = join(dir, 'mock-onnx-worker.mjs')
  writeFileSync(vocabPath, '[PAD]\n[UNK]\n[CLS]\n[SEP]\n你\n好\nhello\nworld\n', 'utf8')
  writeFileSync(modelPath, 'dummy-onnx-bytes', 'utf8')
  const workerCode = [
    "import { createInterface } from 'node:readline'",
    'const mode = ' + JSON.stringify(behavior),
    'const idleMs = Math.max(50, Number.parseInt(process.env.AVENLO_ONNX_IDLE_MS ?? "60000", 10) || 60000)',
    'let idleTimer = null',
    'function resetIdle() {',
    '  if (idleTimer !== null) clearTimeout(idleTimer)',
    '  if (mode === "idle-exit") {',
    '    idleTimer = setTimeout(() => process.exit(0), idleMs)',
    '  }',
    '}',
    'const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })',
    'rl.on("line", (line) => {',
    '  const req = JSON.parse(line)',
    '  resetIdle()',
    '  if (req.op === "shutdown") {',
    '    process.stdout.write(JSON.stringify({ id: req.id, ok: true }) + "\\n", () => process.exit(0))',
    '    return',
    '  }',
    '  if (req.op === "embed") {',
    '    const delay = mode === "slow" ? 400 : 10',
    '    setTimeout(() => {',
    '      const vectors = req.inputIds.map((row) => {',
    '        const len = Math.max(1, row.length)',
    '        return [process.pid, len, req.inputIds.length, 0.5]',
    '      })',
    '      process.stdout.write(JSON.stringify({ id: req.id, ok: true, vectors }) + "\\n")',
    '    }, delay)',
    '  }',
    '})',
    'resetIdle()',
  ].join('\n')
  writeFileSync(workerPath, workerCode, 'utf8')
  return { workerPath, modelPath, vocabPath }
}

afterEach(async () => {
  while (activeClients.length > 0) {
    const client = activeClients.pop()
    await client?.dispose()
  }
  while (activeDbs.length > 0) {
    activeDbs.pop()?.close()
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})

describe('WordPieceTokenizer', () => {
  it('tokenizes mixed Chinese, English, punctuation, accents, and greedy ## subwords', () => {
    const tok = createSyntheticVocab()
    const encoded = tok.encode('你好，unhappy Café playing!')
    // [CLS]=2, 你=11, 好=12, ，=17, un=6, ##happ=7, ##y=8, cafe=21, play=9, ##ing=10, !=[UNK]=1, [SEP]=3
    expect(encoded.inputIds).toEqual([2, 11, 12, 17, 6, 7, 8, 21, 9, 10, 1, 3])
    expect(encoded.attentionMask).toEqual(new Array(encoded.inputIds.length).fill(1))
  })

  it('truncates strictly to maxLength and handles UTF-16 surrogate pairs without lone surrogates', () => {
    const tok = createSyntheticVocab()
    const longText = `${'你好世界'.repeat(200)}🚀\uD83D`
    const encoded = tok.encode(longText)
    expect(encoded.inputIds.length).toBe(DEFAULT_WORDPIECE_MAX_LENGTH)
    expect(encoded.inputIds[0]).toBe(2)
    expect(encoded.inputIds[DEFAULT_WORDPIECE_MAX_LENGTH - 1]).toBe(3)
    expect(encoded.attentionMask.length).toBe(DEFAULT_WORDPIECE_MAX_LENGTH)

    const shortEncoded = tok.encode('你好世界', 4)
    expect(shortEncoded.inputIds).toEqual([2, 11, 12, 3])
    expect(shortEncoded.attentionMask).toEqual([1, 1, 1, 1])

    const batch = tok.encodeBatch(['你好', 'hello world!'])
    expect(batch.inputIds[0]).toEqual([2, 11, 12, 3, 0])
    expect(batch.attentionMask[0]).toEqual([1, 1, 1, 1, 0])
    expect(batch.inputIds[1]).toEqual([2, 4, 5, 1, 3])
    expect(batch.attentionMask[1]).toEqual([1, 1, 1, 1, 1])
  })
})

describe('SQ8 vector quantization and legacy Float32 compatibility', () => {
  it('compresses 512d Float32 vectors by ~75% with cosine similarity >= 0.995', () => {
    const original = seededNormalizedVector(512, 42)
    const encoded = encodeSq8Vector(original)
    expect(encoded.byteLength).toBe(8 + 512)
    expect(encoded.byteLength / (512 * 4)).toBeLessThan(0.26)
    expect(Array.from(encoded.subarray(0, 4))).toEqual([0x53, 0x51, 0x38, 0x00])

    const decoded = decodeVectorBlob(encoded, 512)
    expect(decoded).toBeDefined()
    expect(decoded?.length).toBe(512)
    expect(cosineSimilarity(original, decoded ?? [])).toBeGreaterThanOrEqual(0.995)
  })

  it('round-trips SQ8 through MemoryRuntimeDb and remains compatible with legacy raw Float32 BLOBs', () => {
    const dir = makeTempDir('avenlo-sq8-db-')
    const dbPath = join(dir, 'avenlo-core.sqlite')
    const coreDb = openCoreDb(dbPath)
    const runtimeDb = new MemoryRuntimeDb(dbPath, { coreDb })
    activeDbs.push(runtimeDb)

    const fp = 'builtin-local|bge-small-zh-v1.5-int8'
    const vecA = seededNormalizedVector(512, 101)
    expect(runtimeDb.saveVectors([{ id: 'card-sq8', revision: 'rev-1', vector: vecA }], fp)).toBe(true)

    const vecB = seededNormalizedVector(512, 202)
    const rawF32 = new Float32Array(vecB)
    const rawBlob = new Uint8Array(rawF32.buffer, rawF32.byteOffset, rawF32.byteLength)
    const fpHash = createHash('sha256').update(fp, 'utf8').digest('hex')
    const revHash = createHash('sha256').update('rev-legacy', 'utf8').digest('hex')
    coreDb.withDb('write-create', (_db, prepare) => {
      prepare(
        'INSERT INTO node_vectors (card_id, revision_hash, model_fingerprint, dimensions, vector, updated_at) '
        + 'VALUES (?, ?, ?, ?, ?, ?)',
      ).run('card-f32', revHash, fpHash, 512, rawBlob, new Date().toISOString())
      const storedRow = prepare('SELECT length(vector) AS len FROM node_vectors WHERE card_id = ?')
        .get('card-sq8') as { len: number }
      expect(storedRow.len).toBe(520)
    })

    const loaded = runtimeDb.loadVectorsBatch(
      [
        { id: 'card-sq8', revision: 'rev-1' },
        { id: 'card-f32', revision: 'rev-legacy' },
      ],
      fp,
    )
    expect(cosineSimilarity(vecA, loaded.get('card-sq8') ?? [])).toBeGreaterThanOrEqual(0.995)
    expect(cosineSimilarity(vecB, loaded.get('card-f32') ?? [])).toBeGreaterThan(0.9999)
  })
})

describe('LocalOnnxEmbeddingClient graceful degradation and subprocess IPC', () => {
  it('degrades cleanly without throwing when bundled paths or models are absent and strips secrets', async () => {
    expect(resolveLocalOnnxEmbeddingPaths({})).toBeUndefined()
    for (const blocked of [
      '\\??\\C:\\secret',
      '\\\\?\\C:\\secret',
      '\\\\.\\C:\\secret',
      '/??/C:/secret',
      '\\?\\C:\\secret',
    ]) {
      expect(hasBlockedWindowsDevicePrefix(blocked), blocked).toBe(true)
      expect(resolveLocalOnnxEmbeddingPaths({ AVENLO_BUNDLED_OCR_DIR: blocked }), blocked).toBeUndefined()
    }
    expect(hasBlockedWindowsDevicePrefix('C:\\models\\ocr')).toBe(false)
    expect(hasBlockedWindowsDevicePrefix('/opt/models/ocr')).toBe(false)

    const cleanEnv = buildCleanOnnxSubprocessEnv({
      PATH: 'C:\\Windows\\System32',
      SYSTEMROOT: 'C:\\Windows',
      OPENAI_API_KEY: 'sk-should-never-leak',
      DASHSCOPE_API_KEY: 'sk-secret',
      NODE_OPTIONS: '--inspect',
    })
    expect(cleanEnv.ELECTRON_RUN_AS_NODE).toBe('1')
    expect(cleanEnv.OPENAI_API_KEY).toBeUndefined()
    expect(cleanEnv.DASHSCOPE_API_KEY).toBeUndefined()
    expect(cleanEnv.NODE_OPTIONS).toBeUndefined()

    const client = new LocalOnnxEmbeddingClient({ env: {} })
    activeClients.push(client)
    expect(client.isAvailable()).toBe(false)
    expect(await client.embedTexts(['你好世界'])).toEqual({
      vectors: null,
      reason: 'local-onnx-unavailable',
    })

    const resolver = createMemoryEmbeddingResolver({}, {
      isWorkspaceRegistered: () => false,
      readBailianKey: async () => undefined,
      localOnnx: client,
    })
    expect(resolver()).toEqual({ mode: 'lexical' })
  })

  it('batches >16 items, serializes concurrent calls, handles timeout, abort, and idle respawn', async () => {
    const dir = makeTempDir('avenlo-mock-onnx-')
    const fixture = writeMockWorkerFixture(dir, 'normal')
    const client = new LocalOnnxEmbeddingClient({
      workerScriptPath: fixture.workerPath,
      paths: {
        runtimeDirectory: dir,
        modelDirectory: dir,
        modelPath: fixture.modelPath,
        vocabPath: fixture.vocabPath,
      },
      allowUnverifiedRuntime: true,
      idleTimeoutMs: 180,
      requestTimeoutMs: 1500,
    })
    activeClients.push(client)
    expect(client.isAvailable()).toBe(true)

    const items = Array.from({ length: 20 }, (_, idx) => (idx % 2 === 0 ? '你好' : 'hello world'))
    const [batchRes, concurrentRes] = await Promise.all([
      client.embedTexts(items),
      client.embedTexts(['你好']),
    ])
    expect(batchRes.reason).toBeNull()
    expect(batchRes.vectors?.length).toBe(20)
    expect(batchRes.vectors?.[0]?.[2]).toBe(16)
    expect(batchRes.vectors?.[16]?.[2]).toBe(4)
    expect(concurrentRes.vectors?.length).toBe(1)
    const firstPid = batchRes.vectors?.[0]?.[0]
    expect(concurrentRes.vectors?.[0]?.[0]).toBe(firstPid)

    // Default resolver prefers builtin-local when available, and explicit lexical overrides it.
    const defaultResolver = createMemoryEmbeddingResolver({}, {
      isWorkspaceRegistered: () => false,
      readBailianKey: async () => undefined,
      localOnnx: client,
    })
    const resolvedDefault = defaultResolver()
    expect(resolvedDefault.mode).toBe('local')
    expect(resolvedDefault.mode === 'local' ? resolvedDefault.provider : undefined).toBe('builtin-local')
    const lexicalResolver = createMemoryEmbeddingResolver({ embeddingMode: 'lexical' }, {
      isWorkspaceRegistered: () => false,
      readBailianKey: async () => undefined,
      localOnnx: client,
    })
    expect(lexicalResolver()).toEqual({ mode: 'lexical' })

    // Pre-aborted signal rejects cleanly without degrading to keyword.
    const preAborted = new AbortController()
    preAborted.abort(new Error('caller-stopped'))
    await expect(client.embedTexts(['你好'], preAborted.signal)).rejects.toThrow('caller-stopped')

    // Idle teardown exits worker; next call spawns a fresh process lazily.
    await new Promise(resolve => setTimeout(resolve, 300))
    const respawnRes = await client.embedTexts(['你好'])
    expect(respawnRes.vectors?.length).toBe(1)
    expect(respawnRes.vectors?.[0]?.[0]).not.toBe(firstPid)
  })

  it('returns timeout reason and propagates mid-flight abort on a slow mock worker', async () => {
    const dir = makeTempDir('avenlo-slow-onnx-')
    const fixture = writeMockWorkerFixture(dir, 'slow')
    const client = new LocalOnnxEmbeddingClient({
      workerScriptPath: fixture.workerPath,
      paths: {
        runtimeDirectory: dir,
        modelDirectory: dir,
        modelPath: fixture.modelPath,
        vocabPath: fixture.vocabPath,
      },
      allowUnverifiedRuntime: true,
      requestTimeoutMs: 120,
    })
    activeClients.push(client)

    const timeoutRes = await client.embedTexts(['你好'])
    expect(timeoutRes).toEqual({ vectors: null, reason: 'local-onnx-timeout' })

    const controller = new AbortController()
    const inFlight = client.embedTexts(['你好'], controller.signal)
    setTimeout(() => { controller.abort(new Error('abort-midflight')) }, 30)
    await expect(inFlight).rejects.toThrow('abort-midflight')
  })

  it('blocks Windows device prefixes in explicitPaths and worker env, and validates regular model files', async () => {
    const dir = makeTempDir('avenlo-onnx-guard-')
    const fixture = writeMockWorkerFixture(dir, 'normal')
    const blockedPrefixes = [
      '\\??\\C:\\secret',
      '\\\\?\\C:\\secret',
      '\\\\.\\C:\\secret',
      '/??/C:/secret',
      '\\?\\C:\\secret',
    ]
    for (const blocked of blockedPrefixes) {
      for (const field of ['runtimeDirectory', 'modelPath', 'vocabPath'] as const) {
        const client = new LocalOnnxEmbeddingClient({
          workerScriptPath: fixture.workerPath,
          paths: {
            runtimeDirectory: dir,
            modelDirectory: dir,
            modelPath: fixture.modelPath,
            vocabPath: fixture.vocabPath,
            [field]: blocked,
          },
          allowUnverifiedRuntime: true,
        })
        activeClients.push(client)
        expect(client.isAvailable(), `${field}:${blocked}`).toBe(false)
        expect(await client.embedTexts(['你好']), `${field}:${blocked}`).toEqual({
          vectors: null,
          reason: 'local-onnx-unavailable',
        })
      }
    }

    const sendOneRealWorkerEmbed = (extraEnv: Record<string, string>) => {
      const workerPath = fileURLToPath(new URL('../assets/local-onnx-embed-worker.mjs', import.meta.url))
      const child = spawn(process.execPath, [workerPath], {
        env: buildCleanOnnxSubprocessEnv(process.env, { ...extraEnv, AVENLO_ONNX_IDLE_MS: '5000' }),
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      })
      return new Promise<Record<string, unknown>>((resolveReply, rejectReply) => {
        let buffer = ''
        let settled = false
        const timer = setTimeout(() => {
          if (settled) return
          settled = true
          child.kill('SIGKILL')
          rejectReply(new Error('real-worker-timeout'))
        }, 3_000)
        const finish = (fn: () => void) => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
          fn()
        }
        child.once('error', (err) => {
          finish(() => { rejectReply(err) })
        })
        child.once('close', (code) => {
          finish(() => { rejectReply(new Error(`real-worker-closed:${String(code ?? -1)}`)) })
        })
        child.stdout.setEncoding('utf8')
        child.stdout.on('data', (chunk: string) => {
          buffer += chunk
          const newline = buffer.indexOf('\n')
          if (newline < 0) return
          const line = buffer.slice(0, newline).trim()
          finish(() => { resolveReply(JSON.parse(line) as Record<string, unknown>) })
        })
        child.stderr.resume()
        child.stdin.write(`${JSON.stringify({ id: 1, op: 'embed', inputIds: [[1]], attentionMask: [[1]] })}\n`)
      })
    }

    const blockedReply = await sendOneRealWorkerEmbed({
      AVENLO_ONNX_RUNTIME_DIR: dir,
      AVENLO_ONNX_MODEL_PATH: '\\\\.\\pipe\\blocked-model',
    })
    expect(blockedReply['ok']).toBe(false)
    expect(typeof blockedReply['error'] === 'string' ? blockedReply['error'] : '').toMatch(/blocked|missing/iu)

    const dirModelReply = await sendOneRealWorkerEmbed({
      AVENLO_ONNX_RUNTIME_DIR: dir,
      AVENLO_ONNX_MODEL_PATH: dir,
    })
    expect(dirModelReply['ok']).toBe(false)
    expect(typeof dirModelReply['error'] === 'string' ? dirModelReply['error'] : '').toMatch(/regular file/iu)
  })

  it('falls back from ocrDir/runtime without onnxruntime-node to embedDir/runtime', () => {
    const ocrDir = makeTempDir('avenlo-ocr-empty-rt-')
    const embedDir = makeTempDir('avenlo-embed-full-rt-')
    mkdirSync(join(ocrDir, 'runtime'), { recursive: true })
    mkdirSync(join(embedDir, 'runtime', 'node_modules', 'onnxruntime-node'), { recursive: true })
    const modelPath = join(embedDir, LOCAL_ONNX_MODEL_FILENAME)
    const vocabPath = join(embedDir, LOCAL_ONNX_VOCAB_FILENAME)
    writeFileSync(modelPath, 'dummy-onnx', 'utf8')
    writeFileSync(vocabPath, '[PAD]\n[UNK]\n[CLS]\n[SEP]\n', 'utf8')

    expect(resolveLocalOnnxEmbeddingPaths({
      AVENLO_BUNDLED_OCR_DIR: ocrDir,
      AVENLO_BUNDLED_EMBEDDING_DIR: embedDir,
    })).toEqual({
      runtimeDirectory: join(embedDir, 'runtime'),
      modelDirectory: embedDir,
      modelPath,
      vocabPath,
    })
  })
})
