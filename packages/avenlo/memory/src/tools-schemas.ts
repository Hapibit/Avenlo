/**
 * 长期记忆模型工具的静态参数 schema、输出 schema 与工具说明定义。
 * 输出文本渲染保持稳定（改编自 Mneme 工具输出结构）。
 *
 * @module @deepseek-ai/dsh-avenlo-memory/tools-schemas
 */
import type { ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import { pickDefined } from './internal-helpers.ts'
import { MEMORY_DOMAINS, MEMORY_KINDS, MEMORY_MASTERIES, type MemoryWriteResult } from './types.ts'

function paramSchema<const S extends ParameterSchemaSpec>(spec: S): S {
  return spec
}

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    /** Internal voice delegation handoff issued by `avenlo-voice`. */
    'avenlo-voice': { kind: 'avenlo-voice'; skydive?: true }
    /** Read-only voice handoff marker for historical `dsh-livevoice` session logs. */
    'dsh-livevoice': { kind: 'dsh-livevoice' }
    /** Final ASR text issued by the live voice owner; internal handoffs use `avenlo-voice`. */
    'user-voice': { kind: 'user'; form: 'voice-final'; skydive?: true; callToken: string; transcriptId: string }
  }
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Host 侧只读实时语音通话存在状态与本轮真 ASR 定稿核验服务。 */
    avenloVoicePresence: {
      /**
       * 查询当前是否存在活跃实时通话。
       * @param sessionId - 可选根会话标识；省略时检查任意会话。
       * @returns 存在匹配活跃通话时返回 `true`。
       */
      hasActiveCall(sessionId?: string): boolean
      /**
       * 查询当前活跃实时通话数量。
       * @returns 活跃通话总数。
       */
      activeCallCount(): number
      /**
       * 核验指定会话与委托消息 ID 是否绑定了同轮真实未改写的阿里云 ASR `final` 定稿原文。
       * @param sessionId - 根会话标识。
       * @param messageId - 待核验的委托消息标识。
       * @returns 核实通过时返回非空真 ASR 原文；未核实或通话已关闭时返回 `undefined`。
       */
      verifiedAsrTextForMessage?(sessionId: string, messageId: string): string | undefined
      currentSkydiveInstruction?(sessionId: string, messageId: string): string | undefined
    }
    /** Host 侧只读已核验桌宠输入来源服务（绑定 sessionId + messageId + requestId，纯内存零落盘）。 */
    avenloPetPresence: {
      /**
       * 核验指定会话与桌宠消息 ID 是否绑定了同会话真实未改写的桌宠输入原文。
       * @param sessionId - 根会话标识。
       * @param messageId - 待核验的桌宠消息标识。
       * @returns 核实通过时返回非空真输入原文；未核实或已失效时返回 `undefined`。
       */
      verifiedPetTextForMessage?(sessionId: string, messageId: string): string | undefined
      /**
       * 核验指定会话与消息 ID（及可选请求 ID）是否对应 Host 入队的真实桌宠消息。
       * @param sessionId - 根会话标识。
       * @param messageId - 待核验的桌宠消息标识。
       * @param requestId - 可选的桌宠请求标识。
       * @returns 核实通过时返回 `true`。
       */
      isVerifiedPetMessage?(sessionId: string, messageId: string, requestId?: string): boolean
    }
  }
}

const STR = { type: 'string' } as const
const REQ_STR = { type: 'string', required: true } as const
const STR_ARR = { type: 'array', items: STR } as const
const CAT_OUT = { type: 'string', required: true, enum: ['user_fact', 'ai_background', 'shared_experience'] } as const
const CAT_PARAM = {
  type: 'string',
  required: true,
  enum: ['user_fact', 'ai_background', 'shared_experience'],
  description: '分类：user_fact（用户事实，禁配 nature=fictional）/ ai_background / shared_experience。',
} as const
const NATURE_PARAM = {
  type: 'string',
  required: true,
  enum: ['reported', 'observed', 'fictional'],
  description: '性质：reported（口述）/ observed（事件观察）/ fictional（角色设定，禁配 user_fact）。',
} as const
const SEQ_PARAM = {
  type: 'integer',
  description: '通常省略，默认自动绑定本轮最新用户输入；仅在明确回指历史消息时填写对应用户消息 seq。',
} as const

