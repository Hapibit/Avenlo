/**
 * Pure TypeScript + WebAudio AudioWorklet software DSP noise suppressor for voice capture.
 * Implements a zero-allocation 4-stage pipeline (85 Hz Butterworth HPF, transient impulse
 * suppressor, OLA STFT with Minimum-Statistics/MCRA noise PSD & Ephraim-Malah MMSE
 * decision-directed Wiener gain, and a 300-3400 Hz speech-band hangover gate).
 * @module @deepseek-ai/dsh-avenlo-voice/src/client/audio-dsp
 */

import {
  DSP_CONSTANTS,
  WEBRTC_DENOISE_PROCESSOR,
  buildVoiceDspKernelSource,
  buildWebRtcDenoiseWorkletSource,
} from './audio-dsp-worklet.ts'

export { WEBRTC_DENOISE_PROCESSOR, buildVoiceDspKernelSource, buildWebRtcDenoiseWorkletSource }

/** Per-frame DSP telemetry returned by {@link VoiceSoftwareDenoiser.processFrame}. */
export interface VoiceDspFrameStats {
  readonly rms: number
  readonly speechEnergyRatio: number
  readonly gateGain: number
}

function normalizeSampleRate(sampleRate: number): number {
  return Number.isFinite(sampleRate) && sampleRate >= 1_000 ? sampleRate : 16_000
}

function selectFftSize(sampleRate: number): number {
  if (sampleRate <= 24_000) return 256
  if (sampleRate <= 56_000) return 512
  return 1024
}

function buildBitReverseTable(m: number): Uint16Array {
  const table = new Uint16Array(m)
  let bits = 0
  while ((1 << bits) < m) bits += 1
  for (let i = 0; i < m; i += 1) {
    let rev = 0
    for (let b = 0; b < bits; b += 1) {
      if ((i & (1 << b)) !== 0) rev |= 1 << (bits - 1 - b)
    }
    table[i] = rev
  }
  return table
}

function buildTwiddleTables(n: number): {
  readonly cCos: Float32Array
  readonly cSin: Float32Array
  readonly rCos: Float32Array
  readonly rSin: Float32Array
} {
  const m = n >> 1
  const q = m >> 1
  const cCos = new Float32Array(q)
  const cSin = new Float32Array(q)
  for (let i = 0; i < q; i += 1) {
    const angle = (-2 * Math.PI * i) / m
    cCos[i] = Math.cos(angle)
    cSin[i] = Math.sin(angle)
  }
  const rCos = new Float32Array(m)
  const rSin = new Float32Array(m)
  for (let i = 0; i < m; i += 1) {
    const angle = (-2 * Math.PI * i) / n
    rCos[i] = Math.cos(angle)
    rSin[i] = Math.sin(angle)
  }
  return { cCos, cSin, rCos, rSin }
}

function buildRootHannWindow(n: number): Float32Array {
  const win = new Float32Array(n)
  for (let i = 0; i < n; i += 1) win[i] = Math.sin((Math.PI * (i + 0.5)) / n)
  return win
}

