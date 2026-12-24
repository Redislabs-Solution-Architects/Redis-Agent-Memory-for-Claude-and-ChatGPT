// Concept graph prototype, adapted from ICM's memoirs (Apache-2.0,
// https://github.com/rtk-ai/icm): concepts with typed, dated relations and an
// optional ontology, stored in plain Redis data structures in the same database
// as the Redis Agent Memory store. No Redis module is needed.
//
// Layout, per scope (owner + namespace), under one hash tag so a cluster keeps a
// scope on one shard and the link script can touch all its keys:
//   <prefix>graph:{<scope>}:concept:<id>   hash   name, definition, labels, ...
//   <prefix>graph:{<scope>}:names          hash   lowercased name -> id
//   <prefix>graph:{<scope>}:out:<id>       set    "<relation>|<target id>" (active)
//   <prefix>graph:{<scope>}:in:<id>        set    "<relation>|<source id>" (active)
//   <prefix>graph:{<scope>}:link:<s>|<r>|<t> hash  weight, provenance, createdAt, invalidatedAt
//   <prefix>graph:{<scope>}:links:<id>     set    link hash keys touching the concept (history)
//   <prefix>graph:{<scope>}:ontology       string JSON ontology
// Invalidated links stay as history in their hash; only the active sets change.
import { createHash } from "node:crypto";
import { redactSensitiveText } from "./privacy.js";

export const relations = ["part_of", "depends_on", "related_to", "contradicts", "refines", "alternative_to", "caused_by", "instance_of", "superseded_by"] as const;
export type Relation = typeof relations[number];

export type Concept = {
  id: string;
  name: string;
  definition: string;
  labels: string[];
  confidence: number;
  revision: number;
  createdAt: string;
  updatedAt: string;
  sourceMemoryIds: string[];
};

export type Link = { source: string; relation: Relation; target: string; weight: number; provenance?: string; createdAt: string; invalidatedAt?: string };

export type Ontology = {
  /** Allowed concept types (`type:<name>` labels). Empty allows any. */
  types?: string[];
  /** Every concept must carry one `type:` label. */
  requireType?: boolean;
  /** Allowed `from:relation:to` shapes; `*` or a missing side allows any type. Empty allows any relation. */
  rules?: Array<{ relation: Relation; from?: string; to?: string }>;
};

/** The subset of a Redis client the graph needs; node-redis satisfies it. */
export interface RedisCommands { sendCommand(args: string[]): Promise<unknown>; quit?(): Promise<unknown> }

export const maxLinksPerConcept = 8;
export const maxContextChars = 2000;
const maxNeighborhood = 50;
const maxScan = 2000;

function allowSourceMemoryId(id: string): boolean { return redactSensitiveText(id) === id; }

function digest(value: string): string { return createHash("sha256").update(value).digest("hex").slice(0, 24); }
export function conceptId(name: string): string { return digest(name.trim().toLowerCase()); }
function typeOf(labels: string[]): string[] { return labels.filter(label => label.startsWith("type:")).map(label => label.slice(5)); }
function words(text: string): string[] { return text.toLowerCase().normalize("NFD").replace(/\p{Diacritic}/gu, "").split(/[^a-z0-9]+/).filter(word => word.length > 1); }

// Assert or invalidate one link atomically. KEYS: link hash, out set, in set,
// source concept, target concept, source history set, target history set. ARGV: action, out member, in member, now,
// weight, provenance. Returns 0 when a concept is missing, 1 on change, 2 when
// nothing changed.
const linkScript = `
if redis.call('EXISTS', KEYS[4]) == 0 or redis.call('EXISTS', KEYS[5]) == 0 then return 0 end
if ARGV[1] == 'assert' then
  local added = redis.call('SADD', KEYS[2], ARGV[2])
  redis.call('SADD', KEYS[3], ARGV[3])
  redis.call('SADD', KEYS[6], KEYS[1])
  redis.call('SADD', KEYS[7], KEYS[1])
  if added == 1 then
    redis.call('HSET', KEYS[1], 'weight', ARGV[5], 'provenance', ARGV[6], 'createdAt', ARGV[4])
    redis.call('HDEL', KEYS[1], 'invalidatedAt')
    return 1
  end
  redis.call('HSET', KEYS[1], 'weight', ARGV[5])
  return 2
end
local removed = redis.call('SREM', KEYS[2], ARGV[2])
redis.call('SREM', KEYS[3], ARGV[3])
if removed == 1 then redis.call('HSET', KEYS[1], 'invalidatedAt', ARGV[4]) return 1 end
return 2`;

