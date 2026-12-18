import { App, Notice, Plugin, PluginSettingTab, Setting } from "obsidian";
import { promptResetRepository } from "../ui/reset-repo-modal";
import type { ExternalFileSyncMode } from "./external-sync-detect";
import type { PersistedAuditState } from "../audit/audit-controller";
import type {
  SerializedChainCredentials,
  SyncNetworkStats,
  SyncPeerEndpoint,
  SyncTransportStatus,
} from "extramobs-sync-chain";
import {
  confirmLeaveChain,
  promptChainPassword,
  promptChainSetup,
} from "../ui/chain-password-modal";

export interface SyncChainSettings {
  enabled: boolean;
  autoConnect: boolean;
  topic: string;
  chainSaltHex: string;
  chainFingerprint: string;
  deviceName: string;
  deviceIpns: string;
  rememberCredentials: boolean;
  savedCredentials: SerializedChainCredentials | null;
  relayMultiaddrs: string[];
  nodePrivateKeyBase64: string;
  knownPeerEndpoints: SyncPeerEndpoint[];
  /** Momento (ms) em que este dispositivo ativou/entrou na cadeia atual; 0 = membro anterior a este campo. */
  joinedAt: number;
  /** Notas já chegam por outro sincronizador (iCloud, Syncthing…): a cadeia P2P leva só o histórico. */
  externalFileSync: ExternalFileSyncMode;
}

export interface SyncChainPeerView {
  ipnsKey: string;
  deviceName: string;
  isCurrent: boolean;
  lastActiveAt: number;
}

export interface AuditPluginSettings {
  authorName: string;
  authorEmail: string;
  notifyOnBifurcation: boolean;
  syncChain: SyncChainSettings;
}

export type StoredSettings = Omit<Partial<AuditPluginSettings>, "syncChain"> & {
  syncChain?: Partial<SyncChainSettings>;
};

export interface StoredPluginData {
  settings?: StoredSettings;
  auditState?: PersistedAuditState;
}

/**
 * Campos exclusivos de cada aparelho (identidade e segredos): ficam no `localStorage` do Obsidian
 * e nunca no `data.json`, para não serem clonados quando a pasta `.obsidian` é copiada/sincronizada.
 */
export type DeviceLocalSettings = Pick<
  SyncChainSettings,
  | "deviceIpns"
  | "deviceName"
  | "nodePrivateKeyBase64"
  | "rememberCredentials"
  | "savedCredentials"
  | "externalFileSync"
>;

export function splitDeviceLocalSettings(settings: AuditPluginSettings): {
  shared: StoredSettings;
  local: DeviceLocalSettings;
} {
  const {
    deviceIpns,
    deviceName,
    nodePrivateKeyBase64,
    rememberCredentials,
    savedCredentials,
    externalFileSync,
    ...sharedSync
  } = settings.syncChain;
  return {
    shared: { ...settings, syncChain: sharedSync },
    local: {
      deviceIpns,
      deviceName,
      nodePrivateKeyBase64,
      rememberCredentials,
      savedCredentials,
      externalFileSync,
    },
  };
}

