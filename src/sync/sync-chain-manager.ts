import { CID } from "multiformats/cid";
import { randomHex } from "../core/encoding";
import {
  HybridChainAuth,
  type SerializedChainCredentials,
} from "../crypto/chain-auth";
import type { DiskGitEngine } from "../git/disk-git-engine";
import { EDIT_BRANCH_PREFIX, parseAuditBranchName } from "../git/branch-naming";
import { cidToGitSha } from "../ipld/git-cid";
import type { ImportCarResult } from "../ipld/ipld-repo-bridge";
import {
  isPeerActive,
  repoRootRefsToShaMap,
  verifyRepoRootBytes,
  type RepoRootPeer,
} from "../ipld/repo-root";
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

export interface SyncAppliedEvent {
  remoteRootCid: string;
  senderIpns: string;
  deviceName: string;
  blocksFetched: number;
  importResult: ImportCarResult;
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

export interface SyncChainEvents {
  onStatusChange?: (status: SyncTransportStatus) => void;
  onSyncApplied?: (event: SyncAppliedEvent) => Promise<void> | void;
  onRootResponse?: (event: RootResponseEvent) => void;
  onFileSyncApplied?: (event: FileSyncAppliedEvent) => Promise<void> | void;
  onPeersChanged?: () => void;
  onSelfRemoved?: (event: SelfRemovedEvent) => Promise<void> | void;
  onPeerRemovedAck?: (event: PeerRemovedAckEvent) => void;
  onSecurityRejection?: (reason: string, rootCid: string) => void;
}

export type EnvelopeCodecFactory = (
  auth: HybridChainAuth,
  chainFingerprint: string
) => IEnvelopeCodec;

const RETRY_DELAYS_MS = [4_000, 10_000];

/**
 * Fachada de alto nível da Sync Chain:
 * orquestra autenticação híbrida (`Ed25519 + ML-DSA-65`), transporte P2P (`ISyncTransport`),
 * codec de envelope injetável (`IEnvelopeCodec`), convergência sem loop e sincronização reativa por arquivo.
 */
export class SyncChainManager {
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
  private readonly retryTimers = new Set<number>();
  private readonly inFlightRootCids = new Set<string>();
  private readonly failedDiscoveredCids = new Map<string, number>();
  private readonly createEnvelopeCodec: EnvelopeCodecFactory;
  private readonly logger?: ISyncLogger;

