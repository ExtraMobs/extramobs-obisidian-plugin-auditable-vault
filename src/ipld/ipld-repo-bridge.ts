import type { CID } from "multiformats/cid";
import {
  decodeCarV1,
  encodeCarV1,
  EncryptedBlockError,
  type IBlockTransform,
  type IRootSigner,
  type IRootVerifier,
  type RepoResetState,
} from "extramobs-sync-chain";
import {
  EDIT_BRANCH_PREFIX,
  isDeviceIpnsSegment,
  parseAuditBranchName,
} from "../git/branch-naming";
import type { GitObjectStore } from "../git/git-object-store";
import type { GitRefStore } from "../git/git-ref-store";
import type { IBinaryStorageAdapter } from "../git/storage-adapter";
import { gitShaToCid } from "./git-cid";
import { GitIpldBlockstore } from "./git-ipld-blockstore";
import {
  isPeerActive,
  isResetNewer,
  mergePeerRecord,
  publishRepoRoot,
  readCurrentRootCid,
  readRepoRoot,
  repoRootRefsToShaMap,
  verifyRepoRootBytes,
  type RepoRootPeer,
} from "./repo-root";

export interface MergeRefsResult {
  created: string[];
  fastForwarded: string[];
  bifurcated: Array<{ remoteRef: string; createdBranch: string; tipSha: string }>;
  unchanged: string[];
}

export interface ImportCarResult {
  rootCid: CID;
  blocksImported: number;
  mergedRefs: MergeRefsResult;
  deletedPaths?: string[];
}

function parseEditPathKey(refName: string): string | null {
  if (!refName.startsWith(`refs/heads/${EDIT_BRANCH_PREFIX}`)) return null;
  const rest = refName.slice(`refs/heads/${EDIT_BRANCH_PREFIX}`.length);
  const slashIdx = rest.lastIndexOf("/");
  if (slashIdx <= 0) return null;
  return rest.slice(0, slashIdx);
}

/**
 * Ponte entre o motor Git em disco e o grafo IPLD (`git-raw` `0x78` + `dag-cbor` `RepoRoot`),
 * oferecendo exportação/importação CAR v1, gerenciamento de `peers[]`, assinatura híbrida
 * e merge seguro entre máquinas.
 */
export class IpldRepoBridge {
  private readonly blockstore: GitIpldBlockstore;
  private readonly peersByIpns = new Map<string, RepoRootPeer>();
  private readonly liveActivityByIpns = new Map<string, number>();
  private lastReset: RepoResetState | null = null;
  private auth: (IRootSigner & IRootVerifier) | null = null;
  /** Raiz em disco cifrada pela cadeia e ainda sem chave (app reaberto antes do desbloqueio). */
  private rootLocked = false;

  constructor(
    private readonly objects: GitObjectStore,
    private readonly refs: GitRefStore,
    private readonly storage: IBinaryStorageAdapter,
    blockTransform?: IBlockTransform,
    private readonly getDeviceIpns: () => string | null = () => null
  ) {
    this.blockstore = new GitIpldBlockstore(objects, storage, blockTransform);
  }

  getBlockstore(): GitIpldBlockstore {
    return this.blockstore;
  }

  getCommitCid(commitSha: string): CID {
    return gitShaToCid(commitSha);
  }

  setAuth(auth: (IRootSigner & IRootVerifier) | null): void {
    this.auth = auth;
  }

  setBlockTransform(transform: IBlockTransform): void {
    this.blockstore.setBlockTransform(transform);
  }

  getAuth(): (IRootSigner & IRootVerifier) | null {
    return this.auth;
  }

  registerPeer(peer: RepoRootPeer): void {
    if (!peer.ipnsKey) return;
    const prev = this.peersByIpns.get(peer.ipnsKey);
    this.peersByIpns.set(peer.ipnsKey, mergePeerRecord(prev, peer));
  }

  touchPeerActivity(ipnsKey: string, deviceName: string, now = Date.now()): boolean {
    const cleanIpns = ipnsKey.trim();
    if (!cleanIpns) return false;
    this.liveActivityByIpns.set(
      cleanIpns,
      Math.max(this.liveActivityByIpns.get(cleanIpns) ?? 0, now)
    );
    const prev = this.peersByIpns.get(cleanIpns);
    const wasActive = prev ? isPeerActive(prev) : false;
    const cleanName = deviceName.trim() || prev?.deviceName || cleanIpns.slice(0, 12);

    if (prev && wasActive && prev.deviceName === cleanName) {
      return false;
    }

    const merged = mergePeerRecord(prev, {
      ipnsKey: cleanIpns,
      deviceName: cleanName,
      addedAt: prev?.addedAt ?? now,
      ...(prev && !wasActive ? { lastActiveAt: now } : {}),
    });
    this.peersByIpns.set(cleanIpns, merged);
    return true;
  }

