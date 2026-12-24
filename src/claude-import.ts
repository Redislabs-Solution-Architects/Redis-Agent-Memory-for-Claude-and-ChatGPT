import { redactSensitiveText, sanitizeMemory, roleAllowed, type Guardrails } from "./privacy.js";
import { createHash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { readFile as readSpoolFile, readdir } from "./spool-fs.js";
import { basename, extname, join } from "node:path";
import { unzipSync } from "fflate";
import { enqueue, type CapturedMemory, type StoredQueueEntry } from "./capture.js";
import { importMetadataBytes, ImportRecords } from "./import-records.js";

const maximumInputBytes = 250 * 1024 * 1024;
const maximumExtractedBytes = 500 * 1024 * 1024;
const maximumFileBytes = 100 * 1024 * 1024;

type JsonObject = Record<string, unknown>;
type ParsedItem = {
  sourceFile: string;
  conversationId: string;
  conversationTitle: string;
  messageId: string;
  role: "USER" | "ASSISTANT" | "SYSTEM";
  content: string;
  createdAt?: string;
  kind: "conversation" | "memory";
};

export type ImportProvider = "claude" | "chatgpt";

export type ClaudeImportOptions = {
  ownerId: string;
  namespace: string;
  after?: Date;
  before?: Date;
  conversation?: string;
  limit?: number;
  previewLimit?: number;
  secrets?: string[];
  guardrails?: Guardrails;
};

export type ClaudeImportPlan = {
  inputPath: string;
  sourceFiles: string[];
  conversations: number;
  recordCount: number;
  records: CapturedMemory[];
  skipped: number;
};

function digest(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 32);
}

function object(value: unknown): JsonObject | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as JsonObject
    : undefined;
}

