/**
 * Permanent 7-layer structural regression gates encoding 8 real historical Wave 0-3 and
 * Opt Round 1-8 bug classes so they can never regress silently:
 * 1. `no-webserver-re-admit`: ban re-calling `*.admit(...)` or 2-arg `voiceRequestRejection` inside `webServer` handlers
 * 2. `no-static-t-in-toolview-inject`: ban static `t` injection on `'tool.call.toolview'` descriptors
 * 3. `no-remote-http-in-preview-url-prefix`: behavioral regex probe banning remote/XSS URLs in preview URL prefixes
 * 4. `no-tool-call-images-slot-collision`: ban `'tool.call.images'` registration/injection in `ui-avenlo-*`
 * 5. `no-runtime-tool-deferral-in-avenlo`: lock KV-cache immutability against runtime tool deferral re-entry
 * 6. `no-non-null-assertion-in-avenlo`: zero-tolerance AST ban on postfix `!` non-null assertions
 * 7. `no-unknown-casts-in-avenlo-tests`: zero-tolerance AST ban on double-unknown casts in Avenlo tests
 * 8. `no-non-client-chunk-files`: reject non-`client*.js` top-level Rolldown chunks in `ui-avenlo-<pkg>/lib/`
 *
 * @module scripts/avenlo-gates/historical-regressions
 */

import { globSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import ts from 'typescript'
import {
  collectDefineToolAliases,
  collectSlotBindings,
  collectWebServerBindings,
  createViolationReporter,
  extractStaticRegex,
  findHandlerNode,
  findLexicalBinding,
  forEachSolidElement,
  isDefineToolCallee,
  isReflectApplySlotCall,
  isSlotMethodExpr,
  isWebServerRegisterCall,
  parseTsFile,
  readMemberName,
  resolveLocalNode,
  staticPropName,
} from './historical-regressions-helpers.ts'
import { resolveStaticStringExpr, unwrapTypeWrappers } from './plan-mode-dominance.ts'
import { findUnknownCastViolationsFromAst } from './type-and-catch.ts'
import {
  collectStringConstants,
  normalizePosix,
  type AvenloInvariantViolation,
} from './types.ts'

/** Adversarial URL probes that preview/visual URL prefix regexes must never match. */
export const FORBIDDEN_PREVIEW_URL_PROBES = [
  'https://evil.example/a.png',
  'http://evil.example/a.png',
  '//evil.example/a.png',
  '/\\evil.example/a.png',
  'javascript:alert(1)',
  'data:image/svg+xml;base64,PHN2Zz4=',
] as const

/**
 * Pure offline helper modules exempt ONLY from deferral identifier/import checks in
 * `no-runtime-tool-deferral-in-avenlo` (still enforced against `defineTool({ name: 'avenlo_tools_search' })`).
 */
export const TOOL_DEFERRAL_HELPER_FILES: ReadonlySet<string> = new Set([
  'packages/avenlo/explain/src/tool-deferral-catalog.ts',
  'packages/avenlo/explain/src/tool-deferral-search.ts',
  'packages/avenlo/explain/src/tool-deferral-recovery.ts',
])

/** Allowed top-level chunk filename pattern (besides `index.js`) inside `ui-avenlo-<pkg>/lib/`. */
export const ALLOWED_CLIENT_CHUNK_RE = /^client(?:\.[A-Za-z0-9][A-Za-z0-9._-]*)?\.js$/

const PREVIEW_URL_BINDING_NAME_RE = /PREVIEW.*(?:URL|PREFIX)|VISUAL.*URL/i
const BANNED_DEFERRAL_IDENT_RE = /avenloToolDeferral|registerDeferredTools?|installToolDeferral/i
const BANNED_DEFERRAL_SPECIFIER_RE = /(?:avenloToolDeferral|registerDeferredTools?|installToolDeferral|tool-deferral(?:\.[cm]?[jt]s)?$)/i
const FORBIDDEN_IMAGE_SLOT = 'tool.call.images'
const TOOLVIEW_SLOT = 'tool.call.toolview'
const AVENLO_TOOLS_SEARCH_TOOL = 'avenlo_tools_search'
const AVENLO_TOOLS_SEARCH_IDENT = 'AVENLO_TOOLS_SEARCH_NAME'

/**
 * Rule 1 (`no-webserver-re-admit`): inside any `webServer.register(...)` or
 * `webServer.registerUpgrade(...)` handler (including transitive local helper functions
 * and local route-descriptor variables), reject `*.admit(...)` calls and
 * `voiceRequestRejection(ctx, req)` calls omitting the third admitted `peer` argument.
 * @param norm - POSIX-normalized repository-relative file path.
 * @param sf - Pre-parsed TypeScript source file.
 * @returns List of `no-webserver-re-admit` violations found in `sf`.
 */
export function findWebServerReAdmitViolationsFromAst(
  norm: string,
  sf: ts.SourceFile,
): AvenloInvariantViolation[] {
  const violations: AvenloInvariantViolation[] = []
  const report = createViolationReporter(violations, norm, sf, 'no-webserver-re-admit')
  const constants = new Map<string, string>()
  collectStringConstants(sf, constants)
  const { webServerAliases, registerFnAliases } = collectWebServerBindings(sf, constants)
  const visitedHandlers = new Set<ts.Node>()

  const scanHandler = (root: ts.Node): void => {
    if (visitedHandlers.has(root)) return
    visitedHandlers.add(root)
    const walk = (node: ts.Node): void => {
      if (ts.isCallExpression(node)) {
        const memberName = readMemberName(node.expression, constants)
        if (memberName === 'admit') {
          report(
            node,
            'do not re-call *.admit(...) inside webServer.register/registerUpgrade handlers; Host WebServer already supplies `peer`',
          )
        } else {
          const unwrappedCallee = unwrapTypeWrappers(node.expression)
          const resolvedCallee = ts.isIdentifier(unwrappedCallee) ? resolveLocalNode(unwrappedCallee) : unwrappedCallee
          const isVoiceRejection = (ts.isIdentifier(unwrappedCallee) && unwrappedCallee.text === 'voiceRequestRejection')
            || memberName === 'voiceRequestRejection'
            || (resolvedCallee !== undefined && ts.isIdentifier(resolvedCallee) && resolvedCallee.text === 'voiceRequestRejection')
            || (resolvedCallee !== undefined && ts.isFunctionDeclaration(resolvedCallee) && resolvedCallee.name?.text === 'voiceRequestRejection')
          if (isVoiceRejection) {
            if (node.arguments.length < 3 && !node.arguments.some(ts.isSpreadElement)) {
              report(
                node,
                'pass the admitted 3rd `peer` argument to voiceRequestRejection(ctx, req, peer) inside webServer handlers',
              )
            }
          } else if (
            ts.isIdentifier(unwrappedCallee)
            && resolvedCallee !== undefined
            && (ts.isFunctionDeclaration(resolvedCallee) || ts.isArrowFunction(resolvedCallee) || ts.isFunctionExpression(resolvedCallee))
          ) {
            scanHandler(resolvedCallee)
          }
        }
      }
      ts.forEachChild(node, walk)
    }
    walk(root)
  }

  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && isWebServerRegisterCall(node, webServerAliases, constants, registerFnAliases)) {
      const firstArg = node.arguments[0]
      if (firstArg !== undefined) {
        const descriptor = resolveLocalNode(firstArg)
        if (descriptor !== undefined && ts.isObjectLiteralExpression(descriptor)) {
          const handlerNode = findHandlerNode(descriptor)
          if (handlerNode !== undefined) scanHandler(handlerNode)
        }
      }
    }
    ts.forEachChild(node, visit)
  }

  visit(sf)
  return violations
}

/**
 * Rule 1 (`no-webserver-re-admit`): single-file string wrapper for unit tests.
 * @param file - Repository-relative file path.
 * @param source - Source code text to parse and inspect.
 * @returns List of `no-webserver-re-admit` violations found in `source`.
 */
export function findWebServerReAdmitViolations(file: string, source: string): AvenloInvariantViolation[] {
  const { norm, sf } = parseTsFile(file, source)
  return findWebServerReAdmitViolationsFromAst(norm, sf)
}

function findStaticTInObject(
  obj: ts.ObjectLiteralExpression,
  constants: ReadonlyMap<string, string>,
  seen: Set<ts.Node>,
): ts.Node | undefined {
  for (const prop of obj.properties) {
    if (ts.isShorthandPropertyAssignment(prop) && prop.name.text === 't') return prop
    if (
      (ts.isPropertyAssignment(prop) || ts.isMethodDeclaration(prop) || ts.isGetAccessorDeclaration(prop))
      && staticPropName(prop.name) === 't'
    ) {
      return prop
    }
    if (ts.isSpreadAssignment(prop)) {
      const spreadHit = inspectInjectExpr(prop.expression, constants, seen, false)
      if (spreadHit !== undefined) return spreadHit
    }
  }
  return undefined
}

