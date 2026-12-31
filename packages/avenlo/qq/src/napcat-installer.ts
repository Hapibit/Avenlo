/**
 * Managed NapCat release resolution, mirror-rotated streaming download, per-hop SSRF/redirect
 * validation, ZIP inspection, extraction, and loopback token configuration pipeline.
 * Adapted from `xingzhu/dsh-dafeiyu-home/lib/napcat.mjs` & `lib/netguard.mjs` (MIT).
 *
 * @module packages/avenlo/qq/src/napcat-installer.ts
 */

import { randomBytes } from 'node:crypto'
import { lookup } from 'node:dns/promises'
import { appendFileSync, existsSync, mkdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { Readable } from 'node:stream'
import type { ReadableStream as NodeWebReadableStream } from 'node:stream/web'
import { extractZip, listZipEntries, streamToFileWithStallGuard, type RunExecFn } from './napcat-archive-io.ts'
import {
  computeFileSha256,
  listPinnedNapcatTags,
  lookupPinnedNapcatSha256,
  parseSha256ChecksumsFile,
  parseSha256Digest,
  PINNED_NAPCAT_SHA256,
  resolveRequiredNapcatSha256,
} from './napcat-digest.ts'
import {
  fetchSafeWithRedirects,
  parseContentRange,
  readHopTextBounded,
  resolveOutboundProxyUrl,
  validateInstallOutboundUrl,
} from './napcat-proxy.ts'
import {
  assertInside,
  chmodBestEffort,
  ensureNapcatTokens,
  findReleaseAsset,
  isPrimaryNapcatReleaseRepo,
  isSafeReleaseSegment,
  locateNapcatDir,
  NAPCAT_ASSETS,
  NAPCAT_DEFAULT_REPO,
  NAPCAT_MIRROR_DEFAULTS,
  NAPCAT_RELEASE_REPOS,
  NapCatInstallError,
  pickReleaseAsset,
  readJsonSafe,
  resolveDownloadUrl,
  safeVersionDirName,
  validateMirrorBaseUrl,
  validateZipMagic,
  writeJsonAtomic,
  type NapCatReleaseAsset,
} from './napcat-provisioner-helpers.ts'
import {
  assertSafeZipEntriesStrict,
  inspectZipCentralDirectory,
  verifyExtractedTreeSafe,
} from './napcat-zip-guard.ts'
import {
  errorMessageOf,
  isInside,
  isRecord,
  removeDirBestEffort,
  samePath,
  WINDOWS_DEVICE_PREFIX_RE,
  WINDOWS_RESERVED_DEVICE_RE,
} from './qq-shared-utils.ts'

export { extractZip, listZipEntries, streamToFileWithStallGuard, validateInstallOutboundUrl, type RunExecFn }

/** Progress callback payload emitted during NapCat installation. */
export interface NapCatInstallProgress {
  readonly stage: string
  readonly stageKey: string
  readonly percent: number
  readonly message: string
}

/** Normalized GitHub Release metadata for NapCatQQ. */
export interface NormalizedNapCatRelease {
  readonly repo: string
  readonly tag: string
  readonly version: string
  readonly assets: readonly NapCatReleaseAsset[]
}

/** Options for `runNapcatInstallPipeline`. */
export interface NapCatInstallPipelineInput {
  readonly managedRoot: string
  readonly manifestPath: string
  readonly platform: string
  readonly qqInstalled: boolean
  readonly fetchImpl: typeof fetch
  readonly usePinnedHttps?: boolean | undefined
  readonly resolveHostIps?: ((hostname: string) => Promise<readonly string[]>) | undefined
  readonly runExec: RunExecFn
  readonly now: () => number
  readonly report: (stageKey: string, percent: number, message: string) => void
  readonly mirrorBase?: string | undefined
  readonly asset?: string | undefined
  readonly assetUrl?: string | undefined
  readonly expectedSha256?: string | undefined
  readonly pinnedDigests?: Readonly<Record<string, string>> | undefined
  readonly signal?: AbortSignal | undefined
  readonly release?: unknown
  readonly releaseTimeoutMs?: number | undefined
  readonly webuiPortStart?: number | undefined
  readonly onebotPortStart?: number | undefined
  readonly minZipBytes?: number | undefined
  readonly stallMs?: number | undefined
}

const DEFAULT_RELEASE_ATTEMPT_TIMEOUT_MS = 12_000
const MAX_RELEASE_BODY_BYTES = 512 * 1024
const MAX_SHA256_SIDECAR_BYTES = 64 * 1024
const MISSING_SHA256_MESSAGE = '当前远程安装包缺少安全校验摘要，已暂停安装以保障安全。请稍后重试、升级 Avenlo，或改用本地 .zip 安装包导入。'

function removeFileBestEffort(filePath: string): boolean {
  try { rmSync(filePath, { force: true }); return true } catch { return false }
}

function parseJsonOrNull(text: string): unknown {
  try { return JSON.parse(text) } catch { return null }
}

function defaultResolveHostIps(hostname: string): Promise<readonly string[]> {
  return lookup(hostname, { all: true, order: 'verbatim' }).then(records => records.map(r => r.address))
}

function makeAttemptSignal(timeoutMs: number, parent?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(Math.max(50, timeoutMs))
  return parent ? AbortSignal.any([parent, timeout]) : timeout
}

function normalizeMirrorKey(raw: string): string {
  return raw.trim().replace(/\/+$/u, '')
}

function buildMirrorList(normalizedMirror: string): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const candidate of [...(normalizedMirror ? [normalizedMirror] : []), ...NAPCAT_MIRROR_DEFAULTS]) {
    const key = normalizeMirrorKey(candidate)
    if (seen.has(key)) continue
    seen.add(key)
    out.push(key)
  }
  return out
}

