/** Runs the public MuPDF.js and PaddleOcrService APIs in a disposable Node process. */
import { createHash } from 'node:crypto'
import { open, readFile, realpath } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, isAbsolute, join, relative, sep } from 'node:path'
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

async function inspectPackageEntry(resolver, name, expectedVersion, modulesDirectory) {
  try {
    const entry = await realpath(resolver.resolve(name))
    const within = relative(modulesDirectory, entry)
    if (within === '' || isAbsolute(within) || within === '..' || within.startsWith(`..${sep}`)) {
      return { status: 'missing' }
    }
    for (let directory = dirname(entry); directory !== modulesDirectory; directory = dirname(directory)) {
      const manifest = await readFile(join(directory, 'package.json'), 'utf8').catch(() => '{}')
      const metadata = JSON.parse(manifest)
      if (metadata.name !== name) continue
      const actual = sanitizeVersion(metadata.version)
      if (metadata.version === expectedVersion) {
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
  const file = await open(join(directory, name), 'r').catch(() => { throw invalid() })
  try {
    const stat = await file.stat()
    if (!stat.isFile() || stat.size !== size) throw invalid()
    const bytes = new Uint8Array(size)
    let position = 0
    while (position < size) {
      const { bytesRead } = await file.read(bytes, position, size - position, position)
      if (bytesRead === 0) throw invalid()
      position += bytesRead
    }
    const tail = await file.read(new Uint8Array(1), 0, 1, size)
    if (tail.bytesRead !== 0 || !sha256Allowlist.includes(createHash('sha256').update(bytes).digest('hex'))) throw invalid()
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

async function verifyAndLoadRuntime(runtimeDirectory) {
  const modulesDirectory = await realpath(join(runtimeDirectory, 'node_modules')).catch(() => {
    throw new ProvisioningError('provision the pinned packages in node_modules inside the configured runtime directory.')
  })
  const require = createRequire(join(runtimeDirectory, 'package.json'))
  const mupdfEntry = await resolveLocal(require, 'mupdf', '1.28.0', modulesDirectory)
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
  const mupdf = await import(pathToFileURL(mupdfEntry).href)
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
  let cachedEngine = null
  let shuttingDown = false
  let requestQueue = Promise.resolve()

  const destroyCachedEngine = async () => {
    const current = cachedEngine
    cachedEngine = null
    if (current !== null) {
      await current.service.destroy().catch(() => {})
    }
  }

  const ensurePersistentEngine = async (runtimeDirectory, modelDirectory) => {
    if (
      cachedEngine !== null
      && cachedEngine.runtimeDirectory === runtimeDirectory
      && cachedEngine.modelDirectory === modelDirectory
    ) {
      return cachedEngine
    }
    await destroyCachedEngine()
    const { mupdf, paddleEntry } = await verifyAndLoadRuntime(runtimeDirectory)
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
    await destroyCachedEngine()
    process.exit(exitCode)
  }

  process.once('disconnect', () => {
    requestQueue = requestQueue.then(
      () => shutdownPersistentWorker(0),
      () => shutdownPersistentWorker(0),
    )
  })

  process.on('message', (request) => {
    requestQueue = requestQueue.then(async () => {
      if (shuttingDown || !request || typeof request !== 'object') return
      if (request.op === 'shutdown') {
        await shutdownPersistentWorker(0)
        return
      }
      if (request.op !== 'recognize') return
      const { id, runtimeDirectory, modelDirectory, bytes, pages, maxPageChars, maxTextBytes } = request
      try {
        const engine = await ensurePersistentEngine(runtimeDirectory, modelDirectory)
        const results = await recognizeDocumentWithService(engine.mupdf, engine.service, {
          bytes,
          pages,
          maxPageChars,
          maxTextBytes,
        })
        if (!shuttingDown) {
          await sendIpcMessage({ id, ok: true, pages: results })
        }
      } catch (error) {
        if (!shuttingDown) {
          const failure = error instanceof ProvisioningError
            ? error.message
            : (error instanceof Error && error.message === 'Requested page is outside the PDF.'
                ? error.message
                : 'PDF recognition failed.')
          await sendIpcMessage({
            id,
            ok: false,
            failure,
            ...(cachedEngine === null ? { engineUninitialized: true } : {}),
          })
        }
      }
    })
  })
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
