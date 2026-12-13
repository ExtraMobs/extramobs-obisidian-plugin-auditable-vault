import { App, Notice, Plugin, PluginSettingTab, Setting } from "obsidian";
import type { PersistedAuditState } from "../audit/audit-controller";
import type { SerializedChainCredentials } from "../crypto/chain-auth";
import type { SyncTransportStatus } from "../sync/sync-transport";
import { promptChainPassword } from "../ui/chain-password-modal";

export interface SyncChainSettings {
  enabled: boolean;
  autoConnect: boolean;
  topic: string;
  deviceName: string;
  deviceIpns: string;
  rememberCredentials: boolean;
  savedCredentials: SerializedChainCredentials | null;
  relayMultiaddrs: string[];
}

export interface AuditPluginSettings {
  authorName: string;
  authorEmail: string;
  notifyOnBifurcation: boolean;
  syncChain: SyncChainSettings;
}

export interface StoredPluginData {
  settings?: Partial<AuditPluginSettings> | (Partial<AuditPluginSettings> & Record<string, unknown>);
  auditState?: PersistedAuditState;
}

export const DEFAULT_SYNC_CHAIN_SETTINGS: SyncChainSettings = {
  enabled: false,
  autoConnect: false,
  topic: "obsidian-vault",
  deviceName: "",
  deviceIpns: "",
  rememberCredentials: false,
  savedCredentials: null,
  relayMultiaddrs: [],
};

export const DEFAULT_SETTINGS: AuditPluginSettings = {
  authorName: "Obsidian Audit",
  authorEmail: "audit@obsidian.local",
  notifyOnBifurcation: true,
  syncChain: { ...DEFAULT_SYNC_CHAIN_SETTINGS },
};

function sanitizeSingleLine(value: unknown, fallback: string): string {
  if (typeof value !== "string") return fallback;
  const cleaned = value.replace(/[\r\n]+/g, " ").trim();
  return cleaned.length > 0 ? cleaned : fallback;
}

function sanitizeSyncChainSettings(raw?: Partial<SyncChainSettings> | null): SyncChainSettings {
  const rememberCredentials =
    typeof raw?.rememberCredentials === "boolean"
      ? raw.rememberCredentials
      : DEFAULT_SYNC_CHAIN_SETTINGS.rememberCredentials;

  let savedCredentials: SerializedChainCredentials | null = null;
  if (
    rememberCredentials &&
    raw?.savedCredentials &&
    typeof raw.savedCredentials.ed25519SeedHex === "string" &&
    typeof raw.savedCredentials.mlDsaSeedHex === "string"
  ) {
    savedCredentials = {
      ed25519SeedHex: raw.savedCredentials.ed25519SeedHex,
      mlDsaSeedHex: raw.savedCredentials.mlDsaSeedHex,
    };
  }

  return {
    enabled:
      typeof raw?.enabled === "boolean" ? raw.enabled : DEFAULT_SYNC_CHAIN_SETTINGS.enabled,
    autoConnect:
      typeof raw?.autoConnect === "boolean"
        ? raw.autoConnect
        : DEFAULT_SYNC_CHAIN_SETTINGS.autoConnect,
    topic: sanitizeSingleLine(raw?.topic, DEFAULT_SYNC_CHAIN_SETTINGS.topic),
    deviceName: sanitizeSingleLine(raw?.deviceName, ""),
    deviceIpns:
      typeof raw?.deviceIpns === "string" ? raw.deviceIpns.replace(/[\r\n]+/g, "").trim() : "",
    rememberCredentials,
    savedCredentials,
    relayMultiaddrs: Array.isArray(raw?.relayMultiaddrs)
      ? raw.relayMultiaddrs
          .filter((item): item is string => typeof item === "string")
          .map((s) => s.trim())
          .filter(Boolean)
      : [],
  };
}

/**
 * Normaliza as configurações persistidas, removendo campos legados (ex.: `idleFlushMs`)
 * e aplicando defaults seguros.
 */
