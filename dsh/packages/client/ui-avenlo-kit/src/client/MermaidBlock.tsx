import { useEffect, useId, useMemo, useState, type ReactNode } from 'react'
import css from './MermaidBlock.module.css'

const MAX_SOURCE_LENGTH = 20_000
const MAX_SOURCE_LINES = 300
const MAX_SVG_LENGTH = 1_000_000
const SVG_NAMESPACE = 'http://www.w3.org/2000/svg'
const DISALLOWED_ELEMENTS = new Set([
  'a', 'animate', 'animatemotion', 'animatetransform', 'audio', 'discard', 'feimage', 'foreignobject',
  'iframe', 'image', 'script', 'set', 'use', 'video',
])

/** Localized accessibility and error notices for {@link MermaidBlock}. */
export interface MermaidLabels {
  imageAlt: string
  invalidSource: string
  unsafeSource: string
  loadError?: string | undefined
}

/** Props for {@link MermaidBlock}. */
export interface MermaidBlockProps {
  source: string
  labels: MermaidLabels
  fallback: ReactNode
}

type DiagramResult =
  | { kind: 'image'; url: string; revoke: () => void }
  | { kind: 'invalid' | 'unsafe' | 'load-error' }

type MermaidEngine = typeof import('mermaid').default

const initializedEngines = new WeakSet<MermaidEngine>()

let pendingEngine: Promise<MermaidEngine> | undefined

function loadMermaidEngine(): Promise<MermaidEngine> {
  if (pendingEngine !== undefined) return pendingEngine
  pendingEngine = import('mermaid')
    .then(({ default: engine }) => engine)
    .catch((error: unknown) => {
      pendingEngine = undefined
      throw error
    })
  return pendingEngine
}

function ensureMermaidInitialized(engine: MermaidEngine): void {
  if (initializedEngines.has(engine)) return
  engine.initialize({
    startOnLoad: false,
    securityLevel: 'strict',
    suppressErrorRendering: true,
    htmlLabels: false,
    theme: 'neutral',
    maxTextSize: MAX_SOURCE_LENGTH,
    maxEdges: 150,
  })
  initializedEngines.add(engine)
}

