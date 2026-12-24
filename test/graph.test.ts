import assert from "node:assert/strict";
import test from "node:test";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:net";
import { createClient } from "redis";
import { ConceptGraph, type RedisCommands } from "../src/graph.js";
import { MemoryGateway, type MemoryClient } from "../src/memory.js";
import { featureDefaults } from "../src/features.js";
import type { AppConfig } from "../src/config.js";
import { closeGraphs } from "../src/graph-connection.js";

// These tests run against a throwaway local redis-server and skip when none is
// installed. RAM_GRAPH_TEST_URL points them at another database instead (for
// example one with the Query Engine); keys use a fresh prefix per run.
const external = process.env.RAM_GRAPH_TEST_URL;
const available = Boolean(external) || spawnSync("redis-server", ["--version"]).status === 0;
const run = `t${Date.now().toString(36)}`;

async function freePort(): Promise<number> {
  return new Promise(resolve => {
    const server = createServer().listen(0, () => {
      const { port } = server.address() as { port: number };
      server.close(() => resolve(port));
    });
  });
}

async function withRedis(run: (url: string, redis: RedisCommands) => Promise<void>) {
  if (external) {
    const client = createClient({ url: external });
    await client.connect();
    try { await run(external, client as unknown as RedisCommands); } finally { await client.quit().catch(() => {}); }
    return;
  }
  const directory = await mkdtemp(join(tmpdir(), "ram-graph-"));
  const port = await freePort();
  const server: ChildProcess = spawn("redis-server", ["--bind", "127.0.0.1", "--port", String(port), "--dir", directory, "--save", "", "--appendonly", "no"], { stdio: "ignore" });
  const url = `redis://127.0.0.1:${port}`;
  // Redis can still be starting. Let node-redis retry the initial connection
  // instead of calling connect() again on an already opening socket.
  const client = createClient({ url, socket: { reconnectStrategy: retries => retries < 50 ? 100 : false } });
  client.on("error", () => {}); // connect() rejects if the retry budget is exhausted.
  try {
    await client.connect();
    await run(url, client as unknown as RedisCommands);
  } finally {
    if (client.isOpen) client.destroy();
    server.kill();
    await rm(directory, { recursive: true, force: true });
  }
}

test("concepts refine by name, links keep history, and neighbourhoods are bounded by depth", { skip: !available && "redis-server is not installed" }, async () => {
  await withRedis(async (_url, redis) => {
    let clock = Date.parse("2026-12-23T10:00:00Z");
    const graph = new ConceptGraph(redis, `${run}a:`, () => new Date(clock += 1000));
    const scope = "owner\u0000ns";
    await graph.upsertConcept(scope, { name: "API", definition: "Public HTTP API", labels: ["type:service"] });
    const refined = await graph.upsertConcept(scope, { name: "api", definition: "Public HTTP API behind the gateway", labels: ["type:service"] });
    assert.equal(refined.revision, 2);
    assert.equal(refined.name, "api");
    await graph.upsertConcept(scope, { name: "Redis cache", definition: "Session cache", labels: ["type:store"] });
    await graph.upsertConcept(scope, { name: "Postgres", definition: "Primary database", labels: ["type:store"] });

    assert.equal((await graph.link(scope, { from: "api", relation: "depends_on", to: "redis cache" })).changed, true);
    assert.equal((await graph.link(scope, { from: "api", relation: "depends_on", to: "redis cache" })).changed, false, "re-asserting is idempotent");
    await graph.link(scope, { from: "redis cache", relation: "related_to", to: "postgres", provenance: "session:abc" });
    await assert.rejects(graph.link(scope, { from: "api", relation: "depends_on", to: "missing" }), /Unknown concept/);
    await assert.rejects(graph.link(scope, { from: "api", relation: "depends_on", to: "API" }), /itself/);

    const one = await graph.neighbors(scope, "API", 1);
    assert.deepEqual(one?.neighbors.map(concept => concept.name), ["Redis cache"]);
    const two = await graph.neighbors(scope, "api", 2);
    assert.deepEqual(two?.neighbors.map(concept => concept.name).sort(), ["Postgres", "Redis cache"]);
    assert.deepEqual(two?.links, [{ from: "api", relation: "depends_on", to: "Redis cache" }, { from: "Redis cache", relation: "related_to", to: "Postgres" }]);

    await graph.link(scope, { from: "api", relation: "depends_on", to: "redis cache", invalidate: true });
    assert.deepEqual((await graph.neighbors(scope, "api", 1))?.neighbors, []);
    const history = await graph.history(scope, "redis cache");
    assert.equal(history?.length, 2);
    assert.ok(history?.find(link => link.relation === "depends_on")?.invalidatedAt, "ended link stays as history");
    await graph.link(scope, { from: "api", relation: "depends_on", to: "redis cache" });
    assert.equal((await graph.history(scope, "api"))?.[0].invalidatedAt, undefined, "re-asserted link is active again");

    // With the Query Engine this uses the index; without it, a bounded word match.
    await new Promise(resolve => setTimeout(resolve, 200));
    assert.deepEqual((await graph.search(scope, "which database is primary?")).map(concept => concept.name), ["Postgres"]);
    const context = await graph.context(scope, "redis cache");
    assert.equal(context[0].concept, "Redis cache");
    assert.ok(context[0].relations.includes("api -depends_on-> Redis cache"));

    // Scopes do not see each other.
    assert.equal(await graph.getConcept("someone\u0000else", "api"), null);
    assert.deepEqual(await graph.search("someone\u0000else", "api"), []);
  });
});