export class ConceptGraph {
  private searchIndex: boolean | undefined;

  constructor(private readonly redis: RedisCommands, private readonly prefix = "ram-bridge:", private readonly now: () => Date = () => new Date()) {}

  async close(): Promise<void> { await this.redis.quit?.(); }

  private base(scope: string) { return `${this.prefix}graph:{${digest(scope)}}:`; }
  private conceptKey(scope: string, id: string) { return `${this.base(scope)}concept:${id}`; }

  private async ontology(scope: string): Promise<Ontology | undefined> {
    const raw = await this.redis.sendCommand(["GET", `${this.base(scope)}ontology`]);
    return typeof raw === "string" ? JSON.parse(raw) as Ontology : undefined;
  }

  async setOntology(scope: string, ontology: Ontology | null): Promise<Ontology | null> {
    const key = `${this.base(scope)}ontology`;
    if (!ontology) { await this.redis.sendCommand(["DEL", key]); return null; }
    await this.redis.sendCommand(["SET", key, JSON.stringify(ontology)]);
    return ontology;
  }

  async getOntology(scope: string): Promise<Ontology | null> { return await this.ontology(scope) ?? null; }

  private checkConcept(ontology: Ontology | undefined, name: string, labels: string[]) {
    if (!ontology) return;
    const types = typeOf(labels);
    if (types.length > 1) throw new Error(`Concept '${name}' has ${types.length} type labels; the ontology allows one`);
    if (!types.length && ontology.requireType) throw new Error(`Concept '${name}' needs a type label: one of ${(ontology.types ?? []).join(", ") || "any type:<name>"}`);
    if (types.length && ontology.types?.length && !ontology.types.includes(types[0])) {
      throw new Error(`Concept '${name}' has unknown type '${types[0]}'; allowed types: ${ontology.types.join(", ")}`);
    }
  }

  private checkLink(ontology: Ontology | undefined, relation: Relation, source: Concept, target: Concept) {
    if (!ontology?.rules?.length) return;
    const [from, to] = [typeOf(source.labels)[0], typeOf(target.labels)[0]];
    const side = (rule: string | undefined, actual: string | undefined) => !rule || rule === "*" || rule === actual;
    if (ontology.rules.some(rule => rule.relation === relation && side(rule.from, from) && side(rule.to, to))) return;
    throw new Error(`The ontology does not allow ${from ?? "(untyped)"} -${relation}-> ${to ?? "(untyped)"}`);
  }

  async getConcept(scope: string, name: string, allowId = allowSourceMemoryId): Promise<Concept | null> {
    const id = await this.redis.sendCommand(["HGET", `${this.base(scope)}names`, name.trim().toLowerCase()]);
    return typeof id === "string" ? this.conceptById(scope, id, allowId) : null;
  }

  private async conceptById(scope: string, id: string, allowId?: (id: string) => boolean): Promise<Concept | null> {
    const fields = await this.redis.sendCommand(["HGETALL", this.conceptKey(scope, id)]);
    const record = Array.isArray(fields) ? Object.fromEntries(Array.from({ length: fields.length / 2 }, (_, i) => [String(fields[2 * i]), String(fields[2 * i + 1])]))
      : fields && typeof fields === "object" ? fields as Record<string, string> : {};
    if (!record.name) return null;
    const sourceMemoryIds: string[] = JSON.parse(record.sourceMemoryIds ?? "[]");
    return { id, name: record.name, definition: record.definition ?? "", labels: JSON.parse(record.labels ?? "[]"), confidence: Number(record.confidence ?? 0.5),
      revision: Number(record.revision ?? 1), createdAt: record.createdAt, updatedAt: record.updatedAt,
      sourceMemoryIds: allowId ? sourceMemoryIds.filter(allowId) : sourceMemoryIds };
  }

