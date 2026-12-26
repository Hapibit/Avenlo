/**
 * Bounded local file sniffing and deterministic semantic category classification
 * for `PetFileOrganizer` and its R1 preview planner.
 */
import { open, stat } from 'node:fs/promises'
import { basename, extname } from 'node:path'
import {
  applyOrganizeUserRules,
  type NormalizedOrganizeUserRules,
} from './file-organizer-rules.ts'
import type { PetFileSniffResult } from './types.ts'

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
 * Build a metadata-only file sniff summary strictly from filename, extension, and byte size
 * without calling `open()` or `read()` (guarantees zero cloud-placeholder hydration).
 */
export function sniffFilenameOnly(filePath: string, totalSize = 0): PetFileSniffResult {
  const name = basename(filePath)
  const ext = extname(name).toLowerCase()
  return {
    name,
    ext,
    size: totalSize,
    isEmpty: totalSize === 0,
    isImageNoText: IMAGE_EXTS.has(ext),
  }
}

/**
 * Inspect bounded leading bytes of a local file without loading entire large files or spawning Python.
 * @param filePath - Absolute path to the regular local file.
 * @param sizeHint - Optional pre-read byte size to avoid an extra `stat()` call.
 * @param options - Optional flags (`metadataOnly: true` classifies strictly by filename/extension with zero `open()`/`read()`).
 * @returns Bounded sniff result including filename, extension, emptiness, and optional text excerpt.
 */
export async function sniffLocalFile(
  filePath: string,
  sizeHint?: number,
  options?: { readonly metadataOnly?: boolean },
): Promise<PetFileSniffResult> {
  if (options?.metadataOnly === true) {
    const totalSize = sizeHint ?? (await stat(filePath)).size
    return sniffFilenameOnly(filePath, totalSize)
  }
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

interface SniffClassifyRule {
  readonly category: string
  readonly reason: string | ((sniff: PetFileSniffResult) => string)
  readonly match: (sniff: PetFileSniffResult, haystack: string) => boolean
  readonly quip?: (sniff: PetFileSniffResult) => string
}

const SNIFF_CLASSIFY_RULES: readonly SniffClassifyRule[] = [
  {
    category: '工作项目',
    reason: '文件名为简历但正文为空',
    match: sniff => sniff.isEmpty && /简历|resume|cv/iu.test(sniff.name),
    quip: sniff => `${sniff.name}空空的，这是要让我帮你写简历吗？`,
  },
  {
    category: '财务票据',
    reason: '匹配财务/票据关键词，归入「财务票据」',
    match: (_s, h) => /(?:发票|报销|票据|收据|水电费|账单|对账|税|invoice|receipt)/iu.test(h),
  },
  {
    category: '截图录屏',
    reason: '识别为截图/录屏文件，归入「截图录屏」',
    match: s => /(?:截图|screenshot|screen[\s_-]?shot|录屏|screen[\s_-]?record)/iu.test(s.name)
      || /^wx_camera_|^pixpin|^snipaste/iu.test(s.name),
  },
  {
    category: '考勤记录',
    reason: '匹配考勤记录关键词，归入「考勤记录」',
    match: (_s, h) => /(?:考勤|打卡|请假|加班|排班|出勤)/iu.test(h),
  },
  {
    category: '旅行出行',
    reason: '匹配出行行程关键词，归入「旅行出行」',
    match: (_s, h) => /(?:机票|高铁|车票|行程|酒店|登机|护照|签证|旅行|出游)/iu.test(h),
  },
  {
    category: '模板素材',
    reason: '匹配模板或设计素材特征，归入「模板素材」',
    match: (s, h) => /(?:模板|template|样机|字体|素材包|psd|sketch)/iu.test(h) || TEMPLATE_EXTS.has(s.ext),
  },
  {
    category: '学习资料',
    reason: '匹配学习或课程资料特征，归入「学习资料」',
    match: (_s, h) => /(?:论文|课件|教材|讲义|笔记|复习|题库|教程|课程|作业|exam|lecture|tutorial|paper)/iu.test(h),
  },
  {
    category: '往来沟通',
    reason: '匹配沟通记录关键词，归入「往来沟通」',
    match: (_s, h) => /(?:聊天记录|会议纪要|纪要|回执|沟通|反馈|邮件|mail)/iu.test(h),
  },
  {
    category: '工作项目',
    reason: '匹配工作文档或项目文件特征，归入「工作项目」',
    match: (s, h) => /(?:合同|协议|方案|prd|需求|架构|周报|日报|立项|招标|标书|简历|resume|report)/iu.test(h)
      || CODE_EXTS.has(s.ext),
  },
  {
    category: '生活事务',
    reason: '匹配日常事务关键词，归入「生活事务」',
    match: (_s, h) => /(?:体检|社保|医保|物业|房租|快递|装修|维修|保修|家庭|生活)/iu.test(h),
  },
  {
    category: '软件工具',
    reason: '识别为安装包或软件工具，归入「软件工具」',
    match: s => INSTALLER_EXTS.has(s.ext) || /(?:安装包|setup|installer|portable)/iu.test(s.name),
  },
  {
    category: '照片图片',
    reason: s => IMAGE_NO_TEXT_QUIPS[s.name.length % IMAGE_NO_TEXT_QUIPS.length] ?? '无正文图片，归入「照片图片」',
    match: s => IMAGE_EXTS.has(s.ext),
  },
  { category: '视频', reason: '识别为视频文件，归入「视频」', match: s => VIDEO_EXTS.has(s.ext) },
  { category: '音频', reason: '识别为音频文件，归入「音频」', match: s => AUDIO_EXTS.has(s.ext) },
  {
    category: '临时文件',
    reason: '识别为压缩包或临时文件，归入「临时文件」',
    match: s => ARCHIVE_EXTS.has(s.ext) || /(?:临时|temp|bak|backup|草稿)/iu.test(s.name),
  },
  {
    category: '文档',
    reason: '空白文档，先收入「文档」备查',
    match: s => DOC_EXTS.has(s.ext) && s.isEmpty,
    quip: s => `${s.name} 里面空空的，先帮你收进「文档」啦`,
  },
  { category: '文档', reason: '识别为文档资料，归入「文档」', match: s => DOC_EXTS.has(s.ext) },
]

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
  for (const rule of SNIFF_CLASSIFY_RULES) {
    if (!rule.match(sniff, haystack)) continue
    const reason = typeof rule.reason === 'function' ? rule.reason(sniff) : rule.reason
    return {
      category: pick(rule.category),
      reason,
      ...(rule.quip === undefined ? {} : { quip: rule.quip(sniff) }),
    }
  }
  return { category: pick('待分类'), reason: '未匹配明确分类，先放进「待分类」方便后续整理' }
}

/** Resolve destination category and rationale applying custom user rules before built-in heuristics. */
export function resolveOrganizeTarget(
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
