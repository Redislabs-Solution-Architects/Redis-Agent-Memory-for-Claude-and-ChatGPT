import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  NamespaceNameMatch,
  NamespaceScope,
  NamespaceState,
  type CreateNamespaceRequestContent,
  type CreateNamespaceResponseContent,
  type SearchNamespacesRequestContent,
  type SearchNamespacesResponseContent,
} from "@redis-iris/agent-memory/models";

export interface NamespaceClient {
  searchNamespaces(request?: SearchNamespacesRequestContent): Promise<SearchNamespacesResponseContent>;
  createNamespace(request?: CreateNamespaceRequestContent): Promise<CreateNamespaceResponseContent>;
}

/** Maps a project label, such as `repo-<hash>`, to its namespace resource ID.
 * Since the unified Iris API, sessions and memories accept only namespace IDs.
 * Project labels stay the local identity for queues, receipts and checkpoint IDs.
 */
export interface NamespaceResolver {
  /** Returns the owner's personal namespace for the label, creating it if needed. */
  ensure(ownerId: string, label: string): Promise<string>;
  /** Returns the namespace ID if it exists. Reads never create namespaces. */
  find(ownerId: string, label: string): Promise<string | undefined>;
}

export type NamespaceCache = { cacheDirectory: string; destination: string };

const namespaceIdPattern = /^[A-Za-z0-9_-]{1,128}$/;

function statusCode(error: unknown): number | undefined {
  return typeof error === "object" && error !== null && "statusCode" in error && typeof error.statusCode === "number"
    ? error.statusCode : undefined;
}

function existingId(error: unknown): string | undefined {
  return typeof error === "object" && error !== null && "existingId" in error && typeof error.existingId === "string"
    ? error.existingId : undefined;
}

export function namespaceResolver(client: NamespaceClient, cache?: NamespaceCache): NamespaceResolver {
  const memo = new Map<string, string>();
  const key = (ownerId: string, label: string) => JSON.stringify([ownerId, label]);
  const cachePath = (ownerId: string, label: string) => cache && join(cache.cacheDirectory,
    `${createHash("sha256").update(JSON.stringify([cache.destination, ownerId, label])).digest("hex").slice(0, 32)}.json`);

  async function cached(ownerId: string, label: string): Promise<string | undefined> {
    const memoized = memo.get(key(ownerId, label));
    if (memoized) return memoized;
    const path = cachePath(ownerId, label);
    if (!path) return;
    try {
      const value = JSON.parse(await readFile(path, "utf8")).namespaceId;
      // A tampered or truncated entry falls back to the service, never into a request path.
      return typeof value === "string" && namespaceIdPattern.test(value) ? value : undefined;
    } catch { return; }
  }

  async function remember(ownerId: string, label: string, namespaceId: string): Promise<string> {
    if (!namespaceIdPattern.test(namespaceId)) throw new Error("Redis returned an invalid namespace ID");
    memo.set(key(ownerId, label), namespaceId);
    const path = cachePath(ownerId, label);
    if (path && cache) {
      await mkdir(cache.cacheDirectory, { recursive: true, mode: 0o700 });
      const temporary = `${path}.${randomUUID()}.tmp`;
      await writeFile(temporary, JSON.stringify({ namespaceId }), { mode: 0o600, flag: "wx" });
      await rename(temporary, path);
    }
    return namespaceId;
  }

  async function lookup(ownerId: string, label: string): Promise<string | undefined> {
    const result = await client.searchNamespaces({
      query: label, match: NamespaceNameMatch.Exact, limit: 10,
      filter: { ownerId, scope: NamespaceScope.Personal, rootsOnly: true, state: NamespaceState.Active },
    });
    // Filters organize the search; still require an exact, active match for this owner.
    return result.items.find(item => item.name === label && item.ownerId === ownerId && item.state === NamespaceState.Active)?.namespaceId;
  }

  async function find(ownerId: string, label: string): Promise<string | undefined> {
    const hit = await cached(ownerId, label);
    if (hit) return hit;
    const found = await lookup(ownerId, label);
    return found ? remember(ownerId, label, found) : undefined;
  }

  async function ensure(ownerId: string, label: string): Promise<string> {
    const found = await find(ownerId, label);
    if (found) return found;
    try {
      const created = await client.createNamespace({ name: label, scope: NamespaceScope.Personal, ownerId });
      return remember(ownerId, label, created.namespace.namespaceId);
    } catch (error) {
      if (statusCode(error) !== 409) throw error;
      // Another process may have created it first. Older servers omit existingId.
      const winner = existingId(error) ?? await lookup(ownerId, label);
      if (winner) return remember(ownerId, label, winner);
      throw new Error(`Project namespace ${label} is archived or inaccessible; choose another namespace or restore it`);
    }
  }

  return { ensure, find };
}
