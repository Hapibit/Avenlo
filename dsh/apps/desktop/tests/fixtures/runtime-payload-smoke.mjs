/** Exercise filtered Desktop native and HTML dependencies under its Electron Node runtime. */

import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import { checkPnpm } from './pnpm-smoke.mjs'

const runtime = process.argv[2]
assert.ok(runtime, 'Pass the filtered resources/dsh directory')
const root = realpathSync(resolve(runtime))
const unpackedRoot = root.replace(/([\\/])app\.asar(?=[\\/]|$)/u, '$1app.asar.unpacked')
const rootPrefix = root.endsWith(sep) ? root : `${root}${sep}`
const unpackedRootPrefix = unpackedRoot.endsWith(sep) ? unpackedRoot : `${unpackedRoot}${sep}`
const isInsidePackagedRoot = candidate => (
  candidate === root
  || candidate.startsWith(rootPrefix)
  || (unpackedRoot !== root && (candidate === unpackedRoot || candidate.startsWith(unpackedRootPrefix)))
)
const descriptor = JSON.parse(readFileSync(join(root, 'desktop-runtime.json'), 'utf8'))
assert.equal(process.versions.node, descriptor.release.nodeVersion, 'Run with the Electron Node runtime version')
assert.equal(process.platform, descriptor.platform)
assert.equal(process.arch, descriptor.arch)
const resourcesRuntime = process.argv[3] ?? join(dirname(root), 'runtime')
const requireRuntime = createRequire(join(root, 'package.json'))
const scratch = mkdtempSync(join(tmpdir(), 'dsh-runtime-payload-'))

/** Spawn only a fixed Node program and await the terminal's drained exit event. */
async function checkPty() {
  const pty = requireRuntime('node-pty')
  const script = join(scratch, 'pty.cjs')
  writeFileSync(script, "process.stdout.write('runtime-payload-pty-ok\\n')\n", { flag: 'wx', mode: 0o600 })
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => (
    /^(?:path|systemroot|windir|comspec|ELECTRON_RUN_AS_NODE)$/iu.test(name)
  )))
  Object.assign(env, { HOME: scratch, USERPROFILE: scratch, TMP: scratch, TEMP: scratch, TMPDIR: scratch })
  env.DSH_DESKTOP_NODE_EXECUTABLE = process.execPath
  env.PATH = `${join(resourcesRuntime, 'bin')}${delimiter}${env.PATH ?? env.Path ?? ''}`
  // A Windows GUI executable needs a console-owning shell when launched inside ConPTY.
  const executable = process.platform === 'win32' ? process.env.ComSpec : process.execPath
  const args = process.platform === 'win32' ? ['/d', '/c', 'node', script] : [script]
  // Mirror the product's Windows allocation: the console host node-pty ships.
  const terminal = pty.spawn(executable, args, {
    cwd: scratch, env, cols: 80, rows: 24,
    ...(process.platform === 'win32' ? { useConptyDll: true } : {}),
  })
  let output = ''
  let exited = false
  let timedOut = false
  let exitSubscription
  const exit = new Promise(resolveExit => {
    exitSubscription = terminal.onExit(event => {
      exited = true
      resolveExit(event)
    })
  })
  const dataSubscription = terminal.onData(data => { output += data })
  let timer
  try {
    const deadline = new Promise((_, reject) => {
      timer = setTimeout(() => {
        timedOut = true
        reject(new Error('Packaged PTY did not exit within 45 seconds'))
      }, 45_000)
    })
    const result = await Promise.race([exit, deadline])
    assert.equal(timedOut, false)
    assert.ok(result.signal === undefined || result.signal === 0, 'PTY exited without a signal')
    assert.equal(result.exitCode, 0)
    assert.match(output, /runtime-payload-pty-ok/u)
  } finally {
    clearTimeout(timer)
    dataSubscription.dispose()
    try {
      // node-pty's Windows natural-exit event closes output but leaves its ConPTY worker owned by kill().
      if (!exited || process.platform === 'win32') terminal.kill()
      await exit
    } finally {
      exitSubscription.dispose()
    }
  }
}

