# AGENTS.md

Avenlo runtime workspace built on Cordis / `dsh`. Read [DESIGN.md](DESIGN.md) for UI/visual rules and [docs/architecture.md](docs/architecture.md) before changing `packages/`.

## Non-Negotiables & Guardrails

- **Protected zones**: Never edit `packages/core/*`, `pnpm-lock.yaml`, or user `~/.dsh`. Never commit secrets, tokens, or `.env` (`.env.example` only).
- **Pre-stable APIs & persistence**: Update every consumer on breaking changes; never overwrite or delete committed session generations; SQLite uses monotonic `SCHEMA_VERSION` ([format status](docs/session-format-status.md), [persistence review](docs/cookbook/reviewing-persistence-type-changes.md)).
- **Launch & composition**: Supported Node apps boot only through `dsh` profiles ([rule](docs/architecture.md#application-launch)). Avenlo disables DeepSeek account login and outbound telemetry (`disabled: true`) by default in `packages/bundle/{base,web-app}/cordis.patch.yml`.

## Layout

- `apps/`: `desktop` (Electron), `desktop-host`, `web` (Vite), `cli` (`dsh`), `plugin-market-generator`
- `packages/avenlo/`: 9 Avenlo domain services (`memory`, `companion`, `knowledge`, `graph`, `explain`, `practice`, `observation`, `pet`, `voice`)
- `packages/client/`: Web/Desktop UI plugins (`ui-avenlo-*`, `ui-chat`, `ui-commands`, `ui-plugin-manager`, etc.; see [packages/client/AGENTS.md](packages/client/AGENTS.md))
- `packages/{compaction,guard,mcp,subagent,core,bundle,...}/`: Harness runtime & extension seams ([packages/README.md](packages/README.md), [packages/AGENTS.md](packages/AGENTS.md))
- `config/`: auxiliary Vitest configs (`config/vitest/`) & `config/jscpd.json`; `docs/`: architecture & specs ([docs/AGENTS.md](docs/AGENTS.md)); `scripts/`: gates & generators; `vendor/` & `native/`: pinned Cordis & native addons

## Commands

```sh
pnpm install                                  # pnpm workspaces (Node ^22.19 || >=24)
pnpm run build                                # build:artifacts (tsc + tsdown + web) + build:check
pnpm run dev:web | start:web | start:desktop  # run Web or Desktop locally
pnpm run typecheck | lint | test              # typecheck, oxlint, unit tests
pnpm run verify-avenlo-invariants             # Avenlo service & @Remote invariants
pnpm run doc-sync                             # documentation links, budgets, pairing & catalogs
```

### Run relevant checks locally

- Match verification to the surface changed (`typecheck`, targeted `vitest run`, `verify-avenlo-invariants`, `verify-client-ui-i18n`, `verify-no-unknown-casts`, `doc-sync`) and report only commands actually executed; never rerun the full CI matrix unnecessarily ([docs/testing.md](docs/testing.md)).
- After `build:artifacts`, run `build:check` (or `pnpm run build`) before claiming a build green. For browser automation needing the in-page directory picker, pass `--patch apps/web/tests/pin-browse-picker.overlay.yml`.
- Automated gates already enforce `strict: true`, `no-unknown-casts`, `client-ui-i18n`, `cordis-config`, `export-jsdoc`, `concrete-terms`, `md-wrap`, `md-links`, and `translation-pairing`—fix failures at the root instead of disabling rules.

## Conventions

- **Packages & ESM**: Workspace packages use `@deepseek-ai/dsh-<name>` (`workspace:*`); vendor is [rescoped](docs/rescope.md) and `private: true`. Harness packages declare `@deepseek-ai/cordis` in `peerDependencies`/`devDependencies`. Use ESM everywhere, package names across packages, and `.ts` in relative imports; keep source plane (`src` via `tsconfig.base.json`) separate from built `lib/`.
- **Cordis lifecycle**: Every registration goes through `ctx.effect()` / `ctx.on()` and returns a disposer; waterfall listeners must call `next()` ([primer](docs/cordis-primer.md#cordis-waterfall-semantics)). Put new behavior in plugins, not `agent-loop`.
- **State, boundaries & types**: Model illegal states out with discriminated unions (`assertNever` on closed unions) and `Branded<B>` cross-boundary IDs. Validate at external boundaries (config, JSON, files, wire, IPC) and trust static types in-process; make defaults explicit in `resolve(request): Spec`, never hidden `?? default` inside `run()`.
- **Model-visible ⟺ logged**: Anything sent to a model must be reconstructable from the session log. Deployment tunables belong in validated `Config` fields, not hardcoded constants.
- **Errors & docs**: Fail loud on misconfiguration; never swallow errors (an empty `catch` must name the error and why over a single statement). Update affected READMEs (EN/ZH paired) and JSDoc together; read [docs/defensive-patterns/README.md](docs/defensive-patterns/README.md) before changing lifecycles, concurrency, or subprocesses.
