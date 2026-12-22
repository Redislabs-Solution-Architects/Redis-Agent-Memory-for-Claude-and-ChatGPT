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

const namespaceIdPattern = /^[A-Za-z0-9_-]{1,128}$/;

function statusCode(error: unknown): number | undefined {
  return typeof error === "object" && error !== null && "statusCode" in error && typeof error.statusCode === "number"
    ? error.statusCode : undefined;
}

export function namespaceResolver(client: NamespaceClient): NamespaceResolver {
  // Hooks use a fresh resolver on every invocation. Only Redis-confirmed IDs
  // are memoized here, so routing never depends on files in the checkout.
  const memo = new Map<string, string>();
  const key = (ownerId: string, label: string) => JSON.stringify([ownerId, label]);

  function remember(ownerId: string, label: string, namespaceId: string): string {
    if (!namespaceIdPattern.test(namespaceId)) throw new Error("Redis returned an invalid namespace ID");
    memo.set(key(ownerId, label), namespaceId);
    return namespaceId;
  }

  async function lookup(ownerId: string, label: string): Promise<string | undefined> {
    let cursor: string | undefined;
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
  }

  async function find(ownerId: string, label: string): Promise<string | undefined> {
    const hit = memo.get(key(ownerId, label));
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
      // Verify the winner through the same owner, name, and state checks as a normal lookup.
      const winner = await lookup(ownerId, label);
      if (winner) return remember(ownerId, label, winner);
      throw new Error(`Project namespace ${label} is archived or inaccessible; choose another namespace or restore it`);
    }
  }

  return { ensure, find };
}
