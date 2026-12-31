// @vitest-environment jsdom
import {
  AVENLO_OPEN_KNOWLEDGE_EVENT,
  AVENLO_STUDY_PROMPT_EVENT,
  type StudyOpenKnowledgeDetail,
  type StudyPromptEventDetail,
} from '@deepseek-ai/dsh-client-ui-avenlo-kit/client'
import { ReactFlowProvider } from '@xyflow/react'
import { act, createRef } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { GraphInspector } from '../src/client/GraphInspector.tsx'
import { GraphNodeView } from '../src/client/GraphNodeView.tsx'
import { toNodes, type AnyGraphNode, type GraphNode, type GraphSourceRef } from '../src/client/graph.ts'
import { en, zh, type GraphKey } from '../src/client/locales.ts'
import { buildMemoryGraphDocument, normalizeMemoryRecordsToDtos } from '../src/client/memory-graph-queue.ts'
import {
  computeClientFsrsRetrievability,
  computeClientFsrsUrgency,
  prepareMemoryGraphProjection,
} from '../src/client/memory-projection-client.ts'

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined
}

const tZh = (key: GraphKey): string => zh[key]
const tEn = (key: GraphKey): string => en[key]

function renderNode(root: Root, node: GraphNode): void {
  act(() => {
    root.render(
      <ReactFlowProvider>
        <GraphNodeView
          id={node.id}
          type="graph"
          data={node.data}
          selected={false}
          dragging={false}
          zIndex={0}
          selectable
          deletable
          draggable
          isConnectable
          positionAbsoluteX={0}
          positionAbsoluteY={0}
        />
      </ReactFlowProvider>,
    )
  })
}

