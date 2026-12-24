/** Runs the public MuPDF.js and PaddleOcrService APIs in a disposable Node process. */
import { createHash } from 'node:crypto'
import { open, readFile, realpath, stat } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, isAbsolute, join, relative, sep } from 'node:path'
import { createInterface } from 'node:readline'
import { pathToFileURL } from 'node:url'

const MAX_RENDER_EDGE = 2600
const PDF_RENDER_SCALE = 3
const PINNED_PACKAGES = [
  ['mupdf', '1.28.0'],
  ['ppu-paddle-ocr', '6.4.0'],
  ['onnxruntime-node', '1.31.1'],
  ['onnxruntime-common', '1.31.1'],
  ['ppu-ocv', '4.0.0'],
  ['@napi-rs/canvas', '1.0.6'],
  ['@techstark/opencv-js', '5.0.0-release.1'],
]
const MODELS = [
  ['ppocrv5_det.onnx', 4_826_518, ['a431985659dc921974177a95adcfbb90fd9e51989a5e04d70d0b75f597b6e61d']],
  ['ppocrv5_rec.onnx', 16_534_782, ['da72dc72ca4dc220df0dfde68c1dedc31c58d3e76a25871122e5056227d50092']],
  ['ppocrv5_dict.txt', 74_013, [
    '178927c5a931915090a1613c549b331d0efa1becfcfb73e6ad47617203ce5305',
    '9a5b0e675766282fa1042f6ff7e153b11a3433cf29c053412d27438f11af1920',
  ]],
]

class ProvisioningError extends Error {}

function sanitizeVersion(raw) {
  return typeof raw === 'string' && /^[A-Za-z0-9._+-]{1,64}$/u.test(raw) ? raw : undefined
}

const verifiedPackageCache = new Map()
const verifiedModelMetaCache = new Map()

async function inspectPackageEntry(resolver, name, expectedVersion, modulesDirectory) {
  const cacheKey = `${modulesDirectory}\0${name}\0${expectedVersion}`
  const cached = verifiedPackageCache.get(cacheKey)
  if (cached !== undefined) {
    const pkgStat = await stat(cached.packageJsonPath).catch(() => null)
    if (pkgStat !== null && pkgStat.mtimeMs === cached.mtimeMs && pkgStat.size === cached.size) {
      return { status: 'ok', entry: cached.entry, actual: expectedVersion }
    }
    verifiedPackageCache.delete(cacheKey)
  }
  try {
    const entry = await realpath(resolver.resolve(name))
    const within = relative(modulesDirectory, entry)
    if (within === '' || isAbsolute(within) || within === '..' || within.startsWith(`..${sep}`)) {
      return { status: 'missing' }
    }
    for (let directory = dirname(entry); directory !== modulesDirectory; directory = dirname(directory)) {
      const packageJsonPath = join(directory, 'package.json')
      const manifest = await readFile(packageJsonPath, 'utf8').catch(() => '{}')
      const metadata = JSON.parse(manifest)
      if (metadata.name !== name) continue
      const actual = sanitizeVersion(metadata.version)
      if (metadata.version === expectedVersion) {
        const pkgStat = await stat(packageJsonPath).catch(() => null)
        if (pkgStat !== null) {
          verifiedPackageCache.set(cacheKey, {
            entry,
            packageJsonPath,
            mtimeMs: pkgStat.mtimeMs,
            size: pkgStat.size,
          })
        }
        return { status: 'ok', entry, actual: expectedVersion }
      }
      return {
        status: 'version_mismatch',
        ...(actual === undefined ? {} : { actual }),
      }
    }
  } catch {
    return { status: 'missing' }
  }
  return { status: 'missing' }
}

async function resolveLocal(require, name, version, modulesDirectory) {
  const checked = await inspectPackageEntry(require, name, version, modulesDirectory)
  if (checked.status === 'ok' && typeof checked.entry === 'string') return checked.entry
  throw new ProvisioningError(`install ${name}@${version} in the configured runtime directory.`)
}

