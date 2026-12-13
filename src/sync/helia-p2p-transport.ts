import { gossipsub } from "@chainsafe/libp2p-gossipsub";
import { libp2pDefaults } from "@helia/libp2p";
import * as dagCbor from "@ipld/dag-cbor";
import { createHelia } from "helia";
import { CID } from "multiformats/cid";
import { extractGitObjectLinks, GIT_RAW_CODEC, DAG_CBOR_CODEC } from "../ipld/git-cid";
import type { GitIpldBlockstore } from "../ipld/git-ipld-blockstore";
import type {
  ISyncTransport,
  SyncAnnouncement,
  SyncAnnouncementListener,
  SyncTransportStartConfig,
  SyncTransportStatus,
} from "./sync-transport";

const UTF8_ENCODER = new TextEncoder();
const UTF8_DECODER = new TextDecoder("utf-8");

function topicChannel(topic: string): string {
  return `/extramobs/sync/${topic.trim()}`;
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
 * sobre o `GitIpldBlockstore` em disco. Nenhum tipo interno do Helia vaza para fora deste módulo.
 */
export class HeliaP2pTransport implements ISyncTransport {
  private helia: Awaited<ReturnType<typeof createHelia>> | null = null;
  private status: SyncTransportStatus = "disconnected";
  private subscribedTopic: string | null = null;
  private readonly listeners = new Set<SyncAnnouncementListener>();
  private messageHandler: ((evt: Event) => void) | null = null;

  constructor(private readonly blockstore: GitIpldBlockstore) {}

  getStatus(): SyncTransportStatus {
    return this.status;
  }

  getPeerId(): string | null {
    return this.helia?.libp2p.peerId.toString() ?? null;
  }

  onAnnouncement(listener: SyncAnnouncementListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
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
      const heliaNode = createHelia({
        blockstore: this.blockstore.toHeliaBlockstore() as never,
        libp2p: {
          ...defaults,
          ...(config.disableDiscovery ? { peerDiscovery: [] } : {}),
          services: {
            ...defaults.services,
            pubsub: gossipsub({
              allowPublishToZeroTopicPeers: true,
              emitSelf: false,
            }) as never,
          },
        } as never,
      });
      createdNode = heliaNode;
      await heliaNode.start();

      this.helia = heliaNode;
      this.subscribedTopic = channel;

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

      pubsub.subscribe(channel);
      pubsub.addEventListener("message", this.messageHandler);

      // Conecta a relays configurados opcionalmente (priorizando P2P direto via IPv6/WebRTC primeiro)
      if (config.relayMultiaddrs && config.relayMultiaddrs.length > 0) {
        for (const addr of config.relayMultiaddrs) {
          const clean = addr.trim();
          if (!clean) continue;
          try {
            const { multiaddr } = await import("@multiformats/multiaddr");
            await heliaNode.libp2p.dial(multiaddr(clean) as never);
          } catch {
            // relay opcional inacessível não impede operação P2P direta
          }
        }
      }

      this.status = "connected";
    } catch (err) {
      if (createdNode) {
        await createdNode.stop().catch(() => {});
      }
      this.helia = null;
      this.subscribedTopic = null;
      this.messageHandler = null;
      this.status = "error";
      throw err;
    }
  }

  async stop(): Promise<void> {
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
        await node.stop();
      } catch {
        // ignore stop cleanup error
      }
    }

    this.subscribedTopic = null;
    this.messageHandler = null;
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
}
