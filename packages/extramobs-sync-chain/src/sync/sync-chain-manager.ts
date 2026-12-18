import { CID } from "multiformats/cid";
import { addBounded, setBounded } from "../core/bounded";
import { randomHex } from "../core/encoding";
import { senderDisplayName, summarizeMessage } from "./message-summary";
import type { HybridClock } from "../core/hybrid-clock";
import {
  HybridChainAuth,
  type SerializedChainCredentials,
} from "../crypto/chain-auth";
import {
  HybridEnvelopeCodec,
  type IEnvelopeCodec,
  type PubSubMessageBody,
} from "./envelope-codec";
import {
  DEFAULT_SYNC_TOPIC,
  decryptInvite,
  formatInviteCode,
  parseInviteCode,
  type SyncChainInvite,
} from "./invite-codec";
import type { ISyncStateAdapter, SyncPeerRecord } from "./state-adapter";
import type { ISyncLogger, SyncLogDirection, SyncLogLevel } from "./sync-log-store";
import type {
  ISyncTransport,
  SecurePubSubEnvelope,
  SyncNetworkStats,
  SyncPeerEndpoint,
  SyncTransportStatus,
} from "./sync-transport";

export { DEFAULT_SYNC_TOPIC, type SyncChainInvite };

export interface SyncChainConfig {
  topic: string;
  deviceIpns: string;
  deviceName: string;
  chainSaltHex?: string;
  relayMultiaddrs?: string[];
  nodePrivateKeyBase64?: string;
  knownPeerEndpoints?: SyncPeerEndpoint[];
}

export interface SyncAppliedEvent<TApplyResult = unknown> {
  remoteRootCid: string;
  senderIpns: string;
  deviceName: string;
  blocksFetched: number;
  importResult: TApplyResult;
}

export interface RootResponseEvent {
  requestId: string;
  senderIpns: string;
  deviceName: string;
  status: "ok" | "empty" | "error";
  rootCid: string | null;
  errorMessage?: string;
  alreadyInSync: boolean;
}

export interface FileSyncAppliedEvent {
  filePath: string;
  branchName: string;
  branchCid: string;
  senderIpns: string;
  deviceName: string;
  blocksFetched: number;
}

export interface SelfRemovedEvent {
  removedByIpns: string;
  removedByDeviceName: string;
  removedAt: number;
}

export interface PeerRemovedAckEvent {
  targetIpns: string;
  removedAt: number;
  senderIpns: string;
  deviceName: string;
  alreadyApplied: boolean;
}

export interface RepoResetEvent {
  resetId: string;
  resetAt: number;
  clearVault: boolean;
  senderIpns: string;
  deviceName: string;
}

export interface RepoResetAckEvent {
  resetId: string;
  resetAt: number;
  clearVault: boolean;
  senderIpns: string;
  deviceName: string;
  alreadyApplied: boolean;
}

export interface SyncChainEvents<TApplyResult = unknown> {
  onStatusChange?: (status: SyncTransportStatus) => void;
  onSyncApplied?: (event: SyncAppliedEvent<TApplyResult>) => Promise<void> | void;
  onRootResponse?: (event: RootResponseEvent) => void;
  onFileSyncApplied?: (event: FileSyncAppliedEvent) => Promise<void> | void;
  onPeersChanged?: () => void;
  onSelfRemoved?: (event: SelfRemovedEvent) => Promise<void> | void;
  onPeerRemovedAck?: (event: PeerRemovedAckEvent) => void;
  onRepoReset?: (event: RepoResetEvent) => Promise<void> | void;
  onRepoResetAck?: (event: RepoResetAckEvent) => void;
  onSecurityRejection?: (reason: string, rootCid: string) => void;
}

export type EnvelopeCodecFactory = (
  auth: HybridChainAuth,
  chainFingerprint: string
) => IEnvelopeCodec;

const RETRY_DELAYS_MS = [4_000, 10_000];
const MAX_TRACKED_STATE_ENTRIES = 200;

function setBoundedMapEntry<K, V>(map: Map<K, V>, key: K, value: V): void {
  setBounded(map, key, value, MAX_TRACKED_STATE_ENTRIES);
}

function addBoundedSetEntry<T>(set: Set<T>, value: T): void {
  addBounded(set, value, MAX_TRACKED_STATE_ENTRIES);
}

