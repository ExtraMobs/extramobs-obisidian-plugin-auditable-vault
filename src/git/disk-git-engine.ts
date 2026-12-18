import {
  AsyncSerialQueue,
  HybridClock,
  UTF8_ENCODER,
  type IBlockTransform,
  type RepoResetState,
} from "extramobs-sync-chain";
import { IpldRepoBridge, type ImportCarResult, type MergeRefsResult } from "../ipld/ipld-repo-bridge";
import {
  compareDevicePriority,
  EDIT_BRANCH_PREFIX,
  formatArchivedBranchName,
  formatBranchName,
  formatDeleteTimestamp,
  normalizeVaultPath,
  parseAuditBranchName,
} from "./branch-naming";
import {
  type BranchReconcileResult,
  collectFileSyncContext,
  findMatchingBranchForFileRequest,
  type IBranchReconcileStrategy,
  TimestampMergeReconciler,
} from "./branch-reconciler";
import { formatCommitMessage } from "./commit-message";
import { GitObjectStore } from "./git-object-store";
import { GitRefStore } from "./git-ref-store";
import { joinPosix, type IBinaryStorageAdapter } from "./storage-adapter";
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
  /** Estratégia injetável de reconciliação/merge entre dispositivos. */
  reconciler?: IBranchReconcileStrategy;
  /** Relógio lógico híbrido compartilhado com a sincronização (horário dos commits). */
  clock?: HybridClock;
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
  private readonly reconciler: IBranchReconcileStrategy;
  // Sobe a cada aplicação de histórico remoto: avisa o editor que suas branches podem ter avançado
  private remoteApplyEpoch = 0;
  private authorName: string;
  private authorEmail: string;
  private deviceIpns: string | null;
  private initialized = false;
  private readonly clock: HybridClock;

  constructor(options: DiskGitEngineOptions) {
    this.clock = options.clock ?? new HybridClock();
    this.storage = options.storage;
    this.authorName = options.authorName?.trim() || "Obsidian Audit";
    this.authorEmail = options.authorEmail?.trim() || "audit@obsidian.local";
    this.deviceIpns = options.deviceIpns?.trim() || null;
    this.objects = new GitObjectStore(options.storage, this.clock);
    this.refs = new GitRefStore(options.storage);
    this.ipld = new IpldRepoBridge(
      this.objects,
      this.refs,
      options.storage,
      options.blockTransform,
      () => this.deviceIpns
    );
    this.reconciler = options.reconciler ?? new TimestampMergeReconciler();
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

  getClock(): HybridClock {
    return this.clock;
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
      // A limpeza de objetos soltos varre o repositório inteiro: quem inicializa chama `pruneUnreachableObjects()` em segundo plano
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

  /**
   * Apaga completamente o histórico Git e os blocos IPLD locais (.git/refs/heads, .git/objects, .git/ipld),
   * recriando um repositório vazio com novo `RepoRoot` e preservando `peers` e `auth` em memória.
   */
  async resetRepository(resetState?: RepoResetState | null): Promise<void> {
    return this.queue.enqueue(async () => {
      await this.removeTree(".git/refs/heads");
      await this.removeTree(".git/objects");
      await this.removeTree(".git/ipld");
      this.ipld.getBlockstore().clearRecentCborCache();
      await this.storage.writeBinary(".git/HEAD", UTF8_ENCODER.encode("ref: refs/heads/main\n"));
      this.initialized = false;
      await this.ensureGitSkeleton();
      if (resetState) {
        this.ipld.setLastReset(resetState);
      }
      await this.ipld.syncRoot();
      this.initialized = true;
    });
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
      const res = await this.ipld.importCar(carBytes);
      const reconciled = await this.autoRebaseConflictFreeBranchesInternal();
      if (reconciled.rebasedBranches.length > 0 || reconciled.deletedPaths.length > 0) {
        const rootCid = await this.ipld.syncRoot();
        return {
          ...res,
          rootCid,
          deletedPaths: reconciled.deletedPaths,
        };
      }
      return res;
    });
  }

  async applyImportedRoot(remoteRootCidString: string, blocksImported = 0): Promise<ImportCarResult> {
    return this.queue.enqueue(async () => {
      await this.ensureGitSkeleton();
      const { CID } = await import("multiformats/cid");
      const res = await this.ipld.applyImportedRoot(CID.parse(remoteRootCidString), blocksImported);
      const reconciled = await this.autoRebaseConflictFreeBranchesInternal();
      if (reconciled.rebasedBranches.length > 0 || reconciled.deletedPaths.length > 0) {
        const rootCid = await this.ipld.syncRoot();
        return {
          ...res,
          rootCid,
          deletedPaths: reconciled.deletedPaths,
        };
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
      const reconciled = await this.autoRebaseConflictFreeBranchesInternal(preferredDeviceIpns);
      if (reconciled.rebasedBranches.length > 0 || reconciled.deletedPaths.length > 0) {
        await this.ipld.syncRoot();
      }
      return reconciled.rebasedBranches;
    });
  }

  getRemoteApplyEpoch(): number {
    return this.remoteApplyEpoch;
  }

  async isAncestor(ancestorSha: string, descendantSha: string): Promise<boolean> {
    return this.queue.enqueue(() => this.objects.isAncestor(ancestorSha, descendantSha));
  }

  private async autoRebaseConflictFreeBranchesInternal(
    preferredDeviceIpns?: string | null
  ): Promise<BranchReconcileResult> {
    this.remoteApplyEpoch++;
    const localIpns = preferredDeviceIpns?.trim() || this.deviceIpns;
    const raw = await this.reconciler.reconcile({
      localIpns,
      objects: this.objects,
      refs: this.refs,
      createMergeCommit: ({ vaultPath, content, message, branchName, parentShas }) =>
        this.createAndPointBranchCommit(vaultPath, content, message, branchName, parentShas),
    });
    return Array.isArray(raw) ? { rebasedBranches: raw, deletedPaths: [] } : raw;
  }

  async getFileSyncContext(vaultPath: string): Promise<FileSyncContext> {
    return this.queue.enqueue(() =>
      collectFileSyncContext({
        vaultPath,
        deviceIpns: this.deviceIpns,
        refs: this.refs,
        getLog: (branchName, limit) => this.getLogInternal(branchName, limit),
        getCommitCid: (sha) => this.ipld.getCommitCid(sha),
      })
    );
  }

  async findBranchForFileRequest(
    filePath: string,
    renameHistory: string[] = []
  ): Promise<MatchedFileBranch | null> {
    return this.queue.enqueue(() =>
      findMatchingBranchForFileRequest({
        filePath,
        renameHistory,
        deviceIpns: this.deviceIpns,
        refs: this.refs,
        objects: this.objects,
        getLog: (branchName, limit) => this.getLogInternal(branchName, limit),
        getCommitCid: (sha) => this.ipld.getCommitCid(sha),
      })
    );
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

      const files: MaterializedVaultFile[] = [];
      for (const list of candidatesByPathKey.values()) {
        list.sort((a, b) => {
          const cmp = compareDevicePriority(a.deviceIpns, b.deviceIpns, localIpns);
          if (cmp !== 0) return cmp;
          return b.seq - a.seq;
        });

        const shaOf = (c: Candidate) =>
          editByNsPath.get(c.deviceIpns ? `${c.deviceIpns}/${c.pathKey}` : c.pathKey)?.sha ?? c.sha;
        // Prioridade de dispositivo desempata, mas uma versão que descende da escolhida é mais nova
        // (ex.: um aparelho-ponte repassou a chegada externa antes do histórico do autor original)
        let chosen = list[0];
        for (const other of list.slice(1)) {
          const otherSha = shaOf(other);
          if (otherSha !== shaOf(chosen) && (await this.objects.isAncestor(shaOf(chosen), otherSha))) {
            chosen = other;
          }
        }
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

  /**
   * Procura nas branches deste dispositivo um commit recente cuja nota tenha exatamente `content`
   * (mesma árvore Git). Reconhece chegadas por sincronizador externo que o histórico já conhece.
   */
  async findLocalCommitWithContent(
    vaultPath: string,
    content: string,
    depth = 50
  ): Promise<{ branchName: string; commitSha: string } | null> {
    return this.queue.enqueue(async () => {
      const blobSha = await this.objects.writeBlob(content);
      const treeSha = await this.objects.writeTreeForSingleFile(normalizeVaultPath(vaultPath), blobSha);
      const branches = await this.refs.listDeviceBranches(vaultPath, this.deviceIpns);
      for (const branch of [...branches].reverse()) {
        for (const commit of await this.objects.getLogFromTip(branch.tipSha, depth)) {
          if (commit.treeSha === treeSha) {
            return { branchName: branch.name, commitSha: commit.sha };
          }
        }
      }
      return null;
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
          await this.refs.pointHeadToBranch(branchName);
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

      const parentShas: string[] = [];
      for (let i = oldBranches.length - 1; i >= 0; i--) {
        const tipSha = oldBranches[i].tipSha;
        if (!parentShas.includes(tipSha)) {
          parentShas.push(tipSha);
        }
      }
      const normalizedOld = normalizeVaultPath(oldVaultPath);
      const normalizedNew = normalizeVaultPath(newVaultPath);

      const commitSha = await this.createAndPointBranchCommit(
        normalizedNew,
        content,
        formatCommitMessage("rename", "note_renamed", `${normalizedOld} -> ${normalizedNew}`),
        branchName,
        parentShas
      );

      for (const oldBranch of oldBranches) {
        await this.refs.deleteBranchRef(oldBranch.name);
        await this.refs.clearEditPointer(oldVaultPath, oldBranch.deviceIpns);
      }
      await this.refs.clearEditPointer(oldVaultPath, this.deviceIpns);
      await this.refs.setEditPointer(newVaultPath, branchName, commitSha, this.deviceIpns);
      await this.ipld.syncRoot();
      return { branchName, commitSha };
    });
  }

  async deleteFile(vaultPath: string): Promise<BranchCommitResult | null> {
    return this.queue.enqueue(async () => {
      const allBranches = await this.refs.listBranches(vaultPath, this.deviceIpns);
      if (allBranches.length === 0) return null;

      const localIpns = this.deviceIpns ?? null;
      const localBranches = allBranches.filter((b) => (b.deviceIpns ?? null) === localIpns);
      const remoteBranches = allBranches.filter((b) => (b.deviceIpns ?? null) !== localIpns);

      const latestLocal =
        localBranches.length > 0 ? localBranches[localBranches.length - 1] : null;
      const orderedBranches = latestLocal
        ? [latestLocal, ...allBranches.filter((b) => b.name !== latestLocal.name)]
        : allBranches;
      const parentShas: string[] = [];
      for (const b of orderedBranches) {
        if (!parentShas.includes(b.tipSha)) {
          parentShas.push(b.tipSha);
        }
      }

      const normalizedPath = normalizeVaultPath(vaultPath);
      const blobSha = await this.objects.writeBlob(`deleted: ${normalizedPath}\n`);
      const treeSha = await this.objects.writeTreeForSingleFile(".deleted", blobSha);
      const commitSha = await this.objects.writeCommit({
        treeSha,
        parentShas,
        authorName: this.authorName,
        authorEmail: this.authorEmail,
        message: formatCommitMessage("delete", "note_deleted", normalizedPath),
      });

      const ts = formatDeleteTimestamp();
      let archivedLatestName: string;

      if (localBranches.length > 0 && latestLocal) {
        for (const branch of localBranches) {
          const tipSha = branch.name === latestLocal.name ? commitSha : branch.tipSha;
          const archivedName = formatArchivedBranchName(branch.name, ts);
          await this.refs.createBranchAt(archivedName, tipSha);
          await this.refs.deleteBranchRef(branch.name);
        }
        archivedLatestName = formatArchivedBranchName(latestLocal.name, ts);
      } else {
        const baseLocalName = formatBranchName(vaultPath, 1, this.deviceIpns);
        archivedLatestName = formatArchivedBranchName(baseLocalName, ts);
        await this.refs.createBranchAt(archivedLatestName, commitSha);
      }

      for (const branch of remoteBranches) {
        await this.refs.deleteBranchRef(branch.name);
        await this.refs.clearEditPointer(vaultPath, branch.deviceIpns);
      }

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

  private async removeTree(dirPath: string): Promise<void> {
    if (!(await this.storage.exists(dirPath))) return;
    let listed;
    try {
      listed = await this.storage.list(dirPath);
    } catch {
      return;
    }
    for (const file of listed.files) {
      const filePath = file.startsWith(dirPath) ? file : joinPosix(dirPath, file);
      await this.storage.remove(filePath);
    }
    for (const folder of listed.folders) {
      const subPath = folder.startsWith(dirPath) ? folder : joinPosix(dirPath, folder);
      await this.removeTree(subPath);
    }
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
