/**
 * Pure TypeScript, zero-Python reversible file organizer and `node:sqlite` undo ledger
 * for desktop pet file drops and opt-in desktop file discovery.
 */
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync } from 'node:fs'
import { copyFile, lstat, mkdir, open, rename, stat, unlink } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, extname, isAbsolute, join, normalize, sep } from 'node:path'
import { DatabaseSync, type StatementSync } from 'node:sqlite'
import type {
  PetFileSniffResult,
  PetListOrganizedEntriesRequest,
  PetOrganizeBatchResult,
  PetOrganizedEntry,
} from './types.ts'
import {
  applyOrganizeUserRules,
  findMatchingOrganizeExclusion,
  hasOrganizerControlChars,
  normalizeOrganizeUserRules,
  sanitizeCategoryName,
  type NormalizedOrganizeUserRules,
  type PetOrganizePreviewItem,
  type PetOrganizeSkipReason,
  type PetOrganizeUserRules,
} from './file-organizer-rules.ts'

export type {
  NormalizedOrganizeUserRules,
  OrganizeKeywordRule,
  OrganizeUserRuleMatch,
  PetOrganizePreviewItem,
  PetOrganizePreviewMoveItem,
  PetOrganizePreviewSkipItem,
  PetOrganizeSkipReason,
  PetOrganizeUserRules,
} from './file-organizer-rules.ts'

/** Default repository directory created under the user's Documents folder. */
export const DEFAULT_PET_WAREHOUSE_DIR_NAME = 'Avenlo大肥鱼仓库'

/** Built-in semantic archive categories (move-only, never auto-deleted). */
export const PET_ORGANIZE_CATEGORIES = [
  '财务票据',
  '工作项目',
  '截图录屏',
  '考勤记录',
  '临时文件',
  '旅行出行',
  '模板素材',
  '软件工具',
  '生活事务',
  '视频',
  '往来沟通',
  '文档',
  '学习资料',
  '音频',
  '照片图片',
  '待分类',
] as const

const MAX_SNIFF_BYTES = 8 * 1024
const MAX_ORGANIZE_FILE_BYTES = 512 * 1024 * 1024
const DEFAULT_ORGANIZED_ENTRIES_LIMIT = 50
const MAX_ORGANIZED_ENTRIES_LIMIT = 200

function clampOrganizedEntriesLimit(limit: number | undefined): number {
  if (typeof limit !== 'number' || Number.isNaN(limit)) return DEFAULT_ORGANIZED_ENTRIES_LIMIT
  if (limit === Number.POSITIVE_INFINITY) return MAX_ORGANIZED_ENTRIES_LIMIT
  if (limit === Number.NEGATIVE_INFINITY) return 1
  return Math.max(1, Math.min(MAX_ORGANIZED_ENTRIES_LIMIT, Math.trunc(limit)))
}

const SENSITIVE_FILE_BASENAME_RE = new RegExp(
  [
    '^(?:\\.env(?:\\..+)?|\\.npmrc|\\.netrc|\\.git-credentials',
    'id_(?:rsa|dsa|ecdsa|ed25519)(?:\\.pub)?|credentials\\.json|secrets?\\.json|cookies\\.sqlite)$',
  ].join('|'),
  'iu',
)
const SENSITIVE_FILE_EXTS = new Set(['.pem', '.key', '.pfx', '.p12', '.kdbx', '.jks', '.keystore'])
const SENSITIVE_DIR_SEGMENTS = new Set(['.ssh', '.gnupg', '.aws', '.kube'])
const TRANSIENT_FILE_EXTS = new Set(['.crdownload', '.part', '.tmp', '.opdownload', '.download'])
const SYSTEM_SKIP_BASENAMES = new Set(['desktop.ini', 'thumbs.db', '.ds_store'])

const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp', '.avif', '.heic', '.heif', '.raw'])
const VIDEO_EXTS = new Set(['.mp4', '.mov', '.mkv', '.avi', '.webm', '.wmv', '.flv', '.m4v'])
const AUDIO_EXTS = new Set(['.mp3', '.wav', '.flac', '.aac', '.ogg', '.m4a', '.wma', '.opus'])
const ARCHIVE_EXTS = new Set(['.zip', '.7z', '.rar', '.tar', '.gz', '.bz2', '.xz'])
const INSTALLER_EXTS = new Set(['.exe', '.msi', '.msix', '.dmg', '.pkg', '.deb', '.rpm', '.appimage'])
const TEMPLATE_EXTS = new Set(['.psd', '.ai', '.sketch', '.fig', '.otf', '.ttf', '.woff', '.woff2'])
const DOC_EXTS = new Set([
  '.txt', '.md', '.markdown', '.doc', '.docx', '.rtf', '.pdf', '.odt',
  '.xls', '.xlsx', '.csv', '.tsv', '.ppt', '.pptx',
])
const CODE_EXTS = new Set([
  '.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.py', '.go', '.rs', '.java', '.kt',
  '.c', '.cpp', '.h', '.hpp', '.cs', '.json', '.jsonl', '.yaml', '.yml', '.toml', '.sql', '.html', '.css',
])

const IMAGE_NO_TEXT_QUIPS: readonly string[] = [
  '无正文图片，按类型放进「照片图片」啦',
  '是一张图片文件，先放进「照片图片」收好',
]

interface FileIdentity {
  readonly dev: string
  readonly ino: string
  readonly size: number
  readonly mtimeMs: number
}

function captureIdentity(fileStat: Awaited<ReturnType<typeof lstat>>): FileIdentity {
  return {
    dev: String(fileStat.dev),
    ino: String(fileStat.ino),
    size: Number(fileStat.size),
    mtimeMs: Number(fileStat.mtimeMs),
  }
}

function sameIdentity(left: FileIdentity, right: FileIdentity): boolean {
  return left.dev === right.dev
    && left.ino === right.ino
    && left.size === right.size
    && Math.abs(left.mtimeMs - right.mtimeMs) < 1
}

