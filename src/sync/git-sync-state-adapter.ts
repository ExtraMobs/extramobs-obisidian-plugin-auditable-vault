import type { CID } from "multiformats/cid";
import {
  HybridChainAuth,
  SyncChainManager,
  type EnvelopeCodecFactory,
  type IRootVerifier,
  type ISyncLogger,
  type ISyncStateAdapter,
  type ISyncTransport,
  type ItemSyncContext,
  type MatchedSyncItem,
  type RemoteRootInspection,
  type SyncChainEvents,
  type SyncPeerRecord,
} from "extramobs-sync-chain";
import { EDIT_BRANCH_PREFIX, parseAuditBranchName } from "../git/branch-naming";
import type { DiskGitEngine } from "../git/disk-git-engine";
import { cidToGitSha, gitShaToCid } from "../ipld/git-cid";
import type { ImportCarResult } from "../ipld/ipld-repo-bridge";
import {
  isPeerActive,
  isResetNewer,
  repoRootRefsToShaMap,
  verifyRepoRootBytes,
} from "../ipld/repo-root";

/**
 * Adaptador que conecta o `DiskGitEngine` / `IpldRepoBridge` do plugin Obsidian
 * à interface agnóstica `ISyncStateAdapter` do pacote `extramobs-sync-chain`.
 */
export class GitSyncStateAdapter implements ISyncStateAdapter<ImportCarResult> {
  constructor(
    private readonly engine: DiskGitEngine,
    private readonly getJoinedAt: () => number = () => 0
  ) {}

  async getRootCidString(): Promise<string | null> {
    return this.engine.getRootCidString();
  }

  async syncRoot(): Promise<string> {
    return (await this.engine.getIpldBridge().syncRoot()).toString();
  }

  async hasLocalData(): Promise<boolean> {
    const refs = await this.engine.getIpldBridge().listHeadRefs();
    if (Object.keys(refs).length > 0) return true;
    return this.engine.getIpldBridge().getLastReset() !== null;
  }

  setAuth(auth: HybridChainAuth | null): void {
    const bridge = this.engine.getIpldBridge();
    bridge.setAuth(auth);
    if (auth) {
      bridge.setBlockTransform(auth.createBlockTransform({ allowLegacyPlaintext: true }));
    }
  }

  async verifyCurrentSignedRoot(
    verifier: IRootVerifier
  ): Promise<{ hasSignedRoot: boolean; valid: boolean }> {
    const bridge = this.engine.getIpldBridge();
    if (verifier instanceof HybridChainAuth) {
      bridge.setBlockTransform(verifier.createBlockTransform({ allowLegacyPlaintext: true }));
    }
    try {
      return await bridge.verifyCurrentSignedRoot(verifier);
    } catch {
      return { hasSignedRoot: true, valid: false };
    }
  }

  getPeers(): SyncPeerRecord[] {
    return this.engine.getIpldBridge().getPeers();
  }

  registerPeer(peer: SyncPeerRecord): void {
    this.engine.getIpldBridge().registerPeer(peer);
  }

  touchPeerActivity(ipnsKey: string, deviceName: string, timestampMs: number): void {
    this.engine.getIpldBridge().touchPeerActivity(ipnsKey, deviceName, timestampMs);
  }

  removePeer(ipnsKey: string, removedAt: number): boolean {
    return this.engine.getIpldBridge().removePeer(ipnsKey, removedAt);
  }