test("an ontology constrains concept types and relation shapes", { skip: !available && "redis-server is not installed" }, async () => {
  await withRedis(async (_url, redis) => {
    const graph = new ConceptGraph(redis, `${run}b:`);
    const scope = "owner\u0000ns";
    await graph.setOntology(scope, { types: ["service", "incident"], requireType: true, rules: [{ relation: "caused_by", from: "incident", to: "service" }] });
    await assert.rejects(graph.upsertConcept(scope, { name: "x", definition: "untyped" }), /needs a type/);
    await assert.rejects(graph.upsertConcept(scope, { name: "x", definition: "bad", labels: ["type:team"] }), /unknown type/);
    await graph.upsertConcept(scope, { name: "outage", definition: "Dec outage", labels: ["type:incident"] });
    await graph.upsertConcept(scope, { name: "billing", definition: "Billing service", labels: ["type:service"] });
    await graph.link(scope, { from: "outage", relation: "caused_by", to: "billing" });
    await assert.rejects(graph.link(scope, { from: "billing", relation: "caused_by", to: "outage" }), /does not allow service -caused_by-> incident/);
    await assert.rejects(graph.link(scope, { from: "outage", relation: "depends_on", to: "billing" }), /does not allow/);
    assert.equal(await graph.setOntology(scope, null), null);
    await graph.link(scope, { from: "outage", relation: "depends_on", to: "billing" });
  });
});

test("the gateway stores redacted concepts in the RAM scope and adds concept context to search", { skip: !available && "redis-server is not installed" }, async () => {
  await withRedis(async (url) => {
    const client = { async searchLongTermMemory() { return { items: [{ memoryId: "m1", text: "billing notes" }] }; } } as unknown as MemoryClient;
    const config: AppConfig = { baseUrl: "https://memory.example.test", storeId: "s", apiKey: "k", ownerId: "owner", namespaceId: "ns", agentId: "a",
      redisUrl: url, keyPrefix: `${run}c:`, features: { ...featureDefaults, graph: true } };
    const gateway = new MemoryGateway(client, config);
    const saved = await gateway.conceptUpsert({ name: "billing", definition: "Owned by ops, password: hunter2" });
    assert.ok(!saved.definition.includes("hunter2"));
    await gateway.conceptUpsert({ name: "ledger", definition: "Ledger store" });
    await gateway.conceptLink({ from: "billing", relation: "depends_on", to: "ledger" });
    const result = await gateway.search({ query: "billing" });
    assert.deepEqual(result.items?.map(item => item.memoryId), ["m1"]);
    assert.equal((result.concepts as any[])[0].concept, "billing");
    assert.deepEqual((await gateway.conceptNeighbors({ name: "billing", namespaceId: "other" })).neighbors, []);
    await assert.rejects(new MemoryGateway(client, { ...config, redisUrl: undefined }).conceptSearch({ query: "x" }), /AGENT_MEMORY_REDIS_URL/);
    await assert.rejects(new MemoryGateway(client, { ...config, features: featureDefaults }).conceptSearch({ query: "x" }), /disabled/);
    assert.equal((await new MemoryGateway(client, { ...config, features: featureDefaults }).search({ query: "billing" })).concepts, undefined);
    await closeGraphs();
  });
});

