/** 产品记忆的归属、来源、可见范围与演化审计。 */
import type { Branded } from '@deepseek-ai/dsh-brand'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { WorkspaceId } from '@deepseek-ai/dsh-workspace/types'
import type { CausalRippleAlert } from './causal-belief-ripple.ts'
import type { MemorySceneSummary } from './emergent-scenes.ts'
export type { CausalRippleAlert, MemorySceneSummary }

/** 记忆生命周期双层层级：短期工作池 vs 长期语义资产。 */
export const MEMORY_TIERS = ['short_term', 'long_term'] as const
/** 记忆生命周期双层层级标识。 */
export type MemoryTier = typeof MEMORY_TIERS[number]
/** 记忆可复用资产分类。 */
export const MEMORY_REUSABLE_KINDS = ['preference', 'constraint', 'procedure', 'identity', 'ephemeral'] as const
/** 记忆可复用资产类别标识。 */
export type MemoryReusableKind = typeof MEMORY_REUSABLE_KINDS[number]
/** 多因子价值评估输出的写入门控决策。 */
export type MemoryValueDecision = 'commit_long_term' | 'stage_short_term' | 'reinforce_existing' | 'discard_noise'
/** 四大安全双时态演化原语。 */
export type MemoryEvolutionPrimitive = 'correct' | 'evolve' | 'refine_rescope' | 'forget'
/** 四级结构化冲突仲裁决策。 */
export type ConflictResolutionDecision =
  | 'auto_supersede_evolve'
  | 'authority_override'
  | 'scoped_coexist'
  | 'flag_ambiguous_conflict'
/** 前端冲突仲裁人工操作动作。 */
export type ConflictArbitrationAction = 'keep_newer' | 'keep_older' | 'coexist_evolved'
/** 价值评估 4 维因子分值（0–100）。 */
export interface MemoryValueFactors {
  readonly surprise: number
  readonly reusability: number
  readonly impact: number
  readonly trust: number
}
/** 多因子记忆价值评估输出。 */
export interface MemoryValueAssessment {
  readonly score: number
  readonly tier: MemoryTier
  readonly reusableKind: MemoryReusableKind
  readonly decision: MemoryValueDecision
  readonly matchedRecordId?: MemoryId
  readonly factors: MemoryValueFactors
  readonly reason: string
}
/** 冲突仲裁回执结构。 */
export interface ResolveConflictResult {
  readonly action: ConflictArbitrationAction
  readonly keptIds: readonly MemoryId[]
  readonly retiredIds: readonly MemoryId[]
  readonly evolutionKind?: 'evolve' | 'supersede' | 'coexist'
}

