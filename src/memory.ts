import { redactSensitiveText, sanitizeMemory, roleAllowed } from "./privacy.js";
import type {
  AddSessionEventRequestContent,
  AddSessionEventResponseContent,
  BulkCreateLongTermMemoriesRequestContent,
  BulkCreateLongTermMemoriesResponseContent,
  GetLongTermMemoryResponseContent,
  GetSessionMemoryResponseContent,
  LongTermMemoryFilter,
  SearchLongTermMemoryRequestContent,
  SearchLongTermMemoryResponseContent,
  StoreHealthResponseContent,
  UpdateLongTermMemoryRequestContent,
  UpdateLongTermMemoryResponseContent,
} from "@redis-iris/agent-memory/models";
import { FilterConjunction, MessageRole } from "@redis-iris/agent-memory/models";
import type { AppConfig } from "./config.js";
import { automaticCheckpointId, canonicalCheckpointId, evidenceCheckpoint } from "./automatic-checkpoint.js";
import { namespaceResolver, type NamespaceClient, type NamespaceResolver } from "./namespace-resolver.js";
import { preferDateWindow, type DateWindow } from "./temporal.js";
import type { ConceptGraph, Ontology, Relation } from "./graph.js";
import { sharedGraph, validRedisUrl } from "./graph-connection.js";

export interface MemoryClient extends NamespaceClient {
  storeHealth(): Promise<StoreHealthResponseContent>;
  addSessionEvent(
    sessionId: string,
    body: AddSessionEventRequestContent,
  ): Promise<AddSessionEventResponseContent>;
  getSessionMemory(
    sessionId: string,
    includeSummarisedEvents?: boolean,
  ): Promise<GetSessionMemoryResponseContent>;
  searchLongTermMemory(
    request?: SearchLongTermMemoryRequestContent,
  ): Promise<SearchLongTermMemoryResponseContent>;
  bulkCreateLongTermMemories(
    request: BulkCreateLongTermMemoriesRequestContent,
  ): Promise<BulkCreateLongTermMemoriesResponseContent>;
  getLongTermMemory(memoryId: string): Promise<GetLongTermMemoryResponseContent>;
  updateLongTermMemory(
    memoryId: string,
    body?: UpdateLongTermMemoryRequestContent,
  ): Promise<UpdateLongTermMemoryResponseContent>;
}

export type SupersessionRelation = "superseded_by" | "contradicts";
export const supersededTopic = "superseded";
export const contradictedTopic = "contradicted";

export type MemoryScope = {
  ownerId?: string;
  namespaceId?: string;
  namespace?: string;
};

export type Checkpoint = {
  summary: string;
  currentGoal?: string;
  completed?: string[];
  nextSteps?: string[];
  blockers?: string[];
  repoPath?: string;
  branch?: string;
  commit?: string;
  changedFiles?: string[];
  notes?: string[];
  automatic?: { version: 1; watermark: string; evidence: Array<{ eventId: string; role: string; quote: string }> };
};

export type SearchInput = MemoryScope & {
  query: string;
  limit?: number;
  similarityThreshold?: number;
  memoryTypes?: string[];
  topics?: string[];
  includeHistory?: boolean;
};

export type AppendInput = MemoryScope & {
  sessionId: string;
  role: "USER" | "ASSISTANT" | "SYSTEM";
  text: string;
  actorId?: string;
  metadata?: unknown;
  createdAt?: Date;
};

function statusCode(error: unknown): number | undefined {
  if (typeof error !== "object" || error === null || !("statusCode" in error)) {
    return undefined;
  }
  return typeof error.statusCode === "number" ? error.statusCode : undefined;
}

function checkpointText(sessionId: string, checkpoint: Checkpoint): string {
  return [
    `Agent handoff checkpoint for session ${sessionId}.`,
    JSON.stringify(checkpoint, null, 2),
  ].join("\n");
}

export class MemoryGateway {
  constructor(
    private readonly client: MemoryClient,
    private readonly config: AppConfig,
    private readonly namespaces: NamespaceResolver = namespaceResolver(client),
    private readonly graphFactory: (() => Promise<ConceptGraph>) | undefined = config.features?.graph
      ? () => {
        if (!config.redisUrl) throw new Error("The concept graph needs AGENT_MEMORY_REDIS_URL: the Redis URL of the database behind this Agent Memory store");
        return sharedGraph(validRedisUrl(config.redisUrl), config.keyPrefix ?? "ram-bridge:");
      }
      : undefined,
  ) {}

  private secrets(): string[] {
    const password = this.config.redisUrl ? (() => { try { return decodeURIComponent(new URL(this.config.redisUrl!).password); } catch { return ""; } })() : "";
    return [this.config.apiKey, ...(password ? [password] : [])];
  }

