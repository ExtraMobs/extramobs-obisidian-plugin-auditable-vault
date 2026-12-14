import type { CID } from "multiformats/cid";

export type SyncTransportStatus = "disconnected" | "connecting" | "connected" | "error";

export interface SyncAnnouncement {
  topic: string;
  rootCid: string;
  senderIpns: string;
  deviceName: string;
  timestamp: number;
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
  relayMultiaddrs?: string[];
  bootstrapPeers?: SyncPeerEndpoint[];
  nodePrivateKeyBase64?: string;
  disableDiscovery?: boolean;
}

export type SyncAnnouncementListener = (announcement: SyncAnnouncement) => void;
export type SyncPeerSubscribedListener = (peerId: string) => void;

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
  onAnnouncement(listener: SyncAnnouncementListener): () => void;
  onPeerSubscribed(listener: SyncPeerSubscribedListener): () => void;
  fetchBlock(cid: CID): Promise<Uint8Array>;
  fetchDag(rootCid: CID, stopAtCids?: Set<string>): Promise<number>;
}
