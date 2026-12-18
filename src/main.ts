import type { EditorView } from "@codemirror/view";
import { MarkdownView, Notice, Plugin, TFile } from "obsidian";
import {
  generateLocalDeviceIpns,
  generateNodePrivateKeyBase64,
  HybridClock,
  NoopBlockTransform,
  SyncLogStore,
  type SyncChainManager,
  type SyncNetworkStats,
  type SyncTransportStatus,
} from "extramobs-sync-chain";
import { AuditController, type PersistedAuditState } from "./audit/audit-controller";
import { VaultNoteMaterializer } from "./audit/vault-note-materializer";
import { createAuditEditorExtension, replaceEditorContent } from "./editor/cm6-audit-extension";
import { formatCommitMessage } from "./git/commit-message";
import { DiskGitEngine } from "./git/disk-git-engine";
import { ObsidianVaultStorageAdapter } from "./git/storage-adapter";
import type { IGitAuditEngine } from "./git/types";
import type { ImportCarResult, IpldRepoBridge } from "./ipld/ipld-repo-bridge";
import {
  type AuditPluginSettings,
  type AuditSettingsHost,
  AuditSettingTab,
  DEFAULT_SETTINGS,
  type DeviceLocalSettings,
  sanitizeSettings,
  splitDeviceLocalSettings,
  type StoredPluginData,
  type SyncChainPeerView,
} from "./settings/audit-settings";
import { detectDefaultDeviceName } from "./settings/device-name";
import { detectExternalFileSync, isExternalFileSyncActive } from "./settings/external-sync-detect";
import { SyncOrchestrator } from "./sync/sync-orchestrator";
import { AuditHistoryModal } from "./ui/audit-modal";
import { RecentLogsModal } from "./ui/recent-logs-modal";

const DEVICE_LOCAL_STORAGE_KEY = "extramobs-auditable-vault:device";
const HLC_STORAGE_KEY = "extramobs-auditable-vault:hlc";

function isMarkdownFile(file: unknown): file is TFile {
  return file instanceof TFile && file.extension.toLowerCase() === "md";
}

export default class ObsidianAuditPlugin extends Plugin implements AuditSettingsHost {
  settings: AuditPluginSettings = { ...DEFAULT_SETTINGS };
  private auditState: PersistedAuditState = { cursors: {} };
  private engine: IGitAuditEngine | null = null;
  private diskEngine: DiskGitEngine | null = null;
  private ipldBridge: IpldRepoBridge | null = null;
  private controller: AuditController | null = null;
  private materializer: VaultNoteMaterializer | null = null;
  private sync: SyncOrchestrator | null = null;
  private syncLogStore: SyncLogStore | null = null;
  private lastActiveMdPath: string | null = null;
  private settingTab: AuditSettingTab | null = null;
  private detectedExternalSync: string | null = null;

  getIpldBridge(): IpldRepoBridge | null {
    return this.ipldBridge;
  }

  getDetectedExternalSync(): string | null {
    return this.detectedExternalSync;
  }

  /** Notas chegam por outro sincronizador neste dispositivo (configuração ou detecção automática). */
  private isExternalFileSync(): boolean {
    return isExternalFileSyncActive(this.settings.syncChain.externalFileSync, this.detectedExternalSync);
  }

  getSyncChainManager(): SyncChainManager<ImportCarResult> | null {
    return this.sync?.getSyncChainManager() ?? null;
  }

