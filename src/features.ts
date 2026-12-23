// Optional recall features. Each one has a switch in `.memory-capture.json`
// (`features`) and an environment variable; the environment wins so an operator
// can override a checked-in project policy without editing it.
import * as z from "zod/v4";
import { readFileSync } from "node:fs";
import { join } from "node:path";

export const featureNames = ["dateRecall", "startupRanking", "supersession", "graph"] as const;
export type FeatureName = typeof featureNames[number];
export type Features = Record<FeatureName, boolean>;

export const featureDefaults: Features = { dateRecall: true, startupRanking: true, supersession: true, graph: false };

export const featureEnvironment: Record<FeatureName, string> = {
  dateRecall: "AGENT_MEMORY_DATE_RECALL",
  startupRanking: "AGENT_MEMORY_STARTUP_RANKING",
  supersession: "AGENT_MEMORY_SUPERSESSION",
  graph: "AGENT_MEMORY_GRAPH",
};

export const featuresSchema = z.object({
  dateRecall: z.boolean().optional(),
  startupRanking: z.boolean().optional(),
  supersession: z.boolean().optional(),
  graph: z.boolean().optional(),
}).optional();
export type FeaturePolicy = z.infer<typeof featuresSchema>;

function flag(name: string, value: string | undefined): boolean | undefined {
  const raw = value?.trim().toLowerCase();
  if (!raw) return undefined;
  if (["1", "true", "on", "yes"].includes(raw)) return true;
  if (["0", "false", "off", "no"].includes(raw)) return false;
  throw new Error(`${name} must be one of on, off, true, false, 1, 0`);
}

export function resolveFeatures(policy: FeaturePolicy = {}, env: NodeJS.ProcessEnv = process.env): Features {
  const resolved = { ...featureDefaults };
  for (const name of featureNames) {
    const fromEnv = flag(featureEnvironment[name], env[featureEnvironment[name]]);
    resolved[name] = fromEnv ?? policy?.[name] ?? featureDefaults[name];
  }
  return resolved;
}

/** Features for a project: its `.memory-capture.json` policy, then the environment. */
export function projectFeatures(env: NodeJS.ProcessEnv = process.env, root = env.MEMORY_CAPTURE_PROJECT_ROOT ?? env.CLAUDE_PROJECT_DIR ?? process.cwd()): Features {
  let policy: FeaturePolicy;
  try {
    const parsed = JSON.parse(readFileSync(join(root, ".memory-capture.json"), "utf8"));
    policy = featuresSchema.parse(parsed?.features);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  return resolveFeatures(policy, env);
}
