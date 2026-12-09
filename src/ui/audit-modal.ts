import { App, Modal, Notice } from "obsidian";
import type { AuditController } from "../audit/audit-controller";
import type { AuditBranch, AuditCommit, IGitAuditEngine } from "../git/types";

export class AuditHistoryModal extends Modal {
  private selectedBranch: string | null = null;
  private selectedCommitSha: string | null = null;
  private branches: AuditBranch[] = [];
  private commits: AuditCommit[] = [];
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
    const state = await this.controller.getFileAuditState(this.vaultPath);
    this.branches = state.branches;
    this.activeBranch = state.activeBranch;
    this.activeCommitSha = state.activeCommitSha;
    this.selectedBranch = state.activeBranch ?? this.branches[this.branches.length - 1]?.name ?? null;

    if (this.selectedBranch) {
      await this.loadBranchCommits(this.selectedBranch);
    }

    this.render();
  }

  onClose(): void {
    this.contentEl.empty();
  }

  private async loadBranchCommits(branchName: string): Promise<void> {
    this.selectedBranch = branchName;
    this.commits = await this.engine.getLog(branchName, 100);
    if (branchName === this.activeBranch && this.activeCommitSha) {
      this.selectedCommitSha = this.activeCommitSha;
    } else {
      this.selectedCommitSha = this.commits[0]?.sha ?? null;
    }
  }

  private render(): void {
    const { contentEl } = this;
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

    const branchesBar = contentEl.createDiv({ cls: "audit-branches-bar" });
    branchesBar.createSpan({ cls: "audit-section-label", text: "Branches:" });
    const branchList = branchesBar.createDiv({ cls: "audit-branch-pills" });

    for (const branch of this.branches) {
      const btn = branchList.createEl("button", {
        cls: "audit-branch-pill",
        text: `#${branch.sequence} (${branch.tipSha.slice(0, 7)})`,
      });
      if (branch.name === this.selectedBranch) {
        btn.addClass("is-selected");
      }
      if (branch.name === this.activeBranch) {
        btn.addClass("is-active");
      }
      btn.setAttr("title", branch.name);
      btn.addEventListener("click", async () => {
        await this.loadBranchCommits(branch.name);
        this.render();
      });
    }

    const body = contentEl.createDiv({ cls: "audit-modal-body" });
    const commitsPane = body.createDiv({ cls: "audit-commits-pane" });
    const previewPane = body.createDiv({ cls: "audit-preview-pane" });

    const selectedBranchObj = this.branches.find((b) => b.name === this.selectedBranch);

    for (const commit of this.commits) {
      const item = commitsPane.createDiv({ cls: "audit-commit-item" });
      if (commit.sha === this.selectedCommitSha) {
        item.addClass("is-selected");
      }

      const topRow = item.createDiv({ cls: "audit-commit-top" });
      topRow.createSpan({ cls: "audit-commit-sha", text: commit.sha.slice(0, 7) });

      if (commit.sha === this.activeCommitSha) {
        topRow.createSpan({ cls: "audit-badge is-current", text: "ATUAL" });
      }
      if (selectedBranchObj && commit.sha === selectedBranchObj.tipSha) {
        topRow.createSpan({ cls: "audit-badge is-tip", text: "PONTA" });
      }

      item.createDiv({ cls: "audit-commit-msg", text: commit.message || "(sem mensagem)" });
      item.createDiv({ cls: "audit-commit-date", text: commit.timestamp });

      item.addEventListener("click", () => {
        this.selectedCommitSha = commit.sha;
        this.render();
      });
    }

    this.renderPreview(previewPane);
  }

  private renderPreview(container: HTMLElement): void {
    container.empty();
    if (!this.selectedBranch || !this.selectedCommitSha) {
      container.createDiv({ cls: "audit-empty", text: "Selecione um commit para visualizar." });
      return;
    }

    const branchName = this.selectedBranch;
    const commitSha = this.selectedCommitSha;

    const actions = container.createDiv({ cls: "audit-preview-actions" });
    actions.createSpan({
      cls: "audit-preview-title",
      text: `Prévia (${branchName} @ ${commitSha.slice(0, 7)})`,
    });

    const restoreBtn = actions.createEl("button", {
      cls: "mod-cta",
      text: "Restaurar este ponto (Checkout)",
    });

    const pre = container.createEl("pre", { cls: "audit-preview-content", text: "Carregando..." });

    void this.engine.readFileAtCommit(this.vaultPath, commitSha).then((content) => {
      if (this.selectedCommitSha !== commitSha) return;
      pre.setText(content ?? "(conteúdo indisponível neste commit)");
    });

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
}
