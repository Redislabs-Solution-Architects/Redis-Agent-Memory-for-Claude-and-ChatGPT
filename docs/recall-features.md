# Recall features

[Back to README](../README.md)

Five optional features build on Redis Agent Memory: date-window recall, startup ranking, the ICM importer, supersession, and a concept graph. The ideas come from [ICM](https://github.com/rtk-ai/icm) (Apache-2.0); the graph adapts its memoir model.

## Switches

Each feature has a switch in `.memory-capture.json` and an environment variable. The environment variable wins, so an operator can override a checked-in project policy. Accepted values are `on`, `off`, `true`, `false`, `1`, and `0`.

```json
{ "features": { "dateRecall": true, "startupRanking": true, "supersession": true, "graph": false } }
```

| Feature | Environment variable | Default | Effect |
| --- | --- | --- | --- |
| `dateRecall` | `AGENT_MEMORY_DATE_RECALL` | on | Prefers memories created in the period a query names |
| `startupRanking` | `AGENT_MEMORY_STARTUP_RANKING` | on | Ranks startup recall by importance and age |
| `supersession` | `AGENT_MEMORY_SUPERSESSION` | on | Adds `memory_supersede`; hides superseded memories from default search |
| `graph` | `AGENT_MEMORY_GRAPH` | off | Adds the `concept_*` tools and concept context in `memory_search` and `resume_context` |

Tools are registered when the bridge starts, so restart it after changing a switch. The bridge reads `.memory-capture.json` from `MEMORY_CAPTURE_PROJECT_ROOT`, `CLAUDE_PROJECT_DIR`, or its working directory. Hooks read it from the project root.

## Date-window recall

When a query names a period, `memory_search`, `resume_context`, and per-prompt recall run two searches: one limited to memories created in that period, and the usual one. Matches from the period come first and the usual matches follow, so a misread period can reorder results but cannot hide any. `memory_search` returns the period it used as `dateWindow`.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="diagrams/date-window-recall-dark.png">
  <img src="diagrams/date-window-recall.png" width="944" alt="A query with a date phrase runs a createdAt-filtered search and a plain search; windowed results come first, duplicates are removed, superseded memories are hidden, and concept context is added when the graph is on.">
</picture>

Recognized phrases, in English and French: today, yesterday, the day before yesterday, N days, weeks, or months ago, the last or past N days, weeks, or months, this or last week, month, or year, a month name with a year (`March 2024`), a month after a preposition (`in March`, `en mars`), and `in 2025`. Days are UTC days and weeks are ISO weeks. Phrases that can mean something else are ignored, such as `in 2048 chunks`, `Mars 2020 rover`, `the last week of the sprint`, and `this year's kernel`.

The filter uses the service's creation time. Imported records count as created when they were written.

## Startup ranking

Startup recall still reads the most recently updated captured memories. With ranking on, it also reads memories tagged `importance-critical`, `importance-high`, or `preferences`, merges both lists, and orders them by importance weight (4 to 1) times an age factor that halves every 90 days for high, 30 for medium, and 7 for low. Critical memories do not fade, and preferences get a fixed bonus. Memories without an importance topic count as medium, so a store that never sets importance keeps its recency order. Prior-session checkpoint discovery still uses the recency list.

Importance is a topic rather than an attribute because Redis Agent Memory attributes belong to custom memory types that a store must configure first. The ICM importer sets these topics. Any other writer can set them too.

## Supersession

`memory_supersede` tags an older memory instead of deleting or overwriting it. With `relation: "superseded_by"` the memory gets the topics `superseded` and `superseded-by-<id>` and leaves default `memory_search` and `resume_context` results; `includeHistory: true` shows it again. With `relation: "contradicts"` (which needs `by`) it gets `contradicted` and `contradicted-by-<id>` and stays in results, so the agent can see the conflict. Both memories must belong to the caller's owner and namespace. The update sends the record's revision, so a concurrent change is refused rather than overwritten.

## Concept graph

The graph keeps concepts (a service, module, decision, incident) and typed relations between them: `part_of`, `depends_on`, `related_to`, `contradicts`, `refines`, `alternative_to`, `caused_by`, `instance_of`, `superseded_by`. It is a prototype and is off by default.

The graph uses plain Redis data structures and can share the Agent Memory database. The Agent Memory API exposes only the database ID, so configure the graph connection separately.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="diagrams/graph-data-layout-dark.png">
  <img src="diagrams/graph-data-layout.png" width="944" alt="The concept tools write hashes and sets under the ram-bridge: prefix and one hash tag per scope, beside the Agent Memory store's own keys; a Lua script updates a link, its active edges and its history in one call.">
</picture>

| Setting | Default | Meaning |
| --- | --- | --- |
| `AGENT_MEMORY_GRAPH` or `features.graph` | off | Turns the graph on |
| `AGENT_MEMORY_REDIS_URL` | unset | `redis://` or `rediss://` URL with the graph user's credentials, required when the graph is on |
| `AGENT_MEMORY_KEY_PREFIX` | `ram-bridge:` | Prefix of every key the bridge writes |

Reserve a key prefix exclusively for the graph. On a shared instance, use Redis 7 or later so commands inside the link script are subject to the graph user's ACL. In an administrator's interactive `redis-cli` session, replace `PASSWORD` with the graph user's password and apply this rule for the default prefix. If you set `AGENT_MEMORY_KEY_PREFIX`, substitute that literal prefix before the `*`.

```text
ACL SETUSER ram-bridge reset on >PASSWORD ~ram-bridge:* +get +set +del +hget +hgetall +hset +hdel +exists +sadd +srem +smembers +eval +quit +ping +hello
```

Apply the rule to existing bridge users too. The leading `reset` clears previous grants, key patterns and passwords before applying the allowlist. It leaves both `FLUSHDB` and `FLUSHALL` denied. These commands take no key, so a prefix alone cannot protect the store. Use the matching password in `AGENT_MEMORY_REDIS_URL` and keep the URL out of Git. If the URL selects a nonzero logical database, reserve the prefix across all selectable databases and add `+select`.

Link history uses per-concept sets. Leave `SCAN` and `KEYS` disabled. Use a separate Redis instance for the graph if key names must stay private, scripts lack ACL enforcement, or the deployment requires broader privileges.

The base rule supports word search over up to 2,000 concepts per scope. For indexed search on a shared instance, use a Query Engine deployment that enforces the user's key patterns against index prefixes. As an administrator, create the graph index if needed, substituting your configured prefix in both places, then grant the bridge the two search commands.

```text
FT.CREATE ram-bridge:graph-concepts ON HASH PREFIX 1 ram-bridge:graph: SCHEMA name TEXT WEIGHT 3 definition TEXT labels TEXT scope TAG
ACL SETUSER ram-bridge +ft.info +ft.search
```

On a dedicated graph instance with the Query Engine, add `+ft.create` alongside those two grants to let the bridge create the index automatically.

After provisioning, an administrator can check the effective permissions without changing data. With the default prefix, `ACL DRYRUN ram-bridge HSET ram-bridge:probe name example` should return `OK`. Both `ACL DRYRUN ram-bridge FLUSHDB` and `ACL DRYRUN ram-bridge FLUSHALL` should return permission errors.

| Tool | Use |
| --- | --- |
| `concept_upsert` | Create a concept, or refine one with the same name (case ignored); the revision counts refinements |
| `concept_link` | Assert a relation, or end it with `invalidate: true`; ended relations stay as history |
| `concept_neighbors` | Active relations and neighbours one or two hops away, at most 50 concepts |
| `concept_search` | Concepts matching words in their name, definition, or labels |
| `concept_history` | When each relation of a concept was asserted and ended, with provenance |
| `concept_ontology` | Read or set allowed types (`type:<name>` labels) and `from:relation:to` rules, checked on write |

With the graph on, `memory_search` and `resume_context` add `concepts`: up to three matching concepts, each with up to eight relations, within 2,000 characters. A graph outage leaves memory results unchanged. Per-prompt hook recall does not add concepts.

Each owner and namespace has its own keys under one hash tag, so a clustered database keeps a scope on one shard. Concept names and definitions pass through the same redaction as memories. Re-asserting an ended relation reactivates it with a new date; earlier periods of the same relation are not kept separately. `concept_history` scans the scope's link keys, which is fine for a prototype but slow for very large graphs.
