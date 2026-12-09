export interface InlineSegment {
  text: string;
  kind: "equal" | "del" | "add";
}

export type DiffRow =
  | {
      type: "unchanged" | "added" | "removed";
      oldLine?: number;
      newLine?: number;
      text: string;
    }
  | {
      type: "modified";
      oldLine: number;
      newLine: number;
      oldSegments: InlineSegment[];
      newSegments: InlineSegment[];
      unifiedSegments: InlineSegment[];
    };

export interface DiffStats {
  added: number;
  removed: number;
  modified: number;
}

type RawOp =
  | { type: "unchanged"; oldLine: number; newLine: number; text: string }
  | { type: "removed"; oldLine: number; text: string }
  | { type: "added"; newLine: number; text: string };

function splitLines(text: string): string[] {
  if (text.length === 0) return [];
  return text.split(/\r?\n/);
}

function lcsOps<T>(a: T[], b: T[], eq: (x: T, y: T) => boolean): Array<{ kind: "equal" | "del" | "add"; aIdx?: number; bIdx?: number }> {
  const m = a.length;
  const n = b.length;

  if (m * n > 400_000) {
    const out: Array<{ kind: "equal" | "del" | "add"; aIdx?: number; bIdx?: number }> = [];
    for (let i = 0; i < m; i++) out.push({ kind: "del", aIdx: i });
    for (let j = 0; j < n; j++) out.push({ kind: "add", bIdx: j });
    return out;
  }

  const dp = new Int32Array((m + 1) * (n + 1));
  const width = n + 1;

  for (let i = m - 1; i >= 0; i--) {
    for (let j = n - 1; j >= 0; j--) {
      if (eq(a[i], b[j])) {
        dp[i * width + j] = dp[(i + 1) * width + (j + 1)] + 1;
      } else {
        const down = dp[(i + 1) * width + j];
        const right = dp[i * width + (j + 1)];
        dp[i * width + j] = down >= right ? down : right;
      }
    }
  }

  const ops: Array<{ kind: "equal" | "del" | "add"; aIdx?: number; bIdx?: number }> = [];
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (eq(a[i], b[j])) {
      ops.push({ kind: "equal", aIdx: i, bIdx: j });
      i++;
      j++;
    } else if (dp[(i + 1) * width + j] >= dp[i * width + (j + 1)]) {
      ops.push({ kind: "del", aIdx: i });
      i++;
    } else {
      ops.push({ kind: "add", bIdx: j });
      j++;
    }
  }
  while (i < m) {
    ops.push({ kind: "del", aIdx: i++ });
  }
  while (j < n) {
    ops.push({ kind: "add", bIdx: j++ });
  }
  return ops;
}

function coalesceSegments(segments: InlineSegment[]): InlineSegment[] {
  const out: InlineSegment[] = [];
  for (const seg of segments) {
    if (seg.text.length === 0) continue;
    const prev = out[out.length - 1];
    if (prev && prev.kind === seg.kind) {
      prev.text += seg.text;
    } else {
      out.push({ ...seg });
    }
  }
  return out;
}

function collapseWhitespaceEqualBridges(segments: InlineSegment[]): InlineSegment[] {
  const coalesced = coalesceSegments(segments);
  const expanded: InlineSegment[] = [];

  for (let i = 0; i < coalesced.length; i++) {
    const seg = coalesced[i];
    const prev = coalesced[i - 1];
    const next = coalesced[i + 1];

    if (
      seg.kind === "equal" &&
      seg.text.trim().length === 0 &&
      prev &&
      next &&
      prev.kind !== "equal" &&
      next.kind !== "equal"
    ) {
      expanded.push({ text: seg.text, kind: "del" });
      expanded.push({ text: seg.text, kind: "add" });
    } else {
      expanded.push(seg);
    }
  }

  // Agrupa corridas contíguas de del/add em um bloco del seguido de um bloco add
  const normalized: InlineSegment[] = [];
  let idx = 0;
  while (idx < expanded.length) {
    if (expanded[idx].kind === "equal") {
      normalized.push(expanded[idx]);
      idx++;
      continue;
    }

    let delText = "";
    let addText = "";
    while (idx < expanded.length && expanded[idx].kind !== "equal") {
      if (expanded[idx].kind === "del") {
        delText += expanded[idx].text;
      } else {
        addText += expanded[idx].text;
      }
      idx++;
    }
    if (delText.length > 0) normalized.push({ text: delText, kind: "del" });
    if (addText.length > 0) normalized.push({ text: addText, kind: "add" });
  }

  return normalized;
}

