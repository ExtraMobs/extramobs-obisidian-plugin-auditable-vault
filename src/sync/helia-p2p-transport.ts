import { gossipsub } from "@libp2p/gossipsub";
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
import { decodeCarV1, encodeCarV1 } from "../ipld/car-codec";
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
const BLOCK_PROTOCOL = "/extramobs/block/1.0.0";
const CAR_PROTOCOL = "/extramobs/car/1.0.0";

type RawLibp2pStream = {
  [Symbol.asyncIterator]: () => AsyncIterator<Uint8Array | { subarray: () => Uint8Array }>;
  send: (data: Uint8Array) => boolean;
  close: () => Promise<void>;
};

async function readStreamBytes(stream: RawLibp2pStream, maxBytes?: number): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  let total = 0;
  for await (const chunk of stream) {
    const part = chunk instanceof Uint8Array ? chunk : chunk.subarray();
    chunks.push(part);
    total += part.byteLength;
    if (maxBytes && total >= maxBytes) break;
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return out;
}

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
  if (
    /^\/ip4\/(127\.|10\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)/.test(
      addr
    )
  ) {
    return false;
  }
  if (/^\/ip6\/(::1|fe80:|fd)/i.test(addr)) {
    return false;
  }
  return true;
}

function isBrowserDialableMultiaddr(addr: string): boolean {
  const hop = addr.includes("/p2p-circuit") ? addr.split("/p2p-circuit")[0] : addr;
  return hop.includes("/tls/ws") || hop.includes("/wss") || hop.includes("/ws") || hop.includes("/webrtc-direct");
}

function pickBestBrowserDialableMultiaddr(addrs: string[]): string | null {
  const clean = addrs.filter(
    (a) => a.includes("/p2p-circuit/p2p/") && isNonLocalAddr(a) && isBrowserDialableMultiaddr(a)
  );
  const dnsTlsCircuit = clean.find(
    (a) => a.includes("/dns4/") && (a.includes("/tls/ws") || a.includes("/wss")) && !a.includes("/webrtc/")
  );
  if (dnsTlsCircuit) return dnsTlsCircuit;
  const anyTlsCircuit = clean.find((a) => a.includes("/tls/ws") || a.includes("/wss"));
  if (anyTlsCircuit) return anyTlsCircuit;
  const circuitWebrtc = clean.find((a) => a.includes("/webrtc-direct"));
  if (circuitWebrtc) return circuitWebrtc;
  const circuitWs = clean.find((a) => a.includes("/ws"));
  if (circuitWs) return circuitWs;
  return null;
}

function normalizePeerIdString(rawId?: string | null): string | null {
  if (!rawId) return null;
  try {
    return peerIdFromString(rawId).toString();
  } catch {
    return rawId;
  }
}

