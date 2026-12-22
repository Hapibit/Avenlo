/**
 * Shared software DSP constants and self-contained WebAudio AudioWorklet kernel generators
 * for WebSocket PCM16 capture and WebRTC microphone uplink denoising.
 * @module @deepseek-ai/dsh-avenlo-voice/src/client/audio-dsp-worklet
 */

/** AudioWorkletProcessor registration name for WebRTC microphone uplink denoising. */
export const WEBRTC_DENOISE_PROCESSOR = 'avenlo-voice-webrtc-denoise'

/** Shared mathematical tuning constants used by both {@link VoiceSoftwareDenoiser} and AudioWorklets. */
export const DSP_CONSTANTS = {
  hpfCutoffHz: 85,
  transientFastTauSec: 0.0015,
  transientSlowTauSec: 0.035,
  transientMinEnvFloor: 1e-4,
  transientMinThresh: 0.012,
  transientRatioThresh: 4.8,
  transientMaxBurstSec: 0.012,
  transientClampRatio: 1.3,
  transientMinClamp: 0.005,
  periodogramSmooth: 0.7,
  minStatWindowSec: 2.8,
  minStatSubWindows: 4,
  minStatBias: 1.65,
  localProminenceThresh: 4.5,
  speechPresenceThresh: 2.8,
  speechPresenceAttack: 0.5,
  speechPresenceDecay: 0.85,
  noiseAlphaQuiet: 0.15,
  noiseAlphaSpeech: 0.002,
  noiseDownwardAlpha: 0.25,
  noiseUpwardMinAlpha: 0.25,
  ddAlpha: 0.96,
  wienerGainMin: 0.09,
  gammaPrevCap: 1_000,
  freqSmoothSide: 0.2,
  freqSmoothCenter: 0.6,
  speechPeakPreserveThresh: 0.45,
  speechBandLowHz: 300,
  speechBandHighHz: 3_400,
  gateRmsThreshold: 0.0055,
  gateSpeechRatioThreshold: 0.28,
  gateTop3SnrMin: 2.2,
  gateConfirmSec: 0.016,
  gateHangoverSec: 0.32,
  gateAttackTauSec: 0.005,
  gateReleaseTauSec: 0.04,
  gateFloor: 0.3,
  psdFloor: 1e-10,
} as const

/**
 * Emit self-contained pure JavaScript DSP kernel source embedded into both WebSocket PCM16
 * and WebRTC AudioWorklet processors. Uses identical mathematical constants and 4-stage logic
 * as {@link VoiceSoftwareDenoiser}.
 */