  private graphFieldIsSensitive(field: string): boolean {
    return this.config.guardrails?.sensitiveFields?.some(name => name.toLowerCase() === field.toLowerCase()) ?? false;
  }

  private sourceMemoryIdFilter() {
    const secrets = this.secrets();
    const sensitive = this.graphFieldIsSensitive("sourceMemoryIds");
    return (id: string) => !sensitive && redactSensitiveText(id, secrets, this.config.guardrails) === id;
  }

  private provenanceRedactor() {
    const secrets = this.secrets();
    const sensitive = this.graphFieldIsSensitive("provenance");
    return (text: string) => sensitive ? "[REDACTED]" : redactSensitiveText(text, secrets, this.config.guardrails);
  }

  // Graph scope is the same owner and namespace resource as memory scope.
  private async graphScope(input: MemoryScope, write: boolean): Promise<{ graph: ConceptGraph; scope: string } | null> {
    if (!this.graphFactory) throw new Error("The concept graph is disabled (AGENT_MEMORY_GRAPH or features.graph)");
    const resolved = write ? await this.writeScope(input) : await this.readScope(input);
    if (!resolved) return null;
    return { graph: await this.graphFactory(), scope: `${resolved.ownerId}\u0000${resolved.namespaceId ?? ""}` };
  }

  async conceptUpsert(input: MemoryScope & { name: string; definition: string; labels?: string[]; confidence?: number; sourceMemoryIds?: string[] }) {
    const target = (await this.graphScope(input, true))!;
    const clean = (text: string) => redactSensitiveText(text, this.secrets(), this.config.guardrails);
    return target.graph.upsertConcept(target.scope, { ...input, name: clean(input.name), definition: clean(input.definition), labels: input.labels?.map(clean) }, this.sourceMemoryIdFilter());
  }

  async conceptLink(input: MemoryScope & { from: string; relation: Relation; to: string; weight?: number; provenance?: string; invalidate?: boolean }) {
    const target = (await this.graphScope(input, true))!;
    return target.graph.link(target.scope, input, this.provenanceRedactor());
  }

  async conceptNeighbors(input: MemoryScope & { name: string; depth?: 1 | 2; relation?: Relation }) {
    const target = await this.graphScope(input, false);
    return (target && await target.graph.neighbors(target.scope, input.name, input.depth ?? 1, input.relation, this.sourceMemoryIdFilter())) ?? { concept: null, neighbors: [], links: [] };
  }

  async conceptSearch(input: MemoryScope & { query: string; limit?: number }) {
    const target = await this.graphScope(input, false);
    return { concepts: target ? await target.graph.search(target.scope, input.query, input.limit ?? 5, this.sourceMemoryIdFilter()) : [] };
  }

  async conceptHistory(input: MemoryScope & { name: string }) {
    const target = await this.graphScope(input, false);
    return { links: (target && await target.graph.history(target.scope, input.name, this.provenanceRedactor())) ?? [] };
  }

  async conceptOntology(input: MemoryScope & { ontology?: Ontology | null }) {
    const target = await this.graphScope(input, input.ontology !== undefined);
    if (!target) return { ontology: null };
    return { ontology: input.ontology === undefined ? await target.graph.getOntology(target.scope) : await target.graph.setOntology(target.scope, input.ontology) };
  }

  contextChars() { return this.config.contextChars ?? 12000; }

  health() {
    return this.client.storeHealth();
  }

  // Local identity: checkpoint IDs hash the configured ID or label, never a
  // server-assigned ID, so they stay stable across clients and namespace lookups.
  private scope(input: MemoryScope): {
    ownerId: string;
    namespaceId?: string;
    namespace?: string;
  } {
    // Per-call scope beats configuration, and an ID beats a label at each level.
    const ownerId = input.ownerId ?? this.config.ownerId;
    if (input.namespaceId) return { ownerId, namespaceId: input.namespaceId };
    if (input.namespace) return { ownerId, namespace: input.namespace };
    if (this.config.namespaceId) return { ownerId, namespaceId: this.config.namespaceId };
    return { ownerId, namespace: this.config.namespaceLabel };
  }

  // Service scope: a label becomes its namespace resource. Writes create it.
  private async writeScope(input: MemoryScope): Promise<{ ownerId: string; namespaceId?: string }> {
    const { ownerId, namespaceId, namespace } = this.scope(input);
    return { ownerId, namespaceId: namespaceId ?? (namespace ? await this.namespaces.ensure(ownerId, namespace) : undefined) };
  }

