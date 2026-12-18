import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { describe, it } from "node:test";
import {
  createNodeFsStorage,
  createInMemoryStorage,
  DiskGitEngine,
  AuditController,
  AsyncSerialQueue,
  DraftQueue,
  sanitizeSettings,
  splitDeviceLocalSettings,
  createAuditEditorExtension,
  EditorState,
  history,
  undo,
  redo,
} from "./helpers/harness.mjs";

describe("AuditController", () => {
  it("handles flush-before-undo, redo, and bifurcation on edit after undo", async () => {
    const repoDir = mkdtempSync(join(tmpdir(), "audit-ctrl-"));
    try {
      const engine = new DiskGitEngine({
        storage: createNodeFsStorage(repoDir),
      });
      await engine.init();

      let savedState = { cursors: {} };
      const controller = new AuditController(engine, savedState, async (s) => {
        savedState = s;
      });

      const path = "Notas/Teste.md";
      await controller.ensureFileTracked(path, "linha 1");
      // Sem alteração não deve gerar commit duplicado
      assert.equal(await controller.commitSnapshot(path, "linha 1", "noop"), null);

      await controller.commitSnapshot(path, "linha 1\nlinha 2", "edit 2");

      // Undo com edição pendente não commitada: deve fazer flush antes de recuar
      const undo1 = await controller.undo(path, "linha 1\nlinha 2\nlinha 3");
      assert.ok(undo1);
      assert.equal(undo1.content, "linha 1\nlinha 2");
      assert.equal(undo1.branchName, "Notas/Teste.md/1");

      // Simula abrir o modal de histórico após Ctrl+Z e depois dar Ctrl+Z novamente
      const midState = await controller.getFileAuditState(path);
      const midLog = await engine.getLog(midState.activeBranch);
      assert.ok(midLog.length >= 3);
      await engine.readFileAtCommit(path, midState.activeCommitSha);

      const undoSecond = await controller.undo(path, undo1.content);
      assert.ok(undoSecond);
      assert.equal(undoSecond.content, "linha 1");
      assert.equal(await controller.redo(path).then((r) => r?.content), "linha 1\nlinha 2");

      // Redo volta para o flush
      const redo1 = await controller.redo(path);
      assert.ok(redo1);
      assert.equal(redo1.content, "linha 1\nlinha 2\nlinha 3");

      // Undo duas vezes até v1 e edita -> cria bifurcação /2
      await controller.undo(path, redo1.content);
      const undoRoot = await controller.undo(path, "linha 1\nlinha 2");
      assert.ok(undoRoot);
      assert.equal(undoRoot.content, "linha 1");

      const bif = await controller.commitSnapshot(path, "linha 1 alternativa", "alt");
      assert.ok(bif);
      assert.equal(bif.bifurcated, true);
      assert.equal(bif.branchName, "Notas/Teste.md/2");

      const state = await controller.getFileAuditState(path);
      assert.equal(state.branches.length, 2);
      assert.equal(savedState.cursors[path].activeBranch, "Notas/Teste.md/2");

      const log1 = await engine.getLog("Notas/Teste.md/1");
      assert.ok(log1.length >= 2);
      assert.equal(log1[log1.length - 1].parentSha, null);
      assert.equal(log1[0].parentSha, log1[1].sha);

      await engine.dispose();
    } finally {
      rmSync(repoDir, { recursive: true, force: true });
    }
  });

  it("coalesces rapid live edits with amend within open group and seals on closeEditGroup", async () => {
    const repoDir = mkdtempSync(join(tmpdir(), "audit-live-"));
    try {
      const engine = new DiskGitEngine({
        storage: createNodeFsStorage(repoDir),
      });
      await engine.init();

      let savedState = { cursors: {} };
      const controller = new AuditController(engine, savedState, async (s) => {
        savedState = s;
      });

      const path = "Notas/Live.md";
      await controller.ensureFileTracked(path, "");

      // Digitação rápida dentro do mesmo grupo: deve consolidar em 1 único commit (via amend)
      controller.recordLiveEdit(path, "o", "edit: live");
      controller.recordLiveEdit(path, "ol", "edit: live");
      controller.recordLiveEdit(path, "ola", "edit: live");
      controller.recordLiveEdit(path, "ola mundo", "edit: live");
      await controller.waitForIdle();

      let branches = await engine.listBranches(path);
      assert.equal(branches.length, 1);
      let log = await engine.getLog(branches[0].name);
      assert.equal(log.length, 2); // init + 1 commit consolidado
      assert.equal(await engine.readFileAtCommit(path, log[0].sha), "ola mundo");

      // Fecha o grupo: próxima edição gera um novo commit filho
      await controller.closeEditGroup(path, "ola mundo!", "edit: undo-group");
      controller.recordLiveEdit(path, "ola mundo! tudo", "edit: live");
      controller.recordLiveEdit(path, "ola mundo! tudo bem", "edit: live");
      await controller.waitForIdle();

      log = await engine.getLog(branches[0].name);
      assert.equal(log.length, 3);
      assert.equal(await engine.readFileAtCommit(path, log[0].sha), "ola mundo! tudo bem");

      // Undo + edições rápidas após undo -> cria exatamente 1 bifurcação (/2) e faz amend nela
      const undone = await controller.undo(path, "ola mundo! tudo bem");
      assert.ok(undone);
      assert.equal(undone.content, "ola mundo!");

      let bifurcations = 0;
      controller.recordLiveEdit(path, "ola mundo! ramo", "edit: live", () => bifurcations++);
      controller.recordLiveEdit(path, "ola mundo! ramo 2", "edit: live", () => bifurcations++);
      await controller.waitForIdle();

      assert.equal(bifurcations, 1);
      branches = await engine.listBranches(path);
      assert.equal(branches.length, 2);
      assert.equal(branches[1].name, "Notas/Live.md/2");
      const log2 = await engine.getLog("Notas/Live.md/2");
      assert.equal(log2.length, 3); // init -> ola mundo! -> ola mundo! ramo 2
      assert.equal(await engine.readFileAtCommit(path, log2[0].sha), "ola mundo! ramo 2");

      // Limpar para vazio nunca deve sobrescrever o commit anterior via amend
      controller.recordLiveEdit(path, "texto importante", "edit: live");
      await controller.waitForIdle();
      await controller.commitSnapshot(path, "", "edit: cleared");
      const undoCleared = await controller.undo(path, "");
      assert.ok(undoCleared);
      assert.equal(undoCleared.content, "texto importante");
      const redoCleared = await controller.redo(path);
      assert.ok(redoCleared);
      assert.equal(redoCleared.content, "");

      // Ponteiro de edição `edit_<branch>` acompanha o cursor e permite recuperação sem data.json
      const afterUndoPtr = await controller.undo(path, "");
      assert.ok(afterUndoPtr);
      const gitPtr = await engine.getEditPointer(path);
      assert.deepEqual(gitPtr, {
        activeBranch: afterUndoPtr.branchName,
        activeCommitSha: afterUndoPtr.commitSha,
      });

      const recoveredController = new AuditController(engine, { cursors: {} }, async () => {});
      await recoveredController.ensureFileTracked(path, "qualquer");
      const recoveredState = await recoveredController.getFileAuditState(path);
      assert.equal(recoveredState.activeBranch, afterUndoPtr.branchName);
      assert.equal(recoveredState.activeCommitSha, afterUndoPtr.commitSha);

      // Delete remove a branch `edit_*`
      await controller.handleDelete(path);
      assert.equal(await engine.getEditPointer(path), null);

      await engine.dispose();
    } finally {
      rmSync(repoDir, { recursive: true, force: true });
    }
  });

  it("syncs reactively on native CM6 undo/redo and bifurcates on subsequent edit", async () => {
    const repoDir = mkdtempSync(join(tmpdir(), "audit-native-undo-"));
    try {
      const engine = new DiskGitEngine({
        storage: createNodeFsStorage(repoDir),
      });
      await engine.init();

      let savedState = { cursors: {} };
      const controller = new AuditController(engine, savedState, async (s) => {
        savedState = s;
      });

      const path = "Notas/Nativa.md";
      await controller.ensureFileTracked(path, "v1");
      await controller.closeEditGroup(path, "v1", "init");

      controller.recordLiveEdit(path, "v2", "edit: live");
      await controller.waitForIdle();
      await controller.closeEditGroup(path, "v2", "edit: undo-group");

      // Simula Ctrl+Z nativo (com texto pendente v3 ainda não selado -> v2)
      await controller.syncAfterNativeUndo(path, "v3", "v2");
      let state = await controller.getFileAuditState(path);
      assert.equal(await engine.readFileAtCommit(path, state.activeCommitSha), "v2");

      // Simula Ctrl+Y nativo (volta para v3)
      await controller.syncAfterNativeRedo(path, "v3");
      state = await controller.getFileAuditState(path);
      assert.equal(await engine.readFileAtCommit(path, state.activeCommitSha), "v3");

      // Simula Ctrl+Z nativo de volta para v1 e nova edição -> bifurca para /2
      await controller.syncAfterNativeUndo(path, "v3", "v2");
      await controller.syncAfterNativeUndo(path, "v2", "v1");
      controller.recordLiveEdit(path, "v1-bif", "edit: live");
      await controller.waitForIdle();

      state = await controller.getFileAuditState(path);
      assert.equal(state.branches.length, 2);
      assert.equal(state.activeBranch, "Notas/Nativa.md/2");
      assert.deepEqual(await engine.getEditPointer(path), {
        activeBranch: "Notas/Nativa.md/2",
        activeCommitSha: state.activeCommitSha,
      });

      await engine.dispose();
    } finally {
      rmSync(repoDir, { recursive: true, force: true });
    }
  });

  it("avoids liveCoalesceMs race on group boundary, rapid native undo, and fallback parent step-back", async () => {
    const repoDir = mkdtempSync(join(tmpdir(), "audit-race-"));
    try {
      const engine = new DiskGitEngine({
        storage: createNodeFsStorage(repoDir),
      });
      await engine.init();

      let savedState = { cursors: {} };
      const controller = new AuditController(engine, savedState, async (s) => {
        savedState = s;
      });

      const path = "Notas/Corrida.md";
      await controller.ensureFileTracked(path, "v1");

      // 1) recordLiveEdit dentro dos 120ms seguido imediatamente por recordGroupBoundary
      controller.recordLiveEdit(path, "v1a");
      controller.recordGroupBoundary(path, "v1a", "v2");
      await controller.waitForIdle();

      let state = await controller.getFileAuditState(path);
      assert.equal(await engine.readFileAtCommit(path, state.activeCommitSha), "v2");
      let log1 = await engine.getLog("Notas/Corrida.md/1");
      assert.equal(log1.length, 3); // init(v1) -> undo-group(v1a) -> live(v2)

      // 2) recordLiveEdit dentro dos 120ms -> syncAfterNativeUndo -> recordLiveEdit imediato (<120ms)
      // Deve fazer flush de v2b, fechar grupo, recuar para v1a, preservar alt e bifurcar para /2
      controller.recordLiveEdit(path, "v2b");
      void controller.syncAfterNativeUndo(path, "v2b", "v1a");
      let bifurcations = 0;
      controller.recordLiveEdit(path, "v1a-alt", "edit: live", () => bifurcations++);
      await controller.waitForIdle();

      state = await controller.getFileAuditState(path);
      assert.equal(bifurcations, 1);
      assert.equal(state.branches.length, 2);
      assert.equal(state.activeBranch, "Notas/Corrida.md/2");
      assert.equal(await engine.readFileAtCommit(path, state.activeCommitSha), "v1a-alt");

      // 3) Undo nativo com conteúdo intermediário que não bate exatamente com nenhum ancestral:
      // deve recuar para o commit pai imediato (v1a) e bifurcar para /3 na próxima edição
      await controller.syncAfterNativeUndo(path, "v1a-alt", "v1a-parcial");
      controller.recordLiveEdit(path, "v1a-terceira");
      await controller.waitForIdle();

      state = await controller.getFileAuditState(path);
      assert.equal(state.branches.length, 3);
      assert.equal(state.activeBranch, "Notas/Corrida.md/3");
      assert.equal(await engine.readFileAtCommit(path, state.activeCommitSha), "v1a-terceira");

      await engine.dispose();
    } finally {
      rmSync(repoDir, { recursive: true, force: true });
    }
  });
});

