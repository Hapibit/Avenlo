/** Unit tests for bundled vs lite OCR desktop packaging mode resolution, prep, env forwarding, and smoke checks. */

import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  BUNDLED_EMBEDDING_ENV,
  EMBEDDING_MODEL_SPECS,
  prepareBundledEmbeddingModels,
  shouldBundleEmbeddingModels,
} from '../scripts/prepare-bundled-ocr.ts'
import {
  applyBundledOcrMode,
  BUNDLED_OCR_MODE_ENV,
  resolveBundledOcrMode,
  type BundledOcrMode,
} from '../scripts/prepare-runtime.ts'
import {
  desktopElectronBuilderEnvironment,
  withoutDesktopUploadCredentials,
  withoutWindowsSigningEnvironment,
} from '../scripts/package-target.ts'
import { verifyPackagedBundledOcr } from '../scripts/smoke-packaged-runtime.ts'

const scratchRoots: string[] = []

function createTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  scratchRoots.push(dir)
  return dir
}

afterEach(() => {
  vi.unstubAllEnvs()
  for (const root of scratchRoots.splice(0)) {
    rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 })
  }
})

describe('resolveBundledOcrMode', () => {
  it('defaults to bundled when AVENLO_BUNDLED_OCR is unset', () => {
    expect(resolveBundledOcrMode({})).toBe<BundledOcrMode>('bundled')
  })

  it.each(['1', 'true', 'bundled', ' TRUE ', 'Bundled'])(
    'resolves explicit bundled value %j to bundled',
    (value) => {
      expect(resolveBundledOcrMode({ [BUNDLED_OCR_MODE_ENV]: value })).toBe<BundledOcrMode>('bundled')
    },
  )

  it.each(['0', 'false', 'lite', ' FALSE ', 'Lite'])(
    'resolves opt-out lite value %j to lite',
    (value) => {
      expect(resolveBundledOcrMode({ [BUNDLED_OCR_MODE_ENV]: value })).toBe<BundledOcrMode>('lite')
    },
  )

  it('retains compatibility with legacy DSH_DESKTOP_SKIP_BUNDLED_OCR=1 while prioritizing AVENLO_BUNDLED_OCR', () => {
    expect(resolveBundledOcrMode({ DSH_DESKTOP_SKIP_BUNDLED_OCR: '1' })).toBe<BundledOcrMode>('lite')
    expect(resolveBundledOcrMode({
      [BUNDLED_OCR_MODE_ENV]: 'bundled',
      DSH_DESKTOP_SKIP_BUNDLED_OCR: '1',
    })).toBe<BundledOcrMode>('bundled')
  })

  it.each(['', '   ', 'yes', 'no', 'off', 'full', '2', 'lit'])(
    'rejects invalid AVENLO_BUNDLED_OCR value %j with a descriptive error',
    (invalid) => {
      expect(() => resolveBundledOcrMode({ [BUNDLED_OCR_MODE_ENV]: invalid }))
        .toThrow(/invalid AVENLO_BUNDLED_OCR value/u)
    },
  )
})