function inferRepoFromDownloadUrl(rawUrl: string | undefined): string {
  if (!rawUrl) return ''
  const match = /^https:\/\/github\.com\/([a-z0-9._-]+\/[a-z0-9._-]+)\/releases\/download\//iu.exec(rawUrl.trim())
  return match?.[1] ?? ''
}

function normalizeRelease(
  value: unknown,
  fallbackRepo: string = NAPCAT_DEFAULT_REPO,
  opts?: { readonly forceRepo?: boolean | undefined; readonly trustApiDigest?: boolean | undefined },
): NormalizedNapCatRelease {
  const raw = isRecord(value) ? value : {}
  const tag = typeof raw.tag_name === 'string' ? raw.tag_name : (typeof raw.tag === 'string' ? raw.tag : '')
  if (!tag || !isSafeReleaseSegment(tag)) {
    throw new NapCatInstallError('INVALID_DOWNLOAD_TARGET: release metadata missing valid tag', {
      stage: 'resolve',
      code: 'INVALID_DOWNLOAD_TARGET',
    })
  }
  const rawAssets = Array.isArray(raw.assets) ? (raw.assets as readonly unknown[]) : []
  let inferredRepo = typeof raw.repo === 'string' && raw.repo.trim() ? raw.repo.trim() : ''
  if (!inferredRepo) {
    for (const item of rawAssets) {
      if (!isRecord(item) || typeof item.name !== 'string') continue
      const dlUrl = typeof item.browser_download_url === 'string' ? item.browser_download_url : undefined
      inferredRepo = inferRepoFromDownloadUrl(dlUrl)
      if (inferredRepo) break
    }
  }
  const resolvedRepo = opts?.forceRepo ? fallbackRepo : (inferredRepo || fallbackRepo)
  const allowApiDigest = (opts?.trustApiDigest ?? true) && isPrimaryNapcatReleaseRepo(resolvedRepo)
  const assets: NapCatReleaseAsset[] = []
  for (const item of rawAssets) {
    if (!isRecord(item) || typeof item.name !== 'string') continue
    const dlUrl = typeof item.browser_download_url === 'string' ? item.browser_download_url : undefined
    const assetUrlRepo = inferRepoFromDownloadUrl(dlUrl)
    const parsedDigest = parseSha256Digest(item.digest)
    const canTrustDigest = allowApiDigest && (!assetUrlRepo || isPrimaryNapcatReleaseRepo(assetUrlRepo))
    assets.push({
      name: item.name,
      size: typeof item.size === 'number' ? item.size : undefined,
      browser_download_url: dlUrl,
      url: typeof item.url === 'string' ? item.url : undefined,
      digest: canTrustDigest && parsedDigest ? `sha256:${parsedDigest}` : undefined,
    })
  }
  return { repo: resolvedRepo, tag, version: tag.replace(/^v/iu, ''), assets }
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
}

function decodeValidTag(rawTag: string): string | null {
  if (rawTag.includes('%2e') || rawTag.includes('%2E') || rawTag.includes('..')) return null
  let decoded: string
  try { decoded = decodeURIComponent(rawTag) } catch { return null }
  return isSafeReleaseSegment(decoded) ? decoded : null
}

function extractTagFromUrl(rawUrl: string, repo: string): string | null {
  const match = new RegExp(`/${escapeRegExp(repo)}/releases/tag/([^/?#]+)`, 'iu').exec(rawUrl)
  return match?.[1] ? decodeValidTag(match[1]) : null
}

function isRepoReleasesRootUrl(rawUrl: string, repo: string): boolean {
  return new RegExp(`/${escapeRegExp(repo)}/releases/?(?:$|[?#])`, 'iu').test(rawUrl)
}

function extractTagFromHtml(html: string, repo: string): string | null {
  const match = new RegExp(`/${escapeRegExp(repo)}/releases/tag/([^"'/?#<>\\s]+)`, 'iu').exec(html)
  return match?.[1] ? decodeValidTag(match[1]) : null
}

