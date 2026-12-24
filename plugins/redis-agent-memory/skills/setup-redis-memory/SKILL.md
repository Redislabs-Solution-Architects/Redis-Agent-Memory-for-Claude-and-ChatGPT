---
name: setup-redis-memory
description: Configure, diagnose, retry, or import Redis Agent Memory for the current local ChatGPT or Codex project after the Redis Agent Memory plugin is installed.
---

# Set up Redis Agent Memory

Use this workflow only in a local desktop chat. The plugin hook is global, but it is intentionally a no-op until the current project has an enabled policy and the user approves its Redis destination.

## Locate the packaged CLI

Resolve the plugin root as the directory two levels above this `SKILL.md`. The CLI is `<plugin-root>/server/capture-cli.js`. Always pass the repository root explicitly with `--project`.

## Configure a project

Run:

```sh
node <plugin-root>/server/capture-cli.js configure --project <repository-root>
```

This creates a default-enabled `.memory-capture.json`, a private `.env` template, and safe `.gitignore` entries. It does not add project-level hooks because the installed plugin already supplies them.

Check `doctor --plugin` before requesting credentials. A missing project `.env` is valid when the doctor resolves credentials from shared settings.

If credentials are missing, ask the user to fill in these values locally; never request, display, or copy the API key into chat:

- `AGENT_MEMORY_BASE_URL`
- `AGENT_MEMORY_STORE_ID`
- `AGENT_MEMORY_API_KEY`

Run `configure` again to display the effective project path, Redis URL and store ID. Ask whether the user approves sending future prompts, responses, eligible observations, queued writes, and recall queries there. After confirmation, repeat the configure command with `--approve-url URL --approve-store ID` using those exact values. Existing installations need approval once per checkout and again when the destination changes. Then run `doctor --project <repository-root> --plugin`. Start a new local chat after the plugin hook has been reviewed and trusted.

## Operate capture

- Inspect identity and queued writes with `status --project <repository-root>`.
- Retry queued writes with `flush --project <repository-root>`.
- Preview imports with `import-claude` or `import-chatgpt` plus `--input`; add `--write` only after the user approves the preview.
- Disable capture by setting `enabled` to `false` in `.memory-capture.json`.

## Share settings across worktrees and checkouts

When the user wants to reuse this project's Redis connection, run:

```sh
node <plugin-root>/server/capture-cli.js share-settings --project <repository-root>
```

This copies only Redis memory settings from the project's `.env` into `~/.config/redis-agent-memory/shared.json`, with private file permissions. It does not copy unrelated project secrets. Existing different shared settings require an intentional `--replace`; do not overwrite them without the user's authorization.

Process environment values take precedence, followed by non-empty project `.env` values, then shared settings. Blank template values do not shadow shared settings. Doctor reports the credential sources without their values. Run doctor against another worktree to verify fallback; do not copy the API key into chat.

Capture uses the project namespace label in `.memory-capture.json`, or a project-path fallback. It does not use `AGENT_MEMORY_NAMESPACE_ID` or `AGENT_MEMORY_NAMESPACE` to select its namespace. The bridge prefers a namespace resource ID; use matching legacy namespace settings without a resource ID, or query the native endpoint directly, when recalling captured/imported messages.

Both the capture CLI and bridge use this credential resolution. Keep `.memory-capture.json` enabled in each project that should capture turns. Shared credentials do not enable capture in unconfigured projects.
Configured local projects automatically retrieve owner- and namespace-scoped relevant memories at each submitted prompt as well as saving supported turns. Defaults are `promptRecall: true`, `promptRecallLimit: 5`, and `promptRecallThreshold: 0.7` in `.memory-capture.json`; existing files use these defaults without being rewritten. To disable per-prompt retrieval while keeping saving, set `promptRecall: false`, preserving other settings. Retrieval requires active plugin hooks and a working Redis connection; doctor alone does not prove it ran. Startup recent-memory recall uses the separate `recallLimit` setting.

## Memory privacy guardrails

