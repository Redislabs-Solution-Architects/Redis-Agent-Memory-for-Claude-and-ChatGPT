import assert from "node:assert/strict";
import test from "node:test";
import { link, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { captureConfigSchema, captureDestinationId, enqueue, flush, makeEntry, pendingCount, scope, type CapturedMemory, type CaptureTransport } from "../src/capture.js";

const config = captureConfigSchema.parse({sessionCapture: false, ownerId: "test-user", namespace: "project"});
const input = {hook_event_name: "UserPromptSubmit", session_id: "source-chat", turn_id: "turn-1", prompt: "Add backoff tests"};
const client = (create: CaptureTransport["create"]): CaptureTransport => ({destinationId: "test-store", create, recall: async () => []});

test("capture destination identifies the HTTPS service address and store", () => {
  const id = captureDestinationId("https://service.test", "store");
  assert.ok(id);
  assert.equal(captureDestinationId("https://SERVICE.test:443/", "store"), id);
  assert.equal(captureDestinationId("https://service.test/tenant/#local", "store"), captureDestinationId("https://service.test/tenant", "store"));
  for (const [base, store] of [["https://other.test", "store"], ["https://service.test", "other"],
    ["https://service.test:8443", "store"], ["https://service.test/tenant", "store"], ["https://service.test/?tenant=other", "store"]]) {
    assert.notEqual(captureDestinationId(base, store), id);
  }
  for (const base of [undefined, "invalid", "http://service.test", "https://user:password@service.test"]) {
    assert.equal(captureDestinationId(base, "store"), null);
  }
  assert.equal(captureDestinationId("https://service.test", undefined), null);
});

test("same project uses separate owners, memory IDs, and safe session IDs", () => {
  const first = makeEntry(config, "/project", "codex", input)!;
  const second = makeEntry({...config, ownerId: "other-user"}, "/project", "codex", input)!;
  assert.equal(first.memories[0].namespace, second.memories[0].namespace);
  assert.notEqual(first.memories[0].owner_id, second.memories[0].owner_id);
  assert.notEqual(first.memories[0].id, second.memories[0].id);
  assert.match(first.memories[0].session_id, /^[a-zA-Z0-9-]{1,64}$/);
  assert.equal(scope(config, "/project", "codex", input).session, scope(config, "/project", "codex", input).session);
  assert.notEqual(scope(config, "/project", "codex", input).session, scope(config, "/project", "claude", input).session);
});

test("defaults need no hard-coded owner and explicit shared task identity is honored", () => {
  const defaults = captureConfigSchema.parse({});
  assert.match(scope(defaults, "/project", "codex", input).owner, /^user-[a-f0-9]{32}$/);
  assert.equal(scope({...config, sessionId: "shared-task"}, "/project", "claude", input).session, scope({...config, sessionId: "shared-task"}, "/project", "codex", input).session);
});

test("captures assistant responses, skips absent messages and disabled capture", () => {
  assert.equal(makeEntry(config, "/project", "codex", { ...input, hook_event_name: "SessionStart" }), null);
  assert.equal(makeEntry({...config, enabled: false}, "/project", "codex", input), null);
  const saved = makeEntry(config, "/project", "claude", {...input, hook_event_name: "Stop", last_assistant_message: "Tests pass"})!;
  assert.equal(JSON.parse(saved.memories[0].text).role, "ASSISTANT");
});

test("redacts configured credentials and chunks without exceeding Redis text limits", () => {
  const saved = makeEntry(config, "/project", "codex", {...input, prompt: 'secret-value mem1_example-token== ' + '\u0000'.repeat(55000)}, ["secret-value"])!;
  assert(saved.memories.length > 1);
  for (const memory of saved.memories) {
    assert(memory.text.length <= 50000);
    assert(!memory.text.includes("secret-value"));
    assert(!memory.text.includes("mem1_example-token"));
  }
  const reconstructed = saved.memories.map(memory => JSON.parse(memory.text).content).join("");
  assert.equal(reconstructed, '[REDACTED] [REDACTED] ' + '\u0000'.repeat(55000));
});

test("identical prompts without a provider turn ID remain separate events", () => {
  const noTurn = {...input, turn_id: undefined};
  assert.notEqual(makeEntry(config, "/project", "claude", noTurn)!.memories[0].id, makeEntry(config, "/project", "claude", noTurn)!.memories[0].id);
});

test("lost response retains queue; replay uses the same IDs and clears only after acknowledgement", async () => {
  const directory = await mkdtemp(join(tmpdir(), "memory-capture-test-"));
  const persisted = new Map<string, CapturedMemory>();
  const entry = makeEntry(config, "/project", "codex", input)!;
  try {
    await enqueue(directory, "test-store", entry);
    await assert.rejects(flush(directory, client(async memories => {
      memories.forEach(memory => persisted.set(memory.id, memory));
      throw new Error("Response lost after server accepted write");
    })));
    assert.equal(await pendingCount(directory), 1);
    const retry = await flush(directory, client(async memories => {
      memories.forEach(memory => persisted.set(memory.id, memory));
      return {created: memories.map(memory => memory.id)};
    }));
    assert.equal(persisted.size, 1);
    assert.equal(retry.pending, 0);
    assert.equal(retry.sent, 1);
  } finally { await rm(directory, {recursive: true, force: true}); }
});

test("partial failure preserves complete queued payload and concurrent flush does not send twice", async () => {
  const directory = await mkdtemp(join(tmpdir(), "memory-capture-test-"));
  try {
    const entry = makeEntry(config, "/project", "codex", input)!;
    await enqueue(directory, "test-store", entry);
    await assert.rejects(flush(directory, client(async () => ({created: [], errors: [{error: "failed"}]}))));
    const files = (await readdir(directory)).filter(name => name.endsWith(".json"));
    assert.deepEqual(JSON.parse(await readFile(join(directory, files[0]), "utf8")), { ...entry, destinationId: "test-store" });
    let release!: () => void;
    const waiting = new Promise<void>(resolve => {release = resolve;});
    let entered!: () => void;
    const started = new Promise<void>(resolve => {entered = resolve;});
    const first = flush(directory, client(async memories => {entered(); await waiting; return {created: memories.map(memory => memory.id)};}));
    await started;
    const second = await flush(directory, client(async () => {throw new Error("should not send");}));
    assert.equal(second.busy, true);
    release();
    await first;
    assert.equal(await pendingCount(directory), 0);
  } finally { await rm(directory, {recursive: true, force: true}); }
});

test("capture and queue sanitize sensitive content before persistence and retry upload", async () => {
  const directory = await mkdtemp(join(tmpdir(), "memory-privacy-test-"));
  try {
    const captured = makeEntry(config, "/project", "codex", { ...input, prompt: "password: hunter2\nContact person@example.com" })!;
    assert(!JSON.stringify(captured).includes("hunter2"));
    assert(!JSON.stringify(captured).includes("person@example.com"));
    const legacy = { ...captured, memories: captured.memories.map(memory => ({ ...memory, text: JSON.stringify({ content: "password: hunter2", title: "person@example.com" }) })) };
    const path = await enqueue(directory, "test-store", legacy);
    assert(!(await readFile(path, "utf8")).includes("hunter2"));
    // Reintroduce unsanitized content to exercise the independent delivery filter.
    await writeFile(path, JSON.stringify({ ...legacy, destinationId: "test-store" }));
    await flush(directory, client(async memories => {
      assert(!JSON.stringify(memories).includes("hunter2"));
      assert(!JSON.stringify(memories).includes("person@example.com"));
      return { created: memories.map(memory => memory.id) };
    }));
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("project guardrails survive queue persistence and apply stricter rules at retry", async () => {
  const directory = await mkdtemp(join(tmpdir(), "ram-policy-queue-"));
  const guardrails = {redact: {email: false}, omitFields: ["sourceSessionId", "turnId"] as Array<"sourceSessionId" | "turnId">};
  const configured = captureConfigSchema.parse({...config, guardrails});
  try {
    const entry = makeEntry(configured, "/project", "codex", {...input, prompt: "person@example.com CLIENT-123"})!;
    const path = await enqueue(directory, "test-store", entry, [], configured.guardrails);
    const envelope = JSON.parse(JSON.parse(await readFile(path, "utf8")).memories[0].text);
    assert.equal(envelope.content, "person@example.com CLIENT-123");
    assert.equal(envelope.sourceSessionId, undefined);
    assert.equal(envelope.turnId, undefined);
    await flush(directory, client(async memories => {
      assert.equal(JSON.parse(memories[0].text).content, "[REDACTED] [REDACTED]");
      return {created: memories.map(memory => memory.id)};
    }), [], {customPatterns: ["CLIENT-[0-9]+"]});
    const disabled = captureConfigSchema.parse({...config, guardrails: {capturePrompts: false}});
    assert.equal(makeEntry(disabled, "/project", "codex", input), null);
    await enqueue(directory, "test-store", entry, [], configured.guardrails);
    const result = await flush(directory, client(async () => {throw new Error("Disabled role uploaded");}), [], disabled.guardrails);
    assert.deepEqual(result, {sent: 0, pending: 0});
  } finally { await rm(directory, {recursive: true, force: true}); }
});

test("spool operations reject redirected directories before queue access", async () => {
  const root = await mkdtemp(join(tmpdir(), "ram-spool-"));
  const state = join(root, ".memory-capture");
  const queue = join(state, "queue");
  const other = join(root, "other", ".memory-capture");
  const otherQueue = join(other, "queue");
  const pending = join(otherQueue, "pending.json");
  try {
    await mkdir(otherQueue, { recursive: true });
    await writeFile(pending, "keep this entry");
    const entry = makeEntry(config, root, "codex", input)!;
    for (const [redirected, target] of [[state, other], [queue, otherQueue]]) {
      if (redirected === queue) await mkdir(state);
      await symlink(target, redirected, "junction");
      await assert.rejects(pendingCount(queue), /Unsafe capture spool path/);
      await assert.rejects(enqueue(queue, "test-store", entry), /Unsafe capture spool path/);
      await assert.rejects(flush(queue, client(async () => assert.fail("unexpected delivery"))), /Unsafe capture spool path/);
      assert.deepEqual(await readdir(otherQueue), ["pending.json"]);
      assert.equal(await readFile(pending, "utf8"), "keep this entry");
      await rm(redirected);
    }
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("flush accepts only regular single-link queue entries", async () => {
  const root = await mkdtemp(join(tmpdir(), "ram-spool-entry-"));
  const queue = join(root, ".memory-capture", "queue");
  const original = join(root, "original");
  const record = join(queue, "pending.json");
  try {
    await mkdir(queue, { recursive: true });
    const contents = JSON.stringify(makeEntry(config, root, "codex", input));
    await writeFile(original, contents);
    for (const createLink of [() => symlink(original, record, "file"), () => link(original, record)]) {
      await createLink();
      await assert.rejects(flush(queue, client(async () => assert.fail("unexpected delivery"))), /Unsafe capture spool path/);
      assert.equal(await readFile(original, "utf8"), contents);
      assert.equal(await pendingCount(queue), 1);
      await rm(record);
    }
  } finally { await rm(root, { recursive: true, force: true }); }
});
