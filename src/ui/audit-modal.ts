import { App, Modal, Notice } from "obsidian";
import type { AuditController } from "../audit/audit-controller";
import type { AuditBranch, AuditCommit, IGitHistoryReader } from "../git/types";
import { buildCommitGraph, getBranchColor, type GraphNode } from "./commit-graph";
import { type PreviewViewMode, renderCommitPreview } from "./diff-preview-renderer";
import { renderCommitGraphSvg } from "./graph-svg-renderer";

/**
 * Modal de inspeção do histórico de auditoria da nota ativa.
 * Depende apenas de `IGitHistoryReader` (ISP) e delega SVG e Diff para renderers dedicados.
 */
export class AuditHistoryModal extends Modal {
  private selectedCommitSha: string | null = null;
  private viewMode: PreviewViewMode = "diff";
  private branches: AuditBranch[] = [];
  private logsByBranch = new Map<string, AuditCommit[]>();
  private activeBranch: string | null = null;
  private activeCommitSha: string | null = null;

  constructor(
    app: App,
    private readonly vaultPath: string,
    private readonly reader: IGitHistoryReader,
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
        const log = await this.reader.getLog(branch.name, 100);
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
      this.mountPreview(previewPane, null);
      return;
    }

    const graphContainer = graphPane.createDiv({ cls: "audit-graph-container" });
    const svg = renderCommitGraphSvg(graph, {
      selectedCommitSha: this.selectedCommitSha,
      activeCommitSha: this.activeCommitSha,
      onSelectCommit: (sha) => {
        this.selectedCommitSha = sha;
        this.render();
      },
    });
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

    this.mountPreview(previewPane, selectedNode);
    graphPane.scrollTop = prevScrollTop;
    graphPane.scrollLeft = prevScrollLeft;
  }

  private mountPreview(container: HTMLElement, selectedNode: GraphNode | null): void {
    renderCommitPreview(container, {
      vaultPath: this.vaultPath,
      reader: this.reader,
      selectedNode,
      getViewMode: () => this.viewMode,
      setViewMode: (mode) => {
        this.viewMode = mode;
      },
      isStillSelected: (sha, mode) => this.selectedCommitSha === sha && this.viewMode === mode,
      onCheckout: async (branchName, commitSha) => {
        const res = await this.controller.checkoutCommit(this.vaultPath, branchName, commitSha);
        if (!res) {
          new Notice("Não foi possível restaurar o commit selecionado.");
          return;
        }
        await this.onApplyCheckout(res.branchName, res.commitSha, res.content);
        new Notice(`Checkout aplicado: ${res.branchName} @ ${res.commitSha.slice(0, 7)}`);
        this.close();
      },
    });
  }
}
