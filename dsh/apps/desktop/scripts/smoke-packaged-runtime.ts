/** Validate the assembled application, including native Office conversion outside ASAR. */
import { existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { desktopArtifactOutput, resolveDesktopBuildTarget, resolveDesktopTargetBuildPaths, unpackedDesktopPaths } from './desktop-build-paths.mjs'
import { readDesktopRuntime, verifyDesktopRuntime } from '../src/runtime-tree.ts'
import { verifyWindowsCode } from './windows-runtime-signature.mjs'
import { smokePreparedRuntime } from './smoke-prepared-runtime.ts'
import { resolveDesktopPackageTarget, type DesktopPackageTargetName } from './package-target.ts'
import { resolveBundledOcrMode, type BundledOcrMode } from './prepare-runtime.ts'

/**
 * Verify packaged `resources/runtime/ocr` presence matches the selected {@link BundledOcrMode}.
 * - `win-x64` + `'bundled'`: requires both `ocr/runtime` and `ocr/models`.
 * - `win-x64` + `'lite'`: rejects any leaked `ocr` directory.
 * - Non-`win-x64` targets: bundled OCR is not packaged.
 */
export function verifyPackagedBundledOcr(
  resourcesRuntime: string,
  target: DesktopPackageTargetName,
  mode: BundledOcrMode,
): void {
  if (target !== 'win-x64') return
  const ocrRoot = join(resourcesRuntime, 'ocr')
  if (mode === 'lite') {
    if (existsSync(ocrRoot)) {
      throw new Error(`desktop smoke: lite win-x64 package must not contain bundled OCR directory at ${ocrRoot}`)
    }
    return
  }
  for (const subdirectory of ['runtime', 'models'] as const) {
    const required = join(ocrRoot, subdirectory)
    if (!existsSync(required)) {
      throw new Error(`desktop smoke: bundled win-x64 package is missing OCR directory ${required}`)
    }
  }
}

async function main(): Promise<void> {
  const bundledOcrMode = resolveBundledOcrMode(process.env)
  const paths = resolveDesktopTargetBuildPaths()
  const { values } = parseArgs({ options: { unsigned: { type: 'boolean', default: false }, 'skip-notarization': { type: 'boolean', default: false } }, allowPositionals: false })
  const target = resolveDesktopBuildTarget()
  const windows = target.startsWith('win-')
  const artifacts = desktopArtifactOutput(paths, { unsigned: values.unsigned, skipNotarization: values['skip-notarization'] }).directory
  const { executable, resources } = unpackedDesktopPaths(artifacts, target)
  const descriptor = await verifyDesktopRuntime(paths.dsh, readDesktopRuntime(paths.dsh).release.version,
    resolveDesktopPackageTarget(target))
  if (windows && !values.unsigned) await verifyWindowsCode(dirname(executable))
  const resourcesRuntime = join(resources, 'runtime')
  verifyPackagedBundledOcr(resourcesRuntime, target, bundledOcrMode)
  await smokePreparedRuntime(join(resources, 'app.asar', 'dsh'), executable, resourcesRuntime, descriptor)
}

function isSmokePackagedRuntimeEntrypoint(entry: string | undefined): boolean {
  if (entry === undefined || entry === '') return false
  if (entry === 'smoke-packaged-runtime.ts') return true
  const resolvedEntry = resolve(entry)
  const resolvedSelf = resolve(import.meta.filename)
  return process.platform === 'win32'
    ? resolvedEntry.toLowerCase() === resolvedSelf.toLowerCase()
    : resolvedEntry === resolvedSelf
}

if (isSmokePackagedRuntimeEntrypoint(process.argv[1])) await main()
