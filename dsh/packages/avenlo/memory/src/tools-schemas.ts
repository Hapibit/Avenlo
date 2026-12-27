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
  description: '记忆分类：user_fact（用户真实事实/偏好/约束，不可与 nature=fictional 搭配）、ai_background（助手角色/能力背景）、shared_experience（共同经历与协作经验）。',
} as const
const NATURE_PARAM = {
  type: 'string',
  required: true,
  enum: ['reported', 'observed', 'fictional'],
  description: '来源性质：reported（用户口述事实/偏好）、observed（带会话事件依据的观察）、fictional（角色/模拟设定，禁止与 category=user_fact 搭配）。',
} as const
const SEQ_PARAM = {
  type: 'integer',
  description: '通常省略，默认自动绑定本轮最新用户输入；仅在明确回指历史消息时填写该真实用户消息的 seq。',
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
  index: '零模型消耗浏览当前会话可见长期记忆的第三层结构化主题目录（按 domain/topic 聚合的桶列表、条数与关键词提示）及高层健康计数，便于在发起定向 avenlo_memory_search 检索前先了解长期记忆已覆盖的主题。',
  search: '召回长期记忆与检索模式。提及“还记得”/既往约定/偏好且 <recent_memory>/<core_memory> 未覆盖时先查勿猜。边界：查用户上传文档/手册改用 avenlo_kb_search；查本地工作区代码改用 grep/read；查历史对话原文改用 session_search；查搭子日常/日记/口头约定改用 avenlo_companion_life；查个人定时提醒待办改用 avenlo_companion_todo。',
  remember: '按用户原话记录长期偏好、协作反馈、项目约定/决策或已验证坑点（默认 global；项目限定用 workspace；临时近况用 session）。勿记一次性任务指令、普通问答、未确认推测或虚构/搭子模拟内容；严禁用于修改搭子名字/对用户的称呼/长期语气风格（改用 avenlo_companion_profile_set）、本轮临时语气姿态（改用 avenlo_companion_posture）或个人定时提醒待办（改用 avenlo_companion_todo）。若与既有记忆冲突，先用 avenlo_memory_search 查旧 id 并改用 avenlo_memory_correct 替换。例：{"category":"user_fact","text":"本项目统一用 pnpm 禁止 npm","detail":"用户明确约定","nature":"reported","scope":"workspace","kind":"convention"}',
  correct: '更正已有记忆：以用户最新原话为准，先用 avenlo_memory_search 查得可见条目 id 传入 replaces 停用旧值并保留历史。勿写入一次性任务指令、普通问答、未确认推测或虚构/搭子模拟内容；严禁用于修改搭子名字/对用户的称呼/长期语气风格（改用 avenlo_companion_profile_set）、本轮临时语气姿态（改用 avenlo_companion_posture）或个人定时提醒待办（改用 avenlo_companion_todo）。例：{"category":"user_fact","text":"本项目改用 Rust 重写后端","detail":"用户明确更正技术栈","nature":"reported","scope":"workspace","replaces":"<search返回的旧id>"}',
  draft: '可选的谨慎草稿，尚不生效；默认保存应使用 avenlo_memory_remember 或 avenlo_memory_correct。敏感正文或来源说明须先取得保留许可，许可不代表批准生效。真实事件、用户表述与角色设定必须标明。更正用 replaces，派生保留 derived_from。',
  review: '向用户展示一条或一批草稿并等待其批准/拒绝。一次回答可以处理多条；模型不能自报用户已经批准。',
  forget: '忘记指定事实及历史、派生与同源近窗。匹配本轮用户明确要求时直接执行；其他情况询问，取消不删除。原对话和远端副本不在删除范围。',
  recentNote: '保留一条已发生事件的短要点，不复制整段当前正文，不当作已批准长期事实。当前来源仍在正文时对本会话去重，压缩后可再加载。明确选择是否跨会话分享。',
  studyReview: '在用户完成一次真实学习回忆/作答后推进学习域条目的 FSRS-6 间隔复习状态（1=Again 忘光/答错, 2=Hard 吃力答对, 3=Good 正常答对, 4=Easy 秒答）。仅允许对当前可见的学习域（domain=study）活跃条目调用，严禁伪造复测或对非学习记忆调用。',
} as const

/** `avenlo_memory_index` 参数 schema。 */
export const MEMORY_INDEX_PARAMETERS = paramSchema({
  domain: { type: 'string', enum: [...MEMORY_DOMAINS], description: '可选业务域过滤：daily / project / study。' },
})

/** `avenlo_memory_search` 参数 schema。 */
export const MEMORY_SEARCH_PARAMETERS = paramSchema({
  query: { type: 'string', required: true, description: '检索关键词或自然语言问题（中英文均可，优先含核心实体、项目名或偏好词）。' },
  category: { type: 'string', enum: ['user_fact', 'ai_background', 'shared_experience'], description: '可选分类过滤：user_fact（用户真实事实/偏好）、ai_background（助手设定/背景）、shared_experience（共同经历）。' },
  domain: { type: 'string', enum: [...MEMORY_DOMAINS], description: '可选业务域过滤：daily（日常偏好与约束）、project（项目规范/决策/避坑）、study（学习错题与薄弱点）。' },
  topic: { type: 'string', description: '可选学科或模块主题子串过滤（不确定时可先用 avenlo_memory_index 浏览桶目录）。' },
  cross_workspace: { type: 'boolean', description: '是否附带只读跨工作区参考命中（默认 false；workspace 透镜下忽略）。' },
  limit: { type: 'integer', description: '最多返回条数（1–20 整数，默认 5）。' },
})

