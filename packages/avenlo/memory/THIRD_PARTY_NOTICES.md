# Third-party notices

`src/bm25.ts` adapts the standalone BM25 tokenizer and ranking algorithm from [slow-stack/mneme](https://github.com/slow-stack/mneme), commit `d9947ec81907e4c9feb6fb1ce1d5b22e970ba4d5`, `dsh-mneme/src/search/bm25.js`.

Adaptations: TypeScript types; caller-filtered content-only documents; search-only internal API returning documents without normalized scores or ad-hoc scoring; an explicit nonzero average-length fallback. The tokenizer, BM25 constants, term frequency, document frequency, IDF and length-normalized scoring remain from the pinned source. MemoryStore preserves its substring ordering before appending lexical hits. No Mneme backend or runtime dependency is included.

The same commit supplies cosine and reciprocal-rank fusion from `dsh-mneme/src/service.js`, the SQLite vector metadata and vector serialization routines from `dsh-mneme/src/vector-index.js` and `dsh-mneme/src/store.js`, and structured tool receipt fields adapted from `dsh-mneme/src/tools.js`. Avenlo scopes every cache lookup by its own record identity, revision and model fingerprint and keeps source text and approval in its existing fact store.

```text
MIT License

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
