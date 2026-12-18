import type { EditorView } from "@codemirror/view";
import { type App, MarkdownView, Notice, type TFile } from "obsidian";
import type { AuditController } from "../audit/audit-controller";
import type { VaultNoteMaterializer } from "../audit/vault-note-materializer";
import {
  generateChainSaltHex,
  HeliaP2pTransport,
  HybridChainAuth,
  randomHex,
  SyncChainManager,
  type RepoResetState,
  type SerializedChainCredentials,
  type SyncLogDirection,
  type SyncLogLevel,
  type SyncLogStore,
  type SyncNetworkStats,
  type SyncTransportStatus,
} from "extramobs-sync-chain";
import { replaceEditorContent } from "../editor/cm6-audit-extension";
import { formatCommitMessage } from "../git/commit-message";
import type { DiskGitEngine } from "../git/disk-git-engine";
import type { ImportCarResult, IpldRepoBridge } from "../ipld/ipld-repo-bridge";
import {
  type AuditPluginSettings,
  DEFAULT_SYNC_CHAIN_SETTINGS,
  type SyncChainPeerView,
} from "../settings/audit-settings";
import { ChainJoinProgressModal, promptChainPassword } from "../ui/chain-password-modal";
import { createGitSyncChainManager } from "./git-sync-state-adapter";

export interface SyncOrchestratorDeps {
  app: App;
  engine: DiskGitEngine;
  controller: AuditController;
  materializer: VaultNoteMaterializer;
  syncLogger?: SyncLogStore;
  getSettings: () => AuditPluginSettings;
  savePluginData: () => Promise<void>;
  refreshSettingsTab: () => void;
  onBifurcation: (branchName: string) => void;
  getActiveMarkdownFile: () => TFile | null;
  getCmView: (mdView: MarkdownView) => EditorView | null;
  /** Aguardado antes de conectar (ex.: limpeza de objetos soltos na inicialização). */
  beforeConnect?: () => Promise<void>;
  /** Notas chegam por outro sincronizador: a cadeia aplica só o histórico, sem gravar/apagar notas. */
  isExternalFileSync?: () => boolean;
}

/**
 * Orquestrador da Sync Chain no ciclo de vida do plugin Obsidian (SRP).
 * Centraliza conexão P2P, fluxo de entrada/saída/convite, temporizadores de publicação
 * e atualização ao vivo das abas abertas quando chegam mudanças remotas.
 */
export class SyncOrchestrator {
  private readonly ipldBridge: IpldRepoBridge;
  private readonly syncManager: SyncChainManager<ImportCarResult>;
  private sessionChainCredentials: SerializedChainCredentials | null = null;
  private autoSyncTimer: number | null = null;
  private idleSealTimer: number | null = null;
  private idleSealPath: string | null = null;
  private readonly lastFileRequestAt = new Map<string, number>();
  private readonly lastLocalActivityAt = new Map<string, number>();
  private lastAppResumeAt = 0;
  private activeJoinProgress: {
    modal: ChainJoinProgressModal;
    timer: number | null;
    done: () => void;
  } | null = null;

