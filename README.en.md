<div align="center">

<img src="dsh/apps/desktop/resources/icon.svg" width="84" height="84" alt="Avenlo" />

# Avenlo

**An open-source AI companion that knows you, stays by your side, and never thinks in your place.**

Chat, co-edited graphs, interactive explainers, a private knowledge base, and reversible long-term memory in one native workspace—every file stays on your drive, and every boundary stays under your control.

[Download for Windows (v1.0.0)](https://github.com/Hapibit/Avenlo/releases/tag/v1.0.0) · [Launch Film](https://github.com/Hapibit/Avenlo/releases/download/v1.0.0/Avenlo-1.0-Launch-Promo.mp4) · [Preview](#desktop-preview) · [Features](#core-features) · [Build from Source](#build-from-source) · [Architecture](dsh/docs/subsystems/avenlo-services.md)

[简体中文](README.md) | English

<br />

<a href="https://github.com/Hapibit/Avenlo/releases/download/v1.0.0/Avenlo-1.0-Launch-Promo.mp4">
  <img src="dsh/docs/assets/showcase/promo-cover.jpg" width="100%" alt="Watch the Avenlo 1.0 Official Launch Film (00:59)" />
</a>

<sub>Click the cover to watch or download the new official launch film (00:59 · cinematic hardware shots, live Windows desktop demos, narration & studio score)</sub>

</div>

---

## Desktop Preview

<table>
  <tr>
    <td width="50%" align="center">
      <img src="dsh/docs/assets/showcase/explain-practice-light.png" alt="Interactive explainers and Practice Guard (Light)" />
      <br />
      <sub><b>Interactive Explainers &amp; Practice Guard</b> · Tweak parameters live in chat to grasp concepts, while core code stays yours to write</sub>
    </td>
    <td width="50%" align="center">
      <img src="dsh/docs/assets/showcase/graph-workbench-dark.png" alt="Live graph workbench alongside chat (Dark)" />
      <br />
      <sub><b>Live Graph Workbench</b> · Chat on the left, co-edit architecture and knowledge maps on the right</sub>
    </td>
  </tr>
  <tr>
    <td width="50%" align="center">
      <img src="dsh/docs/assets/showcase/companion-light.png" alt="AI companion personality, mood, and daily rhythm (Light)" />
      <br />
      <sub><b>AI Companion with Personality &amp; Rhythm</b> · Customize tone, atmosphere, and daily schedule freely</sub>
    </td>
    <td width="50%" align="center">
      <img src="dsh/docs/assets/showcase/memory-control-dark.png" alt="Bi-temporal long-term memory and health console (Dark)" />
      <br />
      <sub><b>Bi-Temporal Long-Term Memory</b> · Tracks how your thinking evolves over time; review sensitive updates before saving, or undo in one click</sub>
    </td>
  </tr>
</table>

---

## Core Features

- **Interactive Explainers & Practice Guard**: When an algorithm or system gets hard to follow, Avenlo builds an offline hands-on interactive experiment right inside chat so you can tweak parameters and see how it works. Turn on Practice Guard around your core directories to combine strict anti-ghostwriting slot locks with a live 4-tier diagnostic scaffolding ladder—guiding step by step without writing your core code.

- **Live Graph Workbench**: Open a canvas right beside your conversation to map out architectures, flowcharts, and knowledge structures as you talk. Click any node to keep exploring from there and untangle complex ideas together.

- **Your Local Knowledge Base**: Drop in papers, scanned PDFs, Word, Excel, PowerPoint decks, notes, and source code to ask questions right away. Supports native PDF table-of-contents inspection, structured chunking, bilingual adaptive BM25 + vector RRF hybrid recall, and deterministic numeric/clause citation verification—every answer points straight back to the exact source page.

- **Bi-Temporal Long-Term Memory & AI Companion**: Remembers your habits, project context, and study weak spots with bi-temporal validity windows, a P1 workspace stack firewall, persistent SQLite evolving beliefs, ACE anti-collapse merge curation, and 2-hop dependency staleness flags (`stale_suspect`). Millisecond recall across 1,000+ active memories with explicit review for sensitive updates and one-click undo. The AI companion features rotating 7-day multi-scene routines and unified personality/relationship expression across UI and prompts.

- **Single-Model Skydive Screen Assistance & Live Voice**: Connects text chat and live voice via single-model `qwen3.8-omni-flash` with streaming ASR/TTS; on Windows, supports UI Automation semantic control invocation with post-action visual/focus verification, automatic password-control skipping, secret redaction, and instant mute/stop or hangup.

- **Eager Tool Routing, Lossless Compaction, QQ Channel & Desktop Companion**: Ships tools eager by default with static `<tool_routing>` disambiguation for maximum KV-Cache reuse (`avenlo-tool-deferral` defaults to `enabled: false`). Pairs reversible spill-to-disk offloading with zero-KV-cache-miss tail task anchors for long multi-turn work, adds a cross-surface QQ companion channel (OneBot v11 + 3-tier `MemoryLens` isolation), and includes a customizable 2D desktop companion with one-click desk tidy—moving only, never deleting, with instant restore.

---

## Download (Windows x64 · `.msi`)

- **Release Page**: [Avenlo v1.0.0 Release](https://github.com/Hapibit/Avenlo/releases/tag/v1.0.0)
- **Windows Full Installer**: [`Avenlo-1.0.0-win-x64.msi`](https://github.com/Hapibit/Avenlo/releases/download/v1.0.0/Avenlo-1.0.0-win-x64.msi) (`439.7 MiB`, Windows Installer `.msi` with bundled offline scanned-PDF OCR)
  - SHA-256: `8e4ea8de4e70969eb88a04c849a6d3ef00b834fd617c819038f63ac76d9c434e`
- **Official Launch Film**: [`Avenlo-1.0-Launch-Promo.mp4`](https://github.com/Hapibit/Avenlo/releases/download/v1.0.0/Avenlo-1.0-Launch-Promo.mp4) (`720p · 8.31 MB · 00:59`, cinematic hardware shots & live desktop demos)
  - SHA-256: `8937cbc2292a38c0c102ddca9160d548d4304575f1877d3327326f002bdadeda`

> This open-source installer is currently unsigned. If Windows SmartScreen appears, verify that the SHA-256 checksum matches above and choose **Run anyway**. Once opened, click **Settings** in the bottom-left corner and add a DeepSeek or Alibaba Cloud Model Studio (Bailian) API key to get started.

---

## Build from Source

Requirements: Node `^22.19.0 || >=24.0.0`, `pnpm@11.28.5`.

```bash
pnpm install --frozen-lockfile
pnpm run control-avenlo -- doctor
pnpm run build
```

See the [Avenlo Service Catalog](dsh/docs/subsystems/avenlo-services.md) and [Development Guide](dsh/docs/development.md) for module contracts and technical architecture.

---

## Acknowledgments

- **Google Antigravity** — Core engineering collaboration, architecture design, and automated verification.
- [DeepSeek Harness (`0.2.1-rc.5`)](https://github.com/deepseek-ai/deepseek-harness) (DSH) — Core native session runtime and plugin architecture foundation.
- [PC2005-cloud/dsh-pet](https://github.com/PC2005-cloud/dsh-pet) (code under MIT; bundled demo character animations under CC BY-NC-SA 4.0, original work by **溟月 / 上善无形**, character design by **ZipZipPipe**) — Reference for desktop pet playback and reminders, plus built-in demo assets.
- [dsh-dafeiyu-home](dsh/packages/avenlo/companion/THIRD_PARTY_NOTICES.md) (MIT, xingzhu) — Reference for companion style, mood, and daily rhythm modeling.
- [@nagi-ovo/dsh-visualize](https://github.com/Nagi-ovo/dsh-visualize) (BSD-3-Clause) — Reference for inline visual card design in chat.
