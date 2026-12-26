/**
 * Pure boundary validation and risk-gating helpers for WinCOM & Win11 MCP L1 connectors.
 * Enforces strict absolute local Windows drive paths and Excel/WPS formula-injection rejection.
 */
import { z } from 'zod'
import { classifyObservationRisk } from './consent.ts'
import { pickDefined } from './internal-utils.ts'
import { ObservationError } from './types.ts'
import type { L1ConnectorAction, ObservationRiskTier } from './types.ts'
import { sanitizeUiText } from './ui-tree-utils.ts'

/** Supported WinCOM application identifiers mapped to strict COM ProgID allowlists. */
export type WinComAppKind = 'excel' | 'wps_et' | 'word' | 'wps_writer'

/** Strictly enumerated WinCOM structured read/write/export operations. */
export type WinComOperation =
  | 'read_range'
  | 'list_sheets'
  | 'get_workbook_info'
  | 'write_range'
  | 'set_cell_value'
  | 'save_workbook'
  | 'read_document_text'
  | 'get_document_info'
  | 'insert_document_text'
  | 'save_document'
  | 'export_pdf'
  | 'save_as_overwrite'

const WINCOM_PROGIDS: Readonly<Record<WinComAppKind, readonly string[]>> = {
  excel: ['Excel.Application'],
  wps_et: ['KET.Application', 'ET.Application'],
  word: ['Word.Application'],
  wps_writer: ['KWPS.Application', 'WPS.Application'],
}

const WINCOM_SPREADSHEET_APPS = new Set<WinComAppKind>(['excel', 'wps_et'])
const WINCOM_DOCUMENT_APPS = new Set<WinComAppKind>(['word', 'wps_writer'])

const WINCOM_READ_OPS = new Set<WinComOperation>([
  'read_range',
  'list_sheets',
  'get_workbook_info',
  'read_document_text',
  'get_document_info',
])

const WINCOM_R2_OPS = new Set<WinComOperation>(['export_pdf', 'save_as_overwrite'])

const WINCOM_SPREADSHEET_OPS = new Set<WinComOperation>([
  'read_range',
  'list_sheets',
  'get_workbook_info',
  'write_range',
  'set_cell_value',
  'save_workbook',
  'export_pdf',
  'save_as_overwrite',
])

const WINCOM_DOCUMENT_OPS = new Set<WinComOperation>([
  'read_document_text',
  'get_document_info',
  'insert_document_text',
  'save_document',
  'export_pdf',
  'save_as_overwrite',
])