Follow the configured memory guardrails supplied by the server and local hooks. Local projects can set `guardrails` in `.memory-capture.json`; keep existing settings unless the user requests a change. By default, omit passwords, credentials, and sensitive personal information from memory text, metadata, checkpoints, imports, and identifiers. Respect disabled message roles and omitted context fields. Never store the configured Redis API key, even when credential redaction is disabled. Without a configured policy, use the default protections. Automatic redaction is a fallback and cannot detect all sensitive information.

## Expanded observation controls and verification

The local Claude plugin registers 12 lifecycle events; the local ChatGPT/Codex plugin and project installer register six (`SessionStart`, `UserPromptSubmit`, `PreToolUse`, `PostToolUse`, `PreCompact`, `Stop`). Review/trust changed definitions and start a fresh supported local chat. Additional hooks record bounded tool/lifecycle observations with a separate OBSERVATION role. Startup and submitted-prompt recall remain unchanged. PreCompact records supplied boundary context and queues an automatic evidence checkpoint from retained captured session history. It does not read a transcript or inject compaction context. Stop also generates a checkpoint, including when its payload has no final response. Generation is provider-free and quotes evidence without inferring completion or successful validation. Set automaticCheckpoints: false to disable it; enabled: false and sessionCapture: false also disable generation. Inspect checkpointPending and checkpoint diagnostics independently of session delivery. A fresh chat can discover the latest saved checkpoint through scoped compatibility startup recall; use resume_context with a known session ID for deliberate continuation. Historical automatic revisions are excluded from default bridge and prompt recall. Decision supersession and semantic synthesis remain separate capabilities; verify quoted historical statements against current evidence.

Preserve existing settings. Configure `observations.enabled`, `observations.excludedEvents`, `observations.excludedTools` (case-insensitive exact names or `*` globs), `observations.inputChars` (default 2000) and `observations.outputChars` (default 4000), or disable all observations through `guardrails.captureObservations: false`. Both budgets accept 0–6000. Memory tools and capture-handler commands are excluded automatically. Event/tool exclusions and privacy rules also apply to queued retries. `enabled: false` retains pending entries and prevents flush delivery until re-enabled.

Use status's `diagnostics.hookDispatch` to distinguish observed event invocations from unknown activation, and `lastDelivery` to check acknowledgments. Run a harmless real tool, retrieve its observation under the expected owner/namespace, and test an actual host compaction separately. Mock/handler tests and `doctor --plugin` do not prove live host dispatch, minimum host version support, desktop activation, or model use. Unknown dispatch requires checking version, trust, host support, project and policy. Ordinary ChatGPT/Claude Chat, Cowork, and the hook-free remote profile gain no verified passive capture from this expansion.

## Automatic session delivery

Configured projects default to `sessionCapture: true` and `compatibilityCapture: true`. New captured prompts/responses enter a stable owner/project-scoped session via the official Redis SDK before compatibility message delivery. Both destinations have separate durable receipts. `sessionId` is a task alias, hashed with owner/project scope; obtain the actual derived session ID from startup context or a captured record before calling session read/resume tools. Imports and older queue entries remain direct-only; do not replay history into extraction automatically.

Service extraction/summarization must be configured separately and may send session content to its model provider. Never infer extraction completed from session acknowledgment. Optional `sessionObservations: true` includes bounded useful tool outcomes as labeled SYSTEM evidence; noisy lifecycle boundaries stay out. Exclusions and privacy apply before both destinations and retries. `sessionCapture: false` or `compatibilityCapture: false` disables that destination for new and pending v2 capture; re-enabling does not backfill entries already completed. Project `enabled: false` retains the whole queue.

If append acceptance is uncertain, normal retries reconcile the stable capture identity in retained session history and do not blindly append. Missing readback, expired history, changed privacy, or conflicting duplicates requires inspection. Explain possible duplicate creation and extraction before using explicit `flush --retry-uncertain`; do not add that flag to automatic hooks. Upstream Iris issues #1842 and #1896 track server/SDK idempotency. `sessionDelivery`, `sessionFailure`, and compatibility `lastDelivery` diagnostics are distinct; extraction remains independently unverified.
