/**
 * Model-facing `avenlo_explain_widget` tool registered on live root Agents.
 * @module @deepseek-ai/dsh-avenlo-explain/src/tools
 */

import type { Agent } from '@deepseek-ai/dsh-agent'
import { defineTool, ToolArgsError } from '@deepseek-ai/dsh-tools'
import { prepareExplainWidgetMeta } from './sanitize.ts'
import { DEFAULT_MAX_WIDGET_BYTES, EXPLAIN_TOOL_NAME } from './types.ts'
import type { ExplainWidgetMeta } from './types.ts'

/**
 * Register the `avenlo_explain_widget` tool on a live root `Agent`.
 * Declares `planAccess: 'read'`, writes zero workspace files, and persists the validated widget in `tool/result` `meta`.
 * @param agent - Live root Agent owning the tool registration.
 * @param maxWidgetBytes - Maximum UTF-8 byte ceiling for `html` (default 128 KiB).
 * @param lifetime - Host plugin lifetime abort signal.
 * @returns Idempotent disposer removing `avenlo_explain_widget` from `agent.ctx.tools`.
 */
export function registerExplainTools(
  agent: Agent,
  maxWidgetBytes: number = DEFAULT_MAX_WIDGET_BYTES,
  lifetime: AbortSignal,
): () => void {
  const definition = defineTool({
    name: EXPLAIN_TOOL_NAME,
    description:
      '当讲解涉及多变量交互、状态流转、算法推演或公式直觉（且非极简直答场景）时，在对话流内渲染自包含自由交互探索实验台（带默认参数、滑块/步进器，不写工作区文件）。'
      + '禁止强行插入测验或打分（仅用户要求自测时例外），仅在已获准记忆内构造类比并严禁臆测背景。'
      + '约束：离线内联 HTML/CSS/SVG/Canvas/JS <= 128 KiB，禁外部 CDN 与嵌套 iframe；'
      + '配色用 --avenlo-explain-{fg,bg,surface,muted,border,primary,primary-fg} 并适配 [data-ds-dark-theme]（禁硬编码白底黑字）；'
      + '容器自适应（宿主自动撑高至 960px 并带全屏），禁写 height: 100vh; overflow-y: auto 内部滚动陷阱；'
      + '宿主已内置反馈/追问/沉淀到图底栏，禁止在微件 HTML 底部重复手写通用反馈或追问按钮。'
      + 'API：window.avenloExplain.{setState({step?,summary,params?})<=500字, fillPrompt(text), sendPrompt(text), '
      + 'reportReaction({kind:\'explored\'|\'aha\'|\'confused\',topic<=32,detail?<=160})}；'
      + '数学/物理用 window.avenloMath.{render2D,render3D}(el, spec)。',
    planAccess: 'read',
    isConcurrencySafe: () => true,
    parameters: {
      title: {
        type: 'string',
        required: true,
        examples: ['TCP 拥塞控制交互推演'],
        description: '讲解微件卡片标题（简明扼要）。',
      },
      summary: {
        type: 'string',
        description: '可选。标题下方的 1–2 行探索指引。',
      },
      html: {
        type: 'string',
        required: true,
        description: '自包含离线内联 HTML 片段（可含内联 <style>/<svg>/<canvas>/<script>，<= 128 KiB；沙箱禁用 SMIL <animate>、<foreignObject>、外部 <a href="https://"> 与外链资源）。',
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
          title: { type: 'string', required: true },
          summary: { type: 'string' },
          html: { type: 'string', required: true },
          preferredHeight: { type: 'integer' },
          sizeBytes: { type: 'integer', required: true },
        },
      },
      render: (_args, value: ExplainWidgetMeta) => [{
        type: 'text' as const,
        text: `已向用户渲染交互式讲解微件「${value.title}」（${String(value.sizeBytes)} 字节）。`,
      }],
      presentationMeta: (_args, value: ExplainWidgetMeta) => ({
        kind: value.kind,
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

        const raw: Record<string, unknown> = { ...args }
        const allowedKeys = new Set(['title', 'summary', 'html', 'preferredHeight', 'preferred_height'])
        const unknownKeys = Object.keys(raw).filter(key => raw[key] !== undefined && !allowedKeys.has(key))
        if (unknownKeys.length > 0) {
          throw new ToolArgsError([`explain: 不支持的参数字段 ${unknownKeys.join(', ')}`])
        }
        const hasAlias = Object.hasOwn(raw, 'preferred_height') && raw['preferred_height'] !== undefined
        if (args.preferredHeight !== undefined && hasAlias) {
          throw new ToolArgsError(['explain: 请勿同时传入 preferredHeight 与别名 preferred_height'])
        }
        let preferredHeight = 480
        const rawHeight: unknown = args.preferredHeight !== undefined ? args.preferredHeight : raw['preferred_height']
        if (rawHeight !== undefined) {
          if (typeof rawHeight !== 'number' || !Number.isFinite(rawHeight)) {
            throw new ToolArgsError(['explain: preferredHeight 必须为有限数字（120–960px）。'])
          }
          preferredHeight = Math.round(rawHeight)
        }
        resolve(prepareExplainWidgetMeta(
          {
            title: args.title,
            ...(args.summary === undefined ? {} : { summary: args.summary }),
            html: args.html,
            preferredHeight,
          },
          maxWidgetBytes,
        ))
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
