/**
 * Observation tool schemas, parameter normalization, and action parsing utilities
 * for `@deepseek-ai/dsh-avenlo-observation`.
 */
import type { Agent } from '@deepseek-ai/dsh-agent'
import { AttachmentId } from '@deepseek-ai/dsh-attachment'
import type { ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import type {} from '@deepseek-ai/dsh-computer-use'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import { defineTool, ToolArgsError } from '@deepseek-ai/dsh-tools'
import type { InferValue, ParameterPropertySpec, ToolDefinition } from '@deepseek-ai/dsh-tools'
import { assertLiveRootAgent } from './consent.ts'
import { pickDefined } from './internal-utils.ts'
import { normalizeAnnotateArgs } from './skydive-annotations.ts'
import { isSkydiveReadOnly } from './skydive-policy.ts'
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
import { isObservationArgsError, ObservationError, toAbortedObservationError, UNTRUSTED_UI_WARNING } from './types.ts'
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
  schema: { type: 'object', additionalProperties: false, properties: { result: { type: 'string', required: true } } },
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
  type: 'object', additionalProperties: false, properties: { result: { type: 'string', required: true }, image: OPTIONAL_IMAGE_VALUE_SCHEMA },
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
    actionSource?: 'voice-reflex' | 'omni' | 'model-tool',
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
  annotation_shape: { type: 'string', enum: ['circle', 'arrow', 'box', 'step_pin'], description: '标注形状。' },
  annotation_accent: { type: 'string', enum: ['sky', 'amber', 'emerald', 'rose'], description: '标注高亮色。' },
  annotation_step: { type: 'number', description: '步骤序号（1–9）。' },
  annotation_note: { type: 'string', description: '指引文字（<=80字）。' },
  from_x: { type: 'number', description: 'arrow 起点 X。' },
  from_y: { type: 'number', description: 'arrow 起点 Y。' },
} as const

const PRESS_KEY_EXAMPLES: string[] = ['Enter', 'Escape', 'Tab', 'Space', 'PageDown', 'ArrowDown', 'F5']

const ATOMIC_ACT_SHARED_PARAMETERS = {
  target: { type: 'string', description: '目标窗口标题、进程名或 "screen"（默认）。' },
  element_id: { type: 'string', description: 'uiTree 控件编号（如 "e3"）。' },
  element_token: { type: 'string', description: 'cua-driver 实时元素令牌。' },
  snapshot_id: { type: 'string', description: 'element_token 对应的快照 ID。' },
  from_zoom: { type: 'boolean', description: '坐标是否来自 zoom 放大图。' },
  zoom_id: { type: 'string', description: 'zoom 返回的 zoomId。' },
  delivery_mode: { type: 'string', enum: ['background', 'foreground'], description: '投递模式：默认 "foreground"；不抢焦点用 "background"。' },
  x: { type: 'number', description: '操作横坐标。' },
  y: { type: 'number', description: '操作纵坐标。' },
  to_x: { type: 'number', description: 'drag 终点 X。' },
  to_y: { type: 'number', description: 'drag 终点 Y。' },
  coordinate_space: { type: 'string', enum: ['screen', 'image'], description: '默认 "screen"；截图像素传 "image"。' },
  button: { type: 'string', enum: ['left', 'right', 'middle'], description: '鼠标键，默认 left。' },
  delta_x: { type: 'number', description: '水平滚轮格数（每格 120）。' },
  delta_y: { type: 'number', description: '垂直滚轮格数（正上负下）。' },
  text: { type: 'string', description: 'type_text / set_value 文本。' },
  key: {
    type: 'string',
    examples: PRESS_KEY_EXAMPLES,
    description: '单键名（Enter/Escape/Tab/Space/PageUp/PageDown/Arrow*/F1–F16；组合键如 Ctrl+S 用 hotkey）。',
  },
  keys: { type: 'array', items: { type: 'string' }, description: 'hotkey 1–5 键数组（如 ["Ctrl","Shift","S"]）。' },
  url: { type: 'string', description: 'open_url 公网 https:// 网址。' },
  duration_ms: { type: 'integer', description: 'wait 毫秒数（50..5000）。' },
  automation_id: { type: 'string', description: 'UIA AutomationId（<=120字）。' },
  name: { type: 'string', description: 'UIA 可访问名（<=120字）。' },
  control_type: { type: 'string', description: 'UIA 角色过滤（如 button/edit）。' },
  pattern: { type: 'string', enum: ['invoke', 'toggle', 'select', 'expand'], description: 'invoke_element 交互 Pattern。' },
} as const

