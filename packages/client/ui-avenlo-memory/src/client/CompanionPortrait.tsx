import { useEffect, useState } from 'react'
import type { CompanionHumanActions } from './types.ts'
import css from './CompanionLifeHero.module.css'

/** A silent, non-interactive preview of the current pet. No fallback avatar or blank frame. */
export function CompanionPortrait({ read }: { read: NonNullable<CompanionHumanActions['readCompanionClip']> }) {
  const [source, setSource] = useState<{ url: string; padded: boolean }>()
  const [ready, setReady] = useState(false)

  useEffect(() => {
    const controller = new AbortController()
    let url: string | undefined
    setReady(false)
    setSource(undefined)
    void read(controller.signal).then((clip) => {
      if (controller.signal.aborted || !clip) return
      const bytes = Uint8Array.from(atob(clip.dataBase64), char => char.charCodeAt(0))
      url = URL.createObjectURL(new Blob([bytes], { type: 'video/webm' }))
      setSource({ url, padded: clip.padded })
    }).catch((error: unknown) => {
      if (controller.signal.aborted) return
      console.warn('[avenlo-memory] companion portrait unavailable:', error instanceof Error ? error.message : String(error))
      setSource(undefined)
    })
    return () => {
      controller.abort()
      if (url !== undefined) URL.revokeObjectURL(url)
    }
  }, [read])

  if (!source) return null
  return (
    <video
      className={css.portrait} key={source.url} src={source.url} data-padded={source.padded} aria-hidden="true"
      autoPlay={typeof window.matchMedia !== 'function' || !window.matchMedia('(prefers-reduced-motion: reduce)').matches}
      playsInline muted loop disablePictureInPicture preload="auto" data-ready={ready}
      onLoadedData={() => { setReady(true) }} onError={() => { setReady(false) }}
    />
  )
}