  /** Create a concept or refine an existing one (same name, case ignored); the revision counts refinements. */
  async upsertConcept(scope: string, input: { name: string; definition: string; labels?: string[]; confidence?: number; sourceMemoryIds?: string[] }, allowId = allowSourceMemoryId): Promise<Concept> {
    const name = input.name.trim();
    if (!name) throw new Error("A concept needs a name");
    const sourceMemoryIds = [...(input.sourceMemoryIds ?? [])];
    if (sourceMemoryIds.some(id => !allowId(id))) throw new Error("Source memory IDs must be safe to store verbatim under the project guardrails");
    const labels = [...new Set(input.labels ?? [])];
    this.checkConcept(await this.ontology(scope), name, labels);
    const id = conceptId(name);
    const existing = await this.conceptById(scope, id, allowId);
    const stamp = this.now().toISOString();
    const concept: Concept = {
      id, name, definition: input.definition, labels, confidence: input.confidence ?? existing?.confidence ?? 0.5,
      revision: (existing?.revision ?? 0) + 1, createdAt: existing?.createdAt ?? stamp, updatedAt: stamp,
      sourceMemoryIds: [...new Set([...(existing?.sourceMemoryIds ?? []), ...sourceMemoryIds])].slice(-50),
    };
    await this.redis.sendCommand(["HSET", this.conceptKey(scope, id), "name", concept.name, "nameWords", words(concept.name).join(" "), "definition", concept.definition,
      "labels", JSON.stringify(concept.labels), "confidence", String(concept.confidence), "revision", String(concept.revision),
      "createdAt", concept.createdAt, "updatedAt", concept.updatedAt, "sourceMemoryIds", JSON.stringify(concept.sourceMemoryIds), "scope", digest(scope)]);
    await this.redis.sendCommand(["HSET", `${this.base(scope)}names`, name.toLowerCase(), id]);
    return concept;
  }

  /** Assert `from -relation-> to`, or with `invalidate` end it while keeping its history. */
  async link(scope: string, input: { from: string; relation: Relation; to: string; weight?: number; provenance?: string; invalidate?: boolean }, redact: (value: string) => string = redactSensitiveText) {
    if (!relations.includes(input.relation)) throw new Error(`Unknown relation '${input.relation}'`);
    const [source, target] = await Promise.all([this.getConcept(scope, input.from), this.getConcept(scope, input.to)]);
    if (!source || !target) throw new Error(`Unknown concept: ${!source ? input.from : input.to}`);
    if (source.id === target.id) throw new Error("A concept cannot link to itself");
    if (!input.invalidate) this.checkLink(await this.ontology(scope), input.relation, source, target);
    const base = this.base(scope);
    const changed = await this.redis.sendCommand(["EVAL", linkScript, "7",
      `${base}link:${source.id}|${input.relation}|${target.id}`, `${base}out:${source.id}`, `${base}in:${target.id}`,
      this.conceptKey(scope, source.id), this.conceptKey(scope, target.id), `${base}links:${source.id}`, `${base}links:${target.id}`,
      input.invalidate ? "invalidate" : "assert", `${input.relation}|${target.id}`, `${input.relation}|${source.id}`,
      this.now().toISOString(), String(input.weight ?? 1), redact(input.provenance ?? "user")]);
    if (Number(changed) === 0) throw new Error("A concept was removed while linking");
    return { from: source.name, relation: input.relation, to: target.name, active: !input.invalidate, changed: Number(changed) === 1 };
  }

  private async edges(scope: string, id: string): Promise<Array<{ relation: Relation; other: string; outgoing: boolean }>> {
    const base = this.base(scope);
    const [out, incoming] = await Promise.all([this.redis.sendCommand(["SMEMBERS", `${base}out:${id}`]), this.redis.sendCommand(["SMEMBERS", `${base}in:${id}`])]);
    const parse = (members: unknown, outgoing: boolean) => (Array.isArray(members) ? members : []).map(String).sort().map(member => {
      const [relation, other] = member.split("|");
      return { relation: relation as Relation, other, outgoing };
    });
    return [...parse(out, true), ...parse(incoming, false)];
  }

