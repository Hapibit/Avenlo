import { useEffect, useId, useState, type ReactNode } from 'react'
import css from './MarkdownText.module.css'

const MAX_SOURCE_LENGTH = 20_000
const MAX_SOURCE_LINES = 300
const MAX_SVG_LENGTH = 1_000_000
const SVG_NAMESPACE = 'http://www.w3.org/2000/svg'
const DISALLOWED_ELEMENTS = new Set([
  'a', 'animate', 'animatemotion', 'animatetransform', 'audio', 'discard', 'feimage', 'foreignobject',
  'iframe', 'image', 'script', 'set', 'video',
])

export interface MermaidLabels {
  imageAlt: string
  invalidSource: string
  unsafeSource: string
}

type DiagramResult =
  | { kind: 'image'; url: string }
  | { kind: 'invalid' | 'unsafe' }

function hasUnsupportedSource(source: string): boolean {
  if (source.length > MAX_SOURCE_LENGTH || source.split('\n', MAX_SOURCE_LINES + 1).length > MAX_SOURCE_LINES) return true
  return /^(?:\uFEFF)?\s*---\s*$/mu.test(source)
    || /%%\s*\{|@\{|@import|url\s*\(|\\|&#|#(?:lt|gt|colon);/iu.test(source)
    || /[<](?:[!?]|\/?\s*[A-Za-z])/u.test(source)
    || /(?:^|[;\n])\s*(?:click|link|links)\s/iu.test(source)
    || /\b(?:https?|ftp|data|blob|file|javascript|mailto)\s*:|\/\//iu.test(source)
}

function isFragment(value: string): boolean {
  return /^#[\w:.-]+$/u.test(value.trim())
}

function hasExternalCss(value: string): boolean {
  if (/[@]import|\\/iu.test(value)) return true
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

/**
 * Render one settled, owner-enabled Mermaid fence. The result is an image URL
 * and has no inline SVG DOM or Mermaid interaction bindings.
 * @param props - Authored diagram, localized labels and the original source block.
 * @returns The diagram image, or the source block with an explanation when preview fails.
 */
export function MermaidBlock({ source, labels, fallback }: { source: string; labels: MermaidLabels; fallback: ReactNode }): ReactNode {
  const id = `dsh-mermaid-${useId().replaceAll(/[^\w-]/gu, '')}`
  const [result, setResult] = useState<{ source: string; diagram: DiagramResult }>()
  useEffect(() => {
    let active = true
    const isActive = (): boolean => active
    let imageUrl: string | undefined
    const publish = (diagram: DiagramResult): void => {
      if (active) setResult({ source, diagram })
    }
    if (hasUnsupportedSource(source)) {
      publish({ kind: 'unsafe' })
      return
    }
    void import('mermaid').then(async ({ default: engine }) => {
      if (!isActive()) return
      engine.initialize({
        startOnLoad: false,
        securityLevel: 'strict',
        suppressErrorRendering: true,
        htmlLabels: false,
        theme: 'neutral',
        maxTextSize: MAX_SOURCE_LENGTH,
        maxEdges: 150,
      })
      const parsed = await engine.parse(source, { suppressErrors: true })
      if (parsed === false) {
        publish({ kind: 'invalid' })
        return
      }
      if (!isActive()) return
      const { svg } = await engine.render(id, source)
      if (!isActive()) return
      if (!isSafeImage(svg)) {
        publish({ kind: 'unsafe' })
        return
      }
      imageUrl = URL.createObjectURL(new Blob([svg], { type: 'image/svg+xml' }))
      publish({ kind: 'image', url: imageUrl })
    }).catch(() => { publish({ kind: 'invalid' }) })
    return () => {
      active = false
      if (imageUrl !== undefined) URL.revokeObjectURL(imageUrl)
    }
  }, [id, source])

  const diagram = result?.source === source ? result.diagram : undefined
  if (diagram?.kind === 'image') {
    return (
      <figure className={css.mermaidFigure}>
        <img
          className={css.mermaidImage}
          alt={labels.imageAlt}
          src={diagram.url}
          onError={() => { setResult({ source, diagram: { kind: 'invalid' } }) }}
        />
      </figure>
    )
  }
  if (diagram === undefined) return fallback
  return (
    <div>
      <div className={css.mermaidNotice} role="status">{diagram.kind === 'unsafe' ? labels.unsafeSource : labels.invalidSource}</div>
      {fallback}
    </div>
  )
}
