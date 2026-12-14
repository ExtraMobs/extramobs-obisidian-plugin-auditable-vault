import { App, Modal, Setting } from "obsidian";

export interface ResetRepoChoice {
  confirmed: boolean;
  clearVault: boolean;
}

class ResetRepoModal extends Modal {
  private clearVault = false;
  private settled = false;

  constructor(
    app: App,
    private readonly inSyncChain: boolean,
    private readonly onResolve: (choice: ResetRepoChoice) => void
  ) {
    super(app);
  }

  onOpen(): void {
    const { contentEl } = this;
    contentEl.empty();

    contentEl.createEl("h3", { text: "Resetar repositório de auditoria" });

    contentEl.createEl("p", {
      text: "Esta ação apaga permanentemente todo o histórico de commits, branches e blocos IPLD locais, recomeçando a auditoria do zero.",
    });

    contentEl.createEl("p", {
      cls: "mod-muted",
      text: "Por padrão, apenas os dados de auditoria são limpos e suas notas do vault permanecem intactas.",
    });

    if (this.inSyncChain) {
      const warningEl = contentEl.createDiv({ cls: "audit-reset-chain-warning" });
      warningEl.createEl("strong", { text: "Atenção — cadeia de sincronização ativa" });
      warningEl.createEl("p", {
        text: "Este reset será replicado automaticamente para todos os dispositivos conectados nesta cadeia de sincronização.",
      });
    }

    const clearVaultSetting = new Setting(contentEl)
      .setName("Também apagar todas as notas (.md) do vault")
      .setDesc(
        this.inSyncChain
          ? "Se marcada, todas as notas Markdown serão apagadas neste dispositivo e nos demais dispositivos conectados na cadeia."
          : "Se marcada, todas as notas Markdown do vault também serão apagadas permanentemente."
      );

    const checkbox = clearVaultSetting.controlEl.createEl("input", {
      type: "checkbox",
      cls: "audit-reset-checkbox",
    });
    checkbox.checked = false;
    checkbox.setAttribute("aria-label", "Também apagar todas as notas (.md) do vault");
    checkbox.addEventListener("change", () => {
      this.clearVault = checkbox.checked;
    });

    const actions = contentEl.createDiv({ cls: "audit-reset-actions" });

    const cancelBtn = actions.createEl("button", { text: "Cancelar" });
    cancelBtn.addEventListener("click", () => {
      this.finish({ confirmed: false, clearVault: false });
    });

    const confirmBtn = actions.createEl("button", {
      text: "Resetar repositório",
      cls: "mod-warning",
    });
    confirmBtn.addEventListener("click", () => {
      this.finish({ confirmed: true, clearVault: this.clearVault });
    });
  }

  private finish(choice: ResetRepoChoice): void {
    if (this.settled) return;
    this.settled = true;
    this.close();
    this.onResolve(choice);
  }

  onClose(): void {
    this.contentEl.empty();
    if (!this.settled) {
      this.settled = true;
      this.onResolve({ confirmed: false, clearVault: false });
    }
  }
}

export function promptResetRepository(
  app: App,
  options: { inSyncChain: boolean }
): Promise<ResetRepoChoice> {
  return new Promise((resolve) => {
    new ResetRepoModal(app, options.inSyncChain, resolve).open();
  });
}
