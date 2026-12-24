import { isAllowedMemoryEndpoint } from "./endpoint.js";
import * as spool from "./spool-fs.js";
import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, readdir, realpath, rename } from "node:fs/promises";
import { userInfo } from "node:os";
import { isAbsolute, join, relative, sep } from "node:path";

function contains(parent: string, child: string): boolean {
  const path = relative(parent, child);
  return !isAbsolute(path) && path !== ".." && !path.startsWith(".." + sep);
}

function hash(parts: string[]): string {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

export function captureEndpoint(base: string | undefined): URL | undefined {
  if (!base) return;
  try {
    const url = new URL(base);
    if (isAllowedMemoryEndpoint(url) && !url.search && !url.hash) return url;
  } catch { /* Capture can still queue while the destination is unconfigured. */ }
}

// Use the OS account, since the project dotenv loader can populate environment variables.
export async function captureSpool(projectRoot: string, base: string | undefined, store: string | undefined) {
  const account = userInfo();
  const home = await realpath(account.homedir);
  const root = join(home, ".redis-agent-memory-capture");
  const project = await realpath(projectRoot);
  if (contains(project, root) || contains(root, project)) {
    throw new Error("The capture spool and the checkout must be separate directories");
  }
  const homeStat = await lstat(home);
  if (process.platform !== "win32" && (homeStat.uid !== account.uid || (homeStat.mode & 0o022) !== 0)) {
    throw new Error("Capture requires an account-owned home writable only by its owner");
  }
  const projectState = join(root, hash([project]));
  // Include the complete service URL (including any deployment path) and store.
  // Key rotation must still find the original queue and reconciliation receipts.
  const endpoint = captureEndpoint(base);
  const destination = join(projectState, endpoint && store ? hash([endpoint.href, store]) : "unassigned");
  const unassigned = join(projectState, "unassigned");
  const queue = join(destination, "queue");
  const unassignedQueue = join(unassigned, "queue");
  const diagnostics = join(destination, "diagnostics");
  // Missing components are created with 0700 by the first writer. Reject
  // existing links and shared directories before handing any path to a reader.
  const directories = [root, projectState, destination, queue, join(queue, ".receipts"), join(queue, ".checkpoints"),
    diagnostics, unassigned, unassignedQueue];
  for (const path of new Set(directories)) {
    const stat = await lstat(path).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    });
    if (stat && (!stat.isDirectory() || (process.platform !== "win32" && (stat.uid !== account.uid || (stat.mode & 0o077) !== 0)))) {
      throw new Error("Unsafe capture spool directory");
    }
  }
  return { queue, diagnostics, unassignedQueue };
}

// Only an explicit flush can assign writes captured before a destination existed.
// No delivery (and therefore no receipts or deferred jobs) can exist in that queue.
export async function assignPendingDestination(queue: string, unassignedQueue: string, destinationId: string) {
  if (queue === unassignedQueue) throw new Error("Configure the destination before assigning pending writes");
  const entries = await readdir(unassignedQueue, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  await spool.mkdir(queue);
  for (const entry of entries) {
    if (!entry.name.endsWith(".json")) continue;
    if (!entry.isFile()) throw new Error("Invalid unassigned capture entry");
    const target = join(queue, entry.name);
    try { await rename(join(unassignedQueue, entry.name), target); }
    catch (error) {
      // A concurrent explicit assignment may already have claimed the entry.
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      continue;
    }
    // A concurrent flush holds the entry until the explicit assignment is durable.
    const pending = JSON.parse(await spool.readFile(target, "utf8"));
    if (pending.destinationId !== null) continue;
    const tmp = target + "." + randomUUID() + ".tmp";
    await spool.writeFile(tmp, JSON.stringify({ ...pending, destinationId }), { flag: "wx", mode: 0o600 });
    await spool.rename(tmp, target);
  }
}
