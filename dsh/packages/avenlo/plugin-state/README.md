---
description: "Current domain state owned by a standalone Avenlo service and projected through optional logical-model runtime context."
kind: "package-reference"
---

# @deepseek-ai/dsh-plugin-state

English | [中文](README.zh.md)

## Summary

This service owns current domain state outside the Session log. It injects `systemPrompt` and registers a literal, optional runtime-context provider (`plugin-state:current`) at `PLUGIN_STATE_CURRENT_CONTEXT_ORDER = 225`. It omits unconditional `required: true`, so presets that disable optional runtime context can suppress it cleanly. Outside `agentPreset === 'chat'`, the `avenlo-companion` domain is stripped while `avenlo-graph` and other domains remain projected.

## Table of Contents

- [Domain handles](#domain-handles)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

-----

<a id="domain-handles"></a>
## Domain handles

`ctx.pluginState.register(domain, options?)` binds a domain and scope to the calling Cordis fiber and returns a frozen `DomainHandle` with `write(value)`, `read()` and `clear()`. Names are identifiers, never authority. Another fiber cannot register the same domain and scope. Repeating the same registration in its owner returns the same handle; its byte limit, `inheritToSubagents`, and `rootsOnly` settings cannot change.

The default scope is global. A session scope is `{ kind: 'session', id: SessionId }`; by default (`inheritToSubagents: false`) only that exact Session receives its current value. Setting `inheritToSubagents: true` (valid only for session scope) opts a session domain into projection down its `origin: 'subagent'` session-header lineage, stopping at non-subagent roots (including user-forked root Sessions). Setting `rootsOnly: true` (valid only for global scope) hides that global domain from subagents.

<a id="model-experience"></a>
## Model Experience

### Current state

An assembly with a logical Agent receives a standard `runtime-context` user message containing `<current_plugin_state>`, the applicable domain entries as JSON, and `</current_plugin_state>`. Literal braces remain unchanged. Diagnostic assemblies without an Agent and `renderPrompt()` receive no plane text. Empty domains emit no text.

<a id="known-limitations-and-deferred-work"></a>
## Known Limitations and Deferred Work

- State lasts for one Host lifetime; restart restoration and product providers are outside this package.
- The per-domain limit (16,384 UTF-8 bytes) does not reserve tokens for the aggregate plane.
- Compaction still processes conversation history under the official summarizer policy.
