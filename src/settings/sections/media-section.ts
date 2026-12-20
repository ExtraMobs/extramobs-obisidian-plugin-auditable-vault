import { Setting } from "obsidian";
import { createSection, type SettingsSectionContext } from "./section-context";

/** Mídias (imagens, PDFs, áudio…) citadas nas notas: quando baixar e limite de tamanho, por aparelho. */
export function renderMediaSection(containerEl: HTMLElement, { host }: SettingsSectionContext): void {
  const section = createSection(containerEl, "Mídias");
  const sync = host.settings.syncChain;

  section.createEl("p", {
    cls: "setting-item-description",
    text:
      "Só entram no histórico arquivos que alguma nota cita (com ![[...]] ou link). O histórico guarda o " +
      "identificador de cada versão; o conteúdo vem cifrado de outro aparelho da cadeia que o tenha.",
  });

  new Setting(section)
    .setName("Baixar mídias de outros aparelhos")
    .setDesc(
      "Ao abrir a nota: baixa, na ordem em que aparecem, só as mídias da nota aberta. " +
        "Automático: baixa todas assim que chegam (útil num computador que guarda tudo)."
    )
    .addDropdown((dropdown) =>
      dropdown
        .addOption("on-demand", "Ao abrir a nota")
        .addOption("automatic", "Automático")
        .setValue(sync.mediaDownload)
        .onChange(async (value) => {
          sync.mediaDownload = value === "automatic" ? "automatic" : "on-demand";
          await host.saveSettings();
        })
    );

  new Setting(section)
    .setName("Tamanho máximo por mídia (MB)")
    .setDesc("Mídias maiores não entram no histórico nem são baixadas. 0 = sem limite.")
    .addText((text) =>
      text
        .setPlaceholder("0")
        .setValue(String(sync.mediaMaxSizeMb))
        .onChange(async (value) => {
          const parsed = Number(value.replace(",", "."));
          sync.mediaMaxSizeMb = Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
          await host.saveSettings();
        })
    );
}