function complexFftInPlace(
  re: Float32Array,
  im: Float32Array,
  bitRev: Uint16Array,
  cCos: Float32Array,
  cSin: Float32Array,
  m: number,
  inverse: boolean,
): void {
  for (let i = 0; i < m; i += 1) {
    const j = bitRev[i]
    if (i < j) {
      const tr = re[i], ti = im[i]
      re[i] = re[j]; im[i] = im[j]
      re[j] = tr; im[j] = ti
    }
  }
  for (let i = 0; i < m; i += 4) {
    const a0r = re[i], a0i = im[i], a1r = re[i + 1], a1i = im[i + 1]
    const a2r = re[i + 2], a2i = im[i + 2], a3r = re[i + 3], a3i = im[i + 3]
    const b0r = a0r + a1r, b0i = a0i + a1i, b1r = a0r - a1r, b1i = a0i - a1i
    const b2r = a2r + a3r, b2i = a2i + a3i, b3r = a2r - a3r, b3i = a2i - a3i
    const r3r = inverse ? -b3i : b3i, r3i = inverse ? b3r : -b3r
    re[i] = b0r + b2r; im[i] = b0i + b2i; re[i + 2] = b0r - b2r; im[i + 2] = b0i - b2i
    re[i + 1] = b1r + r3r; im[i + 1] = b1i + r3i; re[i + 3] = b1r - r3r; im[i + 3] = b1i - r3i
  }
  const dir = inverse ? -1 : 1
  for (let size = 8; size <= m; size <<= 1) {
    const half = size >> 1
    const step = m / size
    for (let start = 0; start < m; start += size) {
      let twIdx = 0
      for (let k = 0; k < half; k += 1) {
        const wr = cCos[twIdx]
        const wi = dir * cSin[twIdx]
        const evenIdx = start + k
        const oddIdx = evenIdx + half
        const or = re[oddIdx], oi = im[oddIdx]
        const tr = wr * or - wi * oi
        const ti = wr * oi + wi * or
        const er = re[evenIdx], ei = im[evenIdx]
        re[oddIdx] = er - tr; im[oddIdx] = ei - ti
        re[evenIdx] = er + tr; im[evenIdx] = ei + ti
        twIdx += step
      }
    }
  }
  if (inverse) {
    const invM = 1 / m
    for (let i = 0; i < m; i += 1) {
      re[i] *= invM
      im[i] *= invM
    }
  }
}

/**
 * Pure TypeScript zero-allocation 4-stage software voice denoiser supporting arbitrary sample rates.
 * Mirrors the exact mathematical kernel emitted by {@link buildVoiceDspKernelSource}.
 */
export class VoiceSoftwareDenoiser {
  readonly sampleRate: number
  readonly fftSize: number
  private readonly hopSize: number
  private readonly numBins: number
  private readonly speechBinStart: number
  private readonly speechBinEnd: number

  private readonly b0: number
  private readonly b1: number
  private readonly b2: number
  private readonly a1: number
  private readonly a2: number
  private hpfZ1 = 0
  private hpfZ2 = 0

  private readonly alphaFast: number
  private readonly alphaSlow: number
  private readonly maxBurstSamples: number
  private envFast = 0
  private envSlow = DSP_CONSTANTS.transientMinEnvFloor
  private burstSamples = 0
  private hopTransientHits = 0

  private readonly win: Float32Array
  private readonly bitRev: Uint16Array
  private readonly cCos: Float32Array
  private readonly cSin: Float32Array
  private readonly rCos: Float32Array
  private readonly rSin: Float32Array
  private readonly inBuf: Float32Array
  private readonly outAccum: Float32Array
  private readonly cRe: Float32Array
  private readonly cIm: Float32Array
  private readonly specRe: Float32Array
  private readonly specIm: Float32Array
  private readonly powerSpec: Float32Array
  private readonly smoothedSpec: Float32Array
  private readonly noisePsd: Float32Array
  private readonly speechProb: Float32Array
  private readonly gPrev: Float32Array
  private readonly gammaPrev: Float32Array
  private readonly gRaw: Float32Array
  private readonly gSmooth: Float32Array
  private readonly subMins: Float32Array
  private readonly subWinFrames: number
  private readonly invN2: number
  private hopPos = 0
  private hopCount = 0
  private subIdx = 0
  private subCounter = 0

  private readonly confirmHopsRequired: number
  private readonly hangoverLimitSamples: number
  private readonly attackAlpha: number
  private readonly releaseAlpha: number
  private speechConfirmHops = 0
  private hangoverRemaining = 0
  private gateGain = 0
  private lastSpeechRatio = 0

