import type { CID } from "multiformats/cid";
import { EDIT_BRANCH_PREFIX } from "../git/branch-naming";
import type { GitObjectStore } from "../git/git-object-store";
import type { GitRefStore } from "../git/git-ref-store";
import type { IBinaryStorageAdapter } from "../git/storage-adapter";
import { decodeCarV1, encodeCarV1 } from "./car-codec";
import { gitShaToCid } from "./git-cid";
import { GitIpldBlockstore } from "./git-ipld-blockstore";
import {
  publishRepoRoot,
  readCurrentRootCid,
  readRepoRoot,
  repoRootRefsToShaMap,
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
}

function parseBranchPathAndSeq(refName: string): { pathKey: string; seq: number } | null {
  if (!refName.startsWith("refs/heads/")) return null;
  const branch = refName.slice("refs/heads/".length);
  if (branch.startsWith(EDIT_BRANCH_PREFIX) || branch.startsWith("deleted-")) {
    return null;
  }
  const slashIdx = branch.lastIndexOf("/");
  if (slashIdx <= 0) return null;
  const seqStr = branch.slice(slashIdx + 1);
  if (!/^\d+$/.test(seqStr)) return null;
  return {
    pathKey: branch.slice(0, slashIdx),
    seq: Number.parseInt(seqStr, 10),
  };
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
 * oferecendo exportação/importação CAR v1 (full e delta) e merge seguro entre máquinas.
 */
export class IpldRepoBridge {
  private readonly blockstore: GitIpldBlockstore;

  constructor(
    private readonly objects: GitObjectStore,
    private readonly refs: GitRefStore,
    private readonly storage: IBinaryStorageAdapter
  ) {
    this.blockstore = new GitIpldBlockstore(objects, storage);
  }

  getBlockstore(): GitIpldBlockstore {
    return this.blockstore;
  }

  getCommitCid(commitSha: string): CID {
    return gitShaToCid(commitSha);
  }

  async getRootCid(): Promise<CID | null> {
    return readCurrentRootCid(this.storage);
  }

  async syncRoot(): Promise<CID> {
    const [head, allRefs] = await Promise.all([
      this.refs.readHeadTarget(),
      this.refs.listAllHeadRefs(),
    ]);
    return publishRepoRoot(this.blockstore, this.storage, head, allRefs);
  }

  async collectReachableCids(rootCid: CID): Promise<Set<string>> {
    const out = new Set<string>();
    for await (const block of this.blockstore.walkDag(rootCid)) {
      out.add(block.cid.toString());
    }
    return out;
  }

  async diffMissingCids(targetRootCid: CID, knownCids: Set<string>): Promise<CID[]> {
    const missing: CID[] = [];
    for await (const block of this.blockstore.walkDag(targetRootCid, knownCids)) {
      missing.push(block.cid);
    }
    return missing;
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
   * Importa um pacote CAR v1 para o armazenamento único e faz merge seguro das refs remotas.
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
    const loaded = await readRepoRoot(this.blockstore, this.storage, remoteRootCid);
    if (!loaded) {
      throw new Error(`Bloco RepoRoot não encontrado após importação: ${remoteRootCid.toString()}`);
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
   * - bifurcação automática `<pathKey>/<nextSeq>` quando há divergência offline concorrente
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
    const maxSeqByPath = new Map<string, number>();

    for (const refName of Object.keys(localRefs)) {
      const editPath = parseEditPathKey(refName);
      if (editPath) existingEditPaths.add(editPath);

      const parsed = parseBranchPathAndSeq(refName);
      if (parsed) {
        const prev = maxSeqByPath.get(parsed.pathKey) ?? 0;
        if (parsed.seq > prev) maxSeqByPath.set(parsed.pathKey, parsed.seq);
      }
    }

    for (const [refName, remoteSha] of Object.entries(remoteRefs)) {
      if (!refName.startsWith("refs/heads/")) continue;
      const branchName = refName.slice("refs/heads/".length);

      const editPath = parseEditPathKey(refName);
      if (editPath) {
        const localEditSha = localRefs[refName];
        if (!existingEditPaths.has(editPath)) {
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
        await this.refs.createBranchAt(branchName, remoteSha);
        localRefs[refName] = remoteSha;
        const parsed = parseBranchPathAndSeq(refName);
        if (parsed) {
          const prev = maxSeqByPath.get(parsed.pathKey) ?? 0;
          if (parsed.seq > prev) maxSeqByPath.set(parsed.pathKey, parsed.seq);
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
        result.fastForwarded.push(refName);
        continue;
      }

      if (await this.objects.isAncestor(remoteSha, localSha)) {
        result.unchanged.push(refName);
        continue;
      }

      const parsed = parseBranchPathAndSeq(refName);
      if (parsed) {
        const nextSeq = (maxSeqByPath.get(parsed.pathKey) ?? parsed.seq) + 1;
        maxSeqByPath.set(parsed.pathKey, nextSeq);
        const bifurcatedBranch = `${parsed.pathKey}/${nextSeq}`;
        await this.refs.createBranchAt(bifurcatedBranch, remoteSha);
        localRefs[`refs/heads/${bifurcatedBranch}`] = remoteSha;
        result.bifurcated.push({
          remoteRef: refName,
          createdBranch: bifurcatedBranch,
          tipSha: remoteSha,
        });
      } else {
        result.unchanged.push(refName);
      }
    }

    return result;
  }
}
