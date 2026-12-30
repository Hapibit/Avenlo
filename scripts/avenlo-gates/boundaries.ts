/**
 * Architectural & Poteto Layer-2 boundary AST rules:
 * - Alias-aware `sessionController.prompt()`, `pluginState.register()`, and `systemPrompt.context()`
 * - Dominance-aware `no-raw-ctx-plan-mode` (rejecting sibling/early raw `ctx.get('planMode')`)
 * - `no-timed-webrtc-unmute`, `memory-content-keys-exhaustive`, `no-cross-service-reflect-apply`
 * - `no-duplicate-contracts-regex` (ban re-declaring `SPEAKER_PREFIX_RE` / `NT_DEVICE_PREFIX_RE` outside `contracts`)
 * - Companion persona CAS & subagent boundaries
 * - Unbound `Reflect.get(...)(...)`, raw `Reflect.get(args, ...)`, and `defineTool` contracts
 *
 * @module scripts/avenlo-gates/boundaries
 */

import ts from 'typescript'
import { avenloHostPackageName, classifyAvenloFile } from './corpus.ts'
import {
  findPlanModeViolationsFromAst,
  resolveStaticStringExpr,
  unwrapTypeWrappers,
} from './plan-mode-dominance.ts'
import {
  collectStringConstants,
  containsIdentifier,
  getObjectProperty,
  lineOf,
  normalizePosix,
  unwrapParens,
  type AvenloInvariantViolation,
} from './types.ts'

/** Approved `ctx.pluginState.register(domain)` owners by Avenlo package directory name. */
export const ALLOWED_PLUGIN_STATE_DOMAINS: Readonly<Record<string, readonly string[]>> = {
  companion: ['avenlo-companion', 'avenlo-companion-posture'],
  graph: ['avenlo-graph-selection'],
  observation: ['avenlo-observation'],
  pet: ['avenlo-pet'],
  voice: ['avenlo-voice'],
}

function parseTs(file: string, source: string): { readonly norm: string; readonly sf: ts.SourceFile } {
  const norm = normalizePosix(file)
  return { norm, sf: ts.createSourceFile(norm, source, ts.ScriptTarget.Latest, true) }
}

function addViolation(
  out: AvenloInvariantViolation[],
  norm: string,
  sf: ts.SourceFile,
  node: ts.Node | number,
  rule: string,
  what: string,
): void {
  out.push({ file: norm, line: typeof node === 'number' ? node : lineOf(sf, node), rule, what })
}

type TrackedServiceKey = 'sessionController' | 'pluginState' | 'systemPrompt'

function extractDirectServiceAccess(expr: ts.Expression): TrackedServiceKey | undefined {
  const inner = unwrapTypeWrappers(expr)
  if (ts.isPropertyAccessExpression(inner)) {
    const prop = inner.name.text
    if (prop === 'sessionController' || prop === 'pluginState' || prop === 'systemPrompt') return prop
  }
  if (ts.isCallExpression(inner) && ts.isPropertyAccessExpression(inner.expression) && inner.expression.name.text === 'get' && inner.arguments.length === 1) {
    const arg = inner.arguments[0]
    if (arg !== undefined && ts.isStringLiteralLike(arg) && (arg.text === 'sessionController' || arg.text === 'pluginState' || arg.text === 'systemPrompt')) {
      return arg.text
    }
  }
  return undefined
}

