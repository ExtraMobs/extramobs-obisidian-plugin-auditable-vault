import type { CID } from "multiformats/cid";
import {
  EDIT_BRANCH_PREFIX,
  normalizeVaultPath,
  parseAuditBranchName,
} from "./branch-naming";
import { formatCommitMessage, parseRenameTransition } from "./commit-message";
import type { GitObjectStore } from "./git-object-store";
import type { GitRefStore } from "./git-ref-store";
import type { AuditCommit } from "./types";

export interface BranchReconcileContext {
  localIpns: string | null;
  objects: GitObjectStore;
  refs: GitRefStore;
  createMergeCommit: (params: {
    vaultPath: string;
    content: string;
    message: string;
    branchName: string;
    parentShas: string[];
  }) => Promise<string>;
}

/**
 * Estratégia extensível de reconciliação de branches entre dispositivos (OCP / DIP).
 * Permite substituir ou compor políticas de rebase/merge sem alterar o `DiskGitEngine`.
 */
export interface IBranchReconcileStrategy {
  reconcile(ctx: BranchReconcileContext): Promise<string[]>;
}

/**
 * Estratégia padrão:
 * 1. Avança ponteiros `edit_` defasados sem conflito;
 * 2. Faz fast-forward (rebase linear) quando a ponta remota é descendente direta da local;
 * 3. Cria commit de merge de 2 pais para edições divergentes mantendo a edição com maior timestamp Git
 *    (com desempate determinístico por SHA e convergência idempotente quando ambos mesclam simultaneamente).
 */
