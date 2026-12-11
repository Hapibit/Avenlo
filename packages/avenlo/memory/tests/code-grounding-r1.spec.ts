import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { SessionId } from '@deepseek-ai/dsh-session'
import { WorkspaceId } from '@deepseek-ai/dsh-workspace'
import { afterEach, describe, expect, it } from 'vitest'
import {
  assertSafeWorkspaceMetadataPaths,
  collectConcreteAnchoredPaths,
  extractAnchoredWorkspacePaths,
  MemoryCodeLivenessChecker,
  normalizeWorkspaceRelativePath,
} from '../src/code-grounding.ts'
import { memoryId, parseMemories } from '../src/durable.ts'
import { inspectMemoryHealth } from '../src/memory-health.ts'
import type { MemoryId, MemoryRecord, MemoryScope } from '../src/types.ts'

const tempDirs: string[] = []

afterEach(() => {
  for (const dir of tempDirs.splice(0).reverse()) {
    rmSync(dir, { recursive: true, force: true })
  }
})

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

const SESSION_A = SessionId('r1-test-session')
const WORKSPACE_A = WorkspaceId('r1-test-workspace')

function makeRecord(
  overrides: Omit<Partial<MemoryRecord>, 'id'> & { readonly id: string; readonly text: string },
): MemoryRecord {
  const id: MemoryId = memoryId(overrides.id)
  const scope: MemoryScope = overrides.scope ?? { kind: 'workspace', workspaceId: WORKSPACE_A }
  return {
    id,
    factId: overrides.factId ?? id,
    category: overrides.category ?? 'user_fact',
    text: overrides.text,
    scope,
    source: overrides.source ?? {
      sessionId: SESSION_A,
      seqs: [1],
      detail: 'r1-unit-test',
      nature: 'reported',
    },
    status: overrides.status ?? 'active',
    approvedBy: overrides.approvedBy ?? 'direct',
    createdAt: overrides.createdAt ?? '2026-12-01T00:00:00.000Z',
    lastUsedAt: overrides.lastUsedAt ?? '2026-12-01T00:00:00.000Z',
    useCount: overrides.useCount ?? 0,
    ...(overrides.domain === undefined ? {} : { domain: overrides.domain }),
    ...(overrides.kind === undefined ? {} : { kind: overrides.kind }),
    ...(overrides.mastery === undefined ? {} : { mastery: overrides.mastery }),
    ...(overrides.anchoredPaths === undefined ? {} : { anchoredPaths: overrides.anchoredPaths }),
    ...(overrides.globs === undefined ? {} : { globs: overrides.globs }),
    ...(overrides.artifactRef === undefined ? {} : { artifactRef: overrides.artifactRef }),
  }
}

