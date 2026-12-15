/** Runtime plugin trees shared by Agents selecting one preset revision. */
import { Context, type Fiber } from '@deepseek-ai/cordis'
import { EntryTree, type Entry, type EntryOptions } from '@deepseek-ai/cordis-plugin-loader'
import { prepareProfileEntries } from '@deepseek-ai/dsh-app-boot'
import type { PresetDefinition } from './definition.ts'
import { scopeOf, type ScopeKey } from '@deepseek-ai/dsh-scope'

/** In-memory Loader tree; only the profile configuration editor persists definitions. */
class PresetTree extends EntryTree {
  constructor(ctx: Context) {
    const owner = ctx.fiber.entry
    const subtree = owner?.subtree
    const subgroup = owner?.subgroup
    super(ctx)
    if (owner !== undefined) {
      if (subtree === undefined) delete owner.subtree
      else owner.subtree = subtree
      if (subgroup === undefined) delete owner.subgroup
      else owner.subgroup = subgroup
    }
  }

  override write(): void {}
}

/** One live revision shared by Agents and scoped readers. */
export interface PresetMount {
  /** The preset the subtree was composed from. */
  readonly presetId: string
  /** The mounted subtree's fiber. */
  readonly fiber: Fiber
  /** Loader entry tree whose active rows form this standing composition. */
  readonly tree: EntryTree
  /** The standing scope key agents are parented to (undefined only in torn-down records). */
  readonly key: ScopeKey | undefined
  /** Structured warnings for optional plugin rows isolated during mount; omitted when empty. */
  readonly warnings?: readonly OptionalRowWarning[]
}

/** Failure category recorded when an optional preset plugin row is fault-isolated. */
export type OptionalRowFailureKind =
  | 'disabled-expr'
  | 'never-started'
  | 'activation-failed'
  | 'missing-dependencies'
  | 'leaked-service'

/** Structured diagnostic emitted when an optional preset plugin fails without blocking the preset. */
export interface OptionalRowWarning {
  /** Entry identifier within the preset tree. */
  readonly entryId: string
  /** Declared module specifier of the failing plugin row. */
  readonly pluginName: string
  /** Machine-readable failure classification. */
  readonly kind: OptionalRowFailureKind
  /** Human-readable diagnostic message. */
  readonly message: string
  /** Missing injected service names when {@link kind} is `'missing-dependencies'`. */
  readonly missingServices?: readonly string[]
  /** Leaked root-realm service names when {@link kind} is `'leaked-service'`. */
  readonly leakedServices?: readonly string[]
}

/** Options controlling how {@link auditRows} classifies optional rows. */
export interface AuditRowsOptions {
  /**
   * When true, optional rows still waiting for dependencies (typically after the
   * Host loader tree has settled) are fault-isolated as warnings rather than
   * remaining in `pending`.
   */
  readonly isolatePendingOptional?: boolean
}

interface IsolatedOptionalRecord {
  readonly options: EntryOptions
  readonly fiber: Fiber | undefined
  readonly warning: OptionalRowWarning
}

const isolatedOptionalEntries = new WeakMap<Entry, IsolatedOptionalRecord>()

/**
 * Whether an entry inside `tree` is marked `optional: true` directly or
 * inherits it from an enclosing group within the same tree.
 */
function isOptionalEntry(entry: Entry, tree: EntryTree): boolean {
  let current: Entry = entry
  for (;;) {
    if ((current.options as { readonly optional?: unknown }).optional === true) {
      return true
    }
    if (current.parent.tree !== tree) break
    const parentEntry: Entry | undefined = current.parent.ctx.fiber.entry
    if (parentEntry === undefined || parentEntry.parent.tree !== tree) break
    current = parentEntry
  }
  return false
}

/** Dispose an optional row's fiber cleanly and record its warning for idempotent re-audits. */
async function isolateOptionalEntry(
  entry: Entry,
  warning: OptionalRowWarning,
): Promise<OptionalRowWarning> {
  const fiber = entry.fiber
  isolatedOptionalEntries.set(entry, { options: entry.options, fiber, warning })
  if (fiber !== undefined) {
    try {
      await fiber.dispose()
    } catch {
      // Teardown failures on a broken optional row stay isolated from the preset.
    }
  }
  return warning
}

