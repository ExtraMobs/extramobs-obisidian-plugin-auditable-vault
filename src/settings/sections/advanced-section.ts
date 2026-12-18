import { Setting } from "obsidian";
import { promptResetRepository } from "../../ui/reset-repo-modal";
import { createSection, type SettingsSectionContext } from "./section-context";

/** Canal, relays, logs e reset do repositório. */
export function renderAdvancedSection(containerEl: HTMLElement, { app, host }: SettingsSectionContext): void {
  const section = createSection(containerEl, "Avançado", "h4");
  const sync = host.settings.syncChain;

  if (sync.enabled) {
    new Setting(section)
      .setName("Nome do canal")
      .setDesc(
        "Canal vinculado à chave desta cadeia. Para usar outro canal, saia da cadeia e entre ou crie novamente."
      )
      .addText((text) => {
        text.setValue(sync.topic);
        text.inputEl.readOnly = true;
        text.inputEl.addClass("audit-ipns-readonly");
      });

    new Setting(section)
      .setName("Servidores de apoio (relays opcionais)")
      .setDesc("Um endereço por linha. A conexão direta entre aparelhos é sempre tentada primeiro.")
      .addTextArea((area) =>
        area
          .setPlaceholder("/dns4/relay.exemplo/tcp/443/wss/p2p/...")
          .setValue(sync.relayMultiaddrs.join("\n"))
          .onChange(async (value) => {
            sync.relayMultiaddrs = value
              .split(/\r?\n/)
              .map((s) => s.trim())
              .filter(Boolean);
            await host.saveSettings();
          })
      );

    new Setting(section)
      .setName("Logs da cadeia de sincronização (última semana)")
      .setDesc("Logs locais de todas as operações de sincronização nos últimos 7 dias, separados em páginas.")
      .addButton((btn) =>
        btn.setButtonText("Ver logs").onClick(() => {
          host.openRecentLogsModal();
        })
      );
  }

  new Setting(section)
    .setName("Resetar repositório")
    .setDesc(
      sync.enabled
        ? "Apaga todo o histórico de auditoria (commits e branches) para recomeçar do zero. Este reset será replicado para a cadeia de dispositivos."
        : "Apaga todo o histórico de auditoria (commits e branches) para recomeçar do zero."
    )
    .addButton((btn) =>
      btn
        .setButtonText("Resetar repositório")
        .setWarning()
        .onClick(async () => {
          const choice = await promptResetRepository(app, { inSyncChain: sync.enabled });
          if (!choice.confirmed) return;
          await host.sync?.resetRepository(choice.clearVault);
        })
    );
}
