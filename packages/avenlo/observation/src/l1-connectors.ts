/**
 * Structured L1 connectors executed before GUI fallback:
 * 1. WinCOM L1 Adapter (`excel`, `wps_et`, `word`, `wps_writer`) with strict parameter validation,
 *    R0/R1/R2 risk gating, zero eval/shell injection, and graceful fallback when COM ProgID is absent.
 * 2. Windows 11 MCP Registry Discovery & Routing (`win11_mcp`) inspecting OS-registered local MCP
 *    app capability manifests read-only and routing structured app actions prior to GUI fallback.
 */
import { execFile } from 'node:child_process'
import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import { classifyObservationRisk } from './consent.ts'
import { ObservationError, toAbortedObservationError } from './types.ts'
import type {
  L1ConnectorAction,
  L1ConnectorProvider,
  L1ConnectorResult,
  ObservationRiskTier,
} from './types.ts'
import { assertSignalNotAborted, isPlainObject, sanitizeUiText, scrubUiSecretValue } from './ui-tree-utils.ts'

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

const WINCOM_R2_OPS = new Set<WinComOperation>([
  'export_pdf',
  'save_as_overwrite',
])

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
const FORMULA_INJECTION_RE = /^[\t\r\n ]*[=+@-].*(?:\||cmd|powershell|wscript|cscript|mshta|webservice|importxml|hyperlink)/iu
const PATH_INJECTION_RE = /[\0\r\n`$|;&<>]/u
const MCP_IDENTIFIER_RE = /^[A-Za-z0-9_.:-]{1,128}$/u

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

const SafeScalarSchema = z.union([
  z.string().max(4096),
  z.number(),
  z.boolean(),
  z.null(),
])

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
    if (parsed.data.includes('\0') || FORMULA_INJECTION_RE.test(parsed.data)) {
      throw new ObservationError('INVALID_ACTION', 'wincom: 检测到潜在公式或控制字符注入，已拒绝写入')
    }
    if (parsed.data.trimStart().startsWith('=')) {
      throw new ObservationError('INVALID_ACTION', 'wincom: L1 结构化写入不允许任意公式求值表达式')
    }
  }
  return parsed.data
}

function assertSafeOutputPath(raw: unknown): string {
  if (typeof raw !== 'string') {
    throw new ObservationError('INVALID_ACTION', 'wincom: 导出或另存目标必须提供有效路径字符串')
  }
  const trimmed = raw.trim()
  if (trimmed.length === 0 || trimmed.length > 260 || PATH_INJECTION_RE.test(trimmed)) {
    throw new ObservationError('INVALID_ACTION', 'wincom: 目标路径包含非法字符或长度超限')
  }
  if (trimmed.startsWith('\\\\')) {
    throw new ObservationError('INVALID_ACTION', 'wincom: 禁止向远程 UNC 网络路径执行 L1 写入')
  }
  const segments = trimmed.split(/[\\/]/u)
  if (segments.some(seg => seg === '..')) {
    throw new ObservationError('INVALID_ACTION', 'wincom: 目标路径禁止包含 .. 路径穿越片段')
  }
  return trimmed
}

function validateWinComAction(action: L1ConnectorAction): ValidatedWinComPayload {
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
    ...(sheet === undefined ? {} : { sheet }),
    ...(range === undefined ? {} : { range }),
    ...(cell === undefined ? {} : { cell }),
    ...(value === undefined ? {} : { value }),
    ...(values === undefined ? {} : { values }),
    ...(text === undefined ? {} : { text }),
    ...(outputPath === undefined ? {} : { outputPath }),
    ...(maxChars === undefined ? {} : { maxChars }),
    ...(typeof action.params.targetName === 'string' && action.params.targetName.trim().length > 0
      ? { targetName: sanitizeUiText(action.params.targetName, 120) }
      : {}),
  }
}

function enforceWinComRiskGate(
  payload: ValidatedWinComPayload,
  params: Readonly<Record<string, unknown>>,
): void {
  const classified = classifyObservationRisk({
    tier: payload.riskTier === 'R0' ? 'observe' : 'control',
    actionKind: payload.operation,
    processName: payload.app,
    ...(payload.targetName === undefined ? {} : { elementName: payload.targetName }),
    ...(payload.operation === 'save_as_overwrite' ? { elementName: 'overwrite save_as_overwrite' } : {}),
  })
  const effectiveTier: ObservationRiskTier =
    payload.riskTier === 'R2' || classified.rule.tier === 'R2'
      ? 'R2'
      : payload.riskTier

  if (effectiveTier === 'R1' && params.r1Consented !== true) {
    throw new ObservationError(
      'CONTROL_DENIED',
      `wincom: 操作 ${payload.operation} 属于 R1 状态变更，缺少显式 R1 控制授权 (r1Consented)`,
    )
  }
  if (effectiveTier === 'R2' && params.r2Confirmed !== true) {
    throw new ObservationError(
      'CONTROL_DENIED',
      `wincom: 操作 ${payload.operation} 属于 R2 不可逆/覆盖边界，缺少显式 R2 用户确认 (r2Confirmed)`,
    )
  }
}

const WINCOM_PROBE_PS_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  '$raw = $env:AVENLO_WINCOM_PROGIDS',
  '$candidates = ConvertFrom-Json -InputObject $raw',
  '$found = $null',
  'foreach ($p in $candidates) {',
  '  $t = [Type]::GetTypeFromProgID([string]$p, $false)',
  '  if ($null -ne $t) { $found = [string]$p; break }',
  '}',
  'Write-Output (@{ progId = $found } | ConvertTo-Json -Compress)',
].join('\n')

const WINCOM_EXEC_PS_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  '$req = ConvertFrom-Json -InputObject $env:AVENLO_WINCOM_PAYLOAD',
  '$com = [System.Runtime.InteropServices.Marshal]::GetActiveObject([string]$req.progId)',
  '$op = [string]$req.operation',
  'if ($op -eq "get_workbook_info") {',
  '  $wb = $com.ActiveWorkbook',
  '  Write-Output (@{ ok = $true; name = [string]$wb.Name; readOnly = [bool]$wb.ReadOnly } | ConvertTo-Json -Compress)',
  '} elseif ($op -eq "list_sheets") {',
  '  $wb = $com.ActiveWorkbook',
  '  $names = @(); foreach ($s in $wb.Worksheets) { $names += [string]$s.Name }',
  '  Write-Output (@{ ok = $true; sheets = $names } | ConvertTo-Json -Compress)',
  '} elseif ($op -eq "read_range") {',
  '  $wb = $com.ActiveWorkbook',
  '  $ws = if ($req.sheet) { $wb.Worksheets.Item([string]$req.sheet) } else { $wb.ActiveSheet }',
  '  $val = $ws.Range([string]$req.range).Value2',
  '  Write-Output (@{ ok = $true; range = [string]$req.range; value = $val } | ConvertTo-Json -Compress -Depth 6)',
  '} elseif ($op -eq "set_cell_value") {',
  '  $wb = $com.ActiveWorkbook',
  '  $ws = if ($req.sheet) { $wb.Worksheets.Item([string]$req.sheet) } else { $wb.ActiveSheet }',
  '  $ws.Range([string]$req.cell).Value2 = $req.value',
  '  Write-Output (@{ ok = $true; cell = [string]$req.cell } | ConvertTo-Json -Compress)',
  '} elseif ($op -eq "write_range") {',
  '  $wb = $com.ActiveWorkbook',
  '  $ws = if ($req.sheet) { $wb.Worksheets.Item([string]$req.sheet) } else { $wb.ActiveSheet }',
  '  $rows = $req.values.Count; $cols = $req.values[0].Count',
  '  $arr = New-Object "object[,]" $rows, $cols',
  '  for ($r = 0; $r -lt $rows; $r++) { for ($c = 0; $c -lt $cols; $c++) { $arr[$r, $c] = $req.values[$r][$c] } }',
  '  $ws.Range([string]$req.range).Value2 = $arr',
  '  Write-Output (@{ ok = $true; range = [string]$req.range; rows = $rows; cols = $cols } | ConvertTo-Json -Compress)',
  '} elseif ($op -eq "save_workbook") {',
  '  $com.ActiveWorkbook.Save()',
  '  Write-Output (@{ ok = $true; saved = $true } | ConvertTo-Json -Compress)',
  '} elseif ($op -eq "get_document_info") {',
  '  $doc = $com.ActiveDocument',
  '  Write-Output (@{ ok = $true; name = [string]$doc.Name; saved = [bool]$doc.Saved } | ConvertTo-Json -Compress)',
  '} elseif ($op -eq "read_document_text") {',
  '  $doc = $com.ActiveDocument',
  '  $limit = if ($req.maxChars) { [int]$req.maxChars } else { 4096 }',
  '  $txt = [string]$doc.Content.Text',
  '  if ($txt.Length -gt $limit) { $txt = $txt.Substring(0, $limit) }',
  '  Write-Output (@{ ok = $true; text = $txt } | ConvertTo-Json -Compress)',
  '} elseif ($op -eq "insert_document_text") {',
  '  $com.Selection.TypeText([string]$req.text)',
  '  Write-Output (@{ ok = $true; inserted = $true } | ConvertTo-Json -Compress)',
  '} elseif ($op -eq "save_document") {',
  '  $com.ActiveDocument.Save()',
  '  Write-Output (@{ ok = $true; saved = $true } | ConvertTo-Json -Compress)',
  '} elseif ($op -eq "export_pdf") {',
  '  if ($com.PSObject.Properties["ActiveWorkbook"]) {',
  '    $com.ActiveWorkbook.ExportAsFixedFormat(0, [string]$req.outputPath)',
  '  } else {',
  '    $com.ActiveDocument.ExportAsFixedFormat([string]$req.outputPath, 17)',
  '  }',
  '  Write-Output (@{ ok = $true; outputPath = [string]$req.outputPath } | ConvertTo-Json -Compress)',
  '} elseif ($op -eq "save_as_overwrite") {',
  '  if ($com.PSObject.Properties["ActiveWorkbook"]) {',
  '    $com.DisplayAlerts = $false; $com.ActiveWorkbook.SaveAs([string]$req.outputPath); $com.DisplayAlerts = $true',
  '  } else {',
  '    $com.ActiveDocument.SaveAs2([string]$req.outputPath)',
  '  }',
  '  Write-Output (@{ ok = $true; outputPath = [string]$req.outputPath } | ConvertTo-Json -Compress)',
  '} else {',
  '  throw "unsupported_operation"',
  '}',
].join('\n')

function runStaticPowerShell(
  script: string,
  extraEnv: Readonly<Record<string, string>>,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<string> {
  if (signal.aborted) {
    return Promise.reject(toAbortedObservationError(signal.reason))
  }
  return new Promise((resolvePromise, reject) => {
    const child = execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', '-'],
      {
        timeout: timeoutMs,
        windowsHide: true,
        maxBuffer: 2 * 1024 * 1024,
        env: { ...process.env, ...extraEnv },
      },
      (err, stdout, stderr) => {
        if (signal.aborted) {
          reject(toAbortedObservationError(signal.reason))
          return
        }
        if (err !== null) {
          const detail = stderr.trim().length > 0 ? stderr.trim() : err.message
          reject(new ObservationError('BACKEND_FAILED', `wincom: COM 调用失败：${detail}`, { cause: err }))
          return
        }
        resolvePromise(stdout.trim())
      },
    )
    const onAbort = (): void => {
      try { child.kill('SIGKILL') } catch { /* Ignore cleanup failure. */ }
    }
    signal.addEventListener('abort', onAbort, { once: true })
    child.once('exit', () => {
      signal.removeEventListener('abort', onAbort)
    })
    child.stdin?.end(script, 'utf8')
  })
}

async function defaultProbeProgId(
  candidates: readonly string[],
  timeoutMs: number,
  signal: AbortSignal,
): Promise<string | null> {
  try {
    const stdout = await runStaticPowerShell(
      WINCOM_PROBE_PS_SCRIPT,
      { AVENLO_WINCOM_PROGIDS: JSON.stringify(candidates) },
      timeoutMs,
      signal,
    )
    const parsed: unknown = JSON.parse(stdout)
    if (isPlainObject(parsed) && typeof parsed.progId === 'string' && parsed.progId.length > 0) {
      return parsed.progId
    }
    return null
  } catch (err: unknown) {
    if (err instanceof ObservationError && err.code === 'ABORTED') throw err
    return null
  }
}

const WINCOM_COMBINED_PS_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  '$req = ConvertFrom-Json -InputObject $env:AVENLO_WINCOM_PAYLOAD',
  '$foundProgId = $null',
  '$com = $null',
  '$candidates = @()',
  'if ($req.progId) { $candidates += [string]$req.progId }',
  'if ($req.progIdCandidates) { foreach ($c in $req.progIdCandidates) { if ($candidates -notcontains [string]$c) { $candidates += [string]$c } } }',
  'foreach ($p in $candidates) {',
  '  $t = [Type]::GetTypeFromProgID([string]$p, $false)',
  '  if ($null -ne $t) {',
  '    try {',
  '      $com = [System.Runtime.InteropServices.Marshal]::GetActiveObject([string]$p)',
  '      $foundProgId = [string]$p',
  '      break',
  '    } catch {',
  '      $foundProgId = [string]$p',
  '    }',
  '  }',
  '}',
  'if ($null -eq $foundProgId) { Write-Output (@{ ok = $false; reason = "com_progid_absent" } | ConvertTo-Json -Compress); exit 0 }',
  'if ($null -eq $com) { throw "No active COM instance for $foundProgId" }',
  '$op = [string]$req.operation',
  'if ($op -eq "get_workbook_info") {',
  '  $wb = $com.ActiveWorkbook',
  '  Write-Output (@{ ok = $true; progId = $foundProgId; name = [string]$wb.Name; readOnly = [bool]$wb.ReadOnly } | ConvertTo-Json -Compress)',
  '} elseif ($op -eq "list_sheets") {',
  '  $wb = $com.ActiveWorkbook',
  '  $names = @(); foreach ($s in $wb.Worksheets) { $names += [string]$s.Name }',
  '  Write-Output (@{ ok = $true; progId = $foundProgId; sheets = $names } | ConvertTo-Json -Compress)',
  '} elseif ($op -eq "read_range") {',
  '  $wb = $com.ActiveWorkbook',
  '  $ws = if ($req.sheet) { $wb.Worksheets.Item([string]$req.sheet) } else { $wb.ActiveSheet }',
  '  $val = $ws.Range([string]$req.range).Value2',
  '  Write-Output (@{ ok = $true; progId = $foundProgId; range = [string]$req.range; value = $val } | ConvertTo-Json -Compress -Depth 6)',
  '} elseif ($op -eq "set_cell_value") {',
  '  $wb = $com.ActiveWorkbook',
  '  $ws = if ($req.sheet) { $wb.Worksheets.Item([string]$req.sheet) } else { $wb.ActiveSheet }',
  '  $ws.Range([string]$req.cell).Value2 = $req.value',
  '  Write-Output (@{ ok = $true; progId = $foundProgId; cell = [string]$req.cell } | ConvertTo-Json -Compress)',
  '} elseif ($op -eq "write_range") {',
  '  $wb = $com.ActiveWorkbook',
  '  $ws = if ($req.sheet) { $wb.Worksheets.Item([string]$req.sheet) } else { $wb.ActiveSheet }',
  '  $rows = $req.values.Count; $cols = $req.values[0].Count',
  '  $arr = New-Object "object[,]" $rows, $cols',
  '  for ($r = 0; $r -lt $rows; $r++) { for ($c = 0; $c -lt $cols; $c++) { $arr[$r, $c] = $req.values[$r][$c] } }',
  '  $ws.Range([string]$req.range).Value2 = $arr',
  '  Write-Output (@{ ok = $true; progId = $foundProgId; range = [string]$req.range; rows = $rows; cols = $cols } | ConvertTo-Json -Compress)',
  '} elseif ($op -eq "save_workbook") {',
  '  $com.ActiveWorkbook.Save()',
  '  Write-Output (@{ ok = $true; progId = $foundProgId; saved = $true } | ConvertTo-Json -Compress)',
  '} elseif ($op -eq "get_document_info") {',
  '  $doc = $com.ActiveDocument',
  '  Write-Output (@{ ok = $true; progId = $foundProgId; name = [string]$doc.Name; saved = [bool]$doc.Saved } | ConvertTo-Json -Compress)',
  '} elseif ($op -eq "read_document_text") {',
  '  $doc = $com.ActiveDocument',
  '  $limit = if ($req.maxChars) { [int]$req.maxChars } else { 4096 }',
  '  $txt = [string]$doc.Content.Text',
  '  if ($txt.Length -gt $limit) { $txt = $txt.Substring(0, $limit) }',
  '  Write-Output (@{ ok = $true; progId = $foundProgId; text = $txt } | ConvertTo-Json -Compress)',
  '} elseif ($op -eq "insert_document_text") {',
  '  $com.Selection.TypeText([string]$req.text)',
  '  Write-Output (@{ ok = $true; progId = $foundProgId; inserted = $true } | ConvertTo-Json -Compress)',
  '} elseif ($op -eq "save_document") {',
  '  $com.ActiveDocument.Save()',
  '  Write-Output (@{ ok = $true; progId = $foundProgId; saved = $true } | ConvertTo-Json -Compress)',
  '} elseif ($op -eq "export_pdf") {',
  '  if ($com.PSObject.Properties["ActiveWorkbook"]) {',
  '    $com.ActiveWorkbook.ExportAsFixedFormat(0, [string]$req.outputPath)',
  '  } else {',
  '    $com.ActiveDocument.ExportAsFixedFormat([string]$req.outputPath, 17)',
  '  }',
  '  Write-Output (@{ ok = $true; progId = $foundProgId; outputPath = [string]$req.outputPath } | ConvertTo-Json -Compress)',
  '} elseif ($op -eq "save_as_overwrite") {',
  '  if ($com.PSObject.Properties["ActiveWorkbook"]) {',
  '    $com.DisplayAlerts = $false; $com.ActiveWorkbook.SaveAs([string]$req.outputPath); $com.DisplayAlerts = $true',
  '  } else {',
  '    $com.ActiveDocument.SaveAs2([string]$req.outputPath)',
  '  }',
  '  Write-Output (@{ ok = $true; progId = $foundProgId; outputPath = [string]$req.outputPath } | ConvertTo-Json -Compress)',
  '} else {',
  '  throw "unsupported_operation"',
  '}',
].join('\n')

function buildWinComExecPayload(progId: string | undefined, payload: ValidatedWinComPayload): Record<string, unknown> {
  return {
    ...(progId === undefined ? {} : { progId }),
    progIdCandidates: payload.progIdCandidates,
    operation: payload.operation,
    ...(payload.sheet === undefined ? {} : { sheet: payload.sheet }),
    ...(payload.range === undefined ? {} : { range: payload.range }),
    ...(payload.cell === undefined ? {} : { cell: payload.cell }),
    ...(payload.value === undefined ? {} : { value: payload.value }),
    ...(payload.values === undefined ? {} : { values: payload.values }),
    ...(payload.text === undefined ? {} : { text: payload.text }),
    ...(payload.outputPath === undefined ? {} : { outputPath: payload.outputPath }),
    ...(payload.maxChars === undefined ? {} : { maxChars: payload.maxChars }),
  }
}

async function defaultExecuteCom(
  input: WinComExecutionInput,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<Readonly<Record<string, unknown>>> {
  const stdout = await runStaticPowerShell(
    WINCOM_EXEC_PS_SCRIPT,
    { AVENLO_WINCOM_PAYLOAD: JSON.stringify(buildWinComExecPayload(input.progId, input.payload)) },
    timeoutMs,
    signal,
  )
  const parsed: unknown = JSON.parse(stdout)
  return isPlainObject(parsed) ? parsed : { raw: stdout }
}

async function defaultProbeAndExecuteCom(
  cachedProgId: string | undefined,
  payload: ValidatedWinComPayload,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<{ readonly progId: string | null; readonly data?: Readonly<Record<string, unknown>> }> {
  const stdout = await runStaticPowerShell(
    WINCOM_COMBINED_PS_SCRIPT,
    { AVENLO_WINCOM_PAYLOAD: JSON.stringify(buildWinComExecPayload(cachedProgId, payload)) },
    timeoutMs,
    signal,
  )
  const parsed: unknown = JSON.parse(stdout)
  if (!isPlainObject(parsed)) {
    return { progId: cachedProgId ?? null, data: { raw: stdout } }
  }
  if (parsed.ok === false && parsed.reason === 'com_progid_absent') {
    return { progId: null }
  }
  const detectedProgId = typeof parsed.progId === 'string' && parsed.progId.length > 0
    ? parsed.progId
    : (cachedProgId ?? payload.progIdCandidates[0] ?? null)
  return { progId: detectedProgId, data: parsed }
}

/**
 * Create the WinCOM L1 connector (`excel`, `wps_et`, `word`, `wps_writer`) with strict parameter
 * validation, R0/R1/R2 risk gating, and graceful fallback when COM ProgIDs are absent or non-Windows.
 * Combines ProgID probe + COM execution into a single PowerShell invocation when using the default runner,
 * and caches resolved ProgIDs per app.
 * @param options - Platform override, risk gate toggle, and injectable COM seams.
 * @returns Configured {@link L1ConnectorProvider}.
 */
export function createWinComL1Connector(options: WinComL1ConnectorOptions = {}): L1ConnectorProvider {
  const platform = options.platform ?? process.platform
  const enforceRiskGate = options.enforceRiskGate !== false
  const timeoutMs = Math.min(30_000, Math.max(500, Math.trunc(options.timeoutMs ?? 8000)))
  const cachedProgIdByApp = new Map<WinComAppKind, string>()

  return {
    id: 'wincom-office-l1',
    supports(action: L1ConnectorAction): boolean {
      return action.connector === 'wincom'
    },
    async execute(action: L1ConnectorAction, signal: AbortSignal): Promise<L1ConnectorResult> {
      if (signal.aborted) throw toAbortedObservationError(signal.reason)
      if (action.connector !== 'wincom') {
        return { ok: false, handled: false, error: 'wincom: unsupported connector' }
      }
      const validated = validateWinComAction(action)
      if (enforceRiskGate) {
        enforceWinComRiskGate(validated, action.params)
      }
      if (platform !== 'win32') {
        return {
          ok: false,
          handled: false,
          data: { fallback: 'gui', reason: 'non_windows_platform', app: validated.app },
          error: 'wincom: 非 Windows 平台不支持 COM 自动化，已回退至 GUI 通道',
        }
      }

      if (options.probeProgId === undefined && options.executeCom === undefined) {
        const cachedProgId = cachedProgIdByApp.get(validated.app)
        try {
          const combined = await defaultProbeAndExecuteCom(cachedProgId, validated, timeoutMs, signal)
          assertSignalNotAborted(signal)
          if (combined.progId === null || !validated.progIdCandidates.includes(combined.progId)) {
            cachedProgIdByApp.delete(validated.app)
            return {
              ok: false,
              handled: false,
              data: { fallback: 'gui', reason: 'com_progid_absent', app: validated.app },
              error: `wincom: 未检测到可用 COM ProgID (${validated.progIdCandidates.join(', ')})，已回退至 GUI 通道`,
            }
          }
          cachedProgIdByApp.set(validated.app, combined.progId)
          return {
            ok: true,
            handled: true,
            data: {
              connector: 'wincom',
              app: validated.app,
              progId: combined.progId,
              operation: validated.operation,
              riskTier: validated.riskTier,
              ...combined.data,
            },
          }
        } catch (err: unknown) {
          cachedProgIdByApp.delete(validated.app)
          if (err instanceof ObservationError && err.code === 'ABORTED') throw err
          const message = err instanceof Error ? err.message : String(err)
          return {
            ok: false,
            handled: false,
            data: { fallback: 'gui', reason: 'com_execution_failed', app: validated.app },
            error: message,
          }
        }
      }

      const cachedProgId = cachedProgIdByApp.get(validated.app)
      const resolvedProgId = cachedProgId !== undefined && validated.progIdCandidates.includes(cachedProgId)
        ? cachedProgId
        : (options.probeProgId !== undefined
          ? await options.probeProgId(validated.progIdCandidates, signal)
          : await defaultProbeProgId(validated.progIdCandidates, timeoutMs, signal))

      assertSignalNotAborted(signal)
      if (resolvedProgId === null || !validated.progIdCandidates.includes(resolvedProgId)) {
        cachedProgIdByApp.delete(validated.app)
        return {
          ok: false,
          handled: false,
          data: { fallback: 'gui', reason: 'com_progid_absent', app: validated.app },
          error: `wincom: 未检测到可用 COM ProgID (${validated.progIdCandidates.join(', ')})，已回退至 GUI 通道`,
        }
      }
      cachedProgIdByApp.set(validated.app, resolvedProgId)

      try {
        const resultData = options.executeCom !== undefined
          ? await options.executeCom({ progId: resolvedProgId, payload: validated }, signal)
          : await defaultExecuteCom({ progId: resolvedProgId, payload: validated }, timeoutMs, signal)
        return {
          ok: true,
          handled: true,
          data: {
            connector: 'wincom',
            app: validated.app,
            progId: resolvedProgId,
            operation: validated.operation,
            riskTier: validated.riskTier,
            ...resultData,
          },
        }
      } catch (err: unknown) {
        cachedProgIdByApp.delete(validated.app)
        if (err instanceof ObservationError && err.code === 'ABORTED') throw err
        const message = err instanceof Error ? err.message : String(err)
        return {
          ok: false,
          handled: false,
          data: { fallback: 'gui', reason: 'com_execution_failed', app: validated.app, progId: resolvedProgId },
          error: message,
        }
      }
    },
  }
}

/** Single tool capability descriptor exposed by a Windows 11 local MCP app server. */
export interface Win11McpToolDescriptor {
  readonly name: string
  readonly description: string
  readonly riskTier: ObservationRiskTier
  readonly inputKeys?: readonly string[]
}

/** Discovered Windows 11 OS-registered local MCP app capability descriptor. */
export interface Win11McpAppDescriptor {
  readonly appId: string
  readonly displayName: string
  readonly packageFamilyName?: string
  readonly serverId: string
  readonly transport: 'stdio' | 'pipe' | 'local_rpc'
  readonly endpoint?: string
  readonly tools: readonly Win11McpToolDescriptor[]
  readonly source: 'registry' | 'manifest' | 'injected'
}

/** Raw Windows registry key/value entry returned by {@link Win11McpDiscoveryOptions.readRegistryEntries}. */
export interface Win11McpRegistryEntry {
  readonly keyName: string
  readonly appId?: string
  readonly displayName?: string
  readonly packageFamilyName?: string
  readonly serverId?: string
  readonly transport?: string
  readonly endpoint?: string
  readonly manifestPath?: string
  readonly tools?: readonly Win11McpToolDescriptor[]
}

/** Options configuring read-only Windows 11 MCP registry/manifest discovery. */
export interface Win11McpDiscoveryOptions {
  /** Platform override (defaults to `process.platform`). */
  readonly platform?: NodeJS.Platform
  /** Optional registry query seam returning structured local MCP entries. */
  readonly readRegistryEntries?: (signal: AbortSignal) => Promise<readonly Win11McpRegistryEntry[]>
  /** Optional local manifest JSON reader seam returning raw parsed manifest objects or JSON strings. */
  readonly readManifestFiles?: (signal: AbortSignal) => Promise<readonly unknown[]>
  /** Optional override directory scanned for local Windows 11 MCP manifests when no seam is provided. */
  readonly manifestDir?: string
}

function normalizeTransport(raw: unknown): 'stdio' | 'pipe' | 'local_rpc' {
  if (raw === 'pipe' || raw === 'local_rpc' || raw === 'stdio') return raw
  return 'local_rpc'
}

function normalizeRiskTier(raw: unknown): ObservationRiskTier {
  if (raw === 'R0' || raw === 'R1' || raw === 'R2') return raw
  return 'R1'
}

function sanitizeMcpTool(raw: unknown): Win11McpToolDescriptor | undefined {
  if (!isPlainObject(raw) || typeof raw.name !== 'string') return undefined
  const name = raw.name.trim()
  if (!MCP_IDENTIFIER_RE.test(name)) return undefined
  const desc = typeof raw.description === 'string'
    ? sanitizeUiText(scrubUiSecretValue(raw.description), 200)
    : ''
  const inputKeys = Array.isArray(raw.inputKeys)
    ? raw.inputKeys.filter((k): k is string => typeof k === 'string' && MCP_IDENTIFIER_RE.test(k.trim())).map(k => k.trim())
    : undefined
  return {
    name,
    description: desc,
    riskTier: normalizeRiskTier(raw.riskTier),
    ...(inputKeys === undefined || inputKeys.length === 0 ? {} : { inputKeys }),
  }
}

function parseManifestDescriptor(
  raw: unknown,
  source: 'registry' | 'manifest' | 'injected',
): Win11McpAppDescriptor | undefined {
  let obj: unknown = raw
  if (typeof raw === 'string') {
    try {
      obj = JSON.parse(raw)
    } catch {
      return undefined
    }
  }
  if (!isPlainObject(obj)) return undefined
  const rawAppId = typeof obj.appId === 'string' ? obj.appId : (typeof obj.keyName === 'string' ? obj.keyName : undefined)
  if (rawAppId === undefined || !MCP_IDENTIFIER_RE.test(rawAppId.trim())) return undefined
  const appId = rawAppId.trim()
  const rawServerId = typeof obj.serverId === 'string' && obj.serverId.trim().length > 0 ? obj.serverId.trim() : appId
  const displayName = typeof obj.displayName === 'string' && obj.displayName.trim().length > 0
    ? sanitizeUiText(scrubUiSecretValue(obj.displayName), 120)
    : appId
  const rawTools = Array.isArray(obj.tools) ? obj.tools : []
  const tools = rawTools
    .map(sanitizeMcpTool)
    .filter((t): t is Win11McpToolDescriptor => t !== undefined)
  return {
    appId,
    displayName,
    ...(typeof obj.packageFamilyName === 'string' && obj.packageFamilyName.trim().length > 0
      ? { packageFamilyName: sanitizeUiText(obj.packageFamilyName, 128) }
      : {}),
    serverId: sanitizeUiText(rawServerId, 128),
    transport: normalizeTransport(obj.transport),
    ...(typeof obj.endpoint === 'string' && obj.endpoint.trim().length > 0
      ? { endpoint: sanitizeUiText(obj.endpoint, 200) }
      : {}),
    tools,
    source,
  }
}

function parseRegQueryOutput(stdout: string): Win11McpRegistryEntry[] {
  const entries: Win11McpRegistryEntry[] = []
  let current: { keyName: string; values: Record<string, string> } | undefined
  for (const rawLine of stdout.split(/\r?\n/u)) {
    const line = rawLine.trimEnd()
    if (line.length === 0) continue
    if (!line.startsWith(' ') && !line.startsWith('\t')) {
      if (current !== undefined) {
        const leaf = current.keyName.split('\\').at(-1) ?? ''
        if (leaf.length > 0 && MCP_IDENTIFIER_RE.test(leaf)) {
          entries.push({
            keyName: leaf,
            ...(current.values.AppId === undefined ? {} : { appId: current.values.AppId }),
            ...(current.values.DisplayName === undefined ? {} : { displayName: current.values.DisplayName }),
            ...(current.values.PackageFamilyName === undefined ? {} : { packageFamilyName: current.values.PackageFamilyName }),
            ...(current.values.ServerId === undefined ? {} : { serverId: current.values.ServerId }),
            ...(current.values.Transport === undefined ? {} : { transport: current.values.Transport }),
            ...(current.values.Endpoint === undefined ? {} : { endpoint: current.values.Endpoint }),
            ...(current.values.ManifestPath === undefined ? {} : { manifestPath: current.values.ManifestPath }),
          })
        }
      }
      current = { keyName: line.trim(), values: {} }
      continue
    }
    const match = /^\s+([^\s]+)\s+REG_[A-Z_]+\s+(.*)$/u.exec(line)
    if (match !== null && current !== undefined && match[1] !== undefined && match[2] !== undefined) {
      current.values[match[1]] = match[2].trim()
    }
  }
  if (current !== undefined) {
    const leaf = current.keyName.split('\\').at(-1) ?? ''
    if (leaf.length > 0 && MCP_IDENTIFIER_RE.test(leaf)) {
      entries.push({
        keyName: leaf,
        ...(current.values.AppId === undefined ? {} : { appId: current.values.AppId }),
        ...(current.values.DisplayName === undefined ? {} : { displayName: current.values.DisplayName }),
        ...(current.values.PackageFamilyName === undefined ? {} : { packageFamilyName: current.values.PackageFamilyName }),
        ...(current.values.ServerId === undefined ? {} : { serverId: current.values.ServerId }),
        ...(current.values.Transport === undefined ? {} : { transport: current.values.Transport }),
        ...(current.values.Endpoint === undefined ? {} : { endpoint: current.values.Endpoint }),
        ...(current.values.ManifestPath === undefined ? {} : { manifestPath: current.values.ManifestPath }),
      })
    }
  }
  return entries
}

function readOsMcpRegistryEntries(signal: AbortSignal): Promise<readonly Win11McpRegistryEntry[]> {
  if (signal.aborted) return Promise.reject(toAbortedObservationError(signal.reason))
  return new Promise((resolvePromise) => {
    const child = execFile(
      'reg.exe',
      ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\MCP\\Servers', '/s'],
      { timeout: 3000, windowsHide: true, maxBuffer: 512 * 1024 },
      (err, stdout) => {
        if (err !== null || stdout.trim().length === 0) {
          resolvePromise([])
          return
        }
        resolvePromise(parseRegQueryOutput(stdout))
      },
    )
    const onAbort = (): void => {
      try { child.kill('SIGKILL') } catch { /* Ignore cleanup failure. */ }
      resolvePromise([])
    }
    signal.addEventListener('abort', onAbort, { once: true })
    child.once('exit', () => {
      signal.removeEventListener('abort', onAbort)
    })
  })
}

const WIN11_MCP_CACHE_TTL_MS = 30_000
let win11McpDiscoveryCache: { readonly expiresAt: number; readonly apps: readonly Win11McpAppDescriptor[] } | undefined

async function readLocalManifestDirectory(dirPath: string): Promise<unknown[]> {
  try {
    const entries = await readdir(dirPath)
    const files = entries
      .filter(name => name.endsWith('.json'))
      .sort()
      .slice(0, 64)
    const loaded = await Promise.all(
      files.map(file => readFile(join(dirPath, file), 'utf8').catch(() => undefined)),
    )
    return loaded.filter((item): item is string => item !== undefined)
  } catch {
    return []
  }
}

/**
 * Discover OS-registered Windows 11 local MCP app capability descriptors via read-only
 * registry/manifest inspection (or deterministic test injection seams), caching live OS results for 30s.
 * @param options - Platform override and read-only registry/manifest seams.
 * @param signal - Cancellation signal.
 * @returns Sanitized Windows 11 MCP app descriptors.
 */
export async function discoverWin11McpCapabilities(
  options: Win11McpDiscoveryOptions = {},
  signal: AbortSignal = new AbortController().signal,
): Promise<readonly Win11McpAppDescriptor[]> {
  if (signal.aborted) throw toAbortedObservationError(signal.reason)
  const platform = options.platform ?? process.platform
  if (platform !== 'win32') return []

  const canUseCache =
    options.readRegistryEntries === undefined
    && options.readManifestFiles === undefined
    && options.manifestDir === undefined
    && options.platform === undefined
  if (canUseCache && win11McpDiscoveryCache !== undefined && Date.now() < win11McpDiscoveryCache.expiresAt) {
    return win11McpDiscoveryCache.apps
  }

  const byAppId = new Map<string, Win11McpAppDescriptor>()

  const regEntries = options.readRegistryEntries !== undefined
    ? await options.readRegistryEntries(signal)
    : await readOsMcpRegistryEntries(signal)

  for (const entry of regEntries) {
    if (entry.manifestPath !== undefined && options.readManifestFiles === undefined) {
      try {
        const rawFile = await readFile(entry.manifestPath, 'utf8')
        const parsed = parseManifestDescriptor(rawFile, 'manifest')
        if (parsed !== undefined) {
          byAppId.set(parsed.appId.toLowerCase(), parsed)
          continue
        }
      } catch {
        // Fall through to registry metadata entry.
      }
    }
    const parsed = parseManifestDescriptor(entry, 'registry')
    if (parsed !== undefined) {
      byAppId.set(parsed.appId.toLowerCase(), parsed)
    }
  }

  let manifests: readonly unknown[] = []
  if (options.readManifestFiles !== undefined) {
    manifests = await options.readManifestFiles(signal)
  } else if (options.manifestDir !== undefined) {
    manifests = await readLocalManifestDirectory(options.manifestDir)
  } else if (typeof process.env.LOCALAPPDATA === 'string' && process.env.LOCALAPPDATA.length > 0) {
    manifests = await readLocalManifestDirectory(join(process.env.LOCALAPPDATA, 'Microsoft', 'Windows', 'MCP', 'Manifests'))
  }

  for (const rawManifest of manifests) {
    const parsed = parseManifestDescriptor(rawManifest, options.readManifestFiles !== undefined ? 'injected' : 'manifest')
    if (parsed !== undefined) {
      byAppId.set(parsed.appId.toLowerCase(), parsed)
    }
  }

  const result = [...byAppId.values()]
  if (canUseCache) {
    win11McpDiscoveryCache = { expiresAt: Date.now() + WIN11_MCP_CACHE_TTL_MS, apps: result }
  }
  return result
}

/** Options configuring {@link createWin11McpL1Connector}. */
export interface Win11McpL1ConnectorOptions extends Win11McpDiscoveryOptions {
  /** Enforce R1/R2 risk gating before invoking a discovered MCP tool (default `true`). */
  readonly enforceRiskGate?: boolean
  /** Optional MCP invocation transport seam. */
  readonly invokeMcpTool?: (
    input: {
      readonly app: Win11McpAppDescriptor
      readonly tool: Win11McpToolDescriptor
      readonly params: Readonly<Record<string, unknown>>
    },
    signal: AbortSignal,
  ) => Promise<Readonly<Record<string, unknown>>>
}

function matchWin11McpTarget(
  capabilities: readonly Win11McpAppDescriptor[],
  target: string | undefined,
  operation: string,
): { readonly app: Win11McpAppDescriptor; readonly tool: Win11McpToolDescriptor } | undefined {
  const normalizedTarget = target?.trim().toLowerCase()
  for (const app of capabilities) {
    const appMatches = normalizedTarget === undefined
      || normalizedTarget.length === 0
      || app.appId.toLowerCase() === normalizedTarget
      || app.serverId.toLowerCase() === normalizedTarget
      || app.displayName.toLowerCase() === normalizedTarget
      || (app.packageFamilyName?.toLowerCase() === normalizedTarget)
    if (!appMatches) continue
    const tool = app.tools.find(t => t.name === operation)
    if (tool !== undefined) {
      return { app, tool }
    }
  }
  return undefined
}

/**
 * Create the Windows 11 MCP L1 connector discovering OS-registered local MCP app capabilities
 * and routing structured app actions before GUI fallback.
 * @param options - Discovery, risk gating, and invocation transport seams.
 * @returns Configured {@link L1ConnectorProvider}.
 */
export function createWin11McpL1Connector(options: Win11McpL1ConnectorOptions = {}): L1ConnectorProvider {
  const platform = options.platform ?? process.platform
  const enforceRiskGate = options.enforceRiskGate !== false

  return {
    id: 'win11-mcp-registry-l1',
    supports(action: L1ConnectorAction): boolean {
      return action.connector === 'win11_mcp' && MCP_IDENTIFIER_RE.test(action.operation.trim())
    },
    async execute(action: L1ConnectorAction, signal: AbortSignal): Promise<L1ConnectorResult> {
      if (signal.aborted) throw toAbortedObservationError(signal.reason)
      if (action.connector !== 'win11_mcp') {
        return { ok: false, handled: false, error: 'win11_mcp: unsupported connector' }
      }
      const operation = action.operation.trim()
      if (!MCP_IDENTIFIER_RE.test(operation)) {
        throw new ObservationError('INVALID_ACTION', `win11_mcp: 非法操作名 "${action.operation}"`)
      }
      if (!isPlainObject(action.params)) {
        throw new ObservationError('INVALID_ACTION', 'win11_mcp: params 必须是普通对象')
      }
      if (platform !== 'win32') {
        return {
          ok: false,
          handled: false,
          data: { fallback: 'gui', reason: 'non_windows_platform' },
          error: 'win11_mcp: 非 Windows 平台不支持 Win11 MCP 注册表发现，已回退至 GUI 通道',
        }
      }

      const capabilities = await discoverWin11McpCapabilities(options, signal)
      assertSignalNotAborted(signal)

      const matched = matchWin11McpTarget(capabilities, action.target, operation)
      if (matched === undefined) {
        return {
          ok: false,
          handled: false,
          data: {
            fallback: 'gui',
            reason: 'mcp_capability_not_found',
            discoveredCount: capabilities.length,
          },
          error: `win11_mcp: 未发现匹配操作 "${operation}" 的本地 MCP 应用能力，已回退至 GUI 通道`,
        }
      }

      if (enforceRiskGate) {
        const classified = classifyObservationRisk({
          tier: matched.tool.riskTier === 'R0' ? 'observe' : 'control',
          actionKind: matched.tool.name,
          processName: matched.app.appId,
          elementName: `${matched.tool.name} ${matched.tool.description}`,
        })
        const effectiveTier: ObservationRiskTier =
          matched.tool.riskTier === 'R2' || classified.rule.tier === 'R2'
            ? 'R2'
            : matched.tool.riskTier
        if (effectiveTier === 'R1' && action.params.r1Consented !== true) {
          throw new ObservationError(
            'CONTROL_DENIED',
            `win11_mcp: 工具 ${matched.tool.name} 属于 R1 变更操作，缺少 r1Consented 授权`,
          )
        }
        if (effectiveTier === 'R2' && action.params.r2Confirmed !== true) {
          throw new ObservationError(
            'CONTROL_DENIED',
            `win11_mcp: 工具 ${matched.tool.name} 属于 R2 高风险操作，缺少 r2Confirmed 确认`,
          )
        }
      }

      if (options.invokeMcpTool === undefined) {
        return {
          ok: false,
          handled: false,
          data: {
            fallback: 'gui',
            reason: 'mcp_transport_unavailable',
            appId: matched.app.appId,
            serverId: matched.app.serverId,
          },
          error: `win11_mcp: 已发现 ${matched.app.appId}/${matched.tool.name} 但未挂载传输层，已回退至 GUI 通道`,
        }
      }

      try {
        const result = await options.invokeMcpTool(
          { app: matched.app, tool: matched.tool, params: action.params },
          signal,
        )
        return {
          ok: true,
          handled: true,
          data: {
            connector: 'win11_mcp',
            appId: matched.app.appId,
            serverId: matched.app.serverId,
            operation: matched.tool.name,
            riskTier: matched.tool.riskTier,
            ...result,
          },
        }
      } catch (err: unknown) {
        if (err instanceof ObservationError && err.code === 'ABORTED') throw err
        const message = err instanceof Error ? err.message : String(err)
        return {
          ok: false,
          handled: false,
          data: { fallback: 'gui', reason: 'mcp_invocation_failed', appId: matched.app.appId },
          error: message,
        }
      }
    },
  }
}

/** Outcome of {@link routeL1OrFallback} indicating whether L1 handled the request or GUI fallback ran. */
export type L1OrGuiRouteOutcome<TGui> =
  | { readonly lane: 'l1'; readonly connectorId: string; readonly result: L1ConnectorResult }
  | { readonly lane: 'gui_fallback'; readonly reason: string; readonly guiResult: TGui }

/**
 * Route a structured {@link L1ConnectorAction} through registered {@link L1ConnectorProvider}s first,
 * falling back cleanly to the GUI lane whenever no L1 connector supports or handles the operation.
 * @param connectors - Registered L1 connectors in priority order.
 * @param action - Structured L1 operation descriptor.
 * @param guiFallback - GUI fallback callback executed only when L1 declines (`handled === false`).
 * @param signal - Cancellation signal.
 * @returns Structured outcome identifying whether L1 or GUI fallback satisfied the request.
 */
export async function routeL1OrFallback<TGui>(
  connectors: readonly L1ConnectorProvider[],
  action: L1ConnectorAction,
  guiFallback: (reason: string, signal: AbortSignal) => Promise<TGui>,
  signal: AbortSignal,
): Promise<L1OrGuiRouteOutcome<TGui>> {
  if (signal.aborted) throw toAbortedObservationError(signal.reason)
  let fallbackReason = 'no_matching_l1_connector'

  for (const connector of connectors) {
    if (!connector.supports(action)) continue
    const res = await connector.execute(action, signal)
    assertSignalNotAborted(signal)
    if (res.handled && res.ok) {
      return { lane: 'l1', connectorId: connector.id, result: res }
    }
    fallbackReason = res.error ?? 'l1_connector_declined'
  }

  const guiResult = await guiFallback(fallbackReason, signal)
  return { lane: 'gui_fallback', reason: fallbackReason, guiResult }
}
