import { App, Modal, Notice } from "obsidian";
import type { AuditController } from "../audit/audit-controller";
import type { AuditBranch, AuditCommit, GitHistoryReader } from "../git/types";
import { buildCommitGraph, getBranchColor } from "./commit-graph";
import { presentCommit } from "./commit-presenter";
import { type PreviewTarget, type PreviewViewMode, renderCommitPreview } from "./diff-preview-renderer";
import {
  renderCommitGraphSvg,
  renderLinearTimelineSvg,
  updateGraphSvgSelection,
} from "./graph-svg-renderer";
import { buildLinearTimeline } from "./linear-timeline";
import { formatLocalDateTime } from "./time-format";

const LOG_PAGE_SIZE = 200;
type HistoryViewMode = "linear" | "graph";

/**
 * Modal de inspeção do histórico de auditoria da nota ativa.
 * Modo padrão `linear` (branch virtual unificada com passos de `Ctrl+Z` repetidos)
 * com alternância para o modo `graph` (grafo multi-branch real).
 */
export interface AuditModalDeviceContext {
  localDeviceIpns?: string | null;
  resolveDeviceName?: (ipnsKey: string) => string | null;
}

export class AuditHistoryModal extends Modal {
  private historyMode: HistoryViewMode = "linear";
  private selectedKey: string | null = null;
  private activeKey: string | null = null;
  private viewMode: PreviewViewMode = "diff";
  private logLimit = LOG_PAGE_SIZE;
  private hasMoreCommits = false;
  private branches: AuditBranch[] = [];
  private logsByBranch = new Map<string, AuditCommit[]>();
  private activeBranch: string | null = null;
  private activeCommitSha: string | null = null;
  private targetByKey = new Map<string, PreviewTarget>();
  private rowByKey = new Map<string, HTMLElement>();
  private graphSvg: SVGSVGElement | null = null;
  private previewPane: HTMLElement | null = null;

  constructor(
    app: App,
    private readonly vaultPath: string,
    private readonly reader: GitHistoryReader,
    private readonly controller: AuditController,
    private readonly onApplyCheckout: (branchName: string, commitSha: string, content: string) => Promise<void>,
    private readonly deviceContext: AuditModalDeviceContext = {}
  ) {
    super(app);
  }

  private formatTipBadgeLabel(branch: AuditBranch): string {
    const base = `PONTA #${branch.sequence}`;
    if (!branch.deviceIpns) return base;
    if (this.deviceContext.localDeviceIpns && branch.deviceIpns === this.deviceContext.localDeviceIpns) {
      const localName = this.deviceContext.resolveDeviceName?.(branch.deviceIpns);
      return localName ? `${base} · ${localName} (Este)` : `${base} (Este)`;
    }
    const resolved = this.deviceContext.resolveDeviceName?.(branch.deviceIpns);
    return `${base} · ${resolved || branch.deviceIpns.slice(0, 10)}`;
  }

  async onOpen(): Promise<void> {
    this.modalEl.addClass("audit-history-modal-container");
    const state = await this.controller.getFileAuditState(this.vaultPath);
    this.branches = state.branches;
    this.activeBranch = state.activeBranch;
    this.activeCommitSha = state.activeCommitSha;

    await this.loadLogs();
    this.render();
  }

  onClose(): void {
    this.targetByKey.clear();
    this.rowByKey.clear();
    this.graphSvg = null;
    this.previewPane = null;
    this.contentEl.empty();
  }

  private async loadLogs(): Promise<void> {
    let anyTruncated = false;
    await Promise.all(
      this.branches.map(async (branch) => {
        const log = await this.reader.getLog(branch.name, this.logLimit);
        if (log.length >= this.logLimit) {
          anyTruncated = true;
        }
        this.logsByBranch.set(branch.name, log);
      })
    );
    this.hasMoreCommits = anyTruncated;
  }

  private render(): void {
    const { contentEl } = this;
    const prevGraphPane = contentEl.querySelector<HTMLElement>(".audit-graph-pane");
    const prevScrollTop = prevGraphPane?.scrollTop ?? 0;
    const prevScrollLeft = prevGraphPane?.scrollLeft ?? 0;

    this.targetByKey.clear();
    this.rowByKey.clear();
    this.graphSvg = null;

    contentEl.empty();
    contentEl.addClass("audit-history-modal");

    this.renderTopBar(contentEl);

    if (this.branches.length === 0) {
      contentEl.createDiv({
        cls: "audit-empty",
        text: "Nenhum histórico Git registrado para esta nota ainda.",
      });
      return;
    }

    const body = contentEl.createDiv({ cls: "audit-modal-body" });
    const graphPane = body.createDiv({ cls: "audit-graph-pane" });
    const previewPane = body.createDiv({ cls: "audit-preview-pane" });
    this.previewPane = previewPane;

    if (this.historyMode === "linear") {
      this.renderLinearPane(graphPane);
    } else {
      this.renderGraphPane(graphPane);
    }

    if (this.hasMoreCommits) {
      const loadMoreBtn = graphPane.createEl("button", {
        cls: "audit-load-more-btn",
        text: "Carregar mais commits",
      });
      loadMoreBtn.addEventListener("click", async () => {
        loadMoreBtn.disabled = true;
        loadMoreBtn.setText("Carregando...");
        this.logLimit += LOG_PAGE_SIZE;
        await this.loadLogs();
        this.render();
      });
    }

    const selectedTarget = this.selectedKey ? (this.targetByKey.get(this.selectedKey) ?? null) : null;
    this.mountPreview(previewPane, selectedTarget);

    graphPane.scrollTop = prevScrollTop;
    graphPane.scrollLeft = prevScrollLeft;
  }

