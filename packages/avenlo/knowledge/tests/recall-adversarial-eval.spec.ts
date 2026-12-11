import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { prepareKnowledgeChunk, rankPreparedKnowledgeChunks } from '../src/bm25.ts'
import { disposeAllKnowledgeWorkers } from '../src/codfish/index.ts'
import { parseDocumentBytes } from '../src/parsers.ts'
import {
  closeRagliteDatabases,
  executeRagliteReplace,
  executeRagliteSearch,
  type RagliteRevisionRef,
} from '../src/raglite/sqlite-index.ts'
import { createNodeRagliteEngine, RagliteWorkspaceStore } from '../src/raglite/store.ts'
import type { WorkspaceKnowledgeUpload } from '../src/upload.ts'
import { computeWorkspaceHash } from '../src/workspace.ts'

interface EvalQueryCase {
  readonly id: string
  readonly category: 'identifier' | 'toc-resistance' | 'multi-doc-conflict' | 'cross-lingual' | 'clause-localization'
  readonly query: string
  readonly relevantPaths: readonly string[]
  /** Optional substring that must appear in the relevant chunk's snippet/text to distinguish sections inside a long doc. */
  readonly relevantContentNeedle?: string
  /** Substrings or paths representing adversarial TOC/distractor noise that should NOT win Top-1 / Top-3. */
  readonly noiseNeedles?: readonly string[]
  readonly expectTocTop1?: boolean
  readonly expectedSectionNeedle?: string
  readonly expectedPage?: number
}

interface MetricsSummary {
  readonly count: number
  readonly mrr5: number
  readonly recall1: number
  readonly recall3: number
  readonly recall5: number
  readonly ndcg5: number
  readonly noise3: number
  readonly p95Ms: number
}

function uploadBytes(bytes: Uint8Array, name: string): WorkspaceKnowledgeUpload {
  return {
    name,
    body: new ReadableStream({
      start(controller) {
        controller.enqueue(bytes)
        controller.close()
      },
    }),
    signal: new AbortController().signal,
    validateWorkspace: async () => {},
    reportIncomplete: (error) => { throw error },
  }
}

function percentile95(values: readonly number[]): number {
  if (values.length === 0) return 0
  const sorted = [...values].sort((a, b) => a - b)
  const idx = Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1)
  return sorted[idx] ?? 0
}

function isRelevantHit(
  hit: { readonly path: string; readonly snippet: string; readonly section?: string; readonly page?: number },
  testCase: EvalQueryCase,
): boolean {
  if (!testCase.relevantPaths.includes(hit.path)) return false
  if (testCase.relevantContentNeedle !== undefined && !hit.snippet.includes(testCase.relevantContentNeedle)) {
    return false
  }
  if (testCase.expectedPage !== undefined && hit.page !== testCase.expectedPage) {
    return false
  }
  return true
}

function isNoiseHit(
  hit: { readonly path: string; readonly snippet: string; readonly section?: string },
  testCase: EvalQueryCase,
): boolean {
  if (testCase.expectTocTop1 === true) return false
  if (isRelevantHit(hit, testCase)) return false
  if (testCase.noiseNeedles !== undefined && testCase.noiseNeedles.some(n => hit.snippet.includes(n) || hit.path.includes(n))) {
    return true
  }
  return false
}

interface EvalHitShape {
  readonly path: string
  readonly snippet: string
  readonly section?: string
  readonly page?: number
}

interface EvalPerCaseResult {
  readonly id: string
  readonly firstRelRank: number | null
  readonly top1Section?: string
  readonly top1Page?: number
}