/** 草稿与批准后条目的稳定身份；批准不更换身份。 */
export type MemoryId = Branded<'AvenloMemoryId'>
/** 三类归属不等同于真实性判断。 */
export type MemoryCategory = 'user_fact' | 'ai_background' | 'shared_experience'
/** 三域业务归属：日常陪伴 / 项目开发 / 做题学习。 */
export const MEMORY_DOMAINS = ['daily', 'project', 'study'] as const
/** 记忆业务域标识。 */
export type MemoryDomain = typeof MEMORY_DOMAINS[number]
/** 结构化子类型（覆盖行为纠偏、日常画像、项目工程、做题学习与外部指针）。 */
export const MEMORY_KINDS = [
  'feedback',
  'profile',
  'promise',
  'life',
  'decision',
  'convention',
  'pitfall',
  'experience',
  'mistake',
  'weak_concept',
  'template',
  'study_goal',
  'reference',
] as const
/** 记忆结构化子类型标识。 */
export type MemoryKind = typeof MEMORY_KINDS[number]
/** 学习掌握态 / 任务解决态；`reviewing` 表示口头自述已懂待延迟复测，`mastered` 与 `resolved` 退出热上下文与高频预召回。 */
export const MEMORY_MASTERIES = ['active', 'weak', 'reviewing', 'mastered', 'resolved'] as const
/** 记忆掌握或解决状态标识。 */
export type MemoryMastery = typeof MEMORY_MASTERIES[number]
/** CaMeL / multi-CaMeL 主机侧不可伪造的认识论信任等级。 */
export const MEMORY_TRUST_TIERS = ['T0_OWNER', 'T1_CONFIRMED', 'T2_CONSOLIDATED', 'T3_UNTRUSTED'] as const
/** 记忆认识论信任等级标识。 */
export type MemoryTrustTier = typeof MEMORY_TRUST_TIERS[number]
/** 纠偏或规则生效的场景条件，防止学习域规则污染编码域。 */
export const MEMORY_CONTEXT_CONDITIONS = ['always', 'coding', 'study'] as const
/** 记忆生效场景条件标识。 */
export type MemoryContextCondition = typeof MEMORY_CONTEXT_CONDITIONS[number]
/** 学习域 FSRS-6 DSR 人类掌握状态（与 AI 侧零衰减知识本体彻底解耦）。 */
export interface MemoryFsrsState {
  readonly difficulty: number
  readonly stabilityDays: number
  readonly lastReviewedAt: string
  readonly nextReviewAt: string
  readonly reps: number
  readonly lapses: number
  readonly verifiedIntervals: number
}
/** ReasoningBank 风格的结构化程序性技能卡（成败蒸馏步骤与避坑提示，绝不含原始工具正文或凭据）。 */
export interface ProceduralSkillSpec {
  /** 技能适用的任务目标简述（有界非空文本）。 */
  readonly goal: string
  /** 可选适用条件或前置语境说明。 */
  readonly applicability?: string
  /** 可复用的确定性操作步骤序列（1–8 步，脱敏无凭据）。 */
  readonly steps: readonly string[]
  /** 可选失败教训与避坑提示列表（最多 6 条）。 */
  readonly pitfallCues?: readonly string[]
  /** 蒸馏来源结果形态：常规成功链路或失败后调整恢复链路。 */
  readonly outcome: 'success' | 'failure_recovery'
}
/** 表述、实际观察和角色设定明确区分。 */
export interface MemorySessionSource {
  kind?: 'session'
  sessionId: SessionId
  seqs: readonly number[]
  detail: string
  nature: 'reported' | 'observed' | 'fictional'
}
/** 无会话人类编辑由Host生成操作身份，不能标为实际观察。 */
export interface MemoryOwnerSource { kind: 'owner-ui'; operationId: string; detail: string; nature: 'reported' }
/** 子代理/Agent Teams 经 Host Lead-Gate 签发的一等提案来源（携带跨边界 multi-CaMeL 污点与工具证据）。 */
export interface MemorySubagentProposalSource {
  kind: 'subagent-proposal'
  rootSessionId: SessionId
  subagentSessionId: SessionId
  proposalId: string
  baseCommitSeq: number
  detail: string
  nature: 'reported' | 'observed'
  evidenceRefs?: readonly string[]
  taintedByExternal?: boolean
}
/** 旧会话来源、人类管理来源与子代理提案来源分别保存。 */
export type MemorySource = MemorySessionSource | MemoryOwnerSource | MemorySubagentProposalSource
/** 事实可见范围；WorkspaceId 来自官方成员关系。 */
export type MemoryScope = { kind: 'global' } | { kind: 'workspace'; workspaceId: WorkspaceId } | { kind: 'session'; sessionId: SessionId }
/** 会话级临时记忆滤镜模式：全量懂我、仅限当前项目、或无痕不注入。 */
export type SessionMemoryLens = 'full' | 'workspace' | 'incognito'
/** 当前根会话的纯内存临时记忆策略（不落盘、会话关闭自动清空）。 */
export interface SessionMemoryPolicy {
  readonly lens: SessionMemoryLens
  readonly mutedIds: readonly MemoryId[]
}
/** 当前操作的真实会话/工作区；模型不得提供这两项身份。 */
export interface MemoryView {
  sessionId: SessionId
  workspaceId?: WorkspaceId
  /** 可选会话级临时记忆滤镜（仅作用于 AI 召回与提示词投影，默认 `'full'`）。 */
  readonly lens?: SessionMemoryLens | undefined
  /** 可选当前会话临时忽略的记忆条目 ID 集合（仅本次会话生效，不删除持久真源）。 */
  readonly mutedIds?: ReadonlySet<MemoryId> | undefined
}
/** Hindsight 第四层认识论网络：0-LLM 贝叶斯演化信念状态（带置信度、正反证据与适用条件）。 */
export interface MemoryBeliefState {
  /** 经 Beta-Binomial 平滑计算的后验置信度（严格界定在 `[0.05, 0.99]`）。 */
  readonly confidence: number
  /** 已核实的支持证据累计权重（非负有限数）。 */
  readonly supportingEvidence: number
  /** 已观测的反驳/纠偏/回归反例累计权重（非负有限数）。 */
  readonly refutingEvidence: number
  /** 遇到反例条件分裂后细化的适用边界列表（最多 6 条，每条 `<= 120` 字节）。 */
  readonly conditions?: readonly string[]
  /** 最近一次信念更新的 ISO UTC 时间戳。 */
  readonly updatedAt?: string
}