function collectServiceAliases(sf: ts.SourceFile): Map<string, TrackedServiceKey> {
  const aliases = new Map<string, TrackedServiceKey>()
  const visit = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node) && node.initializer !== undefined) {
      if (ts.isIdentifier(node.name)) {
        const direct = extractDirectServiceAccess(node.initializer)
        if (direct !== undefined) aliases.set(node.name.text, direct)
      } else if (ts.isObjectBindingPattern(node.name)) {
        for (const el of node.name.elements) {
          let propName: string | undefined
          if (el.propertyName === undefined) propName = ts.isIdentifier(el.name) ? el.name.text : undefined
          else if (ts.isIdentifier(el.propertyName) || ts.isStringLiteralLike(el.propertyName)) propName = el.propertyName.text
          if ((propName === 'sessionController' || propName === 'pluginState' || propName === 'systemPrompt') && ts.isIdentifier(el.name)) {
            aliases.set(el.name.text, propName)
          }
        }
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return aliases
}

function resolveTrackedService(
  target: ts.Expression,
  aliases: ReadonlyMap<string, TrackedServiceKey>,
): TrackedServiceKey | undefined {
  const direct = extractDirectServiceAccess(target)
  if (direct !== undefined) return direct
  const inner = unwrapParens(target)
  if (ts.isIdentifier(inner)) {
    if (inner.text === 'sessionController' || inner.text === 'pluginState' || inner.text === 'systemPrompt') {
      return inner.text
    }
    return aliases.get(inner.text)
  }
  return undefined
}

/**
 * Check plugin-state domain isolation, forbidden `MODEL_CONTEXT` access (outside `plugin-state`
 * itself), and forbidden `sessionController.prompt()` spoofing (including `ctx.get(...)` and aliases).
 */
export function findPluginStateViolationsFromAst(
  norm: string,
  sf: ts.SourceFile,
  packageConstants: ReadonlyMap<string, string> = new Map(),
): AvenloInvariantViolation[] {
  const localConstants = new Map<string, string>(packageConstants)
  collectStringConstants(sf, localConstants)
  const aliases = collectServiceAliases(sf)
  const pkgName = avenloHostPackageName(norm)
  const violations: AvenloInvariantViolation[] = []

  const visit = (node: ts.Node): void => {
    if (pkgName !== 'plugin-state' && ts.isIdentifier(node) && node.text === 'MODEL_CONTEXT') {
      addViolation(violations, norm, sf, node, 'plugin-state-no-model-context', 'Avenlo plugins must not access internal plugin-state symbol MODEL_CONTEXT')
    }

    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      const prop = node.expression.name.text
      const service = resolveTrackedService(node.expression.expression, aliases)

      if (prop === 'prompt' && service === 'sessionController') {
        addViolation(violations, norm, sf, node, 'no-direct-session-prompt', 'Avenlo plugins must not call sessionController.prompt() directly (including via ctx.get or aliases) for non-human inputs')
      }

      if (prop === 'register' && service === 'pluginState') {
        if (pkgName === 'knowledge') {
          addViolation(violations, norm, sf, node, 'knowledge-not-in-plugin-state', 'packages/avenlo/knowledge must remain an independent plugin and never register into pluginState')
        } else if (pkgName !== undefined) {
          const allowed = ALLOWED_PLUGIN_STATE_DOMAINS[pkgName] ?? []
          const firstArg = node.arguments[0]
          let domain: string | undefined
          if (firstArg !== undefined) {
            if (ts.isStringLiteralLike(firstArg)) domain = firstArg.text
            else if (ts.isIdentifier(firstArg)) domain = localConstants.get(firstArg.text)
          }
          if (domain === undefined || !allowed.includes(domain)) {
            addViolation(
              violations,
              norm,
              sf,
              node,
              'plugin-state-domain-ownership',
              `package "${pkgName}" registered unapproved pluginState domain "${domain ?? firstArg?.getText(sf) ?? '<missing>'}" (allowed: ${allowed.join(', ') || 'none'})`,
            )
          }
        }
      }
    }

    ts.forEachChild(node, visit)
  }

  visit(sf)
  return violations
}

/** Check plugin-state domain isolation and `sessionController.prompt()` bans in one file. */
export function findPluginStateViolations(
  file: string,
  source: string,
  packageConstants: ReadonlyMap<string, string> = new Map(),
): AvenloInvariantViolation[] {
  const { norm, sf } = parseTs(file, source)
  return findPluginStateViolationsFromAst(norm, sf, packageConstants)
}

