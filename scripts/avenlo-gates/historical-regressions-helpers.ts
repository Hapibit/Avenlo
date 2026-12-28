/**
 * Pure TypeScript AST resolution helpers shared by the 8 permanent historical regression gates
 * in `scripts/avenlo-gates/historical-regressions.ts`.
 *
 * @module scripts/avenlo-gates/historical-regressions-helpers
 */

import ts from 'typescript'
import { resolveStaticStringExpr, unwrapTypeWrappers } from './plan-mode-dominance.ts'
import { lineOf, normalizePosix, type AvenloInvariantViolation } from './types.ts'

/** Local lexical binding target resolved within a TypeScript source file. */
export type LocalBindingNode = ts.FunctionDeclaration | ts.Expression

/** Alias sets tracking `slots` receivers and extracted `slots.inject`/`slots.register` functions. */
export interface SlotBindingSets {
  /** Local identifiers aliasing `slots` or `*.slots`. */
  readonly slotsAliases: ReadonlySet<string>
  /** Local identifiers aliasing `slots.inject`, `slots.register`, or `.bind(...)` derivatives. */
  readonly slotFnAliases: ReadonlySet<string>
}

/**
 * Parse a TypeScript/TSX source string with parent pointers enabled and POSIX-normalized path.
 * @param file - Repository-relative file path.
 * @param source - Source code text to parse.
 * @returns Normalized POSIX path and parsed TypeScript `SourceFile`.
 */
export function parseTsFile(file: string, source: string): { readonly norm: string; readonly sf: ts.SourceFile } {
  const norm = normalizePosix(file)
  return { norm, sf: ts.createSourceFile(norm, source, ts.ScriptTarget.Latest, true) }
}

/**
 * Build a violation reporter bound to a single file and rule ID.
 * @param out - Mutable accumulator for collected violations.
 * @param norm - POSIX-normalized repository-relative file path.
 * @param sf - Parsed TypeScript source file.
 * @param rule - Stable invariant rule identifier.
 * @returns Callback recording one violation for an AST node.
 */
export function createViolationReporter(
  out: AvenloInvariantViolation[],
  norm: string,
  sf: ts.SourceFile,
  rule: string,
): (node: ts.Node, what: string) => void {
  return (node, what) => {
    out.push({ file: norm, line: lineOf(sf, node), rule, what })
  }
}

/**
 * Read a static identifier or string-literal property name.
 * @param name - TypeScript property name AST node.
 * @returns Static property key text, or `undefined` for computed/numeric names.
 */
export function staticPropName(name: ts.PropertyName): string | undefined {
  return ts.isIdentifier(name) || ts.isStringLiteralLike(name) ? name.text : undefined
}

/**
 * Visit each concrete non-spread, non-omitted element of an array literal.
 * @param arr - Array literal expression to inspect.
 * @param visitElement - Callback invoked on each solid element expression.
 */
export function forEachSolidElement(
  arr: ts.ArrayLiteralExpression,
  visitElement: (el: ts.Expression) => void,
): void {
  for (const el of arr.elements) {
    if (!ts.isOmittedExpression(el) && !ts.isSpreadElement(el)) visitElement(el)
  }
}

/**
 * Read a static member name from property (`a.b`) or bracket (`a['b']`) access expressions.
 * @param callee - Member access expression to inspect.
 * @param constants - Known static string constant bindings in scope.
 * @returns Static member name, or `undefined` when dynamic.
 */
export function readMemberName(callee: ts.Expression, constants: ReadonlyMap<string, string>): string | undefined {
  const inner = unwrapTypeWrappers(callee)
  if (ts.isPropertyAccessExpression(inner)) return inner.name.text
  if (ts.isElementAccessExpression(inner)) return resolveStaticStringExpr(inner.argumentExpression, constants)
  return undefined
}

function bindingNameContains(name: ts.BindingName, target: string): boolean {
  if (ts.isIdentifier(name)) return name.text === target
  for (const el of name.elements) {
    if (ts.isOmittedExpression(el)) continue
    if (bindingNameContains(el.name, target)) return true
  }
  return false
}

function findBindingInStatements(statements: ts.NodeArray<ts.Statement>, name: string): LocalBindingNode | undefined {
  for (const stmt of statements) {
    if (ts.isFunctionDeclaration(stmt) && stmt.name?.text === name) return stmt
    if (ts.isVariableStatement(stmt)) {
      for (const decl of stmt.declarationList.declarations) {
        if (ts.isIdentifier(decl.name) && decl.name.text === name && decl.initializer !== undefined) {
          return decl.initializer
        }
      }
    }
  }
  return undefined
}