/**
 * Format a structured warning into a single diagnostic log line.
 * @param presetId - preset identifier associated with the isolated optional row.
 * @param warning - structured optional-row warning record.
 * @returns single-line diagnostic text suitable for logger output.
 */
export function formatOptionalRowWarning(presetId: string, warning: OptionalRowWarning): string {
  return `agent preset ${presetId}: isolated optional plugin [${warning.kind}] ${warning.message}`
}

/**
 * Whether `fiber` is `root` itself or is mounted anywhere inside its subtree.
 *
 * Membership is object identity. `uid` looks like a cheaper key but is a
 * per-registry counter, so fibers in two different roots collide on it and a
 * subtree in one runtime would be blamed for a service published in another.
 * @param fiber - the fiber to locate.
 * @param root - the subtree root to test membership against.
 * @returns true when `fiber` belongs to `root`'s subtree.
 */
function withinFiber(fiber: Fiber, root: Fiber): boolean {
  let current = fiber
  while (true) {
    if (current === root) return true
    const parent = current.parent.fiber
    if (parent === current) return false
    current = parent
  }
}

/**
 * Service names the mounted subtree published into the root realm.
 *
 * A provider without an `isolate` realm stores its implementation under the
 * root's symbol for that name, which is exactly the comparison below; a
 * provider inside an `isolate` realm stores under a realm-private symbol and
 * is correctly absent here.
 * @param ctx - any context of the runtime whose service store is inspected.
 * @param mount - the mounted subtree's fiber.
 * @returns the leaked service names in lexical order.
 */
export function leakedServices(ctx: Context, mount: Fiber): string[] {
  const store = ctx.reflect.store
  const rootIsolate = ctx.root[Context.isolate]
  const leaked: string[] = []
  for (const key of Object.getOwnPropertySymbols(store)) {
    const impl = store[key]
    /* v8 ignore next -- cordis deletes a store slot on disposal rather than
       clearing it, so an own symbol always resolves; the guard exists only
       because the store's index signature is optional. */
    if (impl === undefined) continue
    if (!withinFiber(impl.fiber, mount)) continue
    if (rootIsolate[impl.name] === key) leaked.push(impl.name)
  }
  return leaked.sort((left, right) => left.localeCompare(right))
}

/**
 * Read a service implementation owned by one retained preset, including isolated realms.
 *
 * Ownership is the same relation {@link leakedServices} reads, inverted: there
 * it names implementations a subtree published into the ROOT realm, here it
 * names the one this subtree published anywhere. Fiber membership is object
 * identity for the reason stated on {@link withinFiber}.
 *
 * @param ctx - any context of the runtime whose service store is inspected.
 * @param mount - the retained revision whose subtree owns the service.
 * @param name - the service name as the preset's rows resolve it.
 * @returns the implementation, or undefined when the mount provides none.
 */
export function serviceForMount<K extends string & keyof Context>(
  ctx: Context,
  mount: PresetMount,
  name: K,
): Context[K] | undefined {
  const store = ctx.reflect.store
  for (const key of Object.getOwnPropertySymbols(store)) {
    const impl = store[key]
    /* v8 ignore next -- cordis deletes a store slot on disposal rather than clearing it */
    if (impl === undefined) continue
    if (impl.name !== name) continue
    if (withinFiber(impl.fiber, mount.fiber)) return impl.value as Context[K]
  }
  return undefined
}

/** Rows that did not reach a usable state, each rendered as one diagnostic line. */
export interface RowAudit {
  /** Required rows that never started or whose import or activation rejected. */
  readonly failed: string[]
  /**
   * Rows waiting for a service the composition does not supply. A Host
   * provider still activating completes such a row later; only a settled Host
   * tree tells that case from a genuinely missing service.
   */
  readonly pending: string[]
  /**
   * Structured warnings for isolated optional rows; omitted when empty.
   */
  readonly warnings?: readonly OptionalRowWarning[]
}

