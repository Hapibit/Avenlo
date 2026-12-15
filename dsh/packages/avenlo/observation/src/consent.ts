/**
 * Two-tier (`observe` vs `control`) + R0/R1/R2 risk-classified per-session consent manager
 * backed by `ctx.userQuestions` and ephemeral RAM-only R2 target highlight previews.
 */
import { randomUUID } from 'node:crypto'
import { promisify } from 'node:util'
import { deflate, deflateSync, inflate, inflateSync } from 'node:zlib'

const inflateAsync = promisify(inflate)
const deflateAsync = promisify(deflate)
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { SessionId } from '@deepseek-ai/dsh-session'
import { UserQuestionError, type AskUserQuestionAnswer } from '@deepseek-ai/dsh-user-questions'
import {
  CONTROL_ALLOW_ONCE_LABEL,
  CONTROL_ALLOW_SESSION_LABEL,
  DENY_LABEL,
  OBSERVE_ALLOW_ONCE_LABEL,
  OBSERVE_ALLOW_SESSION_LABEL,
  ObservationError,
} from './types.ts'
import type {
  ConsentTier,
  ObservationRiskRule,
  ObservationRiskTier,
  R2ConfirmationPreview,
} from './types.ts'
import { emitObservationConsentChanged } from './events.ts'
import { collapseTargetWhitespace, parseScreenScope, parseWindowTargetSelector } from './screen-target.ts'

/** Normalized target descriptor pairing a canonical lookup key with a human-readable label. */
export interface NormalizedObservationTarget {
  /** Canonical grant key for one screen scope or one normalized window. */
  readonly key: string
  /** Display label shown in consent questions and snapshots. */
  readonly label: string
}

/** Input signals evaluated by {@link classifyObservationRisk}. */
export interface ObservationRiskClassificationInput {
  readonly tier: ConsentTier
  readonly rawTarget?: string
  readonly actionKind?: string
  readonly elementName?: string
  readonly automationId?: string
  readonly ocrText?: string
  readonly windowTitle?: string
  readonly processName?: string
  readonly keys?: readonly string[]
  readonly driverOp?:
    | 'kill_app'
    | 'launch_app'
    | 'clipboard_write'
    | 'browser_set_input_files'
    | 'browser_download'
    | 'browser_dialog'
    | 'cdp_profile_attach'
    | 'zoom'
    | 'observe'
  readonly dialogAction?: 'accept' | 'dismiss'
  readonly launchAllowlisted?: boolean
  readonly cdpProfileAttach?: boolean
  readonly skillStepRiskTier?: ObservationRiskTier
}

/** Classified risk rule paired with a concise trigger reason for R2 prompts. */
export interface ClassifiedObservationRisk {
  readonly rule: ObservationRiskRule
  readonly triggerReason?: string
}

/** Optional rich context passed to {@link ObservationConsentManager.authorize} for R2 risk & highlighted preview. */
export interface AuthorizeRiskContext {
  readonly riskInput?: Omit<ObservationRiskClassificationInput, 'tier' | 'rawTarget'>
  readonly actionSummary?: string
  readonly windowId?: string
  readonly pid?: number
  readonly exePath?: string
  readonly controlName?: string
  readonly bounds?: {
    readonly x: number
    readonly y: number
    readonly w: number
    readonly h: number
  }
  readonly ocrOrUiaSnippet?: string
  readonly screenshotPng?: Uint8Array
  readonly screenshotGeometry?: {
    readonly captureLeft: number
    readonly captureTop: number
    readonly cropWidth: number
    readonly cropHeight: number
    readonly outputWidth: number
    readonly outputHeight: number
  }
}

/**
 * Control action kinds that must never target password/secret input elements without prior inspection and blocking.
 * Shared across live action verification (`tools-verify.ts`) and deterministic skill replay (`skill-store.ts`).
 */
export const PASSWORD_GUARDED_ACTIONS: ReadonlySet<string> = new Set([
  'click',
  'double_click',
  'triple_click',
  'right_click',
  'invoke_element',
  'set_value',
  'type_text',
])

const R2_PREVIEW_TTL_MS = 120_000
const R2_SEND_PUBLISH_RE = /(?:发送|提交|发布|确认提交|确认发布|\bsend\b|\bsubmit\b|\bpublish\b)/iu
const R2_PAYMENT_TRANSFER_RE = /(?:支付|确认付款|转账|付款|\bpay\b|\bcheckout\b|\btransfer\b)/iu
const R2_DELETE_DESTRUCTIVE_RE = /(?:彻底删除|删除|清空|\bdelete\b|\berase\b|\bdestroy\b)/iu
const R2_PERMISSION_PROMPT_RE = /(?:允许访问|授予权限|确认授权|\bgrant\b.*\bpermission\b|\ballow\s+access\b)/iu
const CHAT_MAIL_APP_RE = new RegExp(
  '\\b(?:weixin|wechat|qq|tim|feishu|lark|dingtalk|slack|discord|telegram|outlook|foxmail|thunderbird|mail)\\b|微信|飞书|钉钉|邮箱',
  'iu',
)
const PERMISSION_PROCESS_RE = /\b(?:consent|credentialuibroker)\b/iu

function normalizeR2SemanticText(text: string): string {
  return text
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .replace(/[_-]+/g, ' ')
}

/**
 * Classify an observation or control operation into explicit `R0` / `R1` / `R2` risk tiers.
 * @param input - Operation, target, semantic UI labels, hotkeys, or skill-step metadata.
 * @returns Classified {@link ObservationRiskRule} and optional R2 trigger reason.
 */