  constructor(private readonly deps: SyncOrchestratorDeps) {
    this.ipldBridge = deps.engine.getIpldBridge();
    const transport = new HeliaP2pTransport(this.ipldBridge.getBlockstore());
    this.syncManager = createGitSyncChainManager(
      deps.engine,
      transport,
      {
        onSyncApplied: async (evt) => {
          const sc = deps.getSettings().syncChain;
          const writeFiles = !deps.isExternalFileSync?.();
          const deletedPaths = writeFiles ? (evt.importResult.deletedPaths ?? []) : [];
          const deletedCount =
            deletedPaths.length > 0 ? await deps.materializer.deleteVaultFiles(deletedPaths) : 0;
          const mat = await deps.materializer.materializeActiveFiles(sc.deviceIpns, { writeFiles });
          const nonConflictUpdates = (mat.updatedFiles ?? []).filter(
            (f) => !mat.conflicts.includes(f.vaultPath)
          );
          await this.refreshOpenEditors(nonConflictUpdates);
          const hasVaultChanges =
            mat.createdCount > 0 ||
            mat.updatedCount > 0 ||
            deletedCount > 0 ||
            mat.conflicts.length > 0;
          if (hasVaultChanges) {
            this.logOp(
              "info",
              "local",
              "vault_applied",
              `Vault atualizado (${evt.deviceName})`,
              `criadas=${mat.createdCount}, atualizadas=${mat.updatedCount}, excluídas=${deletedCount}, conflitos=${mat.conflicts.length}`
            );
            const conflictHint =
              mat.conflicts.length > 0
                ? ` (${mat.conflicts.length} conflito(s) no histórico Ctrl+Shift+H)`
                : "";
            const deleteHint = deletedCount > 0 ? `, ${deletedCount} excluída(s)` : "";
            new Notice(
              `Sincronização (${evt.deviceName}): ${mat.createdCount} criada(s), ${mat.updatedCount} atualizada(s)${deleteHint}${conflictHint}.`
            );
          }
          if (this.activeJoinProgress) {
            this.activeJoinProgress.done();
          }
          deps.refreshSettingsTab();
        },
        onRootResponse: (evt) => {
          if (this.activeJoinProgress && (evt.status === "empty" || evt.alreadyInSync)) {
            this.activeJoinProgress.done();
          }
          deps.refreshSettingsTab();
        },
        onFileSyncApplied: async (evt) => {
          const sc = deps.getSettings().syncChain;
          const mat = await deps.materializer.materializeSingleFile(evt.filePath, sc.deviceIpns, {
            writeFiles: !deps.isExternalFileSync?.(),
          });
          const nonConflictUpdates = (mat.updatedFiles ?? []).filter(
            (f) => !mat.conflicts.includes(f.vaultPath)
          );
          await this.refreshOpenEditors(nonConflictUpdates);
          const hasVaultChanges =
            mat.createdCount > 0 || mat.updatedCount > 0 || mat.conflicts.length > 0;
          if (hasVaultChanges) {
            this.logOp(
              "info",
              "local",
              "vault_applied",
              `Nota materializada: ${evt.filePath}`,
              `criadas=${mat.createdCount}, atualizadas=${mat.updatedCount}, conflitos=${mat.conflicts.length}`
            );
            const conflictHint =
              mat.conflicts.length > 0
                ? ` (${mat.conflicts.length} conflito(s) no histórico Ctrl+Shift+H)`
                : "";
            new Notice(`Nota sincronizada (${evt.deviceName}): ${evt.filePath}${conflictHint}.`);
          }
          deps.refreshSettingsTab();
        },
        onSecurityRejection: (reason) => {
          console.warn("Sincronização rejeitou pacote inválido:", reason);
        },
        onPeersChanged: () => {
          deps.refreshSettingsTab();
        },
        onSelfRemoved: async (evt) => {
          this.logOp(
            "warn",
            "in",
            "self_removed",
            `Dispositivo removido da cadeia por ${evt.removedByDeviceName}`
          );
          await this.leaveChain(
            `Este dispositivo foi removido da cadeia por ${evt.removedByDeviceName}. O repositório local foi mantido.`
          );
          deps.refreshSettingsTab();
        },
        onRepoReset: async (evt) => {
          const resetState: RepoResetState = {
            resetId: evt.resetId,
            resetAt: evt.resetAt,
            clearVault: evt.clearVault,
            resetByIpns: evt.senderIpns,
            resetByDeviceName: evt.deviceName,
          };
          const deletedNotes = await this.executeLocalReset(evt.clearVault, resetState);
          this.logOp(
            "warn",
            "in",
            "repo_reset",
            `Repositório resetado remotamente por ${evt.deviceName}`,
            evt.clearVault
              ? `Auditoria e vault limpos (${deletedNotes} nota(s) apagada(s))`
              : "Apenas auditoria limpa (notas preservadas)"
          );
          new Notice(
            evt.clearVault
              ? `Repositório e vault resetados por ${evt.deviceName} (${deletedNotes} nota(s) apagada(s)).`
              : `Repositório de auditoria resetado por ${evt.deviceName}.`
          );
          deps.refreshSettingsTab();
        },
      },
      { logger: deps.syncLogger, getJoinedAt: () => deps.getSettings().syncChain.joinedAt }
    );
  }

