import type { CID } from "multiformats/cid";
import type { IWireCipher } from "../crypto/block-transform";

export type SyncTransportStatus = "disconnected" | "connecting" | "connected" | "error";

export interface SerializedHybridSignature {
  alg: string;
  ed25519PubKeyB64: string;
  mlDsaPubKeyB64: string;
  ed25519SigB64: string;
  mlDsaSigB64: string;
}

export interface SecurePubSubEnvelope {
  v: 1;
  chainFingerprint: string;
  timestamp: number;
  nonce: string;
  ivB64: string;
  ciphertextB64: string;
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
  /** Obrigatório: todo tráfego de blocos entre peers é cifrado; não existe modo em texto claro. */
  wireCipher: IWireCipher;
}

export type SyncEnvelopeListener = (envelope: SecurePubSubEnvelope) => void;
export type SyncPeerSubscribedListener = (peerId: string) => void;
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
  publishEnvelope(envelope: SecurePubSubEnvelope): Promise<void>;
  onEnvelope(listener: SyncEnvelopeListener): () => void;
  onPeerSubscribed(listener: SyncPeerSubscribedListener): () => void;
  publishChainRootPointer?(rootCid: string): Promise<void>;
  onRemoteRootDiscovered?(listener: SyncRootDiscoveredListener): () => void;
  fetchBlock(cid: CID): Promise<Uint8Array>;
  fetchDag(rootCid: CID, stopAtCids?: Set<string>): Promise<number>;
  /** Pedaço de mídia por CID, conferido pelo hash; `null` se nenhum peer da cadeia tiver. */
  fetchMediaBlock?(cid: CID): Promise<Uint8Array | null>;
}
