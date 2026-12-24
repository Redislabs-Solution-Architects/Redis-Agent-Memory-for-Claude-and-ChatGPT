// The installed Claude plugin shares browser-form credentials with its hooks.
import { resolve } from "node:path";
import { memoryConfigPath } from "./memory-setup.js";

try {
  const option = (name: string) => {
    const index = process.argv.indexOf(name);
    if (index < 0) return undefined;
    const value = process.argv[index + 1];
    if (!value || value.startsWith("--")) throw new Error("Missing option value");
    return value;
  };
  const project = resolve(option("--project") ?? process.env.CLAUDE_PROJECT_DIR ?? process.cwd());
  process.env.MEMORY_CAPTURE_PROJECT_ROOT = project;
  process.argv[2] ??= "hook";
  if (!option("--settings")) process.argv.push("--settings", memoryConfigPath());
  await import("./capture-cli.js");
} catch {
  console.error("Redis capture: could not load configuration; run the setup-redis-memory skill again.");
  if ((process.argv[2] ?? "hook") === "hook") process.stdout.write("{}\n");
  else process.exitCode = 1;
}
