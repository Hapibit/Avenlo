/**
 * Static PowerShell subprocess bridge executing validated WinCOM operations against active Office/WPS instances.
 * Passes structured JSON strictly via environment variables (zero string interpolation) and applies literal text
 * cell formatting (`NumberFormat = "@"`) as defense-in-depth against spreadsheet formula evaluation.
 */
import { execFile } from 'node:child_process'
import { pickDefined } from './internal-utils.ts'
import type { ValidatedWinComPayload, WinComExecutionInput } from './l1-wincom-validate.ts'
import { ObservationError, toAbortedObservationError } from './types.ts'
import { isPlainObject, reportObservationUnexpectedFallback } from './ui-tree-utils.ts'

const WINCOM_PROBE_PS_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  '$candidates = ConvertFrom-Json -InputObject $env:AVENLO_WINCOM_PROGIDS',
  '$found = $null',
  'foreach ($p in $candidates) {',
  '  if ($null -ne [Type]::GetTypeFromProgID([string]$p, $false)) { $found = [string]$p; break }',
  '}',
  'Write-Output (@{ progId = $found } | ConvertTo-Json -Compress)',
].join('\n')

function buildWinComOperationPsScript(combinedProbe: boolean): string {
  const emit = (fieldsExpr: string): string =>
    combinedProbe
      ? `  Write-Output (@{ ok = $true; progId = $foundProgId; ${fieldsExpr} } | ConvertTo-Json -Compress)`
      : `  Write-Output (@{ ok = $true; ${fieldsExpr} } | ConvertTo-Json -Compress)`
  const emitDepth = (fieldsExpr: string): string =>
    combinedProbe
      ? `  Write-Output (@{ ok = $true; progId = $foundProgId; ${fieldsExpr} } | ConvertTo-Json -Compress -Depth 6)`
      : `  Write-Output (@{ ok = $true; ${fieldsExpr} } | ConvertTo-Json -Compress -Depth 6)`
  const preamble = combinedProbe
    ? [
      "$ErrorActionPreference = 'Stop'",
      '$req = ConvertFrom-Json -InputObject $env:AVENLO_WINCOM_PAYLOAD',
      '$foundProgId = $null; $com = $null; $candidates = @()',
      'if ($req.progId) { $candidates += [string]$req.progId }',
      'if ($req.progIdCandidates) {',
      '  foreach ($c in $req.progIdCandidates) { if ($candidates -notcontains [string]$c) { $candidates += [string]$c } }',
      '}',
      'foreach ($p in $candidates) {',
      '  if ($null -ne [Type]::GetTypeFromProgID([string]$p, $false)) {',
      '    try {',
      '      $com = [System.Runtime.InteropServices.Marshal]::GetActiveObject([string]$p); $foundProgId = [string]$p; break',
      '    } catch { $foundProgId = [string]$p }',
      '  }',
      '}',
      'if ($null -eq $foundProgId) {',
      '  Write-Output (@{ ok = $false; reason = "com_progid_absent" } | ConvertTo-Json -Compress); exit 0',
      '}',
      'if ($null -eq $com) { throw "No active COM instance for $foundProgId" }',
    ]
    : [
      "$ErrorActionPreference = 'Stop'",
      '$req = ConvertFrom-Json -InputObject $env:AVENLO_WINCOM_PAYLOAD',
      '$com = [System.Runtime.InteropServices.Marshal]::GetActiveObject([string]$req.progId)',
    ]
  return [
    ...preamble,
    '$op = [string]$req.operation',
    'if ($op -eq "get_workbook_info") {',
    '  $wb = $com.ActiveWorkbook',
    emit('name = [string]$wb.Name; readOnly = [bool]$wb.ReadOnly'),
    '} elseif ($op -eq "list_sheets") {',
    '  $names = @(); foreach ($s in $com.ActiveWorkbook.Worksheets) { $names += [string]$s.Name }',
    emit('sheets = $names'),
    '} elseif ($op -eq "read_range") {',
    '  $wb = $com.ActiveWorkbook',
    '  $ws = if ($req.sheet) { $wb.Worksheets.Item([string]$req.sheet) } else { $wb.ActiveSheet }',
    '  $val = $ws.Range([string]$req.range).Value2',
    emitDepth('range = [string]$req.range; value = $val'),
    '} elseif ($op -eq "set_cell_value") {',
    '  $wb = $com.ActiveWorkbook',
    '  $ws = if ($req.sheet) { $wb.Worksheets.Item([string]$req.sheet) } else { $wb.ActiveSheet }',
    '  $rng = $ws.Range([string]$req.cell)',
    '  if ($req.value -is [string]) { $rng.NumberFormat = "@" }',
    '  $rng.Value2 = $req.value',
    emit('cell = [string]$req.cell'),
    '} elseif ($op -eq "write_range") {',
    '  $wb = $com.ActiveWorkbook',
    '  $ws = if ($req.sheet) { $wb.Worksheets.Item([string]$req.sheet) } else { $wb.ActiveSheet }',
    '  $rows = $req.values.Count; $cols = $req.values[0].Count; $arr = New-Object "object[,]" $rows, $cols',
    '  $hasStr = $false',
    '  for ($r = 0; $r -lt $rows; $r++) {',
    '    for ($c = 0; $c -lt $cols; $c++) {',
    '      $v = $req.values[$r][$c]; if ($v -is [string]) { $hasStr = $true }; $arr[$r, $c] = $v',
    '    }',
    '  }',
    '  $rng = $ws.Range([string]$req.range)',
    '  if ($hasStr) { $rng.NumberFormat = "@" }',
    '  $rng.Value2 = $arr',
    emit('range = [string]$req.range; rows = $rows; cols = $cols'),
    '} elseif ($op -eq "save_workbook") {',
    '  $com.ActiveWorkbook.Save()',
    emit('saved = $true'),
    '} elseif ($op -eq "get_document_info") {',
    '  $doc = $com.ActiveDocument',
    emit('name = [string]$doc.Name; saved = [bool]$doc.Saved'),
    '} elseif ($op -eq "read_document_text") {',
    '  $limit = if ($req.maxChars) { [int]$req.maxChars } else { 4096 }',
    '  $txt = [string]$com.ActiveDocument.Content.Text',
    '  if ($txt.Length -gt $limit) { $txt = $txt.Substring(0, $limit) }',
    emit('text = $txt'),
    '} elseif ($op -eq "insert_document_text") {',
    '  $com.Selection.TypeText([string]$req.text)',
    emit('inserted = $true'),
    '} elseif ($op -eq "save_document") {',
    '  $com.ActiveDocument.Save()',
    emit('saved = $true'),
    '} elseif ($op -eq "export_pdf") {',
    '  if ($com.PSObject.Properties["ActiveWorkbook"]) {',
    '    $com.ActiveWorkbook.ExportAsFixedFormat(0, [string]$req.outputPath)',
    '  } else { $com.ActiveDocument.ExportAsFixedFormat([string]$req.outputPath, 17) }',
    emit('outputPath = [string]$req.outputPath'),
    '} elseif ($op -eq "save_as_overwrite") {',
    '  if ($com.PSObject.Properties["ActiveWorkbook"]) {',
    '    $com.DisplayAlerts = $false; $com.ActiveWorkbook.SaveAs([string]$req.outputPath); $com.DisplayAlerts = $true',
    '  } else { $com.ActiveDocument.SaveAs2([string]$req.outputPath) }',
    emit('outputPath = [string]$req.outputPath'),
    '} else { throw "unsupported_operation" }',
  ].join('\n')
}