describe("AuditController.reconcileWithDisk", () => {
  it("tracks notes the plugin never saw and records changes made while it was closed", async () => {
    const engine = new DiskGitEngine({ storage: createInMemoryStorage() });
    await engine.init();
    const controller = new AuditController(engine, { cursors: {} }, async () => {});

    // Nota que já existia no cofre antes do plugin
    assert.equal(await controller.reconcileWithDisk("Antiga.md", "conteúdo antigo"), "created");
    const [branch] = await engine.listBranches("Antiga.md");
    assert.ok(branch, "nota antiga ganhou histórico");

    // Disco igual ao histórico: nada a fazer
    assert.equal(await controller.reconcileWithDisk("Antiga.md", "conteúdo antigo"), "unchanged");

    // Editada por outro programa com o app fechado: entra no histórico em vez de ser sobrescrita depois
    const fresh = new AuditController(engine, { cursors: {} }, async () => {});
    assert.equal(await fresh.reconcileWithDisk("Antiga.md", "editada fora"), "external");
    const log = await engine.getLog(branch.name, 5);
    assert.equal(log.length, 2);
    assert.match(log[0].message, /^external/);
    assert.equal(await engine.readFileAtCommit("Antiga.md", log[0].sha), "editada fora");
    await engine.dispose();
  });
});

