/**
 * Isolated lightweight ONNX text-embedding child process worker.
 * Loads strictly `onnxruntime-node` from the bundled OCR runtime directory
 * (never mupdf/opencv/ppu-paddle-ocr) to avoid Win32 DLL basename collisions
 * with `sherpa-onnx-win-x64/onnxruntime.dll` inside the main Host process.
 *
 * Protocol: JSONL over stdin/stdout.
 *   Request:  { id, op: 'embed', inputIds: number[][], attentionMask: number[][] }
 *          or { id, op: 'shutdown' }
 *   Response: { id, ok: true, vectors: number[][] } | { id, ok: true }
 *          or { id, ok: false, error: string }
 */
import { realpathSync, statSync } from 'node:fs'
import { realpath } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { isAbsolute, join, relative, sep } from 'node:path'
import { createInterface } from 'node:readline'

const DEFAULT_IDLE_MS = 60_000
const MAX_BATCH_SIZE = 16
const MAX_SEQ_LEN = 512

const runtimeDir = process.env.AVENLO_ONNX_RUNTIME_DIR?.trim() ?? ''
const modelPath = process.env.AVENLO_ONNX_MODEL_PATH?.trim() ?? ''
const poolingMode = process.env.AVENLO_ONNX_POOLING === 'mean' ? 'mean' : 'cls'
const parsedIdleMs = Number.parseInt(process.env.AVENLO_ONNX_IDLE_MS ?? '', 10)
const idleMs = Number.isFinite(parsedIdleMs) && parsedIdleMs > 0 ? parsedIdleMs : DEFAULT_IDLE_MS

let ortModule = null
let sessionPromise = null
let activeRequests = 0
let shuttingDown = false
let idleTimer = null

function writeJsonLine(payload, onDone) {
  process.stdout.write(`${JSON.stringify(payload)}\n`, onDone)
}

function clearIdleTimer() {
  if (idleTimer !== null) {
    clearTimeout(idleTimer)
    idleTimer = null
  }
}

function scheduleIdleExit() {
  clearIdleTimer()
  if (shuttingDown || activeRequests > 0) return
  idleTimer = setTimeout(() => {
    void shutdownAndExit(0)
  }, idleMs)
  if (typeof idleTimer.unref === 'function') idleTimer.unref()
}

const BLOCKED_WINDOWS_DEVICE_PREFIX = /^[/\\]{2}[?.][/\\]|^[/\\]\?\?[/\\]|^\\\?\\/u

function hasBlockedWindowsDevicePrefix(rawPath) {
  return BLOCKED_WINDOWS_DEVICE_PREFIX.test(rawPath)
}

