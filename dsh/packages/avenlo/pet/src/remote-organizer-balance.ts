/** Balance query and file-organizer remote helpers for `PetUiRemote`. */
import type { Context } from '@deepseek-ai/cordis'
import { dshHomePath } from '@deepseek-ai/dsh-home-paths'
import { queryPetBalance } from './balance.ts'
import { readOptionalService, sanitizeModelFailureReason } from './ephemeral-chat.ts'
import { PetFileOrganizer } from './file-organizer.ts'
import {
  buildFileOrganizePreview, previewOrganizeItems, resolveOrganizeRequestArgs, runOrganizerSanitized,
  type OrganizeRequestArgsInput,
} from './organizer-preview.ts'
import { readCoreDbPort } from './service-contracts.ts'
import { isRecord, pickDefined } from './shared.ts'
import { desktopInteractionSettings, text as validateText } from './state.ts'
import type { PetStore } from './store.ts'
import type {
  FileOrganizePreviewPlan, PetBalanceResult, PetId, PetOrganizeBatchResult,
  PetOrganizedEntry, PetOrganizePreviewItem, PetOrganizeUserRules,
} from './types.ts'

type BalanceModelService = { currentSelection(): { provider: string } }
type BalanceAccountService = { getBalance(client: { version: string; locale: string; timezoneOffsetSeconds: number }): Promise<unknown> }
type BalanceCredentialService = { resolve(ref: string): Promise<{ value: string } | undefined> }

function hasServiceMethod<T>(value: unknown, method: keyof T & string): value is T {
  return isRecord(value) && typeof value[method] === 'function'
}

/** Query the default model provider's account balance via host services. */
export async function executeQueryBalance(ctx: Context, combined: AbortSignal): Promise<PetBalanceResult> {
  const rawModel = readOptionalService(ctx, 'agentDefaultModel')
  const model = hasServiceMethod<BalanceModelService>(rawModel, 'currentSelection') ? rawModel : undefined
  const rawAccount = readOptionalService(ctx, 'deepseekAccount')
  const account = hasServiceMethod<BalanceAccountService>(rawAccount, 'getBalance') ? rawAccount : undefined
  const rawCredentials = readOptionalService(ctx, 'credentials')
  const credentials = hasServiceMethod<BalanceCredentialService>(rawCredentials, 'resolve') ? rawCredentials : undefined
  const provider = model?.currentSelection().provider ?? 'unknown'
  const client = {
    version: process.env.DSH_CLIENT_VERSION ?? '0.0.0',
    locale: 'zh-CN',
    timezoneOffsetSeconds: -new Date().getTimezoneOffset() * 60,
  }
  const resolveKey = credentials === undefined ? undefined : async (ref: string): Promise<string | undefined> => {
    if (ref !== 'DEEPSEEK_API_KEY' && ref !== 'OPENCODE_GO_API_KEY' && ref !== 'COMMANDCODE_API_KEY') {
      throw new Error('pet: unsupported balance credential reference')
    }
    combined.throwIfAborted()
    const resolved = await credentials.resolve(ref)
    combined.throwIfAborted()
    return resolved?.value
  }
  const result = await queryPetBalance(
    provider,
    account === undefined ? undefined : () => account.getBalance(client),
    combined,
    pickDefined({ resolveKey }),
  )
  combined.throwIfAborted()
  if (model !== undefined && model.currentSelection().provider !== provider) {
    throw new Error('pet: model provider changed during balance query')
  }
  return result
}

/** Create a lazily initialized fallback `PetFileOrganizer` bound to the shared core DB or default SQLite path. */
export function createFallbackPetOrganizer(ctx: Context): PetFileOrganizer {
  const sharedPort = readCoreDbPort(ctx)
  return sharedPort !== undefined
    ? new PetFileOrganizer({ coreDb: sharedPort })
    : new PetFileOrganizer({ dbPath: dshHomePath('avenlo', 'avenlo-core.sqlite') })
}

/** Resolve organizer arguments against the selected pet's persisted desktop-interaction preferences. */
function prepareOrganizeOpts(
  store: PetStore,
  defaultPetId: (raw?: string) => PetId,
  req: OrganizeRequestArgsInput,
) {
  return resolveOrganizeRequestArgs(req, defaultPetId, id => desktopInteractionSettings(store.viewFor(id).profile))
}

/** Resolve dry-run preview options including the canonical warehouse root. */
async function prepareOrganizePreviewOpts(
  organizer: PetFileOrganizer,
  store: PetStore,
  defaultPetId: (raw?: string) => PetId,
  request: OrganizeRequestArgsInput,
  signal: AbortSignal,
) {
  const { petId: _unused, ...opts } = prepareOrganizeOpts(store, defaultPetId, request)
  return {
    warehouseDir: await organizer.resolveWarehouseRootAsync(opts.warehouseDir, signal),
    rules: opts.rules,
    signal,
  }
}

