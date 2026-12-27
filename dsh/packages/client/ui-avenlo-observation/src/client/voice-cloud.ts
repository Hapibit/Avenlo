/** Motion belongs to the voice surface. The cursor is a separate, stationary layer. */
const TAU = 2 * Math.PI
const BASE_SIZE = 96
const INV_DEPTH1 = 1 / .255
const INV_DEPTH2 = 1 / .097
const INV_PEARL = 1 / .085
const IS_LITTLE_ENDIAN = new Uint8Array(new Uint32Array([1]).buffer)[0] === 1

interface CloudFieldBuffers {
  readonly size: number
  readonly pixelCount: number
  readonly halfNegFeather: number
  readonly halfPosFeather: number
  readonly invFeather: number
  readonly coords: Float32Array
  readonly edge: Float32Array
  readonly flowX: Float32Array
  readonly flowY: Float32Array
  readonly driftFy: Float32Array
  readonly depthFy: Float32Array
  readonly sinU: Float32Array
  readonly cosU: Float32Array
  readonly sinV: Float32Array
  readonly cosV: Float32Array
}

function smoothstep01(t: number): number {
  if (t <= 0) return 0
  if (t >= 1) return 1
  return t * t * (3 - 2 * t)
}

function clampByte(v: number): number {
  if (v < 0) return 0
  if (v > 255) return 255
  return v
}

function resolveVoiceCloudRate(phase: string): number {
  switch (phase) {
    case 'listening':
      return 1
    case 'speaking':
      return 1.22
    case 'connecting':
    case 'working':
      return 1.5
    case 'muted':
      return 0
    default:
      return .45
  }
}

function buildCloudFieldBuffers(size: number): CloudFieldBuffers {
  const coords = new Float32Array(size)
  const edge = new Float32Array(size * size)
  const step = 2 / size
  for (let i = 0; i < size; i++) coords[i] = (i + .5) * step - 1
  for (let row = 0, i = 0; row < size; row++) {
    const y = coords[row] ?? 0
    for (let col = 0; col < size; col++, i++) {
      const x = coords[col] ?? 0
      const petal = Math.cos(8 * Math.atan2(y, x))
      edge[i] = .789 + .033 * petal - .012 * petal * petal - Math.hypot(x, y)
    }
  }
  const feather = .017 + 1.6 / size
  return {
    size,
    pixelCount: size * size,
    halfNegFeather: -.5 * feather,
    halfPosFeather: .5 * feather,
    invFeather: 1 / feather,
    coords,
    edge,
    flowX: new Float32Array(size),
    flowY: new Float32Array(size),
    driftFy: new Float32Array(size),
    depthFy: new Float32Array(size),
    sinU: new Float32Array(size),
    cosU: new Float32Array(size),
    sinV: new Float32Array(size),
    cosV: new Float32Array(size),
  }
}

function populateCloudFlowLut(buf: CloudFieldBuffers, time: number, driftScale: number): void {
  const { sin, cos } = Math
  const { size, coords, flowX, flowY, driftFy, depthFy, sinU, cosU, sinV, cosV } = buf
  const twoTime = 2 * time
  for (let i = 0; i < size; i++) {
    const p = coords[i] ?? 0
    const fx = .108 * sin(4.2 * p - twoTime) + .046 * cos(7 * p + time)
    const fy = .14 * cos(3.7 * p + twoTime) + .039 * sin(6 * p - time)
    flowX[i] = fx
    flowY[i] = fy
    driftFy[i] = driftScale * fy
    depthFy[i] = .222 * fy
    const u = 4.7 * p - 3 * fy
    sinU[i] = sin(u)
    cosU[i] = cos(u)
    const v = 4.7 * fx - 3 * p - time
    sinV[i] = sin(v)
    cosV[i] = cos(v)
  }
}

function writeCloudPixelBytes(pixels: Uint8ClampedArray, i: number, r: number, g: number, b: number, a: number): void {
  const k = i << 2
  pixels[k] = r
  pixels[k + 1] = g
  pixels[k + 2] = b
  pixels[k + 3] = a
}