  // Reads return null for a label with no namespace, so they never widen to unscoped.
  private async readScope(input: MemoryScope): Promise<{ ownerId: string; namespaceId?: string } | null> {
    const { ownerId, namespaceId, namespace } = this.scope(input);
    if (namespaceId || !namespace) return { ownerId, namespaceId };
    const found = await this.namespaces.find(ownerId, namespace);
    return found ? { ownerId, namespaceId: found } : null;
  }

  async append(input: AppendInput) {
    if (!roleAllowed(input.role, this.config.guardrails)) return { skipped: true, reason: "Disabled by memory guardrails" };
    const scope = await this.writeScope(input);
    const role = {
      USER: MessageRole.User,
      ASSISTANT: MessageRole.Assistant,
      SYSTEM: MessageRole.System,
    }[input.role];

    return this.client.addSessionEvent(input.sessionId, {
      actorId:
        input.actorId ??
        (input.role === "USER" ? scope.ownerId : this.config.agentId),
      role,
      content: [{ text: redactSensitiveText(input.text, [this.config.apiKey], this.config.guardrails) }],
      createdAt: input.createdAt ?? new Date(),
      metadata: sanitizeMemory(input.metadata, [this.config.apiKey], this.config.guardrails),
      ...(scope.namespaceId ? { namespaceId: scope.namespaceId } : {}),
    });
  }

  getSession(sessionId: string, includeSummarisedEvents = false) {
    return this.client.getSessionMemory(sessionId, includeSummarisedEvents);
  }

  async search(input: SearchInput): Promise<SearchLongTermMemoryResponseContent & { dateWindow?: DateWindow; concepts?: unknown[] }> {
    const scope = await this.readScope(input);
    if (!scope) return { items: [] };
    const filter: LongTermMemoryFilter = {
      ownerId: { eq: scope.ownerId },
      op: FilterConjunction.All,
    };
    if (scope.namespaceId) filter.namespaceId = { eq: scope.namespaceId };
    if (input.memoryTypes?.length) {
      filter.memoryType = { in: input.memoryTypes };
    }
    if (input.topics?.length) filter.topics = { all: input.topics };

    const limit = input.limit ?? 8;
    let last: SearchLongTermMemoryResponseContent = { items: [] };
    const { items, dateWindow } = await preferDateWindow(input.query, this.config.features?.dateRecall ?? true, limit, async createdAt => {
      const result = await this.client.searchLongTermMemory({
        query: input.query,
        filter: createdAt ? { ...filter, createdAt } : filter,
        limit,
        minScore: input.similarityThreshold ?? 0.65,
      });
      if (!createdAt) last = result;
      return result.items ?? [];
    });
    let concepts: unknown[] | undefined;
    if (this.graphFactory) {
      // Graph context is an addition: a graph outage must not fail memory recall.
      try {
        const graph = await this.graphFactory();
        concepts = await graph.context(`${scope.ownerId}\u0000${scope.namespaceId ?? ""}`, input.query);
      } catch { console.error("Redis graph: concept context unavailable; returning memories only."); }
    }
    const result = { ...last, items, ...(dateWindow ? { dateWindow } : {}), ...(concepts?.length ? { concepts } : {}) };
    // Automatic historical snapshots are never current guidance. resume_context
    // resolves the single current snapshot by authoritative session watermark.
    if (input.includeHistory) return result;
    const hideSuperseded = this.config.features?.supersession !== false;
    return { ...result, items: items.filter(item => !item.topics?.includes("automatic-checkpoint")
      && !(hideSuperseded && item.topics?.includes(supersededTopic))) };
  }

  /**
   * Mark an older memory as replaced by, or in conflict with, another one. The
   * older memory is kept as history: only its topics change. Superseded
   * memories leave default search results; contradicted ones stay, tagged.
   */
  async supersede(input: MemoryScope & { memoryId: string; by?: string; relation: SupersessionRelation }) {
    if (this.config.features?.supersession === false) throw new Error("Supersession is disabled (AGENT_MEMORY_SUPERSESSION or features.supersession)");
    if (input.relation === "contradicts" && !input.by) throw new Error("A contradiction needs the memory it conflicts with");
    if (input.by === input.memoryId) throw new Error("A memory cannot supersede itself");
    const scope = await this.readScope(input);
    if (!scope) throw new Error("No memory matches this scope");
    const inScope = (record: { ownerId?: string; namespaceId?: string }) => record.ownerId === scope.ownerId
      && (!scope.namespaceId || record.namespaceId === scope.namespaceId);
    const old = await this.client.getLongTermMemory(input.memoryId);
    // Scope filters organize memories; they are checked here so one project cannot retag another's.
    if (!inScope(old)) throw new Error("No memory matches this scope");
    if (input.by && !inScope(await this.client.getLongTermMemory(input.by))) throw new Error("No memory matches this scope");
    const [marker, pointer] = input.relation === "superseded_by" ? [supersededTopic, "superseded-by-"] : [contradictedTopic, "contradicted-by-"];
    const topics = [...new Set([...(old.topics ?? []), marker, ...(input.by ? [`${pointer}${input.by}`] : [])])];
    const updated = await this.client.updateLongTermMemory(input.memoryId, { topics, ...(old.revision ? { expectedRevision: old.revision } : {}) });
    return { memoryId: input.memoryId, relation: input.relation, by: input.by ?? null, topics: updated.topics ?? topics };
  }