export function classifyObservationRisk(input: ObservationRiskClassificationInput): ClassifiedObservationRisk {
  if (input.tier === 'observe' || input.driverOp === 'observe' || input.driverOp === 'zoom') {
    return {
      rule: { tier: 'R0', consentRequired: 'observe', reason: 'readonly_inspection' },
    }
  }

  const r2Rule: ObservationRiskRule = {
    tier: 'R2',
    consentRequired: 'control',
    requiresExplicitPrompt: true,
    reason: 'irreversible_or_privileged_boundary',
  }

  if (input.skillStepRiskTier === 'R2') {
    return { rule: r2Rule, triggerReason: '技能步骤标记为高风险 R2' }
  }

  if (input.driverOp === 'kill_app') {
    return { rule: r2Rule, triggerReason: '强制结束进程 (kill_app)' }
  }
  if (input.driverOp === 'launch_app' && input.launchAllowlisted !== true) {
    return { rule: r2Rule, triggerReason: '启动非白名单外部应用 (launch_app)' }
  }
  if (input.driverOp === 'clipboard_write') {
    return { rule: r2Rule, triggerReason: '写入系统剪贴板 (clipboard_write)' }
  }
  if (input.driverOp === 'browser_set_input_files') {
    return { rule: r2Rule, triggerReason: '向网页上传本地文件 (browser_set_input_files)' }
  }
  if (input.driverOp === 'browser_download') {
    return { rule: r2Rule, triggerReason: '触发浏览器文件下载 (browser_download)' }
  }
  if (input.driverOp === 'browser_dialog' && input.dialogAction === 'accept') {
    return { rule: r2Rule, triggerReason: '确认浏览器系统弹窗 (browser_dialog accept)' }
  }
  if (input.driverOp === 'cdp_profile_attach' || input.cdpProfileAttach === true) {
    return { rule: r2Rule, triggerReason: '首次挂载已登录浏览器配置 (CDP profile attach)' }
  }

  const screen = parseScreenScope(collapseTargetWhitespace(input.rawTarget ?? ''))
  if (screen !== undefined && screen.kind !== 'primary') {
    return { rule: r2Rule, triggerReason: `多屏/全局屏幕控制 (${screen.label})` }
  }

  const semanticSignals = [
    input.elementName ?? '',
    input.automationId ?? '',
    input.ocrText ?? '',
  ].filter(part => part.trim().length > 0)
  const combinedSemantic = normalizeR2SemanticText(semanticSignals.join(' '))

  if (combinedSemantic.length > 0) {
    if (R2_PAYMENT_TRANSFER_RE.test(combinedSemantic)) {
      return { rule: r2Rule, triggerReason: '支付/转账高风险控件' }
    }
    if (R2_DELETE_DESTRUCTIVE_RE.test(combinedSemantic)) {
      return { rule: r2Rule, triggerReason: '删除/清空高风险控件' }
    }
    if (R2_SEND_PUBLISH_RE.test(combinedSemantic)) {
      return { rule: r2Rule, triggerReason: '发送/提交/发布外部变更控件' }
    }
    if (R2_PERMISSION_PROMPT_RE.test(combinedSemantic)) {
      return { rule: r2Rule, triggerReason: '系统或应用权限确认控件' }
    }
  }

  const processAndTitle = `${input.processName ?? ''} ${input.windowTitle ?? ''} ${input.rawTarget ?? ''}`
  if (PERMISSION_PROCESS_RE.test(processAndTitle)) {
    return { rule: r2Rule, triggerReason: '系统提权/凭据确认窗口' }
  }

  if (input.actionKind === 'hotkey' && input.keys !== undefined && input.keys.length > 0) {
    const lowerKeys = new Set(input.keys.map(k => k.trim().toLowerCase()))
    const hasCtrlOrMeta =
      lowerKeys.has('ctrl')
      || lowerKeys.has('control')
      || lowerKeys.has('lctrl')
      || lowerKeys.has('rctrl')
      || lowerKeys.has('cmd')
      || lowerKeys.has('meta')
    const hasEnter = lowerKeys.has('enter') || lowerKeys.has('return')
    if (hasCtrlOrMeta && hasEnter && CHAT_MAIL_APP_RE.test(processAndTitle)) {
      return { rule: r2Rule, triggerReason: '聊天/邮件窗口发送快捷键 (Ctrl/Cmd+Enter)' }
    }
  }

  return {
    rule: {
      tier: 'R1',
      consentRequired: 'control',
      deliveryPreference: screen === undefined ? 'background' : 'foreground',
      reason: 'reversible_window_mutation',
    },
  }
}

const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const
const CRC32_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let n = 0; n < 256; n += 1) {
    let c = n
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1)
    }
    table[n] = c >>> 0
  }
  return table
})()

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff
  for (let i = 0; i < bytes.length; i += 1) {
    c = (CRC32_TABLE[(c ^ (bytes[i] ?? 0)) & 0xff] ?? 0) ^ (c >>> 8)
  }
  return (c ^ 0xffffffff) >>> 0
}

function makePngChunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length)
  const view = new DataView(out.buffer)
  view.setUint32(0, data.length, false)
  out[4] = type.charCodeAt(0)
  out[5] = type.charCodeAt(1)
  out[6] = type.charCodeAt(2)
  out[7] = type.charCodeAt(3)
  out.set(data, 8)
  const crc = crc32(out.subarray(4, 8 + data.length))
  view.setUint32(8 + data.length, crc, false)
  return out
}

function paethPredictor(a: number, b: number, c: number): number {
  const p = a + b - c
  const pa = Math.abs(p - a)
  const pb = Math.abs(p - b)
  const pc = Math.abs(p - c)
  if (pa <= pb && pa <= pc) return a
  if (pb <= pc) return b
  return c
}

interface ParsedHighlightPngHeader {
  readonly width: number
  readonly height: number
  readonly colorType: number
  readonly bpp: number
  readonly compressed: Buffer
  readonly rx0: number
  readonly ry0: number
  readonly rx1: number
  readonly ry1: number
  readonly cropLeft: number
  readonly cropTop: number
  readonly cropW: number
  readonly cropH: number
}