const MEMORY_WRITE_HEAD_PARAMETERS = paramSchema({
  category: CAT_PARAM,
  text: { type: 'string', required: true, description: '由用户原话支持的正文，最多4096字节。' },
  detail: { type: 'string', required: true, description: '会随正文保留的来源说明，不是授权证明；敏感内容须确认，凭据拒绝保存。' },
  nature: NATURE_PARAM,
  scope: { type: 'string', enum: ['global', 'workspace', 'session'], description: '可选范围，身份由当前会话解析；扩大范围需要确认。' },
  expires_at: { type: 'string', examples: ['2026-12-31T00:00:00Z', '2026-12-31T23:59:59+08:00'], description: '可选到期时间，支持 ISO-8601 UTC（如 2026-12-31T00:00:00Z）或带时区偏移格式（如 2026-12-31T23:59:59+08:00，自动归一化为 UTC）。' },
})

const MEMORY_MERGE_PARAM = {
  type: 'array' as const,
  items: STR,
  description: '明确要合并的至少两个当前可见身份，不能同时给 replaces。',
}

const MEMORY_EXPECTED_REV_PARAM = {
  type: 'string' as const,
  description: '可选修订号 CAS 校验（填 avenlo_memory_search 返回的 rev 或 bodySha256）；目标变更时拒绝覆写并提示先重查。',
}

const MEMORY_WRITE_TAIL_PARAMETERS = paramSchema({
  derived_from: STR_ARR,
  source_seq: SEQ_PARAM,
  domain: { type: 'string', enum: [...MEMORY_DOMAINS], description: '可选业务域：daily / project / study。' },
  kind: { type: 'string', enum: [...MEMORY_KINDS], description: '可选结构化子类型（如 feedback / decision / convention / pitfall / mistake / template）。' },
  topic: { type: 'string', examples: ['认证模块'], description: '可选学科或模块主题标签（如 高数与微积分 / 认证模块）。' },
  mastery: { type: 'string', enum: [...MEMORY_MASTERIES], description: '可选掌握或解决态（active / weak / reviewing / mastered / resolved；注意 study 学习域防过拟合，工具写入 mastered 时会自动降级为 reviewing，须经间隔复测晋升）。' },
  tags: { type: 'array', items: STR, description: '可选检索别名或关键词标签（最多 16 项）。' },
  globs: { type: 'array', items: STR, examples: [['src/auth/**']], description: '可选关联文件路径 glob（最多 16 项）。' },
  artifact_ref: { type: 'string', description: '可选关联文档/图谱/文件指针。' },
  quote: { type: 'string', description: '可选逐字原文摘录；若提供，必须严格为当前用户原话的逐字子串。' },
  evidence: { type: 'string', description: '可选源文本引证片段；若提供，将与 quote 共同校验证据逐字一致性。' },
  evolution_intent: {
    type: 'string',
    enum: ['change', 'correct'],
    description: '可选演化意图：change（事实状态变迁，默认）或 correct（纠正错误记忆并清理旧情景引用，avenlo_memory_correct 默认）。',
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
        ? '更正目标条目 id（avenlo_memory_correct 必填，先通过 avenlo_memory_search 获取）。'
        : '可选更正目标条目 id；若要替换旧值更推荐直接用 avenlo_memory_correct。',
    },
    ...(operation === 'remember' ? { merge: MEMORY_MERGE_PARAM } : {}),
    ...(operation === 'correct' ? { expected_rev: MEMORY_EXPECTED_REV_PARAM } : {}),
    ...MEMORY_WRITE_TAIL_PARAMETERS,
  })
}

/** `avenlo_memory_draft` 参数 schema。 */
export const MEMORY_DRAFT_PARAMETERS = paramSchema({
  category: CAT_PARAM,
  text: { type: 'string', required: true, description: '候选正文，UTF-8 最多 4096 字节。' },
  detail: { type: 'string', required: true, description: '会与候选一起保留的来源说明，同正文适用敏感确认与凭据拒绝。' },
  nature: { ...NATURE_PARAM, description: '表述、带事件引用的观察，或角色/模拟设定；批准不证明真实性。' },
  replaces: { type: 'string', description: '被更正的已生效条目身份。' },
  derived_from: { ...STR_ARR, description: '本条依赖的已生效条目。' },
  source_seq: SEQ_PARAM,
})

/** `avenlo_memory_review` 参数 schema。 */
export const MEMORY_REVIEW_PARAMETERS = paramSchema({
  ids: { type: 'array', required: true, items: STR, description: '本次展示的 1–8 个草稿身份。' },
})

/** `avenlo_memory_forget` 参数 schema。 */
export const MEMORY_FORGET_PARAMETERS = paramSchema({
  ids: { type: 'array', required: true, items: STR, description: '本次忘记的 1–20 个条目身份。' },
  source_seq: SEQ_PARAM,
})

/** `avenlo_recent_note` 参数 schema。 */
export const RECENT_NOTE_PARAMETERS = paramSchema({
  text: REQ_STR,
  detail: { type: 'string', required: true, description: '会随要点保留的来源说明，关联当前 Session 真实输入；敏感说明需确认，凭据拒绝。' },
  sharing: { type: 'string', required: true, enum: ['session', 'shared'] },
  memory_ids: { ...STR_ARR, description: '如依赖已批准记忆，必须列出身份，以便删除/更正传播。' },
  source_seq: SEQ_PARAM,
})

/** `avenlo_memory_study_review` 参数 schema。 */
export const MEMORY_STUDY_REVIEW_PARAMETERS = paramSchema({
  id: { type: 'string', required: true, description: '要推进复习状态的学习域记忆条目 id（先通过 avenlo_memory_search 或 <study_review_due> 获取）。' },
  rating: { type: 'integer', required: true, enum: [1, 2, 3, 4], examples: [3], description: 'FSRS-6 回忆评分：1=Again, 2=Hard, 3=Good, 4=Easy。' },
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
