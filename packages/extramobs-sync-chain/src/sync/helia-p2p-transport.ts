import { gossipsub } from "@libp2p/gossipsub";
import { libp2pDefaults } from "@helia/libp2p";
import {
  generateKeyPair,
  privateKeyFromProtobuf,
  privateKeyToProtobuf,
} from "@libp2p/crypto/keys";
import { peerIdFromString } from "@libp2p/peer-id";
import { multiaddr } from "@multiformats/multiaddr";
import { createHelia } from "helia";
import { CID } from "multiformats/cid";
import { trimOldest } from "../core/bounded";
import * as rawCodec from "multiformats/codecs/raw";
import { sha256 } from "multiformats/hashes/sha2";
import { fromBase64, toBase64, UTF8_DECODER, UTF8_ENCODER } from "../core/encoding";
import type { IWireCipher } from "../crypto/block-transform";
import type { IDagBlockstore } from "../ipld/dag-blockstore";
import {
  DelegatedIpnsDiscovery,
  expandDialCandidates,
  normalizePeerIdString,
} from "./helia-routing";
import {
  fetchBlockDirect,
  fetchDagViaCar,
  fetchMediaBlockDirect,
  type IMediaBlockProvider,
  registerDirectBlockProtocols,
  unregisterDirectBlockProtocols,
} from "./helia-rpc";
import type {
  ISyncTransport,
  SecurePubSubEnvelope,
  SyncEnvelopeListener,
  SyncNetworkStats,
  SyncPeerSubscribedListener,
  SyncRootDiscoveredListener,
  SyncTransportStartConfig,
  SyncTransportStatus,
} from "./sync-transport";

const DISCOVERY_INTERVAL_MS = 20_000;
const MAX_CACHED_PEERS = 100;

function createClosedHeliaBlockstore() {
  return {
    async open(): Promise<void> {},
    async close(): Promise<void> {},
    async has(): Promise<boolean> {
      return false;
    },
    async *get(): AsyncGenerator<Uint8Array> {
      throw new Error("Bitswap público desativado em cadeias cifradas.");
    },
    async put(key: CID): Promise<CID> {
      return key;
    },
    async delete(): Promise<void> {},
    async *putMany(
      source: AsyncIterable<{ cid: CID }> | Iterable<{ cid: CID }>
    ): AsyncGenerator<CID> {
      for await (const entry of source) {
        yield entry.cid;
      }
    },
    async *getMany(): AsyncGenerator<never> {},
    async *deleteMany(source: AsyncIterable<CID> | Iterable<CID>): AsyncGenerator<CID> {
      for await (const cid of source) {
        yield cid;
      }
    },
    async *getAll(): AsyncGenerator<never> {},
  };
}

function topicChannel(topic: string, chainFingerprint?: string): string {
  const clean = topic.trim();
  return chainFingerprint
    ? `/extramobs/sync/${clean}/${chainFingerprint.slice(0, 16)}`
    : `/extramobs/sync/${clean}`;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => globalThis.setTimeout(resolve, ms));
}

/**
 * Gera uma chave privada Ed25519 persistente para manter o `PeerId` do nó fixo entre reinícios,
 * equivalente ao `Identity.PrivKey` do Kubo daemon.
 */
export async function generateNodePrivateKeyBase64(): Promise<string> {
  const key = await generateKeyPair("Ed25519");
  return toBase64(privateKeyToProtobuf(key));
}

/**
 * Implementação de `ISyncTransport` encapsulando Helia (`libp2p` + `GossipSub` + `Bitswap`)
 * sobre um `IDagBlockstore`, compondo `DelegatedIpnsDiscovery` e `helia-rpc`.
 */
