import { CID } from "multiformats/cid";
import { HybridChainAuth, type SerializedChainCredentials } from "../crypto/chain-auth";
import type { DiskGitEngine } from "../git/disk-git-engine";
import type { ImportCarResult } from "../ipld/ipld-repo-bridge";
import { verifyRepoRootBytes, type RepoRootPeer } from "../ipld/repo-root";
import type {
  ISyncTransport,
  SyncAnnouncement,
  SyncNetworkStats,
  SyncPeerEndpoint,
  SyncTransportStatus,
} from "./sync-transport";

export interface SyncChainInvite {
  version: 1;
  topic: string;
  ipnsKey: string;
  deviceName: string;
  rootCid: string | null;
  relayMultiaddrs: string[];
  peerId?: string | null;
  multiaddrs?: string[];
}

export interface SyncChainConfig {
  topic: string;
  deviceIpns: string;
  deviceName: string;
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
const UTF8_ENCODER = new TextEncoder();
const UTF8_DECODER = new TextDecoder("utf-8");

function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function fromBase64Url(str: string): Uint8Array {
  const padded = str.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((str.length + 3) % 4);
  const binary = atob(padded);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

/**
 * Fachada de alto nível da Sync Chain (estilo Brave):
 * orquestra autenticação híbrida (`Ed25519 + ML-DSA-65`), transporte P2P (`ISyncTransport`),
 * verificação anti-injeção no GossipSub, download delta e merge seguro no `DiskGitEngine`.
 */
export class SyncChainManager {
  private auth: HybridChainAuth | null = null;
  private config: SyncChainConfig | null = null;
  private unsubscribeAnnouncement: (() => void) | null = null;
  private unsubscribePeerSub: (() => void) | null = null;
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

  async connect(
    config: SyncChainConfig,
    authInput: { password?: string; savedCredentials?: SerializedChainCredentials | null }
  ): Promise<SerializedChainCredentials> {
    const cleanTopic = config.topic.trim();
    if (!cleanTopic) {
      throw new Error("Informe o nome do canal de sincronização.");
    }

    let auth: HybridChainAuth;
    if (authInput.savedCredentials) {
      auth = HybridChainAuth.fromSerializedCredentials(authInput.savedCredentials);
    } else if (authInput.password) {
      auth = await HybridChainAuth.fromPassword(authInput.password, cleanTopic);
    } else {
      throw new Error("Informe a senha da cadeia para conectar.");
    }

    this.auth = auth;
    this.config = {
      ...config,
      topic: cleanTopic,
    };

    const bridge = this.engine.getIpldBridge();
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
        relayMultiaddrs: config.relayMultiaddrs,
        bootstrapPeers: config.knownPeerEndpoints,
        nodePrivateKeyBase64: config.nodePrivateKeyBase64,
      });

      this.unsubscribeAnnouncement?.();
      this.unsubscribeAnnouncement = this.transport.onAnnouncement((ann) => {
        this.enqueueAnnouncement(ann);
      });

      this.unsubscribePeerSub?.();
      this.unsubscribePeerSub = this.transport.onPeerSubscribed(() => {
        void this.publishCurrentRoot().catch(() => {});
      });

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
    this.unsubscribePeerSub?.();
    this.unsubscribePeerSub = null;
    await this.transport.stop();
    this.auth = null;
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

    return rootStr;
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
    if (!this.config) {
      throw new Error("Configure o nome do canal antes de gerar um convite.");
    }
    const rootCid = await this.engine.getRootCidString();
    const invite: SyncChainInvite = {
      version: 1,
      topic: this.config.topic,
      ipnsKey: this.config.deviceIpns,
      deviceName: this.config.deviceName || "Obsidian",
      rootCid,
      relayMultiaddrs: this.config.relayMultiaddrs ?? [],
      peerId: this.transport.getPeerId(),
      multiaddrs: this.transport.getMultiaddrs(),
    };
    const encoded = toBase64Url(UTF8_ENCODER.encode(JSON.stringify(invite)));
    return `${INVITE_PREFIX}${encoded}`;
  }

  static parseInviteCode(raw: string): SyncChainInvite {
    const trimmed = raw.trim();
    const payload = trimmed.startsWith(INVITE_PREFIX)
      ? trimmed.slice(INVITE_PREFIX.length)
      : trimmed;
    const decoded = JSON.parse(UTF8_DECODER.decode(fromBase64Url(payload))) as Partial<SyncChainInvite>;
    if (
      !decoded ||
      decoded.version !== 1 ||
      typeof decoded.topic !== "string" ||
      typeof decoded.ipnsKey !== "string" ||
      typeof decoded.deviceName !== "string"
    ) {
      throw new Error("Código de convite da cadeia de sincronização inválido.");
    }
    return {
      version: 1,
      topic: decoded.topic,
      ipnsKey: decoded.ipnsKey,
      deviceName: decoded.deviceName,
      rootCid: typeof decoded.rootCid === "string" ? decoded.rootCid : null,
      relayMultiaddrs: Array.isArray(decoded.relayMultiaddrs) ? decoded.relayMultiaddrs : [],
      peerId: typeof decoded.peerId === "string" ? decoded.peerId : null,
      multiaddrs: Array.isArray(decoded.multiaddrs)
        ? decoded.multiaddrs.filter((m): m is string => typeof m === "string")
        : [],
    };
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
    return event;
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
