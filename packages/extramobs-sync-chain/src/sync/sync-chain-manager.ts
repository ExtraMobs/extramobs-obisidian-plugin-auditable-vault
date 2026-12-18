import { CID } from "multiformats/cid";
import { randomHex } from "../core/encoding";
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
  map.set(key, value);
  while (map.size > MAX_TRACKED_STATE_ENTRIES) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

function addBoundedSetEntry<T>(set: Set<T>, value: T): void {
  set.add(value);
  while (set.size > MAX_TRACKED_STATE_ENTRIES) {
    const oldest = set.values().next().value;
    if (oldest === undefined) break;
    set.delete(oldest);
  }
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

  private summarizeBody(body: PubSubMessageBody): { summary: string; details?: string } {
    switch (body.type) {
      case "root_announce":
        return {
          summary: `Anúncio de raiz (${body.deviceName || body.senderIpns.slice(0, 12)})`,
          details: `CID: ${body.rootCid}`,
        };
      case "root_request":
        return {
          summary: `Pedido de raiz (${body.deviceName || body.senderIpns.slice(0, 12)})`,
          details: body.knownRootCid ? `Conhecido: ${body.knownRootCid}` : undefined,
        };
      case "root_response":
        return {
          summary: `Resposta de raiz: ${body.status} (${body.deviceName || body.senderIpns.slice(0, 12)})`,
          details: body.rootCid
            ? `CID: ${body.rootCid}`
            : body.errorMessage || undefined,
        };
      case "file_request":
        return {
          summary: `Pedido de nota: ${body.filePath}`,
          details: body.branchCid ? `Branch CID: ${body.branchCid}` : undefined,
        };
      case "file_response":
        return {
          summary: `Resposta de nota: ${body.filePath}`,
          details: `Branch CID: ${body.branchCid}`,
        };
      case "peer_removed":
        return {
          summary: `Remoção de dispositivo: ${body.targetIpns.slice(0, 16)}...`,
          details: `Por: ${body.deviceName || body.senderIpns.slice(0, 12)}`,
        };
      case "peer_removed_ack":
        return {
          summary: `Confirmação de remoção (${body.deviceName || body.senderIpns.slice(0, 12)})`,
          details: `Alvo: ${body.targetIpns.slice(0, 16)}... · já aplicado: ${body.alreadyApplied ? "sim" : "não"}`,
        };
      case "repo_reset":
        return {
          summary: `Reset de repositório (${body.deviceName || body.senderIpns.slice(0, 12)})`,
          details: body.clearVault
            ? `Limpar auditoria e notas do vault · id: ${body.resetId}`
            : `Limpar apenas auditoria · id: ${body.resetId}`,
        };
      case "repo_reset_ack":
        return {
          summary: `Confirmação de reset (${body.deviceName || body.senderIpns.slice(0, 12)})`,
          details: `id: ${body.resetId} · vault: ${body.clearVault ? "sim" : "não"} · já aplicado: ${body.alreadyApplied ? "sim" : "não"}`,
        };
    }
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
    this.clearRetryTimers();
    this.envelopeCodec?.reset();
    this.envelopeCodec = null;
    this.connectedAt = 0;
    this.announcedForRemote.clear();
    this.ackedRemovals.clear();
    this.appliedResets.clear();
    this.inFlightRootCids.clear();
    this.failedDiscoveredCids.clear();
    await this.transport.stop();
    this.auth = null;
    this.chainFingerprint = null;
    this.state.setAuth(null);
    this.events.onStatusChange?.("disconnected");
    this.logOp("info", "local", "disconnect", "Desconectado da cadeia de sincronização");
  }

  async publishCurrentRoot(): Promise<string | null> {
    if (!this.config || !this.envelopeCodec || this.transport.getStatus() !== "connected") {
      return null;
    }
    const rootStr = await this.state.syncRoot();

    await this.publishSecureMessage({
      type: "root_announce",
      rootCid: rootStr,
      senderIpns: this.config.deviceIpns,
      deviceName: this.config.deviceName || "Obsidian",
    });
    void this.transport.publishChainRootPointer?.(rootStr).catch(() => {});

    return rootStr;
  }

  async requestRootSync(): Promise<string | null> {
    if (!this.config || !this.envelopeCodec || this.transport.getStatus() !== "connected") {
      return null;
    }

    const requestId = randomHex(16);
    const knownRootCid = await this.state.getRootCidString();
    await this.publishSecureMessage({
      type: "root_request",
      requestId,
      senderIpns: this.config.deviceIpns,
      deviceName: this.config.deviceName || "Obsidian",
      knownRootCid,
    });
    return requestId;
  }

  async requestFileSync(vaultPath: string): Promise<string | null> {
    if (!this.config || !this.envelopeCodec || this.transport.getStatus() !== "connected") {
      return null;
    }
    if (!this.state.getItemSyncContext) {
      return null;
    }

    const ctx = await this.state.getItemSyncContext(vaultPath);
    if (!ctx.itemPath) return null;

    const requestId = randomHex(16);
    await this.publishSecureMessage({
      type: "file_request",
      requestId,
      senderIpns: this.config.deviceIpns,
      deviceName: this.config.deviceName || "Obsidian",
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
    if (this.config && this.envelopeCodec && this.transport.getStatus() === "connected") {
      await this.publishSecureMessage({
        type: "peer_removed",
        targetIpns: cleanTarget,
        removedAt,
        senderIpns: this.config.deviceIpns,
        deviceName: this.config.deviceName || "Obsidian",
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
    addBoundedSetEntry(this.appliedResets, resetId);
    this.clearRetryTimers();
    this.announcedForRemote.clear();
    this.inFlightRootCids.clear();
    this.failedDiscoveredCids.clear();

    await this.publishSecureMessage({
      type: "repo_reset",
      resetId,
      resetAt,
      clearVault,
      senderIpns: this.config.deviceIpns,
      deviceName: this.config.deviceName || "Obsidian",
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
    const info = this.summarizeBody(body);
    this.logOp("info", "out", body.type, info.summary, info.details);
  }

  private async handleIncomingEnvelope(envelope: SecurePubSubEnvelope): Promise<void> {
    const body = await this.openEnvelope(envelope);
    if (!body || !this.config) return;

    if (body.senderIpns !== this.config.deviceIpns) {
      const info = this.summarizeBody(body);
      this.logOp("info", "in", body.type, info.summary, info.details);
    }

    if (body.senderIpns && body.senderIpns !== this.config.deviceIpns) {
      this.state.touchPeerActivity(
        body.senderIpns,
        body.deviceName || "Obsidian",
        envelope.timestamp || Date.now()
      );
      this.events.onPeersChanged?.();
    }

    switch (body.type) {
      case "root_announce": {
        if (body.senderIpns === this.config.deviceIpns) return;
        this.enqueueRemoteCid(body.rootCid, {
          senderIpns: body.senderIpns,
          deviceName: body.deviceName,
        });
        break;
      }
      case "root_request": {
        await this.handleRootRequest(body);
        break;
      }
      case "root_response": {
        await this.handleRootResponse(body);
        break;
      }
      case "file_request": {
        await this.handleFileRequest(body);
        break;
      }
      case "file_response": {
        this.enqueueFileResponse(body);
        break;
      }
      case "peer_removed": {
        if (!body.targetIpns) break;
        if (body.targetIpns === this.config.deviceIpns) {
          if (body.removedAt < this.connectedAt) return;
          void this.publishSecureMessage({
            type: "peer_removed_ack",
            targetIpns: body.targetIpns,
            removedAt: body.removedAt,
            senderIpns: this.config.deviceIpns,
            deviceName: this.config.deviceName || "Obsidian",
            alreadyApplied: false,
          }).catch(() => {});
          await this.events.onSelfRemoved?.({
            removedByIpns: body.senderIpns,
            removedByDeviceName: body.deviceName || body.senderIpns.slice(0, 12),
            removedAt: body.removedAt,
          });
          return;
        }
        const changed = this.state.removePeer(body.targetIpns, body.removedAt);
        if (changed) {
          await this.state.syncRoot();
          this.events.onPeersChanged?.();
        }
        const ackKey = `${body.targetIpns}:${body.removedAt}`;
        if (!this.ackedRemovals.has(ackKey)) {
          addBoundedSetEntry(this.ackedRemovals, ackKey);
          void this.publishSecureMessage({
            type: "peer_removed_ack",
            targetIpns: body.targetIpns,
            removedAt: body.removedAt,
            senderIpns: this.config.deviceIpns,
            deviceName: this.config.deviceName || "Obsidian",
            alreadyApplied: !changed,
          }).catch(() => {});
        }
        break;
      }
      case "peer_removed_ack": {
        if (body.senderIpns === this.config.deviceIpns) return;
        this.events.onPeerRemovedAck?.({
          targetIpns: body.targetIpns,
          removedAt: body.removedAt,
          senderIpns: body.senderIpns,
          deviceName: body.deviceName,
          alreadyApplied: body.alreadyApplied,
        });
        if (body.targetIpns && body.targetIpns !== this.config.deviceIpns) {
          const changed = this.state.removePeer(body.targetIpns, body.removedAt);
          if (changed) {
            await this.state.syncRoot();
            this.events.onPeersChanged?.();
          }
        }
        break;
      }
      case "repo_reset": {
        if (body.senderIpns === this.config.deviceIpns) return;
        if (!body.resetId || body.resetAt < this.connectedAt - 60_000) return;
        const alreadyApplied = this.appliedResets.has(body.resetId);
        if (!alreadyApplied) {
          addBoundedSetEntry(this.appliedResets, body.resetId);
          this.clearRetryTimers();
          this.announcedForRemote.clear();
          this.inFlightRootCids.clear();
          this.failedDiscoveredCids.clear();
          const deviceName = body.deviceName || body.senderIpns.slice(0, 12);
          const clearVault = Boolean(body.clearVault);
          this.processingQueue = this.processingQueue
            .then(async () => {
              await this.events.onRepoReset?.({
                resetId: body.resetId,
                resetAt: body.resetAt,
                clearVault,
                senderIpns: body.senderIpns,
                deviceName,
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
          senderIpns: this.config.deviceIpns,
          deviceName: this.config.deviceName || "Obsidian",
          alreadyApplied,
        }).catch(() => {});
        break;
      }
      case "repo_reset_ack": {
        if (body.senderIpns === this.config.deviceIpns) return;
        this.events.onRepoResetAck?.({
          resetId: body.resetId,
          resetAt: body.resetAt,
          clearVault: Boolean(body.clearVault),
          senderIpns: body.senderIpns,
          deviceName: body.deviceName,
          alreadyApplied: body.alreadyApplied,
        });
        break;
      }
    }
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
    if (localCid && localCid === remoteCidStr) {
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
      if (!this.appliedResets.has(r.resetId)) {
        addBoundedSetEntry(this.appliedResets, r.resetId);
        this.clearRetryTimers();
        this.announcedForRemote.clear();
        this.inFlightRootCids.clear();
        this.failedDiscoveredCids.clear();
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
    if (req.senderIpns === this.config.deviceIpns) return;

    let localRootCid: string | null = null;
    try {
      const hasData = await this.state.hasLocalData();
      if (!hasData) {
        await this.publishSecureMessage({
          type: "root_response",
          requestId: req.requestId,
          targetIpns: req.senderIpns,
          senderIpns: this.config.deviceIpns,
          deviceName: this.config.deviceName || "Obsidian",
          status: "empty",
          rootCid: null,
        });
      } else {
        localRootCid = await this.state.syncRoot();
        await this.publishSecureMessage({
          type: "root_response",
          requestId: req.requestId,
          targetIpns: req.senderIpns,
          senderIpns: this.config.deviceIpns,
          deviceName: this.config.deviceName || "Obsidian",
          status: "ok",
          rootCid: localRootCid,
        });
      }
    } catch (err) {
      await this.publishSecureMessage({
        type: "root_response",
        requestId: req.requestId,
        targetIpns: req.senderIpns,
        senderIpns: this.config.deviceIpns,
        deviceName: this.config.deviceName || "Obsidian",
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
    if (resp.senderIpns === this.config.deviceIpns) return;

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
    if (req.senderIpns === this.config.deviceIpns) return;
    if (!this.state.findItemForSyncRequest) return;

    const match = await this.state.findItemForSyncRequest(req.filePath, req.renameHistory);
    if (!match) return;
    if (req.branchCid && match.branchCid === req.branchCid) return;

    const rootCid = await this.state.getRootCidString();
    await this.publishSecureMessage({
      type: "file_response",
      requestId: req.requestId,
      targetIpns: req.senderIpns,
      senderIpns: this.config.deviceIpns,
      deviceName: this.config.deviceName || "Obsidian",
      filePath: match.itemPath,
      branchName: match.branchName,
      branchCid: match.branchCid,
      rootCid,
    });
  }

  private enqueueFileResponse(
    resp: Extract<PubSubMessageBody, { type: "file_response" }>
  ): void {
    if (!this.config || resp.senderIpns === this.config.deviceIpns) return;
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