export class HeliaP2pTransport implements ISyncTransport {
  private helia: Awaited<ReturnType<typeof createHelia>> | null = null;
  private status: SyncTransportStatus = "disconnected";
  private subscribedTopic: string | null = null;
  private channelCid: CID | null = null;
  private discoveryTimer: number | null = null;
  private warmupTimers: number[] = [];
  private readonly discovery = new DelegatedIpnsDiscovery();
  private readonly discoveredPeers = new Map<string, string[]>();
  private readonly peerDialCooldownUntil = new Map<string, number>();
  private readonly pendingPeerSubTimers = new Map<string, number>();
  private wireCipher: IWireCipher | null = null;
  private chainFingerprint = "";
  private discoveryInFlight = false;
  private readonly envelopeListeners = new Set<SyncEnvelopeListener>();
  private readonly peerSubListeners = new Set<SyncPeerSubscribedListener>();
  private readonly rootDiscoveredListeners = new Set<SyncRootDiscoveredListener>();
  private messageHandler: ((evt: Event) => void) | null = null;
  private subscriptionHandler: ((evt: Event) => void) | null = null;
  private selfUpdateHandler: ((evt: Event) => void) | null = null;

  constructor(
    private readonly blockstore: IDagBlockstore,
    private readonly mediaProvider: IMediaBlockProvider | null = null
  ) {}

  getStatus(): SyncTransportStatus {
    return this.status;
  }

  getPeerId(): string | null {
    return this.helia?.libp2p.peerId.toString() ?? null;
  }

  getMultiaddrs(): string[] {
    if (!this.helia) return [];
    return this.helia.libp2p.getMultiaddrs().map((m) => m.toString());
  }

  getNetworkStats(): SyncNetworkStats {
    if (!this.helia) {
      return { connectedPeers: 0, channelSubscribers: 0, listenMultiaddrs: [] };
    }
    const connectedPeers = this.helia.libp2p.getPeers().length;
    let channelSubscribers = 0;
    if (this.subscribedTopic) {
      try {
        const pubsub = (this.helia.libp2p.services as Record<string, unknown>).pubsub as {
          getSubscribers?: (topic: string) => unknown[];
        };
        channelSubscribers = pubsub.getSubscribers?.(this.subscribedTopic)?.length ?? 0;
      } catch {
        channelSubscribers = 0;
      }
    }
    return {
      connectedPeers,
      channelSubscribers,
      listenMultiaddrs: this.getMultiaddrs(),
    };
  }

  onEnvelope(listener: SyncEnvelopeListener): () => void {
    this.envelopeListeners.add(listener);
    return () => {
      this.envelopeListeners.delete(listener);
    };
  }

  onPeerSubscribed(listener: SyncPeerSubscribedListener): () => void {
    this.peerSubListeners.add(listener);
    return () => {
      this.peerSubListeners.delete(listener);
    };
  }

  onRemoteRootDiscovered(listener: SyncRootDiscoveredListener): () => void {
    this.rootDiscoveredListeners.add(listener);
    return () => {
      this.rootDiscoveredListeners.delete(listener);
    };
  }

  async dialPeer(peerIdStr?: string | null, multiaddrs?: string[]): Promise<boolean> {
    if (!this.helia) return false;
    const ownId = this.getPeerId();
    const targetId = normalizePeerIdString(peerIdStr);
    if (targetId && ownId && targetId === ownId) return false;

    const candidates =
      multiaddrs && multiaddrs.length > 0 ? expandDialCandidates(multiaddrs, targetId) : [];

    if (candidates.length > 0) {
      try {
        await Promise.any(
          candidates.map((candidate) =>
            this.helia!.libp2p.dial(multiaddr(candidate) as never, {
              signal: AbortSignal.timeout(7_000),
            })
          )
        );
        if (targetId) {
          this.peerDialCooldownUntil.delete(targetId);
        }
        return true;
      } catch {
        // todos os candidatos falharam ou expiraram
      }
    }

    if (targetId) {
      try {
        const parsedId = peerIdFromString(targetId);
        await this.helia.libp2p.dial(parsedId as never, {
          signal: AbortSignal.timeout(8_000),
        });
        this.peerDialCooldownUntil.delete(targetId);
        return true;
      } catch {
        this.peerDialCooldownUntil.set(targetId, Date.now() + 45_000);
      }
    }

    return false;
  }

