import { Setting } from "obsidian";
import { DEFAULT_SETTINGS } from "../settings-model";
import { createSection, type SettingsSectionContext } from "./section-context";

/** Autor dos commits e aviso de bifurcação. */
export function renderGeneralSection(containerEl: HTMLElement, { host }: SettingsSectionContext): void {
  const section = createSection(containerEl, "Geral");

  const saveAuthor = async () => {
    await host.saveSettings();
    await host.onAuthorSettingsChanged(host.settings.authorName, host.settings.authorEmail);
  };

  new Setting(section)
    .setName("Autor dos commits")
    .setDesc("Nome registrado nos commits de auditoria.")
    .addText((text) =>
      text.setValue(host.settings.authorName).onChange(async (value) => {
        host.settings.authorName = value.trim() || DEFAULT_SETTINGS.authorName;
        await saveAuthor();
      })
    );

  new Setting(section)
    .setName("E-mail do autor")
    .setDesc("E-mail registrado nos commits de auditoria.")
    .addText((text) =>
      text.setValue(host.settings.authorEmail).onChange(async (value) => {
        host.settings.authorEmail = value.trim() || DEFAULT_SETTINGS.authorEmail;
        await saveAuthor();
      })
    );

  new Setting(section)
    .setName("Notificar ao criar bifurcação")
    .setDesc("Exibe um aviso quando uma edição após Ctrl+Z cria uma nova branch de ponta.")
    .addToggle((toggle) =>
      toggle.setValue(host.settings.notifyOnBifurcation).onChange(async (value) => {
        host.settings.notifyOnBifurcation = value;
        await host.saveSettings();
      })
    );
}
