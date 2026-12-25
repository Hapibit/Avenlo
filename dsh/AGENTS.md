# AGENTS.md

Avenlo runtime workspace built on Cordis / `dsh`. Read [DESIGN.md](DESIGN.md) for visual tokens and [docs/architecture.md](docs/architecture.md) before changing `packages/`.

## Guardrails

- **Protected zones**: never edit `packages/core/*`, `pnpm-lock.yaml`, `pnpm-workspace.yaml`, `docs/assets/showcase/*`, or `~/.dsh`. Never read or commit `.env`, secrets, or tokens (`.env.example` only).
- **Persistence & launch**: update every consumer on breaking changes; never overwrite committed session generations; SQLite uses monotonic `SCHEMA_VERSION` ([format status](docs/session-format-status.md), [persistence review](docs/cookbook/reviewing-persistence-type-changes.md)). Supported Node apps boot only via `dsh` profiles ([rule](docs/architecture.md#application-launch)); DeepSeek login and telemetry remain `disabled: true` in `packages/bundle/{base,web-app}/cordis.patch.yml`.

## Layout

- `apps/`: `desktop` (Electron), `desktop-host`, `web` (Vite), `cli` (`dsh`), `plugin-market-generator`
- `packages/avenlo/`: 10 Avenlo domain services (`memory`, `companion`, `knowledge`, `graph`, `explain`, `practice`, `observation`, `pet`, `voice`, `qq`)
- `packages/client/`: Web/Desktop UI plugins (`ui-avenlo-*`, `ui-chat`, `ui-commands`, `ui-plugin-manager`, etc.; [packages/client/AGENTS.md](packages/client/AGENTS.md))
- `packages/{compaction,guard,mcp,subagent,core,bundle,...}/`: harness runtime & extension seams ([packages/README.md](packages/README.md), [packages/AGENTS.md](packages/AGENTS.md))
- `config/`: Vitest & jscpd configs; `docs/`: specs ([docs/AGENTS.md](docs/AGENTS.md)); `scripts/`: gates & generators; `vendor/` & `native/`: pinned Cordis & native addons

## Commands

```sh
pnpm install                                  # pnpm workspaces (Node ^22.19 || >=24)
pnpm run build                                # build:artifacts (tsc + tsdown + web) + build:check
pnpm run dev:web | start:web | start:desktop  # run Web or Desktop locally
pnpm run typecheck | lint | test              # typecheck, oxlint, unit tests
pnpm run verify-avenlo-invariants             # Avenlo service, desktop, and @Remote invariants
pnpm run doc-sync                             # links, budgets, pairing, type-equiv & catalogs
```

### Run relevant checks locally

- Match verification to the changed surface and report only executed commands; never rerun the full CI matrix unnecessarily ([docs/testing.md](docs/testing.md)).
- Always run `build:check` after `build:artifacts` before claiming a build green. For browser automation needing the in-page directory picker, pass `--patch apps/web/tests/pin-browse-picker.overlay.yml`.
- Fix root causes instead of weakening automated gates (`package.json` / `scripts/run-gates.ts` own the standing gate inventory).

## Conventions

- **Packages & ESM**: workspace packages use `@deepseek-ai/dsh-<name>` (`workspace:*`); vendor is [rescoped](docs/rescope.md) and `private: true`. Use ESM everywhere, package names across packages, `.ts` in relative imports, and keep `src/` separate from built `lib/`.
- **Cordis lifecycle**: register through `ctx.effect()` / `ctx.on()` returning disposers; waterfall listeners must call `next()` ([primer](docs/cordis-primer.md#cordis-waterfall-semantics)). Put new behavior in plugins, not `agent-loop`.
- **Types, boundaries & defaults**: model illegal states out with discriminated unions (`assertNever`) and `Branded<B>` IDs. Validate at external boundaries and trust static types in-process; resolve defaults explicitly in `resolve(request): Spec`, never hidden `?? default` inside `run()`.
- **Model-visible ⟺ logged**: anything sent to a model must be reconstructable from the session log. Deployment tunables live in validated `Config` fields, not hardcoded constants.
- **Errors & docs**: fail loud on misconfiguration; never swallow errors (an empty `catch` must name the error and reason over a single statement). Sync affected READMEs (EN/ZH paired) and JSDoc in the same change; read [docs/defensive-patterns/README.md](docs/defensive-patterns/README.md) before changing lifecycles, concurrency, or subprocesses.

## Skydive & Settings

- **Skydive & live control**: follow [packages/avenlo/observation/AGENTS.md](packages/avenlo/observation/AGENTS.md) for `observation`, `voice`, `ui-avenlo-observation`, and `apps/desktop` Skydive surfaces (`currentSkydiveInstruction` gating, Stop vs `×` semantics, `FREEFALL-LICENSE.txt`).
- **Web client & settings UI**: follow [packages/client/AGENTS.md](packages/client/AGENTS.md) (check both themes and run voice client tests explicitly).