/**
 * Fachada de alto nível da Sync Chain:
 * orquestra autenticação híbrida (`Ed25519 + ML-DSA-65`), transporte P2P (`ISyncTransport`),
 * adaptador de estado agnóstico (`ISyncStateAdapter`), codec de envelope (`IEnvelopeCodec`)
 * e convergência bidirecional sem loop.
 */
export class SyncChainManager<TApplyResult = unknown> {
  private auth: HybridChainAuth | null = null;
  private envelopeCodec: IEnvelopeCodec | null = null;
  private chainFingerprint: string | null = null;
  private config: SyncChainConfig | null = null;
  private unsubscribeEnvelope: (() => void) | null = null;
  private unsubscribePeerSub: (() => void) | null = null;
  private unsubscribeRootDiscovered: (() => void) | null = null;
  private processingQueue: Promise<void> = Promise.resolve();
  private connectedAt = 0;
  private readonly announcedForRemote = new Map<string, string>();
  private readonly ackedRemovals = new Set<string>();
  private readonly appliedResets = new Set<string>();
  private readonly retryTimers = new Set<number>();
  private readonly inFlightRootCids = new Set<string>();
  private readonly failedDiscoveredCids = new Map<string, number>();
  private readonly createEnvelopeCodec: EnvelopeCodecFactory;
  private readonly logger?: ISyncLogger;
  private readonly clock?: HybridClock;

  constructor(
    private readonly state: ISyncStateAdapter<TApplyResult>,
    private readonly transport: ISyncTransport,
    private readonly events: SyncChainEvents<TApplyResult> = {},
    options?: {
      createEnvelopeCodec?: EnvelopeCodecFactory;
      logger?: ISyncLogger;
      clock?: HybridClock;
    }
  ) {
    this.clock = options?.clock;
    this.createEnvelopeCodec =
      options?.createEnvelopeCodec ??
      ((auth, fingerprint) => new HybridEnvelopeCodec(auth, fingerprint, this.clock));
    this.logger = options?.logger;
  }

  private now(): number {
    return this.clock ? this.clock.now() : Date.now();
  }

  private logOp(
    level: SyncLogLevel,
    direction: SyncLogDirection,
    operation: string,
    summary: string,
    details?: string
  ): void {
    this.logger?.log({ level, direction, operation, summary, details });
  }

  /** Remetente desta máquina, usado em toda mensagem publicada. */
  private selfIdentity(config: SyncChainConfig): { senderIpns: string; deviceName: string } {
    return { senderIpns: config.deviceIpns, deviceName: config.deviceName || "Obsidian" };
  }

  /** Configuração da cadeia se estiver conectada e autenticada (só então dá para publicar), senão `null`. */
  private liveConfig(): SyncChainConfig | null {
    return this.config && this.envelopeCodec && this.transport.getStatus() === "connected" ? this.config : null;
  }

  /** Descarta caches de sincronização em andamento (após reset ou desconexão). */
  private clearSyncCaches(): void {
    this.clearRetryTimers();
    this.announcedForRemote.clear();
    this.inFlightRootCids.clear();
    this.failedDiscoveredCids.clear();
  }

  /** Marca um reset como aplicado; retorna `false` se ele já tinha sido. */
  private markResetApplied(resetId: string): boolean {
    if (this.appliedResets.has(resetId)) return false;
    addBoundedSetEntry(this.appliedResets, resetId);
    this.clearSyncCaches();
    return true;
  }

  getStatus(): SyncTransportStatus {
    return this.transport.getStatus();
  }

  getNetworkStats(): SyncNetworkStats {
    return this.transport.getNetworkStats();
  }

  async dialRemotePeer(peerId?: string | null, multiaddrs?: string[]): Promise<boolean> {
    return this.transport.dialPeer(peerId, multiaddrs);
  }

  getPeers(): SyncPeerRecord[] {
    return this.state.getPeers();
  }

  isAuthenticated(): boolean {
    return this.auth !== null;
  }

  getChainFingerprint(): string | null {
    return this.chainFingerprint;
  }