async function readModel(directory, [name, size, sha256Allowlist]) {
  const invalid = () => new ProvisioningError(`restore the verified ${name} in the configured model directory.`)
  const modelPath = join(directory, name)
  const file = await open(modelPath, 'r').catch(() => { throw invalid() })
  try {
    const fileStat = await file.stat()
    if (!fileStat.isFile() || fileStat.size !== size) throw invalid()
    const bytes = new Uint8Array(size)
    let position = 0
    while (position < size) {
      const { bytesRead } = await file.read(bytes, position, size - position, position)
      if (bytesRead === 0) throw invalid()
      position += bytesRead
    }
    const tail = await file.read(new Uint8Array(1), 0, 1, size)
    if (tail.bytesRead !== 0) throw invalid()
    const cachedMeta = verifiedModelMetaCache.get(modelPath)
    if (
      cachedMeta !== undefined
      && cachedMeta.size === fileStat.size
      && cachedMeta.mtimeMs === fileStat.mtimeMs
      && sha256Allowlist.includes(cachedMeta.sha256)
    ) {
      return bytes.buffer
    }
    const sha256 = createHash('sha256').update(bytes).digest('hex')
    if (!sha256Allowlist.includes(sha256)) {
      verifiedModelMetaCache.delete(modelPath)
      throw invalid()
    }
    verifiedModelMetaCache.set(modelPath, {
      size: fileStat.size,
      mtimeMs: fileStat.mtimeMs,
      sha256,
    })
    return bytes.buffer
  } finally {
    await file.close()
  }
}

async function inspectModel(directory, [name, size, sha256Allowlist]) {
  let file
  try {
    file = await open(join(directory, name), 'r')
  } catch (error) {
    const missing = error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT'
    return { status: missing ? 'missing' : 'corrupt' }
  }
  try {
    const stat = await file.stat()
    if (!stat.isFile() || stat.size !== size) return { status: 'corrupt' }
    const bytes = new Uint8Array(size)
    let position = 0
    while (position < size) {
      const { bytesRead } = await file.read(bytes, position, size - position, position)
      if (bytesRead === 0) return { status: 'corrupt' }
      position += bytesRead
    }
    const tail = await file.read(new Uint8Array(1), 0, 1, size)
    if (tail.bytesRead !== 0 || !sha256Allowlist.includes(createHash('sha256').update(bytes).digest('hex'))) {
      return { status: 'corrupt' }
    }
    return { status: 'ok', buffer: bytes.buffer }
  } catch {
    return { status: 'corrupt' }
  } finally {
    await file.close().catch(() => {})
  }
}