function parseHighlightPngHeader(
  pngBytes: Uint8Array,
  rect: { readonly x: number; readonly y: number; readonly w: number; readonly h: number },
): ParsedHighlightPngHeader | undefined {
  if (pngBytes.byteLength < 32) return undefined
  for (let i = 0; i < PNG_MAGIC.length; i += 1) {
    if (pngBytes[i] !== PNG_MAGIC[i]) return undefined
  }
  const view = new DataView(pngBytes.buffer, pngBytes.byteOffset, pngBytes.byteLength)
  let offset = 8
  let width = 0
  let height = 0
  let bitDepth = 0
  let colorType = 0
  const idatParts: Uint8Array[] = []
  while (offset + 12 <= pngBytes.byteLength) {
    const length = view.getUint32(offset, false)
    const type = String.fromCharCode(
      pngBytes[offset + 4] ?? 0,
      pngBytes[offset + 5] ?? 0,
      pngBytes[offset + 6] ?? 0,
      pngBytes[offset + 7] ?? 0,
    )
    const dataStart = offset + 8
    const dataEnd = dataStart + length
    if (dataEnd + 4 > pngBytes.byteLength) break
    const chunkData = pngBytes.subarray(dataStart, dataEnd)
    if (type === 'IHDR' && chunkData.length >= 13) {
      const ihdrView = new DataView(chunkData.buffer, chunkData.byteOffset, chunkData.byteLength)
      width = ihdrView.getUint32(0, false)
      height = ihdrView.getUint32(4, false)
      bitDepth = chunkData[8] ?? 0
      colorType = chunkData[9] ?? 0
    } else if (type === 'IDAT') {
      idatParts.push(chunkData)
    } else if (type === 'IEND') {
      break
    }
    offset = dataEnd + 4
  }
  if (
    width < 1
    || height < 1
    || width > 8192
    || height > 8192
    || bitDepth !== 8
    || (colorType !== 2 && colorType !== 6)
    || idatParts.length === 0
  ) {
    return undefined
  }
  const rx0 = Math.max(0, Math.min(width - 1, Math.round(rect.x)))
  const ry0 = Math.max(0, Math.min(height - 1, Math.round(rect.y)))
  const rx1 = Math.max(rx0 + 1, Math.min(width - 1, Math.round(rect.x + Math.max(4, rect.w))))
  const ry1 = Math.max(ry0 + 1, Math.min(height - 1, Math.round(rect.y + Math.max(4, rect.h))))
  const cropW = Math.min(width, Math.max(rx1 - rx0 + 80, Math.min(640, width)))
  const cropH = Math.min(height, Math.max(ry1 - ry0 + 80, Math.min(420, height)))
  const cx = Math.floor((rx0 + rx1) / 2)
  const cy = Math.floor((ry0 + ry1) / 2)
  const cropLeft = Math.max(0, Math.min(width - cropW, cx - Math.floor(cropW / 2)))
  const cropTop = Math.max(0, Math.min(height - cropH, cy - Math.floor(cropH / 2)))
  return {
    width,
    height,
    colorType,
    bpp: colorType === 6 ? 4 : 3,
    compressed: Buffer.concat(idatParts),
    rx0,
    ry0,
    rx1,
    ry1,
    cropLeft,
    cropTop,
    cropW,
    cropH,
  }
}

function buildHighlightedCropRaw(
  raw: Buffer,
  header: ParsedHighlightPngHeader,
): { readonly outRaw: Buffer; readonly ihdr: Buffer } | undefined {
  const { width, height, colorType, bpp, rx0, ry0, rx1, ry1, cropLeft, cropTop, cropW, cropH } = header
  const stride = width * bpp
  if (raw.byteLength < height * (stride + 1)) {
    return undefined
  }
  const maxRow = Math.min(height, cropTop + cropH)
  const pixels = new Uint8Array(maxRow * stride)
  for (let y = 0; y < maxRow; y += 1) {
    const filterType = raw[y * (stride + 1)] ?? 0
    const srcOffset = y * (stride + 1) + 1
    const dstOffset = y * stride
    for (let x = 0; x < stride; x += 1) {
      const rawByte = raw[srcOffset + x] ?? 0
      const a = x >= bpp ? (pixels[dstOffset + x - bpp] ?? 0) : 0
      const b = y > 0 ? (pixels[dstOffset - stride + x] ?? 0) : 0
      const c = y > 0 && x >= bpp ? (pixels[dstOffset - stride + x - bpp] ?? 0) : 0
      let decoded = rawByte
      if (filterType === 1) decoded = (rawByte + a) & 0xff
      else if (filterType === 2) decoded = (rawByte + b) & 0xff
      else if (filterType === 3) decoded = (rawByte + ((a + b) >> 1)) & 0xff
      else if (filterType === 4) decoded = (rawByte + paethPredictor(a, b, c)) & 0xff
      pixels[dstOffset + x] = decoded
    }
  }

  const paintPixel = (px: number, py: number, r: number, g: number, b: number): void => {
    if (px < 0 || px >= width || py < 0 || py >= maxRow) return
    const idx = (py * width + px) * bpp
    pixels[idx] = r
    pixels[idx + 1] = g
    pixels[idx + 2] = b
    if (bpp === 4) pixels[idx + 3] = 255
  }
  const thickness = 3
  for (let t = 0; t < thickness; t += 1) {
    for (let x = rx0; x <= rx1; x += 1) {
      paintPixel(x, ry0 + t, 239, 68, 68)
      paintPixel(x, ry1 - t, 239, 68, 68)
    }
    for (let y = ry0; y <= ry1; y += 1) {
      paintPixel(rx0 + t, y, 239, 68, 68)
      paintPixel(rx1 - t, y, 239, 68, 68)
    }
  }
  const badgeW = Math.min(26, width - rx0)
  const badgeH = Math.min(12, Math.max(4, ry0))
  const badgeTop = Math.max(0, ry0 - badgeH)
  for (let by = badgeTop; by < badgeTop + badgeH; by += 1) {
    for (let bx = rx0; bx < rx0 + badgeW; bx += 1) {
      paintPixel(bx, by, 220, 38, 38)
    }
  }

  const cropStride = cropW * bpp
  const outRaw = Buffer.alloc(cropH * (cropStride + 1))
  for (let y = 0; y < cropH; y += 1) {
    const rowDst = y * (cropStride + 1)
    outRaw[rowDst] = 0
    const srcRow = (cropTop + y) * stride + cropLeft * bpp
    outRaw.set(pixels.subarray(srcRow, srcRow + cropStride), rowDst + 1)
  }

  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(cropW, 0)
  ihdr.writeUInt32BE(cropH, 4)
  ihdr[8] = 8
  ihdr[9] = colorType
  ihdr[10] = 0
  ihdr[11] = 0
  ihdr[12] = 0
  return { outRaw, ihdr }
}

function finalizeHighlightedPng(ihdr: Buffer, compressedOut: Buffer): Uint8Array {
  return Buffer.concat([
    Uint8Array.from(PNG_MAGIC),
    makePngChunk('IHDR', ihdr),
    makePngChunk('IDAT', compressedOut),
    makePngChunk('IEND', new Uint8Array(0)),
  ])
}

/**
 * Draw a red bounding box + corner R2 badge directly onto an in-memory PNG buffer (strictly RAM-only)
 * and optionally crop around the target box so confirmation modals stay compact.
 * Only unfilters scanlines up to `cropTop + cropH`.
 * Falls back cleanly to the original PNG buffer if the input is a minimal/stub PNG.
 * @param pngBytes - Raw PNG bytes in RAM.
 * @param rect - Target rectangle in image pixel coordinates.
 * @returns Highlighted PNG bytes in RAM.
 */