  async connect(
    config: SyncChainConfig,
    authInput: {
      password?: string;
      savedCredentials?: SerializedChainCredentials | null;
      expectedChainFingerprint?: string;
    }
  ): Promise<SerializedChainCredentials> {
    const cleanTopic = config.topic.trim();
    if (!cleanTopic) {
      throw new Error("Informe o nome do canal de sincronização.");
    }

    let auth: HybridChainAuth;
    if (authInput.savedCredentials) {
      auth = HybridChainAuth.fromSerializedCredentials(authInput.savedCredentials);
    } else if (authInput.password) {
      auth = await HybridChainAuth.fromPassword(authInput.password, cleanTopic, config.chainSaltHex);
    } else {
      throw new Error("Informe a senha da cadeia para conectar.");
    }

    const fingerprint = await auth.getPublicKeyFingerprint();
    if (
      authInput.expectedChainFingerprint &&
      fingerprint !== authInput.expectedChainFingerprint
    ) {
      throw new Error("Senha incorreta para esta cadeia.");
    }

    if (!authInput.expectedChainFingerprint) {
      const rootCheck = await this.state.verifyCurrentSignedRoot(auth);
      if (rootCheck.hasSignedRoot && !rootCheck.valid) {
        throw new Error("Senha incorreta para esta cadeia.");
      }
    }

    this.auth = auth;
    this.chainFingerprint = fingerprint;
    this.envelopeCodec = this.createEnvelopeCodec(auth, fingerprint);
    this.connectedAt = this.now();
    this.config = {
      ...config,
      topic: cleanTopic,
    };

    this.state.setAuth(auth);
    this.state.touchPeerActivity(
      config.deviceIpns,
      config.deviceName || "Obsidian",
      Date.now()
    );
    await this.state.syncRoot();

    this.events.onStatusChange?.("connecting");
    try {
      const wireCipher = auth.createWireCipher();
      await this.transport.start({
        topic: cleanTopic,
        chainFingerprint: fingerprint,
        chainEd25519Seed: auth.getEd25519Seed(),
        relayMultiaddrs: config.relayMultiaddrs,
        bootstrapPeers: config.knownPeerEndpoints,
        nodePrivateKeyBase64: config.nodePrivateKeyBase64,
        wireCipher,
      });

      this.unsubscribeEnvelope?.();
      this.unsubscribeEnvelope = this.transport.onEnvelope((envelope) => {
        void this.handleIncomingEnvelope(envelope).catch((err) => {
          this.logOp(
            "error",
            "in",
            "envelope_error",
            "Erro ao processar envelope PubSub",
            err instanceof Error ? err.message : String(err)
          );
        });
      });

      this.unsubscribePeerSub?.();
      this.unsubscribePeerSub = this.transport.onPeerSubscribed((remotePeerId) => {
        this.logOp("info", "in", "peer_subscribed", `Peer inscrito no canal: ${remotePeerId}`);
        void this.requestRootSync().catch(() => {});
        void this.publishCurrentRoot().catch(() => {});
      });

      this.unsubscribeRootDiscovered?.();
      this.unsubscribeRootDiscovered =
        this.transport.onRemoteRootDiscovered?.((remoteRootCid) => {
          const cooldownUntil = this.failedDiscoveredCids.get(remoteRootCid);
          if (cooldownUntil) {
            if (cooldownUntil > Date.now()) {
              return;
            }
            this.failedDiscoveredCids.delete(remoteRootCid);
          }
          this.logOp("info", "in", "root_discovered", `CID descoberto via DHT/IPNS`, remoteRootCid);
          this.enqueueRemoteCid(remoteRootCid, undefined, 0, "discovery");
        }) ?? null;

      this.events.onStatusChange?.(this.transport.getStatus());
      this.logOp(
        "info",
        "local",
        "connect",
        `Conectado ao canal "${cleanTopic}"`,
        `Dispositivo: ${config.deviceName || config.deviceIpns}`
      );
      await this.publishCurrentRoot();
      return auth.exportCredentials();
    } catch (err) {
      this.events.onStatusChange?.("error");
      this.logOp(
        "error",
        "local",
        "connect_error",
        `Falha ao conectar no canal "${cleanTopic}"`,
        err instanceof Error ? err.message : String(err)
      );
      throw err;
    }
  }

  private clearRetryTimers(): void {
    for (const timer of this.retryTimers) {
      globalThis.clearTimeout(timer);
    }
    this.retryTimers.clear();
  }

  async disconnect(): Promise<void> {
    this.unsubscribeEnvelope?.();
    this.unsubscribeEnvelope = null;
    this.unsubscribePeerSub?.();
    this.unsubscribePeerSub = null;
    this.unsubscribeRootDiscovered?.();
    this.unsubscribeRootDiscovered = null;
    this.clearSyncCaches();
    this.envelopeCodec?.reset();
    this.envelopeCodec = null;
    this.connectedAt = 0;
    this.ackedRemovals.clear();
    this.appliedResets.clear();
    await this.transport.stop();
    this.auth = null;
    this.chainFingerprint = null;
    this.state.setAuth(null);
    this.events.onStatusChange?.("disconnected");
    this.logOp("info", "local", "disconnect", "Desconectado da cadeia de sincronização");
  }

