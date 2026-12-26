/**
 * Lazy TeX-to-React renderer via dynamic `import('katex')` without importing
 * `katex/dist/katex.min.css`: consumers reuse the single KaTeX stylesheet and
 * font assets already shipped by `@deepseek-ai/dsh-client-ui-primitives`.
 */

import { createElement, useEffect, useMemo, useSyncExternalStore } from 'react'
import type { CSSProperties, ReactNode } from 'react'

type KatexModule = typeof import('katex').default

const KATEX_MAX_EXPAND = 1000
const KATEX_MAX_SIZE = 20

const listeners = new Set<() => void>()
let cachedKatex: KatexModule | undefined
let pendingLoad: Promise<void> | undefined

function notifyListeners(): void {
  for (const listener of listeners) listener()
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

function isRendererReady(): boolean {
  return cachedKatex !== undefined
}

const ALLOWED_ELEMENTS = new Set([
  // HTML presentation tags
  'span', 'div', 'p', 'br', 'sub', 'sup', 'b', 'i', 'em', 'strong', 'small',
  // MathML tags (excluding mglyph, which can fetch external images)
  'math', 'semantics', 'mrow', 'mi', 'mo', 'mn', 'ms', 'mtext', 'mspace',
  'mfrac', 'msqrt', 'mroot', 'mstyle', 'merror', 'mpadded', 'mphantom',
  'mfenced', 'menclose', 'msub', 'msup', 'msubsup', 'munder', 'mover',
  'munderover', 'mmultiscripts', 'mprescripts', 'none', 'mtable', 'mtr',
  'mtd', 'mlabeledtr', 'maligngroup', 'malignmark', 'maction', 'annotation',
  // Harmless SVG geometry tags emitted by KaTeX
  'svg', 'path', 'line', 'rect', 'g', 'polygon', 'polyline', 'circle', 'ellipse',
])

const UNSAFE_CSS_VALUE = /url\s*\(|@import|\\|expression\s*\(|image-set\s*\(|(?<!\w)src\s*\(/iu

const CSS_VALUE_ATTRIBUTES = new Set([
  'fill',
  'stroke',
  'filter',
  'mask',
  'clip-path',
  'clippath',
  'marker',
  'marker-start',
  'marker-mid',
  'marker-end',
  'cursor',
  'color-profile',
  'background-image',
])

const BLOCKED_ATTRIBUTES = new Set([
  'href',
  'xlink:href',
  'src',
  'srcdoc',
  'srcset',
  'formaction',
  'action',
  'poster',
  'background',
  'data',
])

function isBlockedAttribute(name: string): boolean {
  const lower = name.toLowerCase()
  return lower.startsWith('on') || BLOCKED_ATTRIBUTES.has(lower)
}

function styleObject(css: string): CSSProperties {
  const style: Record<string, string> = {}
  for (const declaration of css.split(';')) {
    const colon = declaration.indexOf(':')
    if (colon === -1) continue
    const name = declaration.slice(0, colon).trim()
    const value = declaration.slice(colon + 1).trim()
    if (name.length === 0 || UNSAFE_CSS_VALUE.test(value)) continue
    const key = name.replace(/-([a-z])/g, (_, letter: string) => letter.toUpperCase())
    style[key] = value
  }
  return style
}

function domToReact(node: ChildNode, key: number): ReactNode {
  if (node.nodeType === Node.TEXT_NODE) return node.textContent
  if (node.nodeType !== Node.ELEMENT_NODE) return null
  const element = node as Element
  const tag = element.localName.toLowerCase()
  if (!ALLOWED_ELEMENTS.has(tag)) return null
  const props: Record<string, unknown> = { key }
  for (const attribute of element.attributes) {
    const lowerName = attribute.name.toLowerCase()
    if (isBlockedAttribute(lowerName)) continue
    if (lowerName === 'class') props['className'] = attribute.value
    else if (lowerName === 'style') props['style'] = styleObject(attribute.value)
    else if (CSS_VALUE_ATTRIBUTES.has(lowerName) && UNSAFE_CSS_VALUE.test(attribute.value)) continue
    else props[attribute.name] = attribute.value
  }
  const children = [...element.childNodes].map(domToReact)
  return children.length === 0
    ? createElement(tag, props)
    : createElement(tag, props, ...children)
}

/**
 * Load the KaTeX chunk on demand. Safe to call multiple times concurrently;
 * clears the in-flight promise on failure so a subsequent call can retry.
 * @returns Promise resolving once KaTeX is ready for synchronous rendering.
 */
export function preloadTexRenderer(): Promise<void> {
  if (cachedKatex !== undefined) return Promise.resolve()
  if (pendingLoad !== undefined) return pendingLoad
  pendingLoad = import('./katex-runtime.ts')
    .then((mod) => {
      cachedKatex = mod.default
      notifyListeners()
    })
    .catch((error: unknown) => {
      pendingLoad = undefined
      throw error
    })
  return pendingLoad
}

/**
 * Subscribe to the lazy KaTeX loader so a component re-renders automatically
 * once the KaTeX chunk finishes loading.
 * @returns `true` after KaTeX has loaded, `false` while still pending or idle.
 */
export function useTexRendererReady(): boolean {
  const ready = useSyncExternalStore(subscribe, isRendererReady, () => false)
  useEffect(() => {
    if (ready) return
    void preloadTexRenderer().catch((error: unknown) => {
      console.warn('[ui-avenlo-kit] failed to load KaTeX renderer', error)
    })
  }, [ready])
  return ready
}

/** Props for {@link TexMath}. */
export interface TexMathProps {
  /** TeX source expression to render. */
  readonly value: string
  /** Display (block) versus inline rendering (default `false`). */
  readonly displayMode?: boolean | undefined
}

/**
 * React component that renders a TeX expression and transparently upgrades
 * from plain text fallback to KaTeX once the lazy chunk resolves.
 * @param props - TeX expression and display mode toggle.
 * @returns Rendered KaTeX element tree or plain fallback span while loading.
 */
export function TexMath({ value, displayMode = false }: TexMathProps): ReactNode {
  const ready = useTexRendererReady()
  return useMemo(
    () => (ready ? renderTexToReact(value, displayMode) : <span className="katex-fallback">{value}</span>),
    [ready, value, displayMode],
  )
}

/**
 * Render TeX source to React elements through KaTeX. When called before the
 * lazy chunk resolves, returns a plain fallback span without side effects.
 * @param value - The TeX source.
 * @param displayMode - Display (block) versus inline rendering.
 * @returns KaTeX's element tree, a plain fallback span while loading, or an error span when rendering fails.
 */
export function renderTexToReact(value: string, displayMode: boolean): ReactNode {
  if (cachedKatex === undefined) {
    return <span className="katex-fallback">{value}</span>
  }
  let html: string
  try {
    html = cachedKatex.renderToString(value, {
      displayMode,
      throwOnError: true,
      trust: false,
      maxExpand: KATEX_MAX_EXPAND,
      maxSize: KATEX_MAX_SIZE,
    })
  } catch (error) {
    try {
      html = cachedKatex.renderToString(value, {
        displayMode,
        strict: 'ignore',
        throwOnError: false,
        trust: false,
        maxExpand: KATEX_MAX_EXPAND,
        maxSize: KATEX_MAX_SIZE,
      })
    } catch (fallbackError) {
      console.warn('[ui-avenlo-kit] failed to render KaTeX expression', fallbackError)
      return (
        <span
          className="katex-error"
          style={{ color: 'var(--dsw-alias-state-error-primary)' }}
          title={String(error)}
        >
          {value}
        </span>
      )
    }
  }
  const parsed = new DOMParser().parseFromString(html, 'text/html')
  return [...parsed.body.childNodes].map(domToReact)
}
