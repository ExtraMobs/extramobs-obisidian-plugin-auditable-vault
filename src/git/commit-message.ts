export const COMMIT_GROUPS = ["init", "edit", "rename", "delete", "merge", "external"] as const;
export type CommitGroup = (typeof COMMIT_GROUPS)[number];

export const COMMIT_DETAIL_CODES = [
  "note_created",
  "undo_group",
  "group_closed",
  "switch_note",
  "window_blur",
  "open_modal",
  "unload",
  "before_undo",
  "note_renamed",
  "note_deleted",
  "conflict_merged",
  "external_sync",
  "external_absorbed",
  "media_added",
  "media_changed",
] as const;
export type CommitDetailCode = (typeof COMMIT_DETAIL_CODES)[number];

export type ParsedCommitGroup = CommitGroup | "unknown";
export type ParsedCommitDetailCode = CommitDetailCode | "unknown" | null;

export interface ParsedCommitMessage {
  group: ParsedCommitGroup;
  detail: ParsedCommitDetailCode;
  context: string | null;
  raw: string;
}

const GROUP_SET: ReadonlySet<string> = new Set(COMMIT_GROUPS);
const DETAIL_SET: ReadonlySet<string> = new Set(COMMIT_DETAIL_CODES);

/**
 * Formata uma mensagem de commit estruturada:
 * - Linha 1 (título): grupo (`init` | `edit` | `rename` | `delete`)
 * - Corpo (opcional): código `snake_case` do evento e contexto nas linhas seguintes.
 */
export function formatCommitMessage(
  group: CommitGroup,
  detail?: CommitDetailCode,
  context?: string
): string {
  if (!detail) return group;
  const cleanContext = context?.trim();
  return cleanContext ? `${group}\n\n${detail}\n${cleanContext}` : `${group}\n\n${detail}`;
}

/**
 * Faz o parse estrito de uma mensagem de commit para o modelo estruturado.
 * Um grupo válido sem corpo retorna `detail: null`. Mensagens fora do padrão retornam `unknown`.
 */
export function parseCommitMessage(raw: string): ParsedCommitMessage {
  const lines = raw.split(/\r?\n/);
  const rawGroup = (lines[0] ?? "").trim();
  const group: ParsedCommitGroup = GROUP_SET.has(rawGroup) ? (rawGroup as CommitGroup) : "unknown";

  const bodyLines = lines
    .slice(1)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);

  if (bodyLines.length === 0) {
    return {
      group,
      detail: group === "unknown" ? "unknown" : null,
      context: null,
      raw,
    };
  }

  const rawDetail = bodyLines[0];
  const detail: ParsedCommitDetailCode = DETAIL_SET.has(rawDetail)
    ? (rawDetail as CommitDetailCode)
    : "unknown";
  const context = bodyLines.length > 1 ? bodyLines.slice(1).join("\n") : null;

  return {
    group,
    detail,
    context,
    raw,
  };
}

/** Commit registrado por um aparelho que recebeu a mudança de um sincronizador externo (não é autor dela). */
export function isExternalArrivalMessage(rawMessage: string): boolean {
  return parseCommitMessage(rawMessage).group === "external";
}

/** Merge que absorve uma chegada externa no commit original de mesmo conteúdo (é só um ponteiro). */
export function isExternalAbsorbMessage(rawMessage: string): boolean {
  const parsed = parseCommitMessage(rawMessage);
  return parsed.group === "merge" && parsed.detail === "external_absorbed";
}

/** Extrai `{ oldPath, newPath }` de um commit `rename / note_renamed`, ou `null`. */
export function parseRenameTransition(
  rawMessage: string
): { oldPath: string; newPath: string } | null {
  const parsed = parseCommitMessage(rawMessage);
  if (
    parsed.group !== "rename" ||
    parsed.detail !== "note_renamed" ||
    !parsed.context ||
    !parsed.context.includes(" -> ")
  ) {
    return null;
  }
  const [oldRaw, newRaw] = parsed.context.split(" -> ");
  const oldPath = oldRaw?.trim() ?? "";
  const newPath = newRaw?.trim() ?? "";
  if (!oldPath || !newPath) return null;
  return { oldPath, newPath };
}