describe("AsyncSerialQueue & DraftQueue", () => {
  it("preserves FIFO order and recovers cleanly after a rejected task", async () => {
    const queue = new AsyncSerialQueue();
    const order = [];

    const p1 = queue.enqueue(async () => {
      await new Promise((r) => setTimeout(r, 15));
      order.push("first");
      return 1;
    });

    const p2 = queue.enqueue(() => {
      order.push("failing");
      throw new Error("boom");
    });

    const p3 = queue.enqueue(() => {
      order.push("third");
      return 3;
    });

    assert.equal(await p1, 1);
    await assert.rejects(p2, /boom/);
    assert.equal(await p3, 3);
    await queue.whenIdle();
    assert.deepEqual(order, ["first", "failing", "third"]);
  });

  it("coalesces bursts, filters stale drafts, and preserves newer drafts", async () => {
    const drafts = new DraftQueue(20);
    const drained = [];

    drafts.enqueueDraft("A.md", { content: "1", message: "m1" }, async (_p, d) => {
      drained.push(d.content);
    });
    drafts.enqueueDraft("A.md", { content: "2", message: "m2" }, async (_p, d) => {
      drained.push(d.content);
    });
    await drafts.waitForIdle();
    assert.deepEqual(drained, ["2"]);

    const cutoff = drafts.nextSeq();
    drafts.enqueueDraft("B.md", { content: "new", message: "m" }, async (_p, d) => {
      drained.push(d.content);
    });
    drafts.clearStale("B.md", cutoff);
    const newer = drafts.takeNewer("B.md", cutoff);
    assert.equal(newer?.content, "new");
    await drafts.waitForIdle();
  });
});

