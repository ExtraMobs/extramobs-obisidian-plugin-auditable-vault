import * as dagCbor from "@ipld/dag-cbor";
import { CID } from "multiformats/cid";
import { sha256 } from "multiformats/hashes/sha2";
import {
  HYBRID_SIG_ALG,
  type IRootSigner,
  type IRootVerifier,
  type RepoRootHybridSignature,
  type RepoResetState,
} from "extramobs-sync-chain";
import type { IBinaryStorageAdapter } from "../git/storage-adapter";
import { cidToGitSha, DAG_CBOR_CODEC, gitShaToCid } from "./git-cid";
import type { GitIpldBlockstore } from "./git-ipld-blockstore";

export const REPO_ROOT_FORMAT = "extramobs-auditable-vault/git-ipld" as const;
const ROOT_CID_REL_PATH = ".git/ipld/ROOT_CID";

const UTF8_ENCODER = new TextEncoder();
const UTF8_DECODER = new TextDecoder("utf-8");

export interface RepoRootPeer {
  ipnsKey: string;
  deviceName: string;
  addedAt: number;
  lastActiveAt?: number;
  removedAt?: number;
}

export function isPeerActive(peer: RepoRootPeer): boolean {
  const activeTs = peer.lastActiveAt ?? peer.addedAt;
  return !peer.removedAt || activeTs > peer.removedAt;
}

export function mergePeerRecord(
  prev: RepoRootPeer | undefined,
  next: RepoRootPeer
): RepoRootPeer {
  const prevActive = prev ? (prev.lastActiveAt ?? prev.addedAt) : 0;
  const nextActive = next.lastActiveAt ?? next.addedAt;
  const lastActiveAt = Math.max(prevActive, nextActive);
  const addedAt = prev ? Math.min(prev.addedAt, next.addedAt) : next.addedAt;
  const deviceName =
    nextActive >= prevActive && next.deviceName
      ? next.deviceName
      : prev?.deviceName || next.deviceName;

  let removedAt: number | undefined;
  if (typeof prev?.removedAt === "number" && typeof next.removedAt === "number") {
    removedAt = Math.max(prev.removedAt, next.removedAt);
  } else if (typeof prev?.removedAt === "number") {
    removedAt = prev.removedAt;
  } else if (typeof next.removedAt === "number") {
    removedAt = next.removedAt;
  }

  const merged: RepoRootPeer = {
    ipnsKey: next.ipnsKey,
    deviceName,
    addedAt,
  };
  if (typeof prev?.lastActiveAt === "number" || typeof next.lastActiveAt === "number") {
    merged.lastActiveAt = lastActiveAt;
  }
  if (typeof removedAt === "number") {
    merged.removedAt = removedAt;
  }
  return merged;
}

export interface IpldRepoRoot {
  version: 1 | 2;
  format: typeof REPO_ROOT_FORMAT;
  head: string;
  refs: Record<string, CID>;
  peers?: RepoRootPeer[];
  lastReset?: RepoResetState;
  signature?: RepoRootHybridSignature;
}

export interface EncodeRepoRootOptions {
  peers?: RepoRootPeer[];
  lastReset?: RepoResetState | null;
  signer?: IRootSigner | null;
}

function normalizeSortedRefs(refsByName: Record<string, string>): Record<string, CID> {
  const sortedEntries = Object.entries(refsByName).sort(([a], [b]) =>
    a < b ? -1 : a > b ? 1 : 0
  );
  const refs: Record<string, CID> = {};
  for (const [refName, sha] of sortedEntries) {
    refs[refName] = gitShaToCid(sha);
  }
  return refs;
}

function normalizeSortedPeers(peers?: RepoRootPeer[]): RepoRootPeer[] {
  if (!peers || peers.length === 0) return [];
  const byIpns = new Map<string, RepoRootPeer>();
  for (const peer of peers) {
    if (!peer.ipnsKey) continue;
    const prev = byIpns.get(peer.ipnsKey);
    byIpns.set(peer.ipnsKey, mergePeerRecord(prev, peer));
  }
  return Array.from(byIpns.values()).sort((a, b) => a.ipnsKey.localeCompare(b.ipnsKey));
}

function normalizeResetState(reset: RepoResetState): RepoResetState {
  return {
    resetId: reset.resetId,
    resetAt: reset.resetAt,
    clearVault: Boolean(reset.clearVault),
    resetByIpns: reset.resetByIpns,
    resetByDeviceName: reset.resetByDeviceName,
  };
}

export function isResetNewer(
  candidate?: RepoResetState | null,
  baseline?: RepoResetState | null
): boolean {
  if (!candidate || !candidate.resetId || candidate.resetAt <= 0) return false;
  if (!baseline || !baseline.resetId || baseline.resetAt <= 0) return true;
  if (candidate.resetAt !== baseline.resetAt) {
    return candidate.resetAt > baseline.resetAt;
  }
  return candidate.resetId > baseline.resetId;
}

function buildCanonicalUnsignedV2(
  head: string,
  refs: Record<string, CID>,
  peers: RepoRootPeer[],
  lastReset?: RepoResetState | null
): Omit<IpldRepoRoot, "signature"> {
  return {
    version: 2,
    format: REPO_ROOT_FORMAT,
    head,
    refs,
    peers,
    ...(lastReset ? { lastReset: normalizeResetState(lastReset) } : {}),
  };
}

/**
 * Codifica o manifesto `IpldRepoRoot` em `dag-cbor`:
 * - `version: 1` quando sem `peers` e sem `signer` (determinismo puro da v0.0.2).
 * - `version: 2` quando há `peers` ou assinatura híbrida (`Ed25519 + ML-DSA-65`) no primeiro nível.
 */