function renderCloudFrame(
  buf: CloudFieldBuffers, pixels: Uint8ClampedArray, out32: Int32Array | null, time: number, energy: number,
): void {
  const { sin, cos } = Math
  const swell = .008 * sin(2 * time) + .038 * energy
  const shiftX = .19 * cos(time)
  const shiftY = .17 * sin(time)
  const driftScale = .088 + .05 * energy
  const skyEnergy = 39 + 12 * energy
  populateCloudFlowLut(buf, time, driftScale)
  const {
    size, coords, edge, flowX, flowY, driftFy, depthFy, sinU, cosU, sinV, cosV,
    halfNegFeather, halfPosFeather, invFeather,
  } = buf
  for (let i = 0, row = 0; row < size; row++) {
    const y = coords[row] ?? 0
    const fx = flowX[row] ?? 0
    const sV = .33 * (sinV[row] ?? 0)
    const cV = .33 * (cosV[row] ?? 0)
    const swellRow = swell + driftScale * fx
    const depthRow = .222 * fx + .058 * y
    const pearlY = .62 - .22 * y
    const blueBase = .5 + .49 * y
    const pxRow = fx + shiftX + .06
    const pyRow = y - .275 - shiftY
    const sxRow = fx - shiftX
    const syRow = y + .34 + shiftY
    for (let col = 0; col < size; col++, i++) {
      const distance = (edge[i] ?? 0) + swellRow + (driftFy[col] ?? 0)
      if (distance < halfNegFeather) {
        const k3 = (i << 2) + 3
        if (pixels[k3] !== 0) pixels[k3] = 0
        continue
      }
      const x = coords[col] ?? 0
      const fy = flowY[col] ?? 0
      const depth = distance + depthRow + (depthFy[col] ?? 0)
      let wash = 0
      if (depth >= .243) wash = 1
      else if (depth > -.012) wash = .65 * smoothstep01((depth + .012) * INV_DEPTH1) + .35 * smoothstep01((depth - .058) * INV_DEPTH2)
      const px = x + pxRow
      const py = fy + pyRow
      const pool = smoothstep01(1 - 1.18 * px * px - 1.72 * py * py)
      const sx = x + sxRow
      const sy = fy + syRow
      const sky = smoothstep01(1 - 1.57 * sx * sx - 2.46 * sy * sy)
      const blue = smoothstep01(blueBase + (sinU[col] ?? 0) * cV + (cosU[col] ?? 0) * sV)
      let r = 103 - 101 * wash + 14 * sky + 9 * blue
      let g = 218 - 34 * wash - 36 * pool + skyEnergy * sky - 33 * blue
      if (distance < .085) {
        const pearl = (1 - smoothstep01(distance * INV_PEARL)) * pearlY
        r += 68 * pearl
        g += 22 * pearl
      }
      const b = 252 - 8 * pool - 12 * sky
      let a: number
      if (distance >= halfPosFeather) a = 211.65 + 43.35 * wash
      else {
        const ar = .5 + distance * invFeather
        a = 255 * ar * ar * (3 - 2 * ar) * (.83 + .17 * wash)
      }
      if (out32 !== null) {
        out32[i] = ((r + .5) | 0) | (clampByte((g + .5) | 0) << 8) | (((b + .5) | 0) << 16) | (((a + .5) | 0) << 24)
      } else {
        writeCloudPixelBytes(pixels, i, r, g, b, a)
      }
    }
  }
}

/**
 * One soft outline holds the cursor steady. Two offset currents move a single cyan band through the blue center.
 * @param size - Square pixel grid dimension (width and height) for the rendered cloud field.
 * @returns Frame renderer that writes RGBA pixels into `pixels` for a given `time` and voice `energy`.
 */
export function createCloudField(size: number): (pixels: Uint8ClampedArray, time: number, energy: number) => void {
  const buf = buildCloudFieldBuffers(size)
  let lastPixels: Uint8ClampedArray | undefined
  let lastOut32: Int32Array | null = null
  return (pixels: Uint8ClampedArray, time: number, energy: number): void => {
    if (lastPixels !== pixels) {
      lastPixels = pixels
      lastOut32 = IS_LITTLE_ENDIAN && (pixels.byteOffset & 3) === 0 && pixels.byteLength >= buf.pixelCount * 4
        ? new Int32Array(pixels.buffer, pixels.byteOffset, buf.pixelCount)
        : null
    }
    renderCloudFrame(buf, pixels, lastOut32, time, energy)
  }
}