/**
 * Resolve the default warehouse root directory under the owner's Documents folder.
 * @param homeDirectory - Optional user home directory override (defaults to `os.homedir()`).
 * @returns Absolute path to the default pet warehouse folder.
 */
export function defaultPetWarehouseDir(homeDirectory = homedir()): string {
  return join(homeDirectory, 'Documents', DEFAULT_PET_WAREHOUSE_DIR_NAME)
}

function classifyRestrictedPath(filePath: string): 'restricted' | 'transient' | undefined {
  const normalized = normalize(filePath)
  const base = basename(normalized)
  const lower = base.toLowerCase()
  if (SYSTEM_SKIP_BASENAMES.has(lower)) return 'restricted'
  if (lower.startsWith('.')) {
    if (SENSITIVE_FILE_BASENAME_RE.test(base) || lower.startsWith('.env')) return 'restricted'
  }
  if (SENSITIVE_FILE_BASENAME_RE.test(base)) return 'restricted'
  const ext = extname(lower)
  if (SENSITIVE_FILE_EXTS.has(ext)) return 'restricted'
  const parts = normalized.split(sep).map(part => part.toLowerCase())
  if (parts.some(part => SENSITIVE_DIR_SEGMENTS.has(part))) return 'restricted'
  if (process.platform === 'win32') {
    const winLower = normalized.toLowerCase()
    if (/^[a-z]:\\(?:windows|program files(?: \(x86\))?|programdata)(?:\\|$)/.test(winLower)) {
      return 'restricted'
    }
  }
  if (lower.startsWith('~$') || TRANSIENT_FILE_EXTS.has(ext)) return 'transient'
  return undefined
}

/**
 * Return whether `filePath` is a sensitive credential/key path or OS internal metadata file.
 * @param filePath - Local file path to evaluate.
 * @returns `true` if the organizer must refuse to inspect or move `filePath`.
 */
export function isRestrictedOrganizerPath(filePath: string): boolean {
  return classifyRestrictedPath(filePath) !== undefined
}

function cleanSnippetText(raw: string): string {
  return raw.replaceAll(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/gu, ' ').trim()
}

function detectEmptyPdf(bytes: Buffer, totalSize: number): boolean {
  const ascii = bytes.toString('latin1')
  if (!ascii.startsWith('%PDF-')) return false
  if (totalSize <= 1024) {
    const hasFont = ascii.includes('/Font')
    const hasTextOp = /\bBT\b/u.test(ascii) || /\bTJ\b|\bTj\b/u.test(ascii)
    const hasStream = ascii.includes('stream')
    if (!hasFont && !hasTextOp) return true
    if (!hasStream && !hasTextOp) return true
  }
  const hasAnyTextMarkers = /\bBT\b|\bTj\b|\bTJ\b|\/Contents/u.test(ascii)
  return totalSize <= 2048 && !hasAnyTextMarkers
}

/**
 * Inspect bounded leading bytes of a local file without loading entire large files or spawning Python.
 * @param filePath - Absolute path to the regular local file.
 * @param sizeHint - Optional pre-read byte size to avoid an extra `stat()` call.
 * @returns Bounded sniff result including filename, extension, emptiness, and optional text excerpt.
 */
export async function sniffLocalFile(filePath: string, sizeHint?: number): Promise<PetFileSniffResult> {
  const name = basename(filePath)
  const ext = extname(name).toLowerCase()
  const fileStat = sizeHint === undefined ? await stat(filePath) : { size: sizeHint }
  const totalSize = fileStat.size

  if (IMAGE_EXTS.has(ext)) {
    return { name, ext, size: totalSize, isEmpty: totalSize === 0, isImageNoText: true }
  }
  if (VIDEO_EXTS.has(ext) || AUDIO_EXTS.has(ext) || ARCHIVE_EXTS.has(ext) || INSTALLER_EXTS.has(ext)) {
    return { name, ext, size: totalSize, isEmpty: totalSize === 0, isImageNoText: false }
  }

  let sample = Buffer.alloc(0)
  if (totalSize > 0) {
    const handle = await open(filePath, 'r')
    try {
      const readLen = Math.min(totalSize, MAX_SNIFF_BYTES)
      const buf = Buffer.alloc(readLen)
      const { bytesRead } = await handle.read(buf, 0, readLen, 0)
      sample = buf.subarray(0, bytesRead)
    } finally {
      await handle.close()
    }
  }

  if (ext === '.pdf') {
    const emptyPdf = totalSize === 0 || detectEmptyPdf(sample, totalSize)
    const excerpt = emptyPdf ? '' : cleanSnippetText(sample.toString('utf8')).slice(0, 240)
    return {
      name,
      ext,
      size: totalSize,
      isEmpty: emptyPdf,
      isImageNoText: false,
      ...(excerpt ? { excerpt } : {}),
    }
  }

  const isTextLike = DOC_EXTS.has(ext) || CODE_EXTS.has(ext) || ext === '.log' || ext === '.xml' || ext === ''
  if (isTextLike && ext !== '.docx' && ext !== '.xlsx' && ext !== '.pptx' && ext !== '.doc' && ext !== '.xls' && ext !== '.ppt') {
    const decoded = cleanSnippetText(sample.toString('utf8'))
    return {
      name,
      ext,
      size: totalSize,
      isEmpty: decoded.length === 0,
      isImageNoText: false,
      ...(decoded.length > 0 ? { excerpt: decoded.slice(0, 320) } : {}),
    }
  }

  return {
    name,
    ext,
    size: totalSize,
    isEmpty: totalSize === 0,
    isImageNoText: false,
  }
}

/**
 * Derive a deterministic semantic warehouse folder and transparent short rationale from filename + sniff.
 * @param sniff - Bounded local file sniff output.
 * @param availableCategories - Allowed destination category names.
 * @returns Matched category, short rationale, and optional playful quip.
 */
