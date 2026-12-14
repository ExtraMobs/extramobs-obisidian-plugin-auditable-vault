import { gossipsub } from "@chainsafe/libp2p-gossipsub";
import {
  delegatedRoutingV1HttpApiClient,
  type DelegatedRoutingV1HttpApiClient,
} from "@helia/delegated-routing-v1-http-api-client";
import { libp2pDefaults } from "@helia/libp2p";
import * as dagCbor from "@ipld/dag-cbor";
import {
  generateKeyPair,
  generateKeyPairFromSeed,
  privateKeyFromProtobuf,
  privateKeyToProtobuf,
} from "@libp2p/crypto/keys";
import { peerIdFromPrivateKey, peerIdFromString } from "@libp2p/peer-id";
import { multiaddr } from "@multiformats/multiaddr";
import { createHelia } from "helia";
import { createIPNSRecord, marshalIPNSRecord, unmarshalIPNSRecord } from "ipns";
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
  SyncRequestListener,
  SyncRequestMessage,
  SyncRootDiscoveredListener,
  SyncTransportStartConfig,
  SyncTransportStatus,
} from "./sync-transport";

const UTF8_ENCODER = new TextEncoder();
const UTF8_DECODER = new TextDecoder("utf-8");
const DISCOVERY_INTERVAL_MS = 20_000;
const PRESENCE_PUBLISH_THROTTLE_MS = 10_000;
const IPNS_RECORD_LIFETIME_MS = 6 * 60 * 60 * 1000;
const DELEGATED_ROUTING_URL = "https://delegated-ipfs.dev";

function topicChannel(topic: string, chainFingerprint?: string): string {
  const clean = topic.trim();
  return chainFingerprint
    ? `/extramobs/sync/${clean}/${chainFingerprint.slice(0, 16)}`
    : `/extramobs/sync/${clean}`;
}

function createSilentLogger() {
  const noop = () => {};
  const logger = Object.assign(noop, {
    trace: noop,
    debug: noop,
    info: noop,
    warn: noop,
    error: noop,
    enabled: false,
  });
  return { forComponent: () => logger };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => globalThis.setTimeout(resolve, ms));
}

type ChainIpnsKey = unknown;

async function deriveChainRoutingIdentity(
  chainEd25519Seed: Uint8Array,
  purpose: string
): Promise<{ privateKey: ChainIpnsKey; libp2pCid: CID }> {
  const prefix = UTF8_ENCODER.encode(`extramobs-ipns-${purpose}:`);
  const input = new Uint8Array(prefix.byteLength + chainEd25519Seed.byteLength);
  input.set(prefix, 0);
  input.set(chainEd25519Seed, prefix.byteLength);
  const digest = await sha256.digest(input);
  const privateKey = await generateKeyPairFromSeed("Ed25519", digest.digest.slice(0, 32));
  const libp2pCid = (peerIdFromPrivateKey(privateKey as never) as { toCID: () => CID }).toCID();
  return { privateKey, libp2pCid };
}

function extractPeerIdFromMultiaddr(addr: string): string | null {
  const match = addr.match(/\/p2p\/([^/]+)$/);
  return match ? match[1] : null;
}

function isNonLocalAddr(addr: string): boolean {
  return (
    !addr.includes("127.0.0.1") &&
    !addr.includes("/ip4/192.168.") &&
    !addr.includes("/ip4/10.") &&
    !addr.includes("/ip6/::1")
  );
}

function isBrowserDialableMultiaddr(addr: string): boolean {
  return (
    addr.includes("/wss") ||
    addr.includes("/ws") ||
    addr.includes("/webrtc-direct") ||
    addr.includes("/webrtc")
  );
}

function pickBestBrowserDialableMultiaddr(addrs: string[]): string | null {
  const clean = addrs.filter((a) => isNonLocalAddr(a) && isBrowserDialableMultiaddr(a));
  const circuitSecure = clean.find(
    (a) => a.includes("/p2p-circuit") && (a.includes("/wss") || a.includes("/webrtc-direct"))
  );
  if (circuitSecure) return circuitSecure;
  const circuitWs = clean.find((a) => a.includes("/p2p-circuit") && a.includes("/ws"));
  if (circuitWs) return circuitWs;
  const circuitAny = clean.find((a) => a.includes("/p2p-circuit"));
  if (circuitAny) return circuitAny;
  const direct = clean.find((a) => a.includes("/webrtc-direct") || a.includes("/wss"));
  if (direct) return direct;
  return null;
}