/**
 * One clock per visible cloud. Voice events adjust the envelope without restarting the animation.
 * @param canvas - Target `<canvas>` element on which to paint the animated voice cloud.
 * @returns Controller with `update` and `dispose` hooks, or `undefined` when 2D canvas or `matchMedia` is unavailable.
 */
export function mountVoiceCloud(
  canvas: HTMLCanvasElement,
): { update(phase: string, level: number): void; dispose(): void } | undefined {
  if (typeof CanvasRenderingContext2D === 'undefined' || typeof window.matchMedia !== 'function') return
  const context = canvas.getContext('2d')
  if (!context) return
  const motion = window.matchMedia('(prefers-reduced-motion: reduce)')
  const size = Math.min(192, Math.max(BASE_SIZE, Math.round(canvas.getBoundingClientRect().width * window.devicePixelRatio)))
  if (canvas.width !== size) canvas.width = size
  if (canvas.height !== size) canvas.height = size
  const image = context.createImageData(size, size)
  const draw = createCloudField(size)
  let time = 0
  let energy = 0
  let target = 0
  let speed = 0
  let frame = 0
  let timer: ReturnType<typeof setTimeout> | undefined
  let last = 0
  let next = 0
  let inViewport = true
  let disposed = false

  const stopClock = () => {
    clearTimeout(timer)
    timer = undefined
    cancelAnimationFrame(frame)
    frame = 0
  }
  const paint = () => {
    draw(image.data, time, energy)
    context.putImageData(image, 0, 0)
  }
  const scheduleNext = (delayMs: number) => {
    clearTimeout(timer)
    timer = undefined
    if (disposed) return
    if (delayMs > 4) {
      timer = setTimeout(() => {
        timer = undefined
        if (disposed) return
        frame = requestAnimationFrame(tick)
      }, delayMs)
    } else {
      frame = requestAnimationFrame(tick)
    }
  }
  function tick(now: number) {
    frame = 0
    if (disposed || document.hidden || !inViewport || !speed || motion.matches) return
    const dt = Math.min(75, now - last)
    last = now
    const interval = 1000 / (speed < 1 ? 15 : 30)
    next = Math.max(now, next + interval)
    energy += (target - energy) * (1 - Math.exp(-dt / (target > energy ? 58 : 190)))
    time = (time + dt * (speed + .6 * energy) * TAU / 8000) % TAU
    paint()
    scheduleNext(next - performance.now() - 2)
  }
  function sync() {
    stopClock()
    if (disposed || document.hidden || !inViewport) return
    if (!speed || motion.matches) {
      energy = 0
      paint()
      return
    }
    last = next = performance.now()
    frame = requestAnimationFrame(tick)
  }
  const observer = typeof IntersectionObserver === 'function'
    ? new IntersectionObserver((entries) => {
      const visible = entries.some(entry => entry.isIntersecting)
      if (visible === inViewport) return
      inViewport = visible
      sync()
    })
    : undefined
  observer?.observe(canvas)
  paint()
  canvas.dataset.painted = ''
  motion.addEventListener('change', sync)
  document.addEventListener('visibilitychange', sync)
  return {
    update(phase: string, level: number) {
      if (disposed) return
      target = (phase === 'listening' || phase === 'speaking') && Number.isFinite(level)
        ? Math.sqrt(Math.max(0, Math.min(1, (level - .008) * 5))) : 0
      const rate = resolveVoiceCloudRate(phase)
      if (speed === rate) return
      const wasMoving = speed > 0
      speed = rate
      if (wasMoving !== (speed > 0)) sync()
    },
    dispose() {
      if (disposed) return
      disposed = true
      stopClock()
      observer?.disconnect()
      motion.removeEventListener('change', sync)
      document.removeEventListener('visibilitychange', sync)
    },
  }
}