/**
 * Resolve a local function declaration or variable initializer visible from `scopeNode`
 * by walking enclosing lexical scopes outward and honoring parameter shadowing.
 * @param scopeNode - Reference AST node whose lexical scope is searched.
 * @param name - Identifier name to resolve.
 * @returns Matching local function declaration or initializer expression, or `undefined`.
 */
export function findLexicalBinding(scopeNode: ts.Node, name: string): LocalBindingNode | undefined {
  let prev: ts.Node | undefined
  let current: ts.Node = scopeNode
  for (;;) {
    if (
      ts.isBlock(current)
      || ts.isSourceFile(current)
      || ts.isModuleBlock(current)
      || ts.isCaseClause(current)
      || ts.isDefaultClause(current)
    ) {
      const hit = findBindingInStatements(current.statements, name)
      if (hit !== undefined) return hit
      if (ts.isSourceFile(current)) return undefined
    } else if (
      (ts.isFunctionDeclaration(current)
        || ts.isFunctionExpression(current)
        || ts.isArrowFunction(current)
        || ts.isMethodDeclaration(current)
        || ts.isGetAccessorDeclaration(current)
        || ts.isSetAccessorDeclaration(current)
        || ts.isConstructorDeclaration(current))
      && prev !== undefined
      && current.body === prev
    ) {
      for (const param of current.parameters) {
        if (bindingNameContains(param.name, name)) return undefined
      }
    }
    const parentNode = (current as { readonly parent?: ts.Node }).parent
    if (parentNode === undefined) return undefined
    prev = current
    current = parentNode
  }
}

/**
 * Dereference local identifier alias chains (cycle-safe) to the underlying AST expression
 * or `FunctionDeclaration`, unwrapping type/parenthesis wrappers at each step.
 * @param node - Starting AST node to dereference.
 * @returns Resolved underlying AST node, or `undefined` if a cycle is encountered.
 */
export function resolveLocalNode(node: ts.Node): ts.Node | undefined {
  const seen = new Set<ts.Node>()
  let current: ts.Node = ts.isExpression(node) ? unwrapTypeWrappers(node) : node
  while (ts.isIdentifier(current)) {
    if (seen.has(current)) return undefined
    seen.add(current)
    const bound = findLexicalBinding(current, current.text)
    if (bound === undefined) return current
    if (seen.has(bound)) return undefined
    seen.add(bound)
    if (ts.isFunctionDeclaration(bound)) return bound
    current = unwrapTypeWrappers(bound)
  }
  return current
}

/**
 * Return whether an expression directly references a Host `webServer` service instance.
 * @param expr - Expression to test.
 * @returns `true` if `expr` is `webServer`, `*.webServer`, or `*.get('webServer')`.
 */
export function isDirectWebServerExpr(expr: ts.Expression): boolean {
  const inner = unwrapTypeWrappers(expr)
  if (ts.isIdentifier(inner)) return inner.text === 'webServer'
  if (ts.isPropertyAccessExpression(inner)) return inner.name.text === 'webServer'
  if (
    ts.isCallExpression(inner)
    && ts.isPropertyAccessExpression(inner.expression)
    && inner.expression.name.text === 'get'
    && inner.arguments.length === 1
  ) {
    const arg = inner.arguments[0]
    return arg !== undefined && ts.isStringLiteralLike(arg) && arg.text === 'webServer'
  }
  return false
}

/** Alias sets tracking `webServer` receivers and extracted `register`/`registerUpgrade` functions. */
export interface WebServerBindingSets {
  /** Local identifiers aliasing `webServer`, `*.webServer`, or `*.get('webServer')`. */
  readonly webServerAliases: ReadonlySet<string>
  /** Local identifiers aliasing `webServer.register`, `webServer.registerUpgrade`, or `.bind(...)` derivatives. */
  readonly registerFnAliases: ReadonlySet<string>
}

/**
 * Return whether an expression evaluates to a `webServer` service receiver or known local alias.
 * @param expr - Expression to test.
 * @param webServerAliases - Known local `webServer` alias identifiers.
 * @returns `true` if `expr` references `webServer`, `*.webServer`, `*.get('webServer')`, or an alias.
 */