  private renderTopBar(contentEl: HTMLElement): void {
    const topBar = contentEl.createDiv({ cls: "audit-modal-topbar" });
    const headerLeft = topBar.createDiv({ cls: "audit-modal-header" });
    headerLeft.createEl("h2", { text: "Histórico de Auditoria" });
    headerLeft.createDiv({
      cls: "audit-modal-meta",
      text: `Arquivo: ${this.vaultPath} | Branch ativa: ${this.activeBranch ?? "-"} | Commit: ${
        this.activeCommitSha ? this.activeCommitSha.slice(0, 7) : "-"
      } | Branches: ${this.branches.length}`,
    });

    if (this.branches.length === 0) return;

    const modeSwitch = topBar.createDiv({ cls: "audit-view-toggle" });
    const linearBtn = modeSwitch.createEl("button", {
      cls: "audit-toggle-btn",
      text: "Linear",
    });
    if (this.historyMode === "linear") linearBtn.addClass("is-active");
    linearBtn.addEventListener("click", () => {
      if (this.historyMode !== "linear") {
        this.historyMode = "linear";
        this.selectedKey = null;
        this.render();
      }
    });

    const graphBtn = modeSwitch.createEl("button", {
      cls: "audit-toggle-btn",
      text: "Grafo",
    });
    if (this.historyMode === "graph") graphBtn.addClass("is-active");
    graphBtn.addEventListener("click", () => {
      if (this.historyMode !== "graph") {
        this.historyMode = "graph";
        this.selectedKey = this.activeCommitSha;
        this.render();
      }
    });
  }

  private renderLinearPane(graphPane: HTMLElement): void {
    const timeline = buildLinearTimeline(
      this.branches,
      this.logsByBranch,
      this.activeCommitSha,
      this.deviceContext.localDeviceIpns
    );
    if (timeline.rowCount === 0) {
      graphPane.createDiv({ cls: "audit-empty", text: "Nenhum commit nesta visualização." });
      return;
    }

    const activeStep = timeline.steps.find((s) => s.isActive);
    this.activeKey = activeStep?.stepId ?? null;
    if (!this.selectedKey || !timeline.steps.some((s) => s.stepId === this.selectedKey)) {
      this.selectedKey = this.activeKey ?? timeline.steps[0].stepId;
    }

    const branchLaneMap = new Map<string, number>();
    this.branches.forEach((b, idx) => branchLaneMap.set(b.name, idx));

    const container = graphPane.createDiv({ cls: "audit-graph-container" });
    const svg = renderLinearTimelineSvg(timeline, {
      selectedStepId: this.selectedKey,
      onSelectStep: (stepId) => this.selectItem(stepId),
    });
    this.graphSvg = svg;
    container.appendChild(svg);

    const rowsList = container.createDiv({ cls: "audit-graph-rows" });
    for (const step of timeline.steps) {
      this.targetByKey.set(step.stepId, {
        selectionKey: step.stepId,
        commit: step.commit,
        branchName: step.branchName,
        diffBaseSha: step.diffBaseSha,
        isUndoRepeat: step.isUndoRepeat,
      });

      const rowEl = rowsList.createDiv({ cls: "audit-commit-row" });
      if (step.isUndoRepeat) {
        rowEl.addClass("is-undo-step");
      }
      if (step.stepId === this.selectedKey) {
        rowEl.addClass("is-selected");
      }
      this.rowByKey.set(step.stepId, rowEl);

      const presentation = presentCommit(step.commit, { isUndoRepeat: step.isUndoRepeat });

      const topRow = rowEl.createDiv({ cls: "audit-commit-top" });
      const shaSpan = topRow.createSpan({
        cls: "audit-commit-sha",
        text: step.commit.sha.slice(0, 7),
      });
      shaSpan.style.color = step.color;

      topRow.createSpan({
        cls: `audit-badge ${presentation.groupBadgeClass}`,
        text: presentation.groupLabel,
      });

      if (step.isActive) {
        topRow.createSpan({ cls: "audit-badge is-current", text: "ATUAL" });
      }
      if (step.isUndoRepeat) {
        topRow.createSpan({ cls: "audit-badge is-undo", text: "↩ Ctrl+Z" });
      }
      for (const tipBranch of step.tipOfBranches) {
        const tipBadge = topRow.createSpan({
          cls: "audit-badge is-tip",
          text: this.formatTipBadgeLabel(tipBranch),
        });
        const tipLane = branchLaneMap.get(tipBranch.name) ?? 0;
        tipBadge.style.borderColor = getBranchColor(tipLane);
      }

      if (presentation.displayText !== null) {
        const msgEl = rowEl.createDiv({ cls: "audit-commit-msg", text: presentation.displayText });
        msgEl.setAttr("title", presentation.tooltip);
      } else {
        rowEl.setAttr("title", presentation.tooltip);
      }
      rowEl.createDiv({ cls: "audit-commit-date", text: formatLocalDateTime(step.commit.timestampMs, true) });

      rowEl.addEventListener("click", () => this.selectItem(step.stepId));
    }
  }

