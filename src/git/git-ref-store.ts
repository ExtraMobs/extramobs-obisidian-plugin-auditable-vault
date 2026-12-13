import {
  formatBranchName,
  formatEditBranchName,
  sanitizePathForRef,
} from "./branch-naming";
import { joinPosix, type IBinaryStorageAdapter } from "./storage-adapter";
import type { AuditBranch } from "./types";

export interface EditBranchEntry {
  editBranch: string;
  targetBranch: string;
  seq: number;
  tipSha: string;
}

const UTF8_ENCODER = new TextEncoder();
const UTF8_DECODER = new TextDecoder("utf-8");

/**
 * Gerencia refs Git (`HEAD`, `refs/heads/<path>/<seq>` e `refs/heads/edit_<path>/<seq>`)
 * diretamente em disco via `IBinaryStorageAdapter` (Desktop e Mobile).
 */
export class GitRefStore {
  constructor(private readonly storage: IBinaryStorageAdapter) {}

  async tryResolveBranchTip(branchName: string): Promise<string | null> {
    const refPath = joinPosix(".git/refs/heads", branchName);
    if (!(await this.storage.exists(refPath))) return null;

    try {
      const bytes = await this.storage.readBinary(refPath);
      const sha = UTF8_DECODER.decode(bytes).trim().toLowerCase();
      return /^[0-9a-f]{40}$/.test(sha) ? sha : null;
    } catch {
      return null;
    }
  }

  async resolveBranchTip(branchName: string): Promise<string> {
    const sha = await this.tryResolveBranchTip(branchName);
    if (!sha) {
      throw new Error(`Branch não encontrada ou inválida: ${branchName}`);
    }
    return sha;
  }

  async listBranches(vaultPath: string): Promise<AuditBranch[]> {
    const pathKey = sanitizePathForRef(vaultPath);
    const branchesDir = joinPosix(".git/refs/heads", pathKey);
    const branches: AuditBranch[] = [];

    for (const { seq, sha } of await this.readSequenceRefsInDir(branchesDir)) {
      branches.push({
        name: formatBranchName(vaultPath, seq),
        pathKey,
        sequence: seq,
        tipSha: sha,
      });
    }

    return branches.sort((a, b) => a.sequence - b.sequence);
  }

  async findEditBranches(vaultPath: string): Promise<EditBranchEntry[]> {
    const pathKey = sanitizePathForRef(vaultPath);
    const editDir = joinPosix(".git/refs/heads", formatEditBranchName(pathKey));
    const result: EditBranchEntry[] = [];

    for (const { seq, sha } of await this.readSequenceRefsInDir(editDir)) {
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
   * Lista todas as refs em `.git/refs/heads/` como mapa ordenado `refs/heads/... -> sha`.
   */
  async listAllHeadRefs(): Promise<Record<string, string>> {
    const collected: Array<[string, string]> = [];

    const walk = async (relDir: string): Promise<void> => {
      const listed = await this.storage.list(relDir);
      for (const fileRel of listed.files) {
        try {
          const bytes = await this.storage.readBinary(fileRel);
          const sha = UTF8_DECODER.decode(bytes).trim().toLowerCase();
          if (/^[0-9a-f]{40}$/.test(sha)) {
            const refName = fileRel.replace(/^\.git\//, "");
            collected.push([refName, sha]);
          }
        } catch {
          // ignore unreadable ref
        }
      }
      for (const folderRel of listed.folders) {
        await walk(folderRel);
      }
    };

    await walk(".git/refs/heads");
    collected.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return Object.fromEntries(collected);
  }

  /**
   * Retorna os SHAs únicos de todas as refs em `.git/refs/heads/` para coleta de lixo segura.
   */
  async readAllHeadRefShas(): Promise<string[]> {
    const refs = await this.listAllHeadRefs();
    return Array.from(new Set(Object.values(refs)));
  }

  async readHeadTarget(): Promise<string> {
    if (!(await this.storage.exists(".git/HEAD"))) {
      return "refs/heads/main";
    }
    try {
      const text = UTF8_DECODER.decode(await this.storage.readBinary(".git/HEAD")).trim();
      return text.startsWith("ref: ") ? text.slice(5).trim() : text;
    } catch {
      return "refs/heads/main";
    }
  }

  async setOrphanHead(branchName: string): Promise<void> {
    await this.pointHeadToBranch(branchName);
  }

  async pointHeadToBranch(branchName: string): Promise<void> {
    await this.storage.writeBinary(
      ".git/HEAD",
      UTF8_ENCODER.encode(`ref: refs/heads/${branchName}\n`)
    );
  }

  async createBranchAt(branchName: string, commitSha: string): Promise<void> {
    const refPath = joinPosix(".git/refs/heads", branchName);
    await this.storage.writeBinary(refPath, UTF8_ENCODER.encode(`${commitSha.trim().toLowerCase()}\n`));
  }

  async deleteBranchRef(branchName: string): Promise<void> {
    const refPath = joinPosix(".git/refs/heads", branchName);
    await this.storage.remove(refPath);
  }

  async setEditPointer(vaultPath: string, branchName: string, commitSha: string): Promise<void> {
    const targetEditBranch = formatEditBranchName(branchName);
    for (const existing of await this.findEditBranches(vaultPath)) {
      if (existing.editBranch !== targetEditBranch) {
        await this.deleteBranchRef(existing.editBranch);
      }
    }
    await this.createBranchAt(targetEditBranch, commitSha);
  }

  async clearEditPointer(vaultPath: string): Promise<void> {
    for (const existing of await this.findEditBranches(vaultPath)) {
      await this.deleteBranchRef(existing.editBranch);
    }
  }

  private async readSequenceRefsInDir(
    relDir: string
  ): Promise<Array<{ seq: number; sha: string }>> {
    const listed = await this.storage.list(relDir);
    const refs: Array<{ seq: number; sha: string }> = [];

    for (const relFile of listed.files) {
      const name = relFile.split("/").pop() ?? "";
      if (!/^\d+$/.test(name)) continue;

      try {
        const bytes = await this.storage.readBinary(relFile);
        const sha = UTF8_DECODER.decode(bytes).trim().toLowerCase();
        if (/^[0-9a-f]{40}$/.test(sha)) {
          refs.push({ seq: Number.parseInt(name, 10), sha });
        }
      } catch {
        // ignore unreadable ref
      }
    }

    return refs;
  }
}
