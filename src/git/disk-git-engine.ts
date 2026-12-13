import { AsyncSerialQueue } from "../core/async-queue";
import { IpldRepoBridge, type ImportCarResult } from "../ipld/ipld-repo-bridge";
import {
  EDIT_BRANCH_PREFIX,
  formatArchivedBranchName,
  formatBranchName,
  formatDeleteTimestamp,
  normalizeVaultPath,
} from "./branch-naming";
import { formatCommitMessage } from "./commit-message";
import { GitObjectStore } from "./git-object-store";
import { GitRefStore } from "./git-ref-store";
import type { IBinaryStorageAdapter } from "./storage-adapter";
import type {
  AuditBranch,
  AuditCommit,
  BranchCommitResult,
  CommitResult,
  EditPointer,
  IGitAuditEngine,
} from "./types";

export interface DiskGitEngineOptions {
  /** Adaptador de armazenamento binário (Desktop ou Mobile). */
  storage: IBinaryStorageAdapter;
  authorName?: string;
  authorEmail?: string;
}

export interface MaterializedVaultFile {
  vaultPath: string;
  content: string;
  branchName: string;
  commitSha: string;
}

const UTF8_ENCODER = new TextEncoder();

const DEFAULT_GIT_CONFIG =
  "[core]\n\trepositoryformatversion = 0\n\tfilemode = false\n\tbare = false\n";
const DEFAULT_GIT_DESCRIPTION = "ExtraMobs Auditable Vault repository\n";

/**
 * Motor Git 100% em disco em TypeScript puro (sem `wasm-git` e sem espelho em RAM).
 * Grava `.git/objects` e `.git/refs/heads` diretamente via `IBinaryStorageAdapter`
 * e mantém o manifesto IPLD (`RepoRoot`) sincronizado sobre os mesmos objetos.
 */
export class DiskGitEngine implements IGitAuditEngine {
  private readonly queue = new AsyncSerialQueue();
  private readonly storage: IBinaryStorageAdapter;
  private readonly objects: GitObjectStore;
  private readonly refs: GitRefStore;
  private readonly ipld: IpldRepoBridge;
  private authorName: string;
  private authorEmail: string;
  private initialized = false;

  constructor(options: DiskGitEngineOptions) {
    this.storage = options.storage;
    this.authorName = options.authorName?.trim() || "Obsidian Audit";
    this.authorEmail = options.authorEmail?.trim() || "audit@obsidian.local";
    this.objects = new GitObjectStore(options.storage);
    this.refs = new GitRefStore(options.storage);
    this.ipld = new IpldRepoBridge(this.objects, this.refs, options.storage);
  }

  getIpldBridge(): IpldRepoBridge {
    return this.ipld;
  }

  getObjectStore(): GitObjectStore {
    return this.objects;
  }

  getRefStore(): GitRefStore {
    return this.refs;
  }

  async init(): Promise<void> {
    return this.queue.enqueue(async () => {
      if (this.initialized) return;

      await this.ensureGitSkeleton();
      await this.pruneUnreachableInternal();
      await this.ipld.syncRoot();
      this.initialized = true;
    });
  }

  async dispose(): Promise<void> {
    return this.queue.enqueue(async () => {
      if (this.initialized) {
        await this.pruneUnreachableInternal();
        await this.ipld.syncRoot();
      }
      this.initialized = false;
    });
  }

  async updateAuthor(authorName: string, authorEmail: string): Promise<void> {
    return this.queue.enqueue(() => {
      this.authorName = authorName.trim() || "Obsidian Audit";
      this.authorEmail = authorEmail.trim() || "audit@obsidian.local";
    });
  }

  async pruneUnreachableObjects(): Promise<number> {
    return this.queue.enqueue(() => this.pruneUnreachableInternal());
  }

  async getRootCidString(): Promise<string | null> {
    return this.queue.enqueue(async () => {
      const cid = await this.ipld.getRootCid();
      return cid ? cid.toString() : null;
    });
  }

  async exportCar(since?: string | Set<string> | null): Promise<Uint8Array> {
    return this.queue.enqueue(async () => {
      if (!since) return this.ipld.exportCar(null);
      if (since instanceof Set) return this.ipld.exportCar(since);
      const { CID } = await import("multiformats/cid");
      return this.ipld.exportCar(CID.parse(since));
    });
  }

  async importCar(carBytes: Uint8Array): Promise<ImportCarResult> {
    return this.queue.enqueue(async () => {
      await this.ensureGitSkeleton();
      return this.ipld.importCar(carBytes);
    });
  }