async function diagnose({ runtimeDirectory, modelDirectory }) {
  const items = []
  const modulesDirectory = await realpath(join(runtimeDirectory, 'node_modules')).catch(() => null)
  const modelsRealDirectory = await realpath(modelDirectory).catch(() => null)

  let mupdfEntry
  let paddleEntry
  if (modulesDirectory === null) {
    for (const [name, expected] of PINNED_PACKAGES) {
      items.push({ name, kind: 'package', expected, status: 'missing' })
    }
  } else {
    const rootRequire = createRequire(join(runtimeDirectory, 'package.json'))
    const mupdfCheck = await inspectPackageEntry(rootRequire, 'mupdf', '1.28.0', modulesDirectory)
    const paddleCheck = await inspectPackageEntry(rootRequire, 'ppu-paddle-ocr', '6.4.0', modulesDirectory)
    mupdfEntry = mupdfCheck.entry
    paddleEntry = paddleCheck.entry

    const paddleRequire = typeof paddleEntry === 'string' ? createRequire(paddleEntry) : rootRequire
    const onnxCheck = await inspectPackageEntry(paddleRequire, 'onnxruntime-node', '1.31.1', modulesDirectory)
    const ocvCheck = await inspectPackageEntry(paddleRequire, 'ppu-ocv', '4.0.0', modulesDirectory)
    const onnxRequire = typeof onnxCheck.entry === 'string' ? createRequire(onnxCheck.entry) : paddleRequire
    const ocvRequire = typeof ocvCheck.entry === 'string' ? createRequire(ocvCheck.entry) : paddleRequire

    const [onnxCommonCheck, canvasCheck, opencvCheck] = await Promise.all([
      inspectPackageEntry(onnxRequire, 'onnxruntime-common', '1.31.1', modulesDirectory),
      inspectPackageEntry(ocvRequire, '@napi-rs/canvas', '1.0.6', modulesDirectory),
      inspectPackageEntry(ocvRequire, '@techstark/opencv-js', '5.0.0-release.1', modulesDirectory),
    ])

    const checks = [mupdfCheck, paddleCheck, onnxCheck, onnxCommonCheck, ocvCheck, canvasCheck, opencvCheck]
    PINNED_PACKAGES.forEach(([name, expected], idx) => {
      const outcome = checks[idx] ?? { status: 'missing' }
      items.push({
        name,
        kind: 'package',
        expected,
        status: outcome.status,
        ...(typeof outcome.actual === 'string' ? { actual: outcome.actual } : {}),
      })
    })
  }

  const modelBuffers = []
  if (modelsRealDirectory === null) {
    for (const [name, size] of MODELS) {
      items.push({ name, kind: 'model', expected: `${size} bytes`, status: 'missing' })
    }
  } else {
    const modelChecks = await Promise.all(MODELS.map(model => inspectModel(modelsRealDirectory, model)))
    MODELS.forEach(([name, size], idx) => {
      const outcome = modelChecks[idx] ?? { status: 'missing' }
      items.push({ name, kind: 'model', expected: `${size} bytes`, status: outcome.status })
      if (outcome.status === 'ok' && outcome.buffer !== undefined) {
        modelBuffers.push(outcome.buffer)
      }
    })
  }

  const allPrereqsOk = items.every(item => item.status === 'ok')
    && typeof mupdfEntry === 'string'
    && typeof paddleEntry === 'string'
    && modelBuffers.length === 3

  if (!allPrereqsOk) {
    items.push({ name: 'PaddleOcrService', kind: 'engine', expected: 'cpu', status: 'skipped' })
    return {
      ready: false,
      items,
      ...(modulesDirectory === null
        ? { failureReason: 'runtime_missing' }
        : modelsRealDirectory === null
          ? { failureReason: 'model_dir_missing' }
          : {}),
    }
  }

  try {
    await import(pathToFileURL(mupdfEntry).href)
    const { PaddleOcrService } = await import(pathToFileURL(paddleEntry).href)
    const [detection, recognition, charactersDictionary] = modelBuffers
    const service = new PaddleOcrService({
      model: { detection, recognition, charactersDictionary },
      session: { executionProviders: ['cpu'], interOpNumThreads: 1, intraOpNumThreads: 2 },
    })
    try {
      await service.initialize()
    } finally {
      await service.destroy()
    }
    items.push({ name: 'PaddleOcrService', kind: 'engine', expected: 'cpu', status: 'ok' })
    return { ready: true, items }
  } catch {
    items.push({ name: 'PaddleOcrService', kind: 'engine', expected: 'cpu', status: 'failed' })
    return { ready: false, items, failureReason: 'engine_init_failed' }
  }
}

function renderPage(mupdf, document, pageNumber) {
  const page = document.loadPage(pageNumber - 1)
  try {
    const [left, top, right, bottom] = page.getBounds()
    const edge = Math.max(right - left, bottom - top)
    if (!Number.isFinite(edge) || right <= left || bottom <= top) throw new Error('Invalid PDF page bounds.')
    // Leave room for pixel rounding when translating a non-zero page origin.
    const scale = Math.min(PDF_RENDER_SCALE, (MAX_RENDER_EDGE - 2) / edge)
    const pixmap = page.toPixmap(mupdf.Matrix.scale(scale, scale), mupdf.ColorSpace.DeviceRGB, false)
    try {
      const png = pixmap.asPNG()
      return png.buffer.slice(png.byteOffset, png.byteOffset + png.byteLength)
    } finally {
      pixmap.destroy()
    }
  } finally {
    page.destroy()
  }
}

const MAX_PNG_BYTES = 20 * 1024 * 1024
const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]

function hasPngSignature(bytes) {
  if (!bytes || bytes.byteLength < PNG_MAGIC.length) return false
  for (let i = 0; i < PNG_MAGIC.length; i += 1) {
    if (bytes[i] !== PNG_MAGIC[i]) return false
  }
  return true
}