/** 直接写入或谨慎草稿的候选；历史来源与活跃派生依赖分开。 */
export interface MemoryProposal {
  category: MemoryCategory
  text: string
  source: MemorySource
  replaces?: MemoryId
  derivedFrom?: readonly MemoryId[]
  merge?: readonly MemoryId[]
  scope?: MemoryScope
  expiresAt?: string
  /** 可选业务域（daily / project / study）；缺省由规则或后台模型自动推断。 */
  domain?: MemoryDomain
  /** 可选结构化子类型（如 feedback / decision / convention / pitfall / mistake / template）。 */
  kind?: MemoryKind
  /** 可选主题或学科/模块标签（如 高数、动态规划、认证模块）。 */
  topic?: string
  /** 可选掌握态/解决态（mastered / resolved 退出热召回与核心记忆）。 */
  mastery?: MemoryMastery
  /** 可选检索关键词/别名标签（最多 16 项）。 */
  tags?: readonly string[]
  /** 可选项目路径 glob 关联（如 src/api/**，最多 16 项）。 */
  globs?: readonly string[]
  /** 可选与该记忆强绑定的工作区相对文件路径列表（最多 16 项，用于代码活性漂移检测）。 */
  readonly anchoredPaths?: readonly string[]
  /** 可选外部资料/知识图谱/文件指针（reference 范式）。 */
  artifactRef?: string
  /** 可选多维切面标签（消灭单亲文件夹归类割裂，如 `['feedback', 'study/算法与数据结构', 'project/pitfall']`）。 */
  facets?: readonly string[]
  /** 可选场景生效条件（如仅学习或仅编码场景生效）。 */
  contextCondition?: MemoryContextCondition
  /** 可选 CaMeL 主机侧不可伪造信任分级。 */
  trustTier?: MemoryTrustTier
  /** 可选确定性冲突槽位键（如 `project:pkg-manager` / `project:dev-port`）。 */
  slotKey?: string
  /** 可选可迁移性标注（`portable` 通用技能 vs `workspace_bound` 仓内绑定）。 */
  transferability?: 'portable' | 'workspace_bound'
  /** 可选独立多行明文卡片相对路径指针（复杂项目/错题正文外置）。 */
  bodyRef?: string
  /** 可选独立明文卡片 SHA-256 校验值。 */
  bodySha256?: string
  /** 可选学习域 FSRS-6 DSR 人类掌握状态。 */
  fsrs?: MemoryFsrsState
  /** 可选 ReasoningBank 程序性技能结构化步骤与避坑卡（steps <= 8，pitfallCues <= 6）。 */
  proceduralSkill?: ProceduralSkillSpec
  /** 可选 Hindsight 风格 0-LLM 演化信念置信度与反例条件状态。 */
  beliefState?: MemoryBeliefState
  /** 可选 A-MEM / EverMemOS 自然涌现主题场景（MemScenes）标签。 */
  scene?: string
  /** 可选现实事件开始时间（ISO UTC，双时态事件轴起点）。 */
  occurredFrom?: string
  /** 可选现实事件结束时间（ISO UTC，双时态事件轴终点）。 */
  occurredTo?: string
  /** 可选生命周期层级（短期工作池 vs 长期资产）。 */
  tier?: MemoryTier
  /** 可选可复用资产分类（偏好/红线/步骤/身份/临时）。 */
  reusableKind?: MemoryReusableKind
  /** 可选跨轮次复用命中次数。 */
  reuseCount?: number
  /** 可选多因子价值评分（0–100）。 */
  valueScore?: number
  /** 可选情景巩固或短期晋升保留的原记忆 ID 溯源列表。 */
  sourceIds?: readonly MemoryId[]
  /** 可选真歧义冲突组标识。 */
  conflictGroupId?: string
  /** 可选显式演化意图：`change` 为状态变迁，`correct` 为纠错失效。 */
  evolutionIntent?: 'change' | 'correct'
}
/** 尚未批准的候选项。 */
export interface MemoryDraft extends MemoryProposal {
  id: MemoryId
  createdAt: string
  /** 可选草稿分流原因（含并发冲突、子代理提案、闭包审批与睡眠期抗腐化整理等）。 */
  draftReason?: 'sensitive' | 'conflict' | 'scope-upgrade' | 'unverified-paraphrase' | 'cautious' | 'concurrent-conflict' | 'subagent-proposal' | 'oscillation-frozen' | 'tool-derived' | 'dream-hygiene'
  /** 可选审批影响闭包哈希（防 Approval Laundering）。 */
  effectClosureHash?: string
  /** 并发冲突或子代理矛盾时的并列对比条目身份。 */
  conflictPeerIds?: readonly MemoryId[]
}
/** 失效状态保留，防止旧条目复活。 */
export interface MemoryRecord extends MemoryDraft {
  scope: MemoryScope
  lastUsedAt: string
  useCount: number
  historyFrom?: readonly MemoryId[]
  factId: MemoryId
  status: 'active' | 'superseded' | 'deleted' | 'invalidated' | 'expired' | 'needs_reverify' | 'stale_suspect'
  approvedBy: string
  supersededBy?: MemoryId
  invalidatedBy?: MemoryId
  /** 单调递增全局提交序列号（支持 `max(serialNo)` 确定性新鲜度与锁内 OCC/CAS）。 */
  serialNo?: number
  /** 双时态有效开始时间（ISO UTC）。 */
  validFrom?: string
  /** 双时态有效截止时间（被取代或失效时闭环填充）。 */
  validTo?: string
  /** 产生本记录版本的不可变事务身份（支持版本级因果闭包回滚）。 */
  txId?: string
  /** 系统认知被新事实取代或撤销时间（ISO UTC，双时态事务轴终点）。 */
  supersededAt?: string
}
/** 同次事实提交的演化审计；before 用于新建更正链，不原地复活旧行。 */
export interface MemoryEvolution {
  id: string
  at: string
  kind: 'replace' | 'merge' | 'expire' | 'undo'
  oldIds: MemoryId[]
  newIds: MemoryId[]
  summary: string
  before: MemoryRecord[]
  guards: MemoryRecord[]
  undoOf?: string
}
/** 一次写入的真实结果；草稿或重复不会伪装成新增事实。 */
export interface MemoryWriteResult { state: 'active' | 'draft'; record?: MemoryRecord; draft?: MemoryDraft; duplicate?: boolean }
/** 聊天芯片或会话入口一键撤回单次记忆写入的结果。 */
export interface MemoryRevertResult {
  /** 命中未撤销演化时通过 undo 恢复旧值，纯新增记忆则执行局部软删。 */
  readonly kind: 'undo' | 'forget'
  /** 演化撤销后恢复的可见记录副本；纯新增软删时为空数组。 */
  readonly restored: MemoryRecord[]
  /** 本次被作废或软删的目标记录身份列表。 */
  readonly affectedIds: MemoryId[]
}
/** 一个用户回答可处理一批；没有选中的项继续留在草稿。 */
export interface MemoryDecision {
  approve: readonly MemoryId[]
  reject: readonly MemoryId[]
}
/** Host 持有的内容快照；对象身份在本实例内登记。 */
export interface MemoryReview {
  id: string
  drafts: readonly MemoryDraft[]
}
/** 本地批准审计，不代表内容已经被外部事实核验。 */
export interface ApprovalRecord extends MemoryDecision {
  id: string
  at: string
  drafts: readonly MemoryDraft[]
}
/** 调用方准备的短事件，不是整段会话或长期库自动注入。 */
export interface RecentNoteInput {
  text: string
  source: MemorySessionSource
  sharing: 'session' | 'shared'
  workspaceId?: string
  memoryIds?: readonly MemoryId[]
}
/** 可有界保留的事件及压缩来源记录。 */
export interface RecentNote extends RecentNoteInput {
  id: string
  at: string
  shadowedSeqs: readonly number[]
}
/** 只写能力；不包含检索、草稿、人设或全平面读取。 */
export interface RecentWriter {
  append(note: RecentNoteInput, signal?: AbortSignal): Promise<RecentNote>
}
/** 支持的记忆检索向量模式。 */
export const MEMORY_EMBEDDING_MODES = ['lexical', 'local', 'bailian', 'remote'] as const
/** 记忆检索向量模式标识。 */
export type MemoryEmbeddingMode = typeof MEMORY_EMBEDDING_MODES[number]
/** 阿里云百炼官方 Embeddings 支持的地域。 */
export const MEMORY_BAILIAN_REGIONS = ['beijing', 'singapore'] as const
/** 阿里云百炼官方 Embeddings 地域标识。 */
export type MemoryBailianRegion = typeof MEMORY_BAILIAN_REGIONS[number]
/** 阿里云百炼官方 Embeddings 支持的模型标识。 */
export const MEMORY_BAILIAN_MODELS = ['text-embedding-v4', 'qwen3.7-text-embedding'] as const
/** 阿里云百炼官方 Embeddings 模型类型。 */
export type MemoryBailianModel = typeof MEMORY_BAILIAN_MODELS[number]