describe('R1 code-grounding: path normalization & traversal guard', () => {
  it('normalizes POSIX and Windows relative paths and converts in-workspace absolute paths', () => {
    const wsRoot = makeTempDir('avenlo-r1-norm-')
    const insideFile = resolve(wsRoot, 'packages', 'api', 'auth.ts')

    expect(normalizeWorkspaceRelativePath('./src/api/auth.ts')).toEqual({
      ok: true,
      path: 'src/api/auth.ts',
    })
    expect(normalizeWorkspaceRelativePath('src\\api\\auth.ts')).toEqual({
      ok: true,
      path: 'src/api/auth.ts',
    })
    expect(normalizeWorkspaceRelativePath('src//nested/./index.ts')).toEqual({
      ok: true,
      path: 'src/nested/index.ts',
    })
    expect(normalizeWorkspaceRelativePath(insideFile, wsRoot)).toEqual({
      ok: true,
      path: 'packages/api/auth.ts',
    })
  })

  it('rejects empty, control chars, URLs, glob patterns, traversal, and outside-workspace paths', () => {
    const wsRoot = makeTempDir('avenlo-r1-ws-')
    const outsideDir = makeTempDir('avenlo-r1-out-')
    const outsideFile = resolve(outsideDir, 'secret.txt')

    expect(normalizeWorkspaceRelativePath('   ')).toEqual({ ok: false, reason: 'empty' })
    expect(normalizeWorkspaceRelativePath('./')).toEqual({ ok: false, reason: 'empty' })
    expect(normalizeWorkspaceRelativePath('src/file\0.ts')).toEqual({ ok: false, reason: 'invalid-chars' })
    expect(normalizeWorkspaceRelativePath('https://example.com/a/b.ts')).toEqual({
      ok: false,
      reason: 'invalid-chars',
    })
    expect(normalizeWorkspaceRelativePath('src/api/*.ts')).toEqual({
      ok: false,
      reason: 'glob-pattern',
    })
    expect(normalizeWorkspaceRelativePath('../secret.txt', wsRoot)).toEqual({
      ok: false,
      reason: 'traversal',
    })
    expect(normalizeWorkspaceRelativePath('src/../../etc/passwd', wsRoot)).toEqual({
      ok: false,
      reason: 'traversal',
    })
    expect(normalizeWorkspaceRelativePath('src/../src/a.ts', wsRoot)).toEqual({
      ok: false,
      reason: 'traversal',
    })
    expect(normalizeWorkspaceRelativePath('/etc/passwd')).toEqual({
      ok: false,
      reason: 'outside-workspace',
    })
    expect(normalizeWorkspaceRelativePath(outsideFile, wsRoot)).toEqual({
      ok: false,
      reason: 'outside-workspace',
    })
    expect(normalizeWorkspaceRelativePath(wsRoot, wsRoot)).toEqual({
      ok: false,
      reason: 'outside-workspace',
    })
    expect(normalizeWorkspaceRelativePath('D:packages/a.ts', wsRoot)).toEqual({
      ok: false,
      reason: 'outside-workspace',
    })
    expect(normalizeWorkspaceRelativePath('src/%2e%2e/secret.txt', wsRoot)).toEqual({
      ok: false,
      reason: 'invalid-chars',
    })
    expect(normalizeWorkspaceRelativePath('..%2fsecret.txt', wsRoot)).toEqual({
      ok: false,
      reason: 'invalid-chars',
    })
    expect(normalizeWorkspaceRelativePath('..%5csecret.txt', wsRoot)).toEqual({
      ok: false,
      reason: 'invalid-chars',
    })
    expect(normalizeWorkspaceRelativePath('%252e%252e%252fsecret.txt', wsRoot)).toEqual({
      ok: false,
      reason: 'invalid-chars',
    })
  })

  it('throws on unsafe anchoredPaths, globs, or non-URL artifactRef while allowing safe globs and HTTPS URLs', () => {
    const wsRoot = makeTempDir('avenlo-r1-assert-')

    expect(() => {
      assertSafeWorkspaceMetadataPaths(
        {
          anchoredPaths: ['src/api/auth.ts'],
          globs: ['packages/*/src/**/*.ts'],
          artifactRef: 'https://docs.example.com/architecture/adr-1',
        },
        wsRoot,
      )
    }).not.toThrow()

    expect(() => {
      assertSafeWorkspaceMetadataPaths(
        {
          artifactRef: 'fixtures/adr-001.md',
        },
        wsRoot,
      )
    }).not.toThrow()

    expect(() => {
      assertSafeWorkspaceMetadataPaths({ anchoredPaths: ['../escape.ts'] }, wsRoot)
    }).toThrow('memory: invalid workspace-relative path (path traversal rejected)')

    expect(() => {
      assertSafeWorkspaceMetadataPaths({ anchoredPaths: ['src/*.ts'] }, wsRoot)
    }).toThrow('memory: invalid workspace-relative path (path traversal rejected)')

    expect(() => {
      assertSafeWorkspaceMetadataPaths({ globs: ['src/../../**/*.ts'] }, wsRoot)
    }).toThrow('memory: invalid workspace-relative path (path traversal rejected)')

    expect(() => {
      assertSafeWorkspaceMetadataPaths({ globs: ['/etc/*'] }, wsRoot)
    }).toThrow('memory: invalid workspace-relative path (path traversal rejected)')

    expect(() => {
      assertSafeWorkspaceMetadataPaths({ artifactRef: '../../etc/passwd' }, wsRoot)
    }).toThrow('memory: invalid workspace-relative path (path traversal rejected)')

    expect(() => {
      assertSafeWorkspaceMetadataPaths({ artifactRef: 'file:///etc/passwd' }, wsRoot)
    }).toThrow('memory: invalid workspace-relative path (path traversal rejected)')

    expect(() => {
      assertSafeWorkspaceMetadataPaths({ anchoredPaths: ['D:packages/a.ts'] }, wsRoot)
    }).toThrow('memory: invalid workspace-relative path (path traversal rejected)')

    expect(() => {
      assertSafeWorkspaceMetadataPaths({ globs: ['D:packages/*.ts'] }, wsRoot)
    }).toThrow('memory: invalid workspace-relative path (path traversal rejected)')

    expect(() => {
      assertSafeWorkspaceMetadataPaths({ artifactRef: 'D:packages/a.ts' }, wsRoot)
    }).toThrow('memory: invalid workspace-relative path (path traversal rejected)')

    expect(() => {
      assertSafeWorkspaceMetadataPaths({ anchoredPaths: ['src/%2e%2e/secret.txt'] }, wsRoot)
    }).toThrow('memory: invalid workspace-relative path (path traversal rejected)')

    expect(() => {
      assertSafeWorkspaceMetadataPaths({ globs: ['..%2f*.ts'] }, wsRoot)
    }).toThrow('memory: invalid workspace-relative path (path traversal rejected)')

    expect(() => {
      assertSafeWorkspaceMetadataPaths({ globs: ['..%5c*.ts'] }, wsRoot)
    }).toThrow('memory: invalid workspace-relative path (path traversal rejected)')

    expect(() => {
      assertSafeWorkspaceMetadataPaths({ artifactRef: '%252e%252e%252fsecret.txt' }, wsRoot)
    }).toThrow('memory: invalid workspace-relative path (path traversal rejected)')
  })
})