export function sanitizeSettings(raw?: Partial<AuditPluginSettings> | null): AuditPluginSettings {
  return {
    authorName: sanitizeSingleLine(raw?.authorName, DEFAULT_SETTINGS.authorName),
    authorEmail: sanitizeSingleLine(raw?.authorEmail, DEFAULT_SETTINGS.authorEmail),
    notifyOnBifurcation:
      typeof raw?.notifyOnBifurcation === "boolean"
        ? raw.notifyOnBifurcation
        : DEFAULT_SETTINGS.notifyOnBifurcation,
    syncChain: sanitizeSyncChainSettings(raw?.syncChain),
  };
}

export interface AuditSettingsHost {
  settings: AuditPluginSettings;
  saveSettings(): Promise<void>;
  onAuthorSettingsChanged(authorName: string, authorEmail: string): Promise<void>;
  getSyncChainStatus?(): SyncTransportStatus;
  hasActiveSyncCredentials?(): boolean;
  initializeSyncChainPassword?(password: string): Promise<void>;
  connectSyncChain?(password?: string): Promise<void>;
  disconnectSyncChain?(): Promise<void>;
  syncChainNow?(): Promise<void>;
  copySyncChainInvite?(): Promise<void>;
  joinSyncChainWithInvite?(inviteCode: string, password?: string): Promise<void>;
  persistSessionCredentials?(): Promise<void>;
  clearSavedSyncCredentials?(): Promise<void>;
}

export class AuditSettingTab extends PluginSettingTab {
  private inviteInput = "";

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

