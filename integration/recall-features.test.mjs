import { approveFixture } from "../scripts/capture-fixture.mjs";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { AgentMemory } from "@redis-iris/agent-memory";
import { MemoryGateway } from "../dist/src/memory.js";
import { namespaceResolver } from "../dist/src/namespace-resolver.js";
import { pinnedTopics } from "../dist/src/importance.js";
import { loadMemoryEnvironment } from "../dist/src/shared-settings.js";

// Opt-in live check of the recall features against a real Agent Memory store:
// ICM import delivery, createdAt date windows, the pinned-topic filter used by
// startup ranking, and supersession through conditional topic updates.
// Everything is written under a fresh owner and removed afterwards.
test("live store: ICM import, date windows, pinned topics, and supersession", { timeout: 300000 }, async t => {
  await loadMemoryEnvironment(resolve("."));
  for (const name of ["AGENT_MEMORY_BASE_URL", "AGENT_MEMORY_STORE_ID", "AGENT_MEMORY_API_KEY"]) assert(process.env[name]?.trim(), `Configure ${name} for this opt-in live test`);
  const run = randomUUID();
  const ownerId = `e2e-${run}`, namespace = "recall-features-e2e";
  const directory = await mkdtemp(join(tmpdir(), "ram-live-recall-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const api = new AgentMemory({ serverURL: process.env.AGENT_MEMORY_BASE_URL, storeId: process.env.AGENT_MEMORY_STORE_ID,
    apiKey: process.env.AGENT_MEMORY_API_KEY, debugLogger: { log() {}, group() {}, groupEnd() {} } });
  const options = { timeoutMs: 15000, retries: { strategy: "none" } };
  let namespaceId;
  t.after(async () => {
    for (;;) {
      const result = await api.searchLongTermMemory({ filter: { ownerId: { eq: ownerId } }, limit: 100 }, options);
      if (!result.items.length) break;
      const removed = await api.bulkDeleteLongTermMemories({ memoryIds: result.items.map(item => item.memoryId) }, options);
      assert.equal(removed.errors?.length ?? 0, 0, "Live memory fixture cleanup failed");
      if (result.items.length < 100) break;
    }
    if (namespaceId) {
      try { await api.deleteNamespace(namespaceId, options); }
      catch (error) { if (error.statusCode !== 404) throw new Error("Live namespace fixture cleanup failed; delete only this run's isolated e2e owner namespace"); }
    }
  });

  // Synthetic ICM export: two memories, one active and one superseded fact.
  const exported = [
    { type: "header", icm_export_version: 1 },
    { type: "memory", id: "01LIVE1", topic: "decisions-checkout", summary: "Checkout calls retry three times with exponential backoff",
      keywords: ["checkout", "retry"], importance: "high", created_at: "2026-10-01T00:00:00Z" },
    { type: "memory", id: "01LIVE2", topic: "notes-checkout", summary: "Checkout service logs go to the shared bucket", importance: "low", created_at: "2026-10-02T00:00:00Z" },
    { type: "fact", id: "01LIVEF1", entity: "checkout", key: "timeout", value: "5 seconds", source: "user", created_at: "2026-10-03T00:00:00Z", superseded_at: null },
    { type: "fact", id: "01LIVEF0", entity: "checkout", key: "timeout", value: "30 seconds", source: "user", created_at: "2026-09-01T00:00:00Z", superseded_at: "2026-10-03T00:00:00Z" },
  ];
  const input = join(directory, "icm.jsonl");
  await writeFile(input, exported.map(entry => JSON.stringify(entry)).join("\n"));
  t.after(approveFixture(resolve("dist/src/capture-cli.js"), directory, process.env));
  const imported = spawnSync(process.execPath, [resolve("dist/src/capture-cli.js"), "import-icm", "--input", input, "--owner", ownerId,
    "--namespace", namespace, "--project", directory, "--write"], { cwd: directory, encoding: "utf8", timeout: 60000, env: process.env });
  assert.equal(imported.status, 0, "import-icm --write failed");
  const summary = JSON.parse(imported.stdout.trim().split("\n").at(-1));
  assert.equal(summary.records, 3, "two memories and the active fact are imported");
  assert.equal(summary.skipped, 1, "the superseded fact is skipped");
  assert.equal(summary.pending ?? 0, 0, "every imported record must be acknowledged");

  namespaceId = await namespaceResolver(api).find(ownerId, namespace);
  assert(namespaceId, "The import must create the project's namespace");
  const filter = { ownerId: { eq: ownerId }, namespaceId: { eq: namespaceId }, op: "ALL" };
  let records = [];
  const searchable = Date.now() + 60000;
  for (let attempt = 1; ; attempt++) {
    records = (await api.searchLongTermMemory({ filter: { ...filter, topics: { all: ["icm-import"] } }, limit: 20 }, options)).items;
    t.diagnostic(`Import search attempt ${attempt}: ${records.length} of 3`);
    if (records.length === 3) break;
    assert(records.length < 3, "Unexpected extra records in the isolated scope");
    assert(Date.now() < searchable, `Imported records must become searchable (${records.length} of 3 after 60 seconds)`);
    await delay(2000);
  }
  const byText = text => records.find(item => item.text.includes(text));
  const decision = byText("retry three times"), note = byText("shared bucket"), fact = byText("5 seconds");
  assert(decision && note && fact, "each imported record is stored");
  assert(decision.topics.includes("importance-high") && decision.topics.includes("icm-decisions-checkout"));
  assert(note.topics.includes("importance-low"));
  assert.equal(JSON.parse(decision.text).originalCreatedAt, "2026-10-01T00:00:00.000Z", "the ICM date is kept in the text; createdAt is the service's");

  // createdAt windows (UTC days, as the bridge uses): the service dates records at import, so today holds them and last year does not.
  const now = new Date();
  const dayStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const today = await api.searchLongTermMemory({ filter: { ...filter, createdAt: { gte: dayStart } }, limit: 20 }, options);
  assert.equal(today.items.length, 3, "a createdAt window from the start of today returns the import");
  const lastYear = await api.searchLongTermMemory({ filter: { ...filter, createdAt: { lt: new Date(Date.UTC(now.getUTCFullYear(), 0, 1)) } }, limit: 20 }, options);
  assert.equal(lastYear.items.length, 0, "a window that ends before this year excludes it");

  // Startup ranking fetches pinned records with a topics `in` filter.
  const pinned = await api.searchLongTermMemory({ filter: { ...filter, topics: { in: pinnedTopics } }, limit: 20 }, options);
  assert.deepEqual(pinned.items.map(item => item.memoryId), [decision.memoryId], "only the high-importance record is pinned");

  const gateway = new MemoryGateway(api, { baseUrl: process.env.AGENT_MEMORY_BASE_URL, storeId: process.env.AGENT_MEMORY_STORE_ID,
    apiKey: process.env.AGENT_MEMORY_API_KEY, ownerId, namespaceLabel: namespace, agentId: "test",
    features: { dateRecall: true, startupRanking: true, supersession: true, graph: false } });
  const dated = await gateway.search({ query: "what did we decide today about checkout retries", similarityThreshold: 0, limit: 10 });
  assert.equal(dated.dateWindow?.phrase, "today", "the bridge recognises the date phrase");
  assert(dated.items.some(item => item.memoryId === decision.memoryId), "windowed recall returns today's record");

  // Supersession: a stale revision is refused, then the bridge retags the older record.
  const current = await api.getLongTermMemory(note.memoryId, options);
  assert(current.revision, "the store returns a revision for conditional writes");
  await api.updateLongTermMemory(note.memoryId, { topics: [...current.topics, "e2e-touched"], expectedRevision: current.revision }, options);
  await assert.rejects(api.updateLongTermMemory(note.memoryId, { topics: current.topics, expectedRevision: current.revision }, options),
    error => error.statusCode === 412, "a stale expectedRevision is rejected");
  const superseded = await gateway.supersede({ memoryId: note.memoryId, by: decision.memoryId, relation: "superseded_by" });
  assert(superseded.topics.includes("superseded") && superseded.topics.includes(`superseded-by-${decision.memoryId}`));
  assert((await api.getLongTermMemory(note.memoryId, options)).topics.includes("superseded"), "the store keeps the new topics");
  const hiddenBy = Date.now() + 60000;
  for (;;) {
    const visible = await gateway.search({ query: "checkout service logs shared bucket", similarityThreshold: 0, limit: 10 });
    const history = await gateway.search({ query: "checkout service logs shared bucket", similarityThreshold: 0, limit: 10, includeHistory: true });
    const shownInHistory = history.items.find(item => item.memoryId === note.memoryId);
    if (shownInHistory?.topics?.includes("superseded")) {
      assert(!visible.items.some(item => item.memoryId === note.memoryId), "superseded records leave default recall");
      break;
    }
    assert(Date.now() < hiddenBy, "The updated topics must reach search within 60 seconds");
    await delay(2000);
  }
  console.log("Live recall features verified: ICM import, createdAt windows, pinned topics, conditional supersession.");
});