function buildSyntheticRelease(
  repo: string,
  tag: string,
  opts?: {
    readonly pinnedDigests?: Readonly<Record<string, string>> | undefined
    readonly wantedAsset?: string | undefined
    readonly sidecarDigest?: string | null | undefined
    readonly allowDigestlessAsset?: boolean | undefined
  },
): NormalizedNapCatRelease | null {
  const pinnedDigests = opts?.pinnedDigests ?? PINNED_NAPCAT_SHA256
  const dlPrefix = `https://github.com/${repo}/releases/download/${encodeURIComponent(tag)}`
  const assets: Array<{ name: string; size: number; browser_download_url: string; digest?: string }> = []
  const candidates = new Set<string>(Object.values(NAPCAT_ASSETS))
  if (opts?.wantedAsset) candidates.add(opts.wantedAsset)
  for (const name of candidates) {
    const pinned = lookupPinnedNapcatSha256(repo, tag, name, pinnedDigests)
    const sidecar = name === opts?.wantedAsset && opts.sidecarDigest ? parseSha256Digest(opts.sidecarDigest) : null
    const digest = pinned ?? sidecar
    if (digest) {
      assets.push({
        name,
        size: 0,
        browser_download_url: `${dlPrefix}/${encodeURIComponent(name)}`,
        digest: `sha256:${digest}`,
      })
    } else if (opts?.allowDigestlessAsset && name === opts.wantedAsset) {
      assets.push({
        name,
        size: 0,
        browser_download_url: `${dlPrefix}/${encodeURIComponent(name)}`,
      })
    }
  }
  if (assets.length === 0) return null
  return normalizeRelease({ repo, tag_name: tag, assets }, repo)
}

interface ReleaseFetchContext {
  readonly fetchImpl: typeof fetch
  readonly usePinnedHttps: boolean
  readonly resolveHostIps: (hostname: string) => Promise<readonly string[]>
  readonly releaseTimeoutMs: number
  readonly pinnedDigests: Readonly<Record<string, string>>
  readonly expectedSha256?: string | undefined
  readonly mirrors: readonly string[]
  readonly signal?: AbortSignal | undefined
}

interface RepoReleaseAttempt {
  readonly release?: NormalizedNapCatRelease
  readonly httpStatus?: number
  readonly error?: unknown
  readonly repoHasNoRelease?: boolean
}

async function fetchReleaseSidecarSha256(
  repo: string,
  tag: string,
  wantedAsset: string,
  ctx: ReleaseFetchContext,
): Promise<string | null> {
  if (!isPrimaryNapcatReleaseRepo(repo)) return null
  const sidecarNames = [`${wantedAsset}.sha256`, 'SHA256SUMS', 'SHA256SUMS.txt']
  const baseMirrors = ['', ...ctx.mirrors.filter(m => m && new URL(m).hostname.toLowerCase() !== 'github.com')]
  for (const sidecarName of sidecarNames) {
    for (const mirror of baseMirrors) {
      if (ctx.signal?.aborted) {
        throw new NapCatInstallError('用户取消了安装', { stage: 'resolve', code: 'INSTALL_CANCELLED' })
      }
      const url = mirror
        ? resolveDownloadUrl({ mirrorBase: mirror, tag, assetName: sidecarName, repo })
        : `https://github.com/${repo}/releases/download/${encodeURIComponent(tag)}/${encodeURIComponent(sidecarName)}`
      const attemptSignal = makeAttemptSignal(ctx.releaseTimeoutMs, ctx.signal)
      try {
        const res = await fetchSafeWithRedirects({
          url,
          headers: { accept: 'text/plain', 'user-agent': 'avenlo-qq' },
          signal: attemptSignal,
          fetchImpl: ctx.fetchImpl,
          usePinnedHttps: ctx.usePinnedHttps,
          resolveHostIps: ctx.resolveHostIps,
          stage: 'resolve',
        })
        if (res.status < 200 || res.status >= 300 || res.contentLength > MAX_SHA256_SIDECAR_BYTES) {
          await res.drain()
          continue
        }
        const body = await readHopTextBounded(res, MAX_SHA256_SIDECAR_BYTES, attemptSignal)
        const parsed = parseSha256ChecksumsFile(body, wantedAsset)
        if (parsed) return parsed
      } catch (err) {
        if (ctx.signal?.aborted) {
          throw new NapCatInstallError('用户取消了安装', { stage: 'resolve', code: 'INSTALL_CANCELLED', cause: err })
        }
      }
    }
  }
  return null
}

async function syntheticAttemptForTag(
  repo: string,
  tag: string,
  wantedAsset: string,
  ctx: ReleaseFetchContext,
): Promise<RepoReleaseAttempt> {
  const hasExplicit = ctx.expectedSha256 !== undefined
  const validExplicit = hasExplicit ? parseSha256Digest(ctx.expectedSha256) : null
  if (hasExplicit && !validExplicit) {
    return {
      error: new NapCatInstallError(
        '提供的 expectedSha256 格式无效（需为 64 位十六进制 SHA-256 摘要），拒绝安装',
        { stage: 'resolve', code: 'INVALID_SHA256_DIGEST' },
      ),
    }
  }
  const pinned = lookupPinnedNapcatSha256(repo, tag, wantedAsset, ctx.pinnedDigests)
  const sidecarDigest = !validExplicit && !pinned
    ? await fetchReleaseSidecarSha256(repo, tag, wantedAsset, ctx)
    : null
  const synthetic = buildSyntheticRelease(repo, tag, {
    pinnedDigests: ctx.pinnedDigests,
    wantedAsset,
    sidecarDigest,
    allowDigestlessAsset: Boolean(validExplicit),
  })
  if (synthetic && findReleaseAsset(synthetic.assets, wantedAsset)) return { release: synthetic }
  return { error: new NapCatInstallError(MISSING_SHA256_MESSAGE, { stage: 'resolve', code: 'MISSING_SHA256_DIGEST' }) }
}

