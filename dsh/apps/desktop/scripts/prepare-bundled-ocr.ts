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
}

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
    ],
  },
  rec: {
    filename: 'ppocrv5_rec.onnx',
    size: 16_534_782,
    sha256: 'da72dc72ca4dc220df0dfde68c1dedc31c58d3e76a25871122e5056227d50092',
    urls: [
      'https://huggingface.co/PaddlePaddle/PP-OCRv5_mobile_rec_onnx/resolve/ed152b8b495f84de93cda5709d768548a9127622/inference.onnx',
    ],
  },
  dict: {
    filename: 'ppocrv5_dict.txt',
    size: 74_013,
    sha256: '9a5b0e675766282fa1042f6ff7e153b11a3433cf29c053412d27438f11af1920',
    sourceYamlUrls: [
      'https://huggingface.co/PaddlePaddle/PP-OCRv5_mobile_rec_onnx/resolve/ed152b8b495f84de93cda5709d768548a9127622/inference.yml',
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
          if (arch.isDirectory() && arch.name !== 'x64') {
            rmSync(join(platDir, arch.name), { recursive: true, force: true })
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
        verifyInstalledRuntimePackages(join(cacheRuntimeDir, 'node_modules'))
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

async function downloadVerifiedBinary(
  filename: string,
  urls: readonly string[],
  expectedSize: number,
  expectedSha256: string,
  destination: string,
  timeoutMs: number,
): Promise<void> {
  if (existsSync(destination)) {
    const stat = statSync(destination)
    if (stat.isFile() && stat.size === expectedSize && sha256Hex(readFileSync(destination)) === expectedSha256) {
      return
    }
    rmSync(destination, { force: true })
  }

  let lastError: unknown
  for (const url of urls) {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) })
      if (!response.ok) throw new Error(`HTTP ${String(response.status)} downloading ${url}`)
      const bytes = Buffer.from(await response.arrayBuffer())
      if (bytes.byteLength !== expectedSize) {
        throw new Error(`size mismatch for ${filename}: expected ${String(expectedSize)}, got ${String(bytes.byteLength)}`)
      }
      const actualSha = sha256Hex(bytes)
      if (actualSha !== expectedSha256) {
        throw new Error(`sha256 mismatch for ${filename}: expected ${expectedSha256}, got ${actualSha}`)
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
  throw new Error(`bundled ocr: failed to provision ${filename}: ${lastError instanceof Error ? lastError.message : String(lastError)}`)
}

async function provisionVerifiedDictionary(destination: string, timeoutMs: number): Promise<void> {
  const { filename, size, sha256, sourceYamlUrls } = PINNED_MODELS.dict
  if (existsSync(destination)) {
    const stat = statSync(destination)
    if (stat.isFile() && stat.size === size && sha256Hex(readFileSync(destination)) === sha256) {
      return
    }
    rmSync(destination, { force: true })
  }

  let lastError: unknown
  for (const url of sourceYamlUrls) {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) })
      if (!response.ok) throw new Error(`HTTP ${String(response.status)} downloading ${url}`)
      const ymlText = await response.text()
      const parsed = yaml.load(ymlText) as { PostProcess?: { character_dict?: unknown } } | null | undefined
      const charDict = parsed?.PostProcess?.character_dict
      if (!Array.isArray(charDict) || charDict.some(item => typeof item !== 'string')) {
        throw new Error(`invalid PostProcess.character_dict structure in ${url}`)
      }
      // Appending trailing space matches PP-OCRv5 CTC 18385-class decoding (ppu-paddle-ocr prepends blank at index 0).
      const dictBytes = Buffer.from([...charDict, ' '].join('\n'), 'utf8')
      if (dictBytes.byteLength !== size) {
        throw new Error(`size mismatch for ${filename}: expected ${String(size)}, got ${String(dictBytes.byteLength)}`)
      }
      const actualSha = sha256Hex(dictBytes)
      if (actualSha !== sha256) {
        throw new Error(`sha256 mismatch for ${filename}: expected ${sha256}, got ${actualSha}`)
      }
      const temporary = join(dirname(destination), `.${filename}.${randomUUID()}.tmp`)
      try {
        writeFileSync(temporary, dictBytes)
        renameSync(temporary, destination)
      } finally {
        rmSync(temporary, { force: true })
      }
      return
    } catch (error) {
      lastError = error
    }
  }
  throw new Error(`bundled ocr: failed to provision ${filename}: ${lastError instanceof Error ? lastError.message : String(lastError)}`)
}

async function ensureCachedModels(cacheModelsDir: string, timeoutMs: number): Promise<void> {
  mkdirSync(cacheModelsDir, { recursive: true })
  await Promise.all([
    downloadVerifiedBinary(
      PINNED_MODELS.det.filename,
      PINNED_MODELS.det.urls,
      PINNED_MODELS.det.size,
      PINNED_MODELS.det.sha256,
      join(cacheModelsDir, PINNED_MODELS.det.filename),
      timeoutMs,
    ),
    downloadVerifiedBinary(
      PINNED_MODELS.rec.filename,
      PINNED_MODELS.rec.urls,
      PINNED_MODELS.rec.size,
      PINNED_MODELS.rec.sha256,
      join(cacheModelsDir, PINNED_MODELS.rec.filename),
      timeoutMs,
    ),
    provisionVerifiedDictionary(join(cacheModelsDir, PINNED_MODELS.dict.filename), timeoutMs),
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
    verifyInstalledRuntimePackages(join(runtimeDest, 'node_modules'))
    await windowsRuntimeCode(ocrRoot)
    await diagnosePreparedOcr(runtimeDest, modelsDest)
  } catch (error) {
    rmSync(ocrRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 })
    throw error
  }
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  const paths = resolveDesktopTargetBuildPaths()
  await prepareBundledOcr({ target: 'win-x64', runtimeRoot: paths.runtime, downloadsRoot: paths.downloads })
}