/**
 * Verify every `systemPrompt.context({ ... })` call (including `ctx.get('systemPrompt')` and aliases)
 * sets `required: true` (except optional `plugin-state:current` inside `packages/avenlo/plugin-state`)
 * and `interpolate: false`, and never leaks `avenloMemoryDigest` into expression.
 */
export function findProtectedContextViolationsFromAst(norm: string, sf: ts.SourceFile): AvenloInvariantViolation[] {
  const aliases = collectServiceAliases(sf)
  const pkgName = avenloHostPackageName(norm)
  const violations: AvenloInvariantViolation[] = []

  const visit = (node: ts.Node): void => {
    if (
      ts.isCallExpression(node)
      && ts.isPropertyAccessExpression(node.expression)
      && node.expression.name.text === 'context'
      && resolveTrackedService(node.expression.expression, aliases) === 'systemPrompt'
    ) {
      const arg = node.arguments[0]
      if (arg === undefined || !ts.isObjectLiteralExpression(arg)) {
        addViolation(violations, norm, sf, node, 'protected-context-options', 'systemPrompt.context() must receive an object literal with required: true and interpolate: false')
      } else {
        const nameInit = getObjectProperty(arg, 'name')
        const contextName = nameInit !== undefined && ts.isStringLiteralLike(nameInit) ? nameInit.text : undefined
        const isOptionalPluginStateCurrent = pkgName === 'plugin-state' && contextName === 'plugin-state:current'
        const requiredInit = getObjectProperty(arg, 'required')
        const interpolateInit = getObjectProperty(arg, 'interpolate')
        if (!isOptionalPluginStateCurrent && requiredInit?.kind !== ts.SyntaxKind.TrueKeyword) {
          addViolation(violations, norm, sf, node, 'protected-context-required', 'systemPrompt.context() in Avenlo must set required: true so compaction/suppression cannot drop live state')
        }
        if (interpolateInit?.kind !== ts.SyntaxKind.FalseKeyword) {
          addViolation(violations, norm, sf, node, 'protected-context-interpolate', 'systemPrompt.context() in Avenlo must set interpolate: false to prevent template injection')
        }
        const textInit = getObjectProperty(arg, 'text')
        if (contextName === 'avenlo-companion:expression' && textInit !== undefined && containsIdentifier(textInit, 'avenloMemoryDigest')) {
          addViolation(violations, norm, sf, textInit, 'expression-no-memory-digest', 'avenlo-companion:expression must not inject avenloMemoryDigest into main session context')
        }
      }
    }
    ts.forEachChild(node, visit)
  }

  visit(sf)
  return violations
}

/** Check `systemPrompt.context(...)` invariants in one file. */
export function findProtectedContextViolations(file: string, source: string): AvenloInvariantViolation[] {
  const { norm, sf } = parseTs(file, source)
  return findProtectedContextViolationsFromAst(norm, sf)
}

const ALLOWED_APPLY_BASE_METHODS = new Set(['previewPersona', 'updatePersona'])

/** Check companion base-persona CAS boundaries and `assertLiveRootSession` subagent guards. */
export function findCompanionBoundaryViolationsFromAst(norm: string, sf: ts.SourceFile): AvenloInvariantViolation[] {
  const violations: AvenloInvariantViolation[] = []

  if (norm === 'packages/avenlo/companion/src/store.ts') {
    const visitStore = (node: ts.Node, currentMethod?: string): void => {
      const nextMethod = ts.isMethodDeclaration(node) && ts.isIdentifier(node.name) ? node.name.text : currentMethod
      if (
        ts.isCallExpression(node)
        && ts.isIdentifier(node.expression)
        && node.expression.text === 'applyBase'
        && (nextMethod === undefined || !ALLOWED_APPLY_BASE_METHODS.has(nextMethod))
      ) {
        addViolation(
          violations,
          norm,
          sf,
          node,
          'companion-persona-cas-boundary',
          `applyBase() called inside "${nextMethod ?? '<top-level>'}" bypasses previewPersona/updatePersona CAS confirmation`,
        )
      }
      ts.forEachChild(node, (child) => { visitStore(child, nextMethod) })
    }
    visitStore(sf)
  }

  if (norm === 'packages/avenlo/companion/src/remote.ts') {
    const visitRemote = (node: ts.Node): void => {
      if (
        ts.isMethodDeclaration(node)
        && ts.isIdentifier(node.name)
        && node.name.text === 'assertLiveRootSession'
        && node.body !== undefined
      ) {
        const bodyText = node.body.getText(sf)
        if (!bodyText.includes('\'subagent\'') && !bodyText.includes('"subagent"')) {
          addViolation(violations, norm, sf, node, 'companion-root-session-subagent-guard', 'assertLiveRootSession must reject agents with session.header.origin === \'subagent\'')
        }
      }
      ts.forEachChild(node, visitRemote)
    }
    visitRemote(sf)
  }

  return violations
}

