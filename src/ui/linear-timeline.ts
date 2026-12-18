import { isExternalAbsorbMessage } from "../git/commit-message";
import type { AuditBranch, AuditCommit } from "../git/types";
import { getBranchColor, sortBranchesPrioritizingDevice } from "./commit-graph";

export interface LinearStep {
  stepId: string;
  commit: AuditCommit;
  branchName: string;
  diffBaseSha: string | null;
  isUndoRepeat: boolean;
  isActive: boolean;
  tipOfBranches: AuditBranch[];
  row: number;
  color: string;
}

export interface LinearEdge {
  fromRow: number;
  toRow: number;
  isUndoEdge: boolean;
  color: string;
}

export interface LinearTimelineLayout {
  steps: LinearStep[];
  edges: LinearEdge[];
  rowCount: number;
}

interface RawLinearStep {
  commit: AuditCommit;
  branchName: string;
  diffBaseSha: string | null;
  isUndoRepeat: boolean;
  color: string;
}

function findAncestorStepPath(
  fromSha: string,
  targetSha: string,
  commitBySha: Map<string, AuditCommit>
): AuditCommit[] | null {
  const path: AuditCommit[] = [];
  let cursor = commitBySha.get(fromSha)?.parentSha ?? null;
  const visited = new Set<string>([fromSha]);

  while (cursor && !visited.has(cursor)) {
    visited.add(cursor);
    const commit = commitBySha.get(cursor);
    if (!commit) break;
    path.push(commit);
    if (cursor === targetSha) {
      return path;
    }
    cursor = commit.parentSha;
  }

  return null;
}

/**
 * Constrói uma linha do tempo linear virtualmente unificada a partir de branches bifurcadas:
 * - Ordem bottom-up: commit inicial na base (`row = rowCount - 1`), passo mais recente no topo (`row = 0`).
 * - Quando há bifurcação ou `Ctrl+Z`, emite passos virtuais repetindo o hash de cada commit recuado
 *   passo a passo para que a sequência cronológica e o diff entre passos fiquem contínuos.
 */
