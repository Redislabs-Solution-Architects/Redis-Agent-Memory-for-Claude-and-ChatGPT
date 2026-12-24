import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { dateWindow, preferDateWindow } from "../src/temporal.js";
import { featureDefaults, resolveFeatures } from "../src/features.js";
import { importanceOf, rankForStartup } from "../src/importance.js";
import { parseIcmExport, planIcmImport, planIcmRecords } from "../src/icm-import.js";
import { captureConfigSchema, digest, flush } from "../src/capture.js";
import { MemoryGateway, type MemoryClient } from "../src/memory.js";
import type { AppConfig } from "../src/config.js";

// Wednesday 2026-12-23, so ISO weeks start on Monday 2026-12-21.
const now = new Date("2026-12-23T15:00:00Z");
const range = (query: string) => {
  const found = dateWindow(query, now);
  return found && [found.start.toISOString().slice(0, 10), found.end.toISOString().slice(0, 10)];
};

test("date windows resolve English and French periods against the caller's clock", () => {
  assert.deepEqual(range("what did we decide today"), ["2026-12-23", "2026-12-24"]);
  assert.deepEqual(range("the fix from yesterday"), ["2026-12-22", "2026-12-23"]);
  assert.deepEqual(range("ce qu'on a vu hier"), ["2026-12-22", "2026-12-23"]);
  assert.deepEqual(range("avant-hier"), ["2026-12-21", "2026-12-22"]);
  assert.deepEqual(range("auth changes last week"), ["2026-12-14", "2026-12-21"]);
  assert.deepEqual(range("la semaine dernière"), ["2026-12-14", "2026-12-21"]);
  assert.deepEqual(range("this week"), ["2026-12-21", "2026-12-28"]);
  assert.deepEqual(range("3 days ago"), ["2026-12-20", "2026-12-21"]);
  assert.deepEqual(range("il y a deux semaines"), ["2026-12-07", "2026-12-14"]);
  assert.deepEqual(range("the past 7 days"), ["2026-12-16", "2026-12-24"]);
  assert.deepEqual(range("les 3 derniers jours"), ["2026-12-20", "2026-12-24"]);
  assert.deepEqual(range("last month"), ["2026-11-01", "2026-12-01"]);
  assert.deepEqual(range("le mois dernier"), ["2026-11-01", "2026-12-01"]);
  assert.deepEqual(range("in March 2024"), ["2024-03-01", "2024-04-01"]);
  assert.deepEqual(range("décidé en mars"), ["2026-03-01", "2026-04-01"]);
  assert.deepEqual(range("rollout plan for september"), undefined);
  assert.deepEqual(range("in september"), ["2026-09-01", "2026-10-01"]);
  assert.deepEqual(range("October 2025 outage"), ["2025-10-01", "2025-11-01"]);
  assert.deepEqual(range("what shipped in 2025"), ["2025-01-01", "2026-01-01"]);
  assert.deepEqual(range("last year"), ["2025-01-01", "2026-01-01"]);
  assert.deepEqual(range("la semaine passée"), ["2026-12-14", "2026-12-21"]);
  assert.deepEqual(range("cette année"), ["2026-01-01", "2027-01-01"]);
  assert.deepEqual(range("en février 2025"), ["2025-02-01", "2025-03-01"]);
});

test("ambiguous phrases do not produce a window", () => {
  for (const query of ["split the file in 2048 chunks", "Mars 2020 rover telemetry", "the last week of the sprint",
    "this year's kernel", "may 2024 be good", "fix the login flow", "in 2031 we migrate"]) {
    assert.equal(dateWindow(query, now), undefined, query);
  }
});

test("a date window reorders matches but never hides unfiltered ones", async () => {
  const calls: unknown[] = [];
  const result = await preferDateWindow("decisions last week", true, 3, async createdAt => {
    calls.push(createdAt);
    return createdAt ? [{ memoryId: "b", text: "inside" }] : [{ memoryId: "a", text: "older" }, { memoryId: "b", text: "inside" }];
  }, now);
  assert.equal(calls.length, 2);
  assert.deepEqual(result.items.map(item => item.memoryId), ["b", "a"]);
  assert.equal(result.dateWindow?.phrase, "last week");
  const off = await preferDateWindow("decisions last week", false, 3, async createdAt => { assert.equal(createdAt, undefined); return [{ memoryId: "a" }]; }, now);
  assert.equal(off.dateWindow, undefined);
});