function resolveBundledDirectoriesFromEnv(sourceEnv = process.env) {
  const rawRoot = sourceEnv.AVENLO_BUNDLED_OCR_DIR
  if (typeof rawRoot !== 'string' || /[\r\n\t\0]/u.test(rawRoot)) return undefined
  const root = rawRoot.trim()
  if (root.length === 0 || !isAbsolute(root)) return undefined
  return {
    runtimeDirectory: join(root, 'runtime'),
    modelDirectory: join(root, 'models'),
  }
}

function resolvePngOcrDirectories(request) {
  const reqRuntime = typeof request.runtimeDirectory === 'string' && request.runtimeDirectory.trim().length > 0
    ? request.runtimeDirectory.trim()
    : undefined
  const reqModel = typeof request.modelDirectory === 'string' && request.modelDirectory.trim().length > 0
    ? request.modelDirectory.trim()
    : undefined
  if (reqRuntime !== undefined && reqModel !== undefined) {
    return { runtimeDirectory: reqRuntime, modelDirectory: reqModel }
  }
  const bundled = resolveBundledDirectoriesFromEnv()
  if (bundled !== undefined) {
    return {
      runtimeDirectory: reqRuntime ?? bundled.runtimeDirectory,
      modelDirectory: reqModel ?? bundled.modelDirectory,
    }
  }
  throw new ProvisioningError('AVENLO_BUNDLED_OCR_DIR or runtime/model directories are missing.')
}

function decodePngPayload(request) {
  let bytes
  if (typeof request.pngBase64 === 'string' && request.pngBase64.trim().length > 0) {
    const clean = request.pngBase64.replace(/\s+/gu, '')
    if (!/^[A-Za-z0-9+/]+=*$/u.test(clean)) {
      throw new Error('Invalid base64 PNG payload.')
    }
    bytes = Buffer.from(clean, 'base64')
  } else if (request.bytes instanceof Uint8Array) {
    bytes = request.bytes
  } else if (
    request.bytes
    && typeof request.bytes === 'object'
    && request.bytes.type === 'Buffer'
    && Array.isArray(request.bytes.data)
  ) {
    bytes = Uint8Array.from(request.bytes.data)
  } else if (typeof request.bytes === 'string' && request.bytes.trim().length > 0) {
    bytes = Buffer.from(request.bytes.replace(/\s+/gu, ''), 'base64')
  } else {
    throw new Error('Missing PNG payload.')
  }
  if (bytes.byteLength === 0 || bytes.byteLength > MAX_PNG_BYTES) {
    throw new Error('PNG payload size is out of bounds.')
  }
  if (!hasPngSignature(bytes)) {
    throw new Error('Payload is not a valid PNG image.')
  }
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)
}

function normalizeOcrBox(rawBox) {
  if (!rawBox || typeof rawBox !== 'object') {
    return { x: 0, y: 0, w: 0, h: 0 }
  }
  if (Array.isArray(rawBox) && rawBox.length > 0) {
    let minX = Number.POSITIVE_INFINITY
    let minY = Number.POSITIVE_INFINITY
    let maxX = Number.NEGATIVE_INFINITY
    let maxY = Number.NEGATIVE_INFINITY
    for (const pt of rawBox) {
      const px = Array.isArray(pt) ? pt[0] : pt?.x
      const py = Array.isArray(pt) ? pt[1] : pt?.y
      if (typeof px === 'number' && Number.isFinite(px) && typeof py === 'number' && Number.isFinite(py)) {
        if (px < minX) minX = px
        if (py < minY) minY = py
        if (px > maxX) maxX = px
        if (py > maxY) maxY = py
      }
    }
    if (Number.isFinite(minX) && Number.isFinite(minY) && Number.isFinite(maxX) && Number.isFinite(maxY)) {
      return {
        x: Math.round(minX),
        y: Math.round(minY),
        w: Math.max(0, Math.round(maxX - minX)),
        h: Math.max(0, Math.round(maxY - minY)),
      }
    }
    return { x: 0, y: 0, w: 0, h: 0 }
  }
  const x = typeof rawBox.x === 'number' && Number.isFinite(rawBox.x) ? Math.round(rawBox.x) : 0
  const y = typeof rawBox.y === 'number' && Number.isFinite(rawBox.y) ? Math.round(rawBox.y) : 0
  const rawW = rawBox.width ?? rawBox.w
  const rawH = rawBox.height ?? rawBox.h
  const w = typeof rawW === 'number' && Number.isFinite(rawW) ? Math.max(0, Math.round(rawW)) : 0
  const h = typeof rawH === 'number' && Number.isFinite(rawH) ? Math.max(0, Math.round(rawH)) : 0
  return { x, y, w, h }
}