  async onload(): Promise<void> {
    await this.loadPluginData();

    let settingsDirty = false;
    if (!this.settings.syncChain.deviceIpns) {
      this.settings.syncChain.deviceIpns = generateLocalDeviceIpns();
      settingsDirty = true;
    }
    if (!this.settings.syncChain.deviceName || this.settings.syncChain.deviceName === "Obsidian") {
      this.settings.syncChain.deviceName = await detectDefaultDeviceName();
      settingsDirty = true;
    }
    if (!this.settings.syncChain.nodePrivateKeyBase64) {
      this.settings.syncChain.nodePrivateKeyBase64 = await generateNodePrivateKeyBase64();
      settingsDirty = true;
    }

    this.detectedExternalSync = await detectExternalFileSync(this.app).catch(() => null);

    const repoDir = `${this.app.vault.configDir}/plugins/${this.manifest.id}/audit-repo`;
    const storage = new ObsidianVaultStorageAdapter(this.app.vault.adapter, repoDir);

    const engine = new DiskGitEngine({
      storage,
      authorName: this.settings.authorName,
      authorEmail: this.settings.authorEmail,
      deviceIpns: this.settings.syncChain.deviceIpns,
      blockTransform: new NoopBlockTransform(),
      clock: new HybridClock({
        initial: Number(this.app.loadLocalStorage(HLC_STORAGE_KEY)) || 0,
        persist: (lastMs) => this.app.saveLocalStorage(HLC_STORAGE_KEY, lastMs),
      }),
    });

    try {
      await engine.init();
    } catch (err) {
      console.error("Falha ao inicializar DiskGitEngine:", err);
      new Notice("Audit Plugin: erro ao inicializar motor Git (veja o console).");
      return;
    }

    // Limpeza pesada fora do onload; a sincronização só conecta depois, senão apagaria blocos recém-baixados ainda sem ref
    let markPruneDone: () => void = () => {};
    const startupPrune = new Promise<void>((resolve) => {
      markPruneDone = resolve;
    });
    this.app.workspace.onLayoutReady(() => {
      void engine
        .pruneUnreachableObjects()
        .catch(() => 0)
        .finally(() => markPruneDone());
    });

    this.engine = engine;
    this.diskEngine = engine;
    this.ipldBridge = engine.getIpldBridge();
    this.ipldBridge.registerPeer({
      ipnsKey: this.settings.syncChain.deviceIpns,
      deviceName: this.settings.syncChain.deviceName || "Obsidian",
      addedAt: Date.now(),
    });

    this.controller = new AuditController(engine, this.auditState, async (state) => {
      this.auditState = state;
      await this.savePluginData();
    });
    this.materializer = new VaultNoteMaterializer(this.app, engine, this.controller);

    // Uma pasta por dispositivo: sincronizadores de arquivos não misturam nem sobrescrevem logs de outro aparelho
    const logDir = `${this.app.vault.configDir}/plugins/${this.manifest.id}/sync-logs/${this.settings.syncChain.deviceIpns}`;
    this.syncLogStore = new SyncLogStore({
      storage: new ObsidianVaultStorageAdapter(this.app.vault.adapter, logDir),
      retentionDays: 7,
      chunkSize: 25,
    });
    void this.syncLogStore.pruneExpired().catch(() => {});

    this.sync = new SyncOrchestrator({
      app: this.app,
      engine,
      controller: this.controller,
      materializer: this.materializer,
      syncLogger: this.syncLogStore,
      getSettings: () => this.settings,
      savePluginData: () => this.savePluginData(),
      refreshSettingsTab: () => this.settingTab?.display(),
      onBifurcation: (branchName) => this.notifyBifurcation(branchName),
      getActiveMarkdownFile: () => this.getActiveMarkdownFile(),
      getCmView: (mdView) => this.getCmView(mdView),
      beforeConnect: () => startupPrune,
      isExternalFileSync: () => this.isExternalFileSync(),
    });

    if (settingsDirty) {
      await this.savePluginData();
    }

    this.registerEditorAndWorkspaceHooks();
    this.registerCommandsAndUi();

    const initialFile = this.getActiveMarkdownFile();
    if (initialFile) {
      this.lastActiveMdPath = initialFile.path;
      const content = await this.readCurrentNoteContent(initialFile);
      await this.controller.ensureFileTracked(initialFile.path, content);
    }

    this.sync.tryAutoReconnect();
  }

