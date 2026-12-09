import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { AsyncSerialQueue } from "../core/async-queue";
import {
  formatArchivedBranchName,
  formatBranchName,
  formatDeleteTimestamp,
  formatEditBranchName,
  normalizeVaultPath,
} from "./branch-naming";
import { formatCommitMessage } from "./commit-message";
import { GitObjectReader } from "./git-object-reader";
import { GitRefStore } from "./git-ref-store";
import { MemfsDiskSync } from "./memfs-disk-sync";
import type {
  AuditBranch,
  AuditCommit,
  BranchCommitResult,
  CommitResult,
  EditPointer,
  IGitAuditEngine,
} from "./types";
import { WasmGitRuntime } from "./wasm-runtime";

export interface WasmGitEngineOptions {
  /** Diretório físico onde o repositório de auditoria será persistido. */
  repoDir: string;
  /** Diretório opcional do plugin (fallback caso `lg2.wasm` não esteja embutido no bundle). */
  pluginDir?: string;
  authorName?: string;
  authorEmail?: string;
  /** Força o uso de MEMFS sincronizado com disco (útil para testes e fallback Electron). */
  forceMemfs?: boolean;
}

const REPO_MOUNT = "/repo";

/**
 * Fachada de motor Git baseada em `wasm-git` (WebAssembly).
 * Compõe `WasmGitRuntime`, `MemfsDiskSync`, `GitRefStore` e `GitObjectReader`
 * atrás da interface `IGitAuditEngine`.
 */
export class WasmGitEngine implements IGitAuditEngine {
  private readonly queue = new AsyncSerialQueue();
  private readonly diskSync: MemfsDiskSync;
  private readonly runtime: WasmGitRuntime;
  private readonly refs: GitRefStore;
  private readonly objects: GitObjectReader;
  private readonly repoDir: string;
  private initialized = false;

  constructor(options: WasmGitEngineOptions) {
    this.repoDir = options.repoDir;
    this.diskSync = new MemfsDiskSync(options.repoDir, REPO_MOUNT);
    this.runtime = new WasmGitRuntime(
      {
        repoDir: options.repoDir,
        pluginDir: options.pluginDir,
        repoMount: REPO_MOUNT,
        authorName: options.authorName ?? "Obsidian Audit",
        authorEmail: options.authorEmail ?? "audit@obsidian.local",
        forceMemfs: options.forceMemfs ?? false,
      },
      this.diskSync
    );
    this.refs = new GitRefStore(this.runtime, this.diskSync, REPO_MOUNT);
    this.objects = new GitObjectReader(this.runtime, REPO_MOUNT);
  }

  async init(): Promise<void> {
    return this.queue.enqueue(async () => {
      if (this.initialized) return;

      await this.runtime.init();

      if (!existsSync(join(this.repoDir, ".git"))) {
        this.runtime.exec(["init", "."]);
        await this.runtime.flushToDiskIfNeeded();
      } else {
        await this.pruneUnreachableInternal();
      }

      this.initialized = true;
    });
  }

  async dispose(): Promise<void> {
    return this.queue.enqueue(async () => {
      if (this.initialized) {
        await this.pruneUnreachableInternal();
        await this.runtime.flushToDiskIfNeeded();
        this.refs.commitDiskDeletions();
      }
      this.runtime.dispose();
      this.initialized = false;
    });
  }

  async updateAuthor(authorName: string, authorEmail: string): Promise<void> {
    return this.queue.enqueue(() => {
      this.runtime.updateAuthor(authorName, authorEmail);
    });
  }

  async pruneUnreachableObjects(): Promise<number> {
    return this.queue.enqueue(() => this.pruneUnreachableInternal());
  }

