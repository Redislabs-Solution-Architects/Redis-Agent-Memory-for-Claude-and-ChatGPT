import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, symlink } from "node:fs/promises";
import { tmpdir, userInfo } from "node:os";
import { basename, dirname, join } from "node:path";
import test from "node:test";
import { assignPendingDestination, captureSpool } from "../src/capture-spool.js";
import { enqueue, pendingCount } from "../src/capture.js";

test("only an explicit destination assignment moves unconfigured writes", async t => {
  const project = await mkdtemp(join(tmpdir(), "ram-spool-"));
  t.after(() => rm(project, { recursive: true, force: true }));
  const base = "https://memory.example.test";
  const first = await captureSpool(project, base, "first");
  t.after(() => rm(dirname(dirname(first.queue)), { recursive: true, force: true }));
  const offline = await captureSpool(project, undefined, undefined);
  const path = await enqueue(offline.queue, null, { version: 1, memories: [] });
  const original = await readFile(path, "utf8");
  assert.equal(offline.queue, first.unassignedQueue);
  assert.equal(await pendingCount(first.queue), 0);
  await assignPendingDestination(first.queue, first.unassignedQueue, "selected-store");
  assert.equal(await pendingCount(offline.queue), 0);
  assert.equal(await pendingCount(first.queue), 1);
  assert.deepEqual(JSON.parse(await readFile(join(first.queue, basename(path)), "utf8")), { ...JSON.parse(original), destinationId: "selected-store" });
  for (const other of [await captureSpool(project, base, "second"), await captureSpool(project, base + "/other", "first")]) {
    assert.equal(await pendingCount(other.queue), 0);
  }
  const sibling = join(project, "other-checkout");
  await mkdir(sibling);
  assert.equal(await pendingCount((await captureSpool(sibling, base, "first")).queue), 0);
});

test("spool refuses a project containing its root and a queue linked into a project", async t => {
  await assert.rejects(captureSpool(userInfo().homedir, undefined, undefined), /separate directories/);
  const project = await mkdtemp(join(tmpdir(), "ram-spool-link-"));
  t.after(() => rm(project, { recursive: true, force: true }));
  const { queue } = await captureSpool(project, undefined, undefined);
  t.after(() => rm(dirname(dirname(queue)), { recursive: true, force: true }));
  await mkdir(dirname(queue), { recursive: true, mode: 0o700 });
  await symlink(project, queue, "junction");
  await assert.rejects(captureSpool(project, undefined, undefined), /Unsafe capture spool directory/);
});