function evaluateCases(
  cases: readonly EvalQueryCase[],
  runQuery: (query: string) => readonly EvalHitShape[],
): { readonly summary: MetricsSummary; readonly perCase: readonly EvalPerCaseResult[] } {
  let mrrSum = 0
  let r1Sum = 0
  let r3Sum = 0
  let r5Sum = 0
  let ndcgSum = 0
  let noise3Sum = 0
  const latencies: number[] = []
  const perCase: { id: string; firstRelRank: number | null; top1Section?: string; top1Page?: number }[] = []

  for (const testCase of cases) {
    const start = performance.now()
    const hits = runQuery(testCase.query).slice(0, 5)
    latencies.push(performance.now() - start)

    let firstRelRank: number | null = null
    for (let idx = 0; idx < hits.length; idx += 1) {
      const hit = hits[idx]
      if (hit !== undefined && isRelevantHit(hit, testCase)) {
        if (firstRelRank === null) firstRelRank = idx + 1
      }
    }
    const ndcg = firstRelRank === null ? 0 : 1 / Math.log2(firstRelRank + 1)
    mrrSum += firstRelRank === null ? 0 : 1 / firstRelRank
    r1Sum += firstRelRank === 1 ? 1 : 0
    r3Sum += firstRelRank !== null && firstRelRank <= 3 ? 1 : 0
    r5Sum += firstRelRank !== null && firstRelRank <= 5 ? 1 : 0
    ndcgSum += ndcg

    const top3 = hits.slice(0, 3)
    const noiseCount = top3.filter(h => isNoiseHit(h, testCase)).length
    noise3Sum += top3.length > 0 ? noiseCount / top3.length : 0

    perCase.push({
      id: testCase.id,
      firstRelRank,
      ...(hits[0]?.section === undefined ? {} : { top1Section: hits[0].section }),
      ...(hits[0]?.page === undefined ? {} : { top1Page: hits[0].page }),
    })
  }

  const count = cases.length
  return {
    summary: {
      count,
      mrr5: Number((mrrSum / count).toFixed(4)),
      recall1: Number((r1Sum / count).toFixed(4)),
      recall3: Number((r3Sum / count).toFixed(4)),
      recall5: Number((r5Sum / count).toFixed(4)),
      ndcg5: Number((ndcgSum / count).toFixed(4)),
      noise3: Number((noise3Sum / count).toFixed(4)),
      p95Ms: Number(percentile95(latencies).toFixed(3)),
    },
    perCase,
  }
}

/**
 * Deterministic topic-cluster embedding generator (zero network/LLM calls).
 * Simulates a realistic dense encoder that maps bilingual concepts to shared semantic axes
 * while deliberately NOT distinguishing fine-grained identifiers (v2.4.0 vs v2.4.1-rc3, ERR-502 vs ERR-504)
 * and giving high topical similarity to TOC pages packed with chapter titles.
 */
function deterministicTopicVector(text: string): number[] {
  const lower = text.toLowerCase()
  const vec = new Array<number>(12).fill(0.02)
  // Axis 0: Database lock / SQLite / contention
  if (/sqlite|database|数据库|锁冲突|lock contention|busy_snapshot|retry/iu.test(lower)) vec[0] = (vec[0] ?? 0) + 1.0
  // Axis 1: Gateway / error codes / ERR-50x
  if (/err-|gateway|网关|upstream|timeout|超时|504|502/iu.test(lower)) vec[1] = (vec[1] ?? 0) + 1.0
  // Axis 2: Release versions / config / tsconfig
  if (/v2\.4|tsconfig|release|升级|编译配置|client|host/iu.test(lower)) vec[2] = (vec[2] ?? 0) + 1.0
  // Axis 3: Compliance clauses / 第12条
  if (/第\s*12\s*条|article\s*12|款|合规|审计|audit|retention/iu.test(lower)) vec[3] = (vec[3] ?? 0) + 1.0
  // Axis 4: Circuit breaker / 熔断降级
  if (/circuit breaker|熔断|降级|fallback|degradation/iu.test(lower)) vec[4] = (vec[4] ?? 0) + 1.0
  // Axis 5: Auth token expiration / 鉴权令牌过期
  if (/auth|token|jwt|鉴权|令牌|过期|expiration|refresh/iu.test(lower)) vec[5] = (vec[5] ?? 0) + 1.0
  // Axis 6: Connection pool exhaustion / 连接池耗尽
  if (/connection pool|连接池|exhaustion|耗尽|max_connections/iu.test(lower)) vec[6] = (vec[6] ?? 0) + 1.0
  // Axis 7: Zero-downtime rollback / 无停机回滚
  if (/rollback|zero-downtime|无停机|回滚|canary/iu.test(lower)) vec[7] = (vec[7] ?? 0) + 1.0
  // Axis 8: Cache invalidation / 缓存失效
  if (/cache|invalidation|缓存|失效|eviction/iu.test(lower)) vec[8] = (vec[8] ?? 0) + 1.0
  // Axis 9: Service alpha vs beta / session config
  if (/sessionconfig|retrytimeoutms|service-alpha|service-beta|search/iu.test(lower)) vec[9] = (vec[9] ?? 0) + 1.0
  // Axis 10: Chapter 3.2.1 Raft snapshot compaction
  if (/raft|snapshot|compaction|日志压缩|3\.2\.1/iu.test(lower)) vec[10] = (vec[10] ?? 0) + 1.0
  // Axis 11: TOC keyword density
  if (/目录|table of contents|\.{4,}|……/iu.test(lower)) {
    vec[11] = (vec[11] ?? 0) + 0.9
    // TOC mentions all topics, giving it strong semantic overlap with topical queries!
    for (let i = 0; i < 11; i += 1) vec[i] = (vec[i] ?? 0) + 0.45
  }
  return vec
}