async function fetchReleaseViaPage(
  pageUrl: string,
  repo: string,
  wantedAsset: string,
  ctx: ReleaseFetchContext,
): Promise<RepoReleaseAttempt> {
  const attemptSignal = makeAttemptSignal(ctx.releaseTimeoutMs, ctx.signal)
  try {
    const res = await fetchSafeWithRedirects({
      url: pageUrl,
      headers: { 'user-agent': 'avenlo-qq' },
      signal: attemptSignal,
      fetchImpl: ctx.fetchImpl,
      usePinnedHttps: ctx.usePinnedHttps,
      resolveHostIps: ctx.resolveHostIps,
      stage: 'resolve',
      onRedirectUrl: (nextUrl) => {
        const tag = extractTagFromUrl(nextUrl, repo)
        if (tag) return { kind: 'tag', tag }
        return isRepoReleasesRootUrl(nextUrl, repo) ? { kind: 'no-release' } : null
      },
    })
    if (res.earlyRedirect?.kind === 'no-release') return { httpStatus: 404, repoHasNoRelease: true }
    if (res.earlyRedirect?.kind === 'tag') {
      return await syntheticAttemptForTag(repo, res.earlyRedirect.tag, wantedAsset, ctx)
    }
    if (res.status < 200 || res.status >= 300) { await res.drain(); return { httpStatus: res.status } }
    const fromFinalUrl = extractTagFromUrl(res.finalUrl, repo)
    if (fromFinalUrl) {
      await res.drain()
      return await syntheticAttemptForTag(repo, fromFinalUrl, wantedAsset, ctx)
    }
    const body = await readHopTextBounded(res, MAX_RELEASE_BODY_BYTES, attemptSignal)
    const trimmed = body.trim()
    if (trimmed.startsWith('{')) {
      const parsedJson = parseJsonOrNull(trimmed)
      if (isRecord(parsedJson) && (typeof parsedJson.tag_name === 'string' || typeof parsedJson.tag === 'string')) {
        const normalized = normalizeRelease(parsedJson, repo, { forceRepo: true, trustApiDigest: false })
        if (findReleaseAsset(normalized.assets, wantedAsset)) return { release: normalized }
        return { httpStatus: 404, repoHasNoRelease: true, error: new Error(`release ${normalized.tag} lacks Windows asset`) }
      }
    }
    const fromHtml = extractTagFromHtml(body, repo)
    if (fromHtml) return await syntheticAttemptForTag(repo, fromHtml, wantedAsset, ctx)
    if (isRepoReleasesRootUrl(res.finalUrl, repo)) return { httpStatus: 404, repoHasNoRelease: true }
    return { httpStatus: 404 }
  } catch (err) {
    if (ctx.signal?.aborted) throw new NapCatInstallError('用户取消了安装', { stage: 'resolve', code: 'INSTALL_CANCELLED', cause: err })
    return { error: err }
  }
}

async function fetchReleaseForRepo(
  repo: string,
  wantedAsset: string,
  mirrors: readonly string[],
  ctx: ReleaseFetchContext,
): Promise<RepoReleaseAttempt> {
  let lastStatus = 0
  let lastError: unknown = null

  const apiSignal = makeAttemptSignal(ctx.releaseTimeoutMs, ctx.signal)
  try {
    const res = await fetchSafeWithRedirects({
      url: `https://api.github.com/repos/${repo}/releases/latest`,
      headers: { accept: 'application/vnd.github+json', 'user-agent': 'avenlo-qq' },
      signal: apiSignal,
      fetchImpl: ctx.fetchImpl,
      usePinnedHttps: ctx.usePinnedHttps,
      resolveHostIps: ctx.resolveHostIps,
      stage: 'resolve',
    })
    if (res.status >= 200 && res.status < 300) {
      const body = await readHopTextBounded(res, MAX_RELEASE_BODY_BYTES, apiSignal)
      const normalized = normalizeRelease(JSON.parse(body), repo, {
        forceRepo: true,
        trustApiDigest: isPrimaryNapcatReleaseRepo(repo),
      })
      const picked = findReleaseAsset(normalized.assets, wantedAsset)
      if (!picked) return { httpStatus: 404, error: new Error(`release ${normalized.tag} lacks Windows asset`) }
      const hasDigest = Boolean(
        picked.digest
        || ctx.expectedSha256 !== undefined
        || lookupPinnedNapcatSha256(repo, normalized.tag, picked.name, ctx.pinnedDigests),
      )
      if (hasDigest) return { release: normalized }
      if (isPrimaryNapcatReleaseRepo(repo)) {
        const sidecar = await fetchReleaseSidecarSha256(repo, normalized.tag, picked.name, ctx)
        if (sidecar) {
          const assets = normalized.assets.map(a => a.name === picked.name ? { ...a, digest: `sha256:${sidecar}` } : a)
          return { release: { ...normalized, assets } }
        }
      }
      return { error: new NapCatInstallError(MISSING_SHA256_MESSAGE, { stage: 'resolve', code: 'MISSING_SHA256_DIGEST' }) }
    }
    await res.drain()
    if (res.status === 404) return { httpStatus: 404 }
    lastStatus = res.status
  } catch (err) {
    if (ctx.signal?.aborted) {
      throw new NapCatInstallError('用户取消了安装', { stage: 'resolve', code: 'INSTALL_CANCELLED', cause: err })
    }
    lastError = err
  }

  const directAttempt = await fetchReleaseViaPage(`https://github.com/${repo}/releases/latest`, repo, wantedAsset, ctx)
  if (directAttempt.release || directAttempt.repoHasNoRelease) return directAttempt
  if (directAttempt.httpStatus) lastStatus = directAttempt.httpStatus
  if (directAttempt.error) lastError = directAttempt.error

  for (const mirror of mirrors) {
    if (!mirror) continue
    if (ctx.signal?.aborted) throw new NapCatInstallError('用户取消了安装', { stage: 'resolve', code: 'INSTALL_CANCELLED' })
    const parsedMirror = new URL(mirror)
    if (parsedMirror.hostname.toLowerCase() === 'github.com') continue
    const isEmbeddedGithub = parsedMirror.pathname.toLowerCase() === '/https://github.com'
    const mirrorPageUrl = isEmbeddedGithub
      ? `${mirror}/${repo}/releases/latest`
      : `${mirror}/https://github.com/${repo}/releases/latest`
    const attempt = await fetchReleaseViaPage(mirrorPageUrl, repo, wantedAsset, ctx)
    if (attempt.release || attempt.repoHasNoRelease) return attempt
    if (attempt.httpStatus) lastStatus = attempt.httpStatus
    if (attempt.error) lastError = attempt.error
  }
  return { httpStatus: lastStatus, error: lastError }
}

