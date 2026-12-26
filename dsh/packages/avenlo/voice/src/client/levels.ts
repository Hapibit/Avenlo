const OUTPUT_ACTIVE_LEVEL = 0.015
const MIN_BARGE_IN_LEVEL = 0.04
const OUTPUT_ECHO_RATIO = 0.65

export function rmsFromAnalyser(analyser: AnalyserNode, buffer: Uint8Array<ArrayBuffer>): number {
  analyser.getByteTimeDomainData(buffer)
  if (buffer.length === 0) return 0
  let sumSquares = 0
  for (let index = 0; index < buffer.length; index += 1) {
    const sample = ((buffer[index] ?? 128) - 128) / 128
    sumSquares += sample * sample
  }
  return Math.min(1, Math.sqrt(sumSquares / buffer.length))
}

/** 计算 16-bit 有符号 PCM 帧的归一化均方根（RMS）音量（0–1）。 */
export function rmsFromPcm16(samples: Int16Array): number {
  if (samples.length === 0) return 0
  let sumSquares = 0
  for (let index = 0; index < samples.length; index += 1) {
    const sample = (samples[index] ?? 0) / 0x8000
    sumSquares += sample * sample
  }
  return Math.min(1, Math.sqrt(sumSquares / samples.length))
}

/** Kept as a pure threshold helper. The live path no longer chops the mic track with it. */
export function shouldGateEcho(input: number, output: number): boolean {
  const outputActive = output > OUTPUT_ACTIVE_LEVEL
  const echoThreshold = Math.max(MIN_BARGE_IN_LEVEL, output * OUTPUT_ECHO_RATIO)
  return outputActive && input < echoThreshold
}

export function smoothLevel(previous: number, next: number, attack = 0.35, release = 0.12): number {
  const alpha = next > previous ? attack : release
  return previous + (next - previous) * alpha
}

/** Quantize a normalized 0–1 audio level to 2 decimal places to curb IPC/UI churn. */
export function quantizeLevel(value: number): number {
  const clamped = Math.max(0, Math.min(1, value))
  return Math.round(clamped * 100) / 100
}
