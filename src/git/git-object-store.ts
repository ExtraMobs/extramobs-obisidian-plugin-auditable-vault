import { unzlibSync, zlibSync } from "fflate";
import {
  bytesToHex,
  hexToBytes as decodeHex,
  HybridClock,
  toArrayBuffer,
  UTF8_DECODER,
  UTF8_ENCODER,
} from "extramobs-sync-chain";
import { isTrackedHistoryPath } from "../vault/tracked-files";
import { normalizeVaultPath } from "./branch-naming";
import { joinPosix, type IBinaryStorageAdapter } from "./storage-adapter";
import type { AuditCommit } from "./types";

export type GitObjectType = "blob" | "tree" | "commit" | "tag";

export interface GitRawObject {
  type: GitObjectType | string;
  body: Uint8Array;
  raw: Uint8Array;
}

export interface TreeEntry {
  kind: "blob" | "tree";
  mode: "100644" | "40000";
  sha: string;
  name: string;
}

export interface WriteCommitParams {
  treeSha: string;
  parentShas: string[];
  authorName: string;
  authorEmail: string;
  message: string;
  timestampSec?: number;
}

function indexOfByte(buf: Uint8Array, byte: number, start = 0): number {
  for (let i = start; i < buf.length; i++) {
    if (buf[i] === byte) return i;
  }
  return -1;
}

function hexToBytes(hex: string): Uint8Array {
  return decodeHex(hex, `SHA-1 inválido: ${hex}`);
}

function compareGitTreeEntries(
  a: { mode: "100644" | "40000"; name: string },
  b: { mode: "100644" | "40000"; name: string }
): number {
  const aBytes = UTF8_ENCODER.encode(a.mode === "40000" ? `${a.name}/` : a.name);
  const bBytes = UTF8_ENCODER.encode(b.mode === "40000" ? `${b.name}/` : b.name);
  const minLen = Math.min(aBytes.length, bBytes.length);
  for (let i = 0; i < minLen; i++) {
    if (aBytes[i] !== bBytes[i]) {
      return aBytes[i] - bBytes[i];
    }
  }
  return aBytes.length - bBytes.length;
}

const TREE_LINE_RE = /^tree\s+([0-9a-f]{40})/m;

/** SHA da árvore raiz no texto de um commit. */
function parseTreeSha(commitText: string | null | undefined): string | null {
  return commitText?.match(TREE_LINE_RE)?.[1] ?? null;
}

function sanitizeIdentityField(value: string, fallback: string): string {
  const cleaned = value.replace(/[<>\r\n]+/g, " ").trim();
  return cleaned.length > 0 ? cleaned : fallback;
}

export function encodeGitObject(type: GitObjectType, body: Uint8Array): Uint8Array {
  const header = UTF8_ENCODER.encode(`${type} ${body.byteLength}\0`);
  const raw = new Uint8Array(header.byteLength + body.byteLength);
  raw.set(header, 0);
  raw.set(body, header.byteLength);
  return raw;
}

export async function hashGitRawBytes(raw: Uint8Array): Promise<string> {
  const digest = await globalThis.crypto.subtle.digest("SHA-1", toArrayBuffer(raw));
  return bytesToHex(new Uint8Array(digest));
}

export function parseTreeBuffer(buf: Uint8Array): TreeEntry[] {
  const entries: TreeEntry[] = [];
  let offset = 0;
  while (offset < buf.length) {
    const spaceIdx = indexOfByte(buf, 0x20, offset);
    const nullIdx = spaceIdx === -1 ? -1 : indexOfByte(buf, 0x00, spaceIdx + 1);
    if (spaceIdx === -1 || nullIdx === -1 || nullIdx + 21 > buf.length) break;

    const rawMode = UTF8_DECODER.decode(buf.subarray(offset, spaceIdx));
    const name = UTF8_DECODER.decode(buf.subarray(spaceIdx + 1, nullIdx));
    const sha = bytesToHex(buf.subarray(nullIdx + 1, nullIdx + 21));
    const isTree = rawMode === "40000" || rawMode === "040000";

    entries.push({
      kind: isTree ? "tree" : "blob",
      mode: isTree ? "40000" : "100644",
      sha,
      name,
    });
    offset = nullIdx + 21;
  }
  return entries;
}

/**
 * Armazenamento direto de objetos Git (`.git/objects/xx/yyyy...`) em disco
 * via `IBinaryStorageAdapter`, `fflate` e `crypto.subtle` (Desktop e Mobile, zero RAM mirror).
 */
export class GitObjectStore {
  constructor(
    private readonly storage: IBinaryStorageAdapter,
    private readonly clock: HybridClock = new HybridClock()
  ) {}

