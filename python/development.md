# Python contributor workflows

English | [中文](development.zh.md)

Follow the workflow for the contributor outcome you need: build runtime artifacts, validate the runtime carrier, or run against Node source. Package behavior belongs in the [runtime carrier reference](sdk-runtime/README.md).

> Note: `python/sdk/` (`deepseek-harness-sdk`) was trimmed from this Avenlo workspace, while `python/sdk-runtime/` (`deepseek-harness-runtime-bin`) remains workspace-pinned. GitHub Actions in this repository currently maintains only `.github/workflows/ci.yml` and `.github/workflows/release-desktop.yml` (no Python PyPI release or `python-runtime` CI workflow is active here).

## Build runtime artifacts

Platform executables are build artifacts and are not checked into git. Run the build from the repository root:

```sh
pnpm install
pnpm exec tsx scripts/build-exe-for-python-sdk.ts
```

Use `--skip-build` when the required `lib/` artifacts already exist, or `--targets=node24-linux-x64,node24-linux-arm64,node24-macos-arm64,node24-macos-x64,node24-win-x64` to select platforms. Build each target on its native architecture. Products land in `dist-exe/` and the script syncs the selected carriers into `python/sdk-runtime/`. Windows emits `.exe` and `-rg.exe`; macOS also syncs the matching spawn helper required by `node-pty`.

## Validate the runtime

Because `python/sdk/` was trimmed from this workspace, pytest suites under `python/sdk/tests/` are no longer present in-tree. Runtime carrier staging, asset pruning, and resource-download unit tests remain runnable through Vitest (`scripts/build-exe-for-python-sdk*.spec.ts` and `scripts/python-runtime-download.spec.ts`). For repository-wide test policy, see [Testing](../docs/testing.md).

LibreOffice Kit owns visible Office content checks through its installed Node API and CLI on macOS, Windows, and Linux when matching engine packages are published. Set `DSH_OFFICE_TEST_ARTIFACTS` to a new directory to retain Office smoke inputs, PNGs, manifests, and failure diagnostics.

Historical upstream single-executable snapshot fixtures remain under `scripts/snapshots/python-sdk-single-exe/` for reference, while the standalone Python smoke harness was removed when trimming this repository to Avenlo Desktop.

An interactive smoke test with an external `deepseek-harness-sdk` installation needs `DEEPSEEK_API_KEY` in the environment or repository-root `.env`:

```python
from deepseek_harness import DeepSeekHarness

with DeepSeekHarness(dsh_home="/absolute/path/to/test-dsh-home") as harness:
    print(harness.run("say hi").final_response)
```

Alternatively export a non-empty `DSH_HOME`. The SDK rejects a launch that would silently use `~/.dsh`.

## Run against Node source

Repository contributors can select either development route; both execute the normal `dsh --profile sdk` launcher:

- Set `DSH_RUNTIME_MODE=node` to use the built Node carrier on system Node `>=22.19`. The build script refreshes this carrier, but distributions never include or auto-select it.
- Point the caller directly at the absolute built `apps/cli/lib/bin.js` path (with an explicit `DSH_HOME`, plus `profile` and ordered `patches` as needed) to exercise the checkout's CLI directly.

## Build distributions

The root `package.json` version is authoritative for the workspace-pinned `python/sdk-runtime/` wheel (`deepseek-harness-runtime-bin`). The runtime distribution is wheel-only across five native targets: Linux x64, Linux arm64, macOS 14 or newer on arm64 and x64, and Windows x64 (`win_amd64`). Prerelease repository versions such as `0.0.1-rc.1` use their normalized PEP 440 spelling (`0.0.1rc1`) inside wheel filenames and metadata.

## Release workflow status

This repository does not ship automated GitHub Actions workflows or Python release-packaging scripts for PyPI publication (`Release (Python)` and `python-runtime` CI jobs were removed when trimming the repository to Avenlo Desktop). Use `scripts/build-exe-for-python-sdk.ts` to build and sync native runtime executables locally if needed.