export function annotatePngWithHighlightBox(
  pngBytes: Uint8Array,
  rect: { readonly x: number; readonly y: number; readonly w: number; readonly h: number },
): Uint8Array {
  try {
    const header = parseHighlightPngHeader(pngBytes, rect)
    if (header === undefined) return pngBytes
    const raw = inflateSync(header.compressed)
    const built = buildHighlightedCropRaw(raw, header)
    if (built === undefined) return pngBytes
    const compressedOut = deflateSync(built.outRaw)
    return finalizeHighlightedPng(built.ihdr, compressedOut)
  } catch {
    return pngBytes
  }
}

/**
 * Asynchronous variant of {@link annotatePngWithHighlightBox} offloading zlib inflate/deflate to libuv
 * so large R2 preview screenshots never stall the Host event loop.
 * @param pngBytes - Source PNG bytes to annotate.
 * @param rect - Target highlight rectangle in pixel coordinates.
 * @returns Highlighted PNG bytes, or the original bytes when annotation fails or input is unsupported.
 */
export async function annotatePngWithHighlightBoxAsync(
  pngBytes: Uint8Array,
  rect: { readonly x: number; readonly y: number; readonly w: number; readonly h: number },
): Promise<Uint8Array> {
  try {
    const header = parseHighlightPngHeader(pngBytes, rect)
    if (header === undefined) return pngBytes
    const raw = await inflateAsync(header.compressed)
    const built = buildHighlightedCropRaw(raw, header)
    if (built === undefined) return pngBytes
    const compressedOut = await deflateAsync(built.outRaw)
    return finalizeHighlightedPng(built.ihdr, compressedOut)
  } catch {
    return pngBytes
  }
}

/**
 * Normalize a raw target argument into a canonical grant key and display label.
 * Supports explicit screen scopes (`screen`, `screen:all`, `screen:<n>`) and validated window selectors
 * (`pid:<id>`, `process:<name>`, `title:<exact>`, `monitor:<n>`, or >= 2-char token-bounded queries without wildcards).
 * @param target - Optional window selector or explicit screen selector.
 * @returns Canonical key and display label.
 */
export function normalizeObservationTarget(target?: string): NormalizedObservationTarget {
  const collapsed = collapseTargetWhitespace(target ?? '')
  const screen = parseScreenScope(collapsed)
  if (screen !== undefined) return { key: screen.label, label: screen.label }
  const selector = parseWindowTargetSelector(collapsed)
  return {
    key: selector.key,
    label: selector.label,
  }
}

/**
 * Verify that the caller is an active root Agent registered in `ctx.agents` and not a delegated subagent.
 * @param ctx - Host or Agent Cordis context.
 * @param caller - Agent supplied by the tool execution context.
 * @param expected - Optional exact Agent instance bound at tool registration time.
 * @returns Verified live root Agent.
 */
export function assertLiveRootAgent(ctx: Context, caller: Agent | undefined, expected?: Agent): Agent {
  const agents = ctx.get('agents')
  if (caller === undefined || (expected !== undefined && caller !== expected) || agents?.get(caller.id) !== caller) {
    throw new ObservationError('CALLER_NOT_LIVE', 'observation: 调用方不是当前存活的会话 Agent')
  }
  if (!agents.roots().includes(caller)) {
    throw new ObservationError('SUBAGENT_DENIED', 'observation: 委托子任务无权发起桌面观察或控制操作，请交由主会话处理')
  }
  return caller
}

/** Callbacks notified when observation consent changes or is cleared. */
export interface ConsentCallbacks {
  /** Invoked when Tier 1 (`observe`) is denied or session grants are cleared so `pluginState` stays synchronized. */
  readonly onObserveCleared?: (sessionId: SessionId) => void
  /** Invoked when Tier 2 (`control`) grants for a session are revoked (`revokeControlSession`). */
  readonly onControlCleared?: (sessionId: SessionId) => void
  /** Invoked whenever active grants or in-flight leases change for a session. */
  readonly onStateChanged?: (sessionId: SessionId) => void
}

/**
 * Enforces strict separation between Tier 1 (`observe`) and Tier 2 (`control`) consent per root `SessionId` and target,
 * layers R0/R1/R2 risk classification, and holds ephemeral RAM-only R2 highlighted screenshot previews.
 */
export class ObservationConsentManager {
  private readonly observeGrants = new Map<SessionId, Map<string, string>>()
  private readonly controlGrants = new Map<SessionId, Map<string, string>>()
  private readonly inFlightObserve = new Map<SessionId, Map<symbol, string>>()
  private readonly inFlightControl = new Map<SessionId, Map<symbol, string>>()
  private readonly controlGenerations = new Map<SessionId, number>()
  private readonly sessionAborts = new Map<SessionId, AbortController>()
  private readonly controlAborts = new Map<SessionId, AbortController>()
  private readonly listeners = new Map<SessionId, Set<() => void>>()
  private readonly anyListeners = new Set<() => void>()
  private readonly r2Previews = new Map<string, R2ConfirmationPreview>()
  private readonly activeR2BySession = new Map<SessionId, string>()
  private readonly r2Listeners = new Map<SessionId, Set<() => void>>()
  private readonly queues = new Map<string, Promise<void>>()
  private readonly lifetime = new AbortController()
  private r2SweepTimer: ReturnType<typeof setInterval> | undefined

  /**
   * Create a consent manager bound to the Host context.
   * @param ctx - Host plugin context used to resolve `agents` and `userQuestions`.
   * @param callbacks - Optional revocation and state-change hooks.
   */
  constructor(
    private readonly ctx: Context,
    private readonly callbacks: ConsentCallbacks = {},
  ) {}

  /**
   * Read the monotonic revocation counter for Tier 2 `control` grants on a root session.
   * @param sessionId - Root session identity.
   * @returns Non-negative generation integer.
   */
  controlGeneration(sessionId: SessionId): number {
    return this.controlGenerations.get(sessionId) ?? 0
  }

  /**
   * Return the session-scoped `AbortSignal` that aborts immediately when `revokeSession` or `dispose` runs.
   * @param sessionId - Root session identity.
   * @returns Live `AbortSignal` bound to the session's active observation/control lifecycle.
   */
  getSessionSignal(sessionId: SessionId): AbortSignal {
    if (this.lifetime.signal.aborted) {
      return this.lifetime.signal
    }
    let ctrl = this.sessionAborts.get(sessionId)
    if (ctrl === undefined || ctrl.signal.aborted) {
      ctrl = new AbortController()
      this.sessionAborts.set(sessionId, ctrl)
    }
    return ctrl.signal
  }