function refineUnifiedSegments(segments: InlineSegment[]): InlineSegment[] {
  const coalesced = collapseWhitespaceEqualBridges(segments);
  const out: InlineSegment[] = [];

  let i = 0;
  while (i < coalesced.length) {
    const cur = coalesced[i];
    const next = coalesced[i + 1];

    if (cur.kind === "del" && next && next.kind === "add") {
      const a = cur.text;
      const b = next.text;
      const minLen = Math.min(a.length, b.length);

      let prefixLen = 0;
      while (prefixLen < minLen && a[prefixLen] === b[prefixLen]) {
        prefixLen++;
      }

      let suffixLen = 0;
      while (
        suffixLen < minLen - prefixLen &&
        a[a.length - 1 - suffixLen] === b[b.length - 1 - suffixLen]
      ) {
        suffixLen++;
      }

      const usePrefix = prefixLen >= 2 ? prefixLen : 0;
      const useSuffix = suffixLen >= 2 ? suffixLen : 0;

      if (usePrefix > 0 || useSuffix > 0) {
        if (usePrefix > 0) {
          out.push({ text: a.slice(0, usePrefix), kind: "equal" });
        }
        const delMid = a.slice(usePrefix, a.length - useSuffix);
        if (delMid.length > 0) {
          out.push({ text: delMid, kind: "del" });
        }
        const addMid = b.slice(usePrefix, b.length - useSuffix);
        if (addMid.length > 0) {
          out.push({ text: addMid, kind: "add" });
        }
        if (useSuffix > 0) {
          out.push({ text: a.slice(a.length - useSuffix), kind: "equal" });
        }
        i += 2;
        continue;
      }
    }

    out.push(cur);
    i++;
  }

  return coalesceSegments(out);
}

export function computeInlineDiff(
  oldLine: string,
  newLine: string
): {
  oldSegments: InlineSegment[];
  newSegments: InlineSegment[];
  unifiedSegments: InlineSegment[];
} {
  const oldTokens = oldLine.split(/(\s+)/).filter((t) => t.length > 0);
  const newTokens = newLine.split(/(\s+)/).filter((t) => t.length > 0);
  const ops = lcsOps(oldTokens, newTokens, (a, b) => a === b);

  const oldSegments: InlineSegment[] = [];
  const newSegments: InlineSegment[] = [];
  const unifiedSegments: InlineSegment[] = [];

  for (const op of ops) {
    if (op.kind === "equal") {
      oldSegments.push({ text: oldTokens[op.aIdx!], kind: "equal" });
      newSegments.push({ text: newTokens[op.bIdx!], kind: "equal" });
      unifiedSegments.push({ text: newTokens[op.bIdx!], kind: "equal" });
    } else if (op.kind === "del") {
      oldSegments.push({ text: oldTokens[op.aIdx!], kind: "del" });
      unifiedSegments.push({ text: oldTokens[op.aIdx!], kind: "del" });
    } else {
      newSegments.push({ text: newTokens[op.bIdx!], kind: "add" });
      unifiedSegments.push({ text: newTokens[op.bIdx!], kind: "add" });
    }
  }

  return {
    oldSegments: coalesceSegments(oldSegments),
    newSegments: coalesceSegments(newSegments),
    unifiedSegments: refineUnifiedSegments(unifiedSegments),
  };
}

