# Third-party notices

This package selectively adapts PC2005-cloud/dsh-pet at commit c25386848f70f6e40902e4376f6e7b1e196bc326. The fixed reference is preserved under `dsh-plugins/dsh-pet/dsh-pet` in the enclosing Avenlo repository.

`playback.ts` adapts `src/host/playback/store.ts` and `status.ts`: accepted/playing/terminal receipts, per-pet active commands, bounded terminal retention and waiting. Avenlo adds Session/command/appearance/renderer identities, keeps playing commands active, separates cancellation requests from reports and bounds retained records. `parse.ts` URL/query routing is not imported.

`balance.ts` and `balance-providers.ts` adapt provider-labelled routing, recharge/bonus aggregation, and the fixed DeepSeek official, OpenCode Go and CommandCode endpoints from `src/host/balance/`. Avenlo preserves decimal precision, resolves only allowlisted credential references through the existing Host service, rejects credential-bearing redirects, and adds caller cancellation. No credential or upstream error body is exposed through the public result. CommandCode's `/alpha` control-plane protocol is undocumented in the reference and requires separate live verification.

`todo-types.ts` and the personal todo store adapt `src/host/todo/`. Avenlo adds strict corruption handling, optimistic edit checks and same-machine reminder leases. Reminder policy is adapted in the desktop client package.

`appearance.ts` adapts the action catalog and local WebM/MOV admission from `src/host/anim.ts`, `src/host/routes/assets.ts` and `src/host/config/read.ts`. Avenlo omits main-appearance fallback and URL playback, and supplies controlled immutable uploads, digests and renderer confirmation before selection commits. Store, tool, Remote and original-Session wiring are Avenlo adaptations. The source plugin's private LLM, memory and standalone helper entry are not imported. The 114 original character videos plus the locally authored tail-slap-screen clip (`用鲸鱼尾巴拍打屏幕.webm`, totaling 115 clips) are distributed in `assets/dsh-pet/`; they are not covered by the code MIT license.

## PC2005-cloud/dsh-pet — MIT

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

## dsh-dafeiyu-home 1.3.4

`whisper-output.ts` adapts the reply normalization and two-gram repeat check from `lib/reply-guard.mjs` and the skip marker from `lib/persona.mjs`. The fixed source is in `dsh-plugins/dsh-dafeiyu-home` in the enclosing repository.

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

## Character videos: non-commercial license

The videos are from [PC2005-cloud/dsh-pet](https://github.com/PC2005-cloud/dsh-pet), commit `c25386848f70f6e40902e4376f6e7b1e196bc326`. The original character 溟月 is by [上善无形](https://space.bilibili.com/4456176); the DeepSeek maid whale-girl design is by [ZipZipPipe](https://space.bilibili.com/4168597). The upstream project identifies the character license as [CC BY-NC-SA 4.0](https://creativecommons.org/licenses/by-nc-sa/4.0/) (attribution, non-commercial, share alike), and requests attribution to the project in public derivative channels. These assets are not licensed for commercial use. The manifest is an Avenlo conversion of upstream action configuration; videos are unmodified.
