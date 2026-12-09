import type { AuditCommit, GitHistoryReader } from "../git/types";
import { computeDiffStats, computeLineDiff, type InlineSegment } from "./text-diff";

export type PreviewViewMode = "diff" | "full";

export interface PreviewTarget {
  selectionKey: string;
  commit: AuditCommit;
  branchName: string;
  diffBaseSha: string | null;
  isUndoRepeat?: boolean;
}

export interface CommitPreviewOptions {
  vaultPath: string;
  reader: GitHistoryReader;
  target: PreviewTarget | null;
  getViewMode: () => PreviewViewMode;
  setViewMode: (mode: PreviewViewMode) => void;
  isStillSelected: (selectionKey: string, mode: PreviewViewMode) => boolean;
  onCheckout: (branchName: string, commitSha: string) => Promise<void>;
}

/**
 * Renderiza o painel direito do modal (controles Diff/Conteúdo, estatísticas,
 * diff in-place em linha única e botão de Checkout).
 */
export function renderCommitPreview(
  container: HTMLElement,
  options: CommitPreviewOptions
): void {
  container.empty();
  const { target, reader, vaultPath } = options;

  if (!target) {
    container.createDiv({ cls: "audit-empty", text: "Selecione um ponto no histórico para visualizar." });
    return;
  }

  const { selectionKey, branchName, commit, diffBaseSha, isUndoRepeat } = target;
  const commitSha = commit.sha;
  const mode = options.getViewMode();

  const actions = container.createDiv({ cls: "audit-preview-actions" });
  actions.createSpan({
    cls: "audit-preview-title",
    text: `${branchName} @ ${commitSha.slice(0, 7)}${isUndoRepeat ? " (↩ Ctrl+Z)" : ""}`,
  });

  const controls = actions.createDiv({ cls: "audit-preview-controls" });
  const toggleWrap = controls.createDiv({ cls: "audit-view-toggle" });

  const diffBtn = toggleWrap.createEl("button", {
    cls: "audit-toggle-btn",
    text: "Diff",
  });
  if (mode === "diff") diffBtn.addClass("is-active");
  diffBtn.addEventListener("click", () => {
    if (options.getViewMode() !== "diff") {
      options.setViewMode("diff");
      renderCommitPreview(container, options);
    }
  });

  const fullBtn = toggleWrap.createEl("button", {
    cls: "audit-toggle-btn",
    text: "Conteúdo",
  });
  if (mode === "full") fullBtn.addClass("is-active");
  fullBtn.addEventListener("click", () => {
    if (options.getViewMode() !== "full") {
      options.setViewMode("full");
      renderCommitPreview(container, options);
    }
  });

  const restoreBtn = controls.createEl("button", {
    cls: "mod-cta",
    text: "Restaurar este ponto (Checkout)",
  });
  restoreBtn.addEventListener("click", () => {
    void options.onCheckout(branchName, commitSha);
  });

  const bodyEl = container.createDiv({ cls: "audit-preview-body" });
  bodyEl.createDiv({ cls: "audit-empty", text: "Carregando..." });

  if (mode === "full") {
    void reader.readFileAtCommit(vaultPath, commitSha).then((content) => {
      if (!options.isStillSelected(selectionKey, "full")) return;
      bodyEl.empty();
      bodyEl.createEl("pre", {
        cls: "audit-preview-content",
        text: content ?? "(conteúdo indisponível neste commit)",
      });
    });
    return;
  }

  void Promise.all([
    reader.readFileAtCommit(vaultPath, commitSha),
    diffBaseSha ? reader.readFileAtCommit(vaultPath, diffBaseSha) : Promise.resolve(""),
  ]).then(([currentContent, parentContent]) => {
    if (!options.isStillSelected(selectionKey, "diff")) return;
    bodyEl.empty();

    if (currentContent === null) {
      bodyEl.createDiv({ cls: "audit-empty", text: "(conteúdo indisponível neste commit)" });
      return;
    }

    const rows = computeLineDiff(parentContent ?? "", currentContent);
    const stats = computeDiffStats(rows);

    const statsBar = bodyEl.createDiv({ cls: "audit-diff-stats" });
    if (stats.added === 0 && stats.removed === 0 && stats.modified === 0) {
      statsBar.createSpan({ cls: "audit-stat-neutral", text: "Sem alterações de texto neste commit" });
    } else {
      if (stats.added > 0) {
        statsBar.createSpan({ cls: "audit-stat-badge audit-stat-add", text: `+${stats.added} adicionada(s)` });
      }
      if (stats.removed > 0) {
        statsBar.createSpan({ cls: "audit-stat-badge audit-stat-del", text: `-${stats.removed} removida(s)` });
      }
      if (stats.modified > 0) {
        statsBar.createSpan({ cls: "audit-stat-badge audit-stat-mod", text: `~${stats.modified} modificada(s)` });
      }
    }

    const diffView = bodyEl.createDiv({ cls: "audit-diff-view" });
    if (rows.length === 0) {
      diffView.createDiv({ cls: "audit-empty", text: "(arquivo vazio)" });
      return;
    }

    for (const row of rows) {
      if (row.type === "modified") {
        renderDiffLine(diffView, "is-modified", row.newLine, "~", row.unifiedSegments);
      } else if (row.type === "removed") {
        renderDiffLine(diffView, "is-removed", row.oldLine, "-", [{ text: row.text, kind: "equal" }]);
      } else if (row.type === "added") {
        renderDiffLine(diffView, "is-added", row.newLine, "+", [{ text: row.text, kind: "equal" }]);
      } else {
        renderDiffLine(diffView, "is-unchanged", row.newLine, " ", [{ text: row.text, kind: "equal" }]);
      }
    }
  });
}

function renderDiffLine(
  container: HTMLElement,
  cls: string,
  lineNo: number | undefined,
  marker: string,
  segments: InlineSegment[]
): void {
  const lineEl = container.createDiv({ cls: `audit-diff-line ${cls}` });
  lineEl.createSpan({ cls: "audit-diff-gutter", text: lineNo !== undefined ? String(lineNo) : "" });
  lineEl.createSpan({ cls: "audit-diff-marker", text: marker });
  const textEl = lineEl.createSpan({ cls: "audit-diff-text" });

  if (segments.length === 0 || (segments.length === 1 && segments[0].text === "")) {
    textEl.setText("\u00A0");
    return;
  }

  for (const seg of segments) {
    if (seg.kind === "del") {
      textEl.createSpan({ cls: "audit-diff-inline-del", text: seg.text });
    } else if (seg.kind === "add") {
      textEl.createSpan({ cls: "audit-diff-inline-add", text: seg.text });
    } else {
      textEl.appendText(seg.text);
    }
  }
}
