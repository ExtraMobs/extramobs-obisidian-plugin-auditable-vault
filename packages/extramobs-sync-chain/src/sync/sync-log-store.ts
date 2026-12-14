import { AsyncSerialQueue } from "../core/async-queue";
import { UTF8_DECODER, UTF8_ENCODER } from "../core/encoding";
import type { IBinaryStorageAdapter } from "../core/storage";

const DAY_MS = 86_400_000;
const CHUNK_FILE_RE = /^(\d{4}-\d{2}-\d{2})-(\d{4})\.jsonl$/;

export type SyncLogLevel = "info" | "warn" | "error";
export type SyncLogDirection = "in" | "out" | "local";

export interface SyncLogEntry {
  timestampMs: number;
  level: SyncLogLevel;
  direction: SyncLogDirection;
  operation: string;
  summary: string;
  details?: string;
}

export interface SyncLogPage {
  items: SyncLogEntry[];
  page: number;
  pageSize: number;
  hasNextPage: boolean;
  hasPrevPage: boolean;
}

export interface ISyncLogger {
  log(entry: Omit<SyncLogEntry, "timestampMs"> & { timestampMs?: number }): void;
}

export interface SyncLogStoreOptions {
  storage: IBinaryStorageAdapter;
  retentionDays?: number;
  chunkSize?: number;
}