  async onunload(): Promise<void> {
    this.sync?.clearTimers();
    await this.flushActiveEditor(formatCommitMessage("edit", "unload"));
    await this.sync?.dispose();
    await this.syncLogStore?.flush();
    await this.engine?.dispose();
    this.sync = null;
    this.syncLogStore = null;
    this.materializer = null;
    this.engine = null;
    this.diskEngine = null;
    this.ipldBridge = null;
    this.controller = null;
  }

  async saveSettings(): Promise<void> {
    if (this.ipldBridge && this.settings.syncChain.deviceIpns) {
      this.ipldBridge.registerPeer({
        ipnsKey: this.settings.syncChain.deviceIpns,
        deviceName: this.settings.syncChain.deviceName || "Obsidian",
        addedAt: Date.now(),
      });
    }
    await this.savePluginData();
  }

  async onAuthorSettingsChanged(authorName: string, authorEmail: string): Promise<void> {
    await this.engine?.updateAuthor?.(authorName, authorEmail);
  }

  getSyncChainStatus(): SyncTransportStatus {
    return this.sync?.getStatus() ?? "disconnected";
  }

  getSyncNetworkStats(): SyncNetworkStats {
    return (
      this.sync?.getNetworkStats() ?? {
        connectedPeers: 0,
        channelSubscribers: 0,
        listenMultiaddrs: [],
      }
    );
  }

  getSyncChainPeers(): SyncChainPeerView[] {
    return this.sync?.getPeers() ?? [];
  }

  async removeSyncChainPeer(ipnsKey: string): Promise<void> {
    await this.sync?.removePeer(ipnsKey);
  }

  async resetAuditRepository(clearVault: boolean): Promise<void> {
    if (this.sync) {
      await this.sync.resetRepository(clearVault);
      return;
    }
    await this.controller?.clearAllState();
    await this.diskEngine?.resetRepository();
    let deletedNotes = 0;
    if (clearVault && this.materializer) {
      deletedNotes = await this.materializer.clearAllMarkdownFiles();
    }
    new Notice(
      clearVault
        ? `Repositório e vault resetados (${deletedNotes} nota(s) apagada(s)).`
        : "Repositório de auditoria resetado."
    );
    this.settingTab?.display();
  }

  hasActiveSyncCredentials(): boolean {
    return this.sync?.hasActiveCredentials() ?? false;
  }

  async activateNewSyncChain(password: string): Promise<void> {
    await this.sync?.activateNewChain(password);
  }

  async leaveSyncChain(): Promise<void> {
    await this.sync?.leaveChain();
  }

  async initializeSyncChainPassword(password: string): Promise<void> {
    await this.sync?.initializePassword(password);
  }

  async persistSessionCredentials(): Promise<void> {
    await this.sync?.persistSessionCredentials();
  }

  async connectSyncChain(password?: string, expectedChainFingerprint?: string): Promise<void> {
    if (!this.sync) throw new Error("SyncOrchestrator não inicializado.");
    await this.sync.connect(password, expectedChainFingerprint);
  }

  async disconnectSyncChain(): Promise<void> {
    await this.sync?.getSyncChainManager().disconnect();
  }

  async syncChainNow(): Promise<void> {
    await this.sync?.syncNow(() => this.flushActiveEditor(formatCommitMessage("edit", "group_closed")));
  }

  async copySyncChainInvite(): Promise<void> {
    await this.sync?.copyInvite();
  }

  async joinSyncChainWithInvite(inviteCode: string, password?: string): Promise<void> {
    await this.sync?.joinWithInvite(inviteCode, password);
  }

  async clearSavedSyncCredentials(): Promise<void> {
    await this.sync?.clearSavedCredentials();
  }