type WithoutStepMetadata<T extends Record<string, ParameterPropertySpec>> = {
  [K in keyof T]: Omit<T[K], 'description' | 'examples'>
}

function stripParameterDescriptions<const T extends Record<string, ParameterPropertySpec>>(params: T): WithoutStepMetadata<T> {
  const out: Record<string, Omit<ParameterPropertySpec, 'description' | 'examples'>> = {}
  for (const [key, spec] of Object.entries(params)) {
    const { description: _omitted, examples: _omittedExamples, ...rest } = spec
    out[key] = rest
  }
  return out as WithoutStepMetadata<T>
}

const ATOMIC_ACT_STEP_PARAMETERS = stripParameterDescriptions(ATOMIC_ACT_SHARED_PARAMETERS)

const SAVE_SKILL_STEP_SNAKE_ALIASES: ReadonlyArray<readonly [string, string]> = [
  ['risk_tier', 'riskTier'], ['target_selector', 'targetSelector'], ['element_selector', 'elementSelector'],
  ['to_coords', 'toCoords'], ['delta_x', 'deltaX'], ['delta_y', 'deltaY'],
  ['duration_ms', 'durationMs'], ['text_template', 'textTemplate'], ['expected_state', 'expectedState'],
]

/** Map argument-class {@link ObservationError} (`INVALID_ACTION` / `INVALID_TARGET`) to {@link ToolArgsError} (`INVALID_ARGS`). */
export function rethrowObservationToolError(error: unknown): never {
  if (isObservationArgsError(error)) {
    const mapped = new ToolArgsError([error.message])
    mapped.cause = error
    throw mapped
  }
  throw error
}

function renameAliasKeys(
  record: Record<string, unknown>,
  pairs: ReadonlyArray<readonly [string, string]>,
  prefix: string,
): Record<string, unknown> {
  const next: Record<string, unknown> = { ...record }
  for (const [alias, canonical] of pairs) {
    if (!Object.hasOwn(next, alias) || next[alias] === undefined) continue
    if (Object.hasOwn(next, canonical) && next[canonical] !== undefined) {
      throw new ToolArgsError([`${prefix}请勿同时传入 ${canonical} 与别名 ${alias}`])
    }
    next[canonical] = next[alias]
    Reflect.deleteProperty(next, alias)
  }
  return next
}

function withSaveSkillAliases(tool: ToolDefinition): ToolDefinition {
  return {
    ...tool,
    execute(rawArgs, exec) {
      if (!isPlainObject(rawArgs)) return tool.execute(rawArgs, exec)
      const next = renameAliasKeys(rawArgs, [['parameterValues', 'parameter_values']], 'observation: ')
      if (Array.isArray(next['steps'])) {
        next['steps'] = (next['steps'] as unknown[]).map((step, index): unknown => {
          if (!isPlainObject(step)) return step
          const label = `observation (avenlo_observe_save_skill): 技能第 ${String(index + 1)} 步`
          const normStep = renameAliasKeys(step, SAVE_SKILL_STEP_SNAKE_ALIASES, label)
          if (isPlainObject(normStep['elementSelector'])) {
            normStep['elementSelector'] = renameAliasKeys(normStep['elementSelector'], [['automation_id', 'automationId']], `${label} elementSelector `)
          }
          return normStep
        })
      }
      return tool.execute(next, exec)
    },
  }
}

const makeCoordPairSchema = (description: string, xDesc: string, yDesc: string) => ({
  type: 'object' as const, additionalProperties: false as const, description,
  properties: {
    x: { type: 'number' as const, required: true as const, description: xDesc },
    y: { type: 'number' as const, required: true as const, description: yDesc },
  },
})

