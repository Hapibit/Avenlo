---
description: "Avenlo workspace knowledge controls in the Session header and system settings."
kind: "package-reference"
---

# @deepseek-ai/dsh-client-ui-avenlo-knowledge

English | [中文](README.zh.md)

## Summary

The Session header and system settings connect to the workspace knowledge service. The default RAGFlow page manages the service URL, private dataset, document uploads, parsing status and trial retrieval. An explicitly selected Codfish backend retains local and Alibaba embedding settings. [Host settings](../../avenlo/knowledge/README.md#workspace-scoping-caching-and-self-healing)

## Table of Contents

- [Header status and manual sync](#header-status-and-manual-sync)
- [Workspace settings](#workspace-settings)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="header-status-and-manual-sync"></a>
## Header status and manual sync

The Session header uses the generated `remote.avenloKnowledge` contribution. It shows document, parsed-document and chunk counts for the bound dataset. Trial search displays up to five cited matches. Closing the popover or switching workspaces cancels the pending search.

<a id="workspace-settings"></a>
## Workspace settings

In Settings → Knowledge Base, the default local backend exposes workspace status, manual synchronization, trial search, and local or Alibaba Bailian embedding configuration.

When the optional RAGFlow connector is mounted, owners can enter an external RAGFlow URL and access key to create or bind a private dataset (built-in local Docker service orchestration has been removed).

With RAGLite active, the PDF row’s **Update version** action accepts a same-name PDF and checks the displayed revision ID and SHA. **Remove** asks for confirmation before revoking the original and every retained version. Trial search and the original Session show page buttons only for PDF sources the Host verified by reading the original. The preview loads the exact workspace, path, revision and SHA through the authenticated Host and renders the cited physical page.

-----

<a id="model-experience"></a>
## Model Experience

### Pure human status surface

#### What the model sees

Nothing: this client UI package registers no model tools, system-prompt sections, or `runtime-context` entries.

#### Token effect

Reading status and refreshing the document list use the owner-only Remote outside the Session model. Trial retrieval can use the embedding or reranking model configured on the RAGFlow service.

#### KV Cache effect

None: viewing or refreshing workspace index status in the header never alters Session messages or request headers.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- PDF page references depend on the positions returned by RAGFlow. Documents and chunk identities are scoped to the bound workspace.
- The deployment operator initializes the RAGFlow service and configures its model provider before an embedding job can run.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