  openRecentLogsModal(): void {
    if (!this.syncLogStore) {
      new Notice("Registro de logs ainda não inicializado.");
      return;
    }

    new RecentLogsModal(this.app, {
      logStore: this.syncLogStore,
      pageSize: 25,
    }).open();
  }

  private registerEditorAndWorkspaceHooks(): void {
    this.registerEditorExtension(
      createAuditEditorExtension({
        getActiveMarkdownPath: () => this.getActiveMarkdownFile()?.path ?? null,
        isSuppressed: (vaultPath) => this.controller?.isSuppressed(vaultPath) ?? false,
        onLiveEdit: (vaultPath, currentContent) => this.handleLiveEdit(vaultPath, currentContent),
        onProgrammaticEdit: (vaultPath, currentContent) => {
          if (!this.isExternalFileSync() || !this.controller) {
            this.handleLiveEdit(vaultPath, currentContent);
            return;
          }
          void this.controller
            .recordProgrammaticChange(
              vaultPath,
              currentContent,
              () => this.diskHasContent(vaultPath, currentContent),
              (branchName) => this.notifyBifurcation(branchName)
            )
            .then(() => this.sync?.scheduleIdleSealAndPublish(vaultPath, 1_500))
            .catch((err) => console.error("Falha ao registrar mudança programática:", err));
        },
        onGroupBoundary: (vaultPath, closedContent, nextContent) => {
          this.sync?.noteLocalActivity(vaultPath);
          void this.handleGroupBoundary(vaultPath, closedContent, nextContent);
        },
        onNativeUndo: (vaultPath, beforeContent, afterContent) => {
          void this.controller
            ?.syncAfterNativeUndo(vaultPath, beforeContent, afterContent)
            .then(() => this.sync?.scheduleAutoSyncPublish(400));
        },
        onNativeRedo: (vaultPath, afterContent) => {
          void this.controller
            ?.syncAfterNativeRedo(vaultPath, afterContent)
            .then(() => this.sync?.scheduleAutoSyncPublish(400));
        },
        onCursorActivity: (vaultPath) => {
          this.sync?.noteLocalActivity(vaultPath);
        },
      })
    );

    this.registerEvent(
      this.app.workspace.on("active-leaf-change", () => {
        void this.handleActiveLeafChange();
      })
    );

    this.registerEvent(
      this.app.workspace.on("file-open", () => {
        void this.handleActiveLeafChange();
      })
    );

    this.registerEvent(
      this.app.vault.on("rename", (file, oldPath) => {
        if (!isMarkdownFile(file) || !oldPath.toLowerCase().endsWith(".md")) return;
        if (this.controller?.isSuppressed(oldPath) || this.controller?.isSuppressed(file.path)) return;
        void this.handleFileRename(oldPath, file);
      })
    );

    // O Obsidian dispara "create" para cada arquivo existente ao carregar o vault; só escuta após o layout
    this.app.workspace.onLayoutReady(() => {
      this.registerEvent(
        this.app.vault.on("create", (file) => {
          if (!isMarkdownFile(file) || !this.controller) return;
          if (this.controller.isSuppressed(file.path)) return;
          void this.readCurrentNoteContent(file)
            .then(async (content) => {
              // shortcut: nota nova com conteúdo, com outro sincronizador ativo, é tratada como chegada externa;
              // nota criada vazia é do usuário. Templates que já criam com texto ficam marcados como externos.
              if (this.isExternalFileSync() && content.length > 0) {
                await this.controller?.recordExternalArrival(file.path, content);
              } else {
                await this.controller?.ensureFileTracked(file.path, content);
              }
            })
            .then(() => {
              this.sync?.scheduleAutoSyncPublish();
            })
            .catch(() => {});
        })
      );

      // Notas fechadas alteradas por outro sincronizador (as abertas chegam pelo editor como mudança programática)
      this.registerEvent(
        this.app.vault.on("modify", (file) => {
          if (!isMarkdownFile(file) || !this.controller || !this.isExternalFileSync()) return;
          if (this.controller.isSuppressed(file.path) || this.isOpenInEditor(file.path)) return;
          void this.app.vault
            .read(file)
            .then((content) => this.controller?.recordExternalArrival(file.path, content))
            .then((result) => {
              if (result === "external" || result === "known") {
                this.sync?.scheduleAutoSyncPublish();
              }
            })
            .catch(() => {});
        })
      );
    });

    this.registerEvent(
      this.app.vault.on("delete", (file) => {
        if (!isMarkdownFile(file)) return;
        if (this.controller?.isSuppressed(file.path)) return;
        void this.controller
          ?.handleDelete(file.path)
          .then(() => {
            this.sync?.scheduleAutoSyncPublish();
          })
          .catch((err) => {
            console.error("Falha ao registrar exclusão da nota no histórico:", err);
          });
      })
    );

    this.registerDomEvent(window, "blur", () => {
      void this.flushActiveEditor(formatCommitMessage("edit", "window_blur"));
    });

    this.registerDomEvent(window, "focus", () => {
      this.sync?.handleAppResume();
    });

    this.registerDomEvent(document, "visibilitychange", () => {
      if (document.visibilityState === "visible") {
        this.sync?.handleAppResume();
      }
    });

    this.registerDomEvent(window, "online", () => {
      this.sync?.handleNetworkOnline();
    });
  }

