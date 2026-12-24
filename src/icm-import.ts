// Plan an import of an ICM export (`icm export`, JSONL or JSON) into Redis Agent
// Memory. Memories and active facts become compatibility records; feedback,
// superseded facts and embeddings are left out. Nothing is sent here: the CLI
// previews the plan and queues it only with --write.
import { createHash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { redactSensitiveText, sanitizeMemory, type Guardrails } from "./privacy.js";
import { importMetadataBytes, ImportRecords } from "./import-records.js";
import { importanceLevels, importanceTopic, preferenceTopic, type Importance } from "./importance.js";
import type { ClaudeImportPlan } from "./claude-import.js";

const maximumInputBytes = 250 * 1024 * 1024;

export type IcmImportOptions = {
  ownerId: string;
  namespace: string;
  after?: Date;
  before?: Date;
  /** Keep only ICM topics containing this text, case ignored. */
  topic?: string;
  limit?: number;
  previewLimit?: number;
  secrets?: string[];
  guardrails?: Guardrails;
};

type JsonObject = Record<string, unknown>;
type Item = { id: string; kind: "memory" | "fact"; topic: string; importance: Importance; content: string; keywords: string[]; createdAt?: string };

function digest(value: string): string { return createHash("sha256").update(value).digest("hex").slice(0, 32); }
function object(value: unknown): JsonObject | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as JsonObject : undefined;
}
function text(value: unknown): string | undefined { return typeof value === "string" && value.trim() ? value.trim() : undefined; }
function keywords(value: unknown): string[] {
  const found: string[] = [];
  if (!Array.isArray(value)) return found;
  for (const entry of value) {
    const word = text(entry);
    if (word) found.push(word);
    if (found.length === 20) break;
  }
  return found;
}
function timestamp(value: unknown): string | undefined {
  const raw = text(value);
  const date = raw ? new Date(raw) : undefined;
  return date && !Number.isNaN(date.valueOf()) ? date.toISOString() : undefined;
}
function importance(value: unknown): Importance {
  const raw = String(value ?? "").toLowerCase();
  return (importanceLevels as readonly string[]).includes(raw) ? raw as Importance : "medium";
}
/** Topics are short slugs so they stay valid filter values. */
function slug(value: string): string {
  return value.toLowerCase().normalize("NFD").replace(/\p{Diacritic}/gu, "").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 48) || "untitled";
}

/** Rebuild searchable metadata from the sanitized envelope, including on queue retries. */
export function icmMetadata(envelope: { topic?: string; kind?: string; importance?: string }) {
  // Text rules can also redact the field name itself.
  const topic = envelope.topic ?? "[REDACTED]";
  const topics = ["icm-import"];
  if (envelope.kind === "memory" || envelope.kind === "fact") topics.push(envelope.kind);
  topics.push(`icm-${slug(topic)}`, importanceTopic(importance(envelope.importance)));
  if (/^preference/i.test(topic)) topics.push(preferenceTopic);
  return { topics, session_id: `icm-${digest(topic)}` };
}

export function parseIcmExport(raw: string): JsonObject[] {
  const trimmed = raw.trim();
  if (!trimmed) return [];
  if (trimmed.startsWith("[")) {
    const parsed: unknown = JSON.parse(trimmed);
    return Array.isArray(parsed) ? parsed.flatMap(entry => object(entry) ? [entry as JsonObject] : []) : [];
  }
  return trimmed.split(/\r?\n/).flatMap((line, index) => {
    if (!line.trim()) return [];
    try { const entry = object(JSON.parse(line)); return entry ? [entry] : []; }
    catch { throw new Error(`ICM export line ${index + 1} is not valid JSON`); }
  });
}

function items(records: JsonObject[]): { items: Item[]; ignored: number } {
  const found: Item[] = [];
  let ignored = 0;
  for (const record of records) {
    if (record.type === "header") continue;
    if (record.type === "memory") {
      const summary = text(record.summary);
      const id = text(record.id);
      if (!summary || !id) { ignored++; continue; }
      const excerpt = text(record.raw_excerpt);
      found.push({ id, kind: "memory", topic: text(record.topic) ?? "untitled", importance: importance(record.importance),
        content: excerpt && excerpt !== summary ? `${summary}\n\n${excerpt}` : summary,
        keywords: keywords(record.keywords),
        createdAt: timestamp(record.created_at) });
    } else if (record.type === "fact") {
      const entity = text(record.entity), key = text(record.key), value = text(record.value), id = text(record.id);
      // A superseded fact is history that a newer fact replaced.
      if (!entity || !key || !value || !id || record.superseded_at) { ignored++; continue; }
      found.push({ id, kind: "fact", topic: `facts-${entity}`, importance: "medium", content: `${entity} ${key}: ${value}`, keywords: [entity, key],
        createdAt: timestamp(record.created_at) });
    } else ignored++;
  }
  return { items: found, ignored };
}

function selected(item: Item, options: IcmImportOptions): boolean {
  if (options.topic && !item.topic.toLowerCase().includes(options.topic.toLowerCase())) return false;
  if (options.after || options.before) {
    if (!item.createdAt) return false;
    const date = new Date(item.createdAt);
    if (options.after && date < options.after) return false;
    if (options.before && date > options.before) return false;
  }
  return true;
}

export function planIcmRecords(records: JsonObject[], options: IcmImportOptions, inputPath = "icm-export"): ClaudeImportPlan {
  const parsed = items(records);
  if (!parsed.items.length) throw new Error("No ICM memories or active facts found");
  const chosen = parsed.items.filter(item => selected(item, options)).slice(0, options.limit);
  const secrets = options.secrets ?? [];
  const planned = new ImportRecords(options.previewLimit);
  for (const item of chosen) {
    const metadataBytes = importMetadataBytes(item.id, item.topic, ...item.keywords, options.ownerId, options.namespace);
    const content = redactSensitiveText(item.content, secrets, options.guardrails);
    planned.add(content, metadataBytes, (chunk, part, parts) => {
      const envelope = sanitizeMemory({
        source: "icm-import", icmId: item.id, kind: item.kind, topic: item.topic, importance: item.importance,
        keywords: item.keywords, originalCreatedAt: item.createdAt, part: part + 1, parts, content: chunk,
      }, secrets, options.guardrails);
      return {
        id: `icm-${digest(JSON.stringify([options.ownerId, options.namespace, item.kind, item.id, part, chunk]))}`,
        text: JSON.stringify(envelope),
        memory_type: "message" as const,
        owner_id: options.ownerId,
        namespace: options.namespace,
        ...icmMetadata(envelope),
      };
    });
  }
  return {
    inputPath, sourceFiles: [inputPath],
    conversations: new Set(parsed.items.map(item => item.topic)).size,
    records: planned.records,
    recordCount: planned.recordCount,
    skipped: parsed.ignored + parsed.items.length - chosen.length,
  };
}

export async function planIcmImport(inputPath: string, options: IcmImportOptions): Promise<ClaudeImportPlan> {
  const details = await stat(inputPath);
  if (!details.isFile()) throw new Error("Import input must be a file");
  if (details.size > maximumInputBytes) throw new Error("Import input exceeds the 250 MiB safety limit");
  const raw = new TextDecoder("utf-8", { fatal: true }).decode(await readFile(inputPath));
  return planIcmRecords(parseIcmExport(raw), options, inputPath);
}
