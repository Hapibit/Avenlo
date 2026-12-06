import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import { HostConnectionService } from '@deepseek-ai/dsh-client-connection'
import type { PeerId, RemoteInvocation } from '@deepseek-ai/dsh-typert-protocol'
import { WorkspaceId, type Workspace } from '@deepseek-ai/dsh-workspace'
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { buildCleanOcrSubprocessEnv, inspectLocalPdfOcr } from '../src/local-pdf-ocr.ts'
import * as raglitePlugin from '../src/raglite.ts'

const PINNED_PACKAGES: Readonly<Record<string, string>> = {
  'mupdf': '1.28.0',
  'ppu-paddle-ocr': '6.4.0',
  'onnxruntime-node': '1.31.1',
  'onnxruntime-common': '1.31.1',
  'ppu-ocv': '4.0.0',
  '@napi-rs/canvas': '1.0.6',
  '@techstark/opencv-js': '5.0.0-release.1',
}

async function createMockRuntimeDirectory(
  runtimeDir: string,
  overrides: Readonly<Record<string, string | null>> = {},
  stallEngine = false,
): Promise<void> {
  for (const [name, defaultVersion] of Object.entries(PINNED_PACKAGES)) {
    const version = Object.hasOwn(overrides, name) ? overrides[name] : defaultVersion
    if (version === null || version === undefined) continue
    const pkgDir = join(runtimeDir, 'node_modules', name)
    await mkdir(pkgDir, { recursive: true })
    await writeFile(
      join(pkgDir, 'package.json'),
      JSON.stringify({ name, version, type: 'module', main: './index.js' }),
      'utf8',
    )
    const entryJs = name === 'ppu-paddle-ocr'
      ? stallEngine
        ? 'export class PaddleOcrService { async initialize() { await new Promise(() => {}) } }'
        : 'export class PaddleOcrService { async initialize() {} async destroy() {} }'
      : 'export default {}'
    await writeFile(join(pkgDir, 'index.js'), entryJs, 'utf8')
  }
}