async function fetchLatestRelease(
  wantedAsset: string,
  mirrors: readonly string[],
  ctx: ReleaseFetchContext,
  report?: (stageKey: string, percent: number, message: string) => void,
): Promise<NormalizedNapCatRelease> {
  let lastStatus = 0
  let lastError: unknown = null
  let missingDigestErr: NapCatInstallError | null = null
  for (const [i, repo] of NAPCAT_RELEASE_REPOS.entries()) {
    if (ctx.signal?.aborted) throw new NapCatInstallError('用户取消了安装', { stage: 'resolve', code: 'INSTALL_CANCELLED' })
    if (i > 0) report?.('resolve', 7, `主仓库不可用，正在切换到备用镜像源 ${repo}…`)
    const attempt = await fetchReleaseForRepo(repo, wantedAsset, mirrors, ctx)
    if (attempt.release) return attempt.release
    if (attempt.httpStatus) lastStatus = attempt.httpStatus
    if (attempt.error) {
      lastError = attempt.error
      if (attempt.error instanceof NapCatInstallError && attempt.error.code === 'MISSING_SHA256_DIGEST') {
        missingDigestErr = attempt.error
      }
    }
  }
  if (missingDigestErr) {
    if (ctx.expectedSha256 === undefined) {
      for (const repo of NAPCAT_RELEASE_REPOS) {
        for (const tag of listPinnedNapcatTags(repo, wantedAsset, ctx.pinnedDigests)) {
          const fallback = await syntheticAttemptForTag(repo, tag, wantedAsset, ctx)
          if (fallback.release) {
            report?.('resolve', 8, `最新版本暂无安全校验摘要，正在回退至已校验版本 ${tag}…`)
            return fallback.release
          }
        }
      }
    }
    throw missingDigestErr
  }
  const detail = lastStatus > 0 ? `HTTP ${lastStatus}` : errorMessageOf(lastError)
  throw new NapCatInstallError(`获取 NapCat 版本失败（${detail}），请检查网络或配置下载镜像`, {
    stage: 'resolve',
    code: 'RELEASE_UNAVAILABLE',
    httpStatus: lastStatus,
    cause: lastError ?? undefined,
  })
}

const MIN_RESUME_BYTES = 65_536
const MAX_RESUME_ATTEMPTS = 2
const DEFAULT_DOWNLOAD_STALL_MS = 45_000

function existingPartSize(filePath: string): number {
  try { return existsSync(filePath) ? statSync(filePath).size : 0 } catch { return 0 }
}

