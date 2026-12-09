/**
 * Barrel re-exporting Win32 PowerShell script builders, input normalizers, capture parsers,
 * and persistent host bootstrap helpers for desktop observation.
 */
export { buildPersistentPowerShellBootstrapScript } from './win32-ps-bootstrap.ts'
export {
  buildPowerShellScreenshotQuery,
  buildPowerShellWindowQuery,
  DEFAULT_SCREENSHOT_TIMEOUT_MS,
  DEFAULT_STANDARD_SCREENSHOT_DIMENSION,
  DEFAULT_WINDOW_LIMIT,
  MAX_SCREENSHOT_DIMENSION,
  MAX_SCREENSHOT_PNG_BYTES,
  parsePowerShellScreenshotJson,
  parsePowerShellSenseJson,
  parsePowerShellWatchThumbJson,
  parsePowerShellWindowsJson,
} from './win32-ps-capture.ts'
export type { ParsedPowerShellScreenshot } from './win32-ps-capture.ts'
export {
  ALLOWED_UIA_PATTERNS,
  assertWindowScopedHotkeyAllowed,
  buildPowerShellUiTreeQuery,
  isPlainObject,
  mapImageCoordsToScreen,
  MAX_UI_IDENTIFIER_CODEPOINTS,
  MAX_UI_TREE_DEPTH,
  MAX_UI_TREE_ELEMENTS,
  MAX_UI_TREE_VISITED,
  normalizeHotkeyVirtualKeys,
  normalizeSinglePressKey,
  normalizeWindowsSendKey,
  parsePowerShellFocusProbeJson,
  parsePowerShellUiTreeJson,
  scrubUiSecretValue,
  UI_TREE_TIMEOUT_MS,
} from './win32-ps-input.ts'
