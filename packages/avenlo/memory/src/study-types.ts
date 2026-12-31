/**
 * 学习域公开边界类型（随 `@deepseek-ai/dsh-avenlo-memory/types` 导出，纳入 `tsconfig.client.json` 纯浏览器类型集合）。
 * 与 `@deepseek-ai/dsh-avenlo-contracts` 同构，避免生成的 `typert.remote-client.d.ts` 反向引入宿主合约包。
 */
import type { MemoryId, MemoryKind } from './types.ts'

/** 交互实验台/主动回忆自测结构化作答结果。 */
export type StudyReactionOutcome = 'correct' | 'partial' | 'wrong' | 'skipped'

/** 后端统一计算的学习卡片保持率分档。 */
export type StudyRetentionBand = 'critical' | 'fading' | 'consolidating' | 'strong'

/** 学习概念或错因条目的精准原文/知识图谱溯源锚点。 */
export interface StudySourceRef {
  readonly libraryId?: string
  readonly path?: string
  readonly title?: string
  readonly page?: number
  readonly startLine?: number
  readonly expectedSha256?: string
  readonly graphFilePath?: string
  readonly nodeId?: string
}

/** 交互实验台向记忆系统桥接的结构化反馈负载（向后兼容旧字段）。 */
export interface ExplainStructuredReactionPayload {
  readonly kind: 'explored' | 'aha' | 'confused'
  readonly topic?: string
  readonly title?: string
  readonly detail?: string
  readonly conceptId?: string
  readonly outcome?: StudyReactionOutcome
  readonly errorTag?: string
  readonly escapeHatch?: boolean
  readonly sourceRef?: StudySourceRef
  readonly graphFilePath?: string
  readonly sourceDoc?: string
}

/** 学习工作台中的单条 FSRS-6 学习概念/错因卡片视图。 */
export interface StudyWorkbenchItem {
  readonly id: MemoryId
  readonly topic: string
  readonly kind: MemoryKind
  readonly mastery: string
  readonly text: string
  readonly retrievability: number
  readonly urgency: number
  readonly retentionBand: StudyRetentionBand
  readonly stabilityDays: number
  readonly difficulty: number
  readonly reps: number
  readonly lapses: number
  readonly nextReviewAt: string
  readonly lastReviewedAt?: string
  readonly errorTag?: string
  readonly sourceRef?: StudySourceRef
  readonly updatedAt: string
}

/** 学习工作台按主题聚合的掌握度与到期分布汇总。 */
export interface StudyTopicSummary {
  readonly topic: string
  readonly total: number
  readonly dueCount: number
  readonly avgRetrievability: number
  readonly weakCount: number
  readonly masteredCount: number
}

/** Owner 全局个性化学习工作台只读总览快照。 */
export interface StudyWorkbenchOverview {
  readonly generatedAt: string
  readonly counts: {
    readonly dueNow: number
    readonly fadingSoon: number
    readonly weakOrMisconception: number
    readonly reviewing: number
    readonly mastered: number
    readonly totalTracked: number
  }
  readonly buckets: {
    readonly critical: number
    readonly fading: number
    readonly consolidating: number
    readonly strong: number
  }
  readonly dueItems: readonly StudyWorkbenchItem[]
  readonly misconceptions: readonly StudyWorkbenchItem[]
  readonly topics: readonly StudyTopicSummary[]
  readonly allItems: readonly StudyWorkbenchItem[]
}

/** 学习逃生舱快捷入队请求载荷（用户点击“先看解析并加入明日复习”）。 */
export interface StudyEscapeHatchInput {
  readonly topic: string
  readonly detail?: string
  readonly conceptId?: MemoryId | string
  readonly errorTag?: string
  readonly sourceRef?: StudySourceRef
}

/** 学习逃生舱快捷入队结果回执。 */
export interface StudyEscapeHatchResult {
  readonly recordId: MemoryId
  readonly nextReviewAt: string
  readonly retrievability: number
  readonly created: boolean
}