function mergeOcrBoxes(boxes) {
  let minX = Number.POSITIVE_INFINITY
  let minY = Number.POSITIVE_INFINITY
  let maxX = Number.NEGATIVE_INFINITY
  let maxY = Number.NEGATIVE_INFINITY
  for (const box of boxes) {
    if (box.w <= 0 || box.h <= 0) continue
    if (box.x < minX) minX = box.x
    if (box.y < minY) minY = box.y
    if (box.x + box.w > maxX) maxX = box.x + box.w
    if (box.y + box.h > maxY) maxY = box.y + box.h
  }
  if (!Number.isFinite(minX) || !Number.isFinite(minY)) {
    return { x: 0, y: 0, w: 0, h: 0 }
  }
  return {
    x: Math.round(minX),
    y: Math.round(minY),
    w: Math.max(0, Math.round(maxX - minX)),
    h: Math.max(0, Math.round(maxY - minY)),
  }
}

function extractPaddleLines(recognized) {
  const lines = []
  const rawLines = Array.isArray(recognized?.lines)
    ? recognized.lines
    : (Array.isArray(recognized?.results) ? recognized.results : [])

  for (const entry of rawLines) {
    if (Array.isArray(entry)) {
      const parts = []
      const boxes = []
      let confSum = 0
      let confCount = 0
      for (const item of entry) {
        if (!item || typeof item !== 'object') continue
        const text = typeof item.text === 'string' ? item.text.trim() : ''
        if (text.length > 0) parts.push(text)
        boxes.push(normalizeOcrBox(item.box ?? item.bbox ?? item.bounds))
        const conf = typeof item.confidence === 'number'
          ? item.confidence
          : (typeof item.score === 'number' ? item.score : undefined)
        if (conf !== undefined && Number.isFinite(conf)) {
          confSum += conf
          confCount += 1
        }
      }
      const joined = parts.join(' ').trim()
      if (joined.length === 0) continue
      lines.push({
        text: joined,
        bounds: mergeOcrBoxes(boxes),
        ...(confCount > 0 ? { confidence: Math.round((confSum / confCount) * 1000) / 1000 } : {}),
      })
      continue
    }

    if (entry && typeof entry === 'object') {
      const text = typeof entry.text === 'string' ? entry.text.trim() : ''
      if (text.length === 0) continue
      const bounds = normalizeOcrBox(entry.box ?? entry.bbox ?? entry.bounds)
      const conf = typeof entry.confidence === 'number'
        ? entry.confidence
        : (typeof entry.score === 'number' ? entry.score : undefined)
      lines.push({
        text,
        bounds,
        ...(conf !== undefined && Number.isFinite(conf) ? { confidence: Math.round(conf * 1000) / 1000 } : {}),
      })
    }
  }

  const rawText = typeof recognized?.text === 'string' ? recognized.text.trim() : ''
  const fullText = rawText.length > 0 ? rawText : lines.map(line => line.text).join('\n')
  if (lines.length === 0 && fullText.length > 0) {
    for (const rawLine of fullText.split(/\r?\n/u)) {
      const trimmed = rawLine.trim()
      if (trimmed.length > 0) {
        lines.push({ text: trimmed, bounds: { x: 0, y: 0, w: 0, h: 0 } })
      }
    }
  }
  return { fullText, lines }
}

