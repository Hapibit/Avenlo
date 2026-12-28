/**
 * 单向只读明文 Markdown 卡片导出层（`files/cards/*.md` + 只读 `files/INDEX.md`）
 * 以及零 `git` CLI 依赖的纯 Node.js 工作区 4 级多锚定解析。
 * 数据库真源位于 `avenlo-core.sqlite`，Markdown 导出仅作人类可读投影，绝不反向覆盖数据库。
 */
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { pickDefined } from './internal-helpers.ts'
import { reportMemoryUnexpectedFallback } from './ops-log.ts'
import type { MemoryCardScanReport, MemoryId, MemoryRecord } from './types.ts'
export type { MemoryCardEditDiff, MemoryCardScanReport } from './types.ts'

const WINDOWS_RESERVED_RE = /^(?:con|prn|aux|nul|conin\$|conout\$|com[0-9¹²³]|lpt[0-9¹²³])\s*(?:\.|$)/iu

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
  } catch (error) {
    reportMemoryUnexpectedFallback('workspace realpath fallback', error, 'fs')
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
      } catch (error) {
        // 标准非 worktree 仓库无 commondir 文件，commonDir 即 gitDir。
        reportMemoryUnexpectedFallback('git commondir read fallback', error, 'fs')
      }
      let canonicalCommon = commonDir
      try {
        canonicalCommon = await realpath(commonDir)
      } catch (error) {
        reportMemoryUnexpectedFallback('git commonDir realpath fallback', error, 'fs')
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
      } catch (error) {
        // 本地无 remote origin 时忽略。
        reportMemoryUnexpectedFallback('git origin config read fallback', error, 'fs')
      }
    }
  } catch (error) {
    // 非 Git 目录或无读取权限时平滑退回 canonicalRootHash。
    reportMemoryUnexpectedFallback('git anchor probe fallback', error, 'fs')
  }

  return {
    canonicalRoot,
    canonicalRootHash,
    folderSlug,
    ...pickDefined({ gitCommonDirHash, gitOriginSlug }),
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

const ensuredExportDirs = new Set<string>()
const lastIndexStrippedCache = new Map<string, string>()

async function writeExportCardFile(filePath: string, content: string): Promise<void> {
  const dir = dirname(filePath)
  if (!ensuredExportDirs.has(dir)) {
    await mkdir(dir, { recursive: true, mode: 0o700 })
    if (ensuredExportDirs.size >= 256) {
      const oldest = ensuredExportDirs.values().next().value
      if (oldest !== undefined) ensuredExportDirs.delete(oldest)
    }
    ensuredExportDirs.add(dir)
  }
  try {
    await writeFile(filePath, content, { encoding: 'utf8', mode: 0o600 })
  } catch (err: unknown) {
    if (err instanceof Error && 'code' in err && err.code === 'ENOENT') {
      await mkdir(dir, { recursive: true, mode: 0o700 })
      await writeFile(filePath, content, { encoding: 'utf8', mode: 0o600 })
      return
    }
    throw err
  }
}

/**
 * 单向只读导出受影响的明文卡片与只读根 `files/INDEX.md`（硬顶 <= 120 行）及学科/工作区只读子索引。
 * 失效/删除/替换卡片迁移至 `history/` 并清理原活跃 `cards/` 路径；导出失败绝不影响 `avenlo-core.sqlite` 事务提交。
 * @param memoryDir - 导出根目录路径（卡片写入 `<memoryDir>/files/`）。
 * @param allRecords - 当前记忆库中的全部记录快照。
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

  const cardTasks: Promise<void>[] = []
  for (const record of toWrite) {
    const anchorLabel = anchorLabelFor(record)
    // 非活跃卡片强制落盘至 history/，绝不沿用历史活跃期的 bodyRef 反向覆盖 cards/。
    const targetRelPath = record.status !== 'active'
      ? computeCardRelativePath(record)
      : (record.bodyRef ?? computeCardRelativePath(record, {
        ...pickDefined({ workspaceAnchorLabel: anchorLabel }),
        useTwoLevelBucket,
      }))
    const absPath = join(filesRoot, targetRelPath)
    cardTasks.push((async () => {
      let existing: string | undefined
      if (existsSync(absPath)) {
        try {
          existing = await readFile(absPath, 'utf8')
        } catch (error) {
          reportMemoryUnexpectedFallback('syncMaterializedCards existing read', error, 'fs')
          existing = undefined
        }
      }
      const content = renderMemoryCardMarkdown(record, existing)
      if (existing !== content) {
        await writeExportCardFile(absPath, content)
      }
    })())
    if (record.status !== 'active') {
      const staleCandidates = new Set<string>([
        computeCardRelativePath({ ...record, status: 'active' }),
        ...(anchorLabel === undefined ? [] : [computeCardRelativePath({ ...record, status: 'active' }, { workspaceAnchorLabel: anchorLabel })]),
        ...(record.bodyRef !== undefined && record.bodyRef !== targetRelPath ? [record.bodyRef] : []),
      ])
      for (const staleRel of staleCandidates) {
        const staleAbs = join(filesRoot, staleRel)
        if (staleAbs !== absPath && existsSync(staleAbs)) {
          cardTasks.push(rm(staleAbs, { force: true }).catch((error: unknown) => {
            reportMemoryUnexpectedFallback('syncMaterializedCards stale removal', error, 'fs')
          }))
        }
      }
    }
  }

  const subDirForRecord = (row: MemoryRecord): string | undefined => {
    if (row.domain === 'study') {
      return `study/${sanitizePathSegment(row.topic ?? 'general', 'general', 28)}`
    }
    if (row.scope.kind === 'workspace') {
      return `workspaces/${sanitizePathSegment(anchorLabelFor(row) ?? row.scope.workspaceId, 'ws', 36)}`
    }
    return undefined
  }
  const touchedSubDirs = touchedIds === undefined ? undefined : new Set<string>()
  if (touchedSubDirs !== undefined) {
    for (const row of toWrite) {
      const subDir = subDirForRecord(row)
      if (subDir !== undefined) touchedSubDirs.add(subDir)
    }
  }

  const stripUpdatedTimestamp = (md: string): string => md.replace(/^> Active cards: (\d+) \| Updated: [^\n]+$/mu, '> Active cards: $1')
  const writeIndexIfChanged = async (absIndexPath: string, nextContent: string): Promise<void> => {
    const nextStripped = stripUpdatedTimestamp(nextContent)
    const cachedStripped = lastIndexStrippedCache.get(absIndexPath)
    if (cachedStripped === nextStripped && existsSync(absIndexPath)) return
    if (cachedStripped === undefined && existsSync(absIndexPath)) {
      let existing: string | undefined
      try {
        existing = await readFile(absIndexPath, 'utf8')
      } catch (err: unknown) {
        reportMemoryUnexpectedFallback('syncMaterializedCards index read', err, 'fs')
      }
      if (existing !== undefined) {
        const existingStripped = stripUpdatedTimestamp(existing)
        if (existingStripped === nextStripped) {
          lastIndexStrippedCache.set(absIndexPath, existingStripped)
          return
        }
      }
    }
    await writeExportCardFile(absIndexPath, nextContent)
    if (lastIndexStrippedCache.size >= 64) {
      const oldest = lastIndexStrippedCache.keys().next().value
      if (oldest !== undefined) lastIndexStrippedCache.delete(oldest)
    }
    lastIndexStrippedCache.set(absIndexPath, nextStripped)
  }

  // 编译只读根 INDEX.md（硬顶 <= 120 行，内容未变跳过写盘）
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
        ...pickDefined({ workspaceAnchorLabel: anchorLabel }),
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
  cardTasks.push(writeIndexIfChanged(join(filesRoot, 'INDEX.md'), `${indexLines.slice(0, 120).join('\n')}\n`))

  // 同步派生只读学科子索引 `study/<subject>/INDEX.md` 与工作区子索引 `workspaces/<slug>/INDEX.md`（仅重建受 touched 影响的目录）
  if (touchedSubDirs === undefined || touchedSubDirs.size > 0) {
    const subGroups = new Map<string, MemoryRecord[]>()
    for (const row of activeRecords) {
      const subDir = subDirForRecord(row)
      if (subDir === undefined) continue
      if (touchedSubDirs !== undefined && !touchedSubDirs.has(subDir)) continue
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
      cardTasks.push(writeIndexIfChanged(join(filesRoot, subDir, 'INDEX.md'), `${subLines.slice(0, 80).join('\n')}\n`))
    }
  }
  await Promise.all(cardTasks)
}

/**
 * Markdown 卡片已收敛为单向只读导出投影；扫描始终返回空差异报告，绝不从 Markdown 反向覆盖 `avenlo-core.sqlite`。
 * @param _memoryDir - 保留兼容的导出目录参数。
 * @param _activeRecords - 保留兼容的活跃记录参数。
 * @returns 标记 `readOnlyExport: true` 的空扫描报告。
 */
export function scanLocalCardEdits(
  _memoryDir: string,
  _activeRecords: readonly MemoryRecord[],
): Promise<MemoryCardScanReport> {
  return Promise.resolve({
    scannedFiles: 0,
    diffs: [],
    bulkDeleteTripped: false,
    deletedRatio: 0,
    readOnlyExport: true,
  })
}