export function classifySniffedFile(
  sniff: PetFileSniffResult,
  availableCategories: readonly string[] = PET_ORGANIZE_CATEGORIES,
): { readonly category: string; readonly reason: string; readonly quip?: string } {
  const pick = (preferred: string): string => (availableCategories.includes(preferred) ? preferred : '待分类')
  const haystack = `${sniff.name} ${sniff.excerpt ?? ''}`.toLowerCase()

  if (sniff.isEmpty && /简历|resume|cv/iu.test(sniff.name)) {
    return {
      category: pick('工作项目'),
      reason: '文件名为简历但正文为空',
      quip: `${sniff.name}空空的，这是要让我帮你写简历吗？`,
    }
  }

  if (/(?:发票|报销|票据|收据|水电费|账单|对账|税|invoice|receipt)/iu.test(haystack)) {
    return { category: pick('财务票据'), reason: '匹配财务/票据关键词，归入「财务票据」' }
  }
  if (
    /(?:截图|screenshot|screen[\s_-]?shot|录屏|screen[\s_-]?record)/iu.test(sniff.name)
    || /^wx_camera_|^pixpin|^snipaste/iu.test(sniff.name)
  ) {
    return { category: pick('截图录屏'), reason: '识别为截图/录屏文件，归入「截图录屏」' }
  }
  if (/(?:考勤|打卡|请假|加班|排班|出勤)/iu.test(haystack)) {
    return { category: pick('考勤记录'), reason: '匹配考勤记录关键词，归入「考勤记录」' }
  }
  if (/(?:机票|高铁|车票|行程|酒店|登机|护照|签证|旅行|出游)/iu.test(haystack)) {
    return { category: pick('旅行出行'), reason: '匹配出行行程关键词，归入「旅行出行」' }
  }
  if (/(?:模板|template|样机|字体|素材包|psd|sketch)/iu.test(haystack) || TEMPLATE_EXTS.has(sniff.ext)) {
    return { category: pick('模板素材'), reason: '匹配模板或设计素材特征，归入「模板素材」' }
  }
  if (/(?:论文|课件|教材|讲义|笔记|复习|题库|教程|课程|作业|exam|lecture|tutorial|paper)/iu.test(haystack)) {
    return { category: pick('学习资料'), reason: '匹配学习或课程资料特征，归入「学习资料」' }
  }
  if (/(?:聊天记录|会议纪要|纪要|回执|沟通|反馈|邮件|mail)/iu.test(haystack)) {
    return { category: pick('往来沟通'), reason: '匹配沟通记录关键词，归入「往来沟通」' }
  }
  if (/(?:合同|协议|方案|prd|需求|架构|周报|日报|立项|招标|标书|简历|resume|report)/iu.test(haystack) || CODE_EXTS.has(sniff.ext)) {
    return { category: pick('工作项目'), reason: '匹配工作文档或项目文件特征，归入「工作项目」' }
  }
  if (/(?:体检|社保|医保|物业|房租|快递|装修|维修|保修|家庭|生活)/iu.test(haystack)) {
    return { category: pick('生活事务'), reason: '匹配日常事务关键词，归入「生活事务」' }
  }
  if (INSTALLER_EXTS.has(sniff.ext) || /(?:安装包|setup|installer|portable)/iu.test(sniff.name)) {
    return { category: pick('软件工具'), reason: '识别为安装包或软件工具，归入「软件工具」' }
  }
  if (IMAGE_EXTS.has(sniff.ext)) {
    return {
      category: pick('照片图片'),
      reason: IMAGE_NO_TEXT_QUIPS[sniff.name.length % IMAGE_NO_TEXT_QUIPS.length] ?? '无正文图片，归入「照片图片」',
    }
  }
  if (VIDEO_EXTS.has(sniff.ext)) {
    return { category: pick('视频'), reason: '识别为视频文件，归入「视频」' }
  }
  if (AUDIO_EXTS.has(sniff.ext)) {
    return { category: pick('音频'), reason: '识别为音频文件，归入「音频」' }
  }
  if (ARCHIVE_EXTS.has(sniff.ext) || /(?:临时|temp|bak|backup|草稿)/iu.test(sniff.name)) {
    return { category: pick('临时文件'), reason: '识别为压缩包或临时文件，归入「临时文件」' }
  }
  if (DOC_EXTS.has(sniff.ext)) {
    if (sniff.isEmpty) {
      return {
        category: pick('文档'),
        reason: '空白文档，先收入「文档」备查',
        quip: `${sniff.name} 里面空空的，先帮你收进「文档」啦`,
      }
    }
    return { category: pick('文档'), reason: '识别为文档资料，归入「文档」' }
  }
  return { category: pick('待分类'), reason: '未匹配明确分类，先放进「待分类」方便后续整理' }
}

function pathDedupKey(filePath: string): string {
  const norm = normalize(filePath)
  return process.platform === 'win32' ? norm.toLowerCase() : norm
}

function resolveOrganizeTarget(
  sniff: PetFileSniffResult,
  rules: NormalizedOrganizeUserRules,
): { readonly category: string; readonly reason: string; readonly matchedCustomRule: boolean } {
  const custom = applyOrganizeUserRules(sniff, rules)
  if (custom !== undefined) {
    return {
      category: custom.category,
      reason: custom.reason,
      matchedCustomRule: true,
    }
  }
  const builtIn = classifySniffedFile(sniff, PET_ORGANIZE_CATEGORIES)
  return {
    category: builtIn.category,
    reason: builtIn.quip ?? builtIn.reason,
    matchedCustomRule: false,
  }
}

function splitNameAndExt(fileName: string): { readonly stem: string; readonly ext: string } {
  const ext = extname(fileName)
  const stem = ext ? fileName.slice(0, -ext.length) : fileName
  return { stem, ext }
}