export const DEFAULT_SYNC_CHAIN_SETTINGS: SyncChainSettings = {
  enabled: false,
  autoConnect: false,
  topic: "obsidian-vault",
  chainSaltHex: "",
  chainFingerprint: "",
  deviceName: "",
  deviceIpns: "",
  rememberCredentials: false,
  savedCredentials: null,
  relayMultiaddrs: [],
  nodePrivateKeyBase64: "",
  knownPeerEndpoints: [],
  joinedAt: 0,
  externalFileSync: "auto",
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
      ...(typeof raw.savedCredentials.chainSaltHex === "string" &&
      /^[0-9a-f]{32}$/.test(raw.savedCredentials.chainSaltHex.trim().toLowerCase())
        ? { chainSaltHex: raw.savedCredentials.chainSaltHex.trim().toLowerCase() }
        : {}),
      ...(typeof raw.savedCredentials.inviteWrapKeyHex === "string" &&
      /^[0-9a-f]{64}$/.test(raw.savedCredentials.inviteWrapKeyHex.trim().toLowerCase())
        ? { inviteWrapKeyHex: raw.savedCredentials.inviteWrapKeyHex.trim().toLowerCase() }
        : {}),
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
    chainSaltHex:
      typeof raw?.chainSaltHex === "string" &&
      /^[0-9a-f]{32}$/.test(raw.chainSaltHex.trim().toLowerCase())
        ? raw.chainSaltHex.trim().toLowerCase()
        : "",
    chainFingerprint:
      typeof raw?.chainFingerprint === "string" &&
      /^[0-9a-f]{64}$/.test(raw.chainFingerprint.trim().toLowerCase())
        ? raw.chainFingerprint.trim().toLowerCase()
        : "",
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
    nodePrivateKeyBase64:
      typeof raw?.nodePrivateKeyBase64 === "string" ? raw.nodePrivateKeyBase64.trim() : "",
    knownPeerEndpoints: Array.isArray(raw?.knownPeerEndpoints)
      ? raw.knownPeerEndpoints
          .filter((item): item is SyncPeerEndpoint => Boolean(item) && typeof item === "object")
          .map((item) => ({
            ...(typeof item.peerId === "string" && item.peerId.trim()
              ? { peerId: item.peerId.trim() }
              : {}),
            ...(Array.isArray(item.multiaddrs)
              ? {
                  multiaddrs: item.multiaddrs
                    .filter((m): m is string => typeof m === "string")
                    .map((m) => m.trim())
                    .filter(Boolean),
                }
              : {}),
          }))
      : [],
    joinedAt:
      typeof raw?.joinedAt === "number" && Number.isFinite(raw.joinedAt) && raw.joinedAt > 0
        ? raw.joinedAt
        : 0,
    externalFileSync:
      raw?.externalFileSync === "on" || raw?.externalFileSync === "off" ? raw.externalFileSync : "auto",
  };
}

/**
 * Normaliza as configurações persistidas, removendo campos legados (ex.: `idleFlushMs`)
 * e aplicando defaults seguros.
 */
export function sanitizeSettings(raw?: StoredSettings | null): AuditPluginSettings {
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
  getSyncNetworkStats?(): SyncNetworkStats;
  getSyncChainPeers?(): SyncChainPeerView[];
  hasActiveSyncCredentials?(): boolean;
  activateNewSyncChain?(password: string): Promise<void>;
  connectSyncChain?(password?: string): Promise<void>;
  syncChainNow?(): Promise<void>;
  leaveSyncChain?(): Promise<void>;
  copySyncChainInvite?(): Promise<void>;
  joinSyncChainWithInvite?(inviteCode: string, password?: string): Promise<void>;
  persistSessionCredentials?(): Promise<void>;
  clearSavedSyncCredentials?(): Promise<void>;
  removeSyncChainPeer?(ipnsKey: string): Promise<void>;
  openRecentLogsModal?(): void;
  resetAuditRepository?(clearVault: boolean): Promise<void>;
  getDetectedExternalSync?(): string | null;
}