describe('R1 code-grounding: automatic write-time path extraction', () => {
  it('extracts relative paths, Windows backslash paths, and manifests for project/pitfall/convention memories', () => {
    const wsRoot = makeTempDir('avenlo-r1-extract-')
    const paths = extractAnchoredWorkspacePaths({
      domain: 'project',
      kind: 'pitfall',
      workspaceRoot: wsRoot,
      text: [
        '认证模块踩坑：修改 ./src/api/auth.ts 和 src\\db\\pool.ts 后必须同步检查 Cargo.toml、',
        'tsconfig.json 与 .oxlintrc.json；忽略外部链接 https://example.com/a/b.ts 和越界 ../secret.ts。',
      ].join(''),
    })

    expect(paths).toEqual([
      'src/api/auth.ts',
      'src/db/pool.ts',
      'Cargo.toml',
      'tsconfig.json',
      '.oxlintrc.json',
    ])
  })

  it('skips prose extraction for daily/study domains while preserving explicit safe anchoredPaths and capping at 16', () => {
    const dailyPaths = extractAnchoredWorkspacePaths({
      domain: 'daily',
      kind: 'life',
      text: '今天看了一下 src/api/auth.ts 和 package.json 的配置',
    })
    expect(dailyPaths).toEqual([])

    const manyFiles = Array.from({ length: 22 }, (_, i) => `src/mod/file-${String(i)}.ts`).join(' ')
    const capped = extractAnchoredWorkspacePaths({
      domain: 'project',
      kind: 'convention',
      text: manyFiles,
      anchoredPaths: ['src/explicit/entry.ts', 'src/explicit/entry.ts'],
    })
    expect(capped).toHaveLength(16)
    expect(capped[0]).toBe('src/explicit/entry.ts')
  })

  it('collectConcreteAnchoredPaths merges anchoredPaths, non-glob globs, and non-URL artifactRef', () => {
    const rec = makeRecord({
      id: 'rec-collect',
      text: '参考记录',
      anchoredPaths: ['src/a.ts'],
      globs: ['src/api/**', 'src/b.ts'],
      artifactRef: 'fixtures/spec.md',
    })
    expect(collectConcreteAnchoredPaths(rec)).toEqual(['src/a.ts', 'src/b.ts', 'fixtures/spec.md'])

    const withUrl = makeRecord({
      id: 'rec-url',
      text: '外链参考',
      artifactRef: 'https://example.com/guide',
    })
    expect(collectConcreteAnchoredPaths(withUrl)).toEqual([])
  })
})