/** 本机环回 OpenAI 兼容嵌入配置（仅限 127.0.0.1 / localhost / [::1]，禁止凭据与重定向）。 */
export interface MemoryLocalEmbeddingSettings {
  /** 本机环回 HTTP(S) 服务地址。 */
  readonly endpoint: string
  /** 本机嵌入模型名称。 */
  readonly model: string
  /** 可选正整数输出向量维度（1–8192）。 */
  readonly dimensions?: number
}

/** 阿里云百炼云端嵌入配置及三域显式外发授权开关。 */
export interface MemoryBailianEmbeddingSettings {
  /** 百炼地域（北京或新加坡）。 */
  readonly region: MemoryBailianRegion
  /** 百炼文本嵌入模型。 */
  readonly model: MemoryBailianModel
  /** 是否允许全局作用域（global）记忆参与百炼云端嵌入。 */
  readonly authorizeGlobal: boolean
  /** 是否允许会话私有作用域（session）记忆参与百炼云端嵌入。 */
  readonly authorizeSession: boolean
  /** 已显式授权参与百炼云端嵌入的已注册工作区 ID 列表。 */
  readonly workspaceIds: readonly string[]
}

/** 通用 OpenAI 兼容远端嵌入配置（支持 SiliconFlow / OpenAI / 智谱 / Jina / 局域网服务等）。 */
export interface MemoryRemoteEmbeddingSettings {
  /** OpenAI 兼容 `/embeddings` 服务基础地址（需合法 HTTP/HTTPS，禁内嵌账号密码）。 */
  readonly endpoint: string
  /** 嵌入模型名称。 */
  readonly model: string
  /** 凭据环境变量名或密钥引用名（如 `SILICONFLOW_API_KEY` / `OPENAI_API_KEY`，可选）。 */
  readonly apiKeyEnv?: string
  /** 可选直接提供的 Bearer API Key（仅运行时内存使用，绝不写入记忆文档）。 */
  readonly apiKey?: string
  /** 可选正整数输出向量维度（1–8192）。 */
  readonly dimensions?: number
  /** 是否允许全局作用域（global）记忆参与该远端嵌入。 */
  readonly authorizeGlobal: boolean
  /** 是否允许会话私有作用域（session）记忆参与该远端嵌入。 */
  readonly authorizeSession: boolean
  /** 已显式授权参与该远端嵌入的工作区 ID 列表。 */
  readonly workspaceIds: readonly string[]
}

/** 模型优先召回策略：默认 Web 开启 `model-first`（有向量用向量，无向量用对话模型建索引+语义精排，离线退回本地 BM25）。 */
export const MEMORY_RECALL_STRATEGIES = ['model-first', 'embedding-only', 'lexical'] as const
/** 记忆模型优先召回策略标识。 */
export type MemoryRecallStrategy = typeof MEMORY_RECALL_STRATEGIES[number]

/** 影子语义索引条目（落盘至 `memory-index.json`，可随时删除由模型/规则重建）。 */
export interface MemoryIndexEntry {
  readonly id: MemoryId
  readonly revisionHash: string
  readonly domain: MemoryDomain
  readonly kind: MemoryKind
  readonly topic?: string
  readonly tags: readonly string[]
  readonly aliases: readonly string[]
  readonly summary?: string
  readonly enrichedBy: 'llm' | 'heuristic'
  readonly updatedAt: string
}

/** 单个本地 Markdown 整理文件摘要（供 `INDEX.md`、UI 文件树与大模型导航检索使用）。 */
export interface MemoryFileSummary {
  readonly path: string
  readonly domain: MemoryDomain
  readonly kind: MemoryKind | 'mastered' | 'archive'
  readonly topic?: string
  readonly count: number
  readonly tags: readonly string[]
  readonly archived: boolean
  readonly updatedAt: string
}

/** 外部编辑器修改卡片正文后扫描得到的差异项。 */
export interface MemoryCardEditDiff {
  readonly id: MemoryId
  readonly cardPath: string
  readonly kind: 'modified' | 'deleted'
  readonly oldText: string
  readonly newText?: string
  readonly blockedReason?: string
}

