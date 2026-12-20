import { type App, type Plugin, PluginSettingTab } from "obsidian";
import { renderAdvancedSection } from "./sections/advanced-section";
import { renderGeneralSection } from "./sections/general-section";
import { renderMediaSection } from "./sections/media-section";
import type { AuditSettingsHost, SettingsSectionContext } from "./sections/section-context";
import { renderSyncSection } from "./sections/sync-section";

export type { AuditSettingsHost } from "./sections/section-context";

/** Aba de configurações: cada seção vive no próprio arquivo em `sections/`. */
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

    const ctx: SettingsSectionContext = { app: this.app, host: this.host, refresh: () => this.display() };
    renderGeneralSection(containerEl, ctx);
    renderSyncSection(containerEl, ctx);
    renderMediaSection(containerEl, ctx);
    renderAdvancedSection(containerEl, ctx);
  }
}
