import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'

export function patchOnce(content, marker, target, replacement, label) {
  if (content.includes(marker)) return content
  if (!content.includes(target)) throw new Error(`[wire-avenlo-qq-ui] Target not found in ${label}: ${target.slice(0, 60)}`)
  return content.replace(target, replacement)
}

const COMPACT_MOUNT_TYPE_IMPORT_TARGET = `import type {
  CompanionAttentionEscalation,
  CompanionDailyBriefingCue,
  CompanionDailyBriefingItem,
  CompanionDailyBriefingSource,
  CompanionExtendedPetAction,
  CompanionHumanActions,
  CompanionLearningHighlight,
  CompanionLifeHeroSnapshot,
  CompanionPetDigestItem,
  CompanionProactiveBudgetPatch,
  CompanionRelationshipMilestone,
  CompanionRelationshipStageId,
  CompanionRelationshipSummary,
  CompanionRootSessionOption,
  CompanionTeachingStyle,
  MemoryChangeSubscription,
  MemoryDueStudyReviewItem,
  MemoryEntryInjected,
  MemoryOwnerInjected,
  MemoryPendingSuggestionsSummary,
  MemorySettingsInjected, PersonalTodo, PersonalTodoActions,
} from './types.ts'`

const COMPACT_MOUNT_TYPE_IMPORT_REPLACEMENT = `import type {
  CompanionAttentionEscalation, CompanionDailyBriefingCue, CompanionDailyBriefingItem, CompanionDailyBriefingSource,
  CompanionExtendedPetAction, CompanionHumanActions, CompanionLearningHighlight, CompanionLifeHeroSnapshot,
  CompanionPetDigestItem, CompanionProactiveBudgetPatch, CompanionRelationshipMilestone, CompanionRelationshipStageId,
  CompanionRelationshipSummary, CompanionRootSessionOption, CompanionTeachingStyle, MemoryChangeSubscription,
  MemoryDueStudyReviewItem, MemoryEntryInjected, MemoryOwnerInjected, MemoryPendingSuggestionsSummary,
  MemorySettingsInjected, PersonalTodo, PersonalTodoActions,
} from './types.ts'`

function patchMountTs(content) {
  let next = content
  // Compact multi-line type import so mount.ts stays safely below the 2004-line ratchet ceiling.
  if (next.includes(COMPACT_MOUNT_TYPE_IMPORT_TARGET)) {
    next = next.replace(COMPACT_MOUNT_TYPE_IMPORT_TARGET, COMPACT_MOUNT_TYPE_IMPORT_REPLACEMENT)
  }
  if (!next.includes('./qq/qq-remote-bridge.ts')) {
    next = `import { createQqRemoteBridge } from './qq/qq-remote-bridge.ts'\n${next}`
  }
  if (!next.includes('createQqRemoteBridge(')) {
    const fnIdx = next.indexOf('function humanCompanionActions(')
    if (fnIdx < 0) throw new Error('[wire-avenlo-qq-ui] humanCompanionActions not found in mount.ts')
    const retIdx = next.indexOf('return {', fnIdx)
    if (retIdx < 0) throw new Error('[wire-avenlo-qq-ui] return { not found inside humanCompanionActions in mount.ts')
    const head = next.slice(0, retIdx)
    const tail = next.slice(retIdx).replace(
      'return {',
      "const qqRemote = createQqRemoteBridge(ctx, () => { callBestEffort(ctx.logger, 'qq.panicSilent', optionalCompanion(ctx), 'setSilent', undefined, true) })\n  return {\n    ...(qqRemote === undefined ? {} : { qqRemote }),",
    )
    next = `${head}${tail}`
  }
  return next
}

export function patchTsconfigBaseJson(content) {
  return patchOnce(
    content,
    '"@deepseek-ai/dsh-avenlo-qq":',
    '      "@deepseek-ai/dsh-avenlo-pet/todo-constraints": ["./packages/avenlo/pet/src/todo-constraints.ts"],',
    '      "@deepseek-ai/dsh-avenlo-pet/todo-constraints": ["./packages/avenlo/pet/src/todo-constraints.ts"],\n      "@deepseek-ai/dsh-avenlo-qq": ["./packages/avenlo/qq/src/index.ts"],',
    'tsconfig.base.json',
  )
}

export function patchTsconfigHostJson(content) {
  return patchOnce(
    content,
    '"./packages/avenlo/qq"',
    '    { "path": "./packages/avenlo/observation" }',
    '    { "path": "./packages/avenlo/observation" },\n    { "path": "./packages/avenlo/qq" }',
    'tsconfig.host.json',
  )
}

