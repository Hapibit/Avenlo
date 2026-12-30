/**
 * Fail-closed SHA-256 supply-chain verification helpers for managed NapCat release archives.
 *
 * @module packages/avenlo/qq/src/napcat-digest.ts
 */

import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { isPrimaryNapcatReleaseRepo, NapCatInstallError } from './napcat-provisioner-helpers.ts'

const SHA256_DIGEST_RE = /^(?:sha256:)?([0-9a-f]{64})$/iu

/**
 * Local pinned SHA-256 table keyed by `<repo>/<tag>/<assetName>` for verified NapCat releases
 * when GitHub release metadata is unavailable via API and only synthetic HTML/redirect tags exist.
 * Intentionally empty unless explicitly populated with cryptographically verified upstream digests.
 */
export const PINNED_NAPCAT_SHA256: Readonly<Record<string, string>> = Object.freeze({})

/**
 * Parse and normalize a SHA-256 digest string (`sha256:<64-hex>` or `<64-hex>`).
 * Returns lowercase 64-hex when valid, or `null` otherwise.
 * @param raw - Candidate digest value from GitHub Release asset metadata, pinned table, or caller options.
 * @returns Normalized lowercase 64-character hex digest or `null`.
 */
export function parseSha256Digest(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const match = SHA256_DIGEST_RE.exec(raw.trim())
  return match?.[1] ? match[1].toLowerCase() : null
}

/**
 * Parse a companion `.sha256` file or `SHA256SUMS` manifest for an exact release asset filename.
 * Accepts either a standalone `<64-hex>` / `sha256:<64-hex>` line or standard `sha256sum` rows
 * (`<64-hex>  [*]<assetName>`). Returns `null` when absent, malformed, or conflicting.
 * @param text - Raw UTF-8 checksum file body.
 * @param assetName - Exact release asset filename to match.
 * @returns Normalized lowercase 64-character hex digest or `null`.
 */
