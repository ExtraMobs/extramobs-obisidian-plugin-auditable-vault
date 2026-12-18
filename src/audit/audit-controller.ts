import { AsyncSerialQueue } from "extramobs-sync-chain";
import { formatCommitMessage } from "../git/commit-message";
import type { CommitResult, FileAuditState, IGitAuditEngine } from "../git/types";
import { DraftQueue } from "./draft-queue";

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

/**
 * Orquestra o versionamento reativo por nota:
 * - Grupos abertos acumulam edições via `--amend`
 * - Fronteiras de undo, `Ctrl+Z`, troca de nota e fechamento selam o grupo
 * - Edições a partir de commits históricos bifurcam em `<caminho>/<N+1>`.
 */
export class AuditController {
  private readonly lastCommittedContent = new Map<string, string>();
  private readonly cursors = new Map<string, PersistedFileCursor>();
  private readonly suppressingFiles = new Set<string>();
  private readonly openGroups = new Set<string>();
  private readonly openGroupMessages = new Map<string, string>();
  private readonly queue = new AsyncSerialQueue();
  private readonly drafts: DraftQueue;
  private readonly seenRemoteApplyEpoch = new Map<string, number>();

  constructor(
    private readonly engine: IGitAuditEngine,
    initialState: PersistedAuditState | undefined,
    private readonly persistState: (state: PersistedAuditState) => Promise<void>,
    liveCoalesceMs = 120
  ) {
    this.drafts = new DraftQueue(liveCoalesceMs);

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

  hasCursor(vaultPath: string): boolean {
    return this.cursors.has(vaultPath);
  }

  getCursorCommitSha(vaultPath: string): string | null {
    return this.cursors.get(vaultPath)?.activeCommitSha ?? null;
  }

  isEditingActive(vaultPath: string): boolean {
    return this.openGroups.has(vaultPath) || this.drafts.hasPending(vaultPath);
  }

  async clearAllState(): Promise<void> {
    this.drafts.clearAll();
    return this.queue.enqueue(async () => {
      this.drafts.clearAll();
      this.openGroups.clear();
      this.openGroupMessages.clear();
      this.cursors.clear();
      this.lastCommittedContent.clear();
      await this.flushPersistedState();
    });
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
    return this.queue.enqueue(() => this.ensureFileTrackedInternal(vaultPath, content));
  }

  /**
   * Atualiza o cursor local do `AuditController` quando um merge/rebase remoto sem conflito
   * avança a branch da nota para um novo commit.
   */
  async syncExternalCursor(
    vaultPath: string,
    branchName: string,
    commitSha: string,
    content: string
  ): Promise<void> {
    const cutoffSeq = this.drafts.nextSeq();
    this.drafts.clearStale(vaultPath, cutoffSeq);

    return this.queue.enqueue(async () => {
      this.drafts.clearStale(vaultPath, cutoffSeq);
      this.clearOpenGroup(vaultPath);
      await this.moveCursorTo(vaultPath, branchName, commitSha, content);
    });
  }

  /**
   * Enfileira uma edição em tempo real com coalescing:
   * - 1ª edição do grupo cria o commit (ou bifurca se estiver em commit histórico)
   * - Edições subsequentes enquanto o grupo está aberto fazem `--amend`
   */
  recordLiveEdit(
    vaultPath: string,
    content: string,
    message = formatCommitMessage("edit"),
    onBifurcation?: (branchName: string) => void
  ): void {
    this.drafts.enqueueDraft(vaultPath, { content, message, onBifurcation }, (path, draft) =>
      this.queue.enqueue(async () => {
        const res = await this.commitOrAmendInternal(path, draft.content, draft.message);
        if (res?.bifurcated) {
          draft.onBifurcation?.(res.branchName);
        }
      })
    );
  }

  /**
   * Fecha o grupo de edição atual, drenando qualquer alteração pendente
   * e selando o commit para que a próxima edição gere um novo commit filho.
   */
  async closeEditGroup(
    vaultPath: string,
    finalContent?: string,
    message = formatCommitMessage("edit", "group_closed"),
    onBifurcation?: (branchName: string) => void
  ): Promise<void> {
    const cutoffSeq = this.drafts.nextSeq();
    const stalePending = this.drafts.takeStale(vaultPath, cutoffSeq);

    return this.queue.enqueue(async () => {
      const pendingToUse = this.drafts.takeStale(vaultPath, cutoffSeq) ?? stalePending;
      const content = finalContent ?? pendingToUse?.content;
      const msg = finalContent !== undefined ? message : (pendingToUse?.message ?? message);
      const notify = onBifurcation ?? pendingToUse?.onBifurcation;

      if (content !== undefined) {
        const res = await this.commitOrAmendInternal(vaultPath, content, msg);
        if (res?.bifurcated) {
          notify?.(res.branchName);
        } else if (!res) {
          await this.sealOpenGroupMessageIfNeeded(vaultPath, msg);
        }
      } else {
        await this.sealOpenGroupMessageIfNeeded(vaultPath, msg);
      }

      this.clearOpenGroup(vaultPath);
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
    const boundarySeq = this.drafts.nextSeq();
    this.drafts.clearStale(vaultPath, boundarySeq);

    return this.queue.enqueue(async () => {
      this.drafts.clearStale(vaultPath, boundarySeq);

      const sealedMsg = formatCommitMessage("edit", "undo_group");
      const sealedRes = await this.commitOrAmendInternal(vaultPath, closedContent, sealedMsg);
      if (sealedRes?.bifurcated) {
        onBifurcation?.(sealedRes.branchName);
      } else if (!sealedRes) {
        await this.sealOpenGroupMessageIfNeeded(vaultPath, sealedMsg);
      }
      this.clearOpenGroup(vaultPath);

      const newerPending = this.drafts.takeNewer(vaultPath, boundarySeq);
      const liveContent = newerPending ? newerPending.content : nextContent;
      const liveRes = await this.commitOrAmendInternal(
        vaultPath,
        liveContent,
        formatCommitMessage("edit")
      );
      if (liveRes?.bifurcated) {
        (newerPending?.onBifurcation ?? onBifurcation)?.(liveRes.branchName);
      }
    });
  }

  /**
   * Registra uma nota que mudou fora do editor (ex.: entregue por iCloud/Syncthing/Obsidian Sync):
   * - conteúdo que o histórico deste dispositivo já conhece: só move o cursor, sem commit;
   * - conteúdo novo: commit selado `external / external_sync` (este dispositivo não é o autor),
   *   repassado pela cadeia P2P e absorvido quando o histórico original chegar.
   */
  async recordExternalArrival(
    vaultPath: string,
    content: string
  ): Promise<"unchanged" | "known" | "external"> {
    const cutoffSeq = this.drafts.nextSeq();
    this.drafts.clearStale(vaultPath, cutoffSeq);

    return this.queue.enqueue(async () => {
      this.drafts.clearStale(vaultPath, cutoffSeq);
      return this.recordExternalArrivalInternal(vaultPath, content);
    });
  }

  /**
   * Alinha o histórico com o disco ao abrir o cofre: nota sem histórico (existia antes do plugin) ganha o
   * commit inicial, e nota alterada com o app fechado ou por outro programa vira chegada externa, para a
   * próxima edição vinda de outro aparelho não sobrescrevê-la sem registro.
   */
  async reconcileWithDisk(
    vaultPath: string,
    diskContent: string
  ): Promise<"created" | "unchanged" | "known" | "external"> {
    return this.queue.enqueue(async () => {
      if ((await this.engine.listBranches(vaultPath)).length === 0) {
        await this.ensureFileTrackedInternal(vaultPath, diskContent);
        return "created";
      }
      return this.recordExternalArrivalInternal(vaultPath, diskContent);
    });
  }

  /**
   * Nota recém-aberta: só é chegada externa se o editor já mostra exatamente o disco. Se diferirem, o
   * Obsidian ainda não salvou a última digitação (disco atrasado) e nada deve ser registrado.
   */
  async recordExternalArrivalOnOpen(
    vaultPath: string,
    editorContent: string,
    diskContent: string
  ): Promise<"unchanged" | "known" | "external"> {
    if (editorContent !== diskContent || this.isEditingActive(vaultPath)) {
      return "unchanged";
    }
    return this.recordExternalArrival(vaultPath, diskContent);
  }

  /**
   * Mudança no editor sem ação do usuário (sem `userEvent` no CodeMirror): se o disco já tem esse
   * conteúdo, o Obsidian só recarregou a nota após uma escrita externa; senão é edição de outro plugin.
   */
  async recordProgrammaticChange(
    vaultPath: string,
    content: string,
    diskHasContent: () => Promise<boolean>,
    onBifurcation?: (branchName: string) => void
  ): Promise<void> {
    const cutoffSeq = this.drafts.nextSeq();
    this.drafts.clearStale(vaultPath, cutoffSeq);

    return this.queue.enqueue(async () => {
      this.drafts.clearStale(vaultPath, cutoffSeq);
      if (await diskHasContent()) {
        await this.recordExternalArrivalInternal(vaultPath, content);
        return;
      }
      const res = await this.commitOrAmendInternal(vaultPath, content, formatCommitMessage("edit"));
      if (res?.bifurcated) {
        onBifurcation?.(res.branchName);
      }
    });
  }

  async commitSnapshot(
    vaultPath: string,
    content: string,
    message: string
  ): Promise<CommitResult | null> {
    const cutoffSeq = this.drafts.nextSeq();
    this.drafts.clearStale(vaultPath, cutoffSeq);

    return this.queue.enqueue(async () => {
      this.drafts.clearStale(vaultPath, cutoffSeq);
      const res = await this.commitOrAmendInternal(vaultPath, content, message);
      if (!res) {
        await this.sealOpenGroupMessageIfNeeded(vaultPath, message);
      }
      this.clearOpenGroup(vaultPath);
      return res;
    });
  }

  async undo(vaultPath: string, currentContent: string): Promise<NavigationResult | null> {
    const cutoffSeq = this.drafts.nextSeq();
    this.drafts.clearStale(vaultPath, cutoffSeq);

    return this.queue.enqueue(async () => {
      await this.ensureFileTrackedInternal(vaultPath, currentContent);

      this.drafts.clearStale(vaultPath, cutoffSeq);
      const beforeUndoMsg = formatCommitMessage("edit", "before_undo");
      if (this.lastCommittedContent.get(vaultPath) !== currentContent) {
        await this.commitOrAmendInternal(vaultPath, currentContent, beforeUndoMsg);
      } else {
        await this.sealOpenGroupMessageIfNeeded(vaultPath, beforeUndoMsg);
      }
      this.clearOpenGroup(vaultPath);

      const cursor = this.cursors.get(vaultPath);
      if (!cursor) return null;

      const parentSha = await this.engine.getParentCommit(cursor.activeCommitSha);
      if (!parentSha) return null;

      const parentContent = await this.engine.readFileAtCommit(vaultPath, parentSha);
      if (parentContent === null) return null;

      // Mantém `activeBranch` intacta para preservar a branch de ponta contra reflog/GC
      await this.moveCursorTo(vaultPath, cursor.activeBranch, parentSha, parentContent);

      return {
        content: parentContent,
        commitSha: parentSha,
        branchName: cursor.activeBranch,
      };
    });
  }

  async redo(vaultPath: string): Promise<NavigationResult | null> {
    const cutoffSeq = this.drafts.nextSeq();
    this.drafts.clearStale(vaultPath, cutoffSeq);

    return this.queue.enqueue(async () => {
      this.drafts.clearStale(vaultPath, cutoffSeq);
      this.clearOpenGroup(vaultPath);

      const cursor = this.cursors.get(vaultPath);
      if (!cursor) return null;

      const childSha = await this.engine.getChildCommit(cursor.activeBranch, cursor.activeCommitSha);
      if (!childSha) return null;

      const childContent = await this.engine.readFileAtCommit(vaultPath, childSha);
      if (childContent === null) return null;

      await this.moveCursorTo(vaultPath, cursor.activeBranch, childSha, childContent);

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
    const undoSeq = this.drafts.nextSeq();
    this.drafts.clearStale(vaultPath, undoSeq);

    return this.queue.enqueue(async () => {
      await this.ensureFileTrackedInternal(vaultPath, beforeContent);

      this.drafts.clearStale(vaultPath, undoSeq);
      const beforeUndoMsg = formatCommitMessage("edit", "before_undo");
      if (this.lastCommittedContent.get(vaultPath) !== beforeContent) {
        await this.commitOrAmendInternal(vaultPath, beforeContent, beforeUndoMsg);
      } else {
        await this.sealOpenGroupMessageIfNeeded(vaultPath, beforeUndoMsg);
      }
      this.clearOpenGroup(vaultPath);

      const cursor = this.cursors.get(vaultPath);
      if (!cursor) {
        this.lastCommittedContent.set(vaultPath, afterContent);
        return;
      }

      const activeContent = await this.engine.readFileAtCommit(vaultPath, cursor.activeCommitSha);
      if (activeContent === afterContent) {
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
        await this.moveCursorTo(vaultPath, cursor.activeBranch, targetSha, afterContent);
      } else {
        this.lastCommittedContent.set(vaultPath, afterContent);
      }
    });
  }

  /**
   * Sincroniza o ponteiro Git após um Ctrl+Y / Ctrl+Shift+Z nativo do CodeMirror 6.
   */
  async syncAfterNativeRedo(vaultPath: string, afterContent: string): Promise<void> {
    const cutoffSeq = this.drafts.nextSeq();
    this.drafts.clearStale(vaultPath, cutoffSeq);

    return this.queue.enqueue(async () => {
      this.drafts.clearStale(vaultPath, cutoffSeq);
      this.clearOpenGroup(vaultPath);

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
        await this.moveCursorTo(vaultPath, cursor.activeBranch, matchedSha, afterContent);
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
    const cutoffSeq = this.drafts.nextSeq();
    this.drafts.clearStale(vaultPath, cutoffSeq);

    return this.queue.enqueue(async () => {
      this.drafts.clearStale(vaultPath, cutoffSeq);
      this.clearOpenGroup(vaultPath);

      const content = await this.engine.readFileAtCommit(vaultPath, commitSha);
      if (content === null) return null;

      await this.moveCursorTo(vaultPath, branchName, commitSha, content);

      return {
        content,
        commitSha,
        branchName,
      };
    });
  }

  async handleRename(oldPath: string, newPath: string, content: string): Promise<void> {
    const cutoffSeq = this.drafts.nextSeq();
    this.drafts.clearStale(oldPath, cutoffSeq);

    return this.queue.enqueue(async () => {
      this.drafts.clearStale(oldPath, cutoffSeq);
      this.clearOpenGroup(oldPath);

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
    const cutoffSeq = this.drafts.nextSeq();
    this.drafts.clearStale(vaultPath, cutoffSeq);

    return this.queue.enqueue(async () => {
      this.drafts.clearStale(vaultPath, cutoffSeq);
      this.clearOpenGroup(vaultPath);

      await this.engine.deleteFile(vaultPath);
      this.clearTrackedStateInternal(vaultPath);
      await this.flushPersistedState();
    });
  }

  async clearTrackedState(vaultPath: string): Promise<void> {
    const cutoffSeq = this.drafts.nextSeq();
    this.drafts.clearStale(vaultPath, cutoffSeq);

    return this.queue.enqueue(async () => {
      this.drafts.clearStale(vaultPath, cutoffSeq);
      this.clearTrackedStateInternal(vaultPath);
      await this.flushPersistedState();
    });
  }

  private clearTrackedStateInternal(vaultPath: string): void {
    this.clearOpenGroup(vaultPath);
    this.cursors.delete(vaultPath);
    this.lastCommittedContent.delete(vaultPath);
  }

  async getFileAuditState(vaultPath: string): Promise<FileAuditState> {
    return this.queue.enqueue(async () => {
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
    await this.drafts.waitForIdle();
    await this.queue.whenIdle();
  }

  exportState(): PersistedAuditState {
    const cursors: Record<string, PersistedFileCursor> = {};
    for (const [path, cursor] of this.cursors.entries()) {
      cursors[path] = { ...cursor };
    }
    return { cursors };
  }

  private async ensureFileTrackedInternal(vaultPath: string, content: string): Promise<void> {
    const branches = await this.engine.listBranches(vaultPath);
    if (branches.length === 0) {
      const res = await this.engine.commitFile(
        vaultPath,
        content,
        formatCommitMessage("init", "note_created", vaultPath)
      );
      await this.moveCursorTo(vaultPath, res.branchName, res.commitSha, content);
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

  private async recordExternalArrivalInternal(
    vaultPath: string,
    content: string
  ): Promise<"unchanged" | "known" | "external"> {
    if (!this.cursors.has(vaultPath) && (await this.engine.listBranches(vaultPath)).length > 0) {
      await this.ensureFileTrackedInternal(vaultPath, content);
    }
    if (this.lastCommittedContent.get(vaultPath) === content) {
      return "unchanged";
    }
    this.clearOpenGroup(vaultPath);

    const known = await this.engine.findLocalCommitWithContent?.(vaultPath, content);
    if (known) {
      await this.moveCursorTo(vaultPath, known.branchName, known.commitSha, content);
      return "known";
    }

    const res = await this.engine.commitFile(
      vaultPath,
      content,
      formatCommitMessage("external", "external_sync"),
      this.cursors.get(vaultPath)?.activeCommitSha
    );
    await this.moveCursorTo(vaultPath, res.branchName, res.commitSha, content);
    return "external";
  }

  private async commitOrAmendInternal(
    vaultPath: string,
    content: string,
    message: string
  ): Promise<CommitResult | null> {
    const prevContent = this.lastCommittedContent.get(vaultPath);
    if (prevContent === content) {
      return null;
    }

    await this.adoptRemoteAdvanceIfNeeded(vaultPath);

    // Nunca sobrescrever via amend uma nota com conteúdo por uma nota vazia
    if (this.openGroups.has(vaultPath) && (prevContent?.length ?? 0) > 0 && content.length === 0) {
      this.clearOpenGroup(vaultPath);
    }

    const cursor = this.cursors.get(vaultPath);
    if (this.openGroups.has(vaultPath) && cursor) {
      const res = await this.engine.amendFile(vaultPath, cursor.activeBranch, content, message);
      this.openGroupMessages.set(vaultPath, message);
      await this.moveCursorTo(vaultPath, res.branchName, res.commitSha, content, false);
      return { branchName: res.branchName, commitSha: res.commitSha, bifurcated: false };
    }

    const res = await this.engine.commitFile(vaultPath, content, message, cursor?.activeCommitSha);
    this.openGroups.add(vaultPath);
    this.openGroupMessages.set(vaultPath, message);
    await this.moveCursorTo(vaultPath, res.branchName, res.commitSha, content);
    return res;
  }

  private async sealOpenGroupMessageIfNeeded(vaultPath: string, message: string): Promise<void> {
    await this.adoptRemoteAdvanceIfNeeded(vaultPath);
    if (!this.openGroups.has(vaultPath)) return;
    if (this.openGroupMessages.get(vaultPath) === message) return;

    const cursor = this.cursors.get(vaultPath);
    const content = this.lastCommittedContent.get(vaultPath);
    if (!cursor || content === undefined) return;

    const res = await this.engine.amendFile(vaultPath, cursor.activeBranch, content, message);
    this.openGroupMessages.set(vaultPath, message);
    await this.moveCursorTo(vaultPath, res.branchName, res.commitSha, content, true);
  }

  /**
   * A sincronização pode avançar a branch desta nota (fast-forward ou merge) enquanto o usuário digita,
   * sem mover o cursor. Antes de gravar, adota a nova ponta e fecha o grupo: assim o próximo commit é
   * filho dela, em vez de um `--amend` que apagaria o merge ou de uma bifurcação falsa.
   */
  private async adoptRemoteAdvanceIfNeeded(vaultPath: string): Promise<void> {
    const epoch = this.engine.getRemoteApplyEpoch?.();
    if (epoch === undefined || this.seenRemoteApplyEpoch.get(vaultPath) === epoch) return;
    this.seenRemoteApplyEpoch.set(vaultPath, epoch);

    const cursor = this.cursors.get(vaultPath);
    if (!cursor) return;
    const pointer = await this.engine.getEditPointer(vaultPath);
    if (!pointer || pointer.activeCommitSha === cursor.activeCommitSha) return;
    if (!(await this.engine.isAncestor?.(cursor.activeCommitSha, pointer.activeCommitSha))) return;

    this.clearOpenGroup(vaultPath);
    this.cursors.set(vaultPath, { ...pointer });
  }

  private clearOpenGroup(vaultPath: string): void {
    this.openGroups.delete(vaultPath);
    this.openGroupMessages.delete(vaultPath);
  }

  private async moveCursorTo(
    vaultPath: string,
    branchName: string,
    commitSha: string,
    content: string,
    persistJson = true
  ): Promise<void> {
    this.cursors.set(vaultPath, {
      activeBranch: branchName,
      activeCommitSha: commitSha,
    });
    this.lastCommittedContent.set(vaultPath, content);
    await this.engine.setEditPointer(vaultPath, branchName, commitSha);
    if (persistJson) {
      await this.flushPersistedState();
    }
  }

  private async flushPersistedState(): Promise<void> {
    await this.persistState(this.exportState());
  }
}