function hasUnsupportedSource(source: string): boolean {
  if (source.length > MAX_SOURCE_LENGTH || source.split(/\r\n|\r|\n/u, MAX_SOURCE_LINES + 1).length > MAX_SOURCE_LINES) return true
  return /^(?:\uFEFF)?\s*---\s*$/mu.test(source)
    || /%%\s*\{|@\{|@import|url\s*\(|\\|&#|#(?:[0-9]+|x[0-9a-f]+);/iu.test(source)
    || /&(?!(?:amp|nbsp);)[a-z][a-z0-9]*;|#(?!(?:[0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8});)[a-z][a-z0-9]*;/iu.test(source)
    || /[<](?:[!?]|\/?\s*[A-Za-z])/u.test(source)
    || /(?:^|[;\r\n])\s*(?:click|link|links)\s/iu.test(source)
    || /(?:^|[;\r\n])\s*(?:style|classDef|linkStyle)\b[^\r\n]*\/\*/iu.test(source)
    || /\b(?:https?|ftp|data|blob|file|javascript|vbscript|mailto)\s*:|\/\//iu.test(source)
}

function isFragment(value: string): boolean {
  return /^#[\w:.-]+$/u.test(value.trim())
}

function hasExternalCss(value: string): boolean {
  if (/[@]import|\\|image-set\s*\(|(?<!\w)src\s*\(/iu.test(value)) return true
  if (/url\s*\((?![^)]*\))/iu.test(value)) return true
  const references = value.matchAll(/url\s*\(([^)]*)\)/giu)
  for (const [, reference] of references) {
    if (!isFragment((reference ?? '').trim().replace(/^['"]|['"]$/gu, ''))) return true
  }
  return false
}

function isSafeImage(svg: string): boolean {
  if (svg.length > MAX_SVG_LENGTH || /<!doctype|<\?/iu.test(svg)) return false
  const document = new DOMParser().parseFromString(svg, 'image/svg+xml')
  const root = document.documentElement
  if (root.localName !== 'svg' || root.namespaceURI !== SVG_NAMESPACE || root.querySelector('parsererror') !== null) return false
  for (const element of [root, ...root.querySelectorAll('*')]) {
    if (element.namespaceURI !== SVG_NAMESPACE || DISALLOWED_ELEMENTS.has(element.localName.toLowerCase())) return false
    if (element.localName.toLowerCase() === 'style' && hasExternalCss(element.textContent)) return false
    for (const attribute of element.attributes) {
      const name = attribute.localName.toLowerCase()
      if (name.startsWith('on') || name === 'src' || name === 'base') return false
      if (name === 'href' && !isFragment(attribute.value)) return false
      if (hasExternalCss(attribute.value)) return false
    }
  }
  return true
}

function resolveNoticeLabel(kind: Exclude<DiagramResult['kind'], 'image'>, labels: MermaidLabels): string {
  if (kind === 'unsafe') return labels.unsafeSource
  if (kind === 'load-error') return labels.loadError ?? labels.invalidSource
  return labels.invalidSource
}

/**
 * Render one settled, owner-enabled Mermaid fence. The result is an image URL
 * and has no inline SVG DOM or Mermaid interaction bindings.
 * @param props - Authored diagram, localized labels and the original source block.
 * @returns The diagram image, or the source block with an explanation when preview fails.
 */
export function MermaidBlock({ source, labels, fallback }: MermaidBlockProps): ReactNode {
  const id = `dsh-mermaid-${useId().replaceAll(/[^\w-]/gu, '')}`
  const unsafeSource = useMemo(() => hasUnsupportedSource(source), [source])
  const [result, setResult] = useState<{ source: string; diagram: DiagramResult }>()
  useEffect(() => {
    if (unsafeSource) return
    const controller = new AbortController()
    const { signal } = controller
    let imageUrl: string | undefined
    const revokeImageUrl = (): void => {
      if (imageUrl === undefined) return
      const url = imageUrl
      imageUrl = undefined
      URL.revokeObjectURL(url)
    }
    const publish = (diagram: DiagramResult): void => {
      if (!signal.aborted) setResult({ source, diagram })
    }
    void loadMermaidEngine().then(
      (engine) => {
        if (signal.aborted) return
        return Promise.resolve()
          .then(() => {
            ensureMermaidInitialized(engine)
            return engine.parse(source, { suppressErrors: true })
          })
          .then((parsed) => {
            if (signal.aborted) return
            if (parsed === false) {
              publish({ kind: 'invalid' })
              return
            }
            return engine.render(id, source)
          })
          .then((rendered) => {
            if (rendered === undefined || signal.aborted) return
            if (!isSafeImage(rendered.svg)) {
              publish({ kind: 'unsafe' })
              return
            }
            imageUrl = URL.createObjectURL(new Blob([rendered.svg], { type: 'image/svg+xml' }))
            publish({ kind: 'image', url: imageUrl, revoke: revokeImageUrl })
          })
          .catch((error: unknown) => {
            console.warn('[ui-avenlo-kit] failed to render Mermaid diagram', error)
            publish({ kind: 'invalid' })
          })
      },
      (error: unknown) => {
        console.warn('[ui-avenlo-kit] failed to load mermaid engine:', error)
        publish({ kind: 'load-error' })
      },
    )
    return () => {
      controller.abort()
      revokeImageUrl()
    }
  }, [id, source, unsafeSource])

  if (unsafeSource) {
    return (
      <div>
        <div className={css.mermaidNotice} role="status" data-mermaid-error="unsafe">{labels.unsafeSource}</div>
        {fallback}
      </div>
    )
  }

  const diagram = result?.source === source ? result.diagram : undefined
  if (diagram?.kind === 'image') {
    return (
      <figure className={css.mermaidFigure}>
        <img
          className={css.mermaidImage}
          alt={labels.imageAlt}
          src={diagram.url}
          onError={() => {
            console.warn('[ui-avenlo-kit] failed to load rendered Mermaid image')
            diagram.revoke()
            setResult({ source, diagram: { kind: 'invalid' } })
          }}
        />
      </figure>
    )
  }
  if (diagram === undefined) return fallback
  return (
    <div>
      <div className={css.mermaidNotice} role="status" data-mermaid-error={diagram.kind}>
        {resolveNoticeLabel(diagram.kind, labels)}
      </div>
      {fallback}
    </div>
  )
}