async function resolveNonOverwritingDest(
  destDir: string,
  fileName: string,
  reservedKeys?: Set<string>,
): Promise<string> {
  const { stem, ext } = splitNameAndExt(fileName)
  for (let idx = 1; idx <= 999; idx += 1) {
    const candidateName = idx === 1 ? fileName : `${stem} (${idx})${ext}`
    const candidatePath = join(destDir, candidateName)
    const key = pathDedupKey(candidatePath)
    if (reservedKeys?.has(key) === true) continue
    try {
      await lstat(candidatePath)
    } catch {
      reservedKeys?.add(key)
      return candidatePath
    }
  }
  const fallbackPath = join(destDir, `${stem}-${randomUUID().slice(0, 6)}${ext}`)
  reservedKeys?.add(pathDedupKey(fallbackPath))
  return fallbackPath
}

async function safeMoveFile(srcPath: string, destDir: string, preferredName: string): Promise<string> {
  await mkdir(destDir, { recursive: true })
  const destPath = await resolveNonOverwritingDest(destDir, preferredName)
  try {
    await rename(srcPath, destPath)
    return destPath
  } catch (error) {
    const code = typeof error === 'object' && error !== null && 'code' in error ? String(error.code) : ''
    if (code !== 'EXDEV') throw error
    const tmpDest = join(destDir, `.avenlo-move-${randomUUID()}.tmp`)
    await copyFile(srcPath, tmpDest)
    let movedToDest = false
    try {
      const [srcInfo, tmpInfo] = await Promise.all([stat(srcPath), stat(tmpDest)])
      if (srcInfo.size !== tmpInfo.size) {
        throw new Error('organizer: cross-volume copy size mismatch')
      }
      await rename(tmpDest, destPath)
      movedToDest = true
      await unlink(srcPath)
      return destPath
    } catch (copyErr) {
      await unlink(movedToDest ? destPath : tmpDest).catch(() => {})
      throw copyErr
    }
  }
}

function sameDirectory(leftDir: string, rightDir: string): boolean {
  const left = normalize(leftDir).replace(/[\\/]+$/u, '')
  const right = normalize(rightDir).replace(/[\\/]+$/u, '')
  return process.platform === 'win32'
    ? left.toLowerCase() === right.toLowerCase()
    : left === right
}

/**
 * Format OS-specific file-reveal command arguments without invoking a shell.
 * @param filePath - Absolute file path to reveal in the OS file manager.
 * @param platform - Target OS platform (defaults to `process.platform`).
 * @returns Executable name, argv list, and optional Windows verbatim-arguments flag.
 */
export function buildOpenInExplorerCommand(
  filePath: string,
  platform: NodeJS.Platform = process.platform,
): { readonly cmd: string; readonly args: readonly string[]; readonly windowsVerbatimArguments?: boolean } {
  if (platform === 'win32') {
    const safePath = filePath.replaceAll('"', '')
    return {
      cmd: 'explorer.exe',
      args: [`/select,"${safePath}"`],
      windowsVerbatimArguments: true,
    }
  }
  if (platform === 'darwin') {
    return { cmd: 'open', args: ['-R', filePath] }
  }
  return { cmd: 'xdg-open', args: [dirname(filePath)] }
}

function defaultOpenInExplorer(filePath: string): void {
  const { cmd, args, windowsVerbatimArguments } = buildOpenInExplorerCommand(filePath)
  const child = spawn(cmd, [...args], {
    detached: true,
    stdio: 'ignore',
    ...(windowsVerbatimArguments === true ? { windowsVerbatimArguments: true } : {}),
  })
  child.on('error', () => {})
  child.unref()
}

type CandidateEvaluation =
  | { readonly kind: 'duplicate' }
  | {
    readonly kind: 'skip'
    readonly sourcePath: string
    readonly reason: PetOrganizeSkipReason
    readonly previewDetail: string
    readonly batchFailureReason: string
  }
  | {
    readonly kind: 'ready'
    readonly sourcePath: string
    readonly destDir: string
    readonly targetCategory: string
    readonly reason: string
    readonly matchedCustomRule: boolean
    readonly latestStat: Awaited<ReturnType<typeof lstat>>
  }