async function verifyAndLoadRuntime(runtimeDirectory, options = {}) {
  const requireMupdf = options.requireMupdf !== false
  const modulesDirectory = await realpath(join(runtimeDirectory, 'node_modules')).catch(() => {
    throw new ProvisioningError('provision the pinned packages in node_modules inside the configured runtime directory.')
  })
  const require = createRequire(join(runtimeDirectory, 'package.json'))
  const mupdfEntry = requireMupdf
    ? await resolveLocal(require, 'mupdf', '1.28.0', modulesDirectory)
    : undefined
  const paddleEntry = await resolveLocal(require, 'ppu-paddle-ocr', '6.4.0', modulesDirectory)
  const paddleRequire = createRequire(paddleEntry)
  const onnxEntry = await resolveLocal(paddleRequire, 'onnxruntime-node', '1.31.1', modulesDirectory)
  const ocvEntry = await resolveLocal(paddleRequire, 'ppu-ocv', '4.0.0', modulesDirectory)
  const ocvRequire = createRequire(ocvEntry)
  await Promise.all([
    resolveLocal(createRequire(onnxEntry), 'onnxruntime-common', '1.31.1', modulesDirectory),
    resolveLocal(ocvRequire, '@napi-rs/canvas', '1.0.6', modulesDirectory),
    resolveLocal(ocvRequire, '@techstark/opencv-js', '5.0.0-release.1', modulesDirectory),
  ])
  const mupdf = mupdfEntry !== undefined ? await import(pathToFileURL(mupdfEntry).href) : null
  return { mupdf, paddleEntry }
}

async function createInitializedPaddleService(paddleEntry, modelDirectory) {
  const [detection, recognition, charactersDictionary] = await Promise.all(MODELS.map(model => readModel(modelDirectory, model)))
  const { PaddleOcrService } = await import(pathToFileURL(paddleEntry).href).catch(() => {
    throw new ProvisioningError('verify the ONNX and canvas native bindings in the configured runtime directory.')
  })
  const service = new PaddleOcrService({
    model: { detection, recognition, charactersDictionary },
    session: { executionProviders: ['cpu'], interOpNumThreads: 1, intraOpNumThreads: 2 },
  })
  try {
    await service.initialize()
  } catch (error) {
    await service.destroy().catch(() => {})
    throw error
  }
  return service
}

async function recognizeDocumentWithService(mupdf, service, { bytes, pages, maxPageChars, maxTextBytes }) {
  const document = mupdf.Document.openDocument(bytes, 'application/pdf')
  try {
    const count = document.countPages()
    if (pages.some(page => page > count)) throw new Error('Requested page is outside the PDF.')
    const results = []
    let remaining = maxTextBytes
    for (const page of pages) {
      const image = renderPage(mupdf, document, page)
      const recognized = await service.recognize(image, { noCache: true })
      const text = recognized.text.trim()
      if (text.length === 0 || text.length > maxPageChars) continue
      const size = Buffer.byteLength(text)
      if (size > remaining) continue
      remaining -= size
      results.push({ page, text })
    }
    return results
  } finally {
    document.destroy()
  }
}

async function recognize({ runtimeDirectory, modelDirectory, bytes, pages, maxPageChars, maxTextBytes }) {
  const { mupdf, paddleEntry } = await verifyAndLoadRuntime(runtimeDirectory)
  const document = mupdf.Document.openDocument(bytes, 'application/pdf')
  try {
    const count = document.countPages()
    if (pages.some(page => page > count)) throw new Error('Requested page is outside the PDF.')
    const service = await createInitializedPaddleService(paddleEntry, modelDirectory)
    try {
      const results = []
      let remaining = maxTextBytes
      for (const page of pages) {
        const image = renderPage(mupdf, document, page)
        const recognized = await service.recognize(image, { noCache: true })
        const text = recognized.text.trim()
        if (text.length === 0 || text.length > maxPageChars) continue
        const size = Buffer.byteLength(text)
        if (size > remaining) continue
        remaining -= size
        results.push({ page, text })
      }
      return results
    } finally {
      await service.destroy()
    }
  } finally {
    document.destroy()
  }
}

function sendIpcMessage(payload) {
  return new Promise((resolve) => {
    if (typeof process.send !== 'function' || !process.connected) {
      resolve(false)
      return
    }
    try {
      process.send(payload, (error) => { resolve(!error) })
    } catch {
      resolve(false)
    }
  })
}

