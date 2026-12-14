import { peerIdFromString } from "@libp2p/peer-id";
import type { createHelia } from "helia";
import { CID } from "multiformats/cid";
import { UTF8_DECODER, UTF8_ENCODER } from "../core/encoding";
import { decodeCarV1, encodeCarV1 } from "../ipld/car-codec";
import type { GitIpldBlockstore } from "../ipld/git-ipld-blockstore";

export const BLOCK_PROTOCOL = "/extramobs/block/1.0.0";
export const CAR_PROTOCOL = "/extramobs/car/1.0.0";

export type RawLibp2pStream = {
  [Symbol.asyncIterator]: () => AsyncIterator<Uint8Array | { subarray: () => Uint8Array }>;
  send: (data: Uint8Array) => boolean;
  close: () => Promise<void>;
};

export async function readStreamBytes(
  stream: RawLibp2pStream,
  maxBytes?: number
): Promise<Uint8Array> {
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

export function collectCids(value: unknown, out: CID[]): void {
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

export async function registerDirectBlockProtocols(
  node: Awaited<ReturnType<typeof createHelia>>,
  blockstore: GitIpldBlockstore
): Promise<void> {
  await node.libp2p.handle(
    BLOCK_PROTOCOL,
    async (stream) => {
      const s = stream as unknown as RawLibp2pStream;
      try {
        const reqBytes = await readStreamBytes(s, 512);
        const cidStr = UTF8_DECODER.decode(reqBytes).trim();
        const parsedCid = CID.parse(cidStr);
        if (await blockstore.has(parsedCid)) {
          const block = await blockstore.get(parsedCid);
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

  await node.libp2p.handle(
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
        if (!(await blockstore.has(rootCid))) {
          s.send(new Uint8Array([0]));
          return;
        }
        const stopAt = Array.isArray(parsed.knownCids)
          ? new Set(parsed.knownCids.filter((x): x is string => typeof x === "string"))
          : undefined;
        const blocks: Array<{ cid: CID; bytes: Uint8Array }> = [];
        for await (const blk of blockstore.walkDag(rootCid, stopAt)) {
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
}

export async function unregisterDirectBlockProtocols(
  node: Awaited<ReturnType<typeof createHelia>>
): Promise<void> {
  await node.libp2p.unhandle(BLOCK_PROTOCOL).catch(() => {});
  await node.libp2p.unhandle(CAR_PROTOCOL).catch(() => {});
}

async function openPeerProtocolStream(
  node: Awaited<ReturnType<typeof createHelia>>,
  peerIdStr: string,
  protocol: string,
  timeoutMs: number
): Promise<RawLibp2pStream> {
  const targetPeer = peerIdFromString(peerIdStr);
  const existingConns = node.libp2p.getConnections(targetPeer as never);
  const stream =
    existingConns.length > 0
      ? await existingConns[0].newStream(protocol, {
          runOnLimitedConnection: true,
          signal: AbortSignal.timeout(timeoutMs),
        } as never)
      : await node.libp2p.dialProtocol(targetPeer as never, protocol, {
          runOnLimitedConnection: true,
          signal: AbortSignal.timeout(timeoutMs),
        } as never);
  return stream as unknown as RawLibp2pStream;
}

export async function fetchBlockDirect(
  node: Awaited<ReturnType<typeof createHelia>>,
  blockstore: GitIpldBlockstore,
  candidates: string[],
  cid: CID
): Promise<Uint8Array | null> {
  for (const peerIdStr of candidates) {
    try {
      const stream = await openPeerProtocolStream(node, peerIdStr, BLOCK_PROTOCOL, 8_000);
      stream.send(UTF8_ENCODER.encode(cid.toString()));
      await stream.close();
      const full = await readStreamBytes(stream);
      if (full.byteLength < 1 || full[0] !== 1) continue;
      const blockBytes = full.slice(1);
      await blockstore.put(cid, blockBytes);
      return blockBytes;
    } catch {
      // tenta próximo peer ou fallback Bitswap
    }
  }
  return null;
}

export async function fetchDagViaCar(
  node: Awaited<ReturnType<typeof createHelia>>,
  blockstore: GitIpldBlockstore,
  candidates: string[],
  rootCid: CID,
  stopAtCids?: Set<string>
): Promise<number | null> {
  const reqPayload = UTF8_ENCODER.encode(
    JSON.stringify({
      rootCid: rootCid.toString(),
      knownCids: stopAtCids ? Array.from(stopAtCids).slice(0, 2000) : [],
    })
  );

  for (const peerIdStr of candidates) {
    try {
      const stream = await openPeerProtocolStream(node, peerIdStr, CAR_PROTOCOL, 30_000);
      stream.send(reqPayload);
      await stream.close();
      const full = await readStreamBytes(stream);
      if (full.byteLength < 2 || full[0] !== 1) continue;
      const { blocks } = decodeCarV1(full.slice(1));
      let fetchedCount = 0;
      for (const blk of blocks) {
        if (!(await blockstore.has(blk.cid))) {
          await blockstore.put(blk.cid, blk.bytes);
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