  async inspectRemoteRoot(
    _remoteCid: CID,
    rootBytes: Uint8Array,
    verifier: IRootVerifier,
    localDeviceIpns: string,
    senderIpns?: string
  ): Promise<RemoteRootInspection> {
    const verification = await verifyRepoRootBytes(rootBytes, verifier);
    if (!verification.ok || !verification.root) {
      return {
        valid: false,
        reason: verification.reason ?? "Assinatura inválida.",
      };
    }

    const bridge = this.engine.getIpldBridge();
    const objects = this.engine.getObjectStore();
    const remoteReset = verification.root.lastReset ?? null;
    const localReset = bridge.getLastReset();

    // Época CRDT de reset: nunca ressuscita estado pré-reset e propaga resets mais novos
    if (isResetNewer(localReset, remoteReset)) {
      return {
        valid: true,
        remoteHasUpdates: false,
        localHasUpdatesForRemote: true,
      };
    }

    if (isResetNewer(remoteReset, localReset) && remoteReset) {
      if (remoteReset.resetAt >= this.getJoinedAt()) {
        return {
          valid: true,
          remoteHasUpdates: true,
          localHasUpdatesForRemote: false,
          pendingRemoteReset: remoteReset,
        };
      }
      // Reset anterior à entrada deste dispositivo na cadeia: só adota a época, nunca apaga notas/histórico locais
      bridge.setLastReset(remoteReset);
    }

    const remoteRefs = repoRootRefsToShaMap(verification.root);
    const localRefs = await bridge.listHeadRefs();
    const remotePeers = verification.root.peers ?? [];
    const localAllPeers = bridge.getAllPeerRecords();

    const localPeersByIpns = new Map(localAllPeers.map((p) => [p.ipnsKey, p]));
    let remoteHasUpdates = remotePeers.some((rp) => {
      const lp = localPeersByIpns.get(rp.ipnsKey);
      if (!lp) return true;
      if ((rp.removedAt ?? 0) > (lp.removedAt ?? 0)) return true;
      const rpActive = rp.lastActiveAt ?? rp.addedAt;
      const lpActive = lp.lastActiveAt ?? lp.addedAt;
      if (isPeerActive(rp) !== isPeerActive(lp) && rpActive > (lp.removedAt ?? 0)) return true;
      if (rp.deviceName !== lp.deviceName && rpActive >= lpActive) return true;
      return rpActive - lpActive >= 60_000;
    });
    if (senderIpns && !localPeersByIpns.has(senderIpns)) {
      remoteHasUpdates = true;
    }

    if (!remoteHasUpdates) {
      const localShasByNsKey = new Map<string, string[]>();
      const activeLocalPathKeys = new Set<string>();
      const allLocalHeadShas: string[] = [];
      const deletedHeadShas: string[] = [];

      for (const [refName, sha] of Object.entries(localRefs)) {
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
        if (!parsed) continue;
        const nsKey = parsed.deviceIpns ? `${parsed.deviceIpns}/${parsed.pathKey}` : parsed.pathKey;
        activeLocalPathKeys.add(nsKey);
        const list = localShasByNsKey.get(nsKey) ?? [];
        if (!list.includes(sha)) list.push(sha);
        localShasByNsKey.set(nsKey, list);
      }

      for (const [refName, remoteSha] of Object.entries(remoteRefs)) {
        const localSha = localRefs[refName];
        if (!localSha) {
          let alreadyAncestral = false;
          if (refName.startsWith("refs/heads/")) {
            const branch = refName.slice("refs/heads/".length);
            if (branch.startsWith(EDIT_BRANCH_PREFIX)) {
              const rest = branch.slice(EDIT_BRANCH_PREFIX.length);
              const slashIdx = rest.lastIndexOf("/");
              const editPath = slashIdx > 0 ? rest.slice(0, slashIdx) : "";
              if (!activeLocalPathKeys.has(editPath)) {
                for (const localTip of allLocalHeadShas) {
                  if (localTip === remoteSha || (await objects.isAncestor(remoteSha, localTip))) {
                    alreadyAncestral = true;
                    break;
                  }
                }
              }
            } else if (!branch.startsWith("deleted-")) {
              for (const delTip of deletedHeadShas) {
                if (delTip === remoteSha || (await objects.isAncestor(remoteSha, delTip))) {
                  alreadyAncestral = true;
                  break;
                }
              }
            }
          }
          if (!alreadyAncestral) {
            remoteHasUpdates = true;
            break;
          }
          continue;
        }
        if (localSha === remoteSha || (await objects.isAncestor(remoteSha, localSha))) {
          // Mesma ponta, mas com objeto faltando ou vazio no disco (gravação interrompida): busca de novo
          if (!(await bridge.getBlockstore().isComplete(gitShaToCid(localSha)))) {
            remoteHasUpdates = true;
            break;
          }
          continue;
        }
        let coveredInNs = false;
        if (refName.startsWith("refs/heads/")) {
          const branch = refName.slice("refs/heads/".length);
          if (!branch.startsWith(EDIT_BRANCH_PREFIX) && !branch.startsWith("deleted-")) {
            const parsed = parseAuditBranchName(branch);
            if (parsed) {
              const nsKey = parsed.deviceIpns ? `${parsed.deviceIpns}/${parsed.pathKey}` : parsed.pathKey;
              for (const candSha of localShasByNsKey.get(nsKey) ?? []) {
                if (candSha === remoteSha || (await objects.isAncestor(remoteSha, candSha))) {
                  coveredInNs = true;
                  break;
                }
              }
            }
          }
        }
        if (!coveredInNs) {
          remoteHasUpdates = true;
          break;
        }
      }
    }

    let localHasUpdatesForRemote = false;
    if (!remoteHasUpdates) {
      const remotePeersByIpns = new Map(remotePeers.map((p) => [p.ipnsKey, p]));
      const remoteHasUs = remotePeers.some(
        (p) => p.ipnsKey === localDeviceIpns && isPeerActive(p)
      );
      const localHasPeerDiff = localAllPeers.some((lp) => {
        const rp = remotePeersByIpns.get(lp.ipnsKey);
        return !rp || (lp.removedAt ?? 0) > (rp.removedAt ?? 0);
      });
      localHasUpdatesForRemote =
        !remoteHasUs ||
        localHasPeerDiff ||
        Object.keys(localRefs).some((refName) => remoteRefs[refName] !== localRefs[refName]);
    }

    return {
      valid: true,
      remoteHasUpdates,
      localHasUpdatesForRemote,
    };
  }

