# Native Redis Agent Memory tools

[Back to README](../README.md)

Connect to `/iris/data/v1/agent-memory/stores/<store-id>/mcp` using the [native connector setup](native-mcp-setup.md). Use `tools/list` to inspect the schemas exposed by your deployment. The [Redis Agent Memory MCP reference](https://redis.io/docs/latest/develop/ai/context-engine/agent-memory/mcp/) documents tools for searching and curating long-term memories, ingesting documents, and tracing sources. Use the SDK or local bridge for session history.

## Handoff using native tools

In Claude Code, use `create_long_term_memories` to save progress under a stable memory ID such as `checkout-retry-123-handoff`, with the same `owner_id`, `namespace_id`, and `session_id` throughout the task. Include the current goal, decisions, completed work, next steps, blockers, branch, and test results in the memory text. Use `edit_long_term_memory` to update the existing handoff record as work progresses.

In Codex, use `search_long_term_memory` with the matching `owner_id`, `namespace_id`, and `session_id` to retrieve the saved handoff. Filter-only searches can sort by `updatedAt`; check the live tool schema for the sort arguments. Inspect the shared repository before continuing. Save regularly so a sudden credit limit leaves a recent checkpoint available.

The native tools use snake_case arguments; the optional bridge tools use camelCase. The snippets in `integration/` are specifically for the bridge and reference its tool names.
