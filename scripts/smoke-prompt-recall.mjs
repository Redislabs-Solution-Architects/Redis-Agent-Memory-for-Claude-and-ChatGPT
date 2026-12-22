import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const directory = await mkdtemp(join(tmpdir(), "prompt-recall-"));
try {
  const mock = resolve("scripts/agent-memory-mock.mjs");
  // The project's namespace already exists; recall must stay inside it.
  const namespace = { namespaceId: "ns_project", name: "test-project", ownerId: "test-person", scope: "PERSONAL", state: "ACTIVE",
    path: "test-project", revision: "1", rootId: "ns_project", createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
  const memory = (memoryId, text) => ({ memoryId, text, ownerId: "test-person", namespaceId: "ns_project", topics: ["auto-capture"],
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() });
  const stored = {
    empty: [],
    oversized: Array.from({ length: 20 }, (_, i) => memory(`oversized-${i}`, "Decision " + i + ": retries test-key mem1_sample " + "oversized ".repeat(10000))),
    default: [memory("seven", "Checkout retries allow seven attempts")],
  };
  for (const [source, folder] of [["claude", "redis-agent-memory-claude"], ["codex", "redis-agent-memory"]]) {
    const installed = join(directory, `${source} plugin`);
    const project = join(directory, `${source} project`);
    await cp(resolve("plugins", folder), installed, { recursive: true });
    await mkdir(project);
    const calls = join(directory, `${source}-calls.jsonl`);
    const database = join(directory, `${source}-db.json`);
    const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot,
      CLAUDE_PLUGIN_ROOT: installed, PLUGIN_ROOT: installed, CLAUDE_PROJECT_DIR: project,
      AGENT_MEMORY_BASE_URL: "https://memory.example.test", AGENT_MEMORY_STORE_ID: "test", AGENT_MEMORY_API_KEY: "test-key",
      AGENT_MEMORY_CONFIG_FILE: join(directory, "no-browser-settings.json"),
      AGENT_MEMORY_SHARED_SETTINGS_FILE: join(directory, "no-shared-settings.json"),
      MEMORY_CAPTURE_PROJECT_ROOT: project,
      NODE_OPTIONS: '--import=' + pathToFileURL(mock).href, TEST_CALLS: calls, TEST_DATABASE: database };
    const config = { enabled: true, sessionCapture: false, ownerId: "test-person", namespace: "test-project" };
    const configPath = join(project, ".memory-capture.json");
    const hooks = JSON.parse(await readFile(join(installed, "hooks/hooks.json"), "utf8"));
    const command = hooks.hooks.UserPromptSubmit[0].hooks[0].command;
    async function run(mode, settings = {}, event = "UserPromptSubmit", prompt = "Checkout retries test-key mem1_sample") {
      await writeFile(configPath, JSON.stringify({ ...config, ...settings }));
      await writeFile(calls, "");
      const memories = Object.fromEntries((stored[mode] ?? stored.default).map(item => [item.memoryId, item]));
      await writeFile(database, JSON.stringify({ events: [], memories, namespaces: [namespace, { ...namespace, name: "other-project", path: "other-project", namespaceId: "ns_other", rootId: "ns_other" }] }));
      const result = spawnSync(command, { shell: true, env: { ...env, TEST_MODE: mode }, cwd: project, encoding: "utf8",
        input: JSON.stringify({ hook_event_name: event, session_id: "session", prompt }) });
      assert.equal(result.status, 0, result.stderr);
      return { output: JSON.parse(result.stdout), calls: (await readFile(calls, "utf8")).trim().split("\n").filter(Boolean).map(line => JSON.parse(line)) };
    }
    // Seed a well-formed entry written by the old checkout-local cache.
    const digest = value => createHash("sha256").update(value).digest("hex").slice(0, 32);
    const destination = digest(JSON.stringify(["https://memory.example.test", "test"]));
    const oldCache = join(project, ".memory-capture", "namespaces");
    await mkdir(oldCache, { recursive: true });
    await writeFile(join(oldCache, digest(JSON.stringify([destination, "test-person", "test-project"])) + ".json"),
      JSON.stringify({ namespaceId: "ns_other" }));
    const success = await run("success");
    assert.ok(success.output.hookSpecificOutput.additionalContext.includes("seven attempts"));
    assert.equal(success.calls[0].name, "search_long_term_memory", "Recall must precede the current prompt's upload");
    assert.deepEqual(success.calls[0].arguments, { query: "Checkout retries [REDACTED] [REDACTED]", limit: 5, minScore: 0.7,
      filter: { ownerId: { eq: "test-person" }, namespaceId: { eq: "ns_project" }, op: "ALL" } });
    assert.equal(success.calls[1].name, "create_long_term_memories");
    assert.ok(success.calls[1].arguments.memories.every(memory => memory.namespaceId === "ns_project"));
    const empty = await run("empty");
    assert.ok(!(empty.output.hookSpecificOutput?.additionalContext ?? "").includes("Relevant Redis memories"));
    const failedSearch = await run("search-error");
    assert.ok(failedSearch.calls.some(call => call.name === "create_long_term_memories"), "A recall error must not prevent saving");
    assert.ok(!(failedSearch.output.hookSpecificOutput?.additionalContext ?? "").includes("seven attempts"));
    const failedWrite = await run("write-error");
    assert.ok(failedWrite.output.hookSpecificOutput.additionalContext.includes("seven attempts"), "A write error must not discard retrieved context");
    const greeting = await run("success", {}, "UserPromptSubmit", "hello");
    assert.ok(greeting.calls.every(call => call.name !== "search_long_term_memory"));
    assert.deepEqual(greeting.output, {});
    for (const event of ["SessionStart", "UserPromptSubmit"]) {
      const bounded = await run("oversized", { startupContextChars: 1024, promptContextChars: 1024 }, event);
      const context = bounded.output.hookSpecificOutput.additionalContext;
      assert(context.length <= 1024);
      assert(!context.includes("test-key") && !context.includes("mem1_sample"));
      assert.equal(JSON.parse(context).contextBudget.truncated, true);
      assert(context.includes("Decision 0"));
    }
    const disabled = await run("success", { promptRecall: false });
    assert.ok(disabled.calls.every(call => call.name !== "search_long_term_memory"));
    assert.ok(disabled.calls.some(call => call.name === "create_long_term_memories"), "Turning off retrieval must preserve saving");
    const policy = await run("success", { guardrails: {
      redact: { credentials: false }, customPatterns: ["Checkout"], omitFields: ["sourceSessionId"]
    } });
    const saved = policy.calls.find(call => call.name === "create_long_term_memories").arguments.memories;
    assert.ok(saved.every(memory => JSON.parse(memory.text).content === "[REDACTED] retries [REDACTED] mem1_sample"));
    assert.ok(saved.every(memory => JSON.parse(memory.text).sourceSessionId === undefined));
    assert.ok(!JSON.stringify(saved).includes("test-key"), "Configured Redis key is mandatory redaction");
    const noPrompts = await run("success", { guardrails: { capturePrompts: false } });
    assert.ok(noPrompts.calls.every(call => call.name !== "create_long_term_memories"));
    assert.ok(noPrompts.calls.some(call => call.name === "search_long_term_memory"));
    console.log(`${source}: packaged prompt recall, scoped semantic query, search-before-save, independent failures, retrieval opt-out, and ignored on-disk namespace cache passed.`);
  }
} finally { await rm(directory, { recursive: true, force: true }); }