  async start(config: SyncTransportStartConfig): Promise<void> {
    if (this.helia) {
      await this.stop();
    }

    if (!config.wireCipher) {
      throw new Error("HeliaP2pTransport exige wireCipher: não há modo em texto claro.");
    }
    this.status = "connecting";
    this.wireCipher = config.wireCipher;
    this.chainFingerprint = config.chainFingerprint ?? "";
    const channel = topicChannel(config.topic, config.chainFingerprint);

    let createdNode: Awaited<ReturnType<typeof createHelia>> | null = null;
    try {
      const defaults = libp2pDefaults();
      const privateKey = config.nodePrivateKeyBase64
        ? privateKeyFromProtobuf(fromBase64(config.nodePrivateKeyBase64))
        : undefined;

      const heliaNode = createHelia({
        // Blocos só trafegam cifrados pelo RPC próprio; o Bitswap público nunca vê o repositório
        blockstore: createClosedHeliaBlockstore() as never,
        bitswap: {
          runOnLimitedConnections: true,
        },
        libp2p: {
          ...defaults,
          ...(privateKey ? { privateKey } : {}),
          ...(config.disableDiscovery ? { peerDiscovery: [] } : {}),
          services: {
            ...defaults.services,
            pubsub: gossipsub({
              allowPublishToZeroTopicPeers: true,
              emitSelf: false,
              doPX: true,
              runOnLimitedConnection: true,
            }) as never,
          },
        } as never,
      });

      createdNode = heliaNode;
      await heliaNode.start();

      this.helia = heliaNode;
      this.subscribedTopic = channel;

      const channelHash = await sha256.digest(
        UTF8_ENCODER.encode(
          `extramobs-sync-channel:${config.topic.trim()}:${config.chainFingerprint ?? ""}`
        )
      );
      this.channelCid = CID.createV1(rawCodec.code, channelHash);

      if (!config.disableDiscovery) {
        await this.discovery.start(
          config.chainEd25519Seed,
          config.wireCipher,
          this.chainFingerprint
        );
      }

      const pubsub = (heliaNode.libp2p.services as Record<string, unknown>).pubsub as {
        subscribe: (topic: string) => void;
        addEventListener: (name: string, fn: (evt: Event) => void) => void;
        removeEventListener: (name: string, fn: (evt: Event) => void) => void;
      };

      this.messageHandler = (evt: Event) => {
        const detail = (evt as CustomEvent<{ topic?: string; data?: Uint8Array }>).detail;
        if (!detail || detail.topic !== channel || !detail.data) return;
        try {
          const parsed = JSON.parse(UTF8_DECODER.decode(detail.data)) as Record<string, unknown>;
          if (
            parsed.v === 1 &&
            typeof parsed.chainFingerprint === "string" &&
            typeof parsed.timestamp === "number" &&
            typeof parsed.nonce === "string" &&
            typeof parsed.ivB64 === "string" &&
            typeof parsed.ciphertextB64 === "string" &&
            parsed.signature &&
            typeof parsed.signature === "object"
          ) {
            const envelope = parsed as unknown as SecurePubSubEnvelope;
            for (const listener of this.envelopeListeners) {
              listener(envelope);
            }
          }
        } catch {
          // ignore malformed or non-envelope message
        }
      };

      this.subscriptionHandler = (evt: Event) => {
        const detail = (
          evt as CustomEvent<{
            peerId?: { toString: () => string };
            subscriptions?: Array<{ topic: string; subscribe: boolean }>;
          }>
        ).detail;
        if (!detail?.subscriptions) return;
        const subscribedHere = detail.subscriptions.some(
          (sub) => sub.topic === channel && sub.subscribe
        );
        if (subscribedHere && detail.peerId) {
          const remoteId = detail.peerId.toString();
          if (this.pendingPeerSubTimers.has(remoteId)) return;
          // Aguarda 1.5s para o heartbeat do GossipSub concluir o GRAFT do mesh antes do primeiro envio
          const timer = globalThis.setTimeout(() => {
            this.pendingPeerSubTimers.delete(remoteId);
            if (!this.helia || this.status !== "connected") return;
            for (const listener of this.peerSubListeners) {
              listener(remoteId);
            }
          }, 1_500) as unknown as number;
          this.pendingPeerSubTimers.set(remoteId, timer);
        }
      };

      pubsub.subscribe(channel);
      pubsub.addEventListener("message", this.messageHandler);
      pubsub.addEventListener("subscription-change", this.subscriptionHandler);

      await registerDirectBlockProtocols(
        heliaNode,
        this.blockstore,
        { wireCipher: config.wireCipher, chainFingerprint: this.chainFingerprint },
        this.mediaProvider
      );

      if (config.relayMultiaddrs) {
        for (const addr of config.relayMultiaddrs) {
          const clean = addr.trim();
          if (!clean) continue;
          void this.helia.libp2p
            .dial(multiaddr(clean) as never, { signal: AbortSignal.timeout(10_000) })
            .catch(() => {});
        }
      }

      if (config.bootstrapPeers) {
        for (const peer of config.bootstrapPeers) {
          void this.dialPeer(peer.peerId, peer.multiaddrs);
        }
      }

      if (!config.disableDiscovery) {
        this.selfUpdateHandler = () => {
          void this.discovery.publishPresenceIfReady(this.getMultiaddrs());
        };
        heliaNode.libp2p.addEventListener("self:peer:update", this.selfUpdateHandler);

        void this.runChannelDiscovery();
        this.warmupTimers.push(
          globalThis.setTimeout(() => void this.runChannelDiscovery(), 3_000) as unknown as number,
          globalThis.setTimeout(() => void this.runChannelDiscovery(), 9_000) as unknown as number
        );
        this.discoveryTimer = globalThis.setInterval(() => {
          void this.runChannelDiscovery();
        }, DISCOVERY_INTERVAL_MS) as unknown as number;
      }

      this.status = "connected";
    } catch (err) {
      if (createdNode) {
        await createdNode.stop().catch(() => {});
      }
      this.clearTimers();
      this.helia = null;
      this.subscribedTopic = null;
      this.channelCid = null;
      this.messageHandler = null;
      this.subscriptionHandler = null;
      this.status = "error";
      throw err;
    }
  }