async function evaluateOrganizeCandidate(
  rawPath: string,
  warehouseRoot: string,
  normalizedRules: NormalizedOrganizeUserRules,
  seenBatchPaths: Set<string>,
): Promise<CandidateEvaluation> {
  const candidate = typeof rawPath === 'string' ? rawPath.trim() : ''
  if (!candidate || hasOrganizerControlChars(candidate) || !isAbsolute(candidate)) {
    return {
      kind: 'skip',
      sourcePath: candidate || '(empty)',
      reason: 'invalid-path',
      previewDetail: '仅支持本地有效绝对路径文件',
      batchFailureReason: '仅支持本地有效绝对路径文件',
    }
  }
  const dedupKey = pathDedupKey(candidate)
  if (seenBatchPaths.has(dedupKey)) return { kind: 'duplicate' }
  seenBatchPaths.add(dedupKey)

  // Security invariant: restricted & transient path checks ALWAYS precede exclusions and custom rules.
  const restrictedKind = classifyRestrictedPath(candidate)
  if (restrictedKind === 'restricted') {
    return {
      kind: 'skip',
      sourcePath: candidate,
      reason: 'restricted',
      previewDetail: '安全策略拦截敏感凭据、密钥或系统文件',
      batchFailureReason: '安全策略拦截敏感凭据、密钥或系统/临时文件',
    }
  }
  if (restrictedKind === 'transient') {
    return {
      kind: 'skip',
      sourcePath: candidate,
      reason: 'transient',
      previewDetail: '下载中或临时锁文件，跳过整理',
      batchFailureReason: '安全策略拦截敏感凭据、密钥或系统/临时文件',
    }
  }

  const matchedExclusion = findMatchingOrganizeExclusion(candidate, normalizedRules.excludePatterns)
  if (matchedExclusion !== undefined) {
    return {
      kind: 'skip',
      sourcePath: candidate,
      reason: 'excluded-by-rule',
      previewDetail: `已匹配排除白名单规则「${matchedExclusion}」`,
      batchFailureReason: `已匹配排除白名单规则「${matchedExclusion}」，跳过整理`,
    }
  }

  let initialStat: Awaited<ReturnType<typeof lstat>>
  try {
    initialStat = await lstat(candidate)
  } catch {
    return {
      kind: 'skip',
      sourcePath: candidate,
      reason: 'missing',
      previewDetail: '文件不存在或无法读取',
      batchFailureReason: '文件不存在或无法读取',
    }
  }
  if (!initialStat.isFile() || initialStat.isSymbolicLink()) {
    return {
      kind: 'skip',
      sourcePath: candidate,
      reason: 'not-a-file',
      previewDetail: '仅支持普通本地文件，不直接移动文件夹或符号链接',
      batchFailureReason: '仅支持普通本地文件，不直接移动文件夹或符号链接',
    }
  }
  if (initialStat.size > MAX_ORGANIZE_FILE_BYTES) {
    return {
      kind: 'skip',
      sourcePath: candidate,
      reason: 'too-large',
      previewDetail: '文件超过 512 MiB 整理上限',
      batchFailureReason: '文件超过 512 MiB 整理上限',
    }
  }
  const initialId = captureIdentity(initialStat)

  let sniff: PetFileSniffResult
  try {
    sniff = await sniffLocalFile(candidate, initialId.size)
  } catch {
    return {
      kind: 'skip',
      sourcePath: candidate,
      reason: 'missing',
      previewDetail: '读取文件摘要失败',
      batchFailureReason: '读取文件摘要失败',
    }
  }

  const latestStat = await lstat(candidate).catch(() => undefined)
  if (latestStat === undefined || !latestStat.isFile() || latestStat.isSymbolicLink()) {
    return {
      kind: 'skip',
      sourcePath: candidate,
      reason: 'transient',
      previewDetail: '文件在识别过程中已消失或类型变更',
      batchFailureReason: '文件在识别过程中已消失或类型变更',
    }
  }
  if (!sameIdentity(initialId, captureIdentity(latestStat))) {
    return {
      kind: 'skip',
      sourcePath: candidate,
      reason: 'transient',
      previewDetail: '文件仍在写入或已变更，已跳过本次移动',
      batchFailureReason: '文件仍在写入或已变更，已跳过本次移动',
    }
  }

  const target = resolveOrganizeTarget(sniff, normalizedRules)
  const destDir = join(warehouseRoot, target.category)
  if (sameDirectory(dirname(candidate), destDir)) {
    const detail = `文件已在「${target.category}」目录中，无需重复归档`
    return {
      kind: 'skip',
      sourcePath: candidate,
      reason: 'already-in-warehouse',
      previewDetail: detail,
      batchFailureReason: detail,
    }
  }

  return {
    kind: 'ready',
    sourcePath: candidate,
    destDir,
    targetCategory: target.category,
    reason: target.reason,
    matchedCustomRule: target.matchedCustomRule,
    latestStat,
  }
}

/** Configuration options for {@link PetFileOrganizer}. */
export interface PetFileOrganizerOptions {
  readonly dbPath: string
  readonly defaultWarehouseDir?: string
  readonly openInExplorer?: (filePath: string) => void
}

interface StoredRow {
  readonly entry_id: string
  readonly pet_id: string
  readonly source_path: string
  readonly target_path: string
  readonly file_name: string
  readonly category: string
  readonly reason: string
  readonly dev: string
  readonly ino: string
  readonly size: number
  readonly mtime_ms: number
  readonly status: string
  readonly created_at: number
  readonly updated_at: number
}

function parseStoredRow(raw: unknown): StoredRow {
  if (typeof raw !== 'object' || raw === null) {
    throw new Error('pet: invalid organized_entries row')
  }
  const r: Record<string, unknown> = { ...raw }
  if (
    typeof r['entry_id'] !== 'string'
    || typeof r['pet_id'] !== 'string'
    || typeof r['source_path'] !== 'string'
    || typeof r['target_path'] !== 'string'
    || typeof r['file_name'] !== 'string'
    || typeof r['category'] !== 'string'
    || typeof r['reason'] !== 'string'
    || typeof r['dev'] !== 'string'
    || typeof r['ino'] !== 'string'
    || typeof r['size'] !== 'number'
    || typeof r['mtime_ms'] !== 'number'
    || typeof r['status'] !== 'string'
    || typeof r['created_at'] !== 'number'
    || typeof r['updated_at'] !== 'number'
  ) {
    throw new Error('pet: corrupted organized_entries row')
  }
  return {
    entry_id: r['entry_id'],
    pet_id: r['pet_id'],
    source_path: r['source_path'],
    target_path: r['target_path'],
    file_name: r['file_name'],
    category: r['category'],
    reason: r['reason'],
    dev: r['dev'],
    ino: r['ino'],
    size: r['size'],
    mtime_ms: r['mtime_ms'],
    status: r['status'],
    created_at: r['created_at'],
    updated_at: r['updated_at'],
  }
}

function parseOptionalStoredRow(raw: unknown): StoredRow | undefined {
  return raw === undefined ? undefined : parseStoredRow(raw)
}

