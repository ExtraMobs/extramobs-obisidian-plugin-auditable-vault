import { unzlibSync } from "fflate";
import { normalizeVaultPath } from "./branch-naming";
import type { AuditCommit } from "./types";
import type { WasmGitRuntime } from "./wasm-runtime";

interface TreeEntry {
  kind: "blob" | "tree";
  sha: string;
  name: string;
}

const UTF8_DECODER = new TextDecoder("utf-8");

function indexOfByte(buf: Uint8Array, byte: number, start = 0): number {
  for (let i = start; i < buf.length; i++) {
    if (buf[i] === byte) return i;
  }
  return -1;
}

function bytesToHex(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i].toString(16).padStart(2, "0");
  }
  return out;
}

/**
 * Lê objetos Git (commits, trees e blobs) diretamente do `.git/objects` via `fflate`
 * (pure JS, compatível com Mobile/Desktop) e executa coleta de lixo segura (prune).
 */
export class GitObjectReader {
  constructor(
    private readonly runtime: WasmGitRuntime,
    private readonly repoMount: string
  ) {}

  readFileAtCommit(vaultPath: string, commitSha: string): string | null {
    try {
      const commitObj = this.readCommitText(commitSha);
      const treeMatch = commitObj.match(/^tree\s+([0-9a-f]{40})/m);
      if (!treeMatch) return null;

      const rootTreeSha = treeMatch[1];
      const exact = this.readPathFromTree(rootTreeSha, vaultPath);
      if (exact !== null) return exact;

      return this.findFirstMarkdownBlobInTree(rootTreeSha);
    } catch {
      return null;
    }
  }

  getParentCommit(commitSha: string): string | null {
    try {
      const commitObj = this.readCommitText(commitSha);
      const parentMatch = commitObj.match(/^parent\s+([0-9a-f]{40})/m);
      return parentMatch ? parentMatch[1] : null;
    } catch {
      return null;
    }
  }

  getLogFromTip(tipSha: string, limit = 50): AuditCommit[] {
    let currentSha = tipSha;
    const commits: AuditCommit[] = [];
    const seen = new Set<string>();

    while (currentSha && !seen.has(currentSha) && commits.length < limit) {
      seen.add(currentSha);
      let raw = "";
      try {
        raw = this.readCommitText(currentSha);
      } catch {
        break;
      }

      const parentMatch = raw.match(/^parent\s+([0-9a-f]{40})/m);
      const authorLine = raw.match(/^author\s+(.+?)\s+(\d+)\s+([+-]\d{4})$/m);
      const sepIdx = raw.indexOf("\n\n");
      const message = sepIdx !== -1 ? raw.slice(sepIdx + 2).trim() : "";

      let author = "";
      let timestamp = "";
      if (authorLine) {
        author = authorLine[1].trim();
        const epochMs = Number.parseInt(authorLine[2], 10) * 1000;
        timestamp = new Date(epochMs).toLocaleString();
      }

      commits.push({
        sha: currentSha,
        parentSha: parentMatch ? parentMatch[1] : null,
        author,
        timestamp,
        message,
      });

      currentSha = parentMatch ? parentMatch[1] : "";
    }

    return commits;
  }

