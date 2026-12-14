import { CID } from "multiformats/cid";
import {
  HybridChainAuth,
  type RepoRootHybridSignature,
  type SerializedChainCredentials,
} from "../crypto/chain-auth";
import type { DiskGitEngine } from "../git/disk-git-engine";
import { cidToGitSha } from "../ipld/git-cid";
import type { ImportCarResult } from "../ipld/ipld-repo-bridge";
import {
  isPeerActive,
  repoRootRefsToShaMap,
  verifyRepoRootBytes,
  type RepoRootPeer,
} from "../ipld/repo-root";
import type {
  ISyncTransport,
  SecurePubSubEnvelope,
  SerializedHybridSignature,
  SyncNetworkStats,
  SyncPeerEndpoint,
  SyncTransportStatus,
} from "./sync-transport";

export const DEFAULT_SYNC_TOPIC = "obsidian-vault";

export type SyncChainInvite =
  | {
      version: 3;
      encryptedPayloadHex: string;
      topic: string;
    }
  | {
      version: 2;
      chainFingerprint: string;
      topic: string;
    };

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

export interface SyncChainEvents {
  onStatusChange?: (status: SyncTransportStatus) => void;
  onSyncApplied?: (event: SyncAppliedEvent) => Promise<void> | void;
  onRootResponse?: (event: RootResponseEvent) => void;
  onFileSyncApplied?: (event: FileSyncAppliedEvent) => Promise<void> | void;
  onPeersChanged?: () => void;
  onSecurityRejection?: (reason: string, rootCid: string) => void;
}

type PubSubMessageBody =
  | {
      type: "root_request";
      requestId: string;
      senderIpns: string;
      deviceName: string;
      knownRootCid: string | null;
    }
  | {
      type: "root_response";
      requestId: string;
      targetIpns: string;
      senderIpns: string;
      deviceName: string;
      status: "ok" | "empty" | "error";
      rootCid: string | null;
      errorMessage?: string;
    }
  | {
      type: "root_announce";
      rootCid: string;
      senderIpns: string;
      deviceName: string;
    }
  | {
      type: "file_request";
      requestId: string;
      senderIpns: string;
      deviceName: string;
      filePath: string;
      renameHistory: string[];
      branchCid: string | null;
    }
  | {
      type: "file_response";
      requestId: string;
      targetIpns: string;
      senderIpns: string;
      deviceName: string;
      filePath: string;
      branchName: string;
      branchCid: string;
      rootCid: string | null;
    }
  | {
      type: "peer_removed";
      targetIpns: string;
      removedAt: number;
      senderIpns: string;
      deviceName: string;
    };

const INVITE_PREFIX = "extramobs-sync://";
const ALT_INVITE_PREFIX = "extramobs://";
const ENVELOPE_MAX_SKEW_MS = 5 * 60 * 1000;
const NONCE_TTL_MS = 10 * 60 * 1000;
const RETRY_DELAYS_MS = [4_000, 10_000];
const UTF8_ENCODER = new TextEncoder();
const UTF8_DECODER = new TextDecoder("utf-8");

function toBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