export function buildVoiceDspKernelSource(): string {
  const c = DSP_CONSTANTS
  return `
function createVoiceDspKernel(rawSampleRate) {
  const sr = Number.isFinite(rawSampleRate) && rawSampleRate >= 1000 ? rawSampleRate : 16000
  const n = sr <= 24000 ? 256 : (sr <= 56000 ? 512 : 1024), m = n >> 1, q = m >> 1, numBins = m + 1
  const invN2 = 1 / (n * n), binHz = sr / n
  const speechBinStart = Math.max(1, Math.floor(${c.speechBandLowHz} / binHz))
  const speechBinEnd = Math.min(numBins - 1, Math.ceil(${c.speechBandHighHz} / binHz))
  const omega0 = (2 * Math.PI * ${c.hpfCutoffHz}) / sr, cosW = Math.cos(omega0), sinW = Math.sin(omega0)
  const invA0 = 1 / (1 + sinW / Math.SQRT2), b0 = ((1 + cosW) * 0.5) * invA0, b1 = -(1 + cosW) * invA0, b2 = b0
  const a1 = (-2 * cosW) * invA0, a2 = (1 - sinW / Math.SQRT2) * invA0
  const alphaFast = 1 - Math.exp(-1 / (${c.transientFastTauSec} * sr))
  const alphaSlow = 1 - Math.exp(-1 / (${c.transientSlowTauSec} * sr))
  const maxBurstSamples = Math.max(1, Math.round(${c.transientMaxBurstSec} * sr))
  const win = new Float32Array(n), bitRev = new Uint16Array(m)
  for (let i = 0; i < n; i += 1) win[i] = Math.sin((Math.PI * (i + 0.5)) / n)
  let bits = 0
  while ((1 << bits) < m) bits += 1
  for (let i = 0; i < m; i += 1) {
    let rev = 0
    for (let b = 0; b < bits; b += 1) if ((i & (1 << b)) !== 0) rev |= 1 << (bits - 1 - b)
    bitRev[i] = rev
  }
  const cCos = new Float32Array(q), cSin = new Float32Array(q), rCos = new Float32Array(m), rSin = new Float32Array(m)
  for (let i = 0; i < q; i += 1) { const a = (-2 * Math.PI * i) / m; cCos[i] = Math.cos(a); cSin[i] = Math.sin(a) }
  for (let i = 0; i < m; i += 1) { const a = (-2 * Math.PI * i) / n; rCos[i] = Math.cos(a); rSin[i] = Math.sin(a) }
  const inBuf = new Float32Array(n), outAccum = new Float32Array(n), cRe = new Float32Array(m), cIm = new Float32Array(m)
  const specRe = new Float32Array(numBins), specIm = new Float32Array(numBins), powerSpec = new Float32Array(numBins)
  const smoothedSpec = new Float32Array(numBins), noisePsd = new Float32Array(numBins), speechProb = new Float32Array(numBins)
  const gPrev = new Float32Array(numBins), gammaPrev = new Float32Array(numBins), gRaw = new Float32Array(numBins)
  const gSmooth = new Float32Array(numBins), subMins = new Float32Array(${c.minStatSubWindows} * numBins)
  const subWinFrames = Math.max(3, Math.floor(Math.max(12, Math.round((${c.minStatWindowSec} * sr) / m)) / ${c.minStatSubWindows}))
  const confirmHopsRequired = Math.max(3, Math.round((${c.gateConfirmSec} * sr) / m))
  const hangoverLimitSamples = Math.max(1, Math.round(${c.gateHangoverSec} * sr))
  const attackAlpha = 1 - Math.exp(-1 / (${c.gateAttackTauSec} * sr))
  const releaseAlpha = 1 - Math.exp(-1 / (${c.gateReleaseTauSec} * sr))
  let hpfZ1 = 0, hpfZ2 = 0, envFast = 0, envSlow = ${c.transientMinEnvFloor}, burstSamples = 0, hopTransientHits = 0
  let hopPos = 0, hopCount = 0, subIdx = 0, subCounter = 0, speechConfirmHops = 0, hangoverRemaining = 0, gateGain = 0

  function complexFft(inverse) {
    for (let i = 0; i < m; i += 1) {
      const j = bitRev[i]
      if (i < j) { const tr = cRe[i], ti = cIm[i]; cRe[i] = cRe[j]; cIm[i] = cIm[j]; cRe[j] = tr; cIm[j] = ti }
    }
    for (let i = 0; i < m; i += 4) {
      const a0r = cRe[i], a0i = cIm[i], a1r = cRe[i + 1], a1i = cIm[i + 1]
      const a2r = cRe[i + 2], a2i = cIm[i + 2], a3r = cRe[i + 3], a3i = cIm[i + 3]
      const b0r = a0r + a1r, b0i = a0i + a1i, b1r = a0r - a1r, b1i = a0i - a1i
      const b2r = a2r + a3r, b2i = a2i + a3i, b3r = a2r - a3r, b3i = a2i - a3i
      const r3r = inverse ? -b3i : b3i, r3i = inverse ? b3r : -b3r
      cRe[i] = b0r + b2r; cIm[i] = b0i + b2i; cRe[i + 2] = b0r - b2r; cIm[i + 2] = b0i - b2i
      cRe[i + 1] = b1r + r3r; cIm[i + 1] = b1i + r3i; cRe[i + 3] = b1r - r3r; cIm[i + 3] = b1i - r3i
    }
    const dir = inverse ? -1 : 1
    for (let size = 8; size <= m; size <<= 1) {
      const half = size >> 1, step = m / size
      for (let start = 0; start < m; start += size) {
        let twIdx = 0
        for (let k = 0; k < half; k += 1) {
          const wr = cCos[twIdx], wi = dir * cSin[twIdx], evenIdx = start + k, oddIdx = evenIdx + half
          const or = cRe[oddIdx], oi = cIm[oddIdx], tr = wr * or - wi * oi, ti = wr * oi + wi * or
          cRe[oddIdx] = cRe[evenIdx] - tr; cIm[oddIdx] = cIm[evenIdx] - ti
          cRe[evenIdx] += tr; cIm[evenIdx] += ti; twIdx += step
        }
      }
    }
    if (inverse) { const invM = 1 / m; for (let i = 0; i < m; i += 1) { cRe[i] *= invM; cIm[i] *= invM } }
  }

  function processStftHop() {
    for (let i = 0; i < m; i += 1) { const i2 = i << 1; cRe[i] = inBuf[i2] * win[i2]; cIm[i] = inBuf[i2 + 1] * win[i2 + 1] }
    complexFft(false)
    const floor = ${c.psdFloor}, subBase = subIdx * numBins, trackMin = hopCount >= 6
    hopCount += 1
    const x0Re = cRe[0], x0Im = cIm[0], s0 = x0Re + x0Im, sm = x0Re - x0Im
    specRe[0] = s0; specIm[0] = 0; specRe[m] = sm; specIm[m] = 0
    const p0 = s0 * s0 * invN2, pm = sm * sm * invN2
    powerSpec[0] = p0; powerSpec[m] = pm
    const prevS0 = smoothedSpec[0], prevSm = smoothedSpec[m]
    smoothedSpec[0] = prevS0 <= floor && p0 > floor ? p0 : ${c.periodogramSmooth} * prevS0 + ${1 - c.periodogramSmooth} * p0
    smoothedSpec[m] = prevSm <= floor && pm > floor ? pm : ${c.periodogramSmooth} * prevSm + ${1 - c.periodogramSmooth} * pm
    for (let k = 1; k < m; k += 1) {
      const mk = m - k, ar = cRe[k], ai = cIm[k], br = cRe[mk], bi = cIm[mk]
      const evRe = 0.5 * (ar + br), evIm = 0.5 * (ai - bi), odRe = 0.5 * (ai + bi), odIm = -0.5 * (ar - br)
      const re = evRe + rCos[k] * odRe - rSin[k] * odIm, im = evIm + rCos[k] * odIm + rSin[k] * odRe
      specRe[k] = re; specIm[k] = im
      const p = (re * re + im * im) * invN2
      powerSpec[k] = p
      const prevS = smoothedSpec[k]
      smoothedSpec[k] = prevS <= floor && p > floor ? p : ${c.periodogramSmooth} * prevS + ${1 - c.periodogramSmooth} * p
    }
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
        isLocalProminent = s / valleyFloor > ${c.localProminenceThresh}
        localCap = valleyFloor * 2.5
      }
      const cappedS = s < localCap ? s : localCap
      if (trackMin && s > floor && !isLocalProminent && s < subMins[subBase + k]) subMins[subBase + k] = s
      const a = subMins[k], b = subMins[m1 + k], cc = subMins[m2 + k], d = subMins[m3 + k]
      const ab = a < b ? a : b, cd = cc < d ? cc : d, pMin = ab < cd ? ab : cd
      const effMin = pMin < 1e20 ? pMin * ${c.minStatBias} : cappedS
      let nPsd = noisePsd[k]
      if (nPsd <= floor && s > floor) nPsd = cappedS
      else if (s < nPsd && !isLocalProminent) nPsd += ${c.noiseDownwardAlpha} * (s - nPsd)
      else if (!isLocalProminent) {
        const srRatio = s / (effMin > floor ? effMin : floor)
        const isSpeechBin = srRatio > ${c.speechPresenceThresh}
        const prob = isSpeechBin
          ? ${c.speechPresenceAttack} * speechProb[k] + ${1 - c.speechPresenceAttack}
          : ${c.speechPresenceDecay} * speechProb[k]
        speechProb[k] = prob
        nPsd += (${c.noiseAlphaSpeech} + (1 - prob) * ${c.noiseAlphaQuiet - c.noiseAlphaSpeech}) * (s - nPsd)
        if (effMin > nPsd && prob < 0.4) nPsd += ${c.noiseUpwardMinAlpha} * (effMin - nPsd)
      }
      noisePsd[k] = nPsd
      const gamma = p / (nPsd > floor ? nPsd : floor)
      const excess = gamma > 1 ? gamma - 1 : 0
      const xi = ${c.ddAlpha} * (gPrev[k] * gPrev[k] * gammaPrev[k]) + ${1 - c.ddAlpha} * excess
      const wGain = xi / (1 + xi)
      gRaw[k] = wGain > ${c.wienerGainMin} ? wGain : ${c.wienerGainMin}
      gammaPrev[k] = gamma < ${c.gammaPrevCap} ? gamma : ${c.gammaPrevCap}
    }
    let speechBandEnergy = 0, totalEnergy = 0, top1 = 0, top2 = 0, top3 = 0
    for (let k = 0; k < numBins; k += 1) {
      const l = gRaw[k > 0 ? k - 1 : 0], ct = gRaw[k], r = gRaw[k + 1 < numBins ? k + 1 : numBins - 1]
      const tap = ${c.freqSmoothSide} * l + ${c.freqSmoothCenter} * ct + ${c.freqSmoothSide} * r
      const peakFloor = ct * 0.95
      const sm = ct > ${c.speechPeakPreserveThresh} && peakFloor > tap ? peakFloor : tap
      gSmooth[k] = sm; gPrev[k] = sm
      const outP = sm * sm * powerSpec[k]
      if (k >= 1) totalEnergy += outP
      if (k >= speechBinStart && k <= speechBinEnd) {
        speechBandEnergy += outP
        const nVal = noisePsd[k]
        const snrBin = smoothedSpec[k] / (nVal > floor ? nVal : floor)
        if (snrBin >= top1) { top3 = top2; top2 = top1; top1 = snrBin }
        else if (snrBin >= top2) { top3 = top2; top2 = snrBin }
        else if (snrBin >= top3) top3 = snrBin
      }
    }
    const speechRatio = totalEnergy > 1e-12 ? speechBandEnergy / totalEnergy : 0
    const top3MeanSnr = (top1 + top2 + top3) / 3
    const y0 = specRe[0] * gSmooth[0], ym = specRe[m] * gSmooth[m]
    cRe[0] = 0.5 * (y0 + ym); cIm[0] = 0.5 * (y0 - ym)
    for (let k = 1; k < m; k += 1) {
      const mk = m - k, gK = gSmooth[k], gMk = gSmooth[mk]
      const xkRe = specRe[k] * gK, xkIm = specIm[k] * gK, xmkRe = specRe[mk] * gMk, xmkIm = -specIm[mk] * gMk
      const evRe = 0.5 * (xkRe + xmkRe), evIm = 0.5 * (xkIm + xmkIm)
      const dRe = 0.5 * (xkRe - xmkRe), dIm = 0.5 * (xkIm - xmkIm), wr = rCos[k], wi = -rSin[k]
      cRe[k] = evRe - (wr * dIm + wi * dRe); cIm[k] = evIm + (wr * dRe - wi * dIm)
    }
    complexFft(true)
    outAccum.copyWithin(0, m); outAccum.fill(0, m)
    let hopEnergy = 0
    for (let i = 0; i < m; i += 1) {
      const i2 = i << 1
      const v0 = outAccum[i2] + cRe[i] * win[i2], v1 = outAccum[i2 + 1] + cIm[i] * win[i2 + 1]
      outAccum[i2] = v0; outAccum[i2 + 1] = v1
      if (i2 < m) hopEnergy += v0 * v0 + v1 * v1
    }
    const isCandidateSpeechHop = hopTransientHits === 0
      && Math.sqrt(hopEnergy / m) >= ${c.gateRmsThreshold}
      && speechRatio >= ${c.gateSpeechRatioThreshold}
      && top3MeanSnr >= ${c.gateTop3SnrMin}
    hopTransientHits = 0
    if (isCandidateSpeechHop) {
      speechConfirmHops += 1
      if (speechConfirmHops >= confirmHopsRequired) hangoverRemaining = hangoverLimitSamples
    } else {
      speechConfirmHops = 0
      if (hangoverRemaining > 0) hangoverRemaining = hangoverRemaining > m ? hangoverRemaining - m : 0
    }
    subCounter += 1
    if (subCounter >= subWinFrames) {
      subCounter = 0; subIdx = (subIdx + 1) % ${c.minStatSubWindows}
      const base = subIdx * numBins
      for (let k = 0; k < numBins; k += 1) subMins[base + k] = smoothedSpec[k] > floor ? smoothedSpec[k] : Infinity
    }
    inBuf.copyWithin(0, m); hopPos = 0
  }

  function reset(preserveNoise = false) {
    hpfZ1 = 0; hpfZ2 = 0; envFast = 0; envSlow = ${c.transientMinEnvFloor}; burstSamples = 0; hopTransientHits = 0
    inBuf.fill(0); outAccum.fill(0); cRe.fill(0); cIm.fill(0); specRe.fill(0); specIm.fill(0)
    powerSpec.fill(0); smoothedSpec.fill(0); speechProb.fill(0)
    gPrev.fill(1); gammaPrev.fill(1); gRaw.fill(1); gSmooth.fill(1)
    hopPos = 0; speechConfirmHops = 0; hangoverRemaining = 0; gateGain = 0
    if (!preserveNoise) {
      noisePsd.fill(0); subMins.fill(Infinity); hopCount = 0; subIdx = 0; subCounter = 0
    }
  }

  function process(input, output) {
    const len = input.length
    let targetGate = hangoverRemaining > 0 ? 1 : 0, gateCoeff = targetGate > gateGain ? attackAlpha : releaseAlpha
    for (let i = 0; i < len; i += 1) {
      const rawX = input[i], x = rawX >= -1e6 && rawX <= 1e6 ? rawX : 0
      const hp = b0 * x + hpfZ1, nz1 = b1 * x - a1 * hp + hpfZ2, nz2 = b2 * x - a2 * hp
      hpfZ1 = nz1 > -1e-15 && nz1 < 1e-15 ? 0 : nz1; hpfZ2 = nz2 > -1e-15 && nz2 < 1e-15 ? 0 : nz2
      const absHp = hp < 0 ? -hp : hp
      envFast += alphaFast * (absHp - envFast)
      const ratioThresh = ${c.transientRatioThresh} * envSlow
      const spikeThresh = ratioThresh > ${c.transientMinThresh} ? ratioThresh : ${c.transientMinThresh}
      let stage2 = hp
      if (hangoverRemaining === 0 && envFast > spikeThresh) {
        burstSamples += 1
        if (burstSamples <= maxBurstSamples) {
          const ratioClamp = ${c.transientClampRatio} * envSlow
          const clampMag = ratioClamp > ${c.transientMinClamp} ? ratioClamp : ${c.transientMinClamp}
          if (absHp > clampMag) { stage2 = hp >= 0 ? clampMag : -clampMag; hopTransientHits += 1 }
          const capped = absHp < spikeThresh ? absHp : spikeThresh
          envSlow += alphaSlow * ((capped > ${c.transientMinEnvFloor} ? capped : ${c.transientMinEnvFloor}) - envSlow)
        } else envSlow += alphaSlow * ((absHp > ${c.transientMinEnvFloor} ? absHp : ${c.transientMinEnvFloor}) - envSlow)
      } else {
        burstSamples = 0
        envSlow += alphaSlow * ((absHp > ${c.transientMinEnvFloor} ? absHp : ${c.transientMinEnvFloor}) - envSlow)
      }
      const stftOut = outAccum[hopPos]
      inBuf[m + hopPos] = stage2; hopPos += 1
      if (hopPos >= m) { processStftHop(); targetGate = hangoverRemaining > 0 ? 1 : 0; gateCoeff = targetGate > gateGain ? attackAlpha : releaseAlpha }
      gateGain += (targetGate - gateGain) * gateCoeff
      const rawOut = stftOut * (${c.gateFloor} + (1 - ${c.gateFloor}) * gateGain)
      output[i] = rawOut > 1 ? 1 : rawOut < -1 ? -1 : rawOut >= -1 ? rawOut : 0
    }
  }
  reset(false)
  return { process, reset }
}
`
}