/** 本地卡片扫描摘要（Markdown 卡片为单向只读导出视图，不反向覆盖数据库）。 */
export interface MemoryCardScanReport {
  readonly scannedFiles: number
  readonly diffs: readonly MemoryCardEditDiff[]
  readonly bulkDeleteTripped: boolean
  readonly deletedRatio: number
  readonly readOnlyExport?: boolean
}

/** 本地 `files/*.md` 双向同步回执。 */
export interface MemoryFileSyncReport {
  readonly scannedFiles: number
  readonly added: number
  readonly updated: number
  readonly removed: number
  readonly skippedSecrets: number
  readonly writtenFiles: number
}

/**
 * 可选的 OpenAI 兼容嵌入检索配置；未配置 baseUrl 与 model 时保持零外部请求词法检索。
 */
export interface MemoryEmbeddingConfig {
  /**
   * OpenAI 兼容 embeddings HTTP(S) 服务地址；未配置时不发起外部请求。
   */
  baseUrl?: string
  /**
   * 嵌入模型标识；与地址及维度共同组成派生索引指纹。
   */
  model?: string
  /**
   * 可选 Bearer 认证密钥；不复用聊天模型凭据，也不会写入持久记忆文件。
   */
  apiKey?: string
  /**
   * 可选正整数输出向量维度（1–8192）；指定时随请求发送并核验返回维度。
   */
  dimensions?: number
}

/** 完整 context 的条数/字节上限与可选混合检索配置。 */
export interface MemoryLimits {
  /** 单次近期记忆完整上下文投影允许保留的最大条目数（1–8，只允许下调产品硬顶）。 */
  maxRecentItems?: number
  /** 单次近期记忆完整上下文投影允许占用的最大 UTF-8 字节数（64–4096，含包装与元数据）。 */
  maxRecentBytes?: number
  /** 可选的语义嵌入混合检索配置；缺省或请求失败时透明回退为纯本地词法检索。 */
  embedding?: MemoryEmbeddingConfig
}

/** 模型检索结果及实际检索模式，透明区分纯词法命中、部分向量覆盖 RRF 混合命中与全量 RRF 混合命中。 */
export interface MemoryRecallOutcome {
  /**
   * 本次召回实际采用的检索模式：词法回退为 keyword，部分向量覆盖 RRF 融合为 hybrid-partial，全量向量与词法 RRF 融合为 hybrid。
   */
  mode: 'keyword' | 'hybrid-partial' | 'hybrid'
  /**
   * 当降级为 keyword 时的静态原因分类；不含正文或上游错误详情。
   */
  reason?: string
  /**
   * 已更新使用统计并按最终排名返回的当前有效记忆副本。
   */
  records: MemoryRecord[]
  /**
   * 当前可见候选中已有同版本有效向量的条目数。
   */
  embedded: number
  /**
   * 当前可见候选中尚未建立同版本向量的条目数。
   */
  missing: number
  /**
   * 当前可见候选是否已全部具备有效向量。
   */
  complete: boolean
}

/** 只读审计投影；已撤销状态从完整审计计算，不写入持久记录。 */
export interface MemoryEvolutionView extends MemoryEvolution {
  undone: boolean
  undoBlocked?: boolean
  /** 本次演化新生成的可见记录副本（与 `newIds` 对齐）。 */
  after?: MemoryRecord[]
}
/** 用户界面的有界只读页；模型检索不使用此接口。 */
export interface MemoryOverview {
  /** 本机记忆文件实际存放目录的绝对路径（只读展示给用户核对备份位置）。 */
  storageDir?: string
  recallMode?: 'keyword' | 'hybrid-configured'
  /** 当前实时生效的记忆检索向量模式。 */
  embeddingMode?: MemoryEmbeddingMode
  /** 当 `embeddingMode === 'bailian'` 时，是否已开启至少一个有效云端作用域授权。 */
  bailianAuthorized?: boolean
  /** 当 `embeddingMode === 'remote'` 时，是否已开启至少一个有效远端作用域授权。 */
  remoteAuthorized?: boolean
  /** 当前模型优先召回策略。 */
  recallStrategy?: MemoryRecallStrategy
  preferences?: MemoryPreference[]
  pending: MemoryDraft[]
  approved: MemoryRecord[]
  pendingTotal: number
  approvedTotal: number
  historyTotal: number
  evolutionTotal: number
  pendingPage: number
  approvedPage: number
  historyPage: number
  evolutionPage: number
  pendingPages: number
  approvedPages: number
  historyPages: number
  evolutionPages: number
  history: MemoryRecord[]
  evolutions: MemoryEvolutionView[]
  recent: RecentNote[]
  cautious: boolean
  /** A-MEM / EverMemOS 自然涌现主题场景摘要。 */
  emergentScenes?: readonly MemorySceneSummary[]
  /** 因果信念波纹引擎识别出的近期取代下游告警。 */
  rippleAlerts?: readonly CausalRippleAlert[]
  /** 最近一次预召回元认知门控状态快照（供 UI 与审计透视）。 */
  epistemicStatus?: 'GROUNDED_HIGH' | 'CONFLICTING_EVIDENCE' | 'FORGOTTEN_TOMBSTONE' | 'LOW_EVIDENCE_ABSTAIN'
}