export function isWebServerReceiver(
  expr: ts.Expression,
  webServerAliases: ReadonlySet<string>,
): boolean {
  if (isDirectWebServerExpr(expr)) return true
  const inner = unwrapTypeWrappers(expr)
  return ts.isIdentifier(inner) && webServerAliases.has(inner.text)
}

/**
 * Return whether an expression evaluates to `webServer.register`, `webServer.registerUpgrade`,
 * an extracted/destructured alias of either, or a `.bind(...)` wrapper over one.
 * @param expr - Expression to test.
 * @param webServerAliases - Known local `webServer` alias identifiers.
 * @param registerFnAliases - Known local `register`/`registerUpgrade` function alias identifiers.
 * @param constants - Known static string constant bindings.
 * @returns `true` if `expr` represents a `webServer` route/upgrade registration function.
 */
export function isWebServerRegisterMethodExpr(
  expr: ts.Expression,
  webServerAliases: ReadonlySet<string>,
  registerFnAliases: ReadonlySet<string>,
  constants: ReadonlyMap<string, string>,
): boolean {
  const inner = unwrapTypeWrappers(expr)
  if (ts.isIdentifier(inner)) return registerFnAliases.has(inner.text)
  if (ts.isPropertyAccessExpression(inner) || ts.isElementAccessExpression(inner)) {
    const member = readMemberName(inner, constants)
    return (member === 'register' || member === 'registerUpgrade')
      && isWebServerReceiver(inner.expression, webServerAliases)
  }
  if (ts.isCallExpression(inner)) {
    const callee = unwrapTypeWrappers(inner.expression)
    if (
      (ts.isPropertyAccessExpression(callee) || ts.isElementAccessExpression(callee))
      && readMemberName(callee, constants) === 'bind'
    ) {
      return isWebServerRegisterMethodExpr(callee.expression, webServerAliases, registerFnAliases, constants)
    }
  }
  return false
}

/**
 * Collect local `webServer` receiver aliases and destructured/assigned `register`/`registerUpgrade`
 * function bindings via fixed-point traversal across variable declarations in `sf`.
 * @param sf - Parsed TypeScript source file.
 * @param constants - Known static string constant bindings.
 * @returns Sets of `webServer` receiver aliases and registration method function aliases.
 */
export function collectWebServerBindings(
  sf: ts.SourceFile,
  constants: ReadonlyMap<string, string>,
): WebServerBindingSets {
  const webServerAliases = new Set<string>(['webServer'])
  const registerFnAliases = new Set<string>()
  const varDecls: ts.VariableDeclaration[] = []
  const collectDecls = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node) && node.initializer !== undefined) varDecls.push(node)
    ts.forEachChild(node, collectDecls)
  }
  collectDecls(sf)

  const visitObjectBindingPattern = (
    pattern: ts.ObjectBindingPattern,
    parentIsWebServer: boolean,
  ): boolean => {
    let patternChanged = false
    for (const el of pattern.elements) {
      const propName = el.propertyName === undefined
        ? (ts.isIdentifier(el.name) ? el.name.text : undefined)
        : staticPropName(el.propertyName)
      if (ts.isIdentifier(el.name)) {
        if (propName === 'webServer' && !webServerAliases.has(el.name.text)) {
          webServerAliases.add(el.name.text)
          patternChanged = true
        } else if (
          parentIsWebServer
          && (propName === 'register' || propName === 'registerUpgrade')
          && !registerFnAliases.has(el.name.text)
        ) {
          registerFnAliases.add(el.name.text)
          patternChanged = true
        }
      } else if (ts.isObjectBindingPattern(el.name)) {
        if (visitObjectBindingPattern(el.name, propName === 'webServer')) {
          patternChanged = true
        }
      }
    }
    return patternChanged
  }

  for (let pass = 0; pass < 8; pass += 1) {
    let changed = false
    for (const decl of varDecls) {
      if (decl.initializer === undefined) continue
      const init = unwrapTypeWrappers(decl.initializer)
      if (ts.isIdentifier(decl.name)) {
        if (isWebServerReceiver(init, webServerAliases) && !webServerAliases.has(decl.name.text)) {
          webServerAliases.add(decl.name.text)
          changed = true
        } else if (
          isWebServerRegisterMethodExpr(init, webServerAliases, registerFnAliases, constants)
          && !registerFnAliases.has(decl.name.text)
        ) {
          registerFnAliases.add(decl.name.text)
          changed = true
        }
      } else if (ts.isObjectBindingPattern(decl.name)) {
        if (visitObjectBindingPattern(decl.name, isWebServerReceiver(init, webServerAliases))) {
          changed = true
        }
      }
    }
    if (!changed) break
  }

  return { webServerAliases, registerFnAliases }
}

