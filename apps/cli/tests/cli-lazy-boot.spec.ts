import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { getDshRuntimeVersion } from '@deepseek-ai/dsh-app-boot'
import { execa } from 'execa'
import { describe, expect, it } from 'vitest'

const cliRoot = fileURLToPath(new URL('..', import.meta.url))
const bundledBin = resolve(cliRoot, 'lib/bin.js')
const compiledTypesBin = resolve(cliRoot, 'lib/types/bin.js')
const SPAWN_TIMEOUT_MS = 30_000

const STATIC_IMPORT_RE = /^\s*import\s+(?:[\s\S]*?\s+from\s+)?['"]([^'"]+)['"]/gmu
const DYNAMIC_BIN_CHUNK_RE = /import\(['"](\.\/bin-[^'"]+\.js)['"]\)/u

function collectStaticImportSpecifiers(entryPath: string): string[] {
  const visited = new Set<string>()
  const specifiers: string[] = []

  const visit = (filePath: string): void => {
    const normalized = resolve(filePath)
    if (visited.has(normalized)) return
    visited.add(normalized)

    const source = readFileSync(normalized, 'utf8')
    for (const match of source.matchAll(STATIC_IMPORT_RE)) {
      const specifier = match[1]
      if (specifier === undefined) continue
      specifiers.push(specifier)
      if (specifier.startsWith('.')) {
        visit(resolve(dirname(normalized), specifier))
      }
    }
  }

  visit(entryPath)
  return specifiers
}

async function runNode(args: readonly string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  const result = await execa(process.execPath, [...args], {
    input: '',
    timeout: SPAWN_TIMEOUT_MS,
    killSignal: 'SIGKILL',
    reject: false,
  })
  return {
    code: result.exitCode ?? -1,
    stdout: result.stdout,
    stderr: result.stderr,
  }
}

describe('dsh CLI lazy boot', () => {
  it('prints the runtime version from bundled lib/bin.js --version', async () => {
    const result = await runNode([bundledBin, '--version'])
    expect(result.code).toBe(0)
    expect(result.stderr).toBe('')
    expect(result.stdout.trim()).toBe(getDshRuntimeVersion())
  })

  it('prints the runtime version from compiled lib/types/bin.js --version', async () => {
    const result = await runNode([compiledTypesBin, '--version'])
    expect(result.code).toBe(0)
    expect(result.stderr).toBe('')
    expect(result.stdout.trim()).toBe(getDshRuntimeVersion())
  })

  it('does not eagerly import @deepseek-ai/dsh-app-boot on --version', async () => {
    const bundledSpecifiers = collectStaticImportSpecifiers(bundledBin)
    expect(bundledSpecifiers).not.toContain('@deepseek-ai/dsh-app-boot')

    const binWrapperSource = readFileSync(bundledBin, 'utf8')
    const chunkMatch = DYNAMIC_BIN_CHUNK_RE.exec(binWrapperSource)
    expect(chunkMatch?.[1]).toBeDefined()
    if (chunkMatch?.[1] !== undefined) {
      const chunkSpecifiers = collectStaticImportSpecifiers(resolve(dirname(bundledBin), chunkMatch[1]))
      expect(chunkSpecifiers).not.toContain('@deepseek-ai/dsh-app-boot')
    }

    const compiledSpecifiers = collectStaticImportSpecifiers(compiledTypesBin)
    expect(compiledSpecifiers).not.toContain('@deepseek-ai/dsh-app-boot')

    // Runtime verification: fail the subprocess if `--version` resolves `@deepseek-ai/dsh-app-boot`.
    const guardHook = [
      "import { registerHooks } from 'node:module'",
      'registerHooks({',
      '  resolve(specifier, context, nextResolve) {',
      "    if (specifier === '@deepseek-ai/dsh-app-boot' || specifier.includes('/app-boot/')) {",
      "      throw new Error('eagerly imported forbidden module: ' + specifier)",
      '    }',
      '    return nextResolve(specifier, context)',
      '  },',
      '})',
    ].join('\n')
    const guardImport = `data:text/javascript,${encodeURIComponent(guardHook)}`
    const runtimeResult = await runNode(['--import', guardImport, bundledBin, '--version'])
    expect(runtimeResult.code).toBe(0)
    expect(runtimeResult.stderr).toBe('')
    expect(runtimeResult.stdout.trim()).toBe(getDshRuntimeVersion())
  })
})
