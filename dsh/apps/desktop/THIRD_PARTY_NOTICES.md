# Third-Party Notices

This document records third-party software code and creative assets adapted or bundled in Avenlo Desktop (`@deepseek-ai/dsh-desktop`) and its integrated Avenlo packages (`@deepseek-ai/dsh-avenlo-pet`, `@deepseek-ai/dsh-client-ui-avenlo-pet`, `@deepseek-ai/dsh-avenlo-companion`, `@deepseek-ai/dsh-client-ui-avenlo-memory`, `@deepseek-ai/dsh-avenlo-memory`, `@deepseek-ai/dsh-avenlo-knowledge`, `@deepseek-ai/dsh-client-ui-avenlo-graph`, and `@deepseek-ai/dsh-avenlo-voice`).

---

## 1. `PC2005-cloud/dsh-pet` (v0.4.7) — Source Code Adaptation (MIT License)

- **Upstream Repository**: <https://github.com/PC2005-cloud/dsh-pet>
- **Pinned Version / Commit**: `v0.4.7` (`c25386848f70f6e40902e4376f6e7b1e196bc326`)
- **Adapted Scope**: 2D desktop pet physics, spring/squash/throw motion kinematics, multi-display boundary contact handling, personal todo panel interaction, and transparent Electron pet window adaptation (`apps/desktop/src/pet-window.ts`, `apps/desktop/src/pet-desktop.ts`, `apps/desktop/src/client/pet-motion/*`, `apps/desktop/src/client/pet-todo.ts`, and `packages/avenlo/pet/*`).
- **Code License**: MIT License

