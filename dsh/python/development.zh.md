# Python 贡献者工作流

[English](development.md) | 中文

根据所需的贡献者成果选择工作流：构建运行时产物、验证运行时载体或针对 Node 源码运行。包行为见[运行时载体参考](sdk-runtime/README.zh.md)。

> 说明：`python/sdk/`（`deepseek-harness-sdk`）已从本 Avenlo 工作区裁减，`python/sdk-runtime/`（`deepseek-harness-runtime-bin`）仍固定在工作区中。本仓库当前仅保留 `.github/workflows/ci.yml` 与 `.github/workflows/release-desktop.yml`（不再启用 PyPI 发布或 `python-runtime` CI 工作流）。

## 构建运行时产物

各平台可执行文件是构建产物，不检入 git。请在仓库根目录运行构建：

```sh
pnpm install
pnpm exec tsx scripts/build-exe-for-python-sdk.ts
```

所需 `lib/` 产物已存在时使用 `--skip-build`；如需选择平台，请使用 `--targets=node24-linux-x64,node24-linux-arm64,node24-macos-arm64,node24-macos-x64,node24-win-x64`。每个目标都应在其原生架构上构建。产物写入 `dist-exe/`，脚本会将所选载体同步到 `python/sdk-runtime/`。Windows 会生成 `.exe` 与 `-rg.exe`；macOS 构建还会同步 `node-pty` 所需的配套 spawn 辅助程序。

## 验证运行时

由于 `python/sdk/` 已从本工作区裁减，`python/sdk/tests/` 下的 pytest 套件不再留在仓库内。运行时载体暂存、资源裁剪与下载单测仍可通过 Vitest 运行（`scripts/build-exe-for-python-sdk*.spec.ts` 与 `scripts/python-runtime-download.spec.ts`）。仓库级测试政策见 [测试](../docs/testing.zh.md)。

匹配的 engine 包已发布时，LibreOffice Kit 负责在 macOS、Windows 和 Linux 上通过已安装的 Node API 与 CLI 检查可见的 Office 内容。将 `DSH_OFFICE_TEST_ARTIFACTS` 设为一个新目录，即可保留 Office 冒烟测试的输入、PNG、清单与失败诊断信息。

上游历史单可执行文件快照 fixture 仍保留在 `scripts/snapshots/python-sdk-single-exe/` 下供参考，而独立的 Python 冒烟脚本在仓库裁减为 Avenlo Desktop 时已移除。

使用外部安装的 `deepseek-harness-sdk` 执行交互式冒烟测试时，需要在环境变量或仓库根目录 `.env` 中设置 `DEEPSEEK_API_KEY`：

```python
from deepseek_harness import DeepSeekHarness

with DeepSeekHarness(dsh_home="/absolute/path/to/test-dsh-home") as harness:
    print(harness.run("say hi").final_response)
```

也可以导出非空 `DSH_HOME`。SDK 会拒绝可能静默使用 `~/.dsh` 的启动。

## 针对 Node 源码运行

仓库贡献者可以选择以下任一开发路径；两者都执行普通的 `dsh --profile sdk` 启动器：

- 设置 `DSH_RUNTIME_MODE=node`，在系统 Node `>=22.19` 上使用已构建的 Node 载体。构建脚本会刷新该载体，但分发物绝不会包含或自动选择它。
- 将调用方直接指向已构建 `apps/cli/lib/bin.js` 的绝对路径（显式提供 `DSH_HOME`，并按需提供 `profile` 与有序 `patches`）以直接验证当前 checkout 的 CLI。

## 构建分发包

根目录 `package.json` 的版本是工作区固定的 `python/sdk-runtime/` wheel（`deepseek-harness-runtime-bin`）的权威版本。运行时分发包仅提供五个原生平台的 wheel 包：Linux x64、Linux arm64、macOS 14 或更高版本的 arm64 与 x64，以及 Windows x64（`win_amd64`）。`0.0.1-rc.1` 之类的仓库预发布版本在 wheel 包文件名和元数据中使用规范化的 PEP 440 写法（`0.0.1rc1`）。

## 发布工作流状态

本仓库不包含用于 PyPI 发布的 GitHub Actions 自动工作流或 Python 发布打包脚本（仓库裁减为 Avenlo Desktop 时已移除 `Release (Python)` 与 `python-runtime` 作业）。如有需要，可通过 `scripts/build-exe-for-python-sdk.ts` 在本地构建并同步原生运行时可执行文件。
