import { Notice, Plugin } from "obsidian";
import type { PersistedAuditState } from "./audit/audit-controller";
import { formatCommitMessage } from "./git/commit-message";
import { type AuditServices, createAuditServices, registerSelfPeer } from "./plugin/audit-services";
import { registerAuditCommands } from "./plugin/commands";
import { ensureDeviceIdentity, PluginDataStore } from "./plugin/plugin-data-store";
import { VaultEventHandlers } from "./plugin/vault-event-handlers";
import { type AuditPluginSettings, DEFAULT_SETTINGS } from "./settings/settings-model";
import { type AuditSettingsHost, AuditSettingTab } from "./settings/settings-tab";
import { detectExternalFileSync, isExternalFileSyncActive } from "./settings/external-sync-detect";
import type { SyncOrchestrator } from "./sync/sync-orchestrator";
import { RecentLogsModal } from "./ui/recent-logs-modal";

/** Ponto de entrada: carrega dados, monta os serviços e liga eventos, comandos e configurações. */
export default class ObsidianAuditPlugin extends Plugin implements AuditSettingsHost {
  settings: AuditPluginSettings = { ...DEFAULT_SETTINGS };
  private auditState: PersistedAuditState = { cursors: {} };
  private services: AuditServices | null = null;
  private handlers: VaultEventHandlers | null = null;
  private settingTab: AuditSettingTab | null = null;
  private detectedExternalSync: string | null = null;
  private readonly dataStore = new PluginDataStore(this);

  get sync(): SyncOrchestrator | null {
    return this.services?.sync ?? null;
  }

  getDetectedExternalSync(): string | null {
    return this.detectedExternalSync;
  }

  /** Notas chegam por outro sincronizador neste dispositivo (configuração ou detecção automática). */
  private isExternalFileSync(): boolean {
    return isExternalFileSyncActive(this.settings.syncChain.externalFileSync, this.detectedExternalSync);
  }

  async onload(): Promise<void> {
    ({ settings: this.settings, auditState: this.auditState } = await this.dataStore.load());
    const identityChanged = await ensureDeviceIdentity(this.settings);
    this.detectedExternalSync = await detectExternalFileSync(this.app).catch(() => null);

    const handlers = new VaultEventHandlers(
      this,
      () => this.services,
      () => this.settings,
      () => this.isExternalFileSync()
    );
    this.handlers = handlers;

    this.services = await createAuditServices({
      app: this.app,
      pluginDir: `${this.app.vault.configDir}/plugins/${this.manifest.id}`,
      clock: this.dataStore.createClock(),
      auditState: this.auditState,
      getSettings: () => this.settings,
      onAuditStateChanged: async (state) => {
        this.auditState = state;
        await this.savePluginData();
      },
      savePluginData: () => this.savePluginData(),
      refreshSettingsTab: () => this.settingTab?.display(),
      onBifurcation: (branchName) => handlers.notifyBifurcation(branchName),
      isExternalFileSync: () => this.isExternalFileSync(),
    });
    if (!this.services) return;

    if (identityChanged) {
      await this.savePluginData();
    }

    handlers.register();
    registerAuditCommands(this, {
      services: () => this.services,
      getSettings: () => this.settings,
      flushActiveEditor: (reason) => handlers.flushActiveEditor(reason),
      syncNow: () => this.syncNow(),
    });
    this.settingTab = new AuditSettingTab(this.app, this, this);
    this.addSettingTab(this.settingTab);

    await handlers.trackActiveFile();
    this.services.sync.tryAutoReconnect();
  }

  async onunload(): Promise<void> {
    const services = this.services;
    services?.sync.scheduler.clearTimers();
    await this.handlers?.flushActiveEditor(formatCommitMessage("edit", "unload"));
    await services?.sync.dispose();
    await services?.syncLogStore.flush();
    await services?.engine.dispose();
    this.services = null;
  }

  async saveSettings(): Promise<void> {
    if (this.services) {
      registerSelfPeer(this.services.engine.getIpldBridge(), this.settings);
    }
    await this.savePluginData();
  }

  async onAuthorSettingsChanged(authorName: string, authorEmail: string): Promise<void> {
    await this.services?.engine.updateAuthor(authorName, authorEmail);
  }

  async syncNow(): Promise<void> {
    await this.sync?.syncNow(() =>
      this.handlers?.flushActiveEditor(formatCommitMessage("edit", "group_closed")) ?? Promise.resolve()
    );
  }

  openRecentLogsModal(): void {
    const logStore = this.services?.syncLogStore;
    if (!logStore) {
      new Notice("Registro de logs ainda não inicializado.");
      return;
    }
    new RecentLogsModal(this.app, { logStore, pageSize: 25 }).open();
  }

  private async savePluginData(): Promise<void> {
    await this.dataStore.save({ settings: this.settings, auditState: this.auditState });
  }
}
