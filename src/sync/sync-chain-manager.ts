import { CID } from "multiformats/cid";
import {
  HybridChainAuth,
  type RepoRootHybridSignature,
  type SerializedChainCredentials,
} from "../crypto/chain-auth";
import type { DiskGitEngine } from "../git/disk-git-engine";
import type { ImportCarResult } from "../ipld/ipld-repo-bridge";
import {
  repoRootRefsToShaMap,
  verifyRepoRootBytes,
  type RepoRootPeer,
} from "../ipld/repo-root";
import type {
  ISyncTransport,
  SerializedHybridSignature,
  SyncAnnouncement,
  SyncNetworkStats,
  SyncPeerEndpoint,
  SyncRequestMessage,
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

export interface SyncChainEvents {
  onStatusChange?: (status: SyncTransportStatus) => void;
  onSyncApplied?: (event: SyncAppliedEvent) => Promise<void> | void;
  onSecurityRejection?: (reason: string, rootCid: string) => void;
}

const INVITE_PREFIX = "extramobs-sync://";
const ALT_INVITE_PREFIX = "extramobs://";
const UTF8_ENCODER = new TextEncoder();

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

function buildSyncRequestPayload(
  chainFingerprint: string,
  senderIpns: string,
  timestamp: number,
  nonce: string
): Uint8Array {
  return UTF8_ENCODER.encode(`sync_request|${chainFingerprint}|${senderIpns}|${timestamp}|${nonce}`);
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
 * Fachada de alto nível da Sync Chain (estilo Brave):
 * orquestra autenticação híbrida (`Ed25519 + ML-DSA-65`), transporte P2P (`ISyncTransport`),
 * verificação anti-injeção no GossipSub, download delta e merge seguro no `DiskGitEngine`.
 */
export class SyncChainManager {
  private auth: HybridChainAuth | null = null;
  private chainFingerprint: string | null = null;
  private config: SyncChainConfig | null = null;
  private unsubscribeAnnouncement: (() => void) | null = null;
  private unsubscribeSyncRequest: (() => void) | null = null;
  private unsubscribePeerSub: (() => void) | null = null;
  private unsubscribeRootDiscovered: (() => void) | null = null;
  private processingQueue: Promise<void> = Promise.resolve();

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
    bridge.registerPeer({
      ipnsKey: config.deviceIpns,
      deviceName: config.deviceName || "Obsidian",
      addedAt: Date.now(),
    });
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

      this.unsubscribeAnnouncement?.();
      this.unsubscribeAnnouncement = this.transport.onAnnouncement((ann) => {
        this.enqueueAnnouncement(ann);
      });

      this.unsubscribeSyncRequest?.();
      this.unsubscribeSyncRequest = this.transport.onSyncRequest((req) => {
        void this.handleSyncRequest(req);
      });

      this.unsubscribePeerSub?.();
      this.unsubscribePeerSub = this.transport.onPeerSubscribed(() => {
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
    this.unsubscribeAnnouncement?.();
    this.unsubscribeAnnouncement = null;
    this.unsubscribeSyncRequest?.();
    this.unsubscribeSyncRequest = null;
    this.unsubscribePeerSub?.();
    this.unsubscribePeerSub = null;
    this.unsubscribeRootDiscovered?.();
    this.unsubscribeRootDiscovered = null;
    await this.transport.stop();
    this.auth = null;
    this.chainFingerprint = null;
    this.engine.getIpldBridge().setAuth(null);
    this.events.onStatusChange?.("disconnected");
  }

  async publishCurrentRoot(): Promise<string | null> {
    if (!this.config || this.transport.getStatus() !== "connected") return null;
    const bridge = this.engine.getIpldBridge();
    const rootCid = await bridge.syncRoot();
    const rootStr = rootCid.toString();

    await this.transport.publishAnnouncement({
      topic: this.config.topic,
      rootCid: rootStr,
      senderIpns: this.config.deviceIpns,
      deviceName: this.config.deviceName || "Obsidian",
      timestamp: Date.now(),
    });
    void this.transport.publishChainRootPointer?.(rootStr).catch(() => {});

    return rootStr;
  }

  async requestLatestRoot(): Promise<void> {
    if (
      !this.config ||
      !this.auth ||
      !this.chainFingerprint ||
      this.transport.getStatus() !== "connected"
    ) {
      return;
    }

    const timestamp = Date.now();
    const nonce = randomNonceHex();
    const payload = buildSyncRequestPayload(
      this.chainFingerprint,
      this.config.deviceIpns,
      timestamp,
      nonce
    );
    const sig = await this.auth.signPayload(payload);

    await this.transport.publishSyncRequest({
      type: "sync_request",
      chainFingerprint: this.chainFingerprint,
      senderIpns: this.config.deviceIpns,
      deviceName: this.config.deviceName || "Obsidian",
      timestamp,
      nonce,
      signature: serializeSignature(sig),
    });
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

  /**
   * Recebe um CID remoto (via GossipSub ou comando manual), baixa somente o bloco `RepoRoot`,
   * valida a assinatura híbrida `Ed25519 + ML-DSA-65` e só então baixa o delta do grafo e faz merge.
   */
  async syncFromRemoteCid(
    remoteCidString: string,
    senderMeta?: { senderIpns?: string; deviceName?: string }
  ): Promise<SyncAppliedEvent | null> {
    if (!this.auth) {
      throw new Error("Sincronização não autenticada.");
    }

    const remoteCid = CID.parse(remoteCidString.trim());
    const localCid = await this.engine.getRootCidString();
    if (localCid && localCid === remoteCid.toString()) {
      return null;
    }

    const rootBytes = await this.transport.fetchBlock(remoteCid);
    const verification = await verifyRepoRootBytes(rootBytes, this.auth);
    if (!verification.ok || !verification.root) {
      const reason = verification.reason ?? "Assinatura inválida.";
      this.events.onSecurityRejection?.(reason, remoteCid.toString());
      return null;
    }

    const bridge = this.engine.getIpldBridge();
    const knownCids = localCid
      ? await bridge.collectReachableCids(CID.parse(localCid))
      : undefined;
    const blocksFetched = await this.transport.fetchDag(remoteCid, knownCids);
    const importResult = await this.engine.applyImportedRoot(remoteCid.toString(), blocksFetched);

    if (senderMeta?.senderIpns) {
      bridge.registerPeer({
        ipnsKey: senderMeta.senderIpns,
        deviceName: senderMeta.deviceName || senderMeta.senderIpns.slice(0, 12),
        addedAt: Date.now(),
      });
      await bridge.syncRoot();
    }

    const event: SyncAppliedEvent = {
      remoteRootCid: remoteCid.toString(),
      senderIpns: senderMeta?.senderIpns ?? "",
      deviceName: senderMeta?.deviceName ?? "Dispositivo remoto",
      blocksFetched,
      importResult,
    };

    await this.events.onSyncApplied?.(event);

    // Convergência bidirecional sem ping-pong:
    // Se o RepoRoot remoto ainda não conhecia este dispositivo ou alguma ref local nossa,
    // re-publicamos o RepoRoot mesclado de volta para que o outro aparelho também receba nossas notas e nome.
    if (this.config && this.transport.getStatus() === "connected") {
      const remoteHasUs = (verification.root.peers ?? []).some(
        (p) => p.ipnsKey === this.config!.deviceIpns
      );
      const remoteRefs = repoRootRefsToShaMap(verification.root);
      const localRefs = await bridge.listHeadRefs();
      const hasLocalDiff =
        !remoteHasUs ||
        Object.keys(localRefs).some((refName) => remoteRefs[refName] !== localRefs[refName]);
      if (hasLocalDiff) {
        void this.publishCurrentRoot().catch(() => {});
      }
    }

    return event;
  }

  private async handleSyncRequest(req: SyncRequestMessage): Promise<void> {
    if (!this.auth || !this.chainFingerprint || !this.config) return;
    if (req.senderIpns === this.config.deviceIpns) return;

    if (req.chainFingerprint !== this.chainFingerprint) {
      this.events.onSecurityRejection?.(
        "Solicitação SYNC_REQUEST com fingerprint incompatível.",
        req.chainFingerprint
      );
      return;
    }

    try {
      const payload = buildSyncRequestPayload(
        req.chainFingerprint,
        req.senderIpns,
        req.timestamp,
        req.nonce
      );
      const sig = deserializeSignature(req.signature);
      const valid = await this.auth.verifyPayload(payload, sig);
      if (!valid) {
        this.events.onSecurityRejection?.(
          "Solicitação SYNC_REQUEST com assinatura híbrida inválida.",
          req.chainFingerprint
        );
        return;
      }

      await this.publishCurrentRoot();
    } catch {
      this.events.onSecurityRejection?.(
        "Solicitação SYNC_REQUEST malformada.",
        req.chainFingerprint
      );
    }
  }

  private enqueueRemoteCid(remoteRootCid: string): void {
    this.processingQueue = this.processingQueue
      .then(async () => {
        await this.syncFromRemoteCid(remoteRootCid);
      })
      .catch(() => {
        // evita travar a fila por erro transitório de peer
      });
  }

  private enqueueAnnouncement(ann: SyncAnnouncement): void {
    if (this.config && ann.senderIpns === this.config.deviceIpns) {
      return;
    }

    this.processingQueue = this.processingQueue
      .then(async () => {
        await this.syncFromRemoteCid(ann.rootCid, {
          senderIpns: ann.senderIpns,
          deviceName: ann.deviceName,
        });
      })
      .catch(() => {
        // evita travar a fila por erro transitório de peer
      });
  }
}
