import type { Plugin } from "obsidian";
import { generateLocalDeviceIpns, generateNodePrivateKeyBase64, HybridClock } from "extramobs-sync-chain";
import type { PersistedAuditState } from "../audit/audit-controller";
import {
  type AuditPluginSettings,
  type DeviceLocalSettings,
  sanitizeSettings,
  splitDeviceLocalSettings,
  type StoredPluginData,
} from "../settings/settings-model";
import { detectDefaultDeviceName } from "../settings/device-name";

const DEVICE_LOCAL_STORAGE_KEY = "extramobs-auditable-vault:device";
const HLC_STORAGE_KEY = "extramobs-auditable-vault:hlc";

export interface PluginData {
  settings: AuditPluginSettings;
  auditState: PersistedAuditState;
}

/**
 * Persistência do plugin: `data.json` guarda o que pode viajar com o vault; o `localStorage`
 * do Obsidian guarda o que é só deste aparelho (identidade, segredos e o relógio HLC).
 */
export class PluginDataStore {
  constructor(private readonly plugin: Plugin) {}

  async load(): Promise<PluginData> {
    const raw = (await this.plugin.loadData()) as StoredPluginData | null;
    const local = this.plugin.app.loadLocalStorage(DEVICE_LOCAL_STORAGE_KEY) as Partial<DeviceLocalSettings> | null;
    // Sem registro local: migra a identidade antiga do data.json uma única vez e a remove de lá
    const data: PluginData = {
      settings: sanitizeSettings({
        ...raw?.settings,
        syncChain: { ...raw?.settings?.syncChain, ...local },
      }),
      auditState: raw?.auditState ?? { cursors: {} },
    };
    if (!local) {
      await this.save(data);
    }
    return data;
  }

  async save(data: PluginData): Promise<void> {
    const { shared, local } = splitDeviceLocalSettings(sanitizeSettings(data.settings));
    this.plugin.app.saveLocalStorage(DEVICE_LOCAL_STORAGE_KEY, local);
    const payload: StoredPluginData = {
      settings: shared,
      auditState: data.auditState,
    };
    await this.plugin.saveData(payload);
  }

  /** Relógio HLC que continua de onde parou na última execução deste aparelho. */
  createClock(): HybridClock {
    const app = this.plugin.app;
    return new HybridClock({
      initial: Number(app.loadLocalStorage(HLC_STORAGE_KEY)) || 0,
      persist: (lastMs) => app.saveLocalStorage(HLC_STORAGE_KEY, lastMs),
    });
  }
}

/** Gera a identidade que ainda falta neste aparelho; retorna `true` se algo mudou. */
export async function ensureDeviceIdentity(settings: AuditPluginSettings): Promise<boolean> {
  const sync = settings.syncChain;
  let changed = false;
  if (!sync.deviceIpns) {
    sync.deviceIpns = generateLocalDeviceIpns();
    changed = true;
  }
  if (!sync.deviceName || sync.deviceName === "Obsidian") {
    sync.deviceName = await detectDefaultDeviceName();
    changed = true;
  }
  if (!sync.nodePrivateKeyBase64) {
    sync.nodePrivateKeyBase64 = await generateNodePrivateKeyBase64();
    changed = true;
  }
  return changed;
}
