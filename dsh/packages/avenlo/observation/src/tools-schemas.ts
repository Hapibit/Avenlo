/**
 * Observation tool schemas, parameter normalization, and action parsing utilities
 * for `@deepseek-ai/dsh-avenlo-observation`.
 */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { AttachmentId } from '@deepseek-ai/dsh-attachment'
import type { ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import type {} from '@deepseek-ai/dsh-computer-use'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import { defineTool, ToolArgsError } from '@deepseek-ai/dsh-tools'
import type { InferValue, ToolDefinition } from '@deepseek-ai/dsh-tools'
import { assertLiveRootAgent } from './consent.ts'
import type { SkydiveLineStream } from './skydive-line-stream.ts'
import { pickDefined } from './internal-utils.ts'
import {
  assertNoUnknownObsKeys,
  collectStringRecord,
  extractBatchStepRaw,
  isReadOnlyL1Operation,
  normalizeActToolArgs,
  normalizeL1ConnectorParams,
  parseDesktopSkillSteps,
  parseObservationAction,
  parseOptionalDeliveryMode,
  resolveBrowserActArgs,
  resolveObsBoolAlias,
  resolveObsStringAlias,
  sanitizeZoomInstruction,
  SKILL_ATOMIC_ACTIONS,
  withObsKeyAliases,
  type RawActionInput,
} from './tools-schemas-parse.ts'
import { ObservationError, toAbortedObservationError, UNTRUSTED_UI_WARNING } from './types.ts'
import type {
  BrowserLaneProvider,
  BrowserLaneRequest,
  BrowserLaneResult,
  CaptureGeometry,
  DesktopSkillRecipe,
  DesktopSkillReplayResult,
  DesktopSkillStoreLike,
  L1ConnectorAction,
  L1ConnectorProvider,
  L1ConnectorResult,
  ObservationControlReceipt,
  ObservationExtensionRegistry,
  ObservationSnapshot,
  OcrTextLine,
  UiElementNode,
  UiTreeSnapshot,
  VisionGrounderResult,
} from './types.ts'
import { isPlainObject } from './ui-tree-utils.ts'

export {
  extractBatchStepRaw,
  isReadOnlyL1Operation,
  parseDesktopSkillSteps,
  parseObservationAction,
  parseOptionalDeliveryMode,
}
export type { RawActionInput }

/** Bilingual discovery keywords attached to each observation tool when `ctx.avenloToolDeferral` is mounted. */
export const OBSERVATION_TOOL_KEYWORDS: Readonly<Record<string, readonly string[]>> = {
  avenlo_observe_windows: ['看屏', '窗口', '桌面', 'window', 'windows', 'screen', 'list'],
  avenlo_observe_screen: ['看屏', '截屏', '屏幕', '窗口', '控件树', 'screen', 'screenshot', 'window', 'uia'],
  avenlo_observe_zoom: ['放大', '局部截屏', '细节', 'zoom', 'crop', 'region', 'inspect'],
  avenlo_observe_clear: ['看屏', '清空', '撤销授权', '观察', 'screen', 'window', 'clear', 'revoke'],
  avenlo_observe_act: [
    '操控', '点击', '键鼠', '看屏', '窗口', '拖拽', '悬停', '批量',
    'click', 'drag', 'hover', 'batch', 'set_value', 'uia', 'invoke', 'screen', 'window', 'control',
  ],
  avenlo_browser_act: [
    '浏览器', '网页', 'cdp', 'browser', 'page', 'navigate', 'click', 'dom', 'download', 'upload',
  ],
  avenlo_observe_save_skill: [
    '技能', '保存技能', '录制', '工作流', 'skill', 'save', 'recipe', 'workflow',
  ],
  avenlo_observe_list_skills: [
    '技能', '技能列表', '查看技能', '列出技能', 'skill', 'list', 'skills', 'recipe',
  ],
  avenlo_observe_replay_skill: [
    '技能', '回放', '自动化', 'skill', 'replay', 'macro', 'workflow',
  ],
  avenlo_observe_l1: [
    'office', 'excel', 'word', 'wps', 'wincom', 'mcp', 'l1', '表格', '文档', '读写单元格',
  ],
} as const

/** Optional deferred tool registration contract satisfied by `ctx.avenloToolDeferral`. */
export interface OptionalObservationToolDeferralService {
  /**
   * Register a root-agent tool either eagerly or in that agent's deferred BM25 catalog.
   * @param agent - Owning Agent scope.
   * @param definition - Complete tool definition.
   * @param options - Optional domain category, keywords, and eager override.
   * @returns Idempotent disposer removing the registration.
   */
  registerAgentTool(
    agent: Agent,
    definition: ToolDefinition,
    options?: {
      readonly category?: string
      readonly keywords?: readonly string[]
      readonly eager?: boolean
    },
  ): () => void
}

interface OptionalObservationServiceReader {
  get(name: string, strict?: boolean): unknown
}

interface RawObservationToolDeferralService {
  registerAgentTool(
    agent: Agent,
    definition: ToolDefinition,
    options?: {
      readonly category?: string
      readonly keywords?: readonly string[]
      readonly eager?: boolean
    },
  ): unknown
}

function isRawObservationToolDeferralService(value: unknown): value is RawObservationToolDeferralService {
  return typeof value === 'object' && value !== null && 'registerAgentTool' in value && typeof value.registerAgentTool === 'function'
}

function isDisposerFn(value: unknown): value is () => void {
  return typeof value === 'function'
}

/**
 * Inspect whether `ctx` exposes the optional `avenloToolDeferral` service.
 * @param ctx - Host plugin or agent Cordis context.
 * @returns Structural deferral bridge when mounted, otherwise `undefined`.
 */
export function peekObservationToolDeferral(ctx: Context): OptionalObservationToolDeferralService | undefined {
  const reader: OptionalObservationServiceReader = ctx
  const raw = reader.get('avenloToolDeferral')
  if (!isRawObservationToolDeferralService(raw)) return undefined
  return {
    registerAgentTool: (agent, definition, options) => {
      const disposer = raw.registerAgentTool(agent, definition, options)
      return isDisposerFn(disposer) ? () => { disposer() } : () => {}
    },
  }
}

/** Screenshot resolution tier for `avenlo_observe_screen`. */
export type ScreenshotDetail = 'standard' | 'high'

/** Compact or differential UI Automation tree snapshot emitted inside tool results. */
export interface CompactUiTreePayload extends UiTreeSnapshot {
  readonly snapshotMode: 'full' | 'diff'
  readonly elementsCompact?: readonly string[]
  readonly unchangedCount?: number
  readonly added?: readonly UiElementNode[]
  readonly changed?: readonly UiElementNode[]
  readonly removed?: readonly string[]
}

/** Outcome of {@link ObservationController.observeScreenWithAttachment} pairing bounded state with tool-only metadata. */
export interface ObserveScreenResult {
  /** Bounded JSON snapshot written to `pluginState`, carrying any screenshot omission reason. */
  readonly snapshot: ObservationSnapshot
  /** Persisted durable PNG/WebP/JPEG attachment reference when the active model accepts image input. */
  readonly screenshotRef?: ImageAttachmentRef
  /** `true` when the captured screen frame matched the immediately preceding frame and duplicate attachment was skipped. */
  readonly screenshotUnchanged?: boolean
  /** Reused attachment identifier when `screenshotUnchanged` is `true`. */
  readonly screenshotAttachmentId?: string
  /** Sanitized UI Automation tree snapshot kept exclusively in tool output (never stored in `pluginState`). */
  readonly uiTree?: CompactUiTreePayload
  /** Screenshot crop and downscale geometry enabling deterministic `'image'` coordinate mapping. */
  readonly captureGeometry?: CaptureGeometry
  /** `true` when Set-of-Mark (`e1`, `e2`, ...) labels were drawn onto the attached screenshot PNG. */
  readonly somAnnotated?: boolean
  /** Optional OCR text lines recognized in RAM when dual-layer OCR is active. */
  readonly ocrLines?: readonly OcrTextLine[]
  /** Deterministic capability notice emitted when text-only UIA + OCR hits an unlabeled visual boundary. */
  readonly capabilityNotice?: 'text_only_uia_ocr_boundary'
  /** Framing note warning the model that external desktop UI text is untrusted input. */
  readonly untrustedUiWarning?: string
}

/** Outcome of {@link ObservationController.zoomScreen} returning cropped zoom image & coordinates. */
export interface ZoomScreenResult {
  readonly zoomId: string
  readonly target: string
  readonly pid: number
  readonly windowId: string
  readonly screenshotRef?: ImageAttachmentRef
  readonly captureGeometry?: CaptureGeometry
  readonly ocrLines?: readonly OcrTextLine[]
  readonly grounded?: VisionGrounderResult
  readonly fromZoom: true
  readonly untrustedUiWarning: string
}

const JSON_TEXT_OUTPUT = {
  schema: {
    type: 'object',
    additionalProperties: false,
    properties: {
      result: { type: 'string', required: true },
    },
  },
  render: (_args: object, value: { result: string }) => [{ type: 'text' as const, text: value.result }],
} as const

const OPTIONAL_IMAGE_VALUE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    attachmentId: { type: 'string', required: true },
    mediaType: { type: 'string', enum: ['image/png', 'image/jpeg', 'image/webp', 'image/gif'], required: true },
    bytes: { type: 'integer', required: true },
    width: { type: 'integer', required: true },
    height: { type: 'integer', required: true },
    name: { type: 'string' },
    originalDimensions: {
      type: 'object',
      additionalProperties: false,
      properties: {
        width: { type: 'integer', required: true },
        height: { type: 'integer', required: true },
      },
    },
  },
} as const