  private logOp(
    level: SyncLogLevel,
    direction: SyncLogDirection,
    operation: string,
    summary: string,
    details?: string
  ): void {
    this.deps.syncLogger?.log({ level, direction, operation, summary, details });
  }

  getIpldBridge(): IpldRepoBridge {
    return this.ipldBridge;
  }

  getSyncChainManager(): SyncChainManager<ImportCarResult> {
    return this.syncManager;
  }

  getStatus(): SyncTransportStatus {
    return this.syncManager.getStatus();
  }

  getNetworkStats(): SyncNetworkStats {
    return this.syncManager.getNetworkStats();
  }

  getPeers(): SyncChainPeerView[] {
    const localIpns = this.deps.getSettings().syncChain.deviceIpns;
    const peers = this.ipldBridge.getPeers();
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

  hasActiveCredentials(): boolean {
    return Boolean(this.sessionChainCredentials || this.syncManager.isAuthenticated());
  }

  tryAutoReconnect(): void {
    const sc = this.deps.getSettings().syncChain;
    if (sc.enabled && sc.rememberCredentials && sc.savedCredentials && sc.topic) {
      void this.connect().catch((err) => {
        this.logOp(
          "error",
          "local",
          "connect_error",
          "Falha na reconexão automática da sincronização",
          err instanceof Error ? err.message : String(err)
        );
        console.warn("Reconexão automática da sincronização falhou:", err);
      });
    }
  }

  async dispose(): Promise<void> {
    this.clearTimers();
    await this.syncManager.disconnect();
    this.sessionChainCredentials = null;
  }

  async activateNewChain(password: string): Promise<void> {
    const sc = this.deps.getSettings().syncChain;
    sc.enabled = true;
    sc.joinedAt = this.deps.engine.getClock().now();
    sc.chainSaltHex = generateChainSaltHex();
    await this.initializePassword(password);
    await this.deps.savePluginData();
    this.logOp("info", "local", "activate_chain", `Nova cadeia ativada no canal "${sc.topic}"`);
    await this.connect(password);
  }

  async leaveChain(customNotice?: string): Promise<void> {
    this.logOp("info", "local", "leave_chain", "Saindo da cadeia de sincronização neste dispositivo");
    this.clearTimers();
    await this.syncManager.disconnect();
    this.sessionChainCredentials = null;
    const sc = this.deps.getSettings().syncChain;
    sc.enabled = false;
    sc.autoConnect = false;
    sc.rememberCredentials = false;
    sc.savedCredentials = null;
    sc.topic = DEFAULT_SYNC_CHAIN_SETTINGS.topic;
    sc.chainSaltHex = "";
    sc.chainFingerprint = "";
    sc.relayMultiaddrs = [];
    sc.knownPeerEndpoints = [];
    sc.joinedAt = 0;
    this.ipldBridge.setAuth(null);
    await this.deps.savePluginData();
    new Notice(
      customNotice ??
        "Dispositivo removido da cadeia de sincronização. O repositório local foi mantido."
    );
  }

  async initializePassword(password: string): Promise<void> {
    const sc = this.deps.getSettings().syncChain;
    const topic = sc.topic || "obsidian-vault";
    const auth = await HybridChainAuth.fromPassword(
      password,
      topic,
      sc.chainSaltHex || undefined
    );
    const creds = auth.exportCredentials();
    sc.chainFingerprint = await auth.getPublicKeyFingerprint();
    this.sessionChainCredentials = creds;
    this.ipldBridge.setAuth(auth);
    if (sc.rememberCredentials) {
      sc.savedCredentials = creds;
      await this.deps.savePluginData();
    }
  }

  async persistSessionCredentials(): Promise<void> {
    if (this.sessionChainCredentials) {
      this.deps.getSettings().syncChain.savedCredentials = this.sessionChainCredentials;
      await this.deps.savePluginData();
    }
  }

  async clearSavedCredentials(): Promise<void> {
    this.deps.getSettings().syncChain.savedCredentials = null;
    await this.deps.savePluginData();
  }

  async connect(password?: string, expectedChainFingerprint?: string): Promise<void> {
    await this.deps.beforeConnect?.();
    const sc = this.deps.getSettings().syncChain;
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
      await this.deps.savePluginData();
    }
    new Notice(`Sincronização conectada no canal "${sc.topic}".`);
  }

