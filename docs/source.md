# Avenlo source

English | [中文](source.zh.md)

[Architecture](../docs/architecture.md) · [Development](../docs/development.md) · [Safety](../docs/project/SAFETY.md)

Run the commands below from the repository root, the build directory for Avenlo.

## Directory guide

| Task | Start here |
| --- | --- |
| Launch and package | [Desktop](../apps/desktop/) · [Web](../apps/web/) · [CLI](../apps/cli/) |
| Change companion, memory, knowledge or voice behavior | [Avenlo services](../packages/avenlo/) · [Service reference](../docs/subsystems/avenlo-services.md) |
| Change the interface or defaults | [Client components](../packages/client/) · [App configuration](../packages/bundle/web-app/avenlo.patch.yml) · [Design](../DESIGN.md) |
| Inspect the session loop and tool execution | [Runtime](../packages/core/) · [Package map](../packages/README.md) |
| Run checks and benchmarks | [Scripts](../scripts/) · [Benchmarks](../benchmarks/BENCHMARK.md) · [Replay fixtures](../snapshots/) |
| Locate platform dependencies | [Native modules](../native/) · [Python SDK](../python/) · [Vendored sources](../vendor/) · [Dependency patches](../patches/) |
| Maintain documentation | [Docs](../docs/) · [Website](../website/) |

<a id="run"></a>

## Run from source

Use Node.js `^24.22.3 || >=26.13.1` and pnpm `11.28.5`.

```sh
pnpm install --frozen-lockfile
pnpm run build
pnpm run start:desktop
```

For a browser preview run `pnpm run start:web`. Use `pnpm run dev:web` to watch for changes. Check the [project conventions](../AGENTS.md) and [testing guide](../docs/testing.md) before committing.

## Build files

[Vitest configurations](../config/vitest/) · [Contribution guide](../docs/project/CONTRIBUTING.md) · [Brand guidelines](../docs/project/BRAND_GUIDELINES.md)

The compiler, test runner and workspace read the `tsconfig*`, `vitest*` and `pnpm-*` files at this level. Dependencies live in `node_modules/`. Builds write to package-level `lib/` directories, `apps/web/dist/` and `apps/desktop/.desktop-build/`. Coverage reports go to `coverage/`.

Avenlo uses the DeepSeek Harness session runtime and Cordis plugin architecture. The upstream citation and licensing details follow.

## Citation

```bibtex
@misc{deepseek-harness2026,
  title={DeepSeek Harness: Everything is a Plugin},
  author={DeepSeek-AI},
  year={2026},
  publisher={GitHub},
  howpublished={\url{https://github.com/deepseek-ai/deepseek-harness}},
}
```

## License

[MIT](../LICENSE)

Third-party dependencies and their licenses are disclosed in [THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md).
