/** Isolated optional organizer owner RPC injectors keeping `mount.ts` concise and ratchet-compliant. */
import { callOptionalMethod, pickDefined } from '@deepseek-ai/dsh-client-ui-avenlo-kit/client'
import type {
  FileOrganizePreviewPlan,
  PetOrganizeBatchResult,
  PetOrganizePreviewItem,
  PetOrganizedEntry,
} from '@deepseek-ai/dsh-avenlo-pet/types'
import type { PetPageInjected } from './types.ts'

type OptionalRpcOwner = Parameters<typeof callOptionalMethod>[0]

type OrganizerInjectedFields = Pick<
  PetPageInjected,
  | 'previewOrganizeFiles'
  | 'previewOrganizePlan'
  | 'organizeFiles'
  | 'listOrganizedEntries'
  | 'listOrganizeCategories'
  | 'openOrganizedEntry'
  | 'refileOrganizedEntry'
  | 'undoOrganizedEntry'
>

/** Build optional organizer preview, apply, ledger query, and undo callbacks for {@link PetPageInjected}. */
export function buildPetOrganizerInjected(
  owner: OptionalRpcOwner,
  hasOwnerMethod: (name: string) => boolean,
): OrganizerInjectedFields {
  return {
    ...(hasOwnerMethod('previewOrganizeFiles') ? {
      previewOrganizeFiles: async (request, signal) => (await callOptionalMethod<readonly PetOrganizePreviewItem[]>(
        owner,
        'previewOrganizeFiles',
        pickDefined({
          petId: request.petId,
          paths: request.paths,
          warehouseDir: request.warehouseDir,
          rules: request.rules,
        }),
        signal,
      )) ?? [],
    } : {}),
    ...(hasOwnerMethod('previewOrganizePlan') ? {
      previewOrganizePlan: async (request, signal) => {
        const res = await callOptionalMethod<FileOrganizePreviewPlan>(
          owner,
          'previewOrganizePlan',
          pickDefined({
            petId: request.petId,
            paths: request.paths,
            warehouseDir: request.warehouseDir,
            rules: request.rules,
          }),
          signal,
        )
        if (res === undefined) throw new Error('previewOrganizePlan unavailable')
        return res
      },
    } : {}),
    ...(hasOwnerMethod('organizeFiles') ? {
      organizeFiles: async (request, signal) => {
        const res = await callOptionalMethod<PetOrganizeBatchResult>(
          owner,
          'organizeFiles',
          pickDefined({
            petId: request.petId,
            paths: request.paths,
            warehouseDir: request.warehouseDir,
            rules: request.rules,
          }),
          signal,
        )
        if (res === undefined) throw new Error('organizeFiles unavailable')
        return res
      },
    } : {}),
    ...(hasOwnerMethod('listOrganizedEntries') ? {
      listOrganizedEntries: async (request, signal) => (await callOptionalMethod<readonly PetOrganizedEntry[]>(
        owner,
        'listOrganizedEntries',
        request === undefined
          ? undefined
          : pickDefined({
            limit: request.limit,
            status: request.status,
            category: request.category,
          }),
        signal,
      )) ?? [],
    } : {}),
    ...(hasOwnerMethod('listOrganizeCategories') ? {
      listOrganizeCategories: async signal => (await callOptionalMethod<readonly string[]>(owner, 'listOrganizeCategories', signal)) ?? [],
    } : {}),
    ...(hasOwnerMethod('openOrganizedEntry') ? {
      openOrganizedEntry: async (request, signal) =>
        (await callOptionalMethod<{
          readonly ok: boolean
          readonly entry?: PetOrganizedEntry | undefined
          readonly error?: string | undefined
        }>(
          owner,
          'openOrganizedEntry',
          { entryId: request.entryId },
          signal,
        )) ?? { ok: false, error: 'Host organizer RPC method openOrganizedEntry is unavailable' },
    } : {}),
    ...(hasOwnerMethod('refileOrganizedEntry') ? {
      refileOrganizedEntry: async (request, signal) =>
        (await callOptionalMethod<{
          readonly ok: boolean
          readonly entry?: PetOrganizedEntry | undefined
          readonly error?: string | undefined
        }>(
          owner,
          'refileOrganizedEntry',
          pickDefined({
            petId: request.petId,
            entryId: request.entryId,
            category: request.category,
            warehouseDir: request.warehouseDir,
          }),
          signal,
        )) ?? { ok: false, error: 'Host organizer RPC method refileOrganizedEntry is unavailable' },
    } : {}),
    ...(hasOwnerMethod('undoOrganizedEntry') ? {
      undoOrganizedEntry: async (request, signal) =>
        (await callOptionalMethod<{
          readonly ok: boolean
          readonly entry?: PetOrganizedEntry | undefined
          readonly error?: string | undefined
        }>(
          owner,
          'undoOrganizedEntry',
          { entryId: request.entryId },
          signal,
        )) ?? { ok: false, error: 'Host organizer RPC method undoOrganizedEntry is unavailable' },
    } : {}),
  }
}