function fromBase64(str: string): Uint8Array {
  const binary = atob(str);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

function serializeSignature(sig: RepoRootHybridSignature): SerializedHybridSignature {
  return {
    alg: sig.alg,
    ed25519PubKeyB64: toBase64(sig.ed25519PubKey),
    mlDsaPubKeyB64: toBase64(sig.mlDsaPubKey),
    ed25519SigB64: toBase64(sig.ed25519Sig),
    mlDsaSigB64: toBase64(sig.mlDsaSig),
  };
}

function deserializeSignature(sig: SerializedHybridSignature): RepoRootHybridSignature {
  return {
    alg: sig.alg as RepoRootHybridSignature["alg"],
    ed25519PubKey: fromBase64(sig.ed25519PubKeyB64),
    mlDsaPubKey: fromBase64(sig.mlDsaPubKeyB64),
    ed25519Sig: fromBase64(sig.ed25519SigB64),
    mlDsaSig: fromBase64(sig.mlDsaSigB64),
  };
}

function buildEnvelopeSigPayload(
  chainFingerprint: string,
  timestamp: number,
  nonce: string,
  ivB64: string,
  ciphertextB64: string
): Uint8Array {
  return UTF8_ENCODER.encode(
    `envelope|v1|${chainFingerprint}|${timestamp}|${nonce}|${ivB64}|${ciphertextB64}`
  );
}

function randomNonceHex(): string {
  const bytes = new Uint8Array(16);
  globalThis.crypto.getRandomValues(bytes);
  let hex = "";
  for (let i = 0; i < bytes.length; i++) {
    hex += bytes[i].toString(16).padStart(2, "0");
  }
  return hex;
}

/**
 * Fachada de alto nível da Sync Chain:
 * orquestra autenticação híbrida (`Ed25519 + ML-DSA-65`), transporte P2P (`ISyncTransport`),
 * envelope cifrado (`AES-256-GCM`), convergência sem loop e sincronização reativa por arquivo.
 */
export class SyncChainManager {
  private auth: HybridChainAuth | null = null;
  private chainFingerprint: string | null = null;
  private config: SyncChainConfig | null = null;
  private unsubscribeEnvelope: (() => void) | null = null;
  private unsubscribePeerSub: (() => void) | null = null;
  private unsubscribeRootDiscovered: (() => void) | null = null;
  private processingQueue: Promise<void> = Promise.resolve();
  private readonly seenNonces = new Map<string, number>();
  private readonly announcedForRemote = new Map<string, string>();
  private readonly retryTimers = new Set<number>();

  constructor(
    private readonly engine: DiskGitEngine,
    private readonly transport: ISyncTransport,
    private readonly events: SyncChainEvents = {}
  ) {}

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
      this.unsubscribePeerSub = this.transport.onPeerSubscribed(() => {
        void this.requestRootSync().catch(() => {});
        void this.publishCurrentRoot().catch(() => {});
      });

      this.unsubscribeRootDiscovered?.();
      this.unsubscribeRootDiscovered =
        this.transport.onRemoteRootDiscovered?.((remoteRootCid) => {
          this.enqueueRemoteCid(remoteRootCid);
        }) ?? null;

      this.events.onStatusChange?.(this.transport.getStatus());
      await this.publishCurrentRoot();
      return auth.exportCredentials();
    } catch (err) {
      this.events.onStatusChange?.("error");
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
    this.seenNonces.clear();
    this.announcedForRemote.clear();
    await this.transport.stop();
    this.auth = null;
    this.chainFingerprint = null;
    this.engine.getIpldBridge().setAuth(null);
    this.events.onStatusChange?.("disconnected");
  }

  async publishCurrentRoot(): Promise<string | null> {
    if (!this.config || !this.auth || this.transport.getStatus() !== "connected") return null;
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
    if (!this.config || !this.auth || this.transport.getStatus() !== "connected") {
      return null;
    }

    const requestId = randomNonceHex();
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
    if (!this.config || !this.auth || this.transport.getStatus() !== "connected") {
      return null;
    }

    const ctx = await this.engine.getFileSyncContext(vaultPath);
    if (!ctx.filePath) return null;

    const requestId = randomNonceHex();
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
    if (this.config && this.auth && this.transport.getStatus() === "connected") {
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
    const payload = this.auth.getChainSaltHex()
      ? await this.auth.encryptInvitePayload(fingerprint)
      : fingerprint;
    if (this.config.topic === DEFAULT_SYNC_TOPIC) {
      return `${INVITE_PREFIX}${payload}`;
    }
    return `${INVITE_PREFIX}${payload}@${encodeURIComponent(this.config.topic)}`;
  }

  static parseInviteCode(raw: string): SyncChainInvite {
    const trimmed = raw.trim();
    const body = trimmed.startsWith(INVITE_PREFIX)
      ? trimmed.slice(INVITE_PREFIX.length)
      : trimmed.startsWith(ALT_INVITE_PREFIX)
        ? trimmed.slice(ALT_INVITE_PREFIX.length)
        : trimmed;
    if (!body) {
      throw new Error("Código de convite da cadeia de sincronização inválido.");
    }

    const atIdx = body.indexOf("@");
    const hexPart = (atIdx >= 0 ? body.slice(0, atIdx) : body).trim().toLowerCase();
    const rawTopic = atIdx >= 0 ? body.slice(atIdx + 1).trim() : "";
    const topic = rawTopic ? decodeURIComponent(rawTopic).trim() : DEFAULT_SYNC_TOPIC;
    if (!topic) {
      throw new Error("Canal do convite inválido.");
    }

    if (/^[0-9a-f]{152}$/.test(hexPart)) {
      return {
        version: 3,
        encryptedPayloadHex: hexPart,
        topic,
      };
    }

    if (/^[0-9a-f]{64}$/.test(hexPart)) {
      return {
        version: 2,
        chainFingerprint: hexPart,
        topic,
      };
    }

    throw new Error(
      "Código de convite inválido. Use o formato extramobs-sync://<dados> gerado por um dispositivo atualizado."
    );
  }

  static async decryptInvite(
    invite: SyncChainInvite,
    password: string
  ): Promise<{ chainSaltHex?: string; chainFingerprint: string }> {
    if (invite.version === 3) {
      return HybridChainAuth.decryptInvitePayload(
        invite.encryptedPayloadHex,
        password,
        invite.topic
      );
    }
    return { chainFingerprint: invite.chainFingerprint };
  }

  async sealEnvelope(body: PubSubMessageBody): Promise<SecurePubSubEnvelope> {
    if (!this.auth || !this.chainFingerprint) {
      throw new Error("Sincronização não autenticada.");
    }
    const timestamp = Date.now();
    const nonce = randomNonceHex();
    const plaintext = UTF8_ENCODER.encode(JSON.stringify(body));
    const { iv, ciphertext } = await this.auth.encryptEnvelopePayload(plaintext);
    const ivB64 = toBase64(iv);
    const ciphertextB64 = toBase64(ciphertext);
    const sigPayload = buildEnvelopeSigPayload(
      this.chainFingerprint,
      timestamp,
      nonce,
      ivB64,
      ciphertextB64
    );
    const sig = await this.auth.signPayload(sigPayload);
    return {
      v: 1,
      chainFingerprint: this.chainFingerprint,
      timestamp,
      nonce,
      ivB64,
      ciphertextB64,
      signature: serializeSignature(sig),
    };
  }

  async openEnvelope(envelope: SecurePubSubEnvelope): Promise<PubSubMessageBody | null> {
    if (!this.auth || !this.chainFingerprint) return null;

    if (envelope.v !== 1 || envelope.chainFingerprint !== this.chainFingerprint) {
      this.events.onSecurityRejection?.(
        "Envelope PubSub com fingerprint ou versão incompatível.",
        envelope.chainFingerprint
      );
      return null;
    }

    const now = Date.now();
    if (Math.abs(now - envelope.timestamp) > ENVELOPE_MAX_SKEW_MS) {
      this.events.onSecurityRejection?.(
        "Envelope PubSub fora da janela de tempo permitida.",
        envelope.chainFingerprint
      );
      return null;
    }

    for (const [seen, seenAt] of this.seenNonces.entries()) {
      if (now - seenAt > NONCE_TTL_MS) {
        this.seenNonces.delete(seen);
      }
    }
    if (this.seenNonces.has(envelope.nonce)) {
      this.events.onSecurityRejection?.(
        "Envelope PubSub com nonce repetido (replay).",
        envelope.chainFingerprint
      );
      return null;
    }

    try {
      const sigPayload = buildEnvelopeSigPayload(
        envelope.chainFingerprint,
        envelope.timestamp,
        envelope.nonce,
        envelope.ivB64,
        envelope.ciphertextB64
      );
      const sig = deserializeSignature(envelope.signature);
      const valid = await this.auth.verifyPayload(sigPayload, sig);
      if (!valid) {
        this.events.onSecurityRejection?.(
          "Envelope PubSub com assinatura híbrida inválida.",
          envelope.chainFingerprint
        );
        return null;
      }

      const plaintext = await this.auth.decryptEnvelopePayload(
        fromBase64(envelope.ivB64),
        fromBase64(envelope.ciphertextB64)
      );
      this.seenNonces.set(envelope.nonce, now);
      return JSON.parse(UTF8_DECODER.decode(plaintext)) as PubSubMessageBody;
    } catch {
      this.events.onSecurityRejection?.(
        "Falha ao decifrar ou validar envelope PubSub.",
        envelope.chainFingerprint
      );
      return null;
    }
  }

  private async publishSecureMessage(body: PubSubMessageBody): Promise<void> {
    const envelope = await this.sealEnvelope(body);
    await this.transport.publishEnvelope(envelope);
  }

  private async handleIncomingEnvelope(envelope: SecurePubSubEnvelope): Promise<void> {
    const body = await this.openEnvelope(envelope);
    if (!body || !this.config) return;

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
        if (body.targetIpns) {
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
      return null;
    }

    const rootBytes = await this.transport.fetchBlock(remoteCid);
    const verification = await verifyRepoRootBytes(rootBytes, this.auth);
    if (!verification.ok || !verification.root) {
      const reason = verification.reason ?? "Assinatura inválida.";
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

    let remoteHasNewRefs = false;
    for (const [refName, remoteSha] of Object.entries(remoteRefs)) {
      const localSha = localRefs[refName];
      if (!localSha) {
        remoteHasNewRefs = true;
        break;
      }
      if (localSha !== remoteSha) {
        const alreadyHave = await objects.isAncestor(remoteSha, localSha);
        if (!alreadyHave) {
          remoteHasNewRefs = true;
          break;
        }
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
          if (!rp) return true;
          return (lp.removedAt ?? 0) > (rp.removedAt ?? 0);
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
      return null;
    }

    const knownCids = localCid
      ? await bridge.collectReachableCids(CID.parse(localCid))
      : undefined;
    const blocksFetched = await this.transport.fetchDag(remoteCid, knownCids);
    const importResult = await this.engine.applyImportedRoot(remoteCidStr, blocksFetched);

    if (senderMeta?.senderIpns) {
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
    if (!this.config || !this.auth) return;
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
    if (!this.config || !this.auth) return;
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

        await this.events.onFileSyncApplied?.({
          filePath: resp.filePath,
          branchName: resp.branchName,
          branchCid: resp.branchCid,
          senderIpns: resp.senderIpns,
          deviceName: resp.deviceName,
          blocksFetched,
        });
      })
      .catch(() => {
        // erro transitório de peer ao baixar delta da branch
      });
  }

  private enqueueRemoteCid(
    remoteRootCid: string,
    senderMeta?: { senderIpns?: string; deviceName?: string },
    attempt = 0
  ): void {
    this.processingQueue = this.processingQueue
      .then(async () => {
        await this.syncFromRemoteCid(remoteRootCid, senderMeta);
      })
      .catch(() => {
        if (attempt < RETRY_DELAYS_MS.length && this.transport.getStatus() === "connected") {
          const delay = RETRY_DELAYS_MS[attempt];
          const timer = globalThis.setTimeout(() => {
            this.retryTimers.delete(timer);
            if (this.transport.getStatus() === "connected") {
              this.enqueueRemoteCid(remoteRootCid, senderMeta, attempt + 1);
            }
          }, delay) as unknown as number;
          this.retryTimers.add(timer);
        }
      });
  }
}