  async publishCurrentRoot(): Promise<string | null> {
    const config = this.liveConfig();
    if (!config) return null;
    const rootStr = await this.state.syncRoot();

    await this.publishSecureMessage({
      type: "root_announce",
      rootCid: rootStr,
      ...this.selfIdentity(config),
    });
    void this.transport.publishChainRootPointer?.(rootStr).catch(() => {});

    return rootStr;
  }

  async requestRootSync(): Promise<string | null> {
    const config = this.liveConfig();
    if (!config) return null;

    const requestId = randomHex(16);
    const knownRootCid = await this.state.getRootCidString();
    await this.publishSecureMessage({
      type: "root_request",
      requestId,
      ...this.selfIdentity(config),
      knownRootCid,
    });
    return requestId;
  }

  async requestFileSync(vaultPath: string): Promise<string | null> {
    const config = this.liveConfig();
    if (!config) return null;
    if (!this.state.getItemSyncContext) {
      return null;
    }

    const ctx = await this.state.getItemSyncContext(vaultPath);
    if (!ctx.itemPath) return null;

    const requestId = randomHex(16);
    await this.publishSecureMessage({
      type: "file_request",
      requestId,
      ...this.selfIdentity(config),
      filePath: ctx.itemPath,
      renameHistory: ctx.renameHistory,
      branchCid: ctx.branchCid,
    });
    return requestId;
  }

  async syncNow(): Promise<string | null> {
    return this.publishCurrentRoot();
  }

  async addPeer(ipnsKey: string, deviceName: string): Promise<void> {
    this.state.registerPeer({
      ipnsKey: ipnsKey.trim(),
      deviceName: deviceName.trim() || ipnsKey.slice(0, 12),
      addedAt: Date.now(),
    });
    await this.state.syncRoot();
  }

  async removePeer(targetIpns: string): Promise<void> {
    const cleanTarget = targetIpns.trim();
    if (!cleanTarget) return;
    const removedAt = this.now();
    this.state.removePeer(cleanTarget, removedAt);
    await this.state.syncRoot();
    const config = this.liveConfig();
    if (config) {
      await this.publishSecureMessage({
        type: "peer_removed",
        targetIpns: cleanTarget,
        removedAt,
        ...this.selfIdentity(config),
      });
      await this.publishCurrentRoot();
    }
    this.events.onPeersChanged?.();
  }

  async broadcastRepoReset(
    clearVault: boolean,
    resetOverride?: { resetId: string; resetAt: number }
  ): Promise<string> {
    if (!this.config || !this.envelopeCodec) {
      throw new Error("Sincronização não conectada.");
    }
    const resetId = resetOverride?.resetId || randomHex(12);
    const resetAt = resetOverride?.resetAt ?? this.now();
    this.markResetApplied(resetId);

    await this.publishSecureMessage({
      type: "repo_reset",
      resetId,
      resetAt,
      clearVault,
      ...this.selfIdentity(this.config),
    });
    await this.publishCurrentRoot();
    return resetId;
  }

  async getInviteCode(): Promise<string> {
    if (!this.config || !this.auth) {
      throw new Error("Conecte ou desbloqueie a cadeia antes de gerar um convite.");
    }
    const fingerprint =
      this.chainFingerprint ?? (await this.auth.getPublicKeyFingerprint());
    this.chainFingerprint = fingerprint;
    return formatInviteCode(this.auth, fingerprint, this.config.topic);
  }

  static parseInviteCode(raw: string): SyncChainInvite {
    return parseInviteCode(raw);
  }

  static async decryptInvite(
    invite: SyncChainInvite,
    password: string
  ): Promise<{ chainSaltHex?: string; chainFingerprint: string }> {
    return decryptInvite(invite, password);
  }

  async sealEnvelope(body: PubSubMessageBody): Promise<SecurePubSubEnvelope> {
    if (!this.envelopeCodec) {
      throw new Error("Sincronização não autenticada.");
    }
    return this.envelopeCodec.seal(body);
  }

  async openEnvelope(envelope: SecurePubSubEnvelope): Promise<PubSubMessageBody | null> {
    if (!this.envelopeCodec) return null;
    const result = await this.envelopeCodec.open(envelope);
    if (!result.ok) {
      this.logOp("warn", "in", "security_rejection", "Envelope PubSub rejeitado", result.reason);
      this.events.onSecurityRejection?.(result.reason, envelope.chainFingerprint);
      return null;
    }
    return result.body;
  }

