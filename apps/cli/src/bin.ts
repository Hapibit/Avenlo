#!/usr/bin/env node
/**
 * Command-line entry for dsh.
 * @module @deepseek-ai/dsh/bin
 */

/* v8 ignore file -- built-bin acceptance exercises this self-executing dispatch. */

import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { parseDshArgs } from './args.ts'
import type { RunProfileOptions } from './profile-boot.ts'

const SEMVER_NUMERIC = '(?:0|[1-9]\\d*)'
const SEMVER_PRERELEASE_ID = `(?:${SEMVER_NUMERIC}|\\d*[A-Za-z-][0-9A-Za-z-]*)`
const SEMVER_PATTERN = new RegExp(
  `^${SEMVER_NUMERIC}\\.${SEMVER_NUMERIC}\\.${SEMVER_NUMERIC}`
  + `(?:-(?:${SEMVER_PRERELEASE_ID})(?:\\.(?:${SEMVER_PRERELEASE_ID}))*)?`
  + '(?:\\+[0-9A-Za-z-]+(?:\\.[0-9A-Za-z-]+)*)?$',
  'u',
)

function isEnoent(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT'
}

function readCliPackageJson(): string {
  // `src/bin.ts`, bundled `lib/bin.js`, and SEA resolve `../package.json`;
  // compiled `lib/types/bin.js` (exposed via exports["./lib/*"]) resolves `../../package.json`.
  const primaryPath = fileURLToPath(new URL('../package.json', import.meta.url))
  try {
    return readFileSync(primaryPath, 'utf8')
  } catch (error) {
    if (!isEnoent(error)) throw error
    return readFileSync(fileURLToPath(new URL('../../package.json', import.meta.url)), 'utf8')
  }
}

function readCliVersion(): string {
  const parsed: unknown = JSON.parse(readCliPackageJson())
  if (
    typeof parsed === 'object'
    && parsed !== null
    && Object.hasOwn(parsed, 'version')
    && 'version' in parsed
    && typeof parsed.version === 'string'
    && SEMVER_PATTERN.test(parsed.version)
  ) {
    return parsed.version
  }
  throw /* plain-error: CLI bootstrap version read runs before HarnessError is loaded */ new Error(
    'dsh: unable to read valid semver CLI version from package.json',
  )
}

/** Installation-owned dependencies supplied by a packaged CLI launcher. */
export type RunCliOptions = Pick<RunProfileOptions, 'packageManager'> & {
  /** Permit plugin commands for Desktop's existing profile; reserved for its installed carrier. */
  manageDesktopProfile?: boolean
}

/**
 * Run the public dsh command-line interface.
 * @param options - Package runtime and Desktop profile access supplied by the installation.
 * @returns a promise that settles when the selected command mode finishes.
 */
export async function runCli(options: RunCliOptions = {}): Promise<void> {
  const version = readCliVersion()
  const { manageDesktopProfile, ...profileOptions } = options
  const invocation = parseDshArgs(process.argv.slice(2), version, manageDesktopProfile)

  switch (invocation.mode) {
    case 'exit':
      process.exitCode = invocation.exitCode
      return
    case 'profile': {
      const [
        { getDshRuntimeVersion, loadLayeredEnv, StartupError },
        { runProfile },
      ] = await Promise.all([
        import('@deepseek-ai/dsh-app-boot'),
        import('./profile-boot.ts'),
      ])
      try {
        await runProfile({
          environment: loadLayeredEnv('dsh'),
          profile: invocation.profile,
          fromDefaultProfile: invocation.fromDefaultProfile,
          patchFiles: invocation.patches,
          args: invocation.args,
          ...profileOptions,
        })
      } catch (error) {
        if (!(error instanceof StartupError)) throw error
        const [{ resolveDshHome }, { reportStartupFailure }] = await Promise.all([
          import('@deepseek-ai/dsh-home-paths'),
          import('./startup-diagnostics.ts'),
        ])
        await reportStartupFailure(error, {
          home: resolveDshHome(),
          version: getDshRuntimeVersion(),
          profile: invocation.profile,
        })
        process.exit(1)
      }
      break
    }
    case 'plugin': {
      const { runPlugin } = await import('./plugin.ts')
      process.exitCode = await runPlugin(invocation.profile, invocation.args, options.packageManager)
      break
    }
    case 'dump-config': {
      const { runDumpConfig } = await import('./dump-config.ts')
      runDumpConfig(
        invocation.profile,
        invocation.defaultOnly,
        invocation.patches,
        invocation.fromDefaultProfile,
      )
      break
    }
    case 'dump-config-schema': {
      const { runDumpConfigSchema } = await import('./dump-config-schema.ts')
      await runDumpConfigSchema(invocation.profile, invocation.patches, invocation.fromDefaultProfile)
      break
    }
    default:
      invocation satisfies never
      throw new Error(`dsh: unhandled invocation mode ${JSON.stringify(invocation)}`)
  }
}

if (import.meta.main) {
  await runCli()
}