function rowToEntry(row: StoredRow): PetOrganizedEntry {
  const status: PetOrganizedEntry['status'] = row.status === 'refiled' || row.status === 'undone' ? row.status : 'moved'
  return {
    entryId: row.entry_id,
    petId: row.pet_id,
    sourcePath: row.source_path,
    targetPath: row.target_path,
    fileName: row.file_name,
    category: row.category,
    reason: row.reason,
    status,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

/**
 * Owns reversible local file organization into categorized warehouse folders backed by `node:sqlite`.
 */
export class PetFileOrganizer {
  private db: DatabaseSync | undefined
  private readonly stmtCache = new Map<string, StatementSync>()
  private opQueue: Promise<unknown> = Promise.resolve()
  private readonly fallbackWarehouseDir: string
  private readonly openExplorer: (filePath: string) => void

  constructor(private readonly options: PetFileOrganizerOptions) {
    this.fallbackWarehouseDir = options.defaultWarehouseDir ?? defaultPetWarehouseDir()
    this.openExplorer = options.openInExplorer ?? defaultOpenInExplorer
  }

  private withLock<T>(task: () => Promise<T>): Promise<T> {
    const run = this.opQueue.then(task, task)
    this.opQueue = run.then(() => undefined, () => undefined)
    return run
  }

  private prepareCached(db: DatabaseSync, sql: string): StatementSync {
    if (db !== this.db) {
      return db.prepare(sql)
    }
    let stmt = this.stmtCache.get(sql)
    if (stmt === undefined) {
      stmt = db.prepare(sql)
      this.stmtCache.set(sql, stmt)
    }
    return stmt
  }

  private ensureDb(): DatabaseSync {
    if (this.db !== undefined) return this.db
    if (this.options.dbPath !== ':memory:') {
      mkdirSync(dirname(this.options.dbPath), { recursive: true })
    }
    const db = new DatabaseSync(this.options.dbPath)
    try {
      db.exec(`
        PRAGMA busy_timeout = 5000;
        PRAGMA journal_mode = WAL;
        CREATE TABLE IF NOT EXISTS organized_entries (
          entry_id TEXT PRIMARY KEY,
          pet_id TEXT NOT NULL,
          source_path TEXT NOT NULL,
          target_path TEXT NOT NULL,
          file_name TEXT NOT NULL,
          category TEXT NOT NULL,
          reason TEXT NOT NULL,
          dev TEXT NOT NULL,
          ino TEXT NOT NULL,
          size INTEGER NOT NULL,
          mtime_ms REAL NOT NULL,
          status TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_organized_updated ON organized_entries(updated_at DESC);
        CREATE INDEX IF NOT EXISTS idx_organized_updated_order ON organized_entries(updated_at DESC, created_at DESC);
        CREATE INDEX IF NOT EXISTS idx_organized_status_updated ON organized_entries(status, updated_at DESC, created_at DESC);
        CREATE INDEX IF NOT EXISTS idx_organized_pet_status_updated ON organized_entries(pet_id, status, updated_at DESC, created_at DESC);
      `)
    } catch (err) {
      try { db.close() } catch { /* already closed */ }
      throw err
    }
    this.db = db
    return db
  }

  /**
   * Resolve effective warehouse root path for a given pet setting.
   * @param overrideDir - Optional custom absolute warehouse directory configured by the owner.
   * @returns Validated normalized warehouse root path.
   */
  resolveWarehouseRoot(overrideDir?: string): string {
    const trimmed = overrideDir?.trim()
    if (trimmed && isAbsolute(trimmed) && !hasOrganizerControlChars(trimmed) && !isRestrictedOrganizerPath(trimmed)) {
      return normalize(trimmed)
    }
    return normalize(this.fallbackWarehouseDir)
  }

  /**
   * List supported built-in organization categories.
   * @returns Read-only list of built-in semantic folder names.
   */
  listCategories(): readonly string[] {
    return PET_ORGANIZE_CATEGORIES
  }

  /**
   * Preview planned moves and skip reasons for candidate paths without creating folders,
   * opening the SQLite ledger, or mutating any files on disk.
   * @param rawPaths - Candidate absolute local file paths to evaluate.
   * @param options - Optional custom warehouse root, user rules, and cancellation signal.
   * @returns Read-only list of discriminated dry-run preview outcomes.
   */
  async previewOrganizeFiles(
    rawPaths: readonly string[],
    options: {
      readonly warehouseDir?: string
      readonly rules?: PetOrganizeUserRules
      readonly signal?: AbortSignal
    } = {},
  ): Promise<readonly PetOrganizePreviewItem[]> {
    return this.withLock(async () => {
      options.signal?.throwIfAborted()
      const warehouseRoot = this.resolveWarehouseRoot(options.warehouseDir)
      const normalizedRules = normalizeOrganizeUserRules(options.rules)

      const items: PetOrganizePreviewItem[] = []
      const seenBatchPaths = new Set<string>()
      const plannedDestKeys = new Set<string>()

      for (const rawPath of rawPaths) {
        options.signal?.throwIfAborted()
        const evaluated = await evaluateOrganizeCandidate(rawPath, warehouseRoot, normalizedRules, seenBatchPaths)
        if (evaluated.kind === 'duplicate') continue
        if (evaluated.kind === 'skip') {
          items.push({
            action: 'skip',
            sourcePath: evaluated.sourcePath,
            reason: evaluated.reason,
            detail: evaluated.previewDetail,
          })
          continue
        }
        const plannedDestPath = await resolveNonOverwritingDest(
          evaluated.destDir,
          basename(evaluated.sourcePath),
          plannedDestKeys,
        )
        items.push({
          action: 'move',
          sourcePath: evaluated.sourcePath,
          targetCategory: evaluated.targetCategory,
          plannedDestPath,
          reason: evaluated.reason,
          matchedCustomRule: evaluated.matchedCustomRule,
        })
      }

      return items
    })
  }

  /**
   * Organize one or more regular local files into semantic folders without ever deleting originals.
   * @param rawPaths - Candidate absolute local file paths to move into the warehouse.
   * @param options - Optional pet identifier, custom warehouse root, user rules, and cancellation signal.
   * @returns Batch organization summary with moved entries and per-file failure reasons.
   */
  async organizeFiles(
    rawPaths: readonly string[],
    options: {
      readonly petId?: string
      readonly warehouseDir?: string
      readonly signal?: AbortSignal
      readonly rules?: PetOrganizeUserRules
    } = {},
  ): Promise<PetOrganizeBatchResult> {
    return this.withLock(async () => {
      options.signal?.throwIfAborted()
      if (this.options.dbPath !== ':memory:') {
        await mkdir(dirname(this.options.dbPath), { recursive: true })
      }
      const db = this.ensureDb()
      const warehouseRoot = this.resolveWarehouseRoot(options.warehouseDir)
      await mkdir(warehouseRoot, { recursive: true })
      const normalizedRules = normalizeOrganizeUserRules(options.rules)

      const entries: PetOrganizedEntry[] = []
      const failed: Array<{ readonly path: string; readonly reason: string }> = []
      const seenBatchPaths = new Set<string>()
      const petId = options.petId?.trim() || 'avenlo-pet'
      const pendingInserts: Array<{
        readonly entry: PetOrganizedEntry
        readonly finalId: ReturnType<typeof captureIdentity>
        readonly candidate: string
        readonly destPath: string
      }> = []

      for (const rawPath of rawPaths) {
        options.signal?.throwIfAborted()
        const evaluated = await evaluateOrganizeCandidate(rawPath, warehouseRoot, normalizedRules, seenBatchPaths)
        if (evaluated.kind === 'duplicate') continue
        if (evaluated.kind === 'skip') {
          failed.push({ path: evaluated.sourcePath, reason: evaluated.batchFailureReason })
          continue
        }
        const candidate = evaluated.sourcePath
        let destPath: string
        try {
          destPath = await safeMoveFile(candidate, evaluated.destDir, basename(candidate))
        } catch (err) {
          failed.push({ path: candidate, reason: err instanceof Error ? err.message : '移动文件失败' })
          continue
        }

        const finalStat = await lstat(destPath).catch(() => evaluated.latestStat)
        const finalId = captureIdentity(finalStat)
        const now = Date.now()
        const entryId = `org-${randomUUID()}`
        const entry: PetOrganizedEntry = {
          entryId,
          petId,
          sourcePath: candidate,
          targetPath: destPath,
          fileName: basename(destPath),
          category: evaluated.targetCategory,
          reason: evaluated.reason,
          status: 'moved',
          createdAt: now,
          updatedAt: now,
        }
        pendingInserts.push({ entry, finalId, candidate, destPath })
      }

      if (pendingInserts.length > 0) {
        const insertStmt = this.prepareCached(db, `
          INSERT INTO organized_entries
            (entry_id, pet_id, source_path, target_path, file_name, category, reason, dev, ino, size, mtime_ms, status, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `)
        let batchCommitted = false
        try {
          db.exec('BEGIN IMMEDIATE')
          for (const item of pendingInserts) {
            const { entry, finalId } = item
            insertStmt.run(
              entry.entryId, entry.petId, entry.sourcePath, entry.targetPath, entry.fileName,
              entry.category, entry.reason, finalId.dev, finalId.ino, finalId.size, finalId.mtimeMs,
              entry.status, entry.createdAt, entry.updatedAt,
            )
          }
          db.exec('COMMIT')
          batchCommitted = true
          for (const item of pendingInserts) {
            entries.push(item.entry)
          }
        } catch {
          try { db.exec('ROLLBACK') } catch { /* already rolled back */ }
        }

        if (!batchCommitted) {
          for (const item of pendingInserts) {
            const { entry, finalId, candidate, destPath } = item
            try {
              insertStmt.run(
                entry.entryId, entry.petId, entry.sourcePath, entry.targetPath, entry.fileName,
                entry.category, entry.reason, finalId.dev, finalId.ino, finalId.size, finalId.mtimeMs,
                entry.status, entry.createdAt, entry.updatedAt,
              )
              entries.push(entry)
            } catch (dbErr) {
              await safeMoveFile(destPath, dirname(candidate), basename(candidate)).catch(() => {})
              failed.push({ path: candidate, reason: dbErr instanceof Error ? dbErr.message : '写入归档账本失败' })
            }
          }
        }
      }

      const primaryEntry = entries[0]
      return {
        ok: entries.length > 0,
        entries,
        failed,
        ...(primaryEntry === undefined ? {} : {
          primaryEntry,
          primaryCategory: primaryEntry.category,
          reason: primaryEntry.reason,
        }),
      }
    })
  }

  /**
   * Move an already-organized entry into a different semantic folder under the warehouse root.
   * @param entryId - Ledger entry identifier to move.
   * @param newCategory - Target semantic category folder name.
   * @param options - Optional custom warehouse root and cancellation signal.
   * @returns Updated organized entry record after refiling.
   */
  async refileEntry(
    entryId: string,
    newCategory: string,
    options: { readonly warehouseDir?: string; readonly signal?: AbortSignal } = {},
  ): Promise<PetOrganizedEntry> {
    return this.withLock(async () => {
      options.signal?.throwIfAborted()
      const cleanCategory = sanitizeCategoryName(newCategory)
      const db = this.ensureDb()
      const row = parseOptionalStoredRow(this.prepareCached(db, 'SELECT * FROM organized_entries WHERE entry_id = ?').get(entryId))
      if (row === undefined) throw new Error('pet: 未找到该归档记录')
      if (row.status === 'undone') throw new Error('pet: 该文件已撤回原位，无法改放')

      const currentStat = await lstat(row.target_path).catch(() => undefined)
      if (currentStat === undefined || !currentStat.isFile() || currentStat.isSymbolicLink()) {
        throw new Error('pet: 原归档文件已不在仓库目标位置')
      }
      const warehouseRoot = options.warehouseDir
        ? this.resolveWarehouseRoot(options.warehouseDir)
        : dirname(dirname(row.target_path))
      const nextDir = join(warehouseRoot, cleanCategory)
      const moved = !sameDirectory(dirname(row.target_path), nextDir)
      const nextTarget = moved
        ? await safeMoveFile(row.target_path, nextDir, row.file_name)
        : row.target_path
      const now = Date.now()
      try {
        this.prepareCached(db, `
          UPDATE organized_entries
          SET target_path = ?, file_name = ?, category = ?, status = 'refiled', updated_at = ?
          WHERE entry_id = ?
        `).run(nextTarget, basename(nextTarget), cleanCategory, now, entryId)
      } catch (dbErr) {
        if (moved) {
          await safeMoveFile(nextTarget, dirname(row.target_path), basename(row.target_path)).catch(() => {})
        }
        throw dbErr
      }
      const updated = parseStoredRow(this.prepareCached(db, 'SELECT * FROM organized_entries WHERE entry_id = ?').get(entryId))
      return rowToEntry(updated)
    })
  }

  /**
   * Restore a previously organized file safely back to its original folder without overwriting.
   * @param entryId - Ledger entry identifier to revert.
   * @param signal - Optional cancellation signal.
   * @returns Updated organized entry marked as `undone`.
   */
  async undoEntry(entryId: string, signal?: AbortSignal): Promise<PetOrganizedEntry> {
    return this.withLock(async () => {
      signal?.throwIfAborted()
      const db = this.ensureDb()
      const row = parseOptionalStoredRow(this.prepareCached(db, 'SELECT * FROM organized_entries WHERE entry_id = ?').get(entryId))
      if (row === undefined) throw new Error('pet: 未找到该归档记录')
      if (row.status === 'undone') return rowToEntry(row)

      const currentStat = await lstat(row.target_path).catch(() => undefined)
      if (currentStat === undefined || !currentStat.isFile() || currentStat.isSymbolicLink()) {
        throw new Error('pet: 待撤回文件已不在当前仓库位置')
      }
      const restoredPath = await safeMoveFile(row.target_path, dirname(row.source_path), basename(row.source_path))
      const now = Date.now()
      try {
        this.prepareCached(db, `
          UPDATE organized_entries
          SET target_path = ?, file_name = ?, status = 'undone', updated_at = ?
          WHERE entry_id = ?
        `).run(restoredPath, basename(restoredPath), now, entryId)
      } catch (dbErr) {
        await safeMoveFile(restoredPath, dirname(row.target_path), basename(row.target_path)).catch(() => {})
        throw dbErr
      }
      const updated = parseStoredRow(this.prepareCached(db, 'SELECT * FROM organized_entries WHERE entry_id = ?').get(entryId))
      return rowToEntry(updated)
    })
  }

  /**
   * Reveal the organized entry's current file inside OS Explorer / Finder without spawning a shell.
   * @param entryId - Ledger entry identifier to locate.
   * @param signal - Optional cancellation signal.
   * @returns Matched organized entry record.
   */
  async openEntryInExplorer(entryId: string, signal?: AbortSignal): Promise<PetOrganizedEntry> {
    return this.withLock(async () => {
      signal?.throwIfAborted()
      const db = this.ensureDb()
      const row = parseOptionalStoredRow(this.prepareCached(db, 'SELECT * FROM organized_entries WHERE entry_id = ?').get(entryId))
      if (row === undefined) throw new Error('pet: 未找到该归档记录')
      const currentStat = await lstat(row.target_path).catch(() => undefined)
      if (currentStat === undefined || !currentStat.isFile()) {
        throw new Error('pet: 目标文件已不存在，无法打开定位')
      }
      this.openExplorer(row.target_path)
      return rowToEntry(row)
    })
  }

  /**
   * Return bounded recent organized entries ordered newest-first.
   * @param limit - Maximum number of ledger entries to return (clamped to `1..50`).
   * @returns Newest-first list of organized entries.
   */
  listRecentEntries(limit = 20): readonly PetOrganizedEntry[] {
    const db = this.ensureDb()
    const safeLimit = Math.max(1, Math.min(50, Math.trunc(limit)))
    const rows = this.prepareCached(db, 'SELECT * FROM organized_entries ORDER BY updated_at DESC LIMIT ?').all(safeLimit).map(parseStoredRow)
    return rows.map(rowToEntry)
  }

  /**
   * Query organized ledger entries newest-first with optional status, category, and limit filters
   * without creating or mutating SQLite files or directories on disk.
   * @param options - Optional limit (`1..200`, default `50`), status filter (`moved` | `undone` | `all`), and category filter.
   * @returns Newest-first list of matching organized entries.
   */
  listEntries(options?: PetListOrganizedEntriesRequest): readonly PetOrganizedEntry[] {
    const safeLimit = clampOrganizedEntriesLimit(options?.limit)
    const rawStatus: unknown = options?.status ?? 'all'
    if (rawStatus !== 'all' && rawStatus !== 'moved' && rawStatus !== 'undone') {
      throw new Error('pet: invalid organize entry status filter')
    }
    const category = options?.category?.trim()
    if (category !== undefined && category.length > 0 && hasOrganizerControlChars(category)) {
      return []
    }

    let db: DatabaseSync
    let temporaryReadOnly = false
    if (this.db !== undefined) {
      db = this.db
    } else {
      if (this.options.dbPath === ':memory:' || !existsSync(this.options.dbPath)) {
        return []
      }
      db = new DatabaseSync(this.options.dbPath, { readOnly: true })
      temporaryReadOnly = true
    }

    try {
      if (temporaryReadOnly) {
        const table = db.prepare(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'organized_entries'",
        ).get()
        if (table === undefined) return []
      }

      const conditions: string[] = []
      const params: Array<string | number> = []
      if (rawStatus === 'moved') {
        conditions.push("status IN ('moved', 'refiled')")
      } else if (rawStatus === 'undone') {
        conditions.push("status = 'undone'")
      }
      if (category !== undefined && category.length > 0) {
        conditions.push('category = ?')
        params.push(category)
      }
      const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : ''
      params.push(safeLimit)
      const sql = `SELECT * FROM organized_entries ${whereClause} ORDER BY updated_at DESC, created_at DESC, rowid DESC LIMIT ?`
      return db.prepare(sql).all(...params).map(parseStoredRow).map(rowToEntry)
    } finally {
      if (temporaryReadOnly) {
        try { db.close() } catch { /* already closed */ }
      }
    }
  }

  /** Close underlying SQLite database handle cleanly on plugin unload. */
  close(): void {
    this.stmtCache.clear()
    if (this.db !== undefined) {
      try { this.db.close() } catch { /* already closed */ }
      this.db = undefined
    }
  }
}