export function parseSha256ChecksumsFile(text: string, assetName: string): string | null {
  const target = assetName.trim()
  if (!target) return null
  const lines = text.split(/\r?\n/u).map(line => line.trim()).filter(line => line.length > 0 && !line.startsWith('#'))
  if (lines.length === 0) return null
  if (lines.length === 1) {
    const standalone = parseSha256Digest(lines[0])
    if (standalone) return standalone
  }
  let matched: string | null = null
  for (const line of lines) {
    const row = /^([0-9a-f]{64})[ \t]+\*?(.+)$/iu.exec(line)
    if (!row?.[1] || !row[2]) continue
    const entryName = row[2].trim().replace(/^\.\//u, '')
    if (entryName !== target) continue
    const digest = row[1].toLowerCase()
    if (matched !== null && matched !== digest) return null
    matched = digest
  }
  return matched
}

/**
 * Build the canonical pinned-table key for a NapCat repository, release tag, and asset filename.
 * @param repo - GitHub repository slug (`owner/repo`).
 * @param tag - Release tag (e.g. `v4.18.42`).
 * @param assetName - Exact release asset filename.
 * @returns Canonical lookup key.
 */
export function pinnedNapcatDigestKey(repo: string, tag: string, assetName: string): string {
  return `${repo.trim()}/${tag.trim()}/${assetName.trim()}`
}

/**
 * Look up a verified pinned SHA-256 digest for `(repo, tag, assetName)`.
 * @param repo - GitHub repository slug.
 * @param tag - Release tag.
 * @param assetName - Release asset filename.
 * @param table - Optional pinned digest map (defaults to `PINNED_NAPCAT_SHA256`).
 * @returns Normalized 64-hex SHA-256 digest or `null`.
 */
export function lookupPinnedNapcatSha256(
  repo: string,
  tag: string,
  assetName: string,
  table: Readonly<Record<string, string>> = PINNED_NAPCAT_SHA256,
): string | null {
  const key = pinnedNapcatDigestKey(repo, tag, assetName)
  if (!Object.hasOwn(table, key)) return null
  return parseSha256Digest(table[key])
}

/**
 * Resolve and enforce a fail-closed SHA-256 digest for an upcoming NapCat download.
 * Throws `NapCatInstallError` (`MISSING_SHA256_DIGEST` / `INVALID_SHA256_DIGEST` / `SHA256_MISMATCH`)
 * whenever a valid 64-hex SHA-256 digest is absent, malformed, or conflicting.
 * @param input - Asset metadata, optional custom `assetUrl`, explicit `expectedSha256`, and pinned table.
 * @returns Verified lowercase 64-hex SHA-256 digest that the downloaded archive MUST match.
 */
export function resolveRequiredNapcatSha256(input: {
  readonly isCustomAssetUrl: boolean
  readonly url: string
  readonly expectedSha256?: string | undefined
  readonly releaseDigest?: string | undefined
  readonly sidecarDigest?: string | undefined
  readonly repo?: string | undefined
  readonly tag?: string | undefined
  readonly assetName?: string | undefined
  readonly pinnedDigests?: Readonly<Record<string, string>> | undefined
}): string {
  const hasExplicitExpected = input.expectedSha256 !== undefined
  const explicitDigest = hasExplicitExpected ? parseSha256Digest(input.expectedSha256) : null

  if (input.isCustomAssetUrl) {
    if (!explicitDigest) {
      throw new NapCatInstallError(
        '自定义安装包 URL（assetUrl）必须提供有效的 64 位十六进制 SHA-256 摘要（expectedSha256），拒绝安装未校验归档',
        { stage: 'resolve', code: 'MISSING_SHA256_DIGEST', url: input.url },
      )
    }
    return explicitDigest
  }

  if (hasExplicitExpected && !explicitDigest) {
    throw new NapCatInstallError(
      '提供的 expectedSha256 格式无效（需为 64 位十六进制 SHA-256 摘要），拒绝安装',
      { stage: 'resolve', code: 'INVALID_SHA256_DIGEST', url: input.url },
    )
  }

  const trustReleaseDigest = isPrimaryNapcatReleaseRepo(input.repo)
  const releaseDigest = trustReleaseDigest ? parseSha256Digest(input.releaseDigest) : null
  const sidecarDigest = trustReleaseDigest ? parseSha256Digest(input.sidecarDigest) : null
  const pinnedDigest = input.repo && input.tag && input.assetName
    ? lookupPinnedNapcatSha256(input.repo, input.tag, input.assetName, input.pinnedDigests ?? PINNED_NAPCAT_SHA256)
    : null

  if (explicitDigest && releaseDigest && explicitDigest !== releaseDigest) {
    throw new NapCatInstallError(
      '显式 expectedSha256 与 Release 资产摘要不一致，拒绝安装',
      { stage: 'resolve', code: 'SHA256_MISMATCH', url: input.url },
    )
  }

  if (explicitDigest && sidecarDigest && explicitDigest !== sidecarDigest) {
    throw new NapCatInstallError(
      '显式 expectedSha256 与校验文件（.sha256/SHA256SUMS）摘要不一致，拒绝安装',
      { stage: 'resolve', code: 'SHA256_MISMATCH', url: input.url },
    )
  }

  if (explicitDigest && pinnedDigest && explicitDigest !== pinnedDigest) {
    throw new NapCatInstallError(
      '显式 expectedSha256 与本地 pinned SHA-256 不一致，拒绝安装',
      { stage: 'resolve', code: 'SHA256_MISMATCH', url: input.url },
    )
  }

  const required = explicitDigest ?? releaseDigest ?? sidecarDigest ?? pinnedDigest
  if (!required) {
    const remediation = '请显式传入 expectedSha256、提供上游 .sha256/SHA256SUMS 伴随校验文件、传入 pinnedDigests，或改用本地 .zip 导入'
    const message = !trustReleaseDigest && parseSha256Digest(input.releaseDigest)
      ? `备用镜像源 ${input.repo ?? ''} 的自报 GitHub API 摘要不可信，且未命中校验来源，拒绝安装未校验归档；${remediation}`
      : `安装包缺少有效的 SHA-256 校验摘要，拒绝安装未校验归档；${remediation}`
    throw new NapCatInstallError(
      message,
      { stage: 'resolve', code: 'MISSING_SHA256_DIGEST', url: input.url },
    )
  }
  return required
}

/**
 * Stream-compute the lowercase hex SHA-256 digest of a file on disk.
 * @param filePath - Path to the downloaded archive file.
 * @returns Lowercase 64-character hex SHA-256 digest.
 */
export async function computeFileSha256(filePath: string): Promise<string> {
  const hash = createHash('sha256')
  const stream = createReadStream(filePath)
  for await (const chunk of stream) {
    hash.update(chunk as Buffer | Uint8Array)
  }
  return hash.digest('hex').toLowerCase()
}
