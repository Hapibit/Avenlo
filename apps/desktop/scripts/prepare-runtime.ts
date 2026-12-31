/** Prepare Desktop resources and publish their versions after every preparation stage succeeds. */

import { execFileSync } from 'node:child_process'
import { chmodSync, cpSync, existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { downloadArtifact } from '@electron/get'
import extractZip from 'extract-zip'
import { readPrimaryRuntime } from '../../../packages/skill/tool-workspace-dependencies/src/index.ts'
import { desktopTargetPlatform, preparedElectronExecutable, resolveDesktopBuildTarget, resolveDesktopTargetBuildPaths } from './desktop-build-paths.mjs'
import { packagingStep } from './packaging-step.mjs'
import { preparePrimaryRuntime } from './prepare-primary-runtime.ts'
import { prepareBundledOcr } from './prepare-bundled-ocr.ts'
import { prepareDesktopCli } from './prepare-cli.ts'
import { prepareCommandLink } from './prepare-command-link.ts'

/** Environment variable selecting bundled vs lite OCR packaging. */
export const BUNDLED_OCR_MODE_ENV = 'AVENLO_BUNDLED_OCR'

/**
 * Bundled OCR packaging mode.
 * - `'bundled'`: default full mode, provisioning CPU PP-OCRv5 runtime/models and pinned `bge-small-zh-v1.5` embedding weights
 *   for `win-x64` (opt out of embedding via `AVENLO_BUNDLE_EMBEDDING=0`).
 * - `'lite'`: opt-out lightweight mode, skipping OCR preparation and clearing stale `runtime/ocr`.
 */
export type BundledOcrMode = 'bundled' | 'lite'

/** Discriminated union describing the outcome of the bundled OCR preparation step. */
export type BundledOcrStepResult =
  | { readonly status: 'prepared'; readonly mode: 'bundled'; readonly ocrRoot: string }
  | { readonly status: 'skipped'; readonly mode: 'lite'; readonly reason: 'lite-mode'; readonly removedStaleOcr: boolean }
  | { readonly status: 'skipped'; readonly mode: BundledOcrMode; readonly reason: 'non-windows' | 'unsupported-arch' }

const BUNDLED_OCR_VALUES = new Set(['1', 'true', 'bundled'])
const LITE_OCR_VALUES = new Set(['0', 'false', 'lite'])

type DesktopTarget = ReturnType<typeof desktopTargetPlatform>
type DesktopBuildPaths = ReturnType<typeof resolveDesktopTargetBuildPaths>

/** Resolve bundled OCR packaging mode from environment variables; throws on invalid values. */
export function resolveBundledOcrMode(env: NodeJS.ProcessEnv = process.env): BundledOcrMode {
  const raw = env[BUNDLED_OCR_MODE_ENV]
  if (raw === undefined) {
    return env.DSH_DESKTOP_SKIP_BUNDLED_OCR === '1' ? 'lite' : 'bundled'
  }
  const normalized = raw.trim().toLowerCase()
  if (BUNDLED_OCR_VALUES.has(normalized)) return 'bundled'
  if (LITE_OCR_VALUES.has(normalized)) return 'lite'
  throw new Error(
    `desktop runtime: invalid ${BUNDLED_OCR_MODE_ENV} value ${JSON.stringify(raw)}; expected one of 1, true, bundled, 0, false, lite`,
  )
}

/** Options accepted by {@link applyBundledOcrMode}. */
export interface ApplyBundledOcrModeOptions {
  readonly platform: DesktopTarget['platform']
  readonly arch: DesktopTarget['arch']
  readonly mode: BundledOcrMode
  readonly runtimeRoot: string
  readonly downloadsRoot: string
  readonly runDir?: string
  readonly prepare?: typeof prepareBundledOcr
}

/** Provision or skip bundled OCR according to target platform, arch, and mode, removing stale `runtime/ocr` in lite mode. */
export async function applyBundledOcrMode(options: ApplyBundledOcrModeOptions): Promise<BundledOcrStepResult> {
  const ocrRoot = join(options.runtimeRoot, 'ocr')
  if (options.platform !== 'win32') {
    return { status: 'skipped', mode: options.mode, reason: 'non-windows' }
  }
  if (options.arch !== 'x64') {
    return { status: 'skipped', mode: options.mode, reason: 'unsupported-arch' }
  }
  if (options.mode === 'lite') {
    const removedStaleOcr = existsSync(ocrRoot)
    rmSync(ocrRoot, { recursive: true, force: true })
    return { status: 'skipped', mode: 'lite', reason: 'lite-mode', removedStaleOcr }
  }
  const provision = options.prepare ?? prepareBundledOcr
  await packagingStep(options.runDir, 'prepare:bundled-ocr',
    () => provision({ target: 'win-x64', runtimeRoot: options.runtimeRoot, downloadsRoot: options.downloadsRoot }))
  return { status: 'prepared', mode: 'bundled', ocrRoot }
}

/** Extract the target Electron distribution and return its embedded Node version. */
async function prepareElectron({ platform, arch }: DesktopTarget, buildPaths: DesktopBuildPaths): Promise<string> {
  const require = createRequire(import.meta.url)
  const { version } = require('electron/package.json') as { version: string }
  const archive = await packagingStep(process.env.DSH_DESKTOP_PACKAGING_RUN_DIR, 'download:electron',
    () => downloadArtifact({ version, platform, arch, artifactName: 'electron', cacheRoot: buildPaths.downloads }))
  rmSync(buildPaths.electron, { recursive: true, force: true })
  await packagingStep(process.env.DSH_DESKTOP_PACKAGING_RUN_DIR, 'extract:electron', () => extractZip(archive, { dir: buildPaths.electron }))
  const executable = preparedElectronExecutable(buildPaths.electron, platform)
  // A Windows host may not run the target CPU. The workspace Electron is the same release and embeds the same Node.
  const probe = platform === 'win32' ? require('electron') as string : executable
  return execFileSync(probe, ['-p', 'process.versions.node'], {
    encoding: 'utf8', env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
  }).trim()
}

function prepareCli({ platform, arch }: DesktopTarget, buildPaths: DesktopBuildPaths): void {
  const runtimeRoot = buildPaths.runtime
  cpSync(join(import.meta.dirname, 'node-bin'), join(runtimeRoot, 'bin'), { recursive: true })
  chmodSync(join(runtimeRoot, 'bin', 'node'), 0o755)
  const cli = join(runtimeRoot, 'cli')
  prepareDesktopCli(cli, platform)
  if (platform === 'darwin') {
    const minimumVersion = execFileSync('/usr/libexec/PlistBuddy', [
      '-c', 'Print LSMinimumSystemVersion', join(buildPaths.electron, 'Electron.app', 'Contents', 'Info.plist'),
    ], { encoding: 'utf8' }).trim()
    prepareCommandLink(cli, arch, minimumVersion)
  }
  cpSync(join(import.meta.dirname, '..', 'lib', 'command-manager-entry.js'), join(cli, 'command-manager.js'))
  cpSync(join(import.meta.dirname, 'command-path.ps1'), join(cli, 'command-path.ps1'))
}

async function main(): Promise<void> {
  const { values } = parseArgs({ options: { 'defer-primary-runtime-smoke': { type: 'boolean', default: false } } })
  const bundledOcrMode = resolveBundledOcrMode(process.env)
  const buildPaths = resolveDesktopTargetBuildPaths()
  const runtimeRoot = buildPaths.runtime
  const target = desktopTargetPlatform(resolveDesktopBuildTarget())
  rmSync(runtimeRoot, { recursive: true, force: true })
  mkdirSync(runtimeRoot, { recursive: true })
  const preparePrimary = () => packagingStep(process.env.DSH_DESKTOP_PACKAGING_RUN_DIR, 'prepare:primary-runtime',
    () => preparePrimaryRuntime({ deferSmoke: values['defer-primary-runtime-smoke'] }))
  let nodeVersion: string
  if (target.platform === 'win32') {
    const [electron, primary] = await Promise.allSettled([prepareElectron(target, buildPaths), preparePrimary()])
    if (electron.status === 'rejected') throw electron.reason
    if (primary.status === 'rejected') throw primary.reason
    nodeVersion = electron.value
  } else {
    nodeVersion = await prepareElectron(target, buildPaths)
    await preparePrimary()
  }
  const { pnpm } = await readPrimaryRuntime(join(runtimeRoot, 'primary-runtime'))
  if (pnpm === undefined) throw new Error('desktop runtime: primary-runtime manifest has no pnpm version')
  const runDir = process.env.DSH_DESKTOP_PACKAGING_RUN_DIR
  const ocrResult = await applyBundledOcrMode({
    platform: target.platform,
    arch: target.arch,
    mode: bundledOcrMode,
    runtimeRoot,
    downloadsRoot: buildPaths.downloads,
    ...(runDir === undefined ? {} : { runDir }),
  })
  if (ocrResult.status === 'skipped' && ocrResult.reason === 'lite-mode') {
    process.stdout.write(`desktop runtime: ${BUNDLED_OCR_MODE_ENV}=lite; skipping bundled OCR preparation\n`)
  }
  await packagingStep(process.env.DSH_DESKTOP_PACKAGING_RUN_DIR, 'prepare:cli', async () => { prepareCli(target, buildPaths) })
  writeFileSync(join(runtimeRoot, 'versions.json'), `${JSON.stringify({
    schemaVersion: 1,
    node: nodeVersion,
    pnpm,
  }, undefined, 2)}\n`)
}

function isPrepareRuntimeEntrypoint(entry: string | undefined): boolean {
  if (entry === undefined || entry === '') return false
  if (entry === 'prepare-runtime.ts') return true
  const resolvedEntry = resolve(entry)
  const resolvedSelf = resolve(import.meta.filename)
  return process.platform === 'win32'
    ? resolvedEntry.toLowerCase() === resolvedSelf.toLowerCase()
    : resolvedEntry === resolvedSelf
}

if (isPrepareRuntimeEntrypoint(process.argv[1])) await main()