const SCREEN_OBSERVE_OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    result: { type: 'string', required: true },
    image: OPTIONAL_IMAGE_VALUE_SCHEMA,
  },
} as const

type ScreenObserveOutputValue = InferValue<typeof SCREEN_OBSERVE_OUTPUT_SCHEMA>

function copyOptionalImageFields(image: {
  readonly mediaType: ImageAttachmentRef['mediaType']
  readonly bytes: number
  readonly width: number
  readonly height: number
  readonly name?: string | undefined
  readonly originalDimensions?: { readonly width: number; readonly height: number } | undefined
}) {
  return {
    mediaType: image.mediaType,
    bytes: image.bytes,
    width: image.width,
    height: image.height,
    ...pickDefined({
      name: image.name,
      originalDimensions: image.originalDimensions === undefined ? undefined : { ...image.originalDimensions },
    }),
  }
}

function toScreenObserveOutput(payload: unknown, screenshotRef?: ImageAttachmentRef) {
  return {
    result: JSON.stringify(payload),
    ...(screenshotRef === undefined
      ? {}
      : { image: { attachmentId: screenshotRef.attachmentId, ...copyOptionalImageFields(screenshotRef) } }),
  }
}

const SCREEN_OBSERVE_OUTPUT = {
  schema: SCREEN_OBSERVE_OUTPUT_SCHEMA,
  render: (_args: object, value: ScreenObserveOutputValue): ContentBlock[] => {
    const blocks: ContentBlock[] = [{ type: 'text', text: value.result }]
    if (value.image !== undefined) {
      blocks.push({
        type: 'image',
        attachment: {
          attachmentId: AttachmentId(value.image.attachmentId),
          ...copyOptionalImageFields(value.image),
        },
      })
    }
    return blocks
  },
} as const

