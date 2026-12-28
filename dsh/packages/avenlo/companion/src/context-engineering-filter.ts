/**
 * Pure engineering-turn classifier and lean `<companion_expression>` formatter for `super-agent`.
 * Eliminates unrelated companion prompt token tax on explicit coding/CLI/debugging turns while
 * preserving explicit companion dialogue, silent DND locks, due promises, and recent pet moments.
 */

import { canonicalJsonStringify, type ExpressionBodyCueInput } from './kv-cache-shield.ts'
import { pickDefined } from './shared.ts'
import type { CompanionAmbientNow, CompanionRecentPetMoment, CompanionRelationshipSummary } from './types.ts'

function clipCodePoints(value: string, limit: number): string {
  const characters = Array.from(value)
  return characters.length <= limit ? value : `${characters.slice(0, limit).join('')}…[truncated]`
}

/** `renderExpressionContext` 可选挂载的零冗余灵魂联动上下文输入。 */
export interface ExpressionContextOptions {
  readonly ambient?: CompanionAmbientNow
  readonly body?: ExpressionBodyCueInput
  readonly customSchedule?: boolean
  readonly recentPetMoment?: CompanionRecentPetMoment
  readonly desktopPulse?: {
    readonly category: string
    readonly continuousMinutes: number
  }
  readonly relationship?: Pick<CompanionRelationshipSummary, 'stageLabel' | 'toneHint'>
  /** 兼容保留的可选字段；`avenlo-companion:expression` 已不再跨域注入摘要，主会话统一经 `avenlo-memory:recent` 获取记忆。 */
  readonly memoryDigest?: readonly string[]
  /** DualMem 角色主观洞察流（已按 `evidenceMemoryIds` 溯源过滤降权项，仅用于保持角色语感温度，非客观事实）。 */
  readonly subjectiveInsights?: readonly string[]
  /** 按当前话题条件化下钻得到的 PersonaTree 紧凑补充线索（严格 <=240 字符，仅注入动态尾段）。 */
  readonly personaDrilldown?: string
  /** 当 `avenlo-companion:persona-static` 静态段落已常驻系统提示词时省略动态块内重复静态说明，保留安全静默硬约束。 */
  readonly compactStaticProse?: boolean
  /** 可选粗粒度日程相位分桶宽度（分钟，默认 30），用于收敛 `now.start`/`now.end` 避免分钟抖动。 */
  readonly ambientBucketMinutes?: number
  /** 当前会话处于实时语音通话或 Skydive 桌面接管时为 `true`，收束 `long`/高主动度/动作神态提示。 */
  readonly spokenOrSkydiveActive?: boolean
  /** `super-agent` 下的纯工程/代码/命令行/调试轮次为 `true`，精简或静默无关伴侣动态提示词税。 */
  readonly engineeringLeanMode?: boolean
}

const COMPANION_OR_EMOTIONAL_CUE_RE = new RegExp(
  [
    '早安|晚安|午安|你好|陪我|聊聊天|聊两句|抱抱|摸摸|开心|难过|好累|有点累|辛苦了|吃饭了吗|想你|大肥鱼|搭子',
    '日记|作息|日程|复盘|约定|承诺|桌宠|人设|性格|口吻|成长|记忆|心情|状态',
    '\\b(?:how\\s+are\\s+you|miss\\s+you|cheer\\s+up|good\\s+(?:morning|night|evening)|feel(?:ing)?\\s+(?:tired|down|sad|happy|stressed))\\b',
  ].join('|'),
  'iu',
)

const PURE_ENGINEERING_TURN_RE = new RegExp(
  [
    '```',
    '\\b(?:TypeError|ReferenceError|SyntaxError|RangeError|ENOENT|EACCES|SIGKILL|SIGTERM|Traceback|stack\\s*trace)\\b',
    'at\\s+\\S+\\s+\\([^)]+:\\d+:\\d+\\)',
    '\\bexit\\s+code\\s+[1-9]\\d*\\b',
    '(?:[A-Za-z0-9_.-]+/[A-Za-z0-9_./-]+|\\b[A-Za-z0-9_.-]+\\.(?:ts|tsx|js|jsx|mjs|cjs|py|go|rs|java|sql|yml|yaml|json|sh|ps1)\\b)',
    '\\b(?:git|pnpm|npm|yarn|vitest|oxlint|tsc|eslint|docker|kubectl|pytest|cargo|mvn|gradle|curl|rg)\\s+\\S+',
    '\\b(?:debug|refactor|typecheck|lint|compile|unit\\s+test|benchmark|deadlock|race\\s+condition|middleware|endpoint|regex)\\b',
    '报错|排障|调试|重构|单测|类型错误|编译|构建|提交代码|修\\s*bug|命令行|终端|脚本|数据库|接口',
  ].join('|'),
  'iu',
)

/**
 * Determine whether a user turn is clearly a pure engineering/code/CLI/debugging turn.
 * Returns `false` whenever any explicit companion/emotional/lifestyle cue is present.
 */
export function isPureEngineeringTurnText(userText: string): boolean {
  const trimmed = userText.trim()
  if (trimmed.length === 0) return false
  if (COMPANION_OR_EMOTIONAL_CUE_RE.test(trimmed)) return false
  return PURE_ENGINEERING_TURN_RE.test(trimmed)
}

/** Format the minimal `<companion_expression>` block for pure engineering turns (or `''` when quiet). */
export function renderEngineeringLeanExpression(params: {
  readonly silent: boolean
  readonly hasStabilizedAmbient: boolean
  readonly duePromises: readonly unknown[]
  readonly recentPetMoment?: { readonly kind: string; readonly summary: string } | undefined
  readonly escapeXmlJson: (raw: string) => string
}): string {
  const { silent, hasStabilizedAmbient, duePromises, recentPetMoment, escapeXmlJson } = params
  if (!silent && duePromises.length === 0 && recentPetMoment === undefined) {
    return ''
  }
  const leanPayload = {
    silent,
    ...pickDefined({
      constraint: silent ? '全局静默免打扰已开启：禁止主动搭话、桌面提醒或外放打扰；仅在用户明确发起对话时简明回应。' : undefined,
      duePromises: hasStabilizedAmbient && duePromises.length > 0 ? duePromises : undefined,
      recentPetMoment: recentPetMoment === undefined ? undefined : {
        kind: recentPetMoment.kind,
        summary: clipCodePoints(recentPetMoment.summary, 160),
      },
    }),
  }
  return `<companion_expression>\n${escapeXmlJson(canonicalJsonStringify(leanPayload))}\n</companion_expression>`
}
