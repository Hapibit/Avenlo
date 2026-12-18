/** Motion belongs to the voice surface. The cursor is a separate, stationary layer. */
const TAU = 2 * Math.PI
const BASE_SIZE = 96

function smooth(x: number): number {
  const t = Math.min(1, Math.max(0, x))
  return t * t * (3 - 2 * t)
}

/** One soft outline holds the cursor steady. Two offset currents move a single cyan band through the blue center. */
export function createCloudField(size: number) {
  const edge = new Float32Array(size * size)
  const flowX = new Float32Array(size)
  const flowY = new Float32Array(size)
  for (let i = 0; i < edge.length; i++) {
    const x = (i % size + .5) * 2 / size - 1
    const y = (Math.floor(i / size) + .5) * 2 / size - 1
    const petal = Math.cos(8 * Math.atan2(y, x))
    edge[i] = .789 + .033 * petal - .012 * petal * petal - Math.hypot(x, y)
  }
  const feather = .017 + 1.6 / size
  return (pixels: Uint8ClampedArray, time: number, energy: number): void => {
    const { sin, cos } = Math
    const swell = .008 * sin(2 * time) + .038 * energy
    const shiftX = .19 * cos(time)
    const shiftY = .17 * sin(time)
    for (let i = 0; i < size; i++) {
      const p = (i + .5) * 2 / size - 1
      flowX[i] = .108 * sin(4.2 * p - 2 * time) + .046 * cos(7 * p + time)
      flowY[i] = .14 * cos(3.7 * p + 2 * time) + .039 * sin(6 * p - time)
    }
    for (let i = 0, row = 0; row < size; row++) {
      const y = (row + .5) * 2 / size - 1
      for (let col = 0; col < size; col++, i++) {
        const k = 4 * i
        const fx = flowX[row] ?? 0
        const fy = flowY[col] ?? 0
        const drift = fx + fy
        const distance = (edge[i] ?? 0) + swell + (.088 + .05 * energy) * drift
        if (distance < -.5 * feather) { pixels[k + 3] = 0; continue }
        const x = (col + .5) * 2 / size - 1
        const a = x + fx
        const b = y + fy
        const depth = distance + .222 * drift + .058 * y
        const wash = .65 * smooth((depth + .012) / .255) + .35 * smooth((depth - .058) / .097)
        const pool = smooth(1 - 1.18 * (a + shiftX + .06) ** 2 - 1.72 * (b - .275 - shiftY) ** 2)
        const sky = smooth(1 - 1.57 * (a - shiftX) ** 2 - 2.46 * (b + .34 + shiftY) ** 2)
        const blue = smooth(.5 + .33 * sin(4.7 * a - 3 * b - time) + .49 * y)
        const pearl = (1 - smooth(distance / .085)) * (.62 - .22 * y)
        pixels[k] = 103 + 68 * pearl - 101 * wash + 14 * sky + 9 * blue
        pixels[k + 1] = 218 + 22 * pearl - 34 * wash - 36 * pool + (39 + 12 * energy) * sky - 33 * blue
        pixels[k + 2] = 252 - 8 * pool - 12 * sky
        pixels[k + 3] = 255 * smooth(.5 + distance / feather) * (.83 + .17 * wash)
      }
    }
  }
}

/** One clock per visible cloud. Voice events adjust the envelope without restarting the animation. */
export function mountVoiceCloud(canvas: HTMLCanvasElement) {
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
  let last = 0
  let next = 0
  let inViewport = true

  const paint = () => {
    draw(image.data, time, energy)
    context.putImageData(image, 0, 0)
  }
  function tick(now: number) {
    frame = requestAnimationFrame(tick)
    if (now + 1 < next) return
    const dt = Math.min(75, now - last)
    last = now
    const interval = 1000 / (speed < 1 ? 15 : 30)
    next = Math.max(now, next + interval)
    energy += (target - energy) * (1 - Math.exp(-dt / (target > energy ? 58 : 190)))
    time = (time + dt * (speed + .6 * energy) * TAU / 8000) % TAU
    paint()
  }
  function sync() {
    cancelAnimationFrame(frame)
    frame = 0
    if (document.hidden || !inViewport) return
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
      target = (phase === 'listening' || phase === 'speaking') && Number.isFinite(level)
        ? Math.sqrt(Math.max(0, Math.min(1, (level - .008) * 5))) : 0
      const rate = phase === 'listening' ? 1 : phase === 'speaking' ? 1.22
        : phase === 'connecting' || phase === 'working' ? 1.5 : phase === 'muted' ? 0 : .45
      if (speed === rate) return
      const wasMoving = speed > 0
      speed = rate
      if (wasMoving !== (speed > 0)) sync()
    },
    dispose() {
      cancelAnimationFrame(frame)
      observer?.disconnect()
      motion.removeEventListener('change', sync)
      document.removeEventListener('visibilitychange', sync)
    },
  }
}