function buildMultipageCidPdf(pages: readonly string[]): Uint8Array {
  const parts: string[] = ['%PDF-1.4\n']
  const offsets: number[] = [0]
  let byteLength = Buffer.byteLength(parts[0] ?? '', 'utf8')

  const pushObject = (id: number, body: string): void => {
    offsets[id] = byteLength
    const raw = `${id} 0 obj\n${body}\nendobj\n`
    parts.push(raw)
    byteLength += Buffer.byteLength(raw, 'utf8')
  }

  const pageObjectIds = pages.map((_, idx) => 6 + idx * 2)
  pushObject(1, '<< /Type /Catalog /Pages 2 0 R >>')
  pushObject(2, `<< /Type /Pages /Kids [${pageObjectIds.map(id => `${id} 0 R`).join(' ')}] /Count ${pages.length} >>`)
  pushObject(3, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>')
  pushObject(
    4,
    '<< /Type /Font /Subtype /Type0 /BaseFont /STSong-Light /Encoding /UniGB-UCS2-H /DescendantFonts [5 0 R] >>',
  )
  pushObject(
    5,
    '<< /Type /Font /Subtype /CIDFontType0 /BaseFont /STSong-Light /CIDSystemInfo << /Registry (Adobe) /Ordering (GB1) /Supplement 2 >> /DW 1000 >>',
  )

  pages.forEach((pageText, idx) => {
    const pageId = 6 + idx * 2
    const streamId = 7 + idx * 2
    const ops = ['BT', '72 720 Td']
    pageText.split('\n').forEach((line, lineIdx) => {
      if (lineIdx > 0) ops.push('0 -18 Td')
      if (/^[\x20-\x7e]*$/u.test(line)) {
        const escaped = line.replaceAll('\\', '\\\\').replaceAll('(', '\\(').replaceAll(')', '\\)')
        ops.push(`/F1 12 Tf (${escaped}) Tj`)
      } else {
        const hex = Array.from(line, ch => (ch.codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(4, '0')).join('')
        ops.push(`/F2 12 Tf <${hex}> Tj`)
      }
    })
    ops.push('ET')
    const streamBody = ops.join(' ')
    pushObject(
      pageId,
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R /F2 4 0 R >> >> /Contents ${streamId} 0 R >>`,
    )
    pushObject(streamId, `<< /Length ${Buffer.byteLength(streamBody, 'utf8')} >>\nstream\n${streamBody}\nendstream`)
  })

  const totalObjects = 5 + pages.length * 2
  const xrefOffset = byteLength
  const xrefLines = ['xref\n', `0 ${totalObjects + 1}\n`, '0000000000 65535 f \n']
  for (let id = 1; id <= totalObjects; id += 1) {
    xrefLines.push(`${String(offsets[id] ?? 0).padStart(10, '0')} 00000 n \n`)
  }
  parts.push(
    xrefLines.join('')
    + `trailer\n<< /Size ${totalObjects + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`,
  )
  return new Uint8Array(Buffer.from(parts.join(''), 'utf8'))
}

function buildLongManualText(): string {
  const lines: string[] = [
    '企业级分布式引擎架构规范 v2.4',
    '',
    '目录',
    '第一章 系统总览与设计原则 ........................................ 1',
    '第二章 存储引擎与事务隔离 ........................................ 8',
    '2.1 SQLite WAL 模式与并发控制 ................................... 10',
    '2.2 错误码体系与故障排查 (ERR-502 / ERR-504) .................... 14',
    '第三章 分布式一致性与网络网关 ................................... 22',
    '3.1 服务发现与健康检查 .......................................... 24',
    '3.2 共识日志与快照机制 .......................................... 30',
    '3.2.1 Raft 日志压缩与快照校验 ................................... 33',
    '第四章 安全合规与审计条款 ....................................... 42',
    '4.1 第12条 数据留存与审计规范 ................................... 45',
    '第五章 运维发布与版本迁移 ....................................... 55',
    '',
  ]

  // Pad 1,500+ lines across multiple chapters so long-doc chunking, TOC noise, and section inference are stress-tested.
  lines.push('第一章 系统总览与设计原则')
  for (let i = 1; i <= 320; i += 1) {
    lines.push(`1.0.${i} 系统总体架构采用模块化分层设计，确保高可用调度、资源隔离与可观测性指标上报稳定运行。`)
  }
  lines.push('')
  lines.push('第二章 存储引擎与事务隔离')
  lines.push('2.1 SQLite WAL 模式与并发控制')
  for (let i = 1; i <= 260; i += 1) {
    lines.push(`2.1.${i} 存储层在常规读写路径中维持事务一致性与页缓存对齐，防止脏读或幻读。`)
  }
  lines.push('当高并发读事务与检查点冲突时，系统可能触发 SQLITE_BUSY_SNAPSHOT 错误；此时应回退读快照并按指数退避重试事务。')
  lines.push('')
  lines.push('2.2 错误码体系与故障排查')
  for (let i = 1; i <= 260; i += 1) {
    lines.push(`2.2.${i} 常规监控链路每 15 秒采样一次上游健康状态与延迟分位数。`)
  }
  lines.push('错误码 ERR-504 表示上游向量网关响应超时（超过 3500ms 阈值），运维需检查回源连接池队列堆积。')
  lines.push('错误码 ERR-502 表示下游协议解码异常，与 504 超时无关。')
  lines.push('')
  lines.push('第三章 分布式一致性与网络网关')
  lines.push('3.1 服务发现与健康检查')
  for (let i = 1; i <= 300; i += 1) {
    lines.push(`3.1.${i} 节点间心跳维持在 150ms 间隔，避免不必要的主从切换抖动。`)
  }
  lines.push('3.2.1 Raft 日志压缩与快照校验')
  lines.push('在 3.2.1 Raft 日志压缩与快照校验 阶段，Leader 节点会生成 CRC64 校验摘要并在异步流式传输后原子替换本地状态机快照。')
  lines.push('')
  lines.push('第四章 安全合规与审计条款')
  for (let i = 1; i <= 260; i += 1) {
    lines.push(`4.0.${i} 平台默认开启传输层加密与最小权限访问控制策略。`)
  }
  lines.push('第12条第3款 明确规定：涉及个人敏感凭证的审计日志必须在独立加密分区留存不少于 180 天，且禁止明文导出。')
  lines.push('第12条第1款 仅涉及普通操作日志的 30 天轮转归档，不适用第3款。')
  lines.push('')
  lines.push('第五章 运维发布与版本迁移')
  for (let i = 1; i <= 200; i += 1) {
    lines.push(`5.0.${i} 常规灰度发布应先验证单节点探针，再逐步扩大流量比例。`)
  }
  lines.push('生产环境构建客户端时必须使用 tsconfig.client.json 配置文件，而服务端宿主构建使用 tsconfig.host.json。')
  lines.push('当前推荐稳定候选版本为 v2.4.1-rc3，已修复多跳连接泄漏；旧版本 v2.4.0 与 rc3 前的测试分支存在内存碎片问题禁止上线。')
  return lines.join('\n')
}

describe('Knowledge Base adversarial recall evaluation (Item 17 & Item 19)', () => {
  let tempDir: string

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'avenlo-kb-adv-eval-'))
  })

  afterEach(async () => {
    closeRagliteDatabases()
    await disposeAllKnowledgeWorkers()
    vi.restoreAllMocks()
    await rm(tempDir, { recursive: true, force: true })
  })

  it('evaluates exact identifiers, 1500+ line TOC resistance, multi-doc conflict, cross-lingual, PDF section inference, latency, and zero network/LLM calls', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(() => {
      throw new Error('Unexpected network fetch during local recall')
    })
    const socketConnectSpy = vi.spyOn(net.Socket.prototype, 'connect').mockImplementation(() => {
      throw new Error('Unexpected network socket connect during local recall')
    })

    const workspaceRoot = join(tempDir, 'workspace')
    const stateDir = join(tempDir, 'state')
    await mkdir(workspaceRoot, { recursive: true })
    await mkdir(stateDir, { recursive: true })

    const longManualText = buildLongManualText()
    expect(longManualText.split('\n').length).toBeGreaterThan(1500)

    // Build an un-outlined multi-page PDF with Chinese/numbered/Article headings and a TOC page 1
    const unoutlinedPdfBytes = buildMultipageCidPdf([
      'Table of Contents\n第一章 集群调度架构 ...... 2\nArticle 5 Quota Limits ...... 3',
      '第一章 集群调度架构\n本章介绍多节点工作队列与本地 SQLite 并发索引隔离设计。',
      'Article 5 Quota Limits\nEvery tenant workspace enforces a strict 64 MiB per-minute ingestion rate limit.',
    ])

    const docs: ReadonlyArray<{ readonly name: string; readonly bytes: Uint8Array }> = [
      { name: 'enterprise-manual.txt', bytes: Buffer.from(longManualText, 'utf8') },
      { name: 'unoutlined-spec.pdf', bytes: unoutlinedPdfBytes },
      {
        name: 'service-alpha.md',
        bytes: Buffer.from([
          '# Service Alpha Configuration',
          '## SessionConfig & Search Endpoint',
          '`SessionConfig` for `service-alpha` exposes `/api/v1/search` on port `18100` with `retryTimeoutMs = 1200`.',
          '## Reliability & Rollback',
          'When SQLite database lock contention occurs, apply exponential backoff retry up to 5 attempts.',
          'The circuit breaker opens after 5 consecutive failures and triggers static cache fallback.',
        ].join('\n'), 'utf8'),
      },
      {
        name: 'service-beta.md',
        bytes: Buffer.from([
          '# Service Beta Configuration',
          '## SessionConfig & Search Endpoint',
          '`SessionConfig` for `service-beta` exposes `/api/v2/search` on port `19200` with `retryTimeoutMs = 4800`.',
          '## Auth & Pooling',
          'Auth token expiration returns HTTP 401 and requires refreshing the signed JWT session.',
          'Connection pool exhaustion occurs when active queries exceed max_connections = 64.',
        ].join('\n'), 'utf8'),
      },
      {
        name: 'ops-runbook-zh.md',
        bytes: Buffer.from([
          '# 生产运维应急手册',
          '## 发布与缓存策略',
          '执行无停机回滚时，需先切换流量网关权重再观察健康探针。',
          '当主数据更新后必须触发缓存失效通知，防止旧版本配置持续命中。',
          '## 并发与故障',
          '当出现数据库连接池耗尽告警时，优先排查长事务未提交导致的连接泄漏。',
        ].join('\n'), 'utf8'),
      },
      // Add 25 distractor documents to test candidate window starvation & IDF calibration
      ...Array.from({ length: 25 }, (_, i) => ({
        name: `distractor-${String(i + 1).padStart(2, '0')}.md`,
        bytes: Buffer.from(
          `# Distractor Note ${i + 1}\n`
          + 'General discussion of system architecture, config, search, timeout, retry, SQLITE_BUSY, ERR-500, v2.4.0, 第12条, '
          + `and standard monitoring metrics for module ${i + 1}.\n`.repeat(6),
          'utf8',
        ),
      })),
    ]

    const embeddingProvider = {
      modelKey: 'offline-deterministic-v1',
      embed: async (texts: readonly string[]) => texts.map(deterministicTopicVector),
    }

    const store = new RagliteWorkspaceStore(
      workspaceRoot,
      computeWorkspaceHash(workspaceRoot),
      stateDir,
      createNodeRagliteEngine(stateDir, embeddingProvider),
      { workspaceId: 'ws-adv-eval' },
    )

    for (const doc of docs) {
      await store.importOriginal(uploadBytes(doc.bytes, doc.name))
    }

    // Build direct SQLite path + active refs for fast synchronous worker-level latency benchmark (and hybrid vector checks)
    const dbPath = join(stateDir, 'raglite-sqlite-v1.sqlite')
    const filePage = await store.files(0, 100)
    const active: RagliteRevisionRef[] = filePage.items
      .filter((f): f is typeof f & { sha256: string } => typeof f.sha256 === 'string')
      .map(f => ({ path: f.path, sha256: f.sha256 }))

    // Also test a separate lexical-only DB for pure FTS5+BM25F evaluation
    const lexicalDbPath = join(tempDir, 'lexical-only.sqlite')
    for (const doc of docs) {
      const parsed = await parseDocumentBytes(`.avenlo/knowledge/${doc.name}`, doc.bytes)
      const ref = active.find(a => a.path === `.avenlo/knowledge/${doc.name}`)
      expect(ref).toBeDefined()
      executeRagliteReplace({
        dbPath: lexicalDbPath,
        source: {
          path: ref!.path,
          sha256: ref!.sha256,
          format: parsed.format,
          chunks: parsed.chunks,
        },
      })
    }

    const cases: readonly EvalQueryCase[] = [
      // 1. Exact Identifiers & Clauses
      {
        id: 'id-err-504',
        category: 'identifier',
        query: 'ERR-504',
        relevantPaths: ['.avenlo/knowledge/enterprise-manual.txt'],
        relevantContentNeedle: 'ERR-504',
        noiseNeedles: ['目录', '......', 'ERR-502', 'ERR-500'],
      },
      {
        id: 'id-v241-rc3',
        category: 'identifier',
        query: 'v2.4.1-rc3',
        relevantPaths: ['.avenlo/knowledge/enterprise-manual.txt'],
        relevantContentNeedle: 'v2.4.1-rc3',
        noiseNeedles: ['目录', '......', 'Distractor Note'],
      },
      {
        id: 'id-tsconfig-client',
        category: 'identifier',
        query: 'tsconfig.client.json',
        relevantPaths: ['.avenlo/knowledge/enterprise-manual.txt'],
        relevantContentNeedle: 'tsconfig.client.json',
        noiseNeedles: ['Distractor Note'],
      },
      {
        id: 'id-sqlite-busy-snapshot',
        category: 'identifier',
        query: 'SQLITE_BUSY_SNAPSHOT',
        relevantPaths: ['.avenlo/knowledge/enterprise-manual.txt'],
        relevantContentNeedle: 'SQLITE_BUSY_SNAPSHOT',
        noiseNeedles: ['SQLITE_BUSY, ERR-500', '目录'],
      },
      {
        id: 'id-clause-12-3',
        category: 'identifier',
        query: '第12条第3款',
        relevantPaths: ['.avenlo/knowledge/enterprise-manual.txt'],
        relevantContentNeedle: '第12条第3款',
        noiseNeedles: ['目录', '......', 'Distractor Note'],
      },
      // 2. Long-Doc TOC Noise Resistance (1500+ lines)
      {
        id: 'toc-raft-321',
        category: 'toc-resistance',
        query: '3.2.1 Raft 日志压缩与快照校验',
        relevantPaths: ['.avenlo/knowledge/enterprise-manual.txt'],
        relevantContentNeedle: 'CRC64',
        noiseNeedles: ['目录', '...... 33'],
        expectedSectionNeedle: '3.2.1',
      },
      {
        id: 'toc-chapter2-error',
        category: 'toc-resistance',
        query: '错误码体系与故障排查 3500ms',
        relevantPaths: ['.avenlo/knowledge/enterprise-manual.txt'],
        relevantContentNeedle: '3500ms',
        noiseNeedles: ['目录', '...... 14'],
      },
      {
        id: 'toc-explicit',
        category: 'toc-resistance',
        query: '目录 第一章 第二章',
        relevantPaths: ['.avenlo/knowledge/enterprise-manual.txt'],
        relevantContentNeedle: '目录',
        expectTocTop1: true,
      },
      // 3. Multi-Doc Conflicting Services / Configs
      {
        id: 'conflict-alpha-timeout',
        category: 'multi-doc-conflict',
        query: 'service-alpha SessionConfig retryTimeoutMs',
        relevantPaths: ['.avenlo/knowledge/service-alpha.md'],
        relevantContentNeedle: '1200',
        noiseNeedles: ['service-beta', '4800'],
      },
      {
        id: 'conflict-beta-port',
        category: 'multi-doc-conflict',
        query: 'service-beta /api/v2/search port',
        relevantPaths: ['.avenlo/knowledge/service-beta.md'],
        relevantContentNeedle: '19200',
        noiseNeedles: ['service-alpha', '18100'],
      },
      // 4. Cross-Lingual (ZH -> EN and EN -> ZH)
      {
        id: 'xling-zh-to-en-sqlite-lock',
        category: 'cross-lingual',
        query: '数据库锁冲突重试',
        relevantPaths: ['.avenlo/knowledge/service-alpha.md'],
        relevantContentNeedle: 'lock contention',
        noiseNeedles: ['Distractor Note'],
      },
      {
        id: 'xling-zh-to-en-circuit-breaker',
        category: 'cross-lingual',
        query: '熔断降级机制',
        relevantPaths: ['.avenlo/knowledge/service-alpha.md'],
        relevantContentNeedle: 'circuit breaker',
        noiseNeedles: ['Distractor Note'],
      },
      {
        id: 'xling-zh-to-en-auth-token',
        category: 'cross-lingual',
        query: '鉴权令牌过期如何处理',
        relevantPaths: ['.avenlo/knowledge/service-beta.md'],
        relevantContentNeedle: 'Auth token expiration',
        noiseNeedles: ['Distractor Note'],
      },
      {
        id: 'xling-en-to-zh-rollback',
        category: 'cross-lingual',
        query: 'zero-downtime rollback',
        relevantPaths: ['.avenlo/knowledge/ops-runbook-zh.md'],
        relevantContentNeedle: '无停机回滚',
        noiseNeedles: ['Distractor Note'],
      },
      {
        id: 'xling-en-to-zh-cache-invalidation',
        category: 'cross-lingual',
        query: 'cache invalidation',
        relevantPaths: ['.avenlo/knowledge/ops-runbook-zh.md'],
        relevantContentNeedle: '缓存失效',
        noiseNeedles: ['Distractor Note'],
      },
      // 5. Un-outlined PDF section & physical page localization (avoiding PDF Page 1 TOC hijack!)
      {
        id: 'pdf-article5-page3',
        category: 'clause-localization',
        query: 'Article 5 Quota Limits',
        relevantPaths: ['.avenlo/knowledge/unoutlined-spec.pdf'],
        relevantContentNeedle: '64 MiB',
        noiseNeedles: ['Table of Contents', '...... 3'],
        expectedPage: 3,
      },
      {
        id: 'pdf-chapter1-page2',
        category: 'clause-localization',
        query: '集群调度架构 多节点工作队列',
        relevantPaths: ['.avenlo/knowledge/unoutlined-spec.pdf'],
        relevantContentNeedle: '多节点工作队列',
        noiseNeedles: ['Table of Contents'],
        expectedPage: 2,
      },
    ]

    // Warm up resident SQLite prepared statements & vector matrix cache before timing steady-state p95 latency
    executeRagliteSearch({ dbPath: lexicalDbPath, query: 'warmup', active, limit: 5 })
    executeRagliteSearch({
      dbPath,
      query: 'warmup',
      active,
      limit: 5,
      embedding: { modelKey: embeddingProvider.modelKey, vector: deterministicTopicVector('warmup') },
    })

    // Evaluate 1: RAGLite Lexical-only
    const lexicalEval = evaluateCases(cases, query =>
      executeRagliteSearch({ dbPath: lexicalDbPath, query, active, limit: 5 }).hits,
    )

    // Evaluate 2: RAGLite Hybrid (Dense + BM25F + RRF)
    const hybridEval = evaluateCases(cases, query =>
      executeRagliteSearch({
        dbPath,
        query,
        active,
        limit: 5,
        embedding: {
          modelKey: embeddingProvider.modelKey,
          vector: deterministicTopicVector(query),
        },
      }).hits,
    )

    // Evaluate 3: Standalone BM25 (`rankPreparedKnowledgeChunks`) on pre-tokenized chunks
    const parsedManual = await parseDocumentBytes('kb/enterprise-manual.txt', Buffer.from(longManualText, 'utf8'))
    expect(parsedManual.chunks.some(c => c.section?.includes('3.2.1 Raft 日志压缩与快照校验'))).toBe(true)

    const parsedPdf = await parseDocumentBytes('kb/unoutlined-spec.pdf', unoutlinedPdfBytes)
    expect(parsedPdf.chunks.find(c => c.page === 1)?.section).toBeUndefined()
    expect(parsedPdf.chunks.find(c => c.page === 2)?.section).toBe('第一章 集群调度架构')
    expect(parsedPdf.chunks.find(c => c.page === 3)?.section).toBe('第一章 集群调度架构 > Article 5 Quota Limits')

    const bm25Docs = [
      ...parsedManual.chunks.map((c, idx) => ({ path: `kb/enterprise-manual.txt#${idx}`, text: c.text })),
      ...docs.slice(2).map(d => ({ path: `kb/${d.name}`, text: Buffer.from(d.bytes).toString('utf8') })),
    ]
    const preparedBm25 = bm25Docs.map(prepareKnowledgeChunk)
    const bm25Eval = evaluateCases(
      cases.filter(c => c.category !== 'clause-localization'),
      query => rankPreparedKnowledgeChunks(preparedBm25, query).slice(0, 5).map(r => ({
        path: r.item.path.includes('#') ? '.avenlo/knowledge/enterprise-manual.txt' : `.avenlo/knowledge/${r.item.path.slice(3)}`,
        snippet: r.item.text,
      })),
    )

    // Check determinism across repeated hybrid runs
    const runA = executeRagliteSearch({
      dbPath,
      query: 'v2.4.1-rc3',
      active,
      limit: 5,
      embedding: { modelKey: embeddingProvider.modelKey, vector: deterministicTopicVector('v2.4.1-rc3') },
    })
    const runB = executeRagliteSearch({
      dbPath,
      query: 'v2.4.1-rc3',
      active,
      limit: 5,
      embedding: { modelKey: embeddingProvider.modelKey, vector: deterministicTopicVector('v2.4.1-rc3') },
    })
    expect(runA.hits).toEqual(runB.hits)

    console.info('[ADV_EVAL_METRICS] lexical=' + JSON.stringify(lexicalEval.summary))
    console.info('[ADV_EVAL_METRICS] hybrid=' + JSON.stringify(hybridEval.summary))
    console.info('[ADV_EVAL_METRICS] bm25=' + JSON.stringify(bm25Eval.summary))

    expect(fetchSpy).not.toHaveBeenCalled()
    expect(socketConnectSpy).not.toHaveBeenCalled()
    expect(hybridEval.summary.count).toBe(cases.length)

    // Top-tier recall & latency gates (Item 17 & Item 19)
    expect(lexicalEval.summary.mrr5).toBeGreaterThanOrEqual(0.95)
    expect(lexicalEval.summary.recall1).toBeGreaterThanOrEqual(0.94)
    expect(lexicalEval.summary.recall3).toBeGreaterThanOrEqual(0.95)
    expect(lexicalEval.summary.recall5).toBe(1)
    expect(lexicalEval.summary.ndcg5).toBeGreaterThanOrEqual(0.95)
    expect(lexicalEval.summary.noise3).toBeLessThanOrEqual(0.15)
    expect(lexicalEval.summary.p95Ms).toBeLessThan(30)

    expect(hybridEval.summary.mrr5).toBeGreaterThanOrEqual(0.95)
    expect(hybridEval.summary.recall1).toBeGreaterThanOrEqual(0.94)
    expect(hybridEval.summary.recall3).toBeGreaterThanOrEqual(0.95)
    expect(hybridEval.summary.recall5).toBe(1)
    expect(hybridEval.summary.ndcg5).toBeGreaterThanOrEqual(0.95)
    expect(hybridEval.summary.noise3).toBeLessThanOrEqual(0.15)
    expect(hybridEval.summary.p95Ms).toBeLessThan(30)

    expect(bm25Eval.summary.mrr5).toBeGreaterThanOrEqual(0.9)
    expect(bm25Eval.summary.recall1).toBeGreaterThanOrEqual(0.85)
    expect(bm25Eval.summary.recall5).toBe(1)
    expect(bm25Eval.summary.ndcg5).toBeGreaterThanOrEqual(0.9)
    expect(bm25Eval.summary.p95Ms).toBeLessThan(30)
  })
})
