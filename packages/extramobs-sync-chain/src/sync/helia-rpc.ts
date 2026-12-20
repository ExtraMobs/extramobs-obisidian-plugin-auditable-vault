import { peerIdFromString } from "@libp2p/peer-id";
import type { createHelia } from "helia";
import { CID } from "multiformats/cid";
import { sha256 } from "multiformats/hashes/sha2";
import { UTF8_DECODER, UTF8_ENCODER } from "../core/encoding";
import type { IWireCipher } from "../crypto/block-transform";
import { decodeCarV1, encodeCarV1 } from "../ipld/car-codec";
import type { IDagBlockstore } from "../ipld/dag-blockstore";

export const BLOCK_PROTOCOL_V2 = "/extramobs/block/2.0.0";
export const CAR_PROTOCOL_V2 = "/extramobs/car/2.0.0";
/** Pedaços de mídia por CID (raw/sha2-256), servidos por quem tiver o arquivo; não passam pelo blockstore Git. */
export const MEDIA_PROTOCOL_V1 = "/extramobs/media/1.0.0";

/** Quem responde pedidos de mídia: devolve os bytes do bloco ou `null` se não tiver. */
export interface IMediaBlockProvider {
  getMediaBlock(cid: CID): Promise<Uint8Array | null>;
}

const STREAM_CHUNK_BYTES = 64 * 1024;
const MAX_BLOCK_REQ_BYTES = 4 * 1024;
const MAX_CAR_REQ_BYTES = 512 * 1024;

export interface RpcCipherOptions {
  wireCipher: IWireCipher;
  chainFingerprint?: string;
}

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
    total += part.byteLength;
    if (maxBytes && total > maxBytes) {
      throw new Error("Payload excedeu o limite permitido.");
    }
    chunks.push(part);
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return out;
}

function sendStreamChunked(stream: RawLibp2pStream, data: Uint8Array): void {
  if (data.byteLength <= STREAM_CHUNK_BYTES) {
    stream.send(data);
    return;
  }
  for (let offset = 0; offset < data.byteLength; offset += STREAM_CHUNK_BYTES) {
    const end = Math.min(offset + STREAM_CHUNK_BYTES, data.byteLength);
    stream.send(data.subarray(offset, end));
  }
}

function buildRpcAad(
  chainFingerprint: string | undefined,
  protocol: string,
  direction: "req" | "res"
): string {
  return `${chainFingerprint ?? ""}|${protocol}|${direction}`;
}