function isWithinDirectory(rootDir, targetPath) {
  const rel = relative(rootDir, targetPath)
  return rel !== '' && !isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`)
}

async function loadBundledOrtAndSession() {
  if (!runtimeDir || hasBlockedWindowsDevicePrefix(runtimeDir) || !isAbsolute(runtimeDir)) {
    throw new Error('local-onnx-worker: missing or blocked absolute AVENLO_ONNX_RUNTIME_DIR')
  }
  if (!modelPath || hasBlockedWindowsDevicePrefix(modelPath) || !isAbsolute(modelPath)) {
    throw new Error('local-onnx-worker: missing or blocked absolute AVENLO_ONNX_MODEL_PATH')
  }
  const resolvedModelPath = realpathSync(modelPath)
  if (hasBlockedWindowsDevicePrefix(resolvedModelPath) || !statSync(resolvedModelPath).isFile()) {
    throw new Error('local-onnx-worker: AVENLO_ONNX_MODEL_PATH must resolve to a regular file')
  }
  const modulesDir = await realpath(join(runtimeDir, 'node_modules'))
  const ortEntry = await realpath(join(modulesDir, 'onnxruntime-node'))
  if (!isWithinDirectory(modulesDir, ortEntry)) {
    throw new Error('local-onnx-worker: onnxruntime-node escapes runtime directory')
  }
  const requireFromOrt = createRequire(join(ortEntry, 'package.json'))
  const resolvedEntry = await realpath(requireFromOrt.resolve('onnxruntime-node'))
  if (!isWithinDirectory(modulesDir, resolvedEntry)) {
    throw new Error('local-onnx-worker: resolved onnxruntime-node escapes runtime directory')
  }
  ortModule = requireFromOrt(resolvedEntry)
  const session = await ortModule.InferenceSession.create(resolvedModelPath, {
    executionProviders: ['cpu'],
  })
  return session
}

async function getSession() {
  if (sessionPromise === null) {
    sessionPromise = loadBundledOrtAndSession().catch((error) => {
      sessionPromise = null
      throw error
    })
  }
  return sessionPromise
}

function l2Normalize(values) {
  let maxAbs = 0
  for (let i = 0; i < values.length; i += 1) {
    const abs = Math.abs(values[i])
    if (!Number.isFinite(abs)) throw new Error('local-onnx-worker: non-finite embedding value')
    if (abs > maxAbs) maxAbs = abs
  }
  if (maxAbs === 0) return Array.from(values, () => 0)
  let sumSq = 0
  for (let i = 0; i < values.length; i += 1) {
    const scaled = values[i] / maxAbs
    sumSq += scaled * scaled
  }
  const norm = maxAbs * Math.sqrt(sumSq)
  if (!Number.isFinite(norm) || norm <= 0) return Array.from(values, () => 0)
  const out = new Array(values.length)
  for (let i = 0; i < values.length; i += 1) {
    const v = values[i] / norm
    if (!Number.isFinite(v)) throw new Error('local-onnx-worker: normalized value not finite')
    out[i] = v
  }
  return out
}

function extractVectors(tensor, batchSize, seqLen, attentionMask) {
  const dims = tensor.dims
  const data = tensor.data
  if (!Array.isArray(dims) || !data) {
    throw new Error('local-onnx-worker: missing output tensor dims or data')
  }
  if (dims.length === 2 && dims[0] === batchSize) {
    const hidden = dims[1]
    const vectors = new Array(batchSize)
    for (let b = 0; b < batchSize; b += 1) {
      const start = b * hidden
      vectors[b] = l2Normalize(data.subarray(start, start + hidden))
    }
    return vectors
  }
  if (dims.length === 3 && dims[0] === batchSize) {
    const outSeq = dims[1]
    const hidden = dims[2]
    const vectors = new Array(batchSize)
    for (let b = 0; b < batchSize; b += 1) {
      if (poolingMode === 'mean') {
        const pooled = new Float32Array(hidden)
        let maskCount = 0
        const maskRow = attentionMask[b]
        const effSeq = Math.min(outSeq, seqLen)
        for (let s = 0; s < effSeq; s += 1) {
          if (maskRow[s] === 0) continue
          maskCount += 1
          const offset = (b * outSeq + s) * hidden
          for (let h = 0; h < hidden; h += 1) pooled[h] += Number(data[offset + h])
        }
        if (maskCount > 0) {
          for (let h = 0; h < hidden; h += 1) pooled[h] /= maskCount
        }
        vectors[b] = l2Normalize(pooled)
      } else {
        const start = b * outSeq * hidden
        vectors[b] = l2Normalize(data.subarray(start, start + hidden))
      }
    }
    return vectors
  }
  throw new Error(`local-onnx-worker: unsupported output tensor dims ${JSON.stringify(dims)}`)
}

function validateMatrix(matrix, label, expectedRows) {
  if (!Array.isArray(matrix) || matrix.length !== expectedRows || matrix.length === 0 || matrix.length > MAX_BATCH_SIZE) {
    throw new Error(`local-onnx-worker: invalid ${label} batch size`)
  }
  let maxLen = 0
  for (const row of matrix) {
    if (!Array.isArray(row) || row.length === 0 || row.length > MAX_SEQ_LEN) {
      throw new Error(`local-onnx-worker: invalid ${label} sequence length`)
    }
    if (row.length > maxLen) maxLen = row.length
    for (const val of row) {
      if (typeof val !== 'number' || !Number.isInteger(val) || val < 0) {
        throw new Error(`local-onnx-worker: invalid ${label} token value`)
      }
    }
  }
  return maxLen
}

async function handleEmbed(request) {
  const { inputIds, attentionMask } = request
  if (!Array.isArray(inputIds) || inputIds.length === 0 || inputIds.length > MAX_BATCH_SIZE) {
    throw new Error('local-onnx-worker: invalid inputIds batch')
  }
  const batchSize = inputIds.length
  const idsLen = validateMatrix(inputIds, 'inputIds', batchSize)
  const maskLen = validateMatrix(attentionMask, 'attentionMask', batchSize)
  const seqLen = Math.max(idsLen, maskLen)

  const flatIds = new BigInt64Array(batchSize * seqLen)
  const flatMask = new BigInt64Array(batchSize * seqLen)
  const paddedMasks = new Array(batchSize)
  for (let b = 0; b < batchSize; b += 1) {
    const idRow = inputIds[b]
    const maskRow = attentionMask[b]
    const normMask = new Array(seqLen).fill(0)
    const base = b * seqLen
    for (let s = 0; s < seqLen; s += 1) {
      if (s < idRow.length) flatIds[base + s] = BigInt(idRow[s])
      if (s < maskRow.length && maskRow[s] !== 0) {
        flatMask[base + s] = 1n
        normMask[s] = 1
      }
    }
    paddedMasks[b] = normMask
  }

  const session = await getSession()
  const feeds = {
    input_ids: new ortModule.Tensor('int64', flatIds, [batchSize, seqLen]),
    attention_mask: new ortModule.Tensor('int64', flatMask, [batchSize, seqLen]),
  }
  if (Array.isArray(session.inputNames) && session.inputNames.includes('token_type_ids')) {
    feeds.token_type_ids = new ortModule.Tensor('int64', new BigInt64Array(batchSize * seqLen), [batchSize, seqLen])
  }
  const outputs = await session.run(feeds)
  const outputKey = 'last_hidden_state' in outputs
    ? 'last_hidden_state'
    : (Array.isArray(session.outputNames) && session.outputNames.length > 0 ? session.outputNames[0] : Object.keys(outputs)[0])
  const tensor = outputs[outputKey]
  return extractVectors(tensor, batchSize, seqLen, paddedMasks)
}

async function shutdownAndExit(code) {
  if (shuttingDown) return
  shuttingDown = true
  clearIdleTimer()
  try {
    rl.close()
    const currentPromise = sessionPromise
    sessionPromise = null
    if (currentPromise !== null) {
      const session = await currentPromise.catch(() => null)
      if (session !== null && typeof session.release === 'function') {
        await session.release().catch(() => undefined)
      }
    }
  } finally {
    process.exit(code)
  }
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })
let chain = Promise.resolve()

rl.on('line', (line) => {
  if (shuttingDown) return
  const trimmed = line.trim()
  if (trimmed.length === 0) return
  let parsed
  try {
    parsed = JSON.parse(trimmed)
  } catch (error) {
    process.stderr.write(`local-onnx-worker: invalid JSON line: ${error instanceof Error ? error.message : String(error)}\n`)
    return
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    process.stderr.write('local-onnx-worker: request must be a JSON object\n')
    return
  }
  const id = parsed.id
  const op = parsed.op
  clearIdleTimer()
  chain = chain.then(async () => {
    if (shuttingDown) return
    if (op === 'shutdown') {
      await new Promise((resolve) => {
        writeJsonLine({ id, ok: true }, resolve)
      })
      await shutdownAndExit(0)
      return
    }
    if (op !== 'embed') {
      writeJsonLine({ id, ok: false, error: 'unsupported-op' })
      return
    }
    activeRequests += 1
    try {
      const vectors = await handleEmbed(parsed)
      writeJsonLine({ id, ok: true, vectors })
    } catch (error) {
      writeJsonLine({ id, ok: false, error: error instanceof Error ? error.message : String(error) })
    } finally {
      activeRequests -= 1
      scheduleIdleExit()
    }
  })
})

rl.on('close', () => {
  void chain.finally(() => shutdownAndExit(0))
})

scheduleIdleExit()