  private async publishSecureMessage(body: PubSubMessageBody): Promise<void> {
    const envelope = await this.sealEnvelope(body);
    await this.transport.publishEnvelope(envelope);
    const info = summarizeMessage(body);
    this.logOp("info", "out", body.type, info.summary, info.details);
  }

  /** Um handler por tipo de mensagem: um tipo novo é só uma entrada nova aqui. */
  private readonly messageHandlers: {
    [K in PubSubMessageBody["type"]]: (
      body: Extract<PubSubMessageBody, { type: K }>,
      config: SyncChainConfig
    ) => Promise<void> | void;
  } = {
    root_announce: (body) =>
      this.enqueueRemoteCid(body.rootCid, { senderIpns: body.senderIpns, deviceName: body.deviceName }),
    root_request: (body) => this.handleRootRequest(body),
    root_response: (body) => this.handleRootResponse(body),
    file_request: (body) => this.handleFileRequest(body),
    file_response: (body) => this.enqueueFileResponse(body),
    peer_removed: (body, config) => this.handlePeerRemoved(body, config),
    peer_removed_ack: (body, config) => this.handlePeerRemovedAck(body, config),
    repo_reset: (body, config) => this.handleRepoReset(body, config),
    repo_reset_ack: (body) =>
      this.events.onRepoResetAck?.({
        resetId: body.resetId,
        resetAt: body.resetAt,
        clearVault: Boolean(body.clearVault),
        senderIpns: body.senderIpns,
        deviceName: body.deviceName,
        alreadyApplied: body.alreadyApplied,
      }),
  };

  private async handleIncomingEnvelope(envelope: SecurePubSubEnvelope): Promise<void> {
    const body = await this.openEnvelope(envelope);
    const config = this.config;
    // Mensagens próprias (eco do canal) não mudam nada aqui
    if (!body || !config || body.senderIpns === config.deviceIpns) return;

    const info = summarizeMessage(body);
    this.logOp("info", "in", body.type, info.summary, info.details);
    if (body.senderIpns) {
      this.state.touchPeerActivity(body.senderIpns, body.deviceName || "Obsidian", envelope.timestamp || Date.now());
      this.events.onPeersChanged?.();
    }

    const handler = this.messageHandlers[body.type] as (
      body: PubSubMessageBody,
      config: SyncChainConfig
    ) => Promise<void> | void;
    await handler(body, config);
  }

  private async handlePeerRemoved(
    body: Extract<PubSubMessageBody, { type: "peer_removed" }>,
    config: SyncChainConfig
  ): Promise<void> {
    if (!body.targetIpns) return;
    const sendAck = (alreadyApplied: boolean) =>
      void this.publishSecureMessage({
        type: "peer_removed_ack",
        targetIpns: body.targetIpns,
        removedAt: body.removedAt,
        ...this.selfIdentity(config),
        alreadyApplied,
      }).catch(() => {});

    if (body.targetIpns === config.deviceIpns) {
      // Remoção anterior a esta conexão já foi tratada (ou o aparelho voltou depois dela)
      if (body.removedAt < this.connectedAt) return;
      sendAck(false);
      await this.events.onSelfRemoved?.({
        removedByIpns: body.senderIpns,
        removedByDeviceName: senderDisplayName(body),
        removedAt: body.removedAt,
      });
      return;
    }

    const changed = await this.applyPeerRemoval(body.targetIpns, body.removedAt);
    const ackKey = `${body.targetIpns}:${body.removedAt}`;
    if (!this.ackedRemovals.has(ackKey)) {
      addBoundedSetEntry(this.ackedRemovals, ackKey);
      sendAck(!changed);
    }
  }

  private async handlePeerRemovedAck(
    body: Extract<PubSubMessageBody, { type: "peer_removed_ack" }>,
    config: SyncChainConfig
  ): Promise<void> {
    this.events.onPeerRemovedAck?.({
      targetIpns: body.targetIpns,
      removedAt: body.removedAt,
      senderIpns: body.senderIpns,
      deviceName: body.deviceName,
      alreadyApplied: body.alreadyApplied,
    });
    if (body.targetIpns && body.targetIpns !== config.deviceIpns) {
      await this.applyPeerRemoval(body.targetIpns, body.removedAt);
    }
  }

