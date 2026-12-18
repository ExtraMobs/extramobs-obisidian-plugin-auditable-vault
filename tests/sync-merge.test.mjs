import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { describe, it } from "node:test";
import {
  createInMemoryStorage,
  createSharedMockNetwork,
  DiskGitEngine,
  CID,
  generateChainSaltHex,
  generateLocalDeviceIpns,
  createGitSyncChainManager,
  AuditController,
  buildCommitGraph,
  formatCommitMessage,
  parseCommitMessage,
  VaultNoteMaterializer,
  MockTFile,
  createAuditEditorExtension,
  EditorState,
} from "./helpers/harness.mjs";

describe("Encrypted PubSub Protocol (root_request, zero-loop convergence, file_request) — merge, exclusão, renomeação e materialização", () => {
  it("auto-rebases conflict-free remote edits onto local branch and preserves real offline conflicts", async () => {
    const ipnsA = generateLocalDeviceIpns();
    const ipnsB = generateLocalDeviceIpns();
    const net = createSharedMockNetwork();

    const engineA = new DiskGitEngine({ storage: createInMemoryStorage(), deviceIpns: ipnsA });
    const engineB = new DiskGitEngine({ storage: createInMemoryStorage(), deviceIpns: ipnsB });
    await engineA.init();
    await engineB.init();

    const vaultA = new Map();
    const vaultB = new Map();
    const mkApp = (store) => ({
      vault: {
        adapter: { exists: async (p) => store.has(p) },
        getAbstractFileByPath: (p) => (store.has(p) ? new MockTFile(p) : null),
        read: async (file) => store.get(file.path),
        modify: async (file, content) => {
          store.set(file.path, content);
        },
        create: async (p, content) => {
          store.set(p, content);
          return new MockTFile(p);
        },
        createFolder: async () => {},
      },
    });

    const controllerA = new AuditController(engineA, { cursors: {} }, async () => {}, 0);
    const controllerB = new AuditController(engineB, { cursors: {} }, async () => {}, 0);
    const matA = new VaultNoteMaterializer(mkApp(vaultA), engineA, controllerA);
    const matB = new VaultNoteMaterializer(mkApp(vaultB), engineB, controllerB);

    const managerA = createGitSyncChainManager(engineA, net.createTransport(engineA, "12D3KooWRA"));
    const managerB = createGitSyncChainManager(engineB, net.createTransport(engineB, "12D3KooWRB"));

    const salt = generateChainSaltHex();
    await managerA.connect({ topic: "rebase-test", deviceIpns: ipnsA, deviceName: "PC", chainSaltHex: salt }, { password: "pw" });
    await managerB.connect({ topic: "rebase-test", deviceIpns: ipnsB, deviceName: "Celular", chainSaltHex: salt }, { password: "pw" });

    // 1. A cria Nota.md (v1) e sincroniza para B
    vaultA.set("Nota.md", "v1");
    await controllerA.ensureFileTracked("Nota.md", "v1");
    await managerA.publishCurrentRoot();
    for (let i = 0; i < 40 && (await engineB.collectActiveVaultFiles(ipnsB)).length === 0; i++) {
      await new Promise((r) => setTimeout(r, 15));
    }
    await matB.materializeActiveFiles(ipnsB);
    assert.equal(vaultB.get("Nota.md"), "v1");

    // 2. B edita Nota.md (v2) sobre v1 (sem conflito) e publica -> A faz rebase automático da sua branch local e atualiza cursor + arquivo
    await controllerB.commitSnapshot("Nota.md", "v2", "edit\n\ngroup_closed");
    await managerB.publishCurrentRoot();
    for (let i = 0; i < 50; i++) {
      const filesA = await engineA.collectActiveVaultFiles(ipnsA);
      if (filesA.some((f) => f.content === "v2")) break;
      await new Promise((r) => setTimeout(r, 15));
    }
    const resMatA = await matA.materializeActiveFiles(ipnsA);
    assert.equal(resMatA.conflicts.length, 0);
    assert.equal(resMatA.updatedCount, 1);
    assert.equal(vaultA.get("Nota.md"), "v2");
    assert.deepEqual(resMatA.updatedFiles, [{ vaultPath: "Nota.md", content: "v2" }]);

    const stateA = await controllerA.getFileAuditState("Nota.md");
    const stateB = await controllerB.getFileAuditState("Nota.md");
    assert.equal(stateA.activeCommitSha, stateB.activeCommitSha);

    // 3. Edição concorrente divergente: cria commit de merge de 2 pais mantendo a edição mais recente (v3-celular)
    await managerA.disconnect();
    await managerB.disconnect();
    await controllerA.commitSnapshot("Nota.md", "v3-pc", "edit\n\ngroup_closed");
    await new Promise((r) => setTimeout(r, 1100));
    await controllerB.commitSnapshot("Nota.md", "v3-celular", "edit\n\ngroup_closed");
    vaultA.set("Nota.md", "v3-pc");
    vaultB.set("Nota.md", "v3-celular");

    await managerA.connect({ topic: "rebase-test", deviceIpns: ipnsA, deviceName: "PC", chainSaltHex: salt }, { password: "pw" });
    await managerB.connect({ topic: "rebase-test", deviceIpns: ipnsB, deviceName: "Celular", chainSaltHex: salt }, { password: "pw" });

    for (let i = 0; i < 60; i++) {
      const filesA = await engineA.collectActiveVaultFiles(ipnsA);
      const filesB = await engineB.collectActiveVaultFiles(ipnsB);
      if (filesA[0]?.content === "v3-celular" && filesA[0]?.commitSha === filesB[0]?.commitSha) break;
      await new Promise((r) => setTimeout(r, 15));
    }
    await matA.materializeActiveFiles(ipnsA);
    await matB.materializeActiveFiles(ipnsB);
    assert.equal(vaultA.get("Nota.md"), "v3-celular");
    assert.equal(vaultB.get("Nota.md"), "v3-celular");

    const mergedStateA = await controllerA.getFileAuditState("Nota.md");
    const mergedStateB = await controllerB.getFileAuditState("Nota.md");
    assert.equal(mergedStateA.activeCommitSha, mergedStateB.activeCommitSha);
    const mergeParents = await engineA.getObjectStore().getCommitParents(mergedStateA.activeCommitSha);
    assert.equal(mergeParents.length, 2);

    // Grafo de commits deve ligar ambos os pais ao commit de merge
    const branchesAfterMerge = await engineA.listBranches("Nota.md");
    const logsMap = new Map();
    for (const br of branchesAfterMerge) {
      logsMap.set(br.name, await engineA.getLog(br.name));
    }
    const graph = buildCommitGraph(branchesAfterMerge, logsMap, ipnsA);
    const mergeEdges = graph.edges.filter((e) => {
      const targetNode = graph.nodes.find((n) => n.row === e.toRow && n.lane === e.toLane);
      return targetNode?.commit.sha === mergedStateA.activeCommitSha;
    });
    assert.equal(mergeEdges.length, 2);

    // 4. Mesmo quando o conteúdo editado offline é idêntico, cria commit de merge unindo as duas bifurcações
    await managerA.disconnect();
    await managerB.disconnect();
    await controllerA.commitSnapshot("Nota.md", "v4-igual", "edit\n\ngroup_closed");
    await new Promise((r) => setTimeout(r, 1100));
    await controllerB.commitSnapshot("Nota.md", "v4-igual", "edit\n\ngroup_closed");
    const preIdenticalShaA = (await controllerA.getFileAuditState("Nota.md")).activeCommitSha;
    const preIdenticalShaB = (await controllerB.getFileAuditState("Nota.md")).activeCommitSha;
    assert.notEqual(preIdenticalShaA, preIdenticalShaB);

    await managerA.connect({ topic: "rebase-test", deviceIpns: ipnsA, deviceName: "PC", chainSaltHex: salt }, { password: "pw" });
    await managerB.connect({ topic: "rebase-test", deviceIpns: ipnsB, deviceName: "Celular", chainSaltHex: salt }, { password: "pw" });

    for (let i = 0; i < 60; i++) {
      const filesA = await engineA.collectActiveVaultFiles(ipnsA);
      const filesB = await engineB.collectActiveVaultFiles(ipnsB);
      const parentsA = filesA[0] ? await engineA.getObjectStore().getCommitParents(filesA[0].commitSha) : [];
      if (parentsA.length === 2 && filesA[0]?.commitSha === filesB[0]?.commitSha && filesA[0]?.commitSha !== preIdenticalShaA && filesA[0]?.commitSha !== preIdenticalShaB) {
        break;
      }
      await new Promise((r) => setTimeout(r, 15));
    }
    const identicalFinalA = (await engineA.collectActiveVaultFiles(ipnsA))[0];
    const identicalFinalB = (await engineB.collectActiveVaultFiles(ipnsB))[0];
    assert.equal(identicalFinalA.commitSha, identicalFinalB.commitSha);
    assert.equal((await engineA.getObjectStore().getCommitParents(identicalFinalA.commitSha)).length, 2);

    await managerA.disconnect();
    await managerB.disconnect();
    await engineA.dispose();
    await engineB.dispose();
  });

  it("supports custom IBranchReconcileStrategy injection and parseRenameTransition helper", async () => {
    assert.deepEqual(
      parseCommitMessage(formatCommitMessage("rename", "note_renamed", "A.md -> Pasta/B.md")).context,
      "A.md -> Pasta/B.md"
    );

    let customCalled = 0;
    const customReconciler = {
      async reconcile() {
        customCalled++;
        return [];
      },
    };

    const ipnsA = generateLocalDeviceIpns();
    const ipnsB = generateLocalDeviceIpns();
    const engineA = new DiskGitEngine({
      storage: createInMemoryStorage(),
      deviceIpns: ipnsA,
      reconciler: customReconciler,
    });
    const engineB = new DiskGitEngine({ storage: createInMemoryStorage(), deviceIpns: ipnsB });
    await engineA.init();
    await engineB.init();

    await engineB.commitFile("Ext.md", "v1", "init\n\nnote_created\nExt.md");
    const carBytes = await engineB.exportCar();
    await engineA.importCar(carBytes);
    assert.equal(customCalled, 1);

    await engineA.dispose();
    await engineB.dispose();
  });

  it("propagates file deletion across the chain and triggers onSelfRemoved when own IPNS is removed", async () => {
    const ipnsA = generateLocalDeviceIpns();
    const ipnsB = generateLocalDeviceIpns();
    const net = createSharedMockNetwork();

    const engineA = new DiskGitEngine({ storage: createInMemoryStorage(), deviceIpns: ipnsA });
    const engineB = new DiskGitEngine({ storage: createInMemoryStorage(), deviceIpns: ipnsB });
    await engineA.init();
    await engineB.init();

    const vaultB = new Map();
    const mkAppB = () => ({
      vault: {
        adapter: { exists: async (p) => vaultB.has(p) },
        getAbstractFileByPath: (p) => (vaultB.has(p) ? new MockTFile(p) : null),
        read: async (file) => vaultB.get(file.path),
        modify: async (file, content) => vaultB.set(file.path, content),
        create: async (p, content) => {
          vaultB.set(p, content);
          return new MockTFile(p);
        },
        delete: async (file) => {
          vaultB.delete(file.path);
        },
        createFolder: async () => {},
      },
      fileManager: { trashFile: async (file) => vaultB.delete(file.path) },
    });

    const controllerB = new AuditController(engineB, { cursors: {} }, async () => {}, 0);
    const matB = new VaultNoteMaterializer(mkAppB(), engineB, controllerB);

    let selfRemovedEvent = null;
    let peerRemovedAckOnA = null;
    let deletedPathsSeenOnB = [];
    const managerA = createGitSyncChainManager(engineA, net.createTransport(engineA, "12D3KooWDA"), {
      onPeerRemovedAck: (evt) => {
        peerRemovedAckOnA = evt;
      },
    });
    const managerB = createGitSyncChainManager(engineB, net.createTransport(engineB, "12D3KooWDB"), {
      onSyncApplied: async (evt) => {
        if (evt.importResult.deletedPaths?.length) {
          deletedPathsSeenOnB = evt.importResult.deletedPaths;
          await matB.deleteVaultFiles(evt.importResult.deletedPaths);
        }
        await matB.materializeActiveFiles(ipnsB);
      },
      onSelfRemoved: (evt) => {
        selfRemovedEvent = evt;
      },
    });

    const salt = generateChainSaltHex();
    await managerA.connect({ topic: "del-test", deviceIpns: ipnsA, deviceName: "PC", chainSaltHex: salt }, { password: "pw" });
    await managerB.connect({ topic: "del-test", deviceIpns: ipnsB, deviceName: "Celular", chainSaltHex: salt }, { password: "pw" });

    // 1. A cria Apagar.md e sincroniza para B
    await engineA.commitFile("Apagar.md", "conteudo temporario", "init\n\nnote_created\nApagar.md");
    await managerA.publishCurrentRoot();
    for (let i = 0; i < 40 && !vaultB.has("Apagar.md"); i++) {
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.equal(vaultB.get("Apagar.md"), "conteudo temporario");

    // 2. A apaga Apagar.md e publica -> B arquiva a branch ativa e apaga o .md do vault
    await new Promise((r) => setTimeout(r, 1100));
    await engineA.deleteFile("Apagar.md");
    await managerA.publishCurrentRoot();
    for (let i = 0; i < 50 && vaultB.has("Apagar.md"); i++) {
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.deepEqual(deletedPathsSeenOnB, ["Apagar.md"]);
    assert.equal(vaultB.has("Apagar.md"), false);
    assert.equal((await engineB.collectActiveVaultFiles(ipnsB)).length, 0);

    // 3. A remove o IPNS de B -> B recebe peer_removed, envia peer_removed_ack e dispara onSelfRemoved
    await managerA.removePeer(ipnsB);
    for (let i = 0; i < 40 && (!selfRemovedEvent || !peerRemovedAckOnA); i++) {
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.ok(selfRemovedEvent);
    assert.equal(selfRemovedEvent.removedByIpns, ipnsA);
    assert.equal(selfRemovedEvent.removedByDeviceName, "PC");
    assert.ok(peerRemovedAckOnA);
    assert.equal(peerRemovedAckOnA.targetIpns, ipnsB);
    assert.equal(peerRemovedAckOnA.senderIpns, ipnsB);

    // 3b. Se B reentrar depois e receber um peer_removed antigo (removedAt < connectedAt), ignora
    selfRemovedEvent = null;
    const staleRemoval = await managerA.sealEnvelope({
      type: "peer_removed",
      targetIpns: ipnsB,
      removedAt: Date.now() - 60_000,
      senderIpns: ipnsA,
      deviceName: "PC",
    });
    await net.createTransport(engineA, "12D3KooWDA").publishEnvelope(staleRemoval);
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(selfRemovedEvent, null);

    // 4. Mesmo após múltiplos commits, blocos RepoRoot recentes permanecem no blockstore para peers em trânsito
    const prevCid = await engineA.getRootCidString();
    await engineA.commitFile("Extra.md", "conteudo", "init\n\nnote_created\nExtra.md");
    const nextCid = await engineA.getRootCidString();
    assert.notEqual(prevCid, nextCid);
    const { CID } = await import("multiformats/cid");
    assert.equal(await engineA.getIpldBridge().getBlockstore().has(CID.parse(prevCid)), true);

    await managerA.disconnect();
    await managerB.disconnect();
    await engineA.dispose();
    await engineB.dispose();
  });

  it("propaga exclusao pelo peer recebedor (sem edicao local) e quando ambos editaram", async () => {
    const ipnsA = "k51qzi5uqu5dh6b0deletebidir0000000000000000000000000000000001";
    const ipnsB = "k51qzi5uqu5dh6b0deletebidir0000000000000000000000000000000002";
    const net = createSharedMockNetwork();

    const engineA = new DiskGitEngine({ storage: createInMemoryStorage(), deviceIpns: ipnsA });
    const engineB = new DiskGitEngine({ storage: createInMemoryStorage(), deviceIpns: ipnsB });
    await engineA.init();
    await engineB.init();

    const vaultA = new Map();
    const vaultB = new Map();
    const mkMockApp = (vaultMap) => ({
      vault: {
        adapter: { exists: async (p) => vaultMap.has(p) },
        getAbstractFileByPath: (p) => (vaultMap.has(p) ? new MockTFile(p) : null),
        read: async (file) => vaultMap.get(file.path),
        modify: async (file, content) => vaultMap.set(file.path, content),
        create: async (p, content) => {
          vaultMap.set(p, content);
          return new MockTFile(p);
        },
        delete: async (file) => {
          vaultMap.delete(file.path);
        },
        createFolder: async () => {},
      },
      fileManager: { trashFile: async (file) => vaultMap.delete(file.path) },
    });

    const controllerA = new AuditController(engineA, { cursors: {} }, async () => {}, 0);
    const controllerB = new AuditController(engineB, { cursors: {} }, async () => {}, 0);
    const matA = new VaultNoteMaterializer(mkMockApp(vaultA), engineA, controllerA);
    const matB = new VaultNoteMaterializer(mkMockApp(vaultB), engineB, controllerB);

    let deletedPathsOnA = [];
    let deletedPathsOnB = [];
    const managerA = createGitSyncChainManager(engineA, net.createTransport(engineA, "12D3KooWDA2"), {
      onSyncApplied: async (evt) => {
        if (evt.importResult.deletedPaths?.length) {
          deletedPathsOnA = evt.importResult.deletedPaths;
          await matA.deleteVaultFiles(evt.importResult.deletedPaths);
        }
        await matA.materializeActiveFiles(ipnsA);
      },
    });
    const managerB = createGitSyncChainManager(engineB, net.createTransport(engineB, "12D3KooWDB2"), {
      onSyncApplied: async (evt) => {
        if (evt.importResult.deletedPaths?.length) {
          deletedPathsOnB = evt.importResult.deletedPaths;
          await matB.deleteVaultFiles(evt.importResult.deletedPaths);
        }
        await matB.materializeActiveFiles(ipnsB);
      },
    });

    const salt = generateChainSaltHex();
    await managerA.connect({ topic: "del-bidir", deviceIpns: ipnsA, deviceName: "PC", chainSaltHex: salt }, { password: "pw" });
    await managerB.connect({ topic: "del-bidir", deviceIpns: ipnsB, deviceName: "Celular", chainSaltHex: salt }, { password: "pw" });

    // Cenário 1: A cria Recebida.md, sincroniza para B; B NÃO edita e apaga Recebida.md no mesmo segundo Unix
    await engineA.commitFile("Recebida.md", "criada em A", "init\n\nnote_created\nRecebida.md");
    vaultA.set("Recebida.md", "criada em A");
    await managerA.publishCurrentRoot();
    for (let i = 0; i < 50 && !vaultB.has("Recebida.md"); i++) {
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.equal(vaultB.get("Recebida.md"), "criada em A");

    const delResB = await engineB.deleteFile("Recebida.md");
    assert.ok(delResB, "Peer recebedor sem branch local deve conseguir criar commit de exclusão");
    vaultB.delete("Recebida.md");
    assert.equal((await engineB.collectActiveVaultFiles(ipnsB)).length, 0);

    await managerB.publishCurrentRoot();
    for (let i = 0; i < 60 && vaultA.has("Recebida.md"); i++) {
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.deepEqual(deletedPathsOnA, ["Recebida.md"]);
    assert.equal(vaultA.has("Recebida.md"), false);
    assert.equal((await engineA.collectActiveVaultFiles(ipnsA)).length, 0);

    for (let i = 0; i < 50; i++) {
      const cidA = await engineA.getRootCidString();
      const cidB = await engineB.getRootCidString();
      if (cidA && cidA === cidB) break;
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.equal(await engineA.getRootCidString(), await engineB.getRootCidString());

    // Cenário 2: Ambos A e B editam Conjunta.md -> A apaga -> não ressuscita em A e apaga em B
    await engineA.commitFile("Conjunta.md", "versao A", "init\n\nnote_created\nConjunta.md");
    vaultA.set("Conjunta.md", "versao A");
    await managerA.publishCurrentRoot();
    for (let i = 0; i < 50 && !vaultB.has("Conjunta.md"); i++) {
      await new Promise((r) => setTimeout(r, 15));
    }

    await engineB.commitFile("Conjunta.md", "versao B", "edit\n\nuser_edit\nConjunta.md");
    vaultB.set("Conjunta.md", "versao B");
    await managerB.publishCurrentRoot();
    for (let i = 0; i < 60 && vaultA.get("Conjunta.md") !== "versao B"; i++) {
      await new Promise((r) => setTimeout(r, 15));
    }

    const delResA = await engineA.deleteFile("Conjunta.md");
    assert.ok(delResA);
    vaultA.delete("Conjunta.md");
    assert.equal(
      (await engineA.collectActiveVaultFiles(ipnsA)).length,
      0,
      "Excluir nota editada por ambos deve limpar refs de outros peers para não ressuscitar localmente"
    );

    await managerA.publishCurrentRoot();
    for (let i = 0; i < 60 && vaultB.has("Conjunta.md"); i++) {
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.deepEqual(deletedPathsOnB, ["Conjunta.md"]);
    assert.equal(vaultB.has("Conjunta.md"), false);
    assert.equal((await engineB.collectActiveVaultFiles(ipnsB)).length, 0);

    for (let i = 0; i < 50; i++) {
      const cidA = await engineA.getRootCidString();
      const cidB = await engineB.getRootCidString();
      if (cidA && cidA === cidB) break;
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.equal(await engineA.getRootCidString(), await engineB.getRootCidString());

    await managerA.disconnect();
    await managerB.disconnect();
    await engineA.dispose();
    await engineB.dispose();
  });

  it("propaga renomeação sem ressuscitar caminho antigo e concilia edição offline concorrente por ordem temporal", async () => {
    const ipnsA = "k51qzi5uqu5dh6b0renameprop000000000000000000000000000000000001";
    const ipnsB = "k51qzi5uqu5dh6b0renameprop000000000000000000000000000000000002";
    const net = createSharedMockNetwork();

    const engineA = new DiskGitEngine({ storage: createInMemoryStorage(), deviceIpns: ipnsA });
    const engineB = new DiskGitEngine({ storage: createInMemoryStorage(), deviceIpns: ipnsB });
    await engineA.init();
    await engineB.init();

    const vaultA = new Map();
    const vaultB = new Map();
    const mkMockApp = (vaultMap) => ({
      vault: {
        adapter: { exists: async (p) => vaultMap.has(p) },
        getAbstractFileByPath: (p) => (vaultMap.has(p) ? new MockTFile(p) : null),
        read: async (file) => vaultMap.get(file.path),
        modify: async (file, content) => vaultMap.set(file.path, content),
        create: async (p, content) => {
          vaultMap.set(p, content);
          return new MockTFile(p);
        },
        delete: async (file) => {
          vaultMap.delete(file.path);
        },
        createFolder: async () => {},
      },
      fileManager: { trashFile: async (file) => vaultMap.delete(file.path) },
    });

    const controllerA = new AuditController(engineA, { cursors: {} }, async () => {}, 0);
    const controllerB = new AuditController(engineB, { cursors: {} }, async () => {}, 0);
    const matA = new VaultNoteMaterializer(mkMockApp(vaultA), engineA, controllerA);
    const matB = new VaultNoteMaterializer(mkMockApp(vaultB), engineB, controllerB);

    let deletedOnA = [];
    let deletedOnB = [];
    const managerA = createGitSyncChainManager(engineA, net.createTransport(engineA, "12D3KooWRenA"), {
      onSyncApplied: async (evt) => {
        if (evt.importResult.deletedPaths?.length) {
          deletedOnA = evt.importResult.deletedPaths;
          await matA.deleteVaultFiles(evt.importResult.deletedPaths);
        }
        await matA.materializeActiveFiles(ipnsA);
      },
    });
    const managerB = createGitSyncChainManager(engineB, net.createTransport(engineB, "12D3KooWRenB"), {
      onSyncApplied: async (evt) => {
        if (evt.importResult.deletedPaths?.length) {
          deletedOnB = evt.importResult.deletedPaths;
          await matB.deleteVaultFiles(evt.importResult.deletedPaths);
        }
        await matB.materializeActiveFiles(ipnsB);
      },
    });

    const salt = generateChainSaltHex();
    await managerA.connect({ topic: "ren-test", deviceIpns: ipnsA, deviceName: "PC", chainSaltHex: salt }, { password: "pw" });
    await managerB.connect({ topic: "ren-test", deviceIpns: ipnsB, deviceName: "Celular", chainSaltHex: salt }, { password: "pw" });

    // Cenário 1: A cria Antiga.md -> sincroniza -> A renomeia para Nova.md -> B apaga Antiga.md e cria Nova.md sem ressuscitar
    await engineA.commitFile("Antiga.md", "conteudo inicial", "init\n\nnote_created\nAntiga.md");
    vaultA.set("Antiga.md", "conteudo inicial");
    await managerA.publishCurrentRoot();
    for (let i = 0; i < 40 && !vaultB.has("Antiga.md"); i++) {
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.equal(vaultB.get("Antiga.md"), "conteudo inicial");

    await engineA.renameFile("Antiga.md", "Nova.md", "conteudo inicial");
    vaultA.delete("Antiga.md");
    vaultA.set("Nova.md", "conteudo inicial");
    await managerA.publishCurrentRoot();

    for (let i = 0; i < 60 && (vaultB.has("Antiga.md") || !vaultB.has("Nova.md")); i++) {
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.deepEqual(deletedOnB, ["Antiga.md"]);
    assert.equal(vaultB.has("Antiga.md"), false);
    assert.equal(vaultB.get("Nova.md"), "conteudo inicial");
    assert.equal(vaultA.has("Antiga.md"), false);

    for (let i = 0; i < 50; i++) {
      const cidA = await engineA.getRootCidString();
      const cidB = await engineB.getRootCidString();
      if (cidA && cidA === cidB) break;
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.equal(await engineA.getRootCidString(), await engineB.getRootCidString());

    // Cenário 2: Edição offline concorrente + renomeação (Doc.md v1 -> A renomeia para DocRenomeado.md em t1, B edita Doc.md em t2 > t1)
    await engineA.commitFile("Doc.md", "v1", "init\n\nnote_created\nDoc.md");
    vaultA.set("Doc.md", "v1");
    await managerA.publishCurrentRoot();
    for (let i = 0; i < 40 && !vaultB.has("Doc.md"); i++) {
      await new Promise((r) => setTimeout(r, 15));
    }

    await managerA.disconnect();
    await managerB.disconnect();

    await engineA.renameFile("Doc.md", "DocRenomeado.md", "v1");
    vaultA.delete("Doc.md");
    vaultA.set("DocRenomeado.md", "v1");

    const docOnB = (await engineB.collectActiveVaultFiles(ipnsB)).find((f) => f.vaultPath === "Doc.md");
    assert.ok(docOnB);
    await new Promise((r) => setTimeout(r, 1100));
    await engineB.commitFile("Doc.md", "v2 editado em B", "edit\n\ngroup_closed", docOnB.commitSha);
    vaultB.set("Doc.md", "v2 editado em B");

    await managerA.connect({ topic: "ren-test", deviceIpns: ipnsA, deviceName: "PC", chainSaltHex: salt }, { password: "pw" });
    await managerB.connect({ topic: "ren-test", deviceIpns: ipnsB, deviceName: "Celular", chainSaltHex: salt }, { password: "pw" });

    for (let i = 0; i < 80; i++) {
      const cidA = await engineA.getRootCidString();
      const cidB = await engineB.getRootCidString();
      if (cidA && cidA === cidB && vaultA.get("DocRenomeado.md") === "v2 editado em B" && vaultB.get("DocRenomeado.md") === "v2 editado em B") {
        break;
      }
      await new Promise((r) => setTimeout(r, 20));
    }

    assert.equal(vaultA.has("Doc.md"), false);
    assert.equal(vaultB.has("Doc.md"), false);
    assert.equal(vaultA.get("DocRenomeado.md"), "v2 editado em B");
    assert.equal(vaultB.get("DocRenomeado.md"), "v2 editado em B");
    assert.ok(deletedOnA.includes("Doc.md") || deletedOnB.includes("Doc.md"));
    assert.equal(await engineA.getRootCidString(), await engineB.getRootCidString());

    await managerA.disconnect();
    await managerB.disconnect();
    await engineA.dispose();
    await engineB.dispose();
  });

  it("executa replay cronológico por hash resolvendo colisão cruzada A->B e C->A", async () => {
    const ipnsA = "k51qzi5uqu5dh6b0crossswap0000000000000000000000000000000000001";
    const ipnsB = "k51qzi5uqu5dh6b0crossswap0000000000000000000000000000000000002";
    const net = createSharedMockNetwork();

    const engineA = new DiskGitEngine({ storage: createInMemoryStorage(), deviceIpns: ipnsA });
    const engineB = new DiskGitEngine({ storage: createInMemoryStorage(), deviceIpns: ipnsB });
    await engineA.init();
    await engineB.init();

    const vaultA = new Map();
    const vaultB = new Map();
    const mkMockApp = (vaultMap) => ({
      vault: {
        adapter: { exists: async (p) => vaultMap.has(p) },
        getAbstractFileByPath: (p) => (vaultMap.has(p) ? new MockTFile(p) : null),
        read: async (file) => vaultMap.get(file.path),
        modify: async (file, content) => vaultMap.set(file.path, content),
        create: async (p, content) => {
          vaultMap.set(p, content);
          return new MockTFile(p);
        },
        delete: async (file) => {
          vaultMap.delete(file.path);
        },
        createFolder: async () => {},
      },
      fileManager: { trashFile: async (file) => vaultMap.delete(file.path) },
    });

    const controllerA = new AuditController(engineA, { cursors: {} }, async () => {}, 0);
    const controllerB = new AuditController(engineB, { cursors: {} }, async () => {}, 0);
    const matA = new VaultNoteMaterializer(mkMockApp(vaultA), engineA, controllerA);
    const matB = new VaultNoteMaterializer(mkMockApp(vaultB), engineB, controllerB);

    let deletedOnB = [];
    const managerA = createGitSyncChainManager(engineA, net.createTransport(engineA, "12D3KooWSwapA"), {
      onSyncApplied: async (evt) => {
        if (evt.importResult.deletedPaths?.length) {
          await matA.deleteVaultFiles(evt.importResult.deletedPaths);
        }
        await matA.materializeActiveFiles(ipnsA);
      },
    });
    const managerB = createGitSyncChainManager(engineB, net.createTransport(engineB, "12D3KooWSwapB"), {
      onSyncApplied: async (evt) => {
        if (evt.importResult.deletedPaths?.length) {
          deletedOnB = evt.importResult.deletedPaths;
          await matB.deleteVaultFiles(evt.importResult.deletedPaths);
        }
        await matB.materializeActiveFiles(ipnsB);
      },
    });

    const salt = generateChainSaltHex();
    await managerA.connect({ topic: "swap-test", deviceIpns: ipnsA, deviceName: "PC", chainSaltHex: salt }, { password: "pw" });
    await managerB.connect({ topic: "swap-test", deviceIpns: ipnsB, deviceName: "Celular", chainSaltHex: salt }, { password: "pw" });

    // 1. A cria A.md e C.md e sincroniza para B
    await engineA.commitFile("A.md", "conteudo A", "init\n\nnote_created\nA.md");
    vaultA.set("A.md", "conteudo A");
    await engineA.commitFile("C.md", "conteudo C", "init\n\nnote_created\nC.md");
    vaultA.set("C.md", "conteudo C");
    await managerA.publishCurrentRoot();
    for (let i = 0; i < 50 && (!vaultB.has("A.md") || !vaultB.has("C.md")); i++) {
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.equal(vaultB.get("A.md"), "conteudo A");
    assert.equal(vaultB.get("C.md"), "conteudo C");

    // 2. Em ordem cronológica: A.md -> B.md, depois C.md -> A.md
    await new Promise((r) => setTimeout(r, 1100));
    await engineA.renameFile("A.md", "B.md", "conteudo A");
    vaultA.delete("A.md");
    vaultA.set("B.md", "conteudo A");

    await new Promise((r) => setTimeout(r, 1100));
    await engineA.renameFile("C.md", "A.md", "conteudo C");
    vaultA.delete("C.md");
    vaultA.set("A.md", "conteudo C");

    await managerA.publishCurrentRoot();
    for (let i = 0; i < 120 && (vaultB.has("C.md") || vaultB.get("B.md") !== "conteudo A" || vaultB.get("A.md") !== "conteudo C"); i++) {
      await new Promise((r) => setTimeout(r, 25));
    }

    assert.deepEqual(deletedOnB, ["C.md"]);
    assert.equal(vaultB.has("C.md"), false);
    assert.equal(vaultB.get("B.md"), "conteudo A");
    assert.equal(vaultB.get("A.md"), "conteudo C");

    for (let i = 0; i < 50; i++) {
      const cidA = await engineA.getRootCidString();
      const cidB = await engineB.getRootCidString();
      if (cidA && cidA === cidB) break;
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.equal(await engineA.getRootCidString(), await engineB.getRootCidString());

    await managerA.disconnect();
    await managerB.disconnect();
    await engineA.dispose();
    await engineB.dispose();
  });

  it("preserva edição offline concorrente em nota com renomeação encadeada A->B->C", async () => {
    const ipnsA = "k51qzi5uqu5dh6b0chainren00000000000000000000000000000000000001";
    const ipnsB = "k51qzi5uqu5dh6b0chainren00000000000000000000000000000000000002";
    const net = createSharedMockNetwork();

    const engineA = new DiskGitEngine({ storage: createInMemoryStorage(), deviceIpns: ipnsA });
    const engineB = new DiskGitEngine({ storage: createInMemoryStorage(), deviceIpns: ipnsB });
    await engineA.init();
    await engineB.init();

    const vaultA = new Map();
    const vaultB = new Map();
    const mkMockApp = (vaultMap) => ({
      vault: {
        adapter: { exists: async (p) => vaultMap.has(p) },
        getAbstractFileByPath: (p) => (vaultMap.has(p) ? new MockTFile(p) : null),
        read: async (file) => vaultMap.get(file.path),
        modify: async (file, content) => vaultMap.set(file.path, content),
        create: async (p, content) => {
          vaultMap.set(p, content);
          return new MockTFile(p);
        },
        delete: async (file) => {
          vaultMap.delete(file.path);
        },
        createFolder: async () => {},
      },
      fileManager: { trashFile: async (file) => vaultMap.delete(file.path) },
    });

    const controllerA = new AuditController(engineA, { cursors: {} }, async () => {}, 0);
    const controllerB = new AuditController(engineB, { cursors: {} }, async () => {}, 0);
    const matA = new VaultNoteMaterializer(mkMockApp(vaultA), engineA, controllerA);
    const matB = new VaultNoteMaterializer(mkMockApp(vaultB), engineB, controllerB);

    const managerA = createGitSyncChainManager(engineA, net.createTransport(engineA, "12D3KooWChainA"), {
      onSyncApplied: async (evt) => {
        if (evt.importResult.deletedPaths?.length) {
          await matA.deleteVaultFiles(evt.importResult.deletedPaths);
        }
        await matA.materializeActiveFiles(ipnsA);
      },
    });
    const managerB = createGitSyncChainManager(engineB, net.createTransport(engineB, "12D3KooWChainB"), {
      onSyncApplied: async (evt) => {
        if (evt.importResult.deletedPaths?.length) {
          await matB.deleteVaultFiles(evt.importResult.deletedPaths);
        }
        await matB.materializeActiveFiles(ipnsB);
      },
    });

    const salt = generateChainSaltHex();
    await managerA.connect({ topic: "chain-ren", deviceIpns: ipnsA, deviceName: "PC", chainSaltHex: salt }, { password: "pw" });
    await managerB.connect({ topic: "chain-ren", deviceIpns: ipnsB, deviceName: "Celular", chainSaltHex: salt }, { password: "pw" });

    // 1. A cria ChainA.md e sincroniza para B
    await engineA.commitFile("ChainA.md", "v1", "init\n\nnote_created\nChainA.md");
    vaultA.set("ChainA.md", "v1");
    await managerA.publishCurrentRoot();
    for (let i = 0; i < 40 && !vaultB.has("ChainA.md"); i++) {
      await new Promise((r) => setTimeout(r, 15));
    }

    const baseOnB = (await engineB.collectActiveVaultFiles(ipnsB)).find((f) => f.vaultPath === "ChainA.md");
    assert.ok(baseOnB);

    // 2. Offline: A renomeia ChainA -> ChainB -> ChainC; B edita ChainA com timestamp posterior
    await managerA.disconnect();
    await managerB.disconnect();

    await engineA.renameFile("ChainA.md", "ChainB.md", "v1");
    vaultA.delete("ChainA.md");
    vaultA.set("ChainB.md", "v1");
    await engineA.renameFile("ChainB.md", "ChainC.md", "v1");
    vaultA.delete("ChainB.md");
    vaultA.set("ChainC.md", "v1");

    await new Promise((r) => setTimeout(r, 1100));
    await engineB.commitFile("ChainA.md", "v2 offline", "edit\n\ngroup_closed", baseOnB.commitSha);
    vaultB.set("ChainA.md", "v2 offline");

    // 3. Ao reconectar, ChainC.md recebe "v2 offline" em ambos e nenhum arquivo antigo sobra
    await managerA.connect({ topic: "chain-ren", deviceIpns: ipnsA, deviceName: "PC", chainSaltHex: salt }, { password: "pw" });
    await managerB.connect({ topic: "chain-ren", deviceIpns: ipnsB, deviceName: "Celular", chainSaltHex: salt }, { password: "pw" });

    for (let i = 0; i < 80; i++) {
      const cidA = await engineA.getRootCidString();
      const cidB = await engineB.getRootCidString();
      if (
        cidA &&
        cidA === cidB &&
        vaultA.get("ChainC.md") === "v2 offline" &&
        vaultB.get("ChainC.md") === "v2 offline"
      ) {
        break;
      }
      await new Promise((r) => setTimeout(r, 25));
    }

    assert.equal(vaultA.has("ChainA.md"), false);
    assert.equal(vaultA.has("ChainB.md"), false);
    assert.equal(vaultB.has("ChainA.md"), false);
    assert.equal(vaultB.has("ChainB.md"), false);
    assert.equal(vaultA.get("ChainC.md"), "v2 offline");
    assert.equal(vaultB.get("ChainC.md"), "v2 offline");
    assert.equal(await engineA.getRootCidString(), await engineB.getRootCidString());

    await managerA.disconnect();
    await managerB.disconnect();
    await engineA.dispose();
    await engineB.dispose();
  });

  it("não sobrescreve nota em edição ativa durante materialização e dispara onCursorActivity ao mover cursor", async () => {
    const ipns = "k51qzi5uqu5dh6b0nooverwrite0000000000000000000000000000000001";
    const engine = new DiskGitEngine({ storage: createInMemoryStorage(), deviceIpns: ipns });
    await engine.init();

    const vault = new Map([["Editando.md", "texto mais novo no disco"]]);
    let modifyCalls = 0;
    const mockApp = {
      vault: {
        adapter: { exists: async (p) => vault.has(p) },
        getAbstractFileByPath: (p) => (vault.has(p) ? new MockTFile(p) : null),
        read: async (file) => vault.get(file.path),
        modify: async (file, content) => {
          modifyCalls++;
          vault.set(file.path, content);
        },
        create: async (p, content) => {
          vault.set(p, content);
          return new MockTFile(p);
        },
        delete: async (file) => {
          vault.delete(file.path);
        },
        createFolder: async () => {},
      },
      fileManager: { trashFile: async (file) => vault.delete(file.path) },
    };

    const controller = new AuditController(engine, { cursors: {} }, async () => {}, 0);
    const mat = new VaultNoteMaterializer(mockApp, engine, controller);

    const c1 = await engine.commitFile("Editando.md", "v1 commit", "init\n\nnote_created\nEditando.md");
    await controller.syncExternalCursor("Editando.md", c1.branchName, c1.commitSha, "v1 commit");

    // 1. Mesmo commitSha no cursor -> não sobrescreve edição local em andamento
    const res1 = await mat.materializeActiveFiles(ipns);
    assert.equal(res1.updatedCount, 0);
    assert.equal(modifyCalls, 0);
    assert.equal(vault.get("Editando.md"), "texto mais novo no disco");

    // 2. Commit diferente (simulando atualização remota), mas com grupo de edição aberto -> também não sobrescreve
    const c2 = await engine.commitFile("Editando.md", "v2 remoto", "edit\n\ngroup_closed", c1.commitSha);
    assert.notEqual(c2.commitSha, c1.commitSha);
    controller.recordLiveEdit("Editando.md", "digitando agora");
    await controller.waitForIdle();
    assert.equal(controller.isEditingActive("Editando.md"), true);

    const res2 = await mat.materializeActiveFiles(ipns);
    assert.equal(res2.updatedCount, 0);
    assert.equal(modifyCalls, 0);

    // 3. Movimento de cursor sem alteração de documento dispara onCursorActivity
    const cursorEvents = [];
    const ext = createAuditEditorExtension({
      getActiveMarkdownPath: () => "Editando.md",
      isSuppressed: () => false,
      onLiveEdit: () => {},
      onGroupBoundary: () => {},
      onNativeUndo: () => {},
      onNativeRedo: () => {},
      onCursorActivity: (p) => cursorEvents.push(p),
    });
    const st0 = EditorState.create({ doc: "abc def", extensions: [ext] });
    const trMove = st0.update({ selection: { anchor: 3 } });
    const listener = ext[0];
    const fakeUpdate = {
      docChanged: false,
      selectionSet: trMove.selection !== st0.selection,
      startState: st0,
      state: trMove.state,
      transactions: [trMove],
    };
    if (typeof listener === "function") {
      listener(fakeUpdate);
    } else if (listener && typeof listener.value === "function") {
      listener.value(fakeUpdate);
    } else if (listener && typeof listener.extension?.value === "function") {
      listener.extension.value(fakeUpdate);
    }
    assert.deepEqual(cursorEvents, ["Editando.md"]);

    await engine.dispose();
  });
});