  objectRelPath(sha: string): string {
    const clean = sha.trim().toLowerCase();
    return joinPosix(".git/objects", clean.slice(0, 2), clean.slice(2));
  }

  /** Presente e legível: arquivo vazio ou corrompido (gravação interrompida) conta como ausente, para ser baixado de novo. */
  async hasObject(sha: string): Promise<boolean> {
    if (!/^[0-9a-f]{40}$/i.test(sha)) return false;
    return (await this.readRawObject(sha)) !== null;
  }

  async writeRawGitBytes(raw: Uint8Array, expectedSha?: string): Promise<string> {
    const sha = await hashGitRawBytes(raw);
    if (expectedSha && expectedSha.toLowerCase() !== sha) {
      throw new Error(`SHA-1 divergente ao gravar objeto Git: esperado ${expectedSha}, obtido ${sha}`);
    }

    if (!(await this.hasObject(sha))) {
      await this.storage.writeBinary(this.objectRelPath(sha), zlibSync(raw));
    }
    return sha;
  }

  async writeRawObject(type: GitObjectType, body: Uint8Array): Promise<string> {
    const raw = encodeGitObject(type, body);
    return this.writeRawGitBytes(raw);
  }

  async readRawObject(sha: string): Promise<GitRawObject | null> {
    const clean = sha.trim().toLowerCase();
    if (!/^[0-9a-f]{40}$/.test(clean)) return null;

    const relPath = this.objectRelPath(clean);
    if (!(await this.storage.exists(relPath))) return null;

    try {
      const compressed = await this.storage.readBinary(relPath);
      const raw = unzlibSync(compressed);
      const nullIdx = indexOfByte(raw, 0);
      if (nullIdx === -1) return null;

      const header = UTF8_DECODER.decode(raw.subarray(0, nullIdx));
      const spaceIdx = header.indexOf(" ");
      const type = spaceIdx !== -1 ? header.slice(0, spaceIdx) : header;
      return { type, body: raw.subarray(nullIdx + 1), raw };
    } catch {
      return null;
    }
  }

  async writeBlob(content: string | Uint8Array): Promise<string> {
    const bytes = typeof content === "string" ? UTF8_ENCODER.encode(content) : content;
    return this.writeRawObject("blob", bytes);
  }

  async writeTree(
    entries: Array<{ mode: "100644" | "40000"; name: string; sha: string }>
  ): Promise<string> {
    const sorted = [...entries].sort(compareGitTreeEntries);
    const chunks: Uint8Array[] = [];
    let totalLen = 0;

    for (const entry of sorted) {
      const prefix = UTF8_ENCODER.encode(`${entry.mode} ${entry.name}\0`);
      const shaBytes = hexToBytes(entry.sha);
      chunks.push(prefix, shaBytes);
      totalLen += prefix.byteLength + shaBytes.byteLength;
    }

    const body = new Uint8Array(totalLen);
    let offset = 0;
    for (const chunk of chunks) {
      body.set(chunk, offset);
      offset += chunk.byteLength;
    }

    return this.writeRawObject("tree", body);
  }

  async writeTreeForSingleFile(vaultPath: string, blobSha: string): Promise<string> {
    const segments = normalizeVaultPath(vaultPath).split("/").filter(Boolean);
    if (segments.length === 0) {
      throw new Error(`Caminho inválido para tree Git: "${vaultPath}"`);
    }

    let currentSha = blobSha;
    let currentMode: "100644" | "40000" = "100644";

    for (let i = segments.length - 1; i >= 0; i--) {
      currentSha = await this.writeTree([
        {
          mode: currentMode,
          name: segments[i],
          sha: currentSha,
        },
      ]);
      currentMode = "40000";
    }

    return currentSha;
  }

  async writeCommit(params: WriteCommitParams): Promise<string> {
    const timestampSec = params.timestampSec ?? this.clock.nextCommitSec();
    const authorName = sanitizeIdentityField(params.authorName, "Obsidian Audit");
    const authorEmail = sanitizeIdentityField(params.authorEmail, "audit@obsidian.local");

    const lines: string[] = [`tree ${params.treeSha}`];
    for (const parentSha of params.parentShas) {
      lines.push(`parent ${parentSha}`);
    }
    // Sempre UTC+0: o fuso do aparelho não entra nos dados, só na exibição
    const identity = `${authorName} <${authorEmail}> ${timestampSec} +0000`;
    lines.push(`author ${identity}`);
    lines.push(`committer ${identity}`);
    lines.push("");

    const normalizedMsg = params.message.endsWith("\n") ? params.message : `${params.message}\n`;
    const bodyText = `${lines.join("\n")}\n${normalizedMsg}`;
    return this.writeRawObject("commit", UTF8_ENCODER.encode(bodyText));
  }

