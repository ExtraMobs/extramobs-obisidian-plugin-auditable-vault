import type { CID } from "multiformats/cid";

export type SyncTransportStatus = "disconnected" | "connecting" | "connected" | "error";

export interface SyncAnnouncement {
  topic: string;
  rootCid: string;
  senderIpns: string;
  deviceName: string;
  timestamp: number;
}

export interface SerializedHybridSignature {
  alg: string;
  ed25519PubKeyB64: string;
  mlDsaPubKeyB64: string;
  ed25519SigB64: string;
  mlDsaSigB64: string;
}

export interface SyncRequestMessage {
  type: "sync_request";
  chainFingerprint: string;
  senderIpns: string;
  deviceName: string;
  timestamp: number;
  nonce: string;
  signature: SerializedHybridSignature;
}

export interface SyncPeerEndpoint {
  peerId?: string;
  multiaddrs?: string[];
}

export interface SyncNetworkStats {
  connectedPeers: number;
  channelSubscribers: number;
  listenMultiaddrs: string[];
}

export interface SyncTransportStartConfig {
  topic: string;
  chainFingerprint?: string;
  chainEd25519Seed?: Uint8Array;
  relayMultiaddrs?: string[];
  bootstrapPeers?: SyncPeerEndpoint[];
  nodePrivateKeyBase64?: string;
  disableDiscovery?: boolean;
}

export type SyncAnnouncementListener = (announcement: SyncAnnouncement) => void;
export type SyncPeerSubscribedListener = (peerId: string) => void;
export type SyncRequestListener = (request: SyncRequestMessage) => void;
export type SyncRootDiscoveredListener = (rootCid: string) => void;

/**
 * Contrato agnóstico de transporte de rede para a Sync Chain.
 * Abstrai completamente Helia, libp2p e GossipSub das camadas superiores.
 */
export interface ISyncTransport {
  start(config: SyncTransportStartConfig): Promise<void>;
  stop(): Promise<void>;
  getStatus(): SyncTransportStatus;
  getPeerId(): string | null;
  getMultiaddrs(): string[];
  getNetworkStats(): SyncNetworkStats;
  dialPeer(peerId?: string | null, multiaddrs?: string[]): Promise<boolean>;
  publishAnnouncement(announcement: SyncAnnouncement): Promise<void>;
  publishSyncRequest(request: SyncRequestMessage): Promise<void>;
  onAnnouncement(listener: SyncAnnouncementListener): () => void;
  onSyncRequest(listener: SyncRequestListener): () => void;
  onPeerSubscribed(listener: SyncPeerSubscribedListener): () => void;
  publishChainRootPointer?(rootCid: string): Promise<void>;
  onRemoteRootDiscovered?(listener: SyncRootDiscoveredListener): () => void;
  fetchBlock(cid: CID): Promise<Uint8Array>;
  fetchDag(rootCid: CID, stopAtCids?: Set<string>): Promise<number>;
}