describe('R1 code-grounding: MemoryCodeLivenessChecker caching, invalidation & symlink escape guard', () => {
  it('handles missing workspaceRoot, global scope, and unanchored records as graceful no-ops', () => {
    const wsRoot = makeTempDir('avenlo-r1-noop-')
    const checker = new MemoryCodeLivenessChecker()

    const wsRec = makeRecord({
      id: 'rec-ws',
      text: '模块入口',
      anchoredPaths: ['src/missing.ts'],
    })
    expect(checker.checkRecord(wsRec, undefined)).toEqual({ state: 'no-workspace-root' })

    const globalRec = makeRecord({
      id: 'rec-global',
      scope: { kind: 'global' },
      text: '全局规范',
      anchoredPaths: ['src/missing.ts'],
    })
    expect(checker.checkRecord(globalRec, wsRoot)).toEqual({ state: 'unanchored' })

    const unanchoredRec = makeRecord({
      id: 'rec-unanchored',
      text: '纯文本约定',
    })
    expect(checker.checkRecord(unanchoredRec, wsRoot)).toEqual({ state: 'unanchored' })
  })

  it('rejects symlink and directory-symlink escapes outside workspaceRoot', () => {
    const wsRoot = makeTempDir('avenlo-r1-sym-ws-')
    const outsideDir = makeTempDir('avenlo-r1-sym-out-')
    const srcDir = join(wsRoot, 'src')
    mkdirSync(srcDir, { recursive: true })

    const insideTarget = join(srcDir, 'real.ts')
    writeFileSync(insideTarget, 'export const ok = true\n', 'utf8')
    const outsideTarget = join(outsideDir, 'secret.ts')
    writeFileSync(outsideTarget, 'export const secret = true\n', 'utf8')

    const insideLink = join(srcDir, 'inside-link.ts')
    const escapeFileLink = join(srcDir, 'escape-file.ts')
    symlinkSync(insideTarget, insideLink, 'file')
    symlinkSync(outsideTarget, escapeFileLink, 'file')

    const escapeDirLink = join(wsRoot, 'linked-out')
    symlinkSync(outsideDir, escapeDirLink, process.platform === 'win32' ? 'junction' : 'dir')

    const checker = new MemoryCodeLivenessChecker()

    const validSymRecord = makeRecord({
      id: 'rec-sym-ok',
      text: '仓内软链',
      anchoredPaths: ['src/inside-link.ts'],
    })
    expect(checker.checkRecord(validSymRecord, wsRoot)).toEqual({
      state: 'live',
      livePaths: ['src/inside-link.ts'],
      missingPaths: [],
    })

    const escapedFileRecord = makeRecord({
      id: 'rec-sym-escape-file',
      text: '逃逸文件软链',
      anchoredPaths: ['src/escape-file.ts'],
    })
    expect(checker.checkRecord(escapedFileRecord, wsRoot)).toEqual({
      state: 'drifted',
      missingPaths: ['src/escape-file.ts'],
    })

    const escapedDirRecord = makeRecord({
      id: 'rec-sym-escape-dir',
      text: '逃逸目录软链',
      anchoredPaths: ['linked-out/secret.ts'],
    })
    expect(checker.checkRecord(escapedDirRecord, wsRoot)).toEqual({
      state: 'drifted',
      missingPaths: ['linked-out/secret.ts'],
    })
  })

  it('achieves <2ms cached liveness across 50+ files and immediately detects deletion and recreation within TTL', async () => {
    const wsRoot = makeTempDir('avenlo-r1-perf-')
    const srcDir = join(wsRoot, 'src')
    mkdirSync(srcDir, { recursive: true })

    const records: MemoryRecord[] = []
    for (let i = 0; i < 60; i += 1) {
      const rel = `src/mod-${String(i)}.ts`
      writeFileSync(join(wsRoot, rel), `export const v = ${String(i)}\n`, 'utf8')
      records.push(makeRecord({
        id: `rec-perf-${String(i)}`,
        text: `文件 ${rel} 约定`,
        anchoredPaths: [rel],
      }))
    }

    // Allow filesystem dir mtime to settle outside the NTFS 15.6ms coalesce window for steady-state cache benchmark
    await new Promise(resolveDelay => setTimeout(resolveDelay, 60))

    const targetPath = join(srcDir, 'mod-0.ts')
    const checker = new MemoryCodeLivenessChecker({ ttlMs: 5000, maxEntries: 1024 })

    // Warm up cache
    const warmMemo = new Map<string, number>()
    for (const rec of records) {
      expect(checker.checkRecord(rec, wsRoot, 1000, warmMemo).state).toBe('live')
    }

    // Cached pass over 60 anchored records with shared dirMtimeMemo MUST stay well below 2ms
    const cachedMemo = new Map<string, number>()
    const t0 = performance.now()
    const statuses = records.map(rec => checker.checkRecord(rec, wsRoot, 1010, cachedMemo).state)
    const elapsedMs = performance.now() - t0
    expect(elapsedMs).toBeLessThan(2)
    expect(statuses.every(state => state === 'live')).toBe(true)

    // Delete mod-0.ts inside the 5000ms TTL window -> immediate 0ms staleness detection!
    rmSync(targetPath)
    expect(checker.checkRecord(records[0]!, wsRoot, 1020)).toEqual({
      state: 'drifted',
      missingPaths: ['src/mod-0.ts'],
    })

    // Recreate mod-0.ts inside the same TTL window -> immediately flips back to live!
    writeFileSync(targetPath, 'export const v = 0\n', 'utf8')
    expect(checker.checkRecord(records[0]!, wsRoot, 1030)).toEqual({
      state: 'live',
      livePaths: ['src/mod-0.ts'],
      missingPaths: [],
    })
  })

  it('only marks drifted when ALL concrete anchored paths are missing and respects bounded LRU eviction', () => {
    const wsRoot = makeTempDir('avenlo-r1-multi-')
    const srcDir = join(wsRoot, 'src')
    mkdirSync(srcDir, { recursive: true })
    writeFileSync(join(srcDir, 'keep.ts'), 'export {}\n', 'utf8')
    writeFileSync(join(srcDir, 'extra.ts'), 'export {}\n', 'utf8')

    const checker = new MemoryCodeLivenessChecker({ maxEntries: 2, ttlMs: 500 })
    const multiRec = makeRecord({
      id: 'rec-multi',
      text: '多文件锚定',
      anchoredPaths: ['src/keep.ts', 'src/gone.ts'],
    })
    expect(checker.checkRecord(multiRec, wsRoot, 100)).toEqual({
      state: 'live',
      livePaths: ['src/keep.ts'],
      missingPaths: ['src/gone.ts'],
    })

    // Trigger LRU eviction with a 3rd entry
    const extraRec = makeRecord({
      id: 'rec-extra',
      text: '第三文件',
      anchoredPaths: ['src/extra.ts'],
    })
    expect(checker.checkRecord(extraRec, wsRoot, 100).state).toBe('live')

    rmSync(join(srcDir, 'keep.ts'))
    expect(checker.checkRecord(multiRec, wsRoot, 110)).toEqual({
      state: 'drifted',
      missingPaths: ['src/keep.ts', 'src/gone.ts'],
    })
  })

  it('detects drifted state immediately within TTL when an in-workspace symlink target in another directory is unlinked', async () => {
    const wsRoot = makeTempDir('avenlo-r1-sym-unlink-')
    const srcDir = join(wsRoot, 'src')
    const realDir = join(wsRoot, 'real')
    mkdirSync(srcDir, { recursive: true })
    mkdirSync(realDir, { recursive: true })

    const targetFile = join(realDir, 'impl.ts')
    const linkFile = join(srcDir, 'link.ts')
    writeFileSync(targetFile, 'export const impl = 1\n', 'utf8')
    symlinkSync(targetFile, linkFile, 'file')

    await new Promise(resolveDelay => setTimeout(resolveDelay, 40))

    const checker = new MemoryCodeLivenessChecker({ ttlMs: 5000, maxEntries: 1024 })
    const rec = makeRecord({
      id: 'rec-sym-dangling',
      text: '跨目录软链活性检测',
      anchoredPaths: ['src/link.ts'],
    })

    expect(checker.checkRecord(rec, wsRoot, 1000)).toEqual({
      state: 'live',
      livePaths: ['src/link.ts'],
      missingPaths: [],
    })

    rmSync(targetFile)
    expect(checker.checkRecord(rec, wsRoot, 1010)).toEqual({
      state: 'drifted',
      missingPaths: ['src/link.ts'],
    })
  })

  it('rejects symlink escape swapped into place within the 25ms mtime coalesce window', () => {
    const wsRoot = makeTempDir('avenlo-r1-sym-swap-ws-')
    const outsideDir = makeTempDir('avenlo-r1-sym-swap-out-')
    const srcDir = join(wsRoot, 'src')
    mkdirSync(srcDir, { recursive: true })

    const targetPath = join(srcDir, 'swap.ts')
    const outsideTarget = join(outsideDir, 'secret.ts')
    writeFileSync(targetPath, 'export const safe = true\n', 'utf8')
    writeFileSync(outsideTarget, 'export const secret = true\n', 'utf8')

    const checker = new MemoryCodeLivenessChecker({ ttlMs: 5000, maxEntries: 1024 })
    const rec = makeRecord({
      id: 'rec-sym-swap',
      text: '热替换符号链接越界拦截',
      anchoredPaths: ['src/swap.ts'],
    })

    const now = Date.now()
    expect(checker.checkRecord(rec, wsRoot, now)).toEqual({
      state: 'live',
      livePaths: ['src/swap.ts'],
      missingPaths: [],
    })

    rmSync(targetPath)
    symlinkSync(outsideTarget, targetPath, 'file')
    expect(checker.checkRecord(rec, wsRoot, now + 5)).toEqual({
      state: 'drifted',
      missingPaths: ['src/swap.ts'],
    })
  })
})

