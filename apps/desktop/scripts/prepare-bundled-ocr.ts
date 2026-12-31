/** Prepare, verify, and bundle the pinned win-x64 PP-OCRv5 runtime and models into Desktop runtime resources. */

import { execFileSync, spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import {
  cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync,
} from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import yaml from 'js-yaml'
import { resolveDesktopTargetBuildPaths } from './desktop-build-paths.mjs'
import { windowsRuntimeCode } from './windows-runtime-signature.mjs'

/** Options accepted by {@link prepareBundledOcr}. */
export interface PrepareBundledOcrOptions {
  /** Target platform identifier; bundled OCR is provisioned only for `win-x64`. */
  readonly target: 'win-x64'
  /** Target Desktop `runtime` resource root receiving `ocr/{runtime,models}`. */
  readonly runtimeRoot: string
  /** Shared persistent cache root (`BUILD_PATHS.downloads`) for downloaded packages and models. */
  readonly downloadsRoot: string
  /** Optional model download timeout override in milliseconds. */
  readonly timeoutMs?: number
  /** Provision pinned `bge-small-zh-v1.5` INT8 ONNX + vocab assets (defaults to `true` unless `AVENLO_BUNDLE_EMBEDDING=0|false`). */
  readonly includeEmbedding?: boolean
}

/** Pinned downloadable embedding model artifact definition awaiting or carrying integrity locks. */
export interface PinnedEmbeddingArtifact {
  /** Filename saved under `<modelsDest>/bge-small-zh-v1.5/`. */
  readonly filename: string
  /** Exact expected byte size, or `null` while integrity pin is pending. */
  readonly size: number | null
  /** Expected lowercase 64-hex SHA-256 digest, or `null` while integrity pin is pending. */
  readonly sha256: string | null
  /** Ordered download URLs (primary upstream followed by mirror fallbacks). */
  readonly urls: readonly string[]
}

/** Options accepted by {@link prepareBundledEmbeddingModels}. */
export interface PrepareBundledEmbeddingOptions {
  /** Shared persistent cache root (`BUILD_PATHS.downloads`). */
  readonly downloadsRoot: string
  /** Target `<runtimeRoot>/ocr/models` directory; artifacts copy into `bge-small-zh-v1.5/`. */
  readonly modelsDest: string
  /** Optional per-file download timeout in milliseconds. */
  readonly timeoutMs?: number
  /** Explicitly enable or disable provisioning (defaults to `true` unless `AVENLO_BUNDLE_EMBEDDING=0|false`). */
  readonly enabled?: boolean
  /** Optional pinned artifact specs overriding {@link EMBEDDING_MODEL_SPECS}. */
  readonly artifacts?: readonly PinnedEmbeddingArtifact[]
}

/** Pinned `BAAI/bge-small-zh-v1.5` INT8 ONNX + WordPiece vocab specs with `hf-mirror.com` fallback. */
export const EMBEDDING_MODEL_SPECS: readonly PinnedEmbeddingArtifact[] = [
  {
    filename: 'bge-small-zh-v1.5-int8.onnx',
    size: 24_010_842,
    sha256: '15b717c382bcb518ba457b93ea6850ede7f4f1cd8937454aa06972366cd19bcc',
    urls: [
      'https://huggingface.co/Xenova/bge-small-zh-v1.5/resolve/main/onnx/model_quantized.onnx',
      'https://hf-mirror.com/Xenova/bge-small-zh-v1.5/resolve/main/onnx/model_quantized.onnx',
    ],
  },
  {
    filename: 'bge-small-zh-v1.5-vocab.txt',
    size: 109_540,
    sha256: '45bbac6b341c319adc98a532532882e91a9cefc0329aa57bac9ae761c27b291c',
    urls: [
      'https://huggingface.co/BAAI/bge-small-zh-v1.5/resolve/main/vocab.txt',
      'https://hf-mirror.com/BAAI/bge-small-zh-v1.5/resolve/main/vocab.txt',
    ],
  },
]

const PINNED_PACKAGES: Readonly<Record<string, string>> = {
  'mupdf': '1.28.0',
  'ppu-paddle-ocr': '6.4.0',
  'onnxruntime-node': '1.31.1',
  'onnxruntime-common': '1.31.1',
  'ppu-ocv': '4.0.0',
  '@napi-rs/canvas': '1.0.6',
  '@techstark/opencv-js': '5.0.0-release.1',
}

const PINNED_MODELS = {
  det: {
    filename: 'ppocrv5_det.onnx',
    size: 4_826_518,
    sha256: 'a431985659dc921974177a95adcfbb90fd9e51989a5e04d70d0b75f597b6e61d',
    urls: [
      'https://huggingface.co/PaddlePaddle/PP-OCRv5_mobile_det_onnx/resolve/e6f4fa85f00e168c862bc462aebca69eef9b3d3d/inference.onnx',
      'https://hf-mirror.com/PaddlePaddle/PP-OCRv5_mobile_det_onnx/resolve/e6f4fa85f00e168c862bc462aebca69eef9b3d3d/inference.onnx',
    ],
  },
  rec: {
    filename: 'ppocrv5_rec.onnx',
    size: 16_534_782,
    sha256: 'da72dc72ca4dc220df0dfde68c1dedc31c58d3e76a25871122e5056227d50092',
    urls: [
      'https://huggingface.co/PaddlePaddle/PP-OCRv5_mobile_rec_onnx/resolve/ed152b8b495f84de93cda5709d768548a9127622/inference.onnx',
      'https://hf-mirror.com/PaddlePaddle/PP-OCRv5_mobile_rec_onnx/resolve/ed152b8b495f84de93cda5709d768548a9127622/inference.onnx',
    ],
  },
  dict: {
    filename: 'ppocrv5_dict.txt',
    size: 74_013,
    sha256: '9a5b0e675766282fa1042f6ff7e153b11a3433cf29c053412d27438f11af1920',
    sourceYamlUrls: [
      'https://huggingface.co/PaddlePaddle/PP-OCRv5_mobile_rec_onnx/resolve/ed152b8b495f84de93cda5709d768548a9127622/inference.yml',
      'https://hf-mirror.com/PaddlePaddle/PP-OCRv5_mobile_rec_onnx/resolve/ed152b8b495f84de93cda5709d768548a9127622/inference.yml',
    ],
  },
} as const

const OCR_WORKER_SCRIPT = fileURLToPath(
  new URL('../../../packages/avenlo/knowledge/assets/local-pdf-ocr.mjs', import.meta.url),
)

function sha256Hex(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex')
}

function resolveNpmCli(): string {
  const besideNode = join(dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js')
  if (existsSync(besideNode)) return besideNode
  if (process.platform === 'win32') {
    const found = execFileSync('where.exe', ['npm'], { encoding: 'utf8', windowsHide: true })
      .split(/\r?\n/u)
      .map(line => line.trim())
      .find(line => line.length > 0)
    if (found !== undefined) {
      const candidate = join(dirname(found), 'node_modules', 'npm', 'bin', 'npm-cli.js')
      if (existsSync(candidate)) return candidate
    }
  }
  throw new Error('bundled ocr: could not locate npm-cli.js alongside Node installation')
}

function assertNoSymlinks(directory: string): void {
  const rootStat = lstatSync(directory)
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new Error(`bundled ocr: expected real directory, found link or non-directory at ${directory}`)
  }
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const full = join(directory, entry.name)
    if (entry.isSymbolicLink()) {
      throw new Error(`bundled ocr: symbolic link is not allowed in packaged Windows runtime: ${full}`)
    }
    if (entry.isDirectory()) assertNoSymlinks(full)
  }
}

