import {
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
  displayText: string;
  tooltip: string;
}

const DETAIL_DISPLAY_TEXT: Record<ParsedCommitDetailCode, string> = {
  note_created: "Nota criada",
  live: "Edição em andamento",
  undo_group: "Bloco de edição finalizado",
  group_closed: "Grupo de edição finalizado",
  switch_note: "Salvo ao trocar de nota",
  window_blur: "Salvo ao sair da janela",
  open_modal: "Salvo ao abrir histórico",
  unload: "Salvo ao fechar o plugin",
  before_undo: "Salvo antes de desfazer",
  manual_snapshot: "Snapshot manual",
  note_renamed: "Nota renomeada",
  note_deleted: "Nota excluída",
  unknown: "Evento desconhecido",
};

/**
 * Camada de abstração visual para commits: traduz o grupo e o código `snake_case`
 * em badge colorida e texto padronizado para exibição na UI.
 */
export function presentCommit(
  commit: AuditCommit,
  options?: { isUndoRepeat?: boolean }
): CommitPresentation {
  const parsed = parseCommitMessage(commit.message);
  const label = DETAIL_DISPLAY_TEXT[parsed.detail];
  const baseText = parsed.context ? `${label} (${parsed.context})` : label;
  const displayText = options?.isUndoRepeat
    ? `Retorno para ${commit.sha.slice(0, 7)} — ${baseText}`
    : baseText;

  const tooltip = parsed.context
    ? `${parsed.group} / ${parsed.detail}\n${parsed.context}`
    : `${parsed.group} / ${parsed.detail}`;

  return {
    group: parsed.group,
    groupLabel: parsed.group,
    groupBadgeClass: `is-group-${parsed.group}`,
    detailCode: parsed.detail,
    displayText,
    tooltip,
  };
}