  /**
   * Return the control-scoped `AbortSignal` that aborts immediately on `revokeControlSession`, `revokeSession`, or `dispose`.
   * @param sessionId - Root session identity.
   * @returns Live `AbortSignal` bound to the session's active Tier 2 control lifecycle.
   */
  getControlSignal(sessionId: SessionId): AbortSignal {
    if (this.lifetime.signal.aborted) {
      return this.lifetime.signal
    }
    let ctrl = this.controlAborts.get(sessionId)
    if (ctrl === undefined || ctrl.signal.aborted) {
      ctrl = new AbortController()
      this.controlAborts.set(sessionId, ctrl)
    }
    return ctrl.signal
  }

  /**
   * Retrieve an active ephemeral RAM-only R2 preview by `sessionId` and `token` (120s TTL).
   * Returns `null` if expired, purged, or belonging to a different session.
   * @param sessionId - Owning root session identity.
   * @param token - Opaque preview lookup token.
   * @returns Ephemeral R2 preview record or `null`.
   */
  getR2Preview(sessionId: SessionId, token: string): R2ConfirmationPreview | null {
    this.pruneExpiredR2Previews()
    const item = this.r2Previews.get(token)
    if (item === undefined || item.sessionId !== sessionId) return null
    return item
  }

  /**
   * Read the currently pending R2 confirmation preview for `sessionId`, or `null` if none is awaiting confirmation.
   * @param sessionId - Root session identity.
   * @returns Active pending R2 preview record or `null`.
   */
  currentR2Preview(sessionId: SessionId): R2ConfirmationPreview | null {
    this.pruneExpiredR2Previews()
    const token = this.activeR2BySession.get(sessionId)
    if (token === undefined) return null
    return this.r2Previews.get(token) ?? null
  }

  /**
   * Subscribe to R2 confirmation prompt state changes for `sessionId`.
   * @param sessionId - Root session identity.
   * @param listener - Callback invoked when the active R2 prompt changes.
   * @returns Unsubscribe callback.
   */
  subscribeR2Prompt(sessionId: SessionId, listener: () => void): () => void {
    const set = this.r2Listeners.get(sessionId) ?? new Set<() => void>()
    set.add(listener)
    this.r2Listeners.set(sessionId, set)
    return () => {
      const current = this.r2Listeners.get(sessionId)
      if (current === undefined) return
      current.delete(listener)
      if (current.size === 0) this.r2Listeners.delete(sessionId)
    }
  }