/** Check companion boundary invariants in one file. */
export function findCompanionBoundaryViolations(file: string, source: string): AvenloInvariantViolation[] {
  const { norm, sf } = parseTs(file, source)
  return findCompanionBoundaryViolationsFromAst(norm, sf)
}

function isReflectGetCall(expr: ts.Expression): expr is ts.CallExpression {
  const inner = unwrapTypeWrappers(expr)
  return ts.isCallExpression(inner)
    && ts.isPropertyAccessExpression(inner.expression)
    && ts.isIdentifier(inner.expression.expression)
    && inner.expression.expression.text === 'Reflect'
    && inner.expression.name.text === 'get'
}

/** Detect unbound `Reflect.get(obj, fn)(...)` and raw `Reflect.get(args, ...)` in `defineTool.execute()`. */
export function findReflectAndToolArgViolationsFromAst(norm: string, sf: ts.SourceFile): AvenloInvariantViolation[] {
  const violations: AvenloInvariantViolation[] = []
  const toolArgParamStack: string[] = []
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && isReflectGetCall(node.expression)) {
      violations.push({
        file: norm,
        line: lineOf(sf, node),
        rule: 'no-unbound-reflect-get-call',
        what: 'do not invoke Reflect.get(obj, method)(...) directly without binding `this`; use Reflect.apply(fn, obj, [...])',
      })
    }
    if (toolArgParamStack.length > 0 && ts.isCallExpression(node) && isReflectGetCall(node)) {
      const targetArg = node.arguments[0]
      if (targetArg !== undefined && ts.isIdentifier(targetArg) && toolArgParamStack.includes(targetArg.text)) {
        violations.push({
          file: norm,
          line: lineOf(sf, node),
          rule: 'no-raw-reflect-get-tool-args',
          what: `avoid ad-hoc Reflect.get(${targetArg.text}, ...) inside defineTool.execute(); use a strict alias normalizer that rejects wrong types and conflicting dual keys`,
        })
      }
    }
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'defineTool' && node.arguments[0] !== undefined && ts.isObjectLiteralExpression(node.arguments[0])) {
      for (const prop of node.arguments[0].properties) {
        const isExecName = (ts.isMethodDeclaration(prop) || ts.isPropertyAssignment(prop))
          && (ts.isIdentifier(prop.name) || ts.isStringLiteralLike(prop.name)) && prop.name.text === 'execute'
        let execFn: ts.FunctionLikeDeclaration | undefined
        if (isExecName && ts.isMethodDeclaration(prop)) execFn = prop
        else if (isExecName && ts.isPropertyAssignment(prop)
          && (ts.isArrowFunction(prop.initializer) || ts.isFunctionExpression(prop.initializer))) {
          execFn = prop.initializer
        }
        const firstParam = execFn?.parameters[0]
        if (firstParam !== undefined && ts.isIdentifier(firstParam.name)) {
          toolArgParamStack.push(firstParam.name.text)
          ts.forEachChild(prop, visit)
          toolArgParamStack.pop()
          continue
        }
        visit(prop)
      }
      return
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return violations
}

