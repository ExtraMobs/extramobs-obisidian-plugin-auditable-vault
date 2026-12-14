export interface PendingDraft {
  seq: number;
  content: string;
  message: string;
  onBifurcation?: (branchName: string) => void;
}

/**
 * Gerencia rascunhos de digitação ao vivo com micro-coalescing por arquivo
 * e numeração monotônica para evitar condições de corrida com eventos de undo/fronteira.
 */
export class DraftQueue {
  private readonly pending = new Map<string, PendingDraft>();
  private readonly draining = new Set<string>();
  private readonly idleWaiters: Array<() => void> = [];
  private seqCounter = 0;

  constructor(private readonly liveCoalesceMs = 120) {}

  nextSeq(): number {
    return ++this.seqCounter;
  }

  hasPending(key: string): boolean {
    return this.pending.has(key) || this.draining.has(key);
  }

  clearAll(): void {
    this.pending.clear();
  }

  enqueueDraft(
    vaultPath: string,
    draft: Omit<PendingDraft, "seq">,
    drainOne: (vaultPath: string, draft: PendingDraft) => Promise<void>
  ): void {
    this.pending.set(vaultPath, { ...draft, seq: this.nextSeq() });
    if (this.draining.has(vaultPath)) return;

    this.draining.add(vaultPath);
    void this.drainLoop(vaultPath, drainOne);
  }

  clearStale(vaultPath: string, cutoffSeq: number): void {
    const existing = this.pending.get(vaultPath);
    if (existing && existing.seq < cutoffSeq) {
      this.pending.delete(vaultPath);
    }
  }

  takeStale(vaultPath: string, cutoffSeq: number): PendingDraft | undefined {
    const existing = this.pending.get(vaultPath);
    if (existing && existing.seq < cutoffSeq) {
      this.pending.delete(vaultPath);
      return existing;
    }
    return undefined;
  }

  takeNewer(vaultPath: string, cutoffSeq: number): PendingDraft | undefined {
    const existing = this.pending.get(vaultPath);
    if (existing && existing.seq > cutoffSeq) {
      this.pending.delete(vaultPath);
      return existing;
    }
    return undefined;
  }

  async waitForIdle(): Promise<void> {
    if (this.draining.size > 0 || this.pending.size > 0) {
      await new Promise<void>((resolve) => {
        this.idleWaiters.push(resolve);
      });
    }
  }

  private async drainLoop(
    vaultPath: string,
    drainOne: (vaultPath: string, draft: PendingDraft) => Promise<void>
  ): Promise<void> {
    try {
      while (this.pending.has(vaultPath)) {
        if (this.liveCoalesceMs > 0) {
          await new Promise((resolve) => setTimeout(resolve, this.liveCoalesceMs));
        }

        const draft = this.pending.get(vaultPath);
        if (!draft) continue;
        this.pending.delete(vaultPath);

        try {
          await drainOne(vaultPath, draft);
        } catch (err) {
          console.error("DraftQueue drain error:", err);
        }
      }
    } finally {
      this.draining.delete(vaultPath);
      if (this.draining.size === 0 && this.pending.size === 0) {
        while (this.idleWaiters.length > 0) {
          this.idleWaiters.shift()?.();
        }
      }
    }
  }
}
