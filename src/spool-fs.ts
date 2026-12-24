import { constants, existsSync } from "node:fs";
import * as fs from "node:fs/promises";
import { basename, dirname, join, parse, relative, resolve, sep } from "node:path";

const unsafe = () => new Error("Unsafe capture spool path");
const pinDirectories = process.platform === "linux" && existsSync("/proc/self/fd");
const directoryFlags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;

// The selected checkout is the trust boundary. Resolve aliases leading to it
// (such as /var on macOS), but never accept a redirect inside its spool.
function spoolRoot(directory: string) {
  const root = parse(directory).root;
  const parts = relative(root, directory).split(sep);
  const start = parts.indexOf(".memory-capture");
  if (start >= 0) return join(root, ...parts.slice(0, start));
  // Standalone queue callers may use the standard macOS temporary directory.
  if (process.platform === "darwin" && ["tmp", "var"].includes(parts[0])) return join(root, parts[0]);
  return root;
}

async function withDirectory<T>(directory: string, create: boolean, use: (directory: string, physical: string) => Promise<T>) {
  const absolute = resolve(directory);
  const root = spoolRoot(absolute);
  let physical = await fs.realpath(root);
  let current = physical;
  let handle: fs.FileHandle | undefined;
  try {
    for (const name of relative(root, absolute).split(sep).filter(Boolean)) {
      physical = join(physical, name);
      const child = join(current, name);
      if (create) {
        try { await fs.mkdir(child, { mode: 0o700 }); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
      }
      const entry = await fs.lstat(child);
      if (!entry.isDirectory() || relative(physical, await fs.realpath(child)) !== "") throw unsafe();
      if (pinDirectories) {
        // Keep the next lookup relative to the checked directory if its name changes.
        const next = await fs.open(child, directoryFlags);
        await handle?.close();
        handle = next;
        current = `/proc/self/fd/${handle.fd}`;
        if (await fs.realpath(current) !== physical) throw unsafe();
      } else {
        current = physical;
      }
    }
    return await use(current, physical);
  } finally {
    await handle?.close();
  }
}

export async function mkdir(directory: string) {
  await withDirectory(directory, true, async () => {});
}

export function readdir(directory: string) {
  return withDirectory(directory, false, path => fs.readdir(path));
}

export function readFile(path: string, encoding: BufferEncoding) {
  return withDirectory(dirname(path), false, async (directory, physical) => {
    const file = join(directory, basename(path));
    const before = await fs.lstat(file, { bigint: true });
    if (!before.isFile() || before.nlink !== 1n) throw unsafe();
    const handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const opened = await handle.stat({ bigint: true });
      if (!opened.isFile() || opened.nlink !== 1n || opened.dev !== before.dev || opened.ino !== before.ino) throw unsafe();
      if (relative(join(physical, basename(path)), await fs.realpath(file)) !== "") throw unsafe();
      return await handle.readFile(encoding);
    } finally { await handle.close(); }
  });
}

export function open(path: string, flags: "wx", mode: number) {
  return withDirectory(dirname(path), false, directory => fs.open(join(directory, basename(path)), flags, mode));
}

export function writeFile(path: string, data: string, options: { mode: number; flag: "wx" }) {
  return withDirectory(dirname(path), false, directory => fs.writeFile(join(directory, basename(path)), data, options));
}

export function rename(source: string, target: string) {
  if (dirname(source) !== dirname(target)) throw unsafe();
  return withDirectory(dirname(source), false, directory => fs.rename(join(directory, basename(source)), join(directory, basename(target))));
}

export function unlink(path: string) {
  return withDirectory(dirname(path), false, directory => fs.unlink(join(directory, basename(path))));
}