  private renderGraphPane(graphPane: HTMLElement): void {
    const graph = buildCommitGraph(
      this.branches,
      this.logsByBranch,
      this.deviceContext.localDeviceIpns
    );
    if (graph.rowCount === 0) {
      graphPane.createDiv({ cls: "audit-empty", text: "Nenhum commit nesta visualização." });
      return;
    }

    this.activeKey = this.activeCommitSha;
    if (!this.selectedKey || !graph.nodes.some((n) => n.commit.sha === this.selectedKey)) {
      this.selectedKey = this.activeCommitSha ?? graph.nodes[0].commit.sha;
    }

    const branchLaneMap = new Map<string, number>();
    this.branches.forEach((b, idx) => branchLaneMap.set(b.name, idx));

    const graphContainer = graphPane.createDiv({ cls: "audit-graph-container" });
    const svg = renderCommitGraphSvg(graph, {
      selectedCommitSha: this.selectedKey,
      activeCommitSha: this.activeCommitSha,
      onSelectCommit: (sha) => this.selectItem(sha),
    });
    this.graphSvg = svg;
    graphContainer.appendChild(svg);

    const rowsList = graphContainer.createDiv({ cls: "audit-graph-rows" });
    for (const node of graph.nodes) {
      const sha = node.commit.sha;
      this.targetByKey.set(sha, {
        selectionKey: sha,
        commit: node.commit,
        branchName: node.branchName,
        diffBaseSha: node.commit.parentSha,
      });

      const rowEl = rowsList.createDiv({ cls: "audit-commit-row" });
      this.rowByKey.set(sha, rowEl);
      if (sha === this.selectedKey) {
        rowEl.addClass("is-selected");
      }

      const presentation = presentCommit(node.commit);

      const topRow = rowEl.createDiv({ cls: "audit-commit-top" });
      const shaSpan = topRow.createSpan({
        cls: "audit-commit-sha",
        text: sha.slice(0, 7),
      });
      shaSpan.style.color = node.color;

      topRow.createSpan({
        cls: `audit-badge ${presentation.groupBadgeClass}`,
        text: presentation.groupLabel,
      });

      if (sha === this.activeCommitSha) {
        topRow.createSpan({ cls: "audit-badge is-current", text: "ATUAL" });
      }

      for (const tipBranch of node.tipOfBranches) {
        const tipBadge = topRow.createSpan({
          cls: "audit-badge is-tip",
          text: this.formatTipBadgeLabel(tipBranch),
        });
        const tipLane = branchLaneMap.get(tipBranch.name) ?? node.lane;
        tipBadge.style.borderColor = getBranchColor(tipLane);
      }

      if (presentation.displayText !== null) {
        const msgEl = rowEl.createDiv({
          cls: "audit-commit-msg",
          text: presentation.displayText,
        });
        msgEl.setAttr("title", presentation.tooltip);
      } else {
        rowEl.setAttr("title", presentation.tooltip);
      }
      rowEl.createDiv({ cls: "audit-commit-date", text: formatLocalDateTime(node.commit.timestampMs, true) });

      rowEl.addEventListener("click", () => this.selectItem(sha));
    }
  }

  private selectItem(key: string): void {
    if (this.selectedKey === key) return;

    if (this.selectedKey) {
      this.rowByKey.get(this.selectedKey)?.removeClass("is-selected");
    }
    this.selectedKey = key;
    this.rowByKey.get(key)?.addClass("is-selected");

    if (this.graphSvg) {
      updateGraphSvgSelection(this.graphSvg, this.selectedKey, this.activeKey);
    }
    if (this.previewPane) {
      this.mountPreview(this.previewPane, this.targetByKey.get(key) ?? null);
    }
  }

  private mountPreview(container: HTMLElement, target: PreviewTarget | null): void {
    renderCommitPreview(container, {
      vaultPath: this.vaultPath,
      reader: this.reader,
      target,
      getViewMode: () => this.viewMode,
      setViewMode: (mode) => {
        this.viewMode = mode;
      },
      isStillSelected: (key, mode) => this.selectedKey === key && this.viewMode === mode,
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
