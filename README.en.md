<div align="center">

<img src="dsh/apps/desktop/resources/icon.svg" width="84" height="84" alt="Avenlo" />

# Avenlo

**An open-source, local-first AI companion that knows you, stays by your side, and thinks alongside you (Avenlo 2.0 · powered by DeepSeek Harness 0.4).**

Chat, interactive explainers, co-edited graphs & execution observability, a private knowledge base, bi-temporal memory, live voice screen assistance, and a living 2D desktop companion in one native workspace—every file stays on your drive, and every boundary stays under your control.

[Download for Windows (v2.0.0)](https://github.com/Hapibit/Avenlo/releases/tag/v2.0.0) · [Launch Film](https://github.com/Hapibit/Avenlo/releases/download/v2.0.0/Avenlo-2.0-Launch-Promo.mp4) · [Preview](#desktop-preview) · [Features](#core-features) · [Build from Source](#build-from-source) · [Architecture](dsh/docs/subsystems/avenlo-services.md)

[简体中文](README.md) | English

<br />

<a href="https://github.com/Hapibit/Avenlo/releases/download/v2.0.0/Avenlo-2.0-Launch-Promo.mp4">
  <img src="docs/assets/showcase-v2/promo-cover.jpg" width="100%" alt="Watch the Avenlo 2.0 Official Launch Film (00:48)" />
</a>

<sub>Click the cover to watch or download the Avenlo 2.0 official launch film (00:48 · 1080p 30fps screen-native 3D motion, live Avenlo native demos &amp; 48kHz beat-synced sound design)</sub>

</div>

---

## Desktop Preview

<table>
  <tr>
    <td colspan="2" align="center">
      <img src="docs/assets/showcase-v2/graph-workbench-dark.png" alt="Live graph workbench alongside chat (Dark)" />
      <br />
      <sub><b>Live Graph Workbench</b> · Chat on the left, co-edit full architecture and knowledge maps on the right in soft-graphite dark mode with local JSON persistence</sub>
    </td>
  </tr>
  <tr>
    <td width="50%" align="center">
      <img src="docs/assets/showcase-v2/explain-lab-light.png" alt="Interactive offline explainer workbench in chat (Light)" />
      <br />
      <sub><b>Interactive Offline Explainer Workbench</b> · Tweak parameters live and offline inside chat to explore algorithms and systems</sub>
    </td>
    <td width="50%" align="center">
      <img src="docs/assets/showcase-v2/knowledge-base-dark.png" alt="Local private knowledge base with built-in offline OCR and citation search (Dark)" />
      <br />
      <sub><b>Local Private Knowledge Base · Offline OCR</b> · Built-in scanned-PDF OCR, native TOC reading, and verified line/page citation search</sub>
    </td>
  </tr>
  <tr>
    <td width="50%" align="center">
      <img src="docs/assets/showcase-v2/companion-vitals-light.png" alt="AI companion multi-color vitals, milestones, and 2D pet (Light)" />
      <br />
      <sub><b>AI Companion with Personality &amp; Rhythm</b> · Multi-color vitals, growth milestones, daily schedule, and living 2D companion</sub>
    </td>
    <td width="50%" align="center">
      <img src="docs/assets/showcase-v2/memory-control-dark.png" alt="Unified SQLite bi-temporal long-term memory and procedural skill cards (Dark)" />
      <br />
      <sub><b>Bi-Temporal Long-Term Memory &amp; Skill Cards</b> · Tracks evolving beliefs and reusable troubleshooting steps; review sensitive updates before saving, or undo in one click</sub>
    </td>
  </tr>
</table>

---

## Core Features

- **5-Level Reasoning Effort, Grouped Model Cards & Dual-Theme Visual System**: Powered by `DeepSeek Harness 0.4` with five reasoning effort levels (`Off / Low / High / XHigh / Max`), grouped model cards, and a pure-white / soft-graphite dual-theme visual system with atomic single-frame theme switching and responsive mobile layouts.

- **Interactive Explainer Workbench**: When an algorithm, data structure, or system gets hard to follow, Avenlo builds a pure-offline hands-on interactive experiment right inside chat so you can tweak parameters in real time and observe behavior directly.

- **Live Graph Workbench & Execution Graph Observability**: Open a co-edited canvas beside your conversation to map out architectures, flowcharts, and knowledge structures as you talk, then click any node to explore further; includes live execution-graph observability for multi-step tool chains and subagent runs.

- **Local Private Knowledge Base**: Drop in papers, scanned PDFs, Word, Excel, PowerPoint decks, notes, and source code to ask questions right away. Supports native PDF table-of-contents inspection for targeted reading, bundled offline scanned-PDF OCR, 100 MB-scale streaming file slicing, bilingual adaptive BM25 + vector RRF hybrid recall, concurrent search isolation, and exact page-level citation verification.

- **Bi-Temporal Long-Term Memory & AI Companion**: Combines end-to-end 3-tier `MemoryLens` privacy isolation, bi-temporal validity windows, a P1 workspace stack firewall, persistent SQLite evolving beliefs, ACE anti-collapse merge curation, and 2-hop dependency staleness flags (`stale_suspect`) for millisecond recall across 1,000+ active memories—with explicit review for sensitive updates and one-click undo. The AI companion features rotating 7-day daily routines, growth milestones, colorful status bars, and unified personality/relationship expression.

- **Live Voice & Skydive Screen Assistance**: Connects text chat and low-latency streaming voice via single-model `qwen3.8-omni-flash`; supports local frame encoding and real video-state perception for live screen sharing, plus Windows UI Automation semantic control invocation with post-action visual/focus verification, automatic password-control skipping, secret redaction, and instant mute/stop or hangup.

- **Long-Context Offloading, Parallel MCP Read Cache, QQ Channel & Living 2D Desktop Companion**: Freezes static tool definitions per preset and pairs proactive hysteresis image offloading, reversible spill-to-disk micro-compaction, and zero-KV-cache-miss tail task anchors for durable long-horizon sessions. Adds parallel read-only MCP execution with a 15s read cache (including in-flight deduplication and automatic write/reconnect invalidation), lossless tool argument normalization, and visibility-scoped fuzzy tool-name correction. Bridges mobile and desktop through a cross-surface QQ companion channel (OneBot v11 + social tool allowlist + 3-tier `MemoryLens` isolation), alongside a living 2D Web/Desktop companion that smartly avoids sidebars and composers plus one-click desk tidy—moving only, never deleting, with instant restore.

---

## Download (Windows x64 · `.msi`)

- **Release Page**: [Avenlo v2.0.0 Release](https://github.com/Hapibit/Avenlo/releases/tag/v2.0.0)
- **Windows Full Installer**: [`Avenlo-2.0.0-win-x64.msi`](https://github.com/Hapibit/Avenlo/releases/download/v2.0.0/Avenlo-2.0.0-win-x64.msi) (`444.2 MiB`, Windows Installer `.msi` with bundled offline scanned-PDF OCR)
  - SHA-256: `4f5e14127891c0415962f96a1332170a1059e894ca091eb7ce5918ad1fe7d019`
- **Official Launch Film**: [`Avenlo-2.0-Launch-Promo.mp4`](https://github.com/Hapibit/Avenlo/releases/download/v2.0.0/Avenlo-2.0-Launch-Promo.mp4) (`1080p 30fps · 8.96 MiB · 00:48`, screen-native 3D motion &amp; live Avenlo native demos)
  - SHA-256: `86255a78d6ed9a88ba5ccf9434bfe5503019b8a99fb77a0173d30c5f37afcf20`
- **Checksums**: [`SHA256SUMS.txt`](https://github.com/Hapibit/Avenlo/releases/download/v2.0.0/SHA256SUMS.txt)

> This open-source installer is currently unsigned. If Windows SmartScreen appears, verify that the SHA-256 checksum matches above and choose **Run anyway**. Once opened, click **Settings** in the bottom-left corner and add a DeepSeek or Alibaba Cloud Model Studio (Bailian) API key to get started.

---

## Build from Source

Requirements: Node `^24.22.3 || >=26.13.1`, `pnpm@11.28.5`.

```bash
cd dsh
pnpm install --frozen-lockfile
pnpm run control-avenlo -- doctor
pnpm run build
```

See the [Avenlo Service Catalog](dsh/docs/subsystems/avenlo-services.md) and [Development Guide](dsh/docs/development.md) for module contracts and technical architecture.

---

## Acknowledgments

- **Google Antigravity** — Core engineering collaboration, architecture design, and automated verification.
- [DeepSeek Harness (`0.4.0-alpha.1`)](https://github.com/deepseek-ai/deepseek-harness) (DSH) — Core native session runtime and plugin architecture foundation.
- [PC2005-cloud/dsh-pet](https://github.com/PC2005-cloud/dsh-pet) (code under MIT; bundled demo character animations under CC BY-NC-SA 4.0, original work by **溟月 / 上善无形**, character design by **ZipZipPipe**) — Reference for desktop pet playback and reminders, plus built-in demo assets.
- [dsh-dafeiyu-home](dsh/packages/avenlo/companion/THIRD_PARTY_NOTICES.md) (MIT, xingzhu) — Reference for companion style, mood, and daily rhythm modeling.
- [@nagi-ovo/dsh-visualize](https://github.com/Nagi-ovo/dsh-visualize) (BSD-3-Clause) — Reference for inline visual card design in chat.
