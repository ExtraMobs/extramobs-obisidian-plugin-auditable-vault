import { AsyncSerialQueue } from "../core/async-queue";
import type { IBlockTransform } from "../crypto/block-transform";
import { IpldRepoBridge, type ImportCarResult, type MergeRefsResult } from "../ipld/ipld-repo-bridge";
import {
  EDIT_BRANCH_PREFIX,
  formatArchivedBranchName,
  formatBranchName,
  formatDeleteTimestamp,
  normalizeVaultPath,
  parseAuditBranchName,
} from "./branch-naming";
import { formatCommitMessage, parseCommitMessage } from "./commit-message";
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
  /** Identificador IPNS opcional do dispositivo atual para namespace `<IPNS>/<caminho>/<seq>`. */
  deviceIpns?: string | null;
  /** Pipeline opcional de transformação de blocos IPLD (extensível para criptografia). */
  blockTransform?: IBlockTransform;
}

export interface MaterializedVaultFile {
  vaultPath: string;
  content: string;
  branchName: string;
  commitSha: string;
  hasOtherDeviceVersions: boolean;
}

export interface FileSyncContext {
  filePath: string;
  branchName: string | null;
  branchCid: string | null;
  renameHistory: string[];
}

export interface MatchedFileBranch {
  filePath: string;
  branchName: string;
  tipSha: string;
  branchCid: string;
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
  private deviceIpns: string | null;
  private initialized = false;

  constructor(options: DiskGitEngineOptions) {
    this.storage = options.storage;
    this.authorName = options.authorName?.trim() || "Obsidian Audit";
    this.authorEmail = options.authorEmail?.trim() || "audit@obsidian.local";
    this.deviceIpns = options.deviceIpns?.trim() || null;
    this.objects = new GitObjectStore(options.storage);
    this.refs = new GitRefStore(options.storage);
    this.ipld = new IpldRepoBridge(
      this.objects,
      this.refs,
      options.storage,
      options.blockTransform
    );
  }

  getDeviceIpns(): string | null {
    return this.deviceIpns;
  }

