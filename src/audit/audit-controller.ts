import type { FileAuditState, IGitAuditEngine } from "../git/types";

export interface PersistedFileCursor {
  activeBranch: string;
  activeCommitSha: string;
}

export interface PersistedAuditState {
  cursors: Record<string, PersistedFileCursor>;
}

export interface NavigationResult {
  content: string;
  commitSha: string;
  branchName: string;
}

interface PendingDraft {
  seq: number;
  content: string;
  message: string;
  onBifurcation?: (branchName: string) => void;
}

export class AuditController {
  private readonly lastCommittedContent = new Map<string, string>();
  private readonly cursors = new Map<string, PersistedFileCursor>();
  private readonly suppressingFiles = new Set<string>();
  private readonly openGroups = new Set<string>();
  private readonly pendingDrafts = new Map<string, PendingDraft>();
  private readonly draftDraining = new Set<string>();
  private readonly idleWaiters: Array<() => void> = [];
  private draftSeq = 0;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly engine: IGitAuditEngine,
    initialState: PersistedAuditState | undefined,
    private readonly persistState: (state: PersistedAuditState) => Promise<void>,
    private readonly liveCoalesceMs = 120
  ) {
    if (initialState?.cursors) {
      for (const [path, cursor] of Object.entries(initialState.cursors)) {
        if (cursor?.activeBranch && cursor?.activeCommitSha) {
          this.cursors.set(path, { ...cursor });
        }
      }
    }
  }

  isSuppressed(vaultPath: string): boolean {
    return this.suppressingFiles.has(vaultPath);
  }

  async withSuppressed<T>(vaultPath: string, fn: () => Promise<T> | T): Promise<T> {
    this.suppressingFiles.add(vaultPath);
    try {
      return await fn();
    } finally {
      this.suppressingFiles.delete(vaultPath);
    }
  }

  async ensureFileTracked(vaultPath: string, content: string): Promise<void> {
    return this.enqueue(() => this.ensureFileTrackedInternal(vaultPath, content));
  }

  /**
   * Enfileira uma edição em tempo real com coalescing:
   * - 1ª edição do grupo cria o commit (ou bifurca se estiver em commit histórico)
   * - Edições subsequentes enquanto o grupo está aberto fazem `--amend`
   */
  recordLiveEdit(
    vaultPath: string,
    content: string,
    message = "edit: live",
    onBifurcation?: (branchName: string) => void
  ): void {
    this.pendingDrafts.set(vaultPath, {
      seq: ++this.draftSeq,
      content,
      message,
      onBifurcation,
    });
    if (this.draftDraining.has(vaultPath)) return;

    this.draftDraining.add(vaultPath);
    void this.drainDraftsLoop(vaultPath);
  }

  /**
   * Fecha o grupo de edição atual, drenando qualquer alteração pendente
   * e selando o commit para que a próxima edição gere um novo commit filho.
   */
  async closeEditGroup(
    vaultPath: string,
    finalContent?: string,
    message = "edit: group-closed",
    onBifurcation?: (branchName: string) => void
  ): Promise<void> {
    const cutoffSeq = ++this.draftSeq;
    const pending = this.pendingDrafts.get(vaultPath);
    const stalePending = pending && pending.seq < cutoffSeq ? pending : undefined;
    if (stalePending) {
      this.pendingDrafts.delete(vaultPath);
    }

    return this.enqueue(async () => {
      const queuedPending = this.pendingDrafts.get(vaultPath);
      const pendingToUse =
        queuedPending && queuedPending.seq < cutoffSeq ? queuedPending : stalePending;
      this.clearStalePendingDraft(vaultPath, cutoffSeq);

      const content = finalContent ?? pendingToUse?.content;
      const msg = finalContent !== undefined ? message : (pendingToUse?.message ?? message);
      const notify = onBifurcation ?? pendingToUse?.onBifurcation;

      if (content !== undefined) {
        const res = await this.commitOrAmendInternal(vaultPath, content, msg);
        if (res?.bifurcated) {
          notify?.(res.branchName);
        }
      }

      this.openGroups.delete(vaultPath);
    });
  }

  /**
   * Fecha o grupo anterior com `closedContent` e abre o novo grupo com `nextContent`
   * de forma atômica na mesma fila sequencial.
   */
  async recordGroupBoundary(
    vaultPath: string,
    closedContent: string,
    nextContent: string,
    onBifurcation?: (branchName: string) => void
  ): Promise<void> {
    const boundarySeq = ++this.draftSeq;
    this.clearStalePendingDraft(vaultPath, boundarySeq);

    return this.enqueue(async () => {
      this.clearStalePendingDraft(vaultPath, boundarySeq);

      const sealedRes = await this.commitOrAmendInternal(vaultPath, closedContent, "edit: undo-group");
      if (sealedRes?.bifurcated) {
        onBifurcation?.(sealedRes.branchName);
      }
      this.openGroups.delete(vaultPath);

      const newerPending = this.pendingDrafts.get(vaultPath);
      const hasNewerPending = Boolean(newerPending && newerPending.seq > boundarySeq);
      if (hasNewerPending) {
        this.pendingDrafts.delete(vaultPath);
      }

      const liveContent = hasNewerPending ? newerPending!.content : nextContent;
      const liveRes = await this.commitOrAmendInternal(vaultPath, liveContent, "edit: live");
      if (liveRes?.bifurcated) {
        (hasNewerPending ? newerPending!.onBifurcation ?? onBifurcation : onBifurcation)?.(
          liveRes.branchName
        );
      }
    });
  }

  async commitSnapshot(
    vaultPath: string,
    content: string,
    message: string
  ): Promise<{ branchName: string; commitSha: string; bifurcated: boolean } | null> {
    const cutoffSeq = ++this.draftSeq;
    this.clearStalePendingDraft(vaultPath, cutoffSeq);

    return this.enqueue(async () => {
      this.clearStalePendingDraft(vaultPath, cutoffSeq);
      const res = await this.commitOrAmendInternal(vaultPath, content, message);
      this.openGroups.delete(vaultPath);
      return res;
    });
  }

  async undo(vaultPath: string, currentContent: string): Promise<NavigationResult | null> {
    const cutoffSeq = ++this.draftSeq;
    this.clearStalePendingDraft(vaultPath, cutoffSeq);

    return this.enqueue(async () => {
      await this.ensureFileTrackedInternal(vaultPath, currentContent);

      this.clearStalePendingDraft(vaultPath, cutoffSeq);
      if (this.lastCommittedContent.get(vaultPath) !== currentContent) {
        await this.commitOrAmendInternal(vaultPath, currentContent, "flush: before undo");
      }
      this.openGroups.delete(vaultPath);

      const cursor = this.cursors.get(vaultPath);
      if (!cursor) return null;

      const parentSha = await this.engine.getParentCommit(cursor.activeCommitSha);
      if (!parentSha) return null;

      const parentContent = await this.engine.readFileAtCommit(vaultPath, parentSha);
      if (parentContent === null) return null;

      // Mantém `activeBranch` intacta para preservar a branch de ponta contra reflog/GC
      this.cursors.set(vaultPath, {
        activeBranch: cursor.activeBranch,
        activeCommitSha: parentSha,
      });
      this.lastCommittedContent.set(vaultPath, parentContent);
      await this.engine.setEditPointer(vaultPath, cursor.activeBranch, parentSha);
      await this.flushPersistedState();

      return {
        content: parentContent,
        commitSha: parentSha,
        branchName: cursor.activeBranch,
      };
    });
  }

  async redo(vaultPath: string): Promise<NavigationResult | null> {
    const cutoffSeq = ++this.draftSeq;
    this.clearStalePendingDraft(vaultPath, cutoffSeq);

    return this.enqueue(async () => {
      this.clearStalePendingDraft(vaultPath, cutoffSeq);
      this.openGroups.delete(vaultPath);

      const cursor = this.cursors.get(vaultPath);
      if (!cursor) return null;

      const childSha = await this.engine.getChildCommit(cursor.activeBranch, cursor.activeCommitSha);
      if (!childSha) return null;

      const childContent = await this.engine.readFileAtCommit(vaultPath, childSha);
      if (childContent === null) return null;

      this.cursors.set(vaultPath, {
        activeBranch: cursor.activeBranch,
        activeCommitSha: childSha,
      });
      this.lastCommittedContent.set(vaultPath, childContent);
      await this.engine.setEditPointer(vaultPath, cursor.activeBranch, childSha);
      await this.flushPersistedState();

      return {
        content: childContent,
        commitSha: childSha,
        branchName: cursor.activeBranch,
      };
    });
  }

  /**
   * Sincroniza o ponteiro Git após um Ctrl+Z nativo do CodeMirror 6 sem interferir no cursor do editor.
   */
  async syncAfterNativeUndo(vaultPath: string, beforeContent: string, afterContent: string): Promise<void> {
    const undoSeq = ++this.draftSeq;
    this.clearStalePendingDraft(vaultPath, undoSeq);

    return this.enqueue(async () => {
      await this.ensureFileTrackedInternal(vaultPath, beforeContent);

      this.clearStalePendingDraft(vaultPath, undoSeq);
      if (this.lastCommittedContent.get(vaultPath) !== beforeContent) {
        await this.commitOrAmendInternal(vaultPath, beforeContent, "flush: before undo");
      }
      this.openGroups.delete(vaultPath);

      const cursor = this.cursors.get(vaultPath);
      if (!cursor) {
        this.lastCommittedContent.set(vaultPath, afterContent);
        return;
      }

      const immediateParent = await this.engine.getParentCommit(cursor.activeCommitSha);
      let probeSha: string | null = immediateParent;
      let matchedSha: string | null = null;
      for (let step = 0; step < 20 && probeSha; step++) {
        const probeContent = await this.engine.readFileAtCommit(vaultPath, probeSha);
        if (probeContent === afterContent) {
          matchedSha = probeSha;
          break;
        }
        probeSha = await this.engine.getParentCommit(probeSha);
      }

      const targetSha = matchedSha ?? immediateParent;
      if (targetSha) {
        this.cursors.set(vaultPath, {
          activeBranch: cursor.activeBranch,
          activeCommitSha: targetSha,
        });
        this.lastCommittedContent.set(vaultPath, afterContent);
        await this.engine.setEditPointer(vaultPath, cursor.activeBranch, targetSha);
        await this.flushPersistedState();
      } else {
        this.lastCommittedContent.set(vaultPath, afterContent);
      }
    });
  }

  /**
   * Sincroniza o ponteiro Git após um Ctrl+Y / Ctrl+Shift+Z nativo do CodeMirror 6.
   */
  async syncAfterNativeRedo(vaultPath: string, afterContent: string): Promise<void> {
    const cutoffSeq = ++this.draftSeq;
    this.clearStalePendingDraft(vaultPath, cutoffSeq);

    return this.enqueue(async () => {
      this.clearStalePendingDraft(vaultPath, cutoffSeq);
      this.openGroups.delete(vaultPath);

      const cursor = this.cursors.get(vaultPath);
      if (!cursor) {
        this.lastCommittedContent.set(vaultPath, afterContent);
        return;
      }

      const log = await this.engine.getLog(cursor.activeBranch, 200);
      const currentIdx = log.findIndex((c) => c.sha === cursor.activeCommitSha);
      let matchedSha: string | null = null;

      if (currentIdx > 0) {
        for (let i = currentIdx - 1; i >= 0; i--) {
          const candidateContent = await this.engine.readFileAtCommit(vaultPath, log[i].sha);
          if (candidateContent === afterContent) {
            matchedSha = log[i].sha;
            break;
          }
        }
      }

      if (matchedSha) {
        this.cursors.set(vaultPath, {
          activeBranch: cursor.activeBranch,
          activeCommitSha: matchedSha,
        });
        this.lastCommittedContent.set(vaultPath, afterContent);
        await this.engine.setEditPointer(vaultPath, cursor.activeBranch, matchedSha);
        await this.flushPersistedState();
      } else {
        this.lastCommittedContent.set(vaultPath, afterContent);
      }
    });
  }

  async checkoutCommit(
    vaultPath: string,
    branchName: string,
    commitSha: string
  ): Promise<NavigationResult | null> {
    const cutoffSeq = ++this.draftSeq;
    this.clearStalePendingDraft(vaultPath, cutoffSeq);

    return this.enqueue(async () => {
      this.clearStalePendingDraft(vaultPath, cutoffSeq);
      this.openGroups.delete(vaultPath);

      const content = await this.engine.readFileAtCommit(vaultPath, commitSha);
      if (content === null) return null;

      this.cursors.set(vaultPath, {
        activeBranch: branchName,
        activeCommitSha: commitSha,
      });
      this.lastCommittedContent.set(vaultPath, content);
      await this.engine.setEditPointer(vaultPath, branchName, commitSha);
      await this.flushPersistedState();

      return {
        content,
        commitSha,
        branchName,
      };
    });
  }

  async handleRename(oldPath: string, newPath: string, content: string): Promise<void> {
    const cutoffSeq = ++this.draftSeq;
    this.clearStalePendingDraft(oldPath, cutoffSeq);

    return this.enqueue(async () => {
      this.clearStalePendingDraft(oldPath, cutoffSeq);
      this.openGroups.delete(oldPath);

      const res = await this.engine.renameFile(oldPath, newPath, content);
      this.cursors.delete(oldPath);
      this.lastCommittedContent.delete(oldPath);

      this.cursors.set(newPath, {
        activeBranch: res.branchName,
        activeCommitSha: res.commitSha,
      });
      this.lastCommittedContent.set(newPath, content);
      await this.flushPersistedState();
    });
  }

  async handleDelete(vaultPath: string): Promise<void> {
    const cutoffSeq = ++this.draftSeq;
    this.clearStalePendingDraft(vaultPath, cutoffSeq);

    return this.enqueue(async () => {
      this.clearStalePendingDraft(vaultPath, cutoffSeq);
      this.openGroups.delete(vaultPath);

      await this.engine.deleteFile(vaultPath);
      this.cursors.delete(vaultPath);
      this.lastCommittedContent.delete(vaultPath);
      await this.flushPersistedState();
    });
  }

  async getFileAuditState(vaultPath: string): Promise<FileAuditState> {
    return this.enqueue(async () => {
      const branches = await this.engine.listBranches(vaultPath);
      const cursor = this.cursors.get(vaultPath);
      return {
        vaultPath,
        activeBranch: cursor?.activeBranch ?? branches[branches.length - 1]?.name ?? null,
        activeCommitSha: cursor?.activeCommitSha ?? branches[branches.length - 1]?.tipSha ?? null,
        branches,
      };
    });
  }

  async waitForIdle(): Promise<void> {
    if (this.draftDraining.size > 0 || this.pendingDrafts.size > 0) {
      await new Promise<void>((resolve) => {
        this.idleWaiters.push(resolve);
      });
    }
    await this.queue;
  }

  exportState(): PersistedAuditState {
    const cursors: Record<string, PersistedFileCursor> = {};
    for (const [path, cursor] of this.cursors.entries()) {
      cursors[path] = { ...cursor };
    }
    return { cursors };
  }

  private clearStalePendingDraft(vaultPath: string, cutoffSeq: number): void {
    const pending = this.pendingDrafts.get(vaultPath);
    if (pending && pending.seq < cutoffSeq) {
      this.pendingDrafts.delete(vaultPath);
    }
  }

  private enqueue<T>(fn: () => Promise<T> | T): Promise<T> {
    const next = this.queue.then(fn, fn);
    this.queue = next.catch(() => {});
    return next;
  }

  private async drainDraftsLoop(vaultPath: string): Promise<void> {
    try {
      while (this.pendingDrafts.has(vaultPath)) {
        // Cede o frame de pintura da UI antes de rodar WASM/Git e agrupa rajadas de digitação
        if (this.liveCoalesceMs > 0) {
          await new Promise((resolve) => setTimeout(resolve, this.liveCoalesceMs));
        }

        await this.enqueue(async () => {
          const draft = this.pendingDrafts.get(vaultPath);
          if (!draft) return;
          this.pendingDrafts.delete(vaultPath);

          try {
            const res = await this.commitOrAmendInternal(vaultPath, draft.content, draft.message);
            if (res?.bifurcated) {
              draft.onBifurcation?.(res.branchName);
            }
          } catch (err) {
            console.error("AuditController drain error:", err);
          }
        });
      }
    } finally {
      this.draftDraining.delete(vaultPath);
      if (this.draftDraining.size === 0 && this.pendingDrafts.size === 0) {
        while (this.idleWaiters.length > 0) {
          this.idleWaiters.shift()?.();
        }
      }
    }
  }

  private async ensureFileTrackedInternal(vaultPath: string, content: string): Promise<void> {
    const branches = await this.engine.listBranches(vaultPath);
    if (branches.length === 0) {
      const res = await this.engine.commitFile(vaultPath, content, `init: ${vaultPath}`);
      this.cursors.set(vaultPath, {
        activeBranch: res.branchName,
        activeCommitSha: res.commitSha,
      });
      this.lastCommittedContent.set(vaultPath, content);
      await this.engine.setEditPointer(vaultPath, res.branchName, res.commitSha);
      await this.flushPersistedState();
      return;
    }

    if (!this.cursors.has(vaultPath)) {
      const recovered = await this.engine.getEditPointer(vaultPath);
      if (recovered) {
        this.cursors.set(vaultPath, recovered);
      } else {
        const latest = branches[branches.length - 1];
        this.cursors.set(vaultPath, {
          activeBranch: latest.name,
          activeCommitSha: latest.tipSha,
        });
        await this.engine.setEditPointer(vaultPath, latest.name, latest.tipSha);
      }
      await this.flushPersistedState();
    }

    const cursor = this.cursors.get(vaultPath)!;
    const storedContent = await this.engine.readFileAtCommit(vaultPath, cursor.activeCommitSha);
    if (storedContent !== null) {
      this.lastCommittedContent.set(vaultPath, storedContent);
    }
  }

  private async commitOrAmendInternal(
    vaultPath: string,
    content: string,
    message: string
  ): Promise<{ branchName: string; commitSha: string; bifurcated: boolean } | null> {
    const prevContent = this.lastCommittedContent.get(vaultPath);
    if (prevContent === content) {
      return null;
    }

    // Nunca sobrescrever via amend uma nota com conteúdo por uma nota vazia
    if (this.openGroups.has(vaultPath) && (prevContent?.length ?? 0) > 0 && content.length === 0) {
      this.openGroups.delete(vaultPath);
    }

    const cursor = this.cursors.get(vaultPath);
    if (this.openGroups.has(vaultPath) && cursor) {
      const res = await this.engine.amendFile(vaultPath, cursor.activeBranch, content, message);
      this.cursors.set(vaultPath, {
        activeBranch: res.branchName,
        activeCommitSha: res.commitSha,
      });
      this.lastCommittedContent.set(vaultPath, content);
      await this.engine.setEditPointer(vaultPath, res.branchName, res.commitSha);
      await this.flushPersistedState();
      return { branchName: res.branchName, commitSha: res.commitSha, bifurcated: false };
    }

    const res = await this.engine.commitFile(vaultPath, content, message, cursor?.activeCommitSha);
    this.openGroups.add(vaultPath);
    this.cursors.set(vaultPath, {
      activeBranch: res.branchName,
      activeCommitSha: res.commitSha,
    });
    this.lastCommittedContent.set(vaultPath, content);
    await this.engine.setEditPointer(vaultPath, res.branchName, res.commitSha);
    await this.flushPersistedState();
    return res;
  }

  private async flushPersistedState(): Promise<void> {
    await this.persistState(this.exportState());
  }
}