export async function registerDirectBlockProtocols(
  node: Awaited<ReturnType<typeof createHelia>>,
  blockstore: IDagBlockstore,
  options: RpcCipherOptions,
  mediaProvider?: IMediaBlockProvider | null
): Promise<void> {
  const cipher = options.wireCipher;
  const fp = options.chainFingerprint;

  const sendEncrypted = async (s: RawLibp2pStream, protocol: string, rawResp: Uint8Array) => {
    sendStreamChunked(s, await cipher.encrypt(rawResp, buildRpcAad(fp, protocol, "res")));
  };

  const handleBlock = (stream: unknown) =>
    serveCidRequest(stream as RawLibp2pStream, BLOCK_PROTOCOL_V2, options, async (cid) =>
      (await blockstore.has(cid)) ? blockstore.get(cid) : null
    );

  const handleCar = async (stream: unknown) => {
    const s = stream as RawLibp2pStream;
    const protocol = CAR_PROTOCOL_V2;
    const respond = (rawResp: Uint8Array) => sendEncrypted(s, protocol, rawResp);

    try {
      const rawReq = await readStreamBytes(s, MAX_CAR_REQ_BYTES);
      const reqBytes = await cipher.decrypt(rawReq, buildRpcAad(fp, protocol, "req"));
      const parsed = JSON.parse(UTF8_DECODER.decode(reqBytes)) as {
        rootCid?: string;
        knownCids?: string[];
      };
      if (typeof parsed.rootCid !== "string") {
        await respond(new Uint8Array([0]));
        return;
      }
      const rootCid = CID.parse(parsed.rootCid.trim());
      if (!(await blockstore.has(rootCid))) {
        await respond(new Uint8Array([0]));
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
      await respond(resp);
    } catch {
      try {
        await respond(new Uint8Array([0]));
      } catch {
        // ignore stream send error
      }
    } finally {
      await s.close().catch(() => {});
    }
  };

  await node.libp2p.handle(BLOCK_PROTOCOL_V2, (stream) => void handleBlock(stream), {
    runOnLimitedConnection: true,
  });
  await node.libp2p.handle(CAR_PROTOCOL_V2, (stream) => void handleCar(stream), {
    runOnLimitedConnection: true,
  });
  if (mediaProvider) {
    await node.libp2p.handle(
      MEDIA_PROTOCOL_V1,
      (stream) =>
        void serveCidRequest(stream as unknown as RawLibp2pStream, MEDIA_PROTOCOL_V1, options, (cid) =>
          mediaProvider.getMediaBlock(cid)
        ),
      { runOnLimitedConnection: true }
    );
  }
}

/** Responde um pedido cifrado `<cid>` com `[1, ...bytes]` ou `[0]` (não tem / erro). */
async function serveCidRequest(
  s: RawLibp2pStream,
  protocol: string,
  options: RpcCipherOptions,
  lookup: (cid: CID) => Promise<Uint8Array | null>
): Promise<void> {
  const respond = async (rawResp: Uint8Array) =>
    sendStreamChunked(s, await options.wireCipher.encrypt(rawResp, buildRpcAad(options.chainFingerprint, protocol, "res")));
  try {
    const rawReq = await readStreamBytes(s, MAX_BLOCK_REQ_BYTES);
    const reqBytes = await options.wireCipher.decrypt(rawReq, buildRpcAad(options.chainFingerprint, protocol, "req"));
    const block = await lookup(CID.parse(UTF8_DECODER.decode(reqBytes).trim()));
    if (block) {
      const resp = new Uint8Array(1 + block.byteLength);
      resp[0] = 1;
      resp.set(block, 1);
      await respond(resp);
    } else {
      await respond(new Uint8Array([0]));
    }
  } catch {
    try {
      await respond(new Uint8Array([0]));
    } catch {
      // ignore stream send error
    }
  } finally {
    await s.close().catch(() => {});
  }
}

export async function unregisterDirectBlockProtocols(
  node: Awaited<ReturnType<typeof createHelia>>
): Promise<void> {
  await node.libp2p.unhandle(BLOCK_PROTOCOL_V2).catch(() => {});
  await node.libp2p.unhandle(CAR_PROTOCOL_V2).catch(() => {});
  await node.libp2p.unhandle(MEDIA_PROTOCOL_V1).catch(() => {});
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

/** Pede `cid` aos peers em ordem; aceita a primeira resposta que passar em `accept`. */
async function requestCidFromPeers(
  node: Awaited<ReturnType<typeof createHelia>>,
  candidates: string[],
  protocol: string,
  cid: CID,
  options: RpcCipherOptions,
  accept: (bytes: Uint8Array) => Promise<boolean>
): Promise<Uint8Array | null> {
  const cipher = options.wireCipher;
  const plainReq = UTF8_ENCODER.encode(cid.toString());

  for (const peerIdStr of candidates) {
    try {
      const stream = await openPeerProtocolStream(node, peerIdStr, protocol, 8_000);
      sendStreamChunked(
        stream,
        await cipher.encrypt(plainReq, buildRpcAad(options.chainFingerprint, protocol, "req"))
      );
      await stream.close();
      const rawResp = await readStreamBytes(stream);
      const full = await cipher.decrypt(rawResp, buildRpcAad(options.chainFingerprint, protocol, "res"));
      if (full.byteLength < 1 || full[0] !== 1) continue;
      const bytes = full.slice(1);
      if (await accept(bytes)) return bytes;
    } catch {
      // tenta próximo peer
    }
  }
  return null;
}

export async function fetchBlockDirect(
  node: Awaited<ReturnType<typeof createHelia>>,
  blockstore: IDagBlockstore,
  candidates: string[],
  cid: CID,
  options: RpcCipherOptions
): Promise<Uint8Array | null> {
  const bytes = await requestCidFromPeers(node, candidates, BLOCK_PROTOCOL_V2, cid, options, async () => true);
  if (bytes) await blockstore.put(cid, bytes);
  return bytes;
}

/** Bloco de mídia conferido pelo hash do CID: resposta adulterada faz tentar o próximo peer. */
export async function fetchMediaBlockDirect(
  node: Awaited<ReturnType<typeof createHelia>>,
  candidates: string[],
  cid: CID,
  options: RpcCipherOptions
): Promise<Uint8Array | null> {
  return requestCidFromPeers(node, candidates, MEDIA_PROTOCOL_V1, cid, options, (bytes) =>
    mediaBlockMatchesCid(cid, bytes)
  );
}

export async function mediaBlockMatchesCid(cid: CID, bytes: Uint8Array): Promise<boolean> {
  if (cid.multihash.code !== sha256.code) return false;
  const digest = await sha256.digest(bytes);
  const expected = cid.multihash.digest;
  return digest.digest.length === expected.length && digest.digest.every((b, i) => b === expected[i]);
}

export async function fetchDagViaCar(
  node: Awaited<ReturnType<typeof createHelia>>,
  blockstore: IDagBlockstore,
  candidates: string[],
  rootCid: CID,
  stopAtCids: Set<string> | undefined,
  options: RpcCipherOptions
): Promise<number | null> {
  const cipher = options.wireCipher;
  const protocol = CAR_PROTOCOL_V2;
  const plainReq = UTF8_ENCODER.encode(
    JSON.stringify({
      rootCid: rootCid.toString(),
      // shortcut: até 6000 pontas cabem em MAX_CAR_REQ_BYTES; acima disso o excedente é reenviado (só custo, não erro)
      knownCids: stopAtCids ? Array.from(stopAtCids).slice(0, 6000) : [],
    })
  );

  for (const peerIdStr of candidates) {
    try {
      const stream = await openPeerProtocolStream(node, peerIdStr, protocol, 30_000);
      sendStreamChunked(
        stream,
        await cipher.encrypt(plainReq, buildRpcAad(options.chainFingerprint, protocol, "req"))
      );
      await stream.close();
      const rawResp = await readStreamBytes(stream);
      const full = await cipher.decrypt(rawResp, buildRpcAad(options.chainFingerprint, protocol, "res"));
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
      // tenta próximo peer
    }
  }
  return null;
}