/** Exercise grep and glob operations with the search tool's resolved native executable. */
async function checkSearch() {
  const { resolveRgPath } = await import(pathToFileURL(requireRuntime.resolve('@deepseek-ai/dsh-tool-fs-search')).href)
  const executable = await resolveRgPath()
  const name = 'ripgrep-smoke.txt'
  const marker = 'desktop-ripgrep-smoke'
  writeFileSync(join(scratch, name), `${marker}\n`, { flag: 'wx', mode: 0o600 })
  const run = args => execFileSync(executable, ['--no-config', ...args], {
    cwd: scratch, encoding: 'utf8', timeout: 45_000, windowsHide: true,
    env: Object.fromEntries(Object.entries(process.env).filter(([name]) => /^(?:systemroot|windir)$/iu.test(name))),
  }).trim().replaceAll('\\', '/')
  assert.equal(run(['--no-heading', '--no-filename', '--line-number', '--fixed-strings', '--', marker, name]), `1:${marker}`)
  assert.equal(run(['--files', '--glob', name, '.']), `./${name}`)
}

/** Resolve one system function through Koffi's packaged native module. */
function checkKoffi() {
  const koffi = requireRuntime('koffi')
  const library = koffi.load(process.platform === 'win32' ? 'kernel32.dll' : null)
  try {
    const getPid = process.platform === 'win32'
      ? library.func('uint32_t __stdcall GetCurrentProcessId(void)')
      : library.func('int getpid(void)')
    assert.equal(getPid(), process.pid)
  } finally {
    library.unload()
  }
}

/** Encode and decode a pixel through the packaged libvips binary. */
async function checkSharp() {
  const sharp = requireRuntime('sharp')
  const pixel = Buffer.from([17, 103, 231])
  const png = await sharp(pixel, { raw: { width: 1, height: 1, channels: 3 } }).png().toBuffer()
  const decoded = await sharp(png).raw().toBuffer({ resolveWithObject: true })
  assert.equal(decoded.info.width, 1)
  assert.equal(decoded.info.height, 1)
  assert.equal(decoded.info.channels, 3)
  assert.deepEqual(decoded.data, pixel)
}

/** Exercise Domino parsing through the HTML converter and GFM plugin used by web_fetch. */
function checkHtml() {
  const Turndown = requireRuntime('turndown')
  const { gfm } = requireRuntime('@joplin/turndown-plugin-gfm')
  const converter = new Turndown({ bulletListMarker: '-' })
  converter.use(gfm)
  const markdown = converter.turndown('<p>A &amp; B &copy;</p><ul><li>first</li><li>second</li></ul>'
    + '<table><thead><tr><th>Name</th><th>Value</th></tr></thead><tbody><tr><td>x</td><td>7</td></tr></tbody></table>')
  assert.match(markdown, /A & B ©/u)
  assert.match(markdown, /-\s+first\n-\s+second/u)
  assert.match(markdown, /\| Name \| Value \|/u)
  assert.match(markdown, /\| x\s+\| 7\s+\|/u)
}