  /**
   * Remove objetos soltos (`.git/objects/XX/YYYY...`) que não são alcançáveis
   * a partir de nenhuma ref em `rootShas` (ex.: objetos órfãos de `--amend`).
   */
  async pruneUnreachableObjects(
    rootShas: string[],
    onDeleteVfsObject?: (vfsPath: string) => Promise<void> | void
  ): Promise<number> {
    if (rootShas.length === 0) return 0;

    const FS = this.runtime.requireModule().FS;
    const reachable = new Set<string>();
    const commitQueue = [...rootShas];
    const treeQueue: string[] = [];

    while (commitQueue.length > 0) {
      const sha = commitQueue.pop()!;
      if (reachable.has(sha)) continue;

      const obj = this.readLooseObject(sha);
      if (!obj || obj.type !== "commit") continue;
      reachable.add(sha);

      const text = UTF8_DECODER.decode(obj.body);
      const treeMatch = text.match(/^tree\s+([0-9a-f]{40})/m);
      if (treeMatch && !reachable.has(treeMatch[1])) {
        treeQueue.push(treeMatch[1]);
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

      const obj = this.readLooseObject(treeSha);
      if (!obj || obj.type !== "tree") continue;
      reachable.add(treeSha);

      for (const entry of this.parseTreeBuffer(obj.body)) {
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

    const objectsDir = `${this.repoMount}/.git/objects`;
    let buckets: string[] = [];
    try {
      buckets = FS.readdir(objectsDir);
    } catch {
      return 0;
    }

    let pruned = 0;
    for (const bucket of buckets) {
      if (!/^[0-9a-f]{2}$/i.test(bucket)) continue;
      const bucketDir = `${objectsDir}/${bucket}`;
      let files: string[] = [];
      try {
        files = FS.readdir(bucketDir);
      } catch {
        continue;
      }

      for (const file of files) {
        if (!/^[0-9a-f]{38}$/i.test(file)) continue;
        const sha = `${bucket}${file}`.toLowerCase();
        if (reachable.has(sha)) continue;

        const vfsPath = `${bucketDir}/${file}`;
        try {
          FS.unlink(vfsPath);
          await onDeleteVfsObject?.(vfsPath);
          pruned++;
        } catch {
          // ignore locked/missing object
        }
      }
    }

    return pruned;
  }

  private readLooseObject(sha: string): { type: string; body: Uint8Array } | null {
    const FS = this.runtime.requireModule().FS;
    const objPath = `${this.repoMount}/.git/objects/${sha.slice(0, 2)}/${sha.slice(2)}`;
    try {
      const compressed = FS.readFile(objPath);
      const raw = unzlibSync(compressed);
      const nullIdx = indexOfByte(raw, 0);
      if (nullIdx === -1) return null;
      const header = UTF8_DECODER.decode(raw.subarray(0, nullIdx));
      const spaceIdx = header.indexOf(" ");
      const type = spaceIdx !== -1 ? header.slice(0, spaceIdx) : header;
      return { type, body: raw.subarray(nullIdx + 1) };
    } catch {
      return null;
    }
  }

  private readCommitText(commitSha: string): string {
    const obj = this.readLooseObject(commitSha);
    if (obj && obj.type === "commit") {
      return UTF8_DECODER.decode(obj.body);
    }
    return this.runtime.exec(["cat-file", "-p", commitSha]);
  }

  private parseTreeBuffer(buf: Uint8Array): TreeEntry[] {
    const entries: TreeEntry[] = [];
    let offset = 0;
    while (offset < buf.length) {
      const spaceIdx = indexOfByte(buf, 0x20, offset);
      const nullIdx = spaceIdx === -1 ? -1 : indexOfByte(buf, 0x00, spaceIdx + 1);
      if (spaceIdx === -1 || nullIdx === -1 || nullIdx + 21 > buf.length) break;

      const mode = UTF8_DECODER.decode(buf.subarray(offset, spaceIdx));
      const name = UTF8_DECODER.decode(buf.subarray(spaceIdx + 1, nullIdx));
      const sha = bytesToHex(buf.subarray(nullIdx + 1, nullIdx + 21));
      const kind: "blob" | "tree" = mode === "40000" || mode === "040000" ? "tree" : "blob";

      entries.push({ kind, sha, name });
      offset = nullIdx + 21;
    }
    return entries;
  }

  private readTreeEntries(treeSha: string): TreeEntry[] {
    const obj = this.readLooseObject(treeSha);
    if (obj && obj.type === "tree") {
      return this.parseTreeBuffer(obj.body);
    }

    const raw = this.runtime.exec(["cat-file", "-p", treeSha]);
    const entries: TreeEntry[] = [];
    for (const line of raw.split(/\r?\n/)) {
      const match = line.match(/^\d+\s+(blob|tree)\s+([0-9a-f]{40})\t(.+)$/);
      if (match) {
        entries.push({ kind: match[1] as "blob" | "tree", sha: match[2], name: match[3] });
      }
    }
    return entries;
  }

  private readPathFromTree(rootTreeSha: string, vaultPath: string): string | null {
    let currentTreeSha = rootTreeSha;
    const segments = normalizeVaultPath(vaultPath).split("/").filter(Boolean);

    for (let i = 0; i < segments.length; i++) {
      const seg = segments[i];
      const entry = this.readTreeEntries(currentTreeSha).find((e) => e.name === seg);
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

  private findFirstMarkdownBlobInTree(treeSha: string): string | null {
    for (const entry of this.readTreeEntries(treeSha)) {
      if (entry.kind === "blob" && entry.name.toLowerCase().endsWith(".md")) {
        return this.readBlob(entry.sha);
      }
      if (entry.kind === "tree") {
        const nested = this.findFirstMarkdownBlobInTree(entry.sha);
        if (nested !== null) return nested;
      }
    }
    return null;
  }

  private readBlob(blobSha: string): string {
    const obj = this.readLooseObject(blobSha);
    if (obj) {
      return UTF8_DECODER.decode(obj.body);
    }
    return this.runtime.exec(["cat-file", "-p", blobSha]);
  }
}