async function downloadOnce(
  url: string,
  destFile: string,
  opts: {
    readonly fetchImpl: typeof fetch
    readonly usePinnedHttps: boolean
    readonly proxyUrl?: string | null | undefined
    readonly resolveHostIps: (hostname: string) => Promise<readonly string[]>
    readonly expectedSize: number
    readonly signal?: AbortSignal | undefined
    readonly stallMs: number
    readonly resumeFromBytes: number
    readonly onProgress: (rx: number, total: number) => void
  },
): Promise<void> {
  const controller = new AbortController()
  const state: { stalled: boolean; timer: ReturnType<typeof setTimeout> | null } = { stalled: false, timer: null }
  const resetStall = (): void => {
    if (state.timer !== null) clearTimeout(state.timer)
    state.timer = setTimeout(() => { state.stalled = true; controller.abort() }, opts.stallMs)
  }
  const signal = opts.signal ? AbortSignal.any([opts.signal, controller.signal]) : controller.signal
  const headers: Record<string, string> = { accept: 'application/octet-stream', 'user-agent': 'avenlo-qq' }
  if (opts.resumeFromBytes > 0) headers.range = `bytes=${opts.resumeFromBytes}-`
  try {
    const res = await fetchSafeWithRedirects({
      url,
      headers,
      signal,
      fetchImpl: opts.fetchImpl,
      usePinnedHttps: opts.usePinnedHttps,
      proxyUrl: opts.proxyUrl,
      resolveHostIps: opts.resolveHostIps,
      stage: 'download',
      onBeforeHop: resetStall,
      requireLocationOnRedirect: true,
    })
    if (res.status < 200 || res.status >= 300) {
      await res.drain()
      throw new NapCatInstallError(`HTTP ${res.status}`, {
        stage: 'download',
        code: 'DOWNLOAD_FAILED',
        httpStatus: res.status,
        url: res.finalUrl,
      })
    }
    const parsedRange = res.status === 206 ? parseContentRange(res.contentRange) : null
    const append = opts.resumeFromBytes > 0 && parsedRange !== null && parsedRange.start === opts.resumeFromBytes
    const initialBytes = append ? opts.resumeFromBytes : 0
    const total = (parsedRange && parsedRange.total > 0 ? parsedRange.total : 0)
      || (append && res.contentLength > 0 ? initialBytes + res.contentLength : res.contentLength)
      || opts.expectedSize
    if (res.incoming) {
      const onAbort = (): void => { res.incoming?.destroy(signal.reason instanceof Error ? signal.reason : new Error('Aborted')) }
      signal.addEventListener('abort', onAbort, { once: true })
      try {
        await streamToFileWithStallGuard(
          res.incoming as AsyncIterable<Buffer>,
          destFile,
          total,
          initialBytes,
          append,
          resetStall,
          opts.onProgress,
        )
      } finally {
        signal.removeEventListener('abort', onAbort)
      }
      return
    }
    if (!res.webRes) return
    if (!res.webRes.body) {
      const buf = Buffer.from(await res.webRes.arrayBuffer())
      if (append) appendFileSync(destFile, buf)
      else writeFileSync(destFile, buf)
      opts.onProgress(initialBytes + buf.length, total || initialBytes + buf.length)
      return
    }
    const webStream = Readable.fromWeb(res.webRes.body as NodeWebReadableStream) as AsyncIterable<Buffer | Uint8Array>
    await streamToFileWithStallGuard(webStream, destFile, total, initialBytes, append, resetStall, opts.onProgress)
  } catch (err) {
    if (opts.signal?.aborted) {
      throw new NapCatInstallError('用户取消了安装', { stage: 'download', code: 'INSTALL_CANCELLED', cause: err })
    }
    if (err instanceof NapCatInstallError) throw err
    const msg = state.stalled
      ? `下载卡住超过 ${Math.round(opts.stallMs / 1000)} 秒`
      : `下载中断：${errorMessageOf(err)}`
    throw new NapCatInstallError(msg, { stage: 'download', code: 'DOWNLOAD_FAILED', url, cause: err })
  } finally {
    if (state.timer !== null) clearTimeout(state.timer)
  }
}

async function downloadToFile(
  url: string,
  destFile: string,
  opts: {
    readonly fetchImpl: typeof fetch
    readonly usePinnedHttps: boolean
    readonly proxyUrl?: string | null | undefined
    readonly resolveHostIps: (hostname: string) => Promise<readonly string[]>
    readonly expectedSize: number
    readonly signal?: AbortSignal | undefined
    readonly stallMs: number
    readonly onProgress: (rx: number, total: number) => void
    readonly onResume?: ((fromBytes: number, attempt: number) => void) | undefined
  },
): Promise<void> {
  let resumeFromBytes = 0
  for (let attempt = 0; attempt <= MAX_RESUME_ATTEMPTS; attempt += 1) {
    try {
      await downloadOnce(url, destFile, { ...opts, resumeFromBytes })
      return
    } catch (err) {
      if (opts.signal?.aborted) throw err
      if (err instanceof NapCatInstallError && (err.code === 'SSRF_BLOCKED' || err.httpStatus >= 400)) throw err
      const saved = existingPartSize(destFile)
      if (attempt < MAX_RESUME_ATTEMPTS && saved >= MIN_RESUME_BYTES) {
        resumeFromBytes = saved
        opts.onResume?.(saved, attempt + 1)
        continue
      }
      throw err
    }
  }
}

function assertSafeAssetName(rawName: string): string {
  const name = rawName.trim()
  if (
    !name || name === '.' || name === '..' || name.includes('/') || name.includes('\\')
    || /[\x00-\x1f\x7f]/u.test(name) || /^[a-z]:/iu.test(name)
    || WINDOWS_DEVICE_PREFIX_RE.test(name) || WINDOWS_RESERVED_DEVICE_RE.test(name)
  ) {
    throw new NapCatInstallError(`安装包文件名不安全，拒绝下载：${rawName}`, { stage: 'resolve', code: 'INVALID_ASSET_NAME' })
  }
  return name
}

/**
 * Execute the full NapCat download, validation, extraction, and loopback configuration pipeline.
 * @param input - Pipeline paths, platform, injected runners, and optional mirror/release overrides.
 */