if (process.argv.includes('--persistent')) {
  const MAX_QUEUED_PDF_REQUESTS = 16
  let cachedEngine = null
  let shuttingDown = false
  let closeRequested = false
  let drainingQueue = false
  const pendingRequests = []
  const inFlightReplies = new Set()
  const trackReply = (promise) => {
    const wrapped = Promise.resolve(promise).catch(() => false)
    inFlightReplies.add(wrapped)
    void wrapped.finally(() => { inFlightReplies.delete(wrapped) })
    return wrapped
  }

  const destroyCachedEngine = async () => {
    const current = cachedEngine
    cachedEngine = null
    if (current !== null) {
      await current.service.destroy().catch(() => {})
    }
  }

  const ensurePersistentEngine = async (runtimeDirectory, modelDirectory, options = {}) => {
    const requireMupdf = options.requireMupdf !== false
    if (
      cachedEngine !== null
      && cachedEngine.runtimeDirectory === runtimeDirectory
      && cachedEngine.modelDirectory === modelDirectory
    ) {
      if (!requireMupdf || cachedEngine.mupdf !== null) {
        return cachedEngine
      }
      const { mupdf } = await verifyAndLoadRuntime(runtimeDirectory, { requireMupdf: true })
      if (shuttingDown) throw new Error('Worker is shutting down.')
      cachedEngine.mupdf = mupdf
      return cachedEngine
    }
    await destroyCachedEngine()
    const { mupdf, paddleEntry } = await verifyAndLoadRuntime(runtimeDirectory, { requireMupdf })
    if (shuttingDown) throw new Error('Worker is shutting down.')
    const service = await createInitializedPaddleService(paddleEntry, modelDirectory)
    if (shuttingDown) {
      await service.destroy().catch(() => {})
      throw new Error('Worker is shutting down.')
    }
    cachedEngine = { runtimeDirectory, modelDirectory, mupdf, service }
    return cachedEngine
  }

  const shutdownPersistentWorker = async (exitCode) => {
    if (shuttingDown) return
    shuttingDown = true
    await Promise.allSettled([...inFlightReplies])
    await destroyCachedEngine()
    process.exit(exitCode)
  }

  const handlePersistentRequest = async (request, replyFn) => {
    if (shuttingDown || !request || typeof request !== 'object') return
    if (request.op === 'shutdown') {
      await shutdownPersistentWorker(0)
      return
    }
    if (request.op === 'recognize_png') {
      const { id } = request
      let pngBuffer
      try {
        pngBuffer = decodePngPayload(request)
      } catch (error) {
        if (!shuttingDown) {
          await replyFn({
            id,
            ok: false,
            reason: 'invalid_png',
            failure: error instanceof Error ? error.message : 'Invalid PNG payload.',
          })
        }
        return
      }
      try {
        const { runtimeDirectory, modelDirectory } = resolvePngOcrDirectories(request)
        const engine = await ensurePersistentEngine(runtimeDirectory, modelDirectory, { requireMupdf: false })
        const recognized = await engine.service.recognize(pngBuffer, { noCache: true })
        const extracted = extractPaddleLines(recognized)
        if (!shuttingDown) {
          await replyFn({
            id,
            ok: true,
            fullText: extracted.fullText,
            lines: extracted.lines,
          })
        }
      } catch (error) {
        if (!shuttingDown) {
          const isMissing = error instanceof ProvisioningError
          await replyFn({
            id,
            ok: false,
            reason: isMissing ? 'ocr_runtime_missing' : 'ocr_recognition_failed',
            failure: isMissing ? error.message : 'PNG recognition failed.',
            ...(cachedEngine === null ? { engineUninitialized: true } : {}),
          })
        }
      }
      return
    }
    if (request.op !== 'recognize') return
    const { id, runtimeDirectory, modelDirectory, bytes, pages, maxPageChars, maxTextBytes } = request
    try {
      const engine = await ensurePersistentEngine(runtimeDirectory, modelDirectory, { requireMupdf: true })
      const results = await recognizeDocumentWithService(engine.mupdf, engine.service, {
        bytes,
        pages,
        maxPageChars,
        maxTextBytes,
      })
      if (!shuttingDown) {
        await replyFn({ id, ok: true, pages: results })
      }
    } catch (error) {
      if (!shuttingDown) {
        const failure = error instanceof ProvisioningError
          ? error.message
          : (error instanceof Error && error.message === 'Requested page is outside the PDF.'
              ? error.message
              : 'PDF recognition failed.')
        await replyFn({
          id,
          ok: false,
          failure,
          ...(cachedEngine === null ? { engineUninitialized: true } : {}),
        })
      }
    }
  }

  const sendNdjsonMessage = (payload) => {
    return new Promise((resolve) => {
      try {
        process.stdout.write(`${JSON.stringify(payload)}\n`, () => { resolve(true) })
      } catch {
        resolve(false)
      }
    })
  }

  const drainRequestQueue = async () => {
    if (drainingQueue) return
    drainingQueue = true
    try {
      while (pendingRequests.length > 0 && !shuttingDown) {
        const next = pendingRequests.shift()
        if (!next) continue
        await handlePersistentRequest(next.request, next.replyFn)
      }
      if (closeRequested && !shuttingDown) {
        await shutdownPersistentWorker(0)
      }
    } finally {
      drainingQueue = false
    }
  }

  const enqueuePersistentRequest = (request, replyFn) => {
    if (shuttingDown || !request || typeof request !== 'object') return
    if (request.op === 'shutdown') {
      const dropped = pendingRequests.splice(0, pendingRequests.length)
      for (const item of dropped) {
        if (item.request && typeof item.request.id === 'string') {
          trackReply(item.replyFn({
            id: item.request.id,
            ok: false,
            reason: 'ocr_worker_disposed',
            failure: 'OCR worker is shutting down.',
          }))
        }
      }
      pendingRequests.push({ request, replyFn })
      void drainRequestQueue()
      return
    }
    if (request.op === 'recognize_png') {
      for (let i = pendingRequests.length - 1; i >= 0; i -= 1) {
        const existing = pendingRequests[i]
        if (existing?.request?.op === 'recognize_png') {
          pendingRequests.splice(i, 1)
          if (typeof existing.request.id === 'string') {
            trackReply(existing.replyFn({ id: existing.request.id, ok: false, reason: 'ocr_superseded' }))
          }
        }
      }
      pendingRequests.push({ request, replyFn })
      void drainRequestQueue()
      return
    }
    if (request.op === 'recognize') {
      let queuedPdf = 0
      for (const item of pendingRequests) {
        if (item?.request?.op === 'recognize') queuedPdf += 1
      }
      if (queuedPdf >= MAX_QUEUED_PDF_REQUESTS) {
        if (typeof request.id === 'string') {
          trackReply(replyFn({
            id: request.id,
            ok: false,
            reason: 'ocr_queue_full',
            failure: 'OCR worker queue is full.',
          }))
        }
        return
      }
      pendingRequests.push({ request, replyFn })
      void drainRequestQueue()
    }
  }

  const requestCloseOnDrain = () => {
    closeRequested = true
    void drainRequestQueue()
  }

  if (typeof process.send === 'function') {
    process.once('disconnect', requestCloseOnDrain)
    process.on('message', (request) => {
      enqueuePersistentRequest(request, sendIpcMessage)
    })
  }

  if (typeof process.send !== 'function' || process.argv.includes('--ndjson')) {
    const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })
    rl.on('line', (line) => {
      const trimmed = line.trim()
      if (trimmed.length === 0) return
      let parsed
      try {
        parsed = JSON.parse(trimmed)
      } catch {
        return
      }
      enqueuePersistentRequest(parsed, sendNdjsonMessage)
    })
    rl.once('close', requestCloseOnDrain)
  }
} else {
  process.once('disconnect', () => { process.exit(1) })
  process.once('message', async (request) => {
    try {
      if (request && typeof request === 'object' && (request.mode === 'diagnose' || request.kind === 'diagnose')) {
        const report = await diagnose(request)
        process.send(report, error => { process.exit(error ? 1 : 0) })
        return
      }
      const response = await recognize(request)
      process.send(response, error => { process.exit(error ? 1 : 0) })
    } catch (error) {
      if (!(error instanceof ProvisioningError)) process.exit(1)
      process.send({ failure: error.message }, sendError => { process.exit(sendError ? 1 : 0) })
    }
  })
}
