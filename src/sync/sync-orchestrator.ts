import { type App, MarkdownView, Notice } from "obsidian";
import {
  generateChainSaltHex,
  HeliaP2pTransport,
  HybridChainAuth,
  type IMediaBlockProvider,
  randomHex,
  SyncChainManager,
  type RepoResetState,
  type SerializedChainCredentials,
  type SyncChainEvents,
  type SyncLogDirection,
  type SyncLogLevel,
  type SyncLogStore,
  type SyncNetworkStats,
  type SyncTransportStatus,
} from "extramobs-sync-chain";
import type { CID } from "multiformats/cid";
import type { AuditController } from "../audit/audit-controller";
import type { MaterializeResult, VaultNoteMaterializer } from "../audit/vault-note-materializer";
import { replaceEditorContent } from "../editor/cm6-audit-extension";
import type { DiskGitEngine } from "../git/disk-git-engine";
import type { ImportCarResult, IpldRepoBridge } from "../ipld/ipld-repo-bridge";
import { getCmView } from "../plugin/workspace-notes";
import {
  type AuditPluginSettings,
  DEFAULT_SYNC_CHAIN_SETTINGS,
  type SyncChainPeerView,
} from "../settings/settings-model";
import { promptChainPassword } from "../ui/chain-password-modal";
import { createGitSyncChainManager } from "./git-sync-state-adapter";
import { JoinProgress, resolveInviteChainKeys } from "./join-flow";
import { SyncScheduler } from "./sync-scheduler";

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
  /** Aguardado antes de conectar (ex.: limpeza de objetos soltos na inicialização). */
  beforeConnect?: () => Promise<void>;
  /** Notas chegam por outro sincronizador: a cadeia aplica só o histórico, sem gravar/apagar notas. */
  isExternalFileSync?: () => boolean;
  /** Responde aos outros aparelhos os pedaços de mídia que este tiver. */
  mediaProvider?: IMediaBlockProvider;
}

/**
 * Orquestrador da Sync Chain no ciclo de vida do plugin Obsidian: conexão, entrada/saída da cadeia,
 * credenciais, reset e aplicação das mudanças remotas no vault e nos editores abertos.
 * Temporizadores ficam em `SyncScheduler`; a entrada por convite usa `join-flow`.
 */
export class SyncOrchestrator {
  readonly scheduler: SyncScheduler;
  private readonly ipldBridge: IpldRepoBridge;
  private readonly syncManager: SyncChainManager<ImportCarResult>;
  private readonly transport: HeliaP2pTransport;
  private sessionChainCredentials: SerializedChainCredentials | null = null;
  private joinProgress: JoinProgress | null = null;

  constructor(private readonly deps: SyncOrchestratorDeps) {
    this.ipldBridge = deps.engine.getIpldBridge();
    this.transport = new HeliaP2pTransport(this.ipldBridge.getBlockstore(), deps.mediaProvider ?? null);
    this.syncManager = createGitSyncChainManager(
      deps.engine,
      this.transport,
      this.createChainEvents(),
      { logger: deps.syncLogger, getJoinedAt: () => deps.getSettings().syncChain.joinedAt }
    );
    this.scheduler = new SyncScheduler({
      app: deps.app,
      controller: deps.controller,
      syncManager: this.syncManager,
      getSettings: deps.getSettings,
      onBifurcation: deps.onBifurcation,
      logPublish: (summary, cid) => this.logOp("info", "out", "auto_publish", summary, cid),
    });
  }