describe('Graph S7: FSRS study mastery projection, accessible node badges, deep-link sources, and recall actions', () => {
  let container: HTMLDivElement
  let root: Root | undefined

  beforeEach(() => {
    globalThis.IS_REACT_ACT_ENVIRONMENT = true
    container = document.createElement('div')
    document.body.appendChild(container)
  })

  afterEach(() => {
    if (root !== undefined) {
      act(() => { root?.unmount() })
      root = undefined
    }
    container.remove()
  })

  it('computes FSRS-6 retrievability/urgency cleanly from record.fsrs and populates study metadata end-to-end', () => {
    expect(Object.keys(en).sort()).toEqual(Object.keys(zh).sort())

    const baseMs = Date.parse('2026-12-20T00:00:00.000Z')
    const atStabilityMs = baseMs + 10 * 86_400_000
    const rAtStability = computeClientFsrsRetrievability(
      { stabilityDays: 10, lastReviewedAt: '2026-12-20T00:00:00.000Z' },
      atStabilityMs,
    )
    expect(rAtStability).toBeCloseTo(0.9, 3)

    const longElapsedMs = baseMs + 90 * 86_400_000
    const rLong = computeClientFsrsRetrievability(
      { stabilityDays: 3, lastReviewedAt: '2026-12-20T00:00:00.000Z' },
      longElapsedMs,
    )
    expect(rLong).toBeLessThan(0.65)
    expect(computeClientFsrsUrgency(rLong, 'weak')).toBeCloseTo(
      Math.min(2, (1 - rLong) + Math.max(0, 0.85 - rLong) * 1.5),
      3,
    )
    expect(computeClientFsrsUrgency(0.9, 'reviewing')).toBeCloseTo(0.1, 3)
    expect(computeClientFsrsUrgency(0.5, 'weak')).toBeCloseTo(1.025, 3)
    expect(computeClientFsrsUrgency(0, 'weak')).toBe(2)
    expect(computeClientFsrsUrgency(0.95, 'mastered')).toBe(0)
    expect(computeClientFsrsRetrievability(
      { stabilityDays: Number.NaN, lastReviewedAt: '2026-12-20T00:00:00.000Z' },
      atStabilityMs,
    )).toBe(0.5)
    expect(computeClientFsrsRetrievability(
      { stabilityDays: Number.POSITIVE_INFINITY, lastReviewedAt: '2026-12-20T00:00:00.000Z' },
      atStabilityMs,
    )).toBe(0.5)

    const dtos = normalizeMemoryRecordsToDtos([
      {
        id: 'study-fsrs-1',
        text: 'Softmax 交叉熵反向传播梯度简化前需减去 max logit 防止溢出',
        scene: '深度学习',
        topic: '反向传播',
        trustTier: 'T1_CONFIRMED',
        domain: 'study',
        mastery: 'weak',
        errorTag: 'numerical-overflow',
        sourceRef: {
          libraryId: 'lib-dl',
          path: 'textbooks/ch4.pdf',
          title: 'Deep Learning Ch.4',
          page: 18,
          startLine: 120,
          expectedSha256: 'ABCDEF0123456789abcdef0123456789',
        },
        fsrs: {
          stabilityDays: 3,
          difficulty: 6.2,
          lastReviewedAt: '2026-12-20T00:00:00.000Z',
          nextReviewAt: '2026-12-23T00:00:00.000Z',
          reps: 1,
          lapses: 1,
          verifiedIntervals: 0,
        },
      },
      {
        id: 'study-precomputed-2',
        text: '残差连接通过恒等映射缓解深层网络梯度消失',
        scene: '深度学习',
        topic: '网络架构',
        trustTier: 'T0_OWNER',
        domain: 'study',
        mastery: 'mastered',
        fsrsRetrievability: 0.96,
        fsrsUrgency: 0.04,
        nextReviewAt: '2027-01-15T08:00:00.000Z',
      },
    ], longElapsedMs)

    const dto1 = dtos.find(item => item.id === 'study-fsrs-1')
    expect(dto1).toMatchObject({
      domain: 'study',
      mastery: 'weak',
      errorTag: 'numerical-overflow',
      fsrsRetrievability: rLong,
      nextReviewAt: '2026-12-23T00:00:00.000Z',
      sourceRef: {
        libraryId: 'lib-dl',
        path: 'textbooks/ch4.pdf',
        title: 'Deep Learning Ch.4',
        page: 18,
        startLine: 120,
        expectedSha256: 'abcdef0123456789abcdef0123456789',
      },
    })
    expect(dto1?.fsrsUrgency).toBeGreaterThanOrEqual(0.35)

    const dto2 = dtos.find(item => item.id === 'study-precomputed-2')
    expect(dto2).toMatchObject({
      domain: 'study',
      mastery: 'mastered',
      fsrsRetrievability: 0.96,
      fsrsUrgency: 0.04,
      nextReviewAt: '2027-01-15T08:00:00.000Z',
    })

    const prepared = prepareMemoryGraphProjection([
      {
        id: 'direct-fsrs',
        text: '快速排序基准选取策略',
        domain: 'study',
        mastery: 'learning',
        fsrs: {
          stabilityDays: 10,
          lastReviewedAt: '2026-12-20T00:00:00.000Z',
          nextReviewAt: '2026-12-30T00:00:00.000Z',
        },
      },
    ], {}, atStabilityMs)
    const directNode = prepared.nodes.find(node => node.id === 'direct-fsrs')
    expect(directNode?.memoryMeta?.fsrsRetrievability).toBeCloseTo(0.9, 3)
    expect(directNode?.memoryMeta?.nextReviewAt).toBe('2026-12-30T00:00:00.000Z')

    const graphFile = buildMemoryGraphDocument(dtos, { name: 'Study Graph' })
    const rfNodes = toNodes(graphFile)
    const projectedNode = rfNodes.find((node): node is GraphNode => node.type === 'graph' && node.id === 'study-fsrs-1')
    expect(projectedNode?.data.memoryMeta?.errorTag).toBe('numerical-overflow')
    expect(projectedNode?.data.memoryMeta?.fsrsRetrievability).toBe(rLong)
  })

  it('renders accessible FSRS mastery percentage, icon, and errorTag labels on GraphNodeView across all mastery tiers', () => {
    root = createRoot(container)

    const errorNode: GraphNode = {
      id: 'n-err',
      type: 'graph',
      position: { x: 0, y: 0 },
      data: {
        label: '交叉熵数值稳定性',
        memoryMeta: {
          memoryId: 'n-err',
          scene: '深度学习',
          trustTier: 'T1_CONFIRMED',
          freshness: 'fresh',
          stale: false,
          domain: 'study',
          mastery: 'weak',
          fsrsRetrievability: 0.42,
          fsrsUrgency: 0.58,
          errorTag: 'log-sum-exp',
        },
      },
    }
    renderNode(root, errorNode)

    const errBadge = container.querySelector('[data-study-mastery="error"]')
    expect(errBadge).not.toBeNull()
    expect(errBadge?.textContent).toContain(zh.studyMasteryError)
    expect(errBadge?.textContent).toContain('42%')
    const errIcon = errBadge?.querySelector('svg[aria-hidden="true"]')
    expect(errIcon).not.toBeNull()
    const errIconMarkup = errIcon?.innerHTML ?? ''
    expect(errIcon?.getAttribute('data-study-mastery-icon')).toBe('error')
    expect(errBadge?.getAttribute('aria-label')).toContain('log-sum-exp')
    expect(errBadge?.getAttribute('aria-label')).toContain('42%')
    expect(container.querySelector('[data-study-error-chip="log-sum-exp"]')?.textContent).toBe('log-sum-exp')

    const reviewNode: GraphNode = {
      id: 'n-review',
      type: 'graph',
      position: { x: 0, y: 0 },
      data: {
        label: 'TCP 拥塞控制',
        memoryMeta: {
          memoryId: 'n-review',
          scene: '计算机网络',
          trustTier: 'T1_CONFIRMED',
          freshness: 'fresh',
          stale: false,
          fsrsRetrievability: 0.55,
          fsrsUrgency: 0.45,
        },
      },
    }
    renderNode(root, reviewNode)
    const reviewBadge = container.querySelector('[data-study-mastery="review"]')
    expect(reviewBadge).not.toBeNull()
    expect(reviewBadge?.textContent).toContain(zh.studyMasteryReview)
    expect(reviewBadge?.textContent).toContain('55%')
    const reviewIcon = reviewBadge?.querySelector('svg[aria-hidden="true"]')
    expect(reviewIcon).not.toBeNull()
    expect(reviewIcon?.getAttribute('data-study-mastery-icon')).toBe('review')
    expect(reviewIcon?.innerHTML).not.toBe(errIconMarkup)
    expect(reviewBadge?.getAttribute('aria-label')).toContain('55%')

    const consolidatingNode: GraphNode = {
      id: 'n-consolidating',
      type: 'graph',
      position: { x: 0, y: 0 },
      data: {
        label: '动态规划状态压缩',
        memoryMeta: {
          memoryId: 'n-consolidating',
          scene: '算法',
          trustTier: 'T1_CONFIRMED',
          freshness: 'fresh',
          stale: false,
          mastery: 'reviewing',
          fsrsRetrievability: 0.76,
          fsrsUrgency: 0.24,
        },
      },
    }
    renderNode(root, consolidatingNode)
    const consolidatingBadge = container.querySelector('[data-study-mastery="consolidating"]')
    expect(consolidatingBadge).not.toBeNull()
    expect(consolidatingBadge?.textContent).toContain(zh.studyMasteryConsolidating)
    expect(consolidatingBadge?.textContent).toContain('76%')

    const solidNode: GraphNode = {
      id: 'n-solid',
      type: 'graph',
      position: { x: 0, y: 0 },
      data: {
        label: '残差连接',
        memoryMeta: {
          memoryId: 'n-solid',
          scene: '深度学习',
          trustTier: 'T0_OWNER',
          freshness: 'fresh',
          stale: false,
          mastery: 'mastered',
          fsrsRetrievability: 0.94,
          fsrsUrgency: 0,
        },
      },
    }
    renderNode(root, solidNode)
    const solidBadge = container.querySelector('[data-study-mastery="solid"]')
    expect(solidBadge).not.toBeNull()
    expect(solidBadge?.textContent).toContain(zh.studyMasterySolid)
    expect(solidBadge?.textContent).toContain('94%')
  })

  it('displays study mastery details and dispatches full StudyOpenKnowledgeDetail from both sources and memoryMeta.sourceRef', async () => {
    const kbEvents: StudyOpenKnowledgeDetail[] = []
    const onKbOpen = (ev: Event): void => {
      kbEvents.push((ev as CustomEvent<StudyOpenKnowledgeDetail>).detail)
    }
    window.addEventListener(AVENLO_OPEN_KNOWLEDGE_EVENT, onKbOpen)

    const sha = 'a1b2c3d4e5f60718293a4b5c6d7e8f90'
    const kbSource: GraphSourceRef = {
      kind: 'kb',
      label: 'Deep Learning Ch.4',
      libraryId: 'lib-dl',
      path: 'textbooks/ch4.pdf',
      page: 18,
      startLine: 120,
      expectedSha256: sha,
    }
    const nodeWithSources: AnyGraphNode = {
      id: 'study-node-1',
      type: 'graph',
      position: { x: 0, y: 0 },
      data: {
        label: 'Softmax 数值稳定',
        description: '先减 max logit 再求指数',
        sources: [kbSource],
        memoryMeta: {
          memoryId: 'mem-1',
          scene: '深度学习',
          topic: '反向传播',
          trustTier: 'T1_CONFIRMED',
          freshness: 'fresh',
          stale: false,
          domain: 'study',
          mastery: 'weak',
          fsrsRetrievability: 0.48,
          fsrsUrgency: 0.52,
          nextReviewAt: '2026-12-31T09:00:00.000Z',
          errorTag: 'overflow-trap',
        },
      },
    }

    try {
      root = createRoot(container)
      await act(async () => {
        root!.render(
          <GraphInspector
            t={tZh}
            fieldIdPrefix="study-insp"
            selected={nodeWithSources}
            collapsed={false}
            labelInputRef={createRef<HTMLInputElement>()}
            sessionId="sess-study-1"
            workspaceFilePath=".avenlo/graphs/dl.graph.json"
            onToggleCollapsed={() => {}}
            onResetEditHistory={() => {}}
            onBeginEdit={() => {}}
            onUpdateSelected={() => {}}
            onOpenLinkedGraph={() => {}}
            onExpandSubgraphWithAi={() => {}}
            onCreateChildGraph={() => {}}
            onExplainInteractive={() => {}}
          />,
        )
      })

      const studySection = container.querySelector('[data-avenlo-graph-study-mastery]')
      expect(studySection).not.toBeNull()
      const inspectorErrIcon = studySection?.querySelector('svg[aria-hidden="true"]')
      expect(inspectorErrIcon?.getAttribute('data-study-mastery-icon')).toBe('error')
      const inspectorErrIconMarkup = inspectorErrIcon?.innerHTML ?? ''
      expect(studySection?.textContent).toContain(zh.studyFieldMastery)
      expect(studySection?.textContent).toContain(zh.studyFieldRetrievability)
      expect(studySection?.textContent).toContain('48%')
      expect(studySection?.textContent).toContain(zh.studyFieldNextReview)
      expect(studySection?.textContent).toContain(zh.studyFieldErrorTag)
      expect(studySection?.textContent).toContain('overflow-trap')

      // Expand kb source card and click "Open in Knowledge"
      const trigger = container.querySelector<HTMLButtonElement>('[data-avenlo-graph-source-trigger]')!
      await act(async () => { trigger.click() })
      const openKbBtn = container.querySelector<HTMLButtonElement>('[data-avenlo-graph-source-open-kb]')!
      await act(async () => { openKbBtn.click() })

      expect(kbEvents).toHaveLength(1)
      expect(kbEvents[0]).toEqual({
        sessionId: 'sess-study-1',
        open: true,
        query: 'textbooks/ch4.pdf',
        libraryId: 'lib-dl',
        path: 'textbooks/ch4.pdf',
        title: 'Deep Learning Ch.4',
        page: 18,
        startLine: 120,
        expectedSha256: sha,
      })

      // Render a node with EMPTY sources but memoryMeta.sourceRef populated -> direct source button must still appear!
      const nodeDirectSourceOnly: AnyGraphNode = {
        id: 'study-node-direct',
        type: 'graph',
        position: { x: 0, y: 0 },
        data: {
          label: '梯度裁剪',
          memoryMeta: {
            memoryId: 'mem-direct',
            scene: '深度学习',
            trustTier: 'T1_CONFIRMED',
            freshness: 'fresh',
            stale: false,
            domain: 'study',
            mastery: 'reviewing',
            fsrsRetrievability: 0.72,
            sourceRef: {
              libraryId: 'lib-dl',
              path: 'notes/rnn.md',
              title: 'RNN 笔记',
              page: 3,
              startLine: 44,
              expectedSha256: sha,
            },
          },
        },
      }
      await act(async () => {
        root!.render(
          <GraphInspector
            t={tZh}
            fieldIdPrefix="study-direct"
            selected={nodeDirectSourceOnly}
            collapsed={false}
            labelInputRef={createRef<HTMLInputElement>()}
            sessionId="sess-study-2"
            onToggleCollapsed={() => {}}
            onResetEditHistory={() => {}}
            onBeginEdit={() => {}}
            onUpdateSelected={() => {}}
            onOpenLinkedGraph={() => {}}
            onExpandSubgraphWithAi={() => {}}
            onCreateChildGraph={() => {}}
            onExplainInteractive={() => {}}
          />,
        )
      })

      expect(container.querySelector('[data-avenlo-graph-source-trigger]')).toBeNull()
      const directBtn = container.querySelector<HTMLButtonElement>('[data-avenlo-graph-study-source-open]')
      expect(directBtn).not.toBeNull()
      await act(async () => { directBtn!.click() })

      expect(kbEvents).toHaveLength(2)
      expect(kbEvents[1]).toEqual({
        sessionId: 'sess-study-2',
        open: true,
        query: 'notes/rnn.md',
        libraryId: 'lib-dl',
        path: 'notes/rnn.md',
        title: 'RNN 笔记',
        page: 3,
        startLine: 44,
        expectedSha256: sha,
      })

      // Verify GraphInspector also renders a distinct icon for review vs error.
      const reviewInspectorNode: AnyGraphNode = {
        id: 'study-node-review',
        type: 'graph',
        position: { x: 0, y: 0 },
        data: {
          label: '拥塞窗口',
          memoryMeta: {
            memoryId: 'mem-review',
            scene: '网络',
            trustTier: 'T1_CONFIRMED',
            freshness: 'fresh',
            stale: false,
            domain: 'study',
            mastery: 'weak',
            fsrsRetrievability: 0.55,
          },
        },
      }
      await act(async () => {
        root!.render(
          <GraphInspector
            t={tZh}
            fieldIdPrefix="study-review"
            selected={reviewInspectorNode}
            collapsed={false}
            labelInputRef={createRef<HTMLInputElement>()}
            sessionId="sess-study-2"
            onToggleCollapsed={() => {}}
            onResetEditHistory={() => {}}
            onBeginEdit={() => {}}
            onUpdateSelected={() => {}}
            onOpenLinkedGraph={() => {}}
            onExpandSubgraphWithAi={() => {}}
            onCreateChildGraph={() => {}}
            onExplainInteractive={() => {}}
          />,
        )
      })
      const inspectorReviewIcon = container.querySelector('[data-avenlo-graph-study-mastery] svg[aria-hidden="true"]')
      expect(inspectorReviewIcon?.getAttribute('data-study-mastery-icon')).toBe('review')
      expect(inspectorReviewIcon?.innerHTML).not.toBe(inspectorErrIconMarkup)
    } finally {
      window.removeEventListener(AVENLO_OPEN_KNOWLEDGE_EVENT, onKbOpen)
    }
  })

  it('dispatches AVENLO_STUDY_PROMPT_EVENT from "抽查此节点" and "出变式题" buttons in both zh and en', async () => {
    const promptEvents: StudyPromptEventDetail[] = []
    const onStudyPrompt = (ev: Event): void => {
      promptEvents.push((ev as CustomEvent<StudyPromptEventDetail>).detail)
    }
    window.addEventListener(AVENLO_STUDY_PROMPT_EVENT, onStudyPrompt)

    const sha = '0123456789abcdef0123456789abcdef'
    const selectedNode: AnyGraphNode = {
      id: 'node-recall',
      type: 'graph',
      position: { x: 0, y: 0 },
      data: {
        label: '贝叶斯公式',
        description: '后验概率正比于似然乘以先验',
        memoryMeta: {
          memoryId: 'mem-bayes',
          scene: '概率论',
          topic: '条件概率',
          trustTier: 'T1_CONFIRMED',
          freshness: 'fresh',
          stale: false,
          errorTag: 'base-rate-neglect',
          sourceRef: {
            libraryId: 'lib-prob',
            path: 'textbooks/prob.pdf',
            title: '概率论第2章',
            page: 27,
            startLine: 15,
            expectedSha256: sha,
          },
        },
      },
    }

    try {
      root = createRoot(container)
      await act(async () => {
        root!.render(
          <GraphInspector
            t={tZh}
            fieldIdPrefix="study-act"
            selected={selectedNode}
            collapsed={false}
            labelInputRef={createRef<HTMLInputElement>()}
            sessionId="sess-recall"
            workspaceFilePath=".avenlo/graphs/prob.graph.json"
            onToggleCollapsed={() => {}}
            onResetEditHistory={() => {}}
            onBeginEdit={() => {}}
            onUpdateSelected={() => {}}
            onOpenLinkedGraph={() => {}}
            onExpandSubgraphWithAi={() => {}}
            onCreateChildGraph={() => {}}
            onExplainInteractive={() => {}}
          />,
        )
      })

      const quizBtn = container.querySelector<HTMLButtonElement>('[data-avenlo-graph-quiz-node]')!
      const variantBtn = container.querySelector<HTMLButtonElement>('[data-avenlo-graph-variant-node]')!
      expect(quizBtn.textContent).toBe(zh.studyQuizNode)
      expect(variantBtn.textContent).toBe(zh.studyVariantPractice)

      await act(async () => { quizBtn.click() })
      await act(async () => { variantBtn.click() })

      expect(promptEvents).toHaveLength(2)
      expect(promptEvents[0]).toMatchObject({
        send: false,
        sessionId: 'sess-recall',
        conceptId: 'mem-bayes',
        topic: '条件概率',
        sourceRef: {
          libraryId: 'lib-prob',
          path: 'textbooks/prob.pdf',
          title: '概率论第2章',
          page: 27,
          startLine: 15,
          expectedSha256: sha,
          graphFilePath: '.avenlo/graphs/prob.graph.json',
          nodeId: 'node-recall',
        },
      })
      expect(promptEvents[0]?.prompt).toContain('贝叶斯公式')
      expect(promptEvents[0]?.prompt).toContain('后验概率正比于似然乘以先验')
      expect(promptEvents[0]?.prompt).toContain('base-rate-neglect')
      expect(promptEvents[0]?.prompt).toContain('textbooks/prob.pdf p.27:15')

      expect(promptEvents[1]?.prompt).toContain('贝叶斯公式')
      expect(promptEvents[1]?.prompt).toContain('变式')
      expect(promptEvents[1]?.prompt).toContain('交互演示')
      expect(promptEvents[1]?.prompt).not.toContain('avenlo_explain_widget')

      // Verify English labels render cleanly as well
      await act(async () => {
        root!.render(
          <GraphInspector
            t={tEn}
            fieldIdPrefix="study-act-en"
            selected={selectedNode}
            collapsed={false}
            labelInputRef={createRef<HTMLInputElement>()}
            sessionId="sess-recall"
            onToggleCollapsed={() => {}}
            onResetEditHistory={() => {}}
            onBeginEdit={() => {}}
            onUpdateSelected={() => {}}
            onOpenLinkedGraph={() => {}}
            onExpandSubgraphWithAi={() => {}}
            onCreateChildGraph={() => {}}
            onExplainInteractive={() => {}}
          />,
        )
      })
      expect(container.querySelector('[data-avenlo-graph-quiz-node]')?.textContent).toBe('Quiz this node')
      expect(container.querySelector('[data-avenlo-graph-variant-node]')?.textContent).toBe('Variant practice')
    } finally {
      window.removeEventListener(AVENLO_STUDY_PROMPT_EVENT, onStudyPrompt)
    }
  })
})
