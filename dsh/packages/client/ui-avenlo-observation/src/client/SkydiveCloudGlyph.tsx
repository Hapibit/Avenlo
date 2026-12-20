import { useEffect, useId, useRef, type JSX } from 'react'
import { mountVoiceCloud } from '@deepseek-ai/dsh-client-ui-primitives'

const DOCKED_POINTER = 'M17.4 15.4c-1.5-.7-2.8.6-2.1 2.1l6.9 14a1.4 1.4 0 0 0 2.6-.2l1.6-5 5-1.6a1.4 1.4 0 0 0 .2-2.6z'

/** The canvas changes shape independently of the pointer and the drag target. */
export function VoiceCloud({ phase, level }: { readonly phase: string; readonly level: number }): JSX.Element {
  const canvas = useRef<HTMLCanvasElement>(null)
  const cloud = useRef<ReturnType<typeof mountVoiceCloud>>(undefined)
  useEffect(() => {
    if (!canvas.current) return
    const renderer = mountVoiceCloud(canvas.current)
    cloud.current = renderer
    return () => { renderer?.dispose(); cloud.current = undefined }
  }, [])
  useEffect(() => { cloud.current?.update(phase, level) }, [phase, level])

  return <>
    <canvas ref={canvas} width="96" height="96" />
    <svg viewBox="0 0 48 48" width="48" height="48" aria-hidden="true">
      <path fill="var(--dsw-static-blue-950)" d={DOCKED_POINTER} />
    </svg>
  </>
}

/** Static sidebar emblem. Only the floating controller needs an animation clock. */
export function SkydiveCloudGlyph({ active }: { readonly active: boolean }): JSX.Element {
  const id = useId()
  const maskId = `skydive-cloud-cutout-${id}`
  const gradId = `skydive-cloud-grad-${id}`
  return (
    <svg viewBox="0 0 24 24" width="21" height="21" aria-hidden="true">
      <defs>
        <linearGradient id={gradId} x1="0%" y1="0%" x2="100%" y2="100%">
          <stop offset="0%" stopColor="var(--dsw-static-blue-400)" />
          <stop offset="100%" stopColor="var(--dsw-static-blue-600)" />
        </linearGradient>
        <mask id={maskId}>
          <rect x="0" y="0" width="24" height="24" fill="white" />
          <path d="M9.2 8.0 16.4 11.4c.58.28.5 1.12-.12 1.3l-2.6.76-.76 2.6c-.18.62-1.02.7-1.3.12L8.0 9.18c-.26-.54.3-1.44 1.2-1.18Z" fill="black" />
        </mask>
      </defs>
      <g fill={active ? `url(#${gradId})` : 'currentColor'} mask={`url(#${maskId})`}>
        <circle cx="12" cy="12" r="5.8" />
        <circle cx="18.3" cy="12" r="3.1" />
        <circle cx="16.45" cy="16.45" r="3.1" />
        <circle cx="12" cy="18.3" r="3.1" />
        <circle cx="7.55" cy="16.45" r="3.1" />
        <circle cx="5.7" cy="12" r="3.1" />
        <circle cx="7.55" cy="7.55" r="3.1" />
        <circle cx="12" cy="5.7" r="3.1" />
        <circle cx="16.45" cy="7.55" r="3.1" />
      </g>
    </svg>
  )
}
