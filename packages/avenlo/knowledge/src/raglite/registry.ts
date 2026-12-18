import { createHash, randomUUID } from 'node:crypto'
import type { Dirent } from 'node:fs'
import { mkdir, readdir, readFile, realpath, rm, stat } from 'node:fs/promises'
import { basename, isAbsolute, join, relative, resolve } from 'node:path'
import { withFileLock, writeFileAtomic } from '@deepseek-ai/dsh-atomic-write'
import { z } from 'zod'
import type { KnowledgeLibrarySummary, WorkspaceLibraryBinding } from '../types.ts'
import { reportKnowledgeUnexpectedFallback } from '../events.ts'
import { assertRealpathInsideWorkspace } from '../workspace.ts'
import { isMissing } from './originals.ts'

/** Pattern matching host-issued UUIDv4 independent library identifiers. */
export const KNOWLEDGE_LIBRARY_ID = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u

const LEGACY_HASH_DIR_PATTERN = /^[a-f0-9]{64}$/u
const STANDALONE_DIR_PATTERN = /^libraries\/[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u
const MAX_LIBRARY_NAME_CHARS = 80

const libraryRecordSchema = z.object({
  id: z.string().regex(KNOWLEDGE_LIBRARY_ID),
  name: z.string().min(1).max(MAX_LIBRARY_NAME_CHARS),
  storageDir: z.string().refine(
    value => LEGACY_HASH_DIR_PATTERN.test(value) || STANDALONE_DIR_PATTERN.test(value),
    'Invalid library storage directory',
  ),
  createdAt: z.string(),
  updatedAt: z.string(),
  legacyWorkspaceId: z.string().optional(),
  legacyWorkspaceRoot: z.string().optional(),
  linkedFolders: z.array(z.string()).optional(),
})

const workspaceBindingSchema = z.object({
  mode: z.enum(['global', 'custom']).optional(),
  attachedLibraryIds: z.array(z.string().regex(KNOWLEDGE_LIBRARY_ID)),
  defaultLibraryId: z.string().regex(KNOWLEDGE_LIBRARY_ID).nullable(),
})

const registrySchema = z.object({
  version: z.literal(1),
  initialized: z.boolean().optional(),
  libraries: z.record(z.string(), libraryRecordSchema),
  workspaceBindings: z.record(z.string(), workspaceBindingSchema),
})

const legacyManifestSummarySchema = z.object({
  version: z.literal(1),
  workspaceId: z.string(),
  workspaceRoot: z.string(),
  lastSyncedAt: z.string().nullable(),
  files: z.array(z.object({
    status: z.string(),
    chunkCount: z.number().int().nonnegative(),
  })),
})

/** Persistent metadata record describing one standalone RAGLite library. */
export interface RagliteLibraryRecord {
  readonly id: string
  readonly name: string
  readonly storageDir: string
  readonly createdAt: string
  readonly updatedAt: string
  readonly legacyWorkspaceId?: string | undefined
  readonly legacyWorkspaceRoot?: string | undefined
  readonly linkedFolders?: readonly string[] | undefined
}

type LibraryRecord = z.infer<typeof libraryRecordSchema>
type WorkspaceBindingRecord = z.infer<typeof workspaceBindingSchema>
type RegistryDocument = z.infer<typeof registrySchema>

function emptyRegistry(): RegistryDocument {
  return { version: 1, libraries: {}, workspaceBindings: {} }
}

function collapseControlWhitespace(text: string): string {
  return text.replace(/\p{Cc}+/gu, ' ').trim()
}

/**
 * Validate and normalize a user-supplied independent library display name.
 * @param raw - Raw library name supplied by the owner UI or workspace metadata.
 * @returns Trimmed, control-character-free library name within the character limit.
 */
function normalizeLibraryName(raw: string): string {
  const collapsed = collapseControlWhitespace(raw)
  if (collapsed.length === 0 || collapsed.length > MAX_LIBRARY_NAME_CHARS) {
    throw new Error(`knowledge: 资料库名称须为 1–${MAX_LIBRARY_NAME_CHARS} 个字符。`)
  }
  return collapsed
}

function defaultLibraryName(workspaceTitle: string | undefined, workspaceRoot: string, workspaceId: string): string {
  const fromTitle = workspaceTitle === undefined ? '' : collapseControlWhitespace(workspaceTitle)
  if (fromTitle.length > 0 && fromTitle.length <= MAX_LIBRARY_NAME_CHARS) return fromTitle
  const fromFolder = collapseControlWhitespace(basename(workspaceRoot))
  if (fromFolder.length > 0 && fromFolder.length <= MAX_LIBRARY_NAME_CHARS) return fromFolder
  return `默认资料库 (${workspaceId.slice(0, 8)})`
}

/**
 * Compute the legacy per-workspace RAGLite directory hash preserved for zero-reindex migration.
 * @param workspaceId - Registered workspace identifier.
 * @param workspaceRoot - Canonical absolute workspace root path.
 * @returns 64-hex-character SHA-256 directory name used by legacy RAGLite stores.
 */
export function legacyWorkspaceStorageDir(workspaceId: string, workspaceRoot: string): string {
  return createHash('sha256').update(JSON.stringify([workspaceId, workspaceRoot])).digest('hex')
}

async function readManifestSummary(libraryDir: string): Promise<{
  readonly fileCount: number
  readonly indexedFileCount: number
  readonly totalChunks: number
  readonly lastSyncedAt: string | null
  readonly workspaceId?: string
  readonly workspaceRoot?: string
} | null> {
  try {
    const raw = await readFile(join(libraryDir, 'originals.json'), 'utf8')
    const parsed = legacyManifestSummarySchema.safeParse(JSON.parse(raw))
    if (!parsed.success) return null
    const { files, lastSyncedAt, workspaceId, workspaceRoot } = parsed.data
    let indexedFileCount = 0
    let totalChunks = 0
    for (const file of files) {
      if (file.status === 'indexed') {
        indexedFileCount += 1
        totalChunks += file.chunkCount
      }
    }
    return {
      fileCount: files.length,
      indexedFileCount,
      totalChunks,
      lastSyncedAt,
      workspaceId,
      workspaceRoot,
    }
  } catch (error) {
    if (isMissing(error)) return null
    return null
  }
}

/**
 * Coordinates standalone RAGLite libraries, zero-reindex legacy adoption, and multi-library workspace bindings
 * stored atomically at `$DSH_HOME/avenlo/raglite/registry.json`.
 */
export class RagliteLibraryRegistry {
  /** Resolved absolute root directory containing `registry.json` and per-library subdirectories. */
  readonly rootDir: string
  private readonly registryPath: string
  private readonly bindingListeners = new Set<(workspaceIds?: ReadonlySet<string>) => void>()
  private legacyScanDone = false
  private legacyScanDirMtimeMs = -1

  constructor(rootDir: string) {
    this.rootDir = resolve(rootDir)
    this.registryPath = join(this.rootDir, 'registry.json')
  }

  /**
   * Subscribe to workspace binding and library metadata mutations.
   * @param listener - Callback invoked with affected workspace IDs (or `undefined` for global changes).
   * @returns Unsubscribe function detaching `listener`.
   */
  subscribeBindings(listener: (workspaceIds?: ReadonlySet<string>) => void): () => void {
    this.bindingListeners.add(listener)
    return () => {
      this.bindingListeners.delete(listener)
    }
  }

  private notifyBindings(workspaceIds?: ReadonlySet<string>): void {
    for (const listener of this.bindingListeners) {
      try {
        listener(workspaceIds)
      } catch (error: unknown) {
        // Ignore subscriber failures.
        reportKnowledgeUnexpectedFallback('raglite-binding-listener', error)
      }
    }
  }

  /**
   * Resolve a validated library storage directory confined strictly inside {@link rootDir}.
   * @param storageDir - Validated relative library directory (`libraries/<uuidv4>` or 64-hex legacy hash).
   * @returns Absolute path confined strictly beneath {@link rootDir}.
   */
  resolveStorageDirectory(storageDir: string): string {
    if (!LEGACY_HASH_DIR_PATTERN.test(storageDir) && !STANDALONE_DIR_PATTERN.test(storageDir)) {
      throw new Error('knowledge: 资料库存储路径格式无效。')
    }
    const candidate = resolve(this.rootDir, storageDir)
    const rel = relative(this.rootDir, candidate)
    if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) {
      throw new Error('knowledge: 资料库存储路径超出根目录范围。')
    }
    return candidate
  }

  private async ensureRootDir(): Promise<void> {
    await mkdir(this.rootDir, { recursive: true, mode: 0o700 })
  }

  private async loadRawUnlocked(): Promise<RegistryDocument> {
    try {
      const text = await readFile(this.registryPath, 'utf8')
      return registrySchema.parse(JSON.parse(text))
    } catch (error) {
      if (isMissing(error)) return emptyRegistry()
      throw error
    }
  }

  private async saveUnlocked(doc: RegistryDocument): Promise<void> {
    await this.ensureRootDir()
    await writeFileAtomic(this.registryPath, JSON.stringify(doc, null, 2), { mode: 0o600, dirMode: 0o700 })
  }

  private async mutate<T>(
    signal: AbortSignal | undefined,
    work: (doc: RegistryDocument) => Promise<{
      readonly doc: RegistryDocument
      readonly dirty: boolean
      readonly result: T
      readonly notify?: ReadonlySet<string> | null | undefined
    }>,
    onCommitted?: (result: T) => void,
  ): Promise<T> {
    signal?.throwIfAborted()
    await this.ensureRootDir()
    let changedWorkspaces: ReadonlySet<string> | null | undefined
    const result = await withFileLock(
      this.registryPath,
      async () => {
        const current = await this.loadRawUnlocked()
        const outcome = await work(current)
        if (outcome.dirty) {
          await this.saveUnlocked(outcome.doc)
        }
        changedWorkspaces = outcome.notify
        return outcome.result
      },
      { waitMs: 30_000, ...(signal === undefined ? {} : { signal }) },
    )
    onCommitted?.(result)
    if (changedWorkspaces !== undefined) {
      this.notifyBindings(changedWorkspaces ?? undefined)
    }
    return result
  }

  private mergeKnownTitles(
    workspaceId?: string,
    workspaceTitle?: string,
    knownTitleByWorkspace?: ReadonlyMap<string, string>,
  ): ReadonlyMap<string, string> | undefined {
    if (workspaceId === undefined || workspaceTitle === undefined) return knownTitleByWorkspace
    const merged = new Map(knownTitleByWorkspace)
    if (!merged.has(workspaceId)) merged.set(workspaceId, workspaceTitle)
    return merged
  }

  private resolveBindingUnlocked(
    current: RegistryDocument,
    workspaceId: string,
    workspaceRoot?: string,
    workspaceTitle?: string,
    knownTitleByWorkspace?: ReadonlyMap<string, string>,
  ): { readonly resolved: WorkspaceBindingRecord; readonly dirty: boolean; readonly notify: null | undefined } {
    let dirty = false
    let notify: null | undefined
    if (Object.keys(current.libraries).length > 0 && current.initialized !== true) {
      current.initialized = true
      dirty = true
    }
    const currentBinding = current.workspaceBindings[workspaceId]
    let resolved: WorkspaceBindingRecord
    if (currentBinding?.mode === 'custom') {
      resolved = this.normalizeBinding(current, currentBinding)
      if (resolved.defaultLibraryId !== currentBinding.defaultLibraryId
        || resolved.attachedLibraryIds.length !== currentBinding.attachedLibraryIds.length) {
        current.workspaceBindings[workspaceId] = resolved
        dirty = true
      }
    } else {
      const legacyStorageDir = workspaceRoot !== undefined
        ? legacyWorkspaceStorageDir(workspaceId, workspaceRoot)
        : undefined
      if (Object.keys(current.libraries).length === 0 && current.initialized !== true) {
        const now = new Date().toISOString()
        const id = randomUUID()
        const storageDir = legacyStorageDir ?? `libraries/${id}`
        const resolvedTitle = workspaceTitle ?? knownTitleByWorkspace?.get(workspaceId)
        current.libraries[id] = {
          id,
          name: defaultLibraryName(resolvedTitle, workspaceRoot ?? '', workspaceId),
          storageDir,
          createdAt: now,
          updatedAt: now,
          ...(workspaceId ? { legacyWorkspaceId: workspaceId } : {}),
          ...(workspaceRoot ? { legacyWorkspaceRoot: workspaceRoot } : {}),
        }
        current.initialized = true
        dirty = true
        notify = null
      }
      const isLegacyMatch = (lib: LibraryRecord) =>
        (legacyStorageDir !== undefined && lib.storageDir === legacyStorageDir) || lib.legacyWorkspaceId === workspaceId
      const allLibs = Object.values(current.libraries).sort((a, b) => {
        const aMatch = Number(isLegacyMatch(a))
        const bMatch = Number(isLegacyMatch(b))
        return bMatch - aMatch || a.name.localeCompare(b.name) || a.id.localeCompare(b.id)
      })
      const allIds = allLibs.map(item => item.id)
      const preservedDefault = currentBinding?.defaultLibraryId !== null
        && currentBinding?.defaultLibraryId !== undefined
        && Object.hasOwn(current.libraries, currentBinding.defaultLibraryId)
        ? currentBinding.defaultLibraryId
        : (allIds[0] ?? null)
      resolved = {
        mode: 'global',
        attachedLibraryIds: allIds,
        defaultLibraryId: preservedDefault,
      }
    }
    return { resolved, dirty, notify }
  }

  private async hasUnadoptedLegacyDirs(doc: RegistryDocument): Promise<boolean> {
    let entries: Dirent[]
    try {
      entries = await readdir(this.rootDir, { withFileTypes: true })
    } catch (error) {
      if (isMissing(error)) return false
      throw error
    }
    const registeredDirs = new Set(Object.values(doc.libraries).map(lib => lib.storageDir))
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.isSymbolicLink() || !LEGACY_HASH_DIR_PATTERN.test(entry.name)) continue
      if (!registeredDirs.has(entry.name)) return true
    }
    return false
  }

  private async readRootDirMtimeMs(): Promise<number> {
    try {
      const info = await stat(this.rootDir)
      return info.mtimeMs
    } catch (error) {
      if (isMissing(error)) return -1
      throw error
    }
  }

  private async tryReadOnlyDocument(signal?: AbortSignal): Promise<RegistryDocument | undefined> {
    signal?.throwIfAborted()
    const direct = await this.loadRawUnlocked()
    if (direct.initialized !== true) return undefined
    const dirMtimeMs = await this.readRootDirMtimeMs()
    if (!this.legacyScanDone || dirMtimeMs !== this.legacyScanDirMtimeMs) {
      if (await this.hasUnadoptedLegacyDirs(direct)) return undefined
      this.legacyScanDone = true
      this.legacyScanDirMtimeMs = dirMtimeMs
    }
    return direct
  }

  /**
   * Scan `<rootDir>` for any legacy `<64-hex>` RAGLite directories holding valid `originals.json` manifests
   * not yet recorded in `registry.json`, adopting them in-place with zero re-indexing.
   */
  private async adoptLegacyUnlocked(
    doc: RegistryDocument,
    knownTitleByWorkspace?: ReadonlyMap<string, string>,
  ): Promise<boolean> {
    let entries: Dirent[]
    try {
      entries = await readdir(this.rootDir, { withFileTypes: true })
    } catch (error) {
      if (isMissing(error)) {
        this.legacyScanDone = true
        return false
      }
      throw error
    }
    const registeredDirs = new Set(Object.values(doc.libraries).map(lib => lib.storageDir))
    let dirty = false
    const now = new Date().toISOString()
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.isSymbolicLink() || !LEGACY_HASH_DIR_PATTERN.test(entry.name)) continue
      if (registeredDirs.has(entry.name)) continue
      const summary = await readManifestSummary(join(this.rootDir, entry.name))
      if (summary === null) continue
      const id = randomUUID()
      const wsId = summary.workspaceId ?? ''
      const wsRoot = summary.workspaceRoot ?? ''
      const name = defaultLibraryName(
        wsId ? knownTitleByWorkspace?.get(wsId) : undefined,
        wsRoot,
        wsId || entry.name,
      )
      doc.libraries[id] = {
        id,
        name,
        storageDir: entry.name,
        createdAt: now,
        updatedAt: now,
        ...(wsId ? { legacyWorkspaceId: wsId } : {}),
        ...(wsRoot ? { legacyWorkspaceRoot: wsRoot } : {}),
      }
      registeredDirs.add(entry.name)
      if (wsId && !Object.hasOwn(doc.workspaceBindings, wsId)) {
        doc.workspaceBindings[wsId] = {
          attachedLibraryIds: [id],
          defaultLibraryId: id,
        }
      }
      doc.initialized = true
      dirty = true
    }
    this.legacyScanDone = true
    this.legacyScanDirMtimeMs = await this.readRootDirMtimeMs()
    return dirty
  }

  private normalizeBinding(doc: RegistryDocument, binding: WorkspaceBindingRecord): WorkspaceBindingRecord {
    const valid: string[] = []
    const seen = new Set<string>()
    for (const id of binding.attachedLibraryIds) {
      if (!seen.has(id) && Object.hasOwn(doc.libraries, id)) {
        seen.add(id)
        valid.push(id)
      }
    }
    const defaultId = binding.defaultLibraryId !== null && seen.has(binding.defaultLibraryId)
      ? binding.defaultLibraryId
      : (valid[0] ?? null)
    return {
      ...(binding.mode === undefined ? {} : { mode: binding.mode }),
      attachedLibraryIds: valid,
      defaultLibraryId: defaultId,
    }
  }

  private async summarizeLibraries(doc: RegistryDocument): Promise<readonly KnowledgeLibrarySummary[]> {
    const attachedByLib = new Map<string, string[]>()
    const allLibIds = Object.keys(doc.libraries)
    for (const [wsId, binding] of Object.entries(doc.workspaceBindings)) {
      const ids = binding.mode === 'custom' ? binding.attachedLibraryIds : allLibIds
      for (const libId of ids) {
        const list = attachedByLib.get(libId)
        if (list === undefined) attachedByLib.set(libId, [wsId])
        else list.push(wsId)
      }
    }
    const summaries: KnowledgeLibrarySummary[] = []
    for (const lib of Object.values(doc.libraries)) {
      const storagePath = this.resolveStorageDirectory(lib.storageDir)
      const manifest = await readManifestSummary(storagePath)
      summaries.push({
        id: lib.id,
        name: lib.name,
        fileCount: manifest?.fileCount ?? 0,
        indexedFileCount: manifest?.indexedFileCount ?? 0,
        totalChunks: manifest?.totalChunks ?? 0,
        lastSyncedAt: manifest?.lastSyncedAt ?? null,
        attachedWorkspaceIds: attachedByLib.get(lib.id) ?? [],
        ...(lib.linkedFolders !== undefined && lib.linkedFolders.length > 0 ? { linkedFolders: lib.linkedFolders } : {}),
      })
    }
    summaries.sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id))
    return summaries
  }

  /**
   * Return all existing standalone RAGLite libraries ordered deterministically for workspace-free global access.
   * @param signal - Optional cancellation signal.
   * @param knownTitleByWorkspace - Optional map from workspace ID to display title used during legacy adoption.
   * @returns Deterministically ordered standalone library metadata records.
   */
  async listGlobalRecords(
    signal?: AbortSignal,
    knownTitleByWorkspace?: ReadonlyMap<string, string>,
  ): Promise<readonly RagliteLibraryRecord[]> {
    const fastDoc = await this.tryReadOnlyDocument(signal)
    if (fastDoc !== undefined) {
      return Object.values(fastDoc.libraries).sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id))
    }
    const doc = await this.mutate(signal, async (current) => {
      const adopted = await this.adoptLegacyUnlocked(current, knownTitleByWorkspace)
      const stamped = !current.initialized && Object.keys(current.libraries).length > 0
      if (stamped) current.initialized = true
      return { doc: current, dirty: adopted || stamped, result: current, notify: adopted ? null : undefined }
    })
    return Object.values(doc.libraries).sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id))
  }

  /**
   * Return all standalone RAGLite libraries, adopting any uncatalogued legacy directories on first sight.
   * @param signal - Optional cancellation signal.
   * @param knownTitleByWorkspace - Optional map from workspace ID to display title used during legacy adoption.
   * @returns Ordered summaries including document/chunk counts and attached workspace IDs.
   */
  async listLibraries(
    signal?: AbortSignal,
    knownTitleByWorkspace?: ReadonlyMap<string, string>,
  ): Promise<readonly KnowledgeLibrarySummary[]> {
    const fastDoc = await this.tryReadOnlyDocument(signal)
    if (fastDoc !== undefined) {
      return this.summarizeLibraries(fastDoc)
    }
    const doc = await this.mutate(signal, async (current) => {
      const adopted = await this.adoptLegacyUnlocked(current, knownTitleByWorkspace)
      const stamped = !current.initialized && Object.keys(current.libraries).length > 0
      if (stamped) current.initialized = true
      return { doc: current, dirty: adopted || stamped, result: current, notify: adopted ? null : undefined }
    })
    return this.summarizeLibraries(doc)
  }

  /**
   * Look up one standalone library record by ID, adopting legacy directories if not yet indexed.
   * @param libraryId - Target UUIDv4 standalone library identifier.
   * @param signal - Optional cancellation signal.
   * @returns Matching library record, or `undefined` when absent or malformed.
   */
  async getLibrary(libraryId: string, signal?: AbortSignal): Promise<RagliteLibraryRecord | undefined> {
    if (!KNOWLEDGE_LIBRARY_ID.test(libraryId)) return undefined
    const direct = await this.loadRawUnlocked()
    const existing = direct.libraries[libraryId]
    if (existing !== undefined) return existing
    if (direct.initialized === true && this.legacyScanDone) return undefined
    return this.mutate(signal, async (current) => {
      const adopted = await this.adoptLegacyUnlocked(current)
      const stamped = !current.initialized && Object.keys(current.libraries).length > 0
      if (stamped) current.initialized = true
      return { doc: current, dirty: adopted || stamped, result: current.libraries[libraryId], notify: adopted ? null : undefined }
    })
  }

  /**
   * Create a new empty standalone library stored under `libraries/<uuidv4>`.
   * @param rawName - User-supplied library display name to validate and normalize.
   * @param signal - Optional cancellation signal.
   * @returns Initialized summary of the newly created library.
   */
  async createLibrary(rawName: string, signal?: AbortSignal): Promise<KnowledgeLibrarySummary> {
    const name = normalizeLibraryName(rawName)
    const id = randomUUID()
    const now = new Date().toISOString()
    const storageDir = `libraries/${id}`
    const libraryDir = this.resolveStorageDirectory(storageDir)
    const created = await this.mutate(signal, async (doc) => {
      await this.adoptLegacyUnlocked(doc)
      doc.initialized = true
      doc.libraries[id] = {
        id,
        name,
        storageDir,
        createdAt: now,
        updatedAt: now,
      }
      return { doc, dirty: true, result: doc.libraries[id], notify: null }
    })
    await mkdir(libraryDir, { recursive: true, mode: 0o700 })
    return {
      id: created.id,
      name: created.name,
      fileCount: 0,
      indexedFileCount: 0,
      totalChunks: 0,
      lastSyncedAt: null,
      attachedWorkspaceIds: [],
    }
  }

  /**
   * Rename an existing standalone library without moving or re-indexing its storage.
   * @param libraryId - Target UUIDv4 library identifier.
   * @param rawName - New user-supplied library display name.
   * @param signal - Optional cancellation signal.
   * @param onCommitted - Optional callback invoked with the committed record immediately after lock release.
   * @returns Updated library summary reflecting the committed name.
   */
  async renameLibrary(
    libraryId: string,
    rawName: string,
    signal?: AbortSignal,
    onCommitted?: (updated: RagliteLibraryRecord) => void,
  ): Promise<KnowledgeLibrarySummary> {
    if (!KNOWLEDGE_LIBRARY_ID.test(libraryId)) throw new Error('knowledge: 资料库编号无效。')
    const name = normalizeLibraryName(rawName)
    const doc = await this.mutate(
      signal,
      async (current) => {
        await this.adoptLegacyUnlocked(current)
        const target = current.libraries[libraryId]
        if (target === undefined) throw new Error('knowledge: 未找到指定资料库。')
        current.initialized = true
        current.libraries[libraryId] = { ...target, name, updatedAt: new Date().toISOString() }
        return { doc: current, dirty: true, result: current, notify: null }
      },
      (committed) => {
        const record = committed.libraries[libraryId]
        if (record !== undefined) onCommitted?.(record)
      },
    )
    const all = await this.summarizeLibraries(doc)
    const found = all.find(item => item.id === libraryId)
    if (found === undefined) throw new Error('knowledge: 未找到指定资料库。')
    return found
  }

  /**
   * Unregister a standalone library from `registry.json` and every workspace binding, returning its
   * storage directory path so the caller can close open SQLite workers before deleting bytes on disk.
   * @param libraryId - Target UUIDv4 library identifier to remove.
   * @param signal - Optional cancellation signal.
   * @returns Confined absolute `storageDirectory` path ready for post-close deletion.
   */
  async removeLibraryMetadata(libraryId: string, signal?: AbortSignal): Promise<{ readonly storageDirectory: string }> {
    if (!KNOWLEDGE_LIBRARY_ID.test(libraryId)) throw new Error('knowledge: 资料库编号无效。')
    return this.mutate(signal, async (doc) => {
      await this.adoptLegacyUnlocked(doc)
      const target = doc.libraries[libraryId]
      if (target === undefined) throw new Error('knowledge: 未找到指定资料库。')
      const storageDirectory = this.resolveStorageDirectory(target.storageDir)
      const { [libraryId]: _discarded, ...remainingLibraries } = doc.libraries
      const nextDoc: RegistryDocument = {
        ...doc,
        initialized: true,
        libraries: remainingLibraries,
        workspaceBindings: { ...doc.workspaceBindings },
      }
      for (const [wsId, binding] of Object.entries(nextDoc.workspaceBindings)) {
        if (!binding.attachedLibraryIds.includes(libraryId) && binding.defaultLibraryId !== libraryId) continue
        const nextAttached = binding.attachedLibraryIds.filter(id => id !== libraryId)
        nextDoc.workspaceBindings[wsId] = {
          ...(binding.mode === undefined ? {} : { mode: binding.mode }),
          attachedLibraryIds: nextAttached,
          defaultLibraryId: binding.defaultLibraryId === libraryId
            ? (nextAttached[0] ?? null)
            : (binding.defaultLibraryId !== null && nextAttached.includes(binding.defaultLibraryId)
              ? binding.defaultLibraryId
              : (nextAttached[0] ?? null)),
        }
      }
      return {
        doc: nextDoc,
        dirty: true,
        result: { storageDirectory },
        notify: null,
      }
    })
  }

  /**
   * Safely delete the unregistered library directory after its SQLite worker has been closed.
   * @param storageDirectory - Confined absolute library storage directory returned by {@link removeLibraryMetadata}.
   */
  async deleteStorageDirectory(storageDirectory: string): Promise<void> {
    await this.ensureRootDir()
    const resolvedRoot = await realpath(this.rootDir)
    try {
      await assertRealpathInsideWorkspace(resolvedRoot, storageDirectory)
    } catch (error) {
      if (isMissing(error)) return
      throw error
    }
    await rm(storageDirectory, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }

  /**
   * Resolve the ordered attached libraries and default upload library for a workspace.
   * By default (when no explicit `mode: 'custom'` override was saved for this workspace),
   * ALL standalone libraries are automatically shared and searchable across workspaces without creating
   * isolated empty libraries; only on an uninitialized registry with zero libraries is one initial library created.
   * @param workspaceId - Registered workspace identifier.
   * @param workspaceRoot - Optional canonical workspace root path used for legacy adoption.
   * @param workspaceTitle - Optional workspace display title.
   * @param signal - Optional cancellation signal.
   * @param knownTitleByWorkspace - Optional map from workspace ID to display title.
   * @returns Ordered attached library records, default upload library record, and normalized binding entry.
   */
  async ensureWorkspaceBinding(
    workspaceId: string,
    workspaceRoot?: string,
    workspaceTitle?: string,
    signal?: AbortSignal,
    knownTitleByWorkspace?: ReadonlyMap<string, string>,
  ): Promise<{
    readonly attached: readonly RagliteLibraryRecord[]
    readonly defaultLibrary: RagliteLibraryRecord | null
    readonly binding: WorkspaceBindingRecord
  }> {
    if (workspaceId.trim().length === 0) throw new Error('knowledge: 内置知识库需要已登记的工作区。')
    const mergedTitles = this.mergeKnownTitles(workspaceId, workspaceTitle, knownTitleByWorkspace)
    const fastDoc = await this.tryReadOnlyDocument(signal)
    if (fastDoc !== undefined) {
      const resolvedState = this.resolveBindingUnlocked(fastDoc, workspaceId, workspaceRoot, workspaceTitle, mergedTitles)
      if (!resolvedState.dirty) {
        const attached = resolvedState.resolved.attachedLibraryIds
          .map(id => fastDoc.libraries[id])
          .filter((record): record is LibraryRecord => record !== undefined)
        const defaultLibrary = resolvedState.resolved.defaultLibraryId !== null
          ? (fastDoc.libraries[resolvedState.resolved.defaultLibraryId] ?? attached[0] ?? null)
          : null
        return { attached, defaultLibrary, binding: resolvedState.resolved }
      }
    }
    const outcome = await this.mutate(signal, async (current) => {
      const adopted = await this.adoptLegacyUnlocked(current, mergedTitles)
      const resolvedState = this.resolveBindingUnlocked(current, workspaceId, workspaceRoot, workspaceTitle, mergedTitles)
      return {
        doc: current,
        dirty: adopted || resolvedState.dirty,
        result: { doc: current, resolved: resolvedState.resolved },
        notify: adopted ? null : resolvedState.notify,
      }
    })

    const attached = outcome.resolved.attachedLibraryIds
      .map(id => outcome.doc.libraries[id])
      .filter((record): record is LibraryRecord => record !== undefined)
    const defaultLibrary = outcome.resolved.defaultLibraryId !== null
      ? (outcome.doc.libraries[outcome.resolved.defaultLibraryId] ?? attached[0] ?? null)
      : null
    return { attached, defaultLibrary, binding: outcome.resolved }
  }

  /**
   * Replace a workspace's mounted libraries and default upload library atomically.
   * @param workspaceId - Registered workspace identifier.
   * @param attachedLibraryIds - Ordered standalone library IDs to attach to this workspace.
   * @param defaultLibraryId - Default upload library ID (must be in `attachedLibraryIds` or `null`).
   * @param workspaceTitle - Optional workspace display title.
   * @param signal - Optional cancellation signal.
   * @param knownTitleByWorkspace - Optional map from workspace ID to display title.
   * @returns Committed workspace library binding and complete library summaries.
   */
  async setWorkspaceBinding(
    workspaceId: string,
    attachedLibraryIds: readonly string[],
    defaultLibraryId: string | null,
    workspaceTitle?: string,
    signal?: AbortSignal,
    knownTitleByWorkspace?: ReadonlyMap<string, string>,
  ): Promise<WorkspaceLibraryBinding> {
    if (workspaceId.trim().length === 0) throw new Error('knowledge: 内置知识库需要已登记的工作区。')
    const mergedTitles = this.mergeKnownTitles(workspaceId, workspaceTitle, knownTitleByWorkspace)
    const doc = await this.mutate(signal, async (current) => {
      await this.adoptLegacyUnlocked(current, mergedTitles)
      current.initialized = true
      const deduped: string[] = []
      const seen = new Set<string>()
      for (const id of attachedLibraryIds) {
        if (!KNOWLEDGE_LIBRARY_ID.test(id)) throw new Error('knowledge: 挂载的资料库编号无效。')
        if (!Object.hasOwn(current.libraries, id)) throw new Error('knowledge: 要挂载的资料库不存在。')
        if (!seen.has(id)) {
          seen.add(id)
          deduped.push(id)
        }
      }
      let nextDefault: string | null
      if (deduped.length === 0) {
        nextDefault = null
      } else if (defaultLibraryId !== null) {
        if (!seen.has(defaultLibraryId)) {
          throw new Error('knowledge: 默认上传资料库必须是当前工作区已挂载的资料库。')
        }
        nextDefault = defaultLibraryId
      } else {
        nextDefault = deduped[0] ?? null
      }
      current.workspaceBindings[workspaceId] = {
        mode: 'custom',
        attachedLibraryIds: deduped,
        defaultLibraryId: nextDefault,
      }
      return {
        doc: current,
        dirty: true,
        result: current,
        notify: new Set([workspaceId]),
      }
    })
    const binding = this.normalizeBinding(doc, doc.workspaceBindings[workspaceId] ?? { attachedLibraryIds: [], defaultLibraryId: null })
    const libraries = await this.summarizeLibraries(doc)
    return {
      workspaceId,
      attachedLibraryIds: binding.attachedLibraryIds,
      defaultLibraryId: binding.defaultLibraryId,
      libraries,
    }
  }

  /**
   * Read the binding and full library list atomically inside one locked registry pass.
   * @param workspaceId - Registered workspace identifier.
   * @param workspaceRoot - Optional canonical workspace root path.
   * @param workspaceTitle - Optional workspace display title.
   * @param signal - Optional cancellation signal.
   * @param knownTitleByWorkspace - Optional map from workspace ID to display title.
   * @returns Workspace library binding paired with all available library summaries.
   */
  async workspaceLibraries(
    workspaceId: string,
    workspaceRoot?: string,
    workspaceTitle?: string,
    signal?: AbortSignal,
    knownTitleByWorkspace?: ReadonlyMap<string, string>,
  ): Promise<WorkspaceLibraryBinding> {
    if (workspaceId.trim().length === 0) throw new Error('knowledge: 内置知识库需要已登记的工作区。')
    const mergedTitles = this.mergeKnownTitles(workspaceId, workspaceTitle, knownTitleByWorkspace)
    const fastDoc = await this.tryReadOnlyDocument(signal)
    if (fastDoc !== undefined) {
      const resolvedState = this.resolveBindingUnlocked(fastDoc, workspaceId, workspaceRoot, workspaceTitle, mergedTitles)
      if (!resolvedState.dirty) {
        const libraries = await this.summarizeLibraries(fastDoc)
        return {
          workspaceId,
          attachedLibraryIds: resolvedState.resolved.attachedLibraryIds,
          defaultLibraryId: resolvedState.resolved.defaultLibraryId,
          libraries,
        }
      }
    }
    return this.mutate(signal, async (current) => {
      const adopted = await this.adoptLegacyUnlocked(current, mergedTitles)
      const resolvedState = this.resolveBindingUnlocked(current, workspaceId, workspaceRoot, workspaceTitle, mergedTitles)
      const libraries = await this.summarizeLibraries(current)
      return {
        doc: current,
        dirty: adopted || resolvedState.dirty,
        result: {
          workspaceId,
          attachedLibraryIds: resolvedState.resolved.attachedLibraryIds,
          defaultLibraryId: resolvedState.resolved.defaultLibraryId,
          libraries,
        },
        notify: adopted ? null : resolvedState.notify,
      }
    })
  }

  /** Return persisted canonical local folder paths linked to a standalone library. */
  async listLinkedFolders(libraryId: string, signal?: AbortSignal): Promise<readonly string[]> {
    if (!KNOWLEDGE_LIBRARY_ID.test(libraryId)) throw new Error('knowledge: 资料库编号无效。')
    const record = await this.getLibrary(libraryId, signal)
    if (record === undefined) throw new Error('knowledge: 未找到指定资料库。')
    return record.linkedFolders ?? []
  }

  /** Atomically update `linkedFolders` on one standalone library record inside the registry lock. */
  async updateLinkedFolders(
    libraryId: string,
    transform: (current: readonly string[]) => readonly string[],
    signal?: AbortSignal,
  ): Promise<readonly string[]> {
    if (!KNOWLEDGE_LIBRARY_ID.test(libraryId)) throw new Error('knowledge: 资料库编号无效。')
    return this.mutate(signal, async (current) => {
      await this.adoptLegacyUnlocked(current)
      const target = current.libraries[libraryId]
      if (target === undefined) throw new Error('knowledge: 未找到指定资料库。')
      const prev = target.linkedFolders ?? []
      const next = [...new Set(transform(prev))]
      const changed = next.length !== prev.length || next.some((item, idx) => item !== prev[idx])
      if (changed) {
        current.initialized = true
        const { linkedFolders: _ignored, ...rest } = target
        current.libraries[libraryId] = {
          ...rest,
          ...(next.length > 0 ? { linkedFolders: next } : {}),
          updatedAt: new Date().toISOString(),
        }
      }
      return { doc: current, dirty: changed, result: next, notify: changed ? null : undefined }
    })
  }
}