export function computeLineDiff(before: string, after: string): DiffRow[] {
  const oldLines = splitLines(before);
  const newLines = splitLines(after);

  let prefix = 0;
  while (
    prefix < oldLines.length &&
    prefix < newLines.length &&
    oldLines[prefix] === newLines[prefix]
  ) {
    prefix++;
  }

  let suffix = 0;
  while (
    suffix < oldLines.length - prefix &&
    suffix < newLines.length - prefix &&
    oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]
  ) {
    suffix++;
  }

  const rawOps: RawOp[] = [];
  for (let i = 0; i < prefix; i++) {
    rawOps.push({ type: "unchanged", oldLine: i + 1, newLine: i + 1, text: oldLines[i] });
  }

  const midOld = oldLines.slice(prefix, oldLines.length - suffix);
  const midNew = newLines.slice(prefix, newLines.length - suffix);
  const midOps = lcsOps(midOld, midNew, (a, b) => a === b);

  for (const op of midOps) {
    if (op.kind === "equal") {
      const oIdx = prefix + op.aIdx!;
      const nIdx = prefix + op.bIdx!;
      rawOps.push({ type: "unchanged", oldLine: oIdx + 1, newLine: nIdx + 1, text: oldLines[oIdx] });
    } else if (op.kind === "del") {
      const oIdx = prefix + op.aIdx!;
      rawOps.push({ type: "removed", oldLine: oIdx + 1, text: oldLines[oIdx] });
    } else {
      const nIdx = prefix + op.bIdx!;
      rawOps.push({ type: "added", newLine: nIdx + 1, text: newLines[nIdx] });
    }
  }

  for (let s = 0; s < suffix; s++) {
    const oIdx = oldLines.length - suffix + s;
    const nIdx = newLines.length - suffix + s;
    rawOps.push({ type: "unchanged", oldLine: oIdx + 1, newLine: nIdx + 1, text: oldLines[oIdx] });
  }

  // Agrupa sequências consecutivas de removed + added em linhas `modified`
  const rows: DiffRow[] = [];
  let idx = 0;
  while (idx < rawOps.length) {
    const op = rawOps[idx];
    if (op.type === "unchanged") {
      rows.push(op);
      idx++;
      continue;
    }

    const removedRun: Array<Extract<RawOp, { type: "removed" }>> = [];
    while (idx < rawOps.length && rawOps[idx].type === "removed") {
      removedRun.push(rawOps[idx] as Extract<RawOp, { type: "removed" }>);
      idx++;
    }

    const addedRun: Array<Extract<RawOp, { type: "added" }>> = [];
    while (idx < rawOps.length && rawOps[idx].type === "added") {
      addedRun.push(rawOps[idx] as Extract<RawOp, { type: "added" }>);
      idx++;
    }

    const pairCount = Math.min(removedRun.length, addedRun.length);
    for (let p = 0; p < pairCount; p++) {
      const rem = removedRun[p];
      const add = addedRun[p];
      const inline = computeInlineDiff(rem.text, add.text);
      rows.push({
        type: "modified",
        oldLine: rem.oldLine,
        newLine: add.newLine,
        oldSegments: inline.oldSegments,
        newSegments: inline.newSegments,
        unifiedSegments: inline.unifiedSegments,
      });
    }

    for (let p = pairCount; p < removedRun.length; p++) {
      rows.push(removedRun[p]);
    }
    for (let p = pairCount; p < addedRun.length; p++) {
      rows.push(addedRun[p]);
    }
  }

  return rows;
}

export function computeDiffStats(rows: DiffRow[]): DiffStats {
  let added = 0;
  let removed = 0;
  let modified = 0;

  for (const row of rows) {
    if (row.type === "added") added++;
    else if (row.type === "removed") removed++;
    else if (row.type === "modified") modified++;
  }

  return { added, removed, modified };
}