/** 只读账本完整性报告；issues 为空才视为通过，损坏文件也以报告返回。 */
export interface MemoryLedgerReport {
  /** 是否未发现完整性问题；读取或解析失败时为 false。 */
  ok: boolean
  /** 成功读取到的记录数；读取失败时为 0。 */
  records: number
  /** 成功读取到的草稿数；读取失败时为 0。 */
  drafts: number
  /** 成功读取到的演化数；读取失败时为 0。 */
  evolutions: number
  /** 可读问题列表；为空表示通过。 */
  issues: string[]
}

/** 人类管理列表过滤，不改变模型范围。 */
export type MemoryOwnerFilter = 'all' | MemoryScope['kind']
/** 全库现状搜索；来源筛选与global/workspace/session使用范围分别处理。 */
export interface MemoryOwnerQuery {
  text: string
  source: 'all' | 'conversation' | 'manual'
  /** 事实归属过滤；缺省等价于 all。 */
  category?: MemoryCategory | 'all'
  /** 三域业务过滤（daily / project / study）；缺省等价于 all。 */
  domain?: MemoryDomain | 'all'
  /** 掌握/解决状态过滤；缺省等价于 all。 */
  mastery?: MemoryMastery | 'all'
  /** 按整理文件相对路径前缀过滤（如 `study/高数/` 或 `daily/feedback.md`）。 */
  filePath?: string
  /** 历史页状态过滤；只作用于 history，不影响现役列表。 */
  historyStatus?: MemoryRecord['status'] | 'all'
  /** 按自然涌现主题场景 id 或展示名称过滤。 */
  scene?: string
  /** 按生命周期层级过滤（short_term / long_term）。 */
  tier?: MemoryTier | 'all'
}
/** 原件pinned/importance字段的独立元数据；不复制事实正文或改变其范围。 */
export interface MemoryPreference { factId: MemoryId; pinned: boolean; importance: number; updatedAt: string }
/** 人类明确更新的排序字段，不能设置事实身份或时间。 */
export interface MemoryPreferenceUpdate { pinned?: boolean; importance?: number }
/** UI只提供意图，不可声明来源或确认权限。 */
export type MemoryOwnerCommand =
  | { kind: 'remember'; category: MemoryCategory; text: string; scope?: MemoryScope; expiresAt?: string }
  | { kind: 'correct'; id: MemoryId; text: string; expiresAt?: string }
  | { kind: 'changeScope'; id: MemoryId; scope: MemoryScope }
  | { kind: 'forget'; ids: MemoryId[] }
  | { kind: 'review'; approveIds: MemoryId[]; rejectIds: MemoryId[] }
  | { kind: 'undo'; id: string }
  | { kind: 'cautious'; enabled: boolean }
/** Host一次性预览；提交仅使用id，客户端不能替换快照。 */
export interface MemoryOwnerPlan {
  id: string
  requiresConfirmation: boolean
  summary: string
  before: MemoryRecord[]
  after: MemoryProposal[]
  command: MemoryOwnerCommand
}
/** 锁内提交的实际结果，各动作只返回对应字段。 */
export interface MemoryOwnerResult {
  write?: MemoryWriteResult
  forgotten?: MemoryId[]
  decision?: MemoryDecision
  restored?: MemoryRecord[]
  enabled?: boolean
}

/** 海马体 0-Token 环形线索缓冲的情境分类。 */
export type MemoryCueKind = 'preference' | 'experience' | 'affect' | 'blocker' | 'promise'

/** 存于 cues.json 的单条未调用模型原始线索摘录。 */
export interface MemoryCue {
  readonly id: string
  readonly sessionId: SessionId
  readonly seq: number
  readonly snippet: string
  readonly kind: MemoryCueKind
  readonly salience: number
  readonly at: string
  readonly consolidated: boolean
}

/** 触发三合一海马体记忆巩固的入口类型。 */
export type MemoryConsolidateTrigger = 'manual' | 'compaction' | 'dream'

/** 顶栏生命状态胶囊读取的未巩固线索计数与提示状态。 */
export interface MemoryCueStatus {
  count: number
  shouldPrompt: boolean
  lastDreamDay?: string
}

/** 记忆健康度综合评级（抗腐化诊断）。 */
export type MemoryHealthGrade = 'healthy' | 'attention' | 'rot_risk'

/** 第三层结构化主题目录中的单桶汇总（供 `<memory_index>`、工具浏览与健康面板共用）。 */
export interface MemoryTopicBucketSummary {
  /** 归类桶标识（例如 `project/auth`、`study/微积分`、`daily/profile`）。 */
  readonly bucket: string
  /** 所属业务域。 */
  readonly domain: MemoryDomain
  /** 该桶当前活跃记录总数。 */
  readonly count: number
  /** 已在 `<core_memory>` 中展开的记录数。 */
  readonly coreCount: number
  /** 简短代表性关键词提示（无敏感正文泄露）。 */
  readonly hint: string
}

/** 重复或高度相似的活跃记忆聚类。 */
export interface MemoryDuplicateCluster {
  /** 稳定聚类键。 */
  readonly key: string
  /** 建议保留的规范主条目 ID（置顶、高信任与较新记录优先）。 */
  readonly canonicalId: MemoryId
  /** 聚类内全部参与记录 ID（包含 `canonicalId`）。 */
  readonly memberIds: readonly MemoryId[]
  /** 聚类内各条目的简短预览（用于人工审阅对比）。 */
  readonly previews: readonly { readonly id: MemoryId; readonly text: string }[]
  /** 聚类最高词面相似度（0–1）。 */
  readonly similarity: number
  /** 判定依据（`exact` 字面等价 / `slot` 同槽冗余 / `near-duplicate` 高相似重合）。 */
  readonly reason: 'exact' | 'slot' | 'near-duplicate'
  /** 建议合并后的安全非编造草稿预览正文。 */
  readonly suggestedMergedText: string
}

