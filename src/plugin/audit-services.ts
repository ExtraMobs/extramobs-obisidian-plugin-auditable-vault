import { type App, Notice } from "obsidian";
import { type HybridClock, NoopBlockTransform, SyncLogStore } from "extramobs-sync-chain";
import { AuditController, type PersistedAuditState } from "../audit/audit-controller";
import { VaultNoteMaterializer } from "../audit/vault-note-materializer";
import { DiskGitEngine } from "../git/disk-git-engine";
import { ObsidianVaultStorageAdapter } from "../git/storage-adapter";
import type { IpldRepoBridge } from "../ipld/ipld-repo-bridge";
import { createObsidianMediaVault, MediaCoordinator } from "../media/media-coordinator";
import { MediaService } from "../media/media-service";
import { MediaStore } from "../media/media-store";
import type { AuditPluginSettings } from "../settings/settings-model";
import { SyncOrchestrator } from "../sync/sync-orchestrator";
import { isTrackedNoteFile } from "./workspace-notes";

/** Serviços que existem enquanto o plugin está carregado; criados juntos e descartados juntos. */
export interface AuditServices {
  engine: DiskGitEngine;
  controller: AuditController;
  materializer: VaultNoteMaterializer;
  sync: SyncOrchestrator;
  syncLogStore: SyncLogStore;
  media: MediaCoordinator;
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

/** Registra no histórico as notas que o plugin não viu: existiam antes dele ou mudaram com o app fechado. */
async function reconcileVaultWithHistory(app: App, controller: AuditController): Promise<void> {
  for (const file of app.vault.getFiles()) {
    if (!isTrackedNoteFile(file) || controller.isSuppressed(file.path)) continue;
    try {
      await controller.reconcileWithDisk(file.path, await app.vault.read(file));
    } catch (err) {
      console.error(`Falha ao alinhar o histórico de ${file.path}:`, err);
    }
  }
}

/** Monta motor Git, controlador, materializador, logs e sincronização. Retorna `null` se o motor não iniciar. */
export async function createAuditServices(options: AuditServicesOptions): Promise<AuditServices | null> {
  const { app, pluginDir } = options;
  const settings = options.getSettings();

  const repoStorage = new ObsidianVaultStorageAdapter(app.vault.adapter, `${pluginDir}/audit-repo`);
  const engine = new DiskGitEngine({
    storage: repoStorage,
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

  registerSelfPeer(engine.getIpldBridge(), settings);

  const controller = new AuditController(engine, options.auditState, options.onAuditStateChanged);

  const mediaVault = createObsidianMediaVault(app, controller);
  const mediaStore = new MediaStore(repoStorage, mediaVault);
  await mediaStore.load();
  let sync: SyncOrchestrator | null = null;
  let media: MediaCoordinator | null = null;
  const mediaService = new MediaService({
    engine,
    store: mediaStore,
    vault: mediaVault,
    fetchBlock: (cid) => sync?.fetchMediaBlock(cid) ?? Promise.resolve(null),
    getMaxBytes: () => Math.round(options.getSettings().syncChain.mediaMaxSizeMb * 1024 * 1024),
    onCommitted: () => {
      media?.invalidatePointers();
      sync?.scheduler.scheduleAutoSyncPublish();
    },
  });
  media = new MediaCoordinator({
    app,
    engine,
    controller,
    media: mediaService,
    getDownloadMode: () => options.getSettings().syncChain.mediaDownload,
  });
  const mediaCoordinator = media;

  // Fora do onload: limpeza pesada e depois o histórico alinhado ao disco. A cadeia só conecta depois:
  // antes, a limpeza apagaria blocos recém-baixados ainda sem ref, e uma nota vinda de outro aparelho
  // poderia sobrescrever uma mudança feita com o app fechado antes de ela entrar no histórico
  let markStartupDone: () => void = () => {};
  const startupWork = new Promise<void>((resolve) => {
    markStartupDone = resolve;
  });
  app.workspace.onLayoutReady(() => {
    void engine
      .pruneUnreachableObjects()
      .catch(() => 0)
      .then(() => reconcileVaultWithHistory(app, controller))
      .then(() => mediaCoordinator.trackReferenced())
      .catch((err) => console.error("Falha ao alinhar mídias com o histórico:", err))
      .finally(() => markStartupDone());
  });
  const materializer = new VaultNoteMaterializer(app, engine, controller, mediaCoordinator);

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

  sync = new SyncOrchestrator({
    app,
    engine,
    controller,
    materializer,
    syncLogger: syncLogStore,
    getSettings: options.getSettings,
    savePluginData: options.savePluginData,
    refreshSettingsTab: options.refreshSettingsTab,
    onBifurcation: options.onBifurcation,
    beforeConnect: () => startupWork,
    isExternalFileSync: options.isExternalFileSync,
    mediaProvider: mediaStore,
  });

  return { engine, controller, materializer, sync, syncLogStore, media: mediaCoordinator };
}
