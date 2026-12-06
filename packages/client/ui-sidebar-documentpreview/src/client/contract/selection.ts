/** Shared policy for choosing a document renderer from its registered suffixes. */
import type { DocumentPreviewDefinition } from './document.ts'

/** Stable identity for the plain-text renderer and the owner's fallback. */
export const PLAIN_BODY_ID = '@deepseek-ai/dsh-client-ui-sidebar-documentpreview/text'

/**
 * Normalize one declared suffix for comparison.
 * @param extension - declared file suffix, with or without a leading dot.
 * @returns the suffix lowercased with any leading dot dropped.
 */
export function normalizeSuffix(extension: string): string {
  return extension.toLowerCase().replace(/^\./u, '')
}

/**
 * The filename a path's suffixes are matched against.
 * @param path - decoded filename or file path; `\` is accepted as a separator.
 * @returns the lowercased final path segment.
 */
export function documentFileName(path: string): string {
  const normalized = path.replaceAll('\\', '/').toLowerCase()
  return normalized.slice(normalized.lastIndexOf('/') + 1)
}

/**
 * The longest declared suffix ending the filename.
 * @param name - lowercased filename from {@link documentFileName}.
 * @param extensions - declared suffixes; compound suffixes such as `tar.gz` are accepted.
 * @returns the matched suffix's normalized length, or 0 when none matches.
 */
export function matchedSuffixLength(name: string, extensions: readonly string[]): number {
  return Math.max(0, ...extensions
    .map(normalizeSuffix)
    .filter(extension => name.endsWith(`.${extension}`))
    .map(extension => extension.length))
}

/**
 * Rank an observed definition snapshot without consulting mutable service state.
 * @param definitions - registered implementations in registration order.
 * @param path - decoded filename or file path.
 * @returns matching implementations, external band first, then longest suffix.
 */
export function matchingDocumentPreviews(
  definitions: readonly DocumentPreviewDefinition[],
  path: string,
): readonly DocumentPreviewDefinition[] {
  const name = documentFileName(path)
  return definitions.map((definition, order) => ({
    definition, order,
    rank: definition.priority === 'builtin' ? 0 : 1,
    length: matchedSuffixLength(name, definition.extensions),
  }))
    .filter(candidate => candidate.length > 0)
    .sort((left, right) => right.rank - left.rank || right.length - left.length || left.order - right.order)
    .map(candidate => candidate.definition)
}

/**
 * Whether any registered implementation declares the filename's suffix binary.
 * @param definitions - registered implementations.
 * @param path - decoded filename or file path.
 * @returns true when a declared binary suffix matches the filename.
 */
export function binaryDocumentPath(
  definitions: readonly DocumentPreviewDefinition[],
  path: string,
): boolean {
  const name = documentFileName(path)
  return definitions.some(definition => matchedSuffixLength(name, definition.binaryExtensions ?? []) > 0)
}

// The preview owner consults this list when no implementation claims a file.
// Only suffixes whose bytes are never readable text belong here.
const UNVIEWABLE_BINARY_EXTENSIONS: readonly string[] = [
  // video
  'mp4', 'mov', 'avi', 'mkv', 'webm', 'flv', 'wmv', 'm4v',
  // audio
  'mp3', 'wav', 'flac', 'ogg', 'm4a', 'aac', 'wma', 'opus',
  // archives
  'zip', 'gz', 'tgz', 'bz2', 'xz', 'zst', '7z', 'rar', 'tar', 'jar',
  // office documents — `key` stays out: it collides with key/credential files
  // that are readable text, and the uncertain suffix keeps the plain-text fallback
  'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx', 'odt', 'ods', 'odp', 'pages', 'numbers',
  // executables and compiled objects
  'exe', 'dll', 'so', 'dylib', 'bin', 'o', 'class', 'pyc', 'wasm',
  // fonts
  'ttf', 'otf', 'woff', 'woff2', 'eot',
  // disk images and databases
  'dmg', 'iso', 'img', 'sqlite', 'db',
  // design documents and image formats without a renderer
  'psd', 'ai', 'sketch', 'tiff', 'tif', 'heic', 'heif', 'avif',
]

/**
 * Whether a filename's suffix is a known binary container that no renderer claims.
 * @param path - decoded filename or file path.
 * @returns true when the suffix belongs to the unviewable binary list.
 */
export function unviewableBinaryPath(path: string): boolean {
  return matchedSuffixLength(documentFileName(path), UNVIEWABLE_BINARY_EXTENSIONS) > 0
}
