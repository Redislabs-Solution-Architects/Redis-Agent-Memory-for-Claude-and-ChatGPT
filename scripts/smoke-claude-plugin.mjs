import { approveFixture } from "./capture-fixture.mjs";
import assert from "node:assert/strict";
import { cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const revocations = [];
const directory = await mkdtemp(join(tmpdir(), "claude-memory-installed-"));
const installed = join(directory, "plugin with spaces");
await cp(resolve("plugins/redis-agent-memory-claude"), installed, { recursive: true });
const client = new Client({ name: "claude-plugin-smoke", version: "1.0.0" });
try {
  await client.connect(new StdioClientTransport({ command: process.execPath,
    args: [join(installed, "server", "index.mjs")], cwd: directory,
    env: { AGENT_MEMORY_SHARED_SETTINGS_FILE: join(directory, "no-shared-settings.json"), AGENT_MEMORY_CONFIG_FILE: join(directory, "private", "connection.json") }, stderr: "ignore" }));
  const tools = await client.listTools();
  assert.ok(tools.tools.some((tool) => tool.name === "memory_setup"));
  assert.ok(tools.tools.some((tool) => tool.name === "memory_health"));
  const missing = await client.callTool({ name: "memory_health", arguments: {} });
  assert.equal(missing.isError, true);
  assert.ok(JSON.stringify(missing.content).includes("memory_setup"));
  const setup = await client.callTool({ name: "memory_setup", arguments: {} });
  const link = setup.structuredContent;
  const url = new URL(link.url);
  const form = await fetch(url);
  assert.equal(form.status, 200);
  assert.ok((await form.text()).includes("Set up Redis Memory"));
  const saved = await fetch(`${url.origin}/settings`, { method: "POST", headers: {
    "Content-Type": "application/json", "X-Setup-Token": url.hash.slice(1), Origin: url.origin,
  }, body: JSON.stringify({ baseUrl: "https://memory.example.test", storeId: "smoke", apiKey: "test-key" }) });
  assert.equal(saved.status, 200);
  // Run the installed commands, with spaces in both plugin and project paths,
  // and no source tree, node_modules, real credentials, or network requests.
  const project = join(directory, "target project");
  await mkdir(project);
  const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot,
    CLAUDE_PLUGIN_ROOT: installed, CLAUDE_PROJECT_DIR: project,
    CLAUDE_PLUGIN_DATA: join(directory, "private"),
    AGENT_MEMORY_SHARED_SETTINGS_FILE: join(directory, "no-shared-settings.json") };
  const cli = (...args) => {
    const result = spawnSync(process.execPath, [join(installed, "server/capture-cli.mjs"), ...args,
      "--project", project], { env, cwd: directory, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  };
  assert.equal(cli("configure").environment.projectEnvExists, true);
  const captureConfigPath = join(project, ".memory-capture.json");
  await writeFile(captureConfigPath, JSON.stringify({ ...JSON.parse(await readFile(captureConfigPath, "utf8")), sessionCapture: false }));
  revocations.push(approveFixture(join(installed, "server/capture-cli.mjs"), project, env, "https://memory.example.test", "smoke"));
  assert.equal(cli("doctor", "--plugin").ok, true, "Browser credentials must also configure capture");
  const hooks = JSON.parse(await readFile(join(installed, "hooks/hooks.json"), "utf8")).hooks;
  const hook = (event, fields = {}, context = false) => {
    const command = hooks[event][0].hooks[0].command;
    const result = spawnSync(command, { shell: true, env, cwd: directory, encoding: "utf8",
      input: JSON.stringify({ hook_event_name: event, session_id: "smoke-session", cwd: project, ...fields }) });
    assert.equal(result.status, 0, result.stderr);
    const output = JSON.parse(result.stdout);
    if (!context) assert.deepEqual(output, {});
    return output;
  };
  const queue = cli("status").diagnostics.queueDirectory;
  const queued = async () => {
    try {
      const names = (await readdir(queue)).filter(name => name.endsWith(".json"));
      return Promise.all(names.map(async name => JSON.parse(await readFile(join(queue, name), "utf8"))));
    } catch (error) { if (error.code === "ENOENT") return []; throw error; }
  };
  const calls = join(directory, "calls.jsonl");
  const mock = resolve("scripts/agent-memory-mock.mjs");
  await writeFile(calls, "");
  env.NODE_OPTIONS = '--import=' + pathToFileURL(mock).href;
  Object.assign(env, { TEST_CALLS: calls, TEST_DATABASE: join(directory, "memory-db.json"), TEST_STORE_ID: "smoke" });
  const settings = join(env.CLAUDE_PLUGIN_DATA, "connection.json");
  const savedSettings = JSON.parse(await readFile(settings, "utf8"));
  await writeFile(settings, JSON.stringify({ ...savedSettings, AGENT_MEMORY_STORE_ID: "different-store" }));
  hook("UserPromptSubmit", { prompt: "Skip capture after a destination change" });
  assert.equal((await queued()).length, 0);
  await writeFile(settings, JSON.stringify(savedSettings));
  env.TEST_MODE = "outage";
  hook("UserPromptSubmit", { prompt: "Remember test-key" });
  hook("UserPromptSubmit", { prompt: "Remember test-key" });
  hook("Stop", { last_assistant_message: "Saved your decision" });
  hook("Stop");
  hook("SessionStart");
  const entries = await queued();
  assert.equal(entries.length, 3);
  assert.equal(new Set(entries.map(entry => entry.memories[0].id)).size, 3);
  await writeFile(settings, JSON.stringify({ ...savedSettings, AGENT_MEMORY_STORE_ID: "different-store" }));
  const retry = spawnSync(process.execPath, [join(installed, "server/capture-cli.mjs"), "flush", "--project", project],
    { env, cwd: directory, encoding: "utf8" });
  assert.equal(retry.status, 1);
  assert.match(retry.stderr, /approve-url/);
  assert.equal((await queued()).length, entries.length);
  await writeFile(settings, JSON.stringify(savedSettings));
  const messages = entries.flatMap(entry => entry.memories.map(memory => JSON.parse(memory.text)));
  assert.equal(messages.filter(message => message.role === "USER").length, 2);
  assert.ok(messages.every(message => message.source === "claude"));
  assert.ok(messages.some(message => message.role === "ASSISTANT" && message.content === "Saved your decision"));
  assert.ok(messages.filter(message => message.role === "USER").every(message => message.content === "Remember [REDACTED]"));
  delete env.TEST_MODE;
  await writeFile(settings, JSON.stringify({ ...savedSettings, AGENT_MEMORY_STORE_ID: "other" }));
  env.TEST_STORE_ID = "other";
  const beforeSwitch = await readFile(calls, "utf8");
  hook("SessionStart", {}, true);
  assert.deepEqual(await queued(), entries);
  assert.equal(await readFile(calls, "utf8"), beforeSwitch, "An unapproved destination must receive no requests");
  await writeFile(settings, JSON.stringify(savedSettings));
  env.TEST_STORE_ID = "smoke";
  const started = hook("SessionStart", {}, true);
  // Startup recall returns what the outage queue just delivered, from the project's namespace.
  assert.ok(started.hookSpecificOutput.additionalContext.includes("Saved your decision"));
  assert.equal((await queued()).length, 0, "Acknowledged writes must drain the outage queue");
  const requests = (await readFile(calls, "utf8")).trim().split("\n").map(line => JSON.parse(line));
  const delivered = requests.filter(call => call.name === "create_long_term_memories").flatMap(call => call.arguments.memories);
  assert.deepEqual(new Set(delivered.map(memory => memory.memoryId)), new Set(entries.flatMap(entry => entry.memories.map(memory => memory.id))));
  const recall = requests.find(call => call.name === "search_long_term_memory");
  assert.ok(delivered[0].namespaceId);
  assert.deepEqual(recall.arguments.filter.namespaceId, { eq: delivered[0].namespaceId });
  assert.deepEqual(recall.arguments.filter.ownerId, { eq: delivered[0].ownerId });
  await writeFile(join(project, ".memory-capture.json"), JSON.stringify({ enabled: false }));
  hook("UserPromptSubmit", { prompt: "Do not save" });
  assert.equal((await queued()).length, 0);
  await rm(join(project, ".memory-capture.json"));
  hook("UserPromptSubmit", { prompt: "Unconfigured project" });
  assert.equal((await queued()).length, 0);
  console.log("Installed Claude plugin: browser setup, credential reuse, prompt/response hooks, outage/retry delivery, startup recall, redaction, and opt-out passed.");
} finally {
  for (const revoke of revocations) revoke();
  await client.close();
  await rm(directory, { recursive: true, force: true });
}