function formatUtcDateKey(ms: number): string {
  const d = new Date(ms);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, "0");
  const day = String(d.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function dateKeyToUtcStartMs(dateKey: string): number {
  const [y, m, d] = dateKey.split("-").map((part) => Number.parseInt(part, 10));
  return Date.UTC(y, m - 1, d, 0, 0, 0, 0);
}

function formatChunkFileName(dateKey: string, seq: number): string {
  return `${dateKey}-${String(seq).padStart(4, "0")}.jsonl`;
}

function parseChunkFileName(fileRel: string): { fileName: string; dateKey: string; seq: number } | null {
  const fileName = fileRel.split("/").pop() ?? fileRel;
  const match = CHUNK_FILE_RE.exec(fileName);
  if (!match) return null;
  return {
    fileName,
    dateKey: match[1],
    seq: Number.parseInt(match[2], 10),
  };
}

/**
 * Armazena logs locais da cadeia de sincronização em pequenos chunks JSONL (`YYYY-MM-DD-0001.jsonl`),
 * fora do repositório Git/IPLD, permitindo paginação sob demanda sem carregar todo o histórico em memória.
 */
export class SyncLogStore implements ISyncLogger {
  private readonly storage: IBinaryStorageAdapter;
  private readonly retentionDays: number;
  private readonly chunkSize: number;
  private readonly queue = new AsyncSerialQueue();

  private activeDateKey = "";
  private activeSeq = 0;
  private activeLines: string[] = [];

  constructor(options: SyncLogStoreOptions) {
    this.storage = options.storage;
    this.retentionDays = Math.max(1, options.retentionDays ?? 7);
    this.chunkSize = Math.max(1, options.chunkSize ?? 25);
  }

  log(entry: Omit<SyncLogEntry, "timestampMs"> & { timestampMs?: number }): void {
    const fullEntry: SyncLogEntry = {
      timestampMs: entry.timestampMs ?? Date.now(),
      level: entry.level,
      direction: entry.direction,
      operation: entry.operation,
      summary: entry.summary,
      ...(entry.details ? { details: entry.details } : {}),
    };

    void this.queue
      .enqueue(() => this.appendEntry(fullEntry))
      .catch(() => {
        // falhas de I/O de log não devem interromper a sincronização
      });
  }

  async flush(): Promise<void> {
    await this.queue.whenIdle();
  }

  async pruneExpired(nowMs = Date.now()): Promise<number> {
    return this.queue.enqueue(() => this.pruneExpiredInternal(nowMs));
  }

  async loadPage(requestedPage: number, pageSize = 25, nowMs = Date.now()): Promise<SyncLogPage> {
    const page = Math.max(1, Math.floor(requestedPage));
    const size = Math.max(1, Math.floor(pageSize));

    return this.queue.enqueue(async () => {
      const sinceMs = nowMs - this.retentionDays * DAY_MS;
      const minDateKey = formatUtcDateKey(sinceMs);
      const listed = await this.storage.list("");

      const chunks = listed.files
        .map(parseChunkFileName)
        .filter((c): c is { fileName: string; dateKey: string; seq: number } => Boolean(c))
        .filter((c) => c.dateKey >= minDateKey)
        .sort((a, b) => {
          if (a.dateKey !== b.dateKey) return b.dateKey.localeCompare(a.dateKey);
          return b.seq - a.seq;
        });

      const skipCount = (page - 1) * size;
      let skipped = 0;
      const items: SyncLogEntry[] = [];
      let hasNextPage = false;

      for (const chunk of chunks) {
        const entries = await this.readChunkEntriesDesc(chunk.fileName, sinceMs);
        for (const entry of entries) {
          if (skipped < skipCount) {
            skipped++;
            continue;
          }
          if (items.length < size) {
            items.push(entry);
            continue;
          }
          hasNextPage = true;
          break;
        }
        if (hasNextPage) break;
      }

      return {
        items,
        page,
        pageSize: size,
        hasNextPage,
        hasPrevPage: page > 1,
      };
    });
  }

  private async appendEntry(entry: SyncLogEntry): Promise<void> {
    const dateKey = formatUtcDateKey(entry.timestampMs);
    const dayChanged = dateKey !== this.activeDateKey;
    if (dayChanged) {
      await this.loadLatestChunkForDate(dateKey);
    }

    if (this.activeLines.length >= this.chunkSize) {
      this.activeSeq += 1;
      this.activeLines = [];
    }

    this.activeLines.push(JSON.stringify(entry));
    const fileName = formatChunkFileName(this.activeDateKey, this.activeSeq);
    await this.storage.writeBinary(fileName, UTF8_ENCODER.encode(`${this.activeLines.join("\n")}\n`));

    if (dayChanged) {
      await this.pruneExpiredInternal(entry.timestampMs);
    }
  }

  private async loadLatestChunkForDate(dateKey: string): Promise<void> {
    this.activeDateKey = dateKey;
    const listed = await this.storage.list("");
    const sameDay = listed.files
      .map(parseChunkFileName)
      .filter((c): c is { fileName: string; dateKey: string; seq: number } => Boolean(c))
      .filter((c) => c.dateKey === dateKey)
      .sort((a, b) => b.seq - a.seq);

    if (sameDay.length === 0) {
      this.activeSeq = 1;
      this.activeLines = [];
      return;
    }

    const latest = sameDay[0];
    this.activeSeq = latest.seq;
    try {
      const bytes = await this.storage.readBinary(latest.fileName);
      this.activeLines = UTF8_DECODER.decode(bytes)
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean);
    } catch {
      this.activeLines = [];
    }
  }

  private async readChunkEntriesDesc(fileName: string, sinceMs: number): Promise<SyncLogEntry[]> {
    try {
      const bytes = await this.storage.readBinary(fileName);
      const lines = UTF8_DECODER.decode(bytes)
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean);

      const parsed: SyncLogEntry[] = [];
      for (let i = lines.length - 1; i >= 0; i--) {
        try {
          const item = JSON.parse(lines[i]) as Partial<SyncLogEntry>;
          if (
            typeof item.timestampMs === "number" &&
            item.timestampMs >= sinceMs &&
            typeof item.operation === "string" &&
            typeof item.summary === "string"
          ) {
            parsed.push({
              timestampMs: item.timestampMs,
              level: item.level === "warn" || item.level === "error" ? item.level : "info",
              direction: item.direction === "in" || item.direction === "out" ? item.direction : "local",
              operation: item.operation,
              summary: item.summary,
              ...(typeof item.details === "string" && item.details ? { details: item.details } : {}),
            });
          }
        } catch {
          // ignora linha corrompida
        }
      }
      return parsed;
    } catch {
      return [];
    }
  }

  private async pruneExpiredInternal(nowMs: number): Promise<number> {
    const cutoffDayMs = dateKeyToUtcStartMs(formatUtcDateKey(nowMs - this.retentionDays * DAY_MS));
    const listed = await this.storage.list("");
    let removed = 0;

    for (const fileRel of listed.files) {
      const parsed = parseChunkFileName(fileRel);
      if (!parsed) continue;
      if (dateKeyToUtcStartMs(parsed.dateKey) < cutoffDayMs) {
        try {
          await this.storage.remove(parsed.fileName);
          removed++;
        } catch {
          // ignora falha ao remover arquivo antigo
        }
      }
    }

    return removed;
  }
}