  private registerCommandsAndUi(): void {
    this.addCommand({
      id: "open-audit-modal",
      name: "Abrir histórico de auditoria da nota atual",
      hotkeys: [{ modifiers: ["Mod", "Shift"], key: "h" }],
      callback: () => {
        void this.openAuditModal();
      },
    });

    this.addCommand({
      id: "copy-ipld-root-cid",
      name: "Copiar CID raiz IPLD do repositório",
      callback: () => {
        void this.copyIpldRootCid();
      },
    });

    this.addCommand({
      id: "export-ipld-car",
      name: "Exportar pacote IPLD (.car) para sincronização",
      callback: () => {
        void this.exportIpldCar();
      },
    });

    this.addCommand({
      id: "import-ipld-car",
      name: "Importar pacote IPLD (.car) e restaurar notas",
      callback: () => {
        this.materializer?.importCarWithNativePicker(this.settings.syncChain.deviceIpns);
      },
    });

    this.addCommand({
      id: "sync-chain-now",
      name: "Sincronizar agora",
      callback: () => {
        void this.syncChainNow();
      },
    });

    this.addCommand({
      id: "copy-sync-chain-invite",
      name: "Copiar convite da cadeia de sincronização",
      callback: () => {
        void this.copySyncChainInvite();
      },
    });

    this.registerEvent(
      this.app.workspace.on("file-menu", (menu, file) => {
        if (!isMarkdownFile(file)) return;
        menu.addItem((item) => {
          item
            .setTitle("Histórico de Auditoria")
            .setIcon("history")
            .onClick(() => {
              void this.openAuditModal(file);
            });
        });
      })
    );

    this.settingTab = new AuditSettingTab(this.app, this, this);
    this.addSettingTab(this.settingTab);
  }

  private getActiveMarkdownFile(): TFile | null {
    const view = this.app.workspace.getActiveViewOfType(MarkdownView);
    return view && isMarkdownFile(view.file) ? view.file : null;
  }

  private getCmView(mdView: MarkdownView): EditorView | null {
    const editor = mdView.editor as unknown as { cm?: EditorView };
    return editor?.cm ?? null;
  }

  private handleLiveEdit(vaultPath: string, currentContent: string): void {
    this.controller?.recordLiveEdit(vaultPath, currentContent, formatCommitMessage("edit"), (branchName) => {
      this.notifyBifurcation(branchName);
    });
    this.sync?.scheduleIdleSealAndPublish(vaultPath, 1_500);
  }