/**
 * Build a standalone WebRTC `AudioWorkletProcessor` script that denoises mono microphone float32
 * audio in-place and emits denoised float32 audio directly to `MediaStreamAudioDestinationNode`.
 * @param processorName - Processor name passed to `registerProcessor`.
 * @returns Valid JavaScript AudioWorklet module source string.
 */
export function buildWebRtcDenoiseWorkletSource(processorName = WEBRTC_DENOISE_PROCESSOR): string {
  return `${buildVoiceDspKernelSource()}
class WebRtcDenoiseProcessor extends AudioWorkletProcessor {
  constructor() {
    super()
    this.dsp = createVoiceDspKernel(sampleRate)
    this.port.onmessage = ({ data }) => {
      if (!Number.isSafeInteger(data?.resetEpoch)) return
      this.dsp.reset(true)
      this.port.postMessage(data.resetEpoch)
    }
  }

  process(inputs, outputs) {
    const input = inputs[0] && inputs[0][0]
    const outChannels = outputs[0]
    if (!outChannels || outChannels.length === 0) return true
    const primaryOut = outChannels[0]
    if (!primaryOut || primaryOut.length === 0) return true
    if (!input || input.length === 0) {
      for (let ch = 0; ch < outChannels.length; ch += 1) outChannels[ch].fill(0)
      return true
    }
    this.dsp.process(input, primaryOut)
    for (let ch = 1; ch < outChannels.length; ch += 1) outChannels[ch].set(primaryOut)
    return true
  }
}

registerProcessor('${processorName}', WebRtcDenoiseProcessor)
`
}