    this.renderSyncChainSection(containerEl);
  }

  private renderSyncChainSection(containerEl: HTMLElement): void {
    containerEl.createEl("h3", { text: "Sincronização" });

    const sync = this.host.settings.syncChain;
    const status = this.host.getSyncChainStatus?.() ?? "disconnected";

    new Setting(containerEl)
      .setName("Ativar sincronização (opcional)")
      .setDesc(
        `Sincroniza suas notas e histórico em cadeia entre seus dispositivos. Status atual: ${status}.`
      )
      .addToggle((toggle) =>
        toggle.setValue(sync.enabled).onChange(async (value) => {
          if (value) {
            const hasCreds =
              Boolean(this.host.hasActiveSyncCredentials?.()) || Boolean(sync.savedCredentials);
            if (!hasCreds) {
              const pwd = await promptChainPassword(this.app, "setup");
              if (!pwd) {
                sync.enabled = false;
                this.display();
                return;
              }
              await this.host.initializeSyncChainPassword?.(pwd);
            }
            sync.enabled = true;
          } else {
            sync.enabled = false;
            await this.host.disconnectSyncChain?.();
          }
          await this.host.saveSettings();
          this.display();
        })
      );

    if (!sync.enabled) return;

    const ipnsDesc = document.createDocumentFragment();
    ipnsDesc.appendText("Exibido no histórico para identificar este aparelho — id IPNS (");
    const ipnsCode = document.createElement("code");
    ipnsCode.textContent = sync.deviceIpns || "gerando...";
    ipnsDesc.appendChild(ipnsCode);
    ipnsDesc.appendText(").");

    new Setting(containerEl)
      .setName("Nome deste dispositivo")
      .setDesc(ipnsDesc)
      .addText((text) =>
        text
          .setPlaceholder("Ex.: Meu-PC / SM-S928B")
          .setValue(sync.deviceName)
          .onChange(async (value) => {
            sync.deviceName = value.trim();
            await this.host.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName("Lembrar credencial da cadeia neste dispositivo")
      .setDesc(
        "Por padrão a chave derivada fica apenas em memória. Ative para reconectar sem redigitar a senha."
      )
      .addToggle((toggle) =>
        toggle.setValue(sync.rememberCredentials).onChange(async (value) => {
          sync.rememberCredentials = value;
          if (value) {
            await this.host.persistSessionCredentials?.();
          } else {
            sync.savedCredentials = null;
            await this.host.clearSavedSyncCredentials?.();
          }
          await this.host.saveSettings();
        })
      );

    new Setting(containerEl)
      .setName("Conectar automaticamente ao abrir o Obsidian")
      .setDesc("Conecta à cadeia automaticamente ao abrir o cofre quando houver credencial salva.")
      .addToggle((toggle) =>
        toggle.setValue(sync.autoConnect).onChange(async (value) => {
          sync.autoConnect = value;
          await this.host.saveSettings();
        })
      );

    new Setting(containerEl)
      .setName("Conexão e ações da cadeia")
      .setDesc("Gerencie a conexão, sincronize manualmente ou copie o convite para outro aparelho.")
      .addButton((btn) =>
        btn
          .setButtonText(status === "connected" ? "Desconectar" : "Conectar")
          .setCta()
          .onClick(async () => {
            try {
              if (status === "connected") {
                await this.host.disconnectSyncChain?.();
              } else {
                const hasCreds =
                  Boolean(this.host.hasActiveSyncCredentials?.()) ||
                  Boolean(sync.savedCredentials);
                const pwd = hasCreds
                  ? undefined
                  : await promptChainPassword(this.app, "unlock");
                if (!hasCreds && !pwd) return;
                await this.host.connectSyncChain?.(pwd ?? undefined);
              }
              this.display();
            } catch (err) {
              new Notice(
                err instanceof Error ? err.message : "Erro ao alterar conexão de sincronização."
              );
            }
          })
      )
      .addButton((btn) =>
        btn.setButtonText("Sincronizar agora").onClick(async () => {
          try {
            await this.host.syncChainNow?.();
          } catch (err) {
            new Notice(err instanceof Error ? err.message : "Erro ao sincronizar.");
          }
        })
      )
      .addButton((btn) =>
        btn.setButtonText("Copiar convite").onClick(async () => {
          try {
            await this.host.copySyncChainInvite?.();
          } catch (err) {
            new Notice(err instanceof Error ? err.message : "Erro ao gerar convite.");
          }
        })
      );

    new Setting(containerEl)
      .setName("Entrar em cadeia existente (convite)")
      .setDesc("Cole o código gerado no primeiro dispositivo e toque em Entrar na cadeia.")
      .addText((text) =>
        text
          .setPlaceholder("extramobs-sync://...")
          .setValue(this.inviteInput)
          .onChange((value) => {
            this.inviteInput = value;
          })
      )
      .addButton((btn) =>
        btn.setButtonText("Entrar na cadeia").onClick(async () => {
          if (!this.inviteInput.trim()) {
            new Notice("Cole um código de convite primeiro.");
            return;
          }
          const hasCreds =
            Boolean(this.host.hasActiveSyncCredentials?.()) || Boolean(sync.savedCredentials);
          const pwd = hasCreds ? undefined : await promptChainPassword(this.app, "unlock");
          if (!hasCreds && !pwd) return;

          try {
            await this.host.joinSyncChainWithInvite?.(this.inviteInput, pwd ?? undefined);
            this.inviteInput = "";
            this.display();
          } catch (err) {
            new Notice(
              err instanceof Error ? err.message : "Erro ao entrar na cadeia de sincronização."
            );
          }
        })
      );

    containerEl.createEl("h4", { text: "Avançado" });

    new Setting(containerEl)
      .setName("Nome do canal")
      .setDesc("Canal usado para escutar a sincronização em cadeia entre seus dispositivos.")
      .addText((text) =>
        text
          .setPlaceholder(DEFAULT_SYNC_CHAIN_SETTINGS.topic)
          .setValue(sync.topic)
          .onChange(async (value) => {
            sync.topic = value.trim() || DEFAULT_SYNC_CHAIN_SETTINGS.topic;
            await this.host.saveSettings();
          })
      );

    new Setting(containerEl)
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
            await this.host.saveSettings();
          })
      );
  }
}