/** Check `Reflect.get` and tool-arg contract hygiene in one file. */
export function findReflectAndToolArgViolations(file: string, source: string): AvenloInvariantViolation[] {
  const { norm, sf } = parseTs(file, source)
  return findReflectAndToolArgViolationsFromAst(norm, sf)
}

function collectStaticToolNames(expr: ts.Expression, constants: ReadonlyMap<string, string>): string[] {
  const inner = unwrapTypeWrappers(expr)
  const single = resolveStaticStringExpr(inner, constants)
  if (single !== undefined) return [single]
  return ts.isConditionalExpression(inner)
    ? [...collectStaticToolNames(inner.whenTrue, constants), ...collectStaticToolNames(inner.whenFalse, constants)]
    : []
}

/** Validate `defineTool({...})` descriptions, non-empty enums, and unique `avenlo_*` names. */
export function findToolContractViolationsFromAst(
  norm: string,
  sf: ts.SourceFile,
  constants: ReadonlyMap<string, string>,
  seenToolNames?: Map<string, { readonly file: string; readonly line: number }>,
): AvenloInvariantViolation[] {
  const violations: AvenloInvariantViolation[] = []

  const visit = (node: ts.Node): void => {
    if (
      ts.isCallExpression(node)
      && ts.isIdentifier(node.expression)
      && node.expression.text === 'defineTool'
      && node.arguments[0] !== undefined
      && ts.isObjectLiteralExpression(node.arguments[0])
    ) {
      const obj = node.arguments[0]
      let nameProp: ts.PropertyAssignment | undefined
      let descProp: ts.PropertyAssignment | undefined
      let paramsProp: ts.PropertyAssignment | undefined
      for (const prop of obj.properties) {
        if (!ts.isPropertyAssignment(prop)) continue
        const key = ts.isIdentifier(prop.name) || ts.isStringLiteralLike(prop.name) ? prop.name.text : undefined
        if (key === 'name') nameProp = prop
        else if (key === 'description') descProp = prop
        else if (key === 'parameters') paramsProp = prop
      }

      if (descProp === undefined) {
        addViolation(violations, norm, sf, obj, 'no-empty-tool-description', 'defineTool({...}) must declare a non-empty description so the model understands when and how to call the tool')
      } else {
        for (const staticDesc of collectStaticToolNames(descProp.initializer, constants)) {
          if (staticDesc.trim().length < 10) {
            addViolation(violations, norm, sf, descProp, 'no-empty-tool-description', `defineTool description is too short (${String(staticDesc.trim().length)} chars); provide a clear, actionable contract`)
            break
          }
        }
      }

      if (seenToolNames !== undefined && nameProp !== undefined) {
        const names = collectStaticToolNames(nameProp.initializer, constants)
        const line = lineOf(sf, nameProp)
        for (const toolName of names) {
          if (!toolName.startsWith('avenlo_')) continue
          const prev = seenToolNames.get(toolName)
          if (prev !== undefined) {
            addViolation(violations, norm, sf, line, 'no-duplicate-avenlo-tool-names', `duplicate avenlo tool name "${toolName}" (first declared at ${prev.file}:${String(prev.line)})`)
          } else {
            seenToolNames.set(toolName, { file: norm, line })
          }
        }
      }

      if (paramsProp !== undefined) {
        const scanParams = (pNode: ts.Node): void => {
          if (
            ts.isPropertyAssignment(pNode)
            && (ts.isIdentifier(pNode.name) || ts.isStringLiteralLike(pNode.name))
            && pNode.name.text === 'enum'
          ) {
            const enumInit = unwrapTypeWrappers(pNode.initializer)
            if (ts.isArrayLiteralExpression(enumInit) && enumInit.elements.length === 0) {
              addViolation(violations, norm, sf, pNode, 'no-empty-tool-param-enum', 'tool parameter enum must not be empty (an empty enum makes the tool uncallable)')
            }
          }
          ts.forEachChild(pNode, scanParams)
        }
        scanParams(paramsProp.initializer)
      }
    }

    ts.forEachChild(node, visit)
  }

  visit(sf)
  return violations
}