const GPU_ONLY_ORT_DLLS = ['DirectML.dll', 'dxcompiler.dll', 'dxil.dll'] as const

function trimNonWin64Binaries(modulesDirectory: string): void {
  rmSync(join(modulesDirectory, '.bin'), { recursive: true, force: true })

  const ortBinDir = join(modulesDirectory, 'onnxruntime-node', 'bin')
  if (existsSync(ortBinDir)) {
    for (const abi of readdirSync(ortBinDir, { withFileTypes: true })) {
      if (!abi.isDirectory()) continue
      const abiDir = join(ortBinDir, abi.name)
      for (const plat of readdirSync(abiDir, { withFileTypes: true })) {
        if (!plat.isDirectory()) continue
        const platDir = join(abiDir, plat.name)
        if (plat.name !== 'win32') {
          rmSync(platDir, { recursive: true, force: true })
          continue
        }
        for (const arch of readdirSync(platDir, { withFileTypes: true })) {
          if (!arch.isDirectory()) continue
          if (arch.name !== 'x64') {
            rmSync(join(platDir, arch.name), { recursive: true, force: true })
            continue
          }
          // Bundled OCR runs strictly on the CPU execution provider; omit unused DirectML/DXC binaries.
          for (const dll of GPU_ONLY_ORT_DLLS) {
            rmSync(join(platDir, arch.name, dll), { force: true })
          }
        }
      }
    }
  }

  const napiRsDir = join(modulesDirectory, '@napi-rs')
  if (existsSync(napiRsDir)) {
    for (const pkg of readdirSync(napiRsDir, { withFileTypes: true })) {
      if (!pkg.isDirectory()) continue
      if (pkg.name.startsWith('canvas-') && !pkg.name.startsWith('canvas-win32-x64')) {
        rmSync(join(napiRsDir, pkg.name), { recursive: true, force: true })
      }
    }
  }
}