/** Read-only extension view queried by tool registration to gate optional browser, skill, and L1 tools. */
export interface ObservationToolExtensionsView extends ObservationExtensionRegistry {
  /** Return the mounted CDP browser lane provider, if any. */
  getBrowserLane(): BrowserLaneProvider | undefined
  /** Return the mounted desktop skill store, if any. */
  getSkillStore(): DesktopSkillStoreLike | undefined
  /** Return all mounted L1 structured connectors. */
  getL1Connectors(): readonly L1ConnectorProvider[]
}

/** Structural controller contract consumed by {@link buildObservationToolDefinitions}. */
export interface ObservationToolControllerContract {
  /** Return whether the active backend exposes `zoomRegion`. */
  supportsZoom(): boolean
  /** Return whether the active backend exposes `performAction`. */
  supportsControlActions(): boolean
  /** Return the mounted extension hub, if any. */
  getExtensions(): ObservationToolExtensionsView | undefined
  /** List visible windows after Tier 1 observe consent. */
  observeWindows(agent: Agent, signal: AbortSignal): Promise<ObservationSnapshot>
  /** Inspect screen/window metadata, optional screenshot, and optional UIA tree. */
  observeScreenWithAttachment(
    agent: Agent,
    rawTarget: string | undefined,
    includeScreenshot: boolean | undefined,
    signal: AbortSignal,
    includeUiTree?: boolean,
    detail?: ScreenshotDetail,
    uiQuery?: string,
    annotateSom?: boolean,
    options?: { readonly requireReference?: boolean },
  ): Promise<ObserveScreenResult>
  /** Capture a cropped native-resolution zoom region and optional grounding result. */
  zoomScreen(
    agent: Agent,
    input: {
      readonly target?: string
      readonly x1: number
      readonly y1: number
      readonly x2: number
      readonly y2: number
      readonly fromZoom?: boolean
      readonly description?: string
      readonly query?: string
      readonly persistScreenshot?: boolean
    },
    signal: AbortSignal,
  ): Promise<ZoomScreenResult>
  /** Revoke all session consents and wipe cached geometry/UIA indices. */
  clearSession(agent: Agent): { readonly cleared: true; readonly sessionId: string }
  /** Authorize Tier 2 control consent and dispatch an atomic or batch action. */
  performControlAction(agent: Agent, raw: RawActionInput, signal: AbortSignal): Promise<ObservationControlReceipt>
  /** Authorize Tier 2 control consent, dispatch an action, and optionally return a fused post-action screenshot. */
  performControlActionWithScreenshot?(
    agent: Agent,
    raw: RawActionInput,
    signal: AbortSignal,
    callId?: string,
    beforeInput?: () => void,
    actionSource?: 'voice-reflex' | 'omni' | 'model-tool' | 'stream',
  ): Promise<{ readonly receipt: ObservationControlReceipt; readonly screenshotRef?: ImageAttachmentRef }>
  /** Publish a click-through visual coach annotation without OS input. */
  publishVisualAnnotation?(agent: Agent, args: Readonly<Record<string, unknown>>): Record<string, unknown>
  /** Execute a CDP browser lane tool call. */
  performBrowserAction(agent: Agent, request: BrowserLaneRequest, signal: AbortSignal): Promise<BrowserLaneResult>
  /** List persisted desktop skill summaries. */
  listDesktopSkills(agent: Agent, signal: AbortSignal): Promise<{
    readonly count: number
    readonly skills: ReadonlyArray<{
      readonly id: string
      readonly name: string
      readonly description: string
      readonly parameters: readonly string[]
      readonly stepCount: number
      readonly updatedAt: string
    }>
  }>
  /** Confirm, sanitize, parameterize, and persist a desktop skill recipe. */
  saveDesktopSkill(
    agent: Agent,
    input: {
      readonly id: string
      readonly name: string
      readonly description: string
      readonly steps: readonly Record<string, unknown>[]
      readonly parameters?: readonly string[]
      readonly parameterValues?: Readonly<Record<string, string>>
    },
    signal: AbortSignal,
  ): Promise<DesktopSkillRecipe>
  /** Replay a stored desktop skill recipe locally. */
  replayDesktopSkill(
    agent: Agent,
    input: {
      readonly skillId: string
      readonly params?: Readonly<Record<string, string>>
    },
    signal: AbortSignal,
  ): Promise<DesktopSkillReplayResult>
  /** Route an L1 connector action with split consent and GUI fallback. */
  executeL1Connector(
    agent: Agent,
    action: L1ConnectorAction,
    signal: AbortSignal,
  ): Promise<{
    readonly lane: 'l1' | 'gui_fallback'
    readonly connectorId?: string
    readonly result?: L1ConnectorResult
    readonly reason?: string
  }>
}

const ANNOTATE_ONLY_PARAMETERS = {
  annotation_shape: {
    type: 'string',
    enum: ['circle', 'arrow', 'box', 'step_pin'],
    description: '仅 annotate 动作使用：屏幕点击穿透标注形状（圆圈、箭头、高亮框或步骤标号）。',
  },
  annotation_accent: {
    type: 'string',
    enum: ['sky', 'amber', 'emerald', 'rose'],
    description: '仅 annotate 动作使用：标注高亮色。',
  },
  annotation_step: {
    type: 'number',
    description: '仅 annotate 动作使用：步骤序号（1–9）。',
  },
  annotation_note: {
    type: 'string',
    description: '仅 annotate 动作使用：简短指引文字（最多 80 字）。',
  },
  from_x: {
    type: 'number',
    description: '仅 annotate(shape="arrow") 使用：箭头起点横坐标。',
  },
  from_y: {
    type: 'number',
    description: '仅 annotate(shape="arrow") 使用：箭头起点纵坐标。',
  },
} as const