/** Probe packaged cua-worker-entry.js over NDJSON stdin/stdout under ELECTRON_RUN_AS_NODE=1. */
async function probeCuaWorkerEntry(workerEntryPath) {
  await new Promise((resolveProbe, rejectProbe) => {
    const child = spawn(process.execPath, [workerEntryPath, '--cua-worker'], {
      cwd: scratch,
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    let stdoutBuf = ''
    let stderrBuf = ''
    let readySeen = false
    const timer = setTimeout(() => {
      child.kill()
      rejectProbe(new Error(`Timed out waiting for cua-worker health NDJSON; stderr=${stderrBuf}`))
    }, 10_000)

    child.stderr.on('data', chunk => {
      stderrBuf += String(chunk)
    })
    child.on('error', err => {
      clearTimeout(timer)
      rejectProbe(err)
    })
    child.stdout.on('data', chunk => {
      stdoutBuf += String(chunk)
      const lines = stdoutBuf.split('\n')
      stdoutBuf = lines.pop() ?? ''
      for (const rawLine of lines) {
        const line = rawLine.trim()
        if (line.length === 0) continue
        const msg = JSON.parse(line)
        if (!readySeen && msg.type === 'ready') {
          readySeen = true
          child.stdin.write(`${JSON.stringify({ id: 'smoke-h1', op: 'health', params: { probeDriver: true } })}\n`)
          continue
        }
        if (msg.id === 'smoke-h1') {
          clearTimeout(timer)
          child.stdin.end()
          try {
            assert.equal(msg.ok, true, `Expected worker health ok=true, got ${JSON.stringify(msg)}`)
            assert.equal(msg.result?.ok, true)
            assert.equal(msg.result?.driverLoaded, true)
            resolveProbe()
          } catch (err) {
            rejectProbe(err)
          }
          return
        }
      }
    })
    child.on('exit', code => {
      if (!readySeen) {
        clearTimeout(timer)
        rejectProbe(new Error(`cua-worker-entry exited early (${String(code)}): ${stderrBuf}`))
      }
    })
  })
}

/** Verify packaged @trycua/cua-driver@0.28.0 native runtime loads strictly from packaged root and enumerates tools cleanly. */
async function checkCuaDriver() {
  const observationEntry = realpathSync(resolve(requireRuntime.resolve('@deepseek-ai/dsh-avenlo-observation')))
  assert.ok(
    isInsidePackagedRoot(observationEntry),
    `Expected @deepseek-ai/dsh-avenlo-observation inside ${root}, resolved to ${observationEntry}`,
  )
  let searchDir = dirname(observationEntry)
  let cuaDriverPkgDir
  while (isInsidePackagedRoot(searchDir)) {
    const candidatePkgDir = join(searchDir, 'node_modules', '@trycua', 'cua-driver')
    if (existsSync(join(candidatePkgDir, 'package.json'))) {
      cuaDriverPkgDir = candidatePkgDir
      break
    }
    if (searchDir === root || searchDir === unpackedRoot) break
    const parentDir = dirname(searchDir)
    if (parentDir === searchDir) break
    searchDir = parentDir
  }
  assert.ok(
    cuaDriverPkgDir !== undefined,
    `Expected @trycua/cua-driver/package.json inside ${root} starting from ${dirname(observationEntry)}`,
  )
  const resolvedPkgDir = realpathSync(cuaDriverPkgDir)
  assert.ok(
    isInsidePackagedRoot(resolvedPkgDir),
    `Expected @trycua/cua-driver package directory strictly inside packaged root ${root}, resolved to ${resolvedPkgDir}`,
  )
  const cuaDriverPkg = JSON.parse(readFileSync(join(resolvedPkgDir, 'package.json'), 'utf8'))
  const rootExport = cuaDriverPkg.exports?.['.']
  const rawCuaDriverEntry = (typeof rootExport === 'string' ? rootExport : rootExport?.import) ?? cuaDriverPkg.main ?? './dist/index.js'
  const cuaDriverEntry = realpathSync(resolve(resolvedPkgDir, rawCuaDriverEntry))
  assert.ok(
    isInsidePackagedRoot(cuaDriverEntry),
    `Expected @trycua/cua-driver strictly inside packaged root ${root}, resolved to ${cuaDriverEntry}`,
  )
  const unpackedCuaDriverEntry = cuaDriverEntry.replace(/([\\/])app\.asar(?=[\\/]|$)/u, '$1app.asar.unpacked')
  let importCuaDriverEntry = cuaDriverEntry
  if (unpackedRoot !== root) {
    assert.ok(
      existsSync(unpackedCuaDriverEntry),
      `Expected unpacked @trycua/cua-driver entry at ${unpackedCuaDriverEntry}`,
    )
    importCuaDriverEntry = realpathSync(unpackedCuaDriverEntry)
  }
  assert.ok(
    isInsidePackagedRoot(importCuaDriverEntry),
    `Expected @trycua/cua-driver import entry strictly inside packaged root ${root}, resolved to ${importCuaDriverEntry}`,
  )

  const observationModule = await import(pathToFileURL(observationEntry).href)
  assert.equal(
    typeof observationModule.resolveCuaWorkerLaunchSpec,
    'function',
    'Expected @deepseek-ai/dsh-avenlo-observation to export resolveCuaWorkerLaunchSpec()',
  )
  const launchSpec = observationModule.resolveCuaWorkerLaunchSpec()
  assert.ok(Array.isArray(launchSpec?.args), 'Expected resolveCuaWorkerLaunchSpec().args to be an array')
  const rawWorkerArg = launchSpec.args.find(arg => typeof arg === 'string' && arg.endsWith('.js'))
  assert.ok(
    typeof rawWorkerArg === 'string' && rawWorkerArg.length > 0,
    `Expected a .js worker script path in resolveCuaWorkerLaunchSpec().args, got ${JSON.stringify(launchSpec.args)}`,
  )
  assert.ok(existsSync(rawWorkerArg), `Expected CUA worker script to exist at ${rawWorkerArg}`)
  const workerPath = realpathSync(rawWorkerArg)
  assert.ok(
    isInsidePackagedRoot(workerPath),
    `Expected CUA worker script strictly inside packaged root ${root}, resolved to ${workerPath}`,
  )
  assert.ok(existsSync(workerPath), `Expected CUA worker script to exist at ${workerPath}`)
  await probeCuaWorkerEntry(workerPath)

  const cuaDriverModule = await import(pathToFileURL(importCuaDriverEntry).href)
  assert.equal(typeof cuaDriverModule?.CuaDriver?.create, 'function', 'Expected @trycua/cua-driver CuaDriver.create')

  const { loadCuaDriverModule } = observationModule
  const { CuaDriver } = await loadCuaDriverModule()
  const driver = CuaDriver.create(undefined)
  try {
    assert.equal(driver.isAvailable(), true, 'Expected CuaDriver.isAvailable() to be true')
    const meta = await driver.metadata()
    assert.equal(meta.driverVersion, '0.28.0', `Expected CuaDriver version 0.28.0, got ${String(meta.driverVersion)}`)
    const parsedTools = JSON.parse(await driver.listToolsJson())
    const toolList = Array.isArray(parsedTools) ? parsedTools : parsedTools?.tools
    assert.ok(Array.isArray(toolList) && toolList.length >= 56, `Expected >= 56 CuaDriver tools, got ${String(toolList?.length)}`)
    const cursorState = await driver.getAgentCursorState({ session: 'default' })
    assert.ok(cursorState !== null && typeof cursorState === 'object', 'Expected CuaDriver.getAgentCursorState() object')
    const windowsResult = await driver.listWindows({ onScreenOnly: true })
    assert.ok(Array.isArray(windowsResult?.windows), 'Expected CuaDriver.listWindows() array')
  } finally {
    await driver.shutdown().catch(() => undefined)
    driver.uniffiDestroy?.()
  }
}

try {
  const builtin = requireRuntime('node-addon-require-builtin')
  assert.equal(typeof builtin.requireBuiltin('internal/modules/esm/loader').getOrInitializeCascadedLoader, 'function')
  console.error('runtime payload: pnpm')
  await checkPnpm(resourcesRuntime)
  console.error('runtime payload: koffi')
  checkKoffi()
  console.error('runtime payload: sharp')
  await checkSharp()
  console.error('runtime payload: html')
  checkHtml()
  console.error('runtime payload: cuaDriver')
  await checkCuaDriver()
  console.error('runtime payload: pty')
  await checkPty()
  console.error('runtime payload: search')
  await checkSearch()
  console.error('runtime payload: checks complete; awaiting process exit')
} finally {
  // This private tree contains only fixture files; Windows may release handles after terminal exit.
  await rm(scratch, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 })
}

// Natural event-loop drain includes node-pty's worker and console-list helper teardown.
process.once('beforeExit', () => {
  console.log(JSON.stringify({ node: process.versions.node, platform: process.platform, arch: process.arch,
    koffi: true, sharp: true, html: true, cuaDriver: true, pty: true, pnpm: true, grep: true, glob: true }))
})
