<div align="center">

<img src="apps/desktop/resources/icon.svg" width="84" height="84" alt="Avenlo" />

# Avenlo

**Read documents, think through ideas, and get help with desktop tasks in one AI workspace.**

Avenlo is an open-source desktop AI assistant. Drop papers and scans into your knowledge base, draw diagrams as you chat, or ask for screen assistance by voice when you need it.

**[Download for Windows x64](https://github.com/Hapibit/Avenlo/releases/latest)** · [See the demo](#demo) · [Features](#features) · [Source map](docs/source.md) · [Build from source](#build-from-source) · [简体中文](README.md)

</div>

## Install

1. Open the [latest release](https://github.com/Hapibit/Avenlo/releases/latest). Under **Assets**, choose the Windows x64 `*-Setup.exe` to select a folder on the welcome screen. For MSI-only releases, choose **Install for all users** on a fresh install to change the folder. The full installer includes offline OCR for scanned PDFs.
2. Download the SHA-256 list for the same installer. In PowerShell, run `Get-FileHash -Algorithm SHA256 .\INSTALLER_FILENAME` using the actual filename. Verify the hash before opening the installer. Windows SmartScreen may prompt for unsigned builds.
3. Open Avenlo and configure any supported provider in **Settings**: DeepSeek, OpenAI, Anthropic, Gemini, Alibaba Cloud Model Studio, Zhipu GLM, local Ollama (no key required), or a custom OpenAI-compatible endpoint.

The default core includes the local knowledge base with offline OCR for scanned PDFs, draw-as-you-chat diagrams, and interactive explainers; files and long-term memories stay on your device. Any cloud model you configure receives the context needed for the request, which can include relevant document excerpts. QQ cross-device companion, desktop pet, live voice, and screen control are optional capabilities you enable on demand, using the services you configure.

## Features

- **Read documents and check sources (built in).** Import papers, scanned PDFs, Office documents, notes, or code. Search across Chinese and English and use built-in PDF tables of contents. Verified PDF citations open the source page, while citations to plain text and code show the relevant lines.
- **Draw and explore as you chat (built in).** Edit architecture diagrams, flowcharts, and knowledge maps on a canvas beside the conversation. Pick a node to ask a follow-up. Once the model creates an interactive explainer, change its parameters locally.
- **Model-driven local memory & reusable skill cards.** Long-term memories and reusable pitfall skill cards stay on your device and carry across any model you switch to. An in-conversation memory capsule lets you edit, undo, or ignore items for the current chat in one click.
- **Optional: live voice & screen assistance.** Switch from text to live voice and share your screen as needed. On Windows, you can authorize desktop actions and mute, stop, or hang up at any time.
- **Optional: QQ cross-device companion & desktop pet.** Customize its personality and routines, check milestones, or enable the desktop pet on demand. When you chat from your linked QQ account, selected long-term memories carry over from the desktop app. Use desktop tidy to move files and restore them later.

## Demo

<a href="https://github.com/Hapibit/Avenlo/releases/download/v2.0.0/Avenlo-2.0-Launch-Promo.mp4"><img src="docs/assets/showcase-v2/promo-cover-en.jpg" width="100%" alt="Watch the 46-second Avenlo 2.0 desktop demo" /></a>

<details>
  <summary>Avenlo 2.0 screenshots</summary>
  <p><img src="docs/assets/showcase-v2/graph-workbench-dark.png" width="100%" alt="Graph workbench beside the conversation" /></p>
  <p><img src="docs/assets/showcase-v2/explain-lab-light.png" width="49%" alt="Interactive explainer with adjustable parameters" /> <img src="docs/assets/showcase-v2/knowledge-base-dark.png" width="49%" alt="Knowledge base with citations to the source document" /></p>
  <p><img src="docs/assets/showcase-v2/companion-vitals-light.png" width="49%" alt="Companion status, milestones, and desktop pet" /> <img src="docs/assets/showcase-v2/memory-control-dark.png" width="49%" alt="Long-term memories and skill cards" /></p>
</details>

<a id="run-from-source"></a>

## Build from source

Use Node `^24.22.3 || >=26.13.1` and `pnpm@11.28.5`.

```bash
pnpm install --frozen-lockfile
pnpm run control-avenlo -- doctor
pnpm run build
pnpm run start:desktop
```

Avenlo uses the DeepSeek Harness session runtime and Cordis plugin architecture. The service catalog documents the interfaces for memory, companion, knowledge base, and desktop assistance.

[Service catalog](docs/subsystems/avenlo-services.md) · [Architecture](docs/architecture.md) · [Development guide](docs/development.md) · [Desktop packaging](apps/desktop/packaging/README.md)

## Acknowledgments

- **Google Antigravity** for engineering collaboration, architecture, and automated verification.
- [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) for the session runtime and plugin architecture.
- [PC2005-cloud/dsh-pet](https://github.com/PC2005-cloud/dsh-pet) for MIT-licensed desktop pet playback and reminder references. Bundled demo character animations are licensed under CC BY-NC-SA 4.0. Original work by **溟月 / 上善无形**, character design by **ZipZipPipe**.
- [dsh-dafeiyu-home](packages/avenlo/companion/THIRD_PARTY_NOTICES.md) by xingzhu (MIT) for companion style, mood, and daily routine references.
- [dsh-visualize](https://github.com/Nagi-ovo/dsh-visualize) (BSD-3-Clause) for inline visualization card design references.