function verifyInstalledRuntimePackages(modulesDirectory: string): void {
  for (const [name, expectedVersion] of Object.entries(PINNED_PACKAGES)) {
    const segments = name.split('/')
    const manifestPath = join(modulesDirectory, ...segments, 'package.json')
    if (!existsSync(manifestPath)) {
      throw new Error(`bundled ocr: missing pinned package ${name}@${expectedVersion}`)
    }
    const metadata = JSON.parse(readFileSync(manifestPath, 'utf8')) as { name?: unknown; version?: unknown }
    if (metadata.name !== name || metadata.version !== expectedVersion) {
      throw new Error(
        `bundled ocr: package version mismatch for ${name}: expected ${expectedVersion}, found ${String(metadata.version)}`,
      )
    }
  }
}

function ensureCachedRuntime(cacheRuntimeDir: string): void {
  const readyMarker = join(cacheRuntimeDir, '.ocr-runtime-ready.json')
  const expectedMarker = JSON.stringify({ schemaVersion: 1, target: 'win-x64', packages: PINNED_PACKAGES })
  if (existsSync(readyMarker) && existsSync(join(cacheRuntimeDir, 'node_modules'))) {
    try {
      if (readFileSync(readyMarker, 'utf8') === expectedMarker) {
        const cachedModules = join(cacheRuntimeDir, 'node_modules')
        trimNonWin64Binaries(cachedModules)
        verifyInstalledRuntimePackages(cachedModules)
        return
      }
    } catch (_error) {
      // Rebuild cache below when corrupted or stale.
    }
  }

  rmSync(cacheRuntimeDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 })
  mkdirSync(cacheRuntimeDir, { recursive: true })

  const manifest = {
    name: 'avenlo-bundled-ocr-runtime',
    version: '1.0.0',
    private: true,
    dependencies: PINNED_PACKAGES,
    overrides: PINNED_PACKAGES,
  }
  writeFileSync(join(cacheRuntimeDir, 'package.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')

  const npmCli = resolveNpmCli()
  execFileSync(
    process.execPath,
    [npmCli, 'install', '--omit=dev', '--no-audit', '--no-fund', '--install-strategy=hoisted', '--prefer-offline'],
    {
      cwd: cacheRuntimeDir,
      stdio: 'inherit',
      windowsHide: true,
    },
  )

  const modulesDir = join(cacheRuntimeDir, 'node_modules')
  trimNonWin64Binaries(modulesDir)
  verifyInstalledRuntimePackages(modulesDir)
  writeFileSync(readyMarker, expectedMarker, 'utf8')
}

interface VerifiedAssetSpec {
  readonly filename: string
  readonly urls: readonly string[]
  readonly size: number
  readonly sha256: string
  readonly destination: string
  readonly timeoutMs: number
  readonly transform?: (rawBytes: Buffer, url: string) => Buffer
}

