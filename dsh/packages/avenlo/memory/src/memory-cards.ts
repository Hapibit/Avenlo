/**
 * 同步原子物化的明文原子 Markdown 卡片层（files/cards/*.md + 只读 INDEX.md）、
 * 受控 CAS 外部编辑差异对账（禁止覆写 trustTier 与不可变 Frontmatter 头，带 >50% 误删熔断），
 * 以及零 `git` CLI 依赖的纯 Node.js 工作区 4 级多锚定解析。
 */
import { createHash, randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, readdir, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { refuseSecrets } from './evolution.ts'
import type { MemoryCardEditDiff, MemoryCardScanReport, MemoryId, MemoryRecord } from './types.ts'
export type { MemoryCardEditDiff, MemoryCardScanReport } from './types.ts'

async function atomicWriteCardText(targetPath: string, content: string): Promise<void> {
  await mkdir(dirname(targetPath), { recursive: true, mode: 0o700 })
  const tmpPath = `${targetPath}.${String(process.pid)}.${randomBytes(4).toString('hex')}.tmp`
  await writeFile(tmpPath, content, { encoding: 'utf8', mode: 0o600 })
  try {
    await rename(tmpPath, targetPath)
  } catch (err) {
    await rm(tmpPath, { force: true }).catch(() => {})
    throw err
  }
}

const WINDOWS_RESERVED_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/iu

/** 纯 Node.js 解析的工作区多锚定身份（兼容 Git worktree 共享、目录重命名与无 git CLI 的 Electron 桌面端）。 */
export interface WorkspaceAnchorIdentity {
  readonly canonicalRoot: string
  readonly canonicalRootHash: string
  readonly folderSlug: string
  readonly gitCommonDirHash?: string
  readonly gitOriginSlug?: string
  /** 稳定首选锚点键：优先 gitCommonDirHash，次选 canonicalRootHash。 */
  readonly primaryAnchor: string
}

/**
 * 跨平台安全文件/目录段清洗（NFC、过滤 Windows 非法字符与保留设备名、<=48 字符）。
 * @param raw - 原始路径段文本。
 * @param fallback - 清洗后为空时的回退名称。
 * @param maxLength - 输出路径段的最大字符长度。
 * @returns 可安全用于各平台文件系统的路径段字符串。
 */
export function sanitizePathSegment(raw: string, fallback = 'item', maxLength = 42): string {
  const cleaned = raw
    .normalize('NFC')
    .replaceAll(/[<>:"/\\|?*\u0000-\u001f]+/gu, '-')
    .replaceAll(/\s+/gu, '-')
    .replaceAll(/-+/gu, '-')
    .replace(/^[-.\s]+|[-.\s]+$/gu, '')
  let candidate = cleaned.length > 0 ? cleaned : fallback
  const stem = candidate.split('.')[0] ?? candidate
  if (WINDOWS_RESERVED_RE.test(stem)) candidate = `_${candidate}`
  if (candidate.length > maxLength) {
    const hash6 = createHash('sha256').update(raw, 'utf8').digest('hex').slice(0, 6)
    candidate = `${candidate.slice(0, Math.max(8, maxLength - 8)).replace(/[-.\s]+$/gu, '')}--${hash6}`
  }
  return candidate
}

/**
 * 计算正文标准化 SHA-256（前 24 位），用于受控 CAS 外部编辑检测。
 * @param text - 待计算摘要的卡片正文文本。
 * @returns 24 位小写十六进制内容摘要。
 */
export function computeBodySha256(text: string): string {
  const normalized = text.replaceAll('\r\n', '\n').trim()
  return createHash('sha256').update(normalized, 'utf8').digest('hex').slice(0, 24)
}

function stripOriginCredentials(rawUrl: string): string {
  const trimmed = rawUrl.trim()
  const cleaned = trimmed.replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/@\s]+@/iu, '$1')
  return cleaned.replace(/\.git$/iu, '').toLowerCase()
}

/**
 * 零 `git` CLI 依赖的纯 Node.js 工作区多锚定解析：
 * 解析目录的 `realpath`、`sha256(realpath).slice(0,24)`，以及 `.git` 目录或 worktree 指针文件
 * (`gitdir:` -> `commondir` + `config` 中的脱敏 `origin` URL)。
 * @param rawRoot - 工作区根目录原始路径。
 * @returns 包含规范路径、哈希与脱敏远端仓库标识的锚定信息。
 */
export async function resolveWorkspaceAnchors(rawRoot: string): Promise<WorkspaceAnchorIdentity> {
  const resolved = resolve(rawRoot)
  let canonicalRoot = resolved
  try {
    canonicalRoot = await realpath(resolved)
  } catch {
    canonicalRoot = resolved
  }
  const canonicalRootHash = createHash('sha256').update(canonicalRoot, 'utf8').digest('hex').slice(0, 24)
  const folderSlug = sanitizePathSegment(basename(canonicalRoot), 'workspace', 24)

  let gitCommonDirHash: string | undefined
  let gitOriginSlug: string | undefined
  try {
    const dotGit = join(canonicalRoot, '.git')
    const st = await stat(dotGit)
    let gitDir: string | undefined
    if (st.isDirectory()) {
      gitDir = dotGit
    } else if (st.isFile()) {
      const pointer = await readFile(dotGit, 'utf8')
      const m = /^gitdir:\s*(.+)$/imu.exec(pointer)
      if (m?.[1]) {
        const target = m[1].trim()
        gitDir = isAbsolute(target) ? target : resolve(canonicalRoot, target)
      }
    }
    if (gitDir !== undefined) {
      let commonDir = gitDir
      try {
        const commonRel = (await readFile(join(gitDir, 'commondir'), 'utf8')).trim()
        if (commonRel.length > 0) {
          commonDir = isAbsolute(commonRel) ? commonRel : resolve(gitDir, commonRel)
        }
      } catch {
        // 标准非 worktree 仓库无 commondir 文件，commonDir 即 gitDir。
      }
      let canonicalCommon = commonDir
      try {
        canonicalCommon = await realpath(commonDir)
      } catch {
        canonicalCommon = resolve(commonDir)
      }
      gitCommonDirHash = createHash('sha256').update(canonicalCommon, 'utf8').digest('hex').slice(0, 24)
      try {
        const configText = await readFile(join(canonicalCommon, 'config'), 'utf8')
        const remoteSection = /\[remote\s+"origin"\]([\s\S]*?)(?:\r?\n\[|$)/u.exec(configText)
        const urlMatch = /^\s*url\s*=\s*(.+)$/imu.exec(remoteSection?.[1] ?? '')
        if (urlMatch?.[1]) {
          gitOriginSlug = stripOriginCredentials(urlMatch[1])
        }
      } catch {
        // 本地无 remote origin 时忽略。
      }
    }
  } catch {
    // 非 Git 目录或无读取权限时平滑退回 canonicalRootHash。
  }

  return {
    canonicalRoot,
    canonicalRootHash,
    folderSlug,
    ...(gitCommonDirHash === undefined ? {} : { gitCommonDirHash }),
    ...(gitOriginSlug === undefined ? {} : { gitOriginSlug }),
    primaryAnchor: gitCommonDirHash ?? canonicalRootHash,
  }
}

/**
 * 为单条记录计算确定性相对卡片路径（活跃卡位于 `cards/`，历史失效卡位于 `history/`；超 500 活跃卡支持两级前缀分桶）。
 * @param record - 目标记忆记录。
 * @param options - 可选工作区显示标签与两级分桶开关。
 * @returns 相对于记忆物化根目录的正斜杠卡片路径。
 */
export function computeCardRelativePath(
  record: MemoryRecord,
  options?: { readonly workspaceAnchorLabel?: string; readonly useTwoLevelBucket?: boolean },
): string {
  const shortId = sanitizePathSegment(record.id.slice(-10), 'card', 16)
  if (record.status !== 'active') {
    const factBucket = sanitizePathSegment(record.factId.slice(-12), 'fact', 16)
    return `history/${factBucket}/${shortId}.md`
  }
  const kindSlug = sanitizePathSegment(record.kind ?? record.category, 'note', 20)
  const topicRaw = record.topic ?? (record.scope.kind === 'workspace' ? `ws-${record.scope.workspaceId.slice(0, 8)}` : record.domain ?? 'general')
  const topicSlug = sanitizePathSegment(topicRaw, 'general', 24)
  const wsDirName = options?.workspaceAnchorLabel !== undefined
    ? sanitizePathSegment(options.workspaceAnchorLabel, 'ws', 36)
    : record.scope.kind === 'workspace'
      ? sanitizePathSegment(record.scope.workspaceId, 'ws', 28)
      : 'ws'
  const domainDir = record.domain === 'study'
    ? `study/${sanitizePathSegment(record.topic ?? 'general', 'general', 28)}`
    : record.scope.kind === 'workspace'
      ? `workspaces/${wsDirName}`
      : 'global'
  const bucketPrefix = options?.useTwoLevelBucket ? `${shortId.slice(0, 2).toLowerCase()}/` : ''
  return `cards/${domainDir}/${bucketPrefix}${kindSlug}--${topicSlug}--${shortId}.md`
}

const USER_NOTES_START = '<!-- user-notes:start -->'
const USER_NOTES_END = '<!-- user-notes:end -->'

function extractUserNotes(existingContent: string | undefined): string | undefined {
  if (existingContent === undefined) return undefined
  const startIdx = existingContent.indexOf(USER_NOTES_START)
  const endIdx = existingContent.indexOf(USER_NOTES_END)
  if (startIdx < 0 || endIdx < 0 || endIdx <= startIdx) return undefined
  return existingContent.slice(startIdx, endIdx + USER_NOTES_END.length)
}

/** 渲染带不可变 Frontmatter 的标准明文 Markdown 卡片，保留已有的用户手写备注区。 */
function renderMemoryCardMarkdown(record: MemoryRecord, existingContent?: string): string {
  const yamlQuote = (v: string) => JSON.stringify(v)
  const lines = [
    '---',
    `id: ${yamlQuote(record.id)}`,
    `factId: ${yamlQuote(record.factId)}`,
    `status: ${yamlQuote(record.status)}`,
    `category: ${yamlQuote(record.category)}`,
    `domain: ${yamlQuote(record.domain ?? 'daily')}`,
    `kind: ${yamlQuote(record.kind ?? 'profile')}`,
    `scope: ${yamlQuote(record.scope.kind === 'workspace' ? `workspace:${record.scope.workspaceId}` : record.scope.kind === 'session' ? `session:${record.scope.sessionId}` : 'global')}`,
    `mastery: ${yamlQuote(record.mastery ?? 'active')}`,
    `trustTier: ${yamlQuote(record.trustTier ?? 'T0_OWNER')}`,
    ...(record.topic ? [`topic: ${yamlQuote(record.topic)}`] : []),
    ...(record.slotKey ? [`slotKey: ${yamlQuote(record.slotKey)}`] : []),
    ...(record.facets && record.facets.length > 0 ? [`facets: [${record.facets.map(yamlQuote).join(', ')}]`] : []),
    ...(record.serialNo !== undefined ? [`serialNo: ${String(record.serialNo)}`] : []),
    `createdAt: ${yamlQuote(record.createdAt)}`,
    ...(record.validTo ? [`validTo: ${yamlQuote(record.validTo)}`] : []),
    `bodySha256: ${yamlQuote(computeBodySha256(record.text))}`,
    '---',
    '',
    record.text.replaceAll('\r\n', '\n').trim(),
    '',
  ]
  const preservedNotes = extractUserNotes(existingContent)
  if (preservedNotes !== undefined) {
    lines.push(preservedNotes, '')
  }
  return lines.join('\n')
}

/** 从磁盘 Markdown 卡片提取正文（剥离 YAML Frontmatter 与 user-notes 区块）。 */
function parseCardBodyFromMarkdown(markdown: string): { readonly id?: string; readonly body: string } {
  const normalized = markdown.replaceAll('\r\n', '\n')
  let id: string | undefined
  let rest = normalized
  const fm = /^---\n([\s\S]*?)\n---\n?/u.exec(normalized)
  if (fm !== null) {
    const idMatch = /^id:\s*"?([^"\n]+)"?\s*$/mu.exec(fm[1] ?? '')
    id = idMatch?.[1]?.trim()
    rest = normalized.slice(fm[0].length)
  }
  const notesStart = rest.indexOf(USER_NOTES_START)
  if (notesStart >= 0) {
    rest = rest.slice(0, notesStart)
  }
  return { ...(id === undefined ? {} : { id }), body: rest.trim() }
}