  private async diskHasContent(vaultPath: string, content: string): Promise<boolean> {
    const file = this.app.vault.getAbstractFileByPath(vaultPath);
    return isMarkdownFile(file) && (await this.app.vault.read(file)) === content;
  }

  private isOpenInEditor(vaultPath: string): boolean {
    return this.app.workspace
      .getLeavesOfType("markdown")
      .some((leaf) => leaf.view instanceof MarkdownView && leaf.view.file?.path === vaultPath);
  }

  private async readCurrentNoteContent(file: TFile): Promise<string> {
    const activeView = this.app.workspace.getActiveViewOfType(MarkdownView);
    if (activeView?.file?.path === file.path) {
      return activeView.editor.getValue();
    }
    return this.app.vault.read(file);
  }

  private notifyBifurcation(branchName: string): void {
    if (this.settings.notifyOnBifurcation) {
      new Notice(`Nova bifurcação criada: ${branchName}`);
    }
  }

  private async handleGroupBoundary(
    vaultPath: string,
    closedContent: string,
    nextContent: string
  ): Promise<void> {
    if (!this.controller) return;
    await this.controller.recordGroupBoundary(vaultPath, closedContent, nextContent, (branchName) => {
      this.notifyBifurcation(branchName);
    });
    this.sync?.scheduleIdleSealAndPublish(vaultPath, 1_500);
  }

  private async flushActiveEditor(reason: string): Promise<void> {
    const mdView = this.app.workspace.getActiveViewOfType(MarkdownView);
    const file = mdView?.file;
    if (!mdView || !isMarkdownFile(file) || !this.controller) return;

    this.sync?.clearIdleSealIfPath(file.path);
    const content = mdView.editor.getValue();
    await this.controller.ensureFileTracked(file.path, content);
    await this.controller.closeEditGroup(file.path, content, reason, (branchName) => {
      this.notifyBifurcation(branchName);
    });
    this.sync?.scheduleAutoSyncPublish();
  }

  private async handleActiveLeafChange(): Promise<void> {
    if (!this.controller) return;

    const currentFile = this.getActiveMarkdownFile();
    const currentPath = currentFile?.path ?? null;

    if (currentPath && currentPath === this.lastActiveMdPath) {
      const content = await this.readCurrentNoteContent(currentFile!);
      await this.controller.ensureFileTracked(currentPath, content);
      this.sync?.requestFileSyncThrottled(currentPath);
      return;
    }

    if (this.lastActiveMdPath) {
      const prevAbstract = this.app.vault.getAbstractFileByPath(this.lastActiveMdPath);
      if (isMarkdownFile(prevAbstract)) {
        await this.controller.closeEditGroup(
          prevAbstract.path,
          undefined,
          formatCommitMessage("edit", "switch_note"),
          (branchName) => this.notifyBifurcation(branchName)
        );
        this.sync?.scheduleAutoSyncPublish();
      }
    }

    this.lastActiveMdPath = currentPath;
    if (currentFile) {
      const content = await this.readCurrentNoteContent(currentFile);
      await this.controller.ensureFileTracked(currentFile.path, content);
      // Nota aberta diferente do histórico sem edição local: mudou por fora (ex.: com o app fechado)
      if (this.isExternalFileSync()) {
        const diskContent = await this.app.vault.read(currentFile);
        const result = await this.controller.recordExternalArrivalOnOpen(
          currentFile.path,
          content,
          diskContent
        );
        if (result === "external" || result === "known") {
          this.sync?.scheduleAutoSyncPublish();
        }
      }
      this.sync?.requestFileSyncThrottled(currentFile.path);
    }
  }

  private async handleFileRename(oldPath: string, file: TFile): Promise<void> {
    if (!this.controller) return;
    const content = await this.readCurrentNoteContent(file);
    await this.controller.handleRename(oldPath, file.path, content);
    if (this.lastActiveMdPath === oldPath) {
      this.lastActiveMdPath = file.path;
    }
    this.sync?.scheduleAutoSyncPublish();
  }

