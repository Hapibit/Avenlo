<div align="center">

<img src="dsh/apps/desktop/resources/icon.svg" width="84" height="84" alt="Avenlo" />

# Avenlo

**An open-source, local-first AI companion that knows you, stays by your side, and thinks alongside you (Avenlo 2.0 · powered by DeepSeek Harness 0.4).**

Chat, interactive explainers, co-edited graphs & execution observability, a private knowledge base, bi-temporal memory, live voice screen assistance, and a living 2D desktop companion in one native workspace—every file stays on your drive, and every boundary stays under your control.

**[Download for Windows (v2.0.0)](https://github.com/Hapibit/Avenlo/releases/tag/v2.0.0)** · [Launch Film](https://github.com/Hapibit/Avenlo/releases/download/v2.0.0/Avenlo-2.0-Launch-Promo.mp4) · [Preview](#desktop-preview) · [Features](#core-features) · [Build from Source](#build-from-source) · [Architecture](dsh/docs/subsystems/avenlo-services.md)

[简体中文](README.md) | English

<br />

<a href="https://github.com/Hapibit/Avenlo/releases/download/v2.0.0/Avenlo-2.0-Launch-Promo.mp4">
  <img src="docs/assets/showcase-v2/promo-cover-en.jpg" width="100%" alt="Watch the Avenlo 2.0 Official Launch Film (00:46)" />
</a>

<sub>Click the cover to watch or download the Avenlo 2.0 official launch film (00:46 · 1080p 30fps · BT.709 · screen-native 3D motion, live Avenlo native demos &amp; 48kHz beat-synced sound design)</sub>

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

- **5-Level Reasoning Effort & Dual-Theme Workspace**: Powered by `DeepSeek Harness 0.4` with five reasoning levels (`Off / Low / High / XHigh / Max`) and grouped model cards; pure-white and soft-graphite themes switch cleanly in a single frame with responsive narrow-viewport support.

- **Interactive Explainer Workbench**: When an algorithm, data structure, or system gets hard to follow, Avenlo builds a pure-offline interactive lab right inside chat so you can tweak parameters live and watch state evolve.

- **Live Graph Workbench & Execution Observability**: Open a co-edited canvas beside your conversation to map architectures, flows, and knowledge as you talk, then click any node to dig deeper; includes an execution graph view for multi-step tools and subagent runs.

- **Local Private Knowledge Base & Offline OCR**: Drop in papers, scanned PDFs, Office files, notes, or code to ask questions immediately. Inspects native PDF tables of contents before jumping to target pages, bundles offline OCR for scans, streams 100 MB-scale files, and pairs bilingual hybrid retrieval with exact page-and-line citations.

- **Bi-Temporal Memory, Skill Cards & AI Companion**: Stores evolving long-term memory and reusable procedural skill cards in a single local database, with 3-tier privacy lenses (`Full / Work / Incognito`) and automatic conflict flagging; sensitive updates require review before saving and support one-click undo. Your AI companion carries 7-day routines, growth milestones, multi-color vitals, and customizable personality.

- **Live Voice & Tiered Screen Assistance**: Bridges text chat and low-latency streaming voice with on-demand, tiered screen awareness. On Windows, authorized desktop assistance verifies each step, automatically skips password fields, redacts sensitive receipts, and lets you mute, stop, or hang up instantly.

- **Stable Long-Context Caching & Parallel MCP**: Keeps long sessions fast and cost-efficient by offloading redundant visual history while preserving KV-Cache reuse. Read-only MCP tools run in parallel with a short-lived read cache that invalidates automatically on writes or reconnects.

- **Cross-Surface QQ Companion, Living 2D Pet & One-Click Desk Tidy**: Continue conversations between mobile and desktop over QQ under the same 3-tier privacy boundaries, paired with a living 2D desktop companion that avoids sidebars and composers plus one-click desk tidy—moving only, never deleting, with instant restore.

---

## Download (Windows x64 · `.msi`)

- **Release Page**: [Avenlo v2.0.0 Release](https://github.com/Hapibit/Avenlo/releases/tag/v2.0.0)
- **Windows Full Installer**: [`Avenlo-2.0.0-win-x64.msi`](https://github.com/Hapibit/Avenlo/releases/download/v2.0.0/Avenlo-2.0.0-win-x64.msi) (`444.2 MiB`, Windows Installer `.msi` with bundled offline scanned-PDF OCR)
  - SHA-256: `4f5e14127891c0415962f96a1332170a1059e894ca091eb7ce5918ad1fe7d019`
- **Official Launch Film**: [`Avenlo-2.0-Launch-Promo.mp4`](https://github.com/Hapibit/Avenlo/releases/download/v2.0.0/Avenlo-2.0-Launch-Promo.mp4) (`1080p 30fps · BT.709 · 19.5 MiB · 00:46`, screen-native 3D motion &amp; live Avenlo native demos)
  - SHA-256: `9d332bc5ff50682163261c275617a698ef22aa27646f47a671f3d07ac04ffec2`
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
