/**
 * `ctx.execHosts.define()` sends only `fileOperation.toString()`, so the function must run with no module scope:
 * these evaluate its source in a fresh `node:vm` context holding only the globals a daemon supplies, and run hook-free
 * requests through it.
 */
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import * as fs from 'node:fs/promises'
import { tmpdir } from 'node:os'
import * as path from 'node:path'
import vm from 'node:vm'
import { describe, expect, it } from 'vitest'
import { fileOperation, type FileOperationEnv, type FileOperationRequest } from '@deepseek-ai/dsh-util-file-operations'

type RemoteFunction = (request: FileOperationRequest, env: FileOperationEnv) => Promise<unknown>

/** The documented daemon globals the source may reference, plus the bundler's `__name` helper. */
function daemonGlobals(): Record<string, unknown> {
  return {
    Buffer, TextDecoder, Number, Object, Date, Math,
    // A bundler that keeps function names wraps declarations in `__name`; the daemon worker supplies it the same way.
    __name: <T>(value: T): T => value,
  }
}

/** Evaluate the source the way a daemon does: no imports, no module scope, no `process` or `require`. */
function compile(): RemoteFunction {
  return vm.runInNewContext(`(${fileOperation.toString()})`, daemonGlobals()) as RemoteFunction
}

describe('fileOperation source is self-contained', () => {
  it('runs a hook-free request in a bare context', async (context) => {
    const dir = await mkdtemp(path.join(tmpdir(), 'dsh-fs-operation-vm-'))
    // Only the directory this test created is removed.
    context.onTestFinished(() => rm(dir, { recursive: true, force: true }))
    const remote = compile()
    const env = { fs, path, platform: process.platform, cwd: dir }
    const file = path.join(dir, 'a.txt')

    expect(await remote({ op: 'write', path: file, display: file, content: 'one\r\ntwo\r\n', expected: undefined, basisMaxBytes: 1024 }, env))
      .toMatchObject({ operation: 'create', before: null })
    expect(await remote({ op: 'read', path: file, display: file }, env)).toBe('one\r\ntwo\r\n')
    expect(await remote({ op: 'readRegular', path: 'a.txt', cwd: undefined }, env))
      .toMatchObject({ status: 'file', display: file, info: { type: 'file', size: 10 }, content: 'one\r\ntwo\r\n' })
    expect(await remote({ op: 'edit', path: file, display: file, edit: { oldString: 'two', newString: 'dos', replaceAll: false }, expected: undefined }, env))
      .toMatchObject({ before: 'one\ntwo\n', after: 'one\ndos\n' })
    expect(await remote({ op: 'list', path: dir, display: dir }, env)).toMatchObject([{ name: 'a.txt', info: { type: 'file', size: 10 } }])
    expect(await readFile(file, 'utf8')).toBe('one\r\ndos\r\n')
    // The streamed-read step lives in the same source, so the text rules travel with it. Its arrays come from the
    // other realm, so their bytes are compared rather than their identity.
    const step = await remote({ op: 'text', bytes: Uint8Array.of(0xe2), tail: new Uint8Array(0), offset: 0, final: false, display: file }, env) as {
      text: string
      tail: Uint8Array
    }
    expect([step.text, [...step.tail]]).toEqual(['', [0xe2]])
  })

  it('reports a rule failure as a coded error without module scope', async (context) => {
    const dir = await mkdtemp(path.join(tmpdir(), 'dsh-fs-operation-vm-'))
    context.onTestFinished(() => rm(dir, { recursive: true, force: true }))
    const remote = compile()
    const env = { fs, path, platform: process.platform, cwd: dir }
    const file = path.join(dir, 'bin')
    await writeFile(file, Buffer.from([0x68, 0x00, 0x69]))
    await expect(remote({ op: 'read', path: file, display: file }, env)).rejects.toMatchObject({
      code: 'FS_NOT_TEXT', message: `cannot read "${file}": binary file`,
    })
  })

  it('reads a failure of the machine\'s fs, which comes from another realm, by its fields', async (context) => {
    const dir = await mkdtemp(path.join(tmpdir(), 'dsh-fs-operation-vm-'))
    context.onTestFinished(() => rm(dir, { recursive: true, force: true }))
    const remote = compile()
    const file = path.join(dir, 'a.txt')
    await writeFile(file, 'a')
    const removing = (failure: Error): FileOperationEnv =>
      ({ fs: { ...fs, rm: () => Promise.reject(failure) }, path, platform: process.platform, cwd: dir })
    const request: FileOperationRequest = { op: 'delete', path: file, display: file, expected: undefined, basisMaxBytes: 0 }
    // Neither message gains the `<name>: ` prefix that stringifying the error would add.
    const refusal = Object.assign(new Error(`cannot rm "${file}": file access denied under read-only mode`), { name: 'SandboxError', code: 'SANDBOX_DENIED' })
    await expect(remote(request, removing(refusal))).rejects.toMatchObject({ code: 'FS_SANDBOX_DENIED', message: refusal.message })
    const busy = Object.assign(new Error('resource busy'), { code: 'EBUSY' })
    await expect(remote(request, removing(busy))).rejects.toMatchObject({ code: 'FS_IO_ERROR', message: `cannot delete "${file}": resource busy` })
    expect(await readFile(file, 'utf8')).toBe('a')
  })

  it('reports CRLF, indentation drift, lone CR, and Dice nearest-line diagnostics inside isolated VM and new Function scopes', async (context) => {
    const dir = await mkdtemp(path.join(tmpdir(), 'dsh-fs-operation-vm-'))
    context.onTestFinished(() => rm(dir, { recursive: true, force: true }))
    const vmRemote = compile()
    // Also verify direct `new Function` evaluation with zero module closure scope.
    // oxlint-disable-next-line typescript/no-implied-eval -- explicit test proving zero external closure scope
    const fnFactory = new Function('__name', `return (${fileOperation.toString()})`) as (nameHelper: <T>(value: T) => T) => RemoteFunction
    const fnRemote = fnFactory(<T>(value: T): T => value)
    const env: FileOperationEnv = { fs, path, platform: process.platform, cwd: dir }

    for (const remote of [vmRemote, fnRemote]) {
      // 1. Indentation drift + CRLF context (multi-line so leading spaces cannot match as a substring)
      const indentFile = path.join(dir, 'indent.ts')
      await writeFile(indentFile, 'function demo() {\r\n    return computeScore(value)\r\n}\r\n')
      await expect(remote(
        { op: 'edit', path: indentFile, display: 'indent.ts', edit: { oldString: 'function demo() {\n  return computeScore(value)\n}', newString: 'function demo() {\n  return 0\n}', replaceAll: false }, expected: undefined },
        env,
      )).rejects.toMatchObject({
        code: 'FS_EDIT_NOT_FOUND',
        message: 'Indentation or whitespace mismatch at lines 1–3 in "indent.ts": line 2 has 4 spaces leading whitespace (expected 2 spaces); actual "return computeScore(value)" (file uses CRLF line endings)',
      })

      // 2. LF file with CRLF old_string + Dice closest-line hint
      const diceFile = path.join(dir, 'dice.ts')
      await writeFile(diceFile, 'const alpha = 1\nconst computeDiagnosticScore = calculateTotal(items)\nconst omega = 2\n')
      await expect(remote(
        { op: 'edit', path: diceFile, display: 'dice.ts', edit: { oldString: 'const computeDiagnosticScore = calculateSum(items)\r\nconst extra = 3', newString: 'x', replaceAll: false }, expected: undefined },
        env,
      )).rejects.toMatchObject({
        code: 'FS_EDIT_NOT_FOUND',
        message: 'old_string was not found in "dice.ts" (file uses LF line endings; old_string contained CRLF). Nearest similar content near line 2: "const computeDiagnosticScore = calculateTotal(items)"',
      })

      // 3. Mixed CRLF/LF line endings note
      const mixedFile = path.join(dir, 'mixed.ts')
      await writeFile(mixedFile, 'first\r\nsecond\nthird\n')
      await expect(remote(
        { op: 'edit', path: mixedFile, display: 'mixed.ts', edit: { oldString: 'zzz_unmatched_xyz', newString: 'y', replaceAll: false }, expected: undefined },
        env,
      )).rejects.toMatchObject({
        code: 'FS_EDIT_NOT_FOUND',
        message: 'old_string was not found in "mixed.ts" (file uses mixed CRLF/LF line endings)',
      })

      // 4. Lone CR prevented literal match
      const loneCrFile = path.join(dir, 'lone-cr.txt')
      await writeFile(loneCrFile, 'alpha\rbeta\n')
      await expect(remote(
        { op: 'edit', path: loneCrFile, display: 'lone-cr.txt', edit: { oldString: 'alpha\nbeta', newString: 'ok', replaceAll: false }, expected: undefined },
        env,
      )).rejects.toMatchObject({
        code: 'FS_EDIT_NOT_FOUND',
        message: 'old_string was not found in "lone-cr.txt": lone \\r line endings prevented a literal match at lines 1–2',
      })
    }
  })

  it('eliminates quadratic whitespace ReDoS and giant-file edit-diagnostic stalls', async (context) => {
    const dir = await mkdtemp(path.join(tmpdir(), 'dsh-fs-operation-perf-'))
    context.onTestFinished(() => rm(dir, { recursive: true, force: true }))
    const remote = compile()
    const env: FileOperationEnv = { fs, path, platform: process.platform, cwd: dir }

    // 1. 100k leading spaces followed by 'a\n' (previously 16,196 ms ReDoS)
    const redosFile = path.join(dir, 'redos.txt')
    await writeFile(redosFile, `${' '.repeat(100_000)}a\n`)
    const redosIndentFile = path.join(dir, 'redos-indent.txt')
    await writeFile(redosIndentFile, `header\n${' '.repeat(100_000)}a\n`)
    const redosStart = performance.now()
    await expect(remote(
      { op: 'edit', path: redosFile, display: 'redos.txt', edit: { oldString: '  a\nb', newString: 'x', replaceAll: false }, expected: undefined },
      env,
    )).rejects.toMatchObject({ code: 'FS_EDIT_NOT_FOUND' })
    await expect(remote(
      { op: 'edit', path: redosIndentFile, display: 'redos-indent.txt', edit: { oldString: 'header\n  a\n', newString: 'header\n  x\n', replaceAll: false }, expected: undefined },
      env,
    )).rejects.toMatchObject({
      code: 'FS_EDIT_NOT_FOUND',
      message: 'Indentation or whitespace mismatch at lines 1–3 in "redos-indent.txt": line 2 has 100000 spaces leading whitespace (expected 2 spaces); actual "a"',
    })
    expect(performance.now() - redosStart).toBeLessThan(500)

    // 2. 100k-line file x 50-line oldString (previously 2,138 ms Θ(N×M) stall)
    const giantFile = path.join(dir, 'giant.txt')
    const giantContent = Array.from({ length: 100_000 }, (_, i) => `line_${i}`).join('\n')
    const oldBlock = Array.from({ length: 50 }, (_, i) => `missing_${i}`).join('\n')
    await writeFile(giantFile, giantContent)
    const giantStart = performance.now()
    await expect(remote(
      { op: 'edit', path: giantFile, display: 'giant.txt', edit: { oldString: oldBlock, newString: 'y', replaceAll: false }, expected: undefined },
      env,
    )).rejects.toMatchObject({
      code: 'FS_EDIT_NOT_FOUND',
      message: 'old_string was not found in "giant.txt"',
    })
    expect(performance.now() - giantStart).toBeLessThan(500)

    // 3. Minified long lines (> 2,000 chars) skip Dice computation without stalling
    const minifiedFile = path.join(dir, 'bundle.min.js')
    const longLine = `const minifiedChunk=${'alphaBetaGammaDelta'.repeat(200)};`
    await writeFile(minifiedFile, `${longLine}\nconst targetMetric = computeValue(input)\n`)
    const minStart = performance.now()
    await expect(remote(
      { op: 'edit', path: minifiedFile, display: 'bundle.min.js', edit: { oldString: 'const targetMetric = computeTotal(input)', newString: 'z', replaceAll: false }, expected: undefined },
      env,
    )).rejects.toMatchObject({
      code: 'FS_EDIT_NOT_FOUND',
      message: 'old_string was not found in "bundle.min.js". Nearest similar content near line 2: "const targetMetric = computeValue(input)"',
    })
    expect(performance.now() - minStart).toBeLessThan(500)

    // 4. Adversarial repeated-line KMP window inside scan cap (previously 11,226 ms O(N*M) stall)
    const kmpFile = path.join(dir, 'kmp-adversarial.txt')
    await writeFile(kmpFile, `${' '.repeat(45)}a\n`.repeat(19_999))
    const kmpStart = performance.now()
    await expect(remote(
      { op: 'edit', path: kmpFile, display: 'kmp-adversarial.txt', edit: { oldString: `${'a\n'.repeat(10_000)}b`, newString: 'z', replaceAll: false }, expected: undefined },
      env,
    )).rejects.toMatchObject({
      code: 'FS_EDIT_NOT_FOUND',
      message: 'old_string was not found in "kmp-adversarial.txt". Nearest similar content near line 1: "a"',
    })
    expect(performance.now() - kmpStart).toBeLessThan(500)
  })

  it('runs concurrent list with 320+ entries, symlinks, limits, and abort inside isolated VM and new Function scopes', async (context) => {
    const dir = await mkdtemp(path.join(tmpdir(), 'dsh-fs-operation-list-vm-'))
    context.onTestFinished(() => rm(dir, { recursive: true, force: true }))
    const listed = path.join(dir, 'listed')
    const targetDir = path.join(dir, 'target-dir')
    await mkdir(listed)
    await mkdir(targetDir)
    const count = 320
    await Promise.all(Array.from({ length: count }, (_, i) =>
      writeFile(path.join(listed, `f-${String(count - 1 - i).padStart(3, '0')}.txt`), 'ok'),
    ))
    await symlink(targetDir, path.join(listed, 'sym-dir'), process.platform === 'win32' ? 'junction' : 'dir')

    const vmRemote = compile()
    // oxlint-disable-next-line typescript/no-implied-eval -- explicit test proving zero external closure scope
    const fnFactory = new Function('__name', `return (${fileOperation.toString()})`) as (nameHelper: <T>(value: T) => T) => RemoteFunction
    const fnRemote = fnFactory(<T>(value: T): T => value)
    const targetReal = await realpath(targetDir)

    for (const remote of [vmRemote, fnRemote]) {
      const env: FileOperationEnv = { fs, path, platform: process.platform, cwd: dir }
      const entries = await remote({ op: 'list', path: listed, display: listed }, env) as Array<{ name: string; real: string; info: { type: string } | null }>
      expect(entries).toHaveLength(count + 1)
      expect(entries[0]?.name).toBe('f-000.txt')
      expect(entries[count]?.name).toBe('sym-dir')
      expect(entries[count]?.real).toBe(targetReal)
      expect(entries[count]?.info?.type).toBe('directory')

      await expect(remote(
        { op: 'list', path: listed, display: listed },
        { ...env, limits: { maxMessageBytes: 4096 + 512 } },
      )).rejects.toMatchObject({ code: 'FS_TOO_LARGE' })

      await expect(remote(
        { op: 'list', path: listed, display: listed },
        { ...env, signal: AbortSignal.abort() },
      )).rejects.toMatchObject({ code: 'FS_ABORTED' })
    }
  })
})