/** 通用单文本结果输出 schema。 */
export const MEMORY_TOOL_OUTPUT = {
  schema: { type: 'object', additionalProperties: false, properties: { result: REQ_STR } },
  render: (_args: object, value: { result: string }) => [{ type: 'text' as const, text: value.result }],
} as const

/** 记忆写入类工具输出 schema（`remember` / `correct` / `draft`）。 */
export const MEMORY_WRITE_OUTPUT = {
  ...MEMORY_TOOL_OUTPUT,
  schema: {
    ...MEMORY_TOOL_OUTPUT.schema,
    properties: {
      ...MEMORY_TOOL_OUTPUT.schema.properties,
      state: { type: 'string', enum: ['active', 'draft', 'cancelled'], required: true },
      id: STR,
      duplicate: { type: 'boolean' },
    },
  },
} as const

/** `avenlo_memory_search` 输出 schema。 */
export const MEMORY_SEARCH_OUTPUT = {
  ...MEMORY_TOOL_OUTPUT,
  schema: {
    ...MEMORY_TOOL_OUTPUT.schema,
    properties: {
      ...MEMORY_TOOL_OUTPUT.schema.properties,
      mode: { type: 'string', enum: ['hybrid', 'hybrid-partial', 'keyword'], required: true },
      reason: STR,
      records: {
        type: 'array',
        required: true,
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            id: REQ_STR,
            category: CAT_OUT,
            text: REQ_STR,
            useCount: { type: 'integer', required: true },
            lastUsedAt: REQ_STR,
            rev: STR,
            retrievability: { type: 'number' },
            urgency: { type: 'number' },
            nextReviewAt: STR,
            errorTag: STR,
            sourceRef: {
              type: 'object',
              additionalProperties: false,
              properties: {
                libraryId: STR,
                path: STR,
                title: STR,
                page: { type: 'integer' },
                startLine: { type: 'integer' },
                expectedSha256: STR,
                graphFilePath: STR,
                nodeId: STR,
              },
            },
          },
        },
      },
    },
  },
} as const

/** `avenlo_memory_index` 输出 schema。 */
export const MEMORY_INDEX_OUTPUT = {
  ...MEMORY_TOOL_OUTPUT,
  schema: {
    ...MEMORY_TOOL_OUTPUT.schema,
    properties: {
      ...MEMORY_TOOL_OUTPUT.schema.properties,
      activeCount: { type: 'integer', required: true },
      bucketCount: { type: 'integer', required: true },
      buckets: {
        type: 'array',
        required: true,
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            bucket: REQ_STR,
            domain: { type: 'string', enum: ['daily', 'project', 'study'], required: true },
            count: { type: 'integer', required: true },
            coreCount: { type: 'integer', required: true },
            hint: REQ_STR,
          },
        },
      },
    },
  },
} as const

/** `avenlo_memory_forget` 输出 schema。 */
export const MEMORY_FORGET_OUTPUT = {
  ...MEMORY_TOOL_OUTPUT,
  schema: {
    ...MEMORY_TOOL_OUTPUT.schema,
    properties: {
      ...MEMORY_TOOL_OUTPUT.schema.properties,
      forgotten: { type: 'array', items: STR, required: true },
      cancelled: { type: 'boolean', required: true },
    },
  },
} as const

/** 长期记忆各模型工具的静态契约说明。 */
export const MEMORY_TOOL_DESCRIPTIONS = {
  index: '浏览当前会话可见长期记忆的主题桶目录（domain/topic 计数与提示）与健康概览，供定向 search 前参考。',
  search: '召回长期记忆。提及“还记得”/约定/偏好且 <recent_memory>/<core_memory> 未覆盖时先查。边界：文档用 avenlo_kb_search，代码用 grep/read，历史对话用 session_search，搭子日常用 avenlo_companion_life，个人提醒待办用 avenlo_companion_todo。',
  remember: '按用户原话记长期偏好、约定或坑点（默认 global/workspace/session）。勿记一次性任务指令/未确认推测/模拟内容；改人设称呼用 avenlo_companion_profile_set，改本轮语气用 avenlo_companion_posture，提醒待办用 avenlo_companion_todo；冲突先查旧 id 用 avenlo_memory_correct。例：{"category":"user_fact","text":"本项目用 pnpm","detail":"用户约定","nature":"reported","scope":"workspace","kind":"convention"}',
  correct: '更正已有记忆：先用 avenlo_memory_search 取旧 id 传 replaces。勿写一次性任务指令/推测/模拟；改人设称呼用 avenlo_companion_profile_set，改本轮语气用 avenlo_companion_posture，提醒待办用 avenlo_companion_todo。例：{"category":"user_fact","text":"改用 Rust","detail":"用户更正","nature":"reported","scope":"workspace","replaces":"<旧id>"}',
  draft: '创建待审草稿（默认保存用 remember/correct）；敏感内容需确认，更正传 replaces，派生传 derived_from。',
  review: '向用户展示 1–8 条草稿等待批准/拒绝；模型不可自报已批准。',
  forget: '遗忘指定记忆及其历史、派生与同源近窗；匹配本轮明确要求直删，否则询问。',
  recentNote: '记一条已发生事件的短要点（不逐字复制正文，非已批准长期事实）；需明确分享范围。',
  studyReview: '用户完成真实回忆后推进学习域（domain=study）FSRS-6 间隔复习评分（1=Again/2=Hard/3=Good/4=Easy）；禁伪造复测。',
} as const