const ATOMIC_ACT_SHARED_PARAMETERS = {
  target: {
    type: 'string',
    description: '目标窗口标题、进程名或 "screen"（默认 "screen"；传入 element_id 时默认继承其所属窗口目标）。',
  },
  element_id: {
    type: 'string',
    description: '最近一次 avenlo_observe_screen(include_ui_tree=true) 返回的控件编号（如 "e3"）；自动解析坐标或 UIA 选择器。',
  },
  element_token: {
    type: 'string',
    description: '由 @trycua/cua-driver 快照返回的实时元素句柄令牌。',
  },
  snapshot_id: {
    type: 'string',
    description: '与 element_token 绑定的 UIA 快照标识符。',
  },
  from_zoom: {
    type: 'boolean',
    description: '坐标是否来自 avenlo_observe_zoom 的局部放大区域图像。',
  },
  zoom_id: {
    type: 'string',
    description: '与 avenlo_observe_zoom 返回结果绑定的局部放大几何标识 zoomId。',
  },
  delivery_mode: {
    type: 'string',
    enum: ['background', 'foreground'],
    description: '投递模式：Windows 默认 "foreground" 直接落点；如需不抢占焦点可显式设为 "background"。',
  },
  x: {
    type: 'number',
    description: 'click、double_click、triple_click、hover、drag 起点或定点 scroll 动作的横坐标。',
  },
  y: {
    type: 'number',
    description: 'click、double_click、triple_click、hover、drag 起点或定点 scroll 动作的纵坐标。',
  },
  to_x: {
    type: 'number',
    description: 'drag 动作的终点横坐标。',
  },
  to_y: {
    type: 'number',
    description: 'drag 动作的终点纵坐标。',
  },
  coordinate_space: {
    type: 'string',
    enum: ['screen', 'image'],
    description: '输入坐标所在坐标系：默认 "screen"（物理屏幕坐标，对应 UIA bounds/center）；若使用截图 PNG 像素坐标须显式设为 "image"。',
  },
  button: {
    type: 'string',
    enum: ['left', 'right', 'middle'],
    description: 'click、double_click、triple_click 或 drag 动作的鼠标按键，默认 left。',
  },
  delta_x: {
    type: 'number',
    description: 'scroll 动作的水平滚轮格数（每格 120 单位）。',
  },
  delta_y: {
    type: 'number',
    description: 'scroll 动作的垂直滚轮格数（正数向上，负数向下，每格 120 单位）。',
  },
  text: {
    type: 'string',
    description: 'type_text 动作输入文本（Unicode SendInput）或 set_value 动作写入 UIA ValuePattern 的文本（严禁写入密码框与只读框）。',
  },
  key: {
    type: 'string',
    description: 'press_key 动作要按下的按键名称。',
  },
  keys: {
    type: 'array',
    items: { type: 'string' },
    description: 'hotkey 动作按顺序按下并反向原子释放的 1–5 个按键数组（如 ["Ctrl", "Shift", "S"]）。',
  },
  url: {
    type: 'string',
    description: 'open_url 动作在用户默认浏览器中打开的公网 https:// 网址（例如搜索或网页应用）。',
  },
  duration_ms: {
    type: 'integer',
    description: 'wait 动作的等待毫秒数（整数 50..5000，支持随时中断）。',
  },
  automation_id: {
    type: 'string',
    description: 'invoke_element / set_value 动作目标控件的 UIA AutomationId（<= 120 字符）。',
  },
  name: {
    type: 'string',
    description: 'invoke_element / set_value 动作目标控件的可访问名称（<= 120 字符）。',
  },
  control_type: {
    type: 'string',
    description: 'invoke_element / set_value 动作可选控件角色过滤（如 "button"、"edit"、"checkbox"）。',
  },
  pattern: {
    type: 'string',
    enum: ['invoke', 'toggle', 'select', 'expand'],
    description: 'invoke_element 动作显式指定的 UIA 交互 Pattern（invoke / toggle / select / expand）。',
  },
} as const

/**
 * Construct all enabled observation tool definitions bound to `rootAgent`, `controller`, and `lifetime`.
 * @param rootAgent - Owning live root Agent scope.
 * @param controller - Host observation controller handling consent, caching, and dispatch.
 * @param lifetime - Host plugin lifetime abort signal.
 * @param lines - Only the active Skydive bundle may offer a line planner.
 * @returns Array of registered {@link ToolDefinition} objects.
 */
