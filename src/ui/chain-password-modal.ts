import { App, Modal, Notice, Setting } from "obsidian";

export type ChainPasswordModalMode = "setup" | "unlock";

export class ChainPasswordModal extends Modal {
  private password = "";
  private confirmPassword = "";
  private settled = false;

  constructor(
    app: App,
    private readonly mode: ChainPasswordModalMode,
    private readonly onResolve: (password: string | null) => void
  ) {
    super(app);
  }

  onOpen(): void {
    const { contentEl } = this;
    contentEl.empty();

    const isSetup = this.mode === "setup";
    contentEl.createEl("h3", {
      text: isSetup ? "Definir senha da cadeia" : "Senha da cadeia",
    });

    contentEl.createEl("p", {
      text: isSetup
        ? "A senha da cadeia nunca pode ser alterada nem recuperada. Guarde-a em um local seguro antes de continuar."
        : "Digite a senha da sua cadeia de sincronização para desbloquear esta sessão.",
    });

    const submit = () => {
      if (!this.password) {
        new Notice("Digite a senha da cadeia.");
        return;
      }
      if (isSetup && this.password !== this.confirmPassword) {
        new Notice("As senhas digitadas não coincidem.");
        return;
      }
      this.settled = true;
      this.close();
      this.onResolve(this.password);
    };

    new Setting(contentEl).setName("Senha da cadeia").addText((text) => {
      text.inputEl.type = "password";
      text.setPlaceholder("Digite a senha");
      text.onChange((val) => {
        this.password = val;
      });
      text.inputEl.addEventListener("keydown", (ev) => {
        if (ev.key === "Enter" && !isSetup) {
          ev.preventDefault();
          submit();
        }
      });
      window.setTimeout(() => text.inputEl.focus(), 20);
    });

    if (isSetup) {
      new Setting(contentEl).setName("Confirmar senha").addText((text) => {
        text.inputEl.type = "password";
        text.setPlaceholder("Repita a senha");
        text.onChange((val) => {
          this.confirmPassword = val;
        });
        text.inputEl.addEventListener("keydown", (ev) => {
          if (ev.key === "Enter") {
            ev.preventDefault();
            submit();
          }
        });
      });
    }

    new Setting(contentEl)
      .addButton((btn) =>
        btn.setButtonText("Cancelar").onClick(() => {
          this.close();
        })
      )
      .addButton((btn) =>
        btn
          .setButtonText("Confirmar")
          .setCta()
          .onClick(submit)
      );
  }

  onClose(): void {
    this.contentEl.empty();
    if (!this.settled) {
      this.settled = true;
      this.onResolve(null);
    }
  }
}

export function promptChainPassword(
  app: App,
  mode: ChainPasswordModalMode
): Promise<string | null> {
  return new Promise((resolve) => {
    new ChainPasswordModal(app, mode, resolve).open();
  });
}
