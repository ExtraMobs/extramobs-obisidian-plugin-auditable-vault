#!/usr/bin/env node
/**
 * Git Remote Helper nativo para o protocolo `extramobs-ipld://`.
 *
 * Permite que o `git` CLI (`git clone`, `git fetch`, `git ls-remote`) consuma
 * diretamente um pacote CAR v1 ou o diretório `audit-repo/` gerado pelo plugin
 * através do grafo IPLD (`dag-cbor` RepoRoot + `git-raw` 0x78).
 *
 * Uso (colocando `tools/` no PATH ou via symlink `git-remote-extramobs-ipld`):
 *   git ls-remote extramobs-ipld://C:/caminho/para/backup.car
 *   git clone extramobs-ipld://C:/caminho/para/audit-repo destino
 */
import * as dagCbor from "@ipld/dag-cbor";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import process from "node:process";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { unzlibSync, zlibSync } from "node:zlib";
import { varint } from "multiformats";
import { CID } from "multiformats/cid";
import * as Digest from "multiformats/hashes/digest";

const GIT_RAW_CODEC = 0x78;
const SHA1_CODE = 0x11;
const DAG_CBOR_CODEC = 0x71;
const UTF8_DECODER = new TextDecoder("utf-8");

function bytesToHex(bytes) {
  let out = "";
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i].toString(16).padStart(2, "0");
  }
  return out;
}