  async readFileAtCommit(vaultPath: string, commitSha: string): Promise<string | null> {
    const commitText = await this.readCommitText(commitSha);
    if (!commitText) return null;

    const rootTreeSha = parseTreeSha(commitText);
    if (!rootTreeSha) return null;

    const exact = await this.readPathFromTree(rootTreeSha, vaultPath);
    if (exact !== null) return exact;

    return (await this.findTrackedFileInTree(rootTreeSha))?.content ?? null;
  }

  /** Lê o arquivo rastreado (`isTrackedHistoryPath`) de um commit junto com seu caminho real no vault. */
  async readTrackedFileAtCommit(commitSha: string): Promise<{ vaultPath: string; content: string } | null> {
    const treeSha = parseTreeSha(await this.readCommitText(commitSha));
    return treeSha ? this.findTrackedFileInTree(treeSha) : null;
  }

  /** Lê só o caminho do arquivo rastreado de um commit, sem descomprimir blobs. */
  async readTrackedPathAtCommit(commitSha: string): Promise<string | null> {
    const treeSha = parseTreeSha(await this.readCommitText(commitSha));
    if (!treeSha) return null;
    for await (const entry of this.trackedBlobsInTree(treeSha, "")) {
      return entry.vaultPath;
    }
    return null;
  }

  /** Árvore raiz e mensagem de um commit (sem descomprimir blobs). */
  async getCommitTreeAndMessage(
    commitSha: string
  ): Promise<{ treeSha: string; message: string } | null> {
    const raw = await this.readCommitText(commitSha);
    const treeSha = parseTreeSha(raw);
    if (!raw || !treeSha) return null;
    const sepIdx = raw.indexOf("\n\n");
    return { treeSha, message: sepIdx !== -1 ? raw.slice(sepIdx + 2).trim() : "" };
  }

  async getParentCommit(commitSha: string): Promise<string | null> {
    const parents = await this.getCommitParents(commitSha);
    return parents.length > 0 ? parents[0] : null;
  }

  async getCommitParents(commitSha: string): Promise<string[]> {
    const commitText = await this.readCommitText(commitSha);
    if (!commitText) return [];
    const parents: string[] = [];
    for (const match of commitText.matchAll(/^parent\s+([0-9a-f]{40})/gm)) {
      parents.push(match[1]);
    }
    return parents;
  }

  async getCommitTimestampSec(commitSha: string): Promise<number> {
    const raw = await this.readCommitText(commitSha);
    if (!raw) return 0;
    const authorLine = raw.match(/^author\s+.+?\s+(\d+)\s+[+-]\d{4}$/m);
    return authorLine ? Number.parseInt(authorLine[1], 10) : 0;
  }

  async isAncestor(ancestorSha: string, descendantSha: string): Promise<boolean> {
    const target = ancestorSha.trim().toLowerCase();
    const start = descendantSha.trim().toLowerCase();
    if (target === start) return true;

    const queue = [start];
    const visited = new Set<string>();
    while (queue.length > 0) {
      const current = queue.pop()!;
      if (visited.has(current)) continue;
      visited.add(current);

      const parents = await this.getCommitParents(current);
      for (const p of parents) {
        if (p === target) return true;
        if (!visited.has(p)) {
          queue.push(p);
        }
      }
    }
    return false;
  }

  async getLogFromTip(tipSha: string, limit = 50): Promise<AuditCommit[]> {
    let currentSha = tipSha;
    const commits: AuditCommit[] = [];
    const seen = new Set<string>();

    while (currentSha && !seen.has(currentSha) && commits.length < limit) {
      seen.add(currentSha);
      const raw = await this.readCommitText(currentSha);
      if (!raw) break;

      const parents: string[] = [];
      for (const match of raw.matchAll(/^parent\s+([0-9a-f]{40})/gm)) {
        parents.push(match[1]);
      }
      const authorLine = raw.match(/^author\s+(.+?)\s+(\d+)\s+([+-]\d{4})$/m);
      const treeSha = parseTreeSha(raw);
      const sepIdx = raw.indexOf("\n\n");
      const message = sepIdx !== -1 ? raw.slice(sepIdx + 2).trim() : "";

      let author = "";
      let timestampMs = 0;
      if (authorLine) {
        author = authorLine[1].trim();
        timestampMs = Number.parseInt(authorLine[2], 10) * 1000;
      }

      commits.push({
        sha: currentSha,
        parentSha: parents[0] ?? null,
        parentShas: parents,
        author,
        timestampMs,
        message,
        ...(treeSha ? { treeSha } : {}),
      });

      currentSha = parents[0] ?? "";
    }

    return commits;
  }

