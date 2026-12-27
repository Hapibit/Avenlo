// @vitest-environment jsdom
import React from 'react'
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type {
  MemoryId,
  MemoryKind,
  MemoryOwnerCommand,
  MemoryOwnerPlan,
  MemoryPreference,
  MemoryRecord,
  MemoryScope,
} from '@deepseek-ai/dsh-avenlo-memory/types'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { WorkspaceId } from '@deepseek-ai/dsh-workspace/types'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots/client'
import { CompanionPage, resolveOwnerRememberScope, type CompanionPageProps } from '../src/client/CompanionPage.tsx'
import {
  MAX_MEMORY_BACKUP_BYTES,
  MAX_MEMORY_BACKUP_ITEMS,
  MEMORY_BACKUP_SCHEMA_VERSION,
  exportMemoriesToJson,
  parseMemoryBackupJson,
  resolveImportedMemoryScope,
  type MemoryJsonBackup,
  type MemoryJsonBackupV2,
} from '../src/client/index.ts'
import { zh, type MemoryKey, type NS } from '../src/client/locales.ts'
import { useMemoryBackupActions, type UseMemoryBackupActionsOptions } from '../src/client/useMemoryBackupActions.ts'
import type { MemoryActionFailure, MemoryPerformFn } from '../src/client/useMemoryEntryActions.ts'
import type { EntryActionResult, MemoryPageView } from '../src/client/types.ts'
import { unusedGlobalStandardProps } from './test-global-props.client.ts'

afterEach(() => {
  vi.restoreAllMocks()
  cleanup()
})

const TEST_SESSION_ID = 'sess-portability-1' as SessionId
const TEST_WORKSPACE_ID = 'ws-portability-1' as WorkspaceId

const ZH_MESSAGES: Readonly<Record<string, string>> = zh

const translate: TranslateNS<typeof NS> = (key, params) => {
  let text = ZH_MESSAGES[key] ?? key
  if (params !== undefined) {
    for (const [paramKey, paramValue] of Object.entries(params)) {
      text = text.replace(`{${paramKey}}`, String(paramValue))
    }
  }
  return text
}

interface BackupHookHarness {
  readonly actionFailures: (MemoryActionFailure | null)[]
  readonly feedbacks: (MemoryKey | null)[]
  readonly setActionFailed: UseMemoryBackupActionsOptions['setActionFailed']
  readonly setFeedback: UseMemoryBackupActionsOptions['setFeedback']
  readonly performStable: MemoryPerformFn
  readonly tRef: React.RefObject<TranslateNS<typeof NS>>
  readonly mountedRef: React.RefObject<boolean>
}

function createBackupHookHarness(): BackupHookHarness {
  const actionFailures: (MemoryActionFailure | null)[] = []
  const feedbacks: (MemoryKey | null)[] = []
  const setActionFailed: UseMemoryBackupActionsOptions['setActionFailed'] = (value) => {
    actionFailures.push(typeof value === 'function' ? value(null) : value)
  }
  const setFeedback: UseMemoryBackupActionsOptions['setFeedback'] = (value) => {
    feedbacks.push(typeof value === 'function' ? value(null) : value)
  }
  const performStable: MemoryPerformFn = async (operation, success, _question, failure = 'reviewFailed') => {
    const controller = new AbortController()
    try {
      const result = await operation(controller.signal)
      setFeedback(result.cancelled ? 'cancelled' : (result.feedbackKey ?? success))
      return result
    } catch (error) {
      setActionFailed({
        title: failure,
        detail: error instanceof Error ? error.message : String(error),
      })
      return undefined
    }
  }
  return {
    actionFailures,
    feedbacks,
    setActionFailed,
    setFeedback,
    performStable,
    tRef: { current: translate },
    mountedRef: { current: true },
  }
}

function makeMemoryRecord(index: number, overrides: Partial<MemoryRecord> = {}): MemoryRecord {
  const id = `mem-${String(index)}` as MemoryId
  const factId = `fact-${String(index)}` as MemoryId
  const day = String((index % 28) + 1).padStart(2, '0')
  const hour = String(index % 24).padStart(2, '0')
  const minute = String(index % 60).padStart(2, '0')
  const timestamp = `2026-11-${day}T${hour}:${minute}:00.000Z`
  return {
    id,
    factId,
    category: 'user_fact',
    domain: 'project',
    text: `Portable memory entry #${String(index)}: keep strict validation and clear module boundaries.`,
    scope: { kind: 'global' },
    source: { sessionId: TEST_SESSION_ID, seqs: [index + 1], detail: 'manual', nature: 'reported' },
    createdAt: timestamp,
    lastUsedAt: timestamp,
    useCount: 1,
    status: 'active',
    approvedBy: 'owner',
    ...overrides,
  }
}