function expandDialCandidates(multiaddrs: string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const push = (a: string) => {
    if (!seen.has(a)) {
      seen.add(a);
      out.push(a);
    }
  };
  for (const rawAddr of multiaddrs) {
    const clean = rawAddr.trim();
    if (!clean || !isBrowserDialableMultiaddr(clean)) continue;
    if (clean.includes("/p2p-circuit/p2p/") && !clean.includes("/webrtc/")) {
      push(clean.replace("/p2p-circuit/p2p/", "/p2p-circuit/webrtc/p2p/"));
    }
    push(clean);
  }
  return out;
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
  private warmupTimers: number[] = [];
  private lastPresencePublishAt = 0;
  private delegatedClient: DelegatedRoutingV1HttpApiClient | null = null;
  private presenceIdentity: { privateKey: ChainIpnsKey; libp2pCid: CID } | null = null;
  private rootIdentity: { privateKey: ChainIpnsKey; libp2pCid: CID } | null = null;
  private readonly discoveredPeers = new Map<string, string[]>();
  private readonly listeners = new Set<SyncAnnouncementListener>();
  private readonly requestListeners = new Set<SyncRequestListener>();
  private readonly peerSubListeners = new Set<SyncPeerSubscribedListener>();
  private readonly rootDiscoveredListeners = new Set<SyncRootDiscoveredListener>();
  private messageHandler: ((evt: Event) => void) | null = null;
  private subscriptionHandler: ((evt: Event) => void) | null = null;
  private selfUpdateHandler: ((evt: Event) => void) | null = null;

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

  onSyncRequest(listener: SyncRequestListener): () => void {
    this.requestListeners.add(listener);
    return () => {
      this.requestListeners.delete(listener);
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
    if (peerIdStr && ownId && peerIdStr === ownId) return false;

    if (multiaddrs && multiaddrs.length > 0) {
      for (const candidate of expandDialCandidates(multiaddrs)) {
        try {
          await this.helia.libp2p.dial(multiaddr(candidate) as never, {
            signal: AbortSignal.timeout(10_000),
          });
          return true;
        } catch {
          // tenta próximo multiaddr (ex.: WebRTC sobre circuito vs /p2p-circuit direto)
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
    const channel = topicChannel(config.topic, config.chainFingerprint);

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
        UTF8_ENCODER.encode(
          `extramobs-sync-channel:${config.topic.trim()}:${config.chainFingerprint ?? ""}`
        )
      );
      this.channelCid = CID.createV1(rawCodec.code, channelHash);

      if (!config.disableDiscovery) {
        const client = delegatedRoutingV1HttpApiClient({
          url: DELEGATED_ROUTING_URL,
          cacheTTL: 0,
        })({ logger: createSilentLogger() as never });
        await client.start().catch(() => {});
        this.delegatedClient = client;

        if (config.chainEd25519Seed) {
          this.presenceIdentity = await deriveChainRoutingIdentity(
            config.chainEd25519Seed,
            "presence"
          );
          this.rootIdentity = await deriveChainRoutingIdentity(
            config.chainEd25519Seed,
            "root"
          );
        }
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
          if (parsed.type === "sync_request") {
            if (
              typeof parsed.chainFingerprint === "string" &&
              typeof parsed.senderIpns === "string" &&
              typeof parsed.deviceName === "string" &&
              typeof parsed.timestamp === "number" &&
              typeof parsed.nonce === "string" &&
              parsed.signature &&
              typeof parsed.signature === "object"
            ) {
              const req = parsed as unknown as SyncRequestMessage;
              for (const listener of this.requestListeners) {
                listener(req);
              }
            }
            return;
          }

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
        this.selfUpdateHandler = () => {
          void this.publishPresenceIfReady();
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
        await node.stop();
      } catch {
        // ignore stop cleanup error
      }
    }

    if (this.delegatedClient) {
      await this.delegatedClient.stop().catch(() => {});
      this.delegatedClient = null;
    }

    this.presenceIdentity = null;
    this.rootIdentity = null;
    this.lastPresencePublishAt = 0;
    this.discoveredPeers.clear();
    this.subscribedTopic = null;
    this.channelCid = null;
    this.messageHandler = null;
    this.subscriptionHandler = null;
    this.selfUpdateHandler = null;
    this.status = "disconnected";
  }

  async publishAnnouncement(announcement: SyncAnnouncement): Promise<void> {
    if (!this.helia || !this.subscribedTopic) {
      throw new Error("HeliaP2pTransport não conectado.");
    }

    const pubsub = (this.helia.libp2p.services as Record<string, unknown>).pubsub as {
      publish: (topic: string, data: Uint8Array) => Promise<unknown>;
    };
    const payload = UTF8_ENCODER.encode(JSON.stringify({ type: "sync_announce", ...announcement }));
    await pubsub.publish(this.subscribedTopic, payload);
  }

  async publishSyncRequest(request: SyncRequestMessage): Promise<void> {
    if (!this.helia || !this.subscribedTopic) {
      throw new Error("HeliaP2pTransport não conectado.");
    }

    const pubsub = (this.helia.libp2p.services as Record<string, unknown>).pubsub as {
      publish: (topic: string, data: Uint8Array) => Promise<unknown>;
    };
    const payload = UTF8_ENCODER.encode(JSON.stringify(request));
    await pubsub.publish(this.subscribedTopic, payload);
  }

  async publishChainRootPointer(rootCid: string): Promise<void> {
    const client = this.delegatedClient;
    const identity = this.rootIdentity;
    if (!client || !identity) return;

    try {
      const record = await createIPNSRecord(
        identity.privateKey as never,
        `/ipfs/${rootCid.trim()}`,
        BigInt(Date.now()),
        IPNS_RECORD_LIFETIME_MS
      );
      await client.putIPNS(identity.libp2pCid, marshalIPNSRecord(record), {
        signal: AbortSignal.timeout(12_000),
      });
    } catch {
      // roteamento IPNS público é best-effort em segundo plano
    }
  }

  async fetchBlock(cid: CID): Promise<Uint8Array> {
    if (!this.helia) {
      return this.blockstore.get(cid);
    }

    let lastErr: unknown = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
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
      } catch (err) {
        lastErr = err;
        if (attempt === 0) {
          await sleep(1_500);
        }
      }
    }

    throw lastErr instanceof Error ? lastErr : new Error("Falha ao buscar bloco via Bitswap.");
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

  private async publishPresenceIfReady(): Promise<void> {
    if (!this.helia || !this.delegatedClient || !this.presenceIdentity) return;
    const now = Date.now();
    if (now - this.lastPresencePublishAt < PRESENCE_PUBLISH_THROTTLE_MS) return;

    const bestAddr = pickBestBrowserDialableMultiaddr(this.getMultiaddrs());
    if (!bestAddr) return;

    this.lastPresencePublishAt = now;
    try {
      const record = await createIPNSRecord(
        this.presenceIdentity.privateKey as never,
        bestAddr,
        BigInt(now),
        IPNS_RECORD_LIFETIME_MS
      );
      await this.delegatedClient.putIPNS(
        this.presenceIdentity.libp2pCid,
        marshalIPNSRecord(record),
        { signal: AbortSignal.timeout(12_000) }
      );
    } catch {
      // ignora falha transitória ao publicar presença IPNS
    }
  }

  private async runChannelDiscovery(): Promise<void> {
    const node = this.helia;
    const cid = this.channelCid;
    if (!node || !cid) return;

    const ownId = this.getPeerId();
    const connectedIds = new Set(node.libp2p.getPeers().map((p) => p.toString()));

    // 1. Descoberta Kubo-style via IPNS público (delegated-ipfs.dev)
    if (this.delegatedClient && this.presenceIdentity) {
      try {
        const raw = await this.delegatedClient.getIPNS(this.presenceIdentity.libp2pCid, {
          signal: AbortSignal.timeout(12_000),
        });
        const record = unmarshalIPNSRecord(raw);
        if (typeof record.value === "string" && record.value.startsWith("/")) {
          const remotePeerId = extractPeerIdFromMultiaddr(record.value);
          if (remotePeerId && remotePeerId !== ownId) {
            this.discoveredPeers.set(remotePeerId, [record.value]);
            if (!connectedIds.has(remotePeerId)) {
              void this.dialPeer(remotePeerId, [record.value]);
            }
          }
        }
      } catch {
        // 404 ou timeout quando nenhum peer publicou presença ainda
      }

      // Redisca peers já descobertos que ainda não estejam conectados
      for (const [peerId, addrs] of this.discoveredPeers.entries()) {
        if (!connectedIds.has(peerId)) {
          void this.dialPeer(peerId, addrs);
        }
      }

      // Só publica quando já houver um endereço /p2p-circuit ou WebRTC discável (nunca /p2p/<id> vazio)
      await this.publishPresenceIfReady();
    }

    // 2. Fallback de último ROOT_CID via IPNS público (validado com Ed25519+ML-DSA-65 antes de baixar blocos)
    if (this.delegatedClient && this.rootIdentity) {
      try {
        const raw = await this.delegatedClient.getIPNS(this.rootIdentity.libp2pCid, {
          signal: AbortSignal.timeout(12_000),
        });
        const record = unmarshalIPNSRecord(raw);
        if (typeof record.value === "string" && record.value.startsWith("/ipfs/")) {
          const remoteCid = record.value.slice("/ipfs/".length).split("/")[0]?.trim();
          if (remoteCid) {
            for (const listener of this.rootDiscoveredListeners) {
              listener(remoteCid);
            }
          }
        }
      } catch {
        // 404 ou timeout quando nenhum root foi publicado no IPNS ainda
      }
    }

    // 3. Roteamento de provedores do canal (Amino DHT + Delegated Routing)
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
        if (addrs.length > 0) {
          this.discoveredPeers.set(providerId, addrs);
        }
        if (!connectedIds.has(providerId)) {
          await this.dialPeer(providerId, addrs);
        }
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
    for (const timer of this.warmupTimers) {
      globalThis.clearTimeout(timer);
    }
    this.warmupTimers = [];
  }
}