/** Validate `defineTool({...})` contracts across multiple files. */
export function findToolContractViolations(
  entries: ReadonlyArray<{ readonly file: string; readonly source: string }>,
): AvenloInvariantViolation[] {
  const seenToolNames = new Map<string, { readonly file: string; readonly line: number }>()
  const constants = new Map<string, string>()
  const parsed = entries.map((entry) => {
    const norm = normalizePosix(entry.file)
    const sf = ts.createSourceFile(norm, entry.source, ts.ScriptTarget.Latest, true)
    collectStringConstants(sf, constants)
    return { norm, sf }
  })
  const violations: AvenloInvariantViolation[] = []
  for (const { norm, sf } of parsed) {
    violations.push(...findToolContractViolationsFromAst(norm, sf, constants, seenToolNames))
  }
  return violations
}

/** Explicit allowlist for legitimate non-service dynamic JS `Reflect.apply` dispatch. */
const REFLECT_APPLY_ALLOWLIST = new Set<string>([
  'packages/avenlo/voice/src/local-sapi-tts.ts', // Node handle ref/unref
])

function isReflectApplyCall(node: ts.CallExpression): boolean {
  const callee = unwrapParens(node.expression)
  if (
    ts.isPropertyAccessExpression(callee)
    && ts.isIdentifier(callee.expression)
    && callee.expression.text === 'Reflect'
    && callee.name.text === 'apply'
  ) {
    return true
  }
  return ts.isElementAccessExpression(callee)
    && ts.isIdentifier(callee.expression)
    && callee.expression.text === 'Reflect'
    && ts.isStringLiteralLike(callee.argumentExpression)
    && callee.argumentExpression.text === 'apply'
}

/** Shared contract regex names that must only be declared in `packages/avenlo/contracts/`. */
const DUPLICATE_CONTRACTS_REGEX_NAMES: ReadonlySet<string> = new Set([
  'SPEAKER_PREFIX_RE',
  'NT_DEVICE_PREFIX_RE',
])

/**
 * Enforce Poteto Layer-2 guiding invariants encoded from real historical regressions:
 * 1. `no-raw-ctx-plan-mode`: every `*.get('planMode')` must be dominated by `serviceFor(..., 'planMode')`.
 * 2. `no-timed-webrtc-unmute`: WebRTC `<audio>` must never unmute inside a fixed `setTimeout`.
 * 3. `memory-content-keys-exhaustive`: `store-usage.ts` must cover `keyof MemoryRecord` via `satisfies`.
 * 4. `no-cross-service-reflect-apply`: ban `Reflect.apply(...)` in `packages/avenlo/<pkg>/src/` outside the explicit allowlist.
 * 5. `no-duplicate-contracts-regex`: ban re-declaring `SPEAKER_PREFIX_RE` or `NT_DEVICE_PREFIX_RE` outside `packages/avenlo/contracts/`.
 */
