// One shared Redis connection per database URL for the concept graph. The
// bridge can build a gateway per tool call, so connections are cached here.
import { createClient } from "redis";
import { ConceptGraph, type RedisCommands } from "./graph.js";

const graphs = new Map<string, Promise<ConceptGraph>>();

export function validRedisUrl(value: string): string {
  let url: URL;
  try { url = new URL(value); } catch { throw new Error("AGENT_MEMORY_REDIS_URL must be a redis:// or rediss:// URL"); }
  if (url.protocol !== "redis:" && url.protocol !== "rediss:") throw new Error("AGENT_MEMORY_REDIS_URL must be a redis:// or rediss:// URL");
  return value;
}

export function sharedGraph(url: string, prefix: string): Promise<ConceptGraph> {
  const key = `${url}\u0000${prefix}`;
  let graph = graphs.get(key);
  if (!graph) {
    const client = createClient({ url, socket: { connectTimeout: 5000, reconnectStrategy: retries => retries > 3 ? false : 500 } });
    // Never print the URL: it can carry the database password.
    client.on("error", (error: unknown) => console.error(`Redis graph connection: ${error instanceof Error ? error.name : "error"}`));
    graph = client.connect().then(() => new ConceptGraph(client as unknown as RedisCommands, prefix));
    graph.catch(() => graphs.delete(key));
    graphs.set(key, graph);
  }
  return graph;
}

/** Close every shared graph connection, for shutdown and tests. */
export async function closeGraphs(): Promise<void> {
  const pending = [...graphs.values()];
  graphs.clear();
  await Promise.all(pending.map(graph => graph.then(value => value.close(), () => {})));
}
