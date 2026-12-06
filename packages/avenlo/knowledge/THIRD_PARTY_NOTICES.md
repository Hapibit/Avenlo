# Third-party notices

## Unified local SQLite knowledge engine

Avenlo ports [CodfishYao/dsh-knowledge-base-local 1.2.6](https://github.com/CodfishYao/dsh-knowledge-base-local/tree/e98ccfc3ff9113f2dc686ff6eeec408331c466ee) at commit `e98ccfc3ff9113f2dc686ff6eeec408331c466ee`. The MIT notice is reproduced below.

- `src/codfish/chunk.ts`, `decode.ts` and `import.ts` adapt upstream `src/chunk.js` and the local document import path. Avenlo keeps short sections intact, bounds chunks and maps them to original pages, worksheets and lines.
- `src/codfish/tokenize.ts`, `search.ts`, `index.ts` and `index-worker.ts` adapt upstream `src/tokenize.js`, `src/embedding.js` and `src/store.js`. They implement term statistics, TF-IDF hash vectors, BM25, cosine similarity and the weighted field score on Node's built-in `node:sqlite` with a resident worker pool.
- `src/raglite/sqlite-index.ts`, `originals.ts` and `citations.ts` adapt the bounded sentence boundary dynamic programming, reciprocal rank fusion, and adjacent supporting passage concepts from [RAGLite 1.1.1](https://github.com/superlinear-ai/raglite/tree/6a540e1bd10f80093316deb44e049c1308e9f7e7) (MPL 2.0) onto Node's built-in `node:sqlite` and SQLite FTS5 without bundling external Python or DuckDB binaries.
- `src/local-pdf-ocr.ts` and `assets/local-pdf-ocr.mjs` integrate the public [MuPDF](https://mupdf.readthedocs.io/en/1.28.0/reference/javascript/types/Page.html) and [ppu-paddle-ocr](https://github.com/PT-Perkasa-Pilar-Utama/ppu-paddle-ocr) APIs. The runtime uses MuPDF 1.28.0 (AGPL-3.0-or-later), ppu-paddle-ocr 6.4.0 and ppu-ocv 4.0.0 (MIT), ONNX Runtime 1.31.1 (MIT), NAPI-RS canvas 1.0.6 (MIT), and OpenCV.js 5.0.0 (Apache-2.0). The model sources verified here are PaddlePaddle PP-OCRv5 mobile detection and recognition at revisions `e6f4fa85f00e168c862bc462aebca69eef9b3d3d` and `ed152b8b495f84de93cda5709d768548a9127622` (dictionary hash allowlist accepts both `178927c5...` and the `ed152b8b` `inference.yml` character list with trailing `' '` at `9a5b0e67...`). This npm package itself does not redistribute the models or native runtime; Windows desktop packaging (`apps/desktop`) provisions them separately under `resources/runtime/ocr` via `apps/desktop/scripts/prepare-bundled-ocr.ts`.

## Remote RAGFlow connector

`src/ragflow/` speaks the HTTP dataset, document, parsing, retrieval and chunk APIs of an externally hosted [RAGFlow](https://github.com/infiniflow/ragflow) service. No Docker Compose assets or container images are bundled.

## Additional scoring and parsing libraries

`src/bm25.ts` adapts the standalone BM25 scoring constants and IDF formulation from [slow-stack/mneme](https://github.com/slow-stack/mneme), commit `d9947ec81907e4c9feb6fb1ce1d5b22e970ba4d5`, `dsh-mneme/src/search/bm25.js`.

Runtime parsing libraries declared in `package.json`:

- `pdfjs-dist` (`6.3.289`) — Apache License 2.0 (Mozilla Foundation)
- `fflate` (`^0.8.3`) — MIT License (Arjun Barrett)
- `fast-xml-parser` (`5.11.1`) — MIT License (Amit Gupta)
- `papaparse` (`5.7.0`) — MIT License (Matthew Holt)

MIT License for the respective CodfishYao and Mneme portions

```text
Copyright (c) 2026 CodfishYao (yaohaolin.cn)
Copyright (c) 2026 Modusensus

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