  /** The concept, its neighbours up to `depth` hops (1 or 2), and the active links between them, bounded. */
  async neighbors(scope: string, name: string, depth: 1 | 2 = 1, relation?: Relation, allowId = allowSourceMemoryId) {
    const start = await this.getConcept(scope, name, allowId);
    if (!start) return null;
    const concepts = new Map<string, Concept>([[start.id, start]]);
    const links: Array<{ from: string; relation: Relation; to: string }> = [];
    let frontier = [start.id];
    for (let hop = 0; hop < depth && frontier.length; hop++) {
      const next: string[] = [];
      for (const id of frontier) {
        for (const edge of await this.edges(scope, id)) {
          if (relation && edge.relation !== relation) continue;
          if (!concepts.has(edge.other)) {
            if (concepts.size >= maxNeighborhood) continue;
            const other = await this.conceptById(scope, edge.other, allowId);
            if (!other) continue;
            concepts.set(other.id, other);
            next.push(other.id);
          }
          const [from, to] = edge.outgoing ? [id, edge.other] : [edge.other, id];
          if (!links.some(link => link.from === from && link.to === to && link.relation === edge.relation)) links.push({ from, relation: edge.relation, to });
        }
      }
      frontier = next;
    }
    const nameOf = (id: string) => concepts.get(id)?.name ?? id;
    return { concept: start, neighbors: [...concepts.values()].filter(concept => concept.id !== start.id),
      links: links.map(link => ({ from: nameOf(link.from), relation: link.relation, to: nameOf(link.to) })),
      truncated: concepts.size >= maxNeighborhood };
  }

  /** History of one concept's links, active and invalidated. */
  async history(scope: string, name: string, redact: (value: string) => string = redactSensitiveText) {
    const concept = await this.getConcept(scope, name);
    if (!concept) return null;
    const base = this.base(scope);
    const found: Link[] = [];
    // A per-concept set of link keys, so history needs no keyspace SCAN (and the
    // bridge's Redis user needs no SCAN permission).
    const members = await this.redis.sendCommand(["SMEMBERS", `${base}links:${concept.id}`]);
    for (const key of (Array.isArray(members) ? members : []).map(String).sort().slice(0, 200)) {
      const [source, relation, target] = key.slice(`${base}link:`.length).split("|");
      const fields = await this.redis.sendCommand(["HGETALL", key]);
      const record = Array.isArray(fields) ? Object.fromEntries(Array.from({ length: fields.length / 2 }, (_, i) => [String(fields[2 * i]), String(fields[2 * i + 1])])) : fields as Record<string, string>;
      const [from, to] = await Promise.all([this.conceptById(scope, source), this.conceptById(scope, target)]);
      found.push({ source: from?.name ?? source, relation: relation as Relation, target: to?.name ?? target, weight: Number(record.weight ?? 1),
        provenance: record.provenance === undefined ? undefined : redact(record.provenance), createdAt: record.createdAt, ...(record.invalidatedAt ? { invalidatedAt: record.invalidatedAt } : {}) });
    }
    return found.sort((left, right) => (left.createdAt ?? "").localeCompare(right.createdAt ?? ""));
  }

  /** Which search the graph uses on this database: the Query Engine index or the bounded word match. */
  async searchMode(): Promise<"index" | "word-match"> { return await this.ensureIndex() ? "index" : "word-match"; }

