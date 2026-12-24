import { isAllowedMemoryEndpoint } from "./endpoint.js";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { userInfo } from "node:os";
import { isAbsolute, join, relative, sep } from "node:path";

// Account state must not follow HOME, plugin settings paths, or other project dotenv values.
function accountDirectory() {
  return join(userInfo().homedir, ".config", "redis-agent-memory", "capture-projects");
}

export function captureDestination(base: string | undefined, storeId: string | undefined) {
  if (!base || !storeId?.trim()) return;
  const url = URL.canParse(base) ? new URL(base) : undefined;
  if (!url || !isAllowedMemoryEndpoint(url) || url.search || url.hash) return;
  return { url: url.href, storeId };
}

type Destination = NonNullable<ReturnType<typeof captureDestination>>;

async function receipt(projectRoot: string, directory: string) {
  const project = await realpath(projectRoot);
  const state = await realpath(directory);
  const pathFromProject = relative(project, state);
  if (!isAbsolute(pathFromProject) && pathFromProject !== ".." && !pathFromProject.startsWith(`..${sep}`)) {
    throw new Error("Capture approval must be stored outside the project.");
  }
  const id = createHash("sha256").update(project).digest("hex");
  const info = await stat(project, { bigint: true });
  const identity = `${info.dev}:${info.ino}`;
  return { project, identity, path: join(state, `${id}.json`) };
}

export async function captureApproved(projectRoot: string, destination: Destination | undefined, directory = accountDirectory()) {
  if (!destination) return false;
  try {
    const { project, identity, path } = await receipt(projectRoot, directory);
    if (await realpath(path) !== path) return false;
    const grant = JSON.parse(await readFile(path, "utf8"));
    return grant?.project === project && grant.identity === identity &&
      grant.url === destination.url && grant.storeId === destination.storeId;
  } catch {
    return false;
  }
}

export async function approveCapture(projectRoot: string, destination: Destination, directory = accountDirectory()) {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const { project, identity, path } = await receipt(projectRoot, directory);
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, JSON.stringify({ project, identity, ...destination }), { mode: 0o600, flag: "wx" });
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true });
  }
}

export async function revokeCapture(projectRoot: string, directory = accountDirectory()) {
  try {
    const { path } = await receipt(projectRoot, directory);
    await rm(path, { force: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}