/**
 * Audit the rows of a mounted subtree.
 *
 * Wait for the subtree, then report import failures, activation failures, and
 * rows waiting for services the composition does not supply. Rows marked
 * `optional: true` (directly or via a parent group) are isolated into `warnings`
 * instead of marking the composition failed.
 * @param tree - the mounted subtree.
 * @param options - optional classification controls for pending optional rows.
 * @returns failed and pending rows (plus `warnings` when optional rows failed).
 */
export async function auditRows(tree: EntryTree, options: AuditRowsOptions = {}): Promise<RowAudit> {
  await tree.await()
  const failed: string[] = []
  const pending: string[] = []
  const warnings: OptionalRowWarning[] = []
  for (const entry of tree.entries()) {
    const previous = isolatedOptionalEntries.get(entry)
    if (previous !== undefined && previous.options === entry.options && previous.fiber === entry.fiber) {
      warnings.push(previous.warning)
      continue
    }

    const optional = isOptionalEntry(entry, tree)
    let isDisabled = false
    try {
      isDisabled = entry.disabled
    } catch (error) {
      const detail = mountDetail(error)
      const message = `${entry.options.id} (${entry.options.name}): ${detail}`
      if (optional) {
        warnings.push(await isolateOptionalEntry(entry, {
          entryId: entry.options.id,
          pluginName: entry.options.name,
          kind: 'disabled-expr',
          message,
        }))
      } else {
        failed.push(message)
      }
      continue
    }
    if (isDisabled) continue

    const fiber = entry.fiber
    if (fiber === undefined) {
      const message = `${entry.options.id} (${entry.options.name}): never started`
      if (optional) {
        warnings.push(await isolateOptionalEntry(entry, {
          entryId: entry.options.id,
          pluginName: entry.options.name,
          kind: 'never-started',
          message,
        }))
      } else {
        failed.push(message)
      }
      continue
    }
    try {
      await fiber.await()
    } catch (error) {
      const detail = mountDetail(error)
      const message = `${entry.options.id} (${entry.options.name}): ${detail}`
      if (optional) {
        warnings.push(await isolateOptionalEntry(entry, {
          entryId: entry.options.id,
          pluginName: entry.options.name,
          kind: 'activation-failed',
          message,
        }))
      } else {
        failed.push(message)
      }
      continue
    }
    const missing = Object.keys(fiber.inject).filter(name => fiber.ctx.get(name) === undefined)
    if (missing.length > 0) {
      const message = `${entry.options.id} (${entry.options.name}): waiting for ${missing.join(', ')}`
      if (optional && options.isolatePendingOptional === true) {
        warnings.push(await isolateOptionalEntry(entry, {
          entryId: entry.options.id,
          pluginName: entry.options.name,
          kind: 'missing-dependencies',
          message,
          missingServices: missing,
        }))
      } else {
        pending.push(message)
      }
    }
  }
  return warnings.length === 0 ? { failed, pending } : { failed, pending, warnings }
}

/**
 * The causes of `error` whose detail its own message does not already carry.
 *
 * Aggregate errors carry separate member messages. A wrapper can preserve the
 * aggregate as its cause without including those messages in its own text.
 * @param error - the failure to read branches from.
 * @returns the branches to render beneath `error.message`, possibly empty.
 */
function detailBranches(error: Error): readonly unknown[] {
  if (error instanceof AggregateError) return error.errors
  return error.cause instanceof AggregateError ? error.cause.errors : []
}

/**
 * The reportable text of a mount failure.
 *
 * A plugin may reject with an aggregate or wrap one as its cause. Include its
 * member messages beneath the row diagnostic so each failure is visible.
 * @param error - the value the mount rejected with.
 * @returns a single-line-per-cause description.
 */
function mountDetail(error: unknown): string {
  if (!(error instanceof Error)) return String(error)
  const branches = detailBranches(error)
  if (branches.length === 0) return error.message
  return [
    error.message,
    ...branches.map(branch => `- ${mountDetail(branch).replaceAll('\n', '\n  ')}`),
  ].join('\n')
}