/** `avenlo_memory_index` 参数 schema。 */
export const MEMORY_INDEX_PARAMETERS = paramSchema({
  domain: { type: 'string', enum: [...MEMORY_DOMAINS], description: '可选域过滤：daily/project/study。' },
})

/** `avenlo_memory_search` 参数 schema。 */
export const MEMORY_SEARCH_PARAMETERS = paramSchema({
  query: { type: 'string', description: '检索关键词或自然语言问题（中英文均可；常规检索必填，due_study_only=true 时可省略或传空字符串 ""，传关键词时同时按主题/正文/错因过滤到期条目）。' },
  category: { type: 'string', enum: ['user_fact', 'ai_background', 'shared_experience'], description: '可选分类：user_fact / ai_background / shared_experience。' },
  domain: { type: 'string', enum: [...MEMORY_DOMAINS], description: '可选域：daily / project / study。' },
  topic: { type: 'string', description: '可选主题子串过滤（可先用 index 浏览）。' },
  cross_workspace: { type: 'boolean', description: '是否附带只读跨工作区参考（默认 false）。' },
  due_study_only: { type: 'boolean', description: '为 true 时直接查询当前到期的 FSRS-6 学习复测队列（可传空 query，可选 topic 过滤）。' },
  limit: { type: 'integer', description: '返回条数（1–20，默认 5）。' },
})

const MEMORY_WRITE_HEAD_PARAMETERS = paramSchema({
  category: CAT_PARAM,
  text: { type: 'string', required: true, description: '用户原话支持的正文（<=4096字节）。' },
  detail: { type: 'string', required: true, description: '来源说明（敏感须确认，凭据拒绝）。' },
  nature: NATURE_PARAM,
  scope: { type: 'string', enum: ['global', 'workspace', 'session'], description: '可选范围：global/workspace/session（扩范围须确认）。' },
  expires_at: { type: 'string', examples: ['2026-12-31T00:00:00Z', '2026-12-31T23:59:59+08:00'], description: '可选到期时间（ISO-8601，如 2026-12-31T23:59:59+08:00）。' },
})

const MEMORY_MERGE_PARAM = {
  type: 'array' as const,
  items: STR,
  description: '待合并的 ≥2 个可见 id（与 replaces 互斥）。',
}

const MEMORY_EXPECTED_REV_PARAM = {
  type: 'string' as const,
  description: '可选 CAS 校验（search 返回的 rev 或 bodySha256）。',
}

const MEMORY_WRITE_TAIL_PARAMETERS = paramSchema({
  derived_from: STR_ARR,
  source_seq: SEQ_PARAM,
  domain: { type: 'string', enum: [...MEMORY_DOMAINS], description: '可选域：daily/project/study。' },
  kind: { type: 'string', enum: [...MEMORY_KINDS], description: '可选子类型（feedback/decision/convention/pitfall/mistake/weak_concept/misconception/reviewed_concept/template）。' },
  topic: { type: 'string', examples: ['认证模块'], description: '可选主题标签。' },
  mastery: { type: 'string', enum: [...MEMORY_MASTERIES], description: '可选掌握态（study 域写 mastered 自动降级为 reviewing）。' },
  tags: { type: 'array', items: STR, description: '可选关键词标签（<=16项）。' },
  globs: { type: 'array', items: STR, examples: [['src/auth/**']], description: '可选关联路径 glob（<=16项）。' },
  artifact_ref: { type: 'string', description: '可选关联文件/图谱指针。' },
  quote: { type: 'string', description: '可选逐字原话摘录。' },
  evidence: { type: 'string', description: '可选源文本引证片段。' },
  evolution_intent: {
    type: 'string',
    enum: ['change', 'correct'],
    description: '可选演化意图：change（变迁）/ correct（纠错）。',
  },
})