describe('applyBundledOcrMode', () => {
  it('invokes prepareBundledOcr on win32 in default bundled mode', async () => {
    const root = createTempDir('desktop-ocr-bundled-')
    const runtimeRoot = join(root, 'runtime')
    const downloadsRoot = join(root, 'downloads')
    mkdirSync(runtimeRoot, { recursive: true })
    const prepare = vi.fn(async ({ runtimeRoot: dest }: { runtimeRoot: string }) => {
      mkdirSync(join(dest, 'ocr', 'runtime'), { recursive: true })
      mkdirSync(join(dest, 'ocr', 'models'), { recursive: true })
    })

    const result = await applyBundledOcrMode({
      platform: 'win32',
      arch: 'x64',
      mode: 'bundled',
      runtimeRoot,
      downloadsRoot,
      prepare,
    })

    expect(prepare).toHaveBeenCalledExactlyOnceWith({
      target: 'win-x64',
      runtimeRoot,
      downloadsRoot,
    })
    expect(result).toEqual({
      status: 'prepared',
      mode: 'bundled',
      ocrRoot: join(runtimeRoot, 'ocr'),
    })
  })

  it('skips prepareBundledOcr and removes stale runtime/ocr on win32 in lite mode', async () => {
    const root = createTempDir('desktop-ocr-lite-')
    const runtimeRoot = join(root, 'runtime')
    const staleOcr = join(runtimeRoot, 'ocr')
    mkdirSync(join(staleOcr, 'models'), { recursive: true })
    writeFileSync(join(staleOcr, 'models', 'ppocrv5_det.onnx'), 'stale-model-fixture')
    const prepare = vi.fn(async () => {})

    const first = await applyBundledOcrMode({
      platform: 'win32',
      arch: 'x64',
      mode: 'lite',
      runtimeRoot,
      downloadsRoot: join(root, 'downloads'),
      prepare,
    })
    expect(prepare).not.toHaveBeenCalled()
    expect(existsSync(staleOcr)).toBe(false)
    expect(first).toEqual({
      status: 'skipped',
      mode: 'lite',
      reason: 'lite-mode',
      removedStaleOcr: true,
    })

    const second = await applyBundledOcrMode({
      platform: 'win32',
      arch: 'x64',
      mode: 'lite',
      runtimeRoot,
      downloadsRoot: join(root, 'downloads'),
      prepare,
    })
    expect(second).toEqual({
      status: 'skipped',
      mode: 'lite',
      reason: 'lite-mode',
      removedStaleOcr: false,
    })
  })

  it('skips prepareBundledOcr on non-Windows targets regardless of mode', async () => {
    const root = createTempDir('desktop-ocr-darwin-')
    const prepare = vi.fn(async () => {})

    const result = await applyBundledOcrMode({
      platform: 'darwin',
      arch: 'arm64',
      mode: 'bundled',
      runtimeRoot: join(root, 'runtime'),
      downloadsRoot: join(root, 'downloads'),
      prepare,
    })

    expect(prepare).not.toHaveBeenCalled()
    expect(result).toEqual({
      status: 'skipped',
      mode: 'bundled',
      reason: 'non-windows',
    })
  })

  it('skips prepareBundledOcr on win32 arm64 targets so x64 native OCR binaries are never bundled', async () => {
    const root = createTempDir('desktop-ocr-win-arm64-')
    const prepare = vi.fn(async () => {})

    const result = await applyBundledOcrMode({
      platform: 'win32',
      arch: 'arm64',
      mode: 'bundled',
      runtimeRoot: join(root, 'runtime'),
      downloadsRoot: join(root, 'downloads'),
      prepare,
    })

    expect(prepare).not.toHaveBeenCalled()
    expect(result).toEqual({
      status: 'skipped',
      mode: 'bundled',
      reason: 'unsupported-arch',
    })
  })
})

describe('verifyPackagedBundledOcr', () => {
  it('requires runtime/ocr/{runtime,models} for win-x64 bundled packages', () => {
    const resourcesRuntime = createTempDir('desktop-smoke-bundled-')
    expect(() => { verifyPackagedBundledOcr(resourcesRuntime, 'win-x64', 'bundled') })
      .toThrow(/missing OCR directory/u)

    mkdirSync(join(resourcesRuntime, 'ocr', 'runtime'), { recursive: true })
    expect(() => { verifyPackagedBundledOcr(resourcesRuntime, 'win-x64', 'bundled') })
      .toThrow(/missing OCR directory.*models/u)

    mkdirSync(join(resourcesRuntime, 'ocr', 'models'), { recursive: true })
    expect(() => { verifyPackagedBundledOcr(resourcesRuntime, 'win-x64', 'bundled') }).not.toThrow()
  })

  it('accepts absent runtime/ocr and rejects leaked runtime/ocr for win-x64 lite packages', () => {
    const resourcesRuntime = createTempDir('desktop-smoke-lite-')
    expect(() => { verifyPackagedBundledOcr(resourcesRuntime, 'win-x64', 'lite') }).not.toThrow()

    mkdirSync(join(resourcesRuntime, 'ocr', 'runtime'), { recursive: true })
    expect(() => { verifyPackagedBundledOcr(resourcesRuntime, 'win-x64', 'lite') })
      .toThrow(/lite win-x64 package must not contain bundled OCR directory/u)
  })

  it.each(['mac-arm64', 'mac-x64'] as const)(
    'does not require bundled OCR on %s',
    (target) => {
      const resourcesRuntime = createTempDir(`desktop-smoke-${target}-`)
      expect(() => { verifyPackagedBundledOcr(resourcesRuntime, target, 'bundled') }).not.toThrow()
      expect(() => { verifyPackagedBundledOcr(resourcesRuntime, target, 'lite') }).not.toThrow()
    },
  )
})

