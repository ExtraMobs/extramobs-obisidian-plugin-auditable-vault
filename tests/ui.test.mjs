import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { describe, it } from "node:test";
import {
  createNodeFsStorage,
  DiskGitEngine,
  AuditController,
  buildCommitGraph,
  buildLinearTimeline,
  formatCommitMessage,
  parseCommitMessage,
  presentCommit,
  computeLineDiff,
  computeDiffStats,
} from "./helpers/harness.mjs";

describe("commit-graph", () => {
  it("lays out commits bottom-up with root at bottom and bifurcations in separate lanes", () => {
    const branches = [
      { name: "Nota.md/1", pathKey: "Nota.md", sequence: 1, tipSha: "c2" },
      { name: "Nota.md/2", pathKey: "Nota.md", sequence: 2, tipSha: "c3" },
    ];
    const logsByBranch = new Map([
      [
        "Nota.md/1",
        [
          { sha: "c2", parentSha: "c1", message: "main 2", timestamp: "t2", author: "a" },
          { sha: "c1", parentSha: null, message: "root", timestamp: "t1", author: "a" },
        ],
      ],
      [
        "Nota.md/2",
        [
          { sha: "c3", parentSha: "c1", message: "fork 1", timestamp: "t3", author: "a" },
          { sha: "c1", parentSha: null, message: "root", timestamp: "t1", author: "a" },
        ],
      ],
    ]);

    const graph = buildCommitGraph(branches, logsByBranch);
    assert.equal(graph.rowCount, 3);
    assert.equal(graph.laneCount, 2);

    const bySha = new Map(graph.nodes.map((n) => [n.commit.sha, n]));
    const root = bySha.get("c1");
    const c2 = bySha.get("c2");
    const c3 = bySha.get("c3");

    // Raiz na base (row 2), filhos acima (rows 1 e 0)
    assert.equal(root.row, 2);
    assert.equal(root.lane, 0);
    assert.equal(c2.lane, 0);
    assert.equal(c3.lane, 1);
    assert.ok(c2.row < root.row);
    assert.ok(c3.row < root.row);

    // Aresta de bifurcação cresce de baixo (lane 0, row 2) para cima (lane 1, row < 2)
    const forkEdge = graph.edges.find((e) => e.toLane === 1);
    assert.ok(forkEdge);
    assert.equal(forkEdge.fromLane, 0);
    assert.equal(forkEdge.fromRow, root.row);
    assert.equal(forkEdge.toRow, c3.row);
  });
});

describe("text-diff", () => {
  it("computes added, removed, modified (with inline segments), and unchanged lines", () => {
    const before = "titulo\nlinha removida\nmeio\nola mundo antigo\nfim";
    const after = "titulo\nmeio\nola mundo novo\nlinha adicionada\nfim";

    const rows = computeLineDiff(before, after);
    const stats = computeDiffStats(rows);

    assert.equal(stats.modified, 1);
    assert.equal(stats.removed, 1);
    assert.equal(stats.added, 1);

    const modRow = rows.find((r) => r.type === "modified");
    assert.ok(modRow);
    assert.ok(modRow.unifiedSegments.some((s) => s.kind === "equal" && s.text.includes("ola mundo")));
    assert.ok(modRow.unifiedSegments.some((s) => s.kind === "del" && s.text.includes("antigo")));
    assert.ok(modRow.unifiedSegments.some((s) => s.kind === "add" && s.text.includes("novo")));
  });

  it("reuses common sub-word prefixes and suffixes when refining inline diffs", () => {
    const rows = computeLineDiff("testando versionamentr", "testando versionamento, do git");
    assert.equal(rows.length, 1);
    const row = rows[0];
    assert.equal(row.type, "modified");
    assert.deepEqual(row.unifiedSegments, [
      { kind: "equal", text: "testando versionament" },
      { kind: "del", text: "r" },
      { kind: "add", text: "o, do git" },
    ]);
  });

  it("groups unrelated edits without splitting on whitespace-only equal bridges", () => {
    const rows = computeLineDiff("Se eu testar com Lorem ipsum da certo?", "Talvezs n");
    assert.equal(rows.length, 1);
    const row = rows[0];
    assert.equal(row.type, "modified");
    assert.deepEqual(row.unifiedSegments, [
      { kind: "del", text: "Se eu testar com Lorem ipsum da certo?" },
      { kind: "add", text: "Talvezs n" },
    ]);
  });

  it("reuses single-char prefix on pure insertion or deletion without marking it deleted", () => {
    const rows = computeLineDiff(
      "Apenas testando o versionamento, muitas das vezes a",
      "Apenas testando o versionamento, muitas das vezes acontecem bi"
    );
    assert.equal(rows.length, 1);
    const row = rows[0];
    assert.equal(row.type, "modified");
    assert.deepEqual(row.unifiedSegments, [
      { kind: "equal", text: "Apenas testando o versionamento, muitas das vezes a" },
      { kind: "add", text: "contecem bi" },
    ]);
  });
});

