import { App, Plugin, PluginSettingTab, Setting } from "obsidian";
import type { PersistedAuditState } from "../audit/audit-controller";

export interface AuditPluginSettings {
  authorName: string;
  authorEmail: string;
  notifyOnBifurcation: boolean;
}

export interface StoredPluginData {
  settings?: Partial<AuditPluginSettings> | (Partial<AuditPluginSettings> & Record<string, unknown>);
  auditState?: PersistedAuditState;
}

export const DEFAULT_SETTINGS: AuditPluginSettings = {
  authorName: "Obsidian Audit",
  authorEmail: "audit@obsidian.local",
  notifyOnBifurcation: true,
};

/**
 * Normaliza as configurações persistidas, removendo campos legados (ex.: `idleFlushMs`)
 * e aplicando defaults seguros.
 */
function sanitizeSingleLine(value: unknown, fallback: string): string {
  if (typeof value !== "string") return fallback;
  const cleaned = value.replace(/[\r\n]+/g, " ").trim();
  return cleaned.length > 0 ? cleaned : fallback;
}

export function sanitizeSettings(raw?: Partial<AuditPluginSettings> | null): AuditPluginSettings {
  return {
    authorName: sanitizeSingleLine(raw?.authorName, DEFAULT_SETTINGS.authorName),
    authorEmail: sanitizeSingleLine(raw?.authorEmail, DEFAULT_SETTINGS.authorEmail),
    notifyOnBifurcation:
      typeof raw?.notifyOnBifurcation === "boolean"
        ? raw.notifyOnBifurcation
        : DEFAULT_SETTINGS.notifyOnBifurcation,
  };
}

export interface AuditSettingsHost {
  settings: AuditPluginSettings;
  saveSettings(): Promise<void>;
  onAuthorSettingsChanged(authorName: string, authorEmail: string): Promise<void>;
}

export class AuditSettingTab extends PluginSettingTab {
  constructor(
    app: App,
    plugin: Plugin,
    private readonly host: AuditSettingsHost
  ) {
    super(app, plugin);
  }

  display(): void {
    const { containerEl } = this;
    containerEl.empty();

    new Setting(containerEl)
      .setName("Autor dos commits")
      .setDesc("Nome registrado nos commits de auditoria.")
      .addText((text) =>
        text.setValue(this.host.settings.authorName).onChange(async (value) => {
          this.host.settings.authorName = value.trim() || DEFAULT_SETTINGS.authorName;
          await this.host.saveSettings();
          await this.host.onAuthorSettingsChanged(
            this.host.settings.authorName,
            this.host.settings.authorEmail
          );
        })
      );

    new Setting(containerEl)
      .setName("E-mail do autor")
      .setDesc("E-mail registrado nos commits de auditoria.")
      .addText((text) =>
        text.setValue(this.host.settings.authorEmail).onChange(async (value) => {
          this.host.settings.authorEmail = value.trim() || DEFAULT_SETTINGS.authorEmail;
          await this.host.saveSettings();
          await this.host.onAuthorSettingsChanged(
            this.host.settings.authorName,
            this.host.settings.authorEmail
          );
        })
      );

    new Setting(containerEl)
      .setName("Notificar ao criar bifurcação")
      .setDesc("Exibe um aviso quando uma edição após Ctrl+Z cria uma nova branch de ponta.")
      .addToggle((toggle) =>
        toggle.setValue(this.host.settings.notifyOnBifurcation).onChange(async (value) => {
          this.host.settings.notifyOnBifurcation = value;
          await this.host.saveSettings();
        })
      );
  }
}
