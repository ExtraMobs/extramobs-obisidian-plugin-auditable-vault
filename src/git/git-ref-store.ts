import {
  formatBranchName,
  formatEditBranchName,
  sanitizePathForRef,
} from "./branch-naming";
import type { MemfsDiskSync } from "./memfs-disk-sync";
import type { AuditBranch } from "./types";
import type { WasmGitRuntime } from "./wasm-runtime";

export interface EditBranchEntry {
  editBranch: string;
  targetBranch: string;
  seq: number;
  tipSha: string;
}

/**
 * Gerencia refs Git (`HEAD`, `refs/heads/<path>/<seq>` e `refs/heads/edit_<path>/<seq>`)
 * com leitura direta O(branches da nota) e exclusão atômica em disco após o commit.
 */
export class GitRefStore {
  private readonly pendingDiskDeletions = new Set<string>();

  constructor(
    private readonly runtime: WasmGitRuntime,
    private readonly diskSync: MemfsDiskSync,
    private readonly repoMount: string
  ) {}

  resolveBranchTip(branchName: string): string {
    const FS = this.runtime.requireModule().FS;
    const refPath = `${this.repoMount}/.git/refs/heads/${branchName}`;
    try {
      const sha = FS.readFile(refPath, { encoding: "utf8" }).trim();
      if (/^[0-9a-f]{40}$/i.test(sha)) return sha;
    } catch {
      // fallback to rev-parse
    }
    return this.runtime.exec(["rev-parse", `refs/heads/${branchName}`]).trim();
  }

  listBranches(vaultPath: string): AuditBranch[] {
    const pathKey = sanitizePathForRef(vaultPath);
    const branchesDir = `${this.repoMount}/.git/refs/heads/${pathKey}`;
    const branches: AuditBranch[] = [];

    for (const { seq, sha } of this.readSequenceRefsInDir(branchesDir)) {
      branches.push({
        name: formatBranchName(vaultPath, seq),
        pathKey,
        sequence: seq,
        tipSha: sha,
      });
    }

    return branches.sort((a, b) => a.sequence - b.sequence);
  }

  findEditBranches(vaultPath: string): EditBranchEntry[] {
    const pathKey = sanitizePathForRef(vaultPath);
    const editDir = `${this.repoMount}/.git/refs/heads/${formatEditBranchName(pathKey)}`;
    const result: EditBranchEntry[] = [];

    for (const { seq, sha } of this.readSequenceRefsInDir(editDir)) {
      const targetBranch = `${pathKey}/${seq}`;
      result.push({
        editBranch: formatEditBranchName(targetBranch),
        targetBranch,
        seq,
        tipSha: sha,
      });
    }

    return result.sort((a, b) => a.seq - b.seq);
  }

  /**
   * Varre todas as refs em `.git/refs/heads/` para coleta de lixo segura
   * (preservando branches ativas, `edit_*` e `deleted-*`).
   */
  readAllHeadRefShas(): string[] {
    const FS = this.runtime.requireModule().FS;
    const headsDir = `${this.repoMount}/.git/refs/heads`;
    const shas = new Set<string>();

    const walk = (vfsDir: string) => {
      let entries: string[] = [];
      try {
        entries = FS.readdir(vfsDir);
      } catch {
        return;
      }
      for (const entry of entries) {
        if (entry === "." || entry === "..") continue;
        const vfsPath = `${vfsDir}/${entry}`;
        try {
          const st = FS.stat(vfsPath);
          if (FS.isDir(st.mode)) {
            walk(vfsPath);
          } else {
            const sha = FS.readFile(vfsPath, { encoding: "utf8" }).trim();
            if (/^[0-9a-f]{40}$/i.test(sha)) {
              shas.add(sha);
            }
          }
        } catch {
          // ignore unreadable ref
        }
      }
    };

    walk(headsDir);
    return Array.from(shas);
  }

  clearIndex(): void {
    const FS = this.runtime.requireModule().FS;
    try {
      FS.unlink(`${this.repoMount}/.git/index`);
    } catch {
      // index may not exist yet
    }
  }

  setOrphanHead(branchName: string): void {
    this.clearIndex();
    this.pointHeadToBranch(branchName);
  }

  pointHeadToBranch(branchName: string): void {
    const FS = this.runtime.requireModule().FS;
    FS.writeFile(`${this.repoMount}/.git/HEAD`, `ref: refs/heads/${branchName}\n`);
  }

  createBranchAt(branchName: string, commitSha: string): void {
    this.pendingDiskDeletions.delete(branchName);
    const FS = this.runtime.requireModule().FS;
    const refPath = `${this.repoMount}/.git/refs/heads/${branchName}`;
    const dir = refPath.slice(0, refPath.lastIndexOf("/"));
    FS.mkdirTree(dir);
    FS.writeFile(refPath, `${commitSha.trim()}\n`);
  }

  deleteBranchRef(branchName: string): void {
    const FS = this.runtime.requireModule().FS;
    const vfsRefPath = `${this.repoMount}/.git/refs/heads/${branchName}`;
    try {
      FS.unlink(vfsRefPath);
    } catch {
      // ref pode não existir
    }

    if (this.runtime.isMemfsSync) {
      this.pendingDiskDeletions.add(branchName);
    }
  }

  commitDiskDeletions(): void {
    if (!this.runtime.isMemfsSync || this.pendingDiskDeletions.size === 0) {
      this.pendingDiskDeletions.clear();
      return;
    }
    for (const branchName of this.pendingDiskDeletions) {
      this.diskSync.removeDiskRef(branchName);
    }
    this.pendingDiskDeletions.clear();
  }

  discardPendingDiskDeletions(): void {
    this.pendingDiskDeletions.clear();
  }

  setEditPointer(vaultPath: string, branchName: string, commitSha: string): void {
    const targetEditBranch = formatEditBranchName(branchName);
    for (const existing of this.findEditBranches(vaultPath)) {
      if (existing.editBranch !== targetEditBranch) {
        this.deleteBranchRef(existing.editBranch);
      }
    }
    this.createBranchAt(targetEditBranch, commitSha);
  }

  clearEditPointer(vaultPath: string): void {
    for (const existing of this.findEditBranches(vaultPath)) {
      this.deleteBranchRef(existing.editBranch);
    }
  }

  private readSequenceRefsInDir(vfsDir: string): Array<{ seq: number; sha: string }> {
    const FS = this.runtime.requireModule().FS;
    let entries: string[] = [];
    try {
      entries = FS.readdir(vfsDir);
    } catch {
      return [];
    }

    const refs: Array<{ seq: number; sha: string }> = [];
    for (const entry of entries) {
      if (!/^\d+$/.test(entry)) continue;
      const vfsPath = `${vfsDir}/${entry}`;
      try {
        const st = FS.stat(vfsPath);
        if (FS.isDir(st.mode)) continue;
        const sha = FS.readFile(vfsPath, { encoding: "utf8" }).trim();
        if (/^[0-9a-f]{40}$/i.test(sha)) {
          refs.push({ seq: Number.parseInt(entry, 10), sha });
        }
      } catch {
        // ignore unreadable ref
      }
    }

    return refs;
  }
}