function string(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function timestamp(value: unknown): string | undefined {
  const raw = string(value);
  if (!raw) return undefined;
  const date = new Date(raw);
  return Number.isNaN(date.valueOf()) ? undefined : date.toISOString();
}

function chatGptTimestamp(value: unknown): string | undefined {
  if (typeof value === "number" && Number.isFinite(value)) {
    const date = new Date(value * 1000);
    return Number.isNaN(date.valueOf()) ? undefined : date.toISOString();
  }
  return timestamp(value);
}

function messageText(message: JsonObject): string | undefined {
  const direct = string(message.text) ?? string(message.message);
  if (direct) return direct;
  if (typeof message.content === "string") return string(message.content);
  if (!Array.isArray(message.content)) return undefined;
  const parts = message.content.flatMap((part) => {
    if (typeof part === "string") return [part];
    const item = object(part);
    const text = item && (string(item.text) ?? string(item.content));
    return text ? [text] : [];
  });
  return parts.length ? parts.join("\n") : undefined;
}

function messageRole(value: unknown): "USER" | "ASSISTANT" | "SYSTEM" {
  const role = String(value ?? "").toLowerCase();
  if (["human", "user"].includes(role)) return "USER";
  if (["assistant", "claude", "bot"].includes(role)) return "ASSISTANT";
  return "SYSTEM";
}

function conversationArray(value: unknown): unknown[] {
  if (Array.isArray(value)) return value;
  const root = object(value);
  return Array.isArray(root?.conversations) ? root.conversations : [];
}

function* parseConversations(value: unknown, sourceFile: string): Generator<ParsedItem> {
  for (const [conversationIndex, rawConversation] of conversationArray(value).entries()) {
    const conversation = object(rawConversation);
    if (!conversation) continue;
    const messages = Array.isArray(conversation.chat_messages)
      ? conversation.chat_messages
      : Array.isArray(conversation.messages)
        ? conversation.messages
        : undefined;
    if (!messages) continue;
    const title = string(conversation.name) ?? string(conversation.title) ?? `Conversation ${conversationIndex + 1}`;
    const sourceId = string(conversation.uuid) ?? string(conversation.id);
    importMetadataBytes(sourceFile, title, sourceId ?? "");
    const conversationId = sourceId ?? `conversation-${digest(`${sourceFile}:${title}:${conversationIndex}`)}`;
    for (const [messageIndex, rawMessage] of messages.entries()) {
      const message = object(rawMessage);
      if (!message) continue;
      const content = messageText(message);
      if (!content) continue;
      yield {
        sourceFile,
        conversationId,
        conversationTitle: title,
        messageId: string(message.uuid) ?? string(message.id) ?? `message-${messageIndex + 1}`,
        role: messageRole(message.sender ?? message.role ?? message.author),
        content,
        createdAt: timestamp(message.created_at ?? message.createdAt ?? message.timestamp),
        kind: "conversation",
      };
    }
  }
}

function chatGptMessageText(message: JsonObject): string | undefined {
  const content = object(message.content);
  if (!content) return messageText(message);
  if (typeof content.text === "string") return string(content.text);
  if (!Array.isArray(content.parts)) return undefined;
  const parts = content.parts.flatMap((part) => {
    if (typeof part === "string") return part.trim() ? [part] : [];
    const item = object(part);
    const text = item && (string(item.text) ?? string(item.content));
    return text ? [text] : [];
  });
  return parts.length ? parts.join("\n") : undefined;
}

function* parseChatGptConversations(value: unknown, sourceFile: string): Generator<ParsedItem> {
  for (const [conversationIndex, rawConversation] of conversationArray(value).entries()) {
    const conversation = object(rawConversation);
    const mapping = object(conversation?.mapping);
    if (!conversation || !mapping) continue;
    const title = string(conversation.title) ?? `Conversation ${conversationIndex + 1}`;
    const sourceId = string(conversation.id) ?? string(conversation.conversation_id);
    importMetadataBytes(sourceFile, title, sourceId ?? "");
    const conversationId = sourceId ?? `conversation-${digest(`${sourceFile}:${title}:${conversationIndex}`)}`;
    const messages = Object.values(mapping).flatMap((rawNode, nodeIndex) => {
      const node = object(rawNode);
      const message = object(node?.message);
      const metadata = object(message?.metadata);
      if (!message || metadata?.is_visually_hidden_from_conversation === true) return [];
      const content = chatGptMessageText(message);
      if (!content) return [];
      const author = object(message.author);
      return [{
        sourceFile,
        conversationId,
        conversationTitle: title,
        messageId: string(message.id) ?? string(node?.id) ?? `message-${nodeIndex + 1}`,
        role: messageRole(author?.role ?? message.role),
        content,
        createdAt: chatGptTimestamp(message.create_time ?? message.created_at ?? conversation.create_time),
        kind: "conversation" as const,
      }];
    });
    messages.sort((left, right) => (left.createdAt ?? "").localeCompare(right.createdAt ?? ""));
    yield* messages;
  }
}

function* parseJsonMemories(value: unknown, sourceFile: string, provider: ImportProvider): Generator<ParsedItem> {
  const root = object(value);
  const memories = Array.isArray(root?.memories)
    ? root.memories
    : /memor/i.test(basename(sourceFile)) && Array.isArray(value)
      ? value
      : [];
  const conversationId = `memory-${digest(sourceFile)}`;
  for (const [index, raw] of memories.entries()) {
    const memory = object(raw);
    const content = typeof raw === "string"
      ? string(raw)
      : memory && (string(memory.content) ?? string(memory.text) ?? string(memory.memory));
    if (!content) continue;
    yield {
      sourceFile,
      conversationId,
      conversationTitle: `${provider === "claude" ? "Claude" : "ChatGPT"} memory`,
      messageId: (memory ? string(memory.uuid) ?? string(memory.id) : undefined) ?? `memory-${index + 1}`,
      role: "SYSTEM",
      content,
      createdAt: memory && timestamp(memory.created_at ?? memory.createdAt ?? memory.date),
      kind: "memory",
    };
  }
}

function* parseTextMemories(text: string, sourceFile: string, provider: ImportProvider): Generator<ParsedItem> {
  const fenced = [...text.matchAll(/```[^\n]*\n([\s\S]*?)```/g)].map((match) => match[1]);
  const source = fenced.length ? fenced.join("\n") : text;
  const lines = source.split(/\r?\n/);
  const conversationId = `memory-${digest(sourceFile)}`;
  let index = 0;
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || line.startsWith("#") || line === "```") continue;
    const dated = line.match(/^(?:[-*]\s*)?\[([^\]]+)]\s*-\s*(.+)$/);
    const bullet = line.match(/^[-*]\s+(.+)$/);
    const content = (dated?.[2] ?? bullet?.[1] ?? line).trim();
    if (!content) continue;
    yield {
      sourceFile,
      conversationId,
      conversationTitle: `${provider === "claude" ? "Claude" : "ChatGPT"} memory`,
      messageId: `memory-${++index}`,
      role: "SYSTEM",
      content,
      createdAt: dated ? timestamp(dated[1]) : undefined,
      kind: "memory",
    };
  }
}

function decode(bytes: Uint8Array): string {
  return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
}

function candidate(name: string): boolean {
  return /(?:^|\/)(?:conversations?|memories?|memory)[^/]*\.(?:json|md|txt)$/i.test(name);
}

async function sourceDocuments(inputPath: string): Promise<Array<{ name: string; text: string }>> {
  const details = await stat(inputPath);
  if (!details.isFile()) throw new Error("Import input must be a file");
  if (details.size > maximumInputBytes) throw new Error("Import input exceeds the 250 MiB safety limit");
  const bytes = await readFile(inputPath);
  if (extname(inputPath).toLowerCase() !== ".zip") {
    return [{ name: basename(inputPath), text: decode(bytes) }];
  }

  let extractedBytes = 0;
  const archive = unzipSync(bytes, {
    filter(file) {
      if (!candidate(file.name)) return false;
      // fflate copies size bytes for stored members and reserves originalSize for DEFLATE.
      const outputBytes = file.compression === 0 ? file.size : file.originalSize;
      if (outputBytes !== file.originalSize) {
        throw new Error("Stored ZIP member has inconsistent sizes");
      }
      if (outputBytes > maximumFileBytes) {
        throw new Error(`Export member ${file.name} exceeds the 100 MiB safety limit`);
      }
      extractedBytes += outputBytes;
      if (extractedBytes > maximumExtractedBytes) {
        throw new Error("Export exceeds the 500 MiB extracted-data safety limit");
      }
      return true;
    },
  });
  const documents = Object.entries(archive).map(([name, data]) => ({ name, text: decode(data) }));
  if (!documents.length) {
    throw new Error("Export ZIP contains no recognized conversation or memory files");
  }
  return documents;
}