  removePeer(ipnsKey: string, removedAt = Date.now()): boolean {
    const cleanIpns = ipnsKey.trim();
    if (!cleanIpns) return false;
    const prev = this.peersByIpns.get(cleanIpns);
    if (prev && typeof prev.removedAt === "number" && prev.removedAt >= removedAt) {
      return false;
    }

    const updated: RepoRootPeer = prev
      ? {
          ...prev,
          removedAt: Math.max(prev.removedAt ?? 0, removedAt),
        }
      : {
          ipnsKey: cleanIpns,
          deviceName: cleanIpns.slice(0, 12),
          addedAt: removedAt,
          removedAt,
        };
    this.peersByIpns.set(cleanIpns, updated);
    return true;
  }

  mergePeers(remotePeers?: RepoRootPeer[]): void {
    if (!remotePeers) return;
    for (const peer of remotePeers) {
      this.registerPeer(peer);
    }
  }

  getAllPeerRecords(): RepoRootPeer[] {
    return Array.from(this.peersByIpns.values()).sort((a, b) =>
      a.ipnsKey.localeCompare(b.ipnsKey)
    );
  }

  getPeers(): RepoRootPeer[] {
    return this.getAllPeerRecords()
      .filter((p) => isPeerActive(p))
      .map((p) => {
        const liveTs = this.liveActivityByIpns.get(p.ipnsKey);
        if (!liveTs) return p;
        const baseTs = p.lastActiveAt ?? p.addedAt;
        return liveTs > baseTs ? { ...p, lastActiveAt: liveTs } : p;
      });
  }

  getPeerDisplayName(ipnsKey: string): string | null {
    return this.peersByIpns.get(ipnsKey)?.deviceName ?? null;
  }

  getLastReset(): RepoResetState | null {
    return this.lastReset;
  }

  setLastReset(reset: RepoResetState | null): void {
    if (!reset) {
      this.lastReset = null;
      return;
    }
    if (isResetNewer(reset, this.lastReset)) {
      this.lastReset = { ...reset };
    }
  }

  async hydratePeersFromCurrentRoot(): Promise<void> {
    let current: Awaited<ReturnType<typeof readRepoRoot>>;
    try {
      current = await readRepoRoot(this.blockstore, this.storage, undefined, this.getDeviceIpns());
    } catch (err) {
      if (!(err instanceof EncryptedBlockError)) throw err;
      this.rootLocked = true;
      return;
    }
    this.rootLocked = false;
    if (current?.root.peers) {
      this.mergePeers(current.root.peers);
    }
    if (current?.root.lastReset) {
      this.setLastReset(current.root.lastReset);
    }
  }

  /**
   * Verifica se o `RepoRoot` atual em disco possui assinatura híbrida e se ela confere com `verifier`.
   * Garante defesa em profundidade ao desbloquear uma cadeia existente mesmo sem `chainFingerprint` salvo.
   */
  async verifyCurrentSignedRoot(
    verifier: IRootVerifier
  ): Promise<{ hasSignedRoot: boolean; valid: boolean }> {
    const current = await readRepoRoot(this.blockstore, this.storage, undefined, this.getDeviceIpns());
    if (!current || !current.root.signature) {
      return { hasSignedRoot: false, valid: true };
    }
    const rawBytes = await this.blockstore.get(current.cid);
    const check = await verifyRepoRootBytes(rawBytes, verifier);
    return { hasSignedRoot: true, valid: check.ok };
  }

  async getRootCid(): Promise<CID | null> {
    return readCurrentRootCid(this.storage, this.getDeviceIpns());
  }

  async listHeadRefs(): Promise<Record<string, string>> {
    return this.refs.listAllHeadRefs();
  }