  isDagComplete(cid: CID): Promise<boolean> {
    return this.engine.getIpldBridge().getBlockstore().isComplete(cid);
  }

  async collectKnownCids(rootCid: CID): Promise<Set<string>> {
    // Raiz e pontas das refs, só se o histórico abaixo delas estiver completo: o peer remoto para nelas, então uma ponta com objeto
    // faltando ou vazio (gravação interrompida) fica de fora para o histórico dela ser reenviado
    const bridge = this.engine.getIpldBridge();
    const blockstore = bridge.getBlockstore();
    const known = new Set<string>();
    if (await blockstore.isComplete(rootCid)) known.add(rootCid.toString());
    for (const sha of new Set(Object.values(await bridge.listHeadRefs()))) {
      const tip = gitShaToCid(sha);
      if (await blockstore.isComplete(tip)) known.add(tip.toString());
    }
    return known;
  }

  async applyImportedRoot(remoteCidStr: string, blocksFetched: number): Promise<ImportCarResult> {
    return this.engine.applyImportedRoot(remoteCidStr, blocksFetched);
  }

  summarizeApplyResult(result: ImportCarResult): string {
    const { created, fastForwarded, bifurcated } = result.mergedRefs;
    const deletedCount = result.deletedPaths?.length ?? 0;
    return `criadas=${created.length}, ff=${fastForwarded.length}, bifurcadas=${bifurcated.length}, excluídas=${deletedCount}`;
  }

  async getItemSyncContext(itemPath: string): Promise<ItemSyncContext> {
    const ctx = await this.engine.getFileSyncContext(itemPath);
    return {
      itemPath: ctx.filePath,
      branchCid: ctx.branchCid,
      renameHistory: ctx.renameHistory,
    };
  }

  async findItemForSyncRequest(
    itemPath: string,
    renameHistory: string[]
  ): Promise<MatchedSyncItem | null> {
    const match = await this.engine.findBranchForFileRequest(itemPath, renameHistory);
    if (!match) return null;
    return {
      itemPath: match.filePath,
      branchName: match.branchName,
      branchCid: match.branchCid,
    };
  }

  async applyImportedItem(branchName: string, branchCid: CID): Promise<void> {
    const tipSha = cidToGitSha(branchCid);
    if (!tipSha) return;
    await this.engine.applyImportedBranchRef(branchName, tipSha);
  }
}

export function createGitSyncChainManager(
  engine: DiskGitEngine,
  transport: ISyncTransport,
  events: SyncChainEvents<ImportCarResult> = {},
  options?: {
    createEnvelopeCodec?: EnvelopeCodecFactory;
    logger?: ISyncLogger;
    getJoinedAt?: () => number;
  }
): SyncChainManager<ImportCarResult> {
  return new SyncChainManager<ImportCarResult>(
    new GitSyncStateAdapter(engine, options?.getJoinedAt),
    transport,
    events,
    { ...options, clock: engine.getClock() }
  );
}