async function ensureVerifiedAssetFile(spec: VerifiedAssetSpec): Promise<void> {
  const { filename, urls, size, sha256, destination, timeoutMs, transform } = spec
  if (existsSync(destination)) {
    const stat = statSync(destination)
    if (stat.isFile() && stat.size === size && sha256Hex(readFileSync(destination)) === sha256) {
      return
    }
    rmSync(destination, { force: true })
  }

  let lastError: unknown
  for (const url of urls) {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) })
      if (!response.ok) throw new Error(`HTTP ${String(response.status)} downloading ${url}`)
      const rawBytes = Buffer.from(await response.arrayBuffer())
      const bytes = transform === undefined ? rawBytes : transform(rawBytes, url)
      if (bytes.byteLength !== size) {
        throw new Error(`size mismatch for ${filename}: expected ${String(size)}, got ${String(bytes.byteLength)}`)
      }
      const actualSha = sha256Hex(bytes)
      if (actualSha !== sha256) {
        throw new Error(`sha256 mismatch for ${filename}: expected ${sha256}, got ${actualSha}`)
      }
      const temporary = join(dirname(destination), `.${filename}.${randomUUID()}.tmp`)
      try {
        writeFileSync(temporary, bytes)
        renameSync(temporary, destination)
      } finally {
        rmSync(temporary, { force: true })
      }
      return
    } catch (error) {
      lastError = error
    }
  }
  const detail = lastError instanceof Error ? lastError.message : String(lastError)
  throw new Error(`bundled ocr: failed to provision ${filename}: ${detail}`)
}

function extractDictionaryBytes(rawBytes: Buffer, url: string): Buffer {
  const ymlText = new TextDecoder('utf-8').decode(rawBytes)
  const parsed = yaml.load(ymlText) as { PostProcess?: { character_dict?: unknown } } | null | undefined
  const charDict = parsed?.PostProcess?.character_dict
  if (!Array.isArray(charDict) || charDict.some(item => typeof item !== 'string')) {
    throw new Error(`invalid PostProcess.character_dict structure in ${url}`)
  }
  // Appending trailing space matches PP-OCRv5 CTC 18385-class decoding (ppu-paddle-ocr prepends blank at index 0).
  return Buffer.from([...charDict, ' '].join('\n'), 'utf8')
}

async function ensureCachedModels(cacheModelsDir: string, timeoutMs: number): Promise<void> {
  mkdirSync(cacheModelsDir, { recursive: true })
  await Promise.all([
    ensureVerifiedAssetFile({
      filename: PINNED_MODELS.det.filename,
      urls: PINNED_MODELS.det.urls,
      size: PINNED_MODELS.det.size,
      sha256: PINNED_MODELS.det.sha256,
      destination: join(cacheModelsDir, PINNED_MODELS.det.filename),
      timeoutMs,
    }),
    ensureVerifiedAssetFile({
      filename: PINNED_MODELS.rec.filename,
      urls: PINNED_MODELS.rec.urls,
      size: PINNED_MODELS.rec.size,
      sha256: PINNED_MODELS.rec.sha256,
      destination: join(cacheModelsDir, PINNED_MODELS.rec.filename),
      timeoutMs,
    }),
    ensureVerifiedAssetFile({
      filename: PINNED_MODELS.dict.filename,
      urls: PINNED_MODELS.dict.sourceYamlUrls,
      size: PINNED_MODELS.dict.size,
      sha256: PINNED_MODELS.dict.sha256,
      destination: join(cacheModelsDir, PINNED_MODELS.dict.filename),
      timeoutMs,
      transform: extractDictionaryBytes,
    }),
  ])
}

