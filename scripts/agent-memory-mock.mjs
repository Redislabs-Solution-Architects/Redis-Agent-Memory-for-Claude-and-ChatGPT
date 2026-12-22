// Minimal Agent Memory data plane for packaged smoke tests, loaded with
// NODE_OPTIONS=--import. It replaces fetch, so no network or service is used.
//   TEST_DATABASE  JSON file shared across hook processes: { events, memories, namespaces }
//   TEST_CALLS     optional JSONL log of memory and session calls as { name, arguments }
//   TEST_MODE      comma-separated faults: outage, search-error, malformed-search,
//                  write-error, response-lost
//   TEST_STORE_ID  store ID in request paths (default: test)
// Responses satisfy the SDK's response schemas; filters mirror the service closely
// enough to test scoping, but this is not a reference implementation.
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";

const origin = "https://memory.example.test";
const prefix = `/iris/data/v1/agent-memory/stores/${process.env.TEST_STORE_ID ?? "test"}`;
const modes = new Set((process.env.TEST_MODE ?? "").split(",").filter(Boolean));
const now = () => new Date().toISOString();
const json = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } });
// Error bodies include the key so smoke tests can prove clients never print server responses.
const problem = (status, type, extra = {}) => json({ title: "Simulated failure test-key", type, status, ...extra }, status);
const notFound = () => problem(404, "/errors/resource-not-found");
const log = (name, args) => { if (process.env.TEST_CALLS) appendFileSync(process.env.TEST_CALLS, JSON.stringify({ name, arguments: args }) + "\n"); };

const namespaceIdFor = (ownerId, name) => `ns_${createHash("sha256").update(`${ownerId}:${name}`).digest("hex").slice(0, 32)}`;

function load() {
  try { return { events: [], memories: {}, namespaces: [], ...JSON.parse(readFileSync(process.env.TEST_DATABASE, "utf8")) }; }
  catch (error) { if (error.code === "ENOENT") return { events: [], memories: {}, namespaces: [] }; throw error; }
}
const save = db => writeFileSync(process.env.TEST_DATABASE, JSON.stringify(db));

function matches(memory, filter = {}) {
  if (filter.ownerId?.eq !== undefined && memory.ownerId !== filter.ownerId.eq) return false;
  if (filter.namespaceId?.eq !== undefined && memory.namespaceId !== filter.namespaceId.eq) return false;
  if (filter.topics?.all && !filter.topics.all.every(topic => memory.topics?.includes(topic))) return false;
  return true;
}

globalThis.fetch = async (input, options) => {
  if (modes.has("outage")) throw new Error("private network failure test-key");
  const request = new Request(input, options);
  const url = new URL(request.url);
  if (url.origin !== origin || !url.pathname.startsWith(prefix)) throw new Error("Unexpected endpoint");
  if (request.headers.get("authorization") !== "Bearer test-key") return problem(401, "/errors/unauthorized");
  const path = url.pathname.slice(prefix.length).split("/").filter(Boolean).map(decodeURIComponent);
  const body = request.method === "GET" ? undefined : await request.json();
  const db = load();

  if (path[0] === "namespaces" && path[1] === "search" && request.method === "POST") {
    return json({ items: db.namespaces.filter(item => item.name === body.query && item.ownerId === body.filter?.ownerId) });
  }
  if (path[0] === "namespaces" && path.length === 1 && request.method === "POST") {
    const existing = db.namespaces.find(item => item.name === body.name && item.ownerId === body.ownerId);
    if (existing) return problem(409, "/errors/conflict", { existingId: existing.namespaceId });
    const namespaceId = namespaceIdFor(body.ownerId, body.name);
    const namespace = { namespaceId, name: body.name, ownerId: body.ownerId, scope: body.scope, state: "ACTIVE",
      path: body.name, revision: "1", rootId: namespaceId, createdAt: now(), updatedAt: now() };
    db.namespaces.push(namespace); save(db);
    return json({ namespace }, 201);
  }
  if (path[0] === "sessions" && path[2] === "events" && request.method === "POST") {
    log("add_session_event", { sessionId: path[1], ...body });
    const event = { ...body, sessionId: path[1], eventId: `event-${db.events.length + 1}`, systemTimestamp: now() };
    db.events.push(event); save(db);
    if (modes.has("response-lost")) throw new Error("private server failure test-key");
    return json({ event }, 201);
  }
  if (path[0] === "sessions" && path.length === 2 && request.method === "GET") {
    log("get_session_memory", { sessionId: path[1] });
    const events = db.events.filter(event => event.sessionId === path[1]);
    if (!events.length) return notFound();
    // The service fixes session ownership and namespace from the first event.
    return json({ sessionId: path[1], ownerId: events[0].actorId, namespaceId: events[0].namespaceId, events });
  }
  if (path[0] === "memories" && path[1] === "search" && request.method === "POST") {
    log("search_long_term_memory", body);
    if (modes.has("search-error")) return problem(500, "/errors/unexpected-error");
    if (modes.has("malformed-search")) return json({});
    // Ranking is not emulated: every scoped match is returned in insertion order.
    return json({ items: Object.values(db.memories).filter(memory => matches(memory, body.filter)).slice(0, body.limit ?? 10) });
  }
  if (path[0] === "memories" && path.length === 1 && request.method === "POST") {
    log("create_long_term_memories", body);
    if (modes.has("write-error")) return problem(500, "/errors/unexpected-error");
    for (const memory of body.memories) db.memories[memory.memoryId] = { ...memory, createdAt: now(), updatedAt: now() };
    save(db);
    return json({ created: body.memories.map(memory => memory.memoryId) }, 201);
  }
  if (path[0] === "memories" && path.length === 2 && request.method === "GET") {
    log("get_long_term_memory", { memoryId: path[1] });
    return db.memories[path[1]] ? json(db.memories[path[1]]) : notFound();
  }
  throw new Error(`Unexpected request ${request.method} ${path.join("/")}`);
};