describe("Double native undo after parent fallback & sanitizeSettings & CM6 extension", () => {
  it("does not skip a commit on double Ctrl+Z after immediate-parent fallback", async () => {
    const repoDir = mkdtempSync(join(tmpdir(), "audit-double-undo-"));
    try {
      const engine = new DiskGitEngine({
        storage: createNodeFsStorage(repoDir),
      });
      await engine.init();

      const controller = new AuditController(engine, { cursors: {} }, async () => {}, 0);
      const path = "Notas/DoubleUndo.md";
      await controller.ensureFileTracked(path, "a");
      await controller.closeEditGroup(path, "a", "init");
      await controller.commitSnapshot(path, "abc", "c1");
      await controller.commitSnapshot(path, "abcdef", "c2");

      // 1º Ctrl+Z parcial ("abcd") recua para c1 ("abc") via fallback
      await controller.syncAfterNativeUndo(path, "abcdef", "abcd");
      let state = await controller.getFileAuditState(path);
      assert.equal(await engine.readFileAtCommit(path, state.activeCommitSha), "abc");

      // 2º Ctrl+Z para "abc" deve permanecer em c1 ("abc") e NÃO pular para "a"
      await controller.syncAfterNativeUndo(path, "abcd", "abc");
      state = await controller.getFileAuditState(path);
      assert.equal(await engine.readFileAtCommit(path, state.activeCommitSha), "abc");

      await engine.dispose();
    } finally {
      rmSync(repoDir, { recursive: true, force: true });
    }
  });

  it("sanitizes legacy settings and multiline author values", () => {
    const clean = sanitizeSettings({
      authorName: "Alice\n\rAdmin",
      authorEmail: "alice@example.com\n",
      notifyOnBifurcation: false,
      idleFlushMs: 2000,
    });
    assert.equal(clean.authorName, "Alice Admin");
    assert.equal(clean.authorEmail, "alice@example.com");
    assert.equal(clean.notifyOnBifurcation, false);
    assert.equal(clean.syncChain.enabled, false);
    assert.equal(clean.syncChain.rememberCredentials, false);
    assert.equal(clean.syncChain.savedCredentials, null);
    assert.equal(clean.syncChain.chainFingerprint, "");
    assert.equal("idleFlushMs" in clean, false);

    const validFp = "A".repeat(64);
    assert.equal(
      sanitizeSettings({ syncChain: { chainFingerprint: validFp } }).syncChain.chainFingerprint,
      validFp.toLowerCase()
    );
    assert.equal(
      sanitizeSettings({ syncChain: { chainFingerprint: "invalido" } }).syncChain.chainFingerprint,
      ""
    );
    const validSalt = "B".repeat(32);
    assert.equal(
      sanitizeSettings({ syncChain: { chainSaltHex: validSalt } }).syncChain.chainSaltHex,
      validSalt.toLowerCase()
    );
    assert.equal(
      sanitizeSettings({ syncChain: { chainSaltHex: "short" } }).syncChain.chainSaltHex,
      ""
    );
  });

  it("keeps device identity and secrets out of the shared data.json payload", () => {
    const settings = sanitizeSettings({
      syncChain: {
        deviceIpns: "k51device",
        deviceName: "PC",
        nodePrivateKeyBase64: "c2VjcmV0",
        rememberCredentials: true,
        savedCredentials: { ed25519SeedHex: "aa", mlDsaSeedHex: "bb" },
        topic: "canal",
        joinedAt: 123,
      },
    });
    const { shared, local } = splitDeviceLocalSettings(settings);
    for (const key of ["deviceIpns", "deviceName", "nodePrivateKeyBase64", "rememberCredentials", "savedCredentials"]) {
      assert.equal(key in shared.syncChain, false, key);
    }
    assert.equal(shared.syncChain.topic, "canal");
    assert.equal(shared.syncChain.joinedAt, 123);
    assert.equal(local.deviceIpns, "k51device");
    assert.equal(local.savedCredentials.ed25519SeedHex, "aa");
    const merged = sanitizeSettings({ ...shared, syncChain: { ...shared.syncChain, ...local } });
    assert.deepEqual(merged, settings);
  });

  it("translates real CM6 transactions into liveEdit, groupBoundary, undo, and redo hooks", () => {
    const events = [];
    const ext = createAuditEditorExtension({
      getActiveMarkdownPath: () => "Nota.md",
      isSuppressed: () => false,
      onLiveEdit: (p, c) => events.push(["live", p, c]),
      onGroupBoundary: (p, closed, next) => events.push(["boundary", p, closed, next]),
      onNativeUndo: (p, before, after) => events.push(["undo", p, before, after]),
      onNativeRedo: (p, after) => events.push(["redo", p, after]),
    });

    // Extrai o updateListener real de dentro do Extension[]
    const listenerFacet = ext[0];
    const notifyListener = (tr) => {
      listenerFacet.value({
        docChanged: tr.docChanged,
        startState: tr.startState,
        state: tr.state,
        transactions: [tr],
      });
    };

    let state = EditorState.create({ doc: "v1", extensions: [history()] });

    const tr1 = state.update({ changes: { from: 2, insert: " a" } });
    state = tr1.state;
    notifyListener(tr1);

    // Simula segunda digitação contínua dentro do mesmo grupo
    const tr2 = state.update({
      changes: { from: state.doc.length, insert: " b" },
      userEvent: "input.type",
    });
    state = tr2.state;
    notifyListener(tr2);

    undo({
      state,
      dispatch: (tr) => {
        state = tr.state;
        notifyListener(tr);
      },
    });

    redo({
      state,
      dispatch: (tr) => {
        state = tr.state;
        notifyListener(tr);
      },
    });

    assert.equal(events[0][0], "boundary");
    assert.equal(events[0][2], "v1");
    assert.equal(events[0][3], "v1 a");
    assert.ok(events.some((e) => e[0] === "undo" && e[3] === "v1"));
    assert.ok(events.some((e) => e[0] === "redo" && e[2] === "v1 a b"));
  });
});
