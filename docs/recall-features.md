# Recall features

[Back to README](../README.md)

Three optional recall features build on Redis Agent Memory without changing the service: date-window recall, startup ranking, and the ICM importer. Two more are planned: supersession and a concept graph. The ideas come from [ICM](https://github.com/rtk-ai/icm); the code here is a separate implementation.

## Switches

Each feature has a switch in `.memory-capture.json` and an environment variable. The environment variable wins, so an operator can override a checked-in project policy. Accepted values are `on`, `off`, `true`, `false`, `1`, and `0`.

```json
{ "features": { "dateRecall": true, "startupRanking": true, "supersession": true, "graph": false } }
```

| Feature | Environment variable | Default | Effect |
| --- | --- | --- | --- |
| `dateRecall` | `AGENT_MEMORY_DATE_RECALL` | on | Prefers memories created in the period a query names |
| `startupRanking` | `AGENT_MEMORY_STARTUP_RANKING` | on | Ranks startup recall by importance and age |
| `supersession` | `AGENT_MEMORY_SUPERSESSION` | on | Reserved; no effect yet |
| `graph` | `AGENT_MEMORY_GRAPH` | off | Reserved; no effect yet |

The bridge reads `.memory-capture.json` from `MEMORY_CAPTURE_PROJECT_ROOT`, `CLAUDE_PROJECT_DIR`, or its working directory. Hooks read it from the project root.

## Date-window recall

When a query names a period, `memory_search`, `resume_context`, and per-prompt recall run two searches: one limited to memories created in that period, and the usual one. Matches from the period come first and the usual matches follow, so a misread period can reorder results but cannot hide any. `memory_search` returns the period it used as `dateWindow`.

Recognized phrases, in English and French: today, yesterday, the day before yesterday, N days, weeks, or months ago, the last or past N days, weeks, or months, this or last week, month, or year, a month name with a year (`March 2024`), a month after a preposition (`in March`, `en mars`), and `in 2025`. Days are UTC days and weeks are ISO weeks. Phrases that can mean something else are ignored, such as `in 2048 chunks`, `Mars 2020 rover`, `the last week of the sprint`, and `this year's kernel`.

The filter uses the service's creation time. Imported records count as created when they were written.

## Startup ranking

Startup recall still reads the most recently updated captured memories. With ranking on, it also reads memories tagged `importance-critical`, `importance-high`, or `preferences`, merges both lists, and orders them by importance weight (4 to 1) times an age factor that halves every 90 days for high, 30 for medium, and 7 for low. Critical memories do not fade, and preferences get a fixed bonus. Memories without an importance topic count as medium, so a store that never sets importance keeps its recency order. Prior-session checkpoint discovery still uses the recency list.

Importance is a topic rather than an attribute because Redis Agent Memory attributes belong to custom memory types that a store must configure first. The ICM importer sets these topics. Any other writer can set them too.
