import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { LlmAdapter } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import * as explainPlugin from '../src/index.ts'
import {
  BATCH_READ_TOOL_NAME,
  BATCH_SEARCH_TOOL_NAME,
  CODE_OUTLINE_TOOL_NAME,
  HARNESS_BATCH_TOOL_NAMES,
  isSecretFilePath,
  validateSafeRawPath,
  type HarnessBatchToolOutput,
} from '../src/harness-batch-tools.ts'
import { collectReadonlyTools } from '../src/readonly-ptc.ts'
import { createPresetRootAgent, executeToolCall } from './_helpers.ts'

class MockAdapter extends LlmAdapter {
  override async *stream(_options: GenerateOptions): AsyncIterable<StreamChunk> {
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: 'ok' } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

function assertBatchOutput(value: unknown): HarnessBatchToolOutput {
  if (typeof value !== 'object' || value === null) {
    throw new Error('expected HarnessBatchToolOutput object')
  }
  const ok: unknown = Reflect.get(value, 'ok')
  const total: unknown = Reflect.get(value, 'total')
  const succeeded: unknown = Reflect.get(value, 'succeeded')
  const failed: unknown = Reflect.get(value, 'failed')
  const truncated: unknown = Reflect.get(value, 'truncated')
  const output: unknown = Reflect.get(value, 'output')
  if (
    ok !== true
    || typeof total !== 'number'
    || typeof succeeded !== 'number'
    || typeof failed !== 'number'
    || typeof truncated !== 'boolean'
    || typeof output !== 'string'
  ) {
    throw new Error('unexpected HarnessBatchToolOutput shape')
  }
  return { ok: true, total, succeeded, failed, truncated, output }
}

describe('harness-batch-tools (avenlo_batch_read / avenlo_batch_search / avenlo_code_outline)', () => {
  let workspaceDir: string
  let outsideDir: string
  const cleanups: (() => Promise<void>)[] = []

  beforeEach(async () => {
    workspaceDir = await mkdtemp(join(tmpdir(), 'avenlo-batch-ws-'))
    outsideDir = await mkdtemp(join(tmpdir(), 'avenlo-batch-out-'))
  })

  afterEach(async () => {
    for (const dispose of cleanups.splice(0).reverse()) {
      await dispose()
    }
    await rm(workspaceDir, { recursive: true, force: true })
    await rm(outsideDir, { recursive: true, force: true })
  })

  async function createHost() {
    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
    ctx.llm.registerAdapter(['mock'], new MockAdapter())
    await mountAgentLoopTestHarness(ctx)
    await ctx.plugin(explainPlugin)

    const createRoot = async (id: string, agentPreset?: string): Promise<Agent> => {
      const handle = await createPresetRootAgent(ctx, id, {
        cwd: workspaceDir,
        ...(agentPreset === undefined ? {} : { agentPreset }),
      })
      cleanups.push(() => handle.dispose())
      return handle.agent
    }
    return { ctx, createRoot }
  }

  it('mounts on chat/super-agent roots and their subagents without ptcRuntime, stays isolated from standard/minimal, and keeps concise concurrency-safe metadata', async () => {
    const host = await createHost()
    const chatRoot = await host.createRoot('batch-chat-root', 'chat')
    const superRoot = await host.createRoot('batch-super-root', 'super-agent')
    const standardRoot = await host.createRoot('batch-standard-root', 'standard')
    const minimalRoot = await host.createRoot('batch-minimal-root', 'minimal')
    const defaultRoot = await host.createRoot('batch-default-root')

    const explicitSub = await host.ctx.agents.create({
      sessionId: SessionId('batch-super-sub-explicit'),
      agentOptions: { provider: 'mock', model: 'mock' },
      meta: { cwd: workspaceDir, agentPreset: 'super-agent', parentSession: superRoot.session.id, origin: 'subagent' },
    })
    const inheritedSub = await host.ctx.agents.create({
      sessionId: SessionId('batch-chat-sub-inherited'),
      agentOptions: { provider: 'mock', model: 'mock' },
      meta: { cwd: workspaceDir, parentSession: chatRoot.session.id, origin: 'subagent' },
    })
    const standardSub = await host.ctx.agents.create({
      sessionId: SessionId('batch-standard-sub'),
      agentOptions: { provider: 'mock', model: 'mock' },
      meta: { cwd: workspaceDir, parentSession: standardRoot.session.id, origin: 'subagent' },
    })
    cleanups.push(
      () => explicitSub.dispose(),
      () => inheritedSub.dispose(),
      () => standardSub.dispose(),
    )

    const sampleArgs: Readonly<Record<string, Record<string, unknown>>> = {
      [BATCH_READ_TOOL_NAME]: { targets: [{ path: 'a.ts' }] },
      [BATCH_SEARCH_TOOL_NAME]: { queries: [{ kind: 'text', pattern: 'hello' }] },
      [CODE_OUTLINE_TOOL_NAME]: { paths: ['a.ts'] },
    }

    for (const toolName of HARNESS_BATCH_TOOL_NAMES) {
      for (const enabled of [chatRoot, superRoot, explicitSub.agent, inheritedSub.agent]) {
        const def = enabled.ctx.tools.get(toolName, enabled)
        expect(def, `${toolName} should mount on ${String(enabled.session.id)}`).toBeDefined()
        if (def === undefined) throw new Error(`missing ${toolName}`)
        expect(def.description.length, `${toolName} description <= 260 chars`).toBeLessThanOrEqual(260)
        expect(def.isConcurrencySafe?.(sampleArgs[toolName])).toBe(true)
      }
      for (const blocked of [standardRoot, minimalRoot, defaultRoot, standardSub.agent]) {
        expect(blocked.ctx.tools.get(toolName, blocked), `${toolName} must not mount on ${String(blocked.session.id)}`).toBeUndefined()
      }
    }

    const readonlyNames = collectReadonlyTools(chatRoot.ctx.tools, chatRoot).map(entry => entry.name)
    for (const toolName of HARNESS_BATCH_TOOL_NAMES) {
      expect(readonlyNames).toContain(toolName)
    }
  })

  it('avenlo_batch_read reads slices concurrently, isolates per-target errors, and enforces security/binary/UTF-8 limits', async () => {
    const host = await createHost()
    const agent = await host.createRoot('batch-read-agent', 'chat')

    await mkdir(join(workspaceDir, 'src'), { recursive: true })
    await writeFile(join(workspaceDir, 'src/alpha.ts'), 'line1\nline2\nline3\nline4\n', 'utf8')
    await writeFile(join(workspaceDir, 'src/console.ts'), 'export const ok = 1\n', 'utf8')
    await writeFile(join(workspaceDir, 'src/empty.txt'), '', 'utf8')
    await writeFile(join(workspaceDir, '.env'), 'API_KEY=super-secret-value\n', 'utf8')
    await writeFile(join(workspaceDir, '.env.local'), 'SECRET=local-secret\n', 'utf8')
    await writeFile(join(workspaceDir, '.env.example'), 'API_KEY=your-key-here\n', 'utf8')
    await writeFile(join(workspaceDir, 'private.key'), 'SYNTHETIC-PRIVATE-FILE-CONTENT\n', 'utf8')
    await writeFile(join(workspaceDir, 'cert.pem'), '-----BEGIN CERTIFICATE-----\n', 'utf8')
    await writeFile(join(workspaceDir, 'id_rsa'), 'PRIVATE-SSH-KEY\n', 'utf8')
    await writeFile(join(workspaceDir, 'credentials.json'), '{"secret":"no"}\n', 'utf8')
    await writeFile(join(workspaceDir, 'bin.dat'), Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x00, 0x01, 0x02]))
    await writeFile(join(outsideDir, 'outside.txt'), 'OUTSIDE_SECRET_CONTENT\n', 'utf8')

    const linkPath = join(workspaceDir, 'escape-dir')
    await symlink(outsideDir, linkPath, process.platform === 'win32' ? 'junction' : 'dir')

    const res = await executeToolCall(host.ctx, {
      name: BATCH_READ_TOOL_NAME,
      callId: 'batch-read-1',
      agent,
      arguments: {
        targets: [
          { path: 'src/alpha.ts', start_line: 2, end_line: 3 },
          { path: '.env.example' },
          { path: 'src/console.ts' },
          { path: 'src/empty.txt' },
          { path: '.env' },
          { path: 'private.key' },
          { path: 'bin.dat' },
          { path: '../outside.txt' },
          { path: 'escape-dir/outside.txt' },
          { path: 'NUL' },
          { path: '\\??\\C:\\Windows\\win.ini' },
          { path: 'src/missing.ts' },
        ],
      },
    })

    expect(res.isError).toBe(false)
    if (res.isError) throw new Error('expected batch read to succeed with inline errors')
    const out = assertBatchOutput(res.value)
    expect(out.total).toBe(12)
    expect(out.succeeded).toBe(4)
    expect(out.failed).toBe(8)
    expect(out.truncated).toBe(false)

    expect(out.output).toContain('=== src/alpha.ts (lines 2-3 of 4) ===\n2: line2\n3: line3')
    expect(out.output).toContain('=== .env.example (lines 1-1 of 1) ===\n1: API_KEY=your-key-here')
    expect(out.output).toContain('=== src/console.ts (lines 1-1 of 1) ===\n1: export const ok = 1')
    expect(out.output).toContain('=== src/empty.txt (empty, 0 lines) ===')
    expect(out.output).not.toContain('super-secret-value')
    expect(out.output).not.toContain('BEGIN PRIVATE KEY')
    expect(out.output).not.toContain('OUTSIDE_SECRET_CONTENT')
    expect(out.output).toContain('blocked secret file')
    expect(out.output).toContain('binary file detected')
    expect(out.output).toContain('escapes workspace root')
    expect(out.output).toContain('blocked Windows reserved device name')
    expect(out.output).toContain('blocked Windows NT device prefix')

    // UTF-8 surrogate-safe truncation check
    await writeFile(join(workspaceDir, 'src/cjk.txt'), '中文测试🚀内容\n'.repeat(400), 'utf8')
    const truncRes = await executeToolCall(host.ctx, {
      name: BATCH_READ_TOOL_NAME,
      callId: 'batch-read-trunc',
      agent,
      arguments: {
        targets: [{ path: 'src/cjk.txt' }],
        max_bytes: 1024,
      },
    })
    expect(truncRes.isError).toBe(false)
    if (truncRes.isError) throw new Error('expected truncated read success')
    const truncOut = assertBatchOutput(truncRes.value)
    expect(truncOut.truncated).toBe(true)
    expect(Buffer.byteLength(truncOut.output, 'utf8')).toBeLessThanOrEqual(1024)
    expect(truncOut.output).not.toContain('\uFFFD')

    // Reject empty or >12 targets
    const emptyTargets = await executeToolCall(host.ctx, {
      name: BATCH_READ_TOOL_NAME,
      callId: 'batch-read-empty',
      agent,
      arguments: { targets: [] },
    })
    expect(emptyTargets.isError).toBe(true)
  })

