/** 受控、不可覆盖的形象素材库；客户端无法指定本地root。 */
import { createHash, randomUUID } from 'node:crypto'
import { createReadStream, createWriteStream, lstatSync, realpathSync, unlinkSync } from 'node:fs'
import { Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { lstat, mkdir, readFile, readdir, rename, rm, rmdir, unlink, writeFile } from 'node:fs/promises'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { resolveAppearance } from './appearance.ts'
import type { ValidatedAppearance } from './appearance.ts'
import type { PetAsset, PetImportFile, PetLimits } from './types.ts'
import { object, text } from './state.ts'

interface PackageData { manifest: unknown; files: { path: string; digest: string; bytes: number }[] }
const MAX_ASSET_RECORD_BYTES = 1024
function digest(data: string | Uint8Array): string { return createHash('sha256').update(data).digest('hex') }
function safePath(path: string): string {
  if (!path || /[\\:%?#\u0000-\u001f<>"|*]/u.test(path) || path.split('/').some(part => !part || part === '.' || part === '..' || /[. ]$/u.test(part))) throw new Error('pet: invalid asset path')
  return path
}
/** 只在本产品home下读取、安装不可变素材。 */
export class PetAssets {
  constructor(private readonly root: string, private readonly limits: PetLimits) {}

  private get maxPackageBytes(): number {
    // The package adds the bounded path, digest and byte count for each action.
    return this.limits.maxManifestBytes + this.limits.maxAppearanceActions * MAX_ASSET_RECORD_BYTES + 128
  }
  private async recoverStaging(signal: AbortSignal): Promise<void> {
    const root = resolve(this.root), rootStat = await lstat(root)
    if (!rootStat.isDirectory() || rootStat.isSymbolicLink() || relative(root, realpathSync(root)) !== '') throw new Error('pet: unsafe asset root')
    const stages: string[] = []
    for (const entry of await readdir(root, { withFileTypes: true })) {
      if (entry.isSymbolicLink() || !entry.isDirectory()) throw new Error('pet: unexpected asset directory or symlink')
      if (/^[0-9a-f]{64}$/u.test(entry.name)) continue
      // 这个保留名称只由本模块的randomUUID staging分配；不是一般.import前缀清理。
      if (!/^\.import-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(entry.name)) throw new Error('pet: unexpected asset directory')
      const stage = resolve(root, entry.name)
      if (dirname(stage) !== root) throw new Error('pet: staging outside controlled root')
      stages.push(stage)
    }
    const files: string[] = [], directories: string[] = []
    const inspect = async (directory: string): Promise<void> => {
      signal.throwIfAborted()
      const info = await lstat(directory)
      if (info.isSymbolicLink() || !info.isDirectory() || relative(directory, realpathSync(directory)) !== '') throw new Error('pet: unsafe staging directory')
      for (const entry of await readdir(directory, { withFileTypes: true })) {
        const path = join(directory, entry.name)
        if (entry.isSymbolicLink()) throw new Error('pet: staging symlink refused')
        if (entry.isDirectory()) await inspect(path)
        else if (entry.isFile()) files.push(path)
        else throw new Error('pet: unsupported staging entry')
      }
      directories.push(directory)
    }
    // 完整检查后才清理，遇到未知或链接不删除任何已检查的残留；从不进入hash发布包。
    for (const stage of stages) await inspect(stage)
    for (const path of files) {
      signal.throwIfAborted()
      const info = await lstat(path)
      if (info.isSymbolicLink() || !info.isFile() || relative(dirname(path), realpathSync(dirname(path))) !== '') throw new Error('pet: staging changed during recovery')
      await unlink(path)
    }
    for (const path of directories) {
      signal.throwIfAborted()
      const info = await lstat(path)
      if (info.isSymbolicLink() || !info.isDirectory() || relative(path, realpathSync(path)) !== '') throw new Error('pet: staging changed during recovery')
      await rmdir(path)
    }
  }
  private directory(id: string, version: string): string { return join(this.root, digest(JSON.stringify([text(id), text(version)]))) }
  private async checkedDirectory(path: string): Promise<void> {
    const info = await lstat(path)
    if (!info.isDirectory() || info.isSymbolicLink() || relative(path, realpathSync(path)) !== '') {
      throw new Error('pet: unsafe asset directory')
    }
  }

  private async entries(path: string): Promise<string[] | undefined> {
    try { await this.checkedDirectory(path); return await readdir(path) }
    catch (error) {
      if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT') return undefined
      throw error
    }
  }

  private candidateRoot(): string { return join(dirname(this.root), 'asset-candidates') }

  /**
   * 标记待解码的完整素材版本。写入和删除均持有同一集合文件锁。
   * @param id 素材身份。 @param version 素材版本。
   * @returns 清理本次候选标记的幂等函数。
   * @param version Version of the resource or to-do identified by this operation.
   */
  async holdCandidate(id: string, version: string): Promise<() => void> {
    const root = this.candidateRoot()
    await mkdir(root, { mode: 0o700, recursive: true })
    await this.checkedDirectory(root)
    const name = relative(this.root, this.directory(id, version))
    const marker = join(root, `${name}-${process.pid}-${randomUUID()}`)
    await writeFile(marker, '', { flag: 'wx', mode: 0o600 })
    let held = true
    return () => {
      if (!held) return
      held = false
      try { unlinkSync(marker) }
      catch (error) {
        if (!(typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT')) {
          process.emitWarning('pet: candidate marker release failed')
        }
      }
    }
  }

  /**
   * 检查同机各 Store 尚未释放的候选标记。进程退出证据不足时按占用处理。
   * @param id 素材身份。 @param version 素材版本。
   * @returns 至少一个匹配标记时为 true。
   * @param version Version of the resource or to-do identified by this operation.
   */
  async isHeld(id: string, version: string): Promise<boolean> {
    const prefix = relative(this.root, this.directory(id, version)) + '-'
    const root = this.candidateRoot()
    const markers = await this.entries(root) ?? []
    for (const name of markers) {
      if (!name.startsWith(prefix)) continue
      const match = /^(\d+)-[0-9a-f-]{36}$/u.exec(name.slice(prefix.length))
      const pid = Number(match?.[1])
      if (!Number.isSafeInteger(pid) || pid < 1 || pid > 0x7fffffff || pid === process.pid) return true
      try { process.kill(pid, 0); return true }
      catch (error) {
        if (!(typeof error === 'object' && error !== null && 'code' in error && error.code === 'ESRCH')) return true
      }
    }
    return false
  }

  /**
   * 读取已安装自定义素材的身份和文件大小，不包含用户路径。
   * @returns 已校验为受控登记项的版本清单。
   */
  async listCustom(): Promise<{ id: string; version: string; bytes: number }[]> {
    const result: { id: string; version: string; bytes: number }[] = []
    for (const name of await this.entries(this.root) ?? []) {
      if (!/^[0-9a-f]{64}$/u.test(name)) {
        if (/^\.import-[0-9a-f-]{36}$/u.test(name)) continue
        throw new Error('pet: unexpected asset directory')
      }
      const directory = join(this.root, name)
      await this.checkedDirectory(directory)
      const packagePath = join(directory, '.package.json')
      const metadata = await lstat(packagePath)
      if (!metadata.isFile() || metadata.isSymbolicLink() || metadata.size > this.maxPackageBytes) {
        throw new Error('pet: unsafe asset manifest')
      }
      const data: unknown = JSON.parse(await readFile(packagePath, 'utf8'))
      const record = object(data), manifest = object(record.manifest)
      const id = text(manifest.id), version = text(manifest.version)
      if (directory !== this.directory(id, version) || !Array.isArray(record.files)) throw new Error('pet: corrupt asset identity')
      if (id === 'dsh-pet-original' && version === 'c253868-1') continue
      let bytes = 0
      for (const file of record.files) {
        const value = object(file).bytes
        if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) throw new Error('pet: corrupt asset size')
        bytes += value
      }
      result.push({ id, version, bytes })
    }
    return result
  }

  private readonly packageCache = new Map<string, {
    readonly mtimeMs: number
    readonly size: number
    readonly fileStamps: readonly { readonly path: string; readonly mtimeMs: number; readonly size: number }[]
    readonly data: PackageData
    readonly appearance: ValidatedAppearance
  }>()

  /**
   * 原子移出已确认未引用的自定义素材版本，然后删除受控临时目录。
   * @param id 素材身份。 @param version 素材版本。 @param signal 移出前有效的取消信号。
   * @param version Version of the resource or to-do identified by this operation.
   * @param signal Cancellation signal for the owning request or subscription.
   */
  async removeCustom(id: string, version: string, signal: AbortSignal): Promise<void> {
    if (id === 'dsh-pet-original' && version === 'c253868-1') throw new Error('pet: builtin appearance cannot be removed')
    const directory = this.directory(id, version)
    await this.checkedDirectory(this.root)
    await this.checkedDirectory(directory)
    const inspect = async (path: string): Promise<void> => {
      signal.throwIfAborted()
      for (const entry of await readdir(path, { withFileTypes: true })) {
        if (entry.isSymbolicLink()) throw new Error('pet: asset symlink refused')
        if (entry.isDirectory()) {
          const parent = join(path, entry.name)
          await this.checkedDirectory(parent)
          await inspect(parent)
        } else if (!entry.isFile()) throw new Error('pet: unexpected asset entry')
      }
    }
    await inspect(directory)
    const recycle = join(dirname(this.root), 'asset-recycle')
    await mkdir(recycle, { mode: 0o700, recursive: true })
    await this.checkedDirectory(recycle)
    const removed = join(recycle, randomUUID())
    signal.throwIfAborted()
    this.packageCache.delete(`${id}\0${version}`)
    await rename(directory, removed)
    await this.checkedDirectory(removed)
    await rm(removed, { recursive: true })
  }

  private checkedAssetPath(root: string, path: string): string | undefined {
    const absolute = join(root, path)
    try {
      const info = lstatSync(absolute)
      if (!info.isFile() || info.isSymbolicLink()) throw new Error('pet: asset must be a regular file')
      const canonical = realpathSync(absolute)
      const inside = relative(root, canonical)
      if (inside.startsWith(`..${sep}`) || inside === '..') throw new Error('pet: asset path outside controlled root')
      return canonical
    } catch (error) {
      if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT') return undefined
      throw error
    }
  }
  private validate(manifest: unknown, root: string, verifyFiles = true): ValidatedAppearance {
    const appearance = resolveAppearance(manifest, {
      root,
      resolveFile: file => verifyFiles ? this.checkedAssetPath(root, file) : join(root, file),
    })
    if (appearance.actions.length > this.limits.maxAppearanceActions) throw new Error('pet: action limit')
    for (const action of appearance.actions) text(action.name)
    text(appearance.id); text(appearance.version)
    return appearance
  }
  private async package(id: string, version: string, verifyFiles = true): Promise<{ data: PackageData; appearance: ValidatedAppearance }> {
    const directory = this.directory(id, version)
    await this.checkedDirectory(directory)
    const manifestPath = join(directory, '.package.json')
    const info = await lstat(manifestPath)
    if (!info.isFile() || info.isSymbolicLink() || info.size > this.maxPackageBytes) {
      throw new Error('pet: unsafe asset manifest')
    }
    const cacheKey = `${id}\0${version}`
    const cached = this.packageCache.get(cacheKey)
    if (cached !== undefined && cached.mtimeMs === info.mtimeMs && cached.size === info.size) {
      if (!verifyFiles) {
        this.packageCache.delete(cacheKey)
        this.packageCache.set(cacheKey, cached)
        return { data: cached.data, appearance: cached.appearance }
      }
      const stampsMatch = (await Promise.all(cached.fileStamps.map(async (stamp) => {
        try {
          const st = await lstat(join(directory, stamp.path))
          return st.isFile() && !st.isSymbolicLink() && st.mtimeMs === stamp.mtimeMs && st.size === stamp.size
        } catch {
          return false
        }
      }))).every(Boolean)
      if (stampsMatch) {
        this.packageCache.delete(cacheKey)
        this.packageCache.set(cacheKey, cached)
        return { data: cached.data, appearance: cached.appearance }
      }
    }
    const raw = object(JSON.parse(await readFile(manifestPath, 'utf8')))
    if (!Array.isArray(raw.files)) throw new Error('pet: corrupt asset package')
    const files = raw.files.map((item) => {
      const row = object(item), path = safePath(text(row.path, 512)), checksum = text(row.digest)
      if (typeof row.bytes !== 'number' || !Number.isSafeInteger(row.bytes) || row.bytes < 1 || row.bytes > this.limits.maxAssetBytes) throw new Error('pet: asset byte limit')
      return { path, digest: checksum, bytes: row.bytes }
    })
    if (files.length > this.limits.maxAppearanceActions || files.reduce((sum, file) => sum + file.bytes, 0) > this.limits.maxTotalAssetBytes) throw new Error('pet: asset total byte limit')
    if (id === 'dsh-pet-original' && version === 'c253868-1') {
      const trusted = (await this.builtin()).data
      if (JSON.stringify({ manifest: raw.manifest, files }) !== JSON.stringify(trusted)) throw new Error('pet: builtin package manifest mismatch')
    }
    const appearance = this.validate(raw.manifest, directory, verifyFiles)
    if (appearance.id !== id || appearance.version !== version || appearance.actions.some(action => !files.some(file => file.path === action.file))) throw new Error('pet: corrupt asset identity')
    const fileStamps: { readonly path: string; readonly mtimeMs: number; readonly size: number }[] = []
    if (verifyFiles) {
      const VERIFY_BATCH = 16
      for (let offset = 0; offset < files.length; offset += VERIFY_BATCH) {
        const batch = files.slice(offset, offset + VERIFY_BATCH)
        const verified = await Promise.all(batch.map(async (file) => {
          const filePath = join(directory, file.path)
          const [fileStat, buffer] = await Promise.all([lstat(filePath), readFile(filePath)])
          if (buffer.length !== file.bytes || digest(buffer) !== file.digest) throw new Error('pet: asset digest mismatch')
          return { path: file.path, mtimeMs: fileStat.mtimeMs, size: fileStat.size }
        }))
        fileStamps.push(...verified)
      }
    } else if (cached !== undefined && cached.fileStamps.length === files.length) {
      fileStamps.push(...cached.fileStamps)
    }
    const result = { data: { manifest: raw.manifest, files }, appearance }
    if (fileStamps.length === files.length) {
      if (this.packageCache.size >= 16) {
        const oldest = this.packageCache.keys().next().value
        if (oldest !== undefined) this.packageCache.delete(oldest)
      }
      this.packageCache.set(cacheKey, { mtimeMs: info.mtimeMs, size: info.size, fileStamps, ...result })
    }
    return result
  }
  /**
   * Load and validate every recorded file of an installed appearance.
   * @param id 形象身份。
   * @param version 形象版本。
   * @returns 校验真实文件及摘要后的目录。
   */
  async load(id: string, version: string): Promise<ValidatedAppearance> { return (await this.package(id, version)).appearance }
  /**
   * 仅为安装前预算检查解析声明；不读写素材，也不代表文件或媒体已通过实际准入。
   * @param manifestJson 形象声明JSON。 @param files 提供的相对路径集合。
   * @returns 只供预检使用的候选目录；install仍须校验内容和真实文件。
   * @param files Files included in the candidate import.
   */
  preview(manifestJson: string, files: readonly PetImportFile[]): ValidatedAppearance {
    if (Buffer.byteLength(manifestJson) > this.limits.maxManifestBytes || files.length === 0 || files.length > this.limits.maxAppearanceActions) throw new Error('pet: manifest or file limit')
    const manifest: unknown = JSON.parse(manifestJson), input = object(manifest)
    const root = this.directory(text(input.id), text(input.version))
    const paths = new Set(files.map(file => safePath(file.path)))
    if (paths.size !== files.length || paths.has('.package.json')) throw new Error('pet: duplicate or reserved asset path')
    const appearance = resolveAppearance(manifest, { root, resolveFile: path => paths.has(path) ? join(root, path) : undefined })
    if (appearance.actions.length > this.limits.maxAppearanceActions) throw new Error('pet: action limit')
    for (const action of appearance.actions) text(action.name)
    return appearance
  }
  /**
   * 安装不可变素材包；由PetStore文件锁串行控制总预算。
   * @param manifestJson 形象声明JSON。 @param files 相对路径和base64内容。 @param signal 提交素材目录前取消。
   * @returns 已准入目录，媒体解码仍归renderer确认。
   * @param files Files included in the candidate import.
   * @param signal Cancellation signal for the owning request or subscription.
   */
  async install(manifestJson: string, files: PetImportFile[], signal: AbortSignal): Promise<ValidatedAppearance> {
    signal.throwIfAborted()
    if (Buffer.byteLength(manifestJson) > this.limits.maxManifestBytes || files.length === 0 || files.length > this.limits.maxAppearanceActions) throw new Error('pet: manifest or file limit')
    const manifest: unknown = JSON.parse(manifestJson), raw = object(manifest), id = text(raw.id), version = text(raw.version)
    const names = new Set<string>(), decoded = files.map((file) => {
      const path = safePath(file.path)
      if (path === '.package.json' || names.has(path)) throw new Error('pet: duplicate or reserved asset path')
      names.add(path)
      if (file.dataBase64.length > Math.ceil(this.limits.maxAssetBytes / 3) * 4 || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u.test(file.dataBase64)) throw new Error('pet: asset byte limit or invalid base64')
      const bytes = Buffer.from(file.dataBase64, 'base64')
      if (!bytes.length || bytes.length > this.limits.maxAssetBytes || bytes.toString('base64') !== file.dataBase64) throw new Error('pet: asset byte limit or invalid base64')
      return { path, bytes, digest: digest(bytes) }
    })
    const total = decoded.reduce((sum, file) => sum + file.bytes.length, 0)
    if (total > this.limits.maxTotalAssetBytes) throw new Error('pet: asset total byte limit')
    await mkdir(this.root, { recursive: true, mode: 0o700 })
    await this.recoverStaging(signal)
    const target = this.directory(id, version)
    let existing: { data: PackageData; appearance: ValidatedAppearance } | undefined
    try { existing = await this.package(id, version) } catch (error) { if (!(typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT')) throw error }
    if (existing) {
      if (JSON.stringify(existing.data.manifest) !== JSON.stringify(manifest) || existing.data.files.length !== decoded.length || decoded.some(file => !existing.data.files.some(row => row.path === file.path && row.digest === file.digest))) throw new Error('pet: immutable appearance version already exists')
      return existing.appearance
    }
    let used = 0
    for (const entry of await readdir(this.root, { withFileTypes: true })) {
      if (!entry.isDirectory() || !/^[0-9a-f]{64}$/u.test(entry.name)) throw new Error('pet: unexpected asset directory')
      const metadata = object(JSON.parse(await readFile(join(this.root, entry.name, '.package.json'), 'utf8')))
      if (!Array.isArray(metadata.files)) throw new Error('pet: corrupt asset package')
      for (const item of metadata.files) { const row = object(item); if (typeof row.bytes !== 'number' || !Number.isSafeInteger(row.bytes) || row.bytes < 1) throw new Error('pet: corrupt asset size'); used += row.bytes }
    }
    if (used + total > this.limits.maxTotalAssetBytes) throw new Error('pet: installed asset total byte limit')
    const staging = join(this.root, `.import-${randomUUID()}`)
    await mkdir(staging, { mode: 0o700 })
    try {
      for (const file of decoded) { signal.throwIfAborted(); const path = join(staging, file.path); await mkdir(dirname(path), { recursive: true, mode: 0o700 }); await writeFile(path, file.bytes, { flag: 'wx', mode: 0o600 }) }
      const candidate = this.validate(manifest, staging)
      if (candidate.actions.some(action => !names.has(action.file)) || candidate.actions.length !== decoded.length) throw new Error('pet: missing or extra appearance asset')
      await writeFile(join(staging, '.package.json'), JSON.stringify({ manifest, files: decoded.map(file => ({ path: file.path, digest: file.digest, bytes: file.bytes.length })) }), { flag: 'wx', mode: 0o600 })
      signal.throwIfAborted()
      await rename(staging, target)
    } finally {
      // staging由本次调用创建，绝对路径固定在受控root内；不清理任何已有包。
      if (dirname(staging) !== this.root || !staging.includes('.import-')) throw new Error('pet: invalid staging cleanup')
      await rm(staging, { recursive: true, force: true })
    }
    return this.load(id, version)
  }
  /** Read the fixed distributable declaration; client input never controls the source path. */
  private async builtin(): Promise<{ root: string; data: PackageData }> {
    const root = fileURLToPath(new URL('../assets/dsh-pet/', import.meta.url))
    const declaration = await readFile(join(root, 'manifest.json'))
    if (digest(declaration) !== '5049fe5face7e7357dcd7c3e69b426732636eb1a33a31fb581e01cdc13266bb8') throw new Error('pet: builtin manifest digest mismatch')
    const data = object(JSON.parse(declaration.toString('utf8')))
    if (!Array.isArray(data.files)) throw new Error('pet: invalid builtin manifest')
    const files = data.files.map((item) => {
      const row = object(item), path = safePath(text(row.path, 512)), checksum = text(row.digest)
      if (typeof row.bytes !== 'number' || !Number.isSafeInteger(row.bytes) || row.bytes < 1 || row.bytes > this.limits.maxAssetBytes || !/^[0-9a-f]{64}$/u.test(checksum)) throw new Error('pet: invalid builtin asset')
      return { path, digest: checksum, bytes: row.bytes }
    })
    if (files.length !== 115 || files.length > this.limits.maxAppearanceActions || new Set(files.map(file => file.path)).size !== files.length) throw new Error('pet: invalid builtin file count')
    return { root, data: { manifest: data.manifest, files } }
  }
  /**
   * Read the validated metadata of the packaged built-in appearance.
   * @returns Fixed builtin declaration for budget validation, with no video data.
   */
  async previewBuiltin(): Promise<ValidatedAppearance> {
    const { data } = await this.builtin()
    return this.preview(JSON.stringify(data.manifest), data.files.map(file => ({ path: file.path, dataBase64: '' })))
  }
  /**
   * Install one verified file at a time into a new immutable package.
   * @param signal Cancellation signal for the owning request or subscription.
   * @returns The validated package for the built-in standing appearance.
   */
  async installBuiltin(signal: AbortSignal): Promise<ValidatedAppearance> {
    signal.throwIfAborted()
    const { root, data } = await this.builtin(), raw = object(data.manifest), id = text(raw.id), version = text(raw.version)
    const total = data.files.reduce((sum, file) => sum + file.bytes, 0)
    if (total > this.limits.maxTotalAssetBytes) throw new Error('pet: asset total byte limit')
    await mkdir(this.root, { recursive: true, mode: 0o700 })
    await this.recoverStaging(signal)
    const target = this.directory(id, version)
    let existing: { data: PackageData; appearance: ValidatedAppearance } | undefined
    try { existing = await this.package(id, version) } catch (error) {
      const isOutdatedBuiltin = error instanceof Error && error.message === 'pet: builtin package manifest mismatch'
      if (isOutdatedBuiltin) {
        await rm(target, { recursive: true, force: true })
      } else if (!(typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT')) {
        throw error
      }
    }
    if (existing) {
      if (JSON.stringify(existing.data) === JSON.stringify(data)) return existing.appearance
      await rm(target, { recursive: true, force: true })
    }
    let used = 0
    for (const entry of await readdir(this.root, { withFileTypes: true })) {
      if (!entry.isDirectory() || !/^[0-9a-f]{64}$/u.test(entry.name)) throw new Error('pet: unexpected asset directory')
      const metadata = object(JSON.parse(await readFile(join(this.root, entry.name, '.package.json'), 'utf8')))
      if (!Array.isArray(metadata.files)) throw new Error('pet: corrupt asset package')
      for (const item of metadata.files) { const row = object(item); if (typeof row.bytes !== 'number' || !Number.isSafeInteger(row.bytes) || row.bytes < 1) throw new Error('pet: corrupt asset size'); used += row.bytes }
    }
    if (used + total > this.limits.maxTotalAssetBytes) throw new Error('pet: installed asset total byte limit')
    const staging = join(this.root, `.import-${randomUUID()}`)
    await mkdir(staging, { mode: 0o700 })
    try {
      for (const file of data.files) {
        signal.throwIfAborted()
        const source = join(root, file.path), info = await lstat(source)
        if (!info.isFile() || info.isSymbolicLink() || info.size !== file.bytes || relative(realpathSync(root), realpathSync(source)).startsWith(`..${sep}`)) throw new Error('pet: invalid builtin source')
        const destination = join(staging, file.path)
        await mkdir(dirname(destination), { recursive: true, mode: 0o700 })
        const hash = createHash('sha256')
        let size = 0
        const verifier = new Transform({ transform(chunk: Buffer, _encoding, callback) {
          size += chunk.length
          if (size > file.bytes) { callback(new Error('pet: builtin asset byte limit')); return }
          hash.update(chunk); callback(null, chunk)
        } })
        await pipeline(createReadStream(source), verifier, createWriteStream(destination, { flags: 'wx', mode: 0o600 }), { signal })
        if (size !== file.bytes || hash.digest('hex') !== file.digest) throw new Error('pet: builtin asset digest mismatch')
      }
      const candidate = this.validate(data.manifest, staging)
      if (candidate.actions.length !== data.files.length || candidate.actions.some(action => !data.files.some(file => file.path === action.file))) throw new Error('pet: builtin manifest mismatch')
      await writeFile(join(staging, '.package.json'), JSON.stringify(data), { flag: 'wx', mode: 0o600 })
      signal.throwIfAborted(); await rename(staging, target)
    } finally {
      if (dirname(staging) !== this.root || !staging.includes('.import-')) throw new Error('pet: invalid staging cleanup')
      await rm(staging, { recursive: true, force: true })
    }
    return this.load(id, version)
  }
  /**
   * Read one bounded action asset from the installed appearance package.
   * @param id 形象身份。
   * @param version 版本。
   * @param name 已准入动作名。
   * @param signal 读取取消。
   * @returns 带摘要的单个素材。
   */
  async asset(id: string, version: string, name: string, signal: AbortSignal): Promise<PetAsset> {
    signal.throwIfAborted()
    const { appearance, data } = await this.package(id, version, false), action = appearance.actions.find(row => row.name === name)
    if (!action) throw new Error('pet: unknown asset action')
    const path = this.checkedAssetPath(this.directory(id, version), action.file)
    if (path === undefined) throw new Error(`missing appearance asset: ${action.file}`)
    const bytes = await readFile(path); signal.throwIfAborted()
    const expected = data.files.find(file => file.path === action.file)
    if (!expected || bytes.length !== expected.bytes || digest(bytes) !== expected.digest) throw new Error('pet: asset digest mismatch')
    return { mime: action.mediaType, dataBase64: bytes.toString('base64'), digest: expected.digest }
  }
}