  /**
   * Authorize one `observe` or `control` operation for a live root Agent and target,
   * enforcing R0/R1/R2 risk classification and generating an ephemeral RAM-only R2 highlight preview when triggered.
   * @param agent - Calling Agent (must be a live root Agent).
   * @param tier - Required consent tier (`'observe'` or `'control'`).
   * @param rawTarget - Optional target window/application or `'screen'`.
   * @param signal - Calling tool cancellation signal.
   * @param context - Optional risk classification & target visual preview metadata.
   * @returns Normalized target descriptor once consent is verified or granted.
   */
  async authorize(
    agent: Agent,
    tier: ConsentTier,
    rawTarget: string | undefined,
    signal: AbortSignal,
    context?: AuthorizeRiskContext,
  ): Promise<NormalizedObservationTarget> {
    assertLiveRootAgent(this.ctx, agent)
    const target = normalizeObservationTarget(rawTarget)
    const screen = parseScreenScope(target.label)
    const risk = classifyObservationRisk({
      tier,
      rawTarget: target.label,
      ...context?.riskInput,
    })

    // Non-primary global screen control (`screen:2`, `screen:all`) is allowed ONLY as an explicit R2 multi-monitor lease.
    const isR2 = risk.rule.tier === 'R2'
    const signals = tier === 'control'
      ? [this.lifetime.signal, this.getSessionSignal(agent.session.id), this.getControlSignal(agent.session.id), signal]
      : [this.lifetime.signal, this.getSessionSignal(agent.session.id), signal]
    const combined = AbortSignal.any(signals)
    combined.throwIfAborted()

    const queueKey = `${agent.session.id}:${tier}:${target.key}`
    await this.runSerially(queueKey, async () => {
      combined.throwIfAborted()
      assertLiveRootAgent(this.ctx, agent)
      const grants = tier === 'observe' ? this.observeGrants : this.controlGrants
      if (!isR2 && grants.get(agent.session.id)?.has(target.key) === true) return

      const questions = this.ctx.get('userQuestions')
      if (questions === undefined) {
        throw new ObservationError(
          'CONSENT_UNAVAILABLE',
          'observation: 当前运行环境缺少用户问答服务（userQuestions），已默认拒绝访问',
        )
      }

      const questionId = tier === 'observe'
        ? 'avenlo-observe-consent'
        : isR2
          ? 'avenlo-control-r2-consent'
          : 'avenlo-control-consent'
      const targetDesc = screen === undefined
        ? `目标窗口「${target.label}」`
        : screen.kind === 'primary'
          ? '主屏幕'
          : screen.kind === 'all'
            ? '全部屏幕'
            : `屏幕 ${String(screen.number)}`

      let r2Token: string | undefined
      if (isR2) {
        r2Token = await this.registerR2Preview(agent.session.id, target.label, risk.triggerReason, context)
      }

      const r2IdentityParts: string[] = []
      if (context?.windowId !== undefined) r2IdentityParts.push(`windowId=${context.windowId}`)
      if (context?.pid !== undefined) r2IdentityParts.push(`pid=${String(context.pid)}`)
      if (context?.exePath !== undefined && context.exePath.length > 0) r2IdentityParts.push(`exe=${context.exePath}`)
      if (context?.controlName !== undefined && context.controlName.length > 0) r2IdentityParts.push(`control="${context.controlName}"`)
      if (context?.bounds !== undefined) {
        r2IdentityParts.push(
          `bbox={x:${String(context.bounds.x)},y:${String(context.bounds.y)},w:${String(context.bounds.w)},h:${String(context.bounds.h)}}`,
        )
      }
      if (context?.ocrOrUiaSnippet !== undefined && context.ocrOrUiaSnippet.length > 0) {
        r2IdentityParts.push(`snippet="${context.ocrOrUiaSnippet.slice(0, 120)}"`)
      }

      const questionItem = tier === 'observe'
        ? {
          id: questionId,
          question: `是否允许 Avenlo 只读观察${targetDesc}？`,
          detail: `范围：仅限读取可见窗口标题、界面摘要或截图（只读“眼睛”权限），绝不授予鼠标点击或键盘输入控制权。目标：${target.label}`,
          options: [
            { label: OBSERVE_ALLOW_SESSION_LABEL },
            { label: OBSERVE_ALLOW_ONCE_LABEL },
            { label: DENY_LABEL },
          ],
        }
        : isR2
          ? {
            id: questionId,
            header: '高风险 R2 操作确认',
            question: `高风险确认（R2）：是否允许对${targetDesc}执行「${context?.actionSummary ?? risk.triggerReason ?? '不可逆/特权控制'}」？`,
            detail:
              `风险原因：${risk.triggerReason ?? '不可逆或特权边界操作'}。`
              + `目标：${target.label}`
              + (r2IdentityParts.length > 0 ? `；标识：${r2IdentityParts.join(', ')}` : '')
              + (r2Token !== undefined ? ` [r2-preview:${r2Token}]` : ''),
            options: [
              { label: CONTROL_ALLOW_ONCE_LABEL },
              { label: CONTROL_ALLOW_SESSION_LABEL },
              { label: DENY_LABEL },
            ],
          }
          : {
            id: questionId,
            question: `警告：是否允许 Avenlo 对${targetDesc}执行键鼠控制操作？`,
            detail: `此操作属于高风险输入控制（点击、输入文本或按键），已有只读观察权限不会自动授权输入控制。目标：${target.label}`,
            options: [
              { label: CONTROL_ALLOW_ONCE_LABEL },
              { label: CONTROL_ALLOW_SESSION_LABEL },
              { label: DENY_LABEL },
            ],
          }

      let answerBatch: AskUserQuestionAnswer
      try {
        answerBatch = await questions.ask({
          agent,
          signal: combined,
          questions: [questionItem],
        })
      } catch (error: unknown) {
        if (error instanceof UserQuestionError) {
          if (error.code === 'DELEGATED_CALLER') {
            throw new ObservationError('SUBAGENT_DENIED', 'observation: 委托子任务无权发起桌面授权确认', { cause: error })
          }
          if (error.code === 'NO_PROVIDER') {
            throw new ObservationError('CONSENT_UNAVAILABLE', 'observation: 没有可用的用户问答接收端，已默认拒绝', { cause: error })
          }
          if (error.code === 'ASK_CANCELLED') {
            this.handleDenial(agent.session.id, tier, target)
          }
        }
        throw error
      } finally {
        if (r2Token !== undefined) {
          this.purgeR2Preview(agent.session.id, r2Token)
        }
      }

      combined.throwIfAborted()
      const answer = answerBatch.answers.find(item => item.id === questionId)
      const chosen = answer !== undefined && !answer.custom?.trim() && answer.selected.length === 1
        ? answer.selected[0]
        : undefined

      if (tier === 'observe') {
        if (chosen === OBSERVE_ALLOW_SESSION_LABEL) {
          this.recordGrant(this.observeGrants, agent.session.id, target)
          this.notify(agent.session.id)
          this.emitConsentChanged(agent.session.id, 'observe-granted')
          return
        }
        if (chosen === OBSERVE_ALLOW_ONCE_LABEL) {
          this.emitConsentChanged(agent.session.id, 'observe-granted-once')
          return
        }
        this.handleDenial(agent.session.id, 'observe', target)
      } else if (isR2) {
        // R2 irreversible boundaries NEVER become silent session-wide bypasses for future R2 triggers.
        if (chosen === CONTROL_ALLOW_ONCE_LABEL || chosen === CONTROL_ALLOW_SESSION_LABEL) {
          this.emitConsentChanged(agent.session.id, 'control-r2-granted-once')
          return
        }
        this.handleDenial(agent.session.id, 'control', target)
      } else {
        if (chosen === CONTROL_ALLOW_SESSION_LABEL) {
          this.recordGrant(this.controlGrants, agent.session.id, target)
          this.notify(agent.session.id)
          this.emitConsentChanged(agent.session.id, 'control-granted')
          return
        }
        if (chosen === CONTROL_ALLOW_ONCE_LABEL) {
          this.emitConsentChanged(agent.session.id, 'control-granted-once')
          return
        }
        this.handleDenial(agent.session.id, 'control', target)
      }
    })

    return target
  }

  /**
   * Track an active in-flight operation for a session so one-shot (`Allow once`) operations
   * also surface on the privacy capsule while running.
   * @param sessionId - Root session identity.
   * @param tier - Active consent tier (`'observe'` or `'control'`).
   * @param targetLabel - Human-readable target label displayed on the privacy capsule.
   * @returns Idempotent lease-release callback.
   */
  beginActiveLease(sessionId: SessionId, tier: ConsentTier, targetLabel: string): () => void {
    const token = Symbol(tier)
    const map = tier === 'observe' ? this.inFlightObserve : this.inFlightControl
    const sessionLeases = map.get(sessionId) ?? new Map<symbol, string>()
    sessionLeases.set(token, targetLabel)
    map.set(sessionId, sessionLeases)
    this.notify(sessionId)

    let released = false
    return () => {
      if (released) return
      released = true
      const current = map.get(sessionId)
      if (current !== undefined) {
        current.delete(token)
        if (current.size === 0) map.delete(sessionId)
        this.notify(sessionId)
      }
    }
  }

  /**
   * List unique human-readable target labels currently active for `tier` in `sessionId`.
   * @param sessionId - Root session identity.
   * @param tier - Consent tier (`'observe'` or `'control'`).
   * @returns Deduplicated active target labels.
   */
  activeTargets(sessionId: SessionId, tier: ConsentTier): string[] {
    const grants = tier === 'observe' ? this.observeGrants.get(sessionId) : this.controlGrants.get(sessionId)
    const leases = tier === 'observe' ? this.inFlightObserve.get(sessionId) : this.inFlightControl.get(sessionId)
    const labels = new Set<string>()
    if (grants !== undefined) {
      for (const label of grants.values()) labels.add(label)
    }
    if (leases !== undefined) {
      for (const label of leases.values()) labels.add(label)
    }
    return [...labels]
  }