  it('blocks Windows device prefixes, reserved DOS device names, and secret file patterns across helpers', () => {
    for (const badPath of [
      '\\??\\C:\\Windows\\System32',
      '/??/C:/Windows/System32',
      '\\\\?\\C:\\file.txt',
      '\\\\.\\PhysicalDrive0',
      'NUL',
      'sub/con.txt',
      'dir/PRN',
      'AUX.log',
      'COM1',
      'com9.json',
      'LPT1',
      'lpt9.dat',
    ]) {
      expect(() => { validateSafeRawPath(badPath) }, badPath).toThrow()
    }

    for (const safePath of ['src/console.ts', 'src/config.ts', 'src/auxiliary.ts', 'src/nullable.ts']) {
      expect(() => { validateSafeRawPath(safePath) }, safePath).not.toThrow()
    }

    for (const secret of ['.env', '.env.local', '.env.production', 'tls/server.pem', 'tls/priv.key', 'keys/id_rsa', 'keys/id_rsa.pub', 'cfg/credentials.json']) {
      expect(isSecretFilePath(secret), secret).toBe(true)
    }
    expect(isSecretFilePath('.env.example')).toBe(false)
    expect(isSecretFilePath('sub/.env.example')).toBe(false)
    expect(isSecretFilePath('src/keyboard.ts')).toBe(false)
  })