  setDeviceIpns(deviceIpns: string | null): void {
    this.deviceIpns = deviceIpns?.trim() || null;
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
      await this.ipld.hydratePeersFromCurrentRoot();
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

  async applyImportedRoot(remoteRootCidString: string, blocksImported = 0): Promise<ImportCarResult> {
    return this.queue.enqueue(async () => {
      await this.ensureGitSkeleton();
      const { CID } = await import("multiformats/cid");
      const res = await this.ipld.applyImportedRoot(CID.parse(remoteRootCidString), blocksImported);
      const rebased = await this.autoRebaseConflictFreeBranchesInternal();
      if (rebased.length > 0) {
        const rootCid = await this.ipld.syncRoot();
        return { ...res, rootCid };
      }
      return res;
    });
  }

  async applyImportedBranchRef(branchName: string, tipSha: string): Promise<MergeRefsResult> {
    return this.queue.enqueue(async () => {
      await this.ensureGitSkeleton();
      const mergedRefs = await this.ipld.mergeRemoteRefs({
        [`refs/heads/${branchName}`]: tipSha,
      });
      await this.autoRebaseConflictFreeBranchesInternal();
      await this.ipld.syncRoot();
      return mergedRefs;
    });
  }

  async autoRebaseConflictFreeBranches(preferredDeviceIpns?: string | null): Promise<string[]> {
    return this.queue.enqueue(async () => {
      const rebased = await this.autoRebaseConflictFreeBranchesInternal(preferredDeviceIpns);
      if (rebased.length > 0) {
        await this.ipld.syncRoot();
      }
      return rebased;
    });
  }

  private async autoRebaseConflictFreeBranchesInternal(
    preferredDeviceIpns?: string | null
  ): Promise<string[]> {
    const localIpns = preferredDeviceIpns?.trim() || this.deviceIpns;
    const allRefs = await this.refs.listAllHeadRefs();

    type BranchEntry = {
      pathKey: string;
      deviceIpns: string | null;
      branchName: string;
      sha: string;
      seq: number;
    };

    const byPathKey = new Map<string, BranchEntry[]>();
    const editByBranch = new Map<string, string>();

    for (const [refName, sha] of Object.entries(allRefs)) {
      if (!refName.startsWith("refs/heads/")) continue;
      const branch = refName.slice("refs/heads/".length);
      if (branch.startsWith("deleted-")) continue;

      if (branch.startsWith(EDIT_BRANCH_PREFIX)) {
        editByBranch.set(branch.slice(EDIT_BRANCH_PREFIX.length), sha);
        continue;
      }

      const parsed = parseAuditBranchName(branch);
      if (!parsed) continue;
      const list = byPathKey.get(parsed.pathKey) ?? [];
      list.push({
        pathKey: parsed.pathKey,
        deviceIpns: parsed.deviceIpns,
        branchName: branch,
        sha,
        seq: parsed.sequence,
      });
      byPathKey.set(parsed.pathKey, list);
    }

    const rebased: string[] = [];

    for (const entries of byPathKey.values()) {
      // 1. Atualiza ponteiro edit_ se o tip da própria branch avançou sem conflito
      for (const entry of entries) {
        const editSha = editByBranch.get(entry.branchName);
        if (editSha && editSha !== entry.sha && (await this.objects.isAncestor(editSha, entry.sha))) {
          const resolved = await this.objects.readSingleMarkdownFileAtCommit(entry.sha);
          if (resolved) {
            await this.refs.setEditPointer(
              resolved.vaultPath,
              entry.branchName,
              entry.sha,
              entry.deviceIpns
            );
            editByBranch.set(entry.branchName, entry.sha);
          }
        }
      }

      if (!localIpns) continue;
      const localBranches = entries
        .filter((e) => e.deviceIpns === localIpns)
        .sort((a, b) => b.seq - a.seq);
      if (localBranches.length === 0) continue;

      const localBest = localBranches[0];
      const localEffectiveSha = editByBranch.get(localBest.branchName) ?? localBest.sha;

      let currentLocalSha = localEffectiveSha;
      let changed = false;

      // 2. Fast-forward quando a ponta remota é descendente direta da ponta local
      const ffCandidates: string[] = [];
      for (const entry of entries) {
        if (entry.deviceIpns === localIpns) continue;
        const remoteSha = editByBranch.get(entry.branchName) ?? entry.sha;
        if (remoteSha === currentLocalSha) continue;
        if (await this.objects.isAncestor(currentLocalSha, remoteSha)) {
          ffCandidates.push(remoteSha);
        }
      }

      if (ffCandidates.length > 0) {
        let targetSha = ffCandidates[0];
        for (let i = 1; i < ffCandidates.length; i++) {
          const cand = ffCandidates[i];
          if (cand !== targetSha && (await this.objects.isAncestor(targetSha, cand))) {
            targetSha = cand;
          }
        }
        await this.refs.createBranchAt(localBest.branchName, targetSha);
        const resolved = await this.objects.readSingleMarkdownFileAtCommit(targetSha);
        if (resolved) {
          await this.refs.setEditPointer(
            resolved.vaultPath,
            localBest.branchName,
            targetSha,
            localIpns
          );
        }
        currentLocalSha = targetSha;
        changed = true;
      }

      // 3. Merge automático de edições divergentes entre dispositivos (mantém a mais recente
      //    e cria commit de merge de 2 pais mesmo quando o conteúdo é idêntico)
      const divergentEntries: Array<{ branchName: string; sha: string; ts: number }> = [];
      for (const entry of entries) {
        if (entry.deviceIpns === localIpns) continue;
        const remoteSha = editByBranch.get(entry.branchName) ?? entry.sha;
        if (remoteSha === currentLocalSha) continue;
        const remoteIsDescendant = await this.objects.isAncestor(currentLocalSha, remoteSha);
        const localIsDescendant = await this.objects.isAncestor(remoteSha, currentLocalSha);
        if (!remoteIsDescendant && !localIsDescendant) {
          const ts = await this.objects.getCommitTimestampSec(remoteSha);
          divergentEntries.push({ branchName: entry.branchName, sha: remoteSha, ts });
        }
      }

      divergentEntries.sort((a, b) => {
        if (b.ts !== a.ts) return b.ts - a.ts;
        return b.sha.localeCompare(a.sha);
      });

      for (const remoteEntry of divergentEntries) {
        if (remoteEntry.sha === currentLocalSha) continue;
        if (await this.objects.isAncestor(remoteEntry.sha, currentLocalSha)) continue;

        // Se ambos já criaram um commit de merge simultaneamente para os mesmos pais,
        // converge deterministicamente para o maior SHA sem gerar um 3º merge commit.
        const remoteParents = await this.objects.getCommitParents(remoteEntry.sha);
        const localParents = await this.objects.getCommitParents(currentLocalSha);
        if (remoteParents.length >= 2 && localParents.length >= 2) {
          let allRemoteParentsKnown = true;
          for (const rp of remoteParents) {
            if (!(await this.objects.isAncestor(rp, currentLocalSha))) {
              allRemoteParentsKnown = false;
              break;
            }
          }
          if (allRemoteParentsKnown) {
            if (remoteEntry.sha > currentLocalSha) {
              await this.refs.createBranchAt(localBest.branchName, remoteEntry.sha);
              const resolvedWinner = await this.objects.readSingleMarkdownFileAtCommit(
                remoteEntry.sha
              );
              if (resolvedWinner) {
                await this.refs.setEditPointer(
                  resolvedWinner.vaultPath,
                  localBest.branchName,
                  remoteEntry.sha,
                  localIpns
                );
              }
              currentLocalSha = remoteEntry.sha;
              changed = true;
            }
            continue;
          }
        }

        const localTs = await this.objects.getCommitTimestampSec(currentLocalSha);
        const remoteWins =
          remoteEntry.ts > localTs ||
          (remoteEntry.ts === localTs && remoteEntry.sha > currentLocalSha);

        const resolvedLocal = await this.objects.readSingleMarkdownFileAtCommit(currentLocalSha);
        const resolvedRemote = await this.objects.readSingleMarkdownFileAtCommit(remoteEntry.sha);
        const winning = remoteWins
          ? (resolvedRemote ?? resolvedLocal)
          : (resolvedLocal ?? resolvedRemote);
        if (!winning) continue;

        const mergeSha = await this.createAndPointBranchCommit(
          normalizeVaultPath(winning.vaultPath),
          winning.content,
          formatCommitMessage("merge", "conflict_merged", remoteEntry.branchName),
          localBest.branchName,
          [currentLocalSha, remoteEntry.sha]
        );
        await this.refs.setEditPointer(
          winning.vaultPath,
          localBest.branchName,
          mergeSha,
          localIpns
        );
        currentLocalSha = mergeSha;
        changed = true;
      }

      if (changed) {
        rebased.push(localBest.branchName);
      }
    }

    return rebased;
  }

  async getFileSyncContext(vaultPath: string): Promise<FileSyncContext> {
    return this.queue.enqueue(async () => {
      const normalized = normalizeVaultPath(vaultPath);
      const editMatches = await this.refs.findEditBranches(normalized, this.deviceIpns);
      let branchName: string | null = null;
      let tipSha: string | null = null;

      if (editMatches.length > 0) {
        const latestEdit = editMatches[editMatches.length - 1];
        branchName = latestEdit.targetBranch;
        tipSha = latestEdit.tipSha;
      } else {
        const branches = await this.refs.listBranches(normalized, this.deviceIpns);
        if (branches.length > 0) {
          const topNs = branches[0].deviceIpns ?? null;
          const inTopNs = branches.filter((b) => (b.deviceIpns ?? null) === topNs);
          const best = inTopNs[inTopNs.length - 1];
          branchName = best.name;
          tipSha = best.tipSha;
        }
      }

      const renameHistory = new Set<string>();
      if (branchName) {
        const log = await this.getLogInternal(branchName, 50);
        for (const entry of log) {
          const parsed = parseCommitMessage(entry.message);
          if (
            parsed.group === "rename" &&
            parsed.detail === "note_renamed" &&
            parsed.context &&
            parsed.context.includes(" -> ")
          ) {
            const [oldRaw, newRaw] = parsed.context.split(" -> ");
            for (const rawPath of [oldRaw, newRaw]) {
              const p = rawPath ? normalizeVaultPath(rawPath.trim()) : "";
              if (p && p !== normalized) {
                renameHistory.add(p);
              }
            }
          }
        }
      }

      return {
        filePath: normalized,
        branchName,
        branchCid: tipSha ? this.ipld.getCommitCid(tipSha).toString() : null,
        renameHistory: Array.from(renameHistory),
      };
    });
  }

  async findBranchForFileRequest(
    filePath: string,
    renameHistory: string[] = []
  ): Promise<MatchedFileBranch | null> {
    return this.queue.enqueue(async () => {
      const candidates: string[] = [];
      const seen = new Set<string>();
      for (const raw of [filePath, ...renameHistory]) {
        const norm = normalizeVaultPath(raw);
        if (norm && !seen.has(norm)) {
          seen.add(norm);
          candidates.push(norm);
        }
      }

      const resolveCandidate = async (targetPath: string): Promise<MatchedFileBranch | null> => {
        const editMatches = await this.refs.findEditBranches(targetPath, this.deviceIpns);
        let branchName: string | null = null;
        let tipSha: string | null = null;

        if (editMatches.length > 0) {
          const latestEdit = editMatches[editMatches.length - 1];
          branchName = latestEdit.targetBranch;
          tipSha = latestEdit.tipSha;
        } else {
          const branches = await this.refs.listBranches(targetPath, this.deviceIpns);
          if (branches.length > 0) {
            const topNs = branches[0].deviceIpns ?? null;
            const inTopNs = branches.filter((b) => (b.deviceIpns ?? null) === topNs);
            const best = inTopNs[inTopNs.length - 1];
            branchName = best.name;
            tipSha = best.tipSha;
          }
        }

        if (!branchName || !tipSha) return null;
        const resolved = await this.objects.readSingleMarkdownFileAtCommit(tipSha);
        return {
          filePath: resolved?.vaultPath ?? targetPath,
          branchName,
          tipSha,
          branchCid: this.ipld.getCommitCid(tipSha).toString(),
        };
      };

      // Primeiro verifica se algum caminho solicitado foi renomeado/movido para uma branch mais recente
      const allRefs = await this.refs.listAllHeadRefs();
      for (const [refName, rawTipSha] of Object.entries(allRefs)) {
        if (!refName.startsWith("refs/heads/")) continue;
        const branch = refName.slice("refs/heads/".length);
        if (branch.startsWith("deleted-") || branch.startsWith(EDIT_BRANCH_PREFIX)) continue;
        const log = await this.getLogInternal(branch, 30);
        for (const entry of log) {
          const parsed = parseCommitMessage(entry.message);
          if (
            parsed.group === "rename" &&
            parsed.detail === "note_renamed" &&
            parsed.context &&
            parsed.context.includes(" -> ")
          ) {
            const [oldRaw, newRaw] = parsed.context.split(" -> ");
            const oldNorm = oldRaw ? normalizeVaultPath(oldRaw.trim()) : "";
            const newNorm = newRaw ? normalizeVaultPath(newRaw.trim()) : "";
            if ((oldNorm && seen.has(oldNorm)) || (newNorm && seen.has(newNorm))) {
              const targetPath = newNorm || oldNorm;
              const editSha = allRefs[`refs/heads/${EDIT_BRANCH_PREFIX}${branch}`];
              const tipSha = editSha ?? rawTipSha;
              const resolved = await this.objects.readSingleMarkdownFileAtCommit(tipSha);
              return {
                filePath: resolved?.vaultPath ?? targetPath,
                branchName: branch,
                tipSha,
                branchCid: this.ipld.getCommitCid(tipSha).toString(),
              };
            }
          }
        }
      }

      for (const cand of candidates) {
        const direct = await resolveCandidate(cand);
        if (direct) return direct;
      }

      return null;
    });
  }

  /**
   * Coleta o conteúdo atual das notas ativas (não deletadas) a partir do repositório Git,
   * priorizando o namespace do dispositivo atual (`preferredDeviceIpns ?? this.deviceIpns`),
   * e sinalizando quando a mesma nota possui versões em outros dispositivos da cadeia.
   */
  async collectActiveVaultFiles(preferredDeviceIpns?: string | null): Promise<MaterializedVaultFile[]> {
    return this.queue.enqueue(async () => {
      const localIpns = preferredDeviceIpns?.trim() || this.deviceIpns;
      const allRefs = await this.refs.listAllHeadRefs();

      type Candidate = {
        pathKey: string;
        deviceIpns: string | null;
        branchName: string;
        sha: string;
        seq: number;
      };

      const editByNsPath = new Map<string, { branchName: string; sha: string }>();
      const candidatesByPathKey = new Map<string, Candidate[]>();

      for (const [refName, sha] of Object.entries(allRefs)) {
        if (!refName.startsWith("refs/heads/")) continue;
        const branch = refName.slice("refs/heads/".length);
        if (branch.startsWith("deleted-")) continue;

        if (branch.startsWith(EDIT_BRANCH_PREFIX)) {
          const targetBranch = branch.slice(EDIT_BRANCH_PREFIX.length);
          const parsed = parseAuditBranchName(targetBranch);
          if (!parsed) continue;
          const nsKey = parsed.deviceIpns ? `${parsed.deviceIpns}/${parsed.pathKey}` : parsed.pathKey;
          editByNsPath.set(nsKey, { branchName: targetBranch, sha });
          continue;
        }

        const parsed = parseAuditBranchName(branch);
        if (!parsed) continue;
        const list = candidatesByPathKey.get(parsed.pathKey) ?? [];
        list.push({
          pathKey: parsed.pathKey,
          deviceIpns: parsed.deviceIpns,
          branchName: branch,
          sha,
          seq: parsed.sequence,
        });
        candidatesByPathKey.set(parsed.pathKey, list);
      }

      const rankOf = (ipns: string | null): number => {
        if (localIpns && ipns === localIpns) return 0;
        if (!ipns) return 1;
        return 2;
      };

      const files: MaterializedVaultFile[] = [];
      for (const list of candidatesByPathKey.values()) {
        list.sort((a, b) => {
          const ra = rankOf(a.deviceIpns);
          const rb = rankOf(b.deviceIpns);
          if (ra !== rb) return ra - rb;
          if ((a.deviceIpns ?? "") !== (b.deviceIpns ?? "")) {
            return (a.deviceIpns ?? "").localeCompare(b.deviceIpns ?? "");
          }
          return b.seq - a.seq;
        });

        const chosen = list[0];
        const nsKey = chosen.deviceIpns
          ? `${chosen.deviceIpns}/${chosen.pathKey}`
          : chosen.pathKey;
        const active = editByNsPath.get(nsKey);
        const branchName = active ? active.branchName : chosen.branchName;
        const commitSha = active ? active.sha : chosen.sha;
        const resolved = await this.objects.readSingleMarkdownFileAtCommit(commitSha);
        if (!resolved) continue;

        let hasOtherDeviceVersions = false;
        for (const other of list) {
          if ((other.deviceIpns ?? "") === (chosen.deviceIpns ?? "")) continue;
          const otherNsKey = other.deviceIpns
            ? `${other.deviceIpns}/${other.pathKey}`
            : other.pathKey;
          const otherSha = editByNsPath.get(otherNsKey)?.sha ?? other.sha;
          if (otherSha === commitSha) continue;
          const otherIsAncestor = await this.objects.isAncestor(otherSha, commitSha);
          const chosenIsAncestor = await this.objects.isAncestor(commitSha, otherSha);
          if (!otherIsAncestor && !chosenIsAncestor) {
            hasOtherDeviceVersions = true;
            break;
          }
        }

        files.push({
          vaultPath: resolved.vaultPath,
          content: resolved.content,
          branchName,
          commitSha,
          hasOtherDeviceVersions,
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
      const deviceBranches = await this.refs.listDeviceBranches(vaultPath, this.deviceIpns);

      let branchName: string;
      let parentSha: string | null = null;
      let bifurcated = false;

      if (deviceBranches.length === 0) {
        branchName = formatBranchName(vaultPath, 1, this.deviceIpns);
        if (fromCommitSha) {
          parentSha = fromCommitSha;
        } else {
          await this.refs.setOrphanHead(branchName);
        }
      } else if (fromCommitSha) {
        const matchingTip = deviceBranches.find((b) => b.tipSha === fromCommitSha);
        if (matchingTip) {
          branchName = matchingTip.name;
          parentSha = matchingTip.tipSha;
        } else {
          const nextSeq = Math.max(...deviceBranches.map((b) => b.sequence)) + 1;
          branchName = formatBranchName(vaultPath, nextSeq, this.deviceIpns);
          parentSha = fromCommitSha;
          bifurcated = true;
        }
      } else {
        const latest = deviceBranches[deviceBranches.length - 1];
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
      const oldBranches = await this.refs.listBranches(oldVaultPath, this.deviceIpns);
      const newDeviceBranches = await this.refs.listDeviceBranches(newVaultPath, this.deviceIpns);
      const nextSeq =
        newDeviceBranches.length === 0
          ? 1
          : Math.max(...newDeviceBranches.map((b) => b.sequence)) + 1;
      const branchName = formatBranchName(newVaultPath, nextSeq, this.deviceIpns);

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

      await this.refs.clearEditPointer(oldVaultPath, this.deviceIpns);
      await this.refs.setEditPointer(newVaultPath, branchName, commitSha, this.deviceIpns);
      await this.ipld.syncRoot();
      return { branchName, commitSha };
    });
  }

  async deleteFile(vaultPath: string): Promise<BranchCommitResult | null> {
    return this.queue.enqueue(async () => {
      const branches = await this.refs.listDeviceBranches(vaultPath, this.deviceIpns);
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
      await this.refs.clearEditPointer(vaultPath, this.deviceIpns);
      await this.ipld.syncRoot();
      return { branchName: archivedLatestName, commitSha };
    });
  }

  async listBranches(vaultPath: string): Promise<AuditBranch[]> {
    return this.queue.enqueue(() => this.refs.listBranches(vaultPath, this.deviceIpns));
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
      await this.refs.setEditPointer(vaultPath, branchName, commitSha, this.deviceIpns);
      await this.ipld.syncRoot();
    });
  }

  async getEditPointer(vaultPath: string): Promise<EditPointer | null> {
    return this.queue.enqueue(async () => {
      const matches = await this.refs.findEditBranches(vaultPath, this.deviceIpns);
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
