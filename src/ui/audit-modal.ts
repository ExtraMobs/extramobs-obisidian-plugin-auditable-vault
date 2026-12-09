import { App, Modal, Notice } from "obsidian";
import type { AuditController } from "../audit/audit-controller";
import type { AuditBranch, AuditCommit, IGitAuditEngine } from "../git/types";
import { buildCommitGraph, getBranchColor, type GraphNode } from "./commit-graph";
import { computeDiffStats, computeLineDiff, type InlineSegment } from "./text-diff";

const SVG_NS = "http://www.w3.org/2000/svg";
const ROW_HEIGHT = 46;
const LANE_WIDTH = 18;
const PAD_X = 14;

export class AuditHistoryModal extends Modal {
  private selectedCommitSha: string | null = null;
  private viewMode: "diff" | "full" = "diff";
  private branches: AuditBranch[] = [];
  private logsByBranch = new Map<string, AuditCommit[]>();
  private activeBranch: string | null = null;
  private activeCommitSha: string | null = null;

  constructor(
    app: App,
    private readonly vaultPath: string,
    private readonly engine: IGitAuditEngine,
    private readonly controller: AuditController,
    private readonly onApplyCheckout: (branchName: string, commitSha: string, content: string) => Promise<void>
  ) {
    super(app);
  }

  async onOpen(): Promise<void> {
    this.modalEl.addClass("audit-history-modal-container");
    const state = await this.controller.getFileAuditState(this.vaultPath);
    this.branches = state.branches;
    this.activeBranch = state.activeBranch;
    this.activeCommitSha = state.activeCommitSha;
    this.selectedCommitSha = state.activeCommitSha ?? this.branches[this.branches.length - 1]?.tipSha ?? null;

    await Promise.all(
      this.branches.map(async (branch) => {
        const log = await this.engine.getLog(branch.name, 100);
        this.logsByBranch.set(branch.name, log);
      })
    );

    this.render();
  }

  onClose(): void {
    this.contentEl.empty();
  }