  private async ensureIndex(): Promise<boolean> {
    if (this.searchIndex !== undefined) return this.searchIndex;
    const index = `${this.prefix}graph-concepts`;
    try {
      await this.redis.sendCommand(["FT.INFO", index]);
      this.searchIndex = true;
    } catch (error) {
      const message = error instanceof Error ? error.message.toLowerCase() : "";
      if (message.includes("unknown command")) { this.searchIndex = false; return false; }
      try {
        await this.redis.sendCommand(["FT.CREATE", index, "ON", "HASH", "PREFIX", "1", `${this.prefix}graph:`, "SCHEMA",
          "name", "TEXT", "WEIGHT", "3", "definition", "TEXT", "labels", "TEXT", "scope", "TAG"]);
        this.searchIndex = true;
      } catch (createError) {
        // Typically a Redis user without @search or the index prefix: search still works, unindexed.
        console.error(`Redis graph: concept index unavailable (${createError instanceof Error ? createError.message.split("\n")[0].slice(0, 120) : "error"}); using word match.`);
        this.searchIndex = false;
      }
    }
    return this.searchIndex;
  }

  /** Concepts matching a query: the Query Engine when the database has it, else a bounded word match. */
  async search(scope: string, query: string, limit = 5, allowId = allowSourceMemoryId): Promise<Concept[]> {
    const terms = [...new Set(words(query))].slice(0, 12);
    if (!terms.length) return [];
    if (await this.ensureIndex()) {
      try {
        const reply = await this.redis.sendCommand(["FT.SEARCH", `${this.prefix}graph-concepts`,
          `@scope:{${digest(scope)}} (${terms.map(term => `${term}*`).join(" | ")})`, "NOCONTENT", "LIMIT", "0", String(limit), "DIALECT", "2"]);
        // RESP2 replies [total, key, ...]; RESP3 replies { results: [{ id }] }.
        const results = (reply as { results?: unknown } | null)?.results;
        const keys = Array.isArray(reply) ? reply.slice(1).map(String)
          : Array.isArray(results) ? results.map(item => String((item as { id?: unknown }).id ?? "")) : [];
        const marker = `${this.base(scope)}concept:`;
        const found = await Promise.all(keys.filter(key => key.startsWith(marker)).map(key => this.conceptById(scope, key.slice(marker.length), allowId)));
        return found.filter((concept): concept is Concept => Boolean(concept));
      } catch { /* Fall back to the word match below. */ }
    }
    const names = await this.redis.sendCommand(["HGETALL", `${this.base(scope)}names`]);
    const ids = Array.isArray(names) ? names.filter((_, index) => index % 2 === 1).map(String) : Object.values(names as Record<string, string>);
    const scored: Array<{ concept: Concept; score: number }> = [];
    for (const id of ids.slice(0, maxScan)) {
      const concept = await this.conceptById(scope, id);
      if (!concept) continue;
      const nameWords = new Set(words(concept.name)), bodyWords = new Set(words(`${concept.definition} ${concept.labels.join(" ")}`));
      const score = terms.reduce((total, term) => total + (nameWords.has(term) ? 3 : 0) + (bodyWords.has(term) ? 1 : 0), 0);
      if (score) scored.push({ concept, score });
    }
    return scored.sort((left, right) => right.score - left.score || left.concept.name.localeCompare(right.concept.name))
      .slice(0, limit).map(({ concept }) => ({ ...concept, sourceMemoryIds: concept.sourceMemoryIds.filter(allowId) }));
  }

  /** Concepts a recall query is about, each with its first relations, within a character cap. */
  async context(scope: string, query: string, limit = 3) {
    const concepts = await this.search(scope, query, limit);
    const items: Array<{ concept: string; definition: string; relations: string[] }> = [];
    let size = 0;
    for (const concept of concepts) {
      const edges = (await this.edges(scope, concept.id)).slice(0, maxLinksPerConcept);
      const names = await Promise.all(edges.map(edge => this.conceptById(scope, edge.other)));
      const item = { concept: concept.name, definition: concept.definition.replace(/\s+/g, " ").slice(0, 300),
        relations: edges.map((edge, index) => edge.outgoing ? `${concept.name} -${edge.relation}-> ${names[index]?.name ?? edge.other}` : `${names[index]?.name ?? edge.other} -${edge.relation}-> ${concept.name}`) };
      size += JSON.stringify(item).length;
      if (size > maxContextChars) break;
      items.push(item);
    }
    return items;
  }
}