  /**
   * Coleta o conteúdo atual das notas ativas (não deletadas) a partir do repositório Git,
   * priorizando o ponteiro `edit_` quando existir e, caso contrário, a maior sequência da nota.
   */
  async collectActiveVaultFiles(): Promise<MaterializedVaultFile[]> {
    return this.queue.enqueue(async () => {
      const allRefs = await this.refs.listAllHeadRefs();
      const editByPathKey = new Map<string, { branchName: string; sha: string }>();
      const latestByPathKey = new Map<string, { seq: number; branchName: string; sha: string }>();

      for (const [refName, sha] of Object.entries(allRefs)) {
        if (!refName.startsWith("refs/heads/")) continue;
        const branch = refName.slice("refs/heads/".length);
        if (branch.startsWith("deleted-")) continue;

        if (branch.startsWith(EDIT_BRANCH_PREFIX)) {
          const targetBranch = branch.slice(EDIT_BRANCH_PREFIX.length);
          const slashIdx = targetBranch.lastIndexOf("/");
          if (slashIdx <= 0) continue;
          const pathKey = targetBranch.slice(0, slashIdx);
          editByPathKey.set(pathKey, { branchName: targetBranch, sha });
          continue;
        }

        const slashIdx = branch.lastIndexOf("/");
        if (slashIdx <= 0) continue;
        const seqStr = branch.slice(slashIdx + 1);
        if (!/^\d+$/.test(seqStr)) continue;

        const pathKey = branch.slice(0, slashIdx);
        const seq = Number.parseInt(seqStr, 10);
        const prev = latestByPathKey.get(pathKey);
        if (!prev || seq > prev.seq) {
          latestByPathKey.set(pathKey, { seq, branchName: branch, sha });
        }
      }

      const files: MaterializedVaultFile[] = [];
      for (const [pathKey, latest] of latestByPathKey.entries()) {
        const active = editByPathKey.get(pathKey);
        const branchName = active ? active.branchName : latest.branchName;
        const commitSha = active ? active.sha : latest.sha;
        const resolved = await this.objects.readSingleMarkdownFileAtCommit(commitSha);
        if (!resolved) continue;

        files.push({
          vaultPath: resolved.vaultPath,
          content: resolved.content,
          branchName,
          commitSha,
        });
      }

      return files;
    });
  }

  async commitFile(
    vaultPath: string,
    content: string,
    message: string,
    fromCommitSha?: string | null
  ): Promise<CommitResult> {
    return this.queue.enqueue(async () => {
      const normalizedPath = normalizeVaultPath(vaultPath);
      const branches = await this.refs.listBranches(vaultPath);

      let branchName: string;
      let parentSha: string | null = null;
      let bifurcated = false;

      if (branches.length === 0) {
        branchName = formatBranchName(vaultPath, 1);
        await this.refs.setOrphanHead(branchName);
      } else if (fromCommitSha) {
        const matchingTip = branches.find((b) => b.tipSha === fromCommitSha);
        if (matchingTip) {
          branchName = matchingTip.name;
          parentSha = matchingTip.tipSha;
        } else {
          const nextSeq = Math.max(...branches.map((b) => b.sequence)) + 1;
          branchName = formatBranchName(vaultPath, nextSeq);
          parentSha = fromCommitSha;
          bifurcated = true;
        }
      } else {
        const latest = branches[branches.length - 1];
        branchName = latest.name;
        parentSha = latest.tipSha;
      }

      const commitSha = await this.createAndPointBranchCommit(
        normalizedPath,
        content,
        message,
        branchName,
        parentSha ? [parentSha] : []
      );
      await this.ipld.syncRoot();
      return { branchName, commitSha, bifurcated };
    });
  }

  async amendFile(
    vaultPath: string,
    branchName: string,
    content: string,
    message: string
  ): Promise<BranchCommitResult> {
    return this.queue.enqueue(async () => {
      const normalizedPath = normalizeVaultPath(vaultPath);
      const currentTip = await this.refs.resolveBranchTip(branchName);
      const parentSha = await this.objects.getParentCommit(currentTip);

      const commitSha = await this.createAndPointBranchCommit(
        normalizedPath,
        content,
        message,
        branchName,
        parentSha ? [parentSha] : []
      );
      await this.ipld.syncRoot();
      return { branchName, commitSha };
    });
  }

  async renameFile(
    oldVaultPath: string,
    newVaultPath: string,
    content: string
  ): Promise<BranchCommitResult> {
    return this.queue.enqueue(async () => {
      const oldBranches = await this.refs.listBranches(oldVaultPath);
      const newBranches = await this.refs.listBranches(newVaultPath);
      const nextSeq =
        newBranches.length === 0 ? 1 : Math.max(...newBranches.map((b) => b.sequence)) + 1;
      const branchName = formatBranchName(newVaultPath, nextSeq);

      const parentSha =
        oldBranches.length > 0 ? oldBranches[oldBranches.length - 1].tipSha : null;
      const normalizedNew = normalizeVaultPath(newVaultPath);

      const commitSha = await this.createAndPointBranchCommit(
        normalizedNew,
        content,
        formatCommitMessage("rename", "note_renamed", `${oldVaultPath} -> ${newVaultPath}`),
        branchName,
        parentSha ? [parentSha] : []
      );

      await this.refs.clearEditPointer(oldVaultPath);
      await this.refs.setEditPointer(newVaultPath, branchName, commitSha);
      await this.ipld.syncRoot();
      return { branchName, commitSha };
    });
  }