  async syncRoot(): Promise<CID> {
    if (this.rootLocked) {
      await this.hydratePeersFromCurrentRoot();
      // Ainda sem chave: mantém a raiz cifrada até o desbloqueio, senão a nova raiz perderia pares e reset
      const lockedCid = this.rootLocked ? await readCurrentRootCid(this.storage, this.getDeviceIpns()) : null;
      if (lockedCid) return lockedCid;
    }
    const [rawHead, allRefs] = await Promise.all([
      this.refs.readHeadTarget(),
      this.refs.listAllHeadRefs(),
    ]);
    const peers = this.getAllPeerRecords();
    const head = peers.length > 0 || this.auth ? "refs/heads/main" : rawHead;

    // Idempotência: se o RepoRoot atual em disco já reflete exatamente o mesmo HEAD, refs, peers e assinatura válida,
    // reutiliza o mesmo CID sem re-assinar (evita apagar o .cbor que peers remotos estão baixando).
    const existing = await readRepoRoot(this.blockstore, this.storage, undefined, this.getDeviceIpns());
    if (existing && existing.root.head === head) {
      const existingRefs = repoRootRefsToShaMap(existing.root);
      const refKeys = Object.keys(allRefs);
      const refsMatch =
        refKeys.length === Object.keys(existingRefs).length &&
        refKeys.every((k) => existingRefs[k] === allRefs[k]);

      const existingPeers = existing.root.peers ?? [];
      const peersMatch =
        peers.length === existingPeers.length &&
        peers.every((p, idx) => {
          const ep = existingPeers[idx];
          if (!ep) return false;
          return (
            p.ipnsKey === ep.ipnsKey &&
            p.deviceName === ep.deviceName &&
            p.addedAt === ep.addedAt &&
            (p.lastActiveAt ?? 0) === (ep.lastActiveAt ?? 0) &&
            (p.removedAt ?? 0) === (ep.removedAt ?? 0)
          );
        });

      const existingReset = existing.root.lastReset ?? null;
      const lastResetMatch =
        (this.lastReset === null && existingReset === null) ||
        (this.lastReset !== null &&
          existingReset !== null &&
          this.lastReset.resetId === existingReset.resetId &&
          this.lastReset.resetAt === existingReset.resetAt &&
          Boolean(this.lastReset.clearVault) === Boolean(existingReset.clearVault));

      if (refsMatch && peersMatch && lastResetMatch) {
        if (!this.auth && !existing.root.signature) {
          return existing.cid;
        }
        if (this.auth && existing.root.signature) {
          const check = await this.verifyCurrentSignedRoot(this.auth);
          if (check.hasSignedRoot && check.valid) {
            return existing.cid;
          }
        }
      }
    }

    return publishRepoRoot(this.blockstore, this.storage, head, allRefs, {
      peers,
      lastReset: this.lastReset,
      signer: this.auth,
      deviceIpns: this.getDeviceIpns(),
    });
  }

  async collectReachableCids(rootCid: CID): Promise<Set<string>> {
    const out = new Set<string>();
    for await (const block of this.blockstore.walkDag(rootCid)) {
      out.add(block.cid.toString());
    }
    return out;
  }

  /**
   * Exporta o repositório (ou apenas o delta excluindo `since` — CID ou conjunto de CIDs já conhecidos) no formato CAR v1.
   */
  async exportCar(since?: CID | Set<string> | null): Promise<Uint8Array> {
    const rootCid = (await this.getRootCid()) ?? (await this.syncRoot());
    const stopAt =
      since instanceof Set
        ? since
        : since
          ? await this.collectReachableCids(since)
          : undefined;
    const blocks: Array<{ cid: CID; bytes: Uint8Array }> = [];

    for await (const block of this.blockstore.walkDag(rootCid, stopAt)) {
      blocks.push(block);
    }

    return encodeCarV1([rootCid], blocks);
  }

  /**
   * Importa um pacote CAR v1 para o armazenamento único e faz merge seguro das refs e peers remotos.
   */
  async importCar(carBytes: Uint8Array): Promise<ImportCarResult> {
    const { roots, blocks } = decodeCarV1(carBytes);
    if (roots.length === 0) {
      throw new Error("Arquivo CAR v1 não possui CID raiz.");
    }

    let blocksImported = 0;
    for (const block of blocks) {
      const existed = await this.blockstore.has(block.cid);
      await this.blockstore.put(block.cid, block.bytes);
      if (!existed) {
        blocksImported++;
      }
    }

    const remoteRootCid = roots[0];
    return this.applyImportedRoot(remoteRootCid, blocksImported);
  }