describe("linear-timeline", () => {
  it("unifies bifurcated branches linearly with step-by-step Ctrl+Z hash repeats", () => {
    const mkCommit = (sha, parentSha, msg) => ({
      sha,
      parentSha,
      message: msg,
      timestamp: "2026-12-09 09:30:00",
      author: "Audit",
    });

    const branches = [
      { name: "Nota.md/1", pathKey: "Nota.md", sequence: 1, tipSha: "c3" },
      { name: "Nota.md/2", pathKey: "Nota.md", sequence: 2, tipSha: "c5" },
    ];
    const logs = new Map([
      ["Nota.md/1", [mkCommit("c3", "c2", "e3"), mkCommit("c2", "c1", "e2"), mkCommit("c1", null, "init")]],
      [
        "Nota.md/2",
        [
          mkCommit("c5", "c4", "e5"),
          mkCommit("c4", "c1", "e4"),
          mkCommit("c1", null, "init"),
        ],
      ],
    ]);

    // Passo a passo: c1 -> c2 -> c3 -> (Ctrl+Z c2) -> (Ctrl+Z c1) -> c4 -> c5
    const layout = buildLinearTimeline(branches, logs, "c5");
    assert.equal(layout.rowCount, 7);

    // Ordem bottom-up: row 0 é o mais recente (c5), row 6 é a raiz (c1)
    const chronological = [...layout.steps].reverse();
    assert.deepEqual(
      chronological.map((s) => [s.commit.sha, s.isUndoRepeat, s.diffBaseSha]),
      [
        ["c1", false, null],
        ["c2", false, "c1"],
        ["c3", false, "c2"],
        ["c2", true, "c3"],
        ["c1", true, "c2"],
        ["c4", false, "c1"],
        ["c5", false, "c4"],
      ]
    );
    assert.equal(chronological[6].isActive, true);
    assert.equal(layout.edges.filter((e) => e.isUndoEdge).length, 2);

    // Quando usuário deu Ctrl+Z até c4 sem editar ainda: adiciona retorno virtual para c4 no topo
    const afterUndoLayout = buildLinearTimeline(branches, logs, "c4");
    assert.equal(afterUndoLayout.rowCount, 8);
    const topStep = afterUndoLayout.steps[0];
    assert.equal(topStep.commit.sha, "c4");
    assert.equal(topStep.isUndoRepeat, true);
    assert.equal(topStep.diffBaseSha, "c5");
    assert.equal(topStep.isActive, true);
  });
});

describe("commit-message & presenter & message sealing", () => {
  it("formats and parses structured commit messages strictly with empty-body edit and unknown fallback", () => {
    const bareEdit = formatCommitMessage("edit");
    assert.equal(bareEdit, "edit");
    assert.deepEqual(parseCommitMessage(bareEdit), {
      group: "edit",
      detail: null,
      context: null,
      raw: "edit",
    });

    const barePres = presentCommit({
      sha: "abcdef1234567890",
      parentSha: null,
      message: bareEdit,
      timestamp: "2026-12-09 10:00:00",
      author: "Audit",
    });
    assert.equal(barePres.groupLabel, "edit");
    assert.equal(barePres.groupBadgeClass, "is-group-edit");
    assert.equal(barePres.displayText, null);

    const renameMsg = formatCommitMessage("rename", "note_renamed", "A.md -> B.md");
    assert.equal(renameMsg, "rename\n\nnote_renamed\nA.md -> B.md");
    assert.deepEqual(parseCommitMessage(renameMsg), {
      group: "rename",
      detail: "note_renamed",
      context: "A.md -> B.md",
      raw: renameMsg,
    });

    // Mensagens legadas ou `live` removido caem estritamente em `unknown`
    const legacy = parseCommitMessage("edit: live");
    assert.equal(legacy.group, "unknown");
    assert.equal(legacy.detail, "unknown");

    const removedLive = parseCommitMessage("edit\n\nlive");
    assert.equal(removedLive.group, "edit");
    assert.equal(removedLive.detail, "unknown");

    const pres = presentCommit({
      sha: "abcdef1234567890",
      parentSha: null,
      message: formatCommitMessage("edit", "switch_note"),
      timestamp: "2026-12-09 10:00:00",
      author: "Audit",
    });
    assert.equal(pres.groupLabel, "edit");
    assert.equal(pres.groupBadgeClass, "is-group-edit");
    assert.equal(pres.displayText, "Salvo ao trocar de nota");

    const undoPres = presentCommit(
      {
        sha: "abcdef1234567890",
        parentSha: null,
        message: formatCommitMessage("edit", "undo_group"),
        timestamp: "2026-12-09 10:00:00",
        author: "Audit",
      },
      { isUndoRepeat: true }
    );
    assert.equal(undoPres.displayText, "Retorno para abcdef1 — Bloco de edição finalizado");
  });

  it("seals open group commit message via --amend when closed without text changes", async () => {
    const repoDir = mkdtempSync(join(tmpdir(), "audit-seal-msg-"));
    try {
      const engine = new DiskGitEngine({
        storage: createNodeFsStorage(repoDir),
      });
      await engine.init();

      const controller = new AuditController(engine, { cursors: {} }, async () => {}, 0);
      const path = "Notas/SealMsg.md";
      await controller.ensureFileTracked(path, "v1");
      await controller.closeEditGroup(path, "v1", formatCommitMessage("edit", "group_closed"));

      controller.recordLiveEdit(path, "v2", formatCommitMessage("edit"));
      await controller.waitForIdle();

      let log = await engine.getLog("Notas/SealMsg.md/1");
      assert.equal(log[0].message, "edit");

      // Fecha o grupo ao trocar de nota sem alterar o texto: deve selar a mensagem via --amend
      await controller.closeEditGroup(path, undefined, formatCommitMessage("edit", "switch_note"));
      log = await engine.getLog("Notas/SealMsg.md/1");
      assert.equal(log.length, 2);
      assert.equal(log[0].message, formatCommitMessage("edit", "switch_note"));

      await engine.dispose();
    } finally {
      rmSync(repoDir, { recursive: true, force: true });
    }
  });
});
