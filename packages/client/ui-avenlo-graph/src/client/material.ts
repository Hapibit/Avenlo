/** ThoughtDAG 材质拖放规则：文件分类、标题推导与图材质数据构造，全部为纯函数。 */
import type { MaterialKind } from './graph.ts'
import type { GraphAttachmentRef } from '@deepseek-ai/dsh-avenlo-graph/types'

/** Recover a graph's original-file reference from its forward-compatible node metadata.
 * @param value - Stored node field read from graph JSON.
 * @returns The original-file reference if it has the expected fields.
 */
export function storedGraphAttachment(value: unknown): GraphAttachmentRef | undefined {
  if (value === null || typeof value !== 'object' || !('attachmentId' in value)
    || !('name' in value) || !('objectName' in value) || !('bytes' in value)) return undefined
  const { attachmentId, name, objectName, bytes } = value
  if (typeof attachmentId !== 'string' || typeof name !== 'string' || typeof objectName !== 'string'
    || typeof bytes !== 'number' || !Number.isSafeInteger(bytes) || bytes < 0) return undefined
  return { attachmentId, name, objectName, bytes }
}

/** Encode one browser file while keeping its binary content separate from the canvas JSON.
 * @param file - Original clipboard or drop item.
 * @returns Exactly the file's base64 content.
 */
export function encodeGraphAttachment(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => {
      const value = reader.result
      if (typeof value !== 'string' || !value.includes(',')) reject(new Error('Invalid file encoding'))
      else resolve(value.slice(value.indexOf(',') + 1))
    }
    reader.onerror = () => { reject(reader.error ?? new Error('File could not be read')) }
    reader.readAsDataURL(file)
  })
}

/** 拖放事件无需读取字节即可提供的事实。 */
export interface MaterialInput {
  name: string
  type: string
  size: number
}

/** 可直接变成图节点的材质数据，字段与 `GraphMaterialData` 对齐。 */
export interface DroppedMaterial {
  label: string
  material: MaterialKind
  content?: string
  href?: string
  fileName?: string
  mime?: string
}

/** 视为文本的扩展名（统一小写后比较）。 */
const NOTE_EXTENSIONS = new Set(['.md', '.markdown', '.txt', '.csv', '.json', '.yaml', '.yml'])
/** 便签与文本预览的内容上限，超出直接截断，不加省略号。 */
const MAX_CONTENT = 4000
/** 便签标题的字符上限。 */
const MAX_NOTE_LABEL = 40
/** 链接标题的字符上限。 */
const MAX_LINK_LABEL = 60
/** 粘贴文本仍按链接处理的长度上限。 */
const MAX_URL_LENGTH = 1024

/** 拆出文件名主体与最后一个扩展名；隐藏文件（如 `.env`）整体视为主体。 */
const splitName = (name: string): { label: string; extension: string } => {
  const dot = name.lastIndexOf('.')
  return dot > 0
    ? { label: name.slice(0, dot), extension: name.slice(dot).toLowerCase() }
    : { label: name, extension: '' }
}

/**
 * 文本类文件成为便签，其余保持文件附件。
 * @param file File selected for the current import or operation.
 * @returns The note or file kind used to choose its canvas representation.
 */
export function classifyFile(file: MaterialInput): 'note' | 'file' {
  const type = file.type.toLowerCase()
  if (type.startsWith('text/') || type === 'application/json') return 'note'
  return NOTE_EXTENSIONS.has(splitName(file.name).extension) ? 'note' : 'file'
}

/**
 * 取第一条非空行，去掉首尾空白并截到 40 字符；没有非空行时返回 ''。
 * @param text Text to validate, format, or display in the current operation.
 * @returns The title used to display the note on the canvas.
 */
export function noteLabel(text: string): string {
  for (const line of text.split(/\r\n|\r|\n/)) {
    const trimmed = line.trim()
    if (trimmed !== '') return trimmed.slice(0, MAX_NOTE_LABEL)
  }
  return ''
}

/**
 * 由粘贴或载入的文本生成便签；空白文本返回 null，内容去首尾空白并截到 4000 字符。
 * @param text Text to validate, format, or display in the current operation.
 * @returns A canvas note, or `null` when there is no usable note text.
 */
export function makeNote(text: string): DroppedMaterial | null {
  const content = text.trim()
  if (content === '') return null
  return {
    label: noteLabel(content),
    material: 'note',
    content: content.slice(0, MAX_CONTENT),
  }
}

/**
 * 只接受可被 `new URL()` 解析的 http(s) 地址；标题取 host + path（最多 60 字符），否则返回 null。
 * @param url URL to validate or represent in the current surface.
 * @returns A canvas link, or `null` when the input is not a supported link.
 */
export function makeLink(url: string): DroppedMaterial | null {
  const value = url.trim()
  if (!/^https?:\/\//i.test(value)) return null
  let parsed: URL
  try {
    parsed = new URL(value)
  } catch {
    return null
  }
  const path = parsed.pathname === '/' ? '' : parsed.pathname
  return {
    label: `${parsed.host}${path}`.slice(0, MAX_LINK_LABEL),
    material: 'link',
    href: value,
  }
}

/**
 * 由文件生成文件材质；文本类文件在提供 content 时附带最多 4000 字符的内容。
 * @param file File selected for the current import or operation.
 * @param content Content to inspect or send to the designated recipient.
 * @returns A canvas attachment describing the dropped file.
 */
export function makeFile(file: MaterialInput, content?: string): DroppedMaterial {
  return {
    label: splitName(file.name).label,
    material: 'file',
    ...(classifyFile(file) === 'note' && content !== undefined
      ? { content: content.slice(0, MAX_CONTENT) }
      : {}),
    fileName: file.name,
    mime: file.type,
  }
}

/**
 * 人类可读的大小：B / KB / MB，1 KB 以上保留一位小数；负数或非有限值按 0 处理。
 * @param bytes Bytes supplied for validation or decoding.
 * @returns The compact label for a file size.
 */
export function formatBytes(bytes: number): string {
  const value = Number.isFinite(bytes) && bytes > 0 ? bytes : 0
  if (value < 1024) return `${value} B`
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`
  return `${(value / (1024 * 1024)).toFixed(1)} MB`
}

/**
 * 粘贴文本是否为链接的廉价判断：忽略首尾空白，最长 1024 字符，只认 http(s)。
 * @param text Text to validate, format, or display in the current operation.
 * @returns Whether the string has a supported URL shape.
 */
export function isProbablyUrl(text: string): boolean {
  const value = text.trim()
  return value.length > 0 && value.length <= MAX_URL_LENGTH && /^https?:\/\/\S+$/i.test(value)
}