function makePageView(records: readonly MemoryRecord[] = []): MemoryPageView {
  return {
    pending: [],
    approved: [...records],
    preferences: [],
    pendingTotal: 0,
    approvedTotal: records.length,
    historyTotal: 0,
    evolutionTotal: 0,
    pendingPage: 0,
    approvedPage: 0,
    historyPage: 0,
    evolutionPage: 0,
    pendingPages: 1,
    approvedPages: 1,
    historyPages: 1,
    evolutionPages: 1,
    history: [],
    evolutions: [],
    recent: [],
    cautious: false,
  }
}

function createFakeFileChangeEvent(file: File): React.ChangeEvent<HTMLInputElement> {
  const input = document.createElement('input')
  input.type = 'file'
  Object.defineProperty(input, 'files', {
    configurable: true,
    value: [file],
  })
  return {
    currentTarget: input,
    target: input,
  } as React.ChangeEvent<HTMLInputElement>
}

describe('memory-export v2 portability, 4MiB/2000-item capacity & metadata preservation', () => {
  it('round-trips 500 rich records (> old 200-item and > old 256 KiB caps) preserving domain, kind, topic, tags, and pinned', () => {
    const kinds: readonly MemoryKind[] = ['decision', 'convention', 'pitfall', 'mistake', 'template', 'profile']
    const domains: readonly NonNullable<MemoryRecord['domain']>[] = ['project', 'study', 'daily']
    const padding = '详细迁移上下文说明用于验证超过256KiB体积上限的结构化备份导出与导入兼容性。'.repeat(5)

    const records: MemoryRecord[] = []
    const preferences: MemoryPreference[] = []
    for (let i = 0; i < 500; i += 1) {
      const domain = domains[i % domains.length] ?? 'project'
      const kind = kinds[i % kinds.length] ?? 'decision'
      const scope: MemoryScope = i % 3 === 0
        ? { kind: 'workspace', workspaceId: TEST_WORKSPACE_ID }
        : i % 3 === 1
          ? { kind: 'session', sessionId: TEST_SESSION_ID }
          : { kind: 'global' }
      const rec = makeMemoryRecord(i, {
        domain,
        kind,
        topic: `topic-module-${String(i % 25)}`,
        tags: [`tag-${String(i % 10)}`, `group-${String(i % 7)}`, 'portability'],
        scope,
        text: `Record #${String(i)} — ${padding}`,
      })
      records.push(rec)
      if (i % 5 === 0) {
        preferences.push({
          factId: rec.factId,
          pinned: true,
          importance: 85,
          updatedAt: '2026-12-01T00:00:00.000Z',
        })
      }
    }

    const exportedJson = exportMemoriesToJson(records, {
      preferences,
      exportedAt: '2026-12-27T00:00:00.000Z',
    })

    const utf8Bytes = new TextEncoder().encode(exportedJson).byteLength
    expect(utf8Bytes).toBeGreaterThan(256 * 1024)
    expect(utf8Bytes).toBeLessThanOrEqual(MAX_MEMORY_BACKUP_BYTES)
    expect(exportedJson).not.toContain(TEST_WORKSPACE_ID)
    expect(exportedJson).not.toContain(TEST_SESSION_ID)

    const envelope = JSON.parse(exportedJson) as MemoryJsonBackupV2
    const typedBackup: MemoryJsonBackup = envelope
    expect(typedBackup.schemaVersion).toBe(MEMORY_BACKUP_SCHEMA_VERSION)
    expect(MEMORY_BACKUP_SCHEMA_VERSION).toBe(2)

    const parsed = parseMemoryBackupJson(exportedJson)
    expect(parsed.ok).toBe(true)
    if (!parsed.ok) return

    expect(parsed.skippedCount).toBe(0)
    expect(parsed.items).toHaveLength(500)
    expect(parsed.exportedAt).toBe('2026-12-27T00:00:00.000Z')

    const byBody = new Map(parsed.items.map(item => [item.body, item]))
    const sample0 = byBody.get(`Record #0 — ${padding}`)
    expect(sample0).toEqual({
      body: `Record #0 — ${padding}`,
      category: 'user_fact',
      domain: 'project',
      kind: 'decision',
      topic: 'topic-module-0',
      tags: ['tag-0', 'group-0', 'portability'],
      scopeKind: 'workspace',
      pinned: true,
      createdAt: '2026-11-01T00:00:00.000Z',
      updatedAt: '2026-11-01T00:00:00.000Z',
    })

    const sample1 = byBody.get(`Record #1 — ${padding}`)
    expect(sample1?.domain).toBe('study')
    expect(sample1?.kind).toBe('convention')
    expect(sample1?.topic).toBe('topic-module-1')
    expect(sample1?.tags).toEqual(['tag-1', 'group-1', 'portability'])
    expect(sample1?.scopeKind).toBe('session')
    expect(sample1?.pinned).toBe(false)
  })

  it('supports full 2,000-record round-trip while rejecting >2,000 items and >4 MiB payloads', () => {
    expect(MAX_MEMORY_BACKUP_ITEMS).toBe(2_000)
    expect(MAX_MEMORY_BACKUP_BYTES).toBe(4 * 1024 * 1024)

    const fullBatch = Array.from({ length: MAX_MEMORY_BACKUP_ITEMS }, (_, idx) =>
      makeMemoryRecord(idx, {
        text: `Full backup entry #${String(idx)}`,
        kind: 'convention',
        topic: 'limits',
        tags: ['batch'],
      }),
    )
    const exported = exportMemoriesToJson(fullBatch, { exportedAt: '2026-12-27T00:00:00.000Z' })
    const parsed = parseMemoryBackupJson(exported)
    expect(parsed.ok).toBe(true)
    if (parsed.ok) {
      expect(parsed.items).toHaveLength(MAX_MEMORY_BACKUP_ITEMS)
      expect(parsed.skippedCount).toBe(0)
    }

    const tooMany = JSON.stringify({
      schemaVersion: 2,
      items: Array.from({ length: MAX_MEMORY_BACKUP_ITEMS + 1 }, (_, idx) => ({
        body: `overflow-${String(idx)}`,
        category: 'user_fact',
      })),
    })
    expect(parseMemoryBackupJson(tooMany)).toEqual({ ok: false, errorCode: 'too-many-items' })

    const tooLarge = JSON.stringify({
      schemaVersion: 2,
      items: [{ body: 'x'.repeat(MAX_MEMORY_BACKUP_BYTES), category: 'user_fact' }],
    })
    expect(parseMemoryBackupJson(tooLarge)).toEqual({ ok: false, errorCode: 'too-large' })
  })

  it('parses legacy schemaVersion: 1 backups cleanly alongside v2 metadata validation', () => {
    const legacyV1 = JSON.stringify({
      schemaVersion: 1,
      exportedAt: '2026-10-01T12:00:00.000Z',
      items: [
        {
          body: 'Prefer Vitest with isolated fixtures',
          category: 'user_fact',
          domain: 'project',
          scopeKind: 'workspace',
          pinned: true,
          createdAt: '2026-09-20T00:00:00.000Z',
          updatedAt: '2026-09-25T00:00:00.000Z',
        },
        {
          body: 'Daily check-in at 22:00',
          category: 'shared_experience',
          domain: 'personal',
          scopeKind: 'global',
          pinned: false,
        },
      ],
    })

    const parsedV1 = parseMemoryBackupJson(legacyV1)
    expect(parsedV1).toEqual({
      ok: true,
      exportedAt: '2026-10-01T12:00:00.000Z',
      skippedCount: 0,
      items: [
        {
          body: 'Prefer Vitest with isolated fixtures',
          category: 'user_fact',
          domain: 'project',
          scopeKind: 'workspace',
          pinned: true,
          createdAt: '2026-09-20T00:00:00.000Z',
          updatedAt: '2026-09-25T00:00:00.000Z',
        },
        {
          body: 'Daily check-in at 22:00',
          category: 'shared_experience',
          domain: 'daily',
          scopeKind: 'global',
          pinned: false,
        },
      ],
    })

    const invalidMetadataV2 = JSON.stringify({
      schemaVersion: 2,
      items: [
        { body: 'Valid v2 item', category: 'user_fact', domain: 'study', kind: 'weak_concept', topic: '  DP\tState  ', tags: ['dp', 'dp', '  algo\u0007  '] },
        { body: 'Invalid kind', category: 'user_fact', kind: 'not_a_kind' },
        { body: 'Invalid topic type', category: 'user_fact', topic: 42 },
        { body: 'Invalid tags type', category: 'user_fact', tags: 'not-an-array' },
        { body: 'Too many tags', category: 'user_fact', tags: Array.from({ length: 17 }, (_, i) => `t${String(i)}`) },
      ],
    })
    const parsedInvalid = parseMemoryBackupJson(invalidMetadataV2)
    expect(parsedInvalid).toEqual({
      ok: true,
      skippedCount: 4,
      items: [
        {
          body: 'Valid v2 item',
          category: 'user_fact',
          domain: 'study',
          kind: 'weak_concept',
          topic: 'DP State',
          tags: ['dp', 'algo'],
          scopeKind: 'global',
          pinned: false,
        },
      ],
    })
  })
})

