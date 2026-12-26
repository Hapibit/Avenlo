# Third-party notices

## ThoughtDAG canvas components

This package's canvas presentation adapts components, styles, and interaction decisions from ThoughtDAG:

- Source: https://github.com/chenxiachan/thoughtdag
- Version: v0.5.27 (commit cd267d2306cf58cef691effdb2aa8bdc23f6a044)
- License: MIT, Copyright (c) 2026 Xia Chen
- Files adapted: node and edge views, floating canvas chrome, node context menu, the layered layout approach, the canvas color/typography language in `src/client/*.module.css`, and file-versus-text paste routing in `src/client/GraphTab.tsx` from ThoughtDAG `src/App.tsx`.
- Deliberately not copied: ThoughtDAG's chat/model pipeline, material vault, IndexedDB project store, brand artwork, icons, fonts, and recordings.

The license below covers the adapted source. It does not grant rights to ThoughtDAG's name, logo, or any third-party material shipped in its app.

```text
MIT License

Copyright (c) 2026 Xia Chen

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## Runtime dependencies

`@xyflow/react` (MIT) is bundled into the browser artifact; its license is disclosed by the repository-level generated notice.

## LikeC4 diagram navigation

The linked-graph navigation and restore-on-return behavior in `src/client/GraphTab.tsx` were adapted from the node navigation and view-history behavior of [LikeC4 Diagram](https://github.com/likec4/likec4/tree/f3362dac2ba35f36a89df05d22a786fd9aa90706/packages/diagram). Its [MIT license](https://github.com/likec4/likec4/blob/f3362dac2ba35f36a89df05d22a786fd9aa90706/packages/diagram/LICENSE) is Copyright (c) 2023–2026 Denis Davydkov. The MIT terms above also apply to these portions.