  it('avenlo_batch_search runs text/regex/glob queries in parallel, skips vendor/lock/binary/secrets, and isolates bad queries', async () => {
    const host = await createHost()
    const agent = await host.createRoot('batch-search-agent', 'super-agent')

    await mkdir(join(workspaceDir, 'src/nested'), { recursive: true })
    await mkdir(join(workspaceDir, 'node_modules/pkg'), { recursive: true })
    await mkdir(join(workspaceDir, 'dist'), { recursive: true })
    await mkdir(join(workspaceDir, '.git'), { recursive: true })

    await writeFile(join(workspaceDir, 'src/index.ts'), 'export const MAGIC_TOKEN = "hello"\nexport function findMe() { return 42 }\n', 'utf8')
    await writeFile(join(workspaceDir, 'src/nested/helper.ts'), 'export const helper = () => "magic_token_lower"\n', 'utf8')
    const longLinePrefix = `MAGIC_TOKEN${'a'.repeat(288)}`
    await writeFile(join(workspaceDir, 'src/readme.md'), `# Guide\nMAGIC_TOKEN docs\n${longLinePrefix}🧭 remainder\n`, 'utf8')
    await writeFile(join(workspaceDir, '.env.example'), 'MAGIC_TOKEN=example-only\n', 'utf8')

    // Ignored / blocked files containing MAGIC_TOKEN that must NEVER appear in results
    await writeFile(join(workspaceDir, 'node_modules/pkg/index.js'), 'const x = "MAGIC_TOKEN"\n', 'utf8')
    await writeFile(join(workspaceDir, 'dist/bundle.js'), 'const x = "MAGIC_TOKEN"\n', 'utf8')
    await writeFile(join(workspaceDir, '.git/HEAD'), 'MAGIC_TOKEN\n', 'utf8')
    await writeFile(join(workspaceDir, 'pnpm-lock.yaml'), 'MAGIC_TOKEN: 1.0.0\n', 'utf8')
    await writeFile(join(workspaceDir, 'src/app.min.js'), 'var a="MAGIC_TOKEN";\n', 'utf8')
    await writeFile(join(workspaceDir, 'src/app.js.map'), '{"sources":["MAGIC_TOKEN"]}\n', 'utf8')
    await writeFile(join(workspaceDir, '.env'), 'MAGIC_TOKEN=REAL_SECRET\n', 'utf8')
    await writeFile(join(workspaceDir, 'src/blob.bin'), Buffer.from('MAGIC_TOKEN\0binary'))

    const res = await executeToolCall(host.ctx, {
      name: BATCH_SEARCH_TOOL_NAME,
      callId: 'batch-search-1',
      agent,
      arguments: {
        queries: [
          { kind: 'text', pattern: 'MAGIC_TOKEN', case_sensitive: true },
          { kind: 'text', pattern: 'magic_token', case_sensitive: false, path: 'src' },
          { kind: 'regex', pattern: 'export\\s+function\\s+\\w+' },
          { kind: 'glob', pattern: 'src/**/*.{ts,md}' },
          { kind: 'regex', pattern: 'a'.repeat(300) },
          { kind: 'text', pattern: 'x', path: '../outside' },
        ],
      },
    })

    expect(res.isError).toBe(false)
    if (res.isError) throw new Error('expected batch search success')
    const out = assertBatchOutput(res.value)
    expect(out.total).toBe(6)
    expect(out.succeeded).toBe(4)
    expect(out.failed).toBe(2)

    expect(out.output).toContain('src/index.ts:1: export const MAGIC_TOKEN = "hello"')
    expect(out.output).toContain('.env.example:1: MAGIC_TOKEN=example-only')
    expect(out.output).toContain('src/nested/helper.ts:1:')
    expect(out.output).toContain('src/index.ts:2: export function findMe() { return 42 }')
    expect(out.output).toContain('src/readme.md')
    expect(out.output).toContain(`src/readme.md:3: ${longLinePrefix}...`)
    expect(out.output.isWellFormed()).toBe(true)

    // Skipped / secret files must never leak
    expect(out.output).not.toContain('node_modules')
    expect(out.output).not.toContain('dist/bundle.js')
    expect(out.output).not.toContain('.git/HEAD')
    expect(out.output).not.toContain('pnpm-lock.yaml')
    expect(out.output).not.toContain('app.min.js')
    expect(out.output).not.toContain('app.js.map')
    expect(out.output).not.toContain('REAL_SECRET')
    expect(out.output).not.toContain('blob.bin')
    expect(out.output).toContain('exceeds 256 characters')
    expect(out.output).toContain('escapes workspace root')
  })

