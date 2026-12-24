import type { CapturedMemory } from "./capture.js";

const chunkLength = 6000;
const maximumRecords = 50_000;
const maximumBytes = 32 * 1024 * 1024;

export function importMetadataBytes(...fields: string[]): number {
  const bytes = fields.reduce((sum, field) => sum + Buffer.byteLength(field), 0);
  if (bytes > 8192) throw new Error("Import record metadata exceeds the 8 KiB safety limit");
  return bytes;
}

/** Count all chunks, but construct only the requested prefix for previews. */
export class ImportRecords {
  readonly records: CapturedMemory[] = [];
  recordCount = 0;
  private expandedBytes = 0;
  private serializedBytes = 0;

  constructor(private readonly previewLimit = Infinity) {}

  add(content: string, metadataBytes: number, makeRecord: (chunk: string, part: number, parts: number) => CapturedMemory) {
    const parts = Math.ceil(content.length / chunkLength);
    this.recordCount += parts;
    if (this.recordCount > maximumRecords) throw new Error("Import exceeds the 50000 record safety limit");

    // Charge repeated input fields even for chunks omitted from the preview.
    this.expandedBytes += parts * metadataBytes + Buffer.byteLength(content);
    if (this.expandedBytes > maximumBytes) throw new Error("Expanded import exceeds the 32 MiB safety limit");

    for (let part = 0; part < parts && this.records.length < this.previewLimit; part++) {
      const start = part * chunkLength;
      const record = makeRecord(content.slice(start, start + chunkLength), part, parts);
      // Include JSON escaping, redaction replacements and outer routing metadata.
      this.serializedBytes += Buffer.byteLength(JSON.stringify(record));
      if (this.serializedBytes > maximumBytes) throw new Error("Serialized import exceeds the 32 MiB safety limit");
      this.records.push(record);
    }
  }
}