  /** Remove o par do estado e publica a nova raiz se mudou; retorna se mudou. */
  private async applyPeerRemoval(targetIpns: string, removedAt: number): Promise<boolean> {
    const changed = this.state.removePeer(targetIpns, removedAt);
    if (changed) {
      await this.state.syncRoot();
      this.events.onPeersChanged?.();
    }
    return changed;
  }

  private handleRepoReset(body: Extract<PubSubMessageBody, { type: "repo_reset" }>, config: SyncChainConfig): void {
    // Reset de antes desta conexão (com folga de 1 min) é histórico, não comando
    if (!body.resetId || body.resetAt < this.connectedAt - 60_000) return;
    const firstTime = this.markResetApplied(body.resetId);
    if (firstTime) {
      const clearVault = Boolean(body.clearVault);
      this.processingQueue = this.processingQueue
        .then(async () => {
          await this.events.onRepoReset?.({
            resetId: body.resetId,
            resetAt: body.resetAt,
            clearVault,
            senderIpns: body.senderIpns,
            deviceName: senderDisplayName(body),
          });
        })
        .catch((err) => {
          this.logOp(
            "error",
            "in",
            "repo_reset_error",
            "Falha ao aplicar reset remoto do repositório",
            err instanceof Error ? err.message : String(err)
          );
        });
    }
    void this.publishSecureMessage({
      type: "repo_reset_ack",
      resetId: body.resetId,
      resetAt: body.resetAt,
      clearVault: Boolean(body.clearVault),
      ...this.selfIdentity(config),
      alreadyApplied: !firstTime,
    }).catch(() => {});
  }

  /**
   * Recebe um CID remoto, baixa o bloco raiz, delega validação/diff ao `ISyncStateAdapter`
   * e só baixa o delta se houver atualizações; reanuncia apenas quando há convergência pendente.
   */
  async syncFromRemoteCid(
    remoteCidString: string,
    senderMeta?: { senderIpns?: string; deviceName?: string }
  ): Promise<SyncAppliedEvent<TApplyResult> | null> {
    if (!this.auth || !this.config) {
      throw new Error("Sincronização não autenticada.");
    }

    const remoteCid = CID.parse(remoteCidString.trim());
    const remoteCidStr = remoteCid.toString();
    let localCid = await this.state.getRootCidString();
    // Raiz igual só basta se o histórico local estiver inteiro; com buraco, segue e busca o que falta
    if (localCid && localCid === remoteCidStr && ((await this.state.isDagComplete?.(remoteCid)) ?? true)) {
      this.logOp("info", "local", "sync_skipped", "Raiz remota já idêntica à local", remoteCidStr);
      return null;
    }

    const rootBytes = await this.transport.fetchBlock(remoteCid);
    const inspection = await this.state.inspectRemoteRoot(
      remoteCid,
      rootBytes,
      this.auth,
      this.config.deviceIpns,
      senderMeta?.senderIpns
    );
    if (!inspection.valid) {
      this.logOp(
        "warn",
        "in",
        "security_rejection",
        "RepoRoot remoto rejeitado",
        `${inspection.reason} (${remoteCidStr})`
      );
      this.events.onSecurityRejection?.(inspection.reason, remoteCidStr);
      return null;
    }

    if (inspection.pendingRemoteReset) {
      const r = inspection.pendingRemoteReset;
      if (this.markResetApplied(r.resetId)) {
        await this.events.onRepoReset?.({
          resetId: r.resetId,
          resetAt: r.resetAt,
          clearVault: Boolean(r.clearVault),
          senderIpns: r.resetByIpns,
          deviceName: r.resetByDeviceName || r.resetByIpns.slice(0, 12),
        });
      }
      localCid = await this.state.getRootCidString();
      if (localCid && localCid === remoteCidStr) {
        return null;
      }
    }

    if (!inspection.remoteHasUpdates) {
      if (this.transport.getStatus() === "connected" && localCid) {
        if (
          inspection.localHasUpdatesForRemote &&
          this.announcedForRemote.get(remoteCidStr) !== localCid
        ) {
          setBoundedMapEntry(this.announcedForRemote, remoteCidStr, localCid);
          void this.publishCurrentRoot().catch(() => {});
        }
      }
      this.logOp(
        "info",
        "local",
        "sync_skipped",
        "Sem novas atualizações no estado remoto",
        remoteCidStr
      );
      return null;
    }

    const knownCids = localCid
      ? await this.state.collectKnownCids(CID.parse(localCid))
      : undefined;
    const blocksFetched = await this.transport.fetchDag(remoteCid, knownCids);
    const importResult = await this.state.applyImportedRoot(remoteCidStr, blocksFetched);

    if (
      senderMeta?.senderIpns &&
      !this.state.getPeers().some((p) => p.ipnsKey === senderMeta.senderIpns)
    ) {
      this.state.registerPeer({
        ipnsKey: senderMeta.senderIpns,
        deviceName: senderMeta.deviceName || senderMeta.senderIpns.slice(0, 12),
        addedAt: Date.now(),
      });
    }
    const newLocalCid = await this.state.syncRoot();

    const event: SyncAppliedEvent<TApplyResult> = {
      remoteRootCid: remoteCidStr,
      senderIpns: senderMeta?.senderIpns ?? "",
      deviceName: senderMeta?.deviceName ?? "Dispositivo remoto",
      blocksFetched,
      importResult,
    };

    const resultSummary = this.state.summarizeApplyResult?.(importResult) ?? "";
    this.logOp(
      "info",
      "in",
      "sync_applied",
      `Sincronização aplicada de ${event.deviceName} (${blocksFetched} bloco(s))`,
      resultSummary ? `CID: ${remoteCidStr} · ${resultSummary}` : `CID: ${remoteCidStr}`
    );

    await this.events.onSyncApplied?.(event);

    if (this.transport.getStatus() === "connected") {
      setBoundedMapEntry(this.announcedForRemote, remoteCidStr, newLocalCid);
      void this.publishCurrentRoot().catch(() => {});
    }

    return event;
  }