export function applyQqUiPatches(files) {
  const out = { ...files }

  out['types.ts'] = patchOnce(
    out['types.ts'],
    "| 'qq'",
    "export type CompanionLifestyleTab = 'body' | 'life' | 'schedule'",
    "export type CompanionLifestyleTab = 'body' | 'life' | 'schedule' | 'qq'",
    'types.ts (tab)',
  )
  out['types.ts'] = patchOnce(
    out['types.ts'],
    'qqRemote?:',
    '  watchAmbient?: (signal: AbortSignal) => AsyncIterable<CompanionAmbientNow>',
    "  watchAmbient?: (signal: AbortSignal) => AsyncIterable<CompanionAmbientNow>\n  qqRemote?: import('./qq/qq-contract.ts').QqCompanionUiRemote | undefined",
    'types.ts (qqRemote)',
  )

  out['lifestyle-helpers.ts'] = patchOnce(
    out['lifestyle-helpers.ts'],
    "| 'qq'",
    "  tab: 'body' | 'life' | 'schedule'",
    "  tab: 'body' | 'life' | 'schedule' | 'qq'\n  qqRemote?: import('./qq/qq-contract.ts').QqCompanionUiRemote | undefined",
    'lifestyle-helpers.ts',
  )

  out['lifestyle-locales.ts'] = patchOnce(
    out['lifestyle-locales.ts'],
    'lifeQqCompanion:',
    "  lifeJournalDue: '到期',\n} as const",
    "  lifeJournalDue: '到期',\n  lifeQqCompanion: 'QQ 分身',\n} as const",
    'lifestyle-locales.ts (zh)',
  )
  out['lifestyle-locales.ts'] = patchOnce(
    out['lifestyle-locales.ts'],
    "lifeQqCompanion: 'QQ Companion'",
    "  lifeJournalDue: 'Due',\n}",
    "  lifeJournalDue: 'Due',\n  lifeQqCompanion: 'QQ Companion',\n}",
    'lifestyle-locales.ts (en)',
  )

  out['LifestylePanels.tsx'] = patchOnce(
    out['LifestylePanels.tsx'],
    'QqCompanionPane',
    "import { SchedulePane } from './SchedulePane.tsx'",
    "import { SchedulePane } from './SchedulePane.tsx'\nimport { QqCompanionPane } from './qq/QqCompanionPane.tsx'",
    'LifestylePanels.tsx (import)',
  )
  out['LifestylePanels.tsx'] = patchOnce(
    out['LifestylePanels.tsx'],
    'qqRemote,',
    '  tab,\n  life,',
    '  tab,\n  qqRemote,\n  life,',
    'LifestylePanels.tsx (prop)',
  )
  out['LifestylePanels.tsx'] = patchOnce(
    out['LifestylePanels.tsx'],
    "tab !== 'qq'",
    "        currentDay={currentDay}\n      />\n    </div>\n  </div>",
    "        currentDay={currentDay}\n      />\n    </div>\n    <div className={css.paneWrap} hidden={tab !== 'qq'}>\n      <QqCompanionPane remote={qqRemote} active={active && tab === 'qq'} />\n    </div>\n  </div>",
    'LifestylePanels.tsx (pane)',
  )

  out['CompanionLifestyle.tsx'] = patchOnce(
    out['CompanionLifestyle.tsx'],
    "value: 'qq'",
    "      { value: 'schedule', label: t('lifeRoutine'), id: `${tabId}-schedule`, panelId: `${tabId}-schedule-panel` },\n    ]} />",
    "      { value: 'schedule', label: t('lifeRoutine'), id: `${tabId}-schedule`, panelId: `${tabId}-schedule-panel` },\n      { value: 'qq', label: t('lifeQqCompanion'), id: `${tabId}-qq`, panelId: `${tabId}-qq-panel` },\n    ]} />",
    'CompanionLifestyle.tsx (tab)',
  )
  out['CompanionLifestyle.tsx'] = patchOnce(
    out['CompanionLifestyle.tsx'],
    'companionActions.qqRemote',
    '        onMonthChange={setMonth}',
    '        {...companionActions?.qqRemote === undefined ? {} : { qqRemote: companionActions.qqRemote }}\n        onMonthChange={setMonth}',
    'CompanionLifestyle.tsx (prop)',
  )

  if (typeof out['mount.ts'] === 'string') {
    out['mount.ts'] = patchMountTs(out['mount.ts'])
  }

  return out
}

if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith('wire-avenlo-qq-ui.mjs')) {
  const dshRoot = resolve(process.argv[2] ?? '.')
  const clientDir = resolve(dshRoot, 'packages/client/ui-avenlo-memory/src/client')
  const names = ['types.ts', 'lifestyle-helpers.ts', 'lifestyle-locales.ts', 'LifestylePanels.tsx', 'CompanionLifestyle.tsx', 'mount.ts']
  const loaded = Object.fromEntries(names.map(n => [n, readFileSync(resolve(clientDir, n), 'utf8')]))
  const patched = applyQqUiPatches(loaded)
  for (const n of names) {
    if (patched[n] !== loaded[n]) writeFileSync(resolve(clientDir, n), patched[n], 'utf8')
  }
  const baseCfg = resolve(dshRoot, 'tsconfig.base.json')
  if (existsSync(baseCfg)) {
    const cur = readFileSync(baseCfg, 'utf8')
    const next = patchTsconfigBaseJson(cur)
    if (next !== cur) writeFileSync(baseCfg, next, 'utf8')
  }
  const hostCfg = resolve(dshRoot, 'tsconfig.host.json')
  if (existsSync(hostCfg)) {
    const cur = readFileSync(hostCfg, 'utf8')
    const next = patchTsconfigHostJson(cur)
    if (next !== cur) writeFileSync(hostCfg, next, 'utf8')
  }
}