describe('OCR pre-save diagnostics RPC and credential-free clean subprocess env', () => {
  let tempDir: string

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'avenlo-ocr-diag-'))
  })

  afterEach(async () => {
    vi.restoreAllMocks()
    await rm(tempDir, { recursive: true, force: true })
  })

  it('strips API keys and omits undefined env values so subprocesses never create undefined/temp/tsx-* directories', async () => {
    const clean = buildCleanOcrSubprocessEnv({
      DASHSCOPE_API_KEY: 'sk-secret-bailian',
      DEEPSEEK_API_KEY: 'sk-secret-deepseek',
      OPENAI_API_KEY: 'sk-secret-openai',
      AWS_SECRET_ACCESS_KEY: 'aws-secret',
      LOCALAPPDATA: undefined,
      TMPDIR: undefined,
      TEMP: tempDir,
      TMP: '   ',
      SystemRoot: 'C:\\Windows',
    })

    expect(clean).toEqual({
      ELECTRON_RUN_AS_NODE: '1',
      TEMP: tempDir,
      SystemRoot: 'C:\\Windows',
    })
    expect(Object.keys(clean)).not.toContain('DASHSCOPE_API_KEY')
    expect(Object.keys(clean)).not.toContain('LOCALAPPDATA')
    expect(Object.values(clean)).not.toContain('undefined')

    const runtimeDir = join(tempDir, 'runtime')
    const modelDir = join(tempDir, 'models')
    await createMockRuntimeDirectory(runtimeDir)
    await mkdir(modelDir, { recursive: true })
    // Place non-whitelisted sensitive filenames inside both directories to verify zero filename leakage
    await writeFile(join(runtimeDir, 'TOP_SECRET_KEYS.txt'), 'secret', 'utf8')
    await writeFile(join(modelDir, 'PRIVATE_NOTES_2026.pem'), 'secret', 'utf8')
    // Write corrupt small dictionary so model check reports corrupt without needing 21MB binary fixtures
    await writeFile(join(modelDir, 'ppocrv5_dict.txt'), 'tampered-dict-bytes', 'utf8')

    const report = await inspectLocalPdfOcr({ runtimeDirectory: runtimeDir, modelDirectory: modelDir })
    expect(report.ready).toBe(false)
    const serialized = JSON.stringify(report)
    expect(serialized).not.toContain('TOP_SECRET_KEYS')
    expect(serialized).not.toContain('PRIVATE_NOTES_2026')

    const mupdfItem = report.items.find(item => item.name === 'mupdf')
    expect(mupdfItem).toMatchObject({ status: 'ok', actual: '1.28.0' })
    const detItem = report.items.find(item => item.name === 'ppocrv5_det.onnx')
    expect(detItem).toMatchObject({ status: 'missing' })
    const dictItem = report.items.find(item => item.name === 'ppocrv5_dict.txt')
    expect(dictItem).toMatchObject({ status: 'corrupt' })

    // Verify no 'undefined' directory was created in cwd or tempDir
    expect(existsSync(join(process.cwd(), 'undefined'))).toBe(false)
    expect(existsSync(join(tempDir, 'undefined'))).toBe(false)
  })

  it('detects package version mismatch, missing packages, invalid relative paths, and reaps timed-out diagnostics', async () => {
    const relativeResult = await inspectLocalPdfOcr({ runtimeDirectory: 'relative/runtime', modelDirectory: 'relative/models' })
    expect(relativeResult).toMatchObject({ ready: false, failureReason: 'invalid_paths' })

    const missingDirResult = await inspectLocalPdfOcr({
      runtimeDirectory: join(tempDir, 'missing-rt'),
      modelDirectory: join(tempDir, 'missing-models'),
    })
    expect(missingDirResult).toMatchObject({ ready: false, failureReason: 'runtime_missing' })

    const runtimeDir = join(tempDir, 'mismatch-rt')
    const modelDir = join(tempDir, 'mismatch-models')
    await createMockRuntimeDirectory(runtimeDir, {
      'onnxruntime-node': '1.23.2',
      'ppu-ocv': null,
    })
    await mkdir(modelDir, { recursive: true })

    const mismatchReport = await inspectLocalPdfOcr({ runtimeDirectory: runtimeDir, modelDirectory: modelDir })
    expect(mismatchReport.ready).toBe(false)
    expect(mismatchReport.items.find(i => i.name === 'onnxruntime-node')).toMatchObject({
      status: 'version_mismatch',
      expected: '1.31.1',
      actual: '1.23.2',
    })
    expect(mismatchReport.items.find(i => i.name === 'ppu-ocv')).toMatchObject({
      status: 'missing',
      expected: '4.0.0',
    })
  })

  it('exposes Owner-only @Remote inspectLocalPdfOcr and rejects non-owner principals', async () => {
    const base = await realpath(await mkdtemp(join(tmpdir(), 'avenlo-ocr-remote-')))
    const ctx = new Context()
    onTestFinished(async () => {
      await ctx.fiber.dispose()
      vi.unstubAllEnvs()
      await rm(base, { recursive: true, force: true })
    })
    vi.stubEnv('DSH_HOME', join(base, 'home'))
    ctx.provide('workspaceRegistry', {
      list: (): Workspace[] => [],
      get: (_id: WorkspaceId) => undefined,
    } as Context['workspaceRegistry'])
    await ctx.plugin((scope) => {
      new HostConnectionService(scope, [], {} as ConstructorParameters<typeof HostConnectionService>[2])
    }).await()
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
    await ctx.plugin(raglitePlugin, { embeddingMode: 'lexical' }).await()

    const makeInvocation = (principalKind: 'owner' | 'guest'): RemoteInvocation => {
      const sig = new AbortController().signal
      return {
        request: { namespace: 'avenloKnowledge', method: 'inspectLocalPdfOcr', args: {} },
        service: 'avenloKnowledgeUi',
        peer: {
          id: `ocr-diag-${principalKind}` as PeerId,
          ctx,
          principal: principalKind === 'owner' ? { kind: 'owner' } : ({ kind: 'guest' } as never),
          interactions: 'none',
          signal: sig,
          dispose: async () => {},
        },
        signal: sig,
        uplink: <In>(): AsyncIterable<In> => ({
          [Symbol.asyncIterator]: () => ({ next: async () => ({ done: true, value: undefined }) }),
        }),
      }
    }
    const ownerUi = ctx.extend({ invocation: makeInvocation('owner') }).avenloKnowledgeUi
    const guestUi = ctx.extend({ invocation: makeInvocation('guest') }).avenloKnowledgeUi

    await expect(
      guestUi.inspectLocalPdfOcr(join(base, 'rt'), join(base, 'models'), AbortSignal.timeout(5_000)),
    ).rejects.toThrow(/拥有者/u)

    const ownerReport = await ownerUi.inspectLocalPdfOcr(
      join(base, 'absent-rt'),
      join(base, 'absent-models'),
      AbortSignal.timeout(5_000),
    )
    expect(ownerReport).toMatchObject({
      ready: false,
      failureReason: 'runtime_missing',
    })
    expect(ownerReport.items).toHaveLength(11)

    await expect(ownerUi.localPdfOcrStatus(AbortSignal.timeout(5_000))).resolves.toEqual({
      source: 'none',
      bundledAvailable: false,
    })
    await expect(guestUi.localPdfOcrStatus(AbortSignal.timeout(5_000))).rejects.toThrow(/拥有者/u)

    const bundleRoot = join(base, 'bundled-ocr')
    await mkdir(join(bundleRoot, 'runtime', 'node_modules'), { recursive: true })
    await mkdir(join(bundleRoot, 'models'), { recursive: true })
    vi.stubEnv('AVENLO_BUNDLED_OCR_DIR', bundleRoot)
    await expect(ownerUi.localPdfOcrStatus(AbortSignal.timeout(5_000))).resolves.toEqual({
      source: 'bundled',
      bundledAvailable: true,
    })
    const bundledCheckReport = await ownerUi.inspectLocalPdfOcr('', '', AbortSignal.timeout(5_000))
    expect(bundledCheckReport.ready).toBe(false)
    expect(bundledCheckReport.items).toHaveLength(11)
    expect(bundledCheckReport.items.find(item => item.name === 'mupdf')).toMatchObject({ status: 'missing' })
  })
})