export function findPotetoBoundaryViolationsFromAst(
  norm: string,
  sf: ts.SourceFile,
): AvenloInvariantViolation[] {
  const violations: AvenloInvariantViolation[] = []
  const category = classifyAvenloFile(norm)

  if (
    norm.startsWith('packages/avenlo/')
    && !norm.startsWith('packages/avenlo/contracts/')
    && !norm.includes('/tests/')
    && !norm.includes('/__tests__/')
  ) {
    const scanContractRegexDupes = (node: ts.Node): void => {
      if (
        (ts.isVariableDeclaration(node) || ts.isPropertyDeclaration(node))
        && ts.isIdentifier(node.name)
        && DUPLICATE_CONTRACTS_REGEX_NAMES.has(node.name.text)
      ) {
        addViolation(
          violations,
          norm,
          sf,
          node,
          'no-duplicate-contracts-regex',
          'import `SPEAKER_PREFIX_RE` / `stripLeadingSpeakerPrefixes` or '
            + '`hasBlockedWindowsDevicePrefix` from `@deepseek-ai/dsh-avenlo-contracts` '
            + `instead of re-declaring local regex copies ("${node.name.text}")`,
        )
      }
      ts.forEachChild(node, scanContractRegexDupes)
    }
    scanContractRegexDupes(sf)
  }

  if ((category === 'host' || category === 'session-controller') && !norm.includes('/__tests__/')) {
    violations.push(...findPlanModeViolationsFromAst(norm, sf))
  }

  if (norm.startsWith('packages/avenlo/voice/src/')) {
    const scanTimers = (node: ts.Node): void => {
      if (ts.isCallExpression(node)) {
        let callee: string | undefined
        if (ts.isIdentifier(node.expression)) {
          callee = node.expression.text
        } else if (ts.isPropertyAccessExpression(node.expression)) {
          callee = node.expression.name.text
        }
        if (callee === 'setTimeout' && node.arguments[0] !== undefined) {
          const checkBody = (inner: ts.Node): void => {
            if (
              ts.isBinaryExpression(inner)
              && inner.operatorToken.kind === ts.SyntaxKind.EqualsToken
              && ts.isPropertyAccessExpression(inner.left)
              && inner.left.name.text === 'muted'
              && inner.right.kind === ts.SyntaxKind.FalseKeyword
            ) {
              addViolation(
                violations,
                norm,
                sf,
                inner,
                'no-timed-webrtc-unmute',
                'Do not unmute WebRTC audio inside a fixed setTimeout; gate unmute on fresh response.create/created/output_audio_buffer.started while !muted (see packages/avenlo/voice/src/client/aliyun-webrtc.ts)',
              )
            }
            ts.forEachChild(inner, checkBody)
          }
          checkBody(node.arguments[0])
        }
      }
      ts.forEachChild(node, scanTimers)
    }
    scanTimers(sf)
  }

  if (norm === 'packages/avenlo/memory/src/store-usage.ts') {
    const keyState = { hasExhaustiveCheck: false }
    const scanExhaustive = (node: ts.Node): void => {
      if (
        ts.isVariableDeclaration(node)
        && ts.isIdentifier(node.name)
        && node.name.text === 'CONTENT_KEY_MODES'
        && node.initializer !== undefined
        && ts.isSatisfiesExpression(node.initializer)
        && node.initializer.type.getText(sf).includes('keyof MemoryRecord')
      ) {
        keyState.hasExhaustiveCheck = true
      }
      ts.forEachChild(node, scanExhaustive)
    }
    scanExhaustive(sf)
    if (!keyState.hasExhaustiveCheck) {
      addViolation(
        violations,
        norm,
        sf,
        1,
        'memory-content-keys-exhaustive',
        'packages/avenlo/memory/src/store-usage.ts must define CONTENT_KEY_MODES with a `satisfies` constraint over `keyof MemoryRecord` so new MemoryRecord fields never silently bypass revision diffs',
      )
    }
  }

  if (category === 'host' && !norm.includes('/__tests__/') && !REFLECT_APPLY_ALLOWLIST.has(norm)) {
    const scanReflectApply = (node: ts.Node): void => {
      if (ts.isCallExpression(node) && isReflectApplyCall(node)) {
        addViolation(
          violations,
          norm,
          sf,
          node,
          'no-cross-service-reflect-apply',
          'Do not use Reflect.apply(...) in Avenlo source; use typed structural service guards (service-contracts.ts / `value is ServicePort` + `ctx.get(...)`) instead',
        )
      }
      ts.forEachChild(node, scanReflectApply)
    }
    scanReflectApply(sf)
  }

  return violations
}

/** Check Poteto Layer-2 guiding invariants for one source file. */
export function findPotetoBoundaryViolations(file: string, source: string): AvenloInvariantViolation[] {
  const { norm, sf } = parseTs(file, source)
  return findPotetoBoundaryViolationsFromAst(norm, sf)
}