const WINCOM_EXEC_PS_SCRIPT = buildWinComOperationPsScript(false)
const WINCOM_COMBINED_PS_SCRIPT = buildWinComOperationPsScript(true)

function runStaticPowerShell(
  script: string,
  extraEnv: Readonly<Record<string, string>>,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<string> {
  if (signal.aborted) return Promise.reject(toAbortedObservationError(signal.reason))
  return new Promise((resolvePromise, reject) => {
    const child = execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', '-'],
      { timeout: timeoutMs, windowsHide: true, maxBuffer: 2 * 1024 * 1024, env: { ...process.env, ...extraEnv } },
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
      try { child.kill('SIGKILL') } catch (error) { reportObservationUnexpectedFallback('wincom child kill on abort', error, 'process') }
    }
    signal.addEventListener('abort', onAbort, { once: true })
    child.once('exit', () => { signal.removeEventListener('abort', onAbort) })
    child.stdin?.end(script, 'utf8')
  })
}

/** Probe whether any candidate WinCOM ProgID is registered on Windows. */
export async function defaultProbeProgId(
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
    return isPlainObject(parsed) && typeof parsed.progId === 'string' && parsed.progId.length > 0 ? parsed.progId : null
  } catch (err: unknown) {
    if (err instanceof ObservationError && err.code === 'ABORTED') throw err
    return null
  }
}

function buildWinComExecPayload(progId: string | undefined, payload: ValidatedWinComPayload): Record<string, unknown> {
  return pickDefined({
    progId,
    progIdCandidates: payload.progIdCandidates,
    operation: payload.operation,
    sheet: payload.sheet,
    range: payload.range,
    cell: payload.cell,
    value: payload.value,
    values: payload.values,
    text: payload.text,
    outputPath: payload.outputPath,
    maxChars: payload.maxChars,
  })
}

/** Execute one validated WinCOM payload against a resolved ProgID via PowerShell. */
export async function defaultExecuteCom(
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

/** Combined ProgID probe + WinCOM execution in a single PowerShell subprocess invocation. */
export async function defaultProbeAndExecuteCom(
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
  if (!isPlainObject(parsed)) return { progId: cachedProgId ?? null, data: { raw: stdout } }
  if (parsed.ok === false && parsed.reason === 'com_progid_absent') return { progId: null }
  const detectedProgId = typeof parsed.progId === 'string' && parsed.progId.length > 0
    ? parsed.progId
    : (cachedProgId ?? payload.progIdCandidates[0] ?? null)
  return { progId: detectedProgId, data: parsed }
}
