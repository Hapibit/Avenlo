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

The default desktop installer and core workspace mount every built-in capability out of the box (no separate plugin downloads required), toggled on or off inside the app: the local knowledge base (bundled offline CPU PP-OCRv5 and Chinese embedding model `bge-small-zh-v1.5`), personalized Study Workbench, draw-as-you-chat diagrams and interactive explainers, long-term memory, companion, all 115 desktop pet `.webm` animations (bundled demo animations are CC BY-NC-SA 4.0 non-commercial; see Acknowledgments), live voice, Skydive screen assistance (desktop control disabled by default with `enableControl: false` and mandatory confirmation for risky actions), QQ cross-device companion, and `.blockmap` incremental auto-updates. Files and long-term memories stay on your device; any cloud model you configure receives the context needed for the request, which can include relevant document excerpts; networked features only talk to services you configure.

## Features

- **Read documents and check sources (built in).** Import papers, scanned PDFs, Office documents, notes, or code. Search across Chinese and English with bundled offline CPU PP-OCRv5, the local `bge-small-zh-v1.5` Chinese embedding model, and built-in PDF tables of contents. A persistent citation preview overlay opens PDF source pages or text and code lines from any main panel with one-click "Add to study review".
- **Draw and explore as you chat (built in).** Edit architecture diagrams, flowcharts, and knowledge maps on a canvas beside the conversation. Pick a node to ask a follow-up. Once the model creates an interactive explainer, change its parameters locally.
- **Model-driven local memory & reusable skill cards (built in).** Long-term memories and reusable pitfall skill cards stay on your device and carry across any model you switch to. The right-side conversation summary card's Memory entry and Memory Book popover show live per-turn recall/write counts with one-click view, edit, and undo (no duplicate bottom-bar capsule).
- **Personalized learning assistant (dedicated Study Workbench, built in).** Offers three pedagogy modes (Off / Gentle Scaffold / Strict Socratic, defaulting to Gentle Scaffold with an escape hatch), FSRS-6 spaced-repetition cards and a misconception notebook, **Study ↔ Memory ↔ Knowledge Base** three-way deep links (open source excerpts from any main panel and add them to review in one click), and owner-only QQ DM `/复习` (`/复测`, `/study`) micro-reviews.
- **Live voice & screen assistance (built in, enable on demand).** Switch from text to live voice and share your screen as needed. On Windows, desktop control stays disabled by default (`enableControl: false`) and risky actions require explicit confirmation; mute, stop, or hang up at any time.
- **QQ cross-device companion & desktop pet (built in, enable on demand).** Customize its personality and routines, check milestones, and enable the desktop pet with all 115 bundled `.webm` animations on demand (demo animations are CC BY-NC-SA 4.0 non-commercial). When chatting from your linked owner QQ account, selected long-term memories carry over and `/复习` triggers a quick micro-review. Use desktop tidy to move files and restore them later.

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