  async commitFile(
    vaultPath: string,
    content: string,
    message: string,
    fromCommitSha?: string | null
  ): Promise<CommitResult> {
    return this.queue.enqueue(() =>
      this.runtime.runWithRecycleRetry(
        async () => {
          const normalizedPath = normalizeVaultPath(vaultPath);
          const branches = this.refs.listBranches(vaultPath);

          let branchName: string;
          let bifurcated = false;

          if (branches.length === 0) {
            branchName = formatBranchName(vaultPath, 1);
            this.refs.setOrphanHead(branchName);
          } else if (fromCommitSha) {
            const matchingTip = branches.find((b) => b.tipSha === fromCommitSha);
            if (matchingTip) {
              branchName = matchingTip.name;
              this.refs.pointHeadToBranch(branchName);
            } else {
              const nextSeq = Math.max(...branches.map((b) => b.sequence)) + 1;
              branchName = formatBranchName(vaultPath, nextSeq);
              this.refs.createBranchAt(branchName, fromCommitSha);
              this.refs.pointHeadToBranch(branchName);
              bifurcated = true;
            }
          } else {
            const latest = branches[branches.length - 1];
            branchName = latest.name;
            this.refs.pointHeadToBranch(branchName);
          }

          const commitSha = this.stageAndCommit(normalizedPath, content, message, branchName);
          await this.runtime.flushToDiskIfNeeded();
          this.refs.commitDiskDeletions();
          return { branchName, commitSha, bifurcated };
        },
        () => this.refs.discardPendingDiskDeletions()
      )
    );
  }

  async amendFile(
    vaultPath: string,
    branchName: string,
    content: string,
    message: string
  ): Promise<BranchCommitResult> {
    return this.queue.enqueue(() =>
      this.runtime.runWithRecycleRetry(
        async () => {
          const normalizedPath = normalizeVaultPath(vaultPath);
          const currentTip = this.refs.resolveBranchTip(branchName);
          const parentSha = this.objects.getParentCommit(currentTip);

          if (parentSha) {
            this.refs.createBranchAt(branchName, parentSha);
            this.refs.pointHeadToBranch(branchName);
          } else {
            this.refs.deleteBranchRef(branchName);
            this.refs.setOrphanHead(branchName);
          }

          const commitSha = this.stageAndCommit(normalizedPath, content, message, branchName);
          await this.runtime.flushToDiskIfNeeded();
          this.refs.commitDiskDeletions();
          return { branchName, commitSha };
        },
        () => this.refs.discardPendingDiskDeletions()
      )
    );
  }

  async renameFile(
    oldVaultPath: string,
    newVaultPath: string,
    content: string
  ): Promise<BranchCommitResult> {
    return this.queue.enqueue(() =>
      this.runtime.runWithRecycleRetry(
        async () => {
          const oldBranches = this.refs.listBranches(oldVaultPath);
          const newBranches = this.refs.listBranches(newVaultPath);
          const nextSeq =
            newBranches.length === 0 ? 1 : Math.max(...newBranches.map((b) => b.sequence)) + 1;
          const branchName = formatBranchName(newVaultPath, nextSeq);

          if (oldBranches.length > 0) {
            const parentSha = oldBranches[oldBranches.length - 1].tipSha;
            this.refs.createBranchAt(branchName, parentSha);
            this.refs.pointHeadToBranch(branchName);
          } else {
            this.refs.setOrphanHead(branchName);
          }

          const normalizedNew = normalizeVaultPath(newVaultPath);
          const commitSha = this.stageAndCommit(
            normalizedNew,
            content,
            formatCommitMessage("rename", "note_renamed", `${oldVaultPath} -> ${newVaultPath}`),
            branchName
          );

          this.refs.clearEditPointer(oldVaultPath);
          this.refs.setEditPointer(newVaultPath, branchName, commitSha);
          await this.runtime.flushToDiskIfNeeded();
          this.refs.commitDiskDeletions();
          return { branchName, commitSha };
        },
        () => this.refs.discardPendingDiskDeletions()
      )
    );
  }

