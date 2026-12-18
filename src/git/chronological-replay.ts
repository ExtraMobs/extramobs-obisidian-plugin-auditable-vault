import {
  EDIT_BRANCH_PREFIX,
  formatBranchName,
  normalizeVaultPath,
  parseAuditBranchName,
  sanitizePathForRef,
} from "./branch-naming";
import { formatCommitMessage, parseCommitMessage, parseRenameTransition } from "./commit-message";
import type { GitObjectStore } from "./git-object-store";
import type { GitRefStore } from "./git-ref-store";

const DELETED_PREFIX_RE = /^deleted-\d{8}-\d{6}-/;
const MAX_COMMITS_PER_REF = 200;
const MAX_ANCESTOR_DEPTH = 200;

export interface ReplayContext {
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

export interface ReplayResult {
  rebasedBranches: string[];
  deletedPaths: string[];
  /** Caminhos (`pathKey`) que têm renomeação ou exclusão no histórico. */
  historyOpPathKeys: string[];
}

interface ActiveBranchRef {
  pathKey: string;
  deviceIpns: string | null;
  branchName: string;
  sha: string;
}

type CommitOperation =
  | {
      sha: string;
      ts: number;
      parentShas: string[];
      kind: "write";
      pathKey: string;
      vaultPath: string;
    }
  | {
      sha: string;
      ts: number;
      parentShas: string[];
      kind: "delete";
      pathKey: string;
      vaultPath: string;
    }
  | {
      sha: string;
      ts: number;
      parentShas: string[];
      kind: "rename";
      oldPathKey: string;
      oldVaultPath: string;
      newPathKey: string;
      newVaultPath: string;
    };

interface VirtualEntry {
  pathKey: string;
  vaultPath: string;
  tipSha: string;
  ts: number;
  alive: boolean;
  renamedToPathKey?: string;
  renamedToVaultPath?: string;
  renameSha?: string;
}

interface PendingCrossMerge {
  targetPathKey: string;
  targetSha: string;
  targetVaultPath: string;
  sourceSha: string;
}

async function collectAncestors(
  objects: GitObjectStore,
  startSha: string
): Promise<Set<string>> {
  const visited = new Set<string>();
  const queue = [startSha.trim().toLowerCase()];
  while (queue.length > 0 && visited.size < MAX_ANCESTOR_DEPTH) {
    const cur = queue.pop()!;
    if (visited.has(cur)) continue;
    visited.add(cur);
    for (const parent of await objects.getCommitParents(cur)) {
      if (!visited.has(parent)) queue.push(parent);
    }
  }
  return visited;
}

async function hasCommonAncestor(
  objects: GitObjectStore,
  shaA: string,
  shaB: string
): Promise<boolean> {
  const ancestorsA = await collectAncestors(objects, shaA);
  const queue = [shaB.trim().toLowerCase()];
  const visitedB = new Set<string>();
  while (queue.length > 0 && visitedB.size < MAX_ANCESTOR_DEPTH) {
    const cur = queue.pop()!;
    if (ancestorsA.has(cur)) return true;
    if (visitedB.has(cur)) continue;
    visitedB.add(cur);
    for (const parent of await objects.getCommitParents(cur)) {
      if (!visitedB.has(parent)) queue.push(parent);
    }
  }
  return false;
}

/**
 * Fase 2 da reconciliação:
 * Percorre o DAG de commits por hash, ordena topologicamente e cronologicamente
 * `(causalidade DAG -> timestamp Git -> SHA)` e executa `write`, `rename` e `delete`
 * em ordem determinística para conciliar exclusões, renomeações e colisões cruzadas.
 */
export async function replayChronologicalOperations(
  ctx: ReplayContext
): Promise<ReplayResult> {
  const { objects, refs, createMergeCommit } = ctx;
  const allRefs = await refs.listAllHeadRefs();

  const activeBranches: ActiveBranchRef[] = [];
  const activeByPathKey = new Map<string, ActiveBranchRef[]>();
  const editByBranch = new Map<string, string>();
  const refRoots: Array<{ sha: string; defaultPathKey: string; defaultVaultPath: string }> = [];

  for (const [refName, sha] of Object.entries(allRefs)) {
    if (!refName.startsWith("refs/heads/")) continue;
    const branch = refName.slice("refs/heads/".length);
    if (branch.startsWith(EDIT_BRANCH_PREFIX)) {
      editByBranch.set(branch.slice(EDIT_BRANCH_PREFIX.length), sha);
      continue;
    }

    const isDeleted = branch.startsWith("deleted-");
    const cleanBranch = isDeleted ? branch.replace(DELETED_PREFIX_RE, "") : branch;
    const parsed = parseAuditBranchName(cleanBranch);
    if (!parsed) continue;

    refRoots.push({
      sha,
      defaultPathKey: parsed.pathKey,
      defaultVaultPath: parsed.pathKey,
    });

    if (!isDeleted) {
      const entry: ActiveBranchRef = {
        pathKey: parsed.pathKey,
        deviceIpns: parsed.deviceIpns,
        branchName: branch,
        sha,
      };
      activeBranches.push(entry);
      const list = activeByPathKey.get(parsed.pathKey) ?? [];
      list.push(entry);
      activeByPathKey.set(parsed.pathKey, list);
    }
  }

  // 1. Coleta todos os commits alcançáveis por hash (BFS sobre parentShas)
  const commitsBySha = new Map<string, CommitOperation>();
  for (const root of refRoots) {
    const queue: Array<{ sha: string; pathKey: string; vaultPath: string; depth: number }> = [
      { sha: root.sha, pathKey: root.defaultPathKey, vaultPath: root.defaultVaultPath, depth: 0 },
    ];
    while (queue.length > 0) {
      const cur = queue.shift()!;
      if (commitsBySha.has(cur.sha) || cur.depth >= MAX_COMMITS_PER_REF) continue;

      const log = await objects.getLogFromTip(cur.sha, 1);
      if (log.length === 0) continue;
      const info = log[0];
      const ts = await objects.getCommitTimestampSec(cur.sha);
      const parsedMsg = parseCommitMessage(info.message);

      if (parsedMsg.group === "delete" && parsedMsg.detail === "note_deleted") {
        let vaultPath = parsedMsg.context ? normalizeVaultPath(parsedMsg.context) : "";
        if (!vaultPath && info.parentShas && info.parentShas.length > 0) {
          const prevPath = await objects.readSingleMarkdownPathAtCommit(info.parentShas[0]);
          if (prevPath) vaultPath = normalizeVaultPath(prevPath);
        }
        const pathKey = vaultPath ? sanitizePathForRef(vaultPath) : cur.pathKey;
        commitsBySha.set(cur.sha, {
          sha: cur.sha,
          ts,
          parentShas: info.parentShas ?? [],
          kind: "delete",
          pathKey,
          vaultPath: vaultPath || cur.vaultPath,
        });
      } else if (parsedMsg.group === "rename" && parsedMsg.detail === "note_renamed") {
        const transition = parseRenameTransition(info.message);
        if (transition) {
          const oldVaultPath = normalizeVaultPath(transition.oldPath);
          const newVaultPath = normalizeVaultPath(transition.newPath);
          commitsBySha.set(cur.sha, {
            sha: cur.sha,
            ts,
            parentShas: info.parentShas ?? [],
            kind: "rename",
            oldPathKey: sanitizePathForRef(oldVaultPath),
            oldVaultPath,
            newPathKey: sanitizePathForRef(newVaultPath),
            newVaultPath,
          });
        } else {
          commitsBySha.set(cur.sha, {
            sha: cur.sha,
            ts,
            parentShas: info.parentShas ?? [],
            kind: "write",
            pathKey: cur.pathKey,
            vaultPath: cur.vaultPath,
          });
        }
      } else {
        let vaultPath =
          parsedMsg.group === "init" && parsedMsg.context
            ? normalizeVaultPath(parsedMsg.context)
            : "";
        if (!vaultPath) {
          const pathFromTree = await objects.readSingleMarkdownPathAtCommit(cur.sha);
          if (pathFromTree) {
            vaultPath = normalizeVaultPath(pathFromTree);
          }
        }
        vaultPath = vaultPath || cur.vaultPath;
        const pathKey = vaultPath ? sanitizePathForRef(vaultPath) : cur.pathKey;
        commitsBySha.set(cur.sha, {
          sha: cur.sha,
          ts,
          parentShas: info.parentShas ?? [],
          kind: "write",
          pathKey,
          vaultPath,
        });
      }

      for (const pSha of info.parentShas ?? []) {
        if (!commitsBySha.has(pSha)) {
          queue.push({
            sha: pSha,
            pathKey: cur.pathKey,
            vaultPath: cur.vaultPath,
            depth: cur.depth + 1,
          });
        }
      }
    }
  }

  // 2. Ordenação topológica + cronológica determinística: (ts ASC, sha ASC)
  const inDegree = new Map<string, number>();
  const children = new Map<string, string[]>();
  for (const [sha, op] of commitsBySha.entries()) {
    let deg = 0;
    for (const pSha of op.parentShas) {
      if (commitsBySha.has(pSha)) {
        deg++;
        const list = children.get(pSha) ?? [];
        list.push(sha);
        children.set(pSha, list);
      }
    }
    inDegree.set(sha, deg);
  }

  const ready: CommitOperation[] = [];
  for (const [sha, deg] of inDegree.entries()) {
    if (deg === 0) ready.push(commitsBySha.get(sha)!);
  }

  const ordered: CommitOperation[] = [];
  while (ready.length > 0) {
    ready.sort((a, b) => {
      if (a.ts !== b.ts) return a.ts - b.ts;
      return a.sha.localeCompare(b.sha);
    });
    const next = ready.shift()!;
    ordered.push(next);

    for (const childSha of children.get(next.sha) ?? []) {
      const rem = (inDegree.get(childSha) ?? 1) - 1;
      inDegree.set(childSha, rem);
      if (rem === 0) {
        ready.push(commitsBySha.get(childSha)!);
      }
    }
  }

  // 3. Execução do replay temporal sobre o estado virtual
  const virtualState = new Map<string, VirtualEntry>();
  const supersededShas = new Set<string>();
  const pendingCrossMerges: PendingCrossMerge[] = [];

  for (const op of ordered) {
    if (op.kind === "write") {
      const prev = virtualState.get(op.pathKey);
      if (
        prev &&
        !prev.alive &&
        prev.renamedToPathKey &&
        prev.renameSha &&
        (await hasCommonAncestor(objects, op.sha, prev.renameSha))
      ) {
        let finalEntry: VirtualEntry = prev;
        const seenChain = new Set<string>([op.pathKey]);
        while (
          finalEntry.renamedToPathKey &&
          !seenChain.has(finalEntry.renamedToPathKey)
        ) {
          seenChain.add(finalEntry.renamedToPathKey);
          const nextEntry = virtualState.get(finalEntry.renamedToPathKey);
          if (!nextEntry) break;
          finalEntry = nextEntry;
        }
        const targetKey = finalEntry.alive
          ? finalEntry.pathKey
          : (finalEntry.renamedToPathKey ?? prev.renamedToPathKey);
        const targetSha = finalEntry.alive
          ? finalEntry.tipSha
          : (finalEntry.renameSha ?? prev.renameSha);
        const targetVaultPath = finalEntry.alive
          ? finalEntry.vaultPath
          : (finalEntry.renamedToVaultPath ?? prev.renamedToVaultPath ?? targetKey);
        pendingCrossMerges.push({
          targetPathKey: targetKey,
          targetSha,
          targetVaultPath,
          sourceSha: op.sha,
        });
        supersededShas.add(op.sha);
        continue;
      }
      virtualState.set(op.pathKey, {
        pathKey: op.pathKey,
        vaultPath: op.vaultPath,
        tipSha: op.sha,
        ts: op.ts,
        alive: true,
      });
      continue;
    }

    if (op.kind === "delete") {
      const prev = virtualState.get(op.pathKey);
      if (prev && prev.alive) {
        if ((await objects.isAncestor(prev.tipSha, op.sha)) || op.ts > prev.ts) {
          supersededShas.add(prev.tipSha);
          virtualState.set(op.pathKey, {
            pathKey: op.pathKey,
            vaultPath: op.vaultPath || prev.vaultPath,
            tipSha: op.sha,
            ts: op.ts,
            alive: false,
          });
        }
      } else if (!prev) {
        virtualState.set(op.pathKey, {
          pathKey: op.pathKey,
          vaultPath: op.vaultPath,
          tipSha: op.sha,
          ts: op.ts,
          alive: false,
        });
      }
      continue;
    }

    // op.kind === "rename"
    const oldState = virtualState.get(op.oldPathKey);
    if (oldState && oldState.alive) {
      const isAnc = await objects.isAncestor(oldState.tipSha, op.sha);
      if (!isAnc && (await hasCommonAncestor(objects, oldState.tipSha, op.sha))) {
        pendingCrossMerges.push({
          targetPathKey: op.newPathKey,
          targetSha: op.sha,
          targetVaultPath: op.newVaultPath,
          sourceSha: oldState.tipSha,
        });
      }
      supersededShas.add(oldState.tipSha);
      virtualState.set(op.oldPathKey, {
        ...oldState,
        vaultPath: op.oldVaultPath || oldState.vaultPath,
        alive: false,
        renamedToPathKey: op.newPathKey,
        renamedToVaultPath: op.newVaultPath,
        renameSha: op.sha,
      });
    } else {
      virtualState.set(op.oldPathKey, {
        pathKey: op.oldPathKey,
        vaultPath: op.oldVaultPath,
        tipSha: op.sha,
        ts: op.ts,
        alive: false,
        renamedToPathKey: op.newPathKey,
        renamedToVaultPath: op.newVaultPath,
        renameSha: op.sha,
      });
    }

    virtualState.set(op.newPathKey, {
      pathKey: op.newPathKey,
      vaultPath: op.newVaultPath,
      tipSha: op.sha,
      ts: op.ts,
      alive: true,
    });
  }

  // 4. Aplicar merges cruzados pendentes (edição offline concorrente + rename)
  const rebasedBranches: string[] = [];
  for (const mergeTask of pendingCrossMerges) {
    const candidates = activeByPathKey.get(mergeTask.targetPathKey) ?? [];
    const targetBranch =
      candidates.find((b) => b.sha === mergeTask.targetSha) ??
      candidates.find((b) => b.deviceIpns === ctx.localIpns) ??
      candidates[0];
    if (!targetBranch) continue;
    if (await objects.isAncestor(mergeTask.sourceSha, targetBranch.sha)) continue;

    const srcTs = await objects.getCommitTimestampSec(mergeTask.sourceSha);
    const dstTs = await objects.getCommitTimestampSec(targetBranch.sha);
    const srcWins = srcTs > dstTs || (srcTs === dstTs && mergeTask.sourceSha > targetBranch.sha);

    const resolvedSrc = await objects.readSingleMarkdownFileAtCommit(mergeTask.sourceSha);
    const resolvedDst = await objects.readSingleMarkdownFileAtCommit(targetBranch.sha);
    const targetVaultPath = normalizeVaultPath(
      resolvedDst?.vaultPath ?? mergeTask.targetVaultPath
    );
    const winningContent = srcWins
      ? (resolvedSrc?.content ?? resolvedDst?.content)
      : (resolvedDst?.content ?? resolvedSrc?.content);

    if (winningContent !== undefined) {
      const mergeSha = await createMergeCommit({
        vaultPath: targetVaultPath,
        content: winningContent,
        message: formatCommitMessage("merge", "conflict_merged", mergeTask.sourceSha.slice(0, 7)),
        branchName: targetBranch.branchName,
        parentShas: [targetBranch.sha, mergeTask.sourceSha],
      });
      targetBranch.sha = mergeSha;
      await refs.setEditPointer(
        targetVaultPath,
        targetBranch.branchName,
        mergeSha,
        targetBranch.deviceIpns
      );
      if (!rebasedBranches.includes(targetBranch.branchName)) {
        rebasedBranches.push(targetBranch.branchName);
      }
    }
  }

  // 5. Limpar apenas as branches ativas cujos SHAs foram superados no replay
  const removedPathKeys = new Set<string>();
  const remainingCountByPathKey = new Map<string, number>();

  for (const branch of activeBranches) {
    const state = virtualState.get(branch.pathKey);
    const supersededByReplay = supersededShas.has(branch.sha);
    const supersededByDeadState = Boolean(state && !state.alive && state.tipSha !== branch.sha);

    let shouldRemove = supersededByReplay;
    if (!shouldRemove && supersededByDeadState && state) {
      const branchTs = await objects.getCommitTimestampSec(branch.sha);
      if ((await objects.isAncestor(branch.sha, state.tipSha)) || state.ts > branchTs) {
        shouldRemove = true;
      }
    }

    if (shouldRemove) {
      await refs.deleteBranchRef(branch.branchName);
      if (editByBranch.has(branch.branchName)) {
        await refs.deleteBranchRef(`${EDIT_BRANCH_PREFIX}${branch.branchName}`);
      }
      removedPathKeys.add(branch.pathKey);
      if (!rebasedBranches.includes(branch.pathKey)) {
        rebasedBranches.push(branch.pathKey);
      }
    } else {
      const editSha = editByBranch.get(branch.branchName);
      if (editSha && editSha !== branch.sha && supersededShas.has(editSha)) {
        const pathFromTree = await objects.readSingleMarkdownPathAtCommit(branch.sha);
        if (pathFromTree) {
          await refs.setEditPointer(
            pathFromTree,
            branch.branchName,
            branch.sha,
            branch.deviceIpns
          );
          editByBranch.set(branch.branchName, branch.sha);
        }
      }
      remainingCountByPathKey.set(
        branch.pathKey,
        (remainingCountByPathKey.get(branch.pathKey) ?? 0) + 1
      );
    }
  }

  const deletedPaths: string[] = [];
  for (const pathKey of removedPathKeys) {
    if ((remainingCountByPathKey.get(pathKey) ?? 0) > 0) continue;
    const state = virtualState.get(pathKey);
    if (state && !state.alive && state.vaultPath) {
      const norm = normalizeVaultPath(state.vaultPath);
      if (norm && !deletedPaths.includes(norm)) {
        deletedPaths.push(norm);
      }
    }
  }

  // Normaliza sequências quando uma branch /1 foi removida pelo replay deixando apenas /2+ no mesmo (deviceIpns, pathKey)
  if (removedPathKeys.size > 0) {
    const remainingByNs = new Map<string, ActiveBranchRef[]>();
    for (const branch of activeBranches) {
      if (removedPathKeys.has(branch.pathKey)) {
        const stillExists = await refs.tryResolveBranchTip(branch.branchName);
        if (!stillExists) continue;
      }
      const nsKey = `${branch.deviceIpns ?? ""}:${branch.pathKey}`;
      const list = remainingByNs.get(nsKey) ?? [];
      list.push(branch);
      remainingByNs.set(nsKey, list);
    }
    for (const group of remainingByNs.values()) {
      if (group.length !== 1) continue;
      const only = group[0];
      const parsed = parseAuditBranchName(only.branchName);
      if (!parsed || parsed.sequence === 1) continue;
      const tipSha = await refs.tryResolveBranchTip(only.branchName);
      if (!tipSha) continue;
      const pathFromTree = await objects.readSingleMarkdownPathAtCommit(tipSha);
      const vaultPath = pathFromTree ?? only.pathKey;
      const canonicalName = formatBranchName(vaultPath, 1, only.deviceIpns);
      if (canonicalName !== only.branchName && !(await refs.tryResolveBranchTip(canonicalName))) {
        await refs.createBranchAt(canonicalName, tipSha);
        await refs.deleteBranchRef(only.branchName);
        if (editByBranch.has(only.branchName)) {
          await refs.deleteBranchRef(`${EDIT_BRANCH_PREFIX}${only.branchName}`);
          await refs.setEditPointer(vaultPath, canonicalName, tipSha, only.deviceIpns);
        }
        if (!rebasedBranches.includes(canonicalName)) {
          rebasedBranches.push(canonicalName);
        }
      }
    }
  }

  const historyOpPathKeys = new Set<string>();
  for (const op of ordered) {
    if (op.kind === "delete") historyOpPathKeys.add(op.pathKey);
    if (op.kind === "rename") {
      historyOpPathKeys.add(op.oldPathKey);
      historyOpPathKeys.add(op.newPathKey);
    }
  }

  return {
    rebasedBranches,
    deletedPaths,
    historyOpPathKeys: Array.from(historyOpPathKeys),
  };
}