describe('R1 durable & memory-health backward compatibility and surfacing', () => {
  it('preserves parseMemories format 1 and 2 compatibility with optional anchoredPaths', () => {
    const format1Doc = parseMemories({
      format: 1,
      cautious: false,
      drafts: [],
      approvals: [],
      records: [
        {
          id: 'legacy-1',
          factId: 'legacy-1',
          category: 'user_fact',
          text: '旧版本格式记录无 anchoredPaths 字段',
          source: {
            sessionId: String(SESSION_A),
            seqs: [1],
            detail: 'legacy',
            nature: 'reported',
          },
          createdAt: '2026-01-01T00:00:00.000Z',
          status: 'active',
          approvedBy: 'direct',
        },
      ],
    })
    expect(format1Doc.records).toHaveLength(1)
    expect(format1Doc.records[0]?.anchoredPaths).toBeUndefined()

    const format2Doc = parseMemories({
      format: 2,
      cautious: true,
      drafts: [
        {
          id: 'draft-1',
          category: 'user_fact',
          text: '修改 src/api/auth.ts 约定',
          source: {
            kind: 'owner-ui',
            operationId: 'op-1',
            detail: 'ui',
            nature: 'reported',
          },
          createdAt: '2026-12-01T00:00:00.000Z',
          anchoredPaths: ['src/api/auth.ts', 'src/api/auth.ts'],
        },
      ],
      approvals: [],
      evolutions: [],
      records: [
        {
          id: 'rec-2',
          factId: 'rec-2',
          category: 'user_fact',
          text: '构建入口为 package.json',
          scope: { kind: 'workspace', workspaceId: String(WORKSPACE_A) },
          source: {
            sessionId: String(SESSION_A),
            seqs: [2],
            detail: 'session',
            nature: 'reported',
          },
          createdAt: '2026-12-01T00:00:00.000Z',
          lastUsedAt: '2026-12-01T00:00:00.000Z',
          useCount: 1,
          status: 'active',
          approvedBy: 'direct',
          anchoredPaths: ['package.json'],
        },
      ],
    })
    expect(format2Doc.drafts[0]?.anchoredPaths).toEqual(['src/api/auth.ts'])
    expect(format2Doc.records[0]?.anchoredPaths).toEqual(['package.json'])
  })

  it('omits codeDrifted fields in inspectMemoryHealth when count is 0 and surfaces bounded score deductions when drifted', () => {
    const cleanRec = makeRecord({
      id: 'rec-clean',
      domain: 'project',
      kind: 'convention',
      text: '项目构建入口在 package.json',
      anchoredPaths: ['package.json'],
    })

    const cleanReport = inspectMemoryHealth({
      records: [cleanRec],
      preferences: [],
      nowMs: Date.parse('2026-12-05T00:00:00.000Z'),
    })
    expect(cleanReport.score).toBe(100)
    expect('codeDriftedCount' in cleanReport.summary).toBe(false)
    expect('codeDrifted' in cleanReport).toBe(false)

    const driftedDescriptions = [
      '认证网关 JWT 签发入口位于 src/deleted-0.ts',
      '数据库连接池空闲超时配置在 src/deleted-1.ts',
      '异步日志轮转归档脚本放在 src/deleted-2.ts',
      '分布式缓存预热钩子实现于 src/deleted-3.ts',
      '打包产物压缩混淆插件定义在 src/deleted-4.ts',
    ]
    const driftedRecords: MemoryRecord[] = driftedDescriptions.map((text, idx) =>
      makeRecord({
        id: `rec-drift-${String(idx)}`,
        domain: 'project',
        kind: 'pitfall',
        text,
        anchoredPaths: [`src/deleted-${String(idx)}.ts`],
        createdAt: `2026-12-0${String(idx + 1)}T00:00:00.000Z`,
      }),
    )

    const wsRoot = makeTempDir('avenlo-r1-health-')
    writeFileSync(join(wsRoot, 'package.json'), '{"name":"demo"}\n', 'utf8')
    const checker = new MemoryCodeLivenessChecker()

    const driftedReport = inspectMemoryHealth({
      records: [cleanRec, ...driftedRecords],
      preferences: [],
      nowMs: Date.parse('2026-12-10T00:00:00.000Z'),
      maxCodeDrifted: 3,
      findCodeDriftedPaths: (rec) => {
        const status = checker.checkRecord(rec, wsRoot)
        return status.state === 'drifted' ? status.missingPaths : undefined
      },
    })

    // 5 drifted items * 5 = 25, capped at max 20 deduction -> score = 80
    expect(driftedReport.summary.codeDriftedCount).toBe(5)
    expect(driftedReport.codeDrifted).toHaveLength(3)
    expect(driftedReport.score).toBe(80)
    expect(driftedReport.grade).toBe('healthy')
    expect(driftedReport.codeDrifted?.[0]?.missingPaths).toEqual(['src/deleted-4.ts'])
    // Non-mutating guarantee
    expect(driftedRecords.every(r => r.status === 'active')).toBe(true)
  })
})