export async function encodeRepoRoot(
  head: string,
  refsByName: Record<string, string>,
  options?: EncodeRepoRootOptions
): Promise<{ cid: CID; bytes: Uint8Array; value: IpldRepoRoot }> {
  const refs = normalizeSortedRefs(refsByName);
  const peers = normalizeSortedPeers(options?.peers);
  const lastReset = options?.lastReset ? normalizeResetState(options.lastReset) : undefined;
  const signer = options?.signer ?? null;

  let value: IpldRepoRoot;
  if (peers.length === 0 && !signer && !lastReset) {
    value = {
      version: 1,
      format: REPO_ROOT_FORMAT,
      head,
      refs,
    };
  } else {
    const unsigned = buildCanonicalUnsignedV2(head, refs, peers, lastReset);
    if (signer) {
      const canonicalBytes = dagCbor.encode(unsigned);
      const signature = await signer.signPayload(canonicalBytes);
      value = { ...unsigned, signature };
    } else {
      value = unsigned;
    }
  }

  const bytes = dagCbor.encode(value);
  const hash = await sha256.digest(bytes);
  const cid = CID.createV1(DAG_CBOR_CODEC, hash);
  return { cid, bytes, value };
}

export function decodeRepoRoot(bytes: Uint8Array): IpldRepoRoot {
  const decoded = dagCbor.decode<Partial<IpldRepoRoot>>(bytes);
  if (
    !decoded ||
    (decoded.version !== 1 && decoded.version !== 2) ||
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

  const peers = Array.isArray(decoded.peers)
    ? normalizeSortedPeers(
        decoded.peers
          .filter(
            (p): p is RepoRootPeer =>
              Boolean(p) &&
              typeof p.ipnsKey === "string" &&
              typeof p.deviceName === "string" &&
              typeof p.addedAt === "number"
          )
          .map((p) => {
            const mapped: RepoRootPeer = {
              ipnsKey: p.ipnsKey,
              deviceName: p.deviceName,
              addedAt: p.addedAt,
            };
            if (typeof p.lastActiveAt === "number") mapped.lastActiveAt = p.lastActiveAt;
            if (typeof p.removedAt === "number") mapped.removedAt = p.removedAt;
            return mapped;
          })
      )
    : undefined;

  let lastReset: RepoResetState | undefined;
  const rawReset = (decoded as Partial<IpldRepoRoot>).lastReset;
  if (
    rawReset &&
    typeof rawReset === "object" &&
    typeof rawReset.resetId === "string" &&
    typeof rawReset.resetAt === "number" &&
    typeof rawReset.resetByIpns === "string" &&
    typeof rawReset.resetByDeviceName === "string"
  ) {
    lastReset = normalizeResetState({
      resetId: rawReset.resetId,
      resetAt: rawReset.resetAt,
      clearVault: Boolean(rawReset.clearVault),
      resetByIpns: rawReset.resetByIpns,
      resetByDeviceName: rawReset.resetByDeviceName,
    });
  }

  let signature: RepoRootHybridSignature | undefined;
  if (decoded.signature && typeof decoded.signature === "object") {
    const s = decoded.signature as Partial<RepoRootHybridSignature>;
    if (
      s.alg === HYBRID_SIG_ALG &&
      s.ed25519PubKey instanceof Uint8Array &&
      s.mlDsaPubKey instanceof Uint8Array &&
      s.ed25519Sig instanceof Uint8Array &&
      s.mlDsaSig instanceof Uint8Array
    ) {
      signature = {
        alg: HYBRID_SIG_ALG,
        ed25519PubKey: s.ed25519PubKey,
        mlDsaPubKey: s.mlDsaPubKey,
        ed25519Sig: s.ed25519Sig,
        mlDsaSig: s.mlDsaSig,
      };
    }
  }

  return {
    version: decoded.version,
    format: REPO_ROOT_FORMAT,
    head: decoded.head,
    refs: normalizedRefs,
    ...(peers !== undefined ? { peers } : {}),
    ...(lastReset !== undefined ? { lastReset } : {}),
    ...(signature !== undefined ? { signature } : {}),
  };
}

/**
 * Valida a assinatura híbrida `Ed25519 + ML-DSA-65` no primeiro nível do `RepoRoot` (`dag-cbor`)
 * antes de aceitar blocos ou refs de um anúncio GossipSub.
 */
export async function verifyRepoRootBytes(
  bytes: Uint8Array,
  verifier: IRootVerifier
): Promise<{ ok: boolean; root?: IpldRepoRoot; reason?: string }> {
  let root: IpldRepoRoot;
  try {
    root = decodeRepoRoot(bytes);
  } catch (err) {
    return {
      ok: false,
      reason: err instanceof Error ? err.message : "RepoRoot CBOR inválido.",
    };
  }

  if (!root.signature) {
    return { ok: false, reason: "RepoRoot sem campo signature." };
  }

  const unsigned = buildCanonicalUnsignedV2(
    root.head,
    root.refs,
    root.peers ?? [],
    root.lastReset ?? null
  );
  const canonicalBytes = dagCbor.encode(unsigned);
  const valid = await verifier.verifyPayload(canonicalBytes, root.signature);
  if (!valid) {
    return { ok: false, reason: "Assinatura híbrida Ed25519+ML-DSA-65 inválida ou chave divergente." };
  }

  return { ok: true, root };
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
  refsByName: Record<string, string>,
  options?: EncodeRepoRootOptions
): Promise<CID> {
  const { cid, bytes } = await encodeRepoRoot(head, refsByName, options);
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