  async stop(): Promise<void> {
    this.clearTimers();
    const node = this.helia;
    this.helia = null;

    if (node) {
      try {
        const pubsub = (node.libp2p.services as Record<string, unknown>).pubsub as
          | {
              unsubscribe?: (topic: string) => void;
              removeEventListener?: (name: string, fn: (evt: Event) => void) => void;
            }
          | undefined;

        if (this.subscribedTopic && pubsub?.unsubscribe) {
          pubsub.unsubscribe(this.subscribedTopic);
        }
        if (this.messageHandler && pubsub?.removeEventListener) {
          pubsub.removeEventListener("message", this.messageHandler);
        }
        if (this.subscriptionHandler && pubsub?.removeEventListener) {
          pubsub.removeEventListener("subscription-change", this.subscriptionHandler);
        }
        if (this.selfUpdateHandler) {
          node.libp2p.removeEventListener("self:peer:update", this.selfUpdateHandler);
        }
        await unregisterDirectBlockProtocols(node);
        await node.stop();
      } catch {
        // ignore stop cleanup error
      }
    }

    await this.discovery.stop();
    this.discoveredPeers.clear();
    this.peerDialCooldownUntil.clear();
    this.wireCipher = null;
    this.chainFingerprint = "";
    this.discoveryInFlight = false;
    this.subscribedTopic = null;
    this.channelCid = null;
    this.messageHandler = null;
    this.subscriptionHandler = null;
    this.selfUpdateHandler = null;
    this.status = "disconnected";
  }

  async publishEnvelope(envelope: SecurePubSubEnvelope): Promise<void> {
    if (!this.helia || !this.subscribedTopic) {
      throw new Error("HeliaP2pTransport não conectado.");
    }

    const pubsub = (this.helia.libp2p.services as Record<string, unknown>).pubsub as {
      publish: (topic: string, data: Uint8Array) => Promise<unknown>;
    };
    const payload = UTF8_ENCODER.encode(JSON.stringify(envelope));
    await pubsub.publish(this.subscribedTopic, payload);
  }

  async publishChainRootPointer(rootCid: string): Promise<void> {
    await this.discovery.publishChainRootPointer(rootCid);
  }

