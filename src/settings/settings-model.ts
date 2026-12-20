import type { SerializedChainCredentials, SyncPeerEndpoint } from "extramobs-sync-chain";
import type { PersistedAuditState } from "../audit/audit-controller";
import type { ExternalFileSyncMode } from "./external-sync-detect";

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
  /** Quando baixar as mídias vindas de outros aparelhos: ao abrir a nota que as cita, ou todas sozinhas. */
  mediaDownload: MediaDownloadMode;
  /** Tamanho máximo de cada mídia, em MB; 0 = sem limite. */
  mediaMaxSizeMb: number;
}

export type MediaDownloadMode = "on-demand" | "automatic";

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
  | "mediaDownload"
  | "mediaMaxSizeMb"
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
    mediaDownload,
    mediaMaxSizeMb,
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
      mediaDownload,
      mediaMaxSizeMb,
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
  mediaDownload: "on-demand",
  mediaMaxSizeMb: 0,
};

export const DEFAULT_SETTINGS: AuditPluginSettings = {
  authorName: "Obsidian Audit",
  authorEmail: "audit@obsidian.local",
  notifyOnBifurcation: true,
  syncChain: { ...DEFAULT_SYNC_CHAIN_SETTINGS },
};

// --- Validação do que vem do disco: nunca confiar no formato salvo ---

function sanitizeSingleLine(value: unknown, fallback: string): string {
  if (typeof value !== "string") return fallback;
  const cleaned = value.replace(/[\r\n]+/g, " ").trim();
  return cleaned.length > 0 ? cleaned : fallback;
}

function pickBoolean(value: unknown, fallback: boolean): boolean {
  return typeof value === "boolean" ? value : fallback;
}

/** Hex minúsculo com exatamente `length` dígitos, ou `null`. */
function sanitizeHex(value: unknown, length: number): string | null {
  if (typeof value !== "string") return null;
  const normalized = value.trim().toLowerCase();
  return new RegExp(`^[0-9a-f]{${length}}$`).test(normalized) ? normalized : null;
}

/** Lista de textos sem itens vazios ou de outro tipo. */
function sanitizeStringList(value: unknown): string[] {
  return Array.isArray(value)
    ? value
        .filter((item): item is string => typeof item === "string")
        .map((s) => s.trim())
        .filter(Boolean)
    : [];
}

function sanitizeSavedCredentials(raw: unknown): SerializedChainCredentials | null {
  const creds = raw as Partial<SerializedChainCredentials> | null | undefined;
  if (!creds || typeof creds.ed25519SeedHex !== "string" || typeof creds.mlDsaSeedHex !== "string") {
    return null;
  }
  const chainSaltHex = sanitizeHex(creds.chainSaltHex, 32);
  const inviteWrapKeyHex = sanitizeHex(creds.inviteWrapKeyHex, 64);
  return {
    ed25519SeedHex: creds.ed25519SeedHex,
    mlDsaSeedHex: creds.mlDsaSeedHex,
    ...(chainSaltHex ? { chainSaltHex } : {}),
    ...(inviteWrapKeyHex ? { inviteWrapKeyHex } : {}),
  };
}

function sanitizePeerEndpoints(value: unknown): SyncPeerEndpoint[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((item): item is SyncPeerEndpoint => Boolean(item) && typeof item === "object")
    .map((item) => ({
      ...(typeof item.peerId === "string" && item.peerId.trim() ? { peerId: item.peerId.trim() } : {}),
      ...(Array.isArray(item.multiaddrs) ? { multiaddrs: sanitizeStringList(item.multiaddrs) } : {}),
    }));
}

function sanitizeSyncChainSettings(raw?: Partial<SyncChainSettings> | null): SyncChainSettings {
  const defaults = DEFAULT_SYNC_CHAIN_SETTINGS;
  const rememberCredentials = pickBoolean(raw?.rememberCredentials, defaults.rememberCredentials);
  return {
    enabled: pickBoolean(raw?.enabled, defaults.enabled),
    autoConnect: pickBoolean(raw?.autoConnect, defaults.autoConnect),
    topic: sanitizeSingleLine(raw?.topic, defaults.topic),
    chainSaltHex: sanitizeHex(raw?.chainSaltHex, 32) ?? "",
    chainFingerprint: sanitizeHex(raw?.chainFingerprint, 64) ?? "",
    deviceName: sanitizeSingleLine(raw?.deviceName, ""),
    deviceIpns: typeof raw?.deviceIpns === "string" ? raw.deviceIpns.replace(/[\r\n]+/g, "").trim() : "",
    rememberCredentials,
    // Credencial só sobrevive se o usuário pediu para lembrar
    savedCredentials: rememberCredentials ? sanitizeSavedCredentials(raw?.savedCredentials) : null,
    relayMultiaddrs: sanitizeStringList(raw?.relayMultiaddrs),
    nodePrivateKeyBase64:
      typeof raw?.nodePrivateKeyBase64 === "string" ? raw.nodePrivateKeyBase64.trim() : "",
    knownPeerEndpoints: sanitizePeerEndpoints(raw?.knownPeerEndpoints),
    joinedAt:
      typeof raw?.joinedAt === "number" && Number.isFinite(raw.joinedAt) && raw.joinedAt > 0
        ? raw.joinedAt
        : 0,
    externalFileSync:
      raw?.externalFileSync === "on" || raw?.externalFileSync === "off" ? raw.externalFileSync : "auto",
    mediaDownload: raw?.mediaDownload === "automatic" ? "automatic" : "on-demand",
    mediaMaxSizeMb:
      typeof raw?.mediaMaxSizeMb === "number" && Number.isFinite(raw.mediaMaxSizeMb) && raw.mediaMaxSizeMb > 0
        ? raw.mediaMaxSizeMb
        : 0,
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
    notifyOnBifurcation: pickBoolean(raw?.notifyOnBifurcation, DEFAULT_SETTINGS.notifyOnBifurcation),
    syncChain: sanitizeSyncChainSettings(raw?.syncChain),
  };
}
