/**
 * Zero-dependency, CSP-safe mathematical expression evaluator, declarative `MathPlotSpec`
 * validator, and pure numerical samplers for 2D functions, derivatives, integrals,
 * linear-algebra vector/matrix transforms, Euclidean geometry, probability distributions,
 * and Canvas 2D / SVG projected 3D surfaces.
 */

export type MathPlotMode = '2d' | 'vector' | 'distribution' | '3d'

/** Declarative 2D function curve definition inside a `MathPlotSpec`. */
export interface MathPlotFunctionSpec {
  readonly expr: string
  readonly label?: string | undefined
  readonly color?: string | undefined
  readonly dashed?: boolean | undefined
}

/** Declarative tangent line annotation evaluated at `x0`. */
export interface MathPlotTangentSpec {
  readonly expr: string
  readonly x0: number
  readonly label?: string | undefined
}

/** Declarative definite-integral shaded region between `from` and `to`. */
export interface MathPlotIntegralSpec {
  readonly expr: string
  readonly from: number
  readonly to: number
  readonly color?: string | undefined
}

/** Declarative 2D vector arrow anchored at `(fromX, fromY)`. */
export interface MathPlotVectorSpec {
  readonly x: number
  readonly y: number
  readonly fromX?: number | undefined
  readonly fromY?: number | undefined
  readonly label?: string | undefined
  readonly color?: string | undefined
}

/** Declarative 2D circle centered at `(cx, cy)` with radius `r`. */
export interface MathPlotCircleSpec {
  readonly cx: number
  readonly cy: number
  readonly r: number
  readonly label?: string | undefined
  readonly color?: string | undefined
}

/** Declarative 2D labeled marker point at `(x, y)`. */
export interface MathPlotPointSpec {
  readonly x: number
  readonly y: number
  readonly label?: string | undefined
  readonly color?: string | undefined
}

/** Declarative probability distribution curve or bar-chart specification. */
export interface MathPlotDistributionSpec {
  readonly kind: 'normal' | 'binomial' | 'poisson'
  readonly mean?: number | undefined
  readonly std?: number | undefined
  readonly n?: number | undefined
  readonly p?: number | undefined
  readonly lambda?: number | undefined
  readonly shadeFrom?: number | undefined
  readonly shadeTo?: number | undefined
}

/** Declarative 3D surface `z = f(x, y)` specification with viewing angles. */
export interface MathPlotSurface3DSpec {
  readonly expr: string
  readonly xRange?: readonly [number, number] | undefined
  readonly yRange?: readonly [number, number] | undefined
  readonly yawDeg?: number | undefined
  readonly pitchDeg?: number | undefined
}

/** Declarative interactive parameter slider bound into expression evaluation scope. */
export interface MathPlotSliderSpec {
  readonly name: string
  readonly label?: string | undefined
  readonly min: number
  readonly max: number
  readonly step?: number | undefined
  readonly value: number
}

/** Pure JSON declarative mathematical plot specification persisted inside `.graph.json`. */
export interface MathPlotSpec {
  readonly mode: MathPlotMode
  readonly title?: string | undefined
  readonly formula?: string | undefined
  readonly xRange?: readonly [number, number] | undefined
  readonly yRange?: readonly [number, number] | undefined
  readonly functions?: readonly MathPlotFunctionSpec[] | undefined
  readonly tangent?: MathPlotTangentSpec | undefined
  readonly integral?: MathPlotIntegralSpec | undefined
  readonly vectors?: readonly MathPlotVectorSpec[] | undefined
  readonly matrix2d?: readonly [number, number, number, number] | undefined
  readonly circles?: readonly MathPlotCircleSpec[] | undefined
  readonly points?: readonly MathPlotPointSpec[] | undefined
  readonly distribution?: MathPlotDistributionSpec | undefined
  readonly surface3d?: MathPlotSurface3DSpec | undefined
  readonly sliders?: readonly MathPlotSliderSpec[] | undefined
}

type MathScope = Readonly<Record<string, number>>
type MathEvalFn = (scope: MathScope) => number

interface Token {
  readonly kind: 'num' | 'id' | 'op' | 'lparen' | 'rparen' | 'comma'
  readonly value: string
}