const A1_RANGE_RE = /^[A-Z]{1,3}[1-9][0-9]{0,5}(?::[A-Z]{1,3}[1-9][0-9]{0,5})?$/u
const A1_CELL_RE = /^[A-Z]{1,3}[1-9][0-9]{0,5}$/u
const SHEET_NAME_FORBIDDEN_RE = /[\r\n\0:/\\?*[\]]/u
const FULLWIDTH_FORMULA_MAP: Readonly<Record<string, string>> = { '＝': '=', '＋': '+', '－': '-', '＠': '@' }
const FORMULA_DANGEROUS_RE = /(?:\||\b(?:cmd|powershell|wscript|cscript|mshta|webservice|importxml|hyperlink|exec|eval|call|register)\b)/iu
const FORMULA_EXPR_RE = new RegExp(
  '^[+@-]\\s*[A-Za-z_][A-Za-z0-9_.]*\\(|^[+-]\\s*(?:[A-Za-z]{1,3}\\d|\\d+(?:\\.\\d+)?\\s*[+\\-*/^=])',
  'u',
)
const PATH_FORBIDDEN_CHARS_RE = /[\u0000-\u001F\u007F`$|;&<>?*"]/u
const ABS_WIN_DRIVE_PREFIX_RE = /^[A-Za-z]:[\\/]/u
const WIN_RESERVED_DEVICE_RE = /^(?:con|prn|aux|nul|conin\$|conout\$|com[0-9¹²³]|lpt[0-9¹²³])\s*(?:\.|$)/iu

const MAX_WRITE_ROWS = 100
const MAX_WRITE_COLS = 50
const MAX_WRITE_CELLS = 1000
const MAX_TEXT_LENGTH = 8192

const WinComAppSchema = z.enum(['excel', 'wps_et', 'word', 'wps_writer'])
const WinComOperationSchema = z.enum([
  'read_range',
  'list_sheets',
  'get_workbook_info',
  'write_range',
  'set_cell_value',
  'save_workbook',
  'read_document_text',
  'get_document_info',
  'insert_document_text',
  'save_document',
  'export_pdf',
  'save_as_overwrite',
])

const SafeScalarSchema = z.union([z.string().max(4096), z.number(), z.boolean(), z.null()])

/** Validated and normalized WinCOM execution payload passed to COM runner. */
export interface ValidatedWinComPayload {
  readonly app: WinComAppKind
  readonly operation: WinComOperation
  readonly progIdCandidates: readonly string[]
  readonly riskTier: ObservationRiskTier
  readonly sheet?: string
  readonly range?: string
  readonly cell?: string
  readonly value?: string | number | boolean | null
  readonly values?: ReadonlyArray<ReadonlyArray<string | number | boolean | null>>
  readonly text?: string
  readonly outputPath?: string
  readonly maxChars?: number
  readonly targetName?: string
}

/** Injectable execution contract for WinCOM operations (unit tests or native Windows runner). */
export interface WinComExecutionInput {
  readonly progId: string
  readonly payload: ValidatedWinComPayload
}

/** Options configuring {@link createWinComL1Connector}. */
export interface WinComL1ConnectorOptions {
  /** Platform override (defaults to `process.platform`). */
  readonly platform?: NodeJS.Platform
  /** Enforce R1/R2 risk-tier consent flags (`r1Consented` / `r2Confirmed`), default `true`. */
  readonly enforceRiskGate?: boolean
  /** Optional COM ProgID availability probe override (returns resolved ProgID or `null`). */
  readonly probeProgId?: (candidates: readonly string[], signal: AbortSignal) => Promise<string | null>
  /** Optional COM execution runner override (for deterministic tests). */
  readonly executeCom?: (input: WinComExecutionInput, signal: AbortSignal) => Promise<Readonly<Record<string, unknown>>>
  /** Subprocess timeout in milliseconds for default Windows COM bridge (default 8000). */
  readonly timeoutMs?: number
}

function assertSafeSheetName(raw: unknown): string | undefined {
  if (raw === undefined) return undefined
  if (typeof raw !== 'string') {
    throw new ObservationError('INVALID_ACTION', 'wincom: sheet 参数必须是字符串')
  }
  const trimmed = raw.trim()
  if (trimmed.length === 0 || trimmed.length > 64 || SHEET_NAME_FORBIDDEN_RE.test(trimmed)) {
    throw new ObservationError('INVALID_ACTION', 'wincom: sheet 名称包含非法字符或长度超限')
  }
  return trimmed
}

function assertSafeRange(raw: unknown, singleCellOnly: boolean): string {
  if (typeof raw !== 'string') {
    throw new ObservationError('INVALID_ACTION', 'wincom: 必须提供有效的 A1 单元格或区域坐标')
  }
  const normalized = raw.trim().toUpperCase()
  const pattern = singleCellOnly ? A1_CELL_RE : A1_RANGE_RE
  if (!pattern.test(normalized)) {
    throw new ObservationError('INVALID_ACTION', `wincom: 非法 A1 区域格式 "${raw.slice(0, 32)}"`)
  }
  return normalized
}

function assertSafeScalarCellValue(value: unknown): string | number | boolean | null {
  const parsed = SafeScalarSchema.safeParse(value)
  if (!parsed.success) {
    throw new ObservationError('INVALID_ACTION', 'wincom: 单元格仅允许有限标量值（string/number/boolean/null）')
  }
  if (typeof parsed.data === 'string') {
    if (parsed.data.includes('\0')) {
      throw new ObservationError('INVALID_ACTION', 'wincom: 检测到潜在公式或控制字符注入，已拒绝写入')
    }
    const stripped = parsed.data.replace(/\p{Cf}+/gu, '').trimStart()
    const lead = stripped.replace(/^[＝＋－＠]/u, ch => FULLWIDTH_FORMULA_MAP[ch] ?? ch)
    if (lead.startsWith('=')) {
      throw new ObservationError('INVALID_ACTION', 'wincom: L1 结构化写入不允许任意公式求值表达式')
    }
    if (/^[+@-]/u.test(lead) && (FORMULA_DANGEROUS_RE.test(lead) || FORMULA_EXPR_RE.test(lead))) {
      throw new ObservationError('INVALID_ACTION', 'wincom: 检测到潜在公式或控制字符注入，已拒绝写入')
    }
  }
  return parsed.data
}

function assertSafeOutputPath(raw: unknown): string {
  if (typeof raw !== 'string') throw new ObservationError('INVALID_ACTION', 'wincom: 导出或另存目标必须提供有效路径字符串')
  const trimmed = raw.trim()
  if (trimmed.length === 0 || trimmed.length > 260 || PATH_FORBIDDEN_CHARS_RE.test(trimmed)) {
    throw new ObservationError('INVALID_ACTION', 'wincom: 目标路径包含非法字符或长度超限')
  }
  if (!ABS_WIN_DRIVE_PREFIX_RE.test(trimmed) || /[\\/]$/u.test(trimmed)) {
    throw new ObservationError('INVALID_ACTION', 'wincom: 目标路径必须是明确的本地绝对盘符文件路径')
  }
  const withoutDrive = trimmed.slice(2)
  if (withoutDrive.includes(':')) {
    throw new ObservationError('INVALID_ACTION', 'wincom: 目标路径禁止包含非法冒号或 ADS 流')
  }
  const segments = withoutDrive.slice(1).split(/[\\/]/u)
  if (segments.length === 0 || segments.some(seg => seg.length === 0 || seg === '.' || seg === '..'
    || /[.\s]$/u.test(seg) || WIN_RESERVED_DEVICE_RE.test(seg))) {
    throw new ObservationError('INVALID_ACTION', 'wincom: 目标路径禁止包含空段、.. 路径穿越、尾随点空格或 Windows 保留设备名')
  }
  return trimmed
}

/** Validate and normalize one incoming WinCOM {@link L1ConnectorAction}. */
export function validateWinComAction(action: L1ConnectorAction): ValidatedWinComPayload {
  const opParsed = WinComOperationSchema.safeParse(action.operation.trim())
  if (!opParsed.success) {
    throw new ObservationError('INVALID_ACTION', `wincom: 不受支持或存在风险的操作 "${action.operation}"`)
  }
  const operation = opParsed.data
  const rawApp = typeof action.params.app === 'string'
    ? action.params.app.trim().toLowerCase()
    : (action.target ?? '').trim().toLowerCase()
  const appParsed = WinComAppSchema.safeParse(rawApp)
  if (!appParsed.success) {
    throw new ObservationError('INVALID_ACTION', `wincom: 不受支持的应用类型 "${rawApp}"`)
  }
  const app = appParsed.data
  if (WINCOM_SPREADSHEET_APPS.has(app) && !WINCOM_SPREADSHEET_OPS.has(operation)) {
    throw new ObservationError('INVALID_ACTION', `wincom: 表格应用 ${app} 不支持文档操作 ${operation}`)
  }
  if (WINCOM_DOCUMENT_APPS.has(app) && !WINCOM_DOCUMENT_OPS.has(operation)) {
    throw new ObservationError('INVALID_ACTION', `wincom: 文档应用 ${app} 不支持表格操作 ${operation}`)
  }

  const progIdCandidates = WINCOM_PROGIDS[app]
  const riskTier: ObservationRiskTier = WINCOM_READ_OPS.has(operation)
    ? 'R0'
    : (WINCOM_R2_OPS.has(operation) ? 'R2' : 'R1')

  const sheet = assertSafeSheetName(action.params.sheet)
  let range: string | undefined
  let cell: string | undefined
  let value: string | number | boolean | null | undefined
  let values: Array<Array<string | number | boolean | null>> | undefined
  let text: string | undefined
  let outputPath: string | undefined
  let maxChars: number | undefined

  if (operation === 'read_range') {
    range = assertSafeRange(action.params.range, false)
  } else if (operation === 'set_cell_value') {
    cell = assertSafeRange(action.params.cell, true)
    value = assertSafeScalarCellValue(action.params.value)
  } else if (operation === 'write_range') {
    range = assertSafeRange(action.params.range, false)
    if (!Array.isArray(action.params.values) || action.params.values.length === 0 || action.params.values.length > MAX_WRITE_ROWS) {
      throw new ObservationError('INVALID_ACTION', 'wincom: write_range 需要 1..100 行二维数组')
    }
    let totalCells = 0
    const normalizedRows: Array<Array<string | number | boolean | null>> = []
    for (const row of action.params.values) {
      if (!Array.isArray(row) || row.length === 0 || row.length > MAX_WRITE_COLS) {
        throw new ObservationError('INVALID_ACTION', 'wincom: write_range 每行需要 1..50 列')
      }
      totalCells += row.length
      if (totalCells > MAX_WRITE_CELLS) {
        throw new ObservationError('INVALID_ACTION', 'wincom: write_range 单元格总数超出 1000 上限')
      }
      normalizedRows.push(row.map(item => assertSafeScalarCellValue(item)))
    }
    values = normalizedRows
  } else if (operation === 'insert_document_text') {
    if (typeof action.params.text !== 'string' || action.params.text.length === 0 || action.params.text.length > MAX_TEXT_LENGTH) {
      throw new ObservationError('INVALID_ACTION', 'wincom: insert_document_text 的 text 长度必须在 1..8192 之间')
    }
    if (action.params.text.includes('\0')) {
      throw new ObservationError('INVALID_ACTION', 'wincom: text 不允许包含空字节')
    }
    text = action.params.text
  } else if (operation === 'read_document_text') {
    if (action.params.maxChars !== undefined) {
      if (
        typeof action.params.maxChars !== 'number'
        || !Number.isInteger(action.params.maxChars)
        || action.params.maxChars < 1
        || action.params.maxChars > 32_768
      ) {
        throw new ObservationError('INVALID_ACTION', 'wincom: maxChars 必须是 1..32768 的整数')
      }
      maxChars = action.params.maxChars
    }
  } else if (operation === 'export_pdf' || operation === 'save_as_overwrite') {
    outputPath = assertSafeOutputPath(action.params.outputPath)
  }

  return {
    app,
    operation,
    progIdCandidates,
    riskTier,
    ...pickDefined({
      sheet,
      range,
      cell,
      value,
      values,
      text,
      outputPath,
      maxChars,
      targetName: typeof action.params.targetName === 'string' && action.params.targetName.trim().length > 0
        ? sanitizeUiText(action.params.targetName, 120)
        : undefined,
    }),
  }
}

/** Enforce R1/R2 risk-tier consent flags shared by WinCOM and Win11 MCP L1 connectors. */
export function enforceRiskConsent(
  tier: ObservationRiskTier,
  riskInput: Parameters<typeof classifyObservationRisk>[0],
  params: Readonly<Record<string, unknown>>,
  prefix: 'wincom' | 'win11_mcp',
  subject: string,
): void {
  const classified = classifyObservationRisk(riskInput)
  const effectiveTier: ObservationRiskTier = tier === 'R2' || classified.rule.tier === 'R2' ? 'R2' : tier
  if (effectiveTier === 'R1' && params.r1Consented !== true) {
    const detail = prefix === 'wincom'
      ? '状态变更，缺少显式 R1 控制授权 (r1Consented)'
      : '变更操作，缺少 r1Consented 授权'
    throw new ObservationError('CONTROL_DENIED', `${prefix}: ${subject} 属于 R1 ${detail}`)
  }
  if (effectiveTier === 'R2' && params.r2Confirmed !== true) {
    const detail = prefix === 'wincom'
      ? '不可逆/覆盖边界，缺少显式 R2 用户确认 (r2Confirmed)'
      : '高风险操作，缺少 r2Confirmed 确认'
    throw new ObservationError('CONTROL_DENIED', `${prefix}: ${subject} 属于 R2 ${detail}`)
  }
}

/** Enforce R1/R2 risk consent specifically for a validated WinCOM payload. */
export function enforceWinComRiskGate(
  payload: ValidatedWinComPayload,
  params: Readonly<Record<string, unknown>>,
): void {
  enforceRiskConsent(
    payload.riskTier,
    {
      tier: payload.riskTier === 'R0' ? 'observe' : 'control',
      actionKind: payload.operation,
      processName: payload.app,
      ...(payload.operation === 'save_as_overwrite'
        ? { elementName: 'overwrite save_as_overwrite' }
        : (payload.targetName === undefined ? {} : { elementName: payload.targetName })),
    },
    params,
    'wincom',
    `操作 ${payload.operation}`,
  )
}