/**
 * 同步原子物化受影响的明文卡片与只读根 `files/INDEX.md`（硬顶 <= 120 行）及学科/工作区只读子索引。
 * 失效/删除/替换卡片强制迁移至 `history/` 并清理原活跃 `cards/` 路径，绝不残留或反覆写活跃目录。
 * @param memoryDir - 记忆存储根目录路径。
 * @param allRecords - 当前记忆文档中的全部记录快照。
 * @param touchedIds - 可选本次变更涉及的记录 ID 集合，未提供时全量对账。
 * @param workspaceAnchors - 可选预解析的工作区锚定信息映射。
 */
export async function syncMaterializedCards(
  memoryDir: string,
  allRecords: readonly MemoryRecord[],
  touchedIds?: ReadonlySet<MemoryId>,
  workspaceAnchors?: ReadonlyMap<string, WorkspaceAnchorIdentity>,
): Promise<void> {
  const filesRoot = join(memoryDir, 'files')
  const activeRecords = allRecords.filter(row => row.status === 'active')
  const useTwoLevelBucket = activeRecords.length > 500
  const anchorLabelFor = (record: MemoryRecord): string | undefined => {
    if (record.scope.kind !== 'workspace') return undefined
    const identity = workspaceAnchors?.get(record.scope.workspaceId)
    return identity === undefined ? undefined : `${identity.folderSlug}--${identity.primaryAnchor.slice(0, 8)}`
  }
  const toWrite = touchedIds === undefined
    ? allRecords
    : allRecords.filter(row => touchedIds.has(row.id))

  for (const record of toWrite) {
    const anchorLabel = anchorLabelFor(record)
    // 非活跃卡片强制落盘至 history/，绝不沿用历史活跃期的 bodyRef 反向覆盖 cards/。
    const targetRelPath = record.status !== 'active'
      ? computeCardRelativePath(record)
      : (record.bodyRef ?? computeCardRelativePath(record, {
        ...(anchorLabel === undefined ? {} : { workspaceAnchorLabel: anchorLabel }),
        useTwoLevelBucket,
      }))
    const absPath = join(filesRoot, targetRelPath)
    let existing: string | undefined
    try {
      existing = await readFile(absPath, 'utf8')
    } catch {
      existing = undefined
    }
    const content = renderMemoryCardMarkdown(record, existing)
    if (existing !== content) {
      await atomicWriteCardText(absPath, content)
    }
    if (record.status !== 'active') {
      const staleCandidates = new Set<string>([
        computeCardRelativePath({ ...record, status: 'active' }),
        ...(anchorLabel === undefined ? [] : [computeCardRelativePath({ ...record, status: 'active' }, { workspaceAnchorLabel: anchorLabel })]),
        ...(record.bodyRef !== undefined && record.bodyRef !== targetRelPath ? [record.bodyRef] : []),
      ])
      for (const staleRel of staleCandidates) {
        const staleAbs = join(filesRoot, staleRel)
        if (staleAbs !== absPath) {
          await rm(staleAbs, { force: true }).catch(() => {})
        }
      }
    }
  }

  // 编译只读根 INDEX.md（硬顶 <= 120 行）
  const nowIso = new Date().toISOString()
  const indexLines: string[] = [
    '# Avenlo Memory Index (Read-Only Projection)',
    '',
    `> Active cards: ${String(activeRecords.length)} | Updated: ${nowIso}`,
    '',
  ]
  if (activeRecords.length <= 30) {
    for (const row of activeRecords) {
      const anchorLabel = anchorLabelFor(row)
      const rel = row.bodyRef ?? computeCardRelativePath(row, {
        ...(anchorLabel === undefined ? {} : { workspaceAnchorLabel: anchorLabel }),
        useTwoLevelBucket,
      })
      const snippet = row.text.replaceAll(/\s+/gu, ' ').trim().slice(0, 72)
      const tag = `[${row.domain ?? 'daily'}/${row.kind ?? row.category}${row.mastery && row.mastery !== 'active' ? `:${row.mastery}` : ''}]`
      indexLines.push(`- ${tag} ${snippet} -> \`${rel}\``)
    }
  } else {
    const groups = new Map<string, MemoryRecord[]>()
    for (const row of activeRecords) {
      const bucket = row.domain === 'study'
        ? `study/${row.topic ?? 'general'}`
        : row.scope.kind === 'workspace'
          ? `workspace/${anchorLabelFor(row) ?? row.scope.workspaceId.slice(0, 12)}`
          : `global/${row.kind ?? 'general'}`
      const list = groups.get(bucket) ?? []
      list.push(row)
      groups.set(bucket, list)
    }
    for (const [bucket, items] of [...groups.entries()].sort((a, b) => b[1].length - a[1].length)) {
      if (indexLines.length >= 116) break
      const sample = items[0]?.text.replaceAll(/\s+/gu, ' ').trim().slice(0, 48) ?? ''
      indexLines.push(`- **${bucket}** (${String(items.length)} cards) — e.g. ${sample}`)
    }
  }
  await atomicWriteCardText(join(filesRoot, 'INDEX.md'), `${indexLines.slice(0, 120).join('\n')}\n`)

  // 同步派生只读学科子索引 `study/<subject>/INDEX.md` 与工作区子索引 `workspaces/<slug>/INDEX.md`
  const subGroups = new Map<string, MemoryRecord[]>()
  for (const row of activeRecords) {
    let subDir: string | undefined
    if (row.domain === 'study') {
      subDir = `study/${sanitizePathSegment(row.topic ?? 'general', 'general', 28)}`
    } else if (row.scope.kind === 'workspace') {
      subDir = `workspaces/${sanitizePathSegment(anchorLabelFor(row) ?? row.scope.workspaceId, 'ws', 36)}`
    }
    if (subDir === undefined) continue
    const list = subGroups.get(subDir) ?? []
    list.push(row)
    subGroups.set(subDir, list)
  }
  for (const [subDir, rows] of subGroups.entries()) {
    const subLines: string[] = [
      `# ${subDir} (Read-Only Projection)`,
      '',
      `> Active cards: ${String(rows.length)} | Updated: ${nowIso}`,
      '',
    ]
    for (const row of rows.slice(0, 72)) {
      const rel = row.bodyRef ?? computeCardRelativePath(row)
      const snippet = row.text.replaceAll(/\s+/gu, ' ').trim().slice(0, 72)
      subLines.push(`- [${row.kind ?? row.category}${row.mastery && row.mastery !== 'active' ? `:${row.mastery}` : ''}] ${snippet} -> \`${rel}\``)
    }
    await atomicWriteCardText(join(filesRoot, subDir, 'INDEX.md'), `${subLines.slice(0, 80).join('\n')}\n`)
  }
}