  constructor(sampleRate = 16_000) {
    const sr = normalizeSampleRate(sampleRate)
    this.sampleRate = sr
    this.fftSize = selectFftSize(sr)
    this.hopSize = this.fftSize >> 1
    this.numBins = this.hopSize + 1
    this.invN2 = 1 / (this.fftSize * this.fftSize)

    const binHz = sr / this.fftSize
    this.speechBinStart = Math.max(1, Math.floor(DSP_CONSTANTS.speechBandLowHz / binHz))
    this.speechBinEnd = Math.min(this.numBins - 1, Math.ceil(DSP_CONSTANTS.speechBandHighHz / binHz))

    const omega0 = (2 * Math.PI * DSP_CONSTANTS.hpfCutoffHz) / sr
    const cosW = Math.cos(omega0)
    const sinW = Math.sin(omega0)
    const alpha = sinW / Math.SQRT2
    const invA0 = 1 / (1 + alpha)
    this.b0 = ((1 + cosW) * 0.5) * invA0
    this.b1 = -(1 + cosW) * invA0
    this.b2 = this.b0
    this.a1 = (-2 * cosW) * invA0
    this.a2 = (1 - alpha) * invA0

    this.alphaFast = 1 - Math.exp(-1 / (DSP_CONSTANTS.transientFastTauSec * sr))
    this.alphaSlow = 1 - Math.exp(-1 / (DSP_CONSTANTS.transientSlowTauSec * sr))
    this.maxBurstSamples = Math.max(1, Math.round(DSP_CONSTANTS.transientMaxBurstSec * sr))

    this.win = buildRootHannWindow(this.fftSize)
    this.bitRev = buildBitReverseTable(this.hopSize)
    const tw = buildTwiddleTables(this.fftSize)
    this.cCos = tw.cCos; this.cSin = tw.cSin; this.rCos = tw.rCos; this.rSin = tw.rSin

    this.inBuf = new Float32Array(this.fftSize); this.outAccum = new Float32Array(this.fftSize)
    this.cRe = new Float32Array(this.hopSize); this.cIm = new Float32Array(this.hopSize)
    this.specRe = new Float32Array(this.numBins); this.specIm = new Float32Array(this.numBins)
    this.powerSpec = new Float32Array(this.numBins); this.smoothedSpec = new Float32Array(this.numBins)
    this.noisePsd = new Float32Array(this.numBins); this.speechProb = new Float32Array(this.numBins)
    this.gPrev = new Float32Array(this.numBins); this.gammaPrev = new Float32Array(this.numBins)
    this.gRaw = new Float32Array(this.numBins); this.gSmooth = new Float32Array(this.numBins)
    this.subMins = new Float32Array(DSP_CONSTANTS.minStatSubWindows * this.numBins)
    const totalMinFrames = Math.max(12, Math.round((DSP_CONSTANTS.minStatWindowSec * sr) / this.hopSize))
    this.subWinFrames = Math.max(3, Math.floor(totalMinFrames / DSP_CONSTANTS.minStatSubWindows))

    this.confirmHopsRequired = Math.max(3, Math.round((DSP_CONSTANTS.gateConfirmSec * sr) / this.hopSize))
    this.hangoverLimitSamples = Math.max(1, Math.round(DSP_CONSTANTS.gateHangoverSec * sr))
    this.attackAlpha = 1 - Math.exp(-1 / (DSP_CONSTANTS.gateAttackTauSec * sr))
    this.releaseAlpha = 1 - Math.exp(-1 / (DSP_CONSTANTS.gateReleaseTauSec * sr))
    this.reset()
  }

  /**
   * Reset internal filter, OLA, and hangover gate states without allocating memory.
   * When `preserveNoiseEstimate` is true (e.g. mute/unmute transitions), retains the learned
   * room noise PSD and Minimum-Statistics floor so speech immediately after unmuting is clean.
   */
  reset(options?: { readonly preserveNoiseEstimate?: boolean }): void {
    this.hpfZ1 = 0; this.hpfZ2 = 0; this.envFast = 0
    this.envSlow = DSP_CONSTANTS.transientMinEnvFloor; this.burstSamples = 0; this.hopTransientHits = 0
    this.inBuf.fill(0); this.outAccum.fill(0); this.cRe.fill(0); this.cIm.fill(0)
    this.specRe.fill(0); this.specIm.fill(0); this.powerSpec.fill(0); this.smoothedSpec.fill(0)
    this.speechProb.fill(0); this.gPrev.fill(1); this.gammaPrev.fill(1)
    this.gRaw.fill(1); this.gSmooth.fill(1)
    this.hopPos = 0; this.speechConfirmHops = 0; this.hangoverRemaining = 0; this.gateGain = 0; this.lastSpeechRatio = 0
    if (options?.preserveNoiseEstimate !== true) {
      this.noisePsd.fill(0); this.subMins.fill(Infinity)
      this.hopCount = 0; this.subIdx = 0; this.subCounter = 0
    }
  }