  /** Reações aos eventos da cadeia: materializar no vault, avisar o usuário e atualizar a tela. */
  private createChainEvents(): SyncChainEvents<ImportCarResult> {
    const { deps } = this;
    return {
      onSyncApplied: async (evt) => {
        const writeFiles = !deps.isExternalFileSync?.();
        const deletedPaths = writeFiles ? (evt.importResult.deletedPaths ?? []) : [];
        const deletedCount = deletedPaths.length > 0 ? await deps.materializer.deleteVaultFiles(deletedPaths) : 0;
        const mat = await deps.materializer.materializeActiveFiles(deps.getSettings().syncChain.deviceIpns, {
          writeFiles,
        });
        await this.applyMaterialization(mat, deletedCount, {
          logSummary: `Vault atualizado (${evt.deviceName})`,
          notice: (conflictHint) => {
            const deleteHint = deletedCount > 0 ? `, ${deletedCount} excluída(s)` : "";
            return `Sincronização (${evt.deviceName}): ${mat.createdCount} criada(s), ${mat.updatedCount} atualizada(s)${deleteHint}${conflictHint}.`;
          },
        });
        this.joinProgress?.finish();
        deps.refreshSettingsTab();
      },
      onRootResponse: (evt) => {
        if (evt.status === "empty" || evt.alreadyInSync) {
          this.joinProgress?.finish();
        }
        deps.refreshSettingsTab();
      },
      onFileSyncApplied: async (evt) => {
        const mat = await deps.materializer.materializeSingleFile(evt.filePath, deps.getSettings().syncChain.deviceIpns, {
          writeFiles: !deps.isExternalFileSync?.(),
        });
        await this.applyMaterialization(mat, null, {
          logSummary: `Nota materializada: ${evt.filePath}`,
          notice: (conflictHint) => `Nota sincronizada (${evt.deviceName}): ${evt.filePath}${conflictHint}.`,
        });
        deps.refreshSettingsTab();
      },
      onSecurityRejection: (reason) => {
        console.warn("Sincronização rejeitou pacote inválido:", reason);
      },
      onPeersChanged: () => {
        deps.refreshSettingsTab();
      },
      onSelfRemoved: async (evt) => {
        this.logOp("warn", "in", "self_removed", `Dispositivo removido da cadeia por ${evt.removedByDeviceName}`);
        await this.leaveChain(
          `Este dispositivo foi removido da cadeia por ${evt.removedByDeviceName}. O repositório local foi mantido.`
        );
        deps.refreshSettingsTab();
      },
      onRepoReset: async (evt) => {
        const deletedNotes = await this.executeLocalReset(evt.clearVault, {
          resetId: evt.resetId,
          resetAt: evt.resetAt,
          clearVault: evt.clearVault,
          resetByIpns: evt.senderIpns,
          resetByDeviceName: evt.deviceName,
        });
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
    };
  }

  /**
   * Depois de materializar: atualiza editores abertos (exceto conflitos) e, se algo mudou, registra e avisa.
   * `deletedCount` `null` = operação que não exclui (nota única).
   */
  private async applyMaterialization(
    mat: MaterializeResult,
    deletedCount: number | null,
    messages: { logSummary: string; notice: (conflictHint: string) => string }
  ): Promise<void> {
    await this.refreshOpenEditors((mat.updatedFiles ?? []).filter((f) => !mat.conflicts.includes(f.vaultPath)));
    const changed =
      mat.createdCount > 0 || mat.updatedCount > 0 || (deletedCount ?? 0) > 0 || mat.conflicts.length > 0;
    if (!changed) return;
    const deletedDetail = deletedCount === null ? "" : `, excluídas=${deletedCount}`;
    this.logOp(
      "info",
      "local",
      "vault_applied",
      messages.logSummary,
      `criadas=${mat.createdCount}, atualizadas=${mat.updatedCount}${deletedDetail}, conflitos=${mat.conflicts.length}`
    );
    const conflictHint =
      mat.conflicts.length > 0 ? ` (${mat.conflicts.length} conflito(s) no histórico Ctrl+Shift+H)` : "";
    new Notice(messages.notice(conflictHint));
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

  /** Pedaço de mídia pedido aos aparelhos da cadeia; `null` desconectado ou se ninguém tiver. */
  async fetchMediaBlock(cid: CID): Promise<Uint8Array | null> {
    if (this.transport.getStatus() !== "connected") return null;
    return this.transport.fetchMediaBlock(cid);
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
    this.scheduler.clearTimers();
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
    this.scheduler.clearTimers();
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
    const keys = await resolveInviteChainKeys(
      invite,
      effectivePassword,
      this.sessionChainCredentials ?? (sc.rememberCredentials ? sc.savedCredentials : null)
    );

    this.joinProgress?.finish();
    const progress = new JoinProgress(this.deps.app, () => {
      if (this.joinProgress === progress) this.joinProgress = null;
      this.deps.refreshSettingsTab();
    });
    this.joinProgress = progress;

    sc.enabled = true;
    sc.joinedAt = this.deps.engine.getClock().now();
    sc.topic = invite.topic;
    sc.chainSaltHex = keys.chainSaltHex;
    sc.chainFingerprint = keys.chainFingerprint;
    if (topicChanged || keys.chainSaltHex) {
      this.sessionChainCredentials = null;
      sc.savedCredentials = null;
    }
    await this.deps.savePluginData();

    progress.setStage(`Conectando ao canal "${invite.topic}" na rede IPFS...`);
    this.logOp("info", "local", "join_chain", `Entrando na cadeia via convite no canal "${invite.topic}"`);
    await this.connect(effectivePassword, keys.chainFingerprint);
    this.deps.refreshSettingsTab();

    progress.setStage("Solicitando último CID assinado no GossipSub...");
    await this.syncManager.requestRootSync().catch(() => {});
    progress.startPolling(
      () => this.getNetworkStats(),
      () => void this.syncManager.requestRootSync().catch(() => {})
    );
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
    this.scheduler.reset();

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
        this.scheduler.hadRecentLocalActivity(filePath, 2_500)
      ) {
        continue;
      }
      const cmView = getCmView(leaf.view);
      if (!cmView) continue;
      if (cmView.state.doc.toString() === nextContent) continue;
      await this.deps.controller.withSuppressed(filePath, () => {
        replaceEditorContent(cmView, nextContent);
      });
    }
  }
}
