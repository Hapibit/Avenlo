/** Pure companion hero selectors shared with the first-screen dashboard. */
import { needsSensitiveConfirmation } from '@deepseek-ai/dsh-avenlo-memory/confirmation-policy'
import type { MemoryRecord, RecentNote } from '@deepseek-ai/dsh-avenlo-memory/types'
import type { CompanionHeroSnapshotWithDiary } from './CompanionLatestDiaryCard.tsx'
import type { CompanionPetDigestItem } from './types.ts'

/**
 * Pick at most three non-sensitive digest items from the explicit digest, snapshot promises,
 * recent notes, and approved global memories.
 * @param explicit - Explicitly supplied digest; when non-empty it wins over inferred sources.
 * @param approved - Approved memory records available as a fallback source.
 * @param recent - Recent free-form notes available as a fallback source.
 * @param snapshot - Hero snapshot supplying due promises.
 * @returns Ordered, de-duplicated digest items safe to show in the hero.
 */
export function resolveMindDigest(
  explicit: readonly CompanionPetDigestItem[] | null,
  approved: readonly MemoryRecord[],
  recent: readonly RecentNote[],
  snapshot: CompanionHeroSnapshotWithDiary | null,
): readonly CompanionPetDigestItem[] {
  const out: CompanionPetDigestItem[] = []
  const seen = new Set<string>()
  const pushUnique = (item: CompanionPetDigestItem): void => {
    const clean = (item.summary || item.text).trim()
    if (clean.length === 0 || seen.has(clean) || out.length >= 3 || needsSensitiveConfirmation(clean)) return
    seen.add(clean)
    out.push({ ...item, summary: clean })
  }
  const hasExplicit = explicit !== null && explicit.length > 0
  const explicitIds = hasExplicit ? new Set(explicit.map(item => item.id)) : null
  const explicitTexts = hasExplicit ? new Set(explicit.map(item => (item.summary || item.text).trim())) : null
  for (const p of snapshot?.ambientNow.duePromises ?? []) {
    const clean = p.text.trim()
    if (explicitIds?.has(p.id) || explicitIds?.has(`promise-${p.id}`) || explicitTexts?.has(clean)) continue
    pushUnique({ id: `promise-${p.id}`, kind: 'promise', category: 'shared_experience', text: p.text, summary: clean, updatedAt: p.targetDate ?? '' })
  }
  if (hasExplicit) {
    for (const item of explicit) pushUnique(item)
    return out
  }
  for (const note of recent) pushUnique({ id: `recent-${note.id}`, kind: 'topic', category: 'cue', text: note.text, summary: note.text, updatedAt: note.at })
  for (const record of approved) {
    if (record.scope.kind === 'global' && record.status === 'active') {
      pushUnique({ id: record.id, kind: record.category === 'shared_experience' ? 'topic' : 'habit', category: record.category, text: record.text, summary: record.text, updatedAt: record.lastUsedAt })
    }
  }
  return out
}