  /**
   * Aplica um `RepoRoot` remoto cujos blocos já estejam no `GitIpldBlockstore`
   * (usado por `importCar` e pelo `SyncChainManager` após validação `Ed25519+ML-DSA-65`).
   */
  async applyImportedRoot(
    remoteRootCid: CID,
    blocksImported = 0
  ): Promise<ImportCarResult> {
    const loaded = await readRepoRoot(this.blockstore, this.storage, remoteRootCid);
    if (!loaded) {
      throw new Error(`Bloco RepoRoot não encontrado após importação: ${remoteRootCid.toString()}`);
    }

    this.mergePeers(loaded.root.peers);
    if (loaded.root.lastReset) {
      this.setLastReset(loaded.root.lastReset);
    }
    const hadLocalRefs = Object.keys(await this.refs.listAllHeadRefs()).length > 0;
    const remoteShaRefs = repoRootRefsToShaMap(loaded.root);
    const mergedRefs = await this.mergeRemoteRefs(remoteShaRefs);

    if (!hadLocalRefs && loaded.root.head.startsWith("refs/heads/")) {
      await this.refs.pointHeadToBranch(loaded.root.head.slice("refs/heads/".length));
    }

    const localRootCid = await this.syncRoot();
    return {
      rootCid: localRootCid,
      blocksImported,
      mergedRefs,
    };
  }

