import type { AuditBranch, AuditCommit } from "../git/types";

export const BRANCH_PALETTE = [
  "var(--interactive-accent)",
  "var(--color-green, #22c55e)",
  "var(--color-orange, #f59e0b)",
  "var(--color-purple, #a855f7)",
  "var(--color-cyan, #06b6d4)",
  "var(--color-pink, #ec4899)",
  "var(--color-yellow, #eab308)",
  "var(--color-red, #ef4444)",
];

export interface GraphNode {
  commit: AuditCommit;
  branchName: string;
  lane: number;
  row: number;
  color: string;
  tipOfBranches: AuditBranch[];
}

export interface GraphEdge {
  fromRow: number;
  fromLane: number;
  toRow: number;
  toLane: number;
  color: string;
}

export interface CommitGraphLayout {
  nodes: GraphNode[];
  edges: GraphEdge[];
  laneCount: number;
  rowCount: number;
}

interface RawNode {
  commit: AuditCommit;
  branchName: string;
  lane: number;
  color: string;
  tipOfBranches: AuditBranch[];
}

export function getBranchColor(lane: number): string {
  return BRANCH_PALETTE[lane % BRANCH_PALETTE.length];
}

function getCommitParentShas(commit: AuditCommit): string[] {
  if (commit.parentShas && commit.parentShas.length > 0) {
    return commit.parentShas;
  }
  return commit.parentSha ? [commit.parentSha] : [];
}

export function sortBranchesPrioritizingDevice(
  branches: AuditBranch[],
  localDeviceIpns?: string | null
): AuditBranch[] {
  const cleanLocal = localDeviceIpns?.trim() || null;
  const rankOf = (ipns?: string | null): number => {
    if (cleanLocal && ipns === cleanLocal) return 0;
    if (!ipns) return 1;
    return 2;
  };
  return [...branches].sort((a, b) => {
    const ra = rankOf(a.deviceIpns);
    const rb = rankOf(b.deviceIpns);
    if (ra !== rb) return ra - rb;
    if ((a.deviceIpns ?? "") !== (b.deviceIpns ?? "")) {
      return (a.deviceIpns ?? "").localeCompare(b.deviceIpns ?? "");
    }
    return a.sequence - b.sequence;
  });
}

/**
 * Constrói o layout do grafo de commits em ordem bottom-up:
 * - Commit raiz na base (`row = rowCount - 1`)
 * - Commits mais recentes / pontas no topo (`row = 0`)
 * - Cada bifurcação ganha uma coluna (lane) própria com cor da paleta do Obsidian.
 */
export function buildCommitGraph(
  branches: AuditBranch[],
  logsByBranch: Map<string, AuditCommit[]>,
  localDeviceIpns?: string | null
): CommitGraphLayout {
  const sortedBranches = sortBranchesPrioritizingDevice(branches, localDeviceIpns);
  const rawBySha = new Map<string, RawNode>();

  sortedBranches.forEach((branch, lane) => {
    const color = getBranchColor(lane);
    const commits = logsByBranch.get(branch.name) ?? [];

    for (const commit of commits) {
      const existing = rawBySha.get(commit.sha);
      if (!existing) {
        rawBySha.set(commit.sha, {
          commit,
          branchName: branch.name,
          lane,
          color,
          tipOfBranches: [],
        });
      }
    }
  });

  for (const branch of sortedBranches) {
    const tipNode = rawBySha.get(branch.tipSha);
    if (tipNode) {
      tipNode.tipOfBranches.push(branch);
    }
  }

  if (rawBySha.size === 0) {
    return {
      nodes: [],
      edges: [],
      laneCount: Math.max(1, sortedBranches.length),
      rowCount: 0,
    };
  }

  const childrenBySha = new Map<string, string[]>();
  const inDegree = new Map<string, number>();

  for (const [sha, node] of rawBySha.entries()) {
    let parentCount = 0;
    if (!childrenBySha.has(sha)) {
      childrenBySha.set(sha, []);
    }
    const seenParents = new Set<string>();
    for (const parentSha of getCommitParentShas(node.commit)) {
      if (!rawBySha.has(parentSha) || seenParents.has(parentSha)) continue;
      seenParents.add(parentSha);
      if (!childrenBySha.has(parentSha)) {
        childrenBySha.set(parentSha, []);
      }
      childrenBySha.get(parentSha)!.push(sha);
      parentCount++;
    }
    inDegree.set(sha, parentCount);
  }

  // Fila ordenada por lane ascendente (mantém a linha principal contínua)
  const ready: string[] = [];
  for (const [sha, deg] of inDegree.entries()) {
    if (deg === 0) {
      ready.push(sha);
    }
  }
  ready.sort((a, b) => rawBySha.get(a)!.lane - rawBySha.get(b)!.lane);

  const topoOrder: RawNode[] = [];
  const visited = new Set<string>();

  while (ready.length > 0) {
    const sha = ready.shift()!;
    if (visited.has(sha)) continue;
    visited.add(sha);
    topoOrder.push(rawBySha.get(sha)!);

    const children = childrenBySha.get(sha) ?? [];
    for (const childSha of children) {
      const nextDeg = (inDegree.get(childSha) ?? 0) - 1;
      inDegree.set(childSha, nextDeg);
      if (nextDeg <= 0 && !visited.has(childSha)) {
        ready.push(childSha);
        ready.sort((a, b) => rawBySha.get(a)!.lane - rawBySha.get(b)!.lane);
      }
    }
  }

  // Fallback para qualquer nó remanescente (garantia contra ciclos/dados parciais)
  if (topoOrder.length < rawBySha.size) {
    for (const [sha, node] of rawBySha.entries()) {
      if (!visited.has(sha)) {
        topoOrder.push(node);
      }
    }
  }

  const rowCount = topoOrder.length;
  const nodeBySha = new Map<string, GraphNode>();
  const nodes: GraphNode[] = [];

  for (let i = 0; i < topoOrder.length; i++) {
    const raw = topoOrder[i];
    const row = rowCount - 1 - i;
    const gNode: GraphNode = {
      commit: raw.commit,
      branchName: raw.branchName,
      lane: raw.lane,
      row,
      color: raw.color,
      tipOfBranches: raw.tipOfBranches,
    };
    nodeBySha.set(raw.commit.sha, gNode);
    nodes.push(gNode);
  }

  // Ordena `nodes` por `row` crescente (topo -> base) para renderização alinhada
  nodes.sort((a, b) => a.row - b.row);

  const edges: GraphEdge[] = [];
  for (const child of nodes) {
    const parents = getCommitParentShas(child.commit);
    parents.forEach((parentSha, idx) => {
      const parent = nodeBySha.get(parentSha);
      if (!parent) return;

      edges.push({
        fromRow: parent.row,
        fromLane: parent.lane,
        toRow: child.row,
        toLane: child.lane,
        color: idx > 0 && parent.lane !== child.lane ? parent.color : child.color,
      });
    });
  }

  return {
    nodes,
    edges,
    laneCount: Math.max(1, sortedBranches.length),
    rowCount,
  };
}