function hexToBytes(hex) {
  const clean = hex.trim().toLowerCase();
  const out = new Uint8Array(20);
  for (let i = 0; i < 20; i++) {
    out[i] = Number.parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function gitShaToCid(sha) {
  return CID.createV1(GIT_RAW_CODEC, Digest.create(SHA1_CODE, hexToBytes(sha)));
}

function cidToGitSha(cid) {
  if (cid.code !== GIT_RAW_CODEC || cid.multihash.code !== SHA1_CODE || cid.multihash.digest.length !== 20) {
    return null;
  }
  return bytesToHex(cid.multihash.digest);
}

function decodeCarV1(carBytes) {
  let offset = 0;
  const [headerLen, headerVarintBytes] = varint.decode(carBytes.subarray(offset));
  offset += headerVarintBytes;
  const header = dagCbor.decode(carBytes.subarray(offset, offset + headerLen));
  offset += headerLen;

  const roots = header.roots.map((r) => CID.asCID(r));
  const blocks = new Map();
  while (offset < carBytes.byteLength) {
    const [sectionLen, sectionVarintBytes] = varint.decode(carBytes.subarray(offset));
    offset += sectionVarintBytes;
    const section = carBytes.subarray(offset, offset + sectionLen);
    offset += sectionLen;
    const [cid, rem] = CID.decodeFirst(section);
    const bytes = section.subarray(section.byteLength - rem.byteLength);
    blocks.set(cid.toString(), { cid, bytes });
  }
  return { roots, blocks };
}

function parseTreeEntries(buf) {
  const entries = [];
  let offset = 0;
  while (offset < buf.length) {
    const spaceIdx = buf.indexOf(0x20, offset);
    const nullIdx = spaceIdx === -1 ? -1 : buf.indexOf(0x00, spaceIdx + 1);
    if (spaceIdx === -1 || nullIdx === -1 || nullIdx + 21 > buf.length) break;
    const sha = bytesToHex(buf.subarray(nullIdx + 1, nullIdx + 21));
    entries.push(sha);
    offset = nullIdx + 21;
  }
  return entries;
}

function extractGitLinks(raw) {
  const nullIdx = raw.indexOf(0);
  if (nullIdx === -1) return [];
  const header = UTF8_DECODER.decode(raw.subarray(0, nullIdx));
  const type = header.split(" ")[0];
  const body = raw.subarray(nullIdx + 1);

  if (type === "commit") {
    const text = UTF8_DECODER.decode(body);
    const links = [];
    const treeMatch = text.match(/^tree\s+([0-9a-f]{40})/m);
    if (treeMatch) links.push(gitShaToCid(treeMatch[1]));
    for (const parentMatch of text.matchAll(/^parent\s+([0-9a-f]{40})/gm)) {
      links.push(gitShaToCid(parentMatch[1]));
    }
    return links;
  }
  if (type === "tree") {
    return parseTreeEntries(body).map((sha) => gitShaToCid(sha));
  }
  return [];
}

function stripProtocol(url) {
  const raw = url.replace(/^extramobs-ipld:\/\//i, "");
  return resolve(raw);
}

function loadSource(sourcePath) {
  if (!existsSync(sourcePath)) {
    throw new Error(`Fonte IPLD não encontrada: ${sourcePath}`);
  }
  const st = statSync(sourcePath);
  if (st.isFile()) {
    const car = decodeCarV1(new Uint8Array(readFileSync(sourcePath)));
    const rootCid = car.roots[0];
    const rootBlock = car.blocks.get(rootCid.toString());
    if (!rootBlock) throw new Error("RepoRoot ausente no arquivo CAR.");
    const repoRoot = dagCbor.decode(rootBlock.bytes);
    return {
      repoRoot,
      getGitRaw(cid) {
        return car.blocks.get(cid.toString())?.bytes ?? null;
      },
    };
  }

  const rootCidStr = readFileSync(resolveRootPointerPath(sourcePath), "utf8").trim();
  const rootCid = CID.parse(rootCidStr);
  const rootBlockPath = join(sourcePath, ".git", "ipld", "blocks", `${rootCid.toString()}.cbor`);
  const repoRoot = dagCbor.decode(new Uint8Array(readFileSync(rootBlockPath)));
  return {
    repoRoot,
    getGitRaw(cid) {
      if (cid.code !== GIT_RAW_CODEC && cid.code !== DAG_CBOR_CODEC) return null;
      const sha = cidToGitSha(cid);
      if (!sha) return null;
      const objPath = join(sourcePath, ".git", "objects", sha.slice(0, 2), sha.slice(2));
      if (!existsSync(objPath)) return null;
      return new Uint8Array(unzlibSync(readFileSync(objPath)));
    },
  };
}

function writeObjectToGitDir(gitDir, sha, rawBytes) {
  const objPath = join(gitDir, "objects", sha.slice(0, 2), sha.slice(2));
  if (existsSync(objPath)) return;
  mkdirSync(dirname(objPath), { recursive: true });
  writeFileSync(objPath, zlibSync(rawBytes));
}

/** Ponteiro de raiz mais recente: `.git/ipld/roots/<ipns>` (um por dispositivo) ou o legado `ROOT_CID`. */
function resolveRootPointerPath(sourcePath) {
  const rootsDir = join(sourcePath, ".git", "ipld", "roots");
  if (existsSync(rootsDir)) {
    const newest = readdirSync(rootsDir)
      .map((name) => join(rootsDir, name))
      .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)[0];
    if (newest) return newest;
  }
  return join(sourcePath, ".git", "ipld", "ROOT_CID");
}

async function main() {
  const url = process.argv[3] || process.argv[2];
  if (!url) {
    process.stderr.write("Uso: git-remote-extramobs-ipld <remote> <extramobs-ipld://caminho>\n");
    process.exit(1);
  }

  const source = loadSource(stripProtocol(url));
  const gitDir = process.env.GIT_DIR ? resolve(process.env.GIT_DIR) : resolve(".git");

  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  const pendingFetchShas = [];

  const flushFetchBatch = () => {
    const queue = pendingFetchShas.map((sha) => gitShaToCid(sha));
    const visited = new Set();
    while (queue.length > 0) {
      const cid = queue.shift();
      const sha = cidToGitSha(cid);
      if (!sha || visited.has(sha)) continue;
      visited.add(sha);

      const raw = source.getGitRaw(cid);
      if (!raw) {
        throw new Error(`Objeto IPLD git-raw ausente na origem: ${sha}`);
      }
      writeObjectToGitDir(gitDir, sha, raw);
      for (const link of extractGitLinks(raw)) {
        queue.push(link);
      }
    }
    pendingFetchShas.length = 0;
    process.stdout.write("\n");
  };

  for await (const line of rl) {
    if (line === "capabilities") {
      process.stdout.write("fetch\n\n");
    } else if (line === "list" || line === "list for-push") {
      for (const [refName, rawCid] of Object.entries(source.repoRoot.refs)) {
        const cid = CID.asCID(rawCid);
        const sha = cid ? cidToGitSha(cid) : null;
        if (sha) {
          process.stdout.write(`${sha} ${refName}\n`);
        }
      }
      if (source.repoRoot.head) {
        process.stdout.write(`@${source.repoRoot.head} HEAD\n`);
      }
      process.stdout.write("\n");
    } else if (line.startsWith("fetch ")) {
      const [, sha] = line.split(" ");
      if (sha) pendingFetchShas.push(sha);
    } else if (line === "") {
      if (pendingFetchShas.length > 0) {
        flushFetchBatch();
      } else {
        break;
      }
    }
  }
}

const isCli = process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
if (isCli) {
  main().catch((err) => {
    process.stderr.write(`${err?.stack || err}\n`);
    process.exit(1);
  });
}