  /**
   * Revoke all Tier 2 `control` grants and pending control prompts for a root session,
   * while preserving read-only `observe` grants.
   * @param sessionId - Root session identity to revoke.
   */
  revokeControlSession(sessionId: SessionId): void {
    this.bumpControlGeneration(sessionId)
    this.purgeSessionR2Previews(sessionId)
    const ctrlAbort = this.controlAborts.get(sessionId)
    this.controlAborts.delete(sessionId)
    ctrlAbort?.abort(new ObservationError('CONTROL_DENIED', 'observation: 当前轮次已中止，临时控制授权已收回'))
    const hadControl = this.controlGrants.delete(sessionId)
    const hadLease = this.inFlightControl.delete(sessionId)
    this.callbacks.onControlCleared?.(sessionId)
    if (hadControl || hadLease || ctrlAbort !== undefined) {
      this.notify(sessionId)
    }
    this.emitConsentChanged(sessionId, 'control-revoked')
  }

  /**
   * Immediately revoke all Tier 2 `control` grants and pending control prompts across every tracked session.
   * @returns Session IDs that had active control grants, leases, or abort controllers revoked.
   */
  revokeAllControlSessions(): readonly SessionId[] {
    const ids = new Set<SessionId>([
      ...this.controlGrants.keys(),
      ...this.inFlightControl.keys(),
      ...this.controlAborts.keys(),
    ])
    for (const id of ids) {
      this.revokeControlSession(id)
    }
    return [...ids]
  }

  /**
   * Revoke all `observe` and `control` grants owned by a root session, abort pending prompts, and notify state cleanup.
   * @param sessionId - Root session identity to revoke.
   */
  revokeSession(sessionId: SessionId): void {
    this.bumpControlGeneration(sessionId)
    this.purgeSessionR2Previews(sessionId)
    const sessAbort = this.sessionAborts.get(sessionId)
    this.sessionAborts.delete(sessionId)
    sessAbort?.abort(new ObservationError('OBSERVE_DENIED', 'observation: 会话观察与控制授权已被撤销'))
    const ctrlAbort = this.controlAborts.get(sessionId)
    this.controlAborts.delete(sessionId)
    ctrlAbort?.abort(new ObservationError('CONTROL_DENIED', 'observation: 会话观察与控制授权已被撤销'))

    this.observeGrants.delete(sessionId)
    this.controlGrants.delete(sessionId)
    this.inFlightObserve.delete(sessionId)
    this.inFlightControl.delete(sessionId)
    this.callbacks.onObserveCleared?.(sessionId)
    this.notify(sessionId)
    this.emitConsentChanged(sessionId, 'session-revoked')
  }

  /**
   * Immediately revoke all `observe` and `control` grants across every tracked root session.
   * @returns Session IDs whose observation and control state was revoked.
   */
  revokeAllSessions(): readonly SessionId[] {
    const ids = new Set<SessionId>([
      ...this.observeGrants.keys(),
      ...this.controlGrants.keys(),
      ...this.inFlightObserve.keys(),
      ...this.inFlightControl.keys(),
      ...this.sessionAborts.keys(),
      ...this.controlAborts.keys(),
      ...this.listeners.keys(),
    ])
    for (const id of ids) {
      this.revokeSession(id)
    }
    return [...ids]
  }

  /**
   * Subscribe to consent or lease changes for a specific root session.
   * @param sessionId - Root session identity.
   * @param listener - Callback invoked on grant or lease changes.
   * @returns Unsubscribe callback.
   */
  subscribe(sessionId: SessionId, listener: () => void): () => void {
    const set = this.listeners.get(sessionId) ?? new Set<() => void>()
    set.add(listener)
    this.listeners.set(sessionId, set)
    return () => {
      const current = this.listeners.get(sessionId)
      if (current === undefined) return
      current.delete(listener)
      if (current.size === 0) this.listeners.delete(sessionId)
    }
  }

  /**
   * Subscribe to consent or lease changes across any root session.
   * @param listener - Callback invoked on any session's grant or lease change.
   * @returns Unsubscribe callback.
   */
  subscribeAny(listener: () => void): () => void {
    this.anyListeners.add(listener)
    return () => {
      this.anyListeners.delete(listener)
    }
  }

  /**
   * Notify subscribers of an external snapshot update on `sessionId`.
   * @param sessionId - Root session identity whose listeners should fire.
   */
  notify(sessionId: SessionId): void {
    this.callbacks.onStateChanged?.(sessionId)
    const set = this.listeners.get(sessionId)
    if (set !== undefined) {
      for (const listener of [...set]) {
        listener()
      }
    }
    for (const listener of [...this.anyListeners]) {
      listener()
    }
  }

  /**
   * Check whether a root session currently holds a saved session-level grant for the given tier and target.
   * @param sessionId - Root session identity.
   * @param tier - Consent tier (`'observe'` or `'control'`).
   * @param rawTarget - Optional raw target selector normalized before lookup.
   * @returns `true` when a saved session grant exists for the normalized target.
   */
  hasSessionGrant(sessionId: SessionId, tier: ConsentTier, rawTarget?: string): boolean {
    const target = normalizeObservationTarget(rawTarget)
    const grants = tier === 'observe' ? this.observeGrants : this.controlGrants
    return grants.get(sessionId)?.has(target.key) === true
  }

  /**
   * Revoke a root session and release all per-session tracking maps (`controlGenerations`, listeners) on teardown.
   * @param sessionId - Root session identity being disposed.
   */
  disposeSession(sessionId: SessionId): void {
    this.revokeSession(sessionId)
    this.controlGenerations.delete(sessionId)
    this.listeners.delete(sessionId)
    this.r2Listeners.delete(sessionId)
  }

  /**
   * Abort pending consent prompts and clear all in-memory grants and ephemeral R2 previews on plugin unload.
   */
  dispose(): void {
    if (this.r2SweepTimer !== undefined) {
      clearInterval(this.r2SweepTimer)
      this.r2SweepTimer = undefined
    }
    const reason = new ObservationError('CONSENT_UNAVAILABLE', 'avenlo-observation unloaded')
    this.lifetime.abort(reason)
    for (const ctrl of this.sessionAborts.values()) ctrl.abort(reason)
    for (const ctrl of this.controlAborts.values()) ctrl.abort(reason)
    this.sessionAborts.clear()
    this.controlAborts.clear()
    this.observeGrants.clear()
    this.controlGrants.clear()
    this.controlGenerations.clear()
    this.inFlightObserve.clear()
    this.inFlightControl.clear()
    this.r2Previews.clear()
    this.activeR2BySession.clear()
    this.r2Listeners.clear()
    this.listeners.clear()
    this.anyListeners.clear()
    this.queues.clear()
  }

