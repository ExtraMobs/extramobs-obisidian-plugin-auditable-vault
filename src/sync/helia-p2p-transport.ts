import { gossipsub } from "@chainsafe/libp2p-gossipsub";
import { libp2pDefaults } from "@helia/libp2p";
import * as dagCbor from "@ipld/dag-cbor";
import { generateKeyPair, privateKeyFromProtobuf, privateKeyToProtobuf } from "@libp2p/crypto/keys";
import { peerIdFromString } from "@libp2p/peer-id";
import { multiaddr } from "@multiformats/multiaddr";
import { createHelia } from "helia";
import { CID } from "multiformats/cid";
import * as rawCodec from "multiformats/codecs/raw";
import { sha256 } from "multiformats/hashes/sha2";
import { DAG_CBOR_CODEC, extractGitObjectLinks, GIT_RAW_CODEC } from "../ipld/git-cid";
import type { GitIpldBlockstore } from "../ipld/git-ipld-blockstore";
import type {
  ISyncTransport,
  SyncAnnouncement,
  SyncAnnouncementListener,
  SyncNetworkStats,
  SyncPeerSubscribedListener,
  SyncTransportStartConfig,
  SyncTransportStatus,
} from "./sync-transport";

const UTF8_ENCODER = new TextEncoder();
const UTF8_DECODER = new TextDecoder("utf-8");
const DISCOVERY_INTERVAL_MS = 35_000;

function topicChannel(topic: string): string {
  return `/extramobs/sync/${topic.trim()}`;
}

function toBase64(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i++) {
    bin += String.fromCharCode(bytes[i]);
  }
  return btoa(bin);
}

function fromBase64(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    out[i] = bin.charCodeAt(i);
  }
  return out;
}

/**
 * Gera uma chave privada Ed25519 persistente para manter o `PeerId` do nó fixo entre reinícios,
 * equivalente ao `Identity.PrivKey` do Kubo daemon.
 */
export async function generateNodePrivateKeyBase64(): Promise<string> {
  const key = await generateKeyPair("Ed25519");
  return toBase64(privateKeyToProtobuf(key));
}

function collectCids(value: unknown, out: CID[]): void {
  if (!value || typeof value !== "object") return;
  const maybeCid = CID.asCID(value);
  if (maybeCid) {
    out.push(maybeCid);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectCids(item, out);
    return;
  }
  if (value instanceof Uint8Array) return;
  for (const prop of Object.values(value as Record<string, unknown>)) {
    collectCids(prop, out);
  }
}

/**
 * Implementação de `ISyncTransport` encapsulando Helia (`libp2p` + `GossipSub` + `Bitswap`)
 * sobre o `GitIpldBlockstore` em disco, com descoberta WAN estilo Kubo:
 * - Identidade `PeerId` persistente
 * - Circuit Relay v2 + WebRTC + DCUtR (P2P direto ou P2P-through-relay fora da LAN)
 * - `routing.provide` + `routing.findProviders` por CID determinístico do canal
 * - Re-anúncio automático no GossipSub quando outro aparelho entra no canal (`subscription-change`)
 */
export class HeliaP2pTransport implements ISyncTransport {
  private helia: Awaited<ReturnType<typeof createHelia>> | null = null;
  private status: SyncTransportStatus = "disconnected";
  private subscribedTopic: string | null = null;
  private channelCid: CID | null = null;
  private discoveryTimer: number | null = null;
  private readonly listeners = new Set<SyncAnnouncementListener>();
  private readonly peerSubListeners = new Set<SyncPeerSubscribedListener>();
  private messageHandler: ((evt: Event) => void) | null = null;
  private subscriptionHandler: ((evt: Event) => void) | null = null;

  constructor(private readonly blockstore: GitIpldBlockstore) {}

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