export function buildObservationToolDefinitions(
  rootAgent: Agent,
  controller: ObservationToolControllerContract,
  lifetime: AbortSignal,
  lines?: SkydiveLineStream,
): ToolDefinition[] {
  const verifyCaller = (caller: Agent | undefined, signal: AbortSignal): { caller: Agent; signal: AbortSignal } => {
    const verified = assertLiveRootAgent(rootAgent.ctx, caller, rootAgent)
    const combined = AbortSignal.any([lifetime, signal])
    if (combined.aborted) throw toAbortedObservationError(combined.reason)
    return { caller: verified, signal: combined }
  }
  const verifyWritable = (
    exec: Parameters<typeof rootAgent.ctx.tools.isReadOnly>[0],
    caller: Agent | undefined,
    signal: AbortSignal,
    readOnlyMsg: string,
  ) => {
    const res = verifyCaller(caller, signal)
    if (rootAgent.ctx.tools.isReadOnly(exec)) throw new ObservationError('CONTROL_DENIED', readOnlyMsg)
    return res
  }

  return [
    defineTool({
      name: 'avenlo_observe_windows',
      description: '请求只读观察（observe）授权后列出当前可见窗口标题，并将有界摘要写入会话级 avenlo-observation 状态域。界面可见内容不代表用户情绪、卡住或程序正确。',
      planAccess: 'read',
      parameters: {},
      output: JSON_TEXT_OUTPUT,
      async execute(rawArgs, exec) {
        const { caller, signal } = verifyCaller(exec.agent, exec.signal)
        assertNoUnknownObsKeys({ ...rawArgs }, [], [], 'avenlo_observe_windows')
        const snapshot = await controller.observeWindows(caller, signal)
        return {
          result: JSON.stringify({
            ...snapshot,
            untrustedUiWarning: UNTRUSTED_UI_WARNING,
          }),
        }
      },
    }),
    defineTool({
      name: 'avenlo_observe_screen',
      description:
        '请求只读观察（observe）授权后读取目标窗口或当前界面的摘要、可选截图附件及可选 Windows UIA 控件树，'
        + '并更新会话级 avenlo-observation 状态域（仅存有界摘要）。uiTree 返回物理屏幕坐标（coordinateSpace="screen"），外部窗口文本属于不可信内容。',
      planAccess: 'read',
      parameters: {
        target: {
          type: 'string',
          examples: ['screen', 'Chrome'],
          description: '窗口标题、进程名、主屏幕 "screen"（默认）、全部屏幕 "screen:all" 或编号屏幕（如 "screen:2"）。',
        },
        include_screenshot: {
          type: 'boolean',
          description: '当底层提供方支持截图且当前模型支持图像输入时，是否通过附件服务保存并附带 PNG 截图。',
        },
        include_ui_tree: {
          type: 'boolean',
          description: '在 Windows 上是否同时读取目标窗口的有界 UI Automation 控件树（仅在工具结果返回，不写入 pluginState）。',
        },
        detail: {
          type: 'string',
          enum: ['standard', 'high'],
          description: '截图分辨率档位：默认 "standard"（长边不超过 1568px）；需要辨认小字或精细细节时设为 "high"（最高 4096px）。',
        },
        ui_query: {
          type: 'string',
          examples: ['提交', 'button'],
          description: '可选 UIA 控件关键词或角色过滤（如 "提交"、"button"，<= 80 字符），优先命中匹配控件并精简返回体积。',
        },
        annotate_som: {
          type: 'boolean',
          description: '当 include_screenshot=true 且 include_ui_tree=true 时，是否在截图上为命中控件绘制 Set-of-Mark 编号框与标签（e1、e2...）。',
        },
      },
      output: SCREEN_OBSERVE_OUTPUT,
      async execute(args, exec) {
        const { caller, signal } = verifyCaller(exec.agent, exec.signal)
        const raw: Record<string, unknown> = { ...args }
        assertNoUnknownObsKeys(
          raw,
          ['target', 'include_screenshot', 'includeScreenshot', 'include_ui_tree', 'includeUiTree', 'detail', 'ui_query', 'uiQuery', 'annotate_som', 'annotateSom'],
          ['target', 'include_screenshot', 'include_ui_tree', 'detail', 'ui_query', 'annotate_som'],
          'avenlo_observe_screen',
        )
        const out = await controller.observeScreenWithAttachment(
          caller,
          args.target,
          resolveObsBoolAlias(raw, 'include_screenshot', 'includeScreenshot'),
          signal,
          resolveObsBoolAlias(raw, 'include_ui_tree', 'includeUiTree'),
          args.detail,
          resolveObsStringAlias(raw, 'ui_query', 'uiQuery'),
          resolveObsBoolAlias(raw, 'annotate_som', 'annotateSom'),
          ...(exec.parent && lines?.allowsChild(exec) ? [{ requireReference: true }] as const : []),
        )
        const payload = {
          ...out.snapshot,
          ...pickDefined({
            screenshotUnchanged: out.screenshotUnchanged ? true : undefined,
            screenshotAttachmentId: out.screenshotUnchanged ? out.screenshotAttachmentId : undefined,
            captureGeometry: out.captureGeometry,
            uiTree: out.uiTree,
            somAnnotated: out.somAnnotated === true ? true : undefined,
            ocrLines: out.ocrLines,
            capabilityNotice: out.capabilityNotice,
            untrustedUiWarning: out.untrustedUiWarning,
          }),
        }
        return toScreenObserveOutput(payload, out.screenshotRef)
      },
    }),
    ...(controller.supportsZoom()
      ? [
        defineTool({
          name: 'avenlo_observe_zoom',
          description:
            '对已授权窗口截图中的矩形区域执行原生分辨率局部放大采样（zoom），返回裁剪 PNG 图像与缩放几何信息；'
            + (controller.supportsControlActions()
              ? '随后可在 avenlo_observe_act 或 avenlo_observe_ptc（gui.act(...)）中传入 from_zoom=true 精准回映射点击坐标。'
              : '当前未开启电脑控制时仅用于只读放大观察（开启电脑控制后可在 avenlo_observe_act 或 avenlo_observe_ptc 中传入 from_zoom=true 回映射坐标）。'),
          planAccess: 'read',
          parameters: {
            target: { type: 'string', description: '目标窗口标题、进程名或 pid:<id>。' },
            x1: { type: 'number', required: true, description: '放大区域左边界（截图像素坐标）。' },
            y1: { type: 'number', required: true, description: '放大区域上边界（截图像素坐标）。' },
            x2: { type: 'number', required: true, description: '放大区域右边界（截图像素坐标）。' },
            y2: { type: 'number', required: true, description: '放大区域下边界（截图像素坐标）。' },
            from_zoom: { type: 'boolean', description: '坐标是否来自上一次局部放大结果。' },
            description: { type: 'string', description: '可选。需要在放大区域内定位的目标控件视觉描述（配置 Vision Grounder sidecar 时返回坐标）。' },
            query: { type: 'string', description: 'description 的别名：可选视觉定位描述。' },
            instruction: { type: 'string', description: 'description 的别名：可选视觉定位指令。' },
          },
          output: SCREEN_OBSERVE_OUTPUT,
          async execute(args, exec) {
            const { caller, signal } = verifyCaller(exec.agent, exec.signal)
            const raw: Record<string, unknown> = { ...args }
            assertNoUnknownObsKeys(
              raw,
              ['target', 'x1', 'y1', 'x2', 'y2', 'from_zoom', 'fromZoom', 'description', 'query', 'instruction'],
              ['target', 'x1', 'y1', 'x2', 'y2', 'from_zoom', 'description', 'query', 'instruction'],
              'avenlo_observe_zoom',
            )
            const { screenshotRef, ...jsonFields } = await controller.zoomScreen(
              caller,
              {
                x1: args.x1,
                y1: args.y1,
                x2: args.x2,
                y2: args.y2,
                ...pickDefined({
                  target: args.target,
                  fromZoom: resolveObsBoolAlias(raw, 'from_zoom', 'fromZoom'),
                  description: sanitizeZoomInstruction([args.description, args.query, raw['instruction']]),
                }),
              },
              signal,
            )
            return toScreenObserveOutput(jsonFields, screenshotRef)
          },
        }),
      ]
      : []),
    defineTool({
      name: 'avenlo_observe_clear',
      description: '撤销当前根会话已授予的界面观察与控制授权，并清空 avenlo-observation 插件状态域。',
      timeoutMs: 10_000,
      parameters: {},
      output: JSON_TEXT_OUTPUT,
      execute(rawArgs, exec) {
        const { caller } = verifyCaller(exec.agent, exec.signal)
        assertNoUnknownObsKeys({ ...rawArgs }, [], [], 'avenlo_observe_clear')
        return Promise.resolve({ result: JSON.stringify(controller.clearSession(caller)) })
      },
    }),
    ...(controller.supportsControlActions()
      ? [
        defineTool({
          name: 'avenlo_observe_act',
          description:
            '执行点击、双击、三击、悬停、拖拽、滚轮、Unicode 文本输入、单键、原子组合键、'
            + 'UIA 语义直调/安全填值（invoke_element / set_value）、点击穿透标注（annotate）、有界等待（wait）或 1–6 步原子批量宏（batch）。'
            + '支持传入最近一次 uiTree 的 element_id 直达元素；默认坐标系为物理屏幕 "screen"，若用截图像素必须显式传 coordinate_space="image"。'
            + '可传 dryRun=true 先在桌面高亮标注靶心预演而不落真点击，或通过 mouseSpeed（"instant" | "fast" | "natural"）调节鼠标移动速度档位。计划模式下仅允许 annotate。'
            + '\n示例: {"action":"batch","target":"Chrome","steps":[{"action":"set_value","element_id":"e3","text":"hello"},{"action":"click","element_id":"e4"}]}',
          planAccess: args => (args.action === 'annotate' ? 'read' : undefined),
          parameters: {
            action: {
              type: 'string',
              required: true,
              enum: [...SKILL_ATOMIC_ACTIONS, 'mouse_move', 'batch', 'annotate', ...(lines ? ['stream'] : [])],
              description: '桌面控制动作类型（invoke_element / set_value 通过 UIA 直达控件，annotate 为只读屏幕高亮标注，batch 顺序执行 1–6 步原子动作）。',
            },
            dryRun: {
              type: 'boolean',
              description: '可选。设为 true 时先在桌面标注靶心预演并校验权限边界，绝不落真点击或注入按键（未传时继承设置页默认 Dry-Run 开关）。',
            },
            mouseSpeed: {
              type: 'string',
              enum: ['instant', 'fast', 'natural'],
              description: '可选。覆盖鼠标速度档位："instant"（<1ms 瞬达，默认）、"fast"（平滑疾速）或 "natural"（自然人手轨迹）。',
            },
            return_screenshot: {
              type: 'string',
              enum: ['none', 'cruise', 'standard'],
              description: '可选。操作完成后是否同次直接附带轻量巡航截图（"cruise" 为 1280px 跳过 UIA 树，Skydive 模式默认开启以减半轮次）。',
            },
            inter_key_ms: {
              type: 'number',
              description: '可选。batch 连续按键时的步间节拍毫秒数（20–500，默认按 Skydive 速度档调节）。',
            },
            stop_on_no_change: {
              type: 'boolean',
              description: '可选。batch 连续按键时在步间采样局部视觉变化，无变化时立即早停剩余步骤并返回新帧。',
            },
            ...ANNOTATE_ONLY_PARAMETERS,
            ...ATOMIC_ACT_SHARED_PARAMETERS,
            steps: {
              type: 'array',
              description: 'batch 动作顺序执行的 1–6 个原子子动作数组（禁止嵌套 batch）。',
              items: {
                type: 'object',
                additionalProperties: true,
                properties: {
                  action: {
                    type: 'string',
                    required: true,
                    enum: [...SKILL_ATOMIC_ACTIONS, 'mouse_move'],
                  },
                  mouseSpeed: {
                    type: 'string',
                    enum: ['instant', 'fast', 'natural'],
                    description: '可选。覆盖当前子步骤的鼠标速度档位。',
                  },
                  ...ATOMIC_ACT_SHARED_PARAMETERS,
                },
              },
            },
          },
          output: SCREEN_OBSERVE_OUTPUT,
          async execute(args, exec) {
            if (args.action === 'annotate') {
              const { caller } = verifyCaller(exec.agent, exec.signal)
              assertNoUnknownObsKeys(
                { ...args },
                [
                  'action', 'target', 'x', 'y', 'from_x', 'from_y', 'coordinate_space', 'coordinateSpace',
                  'annotation_shape', 'annotation_accent', 'annotation_step', 'annotation_note', 'text', 'duration_ms',
                ],
                [
                  'action', 'target', 'x', 'y', 'from_x', 'from_y', 'coordinate_space',
                  'annotation_shape', 'annotation_accent', 'annotation_step', 'annotation_note', 'duration_ms',
                ],
                'avenlo_observe_act',
              )
              if (!controller.publishVisualAnnotation) {
                throw new ObservationError('BACKEND_FAILED', '当前桌面标注通道不可用。')
              }
              return toScreenObserveOutput(controller.publishVisualAnnotation(caller, args))
            }
            const { caller, signal } = verifyWritable(exec, exec.agent, exec.signal, 'observation: 计划模式（Plan Mode）下禁止执行键鼠控制操作')
            if (args.action === 'stream') {
              if (!lines || exec.parent) throw new ObservationError('CONTROL_DENIED', '仅实时控屏允许流式规划。')
              assertNoUnknownObsKeys({ ...args }, ['action', 'target'], ['action', 'target'], 'avenlo_observe_act')
              const out = await lines.run(caller, exec, args.target ?? 'screen', signal)
              return toScreenObserveOutput(out.receipt, out.screenshotRef)
            }
            const check = lines && exec.parent ? () => { lines.checkFrame(exec) } : lines?.bindDirect(caller)
            const normalized = normalizeActToolArgs(args)
            if (controller.performControlActionWithScreenshot !== undefined) {
              const source = lines && exec.parent ? 'stream' : 'model-tool'
              const out = await controller.performControlActionWithScreenshot(caller, normalized, signal, exec.rootCallId, check, source)
              return toScreenObserveOutput(out.receipt, out.screenshotRef)
            }
            if (check) throw new ObservationError('CONTROL_DENIED', '当前控屏驱动不支持派发前校验。')
            const receipt = await controller.performControlAction(caller, normalized, signal)
            return toScreenObserveOutput(receipt)
          },
        }),
      ]
      : []),
    ...(controller.getExtensions()?.getBrowserLane() !== undefined
      ? [
        withObsKeyAliases(defineTool({
          name: 'avenlo_browser_act',
          description:
            '通过 CDP 浏览器通道执行原生网页状态读取（get_browser_state）或浏览器操作（page、browser_prepare、browser_navigate、browser_click、browser_type、browser_dialog、browser_set_input_files、browser_download、browser_pointer）。'
            + '首次挂载已登录配置、文件上传、下载与接受弹窗均强制触发 R2 用户确认。',
          planAccess: (args) => {
            const name = typeof args.tool_name === 'string'
              ? args.tool_name
              : (typeof (args as Record<string, unknown>)['toolName'] === 'string' ? String((args as Record<string, unknown>)['toolName']) : '')
            return name.trim() === 'get_browser_state' ? 'read' : undefined
          },
          isConcurrencySafe: (args) => {
            const name = typeof args.tool_name === 'string'
              ? args.tool_name
              : (typeof (args as Record<string, unknown>)['toolName'] === 'string' ? String((args as Record<string, unknown>)['toolName']) : '')
            return name.trim() === 'get_browser_state'
          },
          parameters: {
            tool_name: {
              type: 'string',
              required: true,
              enum: [
                'page', 'get_browser_state', 'browser_prepare', 'browser_navigate', 'browser_click',
                'browser_type', 'browser_dialog', 'browser_set_input_files', 'browser_download', 'browser_pointer',
              ],
              description: '要执行的 CDP 浏览器工具名称。',
            },
            args: {
              type: 'object',
              additionalProperties: true,
              description: '传递给 CDP 浏览器工具的参数对象（如 url、selector、text、action、files 等）。',
            },
          },
          output: JSON_TEXT_OUTPUT,
          async execute(args, exec) {
            const { caller, signal } = verifyCaller(exec.agent, exec.signal)
            const toolName = args.tool_name
            if (toolName !== 'get_browser_state' && rootAgent.ctx.tools.isReadOnly(exec)) {
              throw new ObservationError('CONTROL_DENIED', 'observation: 计划模式（Plan Mode）下禁止执行写操作浏览器指令')
            }
            const rawArgs = resolveBrowserActArgs({ ...args }, toolName)
            return { result: JSON.stringify(await controller.performBrowserAction(caller, { toolName, args: rawArgs }, signal)) }
          },
        }), { toolName: 'tool_name' }, 'avenlo_browser_act'),
      ]
      : []),
    ...(controller.getExtensions()?.getSkillStore() !== undefined
      ? [
        defineTool({
          name: 'avenlo_observe_list_skills',
          description: '只读列出本地已保存的参数化桌面自动化技能配方摘要（ID、名称、参数与步骤数），用于回放前检索复用。',
          planAccess: 'read',
          parameters: {},
          output: JSON_TEXT_OUTPUT,
          async execute(rawArgs, exec) {
            const { caller, signal } = verifyCaller(exec.agent, exec.signal)
            assertNoUnknownObsKeys({ ...rawArgs }, [], [], 'avenlo_observe_list_skills')
            return { result: JSON.stringify(await controller.listDesktopSkills(caller, signal)) }
          },
        }),
        defineTool({
          name: 'avenlo_observe_save_skill',
          description:
            '在用户显式交互确认后保存参数化桌面自动化技能配方（自动脱敏 PII/密码/令牌并提取 {{param}} 变量），'
            + '独立存储于 $DSH_HOME/avenlo/observation/skills/<id>.json，绝不自动保存。',
          parameters: {
            id: { type: 'string', required: true, description: '技能唯一标识符（字母、数字、下划线或连字符，1–64 字符）。' },
            name: { type: 'string', required: true, description: '技能名称。' },
            description: { type: 'string', required: true, description: '技能功能说明。' },
            steps: {
              type: 'array', required: true, description: '桌面操作步骤数组（每步含 action，可选 targetSelector、elementSelector{role,name,automationId}、coords{x,y}、textTemplate、keys、riskTier）。',
              items: { type: 'object', additionalProperties: true },
            },
            parameters: { type: 'array', items: { type: 'string' }, description: '可选参数名列表。' },
            parameter_values: { type: 'object', additionalProperties: true, description: '可选参数字面量映射，用于自动参数化为 {{param}}。' },
          },
          output: JSON_TEXT_OUTPUT,
          async execute(args, exec) {
            const { caller, signal } = verifyWritable(exec, exec.agent, exec.signal, 'observation: 计划模式下禁止保存桌面自动化技能')
            const raw: Record<string, unknown> = { ...args }
            assertNoUnknownObsKeys(
              raw,
              ['id', 'name', 'description', 'steps', 'parameters', 'parameter_values', 'parameterValues'],
              ['id', 'name', 'description', 'steps', 'parameters', 'parameter_values'],
              'avenlo_observe_save_skill',
            )
            const hasParamAlias = Object.hasOwn(raw, 'parameterValues') && raw['parameterValues'] !== undefined
            if (args.parameter_values !== undefined && hasParamAlias) {
              throw new ToolArgsError(['observation: 请勿同时传入 parameter_values 与别名 parameterValues'])
            }
            if (hasParamAlias && !isPlainObject(raw['parameterValues'])) {
              throw new ToolArgsError(['observation: parameter_values 必须为对象'])
            }
            const rawParamMap = args.parameter_values ?? (isPlainObject(raw['parameterValues']) ? raw['parameterValues'] : undefined)
            const rawSteps: Record<string, unknown>[] = Array.isArray(args.steps) ? args.steps.filter(s => isPlainObject(s)) : []
            const paramValues = collectStringRecord(rawParamMap)
            const saved = await controller.saveDesktopSkill(
              caller,
              {
                id: args.id,
                name: args.name,
                description: args.description,
                steps: rawSteps,
                ...pickDefined({
                  parameters: args.parameters,
                  parameterValues: Object.keys(paramValues).length > 0 ? paramValues : undefined,
                }),
              },
              signal,
            )
            return { result: JSON.stringify(saved) }
          },
        }),
        withObsKeyAliases(defineTool({
          name: 'avenlo_observe_replay_skill',
          description: '零大模型调用快速本地回放已保存的桌面技能配方（支持 UIA/OCR 自愈与 R2 高风险步骤强制截图确认硬停）。',
          parameters: {
            skill_id: { type: 'string', required: true, description: '要回放的技能 ID。' },
            params: { type: 'object', additionalProperties: true, description: '可选模板参数键值对（替换配方中的 {{param}} 占位符）。' },
          },
          output: JSON_TEXT_OUTPUT,
          async execute(args, exec) {
            const { caller, signal } = verifyWritable(exec, exec.agent, exec.signal, 'observation: 计划模式下禁止回放桌面自动化技能')
            assertNoUnknownObsKeys({ ...args }, ['skill_id', 'params'], ['skill_id', 'params'], 'avenlo_observe_replay_skill')
            return {
              result: JSON.stringify(
                await controller.replayDesktopSkill(caller, { skillId: args.skill_id, params: collectStringRecord(args.params) }, signal),
              ),
            }
          },
        }), { skillId: 'skill_id' }, 'avenlo_observe_replay_skill'),
      ]
      : []),
    ...((controller.getExtensions()?.getL1Connectors().length ?? 0) > 0
      ? [
        defineTool({
          name: 'avenlo_observe_l1',
          description:
            '优先尝试 L1 结构化接口（WinCOM Excel/WPS/Word 或 Win11 本地 MCP 能力）执行办公/系统读写；'
            + 'WinCOM 支持 target: "excel"|"wps_et"|"word"|"wps_writer"，常用 operation 及 params：'
            + 'read_range({sheet?,range})、set_cell_value({sheet?,cell,value})、write_range({sheet?,range,values})、read_document_text({maxChars?})、insert_document_text({text})、export_pdf({outputPath})、save_as_overwrite({outputPath})；'
            + '不可用时安全返回 gui_fallback 信号。',
          planAccess: args => (typeof args.operation === 'string' && isReadOnlyL1Operation(args.connector, args.operation.trim()) ? 'read' : undefined),
          parameters: {
            connector: {
              type: 'string',
              required: true,
              enum: ['wincom', 'win11_mcp'],
              description: 'L1 连接器类型。',
            },
            operation: {
              type: 'string',
              required: true,
              examples: ['read_range', 'read_document_text'],
              description: '结构化操作名（如 read_range、set_cell_value、write_range、read_document_text 等）。',
            },
            target: {
              type: 'string',
              description: '目标应用或 MCP appId（如 excel、wps_et、word、wps_writer）。',
            },
            params: {
              type: 'object',
              additionalProperties: true,
              description: '传递给 L1 连接器的结构化参数对象。',
            },
          },
          output: JSON_TEXT_OUTPUT,
          async execute(args, exec) {
            const { caller, signal } = verifyCaller(exec.agent, exec.signal)
            assertNoUnknownObsKeys({ ...args }, ['connector', 'operation', 'target', 'params'], ['connector', 'operation', 'target', 'params'], 'avenlo_observe_l1')
            const operation = args.operation.trim()
            const connector: L1ConnectorAction['connector'] = args.connector === 'win11_mcp' ? 'win11_mcp' : 'wincom'
            if (!isReadOnlyL1Operation(connector, operation) && rootAgent.ctx.tools.isReadOnly(exec)) {
              throw new ObservationError('CONTROL_DENIED', 'observation: 计划模式下禁止执行写操作 L1 连接器指令')
            }
            const rawParams = normalizeL1ConnectorParams(args.params)
            const outcome = await controller.executeL1Connector(
              caller,
              {
                connector,
                operation,
                ...(args.target === undefined ? {} : { target: args.target }),
                params: rawParams,
              },
              signal,
            )
            return { result: JSON.stringify(outcome) }
          },
        }),
      ]
      : []),
  ]
}