  private async handleRootRequest(
    req: Extract<PubSubMessageBody, { type: "root_request" }>
  ): Promise<void> {
    if (!this.config || !this.envelopeCodec) return;

    let localRootCid: string | null = null;
    try {
      const hasData = await this.state.hasLocalData();
      if (!hasData) {
        await this.publishSecureMessage({
          type: "root_response",
          requestId: req.requestId,
          targetIpns: req.senderIpns,
          ...this.selfIdentity(this.config),
          status: "empty",
          rootCid: null,
        });
      } else {
        localRootCid = await this.state.syncRoot();
        await this.publishSecureMessage({
          type: "root_response",
          requestId: req.requestId,
          targetIpns: req.senderIpns,
          ...this.selfIdentity(this.config),
          status: "ok",
          rootCid: localRootCid,
        });
      }
    } catch (err) {
      await this.publishSecureMessage({
        type: "root_response",
        requestId: req.requestId,
        targetIpns: req.senderIpns,
        ...this.selfIdentity(this.config),
        status: "error",
        rootCid: null,
        errorMessage: err instanceof Error ? err.message : "Erro ao ler raiz local.",
      }).catch(() => {});
    }

    if (req.knownRootCid && req.knownRootCid !== localRootCid) {
      this.enqueueRemoteCid(req.knownRootCid, {
        senderIpns: req.senderIpns,
        deviceName: req.deviceName,
      });
    }
  }

  private async handleRootResponse(
    resp: Extract<PubSubMessageBody, { type: "root_response" }>
  ): Promise<void> {
    if (!this.config) return;

    const localCid = await this.state.getRootCidString();
    const alreadyInSync =
      resp.status === "ok" && Boolean(resp.rootCid) && resp.rootCid === localCid;

    if (!resp.targetIpns || resp.targetIpns === this.config.deviceIpns) {
      this.events.onRootResponse?.({
        requestId: resp.requestId,
        senderIpns: resp.senderIpns,
        deviceName: resp.deviceName,
        status: resp.status,
        rootCid: resp.rootCid,
        errorMessage: resp.errorMessage,
        alreadyInSync,
      });
    }

    if (resp.status === "ok" && resp.rootCid && !alreadyInSync) {
      this.enqueueRemoteCid(resp.rootCid, {
        senderIpns: resp.senderIpns,
        deviceName: resp.deviceName,
      });
    }
  }

  private async handleFileRequest(
    req: Extract<PubSubMessageBody, { type: "file_request" }>
  ): Promise<void> {
    if (!this.config || !this.envelopeCodec) return;
    if (!this.state.findItemForSyncRequest) return;

    const match = await this.state.findItemForSyncRequest(req.filePath, req.renameHistory);
    if (!match) return;
    if (req.branchCid && match.branchCid === req.branchCid) return;

    const rootCid = await this.state.getRootCidString();
    await this.publishSecureMessage({
      type: "file_response",
      requestId: req.requestId,
      targetIpns: req.senderIpns,
      ...this.selfIdentity(this.config),
      filePath: match.itemPath,
      branchName: match.branchName,
      branchCid: match.branchCid,
      rootCid,
    });
  }