  checkpointId(sessionId: string, scope: MemoryScope = {}): string {
    const resolved = this.scope(scope);
    return canonicalCheckpointId(resolved, sessionId);
  }

  async saveCheckpoint(
    sessionId: string,
    checkpoint: Checkpoint,
    inputScope: MemoryScope = {},
  ) {
    const scope = await this.writeScope(inputScope);
    const id = this.checkpointId(sessionId, inputScope);
    const text = checkpointText(sessionId, sanitizeMemory(checkpoint, [this.config.apiKey], this.config.guardrails));
    const common = {
      text,
      ownerId: scope.ownerId,
      sessionId,
      memoryType: "episodic",
      topics: ["agent-handoff", "checkpoint"],
      ...(scope.namespaceId ? { namespaceId: scope.namespaceId } : {}),
    };

    try {
      await this.client.getLongTermMemory(id);
      const updated = await this.client.updateLongTermMemory(id, common);
      return { operation: "updated" as const, memory: updated };
    } catch (error) {
      if (statusCode(error) !== 404) throw error;
      const created = await this.client.bulkCreateLongTermMemories({
        memories: [{ memoryId: id, ...common }],
      });
      if (created.errors?.length) {
        throw new Error(
          `Redis rejected checkpoint ${id}: ${JSON.stringify(created.errors)}`,
        );
      }
      return { operation: "created" as const, id, result: created };
    }
  }

  async resumeContext(
    sessionId: string,
    query: string,
    inputScope: MemoryScope & { limit?: number } = {},
  ) {
    const checkpointId = this.checkpointId(sessionId, inputScope);
    const [session, recalled, explicitCheckpoint] = await Promise.all([
      this.getSession(sessionId, true),
      this.search({
        ...inputScope,
        query,
        limit: inputScope.limit ?? 8,
      }),
      this.client.getLongTermMemory(checkpointId).catch((error: unknown) => {
        if (statusCode(error) === 404) return null;
        throw error;
      }),
    ]);
    const resolved = this.scope(inputScope);
    const automaticId = automaticCheckpointId(resolved, session, this.config.guardrails);
    const automatic = this.config.automaticCheckpoints === false ? null : await this.client.getLongTermMemory(automaticId).catch((error: unknown) => {
      if (statusCode(error) === 404) return null;
      throw error;
    });
    const events = session.events ?? [];
    const lastEventAt = Math.max(0, ...events.map(event => new Date(event.systemTimestamp ?? event.createdAt).valueOf()).filter(Number.isFinite));
    const explicitIsFresh = explicitCheckpoint && (!explicitCheckpoint.updatedAt || new Date(explicitCheckpoint.updatedAt).valueOf() >= lastEventAt);
    let checkpoint: { id: string; text: string; revisionId?: string } | null = explicitIsFresh ? { ...explicitCheckpoint, id: explicitCheckpoint.memoryId }
      : automatic ? { ...automatic, id: checkpointId, revisionId: automaticId } : null;
    let checkpointState = explicitIsFresh ? "explicit" : automatic ? "automatic" : "unavailable";
    if (!checkpoint && this.config.automaticCheckpoints !== false) {
      const evidence = evidenceCheckpoint(session, this.config.guardrails, [this.config.apiKey]);
      if (evidence) { checkpoint = { id: checkpointId, text: checkpointText(sessionId, evidence) };
        checkpointState = "derived-not-persisted"; }
    }

    // Keep the canonical checkpoint first and avoid recalling it twice.
    const seen = new Set<string>(checkpoint?.text ? [checkpoint.text.trim()] : []);
    const items = (recalled.items ?? []).filter(item => {
      const key = item.text?.trim();
      if (item.memoryId === checkpointId || (key && seen.has(key))) return false;
      if (key) seen.add(key);
      return true;
    }).slice(0, inputScope.limit ?? 8);
    return { checkpoint, checkpointState, recalled: { ...recalled, items }, session: { ...session, events: events.slice(-20) },
      eventPage: { total: events.length, returned: Math.min(20, events.length), nextOffset: events.length > 20 ? 20 : null } };
  }
}