  /** Return estimated stationary speech-band noise floor in dBFS (`10 * log10(meanNoisePsd)`). */
  getNoiseFloorDb(): number {
    let sum = 0
    let count = 0
    for (let k = this.speechBinStart; k <= this.speechBinEnd; k += 1) {
      sum += this.noisePsd[k]
      count += 1
    }
    const mean = count > 0 ? sum / count : 0
    return 10 * Math.log10(mean > DSP_CONSTANTS.psdFloor ? mean : DSP_CONSTANTS.psdFloor)
  }

  private processStftHop(): void {
    const m = this.hopSize
    const numBins = this.numBins
    const cRe = this.cRe, cIm = this.cIm, win = this.win, inBuf = this.inBuf, outAccum = this.outAccum
    const specRe = this.specRe, specIm = this.specIm, rCos = this.rCos, rSin = this.rSin
    const powerSpec = this.powerSpec, smoothedSpec = this.smoothedSpec, subMins = this.subMins
    const noisePsd = this.noisePsd, speechProb = this.speechProb
    const gPrev = this.gPrev, gammaPrev = this.gammaPrev, gRaw = this.gRaw, gSmooth = this.gSmooth
    const floor = DSP_CONSTANTS.psdFloor
    const smA = DSP_CONSTANTS.periodogramSmooth, smB = 1 - smA
    const localPromThresh = DSP_CONSTANTS.localProminenceThresh
    const minStatBias = DSP_CONSTANTS.minStatBias
    const noiseDownAlpha = DSP_CONSTANTS.noiseDownwardAlpha
    const speechPresThresh = DSP_CONSTANTS.speechPresenceThresh
    const speechPresAttack = DSP_CONSTANTS.speechPresenceAttack
    const speechPresDecay = DSP_CONSTANTS.speechPresenceDecay
    const noiseAlphaSpeech = DSP_CONSTANTS.noiseAlphaSpeech
    const noiseAlphaDiff = DSP_CONSTANTS.noiseAlphaQuiet - noiseAlphaSpeech
    const noiseUpMinAlpha = DSP_CONSTANTS.noiseUpwardMinAlpha
    const ddAlpha = DSP_CONSTANTS.ddAlpha, ddBeta = 1 - ddAlpha
    const wienerGainMin = DSP_CONSTANTS.wienerGainMin
    const gammaPrevCap = DSP_CONSTANTS.gammaPrevCap
    const freqSmoothSide = DSP_CONSTANTS.freqSmoothSide
    const freqSmoothCenter = DSP_CONSTANTS.freqSmoothCenter
    const speechPeakPreserveThresh = DSP_CONSTANTS.speechPeakPreserveThresh

    for (let i = 0; i < m; i += 1) {
      const i2 = i << 1
      cRe[i] = inBuf[i2] * win[i2]
      cIm[i] = inBuf[i2 + 1] * win[i2 + 1]
    }
    complexFftInPlace(cRe, cIm, this.bitRev, this.cCos, this.cSin, m, false)

    const invN2 = this.invN2
    const x0Re = cRe[0], x0Im = cIm[0], s0 = x0Re + x0Im, sm = x0Re - x0Im
    specRe[0] = s0; specIm[0] = 0; specRe[m] = sm; specIm[m] = 0
    const p0 = s0 * s0 * invN2, pm = sm * sm * invN2
    powerSpec[0] = p0; powerSpec[m] = pm
    const prevS0 = smoothedSpec[0], prevSm = smoothedSpec[m]
    smoothedSpec[0] = prevS0 <= floor && p0 > floor ? p0 : smA * prevS0 + smB * p0
    smoothedSpec[m] = prevSm <= floor && pm > floor ? pm : smA * prevSm + smB * pm
    for (let k = 1; k < m; k += 1) {
      const mk = m - k
      const ar = cRe[k], ai = cIm[k], br = cRe[mk], bi = cIm[mk]
      const evRe = 0.5 * (ar + br), evIm = 0.5 * (ai - bi)
      const odRe = 0.5 * (ai + bi), odIm = -0.5 * (ar - br)
      const wr = rCos[k], wi = rSin[k]
      const re = evRe + wr * odRe - wi * odIm
      const im = evIm + wr * odIm + wi * odRe
      specRe[k] = re; specIm[k] = im
      const p = (re * re + im * im) * invN2
      powerSpec[k] = p
      const prevS = smoothedSpec[k]
      smoothedSpec[k] = prevS <= floor && p > floor ? p : smA * prevS + smB * p
    }

    const subBase = this.subIdx * numBins
    const trackMin = this.hopCount >= 6
    this.hopCount += 1

    const m1 = numBins, m2 = numBins << 1, m3 = m1 + m2
    for (let k = 0; k < numBins; k += 1) {
      const p = powerSpec[k], s = smoothedSpec[k]
      let isLocalProminent = false
      let localCap = s
      if (k >= 3 && k + 3 < numBins) {
        let leftMin = smoothedSpec[k - 3]
        if (k >= 4) { const v = smoothedSpec[k - 4]; if (v < leftMin) leftMin = v }
        let rightMin = smoothedSpec[k + 3]
        if (k + 4 < numBins) { const v = smoothedSpec[k + 4]; if (v < rightMin) rightMin = v }
        const twoSidedBase = leftMin > rightMin ? leftMin : rightMin
        const valleyFloor = twoSidedBase > floor ? twoSidedBase : floor
        isLocalProminent = s / valleyFloor > localPromThresh
        localCap = valleyFloor * 2.5
      }
      const cappedS = s < localCap ? s : localCap
      if (trackMin && s > floor && !isLocalProminent && s < subMins[subBase + k]) {
        subMins[subBase + k] = s
      }

      const a = subMins[k], b = subMins[m1 + k]
      const c = subMins[m2 + k], d = subMins[m3 + k]
      const ab = a < b ? a : b, cd = c < d ? c : d
      const pMin = ab < cd ? ab : cd
      const effMin = pMin < 1e20 ? pMin * minStatBias : cappedS

      let nPsd = noisePsd[k]
      if (nPsd <= floor && s > floor) nPsd = cappedS
      else if (s < nPsd && !isLocalProminent) nPsd += noiseDownAlpha * (s - nPsd)
      else if (!isLocalProminent) {
        const srRatio = s / (effMin > floor ? effMin : floor)
        const isSpeechBin = srRatio > speechPresThresh
        const prob = isSpeechBin
          ? speechPresAttack * speechProb[k] + (1 - speechPresAttack)
          : speechPresDecay * speechProb[k]
        speechProb[k] = prob
        const alphaN = noiseAlphaSpeech + (1 - prob) * noiseAlphaDiff
        nPsd += alphaN * (s - nPsd)
        if (effMin > nPsd && prob < 0.4) nPsd += noiseUpMinAlpha * (effMin - nPsd)
      }
      noisePsd[k] = nPsd

      const gamma = p / (nPsd > floor ? nPsd : floor)
      const gp = gPrev[k], gmp = gammaPrev[k]
      const excess = gamma > 1 ? gamma - 1 : 0
      const xi = ddAlpha * (gp * gp * gmp) + ddBeta * excess
      const wGain = xi / (1 + xi)
      gRaw[k] = wGain > wienerGainMin ? wGain : wienerGainMin
      gammaPrev[k] = gamma < gammaPrevCap ? gamma : gammaPrevCap
    }

    let speechBandEnergy = 0, totalEnergy = 0, top1 = 0, top2 = 0, top3 = 0
    const sStart = this.speechBinStart, sEnd = this.speechBinEnd
    for (let k = 0; k < numBins; k += 1) {
      const left = gRaw[k > 0 ? k - 1 : 0], center = gRaw[k]
      const right = gRaw[k + 1 < numBins ? k + 1 : numBins - 1]
      const tapSmoothed = freqSmoothSide * left + freqSmoothCenter * center + freqSmoothSide * right
      const peakFloor = center * 0.95
      const smoothed = center > speechPeakPreserveThresh && peakFloor > tapSmoothed
        ? peakFloor : tapSmoothed
      gSmooth[k] = smoothed
      gPrev[k] = smoothed
      const outP = smoothed * smoothed * powerSpec[k]
      if (k >= 1) totalEnergy += outP
      if (k >= sStart && k <= sEnd) {
        speechBandEnergy += outP
        const nVal = noisePsd[k]
        const snrBin = smoothedSpec[k] / (nVal > floor ? nVal : floor)
        if (snrBin >= top1) { top3 = top2; top2 = top1; top1 = snrBin }
        else if (snrBin >= top2) { top3 = top2; top2 = snrBin }
        else if (snrBin >= top3) top3 = snrBin
      }
    }
    this.lastSpeechRatio = totalEnergy > 1e-12 ? speechBandEnergy / totalEnergy : 0
    const top3MeanSnr = (top1 + top2 + top3) / 3

    const y0 = specRe[0] * gSmooth[0], ym = specRe[m] * gSmooth[m]
    cRe[0] = 0.5 * (y0 + ym)
    cIm[0] = 0.5 * (y0 - ym)
    for (let k = 1; k < m; k += 1) {
      const mk = m - k, gK = gSmooth[k], gMk = gSmooth[mk]
      const xkRe = specRe[k] * gK, xkIm = specIm[k] * gK
      const xmkRe = specRe[mk] * gMk, xmkIm = -specIm[mk] * gMk
      const evRe = 0.5 * (xkRe + xmkRe), evIm = 0.5 * (xkIm + xmkIm)
      const diffRe = 0.5 * (xkRe - xmkRe), diffIm = 0.5 * (xkIm - xmkIm)
      const wr = rCos[k], wi = -rSin[k]
      const odRe = wr * diffRe - wi * diffIm, odIm = wr * diffIm + wi * diffRe
      cRe[k] = evRe - odIm
      cIm[k] = evIm + odRe
    }
    complexFftInPlace(cRe, cIm, this.bitRev, this.cCos, this.cSin, m, true)

    outAccum.copyWithin(0, m)
    outAccum.fill(0, m)
    let hopEnergy = 0
    for (let i = 0; i < m; i += 1) {
      const i2 = i << 1
      const v0 = outAccum[i2] + cRe[i] * win[i2]
      const v1 = outAccum[i2 + 1] + cIm[i] * win[i2 + 1]
      outAccum[i2] = v0
      outAccum[i2 + 1] = v1
      if (i2 < m) hopEnergy += v0 * v0 + v1 * v1
    }
    const hopRms = Math.sqrt(hopEnergy / m)
    const isCandidateSpeechHop = this.hopTransientHits === 0
      && hopRms >= DSP_CONSTANTS.gateRmsThreshold
      && this.lastSpeechRatio >= DSP_CONSTANTS.gateSpeechRatioThreshold
      && top3MeanSnr >= DSP_CONSTANTS.gateTop3SnrMin
    this.hopTransientHits = 0
    if (isCandidateSpeechHop) {
      this.speechConfirmHops += 1
      if (this.speechConfirmHops >= this.confirmHopsRequired) {
        this.hangoverRemaining = this.hangoverLimitSamples
      }
    } else {
      this.speechConfirmHops = 0
      if (this.hangoverRemaining > 0) {
        this.hangoverRemaining = this.hangoverRemaining > m ? this.hangoverRemaining - m : 0
      }
    }

    this.subCounter += 1
    if (this.subCounter >= this.subWinFrames) {
      this.subCounter = 0
      this.subIdx = (this.subIdx + 1) % DSP_CONSTANTS.minStatSubWindows
      const base = this.subIdx * numBins
      for (let k = 0; k < numBins; k += 1) {
        const s = smoothedSpec[k]
        subMins[base + k] = s > floor ? s : Infinity
      }
    }
    inBuf.copyWithin(0, m)
    this.hopPos = 0
  }