  /**
   * Remove objetos soltos (`.git/objects/XX/YYYY...`) que não são alcançáveis
   * a partir de nenhuma ref em `rootShas` (ex.: objetos órfãos de `--amend`).
   */
  async pruneUnreachableObjects(rootShas: string[]): Promise<number> {
    if (rootShas.length === 0) return 0;

    const reachable = new Set<string>();
    const commitQueue = [...rootShas];
    const treeQueue: string[] = [];

    while (commitQueue.length > 0) {
      const sha = commitQueue.pop()!;
      if (reachable.has(sha)) continue;

      const obj = await this.readRawObject(sha);
      if (!obj || obj.type !== "commit") continue;
      reachable.add(sha);

      const text = UTF8_DECODER.decode(obj.body);
      const treeSha = parseTreeSha(text);
      if (treeSha && !reachable.has(treeSha)) {
        treeQueue.push(treeSha);
      }
      for (const match of text.matchAll(/^parent\s+([0-9a-f]{40})/gm)) {
        if (!reachable.has(match[1])) {
          commitQueue.push(match[1]);
        }
      }
    }

    while (treeQueue.length > 0) {
      const treeSha = treeQueue.pop()!;
      if (reachable.has(treeSha)) continue;

      const obj = await this.readRawObject(treeSha);
      if (!obj || obj.type !== "tree") continue;
      reachable.add(treeSha);

      for (const entry of parseTreeBuffer(obj.body)) {
        if (entry.kind === "tree") {
          if (!reachable.has(entry.sha)) {
            treeQueue.push(entry.sha);
          }
        } else {
          reachable.add(entry.sha);
        }
      }
    }

    if (reachable.size === 0) return 0;

    const listedBuckets = await this.storage.list(".git/objects");
    let pruned = 0;

    for (const bucketFolder of listedBuckets.folders) {
      const bucket = bucketFolder.split("/").pop() ?? "";
      if (!/^[0-9a-f]{2}$/i.test(bucket)) continue;

      const listedFiles = await this.storage.list(bucketFolder);
      for (const relFile of listedFiles.files) {
        const fileName = relFile.split("/").pop() ?? "";
        if (!/^[0-9a-f]{38}$/i.test(fileName)) continue;

        const sha = `${bucket}${fileName}`.toLowerCase();
        if (reachable.has(sha)) continue;

        try {
          await this.storage.remove(relFile);
          pruned++;
        } catch {
          // ignore locked/missing object
        }
      }
    }

    return pruned;
  }

  private async readCommitText(commitSha: string): Promise<string | null> {
    const obj = await this.readRawObject(commitSha);
    if (!obj || obj.type !== "commit") return null;
    return UTF8_DECODER.decode(obj.body);
  }

  private async readTreeEntries(treeSha: string): Promise<TreeEntry[]> {
    const obj = await this.readRawObject(treeSha);
    if (!obj || obj.type !== "tree") return [];
    return parseTreeBuffer(obj.body);
  }

  private async readPathFromTree(rootTreeSha: string, vaultPath: string): Promise<string | null> {
    let currentTreeSha = rootTreeSha;
    const segments = normalizeVaultPath(vaultPath).split("/").filter(Boolean);

    for (let i = 0; i < segments.length; i++) {
      const seg = segments[i];
      const entries = await this.readTreeEntries(currentTreeSha);
      const entry = entries.find((e) => e.name === seg);
      if (!entry) return null;

      if (i === segments.length - 1) {
        if (entry.kind !== "blob") return null;
        return this.readBlob(entry.sha);
      }

      if (entry.kind !== "tree") return null;
      currentTreeSha = entry.sha;
    }

    return null;
  }

  /** Primeiro arquivo rastreado legível da árvore (cada branch guarda um só). */
  private async findTrackedFileInTree(treeSha: string): Promise<{ vaultPath: string; content: string } | null> {
    for await (const entry of this.trackedBlobsInTree(treeSha, "")) {
      const content = await this.readBlob(entry.sha);
      if (content !== null) return { vaultPath: entry.vaultPath, content };
    }
    return null;
  }

  /** Percorre a árvore em profundidade, na ordem das entradas, entregando os blobs rastreados. */
  private async *trackedBlobsInTree(
    treeSha: string,
    prefix: string
  ): AsyncGenerator<{ vaultPath: string; sha: string }> {
    for (const entry of await this.readTreeEntries(treeSha)) {
      const nextPath = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.kind === "blob" && isTrackedHistoryPath(entry.name)) {
        yield { vaultPath: nextPath, sha: entry.sha };
      }
      if (entry.kind === "tree") {
        yield* this.trackedBlobsInTree(entry.sha, nextPath);
      }
    }
  }

  private async readBlob(blobSha: string): Promise<string | null> {
    const obj = await this.readRawObject(blobSha);
    if (!obj) return null;
    return UTF8_DECODER.decode(obj.body);
  }
}
