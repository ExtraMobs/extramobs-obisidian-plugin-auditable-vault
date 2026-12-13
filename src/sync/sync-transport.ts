import type { CID } from "multiformats/cid";

export type SyncTransportStatus = "disconnected" | "connecting" | "connected" | "error";

export interface SyncAnnouncement {
  topic: string;
  rootCid: string;
  senderIpns: string;
  deviceName: string;
  timestamp: number;
}

export interface SyncTransportStartConfig {
  topic: string;
  relayMultiaddrs?: string[];
  disableDiscovery?: boolean;
}

export type SyncAnnouncementListener = (announcement: SyncAnnouncement) => void;

/**
 * Contrato agnóstico de transporte de rede para a Sync Chain.
 * Abstrai completamente Helia, libp2p e GossipSub das camadas superiores.
 */
export interface ISyncTransport {
  start(config: SyncTransportStartConfig): Promise<void>;
  stop(): Promise<void>;
  getStatus(): SyncTransportStatus;
  getPeerId(): string | null;
  publishAnnouncement(announcement: SyncAnnouncement): Promise<void>;
  onAnnouncement(listener: SyncAnnouncementListener): () => void;
  fetchBlock(cid: CID): Promise<Uint8Array>;
  fetchDag(rootCid: CID, stopAtCids?: Set<string>): Promise<number>;
}
