/**
 * Hybrid Vision + UIA/OCR interactive coordinate anchor extraction, smart focus-chaining predicates,
 * and procedural skill-candidate synthesis for Skydive streaming execution.
 * @module @deepseek-ai/dsh-avenlo-observation/src/skydive-anchors
 */
import type { CaptureGeometry, OcrTextLine, UiElementNode, UiTreeSnapshot } from './types.ts'
import { isPlainObject, sanitizeUiText } from './ui-tree-utils.ts'

/** Compact normalized `[0..1000]` interactive target anchor injected into Skydive vision planning. */
export interface SkydiveAnchorHint {
  readonly id: string
  readonly role: string
  readonly name: string
  readonly cx: number
  readonly cy: number
  readonly focused?: true
}

/** Synthesized procedural skill candidate emitted after a multi-step Skydive stream succeeds. */
export interface SkydiveSkillCandidate {
  readonly suggestedName: string
  readonly target: string
  readonly stepCount: number
  readonly actions: readonly string[]
}

/** Maximum normalized UIA/OCR interactive anchors injected per planning frame. */
export const MAX_SKYDIVE_ANCHORS = 36
const MIN_OCR_ANCHOR_CONFIDENCE = 0.75
const PASSWORD_LABEL_RE = /(?:password|passcode|passwd|pwd|pin|密码|口令|密钥)/iu
const INTERACTIVE_ROLES = new Set([
  'button', 'pushbutton', 'togglebutton', 'menubutton', 'edit', 'textbox',
  'tabitem', 'menuitem', 'hyperlink', 'link', 'checkbox', 'combobox',
  'listitem', 'dataitem', 'radiobutton', 'slider', 'spinner', 'splitbutton',
  'treeitem', 'switch', 'toggle',
])

function normalizeAnchorRole(role: string): string {
  return role.trim().toLowerCase().replace(/^controltype\./u, '').replace(/control$/u, '')
}
/** Maximum normalized full-frame MAD allowing keyboard focus-chaining (`click -> type -> press`) without replanning. */
export const FOCUS_CHAIN_MAX_MAD = 0.08
const CHAINABLE_FOLLOWUP_ACTIONS = new Set(['type_text', 'press_key', 'hotkey'])

function toNorm1000(value: number, origin: number, span: number): number | undefined {
  if (!Number.isFinite(value) || !Number.isFinite(origin) || !Number.isFinite(span) || span <= 0) return undefined
  const norm = Math.round(((value - origin) / span) * 1000)
  if (norm < 0 || norm > 1000) return undefined
  return norm
}

const WORD_CHAR_RE = /[\p{Script=Han}A-Za-z0-9]/gu
const NON_WORD_SYMBOL_RE = /[^\p{Script=Han}A-Za-z0-9\s]/gu
const SINGLE_HAN_RE = /^\p{Script=Han}$/u
const SPACED_HAN_RE = /^\p{Script=Han}(?:\s+\p{Script=Han})+$/u

function isReadableOcrAnchorText(text: string): boolean {
  const trimmed = text.trim()
  const compact = trimmed.replace(/\s+/gu, '')
  if (SINGLE_HAN_RE.test(compact)) return true
  const wordChars = trimmed.match(WORD_CHAR_RE)?.length ?? 0
  if (wordChars < 2) return false
  if (!SPACED_HAN_RE.test(trimmed)) {
    const tokens = trimmed.split(/\s+/u).filter(t => t.length > 0)
    if (tokens.length >= 4 && tokens.filter(t => t.length === 1).length / tokens.length >= 0.6) return false
  }
  const symbols = trimmed.match(NON_WORD_SYMBOL_RE)?.length ?? 0
  if (symbols / Math.max(1, compact.length) > 0.45) return false
  return true
}

function projectUiNode(node: UiElementNode, geometry: CaptureGeometry): SkydiveAnchorHint | undefined {
  if (node.isPassword === true || node.enabled === false) return undefined
  const label = sanitizeUiText(node.name || node.automationId || '', 48).trim()
  if (label.length === 0 || PASSWORD_LABEL_RE.test(label)) return undefined
  const role = sanitizeUiText(node.role, 24).trim() || 'control'
  if (node.bounds.w < 4 || node.bounds.h < 4) return undefined
  const cx = toNorm1000(node.bounds.x + node.bounds.w / 2, geometry.captureLeft, geometry.cropWidth)
  const cy = toNorm1000(node.bounds.y + node.bounds.h / 2, geometry.captureTop, geometry.cropHeight)
  if (cx === undefined || cy === undefined) return undefined
  return {
    id: node.id,
    role,
    name: label,
    cx,
    cy,
    ...(node.isFocused === true ? { focused: true as const } : {}),
  }
}

/**
 * Project cached UIA elements and local OCR lines into compact `[0..1000]` normalized anchors
 * matching {@link SkydiveLineParser}'s coordinate grid. Never executes live I/O or exposes password fields.
 */
