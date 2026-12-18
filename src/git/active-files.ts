import { compareDevicePriority, EDIT_BRANCH_PREFIX, parseAuditBranchName } from "./branch-naming";
import type { GitObjectStore } from "./git-object-store";
import type { GitRefStore } from "./git-ref-store";

export interface MaterializedVaultFile {
  vaultPath: string;
  content: string;
  branchName: string;
  commitSha: string;
  hasOtherDeviceVersions: boolean;
}

interface Candidate {
  pathKey: string;
  deviceIpns: string | null;
  branchName: string;
  sha: string;
  seq: number;
}

/** Chave `<ipns>/<caminho>` (ou só o caminho, em repositórios sem dispositivo). */
function namespaceKey(deviceIpns: string | null, pathKey: string): string {
  return deviceIpns ? `${deviceIpns}/${pathKey}` : pathKey;
}

/**
 * Decide, para cada nota, qual versão deve estar no vault: a do dispositivo preferido
 * (a menos que outra descenda dela), seguindo o ponteiro `edit_` quando existir.
 * Marca quando há versões de outros aparelhos que divergem da escolhida.
 */
export async function collectActiveVaultFiles(params: {
  localIpns: string | null;
  refs: GitRefStore;
  objects: GitObjectStore;
}): Promise<MaterializedVaultFile[]> {
  const { localIpns, refs, objects } = params;
  const editByNsPath = new Map<string, { branchName: string; sha: string }>();
  const candidatesByPathKey = new Map<string, Candidate[]>();

  for (const [refName, sha] of Object.entries(await refs.listAllHeadRefs())) {
    if (!refName.startsWith("refs/heads/")) continue;
    const branch = refName.slice("refs/heads/".length);
    if (branch.startsWith("deleted-")) continue;

    if (branch.startsWith(EDIT_BRANCH_PREFIX)) {
      const targetBranch = branch.slice(EDIT_BRANCH_PREFIX.length);
      const parsed = parseAuditBranchName(targetBranch);
      if (parsed) {
        editByNsPath.set(namespaceKey(parsed.deviceIpns, parsed.pathKey), { branchName: targetBranch, sha });
      }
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

  const shaOf = (c: Candidate) => editByNsPath.get(namespaceKey(c.deviceIpns, c.pathKey))?.sha ?? c.sha;

  const files: MaterializedVaultFile[] = [];
  for (const list of candidatesByPathKey.values()) {
    list.sort((a, b) => compareDevicePriority(a.deviceIpns, b.deviceIpns, localIpns) || b.seq - a.seq);

    // Prioridade de dispositivo desempata, mas uma versão que descende da escolhida é mais nova
    // (ex.: um aparelho-ponte repassou a chegada externa antes do histórico do autor original)
    let chosen = list[0];
    for (const other of list.slice(1)) {
      const otherSha = shaOf(other);
      if (otherSha !== shaOf(chosen) && (await objects.isAncestor(shaOf(chosen), otherSha))) {
        chosen = other;
      }
    }
    const active = editByNsPath.get(namespaceKey(chosen.deviceIpns, chosen.pathKey));
    const branchName = active ? active.branchName : chosen.branchName;
    const commitSha = active ? active.sha : chosen.sha;
    const resolved = await objects.readTrackedFileAtCommit(commitSha);
    if (!resolved) continue;

    let hasOtherDeviceVersions = false;
    for (const other of list) {
      if ((other.deviceIpns ?? "") === (chosen.deviceIpns ?? "")) continue;
      const otherSha = shaOf(other);
      if (otherSha === commitSha) continue;
      const diverged =
        !(await objects.isAncestor(otherSha, commitSha)) && !(await objects.isAncestor(commitSha, otherSha));
      if (diverged) {
        hasOtherDeviceVersions = true;
        break;
      }
    }

    files.push({ vaultPath: resolved.vaultPath, content: resolved.content, branchName, commitSha, hasOtherDeviceVersions });
  }
  return files;
}