function formatLastActive(ts: number, isCurrent: boolean, isConnected: boolean): string {
  if (isCurrent && isConnected) {
    return "Ativo agora";
  }
  if (!ts || ts <= 0) {
    return "Atividade desconhecida";
  }
  const diffMs = Math.max(0, Date.now() - ts);
  if (diffMs < 60_000) {
    return "Ativo agora";
  }
  const mins = Math.floor(diffMs / 60_000);
  if (mins < 60) {
    return `Última atividade: há ${mins} min`;
  }
  const hours = Math.floor(mins / 60);
  if (hours < 24) {
    return `Última atividade: há ${hours} h`;
  }
  const d = new Date(ts);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `Última atividade: ${pad(d.getDate())}/${pad(d.getMonth() + 1)}/${d.getFullYear()} ${pad(
    d.getHours()
  )}:${pad(d.getMinutes())}`;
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

    this.renderGeneralSection(containerEl);
    this.renderSyncSection(containerEl);
    this.renderAdvancedSection(containerEl);
  }

  private renderGeneralSection(containerEl: HTMLElement): void {
    const section = containerEl.createDiv({ cls: "audit-settings-section" });
    section.createEl("h3", { text: "Geral", cls: "audit-settings-section-title" });

    new Setting(section)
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

    new Setting(section)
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

    new Setting(section)
      .setName("Notificar ao criar bifurcação")
      .setDesc("Exibe um aviso quando uma edição após Ctrl+Z cria uma nova branch de ponta.")
      .addToggle((toggle) =>
        toggle.setValue(this.host.settings.notifyOnBifurcation).onChange(async (value) => {
          this.host.settings.notifyOnBifurcation = value;
          await this.host.saveSettings();
        })
      );
  }

  private renderExternalSyncSetting(section: HTMLElement): void {
    const sync = this.host.settings.syncChain;
    const detected = this.host.getDetectedExternalSync?.() ?? null;
    const desc = createFragment((frag) => {
      frag.appendText(
        detected ? `Detectado neste dispositivo: ${detected}. ` : "Nenhum outro sincronizador detectado. "
      );
      frag.appendText(
        "Quando ativo, a sincronização em cadeia leva só o histórico e deixa as notas com o outro serviço; " +
          "mudanças que chegarem por ele são registradas como chegada externa e repassadas aos demais dispositivos."
      );
      frag.createEl("br");
      frag.createEl("strong", {
        text: "Recomendado: use apenas uma forma de sincronização. Combinar várias pode gerar conflitos.",
      });
    });

    new Setting(section)
      .setName("Outro sincronizador de notas")
      .setDesc(desc)
      .addDropdown((dropdown) =>
        dropdown
          .addOption("auto", `Automático (${detected ?? "nenhum detectado"})`)
          .addOption("on", "Sim, as notas chegam por outro serviço")
          .addOption("off", "Não, a cadeia sincroniza as notas")
          .setValue(sync.externalFileSync)
          .onChange(async (value) => {
            sync.externalFileSync = value === "on" || value === "off" ? value : "auto";
            await this.host.saveSettings();
            this.display();
          })
      );
  }

  private renderSyncSection(containerEl: HTMLElement): void {
    const section = containerEl.createDiv({ cls: "audit-settings-section" });
    section.createEl("h3", { text: "Sincronização", cls: "audit-settings-section-title" });

    const sync = this.host.settings.syncChain;
    const status = this.host.getSyncChainStatus?.() ?? "disconnected";
    this.renderExternalSyncSetting(section);

    if (!sync.enabled) {
      new Setting(section)
        .setName("Sincronização em cadeia")
        .setDesc(
          "Sincronize suas notas e todo o histórico entre seus dispositivos de forma opcional."
        )
        .addButton((btn) =>
          btn
            .setButtonText("Ativar sincronização")
            .setCta()
            .onClick(async () => {
              const result = await promptChainSetup(this.app);
              if (!result) return;
              try {
                if (result.action === "create") {
                  await this.host.activateNewSyncChain?.(result.password);
                } else {
                  await this.host.joinSyncChainWithInvite?.(
                    result.inviteCode,
                    result.password
                  );
                }
                this.display();
              } catch (err) {
                new Notice(
                  err instanceof Error ? err.message : "Erro ao ativar a sincronização."
                );
              }
            })
        );
      return;
    }

    const stats = this.host.getSyncNetworkStats?.() ?? {
      connectedPeers: 0,
      channelSubscribers: 0,
      listenMultiaddrs: [],
    };
    const statusDesc =
      status === "connected"
        ? `Conectado · ${stats.connectedPeers} peer(s) na rede · ${stats.channelSubscribers} no canal.`
        : `Sincronização ativa em cadeia (${status}).`;

    const statusSetting = new Setting(section)
      .setName("Estado da cadeia")
      .setDesc(statusDesc);

    if (status === "connected") {
      statusSetting.addButton((btn) =>
        btn.setButtonText("Sincronizar").onClick(async () => {
          try {
            await this.host.syncChainNow?.();
            this.display();
          } catch (err) {
            new Notice(err instanceof Error ? err.message : "Erro ao sincronizar.");
          }
        })
      );
    } else {
      statusSetting.addButton((btn) =>
        btn
          .setButtonText("Desbloquear cadeia")
          .setCta()
          .onClick(async () => {
            const hasCreds =
              Boolean(this.host.hasActiveSyncCredentials?.()) ||
              Boolean(sync.savedCredentials);
            const pwd = hasCreds ? undefined : await promptChainPassword(this.app, "unlock");
            if (!hasCreds && !pwd) return;
            try {
              await this.host.connectSyncChain?.(pwd ?? undefined);
              this.display();
            } catch (err) {
              new Notice(
                err instanceof Error ? err.message : "Erro ao conectar à cadeia."
              );
            }
          })
      );
    }

    new Setting(section)
      .setName("Nome deste dispositivo")
      .setDesc("Um nome amigável para o IPNS")
      .addText((text) =>
        text
          .setPlaceholder("Ex.: Meu-PC / SM-S928B")
          .setValue(sync.deviceName)
          .onChange(async (value) => {
            sync.deviceName = value.trim();
            await this.host.saveSettings();
          })
      );

    new Setting(section)
      .setName("ID IPNS")
      .setDesc("Identificador único deste dispositivo na cadeia.")
      .addText((text) => {
        text.setValue(sync.deviceIpns || "");
        text.inputEl.readOnly = true;
        text.inputEl.addClass("audit-ipns-readonly");
      })
      .addExtraButton((btn) =>
        btn
          .setIcon("copy")
          .setTooltip("Copiar ID IPNS")
          .onClick(async () => {
            if (!sync.deviceIpns) return;
            if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
              await navigator.clipboard.writeText(sync.deviceIpns);
              new Notice("ID IPNS copiado.");
            }
          })
      );

    new Setting(section)
      .setName("Lembrar credencial da cadeia neste dispositivo")
      .setDesc(
        "Por padrão a chave derivada fica apenas em memória. Ative para reconectar automaticamente."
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

    new Setting(section)
      .setName("Dispositivos na cadeia")
      .setDesc("Adicione outro aparelho por convite ou saia da cadeia neste dispositivo.")
      .addButton((btn) =>
        btn
          .setButtonText("Adicionar dispositivo por convite")
          .setCta()
          .onClick(async () => {
            try {
              await this.host.copySyncChainInvite?.();
            } catch (err) {
              new Notice(err instanceof Error ? err.message : "Erro ao gerar convite.");
            }
          })
      )
      .addButton((btn) =>
        btn
          .setButtonText("Sair")
          .setWarning()
          .onClick(async () => {
            const confirmed = await confirmLeaveChain(this.app);
            if (!confirmed) return;
            try {
              await this.host.leaveSyncChain?.();
              this.display();
            } catch (err) {
              new Notice(
                err instanceof Error ? err.message : "Erro ao sair da cadeia."
              );
            }
          })
      );

    const peers = this.host.getSyncChainPeers?.() ?? [];
    const peersListEl = section.createDiv({ cls: "audit-sync-peers-list" });
    if (peers.length === 0) {
      peersListEl.createDiv({
        cls: "audit-sync-peer-ipns",
        text: "Nenhum dispositivo registrado ainda.",
      });
    } else {
      const isConnected = status === "connected";
      for (const peer of peers) {
        const row = peersListEl.createDiv({ cls: "audit-sync-peer-item" });
        const info = row.createDiv({ cls: "audit-sync-peer-info" });
        const header = info.createDiv({ cls: "audit-sync-peer-header" });
        header.createSpan({
          cls: "audit-sync-peer-name",
          text: peer.isCurrent ? `${peer.deviceName} (Este dispositivo)` : peer.deviceName,
        });
        header.createSpan({
          cls: "audit-sync-peer-meta",
          text: formatLastActive(peer.lastActiveAt, peer.isCurrent, isConnected),
        });
        info.createSpan({
          cls: "audit-sync-peer-ipns",
          text: peer.ipnsKey,
        });

        if (!peer.isCurrent) {
          const removeBtn = row.createEl("button", {
            cls: "audit-sync-peer-remove-btn mod-warning",
            text: "Remover",
          });
          removeBtn.addEventListener("click", () => {
            removeBtn.disabled = true;
            void (async () => {
              try {
                await this.host.removeSyncChainPeer?.(peer.ipnsKey);
                this.display();
              } catch (err) {
                removeBtn.disabled = false;
                new Notice(
                  err instanceof Error ? err.message : "Erro ao remover dispositivo da cadeia."
                );
              }
            })();
          });
        }
      }
    }
  }

  private renderAdvancedSection(containerEl: HTMLElement): void {
    const section = containerEl.createDiv({ cls: "audit-settings-section" });
    section.createEl("h4", { text: "Avançado", cls: "audit-settings-section-title" });

    const sync = this.host.settings.syncChain;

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
              await this.host.saveSettings();
            })
        );

      new Setting(section)
        .setName("Logs da cadeia de sincronização (última semana)")
        .setDesc(
          "Logs locais de todas as operações de sincronização nos últimos 7 dias, separados em páginas."
        )
        .addButton((btn) =>
          btn.setButtonText("Ver logs").onClick(() => {
            this.host.openRecentLogsModal?.();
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
            const choice = await promptResetRepository(this.app, {
              inSyncChain: sync.enabled,
            });
            if (!choice.confirmed) return;
            await this.host.resetAuditRepository?.(choice.clearVault);
          })
      );
  }
}
