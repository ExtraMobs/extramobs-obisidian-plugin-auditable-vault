import { inflateSync } from "node:zlib";
import { normalizeVaultPath } from "./branch-naming";
import type { AuditCommit } from "./types";
import type { WasmGitRuntime } from "./wasm-runtime";

interface TreeEntry {
  kind: "blob" | "tree";
  sha: string;
  name: string;
}

/**
 * Lê objetos Git (commits, trees e blobs) diretamente do `.git/objects` via zlib
 * (com fallback para `cat-file -p`), evitando `callMain` em leituras frequentes.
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

  private readLooseObject(sha: string): { type: string; body: Buffer } | null {
    const FS = this.runtime.requireModule().FS;
    const objPath = `${this.repoMount}/.git/objects/${sha.slice(0, 2)}/${sha.slice(2)}`;
    try {
      const compressed = FS.readFile(objPath);
      const raw = Buffer.from(inflateSync(compressed));
      const nullIdx = raw.indexOf(0);
      if (nullIdx === -1) return null;
      const header = raw.subarray(0, nullIdx).toString("utf8");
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
      return obj.body.toString("utf8");
    }
    return this.runtime.exec(["cat-file", "-p", commitSha]);
  }

  private readTreeEntries(treeSha: string): TreeEntry[] {
    const obj = this.readLooseObject(treeSha);
    if (obj && obj.type === "tree") {
      const entries: TreeEntry[] = [];
      let offset = 0;
      const buf = obj.body;
      while (offset < buf.length) {
        const spaceIdx = buf.indexOf(0x20, offset);
        const nullIdx = buf.indexOf(0x00, spaceIdx + 1);
        if (spaceIdx === -1 || nullIdx === -1 || nullIdx + 21 > buf.length) break;

        const mode = buf.subarray(offset, spaceIdx).toString("utf8");
        const name = buf.subarray(spaceIdx + 1, nullIdx).toString("utf8");
        const sha = buf.subarray(nullIdx + 1, nullIdx + 21).toString("hex");
        const kind: "blob" | "tree" = mode === "40000" || mode === "040000" ? "tree" : "blob";

        entries.push({ kind, sha, name });
        offset = nullIdx + 21;
      }
      return entries;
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
      return obj.body.toString("utf8");
    }
    return this.runtime.exec(["cat-file", "-p", blobSha]);
  }
}