  async syncNow(flushBeforeSync: () => Promise<void>): Promise<void> {
    if (this.syncManager.getStatus() !== "connected") {
      new Notice("Conecte a sincronização nas configurações primeiro.");
      return;
    }
    await flushBeforeSync();
    const cid = await this.syncManager.syncNow();
    this.logOp("info", "out", "manual_sync", "Sincronização manual acionada", cid ?? undefined);
    new Notice(cid ? `Sincronização publicada: ${cid}` : "Sincronização concluída.");
  }

  async removePeer(ipnsKey: string): Promise<void> {
    await this.syncManager.removePeer(ipnsKey);
    new Notice("Dispositivo removido da cadeia.");
  }

  async copyInvite(): Promise<void> {
    if (!this.deps.getSettings().syncChain.topic) {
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

  async joinWithInvite(inviteCode: string, password?: string): Promise<void> {
    const invite = SyncChainManager.parseInviteCode(inviteCode);
    const sc = this.deps.getSettings().syncChain;
    const topicChanged = invite.topic !== sc.topic;

    let effectivePassword = password;
    if (
      !effectivePassword &&
      (invite.version === 3 || topicChanged || (!this.sessionChainCredentials && !sc.savedCredentials))
    ) {
      effectivePassword = (await promptChainPassword(this.deps.app, "unlock")) ?? undefined;
      if (!effectivePassword) return;
    }

    let resolvedSaltHex = "";
    let resolvedFingerprint = "";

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
    const progressModal = new ChainJoinProgressModal(this.deps.app, () => {
      if (timer !== null) {
        window.clearInterval(timer);
        timer = null;
      }
      this.activeJoinProgress = null;
      this.deps.refreshSettingsTab();
    });
    const done = () => {
      if (timer !== null) {
        window.clearInterval(timer);
        timer = null;
      }
      this.activeJoinProgress = null;
      progressModal.finish();
      this.deps.refreshSettingsTab();
    };
    this.activeJoinProgress = { modal: progressModal, timer, done };
    progressModal.open();

    sc.enabled = true;
    sc.joinedAt = this.deps.engine.getClock().now();
    sc.topic = invite.topic;
    sc.chainSaltHex = resolvedSaltHex;
    sc.chainFingerprint = resolvedFingerprint;
    if (topicChanged || resolvedSaltHex) {
      this.sessionChainCredentials = null;
      sc.savedCredentials = null;
    }
    await this.deps.savePluginData();

    progressModal.setStage(`Conectando ao canal "${invite.topic}" na rede IPFS...`);
    this.logOp("info", "local", "join_chain", `Entrando na cadeia via convite no canal "${invite.topic}"`);
    await this.connect(effectivePassword, resolvedFingerprint);
    this.deps.refreshSettingsTab();

    progressModal.setStage("Solicitando último CID assinado no GossipSub...");
    await this.syncManager.requestRootSync().catch(() => {});

    let elapsed = 0;
    timer = window.setInterval(() => {
      elapsed += 5;
      const stats = this.getNetworkStats();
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
      void this.syncManager.requestRootSync().catch(() => {});
    }, 5_000);
    if (this.activeJoinProgress) {
      this.activeJoinProgress.timer = timer;
    }
  }

  clearTimers(): void {
    if (this.idleSealTimer !== null) {
      window.clearTimeout(this.idleSealTimer);
      this.idleSealTimer = null;
    }
    this.idleSealPath = null;
    if (this.autoSyncTimer !== null) {
      window.clearTimeout(this.autoSyncTimer);
      this.autoSyncTimer = null;
    }
  }

  clearIdleSealIfPath(vaultPath: string): void {
    if (this.idleSealPath === vaultPath && this.idleSealTimer !== null) {
      window.clearTimeout(this.idleSealTimer);
      this.idleSealTimer = null;
      this.idleSealPath = null;
    }
  }

  noteLocalActivity(vaultPath: string, idleDelayMs = 1_500): void {
    this.lastLocalActivityAt.set(vaultPath, Date.now());
    while (this.lastLocalActivityAt.size > 500) {
      const oldest = this.lastLocalActivityAt.keys().next().value;
      if (!oldest) break;
      this.lastLocalActivityAt.delete(oldest);
    }
    if (this.idleSealTimer !== null && this.idleSealPath === vaultPath) {
      this.scheduleIdleSealAndPublish(vaultPath, idleDelayMs);
    }
  }

  scheduleIdleSealAndPublish(vaultPath: string, delayMs = 1_500): void {
    this.lastLocalActivityAt.set(vaultPath, Date.now());
    if (this.idleSealTimer !== null) {
      window.clearTimeout(this.idleSealTimer);
    }
    this.idleSealPath = vaultPath;
    this.idleSealTimer = window.setTimeout(() => {
      const targetPath = this.idleSealPath;
      this.idleSealTimer = null;
      this.idleSealPath = null;
      if (!targetPath) return;
      void (async () => {
        try {
          await this.deps.controller.closeEditGroup(
            targetPath,
            undefined,
            formatCommitMessage("edit", "group_closed"),
            this.deps.onBifurcation
          );
          await this.deps.controller.waitForIdle();
          if (this.deps.getSettings().syncChain.enabled && this.syncManager.getStatus() === "connected") {
            const cid = await this.syncManager.syncNow();
            if (cid) {
              this.logOp("info", "out", "auto_publish", `Publicação automática após edição (${targetPath})`, cid);
            }
          }
        } catch {
          // erro transitório não interrompe edição local
        }
      })();
    }, delayMs);
  }

  scheduleAutoSyncPublish(delayMs = 600): void {
    if (!this.deps.getSettings().syncChain.enabled || this.syncManager.getStatus() !== "connected") {
      return;
    }
    if (this.autoSyncTimer !== null) {
      window.clearTimeout(this.autoSyncTimer);
    }
    this.autoSyncTimer = window.setTimeout(() => {
      this.autoSyncTimer = null;
      if (this.syncManager.getStatus() !== "connected") return;
      void (async () => {
        try {
          await this.deps.controller.waitForIdle();
          const cid = await this.syncManager.syncNow();
          if (cid) {
            this.logOp("info", "out", "auto_publish", "Publicação automática agendada", cid);
          }
        } catch {
          // erro transitório de rede P2P não interrompe edição local
        }
      })();
    }, delayMs);
  }

  requestFileSyncThrottled(vaultPath: string): void {
    if (!this.deps.getSettings().syncChain.enabled || this.syncManager.getStatus() !== "connected") {
      return;
    }
    const now = Date.now();
    const last = this.lastFileRequestAt.get(vaultPath) ?? 0;
    if (now - last < 2_000) return;
    this.lastFileRequestAt.set(vaultPath, now);
    while (this.lastFileRequestAt.size > 500) {
      const oldest = this.lastFileRequestAt.keys().next().value;
      if (!oldest) break;
      this.lastFileRequestAt.delete(oldest);
    }
    void this.syncManager.requestFileSync(vaultPath).catch(() => {});
  }

  handleAppResume(): void {
    if (!this.deps.getSettings().syncChain.enabled || this.syncManager.getStatus() !== "connected") {
      return;
    }
    const now = Date.now();
    if (now - this.lastAppResumeAt < 5_000) return;
    this.lastAppResumeAt = now;
    void this.syncManager.requestRootSync().catch(() => {});
    const activeFile = this.deps.getActiveMarkdownFile();
    if (activeFile) {
      this.requestFileSyncThrottled(activeFile.path);
    }
  }

  handleNetworkOnline(): void {
    if (this.syncManager.getStatus() === "connected") {
      void this.syncManager.requestRootSync().catch(() => {});
      void this.syncManager.publishCurrentRoot().catch(() => {});
    }
  }

  async resetRepository(clearVault: boolean): Promise<void> {
    const sc = this.deps.getSettings().syncChain;
    const resetId = randomHex(12);
    const resetAt = Date.now();
    const resetState: RepoResetState = {
      resetId,
      resetAt,
      clearVault,
      resetByIpns: sc.deviceIpns,
      resetByDeviceName: sc.deviceName || "Obsidian",
    };

    const deletedNotes = await this.executeLocalReset(clearVault, resetState);
    const connected = this.syncManager.getStatus() === "connected";

    this.logOp(
      "warn",
      "local",
      "repo_reset",
      clearVault ? "Repositório e vault resetados localmente" : "Repositório resetado localmente",
      `${clearVault ? `notas apagadas=${deletedNotes}` : "notas preservadas"} · cadeia=${connected ? "replicado" : "offline"}`
    );

    if (connected) {
      await this.syncManager.broadcastRepoReset(clearVault, { resetId, resetAt });
    }

    new Notice(
      clearVault
        ? `Repositório e vault resetados (${deletedNotes} nota(s) apagada(s))${connected ? " e replicado para a cadeia" : ""}.`
        : `Repositório de auditoria resetado${connected ? " e replicado para a cadeia" : ""}.`
    );
    this.deps.refreshSettingsTab();
  }

  private async executeLocalReset(
    clearVault: boolean,
    resetState?: RepoResetState | null
  ): Promise<number> {
    if (this.autoSyncTimer !== null) {
      window.clearTimeout(this.autoSyncTimer);
      this.autoSyncTimer = null;
    }
    if (this.idleSealTimer !== null) {
      window.clearTimeout(this.idleSealTimer);
      this.idleSealTimer = null;
    }
    this.idleSealPath = null;
    this.lastFileRequestAt.clear();
    this.lastLocalActivityAt.clear();

    await this.deps.controller.clearAllState();
    await this.deps.engine.resetRepository(resetState);
    if (clearVault) {
      return await this.deps.materializer.clearAllMarkdownFiles();
    }
    return 0;
  }

  private async refreshOpenEditors(
    updatedFiles: Array<{ vaultPath: string; content: string }>
  ): Promise<void> {
    if (updatedFiles.length === 0) return;
    const byPath = new Map(updatedFiles.map((f) => [f.vaultPath, f.content]));
    for (const leaf of this.deps.app.workspace.getLeavesOfType("markdown")) {
      if (!(leaf.view instanceof MarkdownView) || !leaf.view.file) continue;
      const filePath = leaf.view.file.path;
      const nextContent = byPath.get(filePath);
      if (nextContent === undefined) continue;
      if (
        this.deps.controller.isEditingActive(filePath) ||
        Date.now() - (this.lastLocalActivityAt.get(filePath) ?? 0) < 2_500
      ) {
        continue;
      }
      const cmView = this.deps.getCmView(leaf.view);
      if (!cmView) continue;
      if (cmView.state.doc.toString() === nextContent) continue;
      await this.deps.controller.withSuppressed(filePath, () => {
        replaceEditorContent(cmView, nextContent);
      });
    }
  }
}