test("features default safely, read project policy, and let the environment win", () => {
  assert.deepEqual(resolveFeatures({}, {}), featureDefaults);
  assert.equal(featureDefaults.graph, false);
  assert.equal(resolveFeatures({ dateRecall: false }, {}).dateRecall, false);
  assert.equal(resolveFeatures({ dateRecall: false }, { AGENT_MEMORY_DATE_RECALL: "on" }).dateRecall, true);
  assert.equal(resolveFeatures({ graph: true }, { AGENT_MEMORY_GRAPH: "0" }).graph, false);
  assert.throws(() => resolveFeatures({}, { AGENT_MEMORY_GRAPH: "maybe" }), /AGENT_MEMORY_GRAPH/);
  assert.deepEqual(captureConfigSchema.parse({ features: { startupRanking: false } }).features, { startupRanking: false });
});

test("startup ranking favours important and preference memories but keeps recency otherwise", () => {
  const day = 86_400_000;
  const at = (days: number) => new Date(now.valueOf() - days * day);
  const plain = [{ text: "newest", updatedAt: at(1) }, { text: "older", updatedAt: at(5) }];
  assert.deepEqual(rankForStartup(plain, now).map(memory => memory.text), ["newest", "older"]);
  const ranked = rankForStartup([
    { text: "recent chatter", updatedAt: at(0) },
    { text: "old critical rule", updatedAt: at(400), topics: ["importance-critical"] },
    { text: "stale low note", updatedAt: at(30), topics: ["importance-low"] },
    { text: "tab width preference", updatedAt: at(60), topics: ["preferences"] },
  ], now).map(memory => memory.text);
  assert.deepEqual(ranked, ["old critical rule", "recent chatter", "tab width preference", "stale low note"]);
  assert.equal(importanceOf(undefined), "medium");
});

const icmExport = [
  { type: "header", icm_export_version: 1, counts: { memories: 2, facts: 2, feedback: 1 } },
  { type: "memory", id: "01MEM1", topic: "decisions-shop", summary: "Auth uses short-lived JWTs", raw_excerpt: "password: hunter2",
    keywords: ["auth", "jwt"], importance: "high", created_at: "2026-10-01T00:00:00Z", embedding: [0.1, 0.2] },
  { type: "memory", id: "01MEM2", topic: "preferences", summary: "Prefer tabs", importance: "medium", created_at: "2026-11-01T00:00:00Z" },
  { type: "fact", id: "01FACT1", entity: "api", key: "port", value: "8080", source: "user", created_at: "2026-10-02T00:00:00Z", superseded_at: null },
  { type: "fact", id: "01FACT0", entity: "api", key: "port", value: "3000", source: "user", created_at: "2026-09-01T00:00:00Z", superseded_at: "2026-10-02T00:00:00Z" },
  { type: "feedback", id: "01FB", topic: "x" },
];

