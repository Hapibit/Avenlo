/**
 * Model-facing `avenlo_explain_widget` tool registered on live root Agents.
 * @module @deepseek-ai/dsh-avenlo-explain/src/tools
 */

import type { Agent } from '@deepseek-ai/dsh-agent'
import { defineTool, ToolArgsError } from '@deepseek-ai/dsh-tools'
import { prepareExplainWidgetMeta } from './sanitize.ts'
import {
  DEFAULT_MAX_WIDGET_BYTES,
  EXPLAIN_TOOL_NAME,
  EXPLAIN_WIDGET_ACTIONS,
} from './types.ts'
import type { ExplainWidgetAction, ExplainWidgetMeta } from './types.ts'
import {
  applyExplainHtmlPatch,
  classifyExplainFailure,
  ExplainWidgetPatchStore,
  extractExplainWidgetsFromSessionEvents,
  formatCircuitBreakerNotice,
  MAX_WIDGETS_PER_SESSION,
} from './widget-patch-store.ts'

const ALLOWED_TOOL_KEYS = new Set([
  'action',
  'widget_id',
  'widgetId',
  'old_str',
  'oldStr',
  'new_str',
  'newStr',
  'title',
  'summary',
  'html',
  'preferredHeight',
  'preferred_height',
])

function readOptionalStringParam(
  raw: Record<string, unknown>,
  primary: string,
  alias?: string,
): string | undefined {
  const hasPrimary = Object.hasOwn(raw, primary) && raw[primary] !== undefined
  const aliasKey = alias !== undefined && Object.hasOwn(raw, alias) && raw[alias] !== undefined ? alias : undefined
  if (hasPrimary && aliasKey !== undefined) {
    throw new ToolArgsError([`explain: 请勿同时传入 ${primary} 与别名 ${aliasKey}。`])
  }
  const activeKey = hasPrimary ? primary : aliasKey
  if (activeKey === undefined) return undefined
  const value = raw[activeKey]
  if (typeof value !== 'string') {
    throw new ToolArgsError([`explain: 参数 ${activeKey} 必须为字符串。`])
  }
  return value
}

function readOptionalHeightParam(raw: Record<string, unknown>): number | undefined {
  const hasPrimary = Object.hasOwn(raw, 'preferredHeight') && raw['preferredHeight'] !== undefined
  const hasAlias = Object.hasOwn(raw, 'preferred_height') && raw['preferred_height'] !== undefined
  if (hasPrimary && hasAlias) {
    throw new ToolArgsError(['explain: 请勿同时传入 preferredHeight 与别名 preferred_height'])
  }
  const rawHeight = hasPrimary ? raw['preferredHeight'] : raw['preferred_height']
  if (rawHeight === undefined) return undefined
  if (typeof rawHeight !== 'number' || !Number.isFinite(rawHeight)) {
    throw new ToolArgsError(['explain: preferredHeight 必须为有限数字（120–960px）。'])
  }
  return Math.round(rawHeight)
}

function resolveAction(rawAction: string | undefined): ExplainWidgetAction {
  if (rawAction === undefined) return 'create'
  if (rawAction === 'create' || rawAction === 'update') return rawAction
  throw new ToolArgsError([
    `explain: action 仅支持 ${EXPLAIN_WIDGET_ACTIONS.map(item => `"${item}"`).join(' 或 ')}，收到 "${rawAction}"。`,
  ])
}

/**
 * Register the `avenlo_explain_widget` tool on a live root `Agent`.
 * Declares `planAccess: 'read'`, writes zero workspace files, persists the validated widget in `tool/result` `meta`,
 * supports `action: 'create' | 'update'` in-place HTML patching, and enforces a 3-strike circuit breaker per session.
 * @param agent - Live root Agent owning the tool registration.
 * @param maxWidgetBytes - Maximum UTF-8 byte ceiling for `html` (default 128 KiB).
 * @param lifetime - Host plugin lifetime abort signal.
 * @param patchStore - Instance-scoped per-session widget patch store and failure streak tracker.
 * @returns Idempotent disposer removing `avenlo_explain_widget` from `agent.ctx.tools`.
 */