  private async copyIpldRootCid(): Promise<void> {
    if (!this.ipldBridge) {
      new Notice("Repositório IPLD ainda não inicializado.");
      return;
    }

    const cid = (await this.ipldBridge.getRootCid()) ?? (await this.ipldBridge.syncRoot());
    const cidStr = cid.toString();

    try {
      if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(cidStr);
        new Notice(`CID raiz IPLD copiado: ${cidStr}`);
        return;
      }
    } catch {
      // fallback to notice only
    }
    new Notice(`CID raiz IPLD: ${cidStr}`);
  }

  private async exportIpldCar(): Promise<void> {
    if (!this.materializer) {
      new Notice("Motor Git/IPLD ainda não inicializado.");
      return;
    }
    await this.flushActiveEditor(formatCommitMessage("edit", "group_closed"));
    await this.materializer.exportCarWithNativePicker();
  }

  private async openAuditModal(targetFile?: TFile): Promise<void> {
    const mdView = this.app.workspace.getActiveViewOfType(MarkdownView);
    const activeFile = targetFile ?? mdView?.file ?? this.app.workspace.getActiveFile();
    if (!isMarkdownFile(activeFile) || !this.engine || !this.controller) {
      new Notice("Abra uma nota Markdown para inspecionar o histórico de auditoria.");
      return;
    }

    this.sync?.requestFileSyncThrottled(activeFile.path);

    try {
      if (mdView?.file?.path === activeFile.path) {
        await this.flushActiveEditor(formatCommitMessage("edit", "open_modal"));
      } else {
        await this.controller.closeEditGroup(
          activeFile.path,
          undefined,
          formatCommitMessage("edit", "open_modal")
        );
      }
    } catch (err) {
      console.error("Audit flush before modal failed:", err);
    }

    const modal = new AuditHistoryModal(
      this.app,
      activeFile.path,
      this.engine,
      this.controller,
      async (_branchName, _commitSha, content) => {
        const targetLeaf = this.app.workspace
          .getLeavesOfType("markdown")
          .find((leaf) => leaf.view instanceof MarkdownView && leaf.view.file?.path === activeFile.path);
        const targetMdView = targetLeaf?.view instanceof MarkdownView ? targetLeaf.view : null;
        const cmView = targetMdView ? this.getCmView(targetMdView) : null;

        await this.controller!.withSuppressed(activeFile.path, async () => {
          if (cmView) {
            replaceEditorContent(cmView, content);
          } else {
            await this.app.vault.modify(activeFile, content);
          }
        });
      },
      {
        localDeviceIpns: this.settings.syncChain.deviceIpns,
        resolveDeviceName: (ipnsKey) => this.ipldBridge?.getPeerDisplayName(ipnsKey) ?? null,
      }
    );
    modal.open();
  }

  private async loadPluginData(): Promise<void> {
    const raw = (await this.loadData()) as StoredPluginData | null;
    const local = this.app.loadLocalStorage(DEVICE_LOCAL_STORAGE_KEY) as Partial<DeviceLocalSettings> | null;
    // Sem registro local: migra a identidade antiga do data.json uma única vez e a remove de lá
    this.settings = sanitizeSettings({
      ...raw?.settings,
      syncChain: { ...raw?.settings?.syncChain, ...local },
    });
    this.auditState = raw?.auditState ?? { cursors: {} };
    if (!local) {
      await this.savePluginData();
    }
  }

  private async savePluginData(): Promise<void> {
    const { shared, local } = splitDeviceLocalSettings(sanitizeSettings(this.settings));
    this.app.saveLocalStorage(DEVICE_LOCAL_STORAGE_KEY, local);
    const payload: StoredPluginData = {
      settings: shared,
      auditState: this.auditState,
    };
    await this.saveData(payload);
  }
}