  async deleteFile(vaultPath: string): Promise<BranchCommitResult | null> {
    return this.queue.enqueue(() =>
      this.runtime.runWithRecycleRetry(
        async () => {
          const branches = this.refs.listBranches(vaultPath);
          if (branches.length === 0) return null;

          const latest = branches[branches.length - 1];
          this.refs.pointHeadToBranch(latest.name);

          const normalizedPath = normalizeVaultPath(vaultPath);
          const commitSha = this.stageAndCommit(
            ".deleted",
            `deleted: ${normalizedPath}\n`,
            formatCommitMessage("delete", "note_deleted", normalizedPath),
            latest.name
          );

          const ts = formatDeleteTimestamp();
          for (const branch of branches) {
            const tipSha = branch.name === latest.name ? commitSha : branch.tipSha;
            const archivedName = formatArchivedBranchName(branch.name, ts);
            this.refs.createBranchAt(archivedName, tipSha);
            this.refs.deleteBranchRef(branch.name);
          }

          const archivedLatestName = formatArchivedBranchName(latest.name, ts);
          this.refs.pointHeadToBranch(archivedLatestName);
          this.refs.clearEditPointer(vaultPath);
          await this.runtime.flushToDiskIfNeeded();
          this.refs.commitDiskDeletions();
          return { branchName: archivedLatestName, commitSha };
        },
        () => this.refs.discardPendingDiskDeletions()
      )
    );
  }

  async listBranches(vaultPath: string): Promise<AuditBranch[]> {
    return this.queue.enqueue(() => this.refs.listBranches(vaultPath));
  }

  async getLog(branchName: string, limit = 50): Promise<AuditCommit[]> {
    return this.queue.enqueue(() => this.getLogSync(branchName, limit));
  }

  async readFileAtCommit(vaultPath: string, commitSha: string): Promise<string | null> {
    return this.queue.enqueue(() => this.objects.readFileAtCommit(vaultPath, commitSha));
  }

  async getParentCommit(commitSha: string): Promise<string | null> {
    return this.queue.enqueue(() => this.objects.getParentCommit(commitSha));
  }

  async getChildCommit(branchName: string, commitSha: string): Promise<string | null> {
    return this.queue.enqueue(() => {
      const commits = this.getLogSync(branchName, 500);
      const idx = commits.findIndex((c) => c.sha === commitSha);
      if (idx <= 0) return null;
      return commits[idx - 1].sha;
    });
  }

  async setEditPointer(vaultPath: string, branchName: string, commitSha: string): Promise<void> {
    return this.queue.enqueue(async () => {
      this.refs.setEditPointer(vaultPath, branchName, commitSha);
      if (this.runtime.isMemfsSync) {
        await this.diskSync.flushRefToDiskAsync(formatEditBranchName(branchName), commitSha);
      }
      this.refs.commitDiskDeletions();
    });
  }

  async getEditPointer(vaultPath: string): Promise<EditPointer | null> {
    return this.queue.enqueue(() => {
      const matches = this.refs.findEditBranches(vaultPath);
      if (matches.length === 0) return null;
      const latest = matches[matches.length - 1];
      return {
        activeBranch: latest.targetBranch,
        activeCommitSha: latest.tipSha,
      };
    });
  }

  private async pruneUnreachableInternal(): Promise<number> {
    const rootShas = this.refs.readAllHeadRefShas();
    return this.objects.pruneUnreachableObjects(rootShas, async (vfsObjPath) => {
      if (this.runtime.isMemfsSync) {
        await this.diskSync.removeDiskObjectAsync(vfsObjPath);
      }
    });
  }

  private stageAndCommit(
    normalizedPath: string,
    content: string,
    message: string,
    branchName: string
  ): string {
    const FS = this.runtime.requireModule().FS;
    this.refs.clearIndex();

    const virtualFilePath = `${REPO_MOUNT}/${normalizedPath}`;
    const parentDir = dirname(virtualFilePath).replace(/\\/g, "/");
    if (parentDir && parentDir !== REPO_MOUNT) {
      FS.mkdirTree(parentDir);
    }
    FS.writeFile(virtualFilePath, content);

    this.runtime.exec(["add", normalizedPath]);
    this.runtime.exec(["commit", "-m", message]);
    return this.refs.resolveBranchTip(branchName);
  }

  private getLogSync(branchName: string, limit: number): AuditCommit[] {
    let tipSha: string;
    try {
      tipSha = this.refs.resolveBranchTip(branchName);
    } catch {
      return [];
    }
    return this.objects.getLogFromTip(tipSha, limit);
  }
}