  constructor(
    private readonly engine: DiskGitEngine,
    private readonly transport: ISyncTransport,
    private readonly events: SyncChainEvents = {},
    options?: { createEnvelopeCodec?: EnvelopeCodecFactory; logger?: ISyncLogger }
  ) {
    this.createEnvelopeCodec =
      options?.createEnvelopeCodec ??
      ((auth, fingerprint) => new HybridEnvelopeCodec(auth, fingerprint));
    this.logger = options?.logger;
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

  getPeers(): RepoRootPeer[] {
    return this.engine.getIpldBridge().getPeers();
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

    const bridge = this.engine.getIpldBridge();
    if (!authInput.expectedChainFingerprint) {
      const rootCheck = await bridge.verifyCurrentSignedRoot(auth);
      if (rootCheck.hasSignedRoot && !rootCheck.valid) {
        throw new Error("Senha incorreta para esta cadeia.");
      }
    }

    this.auth = auth;
    this.chainFingerprint = fingerprint;
    this.envelopeCodec = this.createEnvelopeCodec(auth, fingerprint);
    this.connectedAt = Date.now();
    this.config = {
      ...config,
      topic: cleanTopic,
    };

    bridge.setAuth(auth);
    bridge.touchPeerActivity(
      config.deviceIpns,
      config.deviceName || "Obsidian",
      Date.now()
    );
    await bridge.syncRoot();

    this.events.onStatusChange?.("connecting");
    try {
      await this.transport.start({
        topic: cleanTopic,
        chainFingerprint: fingerprint,
        chainEd25519Seed: auth.getEd25519Seed(),
        relayMultiaddrs: config.relayMultiaddrs,
        bootstrapPeers: config.knownPeerEndpoints,
        nodePrivateKeyBase64: config.nodePrivateKeyBase64,
      });

      this.unsubscribeEnvelope?.();
      this.unsubscribeEnvelope = this.transport.onEnvelope((envelope) => {
        void this.handleIncomingEnvelope(envelope);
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
          if (cooldownUntil && cooldownUntil > Date.now()) {
            return;
          }
          this.logOp("info", "in", "root_discovered", `CID descoberto via DHT/IPNS`, remoteRootCid);
          this.enqueueRemoteCid(remoteRootCid, undefined, 0, "discovery");
        }) ?? null;

      this.events.onStatusChange?.(this.transport.getStatus());
      this.logOp("info", "local", "connect", `Conectado ao canal "${cleanTopic}"`, `Dispositivo: ${config.deviceName || config.deviceIpns}`);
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

  async disconnect(): Promise<void> {
    this.unsubscribeEnvelope?.();
    this.unsubscribeEnvelope = null;
    this.unsubscribePeerSub?.();
    this.unsubscribePeerSub = null;
    this.unsubscribeRootDiscovered?.();
    this.unsubscribeRootDiscovered = null;
    for (const timer of this.retryTimers) {
      globalThis.clearTimeout(timer);
    }
    this.retryTimers.clear();
    this.envelopeCodec?.reset();
    this.envelopeCodec = null;
    this.connectedAt = 0;
    this.announcedForRemote.clear();
    this.ackedRemovals.clear();
    this.inFlightRootCids.clear();
    this.failedDiscoveredCids.clear();
    await this.transport.stop();
    this.auth = null;
    this.chainFingerprint = null;
    this.engine.getIpldBridge().setAuth(null);
    this.events.onStatusChange?.("disconnected");
    this.logOp("info", "local", "disconnect", "Desconectado da cadeia de sincronização");
  }

  async publishCurrentRoot(): Promise<string | null> {
    if (!this.config || !this.envelopeCodec || this.transport.getStatus() !== "connected") {
      return null;
    }
    const bridge = this.engine.getIpldBridge();
    const rootCid = await bridge.syncRoot();
    const rootStr = rootCid.toString();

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
    const knownRootCid = await this.engine.getRootCidString();
    await this.publishSecureMessage({
      type: "root_request",
      requestId,
      senderIpns: this.config.deviceIpns,
      deviceName: this.config.deviceName || "Obsidian",
      knownRootCid,
    });
    return requestId;
  }

  async requestLatestRoot(): Promise<string | null> {
    return this.requestRootSync();
  }

  async requestFileSync(vaultPath: string): Promise<string | null> {
    if (!this.config || !this.envelopeCodec || this.transport.getStatus() !== "connected") {
      return null;
    }

    const ctx = await this.engine.getFileSyncContext(vaultPath);
    if (!ctx.filePath) return null;

    const requestId = randomHex(16);
    await this.publishSecureMessage({
      type: "file_request",
      requestId,
      senderIpns: this.config.deviceIpns,
      deviceName: this.config.deviceName || "Obsidian",
      filePath: ctx.filePath,
      renameHistory: ctx.renameHistory,
      branchCid: ctx.branchCid,
    });
    return requestId;
  }

  async syncNow(): Promise<string | null> {
    return this.publishCurrentRoot();
  }

  async addPeer(ipnsKey: string, deviceName: string): Promise<void> {
    const bridge = this.engine.getIpldBridge();
    bridge.registerPeer({
      ipnsKey: ipnsKey.trim(),
      deviceName: deviceName.trim() || ipnsKey.slice(0, 12),
      addedAt: Date.now(),
    });
    await bridge.syncRoot();
  }

  async removePeer(targetIpns: string): Promise<void> {
    const cleanTarget = targetIpns.trim();
    if (!cleanTarget) return;
    const bridge = this.engine.getIpldBridge();
    const removedAt = Date.now();
    bridge.removePeer(cleanTarget, removedAt);
    await bridge.syncRoot();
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
      const bridge = this.engine.getIpldBridge();
      bridge.touchPeerActivity(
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
        const bridge = this.engine.getIpldBridge();
        const changed = bridge.removePeer(body.targetIpns, body.removedAt);
        if (changed) {
          await bridge.syncRoot();
          this.events.onPeersChanged?.();
        }
        const ackKey = `${body.targetIpns}:${body.removedAt}`;
        if (!this.ackedRemovals.has(ackKey)) {
          this.ackedRemovals.add(ackKey);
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
          const bridge = this.engine.getIpldBridge();
          const changed = bridge.removePeer(body.targetIpns, body.removedAt);
          if (changed) {
            await bridge.syncRoot();
            this.events.onPeersChanged?.();
          }
        }
        break;
      }
    }
  }

  /**
   * Recebe um CID remoto, baixa o `RepoRoot`, valida a assinatura híbrida e só baixa o delta
   * se houver refs ou peers novos; reanuncia apenas quando há convergência pendente, parando sem loop.
   */
  async syncFromRemoteCid(
    remoteCidString: string,
    senderMeta?: { senderIpns?: string; deviceName?: string }
  ): Promise<SyncAppliedEvent | null> {
    if (!this.auth) {
      throw new Error("Sincronização não autenticada.");
    }

    const remoteCid = CID.parse(remoteCidString.trim());
    const remoteCidStr = remoteCid.toString();
    const localCid = await this.engine.getRootCidString();
    if (localCid && localCid === remoteCidStr) {
      this.logOp("info", "local", "sync_skipped", "Raiz remota já idêntica à local", remoteCidStr);
      return null;
    }

    const rootBytes = await this.transport.fetchBlock(remoteCid);
    const verification = await verifyRepoRootBytes(rootBytes, this.auth);
    if (!verification.ok || !verification.root) {
      const reason = verification.reason ?? "Assinatura inválida.";
      this.logOp("warn", "in", "security_rejection", "RepoRoot remoto rejeitado", `${reason} (${remoteCidStr})`);
      this.events.onSecurityRejection?.(reason, remoteCidStr);
      return null;
    }

    const bridge = this.engine.getIpldBridge();
    const objects = this.engine.getObjectStore();
    const remoteRefs = repoRootRefsToShaMap(verification.root);
    const localRefs = await bridge.listHeadRefs();
    const remotePeers = verification.root.peers ?? [];
    const localAllPeers = bridge.getAllPeerRecords();

    const localPeersByIpns = new Map(localAllPeers.map((p) => [p.ipnsKey, p]));
    let remoteHasNewPeers = remotePeers.some((rp) => {
      const lp = localPeersByIpns.get(rp.ipnsKey);
      if (!lp) return true;
      if ((rp.removedAt ?? 0) > (lp.removedAt ?? 0)) return true;
      const rpActive = rp.lastActiveAt ?? rp.addedAt;
      const lpActive = lp.lastActiveAt ?? lp.addedAt;
      if (isPeerActive(rp) !== isPeerActive(lp) && rpActive > (lp.removedAt ?? 0)) return true;
      if (rp.deviceName !== lp.deviceName && rpActive >= lpActive) return true;
      return rpActive - lpActive >= 60_000;
    });
    if (senderMeta?.senderIpns && !localPeersByIpns.has(senderMeta.senderIpns)) {
      remoteHasNewPeers = true;
    }

    const localShasByNsKey = new Map<string, string[]>();
    for (const [refName, sha] of Object.entries(localRefs)) {
      if (!refName.startsWith("refs/heads/")) continue;
      const branch = refName.slice("refs/heads/".length);
      if (branch.startsWith(EDIT_BRANCH_PREFIX) || branch.startsWith("deleted-")) continue;
      const parsed = parseAuditBranchName(branch);
      if (!parsed) continue;
      const nsKey = parsed.deviceIpns ? `${parsed.deviceIpns}/${parsed.pathKey}` : parsed.pathKey;
      const list = localShasByNsKey.get(nsKey) ?? [];
      if (!list.includes(sha)) list.push(sha);
      localShasByNsKey.set(nsKey, list);
    }

    let remoteHasNewRefs = false;
    for (const [refName, remoteSha] of Object.entries(remoteRefs)) {
      const localSha = localRefs[refName];
      if (!localSha) {
        remoteHasNewRefs = true;
        break;
      }
      if (localSha === remoteSha || (await objects.isAncestor(remoteSha, localSha))) {
        continue;
      }
      let coveredInNs = false;
      if (refName.startsWith("refs/heads/")) {
        const branch = refName.slice("refs/heads/".length);
        if (!branch.startsWith(EDIT_BRANCH_PREFIX) && !branch.startsWith("deleted-")) {
          const parsed = parseAuditBranchName(branch);
          if (parsed) {
            const nsKey = parsed.deviceIpns ? `${parsed.deviceIpns}/${parsed.pathKey}` : parsed.pathKey;
            for (const candSha of localShasByNsKey.get(nsKey) ?? []) {
              if (candSha === remoteSha || (await objects.isAncestor(remoteSha, candSha))) {
                coveredInNs = true;
                break;
              }
            }
          }
        }
      }
      if (!coveredInNs) {
        remoteHasNewRefs = true;
        break;
      }
    }

    if (!remoteHasNewRefs && !remoteHasNewPeers) {
      if (this.config && this.transport.getStatus() === "connected" && localCid) {
        const remotePeersByIpns = new Map(remotePeers.map((p) => [p.ipnsKey, p]));
        const remoteHasUs = remotePeers.some(
          (p) => p.ipnsKey === this.config!.deviceIpns && isPeerActive(p)
        );
        const localHasPeerDiff = localAllPeers.some((lp) => {
          const rp = remotePeersByIpns.get(lp.ipnsKey);
          return !rp || (lp.removedAt ?? 0) > (rp.removedAt ?? 0);
        });
        const weHaveDiffForRemote =
          !remoteHasUs ||
          localHasPeerDiff ||
          Object.keys(localRefs).some((refName) => remoteRefs[refName] !== localRefs[refName]);
        if (weHaveDiffForRemote && this.announcedForRemote.get(remoteCidStr) !== localCid) {
          this.announcedForRemote.set(remoteCidStr, localCid);
          void this.publishCurrentRoot().catch(() => {});
        }
      }
      this.logOp("info", "local", "sync_skipped", "Sem novas refs ou peers no RepoRoot remoto", remoteCidStr);
      return null;
    }

    const knownCids = localCid
      ? await bridge.collectReachableCids(CID.parse(localCid))
      : undefined;
    const blocksFetched = await this.transport.fetchDag(remoteCid, knownCids);
    const importResult = await this.engine.applyImportedRoot(remoteCidStr, blocksFetched);

    if (
      senderMeta?.senderIpns &&
      !bridge.getAllPeerRecords().some((p) => p.ipnsKey === senderMeta.senderIpns)
    ) {
      bridge.registerPeer({
        ipnsKey: senderMeta.senderIpns,
        deviceName: senderMeta.deviceName || senderMeta.senderIpns.slice(0, 12),
        addedAt: Date.now(),
      });
    }
    const newLocalCid = (await bridge.syncRoot()).toString();

    const event: SyncAppliedEvent = {
      remoteRootCid: remoteCidStr,
      senderIpns: senderMeta?.senderIpns ?? "",
      deviceName: senderMeta?.deviceName ?? "Dispositivo remoto",
      blocksFetched,
      importResult,
    };

    const { created, fastForwarded, bifurcated } = importResult.mergedRefs;
    const deletedCount = importResult.deletedPaths?.length ?? 0;
    this.logOp(
      "info",
      "in",
      "sync_applied",
      `Sincronização aplicada de ${event.deviceName} (${blocksFetched} bloco(s))`,
      `CID: ${remoteCidStr} · criadas=${created.length}, ff=${fastForwarded.length}, bifurcadas=${bifurcated.length}, excluídas=${deletedCount}`
    );

    await this.events.onSyncApplied?.(event);

    if (this.config && this.transport.getStatus() === "connected") {
      this.announcedForRemote.set(remoteCidStr, newLocalCid);
      void this.publishCurrentRoot().catch(() => {});
    }

    return event;
  }

  private async handleRootRequest(
    req: Extract<PubSubMessageBody, { type: "root_request" }>
  ): Promise<void> {
    if (!this.config || !this.envelopeCodec) return;
    if (req.senderIpns === this.config.deviceIpns) return;

    const bridge = this.engine.getIpldBridge();
    let localRootCid: string | null = null;
    try {
      const localRefs = await bridge.listHeadRefs();
      if (Object.keys(localRefs).length === 0) {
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
        localRootCid = (await bridge.syncRoot()).toString();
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

    const localCid = await this.engine.getRootCidString();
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

    const match = await this.engine.findBranchForFileRequest(req.filePath, req.renameHistory);
    if (!match) return;
    if (req.branchCid && match.branchCid === req.branchCid) return;

    const rootCid = await this.engine.getRootCidString();
    await this.publishSecureMessage({
      type: "file_response",
      requestId: req.requestId,
      targetIpns: req.senderIpns,
      senderIpns: this.config.deviceIpns,
      deviceName: this.config.deviceName || "Obsidian",
      filePath: match.filePath,
      branchName: match.branchName,
      branchCid: match.branchCid,
      rootCid,
    });
  }

  private enqueueFileResponse(
    resp: Extract<PubSubMessageBody, { type: "file_response" }>
  ): void {
    if (!this.config || resp.senderIpns === this.config.deviceIpns) return;

    this.processingQueue = this.processingQueue
      .then(async () => {
        const ctx = await this.engine.getFileSyncContext(resp.filePath);
        if (ctx.branchCid === resp.branchCid) return;

        const branchCid = CID.parse(resp.branchCid);
        const tipSha = cidToGitSha(branchCid);
        if (!tipSha) return;
        const bridge = this.engine.getIpldBridge();
        const knownCids = ctx.branchCid
          ? await bridge.collectReachableCids(CID.parse(ctx.branchCid))
          : undefined;
        const blocksFetched = await this.transport.fetchDag(branchCid, knownCids);

        await this.engine.applyImportedBranchRef(resp.branchName, tipSha);
        if (resp.senderIpns) {
          bridge.registerPeer({
            ipnsKey: resp.senderIpns,
            deviceName: resp.deviceName || resp.senderIpns.slice(0, 12),
            addedAt: Date.now(),
          });
          await bridge.syncRoot();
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
          await this.syncFromRemoteCid(cleanCid, senderMeta);
          this.failedDiscoveredCids.delete(cleanCid);
        } finally {
          this.inFlightRootCids.delete(cleanCid);
        }
      })
      .catch((err) => {
        this.inFlightRootCids.delete(cleanCid);
        if (source === "discovery") {
          this.failedDiscoveredCids.set(cleanCid, Date.now() + 600_000);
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