  private ensureR2SweepTimer(): void {
    if (this.r2SweepTimer !== undefined || this.lifetime.signal.aborted) return
    const timer = setInterval(() => {
      this.pruneExpiredR2Previews()
      if (this.r2Previews.size === 0 && this.r2SweepTimer !== undefined) {
        clearInterval(this.r2SweepTimer)
        this.r2SweepTimer = undefined
      }
    }, 30_000)
    if (typeof timer === 'object' && typeof timer.unref === 'function') {
      timer.unref()
    }
    this.r2SweepTimer = timer
  }

  private async registerR2Preview(
    sessionId: SessionId,
    targetLabel: string,
    triggerReason: string | undefined,
    context?: AuthorizeRiskContext,
  ): Promise<string> {
    this.pruneExpiredR2Previews()
    const token = randomUUID()
    let pngBase64: string | undefined
    if (context?.screenshotPng !== undefined && context.screenshotPng.byteLength > 0) {
      let imageRect = context.bounds ?? { x: 0, y: 0, w: 48, h: 24 }
      if (context.bounds !== undefined && context.screenshotGeometry !== undefined) {
        const g = context.screenshotGeometry
        const scaleX = g.outputWidth / Math.max(1, g.cropWidth)
        const scaleY = g.outputHeight / Math.max(1, g.cropHeight)
        imageRect = {
          x: Math.round((context.bounds.x - g.captureLeft) * scaleX),
          y: Math.round((context.bounds.y - g.captureTop) * scaleY),
          w: Math.max(8, Math.round(context.bounds.w * scaleX)),
          h: Math.max(8, Math.round(context.bounds.h * scaleY)),
        }
      }
      const highlighted = await annotatePngWithHighlightBoxAsync(context.screenshotPng, imageRect)
      pngBase64 = Buffer.from(highlighted).toString('base64')
    }

    const preview: R2ConfirmationPreview = {
      token,
      sessionId,
      actionSummary: context?.actionSummary ?? triggerReason ?? '高风险桌面控制',
      targetLabel,
      ...(context?.windowId === undefined ? {} : { windowId: context.windowId }),
      ...(context?.pid === undefined ? {} : { pid: context.pid }),
      ...(context?.exePath === undefined ? {} : { exePath: context.exePath }),
      ...(context?.controlName === undefined ? {} : { controlName: context.controlName }),
      ...(context?.bounds === undefined ? {} : { bounds: context.bounds }),
      ...(context?.ocrOrUiaSnippet === undefined ? {} : { ocrOrUiaSnippet: context.ocrOrUiaSnippet }),
      ...(pngBase64 === undefined ? {} : { pngBase64 }),
      expiresAt: Date.now() + R2_PREVIEW_TTL_MS,
    }
    this.r2Previews.set(token, preview)
    this.activeR2BySession.set(sessionId, token)
    this.ensureR2SweepTimer()
    this.notifyR2Listeners(sessionId)
    return token
  }

  private purgeR2Preview(sessionId: SessionId, token: string): void {
    const deleted = this.r2Previews.delete(token)
    if (this.activeR2BySession.get(sessionId) === token) {
      this.activeR2BySession.delete(sessionId)
    }
    if (deleted) {
      this.notifyR2Listeners(sessionId)
    }
  }

  private purgeSessionR2Previews(sessionId: SessionId): void {
    let changed = false
    for (const [token, preview] of this.r2Previews.entries()) {
      if (preview.sessionId === sessionId) {
        this.r2Previews.delete(token)
        changed = true
      }
    }
    if (this.activeR2BySession.delete(sessionId)) {
      changed = true
    }
    if (changed) {
      this.notifyR2Listeners(sessionId)
    }
  }

  private pruneExpiredR2Previews(): void {
    const now = Date.now()
    for (const [token, preview] of this.r2Previews.entries()) {
      if (preview.expiresAt <= now) {
        this.r2Previews.delete(token)
        const sid = SessionId(preview.sessionId)
        if (this.activeR2BySession.get(sid) === token) {
          this.activeR2BySession.delete(sid)
          this.notifyR2Listeners(sid)
        }
      }
    }
  }

  private notifyR2Listeners(sessionId: SessionId): void {
    const set = this.r2Listeners.get(sessionId)
    if (set === undefined) return
    for (const listener of [...set]) {
      listener()
    }
  }

  private bumpControlGeneration(sessionId: SessionId): void {
    this.controlGenerations.set(sessionId, (this.controlGenerations.get(sessionId) ?? 0) + 1)
  }

  private emitConsentChanged(sessionId: SessionId, reason: string): void {
    emitObservationConsentChanged(this.ctx, {
      sessionId,
      controlGeneration: this.controlGeneration(sessionId),
      reason,
    })
  }

  private recordGrant(
    map: Map<SessionId, Map<string, string>>,
    sessionId: SessionId,
    target: NormalizedObservationTarget,
  ): void {
    const sessionMap = map.get(sessionId) ?? new Map<string, string>()
    sessionMap.set(target.key, target.label)
    map.set(sessionId, sessionMap)
  }

  private handleDenial(sessionId: SessionId, tier: ConsentTier, target: NormalizedObservationTarget): never {
    if (tier === 'observe') {
      const existing = this.observeGrants.get(sessionId)
      existing?.delete(target.key)
      if (existing === undefined || existing.size === 0) {
        this.observeGrants.delete(sessionId)
        this.callbacks.onObserveCleared?.(sessionId)
      }
      this.notify(sessionId)
      this.emitConsentChanged(sessionId, 'observe-denied')
      throw new ObservationError('OBSERVE_DENIED', `observation: 用户拒绝了对「${target.label}」的只读观察请求`)
    }
    const existingControl = this.controlGrants.get(sessionId)
    existingControl?.delete(target.key)
    if (existingControl?.size === 0) {
      this.controlGrants.delete(sessionId)
    }
    this.notify(sessionId)
    this.emitConsentChanged(sessionId, 'control-denied')
    throw new ObservationError('CONTROL_DENIED', `observation: 用户拒绝了对「${target.label}」的键鼠控制操作请求`)
  }

  private async runSerially(key: string, task: () => Promise<void>): Promise<void> {
    const previous = this.queues.get(key) ?? Promise.resolve()
    const current = previous.then(task, task)
    this.queues.set(key, current)
    try {
      await current
    } finally {
      if (this.queues.get(key) === current) {
        this.queues.delete(key)
      }
    }
  }
}