/**
 * Collect local variable names aliasing `webServer` within `sf`.
 * @param sf - Parsed TypeScript source file.
 * @returns Set of identifier names known to alias `webServer`.
 */
export function collectWebServerAliases(sf: ts.SourceFile): Set<string> {
  return new Set(collectWebServerBindings(sf, new Map()).webServerAliases)
}

/**
 * Return whether `call` invokes `webServer.register(...)`, `webServer.registerUpgrade(...)`,
 * or an extracted/destructured/bound alias of either method.
 * @param call - Call expression to inspect.
 * @param aliases - Known local `webServer` alias identifiers.
 * @param constants - Known static string constant bindings.
 * @param registerFnAliases - Optional local `register`/`registerUpgrade` function alias identifiers.
 * @returns `true` if `call` registers a route or upgrade handler on `webServer`.
 */
export function isWebServerRegisterCall(
  call: ts.CallExpression,
  aliases: ReadonlySet<string>,
  constants: ReadonlyMap<string, string>,
  registerFnAliases: ReadonlySet<string> = new Set(),
): boolean {
  const callee = unwrapTypeWrappers(call.expression)
  return isWebServerRegisterMethodExpr(callee, aliases, registerFnAliases, constants)
}

/**
 * Locate and dereference the `handler` function node inside a `webServer` route descriptor,
 * including local identifier aliases and spread base objects.
 * @param obj - Route descriptor object literal.
 * @param seen - Optional cycle-guard set for nested spread resolution.
 * @returns Handler AST node if statically resolvable, or `undefined`.
 */
export function findHandlerNode(obj: ts.ObjectLiteralExpression, seen: Set<ts.Node> = new Set()): ts.Node | undefined {
  if (seen.has(obj)) return undefined
  seen.add(obj)
  for (let i = obj.properties.length - 1; i >= 0; i -= 1) {
    const prop = obj.properties[i]
    if (prop === undefined) continue
    if (ts.isMethodDeclaration(prop) && staticPropName(prop.name) === 'handler') return prop
    if (ts.isPropertyAssignment(prop) && staticPropName(prop.name) === 'handler') {
      return resolveLocalNode(prop.initializer)
    }
    if (ts.isShorthandPropertyAssignment(prop) && prop.name.text === 'handler') {
      return resolveLocalNode(prop.name)
    }
    if (ts.isSpreadAssignment(prop)) {
      const spreadTarget = resolveLocalNode(prop.expression)
      if (spreadTarget !== undefined && ts.isObjectLiteralExpression(spreadTarget)) {
        const hit = findHandlerNode(spreadTarget, seen)
        if (hit !== undefined) return hit
      }
    }
  }
  return undefined
}

/**
 * Return whether an expression evaluates to a `slots` service object or known local alias.
 * @param expr - Expression to test.
 * @param slotsAliases - Known local `slots` alias identifiers.
 * @param constants - Known static string constant bindings.
 * @returns `true` when `expr` references `slots`, `*.slots`, `*['slots']`, or an alias.
 */
export function isSlotsReceiver(
  expr: ts.Expression,
  slotsAliases: ReadonlySet<string>,
  constants: ReadonlyMap<string, string>,
): boolean {
  const inner = unwrapTypeWrappers(expr)
  if (ts.isIdentifier(inner)) return slotsAliases.has(inner.text)
  if (ts.isPropertyAccessExpression(inner) || ts.isElementAccessExpression(inner)) {
    return readMemberName(inner, constants) === 'slots'
  }
  return false
}

/**
 * Return whether an expression evaluates to `slots.inject`, `slots.register`, a destructured/aliased
 * reference to either, or a `.bind(...)` wrapper over one.
 * @param expr - Expression to test.
 * @param slotsAliases - Known local `slots` alias identifiers.
 * @param slotFnAliases - Known local `inject`/`register` function alias identifiers.
 * @param constants - Known static string constant bindings.
 * @returns `true` if `expr` represents a slot registration or injection function.
 */
