# DeepSeek Harness Python Runtime

English | [中文](README.zh.md)

Python runtime carrier package for driving DeepSeek Harness as a subprocess over newline-delimited JSON-RPC on stdio.

> Note: The standalone `python/sdk/` (`deepseek-harness-sdk`) package was trimmed from this Avenlo workspace, while `python/sdk-runtime/` (`deepseek-harness-runtime-bin`) remains workspace-pinned to preserve the runtime closure and packaging hooks.

## Packages

| Directory | Dist / module | Role |
|---|---|---|
| [sdk-runtime](sdk-runtime/README.md) | `deepseek-harness-runtime-bin` / `deepseek_harness_runtime` | Workspace-pinned bundled `dsh` CLI executable and native sidecars |

## Behavior

The runtime carrier packages the `dsh` CLI (`sdk`, `sdk-minimal`, and `web` profiles plus frontend assets) into a platform executable so subprocess callers need no system Node.js. Every launch requires an explicitly selected Harness home (`DSH_HOME`); Python never silently reads `~/.dsh`. The [runtime carrier reference](sdk-runtime/README.md) owns runtime selection, profiles, resource downloads, and external plugin management.

## Contributor workflows

The [Python contributor workflows](development.md) cover building runtime artifacts, running local verification, source-mode development, and wheel staging.