```text
MIT License

Copyright (c) 2026 PC2005-cloud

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

---

## 2. Desktop Pet Character Video Assets and Meme PNGs (`CC BY-NC-SA 4.0`)

The built-in 2D character animation videos and meme illustrations distributed with the desktop pet are governed separately from the MIT source code above:

- **Covered Assets**:
  - Built-in transparent VP9-Alpha WebM character video animations (`packages/avenlo/pet/assets/dsh-pet/`, 114 animation clips).
  - Character meme PNG illustrations (`apps/desktop/src/client/memes/*.png`).
- **Attribution**:
  - **Animation Pipeline & Pet Pack Source**: **PC2005-cloud** — `PC2005-cloud/dsh-pet` v0.4.7 (<https://github.com/PC2005-cloud/dsh-pet>).
  - **Original Character Prototype ("溟月" / Mingyue)**: **上善无形** (<https://space.bilibili.com/4456176>).
  - **DeepSeek Maid Whale-Girl Fan Design ("大肥鱼" / DeepSeek 女仆鲸鱼娘)**: **ZipZipPipe** (<https://space.bilibili.com/4168597>; original license statement: <https://www.bilibili.com/opus/1247156596114456581>). Note: this character is a community fan creation and is **not** an official DeepSeek mascot.
- **License**: **Creative Commons Attribution-NonCommercial-ShareAlike 4.0 International (`CC BY-NC-SA 4.0`)**
  - License Deed (English): <https://creativecommons.org/licenses/by-nc-sa/4.0/>
  - License Deed (简体中文): <https://creativecommons.org/licenses/by-nc-sa/4.0/deed.zh-hans>
  - Legal Code: <https://creativecommons.org/licenses/by-nc-sa/4.0/legalcode>
- **Non-Commercial & ShareAlike Notice**:
  - **NonCommercial (`NC`)**: These character video assets, meme PNGs, and audio files **may NOT be used in any commercial product, paid service, or commercialized distribution**. Any commercial deployment or redistribution of this software must remove or replace all covered character assets and sound files first.
  - **Attribution (`BY`) & ShareAlike (`SA`)**: Any non-commercial redistribution, adaptation, or derivative work incorporating these character assets must retain attribution to **上善无形** (for **溟月**), **ZipZipPipe** (for the DeepSeek maid whale-girl design), and **PC2005-cloud** (`PC2005-cloud/dsh-pet`), indicate whether changes were made, and distribute derivative character assets under the same **CC BY-NC-SA 4.0** license.

---

## 3. `dsh-dafeiyu-home@1.3.4` — Source Code Adaptation (MIT License)

- **Upstream Package**: `dsh-dafeiyu-home@1.3.4` (preserved under `dsh-plugins/dsh-dafeiyu-home`)
- **Adapted Scope**: Persona field normalization, trait ranking, mood/vitals/life deterministic state models in `packages/avenlo/companion`, and persona/memory/state panel layout and form interactions in `packages/client/ui-avenlo-memory` (see package `THIRD_PARTY_NOTICES.md` files; no QQ/NapCat SDK, assets, or audio copied).
- **Code License**: MIT License, Copyright (c) 2026 xingzhu

```text
MIT License

Copyright (c) 2026 xingzhu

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

---

## 4. `slow-stack/mneme` — BM25 Lexical Search Adaptation (MIT License)

- **Upstream Repository**: <https://github.com/slow-stack/mneme>
- **Pinned Commit**: `d9947ec81907e4c9feb6fb1ce1d5b22e970ba4d5` (`dsh-mneme/src/search/bm25.js`)
- **Adapted Scope**: Standalone BM25 lexical tokenizer, IDF formulation, and length-normalized ranking adapted in `packages/avenlo/memory/src/bm25.ts` (and `packages/avenlo/knowledge/src/bm25.ts`); no Mneme backend or runtime service is included.
- **Code License**: MIT License, Copyright (c) 2026 Modusensus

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

---

## 5. `ThoughtDAG` (v0.5.27) — Canvas Presentation Adaptation (MIT License)

- **Upstream Repository**: <https://github.com/chenxiachan/thoughtdag>
- **Pinned Version / Commit**: `v0.5.27` (`cd267d2306cf58cef691effdb2aa8bdc23f6a044`)
- **Adapted Scope**: React Flow node and edge views, floating canvas chrome, node context menu, layered layout presentation, and canvas styling adapted in `packages/client/ui-avenlo-graph` (no ThoughtDAG model pipeline, IndexedDB store, or brand assets copied).
- **Code License**: MIT License, Copyright (c) 2026 Xia Chen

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

---

## 6. `aa2246740/dsh-livevoice` (v0.1.7) — Realtime Voice Adaptation (Upstream License Notice)

- **Upstream Repository**: <https://github.com/aa2246740/dsh-livevoice>
- **Pinned Version / Commit**: `v0.1.7` (`66a83058cb449ef15608573ca48eddbafb84f57c`)
- **Adapted Scope**: Remaining controller scaffolding (Host call exclusivity, stop confirmation receipts, session task delegation handoffs) and Client live chip/dock/session scaffolding adapted in `packages/avenlo/voice` (`@deepseek-ai/dsh-avenlo-voice`). Upstream Codex OAuth, WebRTC signaling, and sideband transport files have been deleted; audio/control runs exclusively on Aliyun DashScope WebSocket.
- **License & Redistribution Restriction**: Upstream `aa2246740/dsh-livevoice` (`0.1.7`, commit `66a83058cb449ef15608573ca48eddbafb84f57c`) lacks an explicit `LICENSE` file and `license` manifest field. Absence of an explicit license grants no default permission to redistribute upstream-derived code; external redistribution, public package publication, or binary/installer distribution is prohibited without an explicit upstream license clarification/grant from the copyright holder or a clean-room replacement of the upstream-derived portions (local development and evaluation only).

---

## 7. Bundled CPU PP-OCRv5 Runtime & Models (`win-x64` Desktop Resources)

Windows (`win-x64`) desktop builds bundle a local CPU OCR runtime (`resources/runtime/ocr/runtime`) and PP-OCRv5 ONNX model files (`resources/runtime/ocr/models`) for zero-configuration scanned PDF indexing in `@deepseek-ai/dsh-avenlo-knowledge`:

- **Bundled npm Runtime Packages**:
  - `mupdf@1.28.0` — AGPL-3.0-or-later (`Artifex Software, Inc.`)
  - `ppu-paddle-ocr@6.4.0` — MIT License
  - `onnxruntime-node@1.31.1` and `onnxruntime-common@1.31.1` — MIT License (`Microsoft Corporation`)
  - `ppu-ocv@4.0.0` — MIT License
  - `@napi-rs/canvas@1.0.6` — MIT License (win32-x64 native binary included; other OS/arch prebuilds stripped)
  - `@techstark/opencv-js@5.0.0-release.1` — Apache License 2.0
- **Bundled Model Weights & Dictionary** (Apache License 2.0):
  - `PaddlePaddle/PP-OCRv5_mobile_det_onnx` at revision `e6f4fa85f00e168c862bc462aebca69eef9b3d3d` (`ppocrv5_det.onnx`, SHA-256 `a431985659dc921974177a95adcfbb90fd9e51989a5e04d70d0b75f597b6e61d`)
  - `PaddlePaddle/PP-OCRv5_mobile_rec_onnx` at revision `ed152b8b495f84de93cda5709d768548a9127622` (`ppocrv5_rec.onnx`, SHA-256 `da72dc72ca4dc220df0dfde68c1dedc31c58d3e76a25871122e5056227d50092`; `ppocrv5_dict.txt` generated from `inference.yml` `PostProcess.character_dict` with trailing `' '`, SHA-256 `9a5b0e675766282fa1042f6ff7e153b11a3433cf29c053412d27438f11af1920`)

> Note on redistribution: `mupdf@1.28.0` is licensed under AGPL-3.0-or-later and triggers downstream distribution obligations if distributed externally alongside closed modifications. Local builds reuse verified cached artifacts under `apps/desktop/.desktop-build/downloads/`.