export function isSlotMethodExpr(
  expr: ts.Expression,
  slotsAliases: ReadonlySet<string>,
  slotFnAliases: ReadonlySet<string>,
  constants: ReadonlyMap<string, string>,
): boolean {
  const inner = unwrapTypeWrappers(expr)
  if (ts.isIdentifier(inner)) return slotFnAliases.has(inner.text)
  if (ts.isPropertyAccessExpression(inner) || ts.isElementAccessExpression(inner)) {
    const member = readMemberName(inner, constants)
    return (member === 'inject' || member === 'register') && isSlotsReceiver(inner.expression, slotsAliases, constants)
  }
  if (ts.isCallExpression(inner)) {
    const callee = unwrapTypeWrappers(inner.expression)
    if (
      (ts.isPropertyAccessExpression(callee) || ts.isElementAccessExpression(callee))
      && readMemberName(callee, constants) === 'bind'
    ) {
      return isSlotMethodExpr(callee.expression, slotsAliases, slotFnAliases, constants)
    }
  }
  return false
}

/**
 * Collect local `slots` aliases and destructured/assigned `inject`/`register` function bindings
 * via fixed-point traversal across variable declarations in `sf`.
 * @param sf - Parsed TypeScript source file.
 * @param constants - Known static string constant bindings.
 * @returns Sets of `slots` receiver aliases and slot method function aliases.
 */
export function collectSlotBindings(sf: ts.SourceFile, constants: ReadonlyMap<string, string>): SlotBindingSets {
  const slotsAliases = new Set<string>(['slots'])
  const slotFnAliases = new Set<string>()
  const varDecls: ts.VariableDeclaration[] = []
  const collectDecls = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node) && node.initializer !== undefined) varDecls.push(node)
    ts.forEachChild(node, collectDecls)
  }
  collectDecls(sf)

  for (let pass = 0; pass < 8; pass += 1) {
    let changed = false
    for (const decl of varDecls) {
      if (decl.initializer === undefined) continue
      const init = unwrapTypeWrappers(decl.initializer)
      if (ts.isIdentifier(decl.name)) {
        if (isSlotsReceiver(init, slotsAliases, constants) && !slotsAliases.has(decl.name.text)) {
          slotsAliases.add(decl.name.text)
          changed = true
        } else if (isSlotMethodExpr(init, slotsAliases, slotFnAliases, constants) && !slotFnAliases.has(decl.name.text)) {
          slotFnAliases.add(decl.name.text)
          changed = true
        }
      } else if (ts.isObjectBindingPattern(decl.name)) {
        const initIsSlots = isSlotsReceiver(init, slotsAliases, constants)
        for (const el of decl.name.elements) {
          if (!ts.isIdentifier(el.name)) continue
          const propName = el.propertyName === undefined ? el.name.text : staticPropName(el.propertyName)
          if (propName === 'slots' && !slotsAliases.has(el.name.text)) {
            slotsAliases.add(el.name.text)
            changed = true
          } else if (initIsSlots && (propName === 'inject' || propName === 'register') && !slotFnAliases.has(el.name.text)) {
            slotFnAliases.add(el.name.text)
            changed = true
          }
        }
      }
    }
    if (!changed) break
  }

  return { slotsAliases, slotFnAliases }
}

/**
 * Return whether `node` is a `Reflect.apply(...)` invocation targeting a `slots` receiver or slot method.
 * @param node - Call expression to inspect.
 * @param slotsAliases - Known local `slots` alias identifiers.
 * @param slotFnAliases - Known local `inject`/`register` function alias identifiers.
 * @param constants - Known static string constant bindings.
 * @returns `true` if `node` invokes `Reflect.apply` on a slot registration/injection function.
 */
export function isReflectApplySlotCall(
  node: ts.CallExpression,
  slotsAliases: ReadonlySet<string>,
  slotFnAliases: ReadonlySet<string>,
  constants: ReadonlyMap<string, string>,
): boolean {
  const callee = unwrapTypeWrappers(node.expression)
  if (!ts.isPropertyAccessExpression(callee) && !ts.isElementAccessExpression(callee)) return false
  if (!ts.isIdentifier(callee.expression) || callee.expression.text !== 'Reflect') return false
  if (readMemberName(callee, constants) !== 'apply') return false
  const [fnArg, thisArg] = node.arguments
  if (thisArg !== undefined && isSlotsReceiver(thisArg, slotsAliases, constants)) return true
  if (fnArg === undefined) return false
  const unwrappedFn = unwrapTypeWrappers(fnArg)
  if (isSlotMethodExpr(unwrappedFn, slotsAliases, slotFnAliases, constants)) return true
  return (ts.isIdentifier(unwrappedFn) && /slot/i.test(unwrappedFn.text))
    || (ts.isPropertyAccessExpression(unwrappedFn) && /slot/i.test(unwrappedFn.name.text))
}