// The Redis user documented in docs/recall-features.md, applied to a prefix.
const bridgeAclRules = (prefix: string, withSearch: boolean) => ["on", `~${prefix}*`, "resetchannels", "-@all",
  "+get", "+set", "+del", "+hget", "+hgetall", "+hset", "+hdel", "+exists", "+sadd", "+srem", "+smembers", "+eval", "+quit",
  ...(withSearch ? ["+ft.info", "+ft.search", "+ft.create"] : []), "+ping", "+hello"];

// RAM_GRAPH_TEST_ACL_URL (with RAM_GRAPH_TEST_ACL_PREFIX, default ram-bridge:) runs this
// against a user an administrator already created, such as one on Redis Cloud.
// Otherwise the user is created only on the throwaway local redis-server.
const aclUrl = process.env.RAM_GRAPH_TEST_ACL_URL;

test("a Redis user limited to the bridge prefix can run the graph and nothing else", {
  skip: !aclUrl && (external || !available) && "needs RAM_GRAPH_TEST_ACL_URL or a local redis-server",
}, async t => {
  const exercise = async (redis: RedisCommands, prefix: string, queryEngine: boolean) => {
    const graph = new ConceptGraph(redis, prefix);
    const scope = `acl\u0000${run}`;
    await graph.upsertConcept(scope, { name: "orders", definition: "Order service" });
    await graph.upsertConcept(scope, { name: "inventory", definition: "Inventory service" });
    await graph.link(scope, { from: "orders", relation: "depends_on", to: "inventory" });
    await graph.link(scope, { from: "orders", relation: "depends_on", to: "inventory", invalidate: true });
    assert.ok((await graph.history(scope, "orders"))?.[0].invalidatedAt, "history works without SCAN");
    await graph.link(scope, { from: "orders", relation: "depends_on", to: "inventory" });
    assert.deepEqual((await graph.neighbors(scope, "orders", 2))?.links, [{ from: "orders", relation: "depends_on", to: "inventory" }]);
    await new Promise(resolve => setTimeout(resolve, 200));
    if (queryEngine) assert.equal(await graph.searchMode(), "index", "the documented user can create and query the concept index");
    assert.deepEqual((await graph.search(scope, "inventory")).map(concept => concept.name), ["inventory"]);
    // Reading a key outside the prefix is refused (the key need not exist).
    await assert.rejects(redis.sendCommand(["GET", `ram-store-data:${run}`]), /NOPERM|permission/i);
  };
  if (aclUrl) {
    const client = createClient({ url: aclUrl });
    await client.connect();
    t.after(() => client.quit().catch(() => {}));
    let queryEngine = false;
    try { await client.sendCommand(["FT._LIST"]); queryEngine = true; } catch { /* no Query Engine or no permission */ }
    await exercise(client as unknown as RedisCommands, process.env.RAM_GRAPH_TEST_ACL_PREFIX ?? "ram-bridge:", queryEngine);
    return;
  }
  await withRedis(async (url, admin) => {
    let queryEngine = false;
    try { await admin.sendCommand(["FT._LIST"]); queryEngine = true; } catch { /* Redis without the Query Engine */ }
    const prefix = `${run}acl:`, user = `rambridge-${run}`, password = `p${Math.random().toString(36).slice(2)}${run}`;
    await admin.sendCommand(["ACL", "SETUSER", user, "reset", `>${password}`, ...bridgeAclRules(prefix, queryEngine)]);
    const parsed = new URL(url); parsed.username = user; parsed.password = password;
    const restricted = createClient({ url: parsed.toString() });
    await restricted.connect();
    try {
      await exercise(restricted as unknown as RedisCommands, prefix, queryEngine);
      // Commands that could touch the store's own data are checked with ACL DRYRUN,
      // which evaluates permissions without running anything.
      const outside = `ram-store-data:${run}`;
      for (const command of [["SET", outside, "x"], ["DEL", outside], ["FLUSHALL"], ["FLUSHDB"], ["SCAN", "0"], ["KEYS", "*"],
        ["CONFIG", "GET", "*"], ["EVAL", "return 1", "1", outside], ["SUBSCRIBE", "x"]]) {
        const verdict = String(await admin.sendCommand(["ACL", "DRYRUN", user, ...command]));
        assert.notEqual(verdict, "OK", `${command[0]} must be refused for the bridge user`);
      }
      for (const command of [["HSET", `${prefix}x`, "a", "b"], ["EVAL", "return 1", "1", `${prefix}x`]]) {
        assert.equal(String(await admin.sendCommand(["ACL", "DRYRUN", user, ...command])), "OK", `${command[0]} inside the prefix is allowed`);
      }
    } finally {
      await restricted.quit().catch(() => {});
      await admin.sendCommand(["ACL", "DELUSER", user]).catch(() => {});
    }
  });
});