describe('package-target AVENLO_BUNDLED_OCR passthrough', () => {
  it.each([false, true])('preserves AVENLO_BUNDLED_OCR through environment scrubbers (unsigned=%s)', (unsigned) => {
    const rawEnv: NodeJS.ProcessEnv = {
      [BUNDLED_OCR_MODE_ENV]: 'lite',
      DSH_DESKTOP_TARGET_PLATFORM: 'win32',
      DSH_DESKTOP_WINDOWS_TOKEN_PIN: 'secret-pin',
      DOWNLOAD_TEST_COS_SECRET_KEY: 'secret-cos',
    }
    const scrubbed = withoutWindowsSigningEnvironment(
      withoutDesktopUploadCredentials(
        desktopElectronBuilderEnvironment(rawEnv, unsigned),
      ),
    )
    expect(scrubbed[BUNDLED_OCR_MODE_ENV]).toBe('lite')
    expect(scrubbed.DSH_DESKTOP_WINDOWS_TOKEN_PIN).toBeUndefined()
    expect(scrubbed.DOWNLOAD_TEST_COS_SECRET_KEY).toBeUndefined()
  })

  it('keeps default unset AVENLO_BUNDLED_OCR absent through packaging environment scrubbers', () => {
    const scrubbed = withoutWindowsSigningEnvironment(
      withoutDesktopUploadCredentials(
        desktopElectronBuilderEnvironment({ DSH_DESKTOP_TARGET_PLATFORM: 'win32' }, true),
      ),
    )
    expect(scrubbed[BUNDLED_OCR_MODE_ENV]).toBeUndefined()
    expect(resolveBundledOcrMode(scrubbed)).toBe<BundledOcrMode>('bundled')
  })
})

describe('bundled embedding model pins and default policy', () => {
  it('pins exact byte sizes and SHA-256 digests for bge-small-zh-v1.5 INT8 ONNX and vocab', () => {
    expect(EMBEDDING_MODEL_SPECS).toHaveLength(2)
    const [onnx, vocab] = EMBEDDING_MODEL_SPECS
    expect(onnx).toMatchObject({
      filename: 'bge-small-zh-v1.5-int8.onnx',
      size: 24_010_842,
      sha256: '15b717c382bcb518ba457b93ea6850ede7f4f1cd8937454aa06972366cd19bcc',
    })
    expect(vocab).toMatchObject({
      filename: 'bge-small-zh-v1.5-vocab.txt',
      size: 109_540,
      sha256: '45bbac6b341c319adc98a532532882e91a9cefc0329aa57bac9ae761c27b291c',
    })
  })

  it('defaults shouldBundleEmbeddingModels to true and honors explicit opt-out and invalid values', () => {
    expect(shouldBundleEmbeddingModels(undefined, {})).toBe(true)
    expect(shouldBundleEmbeddingModels(true, { [BUNDLED_EMBEDDING_ENV]: '0' })).toBe(true)
    expect(shouldBundleEmbeddingModels(false, { [BUNDLED_EMBEDDING_ENV]: '1' })).toBe(false)
    expect(shouldBundleEmbeddingModels(undefined, { [BUNDLED_EMBEDDING_ENV]: '1' })).toBe(true)
    expect(shouldBundleEmbeddingModels(undefined, { [BUNDLED_EMBEDDING_ENV]: ' TRUE ' })).toBe(true)
    expect(shouldBundleEmbeddingModels(undefined, { [BUNDLED_EMBEDDING_ENV]: '0' })).toBe(false)
    expect(shouldBundleEmbeddingModels(undefined, { [BUNDLED_EMBEDDING_ENV]: ' false ' })).toBe(false)
    expect(() => shouldBundleEmbeddingModels(undefined, { [BUNDLED_EMBEDDING_ENV]: 'maybe' }))
      .toThrow(/invalid AVENLO_BUNDLE_EMBEDDING value/u)
  })

  it('skips cleanly when opted out via env and rejects unpinned or empty artifact overrides', async () => {
    const root = createTempDir('desktop-embed-policy-')
    vi.stubEnv(BUNDLED_EMBEDDING_ENV, '0')
    expect(await prepareBundledEmbeddingModels({
      downloadsRoot: join(root, 'downloads'),
      modelsDest: join(root, 'models'),
    })).toEqual({ provisioned: false, files: [] })

    await expect(prepareBundledEmbeddingModels({
      downloadsRoot: join(root, 'downloads'),
      modelsDest: join(root, 'models'),
      enabled: true,
      artifacts: [],
    })).rejects.toThrow(/no embedding model artifacts are configured/u)

    await expect(prepareBundledEmbeddingModels({
      downloadsRoot: join(root, 'downloads'),
      modelsDest: join(root, 'models'),
      enabled: true,
      artifacts: [{ filename: 'unpinned.onnx', size: null, sha256: null, urls: ['https://example.com/a.onnx'] }],
    })).rejects.toThrow(/cannot provision unpinned artifacts/u)
  })
})
