import assert from "node:assert/strict";
import { link, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { configureCaptureProject } from "../src/capture-install.js";
import { installClaudeDesktopBridge } from "../src/claude-desktop-install.js";

const installers = {
  capture: configureCaptureProject,
  desktop: (root: string) => installClaudeDesktopBridge(root, join(root, "desktop.json"), "node", "server.js"),
};

for (const [name, install] of Object.entries(installers)) {
  for (const [kind, createLink] of Object.entries({ symlink, hardlink: link })) {
    test(`${name} refuses a ${kind} at .gitignore`, async (t) => {
      const root = await mkdtemp(join(tmpdir(), "ram-ignore-link-"));
      try {
        const original = join(root, "shared-rules");
        await writeFile(original, "local-cache/\n");
        try {
          await createLink(original, join(root, ".gitignore"));
        } catch (error) {
          if (kind === "symlink" && process.platform === "win32" && (error as NodeJS.ErrnoException).code === "EPERM") {
            t.skip("Creating symbolic links requires privileges on this system");
            return;
          }
          throw error;
        }
        await assert.rejects(install(root), /expected a regular file with a single link/);
        assert.equal(await readFile(original, "utf8"), "local-cache/\n");
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    });
  }
}

test("capture extends existing rules once and preserves the capture rule result", async () => {
  const root = await mkdtemp(join(tmpdir(), "ram-ignore-rules-"));
  try {
    const path = join(root, ".gitignore");
    const existing = ".memory-capture/\r\nlocal-cache/";
    await writeFile(path, existing);
    assert.equal((await configureCaptureProject(root)).updatedGitignore, false);
    assert.equal((await configureCaptureProject(root)).updatedGitignore, false);
    assert.equal(await readFile(path, "utf8"), existing + "\n.env\n");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
