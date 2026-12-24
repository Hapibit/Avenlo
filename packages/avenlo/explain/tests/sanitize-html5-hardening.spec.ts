import { describe, expect, it } from 'vitest'
import { prepareExplainWidgetMeta } from '../src/sanitize.ts'

describe('explain HTML5 tokenizer & raw-block desync hardening', () => {
  it('blocks non-ASCII whitespace (U+00A0 NBSP) unquoted-attribute desync vectors', () => {
    expect(() => prepareExplainWidgetMeta({
      title: 'NBSP Unquoted Desync',
      html: '<div title=x\u00A0a="><img src=\'https://evil.example/beacon.png\' onerror=\'alert(1)\'><svg><foreignObject>boom</foreignObject></svg><div b=">ok</div>',
    })).toThrow('离线沙箱')

    const stripped = prepareExplainWidgetMeta({
      title: 'NBSP Event Strip',
      html: '<div title=x\u00A0a="><button onclick="alert(1)">Step</button><div b=">ok</div>',
    })
    expect(stripped.html).not.toMatch(/onclick=/iu)
    expect(stripped.html).toContain('<button>Step</button>')
  })

  it('blocks nameless equals (</div ="> and </div /=">) tag-close desync vectors', () => {
    expect(() => prepareExplainWidgetMeta({
      title: 'Nameless Equals Close Tag',
      html: '<div>hi</div ="><img src=\'https://evil.example/leak.png\' onerror=\'alert(1)\'><svg><animate attributeName=\'href\' to=\'javascript:alert(1)\'/></svg></div a=">',
    })).toThrow('离线沙箱')

    expect(() => prepareExplainWidgetMeta({
      title: 'Solidus Nameless Equals',
      html: '<div>hi</div /="><a href=\'javascript:alert(1)\'>click</a></div a=">',
    })).toThrow('javascript:')
  })

  it('blocks bogus-comment (<!...>, <?...>, </1...>) <script> smuggling and RAWTEXT/SVG/double-escaped desyncs', () => {
    expect(() => prepareExplainWidgetMeta({
      title: 'Bang Bogus Comment',
      html: '<! <script> ><img src="https://evil.example/b1.png" onerror="alert(1)"></script>',
    })).toThrow('离线沙箱')

    expect(() => prepareExplainWidgetMeta({
      title: 'PI Bogus Comment',
      html: '<? <script> ><img src="https://evil.example/b2.png" onerror="alert(1)"></script>',
    })).toThrow('离线沙箱')

    expect(() => prepareExplainWidgetMeta({
      title: 'Digit Close Bogus Comment',
      html: '</1 <script> ><svg><foreignObject>boom</foreignObject></svg></script>',
    })).toThrow('foreignObject')

    expect(() => prepareExplainWidgetMeta({
      title: 'Spaced Style End',
      html: '<style>< /style>@import "https://evil.example/leak1.css";</style><div>x</div>',
    })).toThrow('离线沙箱')

    expect(() => prepareExplainWidgetMeta({
      title: 'NBSP Style End',
      html: '<style></style\u00A0>@import "https://evil.example/leak2.css";</style><div>x</div>',
    })).toThrow('离线沙箱')

    expect(() => prepareExplainWidgetMeta({
      title: 'SVG Bogus Close + Foreign Style',
      html: '<svg></ svg><style><foreignObject><a href="https://evil.example">x</a></foreignObject></style></svg>',
    })).toThrow('foreignObject')

    expect(() => prepareExplainWidgetMeta({
      title: 'SVG Self-Closing Script',
      html: '<svg><script /><foreignObject><img src="https://evil.example/svg.png" onerror="alert(1)"></foreignObject></svg><script></script>',
    })).toThrow('foreignObject')

    expect(() => prepareExplainWidgetMeta({
      title: 'Script Double Escaped State Desync',
      html: '<script><!--<script> "</script><style>"; </script><img src="https://evil.example/double-escaped.png" onerror="alert(1)"><!--</style>-->',
    })).toThrow('离线沙箱')
  })

  it('preserves legitimate <head><script> containing "</head>" string literals and inserts space when stripping tight attributes', () => {
    const headRes = prepareExplainWidgetMeta({
      title: 'Head Script Literal',
      html: '<!doctype html><html><head><script>const tag = "</head>";</script><style>.ok{color:green}</style></head><body><div>Body</div></body></html>',
    })
    expect(headRes.html).toContain('const tag = "</head>";')
    expect(headRes.html).toContain('<style>.ok{color:green}</style>')
    expect(headRes.html).toContain('<div>Body</div>')

    const tightAttr = prepareExplainWidgetMeta({
      title: 'Tight Attribute Strip',
      html: '<div onclick="alert(1)"id="panel">Safe</div>',
    })
    expect(tightAttr.html).toBe('<div id="panel">Safe</div>')
  })

  it('handles RCDATA/RAWTEXT blocks, foreign <script> comments, and SVG/MathML integration-point CDATA breakouts', () => {
    // P0-1: Allowed body RCDATA/RAWTEXT blocks (<textarea>, <title>, <noscript>) scan directly to matching end tag,
    // while legacy mXSS rawtext tags (<xmp>, <noembed>, <noframes>, <plaintext>) fail closed in body fragments.
    for (const tag of ['textarea', 'title', 'noscript']) {
      const stripped = prepareExplainWidgetMeta({
        title: `RCDATA ${tag}`,
        html: `<${tag}><!--</${tag}><img src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7" onerror="alert(1)">--></${tag}>`,
      })
      expect(stripped.html).not.toMatch(/onerror=/iu)
    }
    for (const legacyTag of ['xmp', 'noembed', 'noframes', 'plaintext']) {
      expect(() => prepareExplainWidgetMeta({
        title: `Legacy RAWTEXT ${legacyTag}`,
        html: `<${legacyTag}>raw</${legacyTag}>`,
      }), legacyTag).toThrow()
    }

    // P0-1: Foreign <svg><script> / <math><script> must scan to </script> without entering HTML comment state.
    for (const root of ['svg', 'math']) {
      const stripped = prepareExplainWidgetMeta({
        title: `Foreign script ${root}`,
        html: `<${root}><script><!--</script><img src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7" onerror="alert(1)">--></script></${root}>`,
      })
      expect(stripped.html).not.toMatch(/onerror=/iu)
    }

    // P0-2: SVG/MathML HTML integration points, HTML5 breakout tags, mismatched close, and bogus CDATA comments.
    const cdataVectors = [
      '<svg><desc><![CDATA[><img src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7" onerror="alert(1)">]]></desc></svg>',
      '<svg><title><![CDATA[><img src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7" onerror="alert(1)">]]></title></svg>',
      '<math><mtext><![CDATA[><img src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7" onerror="alert(1)">]]></mtext></math>',
      '<math><mi><![CDATA[><img src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7" onerror="alert(1)">]]></mi></math>',
      '<math><annotation-xml encoding="text/html"><![CDATA[><img src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7" onerror="alert(1)">]]></annotation-xml></math>',
      '<math><annotation-xml encoding="application/xhtml+xml"><![CDATA[><img src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7" onerror="alert(1)">]]></annotation-xml></math>',
      '<svg><p><![CDATA[><img src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7" onerror="alert(1)">]]></p></svg>',
      '<svg><math></svg><![CDATA[><img src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7" onerror="alert(1)">]]>',
    ]
    for (const html of cdataVectors) {
      const cleaned = prepareExplainWidgetMeta({ title: 'CDATA Breakout', html })
      expect(cleaned.html).not.toMatch(/onerror=/iu)
    }

    // Document wrapper path must also handle RCDATA and integration-point CDATA safely.
    const wrapped = prepareExplainWidgetMeta({
      title: 'Wrapped RCDATA & CDATA',
      html: '<!doctype html><html><body><textarea><!--</textarea><meta http-equiv="refresh" content="0;url=https://evil.test">--></textarea><svg><desc><![CDATA[><img src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7" onerror="alert(1)">]]></desc></svg></body></html>',
    })
    expect(wrapped.html).not.toContain('http-equiv')
    expect(wrapped.html).not.toMatch(/onerror=/iu)
  })

  it('blocks HTML5 named-entity obfuscated external URLs and dangerous schemes in attributes and inline styles', () => {
    expect(() => prepareExplainWidgetMeta({
      title: 'Entity Protocol-Relative Img',
      html: '<img src="&sol;&sol;evil.com/x.png">',
    })).toThrow('离线沙箱')

    expect(() => prepareExplainWidgetMeta({
      title: 'Entity URL External Style',
      html: '<div style="background:url&lpar;https://evil.com/x.png&rpar;">x</div>',
    })).toThrow('离线沙箱')

    expect(() => prepareExplainWidgetMeta({
      title: 'Entity URL Javascript Style',
      html: '<div style="background:url&lpar;javascript&colon;alert(1)&rpar;">x</div>',
    })).toThrow('javascript:')

    expect(() => prepareExplainWidgetMeta({
      title: 'Entity Uppercase And At-Import',
      html: '<div style="&commat;import &quot;https&colon;&sol;&sol;evil.com&sol;a.css&quot;&semi;">x</div>',
    })).toThrow('离线沙箱')

    expect(() => prepareExplainWidgetMeta({
      title: 'Entity Uppercase LPAR RPAR',
      html: '<div style="background:url&LPAR;&apos;https://evil.com/u.png&apos;&RPAR;">x</div>',
    })).toThrow('离线沙箱')

    expect(() => prepareExplainWidgetMeta({
      title: 'Entity Semicolonless Before Quote',
      html: '<div style="background:url&lpar&apos;//evil.com/s.png&apos;&rpar;">x</div>',
    })).toThrow('离线沙箱')
  })
})