/** 存在潜在语义冲突或同槽对立的活跃记忆对。 */
export interface MemoryContradictionPair {
  /** 稳定冲突对标识。 */
  readonly key: string
  /** 较旧条目 ID。 */
  readonly olderId: MemoryId
  /** 较新条目 ID。 */
  readonly newerId: MemoryId
  /** 较旧条目短摘。 */
  readonly olderText: string
  /** 较新条目短摘。 */
  readonly newerText: string
  /** 冲突判定原因（`slot-conflict` 同槽不同值 / `polarity-conflict` 同主题正反极性冲突）。 */
  readonly reason: 'slot-conflict' | 'polarity-conflict'
  /** 冲突关联槽位或主题提示。 */
  readonly signal: string
}

/** 等待人类复核或处理的 `stale_suspect` / `needs_reverify` 异常状态条目。 */
export interface MemoryAttentionItem {
  readonly id: MemoryId
  readonly status: 'stale_suspect' | 'needs_reverify'
  readonly text: string
  readonly domain: MemoryDomain
  readonly createdAt: string
}

/** 长期零命中或艾宾浩斯保持率衰减严重的抗腐化候选项（仅只读建议，绝不自动删除）。 */
export interface MemoryRotCandidate {
  readonly id: MemoryId
  readonly text: string
  readonly domain: MemoryDomain
  readonly scopeKind: MemoryScope['kind']
  /** 当前艾宾浩斯保持率（0–1）。 */
  readonly retention: number
  /** 距最近一次使用或创建的天数。 */
  readonly idleDays: number
  readonly useCount: number
  readonly reason: 'low-retention' | 'stale-session'
}

/** 多次被纠正或拒绝的低可靠性程序性经验/习惯项（只读提示，绝不静默删除）。 */
export interface MemoryFlakyProcedureItem {
  readonly id: MemoryId
  readonly text: string
  readonly domain: MemoryDomain
  readonly utilityScore: number
}

/** 锚定工作区文件均已从磁盘缺失或越界的代码漂移记忆项（仅只读标注与告警，绝不静默删除）。 */
export interface MemoryCodeDriftedItem {
  /** 发生代码漂移的记忆条目唯一身份。 */
  readonly id: MemoryId
  /** 记忆正文短摘。 */
  readonly text: string
  /** 记忆所属业务域。 */
  readonly domain: MemoryDomain
  /** 记忆所属可见范围类型。 */
  readonly scopeKind: MemoryScope['kind']
  /** 校验时已缺失或越界的工作区相对路径列表。 */
  readonly missingPaths: readonly string[]
}

/** 0-Token 确定性记忆健康与抗腐化审计报告。 */
export interface MemoryHealthReport {
  /** 报告生成时间（ISO UTC）。 */
  readonly generatedAt: string
  /** 综合健康分（0–100）。 */
  readonly score: number
  /** 综合评级。 */
  readonly grade: MemoryHealthGrade
  /** 关键数量汇总。 */
  readonly summary: {
    readonly activeCount: number
    readonly coreCoveredCount: number
    readonly indexedOverflowCount: number
    readonly topicBucketCount: number
    readonly duplicateClusterCount: number
    readonly contradictionCount: number
    readonly attentionCount: number
    readonly rotCandidateCount: number
    /** 可选：检出的低可靠性程序性经验/习惯数量（仅 > 0 时透出）。 */
    readonly flakyProceduralCount?: number
    /** 可选：检出的代码漂移记忆数量（仅 > 0 时透出）。 */
    readonly codeDriftedCount?: number
  }
  /** 检测到的重复或近似重复活跃聚类（有界截断）。 */
  readonly duplicates: readonly MemoryDuplicateCluster[]
  /** 检测到的潜在冲突记忆对（有界截断）。 */
  readonly contradictions: readonly MemoryContradictionPair[]
  /** 等待复核的 `stale_suspect` 与 `needs_reverify` 条目。 */
  readonly needsAttention: readonly MemoryAttentionItem[]
  /** 衰减或闲置严重的只读建议候选项。 */
  readonly rotCandidates: readonly MemoryRotCandidate[]
  /** 可选：多次被纠正或忽略的低可靠性程序性经验/习惯（只读提示，仅 > 0 时透出）。 */
  readonly flakyProcedures?: readonly MemoryFlakyProcedureItem[]
  /** 可选：全部具体锚定文件均已失效的代码漂移记忆项（只读提示，仅 > 0 时透出）。 */
  readonly codeDrifted?: readonly MemoryCodeDriftedItem[]
  /** 第三层结构化主题目录汇总。 */
  readonly topicBuckets: readonly MemoryTopicBucketSummary[]
  /** 可选：因果信念波纹引擎识别出的下游矛盾/待复核摘要。 */
  readonly rippleAlerts?: readonly CausalRippleAlert[]
}

/** Auto-Dream 2.0 睡眠期或手动安全维护执行结果（仅暂存可审阅草稿，绝不静默删除或覆写记忆）。 */
export interface MemoryDreamHygieneResult {
  /** 本次维护基于的实时健康审计报告。 */
  readonly report: MemoryHealthReport
  /** 本次新暂存进入人工审批队列的安全合并草稿。 */
  readonly stagedDrafts: readonly { readonly id: MemoryId; readonly text: string; readonly mergeIds: readonly MemoryId[] }[]
  /** 因已有等价待审草稿而幂等跳过的重复聚类数。 */
  readonly skippedExisting: number
  /** 可选：睡眠期巡检发现的低可靠性程序性经验/习惯 ID（多次被纠正或拒绝，仅只读提示，不静默删除）。 */
  readonly flakyProceduralIds?: readonly MemoryId[]
  /** 可选：纳入 Auto-Dream 清理队列并标为待复核的非置顶非 `T0_OWNER` 零命中过期短期记忆 ID。 */
  readonly expiredShortTermIds?: readonly MemoryId[]
}