export class TimestampMergeReconciler implements IBranchReconcileStrategy {
  async reconcile(ctx: BranchReconcileContext): Promise<string[]> {
    const { localIpns, objects, refs, createMergeCommit } = ctx;
    const allRefs = await refs.listAllHeadRefs();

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
      for (const entry of entries) {
        const editSha = editByBranch.get(entry.branchName);
        if (editSha && editSha !== entry.sha && (await objects.isAncestor(editSha, entry.sha))) {
          const resolved = await objects.readSingleMarkdownFileAtCommit(entry.sha);
          if (resolved) {
            await refs.setEditPointer(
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
      let currentLocalSha = editByBranch.get(localBest.branchName) ?? localBest.sha;
      let changed = false;

      const ffCandidates: string[] = [];
      for (const entry of entries) {
        if (entry.deviceIpns === localIpns) continue;
        const remoteSha = editByBranch.get(entry.branchName) ?? entry.sha;
        if (remoteSha === currentLocalSha) continue;
        if (await objects.isAncestor(currentLocalSha, remoteSha)) {
          ffCandidates.push(remoteSha);
        }
      }

      if (ffCandidates.length > 0) {
        let targetSha = ffCandidates[0];
        for (let i = 1; i < ffCandidates.length; i++) {
          const cand = ffCandidates[i];
          if (cand !== targetSha && (await objects.isAncestor(targetSha, cand))) {
            targetSha = cand;
          }
        }
        await refs.createBranchAt(localBest.branchName, targetSha);
        const resolved = await objects.readSingleMarkdownFileAtCommit(targetSha);
        if (resolved) {
          await refs.setEditPointer(resolved.vaultPath, localBest.branchName, targetSha, localIpns);
        }
        currentLocalSha = targetSha;
        changed = true;
      }

      const divergentEntries: Array<{ branchName: string; sha: string; ts: number }> = [];
      for (const entry of entries) {
        if (entry.deviceIpns === localIpns) continue;
        const remoteSha = editByBranch.get(entry.branchName) ?? entry.sha;
        if (remoteSha === currentLocalSha) continue;
        const remoteIsDescendant = await objects.isAncestor(currentLocalSha, remoteSha);
        const localIsDescendant = await objects.isAncestor(remoteSha, currentLocalSha);
        if (!remoteIsDescendant && !localIsDescendant) {
          const ts = await objects.getCommitTimestampSec(remoteSha);
          divergentEntries.push({ branchName: entry.branchName, sha: remoteSha, ts });
        }
      }

      divergentEntries.sort((a, b) => {
        if (b.ts !== a.ts) return b.ts - a.ts;
        return b.sha.localeCompare(a.sha);
      });

      for (const remoteEntry of divergentEntries) {
        if (remoteEntry.sha === currentLocalSha) continue;
        if (await objects.isAncestor(remoteEntry.sha, currentLocalSha)) continue;

        const remoteParents = await objects.getCommitParents(remoteEntry.sha);
        const localParents = await objects.getCommitParents(currentLocalSha);
        if (remoteParents.length >= 2 && localParents.length >= 2) {
          let allRemoteParentsKnown = true;
          for (const rp of remoteParents) {
            if (!(await objects.isAncestor(rp, currentLocalSha))) {
              allRemoteParentsKnown = false;
              break;
            }
          }
          if (allRemoteParentsKnown) {
            if (remoteEntry.sha > currentLocalSha) {
              await refs.createBranchAt(localBest.branchName, remoteEntry.sha);
              const resolvedWinner = await objects.readSingleMarkdownFileAtCommit(remoteEntry.sha);
              if (resolvedWinner) {
                await refs.setEditPointer(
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

        const localTs = await objects.getCommitTimestampSec(currentLocalSha);
        const remoteWins =
          remoteEntry.ts > localTs ||
          (remoteEntry.ts === localTs && remoteEntry.sha > currentLocalSha);

        const resolvedLocal = await objects.readSingleMarkdownFileAtCommit(currentLocalSha);
        const resolvedRemote = await objects.readSingleMarkdownFileAtCommit(remoteEntry.sha);
        const winning = remoteWins
          ? (resolvedRemote ?? resolvedLocal)
          : (resolvedLocal ?? resolvedRemote);
        if (!winning) continue;

        const mergeSha = await createMergeCommit({
          vaultPath: normalizeVaultPath(winning.vaultPath),
          content: winning.content,
          message: formatCommitMessage("merge", "conflict_merged", remoteEntry.branchName),
          branchName: localBest.branchName,
          parentShas: [currentLocalSha, remoteEntry.sha],
        });
        await refs.setEditPointer(winning.vaultPath, localBest.branchName, mergeSha, localIpns);
        currentLocalSha = mergeSha;
        changed = true;
      }

      if (changed) {
        rebased.push(localBest.branchName);
      }
    }

    return rebased;
  }
}

export async function collectFileSyncContext(params: {
  vaultPath: string;
  deviceIpns: string | null;
  refs: GitRefStore;
  getLog: (branchName: string, limit: number) => Promise<AuditCommit[]>;
  getCommitCid: (sha: string) => CID;
}): Promise<{
  filePath: string;
  branchName: string | null;
  branchCid: string | null;
  renameHistory: string[];
}> {
  const normalized = normalizeVaultPath(params.vaultPath);
  const editMatches = await params.refs.findEditBranches(normalized, params.deviceIpns);
  let branchName: string | null = null;
  let tipSha: string | null = null;

  if (editMatches.length > 0) {
    const latestEdit = editMatches[editMatches.length - 1];
    branchName = latestEdit.targetBranch;
    tipSha = latestEdit.tipSha;
  } else {
    const branches = await params.refs.listBranches(normalized, params.deviceIpns);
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
    const log = await params.getLog(branchName, 50);
    for (const entry of log) {
      const transition = parseRenameTransition(entry.message);
      if (!transition) continue;
      for (const rawPath of [transition.oldPath, transition.newPath]) {
        const p = normalizeVaultPath(rawPath);
        if (p && p !== normalized) {
          renameHistory.add(p);
        }
      }
    }
  }

  return {
    filePath: normalized,
    branchName,
    branchCid: tipSha ? params.getCommitCid(tipSha).toString() : null,
    renameHistory: Array.from(renameHistory),
  };
}

export async function findMatchingBranchForFileRequest(params: {
  filePath: string;
  renameHistory: string[];
  deviceIpns: string | null;
  refs: GitRefStore;
  objects: GitObjectStore;
  getLog: (branchName: string, limit: number) => Promise<AuditCommit[]>;
  getCommitCid: (sha: string) => CID;
}): Promise<{
  filePath: string;
  branchName: string;
  tipSha: string;
  branchCid: string;
} | null> {
  const candidates: string[] = [];
  const seen = new Set<string>();
  for (const raw of [params.filePath, ...params.renameHistory]) {
    const norm = normalizeVaultPath(raw);
    if (norm && !seen.has(norm)) {
      seen.add(norm);
      candidates.push(norm);
    }
  }

  const allRefs = await params.refs.listAllHeadRefs();
  for (const [refName, rawTipSha] of Object.entries(allRefs)) {
    if (!refName.startsWith("refs/heads/")) continue;
    const branch = refName.slice("refs/heads/".length);
    if (branch.startsWith("deleted-") || branch.startsWith(EDIT_BRANCH_PREFIX)) continue;
    const log = await params.getLog(branch, 30);
    for (const entry of log) {
      const transition = parseRenameTransition(entry.message);
      if (!transition) continue;
      const oldNorm = normalizeVaultPath(transition.oldPath);
      const newNorm = normalizeVaultPath(transition.newPath);
      if ((oldNorm && seen.has(oldNorm)) || (newNorm && seen.has(newNorm))) {
        const targetPath = newNorm || oldNorm;
        const editSha = allRefs[`refs/heads/${EDIT_BRANCH_PREFIX}${branch}`];
        const tipSha = editSha ?? rawTipSha;
        const resolved = await params.objects.readSingleMarkdownFileAtCommit(tipSha);
        return {
          filePath: resolved?.vaultPath ?? targetPath,
          branchName: branch,
          tipSha,
          branchCid: params.getCommitCid(tipSha).toString(),
        };
      }
    }
  }

  for (const targetPath of candidates) {
    const editMatches = await params.refs.findEditBranches(targetPath, params.deviceIpns);
    let branchName: string | null = null;
    let tipSha: string | null = null;

    if (editMatches.length > 0) {
      const latestEdit = editMatches[editMatches.length - 1];
      branchName = latestEdit.targetBranch;
      tipSha = latestEdit.tipSha;
    } else {
      const branches = await params.refs.listBranches(targetPath, params.deviceIpns);
      if (branches.length > 0) {
        const topNs = branches[0].deviceIpns ?? null;
        const inTopNs = branches.filter((b) => (b.deviceIpns ?? null) === topNs);
        const best = inTopNs[inTopNs.length - 1];
        branchName = best.name;
        tipSha = best.tipSha;
      }
    }

    if (branchName && tipSha) {
      const resolved = await params.objects.readSingleMarkdownFileAtCommit(tipSha);
      return {
        filePath: resolved?.vaultPath ?? targetPath,
        branchName,
        tipSha,
        branchCid: params.getCommitCid(tipSha).toString(),
      };
    }
  }

  return null;
}
