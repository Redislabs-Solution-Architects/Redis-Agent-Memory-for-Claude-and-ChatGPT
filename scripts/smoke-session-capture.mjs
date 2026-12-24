import { approveFixture } from "./capture-fixture.mjs";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const revocations = [];
const directory = await mkdtemp(join(tmpdir(), "ram-session-packaged-"));
try {
  const mock = resolve("scripts/agent-memory-mock.mjs");
  for (const [source, folder] of [["claude", "redis-agent-memory-claude"], ["codex", "redis-agent-memory"]]) {
    const installed = join(directory, `${source} plugin`); const project = join(directory, `${source} project`);
    await cp(resolve("plugins", folder), installed, { recursive: true }); await mkdir(project);
    const database = join(directory, `${source}-db.json`); await writeFile(database, JSON.stringify({ events: [], memories: {}, namespaces: [] }));
    const config = { enabled: true, ownerId: "owner", namespace: "project", promptRecall: false, recallLimit: 0 };
    await writeFile(join(project, ".memory-capture.json"), JSON.stringify(config));
    const cli = join(installed, "server", source === "claude" ? "capture-cli.mjs" : "capture-cli.js");
    const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot,
      NODE_OPTIONS: "--import=" + pathToFileURL(mock).href, TEST_DATABASE: database,
      AGENT_MEMORY_BASE_URL: "https://memory.example.test", AGENT_MEMORY_STORE_ID: "test", AGENT_MEMORY_API_KEY: "test-key",
      AGENT_MEMORY_DEBUG: "true", // Even parent SDK debug settings must not expose request content/headers.
      AGENT_MEMORY_CONFIG_FILE: join(directory, "absent-settings.json"), AGENT_MEMORY_SHARED_SETTINGS_FILE: join(directory, "absent-shared.json") };
    revocations.push(approveFixture(cli, project, env));
    function run(mode, payload, testMode = "success") {
      const result = spawnSync(process.execPath, [cli, mode, source, "--project", project], {
        cwd: project, encoding: "utf8", input: payload ? JSON.stringify(payload) : undefined,
        env: { ...env, TEST_MODE: testMode },
      });
      assert.equal(result.status, 0, result.stderr);
      assert(!result.stderr.includes("test-key") && !result.stdout.includes("test-key"));
      return JSON.parse(result.stdout);
    }
    const prompt = { hook_event_name: "UserPromptSubmit", session_id: "chat", turn_id: "turn-1", prompt: "Use three retries test-key" };
    assert.deepEqual(run("hook", prompt, "response-lost"), {});
    let db = JSON.parse(await readFile(database, "utf8"));
    assert.equal(db.events.length, 1); assert.equal(Object.keys(db.memories).length, 0);
    const reconciled = run("flush");
    assert.equal(reconciled.sessionReconciled, 1); assert.equal(reconciled.pending, 0);
    run("hook", prompt);
    db = JSON.parse(await readFile(database, "utf8")); assert.equal(db.events.length, 1);
    const response = { ...prompt, hook_event_name: "Stop", last_assistant_message: "Agreed on three attempts" };
    run("hook", response, "write-error");
    db = JSON.parse(await readFile(database, "utf8")); assert.equal(db.events.length, 2, "Session append must not depend on long-term memory writes");
    const delivered = run("flush"); assert.equal(delivered.sessionSent, 0);
    db = JSON.parse(await readFile(database, "utf8")); assert.equal(db.events.length, 2); assert.equal(Object.keys(db.memories).length, 3);
    assert.equal(delivered.checkpointSaved, 1);
    assert.equal(Object.values(db.memories).filter(memory => memory.topics.includes("automatic-checkpoint")).length, 1);
    assert.deepEqual(db.events.map(event => event.role), ["USER", "ASSISTANT"]);
    assert(db.events.every(event => event.actorId === "owner" && event.sessionId === db.events[0].sessionId));
    assert.equal(db.events[0].content[0].text, "Use three retries [REDACTED]");
    // One personal namespace for the project label scopes every session event and memory.
    assert.equal(db.namespaces.length, 1);
    assert.deepEqual([db.namespaces[0].name, db.namespaces[0].ownerId, db.namespaces[0].scope], ["project", "owner", "PERSONAL"]);
    assert([...db.events, ...Object.values(db.memories)].every(item => item.namespaceId === db.namespaces[0].namespaceId));
    const status = run("status");
    assert.equal(status.diagnostics.sessionDelivery.state, "observed"); assert.equal(status.diagnostics.extraction, "not-verified");
    await writeFile(join(project, ".memory-capture.json"), JSON.stringify({...config, recallLimit: 6}));
    const startup = run("hook", {hook_event_name: "SessionStart", session_id: "fresh-chat"});
    const packet = JSON.parse(startup.hookSpecificOutput.additionalContext);
    assert.equal(packet.checkpoint.sessionId, db.events[0].sessionId);
    assert.match(packet.checkpoint.text, /Agreed on three/);
    console.log(`${source}: packaged session-first capture, session/long-term failure independence, lost-response reconciliation, replay, ownership, namespace scope, privacy, and diagnostics passed.`);
  }
} finally {
  for (const revoke of revocations) revoke();
  await rm(directory, { recursive: true, force: true });
}