  private getDirectPeerCandidates(): string[] {
    if (!this.helia) return [];
    const candidates = new Set<string>(this.discoveredPeers.keys());
    const pubsub = (this.helia.libp2p.services as Record<string, unknown>).pubsub as
      | { getSubscribers?: (topic: string) => Array<{ toString: () => string }> }
      | undefined;
    if (this.subscribedTopic && pubsub?.getSubscribers) {
      for (const sub of pubsub.getSubscribers(this.subscribedTopic)) {
        candidates.add(sub.toString());
      }
    }
    const ownId = this.getPeerId();
    return Array.from(candidates).filter((id) => Boolean(id) && id !== ownId);
  }

  async fetchBlock(cid: CID): Promise<Uint8Array> {
    if (!this.helia || !this.wireCipher) {
      return this.blockstore.get(cid);
    }

    const rpcOptions = { wireCipher: this.wireCipher, chainFingerprint: this.chainFingerprint };
    for (let attempt = 0; attempt < 2; attempt++) {
      const direct = await fetchBlockDirect(
        this.helia,
        this.blockstore,
        this.getDirectPeerCandidates(),
        cid,
        rpcOptions
      );
      if (direct) {
        return direct;
      }
      if (attempt === 0) {
        await sleep(1_200);
      }
    }

    throw new Error("Falha ao buscar bloco cifrado dos peers da cadeia.");
  }

  async fetchMediaBlock(cid: CID): Promise<Uint8Array | null> {
    if (!this.helia || !this.wireCipher) return null;
    return fetchMediaBlockDirect(this.helia, this.getDirectPeerCandidates(), cid, {
      wireCipher: this.wireCipher,
      chainFingerprint: this.chainFingerprint,
    });
  }

  async fetchDag(rootCid: CID, stopAtCids?: Set<string>): Promise<number> {
    if (this.helia && this.wireCipher) {
      const viaCar = await fetchDagViaCar(
        this.helia,
        this.blockstore,
        this.getDirectPeerCandidates(),
        rootCid,
        stopAtCids,
        { wireCipher: this.wireCipher, chainFingerprint: this.chainFingerprint }
      );
      if (viaCar !== null) {
        return viaCar;
      }
    }

    const queue: CID[] = [rootCid];
    const visited = new Set<string>();
    let fetchedCount = 0;

    while (queue.length > 0) {
      const cid = queue.shift()!;
      const key = cid.toString();
      if (visited.has(key) || stopAtCids?.has(key)) continue;
      visited.add(key);

      const existed = await this.blockstore.has(cid);
      const bytes = existed ? await this.blockstore.get(cid) : await this.fetchBlock(cid);
      if (!existed) {
        fetchedCount++;
      }

      for (const child of this.blockstore.extractLinks(cid, bytes)) {
        const childKey = child.toString();
        if (!visited.has(childKey) && !stopAtCids?.has(childKey)) {
          queue.push(child);
        }
      }
    }

    return fetchedCount;
  }

  private async runChannelDiscovery(): Promise<void> {
    if (!this.helia || !this.channelCid || this.discoveryInFlight) return;
    this.discoveryInFlight = true;
    try {
      await this.discovery.runDiscoveryRound({
        node: this.helia,
        channelCid: this.channelCid,
        ownId: this.getPeerId(),
        listenMultiaddrs: this.getMultiaddrs(),
        discoveredPeers: this.discoveredPeers,
        peerDialCooldownUntil: this.peerDialCooldownUntil,
        dialPeer: (peerId, addrs) => this.dialPeer(peerId, addrs),
        onRemoteRootDiscovered: (remoteCid) => {
          for (const listener of this.rootDiscoveredListeners) {
            listener(remoteCid);
          }
        },
      });
      trimOldest(this.discoveredPeers, MAX_CACHED_PEERS);
      trimOldest(this.peerDialCooldownUntil, MAX_CACHED_PEERS);
    } finally {
      this.discoveryInFlight = false;
    }
  }

  private clearTimers(): void {
    if (this.discoveryTimer !== null) {
      globalThis.clearInterval(this.discoveryTimer);
      this.discoveryTimer = null;
    }
    for (const timer of this.warmupTimers) {
      globalThis.clearTimeout(timer);
    }
    this.warmupTimers = [];
    for (const timer of this.pendingPeerSubTimers.values()) {
      globalThis.clearTimeout(timer);
    }
    this.pendingPeerSubTimers.clear();
  }
}