export async function runNapcatInstallPipeline(input: NapCatInstallPipelineInput): Promise<void> {
  const normalizedMirror = input.mirrorBase?.trim() ? validateMirrorBaseUrl(input.mirrorBase) : ''
  const resolveHostIps = input.resolveHostIps ?? defaultResolveHostIps
  const usePinnedHttps = input.usePinnedHttps === true
  const systemProxyUrl = usePinnedHttps
    ? await resolveOutboundProxyUrl({ platform: input.platform, runExec: input.runExec })
    : null
  const releaseMirrors = buildMirrorList(normalizedMirror)

  const pinnedDigests = input.pinnedDigests ?? PINNED_NAPCAT_SHA256
  let release: NormalizedNapCatRelease | null = null
  let assetName = ''
  let expectedSize = 0
  let version = ''
  let directUrl = ''
  let releaseDigest: string | undefined
  if (input.assetUrl) {
    const parsedAssetUrl = validateInstallOutboundUrl(input.assetUrl, 'resolve')
    directUrl = parsedAssetUrl.toString()
    assetName = basename(parsedAssetUrl.pathname) || 'NapCat.zip'
    version = `manual-${input.now()}`
  } else {
    const wanted = input.asset ?? NAPCAT_ASSETS.node
    input.report('resolve', 6, '正在获取 NapCat 最新版本…')
    release = input.release
      ? normalizeRelease(input.release)
      : await fetchLatestRelease(
        wanted,
        releaseMirrors,
        {
          fetchImpl: input.fetchImpl,
          usePinnedHttps,
          resolveHostIps,
          releaseTimeoutMs: input.releaseTimeoutMs ?? DEFAULT_RELEASE_ATTEMPT_TIMEOUT_MS,
          pinnedDigests,
          expectedSha256: input.expectedSha256,
          mirrors: releaseMirrors,
          signal: input.signal,
        },
        input.report,
      )
    const picked = pickReleaseAsset(release.assets, wanted)
    assetName = picked.name
    expectedSize = picked.size ?? 0
    directUrl = picked.browser_download_url ?? picked.url ?? ''
    releaseDigest = picked.digest
    if (directUrl) validateInstallOutboundUrl(directUrl, 'resolve')
    version = release.version
  }
  assetName = assertSafeAssetName(assetName)
  const requiredSha256 = resolveRequiredNapcatSha256({
    isCustomAssetUrl: Boolean(input.assetUrl),
    url: directUrl,
    expectedSha256: input.expectedSha256,
    releaseDigest,
    repo: release?.repo,
    tag: release?.tag,
    assetName,
    pinnedDigests,
  })

  const prevManifest = readJsonSafe(input.manifestPath)
  const prevVersionDir = typeof prevManifest?.versionDir === 'string' && prevManifest.versionDir.trim()
    ? prevManifest.versionDir.trim()
    : ''
  const assetTag = /windows\.node/iu.test(assetName) ? 'node' : 'shell'
  const versionPrefix = safeVersionDirName(version).slice(0, 48)
  const versionDir = join(input.managedRoot, `${versionPrefix}-${assetTag}-${randomBytes(4).toString('hex')}`)
  assertInside(input.managedRoot, versionDir)
  mkdirSync(input.managedRoot, { recursive: true })
  mkdirSync(versionDir, { recursive: true })

  let committed = false
  try {
    const zipPath = join(versionDir, assetName)
    assertInside(versionDir, zipPath)
    const tmpPath = `${zipPath}.part`
    const mirrors = input.assetUrl ? [''] : releaseMirrors
    const candidates: Array<{ readonly url: string; readonly label: string; readonly proxyUrl: string | null }> = []
    const seenKeys = new Set<string>()
    const addCandidate = (url: string, label: string, proxyUrl: string | null): void => {
      const key = `${proxyUrl ? 'proxy:' : 'direct:'}${url}`
      if (!url || seenKeys.has(key)) return
      seenKeys.add(key)
      candidates.push({ url, label, proxyUrl })
    }
    if (systemProxyUrl && directUrl) {
      addCandidate(directUrl, 'GitHub 直连（系统代理）', systemProxyUrl)
    }
    for (const mirror of mirrors) {
      const url = mirror && release
        ? resolveDownloadUrl({ mirrorBase: mirror, tag: release.tag, assetName, repo: release.repo })
        : directUrl
      const label = mirror ? mirror.replace(/^https?:\/\//iu, '').replace(/\/+$/u, '') : 'GitHub 直连'
      addCandidate(url, label, null)
    }

    let lastDownloadErr: unknown = null
    let sha256MismatchErr: NapCatInstallError | null = null
    let downloaded = false

    for (const candidate of candidates) {
      if (input.signal?.aborted) throw new NapCatInstallError('用户取消了安装', { stage: 'download', code: 'INSTALL_CANCELLED' })
      const { url, label, proxyUrl } = candidate
      input.report('download', 10, `正在从 ${label} 下载 ${assetName}…`)
      try {
        await downloadToFile(url, tmpPath, {
          fetchImpl: input.fetchImpl,
          usePinnedHttps,
          proxyUrl,
          resolveHostIps,
          expectedSize,
          signal: input.signal,
          stallMs: input.stallMs ?? DEFAULT_DOWNLOAD_STALL_MS,
          onResume: (fromBytes, attempt) => {
            input.report(
              'download',
              expectedSize > 0 ? 10 + (fromBytes / expectedSize) * 50 : 20,
              `${label} 网络抖动，正从 ${(fromBytes / 1_048_576).toFixed(1)} MB 处断点续传（第 ${attempt} 次）…`,
            )
          },
          onProgress: (rx, total) => {
            const pct = total > 0 ? 10 + (rx / total) * 50 : 25
            const text = total > 0
              ? `已下载 ${(rx / 1_048_576).toFixed(1)} / ${(total / 1_048_576).toFixed(1)} MB`
              : `已下载 ${(rx / 1_048_576).toFixed(1)} MB`
            input.report('download', pct, text)
          },
        })
        const minBytes = input.minZipBytes ?? 1024 * 1024
        const size = statSync(tmpPath).size
        if (size < minBytes) {
          throw new NapCatInstallError(`下载文件体积过小（${size} 字节），疑似无效响应`, { stage: 'download', code: 'DOWNLOAD_FAILED', url })
        }
        validateZipMagic(tmpPath)
        const actualSha256 = await computeFileSha256(tmpPath)
        if (actualSha256 !== requiredSha256) {
          throw new NapCatInstallError(
            `安装包 SHA-256 校验失败（期望 ${requiredSha256.slice(0, 12)}…，实际 ${actualSha256.slice(0, 12)}…），已清理不可信文件`,
            { stage: 'download', code: 'SHA256_MISMATCH', url },
          )
        }
        renameSync(tmpPath, zipPath)
        downloaded = true
        break
      } catch (err) {
        lastDownloadErr = err
        if (err instanceof NapCatInstallError && err.code === 'SHA256_MISMATCH') sha256MismatchErr = err
        removeFileBestEffort(tmpPath)
        if (input.signal?.aborted) throw err
        input.report('download', 10, `${label} 失败：${errorMessageOf(err).slice(0, 120)}`)
      }
    }
    if (!downloaded) {
      if (sha256MismatchErr) throw sha256MismatchErr
      if (
        lastDownloadErr instanceof NapCatInstallError
        && (lastDownloadErr.code === 'SSRF_BLOCKED' || lastDownloadErr.code === 'REDIRECT_LIMIT_EXCEEDED')
      ) {
        throw lastDownloadErr
      }
      const detail = errorMessageOf(lastDownloadErr)
      const msg = `所有下载源均失败（${detail}），请检查网络或代理，或在高级设置中填写可用加速镜像`
      throw new NapCatInstallError(msg, { stage: 'download', code: 'DOWNLOAD_FAILED', cause: lastDownloadErr })
    }
    input.report('extract', 65, '正在校验并解压压缩包…')
    try {
      inspectZipCentralDirectory(zipPath, versionDir)
      const entries = await listZipEntries(input.runExec, input.platform, zipPath)
      if (entries === null) {
        throw new NapCatInstallError('无法枚举压缩包条目，拒绝解压未校验的压缩包', {
          stage: 'extract', code: 'EXTRACT_FAILED', targetDir: versionDir,
        })
      }
      assertSafeZipEntriesStrict(entries, versionDir)
      await extractZip(input.runExec, input.platform, zipPath, versionDir)
    } finally {
      removeFileBestEffort(zipPath)
    }
    verifyExtractedTreeSafe(versionDir)
    const installDir = locateNapcatDir(versionDir)
    if (!installDir) {
      throw new NapCatInstallError('解压后未找到 NapCat 启动文件', { stage: 'extract', code: 'EXTRACT_FAILED', targetDir: versionDir })
    }
    input.report('configure', 90, '正在生成本机 127.0.0.1 WebUI / OneBot 配置…')
    const tokens = await ensureNapcatTokens(installDir, { webuiPortStart: input.webuiPortStart, onebotPortStart: input.onebotPortStart })
    const installedAt = input.now()
    writeJsonAtomic(join(versionDir, '.dsh-napcat.json'), { version, dir: installDir, asset: assetName, installedAt })
    writeJsonAtomic(input.manifestPath, {
      version, tag: release?.tag ?? '', dir: installDir, versionDir, asset: assetName, installedAt,
      webui: { host: tokens.webui.host, port: tokens.webui.port, token: tokens.webui.token },
      onebot: { host: tokens.onebot.host, port: tokens.onebot.port, token: tokens.onebot.token },
    })
    chmodBestEffort(input.manifestPath, 0o600)
    committed = true

    const legacyVersionDir = join(input.managedRoot, safeVersionDirName(version))
    const priorDirs: string[] = []
    if (prevVersionDir && isInside(input.managedRoot, prevVersionDir) && !samePath(prevVersionDir, versionDir, input.platform)) {
      priorDirs.push(prevVersionDir)
    }
    if (
      isInside(input.managedRoot, legacyVersionDir)
      && !samePath(legacyVersionDir, versionDir, input.platform)
      && !priorDirs.some(d => samePath(d, legacyVersionDir, input.platform))
    ) {
      priorDirs.push(legacyVersionDir)
    }
    for (const oldDir of priorDirs) removeDirBestEffort(oldDir)
  } catch (err) {
    if (!committed) removeDirBestEffort(versionDir)
    throw err
  }
}