test("graph metadata follows the calling project's guardrails on writes and reads", { skip: !available && "redis-server is not installed" }, async () => {
  await withRedis(async (url) => {
    const client = {} as MemoryClient;
    const config: AppConfig = { baseUrl: "https://memory.example.test", storeId: "s", apiKey: "fixture-key", ownerId: "owner", namespaceId: "ns", agentId: "a",
      redisUrl: url, keyPrefix: `${run}d:`, features: { ...featureDefaults, graph: true } };
    const ordinary = new MemoryGateway(client, config);
    const guarded = new MemoryGateway(client, { ...config, guardrails: { customPatterns: ["private-ref"] } });
    const concept = { name: "ledger", definition: "Ledger store" };
    const edge = { from: "billing", relation: "depends_on" as const, to: "ledger" };
    try {
      // Seed records that predate the project rule.
      await ordinary.conceptUpsert({ name: "billing", definition: "Billing service" });
      await ordinary.conceptUpsert({ ...concept, sourceMemoryIds: ["memory:one", "memory:private-ref"] });
      await ordinary.conceptLink({ ...edge, provenance: "session:private-ref" });
      assert.deepEqual((await guarded.conceptNeighbors({ name: "billing" })).neighbors[0].sourceMemoryIds, ["memory:one"]);
      assert.equal((await guarded.conceptHistory({ name: "billing" })).links[0].provenance, "session:[REDACTED]");

      await assert.rejects(guarded.conceptUpsert({ ...concept, sourceMemoryIds: ["memory:two", "private-ref"] }),
        { message: "Source memory IDs must be safe to store verbatim under the project guardrails" });
      assert.equal((await ordinary.conceptNeighbors({ name: "ledger" })).concept?.revision, 1);
      const refined = await guarded.conceptUpsert({ ...concept, sourceMemoryIds: ["memory:one", "memory:two"] });
      assert.deepEqual(refined.sourceMemoryIds, ["memory:one", "memory:two"]);
      assert.deepEqual((await ordinary.conceptNeighbors({ name: "ledger" })).concept?.sourceMemoryIds, refined.sourceMemoryIds);

      await guarded.conceptLink({ ...edge, invalidate: true });
      await guarded.conceptLink({ ...edge, provenance: "session:PRIVATE-REF" });
      assert.equal((await ordinary.conceptHistory({ name: "billing" })).links[0].provenance, "session:[REDACTED]");
    } finally { await closeGraphs(); }
  });
});