  private render(): void {
    const { contentEl } = this;
    const prevGraphPane = contentEl.querySelector<HTMLElement>(".audit-graph-pane");
    const prevScrollTop = prevGraphPane?.scrollTop ?? 0;
    const prevScrollLeft = prevGraphPane?.scrollLeft ?? 0;

    contentEl.empty();
    contentEl.addClass("audit-history-modal");

    const header = contentEl.createDiv({ cls: "audit-modal-header" });
    header.createEl("h2", { text: "Histórico de Auditoria" });
    header.createDiv({
      cls: "audit-modal-meta",
      text: `Arquivo: ${this.vaultPath} | Branch ativa: ${this.activeBranch ?? "-"} | Commit: ${
        this.activeCommitSha ? this.activeCommitSha.slice(0, 7) : "-"
      }`,
    });

    if (this.branches.length === 0) {
      contentEl.createDiv({
        cls: "audit-empty",
        text: "Nenhum histórico Git registrado para esta nota ainda.",
      });
      return;
    }

    const graph = buildCommitGraph(this.branches, this.logsByBranch);
    const branchLaneMap = new Map<string, number>();
    this.branches.forEach((b, idx) => branchLaneMap.set(b.name, idx));

    const body = contentEl.createDiv({ cls: "audit-modal-body" });
    const graphPane = body.createDiv({ cls: "audit-graph-pane" });
    const previewPane = body.createDiv({ cls: "audit-preview-pane" });

    if (graph.rowCount === 0) {
      graphPane.createDiv({ cls: "audit-empty", text: "Nenhum commit nesta visualização." });
      this.renderPreview(previewPane, null);
      return;
    }

    const graphContainer = graphPane.createDiv({ cls: "audit-graph-container" });
    const svgWidth = graph.laneCount * LANE_WIDTH + PAD_X * 2;
    const svgHeight = graph.rowCount * ROW_HEIGHT;

    const svg = document.createElementNS(SVG_NS, "svg");
    svg.setAttribute("class", "audit-graph-svg");
    svg.setAttribute("width", String(svgWidth));
    svg.setAttribute("height", String(svgHeight));
    svg.setAttribute("viewBox", `0 0 ${svgWidth} ${svgHeight}`);

    // Desenha arestas de baixo para cima (pai -> filho)
    for (const edge of graph.edges) {
      const x1 = PAD_X + edge.fromLane * LANE_WIDTH;
      const y1 = edge.fromRow * ROW_HEIGHT + ROW_HEIGHT / 2;
      const x2 = PAD_X + edge.toLane * LANE_WIDTH;
      const y2 = edge.toRow * ROW_HEIGHT + ROW_HEIGHT / 2;

      const path = document.createElementNS(SVG_NS, "path");
      const d =
        x1 === x2
          ? `M ${x1} ${y1} L ${x2} ${y2}`
          : `M ${x1} ${y1} C ${x1} ${(y1 + y2) / 2}, ${x2} ${(y1 + y2) / 2}, ${x2} ${y2}`;
      path.setAttribute("d", d);
      path.setAttribute("fill", "none");
      path.setAttribute("stroke", edge.color);
      path.setAttribute("stroke-width", "2.2");
      path.setAttribute("stroke-linecap", "round");
      svg.appendChild(path);
    }

    // Desenha nós sobre as arestas
    for (const node of graph.nodes) {
      const cx = PAD_X + node.lane * LANE_WIDTH;
      const cy = node.row * ROW_HEIGHT + ROW_HEIGHT / 2;
      const isSelected = node.commit.sha === this.selectedCommitSha;
      const isCurrent = node.commit.sha === this.activeCommitSha;

      if (isCurrent || isSelected) {
        const ring = document.createElementNS(SVG_NS, "circle");
        ring.setAttribute("cx", String(cx));
        ring.setAttribute("cy", String(cy));
        ring.setAttribute("r", isSelected ? "8" : "7");
        ring.setAttribute("fill", "none");
        ring.setAttribute("stroke", node.color);
        ring.setAttribute("stroke-width", "1.5");
        ring.setAttribute("opacity", isSelected ? "0.95" : "0.6");
        svg.appendChild(ring);
      }

      const circle = document.createElementNS(SVG_NS, "circle");
      circle.setAttribute("cx", String(cx));
      circle.setAttribute("cy", String(cy));
      circle.setAttribute("r", isSelected ? "5" : "4.2");
      circle.setAttribute("fill", node.color);
      circle.setAttribute("stroke", "var(--background-primary)");
      circle.setAttribute("stroke-width", "1.5");
      circle.style.cursor = "pointer";
      circle.addEventListener("click", () => {
        this.selectedCommitSha = node.commit.sha;
        this.render();
      });
      svg.appendChild(circle);
    }

    graphContainer.appendChild(svg);

    const rowsList = graphContainer.createDiv({ cls: "audit-graph-rows" });
    let selectedNode: GraphNode | null = null;

    for (const node of graph.nodes) {
      if (node.commit.sha === this.selectedCommitSha) {
        selectedNode = node;
      }

      const rowEl = rowsList.createDiv({ cls: "audit-commit-row" });
      if (node.commit.sha === this.selectedCommitSha) {
        rowEl.addClass("is-selected");
      }

      const topRow = rowEl.createDiv({ cls: "audit-commit-top" });
      const shaSpan = topRow.createSpan({
        cls: "audit-commit-sha",
        text: node.commit.sha.slice(0, 7),
      });
      shaSpan.style.color = node.color;

      if (node.commit.sha === this.activeCommitSha) {
        topRow.createSpan({ cls: "audit-badge is-current", text: "ATUAL" });
      }

      for (const tipBranch of node.tipOfBranches) {
        const tipBadge = topRow.createSpan({
          cls: "audit-badge is-tip",
          text: `PONTA #${tipBranch.sequence}`,
        });
        const tipLane = branchLaneMap.get(tipBranch.name) ?? node.lane;
        tipBadge.style.borderColor = getBranchColor(tipLane);
      }

      const msgEl = rowEl.createDiv({
        cls: "audit-commit-msg",
        text: node.commit.message || "(sem mensagem)",
      });
      msgEl.setAttr("title", node.commit.message);
      rowEl.createDiv({ cls: "audit-commit-date", text: node.commit.timestamp });

      rowEl.addEventListener("click", () => {
        this.selectedCommitSha = node.commit.sha;
        this.render();
      });
    }

    this.renderPreview(previewPane, selectedNode);
    graphPane.scrollTop = prevScrollTop;
    graphPane.scrollLeft = prevScrollLeft;
  }