function erfApprox(x: number): number {
  const sign = x < 0 ? -1 : 1
  const ax = Math.abs(x)
  const t = 1 / (1 + 0.3275911 * ax)
  const poly = (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t
  return sign * (1 - poly * Math.exp(-ax * ax))
}

function normalPdfFn(x: number, mean = 0, std = 1): number {
  const s = Math.max(1e-6, std)
  const z = (x - mean) / s
  return Math.exp(-0.5 * z * z) / (s * Math.sqrt(2 * Math.PI))
}

const MATH_CONSTANTS: ReadonlyMap<string, number> = new Map([
  ['pi', Math.PI],
  ['π', Math.PI],
  ['e', Math.E],
  ['tau', Math.PI * 2],
  ['τ', Math.PI * 2],
])

const MATH_FUNCTIONS: ReadonlyMap<string, (...args: number[]) => number> = new Map<string, (...args: number[]) => number>([
  ['sin', x => Math.sin(x)],
  ['cos', x => Math.cos(x)],
  ['tan', x => Math.tan(x)],
  ['asin', x => Math.asin(x)],
  ['acos', x => Math.acos(x)],
  ['atan', x => Math.atan(x)],
  ['atan2', (y, x) => Math.atan2(y, x)],
  ['sinh', x => Math.sinh(x)],
  ['cosh', x => Math.cosh(x)],
  ['tanh', x => Math.tanh(x)],
  ['exp', x => Math.exp(x)],
  ['ln', x => Math.log(x)],
  ['log', (x: number, base?: number) => (base === undefined ? Math.log(x) : Math.log(x) / Math.log(base))],
  ['log10', x => Math.log10(x)],
  ['log2', x => Math.log2(x)],
  ['sqrt', x => Math.sqrt(x)],
  ['cbrt', x => Math.cbrt(x)],
  ['abs', x => Math.abs(x)],
  ['floor', x => Math.floor(x)],
  ['ceil', x => Math.ceil(x)],
  ['round', x => Math.round(x)],
  ['sign', x => Math.sign(x)],
  ['min', (...args) => Math.min(...args)],
  ['max', (...args) => Math.max(...args)],
  ['pow', (b, e) => Math.pow(b, e)],
  ['hypot', (...args) => Math.hypot(...args)],
  ['erf', x => erfApprox(x)],
  ['normalPdf', (x: number, m = 0, s = 1) => normalPdfFn(x, m, s)],
])

function tokenizeExpression(rawInput: string): Token[] {
  const input = rawInput.trim()
  if (input.length === 0 || input.length > 240) {
    throw new Error('math expression length out of bounds')
  }
  const tokens: Token[] = []
  let i = 0
  while (i < input.length) {
    const ch = input[i] ?? ''
    if (/\s/u.test(ch)) {
      i += 1
      continue
    }
    if (ch === '−') {
      tokens.push({ kind: 'op', value: '-' })
      i += 1
      continue
    }
    if (ch === '×' || ch === '·') {
      tokens.push({ kind: 'op', value: '*' })
      i += 1
      continue
    }
    if (ch === '÷') {
      tokens.push({ kind: 'op', value: '/' })
      i += 1
      continue
    }
    if ((ch >= '0' && ch <= '9') || ch === '.') {
      const match = /^(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?/u.exec(input.slice(i))
      if (match === null) throw new Error('invalid number literal')
      tokens.push({ kind: 'num', value: match[0] })
      i += match[0].length
      continue
    }
    if (/[A-Za-z_πτ]/u.test(ch)) {
      const match = /^[A-Za-z_πτ][A-Za-z0-9_]*/u.exec(input.slice(i))
      if (match === null) throw new Error('invalid identifier')
      const ident = match[0]
      if (ident === '__proto__' || ident === 'constructor' || ident === 'prototype') {
        throw new Error('disallowed identifier')
      }
      tokens.push({ kind: 'id', value: ident })
      i += ident.length
      continue
    }
    if (ch === '+' || ch === '-' || ch === '*' || ch === '/' || ch === '^') {
      tokens.push({ kind: 'op', value: ch })
      i += 1
      continue
    }
    if (ch === '(') {
      tokens.push({ kind: 'lparen', value: '(' })
      i += 1
      continue
    }
    if (ch === ')') {
      tokens.push({ kind: 'rparen', value: ')' })
      i += 1
      continue
    }
    if (ch === ',') {
      tokens.push({ kind: 'comma', value: ',' })
      i += 1
      continue
    }
    throw new Error(`unexpected token '${ch}'`)
  }
  return tokens
}

function insertImplicitMultiplication(tokens: readonly Token[]): Token[] {
  const out: Token[] = []
  for (let i = 0; i < tokens.length; i += 1) {
    const prev = tokens[i - 1]
    const curr = tokens[i]
    if (curr === undefined) continue
    if (prev !== undefined) {
      const isMultiLetterCall = prev.kind === 'id'
        && prev.value.length >= 2
        && !MATH_CONSTANTS.has(prev.value)
        && !MATH_FUNCTIONS.has(prev.value)
        && curr.kind === 'lparen'
      const prevEndsValue = prev.kind === 'num' || prev.kind === 'rparen' || (prev.kind === 'id' && !MATH_FUNCTIONS.has(prev.value))
      const prevFuncWithNumber = prev.kind === 'id' && MATH_FUNCTIONS.has(prev.value) && curr.kind !== 'lparen'
      const currStartsValue = curr.kind === 'num' || curr.kind === 'id' || curr.kind === 'lparen'
      if (!isMultiLetterCall && (prevEndsValue || prevFuncWithNumber) && currStartsValue) {
        out.push({ kind: 'op', value: '*' })
      }
    }
    out.push(curr)
  }
  return out
}

const expressionCache = new Map<string, MathEvalFn>()

/**
 * Compile a mathematical expression cleanly via recursive-descent AST without `eval` or `Function`.
 * @param rawExpr - Raw mathematical expression string.
 * @returns Pure evaluator function accepting a numeric variable scope.
 */
export function compileMathExpression(rawExpr: string): MathEvalFn {
  const cached = expressionCache.get(rawExpr)
  if (cached !== undefined) return cached

  const tokens = insertImplicitMultiplication(tokenizeExpression(rawExpr))
  let pos = 0

  const peek = (): Token | undefined => tokens[pos]
  const consume = (): Token => {
    const tok = tokens[pos]
    if (tok === undefined) throw new Error('unexpected end of expression')
    pos += 1
    return tok
  }

  const parseAddSub = (): MathEvalFn => {
    let left = parseMulDiv()
    while (peek()?.kind === 'op' && (peek()?.value === '+' || peek()?.value === '-')) {
      const op = consume().value
      const right = parseMulDiv()
      const prevLeft = left
      left = op === '+' ? (s => prevLeft(s) + right(s)) : (s => prevLeft(s) - right(s))
    }
    return left
  }

  const parseMulDiv = (): MathEvalFn => {
    let left = parseUnary()
    while (peek()?.kind === 'op' && (peek()?.value === '*' || peek()?.value === '/')) {
      const op = consume().value
      const right = parseUnary()
      const prevLeft = left
      left = op === '*' ? (s => prevLeft(s) * right(s)) : (s => prevLeft(s) / right(s))
    }
    return left
  }

  const parseUnary = (): MathEvalFn => {
    if (peek()?.kind === 'op' && (peek()?.value === '+' || peek()?.value === '-')) {
      const op = consume().value
      const inner = parseUnary()
      return op === '-' ? (s => -inner(s)) : inner
    }
    return parsePow()
  }

  const parsePow = (): MathEvalFn => {
    const base = parsePrimary()
    if (peek()?.kind === 'op' && peek()?.value === '^') {
      consume()
      const exp = parseUnary()
      return s => Math.pow(base(s), exp(s))
    }
    return base
  }

  const parsePrimary = (): MathEvalFn => {
    const tok = consume()
    if (tok.kind === 'num') {
      const numVal = Number(tok.value)
      return () => numVal
    }
    if (tok.kind === 'lparen') {
      const inner = parseAddSub()
      if (consume().kind !== 'rparen') throw new Error('expected closing parenthesis')
      return inner
    }
    if (tok.kind === 'id') {
      const fn = MATH_FUNCTIONS.get(tok.value)
      if (peek()?.kind === 'lparen') {
        if (fn === undefined) throw new Error(`unknown math function: ${tok.value}`)
        consume()
        const args: MathEvalFn[] = []
        if (peek()?.kind !== 'rparen') {
          args.push(parseAddSub())
          while (peek()?.kind === 'comma') {
            consume()
            args.push(parseAddSub())
          }
        }
        if (consume().kind !== 'rparen') throw new Error('expected closing parenthesis after function args')
        return s => fn(...args.map(arg => arg(s)))
      }
      const constant = MATH_CONSTANTS.get(tok.value)
      if (constant !== undefined) {
        return () => constant
      }
      const key = tok.value
      return (s) => {
        if (!Object.hasOwn(s, key)) return Number.NaN
        return s[key] ?? Number.NaN
      }
    }
    throw new Error(`unexpected token '${tok.value}'`)
  }

  const fn = parseAddSub()
  if (pos !== tokens.length) {
    throw new Error('trailing tokens in math expression')
  }
  if (expressionCache.size > 256) expressionCache.clear()
  expressionCache.set(rawExpr, fn)
  return fn
}

/**
 * Evaluate a mathematical expression against `scope`, returning `NaN` on syntax or domain failure.
 * @param expr - Raw mathematical expression string.
 * @param scope - Numeric variable bindings.
 * @returns Evaluated finite number or `NaN`.
 */
export function safeEvaluateMath(expr: string, scope: MathScope): number {
  try {
    return compileMathExpression(expr)(scope)
  } catch {
    return Number.NaN
  }
}

/** One sampled 2D Cartesian coordinate pair. */
export interface SampledPoint2D {
  readonly x: number
  readonly y: number
}

/**
 * Sample a 2D function expression into continuous polyline segments clipped to `[yMin, yMax]`.
 * @param expr - Raw mathematical expression in `x`.
 * @param xMin - Lower x-axis domain bound.
 * @param xMax - Upper x-axis domain bound.
 * @param yMin - Lower y-axis viewport bound.
 * @param yMax - Upper y-axis viewport bound.
 * @param steps - Number of uniform sample intervals (clamped to `16..360`).
 * @param scope - Additional parameter bindings.
 * @returns Continuous polyline segments separated across asymptotes or discontinuities.
 */
export function sampleFunction2D(
  expr: string,
  xMin: number,
  xMax: number,
  yMin: number,
  yMax: number,
  steps = 160,
  scope: MathScope = {},
): readonly (readonly SampledPoint2D[])[] {
  let fn: MathEvalFn
  try {
    fn = compileMathExpression(expr)
  } catch {
    return []
  }
  const count = Math.max(16, Math.min(360, steps))
  const spanY = Math.max(1e-3, yMax - yMin)
  const segments: SampledPoint2D[][] = []
  let active: SampledPoint2D[] = []
  let prevY: number | undefined

  for (let i = 0; i <= count; i += 1) {
    const x = xMin + ((xMax - xMin) * i) / count
    const y = fn({ ...scope, x })
    if (!Number.isFinite(y) || y < yMin - spanY * 1.5 || y > yMax + spanY * 1.5) {
      if (active.length >= 2) segments.push(active)
      active = []
      prevY = undefined
      continue
    }
    if (prevY !== undefined && Math.abs(y - prevY) > spanY * 1.6) {
      if (active.length >= 2) segments.push(active)
      active = []
    }
    active.push({ x, y })
    prevY = y
  }
  if (active.length >= 2) segments.push(active)
  return segments
}

/**
 * Approximate the function value and first derivative at `x0` using central differences.
 * @param expr - Raw mathematical expression in `x`.
 * @param x0 - Evaluation abscissa.
 * @param scope - Additional parameter bindings.
 * @returns Evaluated `y0` and approximate tangent `slope`.
 */
export function numericalDerivative(expr: string, x0: number, scope: MathScope = {}): { readonly y0: number; readonly slope: number } {
  const h = 1e-4
  const fn = compileMathExpression(expr)
  const y0 = fn({ ...scope, x: x0 })
  const fPlus = fn({ ...scope, x: x0 + h })
  const fMinus = fn({ ...scope, x: x0 - h })
  return { y0, slope: (fPlus - fMinus) / (2 * h) }
}

/**
 * Approximate the definite integral of `expr` from `from` to `to` via composite Simpson's rule.
 * @param expr - Raw mathematical expression in `x`.
 * @param from - Lower integration bound.
 * @param to - Upper integration bound.
 * @param segments - Even subdivision count (minimum 4).
 * @param scope - Additional parameter bindings.
 * @returns Approximate definite integral, or `NaN` if a sample is non-finite.
 */
export function simpsonIntegral(expr: string, from: number, to: number, segments = 48, scope: MathScope = {}): number {
  if (!Number.isFinite(from) || !Number.isFinite(to) || from === to) return 0
  const fn = compileMathExpression(expr)
  const n = Math.max(4, segments % 2 === 0 ? segments : segments + 1)
  const h = (to - from) / n
  let sum = fn({ ...scope, x: from }) + fn({ ...scope, x: to })
  for (let i = 1; i < n; i += 1) {
    const y = fn({ ...scope, x: from + i * h })
    if (!Number.isFinite(y)) return Number.NaN
    sum += (i % 2 === 0 ? 2 : 4) * y
  }
  return (sum * h) / 3
}

function logFactorial(n: number): number {
  let acc = 0
  for (let k = 2; k <= n; k += 1) acc += Math.log(k)
  return acc
}

/** Computed probability distribution samples and shaded probability mass/area. */
export interface DistributionOutput {
  readonly continuousPoints?: readonly SampledPoint2D[]
  readonly bars?: readonly { readonly x: number; readonly y: number }[]
  readonly shadedArea: number
}

/**
 * Sample a continuous or discrete probability distribution across `xRange`.
 * @param dist - Probability distribution parameters and optional shading interval.
 * @param xRange - Horizontal `[xMin, xMax]` plotting range.
 * @returns Continuous curve points or discrete bars plus shaded probability mass.
 */
export function computeDistributionSamples(
  dist: MathPlotDistributionSpec,
  xRange: readonly [number, number],
): DistributionOutput {
  const [xMin, xMax] = xRange
  const shadeFrom = dist.shadeFrom
  const shadeTo = dist.shadeTo
  if (dist.kind === 'normal') {
    const mean = dist.mean ?? 0
    const std = Math.max(0.05, dist.std ?? 1)
    const pts: SampledPoint2D[] = []
    for (let i = 0; i <= 140; i += 1) {
      const x = xMin + ((xMax - xMin) * i) / 140
      pts.push({ x, y: normalPdfFn(x, mean, std) })
    }
    let area = 1
    if (shadeFrom !== undefined && shadeTo !== undefined) {
      const lo = Math.min(shadeFrom, shadeTo)
      const hi = Math.max(shadeFrom, shadeTo)
      const cdf = (v: number): number => 0.5 * (1 + erfApprox((v - mean) / (std * Math.SQRT2)))
      area = Math.max(0, Math.min(1, cdf(hi) - cdf(lo)))
    }
    return { continuousPoints: pts, shadedArea: area }
  }
  if (dist.kind === 'binomial') {
    const n = Math.max(1, Math.min(40, Math.round(dist.n ?? 10)))
    const p = Math.max(0.001, Math.min(0.999, dist.p ?? 0.5))
    const logN = logFactorial(n)
    const bars: { x: number; y: number }[] = []
    let area = 0
    for (let k = 0; k <= n; k += 1) {
      const prob = Math.exp(logN - logFactorial(k) - logFactorial(n - k) + k * Math.log(p) + (n - k) * Math.log(1 - p))
      bars.push({ x: k, y: prob })
      if (shadeFrom === undefined || shadeTo === undefined || (k >= shadeFrom && k <= shadeTo)) {
        area += prob
      }
    }
    return { bars, shadedArea: area }
  }
  const lambda = Math.max(0.1, Math.min(30, dist.lambda ?? 4))
  const maxK = Math.max(12, Math.min(45, Math.ceil(lambda * 3 + 6)))
  const bars: { x: number; y: number }[] = []
  let area = 0
  for (let k = 0; k <= maxK; k += 1) {
    const prob = Math.exp(k * Math.log(lambda) - lambda - logFactorial(k))
    bars.push({ x: k, y: prob })
    if (shadeFrom === undefined || shadeTo === undefined || (k >= shadeFrom && k <= shadeTo)) {
      area += prob
    }
  }
  return { bars, shadedArea: area }
}

/** One projected 2D quadrilateral face from a 3D surface mesh sorted by camera depth. */
export interface ProjectedQuad3D {
  readonly points: readonly { readonly x: number; readonly y: number }[]
  readonly depth: number
  readonly zNorm: number
}

/** Depth-sorted projected 3D surface quads and elevation bounds. */
export interface ProjectedSurface3D {
  readonly quads: readonly ProjectedQuad3D[]
  readonly zMin: number
  readonly zMax: number
}

/**
 * Sample and project a 3D surface `z = f(x, y)` into depth-sorted 2D canvas quads.
 * @param surface - Surface expression, domain bounds, and viewing angles.
 * @param width - Target viewport width in pixels.
 * @param height - Target viewport height in pixels.
 * @param scope - Additional numeric parameter bindings.
 * @param gridSteps - Grid resolution along each axis.
 * @returns Depth-sorted projected quads and observed `[zMin, zMax]` range.
 */
export function projectSurface3D(
  surface: MathPlotSurface3DSpec,
  width: number,
  height: number,
  scope: MathScope = {},
  gridSteps = 18,
): ProjectedSurface3D {
  let fn: MathEvalFn
  try {
    fn = compileMathExpression(surface.expr)
  } catch {
    return { quads: [], zMin: 0, zMax: 1 }
  }
  const [xMin, xMax] = surface.xRange ?? [-3, 3]
  const [yMin, yMax] = surface.yRange ?? [-3, 3]
  const yaw = ((surface.yawDeg ?? 38) * Math.PI) / 180
  const pitch = ((surface.pitchDeg ?? 28) * Math.PI) / 180
  const cosY = Math.cos(yaw), sinY = Math.sin(yaw)
  const cosP = Math.cos(pitch), sinP = Math.sin(pitch)

  const grid: { nx: number; ny: number; nz: number; rawZ: number }[][] = []
  let zMin = Number.POSITIVE_INFINITY
  let zMax = Number.NEGATIVE_INFINITY
  const rawZGrid: number[][] = []
  for (let ix = 0; ix <= gridSteps; ix += 1) {
    const row: number[] = []
    const x = xMin + ((xMax - xMin) * ix) / gridSteps
    for (let iy = 0; iy <= gridSteps; iy += 1) {
      const y = yMin + ((yMax - yMin) * iy) / gridSteps
      const z = fn({ ...scope, x, y })
      const safeZ = Number.isFinite(z) ? z : 0
      row.push(safeZ)
      if (safeZ < zMin) zMin = safeZ
      if (safeZ > zMax) zMax = safeZ
    }
    rawZGrid.push(row)
  }
  const zSpan = Math.max(1e-4, zMax - zMin)
  for (let ix = 0; ix <= gridSteps; ix += 1) {
    const row: { nx: number; ny: number; nz: number; rawZ: number }[] = []
    const nx = ((ix / gridSteps) * 2) - 1
    for (let iy = 0; iy <= gridSteps; iy += 1) {
      const ny = ((iy / gridSteps) * 2) - 1
      const rawZ = rawZGrid[ix]?.[iy] ?? 0
      const nz = (((rawZ - zMin) / zSpan) * 1.6) - 0.8
      row.push({ nx, ny, nz, rawZ })
    }
    grid.push(row)
  }

  const projectPoint = (nx: number, ny: number, nz: number): { x: number; y: number; depth: number } => {
    const rx = nx * cosY - ny * sinY
    const ry = nx * sinY + ny * cosY
    const ry2 = ry * cosP - nz * sinP
    const rz2 = ry * sinP + nz * cosP
    const scale = (Math.min(width, height) * 0.36) / (1 + ry2 * 0.22)
    return {
      x: width / 2 + rx * scale,
      y: height / 2 - rz2 * scale,
      depth: ry2,
    }
  }

  const quads: ProjectedQuad3D[] = []
  for (let ix = 0; ix < gridSteps; ix += 1) {
    for (let iy = 0; iy < gridSteps; iy += 1) {
      const p00 = grid[ix]?.[iy]
      const p10 = grid[ix + 1]?.[iy]
      const p11 = grid[ix + 1]?.[iy + 1]
      const p01 = grid[ix]?.[iy + 1]
      if (!p00 || !p10 || !p11 || !p01) continue
      const s00 = projectPoint(p00.nx, p00.ny, p00.nz)
      const s10 = projectPoint(p10.nx, p10.ny, p10.nz)
      const s11 = projectPoint(p11.nx, p11.ny, p11.nz)
      const s01 = projectPoint(p01.nx, p01.ny, p01.nz)
      const avgZ = (p00.rawZ + p10.rawZ + p11.rawZ + p01.rawZ) / 4
      const avgDepth = (s00.depth + s10.depth + s11.depth + s01.depth) / 4
      quads.push({
        points: [s00, s10, s11, s01],
        depth: avgDepth,
        zNorm: Math.max(0, Math.min(1, (avgZ - zMin) / zSpan)),
      })
    }
  }
  quads.sort((a, b) => b.depth - a.depth)
  return { quads, zMin, zMax }
}

function finiteRange(raw: unknown, fallback: readonly [number, number]): readonly [number, number] | undefined {
  if (!Array.isArray(raw) || raw.length !== 2) return undefined
  const lo = Number(raw[0])
  const hi = Number(raw[1])
  if (!Number.isFinite(lo) || !Number.isFinite(hi) || lo >= hi) return fallback
  return [lo, hi]
}

function asStr(value: unknown, maxLen = 240): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 && trimmed.length <= maxLen ? trimmed : undefined
}

function asNum(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

/**
 * Validate and normalize untrusted `.graph.json` `mathPlot` payloads safely.
 * @param raw - Untrusted JSON value to validate.
 * @returns Normalized `MathPlotSpec`, or `undefined` when invalid.
 */
export function parseMathPlotSpec(raw: unknown): MathPlotSpec | undefined {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined
  const r = raw as Record<string, unknown>
  const mode = r.mode === 'vector' || r.mode === 'distribution' || r.mode === '3d' ? r.mode : '2d'
  const title = asStr(r.title, 80)
  const formula = asStr(r.formula, 240)
  const xRange = finiteRange(r.xRange, [-6, 6])
  const yRange = finiteRange(r.yRange, [-4, 4])

  const functions = Array.isArray(r.functions)
    ? r.functions.slice(0, 8).flatMap((entry): MathPlotFunctionSpec[] => {
      if (typeof entry !== 'object' || entry === null) return []
      const e = entry as Record<string, unknown>
      const expr = asStr(e.expr)
      if (expr === undefined) return []
      const label = asStr(e.label, 48)
      const color = asStr(e.color, 32)
      return [{
        expr,
        ...(label === undefined ? {} : { label }),
        ...(color === undefined ? {} : { color }),
        ...(e.dashed === true ? { dashed: true } : {}),
      }]
    })
    : undefined

  let tangent: MathPlotTangentSpec | undefined
  if (typeof r.tangent === 'object' && r.tangent !== null && !Array.isArray(r.tangent)) {
    const t = r.tangent as Record<string, unknown>
    const expr = asStr(t.expr)
    const x0 = asNum(t.x0)
    if (expr !== undefined && x0 !== undefined) {
      const label = asStr(t.label, 48)
      tangent = { expr, x0, ...(label === undefined ? {} : { label }) }
    }
  }

  let integral: MathPlotIntegralSpec | undefined
  if (typeof r.integral === 'object' && r.integral !== null && !Array.isArray(r.integral)) {
    const ig = r.integral as Record<string, unknown>
    const expr = asStr(ig.expr)
    const from = asNum(ig.from)
    const to = asNum(ig.to)
    if (expr !== undefined && from !== undefined && to !== undefined) {
      const color = asStr(ig.color, 32)
      integral = { expr, from, to, ...(color === undefined ? {} : { color }) }
    }
  }

  const vectors = Array.isArray(r.vectors)
    ? r.vectors.slice(0, 12).flatMap((entry): MathPlotVectorSpec[] => {
      if (typeof entry !== 'object' || entry === null) return []
      const e = entry as Record<string, unknown>
      const x = asNum(e.x), y = asNum(e.y)
      if (x === undefined || y === undefined) return []
      const fromX = asNum(e.fromX), fromY = asNum(e.fromY)
      const label = asStr(e.label, 32), color = asStr(e.color, 32)
      return [{
        x, y,
        ...(fromX === undefined ? {} : { fromX }),
        ...(fromY === undefined ? {} : { fromY }),
        ...(label === undefined ? {} : { label }),
        ...(color === undefined ? {} : { color }),
      }]
    })
    : undefined

  let matrix2d: readonly [number, number, number, number] | undefined
  if (Array.isArray(r.matrix2d) && r.matrix2d.length === 4 && r.matrix2d.every(n => typeof n === 'number' && Number.isFinite(n))) {
    matrix2d = [r.matrix2d[0] as number, r.matrix2d[1] as number, r.matrix2d[2] as number, r.matrix2d[3] as number]
  }

  const circles = Array.isArray(r.circles)
    ? r.circles.slice(0, 16).flatMap((entry): MathPlotCircleSpec[] => {
      if (typeof entry !== 'object' || entry === null) return []
      const e = entry as Record<string, unknown>
      const cx = asNum(e.cx), cy = asNum(e.cy), radius = asNum(e.r)
      if (cx === undefined || cy === undefined || radius === undefined || radius <= 0) return []
      const label = asStr(e.label, 32), color = asStr(e.color, 32)
      return [{ cx, cy, r: radius, ...(label === undefined ? {} : { label }), ...(color === undefined ? {} : { color }) }]
    })
    : undefined

  const points = Array.isArray(r.points)
    ? r.points.slice(0, 16).flatMap((entry): MathPlotPointSpec[] => {
      if (typeof entry !== 'object' || entry === null) return []
      const e = entry as Record<string, unknown>
      const x = asNum(e.x), y = asNum(e.y)
      if (x === undefined || y === undefined) return []
      const label = asStr(e.label, 32), color = asStr(e.color, 32)
      return [{ x, y, ...(label === undefined ? {} : { label }), ...(color === undefined ? {} : { color }) }]
    })
    : undefined

  let distribution: MathPlotDistributionSpec | undefined
  if (typeof r.distribution === 'object' && r.distribution !== null && !Array.isArray(r.distribution)) {
    const d = r.distribution as Record<string, unknown>
    const kind = d.kind === 'binomial' || d.kind === 'poisson' ? d.kind : 'normal'
    const mean = asNum(d.mean), std = asNum(d.std), n = asNum(d.n), p = asNum(d.p), lambda = asNum(d.lambda)
    const shadeFrom = asNum(d.shadeFrom), shadeTo = asNum(d.shadeTo)
    distribution = {
      kind,
      ...(mean === undefined ? {} : { mean }),
      ...(std === undefined ? {} : { std }),
      ...(n === undefined ? {} : { n }),
      ...(p === undefined ? {} : { p }),
      ...(lambda === undefined ? {} : { lambda }),
      ...(shadeFrom === undefined ? {} : { shadeFrom }),
      ...(shadeTo === undefined ? {} : { shadeTo }),
    }
  }

  let surface3d: MathPlotSurface3DSpec | undefined
  if (typeof r.surface3d === 'object' && r.surface3d !== null && !Array.isArray(r.surface3d)) {
    const s = r.surface3d as Record<string, unknown>
    const expr = asStr(s.expr)
    if (expr !== undefined) {
      const sx = finiteRange(s.xRange, [-3, 3])
      const sy = finiteRange(s.yRange, [-3, 3])
      const yawDeg = asNum(s.yawDeg)
      const pitchDeg = asNum(s.pitchDeg)
      surface3d = {
        expr,
        ...(sx === undefined ? {} : { xRange: sx }),
        ...(sy === undefined ? {} : { yRange: sy }),
        ...(yawDeg === undefined ? {} : { yawDeg }),
        ...(pitchDeg === undefined ? {} : { pitchDeg }),
      }
    }
  }

  const sliders = Array.isArray(r.sliders)
    ? r.sliders.slice(0, 6).flatMap((entry): MathPlotSliderSpec[] => {
      if (typeof entry !== 'object' || entry === null) return []
      const e = entry as Record<string, unknown>
      const name = asStr(e.name, 16)
      const min = asNum(e.min), max = asNum(e.max), value = asNum(e.value)
      if (name === undefined || min === undefined || max === undefined || value === undefined || min >= max) return []
      const step = asNum(e.step), label = asStr(e.label, 32)
      return [{ name, min, max, value, ...(step === undefined ? {} : { step }), ...(label === undefined ? {} : { label }) }]
    })
    : undefined

  return {
    mode,
    ...(title === undefined ? {} : { title }),
    ...(formula === undefined ? {} : { formula }),
    ...(xRange === undefined ? {} : { xRange }),
    ...(yRange === undefined ? {} : { yRange }),
    ...(functions !== undefined && functions.length > 0 ? { functions } : {}),
    ...(tangent === undefined ? {} : { tangent }),
    ...(integral === undefined ? {} : { integral }),
    ...(vectors !== undefined && vectors.length > 0 ? { vectors } : {}),
    ...(matrix2d === undefined ? {} : { matrix2d }),
    ...(circles !== undefined && circles.length > 0 ? { circles } : {}),
    ...(points !== undefined && points.length > 0 ? { points } : {}),
    ...(distribution === undefined ? {} : { distribution }),
    ...(surface3d === undefined ? {} : { surface3d }),
    ...(sliders !== undefined && sliders.length > 0 ? { sliders } : {}),
  }
}