async function listMarkdownFiles(dir: string): Promise<string[]> {
  const results: string[] = []
  try {
    const entries = await readdir(dir, { withFileTypes: true })
    for (const entry of entries) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) {
        results.push(...await listMarkdownFiles(full))
      } else if (entry.isFile() && entry.name.endsWith('.md')) {
        results.push(full)
      }
    }
  } catch {
    return []
  }
  return results
}

/**
 * 受控 CAS 扫描外部编辑器对 `files/cards/*.md` 的修改，返回只读 Diff 预览（绝不静默覆盖账本）：
 * 强忽略 Frontmatter 中 trustTier/scope 等权限字段篡改，逐条执行 `refuseSecrets`，并对 >50% 删除触发熔断。
 * @param memoryDir - 记忆存储根目录路径。
 * @param activeRecords - 当前账本中的全部活跃记忆记录。
 * @returns 包含安全更新、删除提案与被拦截或熔断项的扫描报告。
 */
export async function scanLocalCardEdits(
  memoryDir: string,
  activeRecords: readonly MemoryRecord[],
): Promise<MemoryCardScanReport> {
  const cardsRoot = join(memoryDir, 'files', 'cards')
  const diskFiles = await listMarkdownFiles(cardsRoot)
  const diskById = new Map<string, { path: string; body: string }>()
  for (const fullPath of diskFiles) {
    try {
      const content = await readFile(fullPath, 'utf8')
      const parsed = parseCardBodyFromMarkdown(content)
      if (parsed.id) {
        diskById.set(parsed.id, { path: relative(join(memoryDir, 'files'), fullPath).replaceAll('\\', '/'), body: parsed.body })
      }
    } catch {
      // 跳过无法读取的文件
    }
  }

  const indexExists = existsSync(join(memoryDir, 'files', 'INDEX.md'))
  const diffs: MemoryCardEditDiff[] = []
  let deletedCount = 0
  for (const record of activeRecords) {
    const expectedPath = record.bodyRef ?? computeCardRelativePath(record)
    const found = diskById.get(record.id)
    if (found === undefined) {
      // 仅当卡片目录曾物化（存在 INDEX.md 或其他卡）且记录有 bodyRef 时计为外部删除
      if ((diskFiles.length > 0 || indexExists) && record.bodyRef !== undefined) {
        deletedCount += 1
        diffs.push({
          id: record.id,
          cardPath: expectedPath,
          kind: 'deleted',
          oldText: record.text,
        })
      }
      continue
    }
    const oldSha = computeBodySha256(record.text)
    const newSha = computeBodySha256(found.body)
    if (oldSha !== newSha) {
      let blockedReason: string | undefined
      if (found.body.length === 0) {
        blockedReason = '正文不能为空'
      } else {
        try {
          refuseSecrets(found.body)
        } catch (err) {
          blockedReason = err instanceof Error ? err.message : '包含禁止保存的敏感内容'
        }
      }
      diffs.push({
        id: record.id,
        cardPath: found.path,
        kind: 'modified',
        oldText: record.text,
        newText: found.body,
        ...(blockedReason === undefined ? {} : { blockedReason }),
      })
    }
  }

  const deletedRatio = activeRecords.length > 0 ? deletedCount / activeRecords.length : 0
  const bulkDeleteTripped = activeRecords.length >= 2 && deletedRatio > 0.5
  const finalDiffs: MemoryCardEditDiff[] = bulkDeleteTripped
    ? diffs.map(diff => diff.kind === 'deleted' && diff.blockedReason === undefined
      ? { ...diff, blockedReason: '检测到超过 50% 卡片被批量删除，已触发防误删熔断' }
      : diff)
    : diffs
  return {
    scannedFiles: diskFiles.length,
    diffs: finalDiffs,
    bulkDeleteTripped,
    deletedRatio,
  }
}