test("ICM exports become deterministic, redacted records with importance topics", async () => {
  const jsonl = icmExport.map(entry => JSON.stringify(entry)).join("\n");
  assert.deepEqual(parseIcmExport(jsonl), parseIcmExport(JSON.stringify(icmExport)));
  const plan = planIcmRecords(parseIcmExport(jsonl), { ownerId: "owner", namespace: "project" });
  assert.equal(plan.records.length, 3);
  assert.equal(plan.skipped, 2, "superseded fact and feedback are skipped");
  const [decision, preference, fact] = plan.records;
  assert.deepEqual(decision.topics, ["icm-import", "memory", "icm-decisions-shop", "importance-high"]);
  assert.ok(preference.topics.includes("preferences"));
  assert.equal(JSON.parse(fact.text).content, "api port: 8080");
  const body = JSON.parse(decision.text);
  assert.equal(body.originalCreatedAt, "2026-10-01T00:00:00.000Z");
  assert.ok(!decision.text.includes("hunter2") && !decision.text.includes("0.1"));
  assert.deepEqual(planIcmRecords(parseIcmExport(jsonl), { ownerId: "owner", namespace: "project" }).records, plan.records);
  const preview = planIcmRecords(icmExport, { ownerId: "owner", namespace: "project", previewLimit: 1 });
  assert.equal(preview.recordCount, 3);
  assert.deepEqual(preview.records, [decision]);
  const metadataOptions = { ownerId: "owner", namespace: "project", previewLimit: 0 };
  for (const field of [{ topic: "é".repeat(4097) }, { keywords: ["é".repeat(4097)] }]) {
    assert.throws(() => planIcmRecords([{ ...icmExport[1], ...field }], metadataOptions), /metadata exceeds/);
  }
  const filtered = planIcmRecords(parseIcmExport(jsonl), { ownerId: "owner", namespace: "project", topic: "decisions", after: new Date("2026-09-15T00:00:00Z") });
  assert.equal(filtered.records.length, 1);

  const directory = await mkdtemp(join(tmpdir(), "ram-icm-import-"));
  try {
    const input = join(directory, "icm.jsonl");
    await writeFile(input, jsonl);
    assert.equal((await planIcmImport(input, { ownerId: "owner", namespace: "project" })).records.length, 3);
    await writeFile(input, "{\"type\":\"memory\"\nnot json");
    await assert.rejects(planIcmImport(input, { ownerId: "owner", namespace: "project" }), /line 1/);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("ICM topic redaction applies before deriving search tags and session IDs", () => {
  const scope = { ownerId: "owner", namespace: "project" };
  const [preference] = planIcmRecords(icmExport, {
    ...scope, topic: "preferences", guardrails: { sensitiveFields: ["Topic"] },
  }).records;
  assert.equal(JSON.parse(preference.text).topic, "[REDACTED]");
  assert.deepEqual(preference.topics, ["icm-import", "memory", "icm-redacted", "importance-medium"]);
  assert.equal(preference.session_id, `icm-${digest("[REDACTED]")}`);

  const [fact] = planIcmRecords(icmExport, {
    ...scope, topic: "facts-api", guardrails: { customPatterns: ["api$"] },
  }).records;
  assert.equal(JSON.parse(fact.text).topic, "facts-[REDACTED]");
  assert.deepEqual(fact.topics, ["icm-import", "fact", "icm-facts-redacted", "importance-medium"]);
  assert.equal(fact.session_id, `icm-${digest("facts-[REDACTED]")}`);
});

test("ICM delivery replaces stale metadata from older queues and respects the current policy", async () => {
  const directory = await mkdtemp(join(tmpdir(), "ram-icm-queue-"));
  try {
    const { records } = planIcmRecords(icmExport, { ownerId: "owner", namespace: "project" });
    const [decision, preference, fact] = records;
    // Older planners stored raw topic tags even when the envelope was already redacted.
    const legacy = { ...preference, text: JSON.stringify({ ...JSON.parse(preference.text), topic: "[REDACTED]" }) };
    await writeFile(join(directory, "1.json"), JSON.stringify({ version: 1, destinationId: "test-store", memories: [decision, legacy, fact] }));
    const result = await flush(directory, {
      destinationId: "test-store",
      async create([current, previous, ordinary]) {
        assert.deepEqual(current.topics, ["icm-import", "memory", "icm-redacted", "importance-high"]);
        assert.deepEqual(previous.topics, ["icm-import", "memory", "icm-redacted", "importance-medium"]);
        assert.equal(current.session_id, `icm-${digest("[REDACTED]")}`);
        assert.equal(previous.session_id, current.session_id);
        assert.deepEqual(ordinary, fact);
        return { created: [current.id, previous.id, ordinary.id] };
      },
      recall: async () => [],
    }, [], { customPatterns: ["decisions-shop"] });
    assert.equal(result.sent, 3);
    assert.equal(result.pending, 0);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("ICM dry runs show the redacted envelope and all planned metadata", async () => {
  const directory = await mkdtemp(join(tmpdir(), "ram-icm-preview-"));
  try {
    const input = join(directory, "icm.json");
    const guardrails = { sensitiveFields: ["topic"] };
    const scope = { ownerId: "owner", namespace: "project" };
    await writeFile(input, JSON.stringify(icmExport));
    await writeFile(join(directory, ".memory-capture.json"), JSON.stringify({ guardrails }));
    const cli = fileURLToPath(new URL("../src/capture-cli.js", import.meta.url));
    const output = execFileSync(process.execPath, [cli, "import-icm", "--input", input, "--project", directory,
      "--owner", scope.ownerId, "--namespace", scope.namespace, "--preview", "1"], {
      encoding: "utf8", env: { ...process.env, DO_NOT_TRACK: "1", AGENT_MEMORY_API_KEY: "synthetic-api-key" },
    });
    const { dryRun, preview } = JSON.parse(output);
    const [{ text, ...metadata }] = planIcmRecords(icmExport, { ...scope, guardrails }).records;
    assert.equal(dryRun, true);
    assert.deepEqual(preview, [{ ...JSON.parse(text), ...metadata }]);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("memory_search adds a createdAt filter only for the dated search and only when enabled", async () => {
  const searches: any[] = [];
  const client = {
    async searchLongTermMemory(request: any) {
      searches.push(request);
      return { items: request.filter.createdAt ? [{ memoryId: "recent", text: "recent" }] : [{ memoryId: "old", text: "old" }, { memoryId: "recent", text: "recent" }] };
    },
  } as unknown as MemoryClient;
  const config: AppConfig = { baseUrl: "https://memory.example.test", storeId: "s", apiKey: "k", ownerId: "owner", namespaceId: "ns", agentId: "a" };
  const result = await new MemoryGateway(client, config).search({ query: "what changed yesterday" });
  assert.equal(searches.length, 2);
  assert.ok(searches.some(request => request.filter.createdAt?.gte instanceof Date));
  assert.deepEqual(result.items?.map(item => item.memoryId), ["recent", "old"]);
  assert.ok(result.dateWindow);
  searches.length = 0;
  const disabled = new MemoryGateway(client, { ...config, features: { ...featureDefaults, dateRecall: false } });
  await disabled.search({ query: "what changed yesterday" });
  assert.equal(searches.length, 1);
  assert.equal(searches[0].filter.createdAt, undefined);
});

class SupersedeClient {
  records = new Map<string, any>([
    ["old", { memoryId: "old", ownerId: "owner", namespaceId: "ns", text: "Use MySQL", topics: ["auto-capture"], revision: "r1" }],
    ["new", { memoryId: "new", ownerId: "owner", namespaceId: "ns", text: "Use Postgres", topics: [] }],
    ["foreign", { memoryId: "foreign", ownerId: "someone-else", namespaceId: "ns", text: "x", topics: [] }],
  ]);
  updates: any[] = [];
  async getLongTermMemory(id: string) {
    const record = this.records.get(id);
    if (!record) throw Object.assign(new Error("not found"), { statusCode: 404 });
    return record;
  }
  async updateLongTermMemory(id: string, body: any) {
    this.updates.push({ id, body });
    const record = { ...this.records.get(id), ...body };
    this.records.set(id, record);
    return record;
  }
  async searchLongTermMemory() { return { items: [...this.records.values()].filter(record => record.ownerId === "owner") }; }
}

test("supersession tags the older memory, keeps it as history, and hides it from default search", async () => {
  const client = new SupersedeClient();
  const config: AppConfig = { baseUrl: "https://memory.example.test", storeId: "s", apiKey: "k", ownerId: "owner", namespaceId: "ns", agentId: "a" };
  const gateway = new MemoryGateway(client as unknown as MemoryClient, config);
  const result = await gateway.supersede({ memoryId: "old", by: "new", relation: "superseded_by" });
  assert.deepEqual(result.topics, ["auto-capture", "superseded", "superseded-by-new"]);
  assert.equal(client.updates[0].body.expectedRevision, "r1");
  assert.deepEqual((await gateway.search({ query: "database" })).items?.map(item => item.memoryId), ["new"]);
  assert.deepEqual((await gateway.search({ query: "database", includeHistory: true })).items?.map(item => item.memoryId), ["old", "new"]);

  await gateway.supersede({ memoryId: "new", by: "old", relation: "contradicts" });
  assert.ok(client.records.get("new").topics.includes("contradicted-by-old"));
  await assert.rejects(gateway.supersede({ memoryId: "new", relation: "contradicts" }), /conflicts with/);
  await assert.rejects(gateway.supersede({ memoryId: "foreign", by: "new", relation: "superseded_by" }), /No memory matches/);
  await assert.rejects(gateway.supersede({ memoryId: "old", by: "foreign", relation: "superseded_by" }), /No memory matches/);
  await assert.rejects(gateway.supersede({ memoryId: "old", by: "old", relation: "superseded_by" }), /itself/);

  const off = new MemoryGateway(client as unknown as MemoryClient, { ...config, features: { ...featureDefaults, supersession: false } });
  await assert.rejects(off.supersede({ memoryId: "old", by: "new", relation: "superseded_by" }), /disabled/);
  assert.deepEqual((await off.search({ query: "database" })).items?.map(item => item.memoryId), ["old", "new"]);
});
