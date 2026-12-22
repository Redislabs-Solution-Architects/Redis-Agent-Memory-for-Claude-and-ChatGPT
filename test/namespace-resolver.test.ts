import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { namespaceResolver, type NamespaceClient } from "../src/namespace-resolver.js";

type Stored = { namespaceId: string; name: string; ownerId: string; state: "ACTIVE" | "ARCHIVED" };

function service(existing: Stored[] = []) {
  const namespaces = [...existing];
  const calls = { search: 0, create: 0 };
  const conflict = (existingId?: string) => Object.assign(new Error("conflict"), { statusCode: 409, ...(existingId ? { existingId } : {}) });
  const client: NamespaceClient = {
    searchNamespaces: async request => {
      calls.search++;
      // The service matches by name; the resolver must still check owner, state and exact name.
      return { items: namespaces.filter(item => item.name.startsWith(request?.query ?? "")).map(item => ({
        ...item, path: item.name, revision: "1", rootId: item.namespaceId, scope: "PERSONAL",
        createdAt: new Date(), updatedAt: new Date() })) };
    },
    createNamespace: async request => {
      calls.create++;
      const clash = namespaces.find(item => item.name === request!.name && item.ownerId === request!.ownerId);
      if (clash) throw conflict(clash.state === "ACTIVE" ? clash.namespaceId : undefined);
      const created: Stored = { namespaceId: `ns_${String(namespaces.length).padStart(32, "0")}`, name: request!.name!, ownerId: request!.ownerId!, state: "ACTIVE" };
      namespaces.push(created);
      return { namespace: { ...created, path: created.name, revision: "1", rootId: created.namespaceId, scope: "PERSONAL",
        createdAt: new Date(), updatedAt: new Date() } };
    },
  };
  return { client, calls, namespaces };
}

async function fixture(t: { after: (fn: () => Promise<unknown>) => void }) {
  const directory = await mkdtemp(join(tmpdir(), "ram-namespaces-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

test("ensure creates a personal namespace for the project label once and reuses it", async () => {
  const backend = service();
  const resolver = namespaceResolver(backend.client);
  const first = await resolver.ensure("owner", "repo-abc");
  const second = await resolver.ensure("owner", "repo-abc");
  assert.equal(first, second);
  assert.equal(backend.calls.create, 1);
  assert.equal(backend.namespaces.length, 1);
});

test("ensure reuses an existing namespace instead of creating a duplicate", async () => {
  const backend = service([{ namespaceId: "ns_existing", name: "repo-abc", ownerId: "owner", state: "ACTIVE" }]);
  assert.equal(await namespaceResolver(backend.client).ensure("owner", "repo-abc"), "ns_existing");
  assert.equal(backend.calls.create, 0);
});

test("a concurrent create conflict resolves to the existing namespace", async () => {
  const backend = service();
  const resolver = namespaceResolver({
    // Simulate another process creating the namespace between this search and create.
    searchNamespaces: async request => backend.calls.create ? backend.client.searchNamespaces(request) : { items: [] },
    createNamespace: async request => {
      await backend.client.createNamespace(request);
      return backend.client.createNamespace(request);
    },
  });
  assert.equal(await resolver.ensure("owner", "repo-abc"), backend.namespaces[0].namespaceId);
});

test("a conflict without existingId falls back to an exact lookup", async () => {
  const backend = service();
  let created = false;
  const resolver = namespaceResolver({
    searchNamespaces: async request => created ? backend.client.searchNamespaces(request) : { items: [] },
    createNamespace: async request => {
      await backend.client.createNamespace(request);
      created = true;
      throw Object.assign(new Error("conflict"), { statusCode: 409 });
    },
  });
  assert.equal(await resolver.ensure("owner", "repo-abc"), backend.namespaces[0].namespaceId);
});

test("archived or inaccessible project namespaces fail clearly instead of writing unscoped", async () => {
  const backend = service([{ namespaceId: "ns_archived", name: "repo-abc", ownerId: "owner", state: "ARCHIVED" }]);
  await assert.rejects(namespaceResolver(backend.client).ensure("owner", "repo-abc"), /archived or inaccessible/);
});

test("find never creates and ignores other owners, prefixes and archived namespaces", async () => {
  const backend = service([
    { namespaceId: "ns_other_owner", name: "repo-abc", ownerId: "someone-else", state: "ACTIVE" },
    { namespaceId: "ns_prefix", name: "repo-abc-old", ownerId: "owner", state: "ACTIVE" },
    { namespaceId: "ns_archived", name: "repo-abc", ownerId: "owner", state: "ARCHIVED" },
  ]);
  assert.equal(await namespaceResolver(backend.client).find("owner", "repo-abc"), undefined);
  assert.equal(backend.calls.create, 0);
});

test("the local cache lets later hook processes skip the lookup, isolated by destination", async t => {
  const directory = await fixture(t);
  const backend = service();
  const id = await namespaceResolver(backend.client, { cacheDirectory: directory, destination: "store-a" }).ensure("owner", "repo-abc");
  const calls = { ...backend.calls };
  assert.equal(await namespaceResolver(backend.client, { cacheDirectory: directory, destination: "store-a" }).find("owner", "repo-abc"), id);
  assert.deepEqual(backend.calls, calls);
  await namespaceResolver(backend.client, { cacheDirectory: directory, destination: "store-b" }).find("owner", "repo-abc");
  assert.equal(backend.calls.search, calls.search + 1);
});

test("a corrupted cache entry is ignored rather than trusted", async t => {
  const directory = await fixture(t);
  const backend = service([{ namespaceId: "ns_existing", name: "repo-abc", ownerId: "owner", state: "ACTIVE" }]);
  const resolver = namespaceResolver(backend.client, { cacheDirectory: directory, destination: "store" });
  await resolver.ensure("owner", "repo-abc");
  const [entry] = await readdir(directory);
  await writeFile(join(directory, entry), JSON.stringify({ namespaceId: "../../not an id" }));
  assert.equal(await namespaceResolver(backend.client, { cacheDirectory: directory, destination: "store" }).find("owner", "repo-abc"), "ns_existing");
});
