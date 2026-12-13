import {
  formatBranchName,
  formatEditBranchName,
  isDeviceIpnsSegment,
  sanitizePathForRef,
} from "./branch-naming";
import { joinPosix, type IBinaryStorageAdapter } from "./storage-adapter";
import type { AuditBranch } from "./types";

export interface EditBranchEntry {
  editBranch: string;
  targetBranch: string;
  seq: number;
  tipSha: string;
  deviceIpns?: string | null;
}

const UTF8_ENCODER = new TextEncoder();
const UTF8_DECODER = new TextDecoder("utf-8");

/**
 * Gerencia refs Git (`HEAD`, `refs/heads/[<ipns>/]<path>/<seq>` e `refs/heads/edit_[<ipns>/]<path>/<seq>`)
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

  async listDeviceBranches(
    vaultPath: string,
    deviceIpns?: string | null
  ): Promise<AuditBranch[]> {
    const pathKey = sanitizePathForRef(vaultPath);
    const cleanIpns = deviceIpns?.trim() || null;
    const branchesDir = cleanIpns
      ? joinPosix(".git/refs/heads", cleanIpns, pathKey)
      : joinPosix(".git/refs/heads", pathKey);

    const branches: AuditBranch[] = [];
    for (const { seq, sha } of await this.readSequenceRefsInDir(branchesDir)) {
      branches.push({
        name: formatBranchName(vaultPath, seq, cleanIpns),
        pathKey,
        sequence: seq,
        tipSha: sha,
        deviceIpns: cleanIpns,
      });
    }
    return branches.sort((a, b) => a.sequence - b.sequence);
  }

  /**
   * Lista todas as branches da nota (do dispositivo atual, legadas e de outros dispositivos IPNS),
   * priorizando sempre o `localDeviceIpns` primeiro.
   */
  async listBranches(
    vaultPath: string,
    localDeviceIpns?: string | null
  ): Promise<AuditBranch[]> {
    const pathKey = sanitizePathForRef(vaultPath);
    const cleanLocal = localDeviceIpns?.trim() || null;
    const all: AuditBranch[] = [];

    // 1. Branches legadas (sem prefixo <IPNS>/)
    all.push(...(await this.listDeviceBranches(vaultPath, null)));

    // 2. Branches por namespace <IPNS>/
    const headsListed = await this.storage.list(".git/refs/heads");
    for (const folderRel of headsListed.folders) {
      const topName = folderRel.split("/").pop() ?? "";
      if (!isDeviceIpnsSegment(topName)) continue;

      const devDir = joinPosix(".git/refs/heads", topName, pathKey);
      for (const { seq, sha } of await this.readSequenceRefsInDir(devDir)) {
        all.push({
          name: formatBranchName(vaultPath, seq, topName),
          pathKey,
          sequence: seq,
          tipSha: sha,
          deviceIpns: topName,
        });
      }
    }

    const rankOf = (ipns: string | null | undefined): number => {
      if (cleanLocal && ipns === cleanLocal) return 0;
      if (!ipns) return 1;
      return 2;
    };

    return all.sort((a, b) => {
      const ra = rankOf(a.deviceIpns);
      const rb = rankOf(b.deviceIpns);
      if (ra !== rb) return ra - rb;
      if ((a.deviceIpns ?? "") !== (b.deviceIpns ?? "")) {
        return (a.deviceIpns ?? "").localeCompare(b.deviceIpns ?? "");
      }
      return a.sequence - b.sequence;
    });
  }

  async findEditBranches(
    vaultPath: string,
    deviceIpns?: string | null
  ): Promise<EditBranchEntry[]> {
    const pathKey = sanitizePathForRef(vaultPath);
    const cleanIpns = deviceIpns?.trim() || null;
    const editPrefix = cleanIpns ? `${cleanIpns}/${pathKey}` : pathKey;
    const editDir = joinPosix(".git/refs/heads", formatEditBranchName(editPrefix));
    const result: EditBranchEntry[] = [];

    for (const { seq, sha } of await this.readSequenceRefsInDir(editDir)) {
      const targetBranch = `${editPrefix}/${seq}`;
      result.push({
        editBranch: formatEditBranchName(targetBranch),
        targetBranch,
        seq,
        tipSha: sha,
        deviceIpns: cleanIpns,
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
    await this.storage.writeBinary(
      refPath,
      UTF8_ENCODER.encode(`${commitSha.trim().toLowerCase()}\n`)
    );
  }

  async deleteBranchRef(branchName: string): Promise<void> {
    const refPath = joinPosix(".git/refs/heads", branchName);
    await this.storage.remove(refPath);
  }

  async setEditPointer(
    vaultPath: string,
    branchName: string,
    commitSha: string,
    deviceIpns?: string | null
  ): Promise<void> {
    const targetEditBranch = formatEditBranchName(branchName);
    for (const existing of await this.findEditBranches(vaultPath, deviceIpns)) {
      if (existing.editBranch !== targetEditBranch) {
        await this.deleteBranchRef(existing.editBranch);
      }
    }
    await this.createBranchAt(targetEditBranch, commitSha);
  }

  async clearEditPointer(vaultPath: string, deviceIpns?: string | null): Promise<void> {
    for (const existing of await this.findEditBranches(vaultPath, deviceIpns)) {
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
