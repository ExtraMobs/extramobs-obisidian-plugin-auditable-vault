import { type App, Notice } from "obsidian";
import { type HybridClock, NoopBlockTransform, SyncLogStore } from "extramobs-sync-chain";
import { AuditController, type PersistedAuditState } from "../audit/audit-controller";
import { VaultNoteMaterializer } from "../audit/vault-note-materializer";
import { DiskGitEngine } from "../git/disk-git-engine";
import { ObsidianVaultStorageAdapter } from "../git/storage-adapter";
import type { IpldRepoBridge } from "../ipld/ipld-repo-bridge";
import type { AuditPluginSettings } from "../settings/audit-settings";
import { SyncOrchestrator } from "../sync/sync-orchestrator";

/** Serviços que existem enquanto o plugin está carregado; criados juntos e descartados juntos. */
export interface AuditServices {
  engine: DiskGitEngine;
  controller: AuditController;
  materializer: VaultNoteMaterializer;
  sync: SyncOrchestrator;
  syncLogStore: SyncLogStore;
}

export interface AuditServicesOptions {
  app: App;
  /** Pasta do plugin dentro de `.obsidian/plugins/`. */
  pluginDir: string;
  clock: HybridClock;
  auditState: PersistedAuditState;
  getSettings: () => AuditPluginSettings;
  onAuditStateChanged: (state: PersistedAuditState) => Promise<void>;
  savePluginData: () => Promise<void>;
  refreshSettingsTab: () => void;
  onBifurcation: (branchName: string) => void;
  isExternalFileSync: () => boolean;
}

/** Registra este aparelho na lista de pares do repositório (nome pode ter mudado nas configurações). */
export function registerSelfPeer(bridge: IpldRepoBridge, settings: AuditPluginSettings): void {
  if (!settings.syncChain.deviceIpns) return;
  bridge.registerPeer({
    ipnsKey: settings.syncChain.deviceIpns,
    deviceName: settings.syncChain.deviceName || "Obsidian",
    addedAt: Date.now(),
  });
}

/** Monta motor Git, controlador, materializador, logs e sincronização. Retorna `null` se o motor não iniciar. */
export async function createAuditServices(options: AuditServicesOptions): Promise<AuditServices | null> {
  const { app, pluginDir } = options;
  const settings = options.getSettings();

  const engine = new DiskGitEngine({
    storage: new ObsidianVaultStorageAdapter(app.vault.adapter, `${pluginDir}/audit-repo`),
    authorName: settings.authorName,
    authorEmail: settings.authorEmail,
    deviceIpns: settings.syncChain.deviceIpns,
    blockTransform: new NoopBlockTransform(),
    clock: options.clock,
  });

  try {
    await engine.init();
  } catch (err) {
    console.error("Falha ao inicializar DiskGitEngine:", err);
    new Notice("Audit Plugin: erro ao inicializar motor Git (veja o console).");
    return null;
  }

  // Limpeza pesada fora do onload; a sincronização só conecta depois, senão apagaria blocos recém-baixados ainda sem ref
  let markPruneDone: () => void = () => {};
  const startupPrune = new Promise<void>((resolve) => {
    markPruneDone = resolve;
  });
  app.workspace.onLayoutReady(() => {
    void engine
      .pruneUnreachableObjects()
      .catch(() => 0)
      .finally(() => markPruneDone());
  });

  registerSelfPeer(engine.getIpldBridge(), settings);

  const controller = new AuditController(engine, options.auditState, options.onAuditStateChanged);
  const materializer = new VaultNoteMaterializer(app, engine, controller);

  // Uma pasta por dispositivo: sincronizadores de arquivos não misturam nem sobrescrevem logs de outro aparelho
  const syncLogStore = new SyncLogStore({
    storage: new ObsidianVaultStorageAdapter(
      app.vault.adapter,
      `${pluginDir}/sync-logs/${settings.syncChain.deviceIpns}`
    ),
    retentionDays: 7,
    chunkSize: 25,
  });
  void syncLogStore.pruneExpired().catch(() => {});

  const sync = new SyncOrchestrator({
    app,
    engine,
    controller,
    materializer,
    syncLogger: syncLogStore,
    getSettings: options.getSettings,
    savePluginData: options.savePluginData,
    refreshSettingsTab: options.refreshSettingsTab,
    onBifurcation: options.onBifurcation,
    beforeConnect: () => startupPrune,
    isExternalFileSync: options.isExternalFileSync,
  });

  return { engine, controller, materializer, sync, syncLogStore };
}
