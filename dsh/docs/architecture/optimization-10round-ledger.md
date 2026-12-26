# Avenlo 10-Round Optimization Ledger

English | [中文](optimization-10round-ledger.zh.md)

This ledger tracks the 10-round Phase B performance and architecture optimization campaign from the `release/dsh-0.4-avenlo` baseline anchor to the final `release/dsh-0.4-avenlo-opt10` target. Every round records same-baseline numbers emitted by `scripts/bench-avenlo-opt.ts`, links any shared-upstream file edits registered in [Avenlo Base Modifications Ledger](avenlo-base-modifications.md), and enforces reproducible proof before advancing.

## Methodology

Every optimization round follows the `Explain the Number` contract under identical local hardware (`win32`, `x64`) and pinned Node.js runtime (`v24.24.0`). Warmup runs execute before timed samples so JIT compilation and OS filesystem warming do not skew the measurement window. Each metric reports sample count, `median`, `p95`, `mean`, `min`, and `max` in machine-readable JSON via `pnpm exec tsx scripts/bench-avenlo-opt.ts --round=<N> --phase=before|after [--compare=<before-json>]`.

Any change that fails to demonstrate a reproducible improvement under identical sample conditions, introduces a functional or latency regression, or increases reader load without measurable benefit is reverted automatically before the round closes.

## 10-Round Summary

| Round | Target Focus | Status | Baseline Anchor | Before Summary | After Summary | Speedup / Delta |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| Opt R1 | Cold start, CLI lazy boot & `app-boot` preflight/meta/resolver hot paths | done (`opt/r1-green`, 6–0 PASS, mean 9.80/10) | `release/dsh-0.4-avenlo` | CLI 128.07 ms; preflight 31.48 ms; meta 40.77 ms; resolver 74.20 ms | CLI 75.87 ms; preflight 2.74 ms; `PluginPackages.metaOf` 0.76 ms; resolver (warm repeat) 2.36 ms | **1.69x** CLI, **11.48x** preflight, **53.71x** `PluginPackages.metaOf`, **31.43x** repeat resolver |
| Opt R2 | LLM hot path, serialization, SSE fast-path & KV-Cache zero-overhead | pending | `release/dsh-0.4-avenlo` | pending | pending | pending |
| Opt R3 | Long-context compaction, CJK pricing, AgentFold & 5-tier micro-compaction | pending | `release/dsh-0.4-avenlo` | pending | pending | pending |
| Opt R4 | Memory SOTA quality (bi-temporal, admission, idle scheduler, cold tier), SQLite & 100 MB streaming knowledge | pending | `release/dsh-0.4-avenlo` | pending | pending | pending |
| Opt R5 | Electron desktop, pet animation, Skydive capture/UIA & voice low-latency | pending | `release/dsh-0.4-avenlo` | pending | pending | pending |
| Opt R6 | React 19 render perf, `@xyflow/react` graph, virtual lists & frontend bundle slimming | pending | `release/dsh-0.4-avenlo` | pending | pending | pending |
| Opt R7 | Tool execution layer, large-repo search/edit, MCP LRU & QQ concurrency | pending | `release/dsh-0.4-avenlo` | pending | pending | pending |
| Opt R8 | Deep Poteto `gardener` sweep (dead code, `Comment Sicko`, 30s Reader Load) | pending | `release/dsh-0.4-avenlo` | pending | pending | pending |
| Opt R9 | Type safety, boundary invariants & 7-layer structural AST/lint/property gates | pending | `release/dsh-0.4-avenlo` | pending | pending | pending |
| Opt R10 | Full-stack endurance soak, Windows packaging & `release/dsh-0.4-avenlo-opt10` sign-off | pending | `release/dsh-0.4-avenlo` | pending | pending | pending |

## Opt Round 1 Baseline and Results

Opt Round 1 baselines were captured on `win32` (`x64`) with Node `v24.24.0` against the `release/dsh-0.4-avenlo` baseline anchor. Zero shared-upstream files governed by [Avenlo Base Modifications Ledger](avenlo-base-modifications.md) were modified in Opt Round 1 after the V8 compile-cache experiment was reverted under our empirical revert policy.