  /**
   * Mescla refs remotas preservando 100% do histórico local:
   * - fast-forward quando a ponta local é ancestral da remota
   * - bifurcação automática quando há divergência offline concorrente sem prefixo `<IPNS>/`
   * - isolamento limpo por namespace `<IPNS>/<pathKey>/<seq>` quando presente
   */
  async mergeRemoteRefs(remoteRefs: Record<string, string>): Promise<MergeRefsResult> {
    const localRefs = await this.refs.listAllHeadRefs();
    const result: MergeRefsResult = {
      created: [],
      fastForwarded: [],
      bifurcated: [],
      unchanged: [],
    };

    const existingEditPaths = new Set<string>();
    const activeLocalPathKeys = new Set<string>();
    const maxSeqByNamespacePath = new Map<string, number>();
    const localShasByNsKey = new Map<string, string[]>();
    const allLocalHeadShas: string[] = [];
    const deletedHeadShas: string[] = [];

    const recordNsSha = (nsKey: string, sha: string): void => {
      const list = localShasByNsKey.get(nsKey) ?? [];
      if (!list.includes(sha)) list.push(sha);
      localShasByNsKey.set(nsKey, list);
    };

    for (const [refName, sha] of Object.entries(localRefs)) {
      const editPath = parseEditPathKey(refName);
      if (editPath) existingEditPaths.add(editPath);

      if (!refName.startsWith("refs/heads/")) continue;
      const branch = refName.slice("refs/heads/".length);
      if (branch.startsWith(EDIT_BRANCH_PREFIX)) continue;

      if (!allLocalHeadShas.includes(sha)) {
        allLocalHeadShas.push(sha);
      }

      if (branch.startsWith("deleted-")) {
        if (!deletedHeadShas.includes(sha)) {
          deletedHeadShas.push(sha);
        }
        continue;
      }

      const parsed = parseAuditBranchName(branch);
      if (parsed) {
        const nsKey = parsed.deviceIpns ? `${parsed.deviceIpns}/${parsed.pathKey}` : parsed.pathKey;
        activeLocalPathKeys.add(nsKey);
        const prev = maxSeqByNamespacePath.get(nsKey) ?? 0;
        if (parsed.sequence > prev) maxSeqByNamespacePath.set(nsKey, parsed.sequence);
        recordNsSha(nsKey, sha);
      }
    }

    const isCoveredBy = async (remoteSha: string, tips: string[]): Promise<boolean> => {
      for (const localTip of tips) {
        if (localTip === remoteSha || (await this.objects.isAncestor(remoteSha, localTip))) {
          return true;
        }
      }
      return false;
    };

    for (const [refName, remoteSha] of Object.entries(remoteRefs)) {
      if (!refName.startsWith("refs/heads/")) continue;
      const branchName = refName.slice("refs/heads/".length);

      const editPath = parseEditPathKey(refName);
      if (editPath) {
        const localEditSha = localRefs[refName];
        if (!existingEditPaths.has(editPath)) {
          if (
            !activeLocalPathKeys.has(editPath) &&
            (await isCoveredBy(remoteSha, allLocalHeadShas))
          ) {
            result.unchanged.push(refName);
            continue;
          }
          await this.refs.createBranchAt(branchName, remoteSha);
          existingEditPaths.add(editPath);
          localRefs[refName] = remoteSha;
          result.created.push(refName);
        } else if (
          localEditSha &&
          localEditSha !== remoteSha &&
          (await this.objects.isAncestor(localEditSha, remoteSha))
        ) {
          await this.refs.createBranchAt(branchName, remoteSha);
          localRefs[refName] = remoteSha;
          result.fastForwarded.push(refName);
        } else {
          result.unchanged.push(refName);
        }
        continue;
      }

      const localSha = localRefs[refName];
      if (!localSha) {
        if (!branchName.startsWith("deleted-") && (await isCoveredBy(remoteSha, deletedHeadShas))) {
          result.unchanged.push(refName);
          continue;
        }
        await this.refs.createBranchAt(branchName, remoteSha);
        localRefs[refName] = remoteSha;
        if (!allLocalHeadShas.includes(remoteSha)) {
          allLocalHeadShas.push(remoteSha);
        }
        if (branchName.startsWith("deleted-") && !deletedHeadShas.includes(remoteSha)) {
          deletedHeadShas.push(remoteSha);
        }
        const parsed = parseAuditBranchName(branchName);
        if (parsed) {
          const nsKey = parsed.deviceIpns ? `${parsed.deviceIpns}/${parsed.pathKey}` : parsed.pathKey;
          if (!branchName.startsWith("deleted-")) {
            activeLocalPathKeys.add(nsKey);
          }
          const prev = maxSeqByNamespacePath.get(nsKey) ?? 0;
          if (parsed.sequence > prev) maxSeqByNamespacePath.set(nsKey, parsed.sequence);
          recordNsSha(nsKey, remoteSha);
        }
        result.created.push(refName);
        continue;
      }

      if (localSha === remoteSha) {
        result.unchanged.push(refName);
        continue;
      }

      if (await this.objects.isAncestor(localSha, remoteSha)) {
        await this.refs.createBranchAt(branchName, remoteSha);
        localRefs[refName] = remoteSha;
        const parsedFf = parseAuditBranchName(branchName);
        if (parsedFf) {
          const nsKey = parsedFf.deviceIpns
            ? `${parsedFf.deviceIpns}/${parsedFf.pathKey}`
            : parsedFf.pathKey;
          recordNsSha(nsKey, remoteSha);
        }
        result.fastForwarded.push(refName);
        continue;
      }

      if (await this.objects.isAncestor(remoteSha, localSha)) {
        result.unchanged.push(refName);
        continue;
      }

      const parsed = parseAuditBranchName(branchName);
      if (parsed) {
        const nsKey = parsed.deviceIpns ? `${parsed.deviceIpns}/${parsed.pathKey}` : parsed.pathKey;
        const existingNsShas = localShasByNsKey.get(nsKey) ?? [];
        let alreadyCovered = false;
        for (const existingSha of existingNsShas) {
          if (existingSha === remoteSha || (await this.objects.isAncestor(remoteSha, existingSha))) {
            alreadyCovered = true;
            break;
          }
        }
        if (alreadyCovered) {
          result.unchanged.push(refName);
          continue;
        }

        const nsMax = maxSeqByNamespacePath.get(nsKey) ?? parsed.sequence;
        const nextSeq = nsMax + 1;
        maxSeqByNamespacePath.set(nsKey, nextSeq);
        const bifurcatedBranch = `${nsKey}/${nextSeq}`;
        // Regra determinística: o maior SHA permanece na ref original e o outro vai para a bifurcação,
        // garantindo que ambos os peers produzam exatamente o mesmo mapa de refs e o mesmo ROOT_CID.
        if (remoteSha > localSha) {
          await this.refs.createBranchAt(bifurcatedBranch, localSha);
          await this.refs.createBranchAt(branchName, remoteSha);
          localRefs[refName] = remoteSha;
          localRefs[`refs/heads/${bifurcatedBranch}`] = localSha;
          recordNsSha(nsKey, remoteSha);
          result.bifurcated.push({
            remoteRef: refName,
            createdBranch: bifurcatedBranch,
            tipSha: localSha,
          });
        } else {
          await this.refs.createBranchAt(bifurcatedBranch, remoteSha);
          localRefs[`refs/heads/${bifurcatedBranch}`] = remoteSha;
          recordNsSha(nsKey, remoteSha);
          result.bifurcated.push({
            remoteRef: refName,
            createdBranch: bifurcatedBranch,
            tipSha: remoteSha,
          });
        }
      } else {
        result.unchanged.push(refName);
      }
    }

    return result;
  }
}

export { isDeviceIpnsSegment };