  /**
   * Process one audio frame through all 4 DSP stages with zero heap allocations.
   * When `output` is omitted, processes into an internal buffer and returns frame telemetry.
   */
  processFrame(input: Float32Array, output?: Float32Array): VoiceDspFrameStats {
    const len = input.length, h = this.hopSize
    const b0 = this.b0, b1 = this.b1, b2 = this.b2, a1 = this.a1, a2 = this.a2
    const alphaFast = this.alphaFast, alphaSlow = this.alphaSlow, maxBurst = this.maxBurstSamples
    const attackAlpha = this.attackAlpha, releaseAlpha = this.releaseAlpha
    const inBuf = this.inBuf, outAccum = this.outAccum
    const trRatioThresh = DSP_CONSTANTS.transientRatioThresh
    const trMinThresh = DSP_CONSTANTS.transientMinThresh
    const trClampRatio = DSP_CONSTANTS.transientClampRatio
    const trMinClamp = DSP_CONSTANTS.transientMinClamp
    const trMinEnvFloor = DSP_CONSTANTS.transientMinEnvFloor
    let z1 = this.hpfZ1, z2 = this.hpfZ2
    let envFast = this.envFast, envSlow = this.envSlow, burst = this.burstSamples
    let transientHits = this.hopTransientHits, hopPos = this.hopPos
    let gateGain = this.gateGain
    let outSqSum = 0

    let targetGate = this.hangoverRemaining > 0 ? 1 : 0
    let gateCoeff = targetGate > gateGain ? attackAlpha : releaseAlpha

    for (let i = 0; i < len; i += 1) {
      const rawX = input[i]
      const x = rawX >= -1e6 && rawX <= 1e6 ? rawX : 0
      const hp = b0 * x + z1
      const nz1 = b1 * x - a1 * hp + z2
      const nz2 = b2 * x - a2 * hp
      z1 = nz1 > -1e-15 && nz1 < 1e-15 ? 0 : nz1
      z2 = nz2 > -1e-15 && nz2 < 1e-15 ? 0 : nz2

      const absHp = hp < 0 ? -hp : hp
      envFast += alphaFast * (absHp - envFast)
      const ratioThresh = trRatioThresh * envSlow
      const spikeThresh = ratioThresh > trMinThresh ? ratioThresh : trMinThresh
      let stage2 = hp
      if (this.hangoverRemaining === 0 && envFast > spikeThresh) {
        burst += 1
        if (burst <= maxBurst) {
          const ratioClamp = trClampRatio * envSlow
          const clampMag = ratioClamp > trMinClamp ? ratioClamp : trMinClamp
          if (absHp > clampMag) {
            stage2 = hp >= 0 ? clampMag : -clampMag
            transientHits += 1
          }
          const capped = absHp < spikeThresh ? absHp : spikeThresh
          const slowDrive = capped > trMinEnvFloor ? capped : trMinEnvFloor
          envSlow += alphaSlow * (slowDrive - envSlow)
        } else {
          const slowDrive = absHp > trMinEnvFloor ? absHp : trMinEnvFloor
          envSlow += alphaSlow * (slowDrive - envSlow)
        }
      } else {
        burst = 0
        const slowDrive = absHp > trMinEnvFloor ? absHp : trMinEnvFloor
        envSlow += alphaSlow * (slowDrive - envSlow)
      }

      const stftOut = outAccum[hopPos]
      inBuf[h + hopPos] = stage2
      hopPos += 1
      if (hopPos >= h) {
        this.hopTransientHits = transientHits
        this.processStftHop()
        transientHits = 0
        hopPos = 0
        targetGate = this.hangoverRemaining > 0 ? 1 : 0
        gateCoeff = targetGate > gateGain ? attackAlpha : releaseAlpha
      }

      gateGain += (targetGate - gateGain) * gateCoeff
      const effectiveGate = DSP_CONSTANTS.gateFloor + (1 - DSP_CONSTANTS.gateFloor) * gateGain
      const rawOut = stftOut * effectiveGate
      const finalSample = rawOut > 1 ? 1 : rawOut < -1 ? -1 : rawOut >= -1 ? rawOut : 0
      if (output !== undefined) output[i] = finalSample
      outSqSum += finalSample * finalSample
    }

    this.hpfZ1 = z1; this.hpfZ2 = z2
    this.envFast = envFast; this.envSlow = envSlow; this.burstSamples = burst
    this.hopTransientHits = transientHits; this.hopPos = hopPos
    this.gateGain = gateGain

    return {
      rms: len > 0 ? Math.sqrt(outSqSum / len) : 0,
      speechEnergyRatio: this.lastSpeechRatio,
      gateGain: gateGain < 0.001 && this.hangoverRemaining === 0 ? 0 : gateGain,
    }
  }

  /**
   * Process an arbitrary-length Float32 chunk and return a newly allocated denoised buffer.
   * Delegates sample math directly to {@link processFrame}.
   */
  processChunk(samples: Float32Array): Float32Array {
    const out = new Float32Array(samples.length)
    this.processFrame(samples, out)
    return out
  }
}