export function buildLinearTimeline(
  branches: AuditBranch[],
  logsByBranch: Map<string, AuditCommit[]>,
  activeCommitSha: string | null,
  localDeviceIpns?: string | null
): LinearTimelineLayout {
  const sortedBranches = sortBranchesPrioritizingDevice(branches, localDeviceIpns);
  const commitBySha = new Map<string, AuditCommit>();
  const branchOfCommit = new Map<string, { name: string; color: string }>();
  const tipsBySha = new Map<string, AuditBranch[]>();

  sortedBranches.forEach((branch, lane) => {
    const color = getBranchColor(lane);
    const commits = logsByBranch.get(branch.name) ?? [];
    for (const commit of commits) {
      if (!commitBySha.has(commit.sha)) {
        commitBySha.set(commit.sha, commit);
        branchOfCommit.set(commit.sha, { name: branch.name, color });
      }
    }
  });

  // Merges de absorção de chegada externa são só ponteiros: exibe o commit original (1º pai) no lugar deles
  const resolveAlias = (sha: string): string => {
    let current = sha;
    for (let hops = 0; hops < 32; hops++) {
      const commit = commitBySha.get(current);
      if (!commit || !commit.parentSha || !isExternalAbsorbMessage(commit.message)) break;
      current = commit.parentSha;
    }
    return current;
  };

  for (const branch of sortedBranches) {
    const tipKey = resolveAlias(branch.tipSha);
    const tipList = tipsBySha.get(tipKey) ?? [];
    tipList.push(branch);
    tipsBySha.set(tipKey, tipList);
  }

  const rawSteps: RawLinearStep[] = [];
  const seenShas = new Set<string>();

  const pushStep = (commit: AuditCommit, branchName: string, color: string, isUndoRepeat: boolean) => {
    if (isExternalAbsorbMessage(commit.message)) {
      seenShas.add(commit.sha);
      return;
    }
    const prev = rawSteps[rawSteps.length - 1];
    rawSteps.push({
      commit,
      branchName,
      diffBaseSha: prev ? prev.commit.sha : null,
      isUndoRepeat,
      color,
    });
    seenShas.add(commit.sha);
  };

  const emitUndoStepsTo = (rawTargetSha: string) => {
    const targetSha = resolveAlias(rawTargetSha);
    const prev = rawSteps[rawSteps.length - 1];
    if (!prev || prev.commit.sha === targetSha) return;

    const path = findAncestorStepPath(prev.commit.sha, targetSha, commitBySha);
    if (path && path.length > 0) {
      for (const stepCommit of path) {
        const meta = branchOfCommit.get(stepCommit.sha);
        pushStep(
          stepCommit,
          meta?.name ?? prev.branchName,
          "var(--color-orange, #f59e0b)",
          true
        );
      }
      return;
    }

    const targetCommit = commitBySha.get(targetSha);
    if (targetCommit) {
      const meta = branchOfCommit.get(targetSha);
      pushStep(
        targetCommit,
        meta?.name ?? prev.branchName,
        "var(--color-orange, #f59e0b)",
        true
      );
    }
  };

  sortedBranches.forEach((branch, lane) => {
    const color = getBranchColor(lane);
    const commits = logsByBranch.get(branch.name) ?? [];
    if (commits.length === 0) return;

    const oldestFirst = [...commits].reverse();

    if (rawSteps.length === 0) {
      for (const commit of oldestFirst) {
        pushStep(commit, branch.name, color, false);
      }
      return;
    }

    let forkIndex = -1;
    for (let i = oldestFirst.length - 1; i >= 0; i--) {
      if (seenShas.has(oldestFirst[i].sha)) {
        forkIndex = i;
        break;
      }
    }

    if (forkIndex >= 0) {
      emitUndoStepsTo(oldestFirst[forkIndex].sha);
    }

    for (const commit of oldestFirst.slice(forkIndex + 1)) {
      pushStep(commit, branch.name, color, false);
    }
  });

  if (activeCommitSha) {
    activeCommitSha = resolveAlias(activeCommitSha);
  }

  if (activeCommitSha && rawSteps.length > 0) {
    const latestSha = rawSteps[rawSteps.length - 1].commit.sha;
    if (latestSha !== activeCommitSha && commitBySha.has(activeCommitSha)) {
      emitUndoStepsTo(activeCommitSha);
    }
  }

  let activeIndex = -1;
  if (activeCommitSha) {
    for (let i = rawSteps.length - 1; i >= 0; i--) {
      if (rawSteps[i].commit.sha === activeCommitSha) {
        activeIndex = i;
        break;
      }
    }
  }

  const rowCount = rawSteps.length;
  const steps: LinearStep[] = [];
  for (let i = 0; i < rowCount; i++) {
    const raw = rawSteps[i];
    const row = rowCount - 1 - i;
    steps.push({
      stepId: `step-${i}-${raw.commit.sha.slice(0, 7)}`,
      commit: raw.commit,
      branchName: raw.branchName,
      diffBaseSha: raw.diffBaseSha,
      isUndoRepeat: raw.isUndoRepeat,
      isActive: i === activeIndex,
      tipOfBranches: raw.isUndoRepeat ? [] : (tipsBySha.get(raw.commit.sha) ?? []),
      row,
      color: raw.color,
    });
  }

  steps.sort((a, b) => a.row - b.row);

  const edges: LinearEdge[] = [];
  for (let i = 1; i < rowCount; i++) {
    const fromRow = rowCount - 1 - (i - 1);
    const toRow = rowCount - 1 - i;
    const target = rawSteps[i];
    edges.push({
      fromRow,
      toRow,
      isUndoEdge: target.isUndoRepeat,
      color: target.isUndoRepeat ? "var(--color-orange, #f59e0b)" : target.color,
    });
  }

  return {
    steps,
    edges,
    rowCount,
  };
}