function expandDialCandidates(multiaddrs: string[], peerIdStr?: string | null): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const push = (a: string) => {
    if (!seen.has(a)) {
      seen.add(a);
      out.push(a);
    }
  };
  const normalizedPeerId = normalizePeerIdString(peerIdStr);
  for (const rawAddr of multiaddrs) {
    let clean = rawAddr.trim();
    if (!clean || !isBrowserDialableMultiaddr(clean)) continue;
    if (
      normalizedPeerId &&
      (clean.endsWith("/p2p-circuit") || clean.endsWith("/p2p-circuit/webrtc"))
    ) {
      clean = `${clean}/p2p/${normalizedPeerId}`;
    }
    push(clean);
    if (clean.includes("/p2p-circuit/p2p/") && !clean.includes("/webrtc/")) {
      push(clean.replace("/p2p-circuit/p2p/", "/p2p-circuit/webrtc/p2p/"));
    }
  }
  const score = (addr: string): number => {
    if (addr.includes("/dns4/") && (addr.includes("/tls/ws") || addr.includes("/wss")) && !addr.includes("/webrtc/")) return 0;
    if ((addr.includes("/tls/ws") || addr.includes("/wss")) && !addr.includes("/webrtc/")) return 1;
    if (addr.includes("/webrtc-direct") && !addr.includes("/webrtc/")) return 2;
    if (addr.includes("/ws") && !addr.includes("/webrtc/")) return 3;
    return 4;
  };
  return out.sort((a, b) => score(a) - score(b)).slice(0, 4);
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
  private lastPublishedPresenceAddr: string | null = null;
  private delegatedClient: DelegatedRoutingV1HttpApiClient | null = null;
  private presenceIdentity: { privateKey: ChainIpnsKey; libp2pCid: CID } | null = null;
  private rootIdentity: { privateKey: ChainIpnsKey; libp2pCid: CID } | null = null;
  private readonly discoveredPeers = new Map<string, string[]>();
  private readonly peerDialCooldownUntil = new Map<string, number>();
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

      await heliaNode.libp2p.handle(
        BLOCK_PROTOCOL,
        async (stream) => {
          const s = stream as unknown as RawLibp2pStream;
          try {
            const reqBytes = await readStreamBytes(s, 512);
            const cidStr = UTF8_DECODER.decode(reqBytes).trim();
            const parsedCid = CID.parse(cidStr);
            if (await this.blockstore.has(parsedCid)) {
              const block = await this.blockstore.get(parsedCid);
              const resp = new Uint8Array(1 + block.byteLength);
              resp[0] = 1;
              resp.set(block, 1);
              s.send(resp);
            } else {
              s.send(new Uint8Array([0]));
            }
          } catch {
            try {
              s.send(new Uint8Array([0]));
            } catch {
              // ignore stream send error
            }
          } finally {
            await s.close().catch(() => {});
          }
        },
        { runOnLimitedConnection: true }
      );

      await heliaNode.libp2p.handle(
        CAR_PROTOCOL,
        async (stream) => {
          const s = stream as unknown as RawLibp2pStream;
          try {
            const reqBytes = await readStreamBytes(s, 256 * 1024);
            const parsed = JSON.parse(UTF8_DECODER.decode(reqBytes)) as {
              rootCid?: string;
              knownCids?: string[];
            };
            if (typeof parsed.rootCid !== "string") {
              s.send(new Uint8Array([0]));
              return;
            }
            const rootCid = CID.parse(parsed.rootCid.trim());
            if (!(await this.blockstore.has(rootCid))) {
              s.send(new Uint8Array([0]));
              return;
            }
            const stopAt = Array.isArray(parsed.knownCids)
              ? new Set(parsed.knownCids.filter((x): x is string => typeof x === "string"))
              : undefined;
            const blocks: Array<{ cid: CID; bytes: Uint8Array }> = [];
            for await (const blk of this.blockstore.walkDag(rootCid, stopAt)) {
              blocks.push(blk);
            }
            const carBytes = encodeCarV1([rootCid], blocks);
            const resp = new Uint8Array(1 + carBytes.byteLength);
            resp[0] = 1;
            resp.set(carBytes, 1);
            s.send(resp);
          } catch {
            try {
              s.send(new Uint8Array([0]));
            } catch {
              // ignore stream send error
            }
          } finally {
            await s.close().catch(() => {});
          }
        },
        { runOnLimitedConnection: true }
      );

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
        await node.libp2p.unhandle(BLOCK_PROTOCOL).catch(() => {});
        await node.libp2p.unhandle(CAR_PROTOCOL).catch(() => {});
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
    this.lastPublishedPresenceAddr = null;
    this.discoveredPeers.clear();
    this.peerDialCooldownUntil.clear();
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

  private async openPeerProtocolStream(
    peerIdStr: string,
    protocol: string,
    timeoutMs: number
  ): Promise<RawLibp2pStream> {
    const targetPeer = peerIdFromString(peerIdStr);
    const existingConns = this.helia!.libp2p.getConnections(targetPeer as never);
    const stream =
      existingConns.length > 0
        ? await existingConns[0].newStream(protocol, {
            runOnLimitedConnection: true,
            signal: AbortSignal.timeout(timeoutMs),
          } as never)
        : await this.helia!.libp2p.dialProtocol(targetPeer as never, protocol, {
            runOnLimitedConnection: true,
            signal: AbortSignal.timeout(timeoutMs),
          } as never);
    return stream as unknown as RawLibp2pStream;
  }

  private async fetchBlockDirect(cid: CID): Promise<Uint8Array | null> {
    if (!this.helia) return null;
    for (const peerIdStr of this.getDirectPeerCandidates()) {
      try {
        const stream = await this.openPeerProtocolStream(peerIdStr, BLOCK_PROTOCOL, 8_000);
        stream.send(UTF8_ENCODER.encode(cid.toString()));
        await stream.close();
        const full = await readStreamBytes(stream);
        if (full.byteLength < 1 || full[0] !== 1) continue;
        const blockBytes = full.slice(1);
        await this.blockstore.put(cid, blockBytes);
        return blockBytes;
      } catch {
        // tenta próximo peer ou fallback Bitswap
      }
    }
    return null;
  }

  private async fetchDagViaCar(rootCid: CID, stopAtCids?: Set<string>): Promise<number | null> {
    if (!this.helia) return null;
    const reqPayload = UTF8_ENCODER.encode(
      JSON.stringify({
        rootCid: rootCid.toString(),
        knownCids: stopAtCids ? Array.from(stopAtCids).slice(0, 2000) : [],
      })
    );

    for (const peerIdStr of this.getDirectPeerCandidates()) {
      try {
        const stream = await this.openPeerProtocolStream(peerIdStr, CAR_PROTOCOL, 30_000);
        stream.send(reqPayload);
        await stream.close();
        const full = await readStreamBytes(stream);
        if (full.byteLength < 2 || full[0] !== 1) continue;
        const { blocks } = decodeCarV1(full.slice(1));
        let fetchedCount = 0;
        for (const blk of blocks) {
          if (!(await this.blockstore.has(blk.cid))) {
            await this.blockstore.put(blk.cid, blk.bytes);
            fetchedCount++;
          }
        }
        return fetchedCount;
      } catch {
        // tenta próximo peer ou fallback bloco-a-bloco
      }
    }
    return null;
  }

  async fetchBlock(cid: CID): Promise<Uint8Array> {
    if (!this.helia) {
      return this.blockstore.get(cid);
    }

    let lastErr: unknown = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      const direct = await this.fetchBlockDirect(cid);
      if (direct) {
        return direct;
      }

      try {
        const chunks: Uint8Array[] = [];
        let total = 0;
        for await (const chunk of this.helia.blockstore.get(cid as never, {
          signal: AbortSignal.timeout(12_000),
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
          await sleep(1_200);
        }
      }
    }

    throw lastErr instanceof Error ? lastErr : new Error("Falha ao buscar bloco via Bitswap.");
  }

  async fetchDag(rootCid: CID, stopAtCids?: Set<string>): Promise<number> {
    const viaCar = await this.fetchDagViaCar(rootCid, stopAtCids);
    if (viaCar !== null) {
      return viaCar;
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
    const bestAddr = pickBestBrowserDialableMultiaddr(this.getMultiaddrs());
    if (!bestAddr) return;

    const now = Date.now();
    if (
      bestAddr === this.lastPublishedPresenceAddr &&
      now - this.lastPresencePublishAt < PRESENCE_PUBLISH_THROTTLE_MS
    ) {
      return;
    }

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
      this.lastPresencePublishAt = now;
      this.lastPublishedPresenceAddr = bestAddr;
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

      // Redisca peers já descobertos que ainda não estejam conectados e não estejam em cooldown
      const nowMs = Date.now();
      for (const [peerId, addrs] of this.discoveredPeers.entries()) {
        if (!connectedIds.has(peerId) && (this.peerDialCooldownUntil.get(peerId) ?? 0) <= nowMs) {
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

    // 3. Roteamento de provedores do canal em paralelo (Amino DHT + Delegated Routing)
    const provideTask = node.routing
      .provide(cid as never, { signal: AbortSignal.timeout(25_000) })
      .catch(() => {
        // roteamento opcional pode falhar se ainda estiver conectando aos bootstrappers
      });

    const findTask = (async () => {
      try {
        for await (const provider of node.routing.findProviders(cid as never, {
          signal: AbortSignal.timeout(20_000),
        })) {
          const providerId = normalizePeerIdString(provider.id?.toString());
          if (!providerId || providerId === ownId) continue;
          const addrs = (provider.multiaddrs ?? []).map((m) => m.toString());
          const dialable = expandDialCandidates(addrs, providerId);
          if (dialable.length === 0) continue;
          this.discoveredPeers.set(providerId, dialable);
          if (
            !connectedIds.has(providerId) &&
            (this.peerDialCooldownUntil.get(providerId) ?? 0) <= Date.now()
          ) {
            void this.dialPeer(providerId, dialable);
          }
        }
      } catch {
        // ignora timeout de descoberta DHT/delegated routing
      }
    })();

    await Promise.allSettled([provideTask, findTask]);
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
