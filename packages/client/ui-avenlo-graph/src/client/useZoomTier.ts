/** Semantic zoom, three tiers with hysteresis at both boundaries (ThoughtDAG use-map-mode.ts:16-32). */
import { useRef } from 'react'
import { useStore } from '@xyflow/react'

/**
 * work  (zoom >= 0.55)  — full cards and edge labels: read content even in split-pane zoom.
 * map   (~0.25 – 0.55)  — plaques: read what each step yielded.
 * glyph (zoom <= ~0.22) — one seal per node: read the shape of the thought.
 *
 * Dual thresholds keep a boundary from flapping while preserving labels across
 * typical 55%–100% side-by-side overview scales.
 */
export type ZoomTier = 'work' | 'map' | 'glyph'

/**
 * Select the active graph label tier from the current viewport scale.
 * @returns The display tier after applying the zoom thresholds and hysteresis.
 */
export function useZoomTier(): ZoomTier {
  const ref = useRef<ZoomTier>('work')
  return useStore((s) => {
    const z = s.transform[2]
    const cur = ref.current
    if (cur === 'work') {
      if (z <= 0.48) ref.current = z <= 0.22 ? 'glyph' : 'map'
    } else if (cur === 'map') {
      if (z >= 0.55) ref.current = 'work'
      else if (z <= 0.22) ref.current = 'glyph'
    } else {
      if (z >= 0.55) ref.current = 'work'
      else if (z >= 0.28) ref.current = 'map'
    }
    return ref.current
  })
}
