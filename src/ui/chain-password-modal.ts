import { App, Modal, Notice, Setting } from "obsidian";

export type ChainPasswordModalMode = "setup" | "unlock";

export type ChainSetupResult =
  | { action: "create"; password: string }
  | { action: "join"; inviteCode: string; password: string };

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
      text: isSetup ? "Definir senha da cadeia" : "Desbloquear cadeia de sincronização",
    });

    contentEl.createEl("p", {
      text: isSetup
        ? "A senha da cadeia nunca pode ser alterada nem recuperada. Guarde-a em um local seguro antes de continuar."
        : "Digite a senha da sua cadeia de sincronização para reconectar nesta sessão.",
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

export class ChainSetupModal extends Modal {
  private step: "choose" | "create" | "join" = "choose";
  private password = "";
  private confirmPassword = "";
  private inviteCode = "";
  private settled = false;

  constructor(
    app: App,
    private readonly onResolve: (result: ChainSetupResult | null) => void
  ) {
    super(app);
  }

  onOpen(): void {
    this.render();
  }

  onClose(): void {
    this.contentEl.empty();
    if (!this.settled) {
      this.settled = true;
      this.onResolve(null);
    }
  }

  private render(): void {
    const { contentEl } = this;
    contentEl.empty();

    if (this.step === "choose") {
      contentEl.createEl("h3", { text: "Ativar sincronização em cadeia" });
      contentEl.createEl("p", {
        text: "Escolha se deseja iniciar uma nova cadeia neste cofre ou conectar este dispositivo a uma cadeia já existente.",
      });

      const grid = contentEl.createDiv({ cls: "audit-setup-choice-grid" });

      new Setting(grid)
        .setName("Criar uma nova cadeia")
        .setDesc("Gera uma cadeia nova protegida por senha para sincronizar com seus outros aparelhos.")
        .addButton((btn) =>
          btn
            .setButtonText("Criar nova")
            .setCta()
            .onClick(() => {
              this.step = "create";
              this.render();
            })
        );

      new Setting(grid)
        .setName("Entrar em cadeia existente")
        .setDesc("Use o código de convite gerado em outro dispositivo e a senha da cadeia.")
        .addButton((btn) =>
          btn.setButtonText("Entrar por convite").onClick(() => {
            this.step = "join";
            this.render();
          })
        );

      new Setting(contentEl).addButton((btn) =>
        btn.setButtonText("Cancelar").onClick(() => {
          this.close();
        })
      );
      return;
    }

    if (this.step === "create") {
      contentEl.createEl("h3", { text: "Criar uma nova cadeia" });
      contentEl.createEl("p", {
        text: "A senha da cadeia nunca pode ser alterada nem recuperada. Guarde-a em um local seguro antes de continuar.",
      });

      const submitCreate = () => {
        if (!this.password) {
          new Notice("Digite a senha da cadeia.");
          return;
        }
        if (this.password !== this.confirmPassword) {
          new Notice("As senhas digitadas não coincidem.");
          return;
        }
        this.settled = true;
        this.close();
        this.onResolve({ action: "create", password: this.password });
      };

      new Setting(contentEl).setName("Senha da cadeia").addText((text) => {
        text.inputEl.type = "password";
        text.setPlaceholder("Digite a senha").setValue(this.password);
        text.onChange((val) => {
          this.password = val;
        });
        window.setTimeout(() => text.inputEl.focus(), 20);
      });

      new Setting(contentEl).setName("Confirmar senha").addText((text) => {
        text.inputEl.type = "password";
        text.setPlaceholder("Repita a senha").setValue(this.confirmPassword);
        text.onChange((val) => {
          this.confirmPassword = val;
        });
        text.inputEl.addEventListener("keydown", (ev) => {
          if (ev.key === "Enter") {
            ev.preventDefault();
            submitCreate();
          }
        });
      });

      new Setting(contentEl)
        .addButton((btn) =>
          btn.setButtonText("Voltar").onClick(() => {
            this.step = "choose";
            this.render();
          })
        )
        .addButton((btn) =>
          btn
            .setButtonText("Criar cadeia")
            .setCta()
            .onClick(submitCreate)
        );
      return;
    }

    contentEl.createEl("h3", { text: "Entrar em cadeia existente" });
    contentEl.createEl("p", {
      text: "Cole o código de convite gerado no outro dispositivo e informe a senha da cadeia.",
    });

    const submitJoin = () => {
      if (!this.inviteCode.trim()) {
        new Notice("Cole o código de convite.");
        return;
      }
      if (!this.password) {
        new Notice("Digite a senha da cadeia.");
        return;
      }
      this.settled = true;
      this.close();
      this.onResolve({
        action: "join",
        inviteCode: this.inviteCode.trim(),
        password: this.password,
      });
    };

    new Setting(contentEl).setName("Código de convite").addText((text) => {
      text.setPlaceholder("extramobs-sync://<sha256>").setValue(this.inviteCode);
      text.onChange((val) => {
        this.inviteCode = val;
      });
      window.setTimeout(() => text.inputEl.focus(), 20);
    });

    new Setting(contentEl).setName("Senha da cadeia").addText((text) => {
      text.inputEl.type = "password";
      text.setPlaceholder("Digite a senha").setValue(this.password);
      text.onChange((val) => {
        this.password = val;
      });
      text.inputEl.addEventListener("keydown", (ev) => {
        if (ev.key === "Enter") {
          ev.preventDefault();
          submitJoin();
        }
      });
    });

    new Setting(contentEl)
      .addButton((btn) =>
        btn.setButtonText("Voltar").onClick(() => {
          this.step = "choose";
          this.render();
        })
      )
      .addButton((btn) =>
        btn
          .setButtonText("Entrar na cadeia")
          .setCta()
          .onClick(submitJoin)
      );
  }
}

export class ConfirmLeaveChainModal extends Modal {
  private settled = false;

  constructor(
    app: App,
    private readonly onResolve: (confirmed: boolean) => void
  ) {
    super(app);
  }

  onOpen(): void {
    const { contentEl } = this;
    contentEl.empty();

    contentEl.createEl("h3", { text: "Sair da cadeia de sincronização?" });
    contentEl.createEl("p", {
      text: "Este dispositivo sairá da cadeia de sincronização. A sincronização será desativada e as credenciais e configurações da cadeia serão removidas deste aparelho, mas o repositório local e todo o histórico das suas notas permanecerão intactos.",
    });

    new Setting(contentEl)
      .addButton((btn) =>
        btn.setButtonText("Cancelar").onClick(() => {
          this.close();
        })
      )
      .addButton((btn) =>
        btn
          .setButtonText("Sair da cadeia")
          .setWarning()
          .onClick(() => {
            this.settled = true;
            this.close();
            this.onResolve(true);
          })
      );
  }

  onClose(): void {
    this.contentEl.empty();
    if (!this.settled) {
      this.settled = true;
      this.onResolve(false);
    }
  }
}

export class ChainJoinProgressModal extends Modal {
  private stageEl: HTMLElement | null = null;
  private peerEl: HTMLElement | null = null;
  private isOpen = false;
  private finishedNormally = false;
  private notifiedBackground = false;
  private stageText = "Validando convite e preparando nó P2P...";
  private peerText = "Aguardando descoberta de dispositivos na rede IPFS...";

  constructor(
    app: App,
    private readonly onContinueInBackground?: () => void
  ) {
    super(app);
  }

  onOpen(): void {
    this.isOpen = true;
    this.finishedNormally = false;
    this.notifiedBackground = false;
    const { contentEl } = this;
    contentEl.empty();

    contentEl.createEl("h3", { text: "Sincronizando com a cadeia" });

    const statusBox = contentEl.createDiv({ cls: "audit-join-progress-status" });
    statusBox.createDiv({ cls: "audit-join-spinner" });

    const textCol = statusBox.createDiv({ cls: "audit-join-progress-texts" });
    this.stageEl = textCol.createEl("div", {
      text: this.stageText,
      cls: "audit-join-progress-stage",
    });
    this.peerEl = textCol.createEl("div", {
      text: this.peerText,
      cls: "audit-join-progress-peers",
    });

    new Setting(contentEl).addButton((btn) =>
      btn.setButtonText("Continuar em segundo plano").onClick(() => {
        this.close();
      })
    );
  }

  setStage(text: string): void {
    this.stageText = text;
    if (this.stageEl) {
      this.stageEl.setText(text);
    }
  }

  setPeerInfo(text: string): void {
    this.peerText = text;
    if (this.peerEl) {
      this.peerEl.setText(text);
    }
  }

  finish(): void {
    this.finishedNormally = true;
    if (this.isOpen) {
      this.close();
    }
  }

  onClose(): void {
    this.isOpen = false;
    this.stageEl = null;
    this.peerEl = null;
    this.contentEl.empty();
    if (!this.finishedNormally && !this.notifiedBackground) {
      this.notifiedBackground = true;
      this.onContinueInBackground?.();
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

export function promptChainSetup(app: App): Promise<ChainSetupResult | null> {
  return new Promise((resolve) => {
    new ChainSetupModal(app, resolve).open();
  });
}

export function confirmLeaveChain(app: App): Promise<boolean> {
  return new Promise((resolve) => {
    new ConfirmLeaveChainModal(app, resolve).open();
  });
}
