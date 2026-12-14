import type { EditorView } from "@codemirror/view";
import { MarkdownView, Notice, Plugin, TFile } from "obsidian";
import { AuditController, type PersistedAuditState } from "./audit/audit-controller";
import { VaultNoteMaterializer } from "./audit/vault-note-materializer";
import { NoopBlockTransform } from "./crypto/block-transform";
import {
  generateChainSaltHex,
  generateLocalDeviceIpns,
  HybridChainAuth,
  type SerializedChainCredentials,
} from "./crypto/chain-auth";
import { createAuditEditorExtension, replaceEditorContent } from "./editor/cm6-audit-extension";
import { formatCommitMessage } from "./git/commit-message";
import { DiskGitEngine } from "./git/disk-git-engine";
import { ObsidianVaultStorageAdapter } from "./git/storage-adapter";
import type { IGitAuditEngine } from "./git/types";
import type { IpldRepoBridge } from "./ipld/ipld-repo-bridge";
import {
  type AuditPluginSettings,
  type AuditSettingsHost,
  AuditSettingTab,
  DEFAULT_SETTINGS,
  DEFAULT_SYNC_CHAIN_SETTINGS,
  sanitizeSettings,
  type StoredPluginData,
  type SyncChainPeerView,
} from "./settings/audit-settings";
import { detectDefaultDeviceName } from "./settings/device-name";
import {
  generateNodePrivateKeyBase64,
  HeliaP2pTransport,
} from "./sync/helia-p2p-transport";
import { SyncChainManager } from "./sync/sync-chain-manager";
import type { SyncNetworkStats, SyncTransportStatus } from "./sync/sync-transport";
import { AuditHistoryModal } from "./ui/audit-modal";
import { ChainJoinProgressModal, promptChainPassword } from "./ui/chain-password-modal";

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
  private syncManager: SyncChainManager | null = null;
  private sessionChainCredentials: SerializedChainCredentials | null = null;
  private autoSyncTimer: number | null = null;
  private idleSealTimer: number | null = null;
  private idleSealPath: string | null = null;
  private lastActiveMdPath: string | null = null;
  private readonly lastFileRequestAt = new Map<string, number>();
  private lastAppResumeAt = 0;
  private activeJoinProgress: {
    modal: ChainJoinProgressModal;
    timer: number | null;
    done: () => void;
  } | null = null;
  private settingTab: AuditSettingTab | null = null;

  getIpldBridge(): IpldRepoBridge | null {
    return this.ipldBridge;
  }

  getSyncChainManager(): SyncChainManager | null {
    return this.syncManager;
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

    const repoDir = `${this.app.vault.configDir}/plugins/${this.manifest.id}/audit-repo`;
    const storage = new ObsidianVaultStorageAdapter(this.app.vault.adapter, repoDir);

    const engine = new DiskGitEngine({
      storage,
      authorName: this.settings.authorName,
      authorEmail: this.settings.authorEmail,
      deviceIpns: this.settings.syncChain.deviceIpns,
      blockTransform: new NoopBlockTransform(),
    });

    try {
      await engine.init();
    } catch (err) {
      console.error("Falha ao inicializar DiskGitEngine:", err);
      new Notice("Audit Plugin: erro ao inicializar motor Git (veja o console).");
      return;
    }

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

    const transport = new HeliaP2pTransport(this.ipldBridge.getBlockstore());
    this.syncManager = new SyncChainManager(engine, transport, {
      onSyncApplied: async (evt) => {
        if (!this.materializer) return;
        const mat = await this.materializer.materializeActiveFiles(
          this.settings.syncChain.deviceIpns
        );
        const nonConflictUpdates = (mat.updatedFiles ?? []).filter(
          (f) => !mat.conflicts.includes(f.vaultPath)
        );
        await this.refreshOpenEditors(nonConflictUpdates);
        const hasVaultChanges =
          mat.createdCount > 0 || mat.updatedCount > 0 || mat.conflicts.length > 0;
        if (hasVaultChanges) {
          const conflictHint =
            mat.conflicts.length > 0
              ? ` (${mat.conflicts.length} conflito(s) no histórico Ctrl+Shift+H)`
              : "";
          new Notice(
            `Sincronização (${evt.deviceName}): ${mat.createdCount} criada(s), ${mat.updatedCount} atualizada(s)${conflictHint}.`
          );
        }
        if (this.activeJoinProgress) {
          this.activeJoinProgress.done();
        }
        this.settingTab?.display();
      },
      onRootResponse: (evt) => {
        if (this.activeJoinProgress && (evt.status === "empty" || evt.alreadyInSync)) {
          this.activeJoinProgress.done();
        }
        this.settingTab?.display();
      },
      onFileSyncApplied: async (evt) => {
        if (!this.materializer || !this.controller) return;
        const mat = await this.materializer.materializeSingleFile(
          evt.filePath,
          this.settings.syncChain.deviceIpns
        );
        const nonConflictUpdates = (mat.updatedFiles ?? []).filter(
          (f) => !mat.conflicts.includes(f.vaultPath)
        );
        await this.refreshOpenEditors(nonConflictUpdates);
        const hasVaultChanges =
          mat.createdCount > 0 || mat.updatedCount > 0 || mat.conflicts.length > 0;
        if (hasVaultChanges) {
          const conflictHint =
            mat.conflicts.length > 0
              ? ` (${mat.conflicts.length} conflito(s) no histórico Ctrl+Shift+H)`
              : "";
          new Notice(`Nota sincronizada (${evt.deviceName}): ${evt.filePath}${conflictHint}.`);
        }
        this.settingTab?.display();
      },
      onSecurityRejection: (reason) => {
        console.warn("Sincronização rejeitou pacote inválido:", reason);
      },
      onPeersChanged: () => {
        this.settingTab?.display();
      },
    });

    if (settingsDirty) {
      await this.savePluginData();
    }

    this.registerEditorAndWorkspaceHooks();
    this.registerCommandsAndUi();

    // Garante rastreamento da nota já aberta ao iniciar o plugin
    const initialFile = this.getActiveMarkdownFile();
    if (initialFile) {
      this.lastActiveMdPath = initialFile.path;
      const content = await this.readCurrentNoteContent(initialFile);
      await this.controller.ensureFileTracked(initialFile.path, content);
    }

    // Reconexão automática opcional quando sincronização ativa e credencial salva
    const sc = this.settings.syncChain;
    if (sc.enabled && sc.rememberCredentials && sc.savedCredentials && sc.topic) {
      void this.connectSyncChain().catch((err) => {
        console.warn("Reconexão automática da sincronização falhou:", err);
      });
    }
  }

  async onunload(): Promise<void> {
    this.clearIdleSealTimer();
    if (this.autoSyncTimer !== null) {
      window.clearTimeout(this.autoSyncTimer);
      this.autoSyncTimer = null;
    }
    await this.flushActiveEditor(formatCommitMessage("edit", "unload"));
    await this.syncManager?.disconnect();
    await this.engine?.dispose();
    this.sessionChainCredentials = null;
    this.syncManager = null;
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
    return this.syncManager?.getStatus() ?? "disconnected";
  }

  getSyncNetworkStats(): SyncNetworkStats {
    return (
      this.syncManager?.getNetworkStats() ?? {
        connectedPeers: 0,
        channelSubscribers: 0,
        listenMultiaddrs: [],
      }
    );
  }

  getSyncChainPeers(): SyncChainPeerView[] {
    const localIpns = this.settings.syncChain.deviceIpns;
    const peers = this.ipldBridge?.getPeers() ?? [];
    const mapped = peers.map((p) => ({
      ipnsKey: p.ipnsKey,
      deviceName: p.deviceName || p.ipnsKey.slice(0, 12),
      isCurrent: Boolean(localIpns) && p.ipnsKey === localIpns,
      lastActiveAt: p.lastActiveAt ?? p.addedAt,
    }));
    return mapped.sort((a, b) => {
      if (a.isCurrent !== b.isCurrent) return a.isCurrent ? -1 : 1;
      return a.deviceName.localeCompare(b.deviceName);
    });
  }

  async removeSyncChainPeer(ipnsKey: string): Promise<void> {
    if (this.syncManager) {
      await this.syncManager.removePeer(ipnsKey);
    } else if (this.ipldBridge) {
      this.ipldBridge.removePeer(ipnsKey);
      await this.ipldBridge.syncRoot();
    }
    new Notice("Dispositivo removido da cadeia.");
  }

  hasActiveSyncCredentials(): boolean {
    return Boolean(this.sessionChainCredentials || this.syncManager?.isAuthenticated());
  }

  async activateNewSyncChain(password: string): Promise<void> {
    const sc = this.settings.syncChain;
    sc.enabled = true;
    sc.chainSaltHex = generateChainSaltHex();
    await this.initializeSyncChainPassword(password);
    await this.savePluginData();
    await this.connectSyncChain(password);
  }

  async leaveSyncChain(): Promise<void> {
    this.clearIdleSealTimer();
    if (this.autoSyncTimer !== null) {
      window.clearTimeout(this.autoSyncTimer);
      this.autoSyncTimer = null;
    }
    await this.syncManager?.disconnect();
    this.sessionChainCredentials = null;
    const sc = this.settings.syncChain;
    sc.enabled = false;
    sc.autoConnect = false;
    sc.rememberCredentials = false;
    sc.savedCredentials = null;
    sc.topic = DEFAULT_SYNC_CHAIN_SETTINGS.topic;
    sc.chainSaltHex = "";
    sc.chainFingerprint = "";
    sc.relayMultiaddrs = [];
    sc.knownPeerEndpoints = [];
    this.ipldBridge?.setAuth(null);
    await this.savePluginData();
    new Notice("Dispositivo removido da cadeia de sincronização. O repositório local foi mantido.");
  }

  async initializeSyncChainPassword(password: string): Promise<void> {
    const sc = this.settings.syncChain;
    const topic = sc.topic || "obsidian-vault";
    const auth = await HybridChainAuth.fromPassword(
      password,
      topic,
      sc.chainSaltHex || undefined
    );
    const creds = auth.exportCredentials();
    sc.chainFingerprint = await auth.getPublicKeyFingerprint();
    this.sessionChainCredentials = creds;
    this.ipldBridge?.setAuth(auth);
    if (sc.rememberCredentials) {
      sc.savedCredentials = creds;
      await this.savePluginData();
    }
  }

  async persistSessionCredentials(): Promise<void> {
    if (this.sessionChainCredentials) {
      this.settings.syncChain.savedCredentials = this.sessionChainCredentials;
      await this.savePluginData();
    }
  }

  async connectSyncChain(
    password?: string,
    expectedChainFingerprint?: string
  ): Promise<void> {
    if (!this.syncManager) throw new Error("SyncChainManager não inicializado.");
    const sc = this.settings.syncChain;
    const expectedFp = expectedChainFingerprint || sc.chainFingerprint || undefined;
    const creds = await this.syncManager.connect(
      {
        topic: sc.topic,
        deviceIpns: sc.deviceIpns,
        deviceName: sc.deviceName,
        chainSaltHex: sc.chainSaltHex || undefined,
        relayMultiaddrs: sc.relayMultiaddrs,
        nodePrivateKeyBase64: sc.nodePrivateKeyBase64 || undefined,
        knownPeerEndpoints: sc.knownPeerEndpoints,
      },
      {
        password,
        savedCredentials:
          this.sessionChainCredentials ?? (sc.rememberCredentials ? sc.savedCredentials : null),
        expectedChainFingerprint: expectedFp,
      }
    );

    this.sessionChainCredentials = creds;
    let dirty = false;
    const activeFp = this.syncManager.getChainFingerprint();
    if (activeFp && !sc.chainFingerprint) {
      sc.chainFingerprint = activeFp;
      dirty = true;
    }
    if (creds.chainSaltHex && !sc.chainSaltHex) {
      sc.chainSaltHex = creds.chainSaltHex;
      dirty = true;
    }
    if (sc.rememberCredentials) {
      sc.savedCredentials = creds;
      dirty = true;
    }
    if (dirty) {
      await this.savePluginData();
    }
    new Notice(`Sincronização conectada no canal "${sc.topic}".`);
  }

  async disconnectSyncChain(): Promise<void> {
    await this.syncManager?.disconnect();
  }

  async syncChainNow(): Promise<void> {
    if (!this.syncManager || this.syncManager.getStatus() !== "connected") {
      new Notice("Conecte a sincronização nas configurações primeiro.");
      return;
    }
    await this.flushActiveEditor(formatCommitMessage("edit", "group_closed"));
    const cid = await this.syncManager.syncNow();
    new Notice(cid ? `Sincronização publicada: ${cid}` : "Sincronização concluída.");
  }

  async copySyncChainInvite(): Promise<void> {
    if (!this.syncManager) return;
    if (!this.settings.syncChain.topic) {
      new Notice("Configure o nome do canal antes de gerar um convite.");
      return;
    }

    const invite = await this.syncManager.getInviteCode();

    if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(invite);
      new Notice("Convite da cadeia de sincronização copiado para a área de transferência.");
    } else {
      new Notice(invite);
    }
  }

  async joinSyncChainWithInvite(inviteCode: string, password?: string): Promise<void> {
    const invite = SyncChainManager.parseInviteCode(inviteCode);
    const sc = this.settings.syncChain;
    const topicChanged = invite.topic !== sc.topic;

    let effectivePassword = password;
    if (
      !effectivePassword &&
      (invite.version === 3 || topicChanged || (!this.sessionChainCredentials && !sc.savedCredentials))
    ) {
      effectivePassword = (await promptChainPassword(this.app, "unlock")) ?? undefined;
      if (!effectivePassword) return;
    }

    let resolvedSaltHex = "";
    let resolvedFingerprint = "";

    // Decifra o convite (v3: salt + sha256 cifrados com AES-GCM) ou valida contra sha256 (v2) antes de iniciar Helia
    if (effectivePassword) {
      const decrypted = await SyncChainManager.decryptInvite(invite, effectivePassword);
      resolvedSaltHex = decrypted.chainSaltHex ?? "";
      resolvedFingerprint = decrypted.chainFingerprint;

      const candidateAuth = await HybridChainAuth.fromPassword(
        effectivePassword,
        invite.topic,
        resolvedSaltHex || undefined
      );
      const candidateFp = await candidateAuth.getPublicKeyFingerprint();
      if (candidateFp !== resolvedFingerprint) {
        throw new Error("Senha incorreta para este convite.");
      }
    } else {
      const cached =
        this.sessionChainCredentials ?? (sc.rememberCredentials ? sc.savedCredentials : null);
      if (!cached) {
        throw new Error("Informe a senha da cadeia para entrar.");
      }
      resolvedFingerprint = invite.version === 2 ? invite.chainFingerprint : "";
      const candidateAuth = HybridChainAuth.fromSerializedCredentials(cached);
      const candidateFp = await candidateAuth.getPublicKeyFingerprint();
      if (!resolvedFingerprint || candidateFp !== resolvedFingerprint) {
        throw new Error("Credencial salva não corresponde a este convite.");
      }
      resolvedSaltHex = candidateAuth.getChainSaltHex() ?? "";
    }

    this.activeJoinProgress?.done();
    let timer: number | null = null;
    const progressModal = new ChainJoinProgressModal(this.app, () => {
      if (timer !== null) {
        window.clearInterval(timer);
        timer = null;
      }
      this.activeJoinProgress = null;
      this.settingTab?.display();
    });
    const done = () => {
      if (timer !== null) {
        window.clearInterval(timer);
        timer = null;
      }
      this.activeJoinProgress = null;
      progressModal.finish();
      this.settingTab?.display();
    };
    this.activeJoinProgress = { modal: progressModal, timer, done };
    progressModal.open();

    sc.enabled = true;
    sc.topic = invite.topic;
    sc.chainSaltHex = resolvedSaltHex;
    sc.chainFingerprint = resolvedFingerprint;
    if (topicChanged || resolvedSaltHex) {
      this.sessionChainCredentials = null;
      sc.savedCredentials = null;
    }
    await this.savePluginData();

    progressModal.setStage(`Conectando ao canal "${invite.topic}" na rede IPFS...`);
    await this.connectSyncChain(effectivePassword, resolvedFingerprint);
    this.settingTab?.display();

    progressModal.setStage("Solicitando último CID assinado no GossipSub...");
    await this.syncManager?.requestLatestRoot().catch(() => {});

    let elapsed = 0;
    timer = window.setInterval(() => {
      elapsed += 5;
      const stats = this.getSyncNetworkStats();
      const hasRelay = stats.listenMultiaddrs.some((a) => a.includes("/p2p-circuit"));
      progressModal.setPeerInfo(
        `Rede IPFS: ${stats.connectedPeers} peer(s) · Relay: ${hasRelay ? "OK" : "aguardando"} · No canal: ${stats.channelSubscribers}`
      );
      if (elapsed >= 60) {
        progressModal.setStage("Aguardando outros dispositivos ficarem online...");
        if (timer !== null) {
          window.clearInterval(timer);
          timer = null;
        }
        return;
      }
      void this.syncManager?.requestLatestRoot().catch(() => {});
    }, 5_000);
    if (this.activeJoinProgress) {
      this.activeJoinProgress.timer = timer;
    }
  }

  async clearSavedSyncCredentials(): Promise<void> {
    this.settings.syncChain.savedCredentials = null;
    await this.savePluginData();
  }

  private registerEditorAndWorkspaceHooks(): void {
    this.registerEditorExtension(
      createAuditEditorExtension({
        getActiveMarkdownPath: () => this.getActiveMarkdownFile()?.path ?? null,
        isSuppressed: (vaultPath) => this.controller?.isSuppressed(vaultPath) ?? false,
        onLiveEdit: (vaultPath, currentContent) => {
          this.controller?.recordLiveEdit(
            vaultPath,
            currentContent,
            formatCommitMessage("edit"),
            (branchName) => {
              this.notifyBifurcation(branchName);
            }
          );
          this.scheduleIdleSealAndPublish(vaultPath, 1_500);
        },
        onGroupBoundary: (vaultPath, closedContent, nextContent) => {
          void this.handleGroupBoundary(vaultPath, closedContent, nextContent);
        },
        onNativeUndo: (vaultPath, beforeContent, afterContent) => {
          void this.controller
            ?.syncAfterNativeUndo(vaultPath, beforeContent, afterContent)
            .then(() => this.scheduleAutoSyncPublish(400));
        },
        onNativeRedo: (vaultPath, afterContent) => {
          void this.controller
            ?.syncAfterNativeRedo(vaultPath, afterContent)
            .then(() => this.scheduleAutoSyncPublish(400));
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
        void this.handleFileRename(oldPath, file);
      })
    );

    this.registerEvent(
      this.app.vault.on("create", (file) => {
        if (!isMarkdownFile(file) || !this.controller) return;
        void this.readCurrentNoteContent(file)
          .then((content) => this.controller?.ensureFileTracked(file.path, content))
          .then(() => {
            this.scheduleAutoSyncPublish();
          })
          .catch(() => {});
      })
    );

    this.registerEvent(
      this.app.vault.on("delete", (file) => {
        if (!isMarkdownFile(file)) return;
        void this.controller?.handleDelete(file.path).then(() => {
          this.scheduleAutoSyncPublish();
        });
      })
    );

    this.registerDomEvent(window, "blur", () => {
      void this.flushActiveEditor(formatCommitMessage("edit", "window_blur"));
    });

    this.registerDomEvent(window, "focus", () => {
      this.handleAppResume();
    });

    this.registerDomEvent(document, "visibilitychange", () => {
      if (document.visibilityState === "visible") {
        this.handleAppResume();
      }
    });

    this.registerDomEvent(window, "online", () => {
      if (this.syncManager?.getStatus() === "connected") {
        void this.syncManager.requestRootSync().catch(() => {});
        void this.syncManager.publishCurrentRoot().catch(() => {});
      }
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

  private async refreshOpenEditors(
    updatedFiles: Array<{ vaultPath: string; content: string }>
  ): Promise<void> {
    if (!this.controller || updatedFiles.length === 0) return;
    const byPath = new Map(updatedFiles.map((f) => [f.vaultPath, f.content]));
    for (const leaf of this.app.workspace.getLeavesOfType("markdown")) {
      if (!(leaf.view instanceof MarkdownView) || !leaf.view.file) continue;
      const nextContent = byPath.get(leaf.view.file.path);
      if (nextContent === undefined) continue;
      const cmView = this.getCmView(leaf.view);
      if (!cmView) continue;
      await this.controller.withSuppressed(leaf.view.file.path, () => {
        replaceEditorContent(cmView, nextContent);
      });
    }
  }

  private clearIdleSealTimer(): void {
    if (this.idleSealTimer !== null) {
      window.clearTimeout(this.idleSealTimer);
      this.idleSealTimer = null;
    }
    this.idleSealPath = null;
  }

  private scheduleIdleSealAndPublish(vaultPath: string, delayMs = 1_500): void {
    if (this.idleSealTimer !== null) {
      window.clearTimeout(this.idleSealTimer);
    }
    this.idleSealPath = vaultPath;
    this.idleSealTimer = window.setTimeout(() => {
      const targetPath = this.idleSealPath;
      this.idleSealTimer = null;
      this.idleSealPath = null;
      if (!targetPath || !this.controller) return;
      void (async () => {
        try {
          await this.controller?.closeEditGroup(
            targetPath,
            undefined,
            formatCommitMessage("edit", "group_closed"),
            (branchName) => this.notifyBifurcation(branchName)
          );
          await this.controller?.waitForIdle();
          if (this.settings.syncChain.enabled && this.syncManager?.getStatus() === "connected") {
            await this.syncManager.syncNow();
          }
        } catch {
          // erro transitório não interrompe edição local
        }
      })();
    }, delayMs);
  }

  private scheduleAutoSyncPublish(delayMs = 600): void {
    if (!this.settings.syncChain.enabled || this.syncManager?.getStatus() !== "connected") {
      return;
    }
    if (this.autoSyncTimer !== null) {
      window.clearTimeout(this.autoSyncTimer);
    }
    this.autoSyncTimer = window.setTimeout(() => {
      this.autoSyncTimer = null;
      if (this.syncManager?.getStatus() !== "connected") return;
      void (async () => {
        try {
          await this.controller?.waitForIdle();
          await this.syncManager?.syncNow();
        } catch {
          // erro transitório de rede P2P não interrompe edição local
        }
      })();
    }, delayMs);
  }

  private requestFileSyncThrottled(vaultPath: string): void {
    if (!this.settings.syncChain.enabled || this.syncManager?.getStatus() !== "connected") {
      return;
    }
    const now = Date.now();
    const last = this.lastFileRequestAt.get(vaultPath) ?? 0;
    if (now - last < 2_000) return;
    this.lastFileRequestAt.set(vaultPath, now);
    void this.syncManager.requestFileSync(vaultPath).catch(() => {});
  }

  private handleAppResume(): void {
    if (!this.settings.syncChain.enabled || this.syncManager?.getStatus() !== "connected") {
      return;
    }
    const now = Date.now();
    if (now - this.lastAppResumeAt < 5_000) return;
    this.lastAppResumeAt = now;
    void this.syncManager.requestRootSync().catch(() => {});
    const activeFile = this.getActiveMarkdownFile();
    if (activeFile) {
      this.requestFileSyncThrottled(activeFile.path);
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
    this.scheduleAutoSyncPublish(400);
    this.scheduleIdleSealAndPublish(vaultPath, 1_500);
  }

  private async flushActiveEditor(reason: string): Promise<void> {
    const mdView = this.app.workspace.getActiveViewOfType(MarkdownView);
    const file = mdView?.file;
    if (!mdView || !isMarkdownFile(file) || !this.controller) return;

    if (this.idleSealPath === file.path) {
      this.clearIdleSealTimer();
    }
    const content = mdView.editor.getValue();
    await this.controller.ensureFileTracked(file.path, content);
    await this.controller.closeEditGroup(file.path, content, reason, (branchName) => {
      this.notifyBifurcation(branchName);
    });
    this.scheduleAutoSyncPublish();
  }

  private async handleActiveLeafChange(): Promise<void> {
    if (!this.controller) return;

    const currentFile = this.getActiveMarkdownFile();
    const currentPath = currentFile?.path ?? null;

    if (currentPath && currentPath === this.lastActiveMdPath) {
      const content = await this.readCurrentNoteContent(currentFile!);
      await this.controller.ensureFileTracked(currentPath, content);
      this.requestFileSyncThrottled(currentPath);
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
        this.scheduleAutoSyncPublish();
      }
    }

    this.lastActiveMdPath = currentPath;
    if (currentFile) {
      const content = await this.readCurrentNoteContent(currentFile);
      await this.controller.ensureFileTracked(currentFile.path, content);
      this.requestFileSyncThrottled(currentFile.path);
    }
  }

  private async handleFileRename(oldPath: string, file: TFile): Promise<void> {
    if (!this.controller) return;
    const content = await this.readCurrentNoteContent(file);
    await this.controller.handleRename(oldPath, file.path, content);
    if (this.lastActiveMdPath === oldPath) {
      this.lastActiveMdPath = file.path;
    }
    this.scheduleAutoSyncPublish();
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

    this.requestFileSyncThrottled(activeFile.path);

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
    this.settings = sanitizeSettings(raw?.settings);
    this.auditState = raw?.auditState ?? { cursors: {} };
  }

  private async savePluginData(): Promise<void> {
    const payload: StoredPluginData = {
      settings: sanitizeSettings(this.settings),
      auditState: this.auditState,
    };
    await this.saveData(payload);
  }
}
