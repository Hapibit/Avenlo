<div align="center">

<img src="apps/desktop/resources/icon.svg" width="84" height="84" alt="Avenlo" />

# Avenlo

**An open-source AI companion that knows you, stays by your side, and never thinks in your place.**

Chat, co-edited graphs, interactive explainers, a private knowledge base, and reversible long-term memory in one native workspace—every file stays on your drive, and every boundary stays under your control.

[Download for Windows (v1.0.0)](https://github.com/Hapibit/Avenlo/releases/tag/v1.0.0) ·
[Launch Film](https://github.com/Hapibit/Avenlo/releases/download/v1.0.0/Avenlo-1.0-Launch-Promo.mp4) ·
[Preview](#desktop-preview) ·
[Features](#core-features) ·
[Build from Source](#build-from-source) ·
[Architecture](docs/subsystems/avenlo-services.md)

[简体中文](README.md) | English

<br />

<a href="https://github.com/Hapibit/Avenlo/releases/download/v1.0.0/Avenlo-1.0-Launch-Promo.mp4">
  <img src="docs/assets/showcase/promo-cover.jpg" width="100%" alt="Watch the Avenlo 1.0 Official Launch Film (01:08)" />
</a>

<sub>Click the cover to watch or download the official launch film (01:08, live desktop demo with original score)</sub>

</div>

---

## Desktop Preview

<table>
  <tr>
    <td width="50%" align="center">
      <img src="docs/assets/showcase/explain-practice-light.png" alt="Interactive explainers and Practice Guard (Light)" />
      <br />
      <sub><b>Interactive Explainers &amp; Practice Guard</b> · Tweak parameters live in chat to grasp concepts, while core code stays yours to write</sub>
    </td>
    <td width="50%" align="center">
      <img src="docs/assets/showcase/graph-workbench-dark.png" alt="Live graph workbench alongside chat (Dark)" />
      <br />
      <sub><b>Live Graph Workbench</b> · Chat on the left, co-edit architecture and knowledge maps on the right</sub>
    </td>
  </tr>
  <tr>
    <td width="50%" align="center">
      <img src="docs/assets/showcase/companion-light.png" alt="AI companion personality, mood, and daily rhythm (Light)" />
      <br />
      <sub><b>AI Companion with Personality &amp; Rhythm</b> · Customize tone, atmosphere, and daily schedule freely</sub>
    </td>
    <td width="50%" align="center">
      <img src="docs/assets/showcase/memory-control-dark.png" alt="Transparent and controllable long-term memory (Dark)" />
      <br />
      <sub><b>Transparent, Controllable Memory</b> · Sensitive updates ask before saving; edit or undo anything in one click</sub>
    </td>
  </tr>
</table>

---

## Core Features

- **Interactive Explainers & Practice Guard**
  When an algorithm or system gets hard to follow, Avenlo skips walls of text and builds a hands-on interactive experiment right inside chat so you can adjust parameters and see how it works. Turn on Practice Guard around your core directories, and Avenlo sticks to scaffolding and hints—leaving the key implementation for you to write yourself.

- **Live Graph Workbench**
  Open a canvas right beside your conversation to map out architectures, flowcharts, and knowledge structures as you talk. Click any node to keep exploring from there and untangle complex ideas together.

- **Your Local Knowledge Base**
  Drop in papers, scanned PDFs, Word, Excel, PowerPoint decks, notes, and source code to ask questions right away. Everything stays on your computer, and every answer points straight back to the exact source page.

- **Transparent Long-Term Memory & AI Companion**
  Avenlo remembers your habits, project context, and easy-to-forget concepts so it grows more helpful over time. Every memory is visible, sensitive changes ask for confirmation before saving, and anything can be edited or rolled back in one click. You can also tailor your companion's personality, speaking style, and daily routine.

- **Screen Assistance & Live Voice**
  Avenlo can understand what is on your screen, with strict separation between view-only assistance and taking action—and a one-click revoke control always pinned at the top. Press a shortcut to jump into live voice chat and move seamlessly between speech and text.

- **Desktop Companion & One-Click Desk Tidy**
  Pin a custom 2D companion to your desktop to keep you company and remind you of tasks. When your desktop gets cluttered, organize files into clean categories in one click—moving only, never deleting, with instant one-click restore.

---

## Download (Windows x64)

- **Release Page**: [Avenlo v1.0.0 Release](https://github.com/Hapibit/Avenlo/releases/tag/v1.0.0)
- **Full Installer (Recommended)**: [`Avenlo-1.0-Setup.exe`](https://github.com/Hapibit/Avenlo/releases/download/v1.0.0/Avenlo-1.0-Setup.exe) (`431.5 MiB`, ready out of the box with offline support for reading scanned documents)
  - SHA-256: `fb46ceef96aa14753391bc71d86640b71b19f592da6eeca921c7b98cc0d26b1c`
- **Lite Installer**: [`Avenlo-1.0-Setup-Lite.exe`](https://github.com/Hapibit/Avenlo/releases/download/v1.0.0/Avenlo-1.0-Setup-Lite.exe) (`374.0 MiB`, omits offline scanned-PDF recognition for a smaller download)
  - SHA-256: `e9a05185119d8031962a6151ad584834b7257132efcadf5a1e08663bbd3553e8`
- **Official Launch Film**: [`Avenlo-1.0-Launch-Promo.mp4`](https://github.com/Hapibit/Avenlo/releases/download/v1.0.0/Avenlo-1.0-Launch-Promo.mp4) (720p · 7.91 MB, 01:08)

> This open-source installer is currently unsigned. If Windows SmartScreen appears, verify that the SHA-256 checksum matches above and choose **Run anyway**. Once opened, click **Settings** in the bottom-left corner and add a DeepSeek or Alibaba Cloud Model Studio (Bailian) API key to get started.

---

## Build from Source

Requirements: Node `^22.19.0 || >=24.0.0`, `pnpm@11.28.5`.

```bash
pnpm install --frozen-lockfile
pnpm run verify-avenlo-invariants
pnpm run build:lib && pnpm run build:web
```

See the [Avenlo Service Catalog](docs/subsystems/avenlo-services.md) and [Development Guide](docs/development.md) for module contracts and technical architecture.

---

## Acknowledgments

- [DeepSeek Harness (`0.2.1-rc.5`)](https://github.com/deepseek-ai/deepseek-harness) — Core native session runtime and plugin architecture foundation.
- [PC2005-cloud/dsh-pet](https://github.com/PC2005-cloud/dsh-pet) (code under MIT; bundled demo character animations under CC BY-NC-SA 4.0, original work by **溟月 / 上善无形**, character design by **ZipZipPipe**) — Reference for desktop pet playback and reminders, plus built-in demo assets.
- [dsh-dafeiyu-home](packages/avenlo/companion/THIRD_PARTY_NOTICES.md) (MIT, xingzhu) — Reference for companion style, mood, and daily rhythm modeling.
- [@nagi-ovo/dsh-visualize](https://github.com/Nagi-ovo/dsh-visualize) (BSD-3-Clause) — Reference for inline visual card design in chat.
