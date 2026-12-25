# Third-party notices

`@deepseek-ai/dsh-avenlo-qq` selectively adapts TypeScript patterns from the following MIT-licensed plugins preserved in the enclosing Avenlo workspace reference tree:

- **`PC2005-cloud/dsh-pet`** (`c25386848f70f6e40902e4376f6e7b1e196bc326`, MIT): serial voice synthesis queue (`MAX_QUEUE = 3`, `STALE_WAIT_MS = 28_000`) and Edge TTS voice catalog (`zh-CN-XiaoyiNeural` default).
- **`bbfang2025-cyber/dsh-pet-voice-fishy`** (MIT): Breeze (`api.breezeblue.ai`, `breeze-tts-2`) HTTP adapter with 3-attempt transient retry and auth-failure short-circuiting.
- **`loveandbeepbrother/dsh-tts-service`** (MIT): Alibaba Bailian (`cosyvoice-v3.5-flash` / `qwen3-tts-*`), Doubao Seed-TTS 2.0 (`seed-icl-2.0` / `seed-tts-2.0` concatenated JSON stream parser), `[tone:...]` segment tokenization, and 24 kHz mono PCM16 SILK v3 pipeline.
- **`aureth-labs/dsh-aurabot-qq` & `aureth-labs/dsh-aurabot-qq-mods`** (MIT): DeepSeek vision capability routing (`DeepSeek-V4.1-Flash` fallback), SQLite sticker vault (`16 MiB` limit, borderless `sub_type: 1` and 4-field `mface`), OneBot v11 WebSocket JSON-RPC client, Bilibili WBI / `videoshot` helpers, and Douyin `_ROUTER_DATA` balanced-brace extraction.
- **`xingzhu/dsh-dafeiyu-home`** (MIT): Managed NapCat provisioner (`napcat-provisioner.ts` / `napcat-provisioner-helpers.ts`), loopback NapCat WebUI client (`napcat-webui.ts`), QR/quick-login coordinator (`login-coordinator.ts`), and Bilibili Passport QR login flow (`bili-qr-login.ts`).

```text
MIT License

Copyright (c) 2026 PC2005-cloud, bbfang2025-cyber, loveandbeepbrother, aureth-labs, xingzhu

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
