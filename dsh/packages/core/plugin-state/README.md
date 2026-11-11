---
description: "Current domain state owned by a kernel service and projected through required logical-model context."
kind: "package-reference"
---

# @deepseek-ai/dsh-plugin-state

English | [中文](README.zh.md)

## Summary

This kernel service owns current state outside the Session log. It injects `systemPrompt` and registers a required, literal context provider at order 220. AgentLoop, agent and system-prompt do not depend on it. A composition loads this service without registering any product domain.

## Domain handles

`ctx.pluginState.register(domain, options?)` binds a domain and scope to the calling Cordis fiber and returns a frozen `DomainHandle` with `write(value)`, `read()` and `clear()`. Names are identifiers, never authority: anonymous `ctx.inject` callbacks work. Another fiber cannot register the same domain and scope. Repeating the same registration in its owner returns the same handle; its byte limit cannot change.

The default scope is global. A session scope is `{ kind: 'session', id: SessionId }`; only that Session receives its current value. Each write validates and detaches lossless JSON, then checks the UTF-8 bytes of the entire serialized domain entry before replacing the old value. `maxBytes` defaults to 16,384 and may only lower that ceiling. A rejected write leaves the prior value intact. Returned values are deeply frozen. `clear()` removes the value while retaining ownership. Fiber disposal removes its domains; service disposal invalidates retained handles and removes its provider.

The public API has no domain-addressed read or complete-plane read. A unique-symbol method supplies only this package's context provider. Installed Host code remains trusted: this API is not a sandbox against deliberate same-process reflection or access to already recorded conversation messages.

## Model Experience

### Current state

#### What the model sees

An assembly with a logical Agent receives a standard `runtime-context` user message containing `<current_plugin_state>`, the complete applicable domain entries as JSON, and `</current_plugin_state>`. Literal braces remain unchanged. Diagnostic assemblies without an Agent and `renderPrompt()` receive no plane text. Empty domains emit no text. State injection does not register or execute tools.

#### Token effect

Each admitted current-state snapshot costs its complete text. Domain values are rejected at write time if oversized, never truncated during assembly. The ordinary refresh path rereads the service on each request attempt, including overflow retries. Compaction may shadow an older snapshot; the next conversation request projects the current service value again.

#### KV Cache effect

State updates follow the official runtime-context message projection. They do not rewrite the system head or change Loop request admission. Normal compaction may replace the historical prefix. No additional model call is introduced by this service.

## Known Limitations and Deferred Work

- State lasts for one Host lifetime; restart restoration and product providers are outside this kernel slice.
- The per-domain limit does not reserve tokens for the aggregate plane. Whole-plane token budgeting remains separate work.
- Compaction still processes conversation history under the official summarizer policy. Historical projections are not authoritative current state and are never used to restore the service.

Fixed teaching rules are owned by the separate `@deepseek-ai/dsh-system-prompt/teaching-policy` entry and do not enter this service.