  it('avenlo_code_outline extracts accurate 1-based symbols for TS/Py/Go/Rust/Java/MD/JSON/YAML and isolates errors', async () => {
    const host = await createHost()
    const agent = await host.createRoot('batch-outline-agent', 'chat')

    await writeFile(join(workspaceDir, 'sample.ts'), [
      '// top comment',
      'export interface User { id: string }',
      'export type UserId = string',
      'export enum Role { Admin, Guest }',
      'export class Service {',
      '  constructor(private name: string) {}',
      '  async fetchUser(id: string): Promise<User> {',
      '    if (id.length === 0) throw new Error("empty")',
      '    return { id }',
      '  }',
      '}',
      'export const formatName = (name: string): string => name.trim()',
      'export function runMain() {}',
    ].join('\n'), 'utf8')

    await writeFile(join(workspaceDir, 'sample.py'), [
      'class Worker:',
      '    def start(self):',
      '        pass',
      'async def fetch_all(url):',
      '    return url',
    ].join('\n'), 'utf8')

    await writeFile(join(workspaceDir, 'sample.go'), [
      'package main',
      'type Engine struct {}',
      'type Runner interface {}',
      'func (e *Engine) Run(id string) error { return nil }',
      'func main() {}',
    ].join('\n'), 'utf8')

    await writeFile(join(workspaceDir, 'sample.rs'), [
      'pub struct Cache { size: usize }',
      'pub trait Loader {}',
      'impl Cache {',
      '    pub async fn load(&self) {}',
      '}',
    ].join('\n'), 'utf8')

    await writeFile(join(workspaceDir, 'Sample.java'), [
      'public class Sample {',
      '  public static void main(String[] args) {}',
      '}',
    ].join('\n'), 'utf8')

    await writeFile(join(workspaceDir, 'doc.md'), [
      '# Title',
      '```bash',
      '# not a heading',
      '```',
      '## Architecture',
      '### SubSection',
    ].join('\n'), 'utf8')

    await writeFile(join(workspaceDir, 'config.json'), [
      '{',
      '  "name": "demo",',
      '  "nested": {',
      '    "inner": true',
      '  },',
      '  "version": "1.0.0"',
      '}',
    ].join('\n'), 'utf8')

    await writeFile(join(workspaceDir, 'settings.yaml'), [
      '# header comment',
      '---',
      'service: avenlo',
      '  nested_ignored: true',
      'limits:',
      '  max: 10',
    ].join('\n'), 'utf8')

    await writeFile(join(workspaceDir, '.env'), 'TOP_SECRET=1\n', 'utf8')

    const res = await executeToolCall(host.ctx, {
      name: CODE_OUTLINE_TOOL_NAME,
      callId: 'batch-outline-1',
      agent,
      arguments: {
        paths: [
          'sample.ts',
          'sample.py',
          'sample.go',
          'sample.rs',
          'Sample.java',
          'doc.md',
          'config.json',
          'settings.yaml',
          '.env',
        ],
      },
    })

    expect(res.isError).toBe(false)
    if (res.isError) throw new Error('expected code outline success')
    const out = assertBatchOutput(res.value)
    expect(out.total).toBe(9)
    expect(out.succeeded).toBe(8)
    expect(out.failed).toBe(1)

    // TS
    expect(out.output).toContain('L2: export interface User')
    expect(out.output).toContain('L3: export type UserId =')
    expect(out.output).toContain('L4: export enum Role')
    expect(out.output).toContain('L5: export class Service')
    expect(out.output).toContain('  L6: constructor(private name: string)')
    expect(out.output).toContain('  L7: async fetchUser(id: string)')
    expect(out.output).not.toContain('if (id.length')
    expect(out.output).toContain('L12: export const formatName = (name: string): string =>')
    expect(out.output).toContain('L13: export function runMain()')

    // Python
    expect(out.output).toContain('L1: class Worker')
    expect(out.output).toContain('  L2: def start(self)')
    expect(out.output).toContain('L4: async def fetch_all(url)')

    // Go
    expect(out.output).toContain('L2: type Engine struct')
    expect(out.output).toContain('L3: type Runner interface')
    expect(out.output).toContain('L4: func (e *Engine) Run(id string)')
    expect(out.output).toContain('L5: func main()')

    // Rust
    expect(out.output).toContain('L1: pub struct Cache')
    expect(out.output).toContain('L2: pub trait Loader')
    expect(out.output).toContain('L3: impl Cache')
    expect(out.output).toContain('  L4: pub async fn load(&self)')

    // Java
    expect(out.output).toContain('L1: public class Sample')
    expect(out.output).toContain('  L2: public static void main(String[] args)')

    // Markdown (fenced comment skipped)
    expect(out.output).toContain('L1: # Title')
    expect(out.output).not.toContain('# not a heading')
    expect(out.output).toContain('L5: ## Architecture')
    expect(out.output).toContain('L6: ### SubSection')

    // JSON (only top-level keys)
    expect(out.output).toContain('L2: "name"')
    expect(out.output).toContain('L3: "nested"')
    expect(out.output).toContain('L6: "version"')
    expect(out.output).not.toContain('"inner"')

    // YAML (only top-level keys)
    expect(out.output).toContain('L3: service')
    expect(out.output).toContain('L5: limits')
    expect(out.output).not.toContain('nested_ignored')

    // Secret blocked inline
    expect(out.output).toContain('=== .env (ERROR) ===')
    expect(out.output).not.toContain('TOP_SECRET')
  })
})