/**
 * 构建 `avenlo_memory_remember` 或 `avenlo_memory_correct` 的参数 schema（保持字段顺序与联合推断一致）。
 * @param operation - 写操作类型（`'remember'` 或 `'correct'`）。
 * @returns 对应写入工具的静态参数 schema。
 */
export function buildMemoryWriteParameters(operation: 'remember' | 'correct') {
  return paramSchema({
    ...MEMORY_WRITE_HEAD_PARAMETERS,
    replaces: {
      type: 'string',
      ...(operation === 'correct' ? { required: true as const } : {}),
      description: operation === 'correct'
        ? '更正目标 id（必填，先由 search 获取）。'
        : '可选更正目标 id（替换旧值推荐用 correct）。',
    },
    ...(operation === 'remember' ? { merge: MEMORY_MERGE_PARAM } : {}),
    ...(operation === 'correct' ? { expected_rev: MEMORY_EXPECTED_REV_PARAM } : {}),
    ...MEMORY_WRITE_TAIL_PARAMETERS,
  })
}

/** `avenlo_memory_draft` 参数 schema。 */
export const MEMORY_DRAFT_PARAMETERS = paramSchema({
  category: CAT_PARAM,
  text: { type: 'string', required: true, description: '候选正文（<=4096字节）。' },
  detail: { type: 'string', required: true, description: '来源说明（敏感确认，凭据拒绝）。' },
  nature: { ...NATURE_PARAM, description: '来源性质（批准不证明真实性）。' },
  replaces: { type: 'string', description: '被更正的条目 id。' },
  derived_from: { ...STR_ARR, description: '依赖的已生效条目 id。' },
  source_seq: SEQ_PARAM,
})

/** `avenlo_memory_review` 参数 schema。 */
export const MEMORY_REVIEW_PARAMETERS = paramSchema({
  ids: { type: 'array', required: true, items: STR, description: '1–8 个草稿 id。' },
})

/** `avenlo_memory_forget` 参数 schema。 */
export const MEMORY_FORGET_PARAMETERS = paramSchema({
  ids: { type: 'array', required: true, items: STR, description: '1–20 个待忘条目 id。' },
  source_seq: SEQ_PARAM,
})

/** `avenlo_recent_note` 参数 schema。 */
export const RECENT_NOTE_PARAMETERS = paramSchema({
  text: REQ_STR,
  detail: { type: 'string', required: true, description: '关联本会话真实输入的来源说明（敏感确认，凭据拒绝）。' },
  sharing: { type: 'string', required: true, enum: ['session', 'shared'] },
  memory_ids: { ...STR_ARR, description: '依赖的已批准记忆 id（用于变更传播）。' },
  source_seq: SEQ_PARAM,
})

/** `avenlo_memory_study_review` 参数 schema。 */
export const MEMORY_STUDY_REVIEW_PARAMETERS = paramSchema({
  id: { type: 'string', required: true, description: '学习域记忆条目 id（由 search 或 <study_review_due> 获取）。' },
  rating: { type: 'integer', required: true, enum: [1, 2, 3, 4], examples: [3], description: 'FSRS-6 评分：1=Again/2=Hard/3=Good/4=Easy。' },
  source_seq: SEQ_PARAM,
})

/**
 * 将记忆写入结果或取消回执格式化为符合 `MEMORY_WRITE_OUTPUT` 契约的工具返回值。
 * @param outcome - 存储写入结果或用户取消标记。
 * @param routingHint - 可选伴侣域路由提示。
 * @returns 包含序列化 `result` 与结构化状态字段的工具输出对象。
 */
export function describeWrite(outcome: MemoryWriteResult | { cancelled: true }, routingHint?: string) {
  const attachHint = routingHint !== undefined && !('cancelled' in outcome)
  const result = JSON.stringify(attachHint ? { ...outcome, routingHint } : outcome)
  if ('cancelled' in outcome) return { result, state: 'cancelled' as const }
  return {
    result,
    state: outcome.state,
    ...pickDefined({ id: (outcome.record ?? outcome.draft)?.id, duplicate: outcome.duplicate }),
  }
}