function included(item: ParsedItem, options: ClaudeImportOptions): boolean {
  if (options.conversation && !item.conversationTitle.toLowerCase().includes(options.conversation.toLowerCase())) {
    return false;
  }
  if (options.after || options.before) {
    if (!item.createdAt) return false;
    const date = new Date(item.createdAt);
    if (options.after && date < options.after) return false;
    if (options.before && date > options.before) return false;
  }
  return true;
}

function* documentItems(provider: ImportProvider, document: { name: string; text: string }): Generator<ParsedItem> {
  importMetadataBytes(document.name);
  if (extname(document.name).toLowerCase() !== ".json") {
    yield* parseTextMemories(document.text, document.name, provider);
    return;
  }
  const parsed: unknown = JSON.parse(document.text);
  const conversations = provider === "chatgpt" ? parseChatGptConversations : parseConversations;
  yield* conversations(parsed, document.name);
  yield* parseJsonMemories(parsed, document.name, provider);
}

function addRecords(planned: ImportRecords, item: ParsedItem, options: ClaudeImportOptions, provider: ImportProvider) {
  const metadataBytes = importMetadataBytes(item.sourceFile, item.conversationId, item.conversationTitle, item.messageId,
    options.ownerId, options.namespace);
  const secrets = options.secrets ?? [];
  const content = redactSensitiveText(item.content, secrets, options.guardrails);
  const sessionId = `${provider}-${digest(item.conversationId)}`;
  planned.add(content, metadataBytes, (chunk, part, parts) => ({
    id: `${provider}-${digest(JSON.stringify([options.ownerId, options.namespace, item.sourceFile, item.conversationId, item.messageId, part, chunk]))}`,
    text: JSON.stringify(sanitizeMemory({
      role: item.role,
      source: `${provider}-import`,
      sourceFile: item.sourceFile,
      sourceConversationId: item.conversationId,
      conversationTitle: item.conversationTitle,
      sourceMessageId: item.messageId,
      capturedAt: item.createdAt,
      part: part + 1,
      parts,
      content: chunk,
    }, secrets, options.guardrails)),
    memory_type: "message",
    owner_id: options.ownerId,
    namespace: options.namespace,
    session_id: sessionId,
    topics: [`${provider}-import`, item.kind, item.role.toLowerCase()],
  }));
}

async function planImport(
  provider: ImportProvider,
  inputPath: string,
  options: ClaudeImportOptions,
): Promise<ClaudeImportPlan> {
  const documents = await sourceDocuments(inputPath);
  const planned = new ImportRecords(options.previewLimit);
  const conversations = new Set<string>();
  let selected = 0;
  let skipped = 0;
  for (const document of documents) {
    for (const item of documentItems(provider, document)) {
      conversations.add(item.conversationId);
      if (selected >= (options.limit ?? Infinity) || !included(item, options) || !roleAllowed(item.role, options.guardrails)) {
        skipped++;
        continue;
      }
      addRecords(planned, item, options, provider);
      selected++;
    }
  }
  if (!conversations.size) throw new Error(`No supported ${provider === "claude" ? "Claude" : "ChatGPT"} records found`);
  return {
    inputPath,
    sourceFiles: documents.map((document) => document.name),
    conversations: conversations.size,
    recordCount: planned.recordCount,
    records: planned.records,
    skipped,
  };
}

export async function planClaudeImport(
  inputPath: string,
  options: ClaudeImportOptions,
): Promise<ClaudeImportPlan> {
  return planImport("claude", inputPath, options);
}

export async function planChatGptImport(
  inputPath: string,
  options: ClaudeImportOptions,
): Promise<ClaudeImportPlan> {
  return planImport("chatgpt", inputPath, options);
}

export async function enqueueImport(
  directory: string,
  destinationId: string | null,
  records: CapturedMemory[],
  secrets: string[] = [],
  guardrails: Guardrails = {},
): Promise<{ enqueued: number; alreadyPending: number }> {
  const pendingIds = new Set<string>();
  for (const name of await readdir(directory).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return [];
    throw error;
  })) {
    if (!name.endsWith(".json")) continue;
    const entry = JSON.parse(await readSpoolFile(join(directory, name), "utf8")) as StoredQueueEntry;
    if (entry.destinationId !== destinationId) continue;
    for (const memory of entry.memories ?? []) pendingIds.add(memory.id);
  }
  const fresh = records.filter((memory) => !pendingIds.has(memory.id));
  for (let start = 0; start < fresh.length; start += 100) {
    await enqueue(directory, destinationId, { version: 1, memories: fresh.slice(start, start + 100) }, secrets, guardrails);
  }
  return { enqueued: fresh.length, alreadyPending: records.length - fresh.length };
}

export const enqueueClaudeImport = enqueueImport;