export function extractSkydiveAnchors(input: {
  readonly geometry: CaptureGeometry
  readonly uiTree?: UiTreeSnapshot
  readonly uiElements?: Iterable<UiElementNode>
  readonly ocrLines?: readonly OcrTextLine[]
  readonly ocrCoordinateSize?: { readonly width: number; readonly height: number }
}): SkydiveAnchorHint[] {
  const { geometry, uiTree, uiElements, ocrLines, ocrCoordinateSize } = input
  const anchors: SkydiveAnchorHint[] = []
  const occupied: Array<{ readonly cx: number; readonly cy: number }> = []
  const isNearExisting = (cx: number, cy: number): boolean =>
    occupied.some(pt => Math.abs(pt.cx - cx) <= 10 && Math.abs(pt.cy - cy) <= 10)

  const rawNodes = uiElements !== undefined ? [...uiElements] : (uiTree?.elements ?? [])
  if (rawNodes.length > 0) {
    const sorted = [...rawNodes].sort((a, b) => {
      const aInteractive = INTERACTIVE_ROLES.has(normalizeAnchorRole(a.role)) ? 0 : 1
      const bInteractive = INTERACTIVE_ROLES.has(normalizeAnchorRole(b.role)) ? 0 : 1
      if (aInteractive !== bInteractive) return aInteractive - bInteractive
      const aFocused = a.isFocused === true ? 0 : 1
      const bFocused = b.isFocused === true ? 0 : 1
      return aFocused - bFocused
    })
    for (const node of sorted) {
      if (anchors.length >= MAX_SKYDIVE_ANCHORS) break
      const projected = projectUiNode(node, geometry)
      if (projected === undefined || isNearExisting(projected.cx, projected.cy)) continue
      anchors.push(projected)
      occupied.push({ cx: projected.cx, cy: projected.cy })
    }
  }

  const ocrCoordinateMatches = ocrCoordinateSize === undefined
    || (ocrCoordinateSize.width === geometry.outputWidth && ocrCoordinateSize.height === geometry.outputHeight)
  if (ocrLines !== undefined && ocrCoordinateMatches && anchors.length < MAX_SKYDIVE_ANCHORS) {
    let ocrIndex = 0
    for (const line of ocrLines) {
      if (anchors.length >= MAX_SKYDIVE_ANCHORS) break
      if (line.bounds.w < 4 || line.bounds.h < 4) continue
      if (line.confidence !== undefined && line.confidence < MIN_OCR_ANCHOR_CONFIDENCE) continue
      // Skydive captures are downscaled <= 1568px where WinRT produces garbled Chinese anchors.
      if (line.engine === 'windows_media_ocr') continue
      const text = sanitizeUiText(line.text, 48).trim()
      if (text.length === 0 || !isReadableOcrAnchorText(text) || PASSWORD_LABEL_RE.test(text)) continue
      const cx = toNorm1000(line.bounds.x + line.bounds.w / 2, 0, geometry.outputWidth)
      const cy = toNorm1000(line.bounds.y + line.bounds.h / 2, 0, geometry.outputHeight)
      if (cx === undefined || cy === undefined || isNearExisting(cx, cy)) continue
      ocrIndex += 1
      anchors.push({ id: `ocr${String(ocrIndex)}`, role: 'text', name: text, cx, cy })
      occupied.push({ cx, cy })
    }
  }

  return anchors
}

/**
 * Determine whether a verified `click` that produced only a localized focus change (`mad <= 0.08`,
 * same window, non-R2) may seamlessly chain into an immediately following keyboard action
 * (`type_text`, `press_key`, or `hotkey`) from the same streaming LLM turn without a full replan round-trip.
 */
export function canChainNextStreamStep(params: {
  readonly previousAction: string | undefined
  readonly nextAction: string
  readonly lastChangeDiff: unknown
}): boolean {
  if (params.previousAction !== 'click' && params.previousAction !== 'type_text') return false
  if (!CHAINABLE_FOLLOWUP_ACTIONS.has(params.nextAction)) return false
  if (!isPlainObject(params.lastChangeDiff) || params.lastChangeDiff.changed !== true) return false
  const vMad = params.lastChangeDiff.visualDiffMad
  const sMad = params.lastChangeDiff.madScore
  const mad = typeof vMad === 'number' && Number.isFinite(vMad)
    ? vMad
    : (typeof sMad === 'number' && Number.isFinite(sMad) ? sMad : undefined)
  if (mad !== undefined) {
    return mad >= 0 && mad <= FOCUS_CHAIN_MAX_MAD
  }
  return params.lastChangeDiff.verificationSource === 'uia'
}

/**
 * Synthesize a PII-safe procedural skill candidate summary after a multi-step Skydive stream succeeds,
 * ready for explicit user-confirmed saving into `DesktopSkillStore` (`<500ms` 0-LLM replay).
 */
export function buildSkydiveSkillCandidate(params: {
  readonly instruction: string
  readonly target: string
  readonly completed: readonly Readonly<Record<string, unknown>>[]
}): SkydiveSkillCandidate | undefined {
  if (params.completed.length < 2) return undefined
  const suggestedName = sanitizeUiText(params.instruction, 40).trim() || '桌面流程'
  const actions = params.completed.map(step => (typeof step.action === 'string' ? step.action : 'step'))
  return {
    suggestedName,
    target: sanitizeUiText(params.target, 64).trim() || 'screen',
    stepCount: params.completed.length,
    actions,
  }
}