/** 单次记忆巩固提交与转草稿的回执结果。 */
export interface MemoryConsolidateResult {
  committed: { id: string; text: string; sourceRefs: string[] }[]
  drafts: { id: string; text: string; reason: string }[]
  skippedReason?: string
  hygieneSummary?: {
    readonly score: number
    readonly stagedMergeDrafts: number
    readonly duplicateClusters: number
    readonly contradictions: number
    readonly attentionItems: number
    readonly flakyProceduralCount?: number
    readonly flakyProceduralIds?: readonly MemoryId[]
  }
}

/** 供桌宠主动引擎消费的近 7 日全局脱敏非敏感摘要项。 */
export interface MemoryPetDigestItem {
  readonly id: string
  readonly kind: 'habit' | 'topic' | 'promise'
  readonly category: MemoryCategory | 'cue'
  readonly text: string
  readonly summary: string
  readonly updatedAt: string
}

/** 桌宠记忆摘要的实时查询窗与条数配置。 */
export interface MemoryPetDigestOptions {
  /** 最多返回的摘要条目数（安全钳制为 1–12，默认 3）。 */
  readonly maxItems?: number
  /** 向前回溯的时间窗口天数（安全钳制为 1–30，默认 7）。 */
  readonly windowDays?: number
}

/** 面向桌宠暴露的只读脱敏记忆摘要服务。 */
export interface MemoryDigestService {
  /**
   * 读取近 7 日全局非敏感习惯、待续探索主题与约定（最多 3 条）；传入 `options` 时按实时参数过滤并切片。
   * @param now - 可选计算时刻（Unix 毫秒），用于判定滑窗与过期边界；默认当前系统时间。
   * @param options - 可选条数（1–12）与窗口天数（1–30）覆盖配置。
   * @returns 脱敏短摘列表。
   */
  getPetDigest(now?: number, options?: MemoryPetDigestOptions): readonly MemoryPetDigestItem[]
  /**
   * 订阅记忆变更或失效后的实时摘要刷新。
   * @param listener - 摘要变化回调。
   * @returns 幂等退订函数。
   */
  subscribe(listener: (items: readonly MemoryPetDigestItem[]) => void): () => void
  /** 按真实 BM25+PPR+优先级召回全局非虚构主人记忆（先同步只读磁盘水位线，严格排除工作区/会话与 `ai_background`）。 */
  recallOwnerGlobal?(
    query: string, limit?: number,
    options?: { readonly excludeIds?: readonly string[]; readonly excludeQqBridged?: boolean },
  ): readonly { readonly id: string; readonly category: string; readonly text: string }[]
}

/** 面向搭子生活调度器暴露的睡前做梦记忆巩固服务。 */
export interface MemoryConsolidateService {
  /**
   * 检查当前是否存在未巩固线索。
   * @param sessionId - 可选目标会话标识。
   * @returns 存在未巩固线索时返回 true。
   */
  hasUnconsolidatedCues(sessionId?: string): boolean
  /**
   * 零模型调用检查当前记忆库是否存在可由 Auto-Dream 自动暂存合并草稿的重复聚类。
   * 即使对话期间未产生被动线索（例如全部通过工具显式保存），仍可按需触发睡前整理。
   * @param sessionId - 可选目标会话标识。
   * @returns 存在待整理重复聚类且尚未积满 `dream-hygiene` 草稿时返回 true。
   */
  needsHygieneConsolidation?(sessionId?: string): boolean
  /**
   * 在睡前日记完成后按每日最多一次的门控顺带巩固记忆线索。
   * @param sessionId - 绑定的存活根会话标识。
   * @param dayOrSignal - 可选本地日历日 YYYY-MM-DD 或取消信号。
   * @param signal - 可选取消信号。
   * @returns 巩固结果或静默跳过原因。
   */
  consolidateDream(
    sessionId: string,
    dayOrSignal?: string | AbortSignal,
    signal?: AbortSignal,
  ): Promise<MemoryConsolidateResult>
  /**
   * 0-Token 记录桌宠自由聊等轻量交互中的用户情境线索，并同步刷新桌宠摘要。
   * @param payload - 桌宠身份、用户输入与可选会话上下文。
   * @returns 新增的线索副本；被安全规则拦截、去重或未命中分类时返回 undefined。
   */
  recordEphemeralCue?(payload: {
    readonly petId: string
    readonly userText: string
    readonly replyText?: string
    readonly sessionId?: string
    readonly at?: number
  }): Promise<MemoryCue | undefined>
  /**
   * 列出当前存在未巩固线索的桌宠虚拟会话标识（`avenlo-pet:<petId>`）。
   * @returns 待巩固桌宠虚拟会话标识列表。
   */
  listPendingPetSessionIds?(): string[]
}

export { defaultScopeKind, isExplicitPromiseText, isTemporaryMemory, needsSensitiveConfirmation } from './confirmation-policy.ts'
export type { CreateProspectiveTriggerInput, ProspectiveCadence, ProspectiveMatchContext, ProspectiveStatus, ProspectiveTrigger, ProspectiveTriggerType } from './prospective-memory.ts'
