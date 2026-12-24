import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";

// Only call for a fresh temporary project. Revoke its account-level grant before removing the directory.
export function approveFixture(cli, project, env, url = env.AGENT_MEMORY_BASE_URL, store = env.AGENT_MEMORY_STORE_ID) {
  const run = args => spawnSync(process.execPath, [cli, ...args, "--project", project], { env, encoding: "utf8" });
  const setup = run(["configure", "--approve-url", url, "--approve-store", store]);
  assert.equal(setup.status, 0, setup.stderr);
  assert.equal(JSON.parse(setup.stdout).approved, true);
  return () => {
    const revoked = run(["uninstall"]);
    assert.equal(revoked.status, 0, revoked.stderr);
  };
}
