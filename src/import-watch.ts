import { fork } from "node:child_process";
import type { ClaudeImportOptions, ImportProvider } from "./claude-import.js";

export type WatchImportOptions = ClaudeImportOptions & {
  directory: string;
  stateDirectory: string;
  queue: string;
  destinationId: string | null;
  write: boolean;
  settleMs?: number;
};

export type WatchImportEvent = {
  provider: ImportProvider;
  file: string;
  status: "preview" | "queued" | "error";
  records?: number;
  enqueued?: number;
};

export type WatchScanRequest = { options: WatchImportOptions; previewed: Set<string> };
export type WatchScanReply = { events: WatchImportEvent[]; previewKeys: string[] } | { error: Error };

export class ImportWatcher {
  private previewed = new Set<string>();

  async scan(options: WatchImportOptions): Promise<WatchImportEvent[]> {
    const child = fork(new URL("./import-watch-worker.mjs", import.meta.url), {
      serialization: "advanced", execArgv: [], stdio: ["ignore", "ignore", "ignore", "ipc"],
    });
    return new Promise((resolve, reject) => {
      child.once("error", reject);
      child.once("close", () => reject(new Error("Import scan ended without a result")));
      child.once("message", message => {
        const reply = message as WatchScanReply;
        if ("error" in reply) return reject(reply.error);
        for (const key of reply.previewKeys) this.previewed.add(key);
        resolve(reply.events);
      });
      child.send({ options, previewed: this.previewed } satisfies WatchScanRequest);
    });
  }
}
