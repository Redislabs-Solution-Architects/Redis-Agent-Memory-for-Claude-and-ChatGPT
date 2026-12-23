// Importance and age ranking for startup recall.
//
// Importance travels as a topic (`importance-critical` ... `importance-low`)
// because Redis Agent Memory attributes belong to custom memory types, which a
// store must configure first. Memories without one count as medium, so ranking
// a store that never set importance keeps its recency order.

export const importanceLevels = ["critical", "high", "medium", "low"] as const;
export type Importance = typeof importanceLevels[number];

export const preferenceTopic = "preferences";
export const pinnedTopics = ["importance-critical", "importance-high", preferenceTopic];

export function importanceTopic(level: Importance): string { return `importance-${level}`; }

export function importanceOf(topics: string[] | undefined): Importance {
  for (const level of importanceLevels) if (topics?.includes(importanceTopic(level))) return level;
  return "medium";
}

const weight: Record<Importance, number> = { critical: 4, high: 3, medium: 2, low: 1 };
// Days for a memory's age weight to halve. Critical memories never fade.
const halfLifeDays: Record<Importance, number> = { critical: Infinity, high: 90, medium: 30, low: 7 };

export type RankableMemory = { text: string; topics?: string[]; updatedAt?: Date | string; createdAt?: Date | string };

export function startupScore(memory: RankableMemory, now: Date = new Date()): number {
  const level = importanceOf(memory.topics);
  const stamp = new Date(memory.updatedAt ?? memory.createdAt ?? now).valueOf();
  const ageDays = Number.isFinite(stamp) ? Math.max(0, (now.valueOf() - stamp) / 86_400_000) : 0;
  const decay = Number.isFinite(halfLifeDays[level]) ? 0.5 ** (ageDays / halfLifeDays[level]) : 1;
  const preference = memory.topics?.includes(preferenceTopic) ? 1 : 0;
  return weight[level] * decay + preference;
}

/** Highest score first; ties keep their incoming (recency) order. */
export function rankForStartup<T extends RankableMemory>(memories: T[], now: Date = new Date()): T[] {
  return memories.map((memory, index) => ({ memory, index, score: startupScore(memory, now) }))
    .sort((left, right) => right.score - left.score || left.index - right.index)
    .map(entry => entry.memory);
}
