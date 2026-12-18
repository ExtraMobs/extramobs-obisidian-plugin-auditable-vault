/** Normaliza um caminho relativo do vault com separadores `/` e sem barra inicial. */
export function normalizeVaultPath(vaultPath: string): string {
  return vaultPath.replace(/\\/g, "/").replace(/^\/+/, "");
}

function fnv1aHex(input: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

/**
 * Sanitiza um caminho relativo do vault para uso seguro como prefixo de ref Git,
 * anexando um hash curto determinístico quando houver substituição de caracteres
 * para evitar colisões (ex.: `Nota 1.md` vs `Nota_1.md`).
 */
export function sanitizePathForRef(vaultPath: string): string {
  const normalized = vaultPath.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  const segments = normalized
    .split("/")
    .filter((seg) => seg.length > 0 && seg !== "." && seg !== "..")
    .map((seg) =>
      seg
        .replace(/[\s~^:?*\[\]\\]+/g, "_")
        .replace(/\.{2,}/g, "_")
        .replace(/@\{/g, "_")
        .replace(/\.lock$/i, "_lock")
        .replace(/\.+$/g, "_")
        .replace(/^\.+/g, "_")
    );

  const sanitized = segments.join("/") || "untitled";
  if (sanitized !== normalized) {
    return `${sanitized}_${fnv1aHex(normalized)}`;
  }
  return sanitized;
}

export function isDeviceIpnsSegment(segment: string): boolean {
  return /^k51[0-9a-z]{16,}$/i.test(segment.trim());
}

/**
 * Classifica um namespace IPNS em relação ao dispositivo local:
 * `0` = dispositivo atual, `1` = legado (sem IPNS), `2` = dispositivo remoto.
 */
export function rankDeviceIpns(
  ipns: string | null | undefined,
  localDeviceIpns?: string | null
): number {
  const cleanLocal = localDeviceIpns?.trim() || null;
  if (cleanLocal && ipns === cleanLocal) return 0;
  if (!ipns) return 1;
  return 2;
}

/** Comparador reutilizável para ordenar branches/candidatos priorizando o dispositivo atual. */
export function compareDevicePriority(
  aIpns: string | null | undefined,
  bIpns: string | null | undefined,
  localDeviceIpns?: string | null
): number {
  const ra = rankDeviceIpns(aIpns, localDeviceIpns);
  const rb = rankDeviceIpns(bIpns, localDeviceIpns);
  if (ra !== rb) return ra - rb;
  if ((aIpns ?? "") !== (bIpns ?? "")) {
    return (aIpns ?? "").localeCompare(bIpns ?? "");
  }
  return 0;
}

/**
 * Formata o nome completo da branch de auditoria:
 * - Com IPNS: `<ipns>/<caminho-sanitizado>/<sequencia>`
 * - Legado/sem IPNS: `<caminho-sanitizado>/<sequencia>`
 */
export function formatBranchName(
  vaultPath: string,
  sequence: number,
  deviceIpns?: string | null
): string {
  const pathKey = sanitizePathForRef(vaultPath);
  const cleanIpns = deviceIpns?.trim();
  return cleanIpns ? `${cleanIpns}/${pathKey}/${sequence}` : `${pathKey}/${sequence}`;
}

export function parseAuditBranchName(
  branchName: string
): { deviceIpns: string | null; pathKey: string; sequence: number } | null {
  const slashIdx = branchName.lastIndexOf("/");
  if (slashIdx <= 0) return null;
  const seqStr = branchName.slice(slashIdx + 1);
  if (!/^\d+$/.test(seqStr)) return null;

  const rest = branchName.slice(0, slashIdx);
  const firstSlash = rest.indexOf("/");
  if (firstSlash > 0) {
    const firstSeg = rest.slice(0, firstSlash);
    if (isDeviceIpnsSegment(firstSeg)) {
      return {
        deviceIpns: firstSeg,
        pathKey: rest.slice(firstSlash + 1),
        sequence: Number.parseInt(seqStr, 10),
      };
    }
  }

  return {
    deviceIpns: null,
    pathKey: rest,
    sequence: Number.parseInt(seqStr, 10),
  };
}

export const EDIT_BRANCH_PREFIX = "edit_";

/** Formata a branch de ponteiro de edição: `edit_<branchName>`. */
export function formatEditBranchName(branchName: string): string {
  return `${EDIT_BRANCH_PREFIX}${branchName}`;
}

/** Formata o timestamp (UTC) usado no arquivamento de branches deletadas (`YYYYMMDD-HHmmss`). */
export function formatDeleteTimestamp(date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getUTCFullYear()}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}-${pad(
    date.getUTCHours()
  )}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}`;
}

/** Formata o nome de arquivo morto para uma branch deletada. */
export function formatArchivedBranchName(branchName: string, timestamp: string): string {
  return `deleted-${timestamp}-${branchName}`;
}
