/** Validate the assembled application, including native Office conversion outside ASAR. */
import { existsSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { desktopArtifactOutput, resolveDesktopBuildTarget, resolveDesktopTargetBuildPaths } from './desktop-build-paths.mjs'
import { readDesktopRuntime, verifyDesktopRuntime } from '../src/runtime-tree.ts'
import { verifyWindowsCode } from './windows-runtime-signature.mjs'
import { smokePreparedRuntime } from './smoke-prepared-runtime.ts'
import { resolveDesktopPackageTarget, type DesktopPackageTargetName } from './package-target.ts'
import { resolveBundledOcrMode, type BundledOcrMode } from './prepare-runtime.ts'

/**
 * 校验打包产物中的内置 OCR 目录与所选 {@link BundledOcrMode} 一致。
 * Verify packaged `resources/runtime/ocr` presence matches the selected {@link BundledOcrMode}.
 * - `win-x64` + `'bundled'`：断言 `ocr/runtime` 与 `ocr/models` 均存在，不弱化默认校验。
 * - `win-x64` + `'lite'`：断言 `ocr` 目录不存在，防止轻量包混入残留 OCR 运行时。
 * - 非 `win-x64` 目标（macOS）：不打包内置 OCR，直接通过。
 * @param resourcesRuntime - 打包后应用内的 `resources/runtime` 目录路径（Packaged `resources/runtime` directory）。
 * @param target - 目标平台名称（Selected Desktop build target name）。
 * @param mode - 校验后的内置 OCR 模式（Validated bundled OCR packaging mode）。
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
  const windows = target === 'win-x64'
  const productName = process.env.DSH_DESKTOP_PRODUCT_NAME?.trim() || 'Avenlo'
  const artifacts = desktopArtifactOutput(paths, { unsigned: values.unsigned, skipNotarization: values['skip-notarization'] }).directory
  const application = windows ? join(artifacts, 'win-unpacked')
    : join(artifacts, target === 'mac-arm64' ? 'mac-arm64' : 'mac', `${productName}.app`, 'Contents')
  const resources = join(application, windows ? 'resources' : 'Resources')
  const executable = windows ? join(application, `${productName}.exe`) : join(application, 'MacOS', productName)
  const descriptor = await verifyDesktopRuntime(paths.dsh, readDesktopRuntime(paths.dsh).release.version,
    resolveDesktopPackageTarget(target))
  if (windows && !values.unsigned) await verifyWindowsCode(application)
  const resourcesRuntime = join(resources, 'runtime')
  verifyPackagedBundledOcr(resourcesRuntime, target, bundledOcrMode)
  await smokePreparedRuntime(join(resources, 'app.asar', 'dsh'), executable, resourcesRuntime, descriptor)
}

function isSmokePackagedRuntimeEntrypoint(entry: string | undefined): boolean {
  if (entry === undefined || entry === '') return false
  const resolvedEntry = resolve(entry)
  const resolvedSelf = resolve(import.meta.filename)
  return process.platform === 'win32'
    ? resolvedEntry.toLowerCase() === resolvedSelf.toLowerCase()
    : resolvedEntry === resolvedSelf
}

if (isSmokePackagedRuntimeEntrypoint(process.argv[1])) await main()