async function diagnosePreparedOcr(runtimeDirectory: string, modelDirectory: string): Promise<void> {
  const report = await new Promise<{
    readonly ready?: boolean
    readonly failureReason?: string
    readonly items?: ReadonlyArray<{ readonly name: string; readonly status: string; readonly actual?: string }>
  }>((resolvePromise, reject) => {
    const child = spawn(process.execPath, [OCR_WORKER_SCRIPT], {
      env: {
        ELECTRON_RUN_AS_NODE: '1',
        ...(process.env.TEMP === undefined ? {} : { TEMP: process.env.TEMP }),
        ...(process.env.TMP === undefined ? {} : { TMP: process.env.TMP }),
        ...(process.env.SystemRoot === undefined ? {} : { SystemRoot: process.env.SystemRoot }),
        ...(process.env.SYSTEMROOT === undefined ? {} : { SYSTEMROOT: process.env.SYSTEMROOT }),
        ...(process.env.WINDIR === undefined ? {} : { WINDIR: process.env.WINDIR }),
      },
      serialization: 'advanced',
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      windowsHide: true,
    })
    let reply: unknown
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      reject(new Error('bundled ocr: diagnose self-check timed out'))
    }, 15_000)
    child.on('message', (msg) => { reply = msg })
    child.on('error', (error) => {
      clearTimeout(timer)
      reject(error)
    })
    child.once('close', (code) => {
      clearTimeout(timer)
      if (code !== 0 || reply === undefined || reply === null || typeof reply !== 'object') {
        reject(new Error(`bundled ocr: diagnose worker failed with exit code ${String(code)}`))
        return
      }
      resolvePromise(reply as {
        readonly ready?: boolean
        readonly failureReason?: string
        readonly items?: ReadonlyArray<{ readonly name: string; readonly status: string; readonly actual?: string }>
      })
    })
    child.send({ mode: 'diagnose', runtimeDirectory, modelDirectory })
  })

  if (report.ready !== true || !Array.isArray(report.items) || report.items.length !== 11 || report.items.some(i => i.status !== 'ok')) {
    throw new Error(`bundled ocr: 11-point self-check failed: ${JSON.stringify(report)}`)
  }
}

const SHA256_HEX_RE = /^[0-9a-f]{64}$/u

function hasValidArtifactPin(artifact: PinnedEmbeddingArtifact): artifact is PinnedEmbeddingArtifact & {
  readonly size: number
  readonly sha256: string
} {
  return typeof artifact.size === 'number'
    && Number.isInteger(artifact.size)
    && artifact.size > 0
    && typeof artifact.sha256 === 'string'
    && SHA256_HEX_RE.test(artifact.sha256)
    && artifact.urls.length > 0
}

/** Environment variable controlling whether pinned `bge-small-zh-v1.5` INT8 embedding weights are bundled. */
export const BUNDLED_EMBEDDING_ENV = 'AVENLO_BUNDLE_EMBEDDING'

const EMBEDDING_ENABLE_VALUES = new Set(['1', 'true'])
const EMBEDDING_DISABLE_VALUES = new Set(['0', 'false'])

/**
 * Resolve whether bundled local embedding models should be provisioned.
 * Defaults to `true` for full `win-x64` bundled builds unless opted out via `AVENLO_BUNDLE_EMBEDDING=0|false`.
 * @param explicit - Optional explicit boolean override.
 * @param env - Environment map to inspect (defaults to `process.env`).
 * @returns `true` when embedding assets should be downloaded, verified, and copied.
 */
export function shouldBundleEmbeddingModels(
  explicit?: boolean,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (explicit !== undefined) return explicit
  const raw = env[BUNDLED_EMBEDDING_ENV]
  if (raw === undefined) return true
  const normalized = raw.trim().toLowerCase()
  if (EMBEDDING_ENABLE_VALUES.has(normalized)) return true
  if (EMBEDDING_DISABLE_VALUES.has(normalized)) return false
  throw new Error(
    `bundled embedding: invalid ${BUNDLED_EMBEDDING_ENV} value ${JSON.stringify(raw)}; expected one of 1, true, 0, false`,
  )
}

/**
 * Download and verify pinned `bge-small-zh-v1.5` INT8 ONNX and WordPiece vocab files
 * into `<modelsDest>/bge-small-zh-v1.5/`. Enabled by default in full `win-x64` bundled mode;
 * skips cleanly when opted out via `enabled: false` or `AVENLO_BUNDLE_EMBEDDING=0|false`.
 * Throws when enabled with missing or unpinned artifact definitions (byte size, lowercase 64-hex SHA-256 digest, or URLs).
 * @param options - Cache directory, destination models root, enable override, and optional artifact overrides.
 * @returns Provisioning status and list of copied destination paths.
 */
