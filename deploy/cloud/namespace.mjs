// Deployment helper: ensure or remove the bridge's personal namespace in a store.
//
//   node deploy/cloud/namespace.mjs ensure   prints the namespace ID on stdout
//   node deploy/cloud/namespace.mjs remove   deletes it, or archives it when it is not empty
//
// Inputs come from the environment so the key never appears on a command line:
// RAM_TB_URL, RAM_TB_STORE_ID, RAM_TB_API_KEY, RAM_TB_OWNER_ID, RAM_TB_NAMESPACE
// (ensure) or RAM_TB_NAMESPACE_ID (remove). Diagnostics go to stderr.
//
// "ensure" mirrors src/namespace-resolver.ts: an exact-name search for the owner's
// active personal root, then a create, so the bridge resolves the same namespace.
import { AgentMemory } from "@redis-iris/agent-memory";
import { NamespaceNameMatch, NamespaceScope, NamespaceState } from "@redis-iris/agent-memory/models";

function env(name) {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`${name} is not set`);
  return value;
}

function statusCode(error) {
  return typeof error === "object" && error !== null && typeof error.statusCode === "number" ? error.statusCode : undefined;
}

const client = new AgentMemory({
  serverURL: env("RAM_TB_URL"),
  apiKey: env("RAM_TB_API_KEY"),
  storeId: env("RAM_TB_STORE_ID"),
});

async function find(ownerId, label) {
  let cursor;
  do {
    const result = await client.searchNamespaces({
      query: label, match: NamespaceNameMatch.Exact, limit: 10, cursor,
      filter: { ownerId, scope: NamespaceScope.Personal, rootsOnly: true, state: NamespaceState.Active },
    });
    const match = result.items.find(item => item.name === label && item.ownerId === ownerId
      && item.state === NamespaceState.Active && item.scope === NamespaceScope.Personal && !item.parentId);
    if (match) return match.namespaceId;
    cursor = result.nextCursor;
  } while (cursor);
  return undefined;
}

async function ensure() {
  const ownerId = env("RAM_TB_OWNER_ID");
  const label = env("RAM_TB_NAMESPACE");
  const found = await find(ownerId, label);
  if (found) {
    console.error(`namespace ${label} already exists for owner ${ownerId}`);
    process.stdout.write(`existing ${found}\n`);
    return;
  }
  try {
    const created = await client.createNamespace({ name: label, scope: NamespaceScope.Personal, ownerId });
    process.stdout.write(`created ${created.namespace.namespaceId}\n`);
  } catch (error) {
    if (statusCode(error) !== 409) throw error;
    const winner = await find(ownerId, label);
    if (!winner) throw new Error(`namespace ${label} is archived or inaccessible`);
    process.stdout.write(`existing ${winner}\n`);
  }
}

async function remove() {
  const namespaceId = env("RAM_TB_NAMESPACE_ID");
  try {
    await client.deleteNamespace(namespaceId);
    console.error(`deleted namespace ${namespaceId}`);
  } catch (error) {
    const code = statusCode(error);
    if (code === 404) { console.error(`namespace ${namespaceId} is already gone`); return; }
    if (code !== 409) throw error;
    // Not empty (memories or children): the store refuses a delete, so archive it.
    await client.updateNamespace(namespaceId, { state: "ARCHIVED" });
    console.error(`namespace ${namespaceId} holds data; archived it instead of deleting`);
  }
}

const action = process.argv[2];
try {
  if (action === "ensure") await ensure();
  else if (action === "remove") await remove();
  else throw new Error("usage: namespace.mjs ensure|remove");
} catch (error) {
  const code = statusCode(error);
  console.error(`namespace ${action ?? ""} failed${code ? ` (HTTP ${code})` : ""}: ${error instanceof Error ? error.message : "unknown error"}`);
  process.exitCode = 1;
}
