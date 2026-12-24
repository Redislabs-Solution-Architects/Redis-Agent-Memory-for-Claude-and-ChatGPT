import * as spool from "./spool-fs.js";
import { createHash, randomUUID } from "node:crypto";
import { constants, type BigIntStats } from "node:fs";
import { lstat, mkdir, mkdtemp, open, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, extname, join, resolve } from "node:path";
import { enqueueImport, planChatGptImport, planClaudeImport } from "./claude-import.js";
import type { WatchImportEvent, WatchScanReply, WatchScanRequest } from "./import-watch.js";

const hash = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");

function sameObject(a: BigIntStats, b: BigIntStats): boolean {
  return a.ino !== 0n && a.ino === b.ino && a.dev === b.dev;
}

// Only this child changes cwd. Once it enters the checked directory, subsequent
// lookups use a single entry name, even if the provider is renamed on POSIX.
async function enterDirectory(path: string, expected?: BigIntStats): Promise<BigIntStats | undefined> {
  const absolute = resolve(path);
  try {
    const entry = expected ?? await lstat(path, { bigint: true });
    if (!entry.isDirectory()) return;
    process.chdir(path);
    const current = await stat(".", { bigint: true });
    const named = await lstat(absolute, { bigint: true });
    if (named.isDirectory() && sameObject(entry, current) && sameObject(current, named)) return current;
  } catch (error) {
    if (["ENOENT", "ENOTDIR", "ELOOP"].includes((error as NodeJS.ErrnoException).code ?? "")) return;
    throw error;
  }
}

function eligible(entry: BigIntStats, settleMs: number): boolean {
  return entry.isFile() && entry.size <= 250n * 1024n * 1024n
    && (settleMs <= 0 || Date.now() - Number(entry.mtimeNs) / 1e6 >= settleMs);
}

async function readSettledFile(file: string, settleMs: number, folder: string, providerDirectory: BigIntStats): Promise<Buffer | undefined> {
  const entry = await lstat(file, { bigint: true });
  if (!eligible(entry, settleMs)) return;
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = await handle.stat({ bigint: true });
    if (!eligible(before, settleMs) || !sameObject(entry, before)) return;
    // Some platforms lack O_NOFOLLOW. Bind the open handle to a regular
    // directory entry while the handle is live, before reading any bytes.
    const openedEntry = await lstat(file, { bigint: true });
    if (!openedEntry.isFile() || !sameObject(before, openedEntry)) return;
    if (!sameObject(providerDirectory, await lstat(folder, { bigint: true }))) return;
    const bytes = await handle.readFile();
    const after = await handle.stat({ bigint: true });
    const named = await lstat(file, { bigint: true });
    if (named.isFile() && sameObject(after, named) && before.size === after.size
      && before.mtimeNs === after.mtimeNs && BigInt(bytes.length) === after.size) return bytes;
  } finally {
    await handle.close();
  }
}

async function scan({ options, previewed }: WatchScanRequest): Promise<WatchScanReply> {
  // Resolve caller-relative destinations before entering any input directory.
  const directory = resolve(options.directory);
  const queue = resolve(options.queue);
  const stateDirectory = resolve(options.stateDirectory);
  const temporaryRoot = resolve(tmpdir());
  const previewKeys: string[] = [];
  const events: WatchImportEvent[] = [];
  const scope = hash(JSON.stringify([options.directory, options.ownerId, options.namespace,
    options.after, options.before, options.conversation, options.limit, options.guardrails]));
  const statePath = join(stateDirectory, `${scope}.json`);
  let completed: Record<string, true> = {};
  try {
    const state = JSON.parse(await spool.readFile(statePath, "utf8"));
    if (state.version !== 1 || !state.completed || typeof state.completed !== "object" || Array.isArray(state.completed)
      || Object.values(state.completed).some(value => value !== true)) throw new Error("Invalid import watcher state");
    completed = state.completed;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const root = await lstat(directory, { bigint: true });
  for (const provider of ["claude", "chatgpt"] as const) {
    if (!await enterDirectory(directory, root)) break;
    try {
      await mkdir(provider, { mode: 0o700 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    const providerDirectory = await enterDirectory(provider);
    if (!providerDirectory) continue;
    const folder = join(directory, provider);
    for (const file of (await readdir(".")).sort()) {
      if (!['.zip', '.json', '.md', '.txt'].includes(extname(file).toLowerCase())) continue;
      let temporary: string | undefined;
      try {
        const bytes = await readSettledFile(file, options.settleMs ?? 2000, folder, providerDirectory);
        if (!bytes) continue;
        const fingerprint = hash(`${provider}:${file}:${hash(bytes)}`);
        if (completed[fingerprint]) continue;
        const previewKey = `${scope}:${fingerprint}`;
        if (!options.write && previewed.has(previewKey)) continue;
        // Parse an immutable private snapshot, then remove it even on errors.
        temporary = await mkdtemp(join(temporaryRoot, "ram-import-watch-"));
        const snapshot = join(temporary, basename(file));
        await writeFile(snapshot, bytes, { mode: 0o600 });
        const planner = provider === "claude" ? planClaudeImport : planChatGptImport;
        const plan = await planner(snapshot, { ...options, previewLimit: options.write ? undefined : 0 });
        if (!options.write) {
          previewKeys.push(previewKey);
          events.push({ provider, file, status: "preview", records: plan.recordCount });
          continue;
        }
        const result = await enqueueImport(queue, options.destinationId, plan.records, options.secrets, options.guardrails);
        // Persist only after durable queueing. Network outages are retried by flush.
        completed[fingerprint] = true;
        await spool.mkdir(stateDirectory);
        const pending = `${statePath}.${randomUUID()}.tmp`;
        try {
          await spool.writeFile(pending, JSON.stringify({ version: 1, completed }), { mode: 0o600, flag: "wx" });
          await spool.rename(pending, statePath);
        } finally { await spool.unlink(pending).catch((error: NodeJS.ErrnoException) => { if (error.code !== "ENOENT") throw error; }); }
        events.push({ provider, file, status: "queued", records: plan.recordCount, enqueued: result.enqueued });
      } catch {
        // Provider/parser errors may contain private conversation text.
        events.push({ provider, file, status: "error" });
      } finally {
        if (temporary) await rm(temporary, { recursive: true, force: true });
      }
    }
  }
  return { events, previewKeys };
}

// The foreground CLI handles shutdown after the active scan and its cleanup.
process.on("SIGINT", () => {});
process.on("SIGTERM", () => {});
process.once("message", async message => {
  let reply: WatchScanReply;
  try {
    reply = await scan(message as WatchScanRequest);
  } catch (error) {
    reply = { error: error instanceof Error ? error : new Error("Import scan failed") };
  }
  if (process.connected) process.send!(reply, () => {
    if (process.connected) process.disconnect?.();
  });
});