/**
 * Collect local identifier aliases for `defineTool` from aliased imports, variable aliases,
 * and destructured assignments across `sf`.
 * @param sf - Parsed TypeScript source file.
 * @param constants - Known static string constant bindings.
 * @returns Set of identifier names aliasing `defineTool`.
 */
export function collectDefineToolAliases(sf: ts.SourceFile, constants: ReadonlyMap<string, string>): Set<string> {
  const aliases = new Set<string>(['defineTool'])
  const varDecls: ts.VariableDeclaration[] = []
  const scan = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) && node.importClause?.namedBindings !== undefined) {
      const bindings = node.importClause.namedBindings
      if (ts.isNamedImports(bindings)) {
        for (const spec of bindings.elements) {
          const imported = spec.propertyName === undefined ? spec.name.text : spec.propertyName.text
          if (imported === 'defineTool') aliases.add(spec.name.text)
        }
      }
    } else if (ts.isVariableDeclaration(node) && node.initializer !== undefined) {
      varDecls.push(node)
    }
    ts.forEachChild(node, scan)
  }
  scan(sf)

  for (let pass = 0; pass < 8; pass += 1) {
    let changed = false
    for (const decl of varDecls) {
      if (decl.initializer === undefined) continue
      const init = unwrapTypeWrappers(decl.initializer)
      if (ts.isIdentifier(decl.name)) {
        if (isDefineToolCallee(init, aliases, constants) && !aliases.has(decl.name.text)) {
          aliases.add(decl.name.text)
          changed = true
        }
      } else if (ts.isObjectBindingPattern(decl.name)) {
        for (const el of decl.name.elements) {
          if (!ts.isIdentifier(el.name)) continue
          const propName = el.propertyName === undefined ? el.name.text : staticPropName(el.propertyName)
          if (propName === 'defineTool' && !aliases.has(el.name.text)) {
            aliases.add(el.name.text)
            changed = true
          }
        }
      }
    }
    if (!changed) break
  }

  return aliases
}

/**
 * Return whether `callee` calls `defineTool` directly, via a namespace member (`tools.defineTool`),
 * bracket access (`tools['defineTool']`), or a known local/import alias.
 * @param callee - Call target expression to inspect.
 * @param aliases - Known local/import alias identifiers for `defineTool`.
 * @param constants - Known static string constant bindings.
 * @returns `true` if `callee` targets `defineTool`.
 */
export function isDefineToolCallee(
  callee: ts.Expression,
  aliases: ReadonlySet<string>,
  constants: ReadonlyMap<string, string>,
): boolean {
  const inner = unwrapTypeWrappers(callee)
  if (ts.isIdentifier(inner)) return aliases.has(inner.text)
  if (ts.isPropertyAccessExpression(inner) || ts.isElementAccessExpression(inner)) {
    return readMemberName(inner, constants) === 'defineTool'
  }
  return false
}

/**
 * Extract static regex pattern and flags from a regex literal or `RegExp(...)` constructor/call.
 * @param expr - Expression to inspect.
 * @param constants - Known static string constant bindings.
 * @returns Static `{ pattern, flags }`, or `undefined` when non-static.
 */
export function extractStaticRegex(
  expr: ts.Expression,
  constants: ReadonlyMap<string, string>,
): { readonly pattern: string; readonly flags: string } | undefined {
  const inner = unwrapTypeWrappers(expr)
  if (ts.isRegularExpressionLiteral(inner)) {
    const lastSlash = inner.text.lastIndexOf('/')
    return lastSlash > 0
      ? { pattern: inner.text.slice(1, lastSlash), flags: inner.text.slice(lastSlash + 1) }
      : undefined
  }
  if (
    (ts.isNewExpression(inner) || ts.isCallExpression(inner))
    && ts.isIdentifier(inner.expression)
    && inner.expression.text === 'RegExp'
  ) {
    const patternArg = inner.arguments?.[0]
    const pattern = patternArg === undefined ? undefined : resolveStaticStringExpr(patternArg, constants)
    if (pattern === undefined) return undefined
    const flagsArg = inner.arguments?.[1]
    const flags = flagsArg === undefined ? '' : resolveStaticStringExpr(flagsArg, constants)
    return flags === undefined ? undefined : { pattern, flags }
  }
  return undefined
}