describe('scope escalation guard on import (owner fail-closed & session-view forwarding)', () => {
  it('resolveImportedMemoryScope fails closed in owner/default views and forwards workspace & session in session views', () => {
    expect(resolveImportedMemoryScope({ scopeKind: 'workspace' }, {})).toEqual({
      ok: false,
      reason: 'missing-workspace-context',
    })
    expect(resolveImportedMemoryScope({ scopeKind: 'workspace' }, { owner: true, activeWorkspaceId: undefined })).toEqual({
      ok: false,
      reason: 'missing-workspace-context',
    })
    expect(resolveImportedMemoryScope({ scopeKind: 'workspace' }, { activeWorkspaceId: '   ' as WorkspaceId })).toEqual({
      ok: false,
      reason: 'missing-workspace-context',
    })
    expect(resolveImportedMemoryScope({ scopeKind: 'workspace' }, { owner: true, activeWorkspaceId: TEST_WORKSPACE_ID })).toEqual({
      ok: true,
      scopeKind: 'workspace',
    })

    expect(resolveImportedMemoryScope({ scopeKind: 'session' }, {})).toEqual({
      ok: false,
      reason: 'missing-session-context',
    })
    expect(resolveImportedMemoryScope({ scopeKind: 'session' }, { owner: true, activeSessionId: undefined })).toEqual({
      ok: false,
      reason: 'missing-session-context',
    })
    expect(resolveImportedMemoryScope({ scopeKind: 'session' }, { activeSessionId: '   ' as SessionId })).toEqual({
      ok: false,
      reason: 'missing-session-context',
    })
    expect(resolveImportedMemoryScope({ scopeKind: 'session' }, { owner: true, activeSessionId: TEST_SESSION_ID })).toEqual({
      ok: true,
      scopeKind: 'session',
    })

    expect(resolveImportedMemoryScope({ scopeKind: 'global' }, {})).toEqual({
      ok: true,
      scopeKind: 'global',
    })

    expect(resolveImportedMemoryScope({ scopeKind: 'workspace' }, { owner: false, activeWorkspaceId: undefined })).toEqual({
      ok: true,
      scopeKind: 'workspace',
    })
    expect(resolveImportedMemoryScope({ scopeKind: 'session' }, { owner: false, activeSessionId: undefined })).toEqual({
      ok: true,
      scopeKind: 'session',
    })
  })

  it('owner view without workspace or session binding skips both scoped entries instead of escalating either to global', async () => {
    const rememberSpy = vi.fn(async (): Promise<EntryActionResult> => ({ state: 'active' }))
    const harness = createBackupHookHarness()

    const { result } = renderHook(() => useMemoryBackupActions({
      data: makePageView([]),
      exportableRecords: [],
      t: translate,
      tRef: harness.tRef,
      owner: true,
      ready: true,
      busy: false,
      memoryFiltered: false,
      mountedRef: harness.mountedRef,
      actionWorkspaceId: undefined,
      actionSessionId: undefined,
      loadGraphRecords: undefined,
      remember: rememberSpy,
      performStable: harness.performStable,
      setActionFailed: harness.setActionFailed,
      setFeedback: harness.setFeedback,
    }))

    const backup = JSON.stringify({
      schemaVersion: 2,
      exportedAt: '2026-12-27T00:00:00.000Z',
      items: [
        {
          body: 'Private repo internal deploy key policy',
          category: 'user_fact',
          domain: 'project',
          kind: 'convention',
          topic: 'deploy',
          tags: ['internal'],
          scopeKind: 'workspace',
          pinned: true,
        },
        {
          body: 'Ephemeral session-only debugging note',
          category: 'shared_experience',
          domain: 'study',
          kind: 'experience',
          scopeKind: 'session',
          pinned: false,
        },
        {
          body: 'General coffee preference: oat latte',
          category: 'user_fact',
          domain: 'daily',
          kind: 'profile',
          scopeKind: 'global',
          pinned: false,
        },
      ],
    })
    const file = new File([backup], 'mixed-scope.json', { type: 'application/json' })

    await act(async () => {
      await result.current.handleImportMemoryFile(createFakeFileChangeEvent(file))
    })
    expect(result.current.importPreview?.unique).toHaveLength(3)

    await act(async () => {
      result.current.confirmImportMemories()
    })

    await waitFor(() => {
      expect(result.current.importReceipt).not.toBeNull()
    })

    expect(rememberSpy).toHaveBeenCalledTimes(1)
    expect(rememberSpy).toHaveBeenCalledWith(
      'General coffee preference: oat latte',
      'user_fact',
      'global',
      undefined,
      expect.any(AbortSignal),
    )
    expect(result.current.importReceipt).toEqual({
      imported: 1,
      drafts: 0,
      skippedWorkspace: 1,
      skippedSession: 1,
      skippedReasons: [
        {
          body: 'Private repo internal deploy key policy',
          scopeKind: 'workspace',
          reason: 'missing-workspace-context',
        },
        {
          body: 'Ephemeral session-only debugging note',
          scopeKind: 'session',
          reason: 'missing-session-context',
        },
      ],
    })
    expect(
      harness.actionFailures.some(
        item => item?.title === 'memoryImportPartialFailed'
          && item.detail.includes(zh.workspaceNeedsTarget)
          && item.detail.includes(zh.sessionNeedsTarget),
      ),
    ).toBe(true)
  })

  it('rejects unbound workspace-only and session-only backups without false success, and submits via remember when bound', async () => {
    const rememberSpy = vi.fn(async (): Promise<EntryActionResult> => ({ state: 'active' }))
    const harness = createBackupHookHarness()

    const workspaceOnlyBackup = JSON.stringify({
      schemaVersion: 2,
      exportedAt: '2026-12-27T00:00:00.000Z',
      items: [
        {
          body: 'Workspace-only API contract rule',
          category: 'user_fact',
          domain: 'project',
          kind: 'decision',
          topic: 'api',
          tags: ['contract', 'v2'],
          scopeKind: 'workspace',
          pinned: true,
        },
      ],
    })

    const sessionOnlyBackup = JSON.stringify({
      schemaVersion: 2,
      exportedAt: '2026-12-27T00:00:00.000Z',
      items: [
        {
          body: 'Session-only checkpoint summary',
          category: 'shared_experience',
          domain: 'daily',
          scopeKind: 'session',
          pinned: false,
        },
      ],
    })

    const unboundWorkspace = renderHook(() => useMemoryBackupActions({
      data: makePageView([]),
      exportableRecords: [],
      t: translate,
      tRef: harness.tRef,
      owner: true,
      ready: true,
      busy: false,
      memoryFiltered: false,
      mountedRef: harness.mountedRef,
      actionWorkspaceId: undefined,
      actionSessionId: TEST_SESSION_ID,
      loadGraphRecords: undefined,
      remember: rememberSpy,
      performStable: harness.performStable,
      setActionFailed: harness.setActionFailed,
      setFeedback: harness.setFeedback,
    }))

    await act(async () => {
      await unboundWorkspace.result.current.handleImportMemoryFile(
        createFakeFileChangeEvent(new File([workspaceOnlyBackup], 'ws-only.json', { type: 'application/json' })),
      )
    })
    await act(async () => {
      unboundWorkspace.result.current.confirmImportMemories()
    })
    await waitFor(() => {
      expect(unboundWorkspace.result.current.importReceipt?.skippedWorkspace).toBe(1)
    })
    expect(rememberSpy).not.toHaveBeenCalled()
    expect(harness.feedbacks).not.toContain('memoryImported')
    expect(harness.actionFailures.some(item => item?.title === 'memoryImportFailed' && item.detail === zh.workspaceNeedsTarget)).toBe(true)
    unboundWorkspace.unmount()

    const unboundSession = renderHook(() => useMemoryBackupActions({
      data: makePageView([]),
      exportableRecords: [],
      t: translate,
      tRef: harness.tRef,
      owner: true,
      ready: true,
      busy: false,
      memoryFiltered: false,
      mountedRef: harness.mountedRef,
      actionWorkspaceId: TEST_WORKSPACE_ID,
      actionSessionId: undefined,
      loadGraphRecords: undefined,
      remember: rememberSpy,
      performStable: harness.performStable,
      setActionFailed: harness.setActionFailed,
      setFeedback: harness.setFeedback,
    }))

    await act(async () => {
      await unboundSession.result.current.handleImportMemoryFile(
        createFakeFileChangeEvent(new File([sessionOnlyBackup], 'sess-only.json', { type: 'application/json' })),
      )
    })
    await act(async () => {
      unboundSession.result.current.confirmImportMemories()
    })
    await waitFor(() => {
      expect(unboundSession.result.current.importReceipt?.skippedSession).toBe(1)
    })
    expect(rememberSpy).not.toHaveBeenCalled()
    expect(harness.feedbacks).not.toContain('memoryImported')
    expect(harness.actionFailures.some(item => item?.title === 'memoryImportFailed' && item.detail === zh.sessionNeedsTarget)).toBe(true)
    unboundSession.unmount()

    const bound = renderHook(() => useMemoryBackupActions({
      data: makePageView([]),
      exportableRecords: [],
      t: translate,
      tRef: harness.tRef,
      owner: true,
      ready: true,
      busy: false,
      memoryFiltered: false,
      mountedRef: harness.mountedRef,
      actionWorkspaceId: TEST_WORKSPACE_ID,
      actionSessionId: TEST_SESSION_ID,
      loadGraphRecords: undefined,
      remember: rememberSpy,
      performStable: harness.performStable,
      setActionFailed: harness.setActionFailed,
      setFeedback: harness.setFeedback,
    }))

    const combinedBackup = JSON.stringify({
      schemaVersion: 2,
      exportedAt: '2026-12-27T00:00:00.000Z',
      items: [
        {
          body: 'Workspace-only API contract rule',
          category: 'user_fact',
          domain: 'project',
          scopeKind: 'workspace',
          pinned: true,
        },
        {
          body: 'Session-only checkpoint summary',
          category: 'shared_experience',
          domain: 'daily',
          scopeKind: 'session',
          pinned: false,
        },
      ],
    })

    await act(async () => {
      await bound.result.current.handleImportMemoryFile(
        createFakeFileChangeEvent(new File([combinedBackup], 'bound.json', { type: 'application/json' })),
      )
    })
    await act(async () => {
      bound.result.current.confirmImportMemories()
    })
    await waitFor(() => {
      expect(bound.result.current.importReceipt?.imported).toBe(2)
    })
    expect(bound.result.current.importReceipt).toEqual({
      imported: 2,
      drafts: 0,
      skippedWorkspace: 0,
      skippedSession: 0,
      skippedReasons: [],
    })
    expect(rememberSpy).toHaveBeenCalledTimes(2)
    expect(rememberSpy).toHaveBeenNthCalledWith(
      1,
      'Workspace-only API contract rule',
      'user_fact',
      'workspace',
      undefined,
      expect.any(AbortSignal),
    )
    expect(rememberSpy).toHaveBeenNthCalledWith(
      2,
      'Session-only checkpoint summary',
      'shared_experience',
      'session',
      undefined,
      expect.any(AbortSignal),
    )
  })

  it('session view (owner: false) without actionWorkspaceId still forwards workspace and session items to Host remember', async () => {
    const rememberSpy = vi.fn(async (): Promise<EntryActionResult> => ({ state: 'active' }))
    const harness = createBackupHookHarness()

    const { result } = renderHook(() => useMemoryBackupActions({
      data: makePageView([]),
      exportableRecords: [],
      t: translate,
      tRef: harness.tRef,
      owner: false,
      ready: true,
      busy: false,
      memoryFiltered: false,
      mountedRef: harness.mountedRef,
      actionWorkspaceId: undefined,
      actionSessionId: TEST_SESSION_ID,
      loadGraphRecords: undefined,
      remember: rememberSpy,
      performStable: harness.performStable,
      setActionFailed: harness.setActionFailed,
      setFeedback: harness.setFeedback,
    }))

    const backup = JSON.stringify({
      schemaVersion: 2,
      exportedAt: '2026-12-27T00:00:00.000Z',
      items: [
        {
          body: 'Workspace build script uses pnpm workspace filters',
          category: 'user_fact',
          domain: 'project',
          scopeKind: 'workspace',
          pinned: true,
        },
        {
          body: 'Current session debug port is 9229',
          category: 'shared_experience',
          domain: 'project',
          scopeKind: 'session',
          pinned: false,
        },
        {
          body: 'Always prefer concise commit messages',
          category: 'user_fact',
          domain: 'daily',
          scopeKind: 'global',
          pinned: false,
        },
      ],
    })

    await act(async () => {
      await result.current.handleImportMemoryFile(
        createFakeFileChangeEvent(new File([backup], 'session-view.json', { type: 'application/json' })),
      )
    })
    await act(async () => {
      result.current.confirmImportMemories()
    })

    await waitFor(() => {
      expect(result.current.importReceipt?.imported).toBe(3)
    })
    expect(result.current.importReceipt).toEqual({
      imported: 3,
      drafts: 0,
      skippedWorkspace: 0,
      skippedSession: 0,
      skippedReasons: [],
    })
    expect(rememberSpy).toHaveBeenCalledTimes(3)
    expect(rememberSpy).toHaveBeenNthCalledWith(
      1,
      'Workspace build script uses pnpm workspace filters',
      'user_fact',
      'workspace',
      undefined,
      expect.any(AbortSignal),
    )
    expect(rememberSpy).toHaveBeenNthCalledWith(
      2,
      'Current session debug port is 9229',
      'shared_experience',
      'session',
      undefined,
      expect.any(AbortSignal),
    )
    expect(rememberSpy).toHaveBeenNthCalledWith(
      3,
      'Always prefer concise commit messages',
      'user_fact',
      'global',
      undefined,
      expect.any(AbortSignal),
    )
  })
})