function findStaticTInArray(
  arr: ts.ArrayLiteralExpression,
  constants: ReadonlyMap<string, string>,
  seen: Set<ts.Node>,
): ts.Node | undefined {
  for (const el of arr.elements) {
    if (ts.isOmittedExpression(el)) continue
    if (ts.isSpreadElement(el)) {
      const spreadHit = inspectInjectExpr(el.expression, constants, seen, false)
      if (spreadHit !== undefined) return spreadHit
    } else if (resolveStaticStringExpr(el, constants) === 't') {
      return el
    }
  }
  return undefined
}

function inspectInjectExpr(
  node: ts.Node,
  constants: ReadonlyMap<string, string>,
  seen: Set<ts.Node>,
  allowFunction: boolean,
): ts.Node | undefined {
  if (seen.has(node)) return undefined
  seen.add(node)
  if (allowFunction && (ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node))) {
    return inspectInjectBody(node.body, constants, seen)
  }
  if (!ts.isExpression(node)) return undefined
  const inner = unwrapTypeWrappers(node)
  if (allowFunction && (ts.isArrowFunction(inner) || ts.isFunctionExpression(inner))) {
    return inspectInjectBody(inner.body, constants, seen)
  }
  if (ts.isObjectLiteralExpression(inner)) return findStaticTInObject(inner, constants, seen)
  if (ts.isArrayLiteralExpression(inner)) return findStaticTInArray(inner, constants, seen)
  if (ts.isConditionalExpression(inner)) {
    return inspectInjectExpr(inner.whenTrue, constants, seen, allowFunction)
      ?? inspectInjectExpr(inner.whenFalse, constants, seen, allowFunction)
  }
  if (ts.isIdentifier(inner)) {
    const resolved = findLexicalBinding(inner, inner.text)
    if (resolved !== undefined && (allowFunction || !ts.isFunctionDeclaration(resolved))) {
      return inspectInjectExpr(resolved, constants, seen, allowFunction)
    }
  }
  return undefined
}

function inspectInjectBody(
  body: ts.ConciseBody | undefined,
  constants: ReadonlyMap<string, string>,
  seen: Set<ts.Node>,
): ts.Node | undefined {
  if (body === undefined) return undefined
  if (!ts.isBlock(body)) return inspectInjectExpr(body, constants, seen, false)
  let hit: ts.Node | undefined
  const walk = (node: ts.Node): void => {
    if (hit !== undefined || ts.isFunctionLike(node) || ts.isClassLike(node)) return
    if (ts.isReturnStatement(node) && node.expression !== undefined) {
      hit = inspectInjectExpr(node.expression, constants, seen, false)
      return
    }
    ts.forEachChild(node, walk)
  }
  for (const stmt of body.statements) {
    walk(stmt)
    if (hit !== undefined) break
  }
  return hit
}

function resolveObjPropString(
  obj: ts.ObjectLiteralExpression,
  propName: string,
  constants: ReadonlyMap<string, string>,
): string | undefined {
  for (const prop of obj.properties) {
    if (ts.isPropertyAssignment(prop) && staticPropName(prop.name) === propName) {
      return resolveStaticStringExpr(prop.initializer, constants)
    }
    if (ts.isShorthandPropertyAssignment(prop) && prop.name.text === propName) return constants.get(propName)
  }
  return undefined
}

/**
 * Rule 2 (`no-static-t-in-toolview-inject`): reject static `'t'` injection or returning/declaring
 * a `t` property (including via local object spreads `{ ...base }`) inside `inject` on any
 * `'tool.call.toolview'` descriptor so locale switching stays reactive.
 * @param norm - POSIX-normalized repository-relative file path.
 * @param sf - Pre-parsed TypeScript source file.
 * @returns List of `no-static-t-in-toolview-inject` violations found in `sf`.
 */