/**
 * Isolate any root-realm service leaks that originated inside optional entries
 * by disposing the offending optional fiber before strict leak validation runs.
 */
async function isolateOptionalLeakedServices(
  ctx: Context,
  rootFiber: Fiber,
  tree: EntryTree,
): Promise<OptionalRowWarning[]> {
  const store = ctx.reflect.store
  const rootIsolate = ctx.root[Context.isolate]
  const candidateEntries = [...tree.entries()].filter(
    entry => !entry.options.group && entry.fiber !== undefined && isOptionalEntry(entry, tree),
  )
  if (candidateEntries.length === 0) return []

  const leakedByEntry = new Map<Entry, string[]>()
  for (const key of Object.getOwnPropertySymbols(store)) {
    const impl = store[key]
    /* v8 ignore next -- cordis deletes a store slot on disposal rather than clearing it */
    if (impl === undefined) continue
    if (!withinFiber(impl.fiber, rootFiber) || rootIsolate[impl.name] !== key) continue
    const ownerEntry = candidateEntries.find(
      entry => entry.fiber !== undefined && withinFiber(impl.fiber, entry.fiber),
    )
    if (ownerEntry === undefined) continue
    const list = leakedByEntry.get(ownerEntry) ?? []
    list.push(impl.name)
    leakedByEntry.set(ownerEntry, list)
  }

  const warnings: OptionalRowWarning[] = []
  for (const [entry, names] of leakedByEntry) {
    const sortedNames = [...names].sort((left, right) => left.localeCompare(right))
    const warning = await isolateOptionalEntry(entry, {
      entryId: entry.options.id,
      pluginName: entry.options.name,
      kind: 'leaked-service',
      message: `${entry.options.id} (${entry.options.name}): Preset services require isolate realms: ${sortedNames.join(', ')}`,
      leakedServices: sortedNames,
    })
    warnings.push(warning)
  }
  return warnings
}

/** Load and audit one revision under its registry-owned scope.
 *
 * Required failed rows and root-realm service leaks reject the mount (fail-closed).
 * Rows marked `optional: true` that fail or leak are disposed/isolated and emitted
 * as structured warnings without breaking the preset. Rows waiting for a Host
 * service stay mounted: they activate by themselves once the provider finishes,
 * and the registry re-audits them after the Host tree settles.
 * Inside a profile, compatibility policy decides admission first: a row whose
 * plugin the profile denies mounts disabled, so the audit reads it as
 * intentionally inactive instead of reporting a failed import.
 * @param ctx Scope context inheriting the declaring Loader's resolution base.
 * @param id Preset identity.
 * @param plugins Declared Cordis entry list.
 * @returns The live tree; scope disposal owns its teardown.
 */
export async function mountPreset(ctx: Context, id: string, plugins: PresetDefinition['plugins']): Promise<PresetMount> {
  if (scopeOf(ctx) === undefined) throw new Error('agent-preset: mounting requires a scope')
  await ctx.fiber.await()
  const tree = new PresetTree(ctx)
  ctx.effect(() => () =>{  tree.root.stop() }, 'agent-preset.tree')
  await tree.root.update(prepareProfileEntries(ctx, plugins as EntryOptions[], ctx.baseUrl))
  const audit = await auditRows(tree)
  const leakWarnings = await isolateOptionalLeakedServices(ctx, ctx.fiber, tree)
  const warnings = [...(audit.warnings ?? []), ...leakWarnings]
  for (const warning of warnings) {
    ctx.logger.warn(formatOptionalRowWarning(id, warning))
  }
  const leaked = leakedServices(ctx, ctx.fiber)
  if (audit.failed.length > 0) throw new Error(audit.failed.join('\n'))
  if (leaked.length > 0) throw new Error(`Preset services require isolate realms: ${leaked.join(', ')}`)
  return {
    presetId: id,
    fiber: ctx.fiber,
    tree,
    key: scopeOf(ctx),
    ...(warnings.length === 0 ? {} : { warnings }),
  }
}
