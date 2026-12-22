# Native Redis Agent Memory tools

[Back to README](../README.md)

This document records the previously observed native MCP tool inventory for a configured Redis Agent Memory endpoint and the handoff workflow that uses them directly. These tools are separate from the optional local bridge's camelCase tools.

> This inventory was observed on the pre-GA endpoint (`/v1/stores/<store>/mcp`). The unified Iris API serves MCP at `/iris/data/v1/agent-memory/stores/<store>/mcp` and scopes records by namespace resource ID. Tool names and arguments below have not been re-verified against it; check the tool list your endpoint returns.

## Verified native tools

The project's October 15, 2026 test notes report that a live test successfully authenticated, initialized an MCP client, discovered nine tools, and executed a read-only `search_long_term_memory` call scoped to a synthetic test owner and namespace. It returned an empty result without errors. No memories were written or deleted during testing.

This is a deployment snapshot, not a fresh connectivity check or a guarantee of the service's current tool inventory. The recorded endpoint exposed:

- `create_long_term_memories`
- `search_long_term_memory`
- `edit_long_term_memory`
- `delete_long_term_memories`
- `create_document_ingestion`
- `get_document_ingestion`
- `list_document_ingestion_outputs`
- `list_memory_sources`
- `list_source_memories`

Session-history, health, and combined resume tools were not present in that endpoint's discovered tool list. Availability can differ by deployment; discover the tools on your own service before relying on them. Write operations, embeddings, and document extraction were not verified by this read-only test.

## Handoff using native tools

In Claude Code, use `create_long_term_memories` to save progress under a stable memory ID such as `checkout-retry-123-handoff`, with the same `owner_id`, `namespace_id`, and `session_id` throughout the task. Include the current goal, decisions, completed work, next steps, blockers, branch, and test results in the memory text. Use `edit_long_term_memory` to update the existing handoff record as work progresses.

In Codex, use `search_long_term_memory` with the matching `owner_id`, `namespace_id`, and `session_id` to retrieve the saved handoff. Filter-only searches can use `sort_by: "updatedAt"` and `sort_order: "desc"`. Inspect the shared repository before continuing. Save regularly so a sudden credit limit leaves a recent checkpoint available.

The native tools use snake_case arguments; the optional bridge tools use camelCase. The snippets in `integration/` are specifically for the bridge and reference its tool names.
