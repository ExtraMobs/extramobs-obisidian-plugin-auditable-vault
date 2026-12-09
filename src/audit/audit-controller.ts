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

export class AuditController {
  private readonly lastCommittedContent = new Map<string, string>();
  private readonly cursors = new Map<string, PersistedFileCursor>();
  private readonly suppressingFiles = new Set<string>();

  constructor(
    private readonly engine: IGitAuditEngine,
    initialState: PersistedAuditState | undefined,
    private readonly persistState: (state: PersistedAuditState) => Promise<void>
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
    const branches = await this.engine.listBranches(vaultPath);
    if (branches.length === 0) {
      const res = await this.engine.commitFile(vaultPath, content, `init: ${vaultPath}`);
      this.cursors.set(vaultPath, {
        activeBranch: res.branchName,
        activeCommitSha: res.commitSha,
      });
      this.lastCommittedContent.set(vaultPath, content);
      await this.flushPersistedState();
      return;
    }

    if (!this.cursors.has(vaultPath)) {
      const latest = branches[branches.length - 1];
      this.cursors.set(vaultPath, {
        activeBranch: latest.name,
        activeCommitSha: latest.tipSha,
      });
      await this.flushPersistedState();
    }

    const cursor = this.cursors.get(vaultPath)!;
    const storedContent = await this.engine.readFileAtCommit(vaultPath, cursor.activeCommitSha);
    if (storedContent !== null) {
      this.lastCommittedContent.set(vaultPath, storedContent);
    }
  }

  async commitSnapshot(
    vaultPath: string,
    content: string,
    message: string
  ): Promise<{ branchName: string; commitSha: string; bifurcated: boolean } | null> {
    if (this.lastCommittedContent.get(vaultPath) === content) {
      return null;
    }

    const cursor = this.cursors.get(vaultPath);
    const res = await this.engine.commitFile(vaultPath, content, message, cursor?.activeCommitSha);

    this.cursors.set(vaultPath, {
      activeBranch: res.branchName,
      activeCommitSha: res.commitSha,
    });
    this.lastCommittedContent.set(vaultPath, content);
    await this.flushPersistedState();
    return res;
  }

  async undo(vaultPath: string, currentContent: string): Promise<NavigationResult | null> {
    await this.ensureFileTracked(vaultPath, currentContent);

    // Flush automático: garante 0% de perda antes de recuar no Git
    if (this.lastCommittedContent.get(vaultPath) !== currentContent) {
      await this.commitSnapshot(vaultPath, currentContent, "flush: before undo");
    }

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
    await this.flushPersistedState();

    return {
      content: parentContent,
      commitSha: parentSha,
      branchName: cursor.activeBranch,
    };
  }

  async redo(vaultPath: string): Promise<NavigationResult | null> {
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
    await this.flushPersistedState();

    return {
      content: childContent,
      commitSha: childSha,
      branchName: cursor.activeBranch,
    };
  }

  async checkoutCommit(
    vaultPath: string,
    branchName: string,
    commitSha: string
  ): Promise<NavigationResult | null> {
    const content = await this.engine.readFileAtCommit(vaultPath, commitSha);
    if (content === null) return null;

    this.cursors.set(vaultPath, {
      activeBranch: branchName,
      activeCommitSha: commitSha,
    });
    this.lastCommittedContent.set(vaultPath, content);
    await this.flushPersistedState();

    return {
      content,
      commitSha,
      branchName,
    };
  }

  async handleRename(oldPath: string, newPath: string, content: string): Promise<void> {
    const res = await this.engine.renameFile(oldPath, newPath, content);
    this.cursors.delete(oldPath);
    this.lastCommittedContent.delete(oldPath);

    this.cursors.set(newPath, {
      activeBranch: res.branchName,
      activeCommitSha: res.commitSha,
    });
    this.lastCommittedContent.set(newPath, content);
    await this.flushPersistedState();
  }

  async handleDelete(vaultPath: string): Promise<void> {
    await this.engine.deleteFile(vaultPath);
    this.cursors.delete(vaultPath);
    this.lastCommittedContent.delete(vaultPath);
    await this.flushPersistedState();
  }

  async getFileAuditState(vaultPath: string): Promise<FileAuditState> {
    const branches = await this.engine.listBranches(vaultPath);
    const cursor = this.cursors.get(vaultPath);
    return {
      vaultPath,
      activeBranch: cursor?.activeBranch ?? branches[branches.length - 1]?.name ?? null,
      activeCommitSha: cursor?.activeCommitSha ?? branches[branches.length - 1]?.tipSha ?? null,
      branches,
    };
  }

  exportState(): PersistedAuditState {
    const cursors: Record<string, PersistedFileCursor> = {};
    for (const [path, cursor] of this.cursors.entries()) {
      cursors[path] = { ...cursor };
    }
    return { cursors };
  }

  private async flushPersistedState(): Promise<void> {
    await this.persistState(this.exportState());
  }
}
