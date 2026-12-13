import * as dagCbor from "@ipld/dag-cbor";
import { CID } from "multiformats/cid";
import { sha256 } from "multiformats/hashes/sha2";
import type { IBinaryStorageAdapter } from "../git/storage-adapter";
import { cidToGitSha, DAG_CBOR_CODEC, gitShaToCid } from "./git-cid";
import type { GitIpldBlockstore } from "./git-ipld-blockstore";

export const REPO_ROOT_FORMAT = "extramobs-auditable-vault/git-ipld" as const;
const ROOT_CID_REL_PATH = ".git/ipld/ROOT_CID";

const UTF8_ENCODER = new TextEncoder();
const UTF8_DECODER = new TextDecoder("utf-8");

export interface IpldRepoRoot {
  version: 1;
  format: typeof REPO_ROOT_FORMAT;
  head: string;
  refs: Record<string, CID>;
}

/**
 * Codifica o manifesto determinístico `IpldRepoRoot` em `dag-cbor` (sem timestamps voláteis),
 * ordenando as chaves de `refs` para que repositórios idênticos produzam exatamente o mesmo CID.
 */
export async function encodeRepoRoot(
  head: string,
  refsByName: Record<string, string>
): Promise<{ cid: CID; bytes: Uint8Array; value: IpldRepoRoot }> {
  const sortedEntries = Object.entries(refsByName).sort(([a], [b]) =>
    a < b ? -1 : a > b ? 1 : 0
  );
  const refs: Record<string, CID> = {};
  for (const [refName, sha] of sortedEntries) {
    refs[refName] = gitShaToCid(sha);
  }

  const value: IpldRepoRoot = {
    version: 1,
    format: REPO_ROOT_FORMAT,
    head,
    refs,
  };

  const bytes = dagCbor.encode(value);
  const hash = await sha256.digest(bytes);
  const cid = CID.createV1(DAG_CBOR_CODEC, hash);
  return { cid, bytes, value };
}

export function decodeRepoRoot(bytes: Uint8Array): IpldRepoRoot {
  const decoded = dagCbor.decode<Partial<IpldRepoRoot>>(bytes);
  if (
    !decoded ||
    decoded.version !== 1 ||
    decoded.format !== REPO_ROOT_FORMAT ||
    typeof decoded.head !== "string" ||
    !decoded.refs ||
    typeof decoded.refs !== "object"
  ) {
    throw new Error("Bloco RepoRoot IPLD inválido ou incompatível.");
  }

  const normalizedRefs: Record<string, CID> = {};
  for (const [refName, rawCid] of Object.entries(decoded.refs)) {
    const cid = CID.asCID(rawCid);
    if (!cid) {
      throw new Error(`Ref "${refName}" no RepoRoot não contém um CID válido.`);
    }
    normalizedRefs[refName] = cid;
  }

  return {
    version: 1,
    format: REPO_ROOT_FORMAT,
    head: decoded.head,
    refs: normalizedRefs,
  };
}

export function repoRootRefsToShaMap(root: IpldRepoRoot): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [refName, cid] of Object.entries(root.refs)) {
    const sha = cidToGitSha(cid);
    if (sha) {
      out[refName] = sha;
    }
  }
  return out;
}

export async function publishRepoRoot(
  blockstore: GitIpldBlockstore,
  storage: IBinaryStorageAdapter,
  head: string,
  refsByName: Record<string, string>
): Promise<CID> {
  const { cid, bytes } = await encodeRepoRoot(head, refsByName);
  await blockstore.put(cid, bytes);
  await storage.writeBinary(ROOT_CID_REL_PATH, UTF8_ENCODER.encode(`${cid.toString()}\n`));

  const keepFile = blockstore.cborRelPath(cid);
  for (const fileRel of await blockstore.listCborBlockFiles()) {
    if (fileRel !== keepFile) {
      await storage.remove(fileRel);
    }
  }

  return cid;
}

export async function readCurrentRootCid(storage: IBinaryStorageAdapter): Promise<CID | null> {
  if (!(await storage.exists(ROOT_CID_REL_PATH))) return null;
  try {
    const text = UTF8_DECODER.decode(await storage.readBinary(ROOT_CID_REL_PATH)).trim();
    return text ? CID.parse(text) : null;
  } catch {
    return null;
  }
}

export async function readRepoRoot(
  blockstore: GitIpldBlockstore,
  storage: IBinaryStorageAdapter,
  cid?: CID
): Promise<{ cid: CID; root: IpldRepoRoot } | null> {
  const targetCid = cid ?? (await readCurrentRootCid(storage));
  if (!targetCid) return null;
  if (!(await blockstore.has(targetCid))) return null;

  const bytes = await blockstore.get(targetCid);
  return {
    cid: targetCid,
    root: decodeRepoRoot(bytes),
  };
}