/** Execute one ledger entry mutation/reveal operation and return a sanitized outcome envelope. */
async function runOrganizerEntryOp(
  op: () => Promise<PetOrganizedEntry>,
): Promise<{ ok: boolean; entry?: PetOrganizedEntry; error?: string }> {
  try { return { ok: true, entry: await op() } }
  catch (err) { return { ok: false, error: sanitizeModelFailureReason(err instanceof Error ? err.message : String(err)) } }
}

/** Validate and refile an organized ledger entry into a different semantic category folder. */
export async function executeRefileOrganizedEntry(
  organizer: PetFileOrganizer,
  store: PetStore,
  defaultPetId: (raw?: string) => PetId,
  request: { petId?: string; entryId: string; category: string; warehouseDir?: string },
  combined: AbortSignal,
): Promise<{ ok: boolean; entry?: PetOrganizedEntry; error?: string }> {
  validateText(request.entryId)
  validateText(request.category)
  if (request.warehouseDir !== undefined && typeof request.warehouseDir !== 'string') {
    return { ok: false, error: sanitizeModelFailureReason('pet: warehouseDir must be a string') }
  }
  const profile = store.viewFor(defaultPetId(request.petId)).profile
  const configured = request.warehouseDir ?? desktopInteractionSettings(profile).warehouseDir.trim()
  const warehouseOpt = request.warehouseDir !== undefined || configured.length > 0 ? { warehouseDir: configured } : {}
  return runOrganizerEntryOp(() => organizer.refileEntry(request.entryId, request.category, { ...warehouseOpt, signal: combined }))
}

/** Execute sanitized batch file organization using the selected pet's saved rules unless overridden. */
export async function executeOrganizeFiles(
  organizer: PetFileOrganizer,
  store: PetStore,
  defaultPetId: (raw?: string) => PetId,
  request: { petId?: string; paths: readonly string[]; warehouseDir?: string; rules?: PetOrganizeUserRules },
  combined: AbortSignal,
): Promise<PetOrganizeBatchResult> {
  const opts = { ...prepareOrganizeOpts(store, defaultPetId, request), signal: combined }
  return runOrganizerSanitized(() => organizer.organizeFiles(request.paths, opts), sanitizeModelFailureReason)
}

/** Execute sanitized dry-run file organization item preview without touching disk or SQLite. */
export async function executePreviewOrganizeFiles(
  organizer: PetFileOrganizer,
  store: PetStore,
  defaultPetId: (raw?: string) => PetId,
  request: { petId?: string; paths: readonly string[]; warehouseDir?: string; rules?: PetOrganizeUserRules },
  combined: AbortSignal,
): Promise<readonly PetOrganizePreviewItem[]> {
  const opts = await prepareOrganizePreviewOpts(organizer, store, defaultPetId, request, combined)
  return runOrganizerSanitized(() => previewOrganizeItems(request.paths, opts), sanitizeModelFailureReason)
}

/** Execute sanitized structured dry-run file organization preview plan without touching disk. */
export async function executePreviewOrganizePlan(
  organizer: PetFileOrganizer,
  store: PetStore,
  defaultPetId: (raw?: string) => PetId,
  request: { petId?: string; paths: readonly string[]; warehouseDir?: string; rules?: PetOrganizeUserRules },
  combined: AbortSignal,
): Promise<FileOrganizePreviewPlan> {
  const opts = await prepareOrganizePreviewOpts(organizer, store, defaultPetId, request, combined)
  return runOrganizerSanitized(() => buildFileOrganizePreview(request.paths, opts), sanitizeModelFailureReason)
}

/** Validate entryId and revert one organized ledger entry back to its original location. */
export async function executeUndoOrganizedEntry(
  organizer: PetFileOrganizer, entryId: string, combined: AbortSignal,
): Promise<{ ok: boolean; entry?: PetOrganizedEntry; error?: string }> {
  validateText(entryId)
  return runOrganizerEntryOp(() => organizer.undoEntry(entryId, combined))
}

/** Validate entryId and reveal one organized ledger entry in the OS file explorer. */
export async function executeOpenOrganizedEntry(
  organizer: PetFileOrganizer, entryId: string, combined: AbortSignal,
): Promise<{ ok: boolean; entry?: PetOrganizedEntry; error?: string }> {
  validateText(entryId)
  return runOrganizerEntryOp(() => organizer.openEntryInExplorer(entryId, combined))
}

/** Validate filter arguments and list organized ledger entries newest-first without creating SQLite state. */
export async function executeListOrganizedEntries(
  organizer: PetFileOrganizer,
  request: { limit?: number; status?: 'moved' | 'undone' | 'all'; category?: string } | undefined,
  combined: AbortSignal,
): Promise<readonly PetOrganizedEntry[]> {
  combined.throwIfAborted()
  const rawRequest: unknown = request
  if (rawRequest !== undefined && (typeof rawRequest !== 'object' || rawRequest === null || Array.isArray(rawRequest))) {
    throw new Error('pet: invalid listOrganizedEntries request')
  }
  return await Promise.resolve(organizer.listEntries(request))
}