  private enqueueFileResponse(
    resp: Extract<PubSubMessageBody, { type: "file_response" }>
  ): void {
    if (!this.config) return;
    if (!this.state.getItemSyncContext || !this.state.applyImportedItem) return;

    this.processingQueue = this.processingQueue
      .then(async () => {
        const ctx = await this.state.getItemSyncContext!(resp.filePath);
        if (ctx.branchCid === resp.branchCid) return;

        const branchCid = CID.parse(resp.branchCid);
        const knownCids = ctx.branchCid
          ? await this.state.collectKnownCids(CID.parse(ctx.branchCid))
          : undefined;
        const blocksFetched = await this.transport.fetchDag(branchCid, knownCids);

        await this.state.applyImportedItem!(resp.branchName, branchCid);
        if (resp.senderIpns) {
          this.state.registerPeer({
            ipnsKey: resp.senderIpns,
            deviceName: resp.deviceName || resp.senderIpns.slice(0, 12),
            addedAt: Date.now(),
          });
          await this.state.syncRoot();
        }

        this.logOp(
          "info",
          "in",
          "file_sync_applied",
          `Nota sincronizada: ${resp.filePath} (${blocksFetched} bloco(s))`,
          `De: ${resp.deviceName || resp.senderIpns.slice(0, 12)}`
        );

        await this.events.onFileSyncApplied?.({
          filePath: resp.filePath,
          branchName: resp.branchName,
          branchCid: resp.branchCid,
          senderIpns: resp.senderIpns,
          deviceName: resp.deviceName,
          blocksFetched,
        });
      })
      .catch((err) => {
        this.logOp(
          "warn",
          "in",
          "file_sync_error",
          `Falha ao baixar delta da nota ${resp.filePath}`,
          err instanceof Error ? err.message : String(err)
        );
      });
  }

  private enqueueRemoteCid(
    remoteRootCid: string,
    senderMeta?: { senderIpns?: string; deviceName?: string },
    attempt = 0,
    source: "pubsub" | "discovery" = "pubsub"
  ): void {
    const cleanCid = remoteRootCid.trim();
    if (!cleanCid) return;
    if (attempt === 0 && this.inFlightRootCids.has(cleanCid)) {
      return;
    }
    this.inFlightRootCids.add(cleanCid);

    this.processingQueue = this.processingQueue
      .then(async () => {
        try {
          const applied = await this.syncFromRemoteCid(cleanCid, senderMeta);
          if (source === "discovery" && !applied) {
            setBoundedMapEntry(this.failedDiscoveredCids, cleanCid, Date.now() + 600_000);
          } else {
            this.failedDiscoveredCids.delete(cleanCid);
          }
        } finally {
          this.inFlightRootCids.delete(cleanCid);
        }
      })
      .catch((err) => {
        this.inFlightRootCids.delete(cleanCid);
        if (source === "discovery") {
          setBoundedMapEntry(this.failedDiscoveredCids, cleanCid, Date.now() + 600_000);
          this.logOp(
            "warn",
            "in",
            "sync_retry",
            "CID antigo/indisponível via DHT/IPNS ignorado por 10 min",
            `${cleanCid} · ${err instanceof Error ? err.message : String(err)}`
          );
          return;
        }
        if (attempt < RETRY_DELAYS_MS.length && this.transport.getStatus() === "connected") {
          this.logOp(
            "warn",
            "in",
            "sync_retry",
            `Tentativa ${attempt + 1} falhou ao baixar CID; reagendando`,
            `${cleanCid} · ${err instanceof Error ? err.message : String(err)}`
          );
          if (attempt === 0) {
            void this.requestRootSync().catch(() => {});
          }
          const delay = RETRY_DELAYS_MS[attempt];
          const timer = globalThis.setTimeout(() => {
            this.retryTimers.delete(timer);
            if (this.transport.getStatus() === "connected") {
              this.enqueueRemoteCid(cleanCid, senderMeta, attempt + 1, source);
            }
          }, delay) as unknown as number;
          this.retryTimers.add(timer);
        } else {
          this.logOp(
            "error",
            "in",
            "sync_error",
            `Falha definitiva ao sincronizar CID remoto`,
            `${cleanCid} · ${err instanceof Error ? err.message : String(err)}`
          );
        }
      });
  }
}
