---
description: "MCP client bridge for deployments and maintainers choosing, configuring, or debugging connections to external MCP servers whose tools register on ctx.tools."
kind: "package-reference"
---

# @deepseek-ai/dsh-mcp-client

English | [中文](README.zh.md)

## Summary

`dsh-mcp-client` lets the model use tools and resources from external Model Context Protocol (MCP) servers while keeping prompt-token overhead bounded. Configure one server per entry; its tools use names such as `mcp__github__create_issue`. By default (`deferLoading: 'auto'`), servers exposing more than 8 tools defer non-eager tool schemas behind a local BM25 `search_tools` tool (`mcp__<serverName>__search_tools`), compact JSON Schemas (`compactSchemas: true`), memoize short-TTL `readOnlyHint: true` calls (`McpReadCache`), and spill oversized outputs over `maxResultChars` into a per-generation `McpResultStore` readable via a lazily registered `read_result` tool. Live connections register into the root-scoped `McpRuntimeRegistry` for UI inspection and diagnostics. No server is enabled by default. Shipped profiles already provide [shared resource discovery and reading](../mcp-resources/README.md). Server instructions join the logged system prompt as literal text; MCP prompt templates are unsupported.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Further Exploration](#further-exploration)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package

Add `dsh-mcp-client` when the model should call tools from an external MCP server as if they were native. Give each server a unique name and transport. The official SDK selects the 2026-07-28 protocol when available and falls back to supported legacy revisions. Choose stdio for a local program and Streamable HTTP for a service; stdio negotiation starts a temporary probe process before the serving process.

### Minimal configuration

Add one entry per server; nothing else is required. After the harness starts, servers with up to `deferLoadingThreshold` (`8`) tools register their tools eagerly; larger servers default (`deferLoading: 'auto'`) to registering their tools with `deferLoading: true` alongside an eager `mcp__<serverName>__search_tools` BM25 search tool (except upstream names pinned in `eagerTools`).

```yaml
- id: mcp-github
  name: '@deepseek-ai/dsh-mcp-client'
  config:
    serverName: github
    transport: stdio
    command: npx
    args: ['-y', '@modelcontextprotocol/server-github']
    env:
      GITHUB_TOKEN: !!js process.env.GITHUB_TOKEN

- id: mcp-web
  name: '@deepseek-ai/dsh-mcp-client'
  config:
    serverName: web
    transport: streamable-http
    url: http://localhost:3000/mcp
    headers:
      Authorization: !!js '`Bearer ${process.env.MCP_TOKEN}`'
```

| Field | Default | Meaning |
|---|---|---|
| `transport` | required | `stdio` or `streamable-http` |
| `serverName` | required | Namespace for the server's tool names; `[A-Za-z0-9_-]{1,32}`, unique inside one registration scope |
| `command` / `args` / `env` / `cwd` | — | stdio: executable, arguments, extra env merged over scrubbed ambient env, working directory |
| `url` / `headers` | — | streamable-http: endpoint URL and extra request headers |
| `toolCallTimeoutMs` | `60,000` | Timeout per `tools/call` or resource request |
| `maxInstructionBytes` | `32,768` | Maximum UTF-8 bytes of server instructions including attribution; an oversized value rejects the connection |
| `failOnStartupError` | `false` | Reject plugin activation when the initial connection or tool synchronization fails |
| `reconnect.enabled` | `true` | Reconnect automatically after a lost connection |
| `reconnect.initialDelayMs` | `500` | First reconnect delay; doubles per consecutive failed attempt |
| `reconnect.maxDelayMs` | `30,000` | Backoff ceiling; also the uptime after which the attempt budget resets |
| `reconnect.maxAttempts` | `10` | Consecutive failed attempts per outage before giving up |
| `deferLoading` | `'auto'` | `'auto'` defers tools when tool count exceeds `deferLoadingThreshold`; `true` defers all except `eagerTools`; `false` keeps all tools eager |
| `deferLoadingThreshold` | `8` | Upstream tool-count threshold above which `deferLoading: 'auto'` activates deferral (integer `>= 1`) |
| `eagerTools` | `[]` | Raw upstream MCP tool names kept eager even when deferred loading is active |
| `maxResultChars` | `65,536` | Maximum model-facing text characters kept before deterministic head/tail truncation and spillover into `McpResultStore` |
| `compactSchemas` | `true` | Strip non-semantic JSON Schema metadata noise (`$schema`, `$id`, `$comment`, `examples`, blank `description`, `deprecated: false`, redundant property `title`s) via `compactToolInputSchema` |
| `readCacheTtlMs` | `15,000` | Short-TTL memoization and in-flight coalescing window (ms) for `readOnlyHint: true` tools via `McpReadCache`; `0` disables |

The generated [configuration catalog](../../../docs/config-catalog.md#deepseek-aidsh-mcp-client) is the exhaustive source for every accepted field.

After startup, the server's tools appear as `mcp__<serverName>__<tool>` — try a prompt that uses one. If the initial connection fails, the harness still starts but no tools from that server appear, and an error is logged. Setting `failOnStartupError: true` rejects plugin activation; [app-boot's startup policy](../../boot/app-boot/README.md) still permits an optional MCP entry to fail without aborting the harness.

### Tool naming and coexistence

The model sees each tool under a stable server-qualified name: `mcp__<serverName>__<rawName>`, for example `mcp__github__create_issue` — the same naming shape Claude Code and Codex use. Names stay stable while the server keeps the same tool name, so session history and permission rules survive restarts and reloads. Two servers can both offer a tool named `search` and coexist as `mcp__github__search` and `mcp__web__search`.

- Two servers publishing the same tool name (for example `search`) coexist under their own namespaces.
- Two entries using the same server name: the later one fails to load with a clear error.
- A server that lists the same tool twice gets its tool list rejected as invalid, and the previous tool set stays active.
- The SDK owns discovery pagination and its page limit. A discovery failure preserves the previous tools; malformed cursor chains follow the SDK's behavior.
- An update that conflicts with an already-registered tool name is rejected entirely — you never get a partial tool set from that server.

### Calling tools, deferred discovery, spillover, and read caching

- **Deferred loading and BM25 `search_tools` (`src/tool-search.ts`)**: When deferral is active (`deferLoading: true`, or `'auto'` with `> deferLoadingThreshold` tools), non-eager upstream tools register with `deferLoading: true` and the bridge registers an eager read-only `mcp__<serverName>__search_tools` tool backed by `McpToolSearchIndex` (English/Chinese BM25 lexical ranking with field weights and exact-name boost, skipping registration if the server already exposes `search_tools`). Searching returns matching names, descriptions, and compact parameter summaries and automatically promotes matched deferred tools into active tool declarations for direct calling.
- **Schema compaction (`src/schema-compact.ts`)**: Enabled by default (`compactSchemas: true`), `compactToolInputSchema` strips non-semantic metadata (`$schema`, `$id`, `$comment`, `examples`, empty `description`, `deprecated: false`, and redundant property `title`s) while preserving 100% of JSON Schema structural and validation semantics.
- **Result truncation and `McpResultStore` + `read_result` (`src/result-store.ts`)**: When a tool call's combined text exceeds `maxResultChars` (default `65,536`), the bridge saves the full raw payload in a per-generation bounded LRU `McpResultStore` (default 32 entries, 4M chars, 15-minute TTL, SHA-256 content dedup), lazily registers `mcp__<serverName>__read_result`, and embeds `result_id` + line count in the deterministic head/tail truncation notice so the model can paginate (`unit: 'chars' | 'lines'`) or run ReDoS-safe case-insensitive literal `query` searches with context lines.
- **Read-only memoization (`src/read-cache.ts`)**: When `readCacheTtlMs > 0` (default `15,000`), calls to upstream tools annotated with `readOnlyHint: true` share `McpReadCache` (canonical JSON key, bounded LRU, in-flight request coalescing with per-caller `AbortSignal` isolation, cloned values, never caching `isError: true`). Any non-read-only tool call on that server immediately clears the cache and bumps its invalidation epoch so pre-mutation flights cannot write stale entries.
- **Live runtime registry (`src/registry.ts`)**: Every mounted `mcp-client` instance registers a live handle on the root-scoped `McpRuntimeRegistry` (`Symbol.for('dsh.mcp.registry')`) exposing secret-free config projections (`redactServerConfig` / `redactUrlCredentials` / `sanitizeMcpError` — env/header values are never copied), connection telemetry, and one-click `reconnect()` for host management surfaces such as `ui-plugin-manager`.

When the model calls an MCP tool, the call runs against the remote server with a per-call timeout (default 60 seconds) and can be cancelled like any other tool call. The result comes back as ordinary text in block order; resource links appear as text with their name and URI. If the server reports an error, the call fails visibly — the model does not see a fake success.

Images are supported when the current model accepts image input and the harness attachment feature is enabled; they then appear in the conversation like other images. Otherwise — and for audio or embedded resources — the model sees a clear diagnostic message instead of nothing.

### Startup, updates, and reconnection

The server's tools appear before the harness starts its first turn. When the server changes its tool list, the model's tool set updates automatically; if the update fails, the previous tool set keeps working.

When a server connection drops — for example a local server process crashes — the plugin reconnects automatically with delays that double from 500 ms up to 30 s and then refreshes the tool set; reconnect progress is visible in the logs. During an outage the last known tools stay listed but calls to them fail until the server recovers. After ten consecutive failed attempts the server's tools are removed and reconnection stops until you reload the configuration or restart the harness; a server that stays connected for a while resets that counter. Set `reconnect.enabled: false` to disable automatic reconnection — tools then stay listed but fail until you reload. Editing the configuration entry reloads the server connection in place, and unchanged names stay unchanged.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

This section explains the design decisions behind the bridge and points at the code that realizes them; the observable behavior is fully covered in [Use this package](#use-this-package).

### Design philosophy

- **Server-qualified identity.** Every MCP tool has the stable identity `(serverName, rawName)`. The namespace is local configuration, never the remote `serverInfo.name` — the remote name is untrusted, not unique across deployments, and can change on upgrade, none of which may silently rename model-facing tools.
- **Naming is a pinned contract.** Public names are pure functions of `(serverName, rawName)` and satisfy the DeepSeek function-name contract; lossy normalization appends a 12-hex-char SHA-256 hash so distinct identities never collapse. Session history and permission rules therefore survive HMR swaps, re-syncs, and other servers' changes.
- **The raw name is the only wire name.** `tools/call` always receives the raw name; the public name is never sent to the server and never parsed to recover the raw name.
- **Full generation or none.** Syncs swap generations atomically: a fetch failure keeps the previous generation, and a registration conflict rolls back the entire attempted generation.
- **One canonical value, one projection.** The executor preserves the complete canonical MCP value and prepares ordered text/image content. `projectContent` installs that content before `tools/post-execute`, so retention sees real images. Subsequent content replacement, value replacement, and blocking remain authoritative.

### Source map

| File | Role |
|---|---|
| [`src/index.ts`](src/index.ts) | Plugin entry: `Config` schema, `serverName` reservation, registry registration, activation await |
| [`src/connection.ts`](src/connection.ts) | Connection supervisor: client generations, reconnect policy, attempt budget, disposal |
| [`src/registry.ts`](src/registry.ts) | Root-scoped `McpRuntimeRegistry`, secret redaction (`redactServerConfig`, `redactUrlCredentials`), and `sanitizeMcpError` |
| [`src/server-context.ts`](src/server-context.ts) | Resource-provider registration and literal server instructions |
| [`src/tools.ts`](src/tools.ts) | Tool bridge: discovery, naming, deferred/eager registration swap, execution, spillover & read-cache wiring, image projection |
| [`src/tool-search.ts`](src/tool-search.ts) | Pure local BM25 `McpToolSearchIndex`, synthetic `search_tools` definition, and deterministic head/tail truncation |
| [`src/result-store.ts`](src/result-store.ts) | Per-generation bounded LRU `McpResultStore` and lazy `read_result` companion tool definition |
| [`src/schema-compact.ts`](src/schema-compact.ts) | Spec-safe JSON Schema compaction (`compactToolInputSchema`) stripping non-semantic metadata noise |
| [`src/read-cache.ts`](src/read-cache.ts) | Short-TTL `McpReadCache` with in-flight coalescing, per-caller `AbortSignal` isolation, and epoch invalidation |
| [`src/transport.ts`](src/transport.ts) | Transport factory: stdio spawn with scrubbed env, Streamable HTTP |

The exported `createMcpToolDefinition(ctx, options)` adapts an upstream tool schema and raw-result callback to the same canonical values, errors, and durable image projection. Each callback receives the exact `ToolExecution`, including its Agent and cancellation signal; SDK spec-type validation checks its result before projection. Callers own registration, cancellation deadlines, and provider teardown. The native Cua Driver provider uses this adapter without opening an MCP transport.

### Lifecycle and sync

`apply` resolves the reconnect policy, reserves the `serverName` inside the current registration scope, starts the supervisor, and awaits the initial connection plus discovery. Independent Agent scopes may reuse the same namespace because their tools and transports are isolated; a duplicate inside one scope fails at load. The supervisor serializes every sync — initial, notification, and reconnect — through one queue so two syncs can never interleave their dispose-previous/register-next swap. Disposal cancels pending reconnects, closes the negotiating transport or attached client, waits for the in-flight attempt and queued syncs to quiesce, and unregisters the current generation.

The SDK receives tool-list changes through legacy notifications or a modern subscription. The supervisor queues each re-sync; a fetch failure keeps the previous generation registered, while a registration conflict rolls back the attempted generation. Each outage shares one attempt budget: after `maxAttempts` consecutive failures the tools are unregistered and reconnection stops, and a connection that stays up past `maxDelayMs` resets the budget.

### Tool execution internals

A tool call uses the SDK with the raw name, complete tool definition, JSON arguments, abort signal, and configured timeout. The SDK owns protocol validation, advertised output-schema validation, and modern request headers. Canonical success is `{ content: JsonValue[], structuredContent? }`, preserving valid MCP JSON blocks for programmatic and PTC mode callers. An MCP `isError` result throws before image persistence. The bridge validates each image batch before saving it; a refusal projects every image as diagnostic text. For a server that does not advertise `resources`, resource and template lists return empty pages without calling the SDK, whose fallback writes a diagnostic to stdout, where the ACP profile carries JSON-RPC.

### Environment scrubbing (stdio)

The child environment starts from the subprocess seam's `scrubbedParentEnv()` — ambient names matching `/KEY|PASSWORD|SECRET|TOKEN/i` and ambient `DSH_*` names are dropped — and the configured `env` merges on top, so explicit overrides survive. The MCP SDK owns the actual spawn; this package shares the scrub definition, not the spawn path.

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

Read these pages when the package-level contract is not enough. They move from the shared tool registry to the bridge's design evidence and worked example configurations.

- [Tools subsystem reference](../../../docs/subsystems/tools.md) — the `ToolRuntime` and `ctx.tools.register()` contract that receives the bridged tools.
- [Canonical tool output contract reference](../../core/tools/README.md) — how MCP results map into the canonical tool-output contract.
- [Third-party memory MCP guide](../../../docs/user/guide/mcp-memory.md) — three memory-server overlays using this package.
- [Generated configuration catalog](../../../docs/config-catalog.md#deepseek-aidsh-mcp-client) — every accepted config field and its source declaration.

-----

<a id="model-experience"></a>
## Model Experience

### Discovered MCP tools

#### What the model sees

After discovery succeeds, SDK-admitted MCP tools register under deterministic names `mcp__<serverName>__<rawName>` (with compacted input schemas when `compactSchemas: true`). When deferred loading is inactive (`deferLoading: false`, or `'auto'` with at most `deferLoadingThreshold` tools), all discovered tools appear eagerly in the model's tool list. When deferred loading is active, only `eagerTools` and the synthetic `mcp__<serverName>__search_tools` tool appear eagerly; deferred tools remain hidden until matched and promoted via `search_tools`. If any call's text exceeds `maxResultChars`, the model receives a head/tail truncated payload with a `result_id` handle and a lazily registered `mcp__<serverName>__read_result` tool. A re-sync replaces the generation and disposes per-generation spillover/cache state; disposal or an exhausted reconnect budget removes it.

#### Token effect

Deferred loading avoids paying full input-schema tokens upfront for large MCP servers (only `eagerTools` + `search_tools` enter initial requests until specific tools are promoted), `compactSchemas` strips non-semantic JSON Schema metadata from registered schemas, and `maxResultChars` caps oversized text outputs while keeping full payloads retrievable via `read_result`. A configured client also enables the [shared resource tools and server-name prompt](../mcp-resources/README.md#model-experience).

#### KV Cache effect

The tool-definition prefix stays stable while the discovered set and schemas are unchanged. A re-sync that adds, removes, renames, or changes a tool replaces definitions and may invalidate reuse from the first changed schema token onward; a reconnect that recovers an unchanged list reproduces identical definitions and stays prefix-stable.

### Tool-call history and results

#### What the model sees

The public tool name and JSON arguments remain in assistant history. The canonical value retains the complete MCP JSON blocks and optional structured content for programmatic and PTC mode callers; supported image blocks project beside text in their original order after exact route-capability proof. Refused images, audio, embedded resources, resource links, and unknown blocks remain visible as bounded text diagnostics, and MCP `isError` rejects the call before image persistence.

#### Token effect

Arguments, mapped text, and durable image references are retained until compaction. Inline MCP base64 stays only in the execution-local canonical value and is never copied into a session event; the provider reads verified bytes from the attachment store. Audio and embedded-resource payloads stay out of model context.

#### KV Cache effect

Append-only; newly visible content follows the reusable request prefix and does not invalidate existing KV-cache entries.

### Server instructions

#### What the model sees

One server-labeled section contains the nonblank instructions returned by each successful connection. Absent or blank instructions add no prompt text. Braces remain literal. A replacement connection publishes its instructions only after discovery succeeds; disposal or exhausted recovery removes the section.

#### Token effect

Server instructions contribute text to model requests while their scoped section is active. Resource documents enter history only through explicit resource reads.

#### KV Cache effect

Unchanged instructions retain identical prompt text. Updated or removed instructions change the next assembled system message and its reusable prefix.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>


These limits describe what you cannot do with this plugin and when it needs operational attention. They are current package constraints, not a comparison with other MCP clients or a task backlog.

- **Resources are read on demand** — shipped profiles provide the [shared resource service](../mcp-resources/README.md); resource subscriptions and MCP prompt templates are unsupported.
- **Startup and discovery timeouts are inherited from the MCP SDK** — the plugin exposes no separate connection or discovery timeout. Negotiation and discovery use the SDK's 60-second request default; discovery also uses its page limit. Plugin unload closes the transport to interrupt pending startup requests before awaiting teardown.
- **Reconnect handles failed negotiation and transport close** — a failed initial probe or crashed stdio child uses the configured reconnect budget. Once HTTP is connected, request failures use the SDK transport's recovery rather than respawning the connection.
- **Image is the only durable rich-result bridge** — PNG, JPEG, WebP, and GIF enter Native context after exact capability proof. Audio and embedded-resource payloads remain execution-local with explicit diagnostics, while resource links preserve only their name and URI as text.
- **Invalid protocol results or output schemas fail through the SDK** — the bridge does not accept legacy `toolResult` substitutes or bypass advertised schema validation.
- **Task-required MCP tools are rejected at call time** — a tool that requires the task-based execution extension throws instead of bridging; the extension is not implemented.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

This Dev Note is working context for maintainers: open design questions and directions that are not decided. It is explicitly non-authoritative — shipped behavior, limits, and accepted rationale live in the sections above, the package code, and the linked Agent Notes.

- The public-name algorithm is a v1 contract pinned by tests; changing it after release would break session history and permission rules.
- An explicit DSH-owned connection and discovery timeout is an open direction; the SDK's 60-second default bounds startup requests.
- Reconnect ownership for Streamable HTTP is open: per-request retry is SDK behavior, and the supervisor could also own the HTTP generation.
- MCP prompt templates need a separate user-selection and invocation mechanism.
- The pinned MCP SDK is still evolving; a breaking upstream change requires updating the bridge.

</details>