export function registerExplainTools(
  agent: Agent,
  maxWidgetBytes: number = DEFAULT_MAX_WIDGET_BYTES,
  lifetime: AbortSignal,
  patchStore: ExplainWidgetPatchStore = new ExplainWidgetPatchStore(),
): () => void {
  const definition = defineTool({
    name: EXPLAIN_TOOL_NAME,
    description:
      '用于可交互动画/滑块/实验台/图解；需要持久化可编辑脑图/结构图/流程图改用 avenlo_graph_write（勿回退纯 Mermaid）。'
      + '当讲解涉及多变量交互、状态流转、算法推演或公式直觉（且非极简直答场景）时，在对话流内渲染自包含自由交互探索实验台（带默认参数、滑块/步进器，不写工作区文件）。'
      + '支持 action:"create"（默认，自动签发稳定 widget_id）与 action:"update"（传 widget_id、old_str、new_str 对已渲染微件做原地精确补丁，避免整段重写）。'
      + '禁止强行插入测验或打分（仅用户要求自测时例外），仅在已获准记忆内构造类比并严禁臆测背景。'
      + '约束：离线内联 HTML/CSS/SVG/Canvas/JS <= 128 KiB，禁外部 CDN 与嵌套 iframe；'
      + '配色用 --avenlo-explain-{fg,bg,surface,muted,border,primary,primary-fg} 并适配 [data-ds-dark-theme]（禁硬编码白底黑字）；'
      + '容器自适应（宿主自动撑高至 960px 并带全屏），禁写 height: 100vh; overflow-y: auto 内部滚动陷阱；'
      + '宿主已内置反馈/追问/沉淀到图底栏，禁止在微件 HTML 底部重复手写通用反馈或追问按钮。'
      + 'API：window.avenloExplain.{setState({step?,summary,params?})<=500字, fillPrompt(text), sendPrompt(text), '
      + 'reportReaction({kind:\'explored\'|\'aha\'|\'confused\',topic<=32,detail?<=160})}；'
      + '数学/物理用 window.avenloMath.{render2D,render3D}(el, spec)。',
    planAccess: 'read',
    isConcurrencySafe: args => (args.action ?? 'create') === 'create',
    parameters: {
      action: {
        type: 'string',
        enum: [...EXPLAIN_WIDGET_ACTIONS],
        description: '可选操作类型：create（默认）渲染新交互微件；update 对已渲染微件按 widget_id 执行精确字符串补丁（old_str → new_str）。',
      },
      widget_id: {
        type: 'string',
        description: 'update 时必填：要修补的微件 ID（由先前 create 返回，如 w_a1b2c3d4，或传 "latest" 指向当前会话最近一次渲染的微件）。',
      },
      old_str: {
        type: 'string',
        description: 'update 时必填：目标微件已保存 HTML 中待替换的精确原文（含空白），必须唯一命中 1 处。',
      },
      new_str: {
        type: 'string',
        description: 'update 时必填：替换后的新内容（传空字符串表示删除匹配片段）。',
      },
      title: {
        type: 'string',
        examples: ['TCP 拥塞控制交互推演'],
        description: '讲解微件卡片标题（create 时必填；update 时可选，省略则沿用原标题）。',
      },
      summary: {
        type: 'string',
        description: '可选。标题下方的 1–2 行探索指引（update 时省略则沿用原指引）。',
      },
      html: {
        type: 'string',
        description: 'create 时必填：自包含离线内联 HTML 片段（可含内联 <style>/<svg>/<canvas>/<script>，<= 128 KiB；沙箱禁用 SMIL <animate>、<foreignObject>、外部 <a href="https://"> 与外链资源）。',
      },
      preferredHeight: {
        type: 'number',
        default: 480,
        examples: [480, 600],
        description: '可选初始高度（120–960px，默认 480，自动取整；宿主自动撑高至 960px，复杂视图建议省略或 480–680）。',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          kind: { type: 'string', required: true, enum: ['avenlo-explain'] },
          widgetId: { type: 'string', required: true },
          title: { type: 'string', required: true },
          summary: { type: 'string' },
          html: { type: 'string', required: true },
          preferredHeight: { type: 'integer' },
          sizeBytes: { type: 'integer', required: true },
        },
      },
      render: (rawArgs, value: ExplainWidgetMeta) => {
        const isUpdate = rawArgs.action === 'update'
        const widgetId = value.widgetId
        const idTag = widgetId === undefined ? '' : `（widget_id: ${widgetId}）`
        const patchHint = !isUpdate && widgetId !== undefined
          ? `如需局部微调，可调用 ${EXPLAIN_TOOL_NAME}（action: "update", widget_id: "${widgetId}", old_str, new_str）原地补丁。`
          : ''
        return [{
          type: 'text' as const,
          text: isUpdate
            ? `已原地更新交互式讲解微件「${value.title}」${idTag}（${String(value.sizeBytes)} 字节）。`
            : `已向用户渲染交互式讲解微件「${value.title}」${idTag}（${String(value.sizeBytes)} 字节）。${patchHint}`,
        }]
      },
      presentationMeta: (_args, value: ExplainWidgetMeta) => ({
        kind: value.kind,
        ...(value.widgetId === undefined ? {} : { widgetId: value.widgetId }),
        title: value.title,
        ...(value.summary === undefined ? {} : { summary: value.summary }),
        html: value.html,
        ...(value.preferredHeight === undefined ? {} : { preferredHeight: value.preferredHeight }),
        sizeBytes: value.sizeBytes,
      }),
    },
    execute(args, exec) {
      return new Promise((resolve) => {
        const agents = agent.ctx.get('agents')
        if (agents === undefined || exec.agent !== agent || agents.get(agent.id) !== agent) {
          throw new Error('explain: 调用方不是已登记该工具的运行中 Agent。')
        }
        if (!agents.roots().includes(agent)) {
          throw new Error('explain: 仅根会话 Agent 可调用交互式讲解微件工具。')
        }
        AbortSignal.any([lifetime, exec.signal]).throwIfAborted()

        const sessionId = String(agent.session.id)
        try {
          const raw: Record<string, unknown> = { ...args }
          const unknownKeys = Object.keys(raw).filter(key => raw[key] !== undefined && !ALLOWED_TOOL_KEYS.has(key))
          if (unknownKeys.length > 0) {
            throw new ToolArgsError([`explain: 不支持的参数字段 ${unknownKeys.join(', ')}`])
          }

          const action = resolveAction(readOptionalStringParam(raw, 'action'))
          const widgetIdArg = readOptionalStringParam(raw, 'widget_id', 'widgetId')
          const oldStr = readOptionalStringParam(raw, 'old_str', 'oldStr')
          const newStr = readOptionalStringParam(raw, 'new_str', 'newStr')
          const title = readOptionalStringParam(raw, 'title')
          const summary = readOptionalStringParam(raw, 'summary')
          const html = readOptionalStringParam(raw, 'html')
          const rawHeight = readOptionalHeightParam(raw)

          if (action === 'update') {
            if (html !== undefined) {
              throw new ToolArgsError([
                'explain: update 模式通过 old_str/new_str 执行原地补丁，请勿传入 html；若需整体重写请改用 action="create"。',
              ])
            }
            const trimmedWidgetId = widgetIdArg?.trim() ?? ''
            if (trimmedWidgetId.length === 0) {
              throw new ToolArgsError([
                'explain: update 模式下 widget_id 必填（可传入先前返回的 widget_id 或 "latest"）。',
              ])
            }
            if (oldStr === undefined) {
              throw new ToolArgsError(['explain: update 模式下 old_str 必填。'])
            }
            if (newStr === undefined) {
              throw new ToolArgsError(['explain: update 模式下 new_str 必填（传空字符串可删除匹配片段）。'])
            }
            let existing = trimmedWidgetId === 'latest'
              ? patchStore.getLatest(sessionId)
              : patchStore.get(sessionId, trimmedWidgetId)
            if (existing === undefined) {
              // oxlint-disable-next-line typescript/no-deprecated -- Hydrates persisted explain widget meta after restart.
              const recovered = extractExplainWidgetsFromSessionEvents(agent.session.snapshotEvents(), MAX_WIDGETS_PER_SESSION)
              if (recovered.length > 0) {
                patchStore.hydrate(sessionId, recovered)
                existing = trimmedWidgetId === 'latest'
                  ? patchStore.getLatest(sessionId)
                  : patchStore.get(sessionId, trimmedWidgetId)
              }
            }
            if (existing === undefined) {
              const available = patchStore.listIds(sessionId)
              throw new ToolArgsError([
                available.length > 0
                  ? `explain: 未找到 widget_id "${trimmedWidgetId}"（当前会话可用：${available.join(', ')}）。`
                  : `explain: 当前会话尚未渲染过微件，无法对 widget_id "${trimmedWidgetId}" 执行 update，请先调用 action="create"。`,
              ])
            }

            const patchedHtml = applyExplainHtmlPatch(existing.html, oldStr, newStr)
            const nextTitle = title !== undefined ? title : existing.title
            const nextSummary = summary !== undefined ? summary : existing.summary
            const nextPreferredHeight = rawHeight !== undefined ? rawHeight : (existing.preferredHeight ?? 480)
            const meta = prepareExplainWidgetMeta(
              {
                widgetId: existing.widgetId,
                title: nextTitle,
                ...(nextSummary === undefined ? {} : { summary: nextSummary }),
                html: patchedHtml,
                preferredHeight: nextPreferredHeight,
              },
              maxWidgetBytes,
            )
            const resultMeta = { ...meta, widgetId: existing.widgetId }
            patchStore.save(sessionId, {
              widgetId: existing.widgetId,
              title: resultMeta.title,
              ...(resultMeta.summary === undefined ? {} : { summary: resultMeta.summary }),
              html: resultMeta.html,
              ...(resultMeta.preferredHeight === undefined ? {} : { preferredHeight: resultMeta.preferredHeight }),
              sizeBytes: resultMeta.sizeBytes,
            })
            resolve(resultMeta)
            return
          }

          if (widgetIdArg !== undefined || oldStr !== undefined || newStr !== undefined) {
            throw new ToolArgsError([
              'explain: 仅 action="update" 支持 widget_id/old_str/new_str；如需局部修补请将 action 设为 "update"。',
            ])
          }
          if (title === undefined || title.trim().length === 0) {
            throw new ToolArgsError(['explain: create 模式下 title 必填且不能为空。'])
          }
          if (html === undefined || html.trim().length === 0) {
            throw new ToolArgsError(['explain: create 模式下 html 必填且不能为空。'])
          }

          const widgetId = patchStore.nextWidgetId(sessionId)
          const meta = prepareExplainWidgetMeta(
            {
              widgetId,
              title,
              ...(summary === undefined ? {} : { summary }),
              html,
              preferredHeight: rawHeight ?? 480,
            },
            maxWidgetBytes,
          )
          const resultMeta = { ...meta, widgetId }
          patchStore.save(sessionId, {
            widgetId,
            title: resultMeta.title,
            ...(resultMeta.summary === undefined ? {} : { summary: resultMeta.summary }),
            html: resultMeta.html,
            ...(resultMeta.preferredHeight === undefined ? {} : { preferredHeight: resultMeta.preferredHeight }),
            sizeBytes: resultMeta.sizeBytes,
          })
          resolve(resultMeta)
        } catch (error) {
          const category = classifyExplainFailure(error)
          const record = patchStore.recordFailure(sessionId, category)
          if (!record.tripped) {
            throw error
          }
          const suffix = formatCircuitBreakerNotice(category, record.count)
          if (error instanceof ToolArgsError) {
            throw new ToolArgsError([`${error.message}${suffix}`])
          }
          const baseMessage = error instanceof Error ? error.message : String(error)
          throw new Error(`${baseMessage}${suffix}`)
        }
      })
    },
  })

  const deferral = agent.ctx.get('avenloToolDeferral')
  const disposeTool = typeof deferral?.registerAgentTool === 'function'
    ? deferral.registerAgentTool(agent, definition, {
      category: 'explain',
      keywords: ['交互图解', '可视化', '实验台', '微件', '滑块', '推演', '公式', '模拟', 'explain', 'widget', 'interactive', 'simulation', 'diagram'],
    })
    : agent.ctx.tools.register(definition)
  let disposed = false
  return () => {
    if (disposed) return
    disposed = true
    disposeTool()
  }
}
