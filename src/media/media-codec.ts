import { bytesToHex, hexToBytes, toArrayBuffer, UTF8_DECODER, UTF8_ENCODER } from "extramobs-sync-chain";
import { CID } from "multiformats/cid";
import * as raw from "multiformats/codecs/raw";
import { sha256 } from "multiformats/hashes/sha2";

/**
 * Cifra convergente das mídias: a chave sai do hash do conteúdo, então o mesmo arquivo gera sempre
 * os mesmos pedaços cifrados e os mesmos CIDs. Assim o aparelho não guarda a cópia cifrada da versão
 * atual: cifra o pedaço pedido na hora, a partir do arquivo do cofre. O hash (a chave) só existe no
 * ponteiro, dentro do histórico Git, que só circula entre aparelhos da cadeia.
 */
export const MEDIA_CHUNK_BYTES = 256 * 1024;
const KEY_INFO = UTF8_ENCODER.encode("extramobs-media-v1");
// Pedaço i usa o nonce i; o manifesto usa o último valor (nunca é índice de pedaço)
const MANIFEST_NONCE_INDEX = 0xffffffff;

export interface MediaManifest {
  v: 1;
  size: number;
  chunkBytes: number;
  chunks: string[];
}

export interface EncodedMedia {
  sha256Hex: string;
  size: number;
  manifestCid: string;
  manifestBytes: Uint8Array;
  chunkCids: string[];
}

export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  return bytesToHex(new Uint8Array(await globalThis.crypto.subtle.digest("SHA-256", toArrayBuffer(bytes))));
}

export async function rawCidOf(bytes: Uint8Array): Promise<CID> {
  return CID.create(1, raw.code, await sha256.digest(bytes));
}

/** Confere que os bytes são exatamente o bloco do CID (sha2-256, codec raw). */
export async function bytesMatchCid(cid: string, bytes: Uint8Array): Promise<boolean> {
  return (await rawCidOf(bytes)).toString() === cid;
}

export async function deriveMediaKey(contentSha256Hex: string): Promise<CryptoKey> {
  const subtle = globalThis.crypto.subtle;
  const base = await subtle.importKey("raw", toArrayBuffer(hexToBytes(contentSha256Hex)), "HKDF", false, [
    "deriveKey",
  ]);
  return subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt: new Uint8Array(0), info: KEY_INFO },
    base,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"]
  );
}

function nonceFor(index: number): Uint8Array {
  const iv = new Uint8Array(12);
  new DataView(iv.buffer).setUint32(8, index >>> 0);
  return iv;
}

async function encryptWith(key: CryptoKey, index: number, plain: Uint8Array): Promise<Uint8Array> {
  const iv = toArrayBuffer(nonceFor(index));
  return new Uint8Array(await globalThis.crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, toArrayBuffer(plain)));
}

async function decryptWith(key: CryptoKey, index: number, sealed: Uint8Array): Promise<Uint8Array> {
  const iv = toArrayBuffer(nonceFor(index));
  return new Uint8Array(await globalThis.crypto.subtle.decrypt({ name: "AES-GCM", iv }, key, toArrayBuffer(sealed)));
}

export function chunkCount(size: number): number {
  return Math.max(1, Math.ceil(size / MEDIA_CHUNK_BYTES));
}

function chunkSlice(content: Uint8Array, index: number): Uint8Array {
  return content.subarray(index * MEDIA_CHUNK_BYTES, Math.min(content.byteLength, (index + 1) * MEDIA_CHUNK_BYTES));
}

/** Pedaço `index` cifrado, recalculado a partir do conteúdo original (mesmo resultado sempre). */
export async function encryptMediaChunk(key: CryptoKey, content: Uint8Array, index: number): Promise<Uint8Array> {
  return encryptWith(key, index, chunkSlice(content, index));
}

/** Calcula os CIDs de todos os pedaços e o manifesto cifrado (descarta os pedaços cifrados). */
export async function encodeMedia(content: Uint8Array): Promise<EncodedMedia> {
  const hashHex = await sha256Hex(content);
  const key = await deriveMediaKey(hashHex);
  const chunkCids: string[] = [];
  for (let i = 0; i < chunkCount(content.byteLength); i++) {
    chunkCids.push((await rawCidOf(await encryptMediaChunk(key, content, i))).toString());
  }
  const manifest: MediaManifest = {
    v: 1,
    size: content.byteLength,
    chunkBytes: MEDIA_CHUNK_BYTES,
    chunks: chunkCids,
  };
  const manifestBytes = await encryptWith(key, MANIFEST_NONCE_INDEX, UTF8_ENCODER.encode(JSON.stringify(manifest)));
  return {
    sha256Hex: hashHex,
    size: content.byteLength,
    manifestCid: (await rawCidOf(manifestBytes)).toString(),
    manifestBytes,
    chunkCids,
  };
}

export async function decryptMediaManifest(key: CryptoKey, sealed: Uint8Array): Promise<MediaManifest> {
  const parsed = JSON.parse(UTF8_DECODER.decode(await decryptWith(key, MANIFEST_NONCE_INDEX, sealed))) as MediaManifest;
  if (
    parsed?.v !== 1 ||
    !Number.isSafeInteger(parsed.size) ||
    parsed.size < 0 ||
    parsed.chunkBytes !== MEDIA_CHUNK_BYTES ||
    !Array.isArray(parsed.chunks) ||
    parsed.chunks.length !== chunkCount(parsed.size) ||
    !parsed.chunks.every((c) => typeof c === "string")
  ) {
    throw new Error("Manifesto de mídia inválido.");
  }
  return parsed;
}

export async function decryptMediaChunk(key: CryptoKey, index: number, sealed: Uint8Array): Promise<Uint8Array> {
  return decryptWith(key, index, sealed);
}
