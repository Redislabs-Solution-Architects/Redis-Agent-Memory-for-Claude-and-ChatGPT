import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SessionEvent } from "@redis-iris/agent-memory/models";
import { captureConfigSchema, digest, enqueue, flush, makeEntry, scope, type CaptureTransport } from "../src/capture.js";

const config = captureConfigSchema.parse({ ownerId: "owner", namespace: "project" });
const namespaces = { ensure: async (_owner: string, label: string) => `ns-${label}`, find: async (_owner: string, label: string) => `ns-${label}` };
const input = { hook_event_name: "UserPromptSubmit", session_id: "chat", turn_id: "turn-1", prompt: "Use three checkout retries" };
function backend() {
  const events: SessionEvent[] = [];
  const memories = new Map<string, unknown>();
  let appends = 0;
  const transport: CaptureTransport = { destinationId: "test-store", create: async batch => {
    batch.forEach(memory => memories.set(memory.id, memory)); return { created: batch.map(memory => memory.id) };
  }, recall: async () => [], session: {
    namespaces,
    append: async request => {
      const event: SessionEvent = { ...request, eventId: `event-${++appends}`, systemTimestamp: new Date() };
      events.push(event); return { event };
    },
    read: async sessionId => {
      const found = events.filter(event => event.sessionId === sessionId);
      if (!found.length) throw Object.assign(new Error("missing"), { statusCode: 404 });
      return { sessionId, ownerId: "owner", namespaceId: "ns-project", events: found };
    },
  } };
  return { transport, events, memories, appends: () => appends };
}
async function fixture(t: { after: (fn: () => Promise<unknown>) => void }) {
  const directory = await mkdtemp(join(tmpdir(), "ram-session-capture-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

test("default sessions isolate owner/project/client while a deliberate task alias shares only its scope", () => {
  const base = scope(config, "/project", "codex", input).session;
  assert.notEqual(base, scope({ ...config, ownerId: "other" }, "/project", "codex", input).session);
  assert.notEqual(base, scope({ ...config, namespace: "other" }, "/project", "codex", input).session);
  assert.notEqual(base, scope(config, "/project", "claude", input).session);
  const shared = { ...config, sessionId: "shared-task" };
  assert.equal(scope(shared, "/project", "claude", input).session, scope(shared, "/project", "codex", { ...input, session_id: "other-chat" }).session);
  assert.notEqual(scope(shared, "/project", "claude", input).session, scope({ ...shared, ownerId: "other" }, "/project", "claude", input).session);
});

test("compatibility record identity survives the upgrade to scoped session routing", () => {
  const legacySession = `chat-${digest(`codex:${input.session_id}`)}`;
  const expected = `turn-${digest(JSON.stringify([{ owner: "owner", namespace: "project", session: legacySession }, "codex", "turn-1", "USER", 0]))}`;
  const memory = makeEntry(config, "/project", "codex", input)!.memories[0];
  assert.equal(memory.id, expected);
  assert.notEqual(memory.session_id, legacySession);
});

test("conversation chunks preserve role, original timestamp, grouping, source order and extraction owner", async t => {
  const directory = await fixture(t);
  const db = backend();
  const content = "Decision ".repeat(2000);
  const first = makeEntry(config, "/project", "codex", { ...input, prompt: content }, [], "2026-10-16T12:00:00Z")!;
  const second = makeEntry(config, "/project", "codex", { ...input, hook_event_name: "Stop", turn_id: "turn-2", last_assistant_message: "Implemented with tests" }, [], "2026-10-16T12:01:00Z")!;
  await enqueue(directory, db.transport.destinationId, first); await enqueue(directory, db.transport.destinationId, second);
  const result = await flush(directory, db.transport);
  assert.equal(result.sessionSent, first.memories.length + 1);
  assert.equal(db.events.slice(0, -1).map(event => event.content[0].text).join(""), content);
  assert(db.events.slice(0, -1).every(event => event.role === "USER" && event.createdAt.toISOString() === "2026-10-16T12:00:00.000Z"));
  assert.equal(db.events.at(-1)!.role, "ASSISTANT");
  assert(db.events.every(event => event.actorId === "owner"));
  assert.equal(new Set(db.events.map(event => event.sessionId)).size, 1);
  assert.deepEqual(db.events.slice(0, -1).map(event => event.metadata.part), [1, 2, 3]);
  assert.equal(new Set(db.events.slice(0, -1).map(event => event.metadata.captureGroup)).size, 1);
  assert(db.events.at(-1)!.metadata.captureSequence > db.events[0].metadata.captureSequence);
  assert.equal(db.memories.size, db.events.length);
});

test("assistant-first capture establishes the owner through actor attribution", async t => {
  const directory = await fixture(t); const db = backend();
  await enqueue(directory, db.transport.destinationId, makeEntry(config, "/project", "claude", { ...input, hook_event_name: "Stop", last_assistant_message: "Available response" })!);
  await flush(directory, db.transport);
  assert.equal(db.events[0].role, "ASSISTANT"); assert.equal(db.events[0].actorId, "owner");
});

test("typed service event IDs are accepted acknowledgments, not uncertain outcomes", async t => {
  // The unified Iris API returns IDs such as evt_<32 hex>. Rejecting the underscore
  // deferred every turn's compatibility write and checkpoint to the next hook.
  const directory = await fixture(t); const db = backend();
  const append = db.transport.session!.append;
  db.transport.session!.append = async request => {
    const { event } = await append(request);
    return { event: { ...event, eventId: `evt_${"0123456789abcdef".repeat(2)}` } };
  };
  await enqueue(directory, db.transport.destinationId, makeEntry(config, "/project", "codex", input)!);
  const result = await flush(directory, db.transport);
  assert.equal(result.sessionSent, 1);
  assert.equal(result.sessionReconciled, 0);
  assert.equal(result.pending, 0);
  assert.equal(db.memories.size, 1, "the compatibility write completes in the same flush");
});

test("accepted-but-response-lost append reconciles after restart without resending", async t => {
  const directory = await fixture(t); const db = backend();
  const append = db.transport.session!.append;
  db.transport.session!.append = async request => { await append(request); throw new Error("lost response"); };
  const entry = makeEntry(config, "/project", "codex", input)!;
  await enqueue(directory, db.transport.destinationId, entry);
  await assert.rejects(flush(directory, db.transport));
  assert.equal(db.memories.size, 0, "no long-term-only fallback");
  db.transport.session!.append = async () => { throw new Error("must reconcile, not append"); };
  const result = await flush(directory, { ...db.transport, session: { ...db.transport.session! } });
  assert.equal(result.sessionReconciled, 1); assert.equal(db.appends(), 1); assert.equal(result.pending, 0);
  await enqueue(directory, db.transport.destinationId, entry);
  await flush(directory, db.transport);
  assert.equal(db.appends(), 1, "replayed stable hook must not append again");
});

test("missing uncertain readback blocks later events until explicit duplicate-risk recovery", async t => {
  const directory = await fixture(t); const db = backend();
  const append = db.transport.session!.append;
  db.transport.session!.append = async () => { throw new Error("ambiguous transport failure"); };
  await enqueue(directory, db.transport.destinationId, makeEntry(config, "/project", "codex", input)!);
  await enqueue(directory, db.transport.destinationId, makeEntry(config, "/project", "codex", { ...input, turn_id: "turn-2", prompt: "Later event" })!);
  await assert.rejects(flush(directory, db.transport));
  db.transport.session!.append = append;
  await assert.rejects(flush(directory, db.transport), /outcome uncertain/);
  assert.equal(db.appends(), 0);
  const result = await flush(directory, db.transport, [], {}, undefined, { ...config, retryUncertain: true });
  assert.equal(result.sessionSent, 2);
  assert.deepEqual(db.events.map(event => event.content[0].text), [input.prompt, "Later event"]);
});

test("definitively rejected append remains retryable and never allows later events to overtake", async t => {
  const directory = await fixture(t); const db = backend(); const append = db.transport.session!.append;
  db.transport.session!.append = async () => { throw Object.assign(new Error("rejected"), { statusCode: 429 }); };
  await enqueue(directory, db.transport.destinationId, makeEntry(config, "/project", "codex", input)!);
  await enqueue(directory, db.transport.destinationId, makeEntry(config, "/project", "codex", { ...input, turn_id: "turn-2", prompt: "Later event" })!);
  await assert.rejects(flush(directory, db.transport));
  db.transport.session!.append = append;
  await flush(directory, db.transport);
  assert.deepEqual(db.events.map(event => event.content[0].text), [input.prompt, "Later event"]);
});

test("compatibility failure retries independently without repeating session appends", async t => {
  const directory = await fixture(t); const db = backend(); const create = db.transport.create;
  db.transport.create = async () => { throw new Error("compatibility unavailable"); };
  await enqueue(directory, db.transport.destinationId, makeEntry(config, "/project", "codex", input)!);
  await assert.rejects(flush(directory, db.transport));
  assert.equal(db.appends(), 1);
  db.transport.create = create;
  await flush(directory, db.transport);
  assert.equal(db.appends(), 1); assert.equal(db.memories.size, 1);
});

test("current privacy and role/event opt-outs apply to both destinations", async t => {
  const directory = await fixture(t); const db = backend();
  const entry = makeEntry(config, "/project", "codex", { ...input, prompt: "CLIENT-123 private-key" }, ["private-key"])!;
  const path = await enqueue(directory, db.transport.destinationId, entry, ["private-key"]);
  assert(!(await readFile(path, "utf8")).includes("private-key"));
  await flush(directory, db.transport, [], { customPatterns: ["CLIENT-[0-9]+"], omitFields: ["sourceSessionId", "turnId", "repoPath"] });
  assert.equal(db.events[0].content[0].text, "[REDACTED] [REDACTED]");
  assert.equal(db.events[0].metadata.sourceSessionId, undefined);
  assert.equal(db.events[0].metadata.turnId, undefined);
  assert.equal(db.events[0].metadata.repoPath, undefined);
  assert(!JSON.stringify([...db.memories.values()]).includes("CLIENT-123"));
  await enqueue(directory, db.transport.destinationId, makeEntry(config, "/project", "codex", { ...input, turn_id: "disabled-role" })!);
  await flush(directory, db.transport, [], { capturePrompts: false });
  assert.equal(db.events.length, 1);
});

test("tool outcomes are optional SYSTEM evidence and noisy lifecycle boundaries stay direct-only", async t => {
  const directory = await fixture(t); const db = backend();
  const tool = { ...input, tool_name: "Bash", tool_use_id: "call-1", tool_response: "test output", hook_event_name: "PostToolUse" };
  await enqueue(directory, db.transport.destinationId, makeEntry(config, "/project", "codex", tool)!);
  await flush(directory, db.transport); assert.equal(db.events.length, 0);
  const observations = { ...config, sessionObservations: true };
  await enqueue(directory, db.transport.destinationId, makeEntry(observations, "/project", "codex", { ...tool, tool_use_id: "call-2" })!);
  await enqueue(directory, db.transport.destinationId, makeEntry(observations, "/project", "codex", { ...input, hook_event_name: "PreCompact", trigger: "auto" })!);
  await flush(directory, db.transport);
  assert.equal(db.events.length, 1); assert.equal(db.events[0].role, "SYSTEM");
  assert.equal(db.events[0].metadata.captureKind, "observation");
  assert(db.events[0].content[0].text!.includes("not a user instruction"));
});

test("queued tool results honor new nested field rules at both destinations", async t => {
  const directory = await fixture(t);
  const db = backend();
  const settings = { ...config, sessionObservations: true };
  for (const legacy of [false, true]) {
    const entry = makeEntry(settings, "/project", "claude", {
      ...input, hook_event_name: "PostToolUse", tool_name: "Lookup", tool_use_id: "lookup-" + legacy,
      tool_response: [{ EmployeeCode: { value: "private employee reference" }, branch: "private branch", status: "complete" }],
    })!;
    const path = await enqueue(directory, db.transport.destinationId, entry);
    if (legacy) {
      delete entry.observationPolicy;
      await writeFile(path, JSON.stringify({ ...entry, destinationId: db.transport.destinationId }));
    }
    await flush(directory, db.transport, [], { sensitiveFields: ["employeeCode"], omitFields: ["branch"] });
    const memory = db.memories.get(entry.memories[0].id) as { text: string };
    const observation = JSON.parse(memory.text).content;
    assert.deepEqual(JSON.parse(JSON.parse(observation).outcome.text).toolOutput,
      [{ EmployeeCode: "[REDACTED]", status: "complete" }]);
    assert(db.events.at(-1)!.content[0].text!.endsWith("\n" + observation));
    assert.doesNotMatch(JSON.stringify([memory, db.events.at(-1)]), /private employee reference|private branch/);
  }
  assert.equal(db.events.length, 2);
});

test("opaque observation excerpts require their original privacy policy", async t => {
  const directory = await fixture(t);
  const db = backend();
  const settings = { ...config, sessionCapture: false, observations: { ...config.observations, outputChars: 80 } };
  for (const mode of ["matching", "changed", "legacy", "multipart"]) {
    const multipart = mode === "multipart";
    const entry = makeEntry(multipart ? { ...settings, observations: { ...settings.observations, outputChars: 6000 } } : settings,
      "/project", "codex", { ...input, hook_event_name: "PostToolUse", tool_name: "Lookup", tool_use_id: mode,
        tool_response: { employeeCode: "bounded reference", padding: "p".repeat(6500) } })!;
    const path = await enqueue(directory, db.transport.destinationId, entry);
    if (mode === "legacy") {
      delete entry.observationPolicy;
      await writeFile(path, JSON.stringify({ ...entry, destinationId: db.transport.destinationId }));
    }
    assert.equal(entry.memories.length > 1, multipart);
    await flush(directory, db.transport, [], mode === "matching" ? {} : { sensitiveFields: ["employeeCode"] });
    for (const { id } of entry.memories) {
      const { text } = db.memories.get(id) as { text: string };
      const envelope = JSON.parse(text);
      assert.equal(envelope.toolName, "Lookup");
      if (mode === "matching") {
        assert(JSON.parse(envelope.content).outcome.truncated);
        assert.match(text, /bounded reference/);
      } else if (multipart) {
        assert.equal(envelope.content, "[REDACTED]");
      } else {
        assert.equal(JSON.parse(envelope.content).outcome, undefined);
        assert.doesNotMatch(text, /bounded reference/);
      }
    }
  }
});

test("legacy/import queues remain direct-only; missing session transport cannot silently downgrade", async t => {
  const directory = await fixture(t); const db = backend();
  await enqueue(directory, db.transport.destinationId, makeEntry({ ...config, sessionCapture: false }, "/project", "codex", input)!);
  await flush(directory, { ...db.transport, session: undefined }); assert.equal(db.events.length, 0);
  await enqueue(directory, db.transport.destinationId, makeEntry(config, "/project", "codex", { ...input, turn_id: "new" })!);
  await assert.rejects(flush(directory, { ...db.transport, session: undefined }), /Session transport unavailable/);
});

test("concurrent enqueue commits use a durable sequence and concurrent flushes cannot append twice", async t => {
  const directory = await fixture(t); const db = backend();
  await Promise.all(Array.from({ length: 8 }, (_, index) => enqueue(directory, db.transport.destinationId, makeEntry(config, "/project", "codex", { ...input, turn_id: `turn-${index}`, prompt: `message ${index}` })!)));
  const files = (await readdir(directory)).filter(name => name.endsWith(".json")).sort();
  assert.equal(new Set(files.map(name => name.split("-")[0])).size, 8);
  const first = flush(directory, db.transport);
  const second = flush(directory, db.transport);
  const results = await Promise.all([first, second]);
  assert(results.some(result => result.busy)); assert.equal(db.appends(), 8);
  assert.deepEqual(db.events.map(event => event.metadata.captureSequence), [...db.events.map(event => event.metadata.captureSequence)].sort((a, b) => a - b));
});

test("session-only and explicit retry-time destination opt-outs are honored", async t => {
  const directory = await fixture(t); const db = backend();
  await enqueue(directory, db.transport.destinationId, makeEntry({ ...config, compatibilityCapture: false }, "/project", "codex", input)!);
  await flush(directory, db.transport); assert.equal(db.appends(), 1); assert.equal(db.memories.size, 0);
  await enqueue(directory, db.transport.destinationId, makeEntry(config, "/project", "codex", { ...input, turn_id: "optout" })!);
  await flush(directory, db.transport, [], {}, undefined, { ...config, sessionCapture: false });
  assert.equal(db.appends(), 1); assert.equal(db.memories.size, 1);
});

test("uncertain writes cannot be blindly retried after privacy changes or conflicting readback", async t => {
  const directory = await fixture(t); const db = backend(); const append = db.transport.session!.append;
  db.transport.session!.append = async request => { await append(request); throw new Error("response lost"); };
  await enqueue(directory, db.transport.destinationId, makeEntry(config, "/project", "codex", input)!);
  await assert.rejects(flush(directory, db.transport));
  await assert.rejects(flush(directory, db.transport, [], { customPatterns: ["checkout"] }, undefined, { ...config, retryUncertain: true }), /changed under current privacy policy/);
  db.events.push({ ...db.events[0], eventId: "duplicate" });
  await assert.rejects(flush(directory, db.transport, [], {}, undefined, { ...config, retryUncertain: true }), /reconciliation conflict/);
  assert.equal(db.appends(), 1);
});

test("explicit imports cannot accidentally flush captured work while project capture is disabled", async t => {
  const directory = await fixture(t); const db = backend();
  const captured = makeEntry(config, "/project", "codex", input)!;
  await enqueue(directory, db.transport.destinationId, captured);
  const imported = { ...captured.memories[0], id: "import-record", topics: ["import", "claude"] };
  await enqueue(directory, db.transport.destinationId, { version: 1, memories: [imported] });
  const result = await flush(directory, db.transport, [], {}, undefined, { ...config, enabled: false });
  assert.equal(result.pending, 1); assert.equal(db.events.length, 0);
  assert.deepEqual([...db.memories.keys()], ["import-record"]);
});

test("flush holds other destinations and keeps receipts independent for explicitly queued work", async t => {
  const directory = await fixture(t); const db = backend();
  const entry = makeEntry(config, "/project", "codex", input)!;
  const original = await enqueue(directory, db.transport.destinationId, entry);
  const raw = await readFile(original, "utf8");
  const other = { ...db.transport, destinationId: "another-store" };
  const held = await flush(directory, other, [], {}, undefined, { ...config, retryUncertain: true });
  assert.deepEqual(held, { sent: 0, pending: 1, held: 1 });
  assert.equal(await readFile(original, "utf8"), raw);
  assert.equal(db.appends(), 0);
  assert.equal(db.memories.size, 0);
  await enqueue(directory, other.destinationId, entry);
  assert.equal((await flush(directory, other)).sessionSent, 1);
  assert.equal((await flush(directory, db.transport)).sessionSent, 1);
  await enqueue(directory, db.transport.destinationId, entry);
  assert.equal((await flush(directory, db.transport)).sent, 0);
  assert.equal(db.appends(), 2);
});

test("unbound legacy entries and captures without a destination stay local", async t => {
  const directory = await fixture(t); const db = backend();
  const entry = makeEntry(config, "/project", "codex", input)!;
  await writeFile(join(directory, "legacy-session.json"), JSON.stringify(entry));
  await writeFile(join(directory, "legacy-direct.json"), JSON.stringify({ version: 1, memories: entry.memories }));
  await enqueue(directory, null, entry);
  const result = await flush(directory, db.transport);
  assert.deepEqual(result, { sent: 0, pending: 3, held: 3 });
  assert.equal(db.appends(), 0);
  assert.equal(db.memories.size, 0);
});

test("malformed delivery plans are retained rather than silently dropping required destinations", async t => {
  const directory = await fixture(t); const db = backend();
  const path = join(directory, "00000000000000000001-invalid.json");
  const raw = JSON.stringify({ version: 2, destinationId: "test-store", memories: makeEntry(config, "/project", "codex", input)!.memories });
  await writeFile(path, raw);
  await assert.rejects(flush(directory, db.transport), /Invalid capture queue delivery plan/);
  assert.equal(await readFile(path, "utf8"), raw);
  assert.equal(db.appends(), 0); assert.equal(db.memories.size, 0);
});
