import { constants } from "node:fs";
import { access, lstat, open, realpath, rename, unlink } from "node:fs/promises";
import { join } from "node:path";

async function gitignoreStat(path: string) {
  return lstat(path, { bigint: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return undefined;
  });
}

export async function ensureGitignoreLines(projectRoot: string, lines: readonly string[]): Promise<string[]> {
  const path = join(await realpath(projectRoot), ".gitignore");
  const before = await gitignoreStat(path);
  let contents: Buffer = Buffer.alloc(0);
  if (before) {
    if (!before.isFile() || before.nlink !== 1n) {
      throw new Error(`Refusing to update ${path}: expected a regular file with a single link`);
    }
    const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
    const file = await open(path, flags);
    try {
      const opened = await file.stat({ bigint: true });
      if (!opened.isFile() || opened.nlink !== 1n || opened.dev !== before.dev || opened.ino !== before.ino) {
        throw new Error(`File changed while opening ${path}`);
      }
      contents = await file.readFile();
    } finally {
      await file.close();
    }
  }

  const existing = contents.toString("utf8").split(/\r?\n/);
  const missing = lines.filter((line) => !existing.includes(line));
  if (missing.length === 0) return missing;
  if (before) await access(path, constants.W_OK);

  // Exclusive staging also prevents concurrent installers from publishing stale reads.
  const temporary = `${path}.ram-capture.lock`;
  const staged = await open(temporary, "wx", 0o600);
  try {
    try {
      const prefix = contents.length && contents.at(-1) !== 0x0a ? "\n" : "";
      await staged.writeFile(Buffer.concat([contents, Buffer.from(prefix + missing.join("\n") + "\n")]));
      if (before) await staged.chmod(Number(before.mode & 0o777n));
    } finally {
      await staged.close();
    }
    const current = await gitignoreStat(path);
    if (current?.dev !== before?.dev || current?.ino !== before?.ino || current?.ctimeNs !== before?.ctimeNs) {
      throw new Error(`File changed while updating ${path}`);
    }
    await rename(temporary, path);
  } catch (error) {
    await unlink(temporary);
    throw error;
  }
  return missing;
}
