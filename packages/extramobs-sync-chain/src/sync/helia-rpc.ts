import { peerIdFromString } from "@libp2p/peer-id";
import type { createHelia } from "helia";
import { CID } from "multiformats/cid";
import { UTF8_DECODER, UTF8_ENCODER } from "../core/encoding";
import type { IWireCipher } from "../crypto/block-transform";
import { decodeCarV1, encodeCarV1 } from "../ipld/car-codec";
import type { IDagBlockstore } from "../ipld/dag-blockstore";

export const BLOCK_PROTOCOL = "/extramobs/block/1.0.0";
export const CAR_PROTOCOL = "/extramobs/car/1.0.0";
export const BLOCK_PROTOCOL_V2 = "/extramobs/block/2.0.0";
export const CAR_PROTOCOL_V2 = "/extramobs/car/2.0.0";

const STREAM_CHUNK_BYTES = 64 * 1024;
const MAX_BLOCK_REQ_BYTES = 4 * 1024;
const MAX_CAR_REQ_BYTES = 512 * 1024;

export interface RpcCipherOptions {
  wireCipher?: IWireCipher;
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
  options?: RpcCipherOptions
): Promise<void> {
  const cipher = options?.wireCipher;
  const fp = options?.chainFingerprint;

  const handleBlock = async (stream: unknown, encrypted: boolean) => {
    const s = stream as RawLibp2pStream;
    const protocol = encrypted ? BLOCK_PROTOCOL_V2 : BLOCK_PROTOCOL;
    const sendEncryptedOrPlain = async (rawResp: Uint8Array) => {
      if (encrypted && cipher) {
        const enc = await cipher.encrypt(rawResp, buildRpcAad(fp, protocol, "res"));
        sendStreamChunked(s, enc);
      } else {
        sendStreamChunked(s, rawResp);
      }
    };

    try {
      const rawReq = await readStreamBytes(s, encrypted ? MAX_BLOCK_REQ_BYTES : 512);
      const reqBytes =
        encrypted && cipher
          ? await cipher.decrypt(rawReq, buildRpcAad(fp, protocol, "req"))
          : rawReq;
      const cidStr = UTF8_DECODER.decode(reqBytes).trim();
      const parsedCid = CID.parse(cidStr);
      if (await blockstore.has(parsedCid)) {
        const block = await blockstore.get(parsedCid);
        const resp = new Uint8Array(1 + block.byteLength);
        resp[0] = 1;
        resp.set(block, 1);
        await sendEncryptedOrPlain(resp);
      } else {
        await sendEncryptedOrPlain(new Uint8Array([0]));
      }
    } catch {
      try {
        await sendEncryptedOrPlain(new Uint8Array([0]));
      } catch {
        // ignore stream send error
      }
    } finally {
      await s.close().catch(() => {});
    }
  };

  const handleCar = async (stream: unknown, encrypted: boolean) => {
    const s = stream as RawLibp2pStream;
    const protocol = encrypted ? CAR_PROTOCOL_V2 : CAR_PROTOCOL;
    const sendEncryptedOrPlain = async (rawResp: Uint8Array) => {
      if (encrypted && cipher) {
        const enc = await cipher.encrypt(rawResp, buildRpcAad(fp, protocol, "res"));
        sendStreamChunked(s, enc);
      } else {
        sendStreamChunked(s, rawResp);
      }
    };

    try {
      const rawReq = await readStreamBytes(s, MAX_CAR_REQ_BYTES);
      const reqBytes =
        encrypted && cipher
          ? await cipher.decrypt(rawReq, buildRpcAad(fp, protocol, "req"))
          : rawReq;
      const parsed = JSON.parse(UTF8_DECODER.decode(reqBytes)) as {
        rootCid?: string;
        knownCids?: string[];
      };
      if (typeof parsed.rootCid !== "string") {
        await sendEncryptedOrPlain(new Uint8Array([0]));
        return;
      }
      const rootCid = CID.parse(parsed.rootCid.trim());
      if (!(await blockstore.has(rootCid))) {
        await sendEncryptedOrPlain(new Uint8Array([0]));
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
      await sendEncryptedOrPlain(resp);
    } catch {
      try {
        await sendEncryptedOrPlain(new Uint8Array([0]));
      } catch {
        // ignore stream send error
      }
    } finally {
      await s.close().catch(() => {});
    }
  };

  if (cipher) {
    await node.libp2p.handle(
      BLOCK_PROTOCOL_V2,
      (stream) => void handleBlock(stream, true),
      { runOnLimitedConnection: true }
    );
    await node.libp2p.handle(
      CAR_PROTOCOL_V2,
      (stream) => void handleCar(stream, true),
      { runOnLimitedConnection: true }
    );
    return;
  }

  await node.libp2p.handle(
    BLOCK_PROTOCOL,
    (stream) => void handleBlock(stream, false),
    { runOnLimitedConnection: true }
  );
  await node.libp2p.handle(
    CAR_PROTOCOL,
    (stream) => void handleCar(stream, false),
    { runOnLimitedConnection: true }
  );
}

export async function unregisterDirectBlockProtocols(
  node: Awaited<ReturnType<typeof createHelia>>
): Promise<void> {
  await node.libp2p.unhandle(BLOCK_PROTOCOL).catch(() => {});
  await node.libp2p.unhandle(CAR_PROTOCOL).catch(() => {});
  await node.libp2p.unhandle(BLOCK_PROTOCOL_V2).catch(() => {});
  await node.libp2p.unhandle(CAR_PROTOCOL_V2).catch(() => {});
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
  blockstore: IDagBlockstore,
  candidates: string[],
  cid: CID,
  options?: RpcCipherOptions
): Promise<Uint8Array | null> {
  const cipher = options?.wireCipher;
  const protocol = cipher ? BLOCK_PROTOCOL_V2 : BLOCK_PROTOCOL;
  const plainReq = UTF8_ENCODER.encode(cid.toString());

  for (const peerIdStr of candidates) {
    try {
      const stream = await openPeerProtocolStream(node, peerIdStr, protocol, 8_000);
      const reqPayload = cipher
        ? await cipher.encrypt(plainReq, buildRpcAad(options?.chainFingerprint, protocol, "req"))
        : plainReq;
      sendStreamChunked(stream, reqPayload);
      await stream.close();
      const rawResp = await readStreamBytes(stream);
      const full = cipher
        ? await cipher.decrypt(rawResp, buildRpcAad(options?.chainFingerprint, protocol, "res"))
        : rawResp;
      if (full.byteLength < 1 || full[0] !== 1) continue;
      const blockBytes = full.slice(1);
      await blockstore.put(cid, blockBytes);
      return blockBytes;
    } catch {
      // tenta próximo peer
    }
  }
  return null;
}

export async function fetchDagViaCar(
  node: Awaited<ReturnType<typeof createHelia>>,
  blockstore: IDagBlockstore,
  candidates: string[],
  rootCid: CID,
  stopAtCids?: Set<string>,
  options?: RpcCipherOptions
): Promise<number | null> {
  const cipher = options?.wireCipher;
  const protocol = cipher ? CAR_PROTOCOL_V2 : CAR_PROTOCOL;
  const plainReq = UTF8_ENCODER.encode(
    JSON.stringify({
      rootCid: rootCid.toString(),
      knownCids: stopAtCids ? Array.from(stopAtCids).slice(0, 2000) : [],
    })
  );

  for (const peerIdStr of candidates) {
    try {
      const stream = await openPeerProtocolStream(node, peerIdStr, protocol, 30_000);
      const reqPayload = cipher
        ? await cipher.encrypt(plainReq, buildRpcAad(options?.chainFingerprint, protocol, "req"))
        : plainReq;
      sendStreamChunked(stream, reqPayload);
      await stream.close();
      const rawResp = await readStreamBytes(stream);
      const full = cipher
        ? await cipher.decrypt(rawResp, buildRpcAad(options?.chainFingerprint, protocol, "res"))
        : rawResp;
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