  onAnnouncement(listener: SyncAnnouncementListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  onPeerSubscribed(listener: SyncPeerSubscribedListener): () => void {
    this.peerSubListeners.add(listener);
    return () => {
      this.peerSubListeners.delete(listener);
    };
  }

  async dialPeer(peerIdStr?: string | null, multiaddrs?: string[]): Promise<boolean> {
    if (!this.helia) return false;
    const ownId = this.getPeerId();
    if (peerIdStr && ownId && peerIdStr === ownId) return false;

    if (multiaddrs && multiaddrs.length > 0) {
      for (const rawAddr of multiaddrs) {
        const clean = rawAddr.trim();
        if (!clean) continue;
        try {
          await this.helia.libp2p.dial(multiaddr(clean) as never, {
            signal: AbortSignal.timeout(10_000),
          });
          return true;
        } catch {
          // tenta próximo multiaddr (ex.: WebRTC direto vs /p2p-circuit)
        }
      }
    }

    if (peerIdStr) {
      try {
        const parsedId = peerIdFromString(peerIdStr);
        await this.helia.libp2p.dial(parsedId as never, {
          signal: AbortSignal.timeout(12_000),
        });
        return true;
      } catch {
        // peer routing indisponível no momento
      }
    }

    return false;
  }

  async start(config: SyncTransportStartConfig): Promise<void> {
    if (this.helia) {
      await this.stop();
    }

    this.status = "connecting";
    const channel = topicChannel(config.topic);

    let createdNode: Awaited<ReturnType<typeof createHelia>> | null = null;
    try {
      const defaults = libp2pDefaults();
      const privateKey = config.nodePrivateKeyBase64
        ? privateKeyFromProtobuf(fromBase64(config.nodePrivateKeyBase64))
        : undefined;

      const heliaNode = createHelia({
        blockstore: this.blockstore.toHeliaBlockstore() as never,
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
            }) as never,
          },
        } as never,
      });

      createdNode = heliaNode;
      await heliaNode.start();

      this.helia = heliaNode;
      this.subscribedTopic = channel;

      const channelHash = await sha256.digest(
        UTF8_ENCODER.encode(`extramobs-sync-channel:${config.topic.trim()}`)
      );
      this.channelCid = CID.createV1(rawCodec.code, channelHash);

      const pubsub = (heliaNode.libp2p.services as Record<string, unknown>).pubsub as {
        subscribe: (topic: string) => void;
        addEventListener: (name: string, fn: (evt: Event) => void) => void;
        removeEventListener: (name: string, fn: (evt: Event) => void) => void;
      };

      this.messageHandler = (evt: Event) => {
        const detail = (evt as CustomEvent<{ topic?: string; data?: Uint8Array }>).detail;
        if (!detail || detail.topic !== channel || !detail.data) return;
        try {
          const parsed = JSON.parse(UTF8_DECODER.decode(detail.data)) as Partial<SyncAnnouncement>;
          if (
            typeof parsed.rootCid === "string" &&
            typeof parsed.senderIpns === "string" &&
            typeof parsed.deviceName === "string"
          ) {
            const ann: SyncAnnouncement = {
              topic: config.topic,
              rootCid: parsed.rootCid,
              senderIpns: parsed.senderIpns,
              deviceName: parsed.deviceName,
              timestamp: typeof parsed.timestamp === "number" ? parsed.timestamp : Date.now(),
            };
            for (const listener of this.listeners) {
              listener(ann);
            }
          }
        } catch {
          // ignore malformed announcement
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
          for (const listener of this.peerSubListeners) {
            listener(remoteId);
          }
        }
      };

      pubsub.subscribe(channel);
      pubsub.addEventListener("message", this.messageHandler);
      pubsub.addEventListener("subscription-change", this.subscriptionHandler);

      // Conecta em relays opcionais configurados e nos endpoints conhecidos da cadeia (fora da LAN)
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
        void this.runChannelDiscovery();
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
        await node.stop();
      } catch {
        // ignore stop cleanup error
      }
    }

    this.subscribedTopic = null;
    this.channelCid = null;
    this.messageHandler = null;
    this.subscriptionHandler = null;
    this.status = "disconnected";
  }

  async publishAnnouncement(announcement: SyncAnnouncement): Promise<void> {
    if (!this.helia || !this.subscribedTopic) {
      throw new Error("HeliaP2pTransport não conectado.");
    }

    const pubsub = (this.helia.libp2p.services as Record<string, unknown>).pubsub as {
      publish: (topic: string, data: Uint8Array) => Promise<unknown>;
    };
    const payload = UTF8_ENCODER.encode(JSON.stringify(announcement));
    await pubsub.publish(this.subscribedTopic, payload);
  }

  async fetchBlock(cid: CID): Promise<Uint8Array> {
    if (!this.helia) {
      return this.blockstore.get(cid);
    }

    const chunks: Uint8Array[] = [];
    let total = 0;
    for await (const chunk of this.helia.blockstore.get(cid as never, {
      signal: AbortSignal.timeout(15_000),
    })) {
      chunks.push(chunk);
      total += chunk.byteLength;
    }

    const out = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      out.set(chunk, offset);
      offset += chunk.byteLength;
    }
    await this.blockstore.put(cid, out);
    return out;
  }

  async fetchDag(rootCid: CID, stopAtCids?: Set<string>): Promise<number> {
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

      if (cid.code === DAG_CBOR_CODEC) {
        const decoded = dagCbor.decode<unknown>(bytes);
        const children: CID[] = [];
        collectCids(decoded, children);
        for (const child of children) {
          const childKey = child.toString();
          if (!visited.has(childKey) && !stopAtCids?.has(childKey)) {
            queue.push(child);
          }
        }
      } else if (cid.code === GIT_RAW_CODEC) {
        for (const child of extractGitObjectLinks(bytes)) {
          const childKey = child.toString();
          if (!visited.has(childKey) && !stopAtCids?.has(childKey)) {
            queue.push(child);
          }
        }
      }
    }

    return fetchedCount;
  }

  private async runChannelDiscovery(): Promise<void> {
    const node = this.helia;
    const cid = this.channelCid;
    if (!node || !cid) return;

    const ownId = this.getPeerId();

    try {
      await node.routing.provide(cid as never, { signal: AbortSignal.timeout(15_000) });
    } catch {
      // roteamento opcional pode falhar se ainda estiver conectando aos bootstrappers
    }

    try {
      for await (const provider of node.routing.findProviders(cid as never, {
        signal: AbortSignal.timeout(15_000),
      })) {
        const providerId = provider.id?.toString();
        if (!providerId || providerId === ownId) continue;
        const addrs = (provider.multiaddrs ?? []).map((m) => m.toString());
        await this.dialPeer(providerId, addrs);
      }
    } catch {
      // ignora timeout de descoberta DHT/delegated routing
    }
  }

  private clearTimers(): void {
    if (this.discoveryTimer !== null) {
      globalThis.clearInterval(this.discoveryTimer);
      this.discoveryTimer = null;
    }
  }
}