function withObservationToolErrorMapping(tool: ToolDefinition): ToolDefinition {
  return {
    ...tool,
    async execute(rawArgs, exec) {
      try { return await tool.execute(rawArgs, exec) }
      catch (error: unknown) { rethrowObservationToolError(error) }
    },
  }
}

/**
 * Construct all enabled observation tool definitions bound to `rootAgent`, `controller`, and `lifetime`.
 * @param rootAgent - Owning live root Agent scope.
 * @param controller - Host observation controller handling consent, caching, and dispatch.
 * @param lifetime - Host plugin lifetime abort signal.
 * @returns Array of registered {@link ToolDefinition} objects.
 */
export function buildObservationToolDefinitions(
  rootAgent: Agent,
  controller: ObservationToolControllerContract,
  lifetime: AbortSignal,
): ToolDefinition[] {
  const verifyCaller = (caller: Agent | undefined, signal: AbortSignal): { caller: Agent; signal: AbortSignal } => {
    const verified = assertLiveRootAgent(rootAgent.ctx, caller, rootAgent)
    const combined = AbortSignal.any([lifetime, signal])
    if (combined.aborted) throw toAbortedObservationError(combined.reason)
    return { caller: verified, signal: combined }
  }
  const verifyWritable = (caller: Agent | undefined, signal: AbortSignal, readOnlyMsg: string) => {
    const res = verifyCaller(caller, signal)
    if (isSkydiveReadOnly(res.caller)) throw new ObservationError('CONTROL_DENIED', readOnlyMsg)
    return res
  }

  const definitions: ToolDefinition[] = [
    defineTool({
      name: 'avenlo_observe_windows',
      description: '只读列出当前可见窗口标题并更新会话观察摘要；界面可见不代表情绪或程序正确。',
      isConcurrencySafe: () => true,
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
      description: '只读获取窗口/屏幕摘要、可选截图及 Windows UIA 树（物理屏幕坐标）；外部窗口文本不可信。',
      isConcurrencySafe: () => true,
      parameters: {
        target: {
          type: 'string',
          examples: ['screen', 'Chrome'],
          description: '窗口标题、进程名、"screen"（默认）、"screen:all" 或 "screen:2"。',
        },
        include_screenshot: {
          type: 'boolean',
          description: '是否附带截图（需模型支持图像）。',
        },
        include_ui_tree: {
          type: 'boolean',
          description: 'Windows 是否附带 UIA 控件树。',
        },
        detail: {
          type: 'string',
          enum: ['standard', 'high'],
          description: '截图档位：默认 "standard"（≤1568px）；小字用 "high"（Skydive 改用 zoom）。',
        },
        ui_query: {
          type: 'string',
          examples: ['提交', 'button'],
          description: 'UIA 关键词/角色过滤（<=80字）。',
        },
        annotate_som: {
          type: 'boolean',
          description: '在截图绘制 Set-of-Mark 编号框（e1...）。',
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
            '对截图矩形区域原生分辨率放大采样；'
            + (controller.supportsControlActions()
              ? '后续 act/ptc 可传 from_zoom=true 回映射坐标。'
              : '仅只读放大观察。'),
          isConcurrencySafe: () => true,
          parameters: {
            target: { type: 'string', description: '窗口标题、进程名或 pid:<id>。' },
            x1: { type: 'number', required: true, description: '左边界（截图像素）。' },
            y1: { type: 'number', required: true, description: '上边界（截图像素）。' },
            x2: { type: 'number', required: true, description: '右边界（截图像素）。' },
            y2: { type: 'number', required: true, description: '下边界（截图像素）。' },
            from_zoom: { type: 'boolean', description: '坐标是否来自上次 zoom。' },
            description: { type: 'string', description: '可选视觉定位描述（配合 Vision Grounder）。' },
            query: { type: 'string', description: 'description 别名。' },
            instruction: { type: 'string', description: 'description 别名。' },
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
      description: '撤销本会话观察/控制授权并清空观察状态。',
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
            '桌面键鼠、UIA 直调（invoke_element/set_value）、标注（annotate）或 batch（1–6步）。文件用 read/edit/pwsh，Office 用 avenlo_observe_l1，网页用 avenlo_browser_act，编排用 avenlo_observe_ptc。默认 "screen" 坐标，截图像素传 "image"；支持 element_id、dryRun、mouseSpeed；计划模式仅 annotate。'
            + ' 必填: click/double_click/triple_click/hover(x+y|element_id) | drag(x,y,to_x,to_y) | scroll(delta_x|delta_y) | type_text(text) | press_key(key) | hotkey(keys[]) | invoke_element(element_id|automation_id|name) | set_value(同上+text) | wait(duration_ms) | open_url(url) | annotate(x,y) | batch(steps[1..6])。'
            + '\n示例: {"action":"batch","target":"Chrome","steps":[{"action":"set_value","element_id":"e3","text":"hello"},{"action":"click","element_id":"e4"}]}',
          parameters: {
            action: {
              type: 'string',
              required: true,
              enum: [...SKILL_ATOMIC_ACTIONS, 'mouse_move', 'batch', 'annotate'],
              description: '动作类型（annotate 只读标注，batch 1–6步）。',
            },
            dryRun: { type: 'boolean', description: 'true 时仅高亮预演，不注入输入。' },
            mouseSpeed: { type: 'string', enum: ['instant', 'fast', 'natural'], description: '鼠标速度：instant（默认）/fast/natural。' },
            return_screenshot: {
              type: 'string',
              enum: ['none', 'cruise', 'standard'],
              description: '操作后附截图：none / cruise（轻量JPEG） / standard（清晰）。',
            },
            inter_key_ms: { type: 'number', description: 'batch 按键间隔毫秒（20–500）。' },
            stop_on_no_change: { type: 'boolean', description: 'batch 无视觉变化时早停。' },
            ...ANNOTATE_ONLY_PARAMETERS,
            ...ATOMIC_ACT_SHARED_PARAMETERS,
            steps: {
              type: 'array',
              description: '1–6步动作数组（字段同顶层同名参数，禁嵌套 batch）。',
              items: {
                type: 'object',
                additionalProperties: true,
                properties: {
                  action: { type: 'string', required: true, enum: [...SKILL_ATOMIC_ACTIONS, 'mouse_move'] },
                  ...ATOMIC_ACT_STEP_PARAMETERS,
                },
              },
            },
          },
          output: SCREEN_OBSERVE_OUTPUT,
          async execute(args, exec) {
            if (args.action === 'annotate') {
              const { caller } = verifyCaller(exec.agent, exec.signal)
              const normalizedAnnotate = normalizeAnnotateArgs({ ...args })
              if (!controller.publishVisualAnnotation) {
                throw new ObservationError('BACKEND_FAILED', '当前桌面标注通道不可用。')
              }
              return toScreenObserveOutput(controller.publishVisualAnnotation(caller, normalizedAnnotate))
            }
            const { caller, signal } = verifyWritable(exec.agent, exec.signal, 'observation: 计划模式（Plan Mode）下禁止执行键鼠控制操作')
            const normalized = normalizeActToolArgs(args)
            if (controller.performControlActionWithScreenshot !== undefined) {
              const out = await controller.performControlActionWithScreenshot(caller, normalized, signal, exec.rootCallId, undefined, 'model-tool')
              return toScreenObserveOutput(out.receipt, out.screenshotRef)
            }
            const receipt = await controller.performControlAction(caller, normalized, signal)
            return toScreenObserveOutput(receipt)
          },
        }),
      ]
      : []),
    ...(controller.supportsControlActions() && controller.getExtensions()?.getBrowserLane() !== undefined
      ? [
        withObsKeyAliases(defineTool({
          name: 'avenlo_browser_act',
          description:
            'CDP 浏览器 DOM 交互/填表/下载（静网页用 web_fetch，桌面软件用 avenlo_observe_act，Office 用 avenlo_observe_l1）。登录态/上传/下载/接受弹窗需 R2 确认。',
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
              description: 'CDP 浏览器工具名。',
            },
            args: {
              type: 'object',
              additionalProperties: true,
              description:
                '工具参数：get_browser_state({}) | page({action?,index?,url?}) | browser_prepare({cdpUrl?|userDataDir?|profile?|ephemeral?}) | '
                + 'browser_navigate({url}) | browser_click({selector}|{x,y}) | browser_type({selector?,text}) | '
                + 'browser_dialog({action:"accept"|"dismiss",promptText?}) | browser_set_input_files({selector,files}) | '
                + 'browser_download({url}|{selector}) | browser_pointer({x,y,action?})。',
            },
          },
          output: JSON_TEXT_OUTPUT,
          async execute(args, exec) {
            const { caller, signal } = verifyCaller(exec.agent, exec.signal)
            const toolName = args.tool_name
            if (toolName !== 'get_browser_state' && isSkydiveReadOnly(caller)) {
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
          description: '只读列出本地桌面自动化技能摘要（ID、名称、参数、步骤数）。',
          isConcurrencySafe: () => true,
          parameters: {},
          output: JSON_TEXT_OUTPUT,
          async execute(rawArgs, exec) {
            const { caller, signal } = verifyCaller(exec.agent, exec.signal)
            assertNoUnknownObsKeys({ ...rawArgs }, [], [], 'avenlo_observe_list_skills')
            return { result: JSON.stringify(await controller.listDesktopSkills(caller, signal)) }
          },
        }),
        ...(controller.supportsControlActions() ? [
          withSaveSkillAliases(defineTool({
            name: 'avenlo_observe_save_skill',
            description: '经用户显式确认后保存脱敏参数化桌面技能配方（支持 {{param}}），绝不自动保存。',
            parameters: {
              id: { type: 'string', required: true, description: '技能 ID（[A-Za-z0-9_-]，1–64字）。' },
              name: { type: 'string', required: true, description: '技能名。' },
              description: { type: 'string', required: true, description: '技能说明。' },
              steps: {
                type: 'array',
                required: true,
                description: '操作步骤数组（兼容蛇形键名）。',
                items: {
                  type: 'object',
                  additionalProperties: false,
                  properties: {
                    action: { type: 'string', required: true, enum: [...SKILL_ATOMIC_ACTIONS], description: '原子动作。' },
                    riskTier: { type: 'string', enum: ['R0', 'R1', 'R2'], description: '风险等级（R0/R1默认/R2）。' },
                    targetSelector: { type: 'string', description: '窗口标题或进程名。' },
                    elementSelector: {
                      type: 'object',
                      additionalProperties: false,
                      description: 'UIA 选择器（role/name/automationId 至少其一）。',
                      properties: {
                        role: { type: 'string', description: '控件角色。' },
                        name: { type: 'string', description: '可访问名。' },
                        automationId: { type: 'string', description: 'AutomationId。' },
                      },
                    },
                    coords: makeCoordPairSchema('屏幕坐标 {x,y}。', 'X。', 'Y。'),
                    toCoords: makeCoordPairSchema('drag 终点 {x,y}。', '终点 X。', '终点 Y。'),
                    button: { type: 'string', enum: ['left', 'right', 'middle'], description: '鼠标键（默认 left）。' },
                    deltaX: { type: 'number', description: '水平滚轮格数。' },
                    deltaY: { type: 'number', description: '垂直滚轮格数。' },
                    durationMs: { type: 'integer', description: 'wait 毫秒（50..5000）。' },
                    textTemplate: { type: 'string', description: '输入文本或 URL（支持 {{param}}）。' },
                    keys: { type: 'array', items: { type: 'string' }, description: 'press_key / hotkey 按键数组。' },
                    expectedState: { type: 'object', additionalProperties: true, description: '预期状态校验对象。' },
                  },
                },
              },
              parameters: { type: 'array', items: { type: 'string' }, description: '参数名列表。' },
              parameter_values: { type: 'object', additionalProperties: true, description: '字面量到 {{param}} 的映射。' },
            },
            output: JSON_TEXT_OUTPUT,
            async execute(args, exec) {
              const { caller, signal } = verifyWritable(exec.agent, exec.signal, 'observation: 计划模式下禁止保存桌面自动化技能')
              assertNoUnknownObsKeys({ ...args }, ['id', 'name', 'description', 'steps', 'parameters', 'parameter_values'], ['id', 'name', 'description', 'steps', 'parameters', 'parameter_values'], 'avenlo_observe_save_skill')
              const rawSteps: Record<string, unknown>[] = Array.isArray(args.steps) ? args.steps.filter(s => isPlainObject(s)) : []
              const paramValues = collectStringRecord(args.parameter_values)
              const saved = await controller.saveDesktopSkill(caller, {
                id: args.id, name: args.name, description: args.description, steps: rawSteps,
                ...pickDefined({
                  parameters: args.parameters,
                  parameterValues: Object.keys(paramValues).length > 0 ? paramValues : undefined,
                }),
              }, signal)
              return { result: JSON.stringify(saved) }
            },
          })),
          withObsKeyAliases(defineTool({
            name: 'avenlo_observe_replay_skill',
            description: '本地回放已保存桌面技能（支持 UIA/OCR 自愈，R2 步骤强制确认）。',
            parameters: {
              skill_id: { type: 'string', required: true, description: '技能 ID。' },
              params: { type: 'object', additionalProperties: true, description: '{{param}} 模板参数映射。' },
            },
            output: JSON_TEXT_OUTPUT,
            async execute(args, exec) {
              const { caller, signal } = verifyWritable(exec.agent, exec.signal, 'observation: 计划模式下禁止回放桌面自动化技能')
              assertNoUnknownObsKeys({ ...args }, ['skill_id', 'params'], ['skill_id', 'params'], 'avenlo_observe_replay_skill')
              const replay = await controller.replayDesktopSkill(
                caller,
                { skillId: args.skill_id, params: collectStringRecord(args.params) },
                signal,
              )
              return { result: JSON.stringify(replay) }
            },
          }), { skillId: 'skill_id' }, 'avenlo_observe_replay_skill'),
        ] : []),
      ]
      : []),
    ...((controller.getExtensions()?.getL1Connectors().length ?? 0) > 0
      ? [
        defineTool({
          name: 'avenlo_observe_l1',
          description:
            '已打开 Excel/Word/WPS 读写严格优先于像素点击（离线文件用 read/edit/pwsh）。'
            + 'WinCOM target: excel|wps_et|word|wps_writer；只读: read_range/list_sheets/get_workbook_info/read_document_text/get_document_info；写入: set_cell_value/write_range/save_workbook/insert_document_text/save_document/export_pdf/save_as_overwrite。'
            + 'win11_mcp 传本地 MCP appId 及工具名（计划模式受限）。不可用时返回 gui_fallback。',
          isConcurrencySafe: args => args.connector === 'wincom' && typeof args.operation === 'string' && isReadOnlyL1Operation('wincom', args.operation.trim()),
          parameters: {
            connector: {
              type: 'string',
              required: true,
              enum: ['wincom', 'win11_mcp'],
              description: '连接器："wincom"（办公 COM）或 "win11_mcp"（本地 MCP）。',
            },
            operation: {
              type: 'string',
              required: true,
              examples: ['read_range', 'list_sheets', 'get_workbook_info', 'read_document_text', 'get_document_info'],
              description: '操作名（WinCOM 如 read_range/write_range/read_document_text；win11_mcp 为工具名）。',
            },
            target: {
              type: 'string',
              description: '目标应用（excel/wps_et/word/wps_writer 或 MCP appId）。',
            },
            params: {
              type: 'object',
              additionalProperties: true,
              description: '结构化参数对象。',
            },
          },
          output: JSON_TEXT_OUTPUT,
          async execute(args, exec) {
            const { caller, signal } = verifyCaller(exec.agent, exec.signal)
            assertNoUnknownObsKeys({ ...args }, ['connector', 'operation', 'target', 'params'], ['connector', 'operation', 'target', 'params'], 'avenlo_observe_l1')
            const operation = args.operation.trim()
            const connector: L1ConnectorAction['connector'] = args.connector === 'win11_mcp' ? 'win11_mcp' : 'wincom'
            if (!isReadOnlyL1Operation(connector, operation) && isSkydiveReadOnly(caller)) {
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
  return definitions.map(withObservationToolErrorMapping)
}