export function findStaticTInToolViewInjectViolationsFromAst(
  norm: string,
  sf: ts.SourceFile,
): AvenloInvariantViolation[] {
  const violations: AvenloInvariantViolation[] = []
  const report = createViolationReporter(violations, norm, sf, 'no-static-t-in-toolview-inject')
  const constants = new Map<string, string>()
  collectStringConstants(sf, constants)

  const visit = (node: ts.Node): void => {
    if (ts.isObjectLiteralExpression(node) && resolveObjPropString(node, 'name', constants) === TOOLVIEW_SLOT) {
      for (const prop of node.properties) {
        let injectTarget: ts.Node | undefined
        if (ts.isPropertyAssignment(prop) && staticPropName(prop.name) === 'inject') injectTarget = prop.initializer
        else if (ts.isMethodDeclaration(prop) && staticPropName(prop.name) === 'inject') injectTarget = prop
        else if (ts.isShorthandPropertyAssignment(prop) && prop.name.text === 'inject') {
          injectTarget = findLexicalBinding(prop.name, 'inject')
        }
        if (injectTarget !== undefined) {
          const hit = inspectInjectExpr(injectTarget, constants, new Set<ts.Node>(), true)
          if (hit !== undefined) {
            report(
              hit,
              'do not inject static `t` on \'tool.call.toolview\' slots; pass `locale: NS` for reactive translations',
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

/**
 * Rule 2 (`no-static-t-in-toolview-inject`): single-file string wrapper for unit tests.
 * @param file - Repository-relative file path.
 * @param source - Source code text to parse and inspect.
 * @returns List of `no-static-t-in-toolview-inject` violations found in `source`.
 */
export function findStaticTInToolViewInjectViolations(file: string, source: string): AvenloInvariantViolation[] {
  const { norm, sf } = parseTsFile(file, source)
  return findStaticTInToolViewInjectViolationsFromAst(norm, sf)
}

/**
 * Rule 3 (`no-remote-http-in-preview-url-prefix`): behaviorally probe static regexes bound to
 * preview/visual URL prefix variables or properties and fail if any unsafe remote/XSS URL matches.
 * @param norm - POSIX-normalized repository-relative file path.
 * @param sf - Pre-parsed TypeScript source file.
 * @returns List of `no-remote-http-in-preview-url-prefix` violations found in `sf`.
 */
export function findRemoteHttpInPreviewUrlPrefixViolationsFromAst(
  norm: string,
  sf: ts.SourceFile,
): AvenloInvariantViolation[] {
  const violations: AvenloInvariantViolation[] = []
  const report = createViolationReporter(violations, norm, sf, 'no-remote-http-in-preview-url-prefix')
  const constants = new Map<string, string>()
  collectStringConstants(sf, constants)

  const checkBinding = (name: string | undefined, valueExpr: ts.Expression | undefined, reportNode: ts.Node): void => {
    if (name === undefined || valueExpr === undefined || !PREVIEW_URL_BINDING_NAME_RE.test(name)) return
    const extracted = extractStaticRegex(valueExpr, constants)
    if (extracted === undefined) return
    let compiled: RegExp | undefined
    try {
      compiled = new RegExp(extracted.pattern, extracted.flags.replace(/[gy]/gu, ''))
    } catch {
      compiled = undefined
    }
    if (compiled === undefined) return
    const matched = FORBIDDEN_PREVIEW_URL_PROBES.filter(probe => compiled.test(probe))
    if (matched.length > 0) {
      report(
        reportNode,
        `preview URL regex "${name}" accepts unsafe URL(s): ${matched.join(', ')}; restrict to local blob:, single-slash, or raster data:image/*;base64,`,
      )
    }
  }

  const visit = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name)) {
      checkBinding(node.name.text, node.initializer, node)
    } else if (ts.isPropertyAssignment(node) || ts.isPropertyDeclaration(node)) {
      checkBinding(staticPropName(node.name), node.initializer, node)
    } else if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
      const lhs = unwrapTypeWrappers(node.left)
      const lhsName = ts.isIdentifier(lhs) ? lhs.text : (ts.isPropertyAccessExpression(lhs) ? lhs.name.text : undefined)
      checkBinding(lhsName, node.right, node)
    }
    ts.forEachChild(node, visit)
  }

  visit(sf)
  return violations
}

/**
 * Rule 3 (`no-remote-http-in-preview-url-prefix`): single-file string wrapper for unit tests.
 * @param file - Repository-relative file path.
 * @param source - Source code text to parse and inspect.
 * @returns List of `no-remote-http-in-preview-url-prefix` violations found in `source`.
 */
export function findRemoteHttpInPreviewUrlPrefixViolations(file: string, source: string): AvenloInvariantViolation[] {
  const { norm, sf } = parseTsFile(file, source)
  return findRemoteHttpInPreviewUrlPrefixViolationsFromAst(norm, sf)
}

/**
 * Rule 4 (`no-tool-call-images-slot-collision`): ban `'tool.call.images'` in `ui-avenlo-*`
 * and `packages/avenlo/<pkg>/src/client/**` across `slots.inject`, `slots.register`,
 * aliased/destructured slot helpers, `.call`/`.apply`, `Reflect.apply(slot*, ...)`,
 * or slot descriptors `{ name | children }`.
 * @param norm - POSIX-normalized repository-relative file path.
 * @param sf - Pre-parsed TypeScript source file.
 * @returns List of `no-tool-call-images-slot-collision` violations found in `sf`.
 */
export function findToolCallImagesSlotCollisionViolationsFromAst(
  norm: string,
  sf: ts.SourceFile,
): AvenloInvariantViolation[] {
  const isAvenloClientSurface = norm.startsWith('packages/client/ui-avenlo-')
    || /^packages\/avenlo\/[^/]+\/src\/client\//.test(norm)
  if (!isAvenloClientSurface) return []
  const violations: AvenloInvariantViolation[] = []
  const report = createViolationReporter(violations, norm, sf, 'no-tool-call-images-slot-collision')
  const constants = new Map<string, string>()
  collectStringConstants(sf, constants)
  const { slotsAliases, slotFnAliases } = collectSlotBindings(sf, constants)

  const reportCollision = (node: ts.Node, context: string): void => {
    report(node, `ui-avenlo-* must not claim reserved slot '${FORBIDDEN_IMAGE_SLOT}' (${context}); owned exclusively by ui-attachment`)
  }

  const checkArgsList = (args: readonly ts.Expression[], context: string): void => {
    for (const arg of args) {
      if (resolveStaticStringExpr(arg, constants) === FORBIDDEN_IMAGE_SLOT) reportCollision(arg, context)
    }
  }

  const checkArrayArg = (arg: ts.Expression, context: string, seen: Set<ts.Node> = new Set()): void => {
    const resolved = resolveLocalNode(arg)
    if (resolved === undefined || !ts.isArrayLiteralExpression(resolved) || seen.has(resolved)) return
    seen.add(resolved)
    for (const el of resolved.elements) {
      if (ts.isOmittedExpression(el)) continue
      if (ts.isSpreadElement(el)) checkArrayArg(el.expression, context, seen)
      else if (resolveStaticStringExpr(el, constants) === FORBIDDEN_IMAGE_SLOT) reportCollision(el, context)
    }
  }

  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const callee = unwrapTypeWrappers(node.expression)
      if (isSlotMethodExpr(callee, slotsAliases, slotFnAliases, constants)) {
        checkArgsList(node.arguments, 'slots.inject/register')
      } else if (
        (ts.isPropertyAccessExpression(callee) || ts.isElementAccessExpression(callee))
        && isSlotMethodExpr(callee.expression, slotsAliases, slotFnAliases, constants)
      ) {
        const invokeKind = readMemberName(callee, constants)
        if (invokeKind === 'call') {
          checkArgsList(node.arguments.slice(1), 'slots.inject/register.call')
        } else if (invokeKind === 'apply' && node.arguments[1] !== undefined) {
          checkArrayArg(node.arguments[1], 'slots.inject/register.apply')
        }
      } else if (isReflectApplySlotCall(node, slotsAliases, slotFnAliases, constants) && node.arguments[2] !== undefined) {
        checkArrayArg(node.arguments[2], 'Reflect.apply(slot*, ...)')
      }
    } else if (ts.isObjectLiteralExpression(node)) {
      for (const prop of node.properties) {
        if (ts.isPropertyAssignment(prop)) {
          const key = staticPropName(prop.name)
          if (key === 'name' && resolveStaticStringExpr(prop.initializer, constants) === FORBIDDEN_IMAGE_SLOT) {
            reportCollision(prop, 'slot descriptor name')
          } else if (key === 'children') {
            if (resolveStaticStringExpr(prop.initializer, constants) === FORBIDDEN_IMAGE_SLOT) {
              reportCollision(prop, 'slot descriptor children')
            } else {
              const unwrapped = unwrapTypeWrappers(prop.initializer)
              if (ts.isArrayLiteralExpression(unwrapped)) {
                forEachSolidElement(unwrapped, (el) => {
                  if (resolveStaticStringExpr(el, constants) === FORBIDDEN_IMAGE_SLOT) reportCollision(el, 'slot descriptor children')
                })
              }
            }
          }
        } else if (ts.isShorthandPropertyAssignment(prop)) {
          const key = prop.name.text
          if ((key === 'name' || key === 'children') && constants.get(key) === FORBIDDEN_IMAGE_SLOT) {
            reportCollision(prop, `slot descriptor ${key}`)
          }
        }
      }
    }
    ts.forEachChild(node, visit)
  }

  visit(sf)
  return violations
}

/**
 * Rule 4 (`no-tool-call-images-slot-collision`): single-file string wrapper for unit tests.
 * @param file - Repository-relative file path.
 * @param source - Source code text to parse and inspect.
 * @returns List of `no-tool-call-images-slot-collision` violations found in `source`.
 */
export function findToolCallImagesSlotCollisionViolations(file: string, source: string): AvenloInvariantViolation[] {
  const { norm, sf } = parseTsFile(file, source)
  return findToolCallImagesSlotCollisionViolationsFromAst(norm, sf)
}

function isForbiddenToolSearchNameExpr(expr: ts.Expression, constants: ReadonlyMap<string, string>): boolean {
  const inner = unwrapTypeWrappers(expr)
  if (resolveStaticStringExpr(inner, constants) === AVENLO_TOOLS_SEARCH_TOOL) return true
  if (ts.isIdentifier(inner) && inner.text === AVENLO_TOOLS_SEARCH_IDENT) return true
  if (ts.isIdentifier(inner)) {
    const resolved = resolveLocalNode(inner)
    if (resolved !== undefined && resolved !== inner && ts.isExpression(resolved)) {
      if (resolveStaticStringExpr(resolved, constants) === AVENLO_TOOLS_SEARCH_TOOL) return true
      if (ts.isIdentifier(resolved) && resolved.text === AVENLO_TOOLS_SEARCH_IDENT) return true
    }
  }
  return false
}

function findForbiddenDefineToolNameProp(
  expr: ts.Expression,
  constants: ReadonlyMap<string, string>,
  seen: Set<ts.Node>,
): ts.Node | undefined {
  const resolved = resolveLocalNode(expr)
  if (resolved === undefined || !ts.isObjectLiteralExpression(resolved) || seen.has(resolved)) return undefined
  seen.add(resolved)
  for (const prop of resolved.properties) {
    if (ts.isSpreadAssignment(prop)) {
      const hit = findForbiddenDefineToolNameProp(prop.expression, constants, seen)
      if (hit !== undefined) return hit
    } else if (ts.isPropertyAssignment(prop) && staticPropName(prop.name) === 'name') {
      if (isForbiddenToolSearchNameExpr(prop.initializer, constants)) return prop
    } else if (ts.isShorthandPropertyAssignment(prop) && prop.name.text === 'name') {
      if (constants.get('name') === AVENLO_TOOLS_SEARCH_TOOL || isForbiddenToolSearchNameExpr(prop.name, constants)) {
        return prop
      }
    }
  }
  return undefined
}

/**
 * Rule 5 (`no-runtime-tool-deferral-in-avenlo`): permanently block runtime tool deferral hooks,
 * module imports, and `defineTool({ name: 'avenlo_tools_search' | AVENLO_TOOLS_SEARCH_NAME })`
 * (including namespace/aliased calls, local descriptor variables, and inside `TOOL_DEFERRAL_HELPER_FILES`)
 * to protect prompt/tool-schema KV-cache immutability.
 * @param norm - POSIX-normalized repository-relative file path.
 * @param sf - Pre-parsed TypeScript source file.
 * @param packageConstants - Optional package-wide constant string map for cross-file resolution.
 * @returns List of `no-runtime-tool-deferral-in-avenlo` violations found in `sf`.
 */
export function findRuntimeToolDeferralViolationsFromAst(
  norm: string,
  sf: ts.SourceFile,
  packageConstants: ReadonlyMap<string, string> = new Map(),
): AvenloInvariantViolation[] {
  const isExemptHelper = TOOL_DEFERRAL_HELPER_FILES.has(norm)
  const violations: AvenloInvariantViolation[] = []
  const report = createViolationReporter(violations, norm, sf, 'no-runtime-tool-deferral-in-avenlo')
  const constants = new Map<string, string>(packageConstants)
  collectStringConstants(sf, constants)
  const defineToolAliases = collectDefineToolAliases(sf, constants)

  const checkSpecifier = (specifier: string | undefined, node: ts.Node): void => {
    if (!isExemptHelper && specifier !== undefined && BANNED_DEFERRAL_SPECIFIER_RE.test(specifier)) {
      report(node, `runtime tool deferral import "${specifier}" is permanently banned to preserve KV-cache immutability`)
    }
  }

  const visit = (node: ts.Node): void => {
    if (
      (ts.isImportDeclaration(node) || ts.isExportDeclaration(node))
      && node.moduleSpecifier !== undefined
      && ts.isStringLiteralLike(node.moduleSpecifier)
    ) {
      checkSpecifier(node.moduleSpecifier.text, node.moduleSpecifier)
    } else if (ts.isCallExpression(node)) {
      const callee = unwrapTypeWrappers(node.expression)
      if (
        (callee.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(callee) && callee.text === 'require'))
        && node.arguments[0] !== undefined
      ) {
        checkSpecifier(resolveStaticStringExpr(node.arguments[0], constants), node.arguments[0])
      } else if (isDefineToolCallee(callee, defineToolAliases, constants) && node.arguments[0] !== undefined) {
        const hit = findForbiddenDefineToolNameProp(node.arguments[0], constants, new Set<ts.Node>())
        if (hit !== undefined) {
          report(hit, `defineTool must not register '${AVENLO_TOOLS_SEARCH_TOOL}'; runtime deferral breaks KV-cache immutability`)
        }
      }
    } else if (!isExemptHelper && ts.isIdentifier(node) && BANNED_DEFERRAL_IDENT_RE.test(node.text)) {
      report(node, `runtime tool deferral symbol "${node.text}" is permanently banned to preserve KV-cache immutability`)
    }
    ts.forEachChild(node, visit)
  }

  visit(sf)
  return violations
}

