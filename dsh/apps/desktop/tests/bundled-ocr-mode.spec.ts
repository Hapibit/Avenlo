/** Unit tests for bundled vs lite OCR desktop packaging mode resolution, prep, env forwarding, and smoke checks. */

import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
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