  async deleteFile(vaultPath: string): Promise<BranchCommitResult | null> {
    return this.queue.enqueue(async () => {
      const branches = await this.refs.listBranches(vaultPath);
      if (branches.length === 0) return null;

      const latest = branches[branches.length - 1];
      const normalizedPath = normalizeVaultPath(vaultPath);
      const blobSha = await this.objects.writeBlob(`deleted: ${normalizedPath}\n`);
      const treeSha = await this.objects.writeTreeForSingleFile(".deleted", blobSha);
      const commitSha = await this.objects.writeCommit({
        treeSha,
        parentShas: [latest.tipSha],
        authorName: this.authorName,
        authorEmail: this.authorEmail,
        message: formatCommitMessage("delete", "note_deleted", normalizedPath),
      });

      const ts = formatDeleteTimestamp();
      for (const branch of branches) {
        const tipSha = branch.name === latest.name ? commitSha : branch.tipSha;
        const archivedName = formatArchivedBranchName(branch.name, ts);
        await this.refs.createBranchAt(archivedName, tipSha);
        await this.refs.deleteBranchRef(branch.name);
      }

      const archivedLatestName = formatArchivedBranchName(latest.name, ts);
      await this.refs.pointHeadToBranch(archivedLatestName);
      await this.refs.clearEditPointer(vaultPath);
      await this.ipld.syncRoot();
      return { branchName: archivedLatestName, commitSha };
    });
  }

  async listBranches(vaultPath: string): Promise<AuditBranch[]> {
    return this.queue.enqueue(() => this.refs.listBranches(vaultPath));
  }

  async getLog(branchName: string, limit = 50): Promise<AuditCommit[]> {
    return this.queue.enqueue(() => this.getLogInternal(branchName, limit));
  }

  async readFileAtCommit(vaultPath: string, commitSha: string): Promise<string | null> {
    return this.queue.enqueue(() => this.objects.readFileAtCommit(vaultPath, commitSha));
  }

  async getParentCommit(commitSha: string): Promise<string | null> {
    return this.queue.enqueue(() => this.objects.getParentCommit(commitSha));
  }

  async getChildCommit(branchName: string, commitSha: string): Promise<string | null> {
    return this.queue.enqueue(async () => {
      const commits = await this.getLogInternal(branchName, 500);
      const idx = commits.findIndex((c) => c.sha === commitSha);
      if (idx <= 0) return null;
      return commits[idx - 1].sha;
    });
  }

  async setEditPointer(vaultPath: string, branchName: string, commitSha: string): Promise<void> {
    return this.queue.enqueue(async () => {
      await this.refs.setEditPointer(vaultPath, branchName, commitSha);
      await this.ipld.syncRoot();
    });
  }

  async getEditPointer(vaultPath: string): Promise<EditPointer | null> {
    return this.queue.enqueue(async () => {
      const matches = await this.refs.findEditBranches(vaultPath);
      if (matches.length === 0) return null;
      const latest = matches[matches.length - 1];
      return {
        activeBranch: latest.targetBranch,
        activeCommitSha: latest.tipSha,
      };
    });
  }

  private async ensureGitSkeleton(): Promise<void> {
    await this.storage.mkdir(".git/objects");
    await this.storage.mkdir(".git/refs/heads");

    if (!(await this.storage.exists(".git/HEAD"))) {
      await this.storage.writeBinary(".git/HEAD", UTF8_ENCODER.encode("ref: refs/heads/main\n"));
    }
    if (!(await this.storage.exists(".git/config"))) {
      await this.storage.writeBinary(".git/config", UTF8_ENCODER.encode(DEFAULT_GIT_CONFIG));
    }
    if (!(await this.storage.exists(".git/description"))) {
      await this.storage.writeBinary(
        ".git/description",
        UTF8_ENCODER.encode(DEFAULT_GIT_DESCRIPTION)
      );
    }
  }

  private async createAndPointBranchCommit(
    normalizedPath: string,
    content: string,
    message: string,
    branchName: string,
    parentShas: string[]
  ): Promise<string> {
    const blobSha = await this.objects.writeBlob(content);
    const treeSha = await this.objects.writeTreeForSingleFile(normalizedPath, blobSha);
    const commitSha = await this.objects.writeCommit({
      treeSha,
      parentShas,
      authorName: this.authorName,
      authorEmail: this.authorEmail,
      message,
    });
    await this.refs.createBranchAt(branchName, commitSha);
    await this.refs.pointHeadToBranch(branchName);
    return commitSha;
  }

  private async getLogInternal(branchName: string, limit: number): Promise<AuditCommit[]> {
    const tipSha = await this.refs.tryResolveBranchTip(branchName);
    if (!tipSha) return [];
    return this.objects.getLogFromTip(tipSha, limit);
  }

  private async pruneUnreachableInternal(): Promise<number> {
    const rootShas = await this.refs.readAllHeadRefShas();
    return this.objects.pruneUnreachableObjects(rootShas);
  }
}
