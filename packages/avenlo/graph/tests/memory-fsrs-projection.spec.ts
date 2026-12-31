import { describe, expect, it } from 'vitest'
import { parseGraphJson } from '../src/graph-file.ts'
import {
  computeProjectionFsrsRetrievability,
  computeProjectionFsrsUrgency,
  projectMemoriesToGraph,
  type MemoryProjectionEntryDto,
} from '../src/memory-projection.ts'

describe('projectMemoriesToGraph FSRS mastery and sourceRef projection', () => {
  it('projects FSRS retrievability/urgency, mastery, errorTag, nextReviewAt, and kb sourceRef into valid .graph.json', () => {
    const entries: readonly MemoryProjectionEntryDto[] = [
      {
        id: 'study-1',
        text: 'Softmax 交叉熵反向传播梯度简化为 p_i - y_i，计算前需减去 max logit 防止指数溢出。',
        scene: '深度学习',
        topic: '反向传播',
        tags: ['fsrs', 'gradient'],
        trustTier: 'T1_CONFIRMED',
        stale: false,
        updatedAt: 1735516800000,
        sourceLabel: 'Session #42',
        domain: 'study',
        mastery: 'learning',
        fsrsRetrievability: 0.42,
        fsrsUrgency: 0.87,
        nextReviewAt: '2026-12-31T09:00:00.000Z',
        errorTag: 'numerical-stability',
        sourceRef: {
          libraryId: 'lib-dl',
          path: 'textbooks/deep-learning-ch4.pdf',
          title: 'Deep Learning Ch.4',
          page: 18,
          startLine: 120,
          expectedSha256: 'ABCDEF0123456789abcdef0123456789',
        },
      },
      {
        id: 'study-2',
        text: '残差连接通过恒等映射缓解深层网络梯度消失。',
        scene: '深度学习',
        topic: '网络架构',
        trustTier: 'T0_OWNER',
        domain: 'study',
        mastery: 'mastered',
        fsrsRetrievability: 0.96,
        fsrsUrgency: 0.08,
        sourceRef: {
          path: 'papers/resnet.pdf',
          page: 4,
        },
        relations: [{ targetId: 'study-1', label: 'stabilizes', kind: 'dependency' }],
      },
    ]

    const doc = projectMemoriesToGraph(entries, { name: 'FSRS Study Map' })
    const parsed = parseGraphJson(JSON.stringify(doc))
    expect(parsed.nodes).toHaveLength(doc.nodes.length)
    expect(parsed.edges).toHaveLength(1)

    const node1 = doc.nodes.find(node => node.id === 'study-1')
    expect(node1?.memoryMeta).toEqual({
      memoryId: 'study-1',
      scene: '深度学习',
      topic: '反向传播',
      tags: ['fsrs', 'gradient'],
      trustTier: 'T1_CONFIRMED',
      freshness: 'fresh',
      stale: false,
      updatedAt: 1735516800000,
      domain: 'study',
      mastery: 'learning',
      fsrsRetrievability: 0.42,
      fsrsUrgency: 0.87,
      nextReviewAt: '2026-12-31T09:00:00.000Z',
      errorTag: 'numerical-stability',
      sourceRef: {
        libraryId: 'lib-dl',
        path: 'textbooks/deep-learning-ch4.pdf',
        title: 'Deep Learning Ch.4',
        page: 18,
        startLine: 120,
        expectedSha256: 'abcdef0123456789abcdef0123456789',
      },
    })
    expect(node1?.sources).toEqual([
      { kind: 'session', label: 'Session #42' },
      {
        kind: 'kb',
        label: 'Deep Learning Ch.4',
        path: 'textbooks/deep-learning-ch4.pdf',
        libraryId: 'lib-dl',
        page: 18,
        startLine: 120,
        expectedSha256: 'abcdef0123456789abcdef0123456789',
      },
    ])

    const node2 = doc.nodes.find(node => node.id === 'study-2')
    expect(node2?.sources).toEqual([
      {
        kind: 'kb',
        label: 'papers/resnet.pdf',
        path: 'papers/resnet.pdf',
        page: 4,
      },
    ])
  })

  it('clamps FSRS unit-interval metrics to [0, 1] and drops unsafe source paths without breaking schema validation', () => {
    const entries: readonly MemoryProjectionEntryDto[] = [
      {
        id: 'clamp-hi-lo',
        text: '边界数值夹紧验证',
        fsrsRetrievability: 1.75,
        fsrsUrgency: -0.4,
        sourceRef: {
          path: '../outside/secret.md',
          title: 'Traversal attempt',
          page: -3,
          startLine: 0,
          expectedSha256: 'not-hex',
        },
      },
      {
        id: 'nan-and-nt-device',
        text: '非有限数字与 Windows NT 设备路径过滤验证',
        fsrsRetrievability: Number.NaN,
        fsrsUrgency: Number.POSITIVE_INFINITY,
        sourceRef: {
          path: '\\??\\C:\\Windows\\win.ini',
        },
      },
    ]

    const doc = projectMemoriesToGraph(entries)
    expect(() => parseGraphJson(JSON.stringify(doc))).not.toThrow()

    const clamped = doc.nodes.find(node => node.id === 'clamp-hi-lo')
    expect(clamped?.memoryMeta?.fsrsRetrievability).toBe(1)
    expect(clamped?.memoryMeta?.fsrsUrgency).toBe(0)
    expect(clamped?.memoryMeta?.sourceRef).toEqual({ title: 'Traversal attempt' })
    expect(clamped?.sources).toBeUndefined()

    const filtered = doc.nodes.find(node => node.id === 'nan-and-nt-device')
    expect(filtered?.memoryMeta?.fsrsRetrievability).toBeUndefined()
    expect(filtered?.memoryMeta?.fsrsUrgency).toBeUndefined()
    expect(filtered?.memoryMeta?.sourceRef).toBeUndefined()
    expect(filtered?.sources).toBeUndefined()
  })

  it('aligns FSRS urgency to [0, 2], guards non-finite stabilityDays, and blocks NUL, lone surrogates, and NT device prefixes', () => {
    expect(computeProjectionFsrsRetrievability({
      stabilityDays: Number.NaN,
      lastReviewedAt: '2026-12-20T00:00:00.000Z',
    }, Date.UTC(2026, 11, 30))).toBe(0.5)
    expect(computeProjectionFsrsRetrievability({
      stabilityDays: Number.POSITIVE_INFINITY,
      lastReviewedAt: '2026-12-20T00:00:00.000Z',
    }, Date.UTC(2026, 11, 30))).toBe(0.5)

    // Matches host memory formula: (1 - R) + max(0, 0.85 - R) * 1.5
    expect(computeProjectionFsrsUrgency(0.42)).toBeCloseTo(1.225, 6)
    expect(computeProjectionFsrsUrgency(0.9)).toBeCloseTo(0.1, 6)
    expect(computeProjectionFsrsUrgency(0)).toBe(2)

    const entries: readonly MemoryProjectionEntryDto[] = [
      {
        id: 'urgency-over-one',
        text: '紧急度超过 1 不应被误截断到 1',
        fsrsRetrievability: 0.42,
        fsrsUrgency: 1.225,
        sourceRef: { path: 'docs/a\u0000b.md' },
      },
      {
        id: 'urgency-cap',
        text: '超过 2 的紧急度应夹紧到 2',
        fsrsUrgency: 2.8,
        sourceRef: { path: 'docs/\ud800bad.md' },
      },
      {
        id: 'device-prefix',
        text: '阻断各种 Windows 设备前缀与超长穿越路径',
        sourceRef: { path: '//??/C:/Windows/win.ini' },
      },
      {
        id: 'long-traversal',
        text: '阻断超长穿越路径',
        sourceRef: { path: `${'a'.repeat(320)}/../../secret.txt` },
      },
    ]

    const doc = projectMemoriesToGraph(entries)
    expect(doc.nodes.find(node => node.id === 'urgency-over-one')?.memoryMeta?.fsrsUrgency).toBeCloseTo(1.225, 6)
    expect(doc.nodes.find(node => node.id === 'urgency-over-one')?.memoryMeta?.sourceRef).toBeUndefined()
    expect(doc.nodes.find(node => node.id === 'urgency-cap')?.memoryMeta?.fsrsUrgency).toBe(2)
    expect(doc.nodes.find(node => node.id === 'urgency-cap')?.memoryMeta?.sourceRef).toBeUndefined()
    expect(doc.nodes.find(node => node.id === 'device-prefix')?.memoryMeta?.sourceRef).toBeUndefined()
    expect(doc.nodes.find(node => node.id === 'long-traversal')?.memoryMeta?.sourceRef).toBeUndefined()
  })
})