describe('CompanionPage handleRemember fail-closed scope enforcement', () => {
  it('resolveOwnerRememberScope rejects unbound workspace and session requests instead of escalating to global', () => {
    expect(resolveOwnerRememberScope('workspace', { actionWorkspaceId: undefined, actionSessionId: TEST_SESSION_ID }, translate)).toEqual({
      ok: false,
      message: zh.workspaceNeedsTarget,
    })
    expect(resolveOwnerRememberScope('session', { actionWorkspaceId: TEST_WORKSPACE_ID, actionSessionId: undefined }, translate)).toEqual({
      ok: false,
      message: zh.sessionNeedsTarget,
    })
    expect(resolveOwnerRememberScope('workspace', { actionWorkspaceId: TEST_WORKSPACE_ID, actionSessionId: TEST_SESSION_ID }, translate)).toEqual({
      ok: true,
      scope: { kind: 'workspace', workspaceId: TEST_WORKSPACE_ID },
    })
    expect(resolveOwnerRememberScope('session', { actionWorkspaceId: undefined, actionSessionId: TEST_SESSION_ID }, translate)).toEqual({
      ok: true,
      scope: { kind: 'session', sessionId: TEST_SESSION_ID },
    })
    expect(resolveOwnerRememberScope('global', {}, translate)).toEqual({
      ok: true,
      scope: { kind: 'global' },
    })
    expect(resolveOwnerRememberScope(undefined, {}, translate)).toEqual({
      ok: true,
      scope: { kind: 'global' },
    })
  })

  it('CompanionPage never escalates unbound workspace/session backup items to global and forwards concrete scopes when bound', async () => {
    const view = makePageView([])
    const preparedCommands: MemoryOwnerCommand[] = []
    const prepareMemory = vi.fn(async (command: MemoryOwnerCommand): Promise<MemoryOwnerPlan> => {
      preparedCommands.push(command)
      return {
        id: `plan-${String(preparedCommands.length)}`,
        requiresConfirmation: false,
        summary: command.kind,
        before: [],
        after: [],
        command,
      }
    })
    const commitMemory = vi.fn(async () => ({ write: { state: 'active' as const } }))
    const cancelMemory = vi.fn(async () => {})

    const mixedBackup = JSON.stringify({
      schemaVersion: 2,
      exportedAt: '2026-12-27T00:00:00.000Z',
      items: [
        { body: 'Scoped workspace architecture rule', category: 'user_fact', domain: 'project', scopeKind: 'workspace', pinned: false },
        { body: 'Scoped session temporary note', category: 'shared_experience', domain: 'daily', scopeKind: 'session', pinned: false },
        { body: 'Global stable writing style preference', category: 'user_fact', domain: 'daily', scopeKind: 'global', pinned: false },
      ],
    })

    const unboundProps: CompanionPageProps = {
      ...unusedGlobalStandardProps(),
      t: translate,
      useResource: (() => ({ status: 'live' as const, value: view, failure: undefined })) as CompanionPageProps['useResource'],
      useSessions: select => select({
        ids: [],
        phase: 'ready',
        projectionsBySession: {},
        byId: {},
      }),
      useWorkspaces: select => select({
        items: [],
        archivedSessionIds: [],
        pinnedSessionIds: [],
        state: 'idle',
        phase: 'ready',
        error: null,
      }),
      prepareMemory,
      commitMemory,
      cancelMemory,
    }

    const unboundRender = render(React.createElement(CompanionPage, unboundProps))
    const unboundInput = screen.getByLabelText(zh.memoryImportInputAria) as HTMLInputElement
    await act(async () => {
      fireEvent.change(unboundInput, {
        target: { files: [new File([mixedBackup], 'unbound-owner.json', { type: 'application/json' })] },
      })
    })
    const unboundDialog = await screen.findByRole('dialog', { name: zh.memoryImportModalTitle })
    await act(async () => {
      fireEvent.click(within(unboundDialog).getByRole('button', { name: translate('memoryImportConfirmAction', { count: 3 }) }))
    })
    await waitFor(() => {
      expect(prepareMemory).toHaveBeenCalledTimes(1)
    })
    expect(preparedCommands).toEqual([
      {
        kind: 'remember',
        text: 'Global stable writing style preference',
        category: 'user_fact',
        scope: { kind: 'global' },
      },
    ])
    const alertText = screen.getByRole('alert').textContent ?? ''
    expect(alertText).toContain(zh.workspaceNeedsTarget)
    expect(alertText).toContain(zh.sessionNeedsTarget)
    unboundRender.unmount()

    preparedCommands.length = 0
    prepareMemory.mockClear()

    const boundProps: CompanionPageProps = {
      ...unusedGlobalStandardProps(),
      t: translate,
      useResource: (() => ({ status: 'live' as const, value: view, failure: undefined })) as CompanionPageProps['useResource'],
      useSessions: select => select({
        ids: [TEST_SESSION_ID],
        phase: 'ready',
        projectionsBySession: {},
        byId: {
          [TEST_SESSION_ID]: {
            id: TEST_SESSION_ID,
            displayTitle: 'Main root session',
            updatedAt: 100,
            running: false,
            blank: false,
            retainedBy: { mainView: 1 },
          },
        },
      }),
      useWorkspaces: select => select({
        items: [
          {
            workspaceId: TEST_WORKSPACE_ID,
            defaultEnvironmentId: 'env-test' as Parameters<Parameters<CompanionPageProps['useWorkspaces']>[0]>[0]['items'][number]['defaultEnvironmentId'],
            title: 'Avenlo',
            path: '/repo/avenlo',
            sessionIds: [TEST_SESSION_ID],
            createdAt: '2026-12-27',
            updatedAt: '2026-12-27',
          },
        ],
        archivedSessionIds: [],
        pinnedSessionIds: [],
        state: 'idle',
        phase: 'ready',
        error: null,
      }),
      prepareMemory,
      commitMemory,
      cancelMemory,
    }

    render(React.createElement(CompanionPage, boundProps))
    const boundInput = screen.getByLabelText(zh.memoryImportInputAria) as HTMLInputElement
    await act(async () => {
      fireEvent.change(boundInput, {
        target: { files: [new File([mixedBackup], 'bound-owner.json', { type: 'application/json' })] },
      })
    })
    const boundDialog = await screen.findByRole('dialog', { name: zh.memoryImportModalTitle })
    await act(async () => {
      fireEvent.click(within(boundDialog).getByRole('button', { name: translate('memoryImportConfirmAction', { count: 3 }) }))
    })
    await waitFor(() => {
      expect(prepareMemory).toHaveBeenCalledTimes(3)
    })
    expect(preparedCommands).toEqual([
      {
        kind: 'remember',
        text: 'Scoped workspace architecture rule',
        category: 'user_fact',
        scope: { kind: 'workspace', workspaceId: TEST_WORKSPACE_ID },
      },
      {
        kind: 'remember',
        text: 'Scoped session temporary note',
        category: 'shared_experience',
        scope: { kind: 'session', sessionId: TEST_SESSION_ID },
      },
      {
        kind: 'remember',
        text: 'Global stable writing style preference',
        category: 'user_fact',
        scope: { kind: 'global' },
      },
    ])
  })
})