**Root-cause attribution (`Explain the Number`) & reverted experiment**:
- **Reverted — V8 `enableCompileCache()` (`Explain the Number` + Security)**: Empirical probes on Windows NTFS showed `enableCompileCache()` regressed `--dump-default-config` warm median by `+2.68 ms` (`+1.32%`) and incurred `+97 to +365 ms` cold-write penalties across 137–403 modules while introducing shared-temp isolation risk. All compile-cache plumbing across `apps/cli`, `apps/desktop`, and `apps/desktop-host` was reverted cleanly.
- `r1.cli_version_cold_ms` (`1.69x`, `-40.76%`): `apps/cli/src/bin.ts` previously imported `@deepseek-ai/dsh-app-boot` eagerly (pulling 139 modules including `ajv`, `yaml`, `semver`, `cordis`) solely to read `version`. Reading `apps/cli/package.json` directly (with `ENOENT` fallback to `../../package.json` for `lib/types/bin.js`) and deferring `@deepseek-ai/dsh-app-boot` to `profile`/`plugin`/`dump` branches cut ~52 ms of cold startup parse/eval.
- `r1.app_boot_preflight_120rows_ms` (`11.48x`, `-91.29%`): Per-invocation `PreflightMemo` in `compatibility-preflight.ts` eliminates redundant `realpathSync`, ancestor `package.json` walks, `JSON.parse(readFileSync)`, `getDshRuntimeVersion()`, and `evaluatePluginCompatibility` across rows sharing packages, while using a non-builtin lookup sentinel to prevent search-path cache poisoning without skipping builtin-named npm subpaths.
- `r1.app_boot_read_plugin_meta_40x_ms` (`53.71x`, `-98.14%`): Direct stateless `readPluginMeta()` stays 100% live (`40.459 ms` reference) to guarantee zero NTFS mtime/symlink-retarget staleness; generation-scoped bounded LRU caching (`512` entries, defensive cloning, excluding `linkedRoots` & errors, atomically cleared on `replace()`/`dispose()`) in `PluginPackages.metaOf()` drops 40 repeated lookups to `0.759 ms`.
- `r1.app_boot_resolver_compile_lookup_ms` (`31.43x`, `-96.82%` on warmed repeat in-isolate installs): Isolating `internalModules()` to a lazy per-isolate singleton removes ~68 ms/install of repeated `node-addon-require-builtin` lookups across reloads, multi-profile hosts, and test runs (first-ever cold isolate install remains `~71.6 ms`, `~1.04x`), combined with `compileResolution` canonical-path deduplication and bounded (`2048`) profile-scoped `CompiledResolution` caches.

| Metric | Samples | Before Median | Before p95 | After Median | After p95 | Speedup / Delta |
| :--- | ---: | ---: | ---: | ---: | ---: | ---: |
| `r1.cli_version_cold_ms` | 7 | 128.072 ms | 130.642 ms | 75.873 ms | 84.222 ms | **1.688x** (-40.76%) |
| `r1.cli_dump_config_nocache_ms` | 5 | 208.443 ms | 210.823 ms | 201.608 ms | 204.481 ms | **1.034x** (-3.28%) |
| `r1.app_boot_preflight_120rows_ms` | 25 | 31.477 ms | 35.295 ms | 2.742 ms | 3.005 ms | **11.480x** (-91.29%) |
| `r1.app_boot_read_plugin_meta_40x_ms` (`PluginPackages.metaOf`) | 25 | 40.769 ms | 43.016 ms | 0.759 ms | 1.064 ms | **53.714x** (-98.14%) |
| `r1.app_boot_read_plugin_meta_direct_40x_ms` (live uncached ref) | 25 | 40.769 ms | 43.016 ms | 40.459 ms | 44.191 ms | 1.008x (-0.76%) |
| `r1.app_boot_resolver_compile_lookup_ms` (warm repeat in-isolate) | 20 | 74.201 ms | 74.792 ms | 2.361 ms | 2.702 ms | **31.428x** (-96.82%) |
