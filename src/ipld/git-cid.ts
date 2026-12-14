import { CID } from "multiformats/cid";
import * as Digest from "multiformats/hashes/digest";
import { bytesToHex, hexToBytes } from "extramobs-sync-chain";
import { parseTreeBuffer } from "../git/git-object-store";

export const GIT_RAW_CODEC = 0x78;
export const SHA1_MULTIHASH_CODE = 0x11;
export const DAG_CBOR_CODEC = 0x71;

const UTF8_DECODER = new TextDecoder("utf-8");

function indexOfZero(buf: Uint8Array): number {
  for (let i = 0; i < buf.length; i++) {
    if (buf[i] === 0) return i;
  }
  return -1;
}

/**
 * Converte um hash SHA-1 Git (40 chars hex) em CIDv1 com codec `git-raw` (`0x78`).
 */
export function gitShaToCid(sha: string): CID {
  const digestBytes = hexToBytes(sha);
  const multihash = Digest.create(SHA1_MULTIHASH_CODE, digestBytes);
  return CID.createV1(GIT_RAW_CODEC, multihash);
}

/**
 * Extrai o SHA-1 Git (40 chars hex) de um CID `git-raw` (`0x78` + `sha1`).
 * Retorna `null` para CIDs de outros codecs.
 */
export function cidToGitSha(cid: CID): string | null {
  if (
    cid.code !== GIT_RAW_CODEC ||
    cid.multihash.code !== SHA1_MULTIHASH_CODE ||
    cid.multihash.digest.length !== 20
  ) {
    return null;
  }
  return bytesToHex(cid.multihash.digest);
}

/**
 * Extrai todos os links IPLD (`git-raw` CIDs) referenciados por um objeto Git cru
 * (`<tipo> <tamanho>\0<corpo>`), permitindo traversal completo de commits e trees.
 */
export function extractGitObjectLinks(rawGitBytes: Uint8Array): CID[] {
  const nullIdx = indexOfZero(rawGitBytes);
  if (nullIdx === -1) return [];

  const header = UTF8_DECODER.decode(rawGitBytes.subarray(0, nullIdx));
  const spaceIdx = header.indexOf(" ");
  const type = spaceIdx !== -1 ? header.slice(0, spaceIdx) : header;
  const body = rawGitBytes.subarray(nullIdx + 1);

  if (type === "commit") {
    const text = UTF8_DECODER.decode(body);
    const links: CID[] = [];
    const treeMatch = text.match(/^tree\s+([0-9a-f]{40})/m);
    if (treeMatch) {
      links.push(gitShaToCid(treeMatch[1]));
    }
    for (const parentMatch of text.matchAll(/^parent\s+([0-9a-f]{40})/gm)) {
      links.push(gitShaToCid(parentMatch[1]));
    }
    return links;
  }

  if (type === "tree") {
    return parseTreeBuffer(body).map((entry) => gitShaToCid(entry.sha));
  }

  return [];
}