  private renderPreview(container: HTMLElement, selectedNode: GraphNode | null): void {
    container.empty();
    if (!selectedNode) {
      container.createDiv({ cls: "audit-empty", text: "Selecione um commit no grafo para visualizar." });
      return;
    }

    const branchName = selectedNode.branchName;
    const commitSha = selectedNode.commit.sha;
    const parentSha = selectedNode.commit.parentSha;
    const mode = this.viewMode;

    const actions = container.createDiv({ cls: "audit-preview-actions" });
    actions.createSpan({
      cls: "audit-preview-title",
      text: `${branchName} @ ${commitSha.slice(0, 7)}`,
    });

    const controls = actions.createDiv({ cls: "audit-preview-controls" });
    const toggleWrap = controls.createDiv({ cls: "audit-view-toggle" });

    const diffBtn = toggleWrap.createEl("button", {
      cls: "audit-toggle-btn",
      text: "Diff",
    });
    if (mode === "diff") diffBtn.addClass("is-active");
    diffBtn.addEventListener("click", () => {
      if (this.viewMode !== "diff") {
        this.viewMode = "diff";
        this.renderPreview(container, selectedNode);
      }
    });

    const fullBtn = toggleWrap.createEl("button", {
      cls: "audit-toggle-btn",
      text: "Conteúdo",
    });
    if (mode === "full") fullBtn.addClass("is-active");
    fullBtn.addEventListener("click", () => {
      if (this.viewMode !== "full") {
        this.viewMode = "full";
        this.renderPreview(container, selectedNode);
      }
    });

    const restoreBtn = controls.createEl("button", {
      cls: "mod-cta",
      text: "Restaurar este ponto (Checkout)",
    });

    const bodyEl = container.createDiv({ cls: "audit-preview-body" });
    bodyEl.createDiv({ cls: "audit-empty", text: "Carregando..." });

    if (mode === "full") {
      void this.engine.readFileAtCommit(this.vaultPath, commitSha).then((content) => {
        if (this.selectedCommitSha !== commitSha || this.viewMode !== "full") return;
        bodyEl.empty();
        bodyEl.createEl("pre", {
          cls: "audit-preview-content",
          text: content ?? "(conteúdo indisponível neste commit)",
        });
      });
    } else {
      void Promise.all([
        this.engine.readFileAtCommit(this.vaultPath, commitSha),
        parentSha ? this.engine.readFileAtCommit(this.vaultPath, parentSha) : Promise.resolve(""),
      ]).then(([currentContent, parentContent]) => {
        if (this.selectedCommitSha !== commitSha || this.viewMode !== "diff") return;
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
            this.renderDiffLine(diffView, "is-modified", row.newLine, "~", row.unifiedSegments);
          } else if (row.type === "removed") {
            this.renderDiffLine(diffView, "is-removed", row.oldLine, "-", [{ text: row.text, kind: "equal" }]);
          } else if (row.type === "added") {
            this.renderDiffLine(diffView, "is-added", row.newLine, "+", [{ text: row.text, kind: "equal" }]);
          } else {
            this.renderDiffLine(diffView, "is-unchanged", row.newLine, " ", [{ text: row.text, kind: "equal" }]);
          }
        }
      });
    }

    restoreBtn.addEventListener("click", async () => {
      const res = await this.controller.checkoutCommit(this.vaultPath, branchName, commitSha);
      if (!res) {
        new Notice("Não foi possível restaurar o commit selecionado.");
        return;
      }
      await this.onApplyCheckout(res.branchName, res.commitSha, res.content);
      new Notice(`Checkout aplicado: ${res.branchName} @ ${res.commitSha.slice(0, 7)}`);
      this.close();
    });
  }

  private renderDiffLine(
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
}
