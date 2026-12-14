import * as dagCbor from "@ipld/dag-cbor";
import { varint } from "multiformats";
import { CID } from "multiformats/cid";

export interface CarBlock {
  cid: CID;
  bytes: Uint8Array;
}

export interface DecodedCarV1 {
  roots: CID[];
  blocks: CarBlock[];
}

function encodeVarint(value: number): Uint8Array {
  const len = varint.encodingLength(value);
  const out = new Uint8Array(len);
  varint.encodeTo(value, out, 0);
  return out;
}

/**
 * Codifica blocos IPLD no formato padrão Content Addressable aRchive (CAR v1).
 */
export function encodeCarV1(roots: CID[], blocks: Iterable<CarBlock>): Uint8Array {
  const headerBytes = dagCbor.encode({
    version: 1,
    roots,
  });
  const headerLen = encodeVarint(headerBytes.byteLength);

  const chunks: Uint8Array[] = [headerLen, headerBytes];
  let totalLen = headerLen.byteLength + headerBytes.byteLength;

  for (const block of blocks) {
    const cidBytes = block.cid.bytes;
    const sectionLen = encodeVarint(cidBytes.byteLength + block.bytes.byteLength);
    chunks.push(sectionLen, cidBytes, block.bytes);
    totalLen += sectionLen.byteLength + cidBytes.byteLength + block.bytes.byteLength;
  }

  const out = new Uint8Array(totalLen);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

/**
 * Decodifica um arquivo CAR v1 em raízes + lista de blocos `{ cid, bytes }`.
 */
export function decodeCarV1(carBytes: Uint8Array): DecodedCarV1 {
  let offset = 0;
  const [headerLen, headerVarintBytes] = varint.decode(carBytes.subarray(offset));
  offset += headerVarintBytes;

  if (offset + headerLen > carBytes.byteLength) {
    throw new Error("Cabeçalho CAR v1 truncado.");
  }

  const header = dagCbor.decode<{ version?: number; roots?: unknown[] }>(
    carBytes.subarray(offset, offset + headerLen)
  );
  offset += headerLen;

  if (header?.version !== 1 || !Array.isArray(header.roots)) {
    throw new Error("Formato CAR inválido (esperado CAR v1).");
  }

  const roots = header.roots.map((r) => {
    const cid = CID.asCID(r);
    if (!cid) {
      throw new Error("Raiz inválida no cabeçalho CAR v1.");
    }
    return cid;
  });

  const blocks: CarBlock[] = [];
  while (offset < carBytes.byteLength) {
    const [sectionLen, sectionVarintBytes] = varint.decode(carBytes.subarray(offset));
    offset += sectionVarintBytes;

    if (offset + sectionLen > carBytes.byteLength) {
      throw new Error("Bloco CAR v1 truncado.");
    }

    const section = carBytes.subarray(offset, offset + sectionLen);
    offset += sectionLen;

    const [cid, cidRemainder] = CID.decodeFirst(section);
    const bytes = section.subarray(section.byteLength - cidRemainder.byteLength);
    blocks.push({ cid, bytes });
  }

  return { roots, blocks };
}