/**
 * Rule 5 (`no-runtime-tool-deferral-in-avenlo`): single-file string wrapper for unit tests.
 * @param file - Repository-relative file path.
 * @param source - Source code text to parse and inspect.
 * @param packageConstants - Optional package-wide constant string map.
 * @returns List of `no-runtime-tool-deferral-in-avenlo` violations found in `source`.
 */
export function findRuntimeToolDeferralViolations(
  file: string,
  source: string,
  packageConstants: ReadonlyMap<string, string> = new Map(),
): AvenloInvariantViolation[] {
  const { norm, sf } = parseTsFile(file, source)
  return findRuntimeToolDeferralViolationsFromAst(norm, sf, packageConstants)
}

/**
 * Rule 6 (`no-non-null-assertion-in-avenlo`): zero-tolerance AST ban on postfix `!`
 * non-null assertion expressions across all Avenlo production source files.
 * @param norm - POSIX-normalized repository-relative file path.
 * @param sf - Pre-parsed TypeScript source file.
 * @returns List of `no-non-null-assertion-in-avenlo` violations found in `sf`.
 */
export function findNonNullAssertionViolationsFromAst(
  norm: string,
  sf: ts.SourceFile,
): AvenloInvariantViolation[] {
  const violations: AvenloInvariantViolation[] = []
  const report = createViolationReporter(violations, norm, sf, 'no-non-null-assertion-in-avenlo')
  const visit = (node: ts.Node): void => {
    if (ts.isNonNullExpression(node)) {
      report(node, 'Avenlo source must not use postfix `!` non-null assertions; narrow with explicit undefined/null checks instead')
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return violations
}

/**
 * Rule 6 (`no-non-null-assertion-in-avenlo`): single-file string wrapper for unit tests.
 * @param file - Repository-relative file path.
 * @param source - Source code text to parse and inspect.
 * @returns List of `no-non-null-assertion-in-avenlo` violations found in `source`.
 */
export function findNonNullAssertionViolations(file: string, source: string): AvenloInvariantViolation[] {
  const { norm, sf } = parseTsFile(file, source)
  return findNonNullAssertionViolationsFromAst(norm, sf)
}

/**
 * Rule 7 (`no-unknown-casts-in-avenlo-tests`): zero-tolerance AST ban on `as unknown as`
 * and `<T><unknown>` double casts in a pre-parsed Avenlo test file.
 * @param norm - POSIX-normalized repository-relative test file path.
 * @param sf - Pre-parsed TypeScript source file.
 * @returns List of `no-unknown-casts-in-avenlo-tests` violations found in `sf`.
 */
export function findAvenloTestUnknownCastViolationsFromAst(
  norm: string,
  sf: ts.SourceFile,
): AvenloInvariantViolation[] {
  return findUnknownCastViolationsFromAst(norm, sf).map(violation => ({
    file: violation.file,
    line: violation.line,
    rule: 'no-unknown-casts-in-avenlo-tests',
    what: 'Avenlo test files must not use `as unknown as` or `<T><unknown>` double casts; construct typed test fixtures instead',
  }))
}

/**
 * Rule 7 (`no-unknown-casts-in-avenlo-tests`): single-file string wrapper for unit tests.
 * @param file - Repository-relative test file path.
 * @param source - Source code text to parse and inspect.
 * @returns List of `no-unknown-casts-in-avenlo-tests` violations found in `source`.
 */
export function findAvenloTestUnknownCastViolationsForSource(
  file: string,
  source: string,
): AvenloInvariantViolation[] {
  const { norm, sf } = parseTsFile(file, source)
  return findAvenloTestUnknownCastViolationsFromAst(norm, sf)
}

/**
 * Rule 7 (`no-unknown-casts-in-avenlo-tests`): workspace scan across all Avenlo host and UI tests.
 * @param dshRoot - Absolute path to the `dsh/` workspace root.
 * @returns List of `no-unknown-casts-in-avenlo-tests` violations across Avenlo test files.
 */
export function findAvenloTestUnknownCastViolations(dshRoot: string): AvenloInvariantViolation[] {
  const testFiles = [
    ...globSync('packages/avenlo/*/tests/**/*.{ts,tsx}', { cwd: dshRoot }),
    ...globSync('packages/client/ui-avenlo-*/tests/**/*.{ts,tsx}', { cwd: dshRoot }),
  ]
    .map(normalizePosix)
    .filter(file => !file.endsWith('.d.ts'))
    .sort()
  const violations: AvenloInvariantViolation[] = []
  for (const relPath of testFiles) {
    const source = readFileSync(resolve(dshRoot, relPath), 'utf8')
    if (!source.includes('unknown')) continue
    const sf = ts.createSourceFile(relPath, source, ts.ScriptTarget.Latest, true)
    violations.push(...findAvenloTestUnknownCastViolationsFromAst(relPath, sf))
  }
  return violations
}

/**
 * Rule 8 (`no-non-client-chunk-files`): verify every top-level `.js` file inside
 * `packages/client/ui-avenlo-<pkg>/lib/` and `packages/avenlo/voice/lib/` is either `index.js`
 * or matches `ALLOWED_CLIENT_CHUNK_RE` (preventing Rolldown `client2.*.js` chunk filename collisions).
 * @param dshRoot - Absolute path to the `dsh/` workspace root.
 * @returns List of `no-non-client-chunk-files` violations across present client bundle `lib/` directories.
 */
export function findNonClientChunkFileViolations(dshRoot: string): AvenloInvariantViolation[] {
  const chunkFiles = [
    ...globSync('packages/client/ui-avenlo-*/lib/*.js', { cwd: dshRoot }),
    ...globSync('packages/avenlo/voice/lib/*.js', { cwd: dshRoot }),
  ]
    .map(normalizePosix)
    .sort()
  const violations: AvenloInvariantViolation[] = []
  for (const relPath of chunkFiles) {
    const fileName = relPath.slice(relPath.lastIndexOf('/') + 1)
    if (fileName === 'index.js' || ALLOWED_CLIENT_CHUNK_RE.test(fileName)) continue
    violations.push({
      file: relPath,
      line: 1,
      rule: 'no-non-client-chunk-files',
      what: `top-level chunk "${fileName}" in Avenlo client bundle lib/ must be index.js or match ${String(ALLOWED_CLIENT_CHUNK_RE)} to prevent Rolldown chunk filename collisions`,
    })
  }
  return violations
}