export async function prepareBundledEmbeddingModels(
  options: PrepareBundledEmbeddingOptions,
): Promise<{ readonly provisioned: boolean; readonly files: readonly string[] }> {
  const enabled = shouldBundleEmbeddingModels(options.enabled)
  if (!enabled) {
    return { provisioned: false, files: [] }
  }
  const artifacts = options.artifacts ?? EMBEDDING_MODEL_SPECS
  if (artifacts.length === 0) {
    throw new Error(
      'bundled embedding: enabled by default or via includeEmbedding / AVENLO_BUNDLE_EMBEDDING=1, '
      + 'but no embedding model artifacts are configured',
    )
  }
  const verifiedArtifacts: Array<PinnedEmbeddingArtifact & { readonly size: number; readonly sha256: string }> = []
  const unpinnedNames: string[] = []
  for (const artifact of artifacts) {
    if (hasValidArtifactPin(artifact)) {
      verifiedArtifacts.push(artifact)
    } else {
      unpinnedNames.push(artifact.filename)
    }
  }
  if (unpinnedNames.length > 0) {
    throw new Error(
      `bundled embedding: cannot provision unpinned artifacts (${unpinnedNames.join(', ')}); `
      + 'populate and verify exact byte size, lowercase 64-hex SHA-256 digest, and download URLs before enabling bundling',
    )
  }
  const timeoutMs = options.timeoutMs ?? 120_000
  const cacheDir = join(options.downloadsRoot, 'embedding-models-bge-small-zh-v1.5-v1')
  const targetDir = join(options.modelsDest, 'bge-small-zh-v1.5')
  mkdirSync(cacheDir, { recursive: true })
  mkdirSync(targetDir, { recursive: true })

  await Promise.all(verifiedArtifacts.map(artifact => ensureVerifiedAssetFile({
    filename: artifact.filename,
    urls: artifact.urls,
    size: artifact.size,
    sha256: artifact.sha256,
    destination: join(cacheDir, artifact.filename),
    timeoutMs,
  })))
  const copied: string[] = []
  for (const artifact of verifiedArtifacts) {
    const destPath = join(targetDir, artifact.filename)
    cpSync(join(cacheDir, artifact.filename), destPath)
    copied.push(destPath)
  }
  return { provisioned: true, files: copied }
}

/**
 * Prepare, dereference-copy, and verify the bundled CPU PP-OCRv5 runtime and model files into
 * `<runtimeRoot>/ocr/{runtime,models}` using cached downloads under `<downloadsRoot>`.
 * @param options - Build target (`'win-x64'`), Desktop runtime resource root, and persistent download cache root.
 */
export async function prepareBundledOcr(options: PrepareBundledOcrOptions): Promise<void> {
  const timeoutMs = options.timeoutMs ?? 120_000
  const cacheRuntimeDir = join(options.downloadsRoot, `ocr-runtime-${options.target}-v1`)
  const cacheModelsDir = join(options.downloadsRoot, 'ocr-models-ppocrv5-v1')

  ensureCachedRuntime(cacheRuntimeDir)
  await ensureCachedModels(cacheModelsDir, timeoutMs)

  const ocrRoot = join(options.runtimeRoot, 'ocr')
  const runtimeDest = join(ocrRoot, 'runtime')
  const modelsDest = join(ocrRoot, 'models')

  try {
    rmSync(ocrRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 })
    mkdirSync(runtimeDest, { recursive: true })
    mkdirSync(modelsDest, { recursive: true })

    cpSync(join(cacheRuntimeDir, 'package.json'), join(runtimeDest, 'package.json'))
    cpSync(join(cacheRuntimeDir, 'node_modules'), join(runtimeDest, 'node_modules'), {
      recursive: true,
      dereference: true,
    })

    for (const model of [PINNED_MODELS.det, PINNED_MODELS.rec, PINNED_MODELS.dict]) {
      cpSync(join(cacheModelsDir, model.filename), join(modelsDest, model.filename))
    }

    assertNoSymlinks(ocrRoot)
    const runtimeModules = join(runtimeDest, 'node_modules')
    trimNonWin64Binaries(runtimeModules)
    verifyInstalledRuntimePackages(runtimeModules)
    await windowsRuntimeCode(ocrRoot)
    await diagnosePreparedOcr(runtimeDest, modelsDest)
    if (shouldBundleEmbeddingModels(options.includeEmbedding)) {
      await prepareBundledEmbeddingModels({
        downloadsRoot: options.downloadsRoot,
        modelsDest,
        timeoutMs,
        enabled: true,
      })
    }
  } catch (error) {
    rmSync(ocrRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 })
    throw error
  }
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  const paths = resolveDesktopTargetBuildPaths()
  await prepareBundledOcr({ target: 'win-x64', runtimeRoot: paths.runtime, downloadsRoot: paths.downloads })
}
