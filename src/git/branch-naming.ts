/**
 * Sanitiza um caminho relativo do vault para uso seguro como prefixo de ref Git.
 */
export function sanitizePathForRef(vaultPath: string): string {
  const normalized = vaultPath.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  const segments = normalized
    .split("/")
    .filter((seg) => seg.length > 0 && seg !== "." && seg !== "..")
    .map((seg) =>
      seg
        .replace(/[\s~^:?*\[\]\\]+/g, "_")
        .replace(/\.lock$/i, "_lock")
        .replace(/\.+$/g, "_")
        .replace(/^\.+/g, "_")
    );

  return segments.join("/") || "untitled";
}

/**
 * Formata o nome completo da branch de auditoria: `<caminho-sanitizado>/<sequencia>`.
 */
export function formatBranchName(vaultPath: string, sequence: number): string {
  const pathKey = sanitizePathForRef(vaultPath);
  return `${pathKey}/${sequence}`;
}

/**
 * Faz o parse de um nome de branch `<caminho-sanitizado>/<sequencia>`.
 */
export function parseBranchName(branchName: string): { pathKey: string; seq: number } | null {
  const lastSlash = branchName.lastIndexOf("/");
  if (lastSlash <= 0) return null;

  const pathKey = branchName.slice(0, lastSlash);
  const seqStr = branchName.slice(lastSlash + 1);
  if (!/^\d+$/.test(seqStr)) return null;

  return {
    pathKey,
    seq: Number.parseInt(seqStr, 10),
  };
}

export const EDIT_BRANCH_PREFIX = "edit_";

/** Formata a branch de ponteiro de edição: `edit_<branchName>`. */
export function formatEditBranchName(branchName: string): string {
  return `${EDIT_BRANCH_PREFIX}${branchName}`;
}

export function isEditBranchName(branchName: string): boolean {
  return branchName.startsWith(EDIT_BRANCH_PREFIX);
}

/** Extrai o `<branchName>` original de uma branch `edit_<branchName>`. */
export function parseEditBranchName(branchName: string): string | null {
  if (!isEditBranchName(branchName)) return null;
  const target = branchName.slice(EDIT_BRANCH_PREFIX.length);
  return target.length > 0 ? target : null;
}
