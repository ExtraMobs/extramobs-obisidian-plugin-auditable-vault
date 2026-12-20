import {
  type CommitDetailCode,
  type ParsedCommitDetailCode,
  type ParsedCommitGroup,
  parseCommitMessage,
} from "../git/commit-message";
import type { AuditCommit } from "../git/types";

export interface CommitPresentation {
  group: ParsedCommitGroup;
  groupLabel: string;
  groupBadgeClass: string;
  detailCode: ParsedCommitDetailCode;
  displayText: string | null;
  tooltip: string;
}

const DETAIL_DISPLAY_TEXT: Record<CommitDetailCode | "unknown", string> = {
  note_created: "Nota criada",
  undo_group: "Bloco de edição finalizado",
  group_closed: "Grupo de edição finalizado",
  switch_note: "Salvo ao trocar de nota",
  window_blur: "Salvo ao sair da janela",
  open_modal: "Salvo ao abrir histórico",
  unload: "Salvo ao fechar o plugin",
  before_undo: "Salvo antes de desfazer",
  note_renamed: "Nota renomeada",
  note_deleted: "Nota excluída",
  conflict_merged: "Merge automático entre dispositivos",
  external_sync: "Recebida de outro sincronizador (iCloud, Syncthing…)",
  external_absorbed: "Chegada externa absorvida pelo histórico original",
  media_added: "Mídia adicionada",
  media_changed: "Mídia substituída",
  unknown: "Evento desconhecido",
};

/**
 * Camada de abstração visual para commits: traduz o grupo em badge colorida
 * e o código `snake_case` em texto padronizado (ou `null` quando não há corpo).
 */
export function presentCommit(
  commit: AuditCommit,
  options?: { isUndoRepeat?: boolean }
): CommitPresentation {
  const parsed = parseCommitMessage(commit.message);

  let displayText: string | null = null;
  if (parsed.detail !== null) {
    const label = DETAIL_DISPLAY_TEXT[parsed.detail];
    const baseText = parsed.context ? `${label} (${parsed.context})` : label;
    displayText = options?.isUndoRepeat
      ? `Retorno para ${commit.sha.slice(0, 7)} — ${baseText}`
      : baseText;
  } else if (options?.isUndoRepeat) {
    displayText = `Retorno para ${commit.sha.slice(0, 7)}`;
  }

  const tooltip = parsed.detail
    ? parsed.context
      ? `${parsed.group} / ${parsed.detail}\n${parsed.context}`
      : `${parsed.group} / ${parsed.detail}`
    : parsed.group;

  return {
    group: parsed.group,
    groupLabel: parsed.group,
    groupBadgeClass: `is-group-${parsed.group}`,
    detailCode: parsed.detail,
    displayText,
    tooltip,
  };
}
