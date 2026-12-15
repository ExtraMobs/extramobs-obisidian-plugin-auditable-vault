import {
  delegatedRoutingV1HttpApiClient,
  type DelegatedRoutingV1HttpApiClient,
} from "@helia/delegated-routing-v1-http-api-client";
import { generateKeyPairFromSeed } from "@libp2p/crypto/keys";
import { peerIdFromPrivateKey, peerIdFromString } from "@libp2p/peer-id";
import type { createHelia } from "helia";
import { createIPNSRecord, marshalIPNSRecord, unmarshalIPNSRecord } from "ipns";
import type { CID } from "multiformats/cid";
import { sha256 } from "multiformats/hashes/sha2";
import { UTF8_ENCODER } from "../core/encoding";
import type { IWireCipher } from "../crypto/block-transform";

const PRESENCE_PUBLISH_THROTTLE_MS = 10_000;
const IPNS_RECORD_LIFETIME_MS = 6 * 60 * 60 * 1000;
const DELEGATED_ROUTING_URL = "https://delegated-ipfs.dev";

type ChainIpnsKey = unknown;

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

export async function deriveChainRoutingIdentity(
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

export function extractPeerIdFromMultiaddr(addr: string): string | null {
  const match = addr.match(/\/p2p\/([^/]+)$/);
  return match ? match[1] : null;
}

export function isNonLocalAddr(addr: string): boolean {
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

export function isBrowserDialableMultiaddr(addr: string): boolean {
  const hop = addr.includes("/p2p-circuit") ? addr.split("/p2p-circuit")[0] : addr;
  return hop.includes("/tls/ws") || hop.includes("/wss") || hop.includes("/ws") || hop.includes("/webrtc-direct");
}

export function pickBestBrowserDialableMultiaddr(addrs: string[]): string | null {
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

export function normalizePeerIdString(rawId?: string | null): string | null {
  if (!rawId) return null;
  try {
    return peerIdFromString(rawId).toString();
  } catch {
    return rawId;
  }
}

export function expandDialCandidates(multiaddrs: string[], peerIdStr?: string | null): string[] {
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

/**
 * Gerencia descoberta WAN estilo Kubo via `delegated-ipfs.dev` (presença IPNS + ponteiro `ROOT_CID`)
 * e roteamento de provedores do canal (`routing.provide` / `routing.findProviders`).
 */
export class DelegatedIpnsDiscovery {
  private delegatedClient: DelegatedRoutingV1HttpApiClient | null = null;
  private presenceIdentity: { privateKey: ChainIpnsKey; libp2pCid: CID } | null = null;
  private rootIdentity: { privateKey: ChainIpnsKey; libp2pCid: CID } | null = null;
  private wireCipher: IWireCipher | null = null;
  private chainFingerprint = "";
  private lastPresencePublishAt = 0;
  private lastPublishedPresenceAddr: string | null = null;
  private lastDiscoveredRootCid: string | null = null;

  async start(
    chainEd25519Seed?: Uint8Array,
    wireCipher?: IWireCipher | null,
    chainFingerprint?: string
  ): Promise<void> {
    const client = delegatedRoutingV1HttpApiClient({
      url: DELEGATED_ROUTING_URL,
      cacheTTL: 0,
    })({ logger: createSilentLogger() as never });
    await client.start().catch(() => {});
    this.delegatedClient = client;
    this.wireCipher = wireCipher ?? null;
    this.chainFingerprint = chainFingerprint ?? "";

    if (chainEd25519Seed) {
      this.presenceIdentity = await deriveChainRoutingIdentity(chainEd25519Seed, "presence");
      this.rootIdentity = await deriveChainRoutingIdentity(chainEd25519Seed, "root");
    }
  }

  async stop(): Promise<void> {
    if (this.delegatedClient) {
      await this.delegatedClient.stop().catch(() => {});
      this.delegatedClient = null;
    }
    this.presenceIdentity = null;
    this.rootIdentity = null;
    this.wireCipher = null;
    this.chainFingerprint = "";
    this.lastPresencePublishAt = 0;
    this.lastPublishedPresenceAddr = null;
    this.lastDiscoveredRootCid = null;
  }

  async publishChainRootPointer(rootCid: string): Promise<void> {
    const client = this.delegatedClient;
    const identity = this.rootIdentity;
    if (!client || !identity) return;

    try {
      const plainValue = `/ipfs/${rootCid.trim()}`;
      const recordValue = this.wireCipher
        ? await this.wireCipher.encryptString(plainValue, `${this.chainFingerprint}|ipns-root`)
        : plainValue;
      const record = await createIPNSRecord(
        identity.privateKey as never,
        recordValue,
        BigInt(Date.now()),
        IPNS_RECORD_LIFETIME_MS
      );
      await client.putIPNS(identity.libp2pCid, marshalIPNSRecord(record), {
        signal: AbortSignal.timeout(12_000),
      });
      this.lastDiscoveredRootCid = rootCid.trim();
    } catch {
      // roteamento IPNS público é best-effort em segundo plano
    }
  }

  async publishPresenceIfReady(listenMultiaddrs: string[]): Promise<void> {
    if (!this.delegatedClient || !this.presenceIdentity) return;
    const bestAddr = pickBestBrowserDialableMultiaddr(listenMultiaddrs);
    if (!bestAddr) return;

    const now = Date.now();
    if (
      bestAddr === this.lastPublishedPresenceAddr &&
      now - this.lastPresencePublishAt < PRESENCE_PUBLISH_THROTTLE_MS
    ) {
      return;
    }

    try {
      const recordValue = this.wireCipher
        ? await this.wireCipher.encryptString(bestAddr, `${this.chainFingerprint}|ipns-presence`)
        : bestAddr;
      const record = await createIPNSRecord(
        this.presenceIdentity.privateKey as never,
        recordValue,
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

  async runDiscoveryRound(params: {
    node: Awaited<ReturnType<typeof createHelia>>;
    channelCid: CID;
    ownId: string | null;
    listenMultiaddrs: string[];
    discoveredPeers: Map<string, string[]>;
    peerDialCooldownUntil: Map<string, number>;
    dialPeer: (peerId?: string | null, multiaddrs?: string[]) => Promise<boolean>;
    onRemoteRootDiscovered: (remoteCid: string) => void;
  }): Promise<void> {
    const {
      node,
      channelCid,
      ownId,
      listenMultiaddrs,
      discoveredPeers,
      peerDialCooldownUntil,
      dialPeer,
      onRemoteRootDiscovered,
    } = params;
    const connectedIds = new Set(node.libp2p.getPeers().map((p) => p.toString()));

    if (this.delegatedClient && this.presenceIdentity) {
      let shouldPublishPresence = true;
      try {
        const raw = await this.delegatedClient.getIPNS(this.presenceIdentity.libp2pCid, {
          signal: AbortSignal.timeout(12_000),
        });
        const record = unmarshalIPNSRecord(raw);
        let decodedAddr: string | null = null;
        if (typeof record.value === "string") {
          decodedAddr = this.wireCipher
            ? await this.wireCipher
                .decryptString(record.value, `${this.chainFingerprint}|ipns-presence`)
                .catch(() => null)
            : record.value;
        }
        if (decodedAddr && decodedAddr.startsWith("/")) {
          const remotePeerId = extractPeerIdFromMultiaddr(decodedAddr);
          if (remotePeerId && remotePeerId !== ownId) {
            discoveredPeers.set(remotePeerId, [decodedAddr]);
            if (!connectedIds.has(remotePeerId)) {
              void dialPeer(remotePeerId, [decodedAddr]);
            } else {
              const seqAgeMs = Date.now() - Number(record.sequence ?? 0n);
              if (seqAgeMs >= 0 && seqAgeMs < 120_000) {
                shouldPublishPresence = false;
              }
            }
          }
        }
      } catch {
        // 404 ou timeout quando nenhum peer publicou presença ainda
      }

      const nowMs = Date.now();
      for (const [peerId, addrs] of discoveredPeers.entries()) {
        if (!connectedIds.has(peerId) && (peerDialCooldownUntil.get(peerId) ?? 0) <= nowMs) {
          void dialPeer(peerId, addrs);
        }
      }

      if (shouldPublishPresence) {
        await this.publishPresenceIfReady(listenMultiaddrs);
      }
    }

    if (this.delegatedClient && this.rootIdentity) {
      try {
        const raw = await this.delegatedClient.getIPNS(this.rootIdentity.libp2pCid, {
          signal: AbortSignal.timeout(12_000),
        });
        const record = unmarshalIPNSRecord(raw);
        let decodedRoot: string | null = null;
        if (typeof record.value === "string") {
          decodedRoot = this.wireCipher
            ? await this.wireCipher
                .decryptString(record.value, `${this.chainFingerprint}|ipns-root`)
                .catch(() => null)
            : record.value;
        }
        if (decodedRoot && decodedRoot.startsWith("/ipfs/")) {
          const remoteCid = decodedRoot.slice("/ipfs/".length).split("/")[0]?.trim();
          if (remoteCid && remoteCid !== this.lastDiscoveredRootCid) {
            this.lastDiscoveredRootCid = remoteCid;
            onRemoteRootDiscovered(remoteCid);
          }
        }
      } catch {
        // 404 ou timeout quando nenhum root foi publicado no IPNS ainda
      }
    }

    const provideTask = node.routing
      .provide(channelCid as never, { signal: AbortSignal.timeout(25_000) })
      .catch(() => {});

    const findTask = (async () => {
      try {
        for await (const provider of node.routing.findProviders(channelCid as never, {
          signal: AbortSignal.timeout(20_000),
        })) {
          const providerId = normalizePeerIdString(provider.id?.toString());
          if (!providerId || providerId === ownId) continue;
          const addrs = (provider.multiaddrs ?? []).map((m) => m.toString());
          const dialable = expandDialCandidates(addrs, providerId);
          if (dialable.length === 0) continue;
          discoveredPeers.set(providerId, dialable);
          if (
            !connectedIds.has(providerId) &&
            (peerDialCooldownUntil.get(providerId) ?? 0) <= Date.now()
          ) {
            void dialPeer(providerId, dialable);
          }
        }
      } catch {
        // ignora timeout de descoberta DHT/delegated routing
      }
    })();

    await Promise.allSettled([provideTask, findTask]);
  }
}
