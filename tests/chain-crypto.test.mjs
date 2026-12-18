import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { describe, it } from "node:test";
import {
  createInMemoryStorage,
  branchNaming,
  DiskGitEngine,
  CID,
  HybridChainAuth,
  generateChainSaltHex,
  generateLocalDeviceIpns,
  encodeRepoRoot,
  verifyRepoRootBytes,
  SyncChainManager,
  createGitSyncChainManager,
  AuditController,
  buildCommitGraph,
  buildLinearTimeline,
  detectDefaultDeviceName,
  VaultNoteMaterializer,
  MockTFile,
  HeliaP2pTransport,
  generateNodePrivateKeyBase64,
} from "./helpers/harness.mjs";

describe("v0.0.3 Hybrid PQC (Ed25519 + ML-DSA-65), <IPNS>/... namespace, IBlockTransform & SyncChainManager", () => {
  it("signs and verifies RepoRoot v2 with Ed25519 + ML-DSA-65 and rejects tampered/forged payloads", async () => {
    const authA = await HybridChainAuth.fromPassword("senha-secreta-123", "meu-vault");
    const authA2 = await HybridChainAuth.fromPassword("senha-secreta-123", "meu-vault");
    const attackerAuth = await HybridChainAuth.fromPassword("senha-errada", "meu-vault");

    const pubA = authA.getPublicKeys();
    const pubA2 = authA2.getPublicKeys();
    assert.deepEqual(pubA.ed25519PubKey, pubA2.ed25519PubKey);
    assert.deepEqual(pubA.mlDsaPubKey, pubA2.mlDsaPubKey);

    const encoded = await encodeRepoRoot(
      "refs/heads/k51abc/Nota.md/1",
      { "refs/heads/k51abc/Nota.md/1": "a".repeat(40) },
      {
        peers: [{ ipnsKey: "k51abc00000000000001", deviceName: "PC", addedAt: 1000 }],
        signer: authA,
      }
    );

    const valid = await verifyRepoRootBytes(encoded.bytes, authA2);
    assert.equal(valid.ok, true);
    assert.equal(valid.root?.version, 2);
    assert.equal(valid.root?.peers?.[0]?.deviceName, "PC");

    // Rejeita verificação por outra senha (ou injeção no GossipSub)
    const wrongKey = await verifyRepoRootBytes(encoded.bytes, attackerAuth);
    assert.equal(wrongKey.ok, false);

    // Rejeita bloco adulterado
    const tampered = new Uint8Array(encoded.bytes);
    tampered[tampered.length - 5] ^= 0xff;
    const tamperedRes = await verifyRepoRootBytes(tampered, authA2);
    assert.equal(tamperedRes.ok, false);
  });

  it("isolates branches under <IPNS>/..., prioritizes current device in graph/timeline, and supports IBlockTransform", async () => {
    const ipnsA = generateLocalDeviceIpns();
    const ipnsB = generateLocalDeviceIpns();
    assert.equal(branchNaming.isDeviceIpnsSegment(ipnsA), true);
    assert.notEqual(ipnsA, ipnsB);

    const xorTransform = {
      id: "test-xor",
      async encode(plain) {
        return plain.map((b) => b ^ 0x5a);
      },
      async decode(stored) {
        return stored.map((b) => b ^ 0x5a);
      },
    };

    const storage = createInMemoryStorage();
    const engineA = new DiskGitEngine({
      storage,
      deviceIpns: ipnsA,
      blockTransform: xorTransform,
    });
    await engineA.init();

    const cA = await engineA.commitFile("Nota.md", "versao PC", "init: Nota.md\n\nnote_created");
    assert.equal(cA.branchName, `${ipnsA}/Nota.md/1`);

    // Simula outra branch remota vinda do dispositivo B
    const engineB = new DiskGitEngine({
      storage: createInMemoryStorage(),
      deviceIpns: ipnsB,
    });
    await engineB.init();
    const cB = await engineB.commitFile("Nota.md", "versao Celular", "init: Nota.md\n\nnote_created");
    await engineA.importCar(await engineB.exportCar());

    const branchesForB = await engineA.getRefStore().listBranches("Nota.md", ipnsB);
    assert.equal(branchesForB.length, 2);
    assert.equal(branchesForB[0].deviceIpns, ipnsB);
    assert.equal(branchesForB[1].deviceIpns, ipnsA);

    const logsMap = new Map([
      [cA.branchName, await engineA.getLog(cA.branchName)],
      [cB.branchName, await engineA.getLog(cB.branchName)],
    ]);
    const graph = buildCommitGraph(branchesForB, logsMap, ipnsB);
    const nodeB = graph.nodes.find((n) => n.branchName === cB.branchName);
    const nodeA = graph.nodes.find((n) => n.branchName === cA.branchName);
    assert.equal(nodeB?.lane, 0);
    assert.equal(nodeA?.lane, 1);

    const timeline = buildLinearTimeline(branchesForB, logsMap, cB.commitSha, ipnsB);
    assert.equal(timeline.steps.some((s) => s.branchName === cB.branchName), true);

    await engineA.dispose();
    await engineB.dispose();
  });

  it("syncs via SyncChainManager over mock GossipSub transport and blocks injected fake RepoRoots", async () => {
    const ipnsA = generateLocalDeviceIpns();
    const ipnsB = generateLocalDeviceIpns();

    const engineA = new DiskGitEngine({ storage: createInMemoryStorage(), deviceIpns: ipnsA });
    const engineB = new DiskGitEngine({ storage: createInMemoryStorage(), deviceIpns: ipnsB });
    await engineA.init();
    await engineB.init();

    // Rede mock compartilhada simulando GossipSub + Bitswap entre A e B
    const envelopeListeners = new Set();
    const peerSubListeners = new Set();
    const publishedEnvelopes = [];
    const networkEngines = [engineA, engineB];

    const createMockTransport = (ownEngine, peerIdStr) => {
      let status = "disconnected";
      return {
        async start() {
          status = "connected";
        },
        async stop() {
          status = "disconnected";
        },
        getStatus() {
          return status;
        },
        getPeerId() {
          return peerIdStr;
        },
        getMultiaddrs() {
          return [`/p2p-circuit/p2p/${peerIdStr}`];
        },
        getNetworkStats() {
          return { connectedPeers: 1, channelSubscribers: 1, listenMultiaddrs: this.getMultiaddrs() };
        },
        async dialPeer() {
          return true;
        },
        async publishEnvelope(envelope) {
          publishedEnvelopes.push(envelope);
          for (const listener of envelopeListeners) {
            listener(envelope);
          }
        },
        onEnvelope(listener) {
          envelopeListeners.add(listener);
          return () => envelopeListeners.delete(listener);
        },
        onPeerSubscribed(listener) {
          peerSubListeners.add(listener);
          return () => peerSubListeners.delete(listener);
        },
        async fetchBlock(cid) {
          for (const eng of networkEngines) {
            if (await eng.getIpldBridge().getBlockstore().has(cid)) {
              return eng.getIpldBridge().getBlockstore().get(cid);
            }
          }
          throw new Error(`Block not found: ${cid.toString()}`);
        },
        async fetchDag(rootCid, stopAtCids) {
          let count = 0;
          for (const eng of networkEngines) {
            const bs = eng.getIpldBridge().getBlockstore();
            if (!(await bs.has(rootCid))) continue;
            for await (const blk of bs.walkDag(rootCid, stopAtCids)) {
              const existed = await ownEngine.getIpldBridge().getBlockstore().has(blk.cid);
              await ownEngine.getIpldBridge().getBlockstore().put(blk.cid, blk.bytes);
              if (!existed) count++;
            }
            return count;
          }
          return count;
        },
      };
    };

    const rejectionsA = [];
    const rejectionsB = [];
    const syncAppliedB = [];

    const managerA = createGitSyncChainManager(engineA, createMockTransport(engineA, "12D3KooWPeerA"), {
      onSecurityRejection: (reason) => rejectionsA.push(reason),
    });
    const managerB = createGitSyncChainManager(engineB, createMockTransport(engineB, "12D3KooWPeerB"), {
      onSecurityRejection: (reason, cid) => rejectionsB.push({ reason, cid }),
      onSyncApplied: (evt) => syncAppliedB.push(evt),
    });

    await managerA.connect({ topic: "vault-teste", deviceIpns: ipnsA, deviceName: "PC" }, { password: "pw" });
    await managerB.connect({ topic: "vault-teste", deviceIpns: ipnsB, deviceName: "Celular" }, { password: "pw" });

    // Atacante injeta um RepoRoot com senha errada no tópico
    const attackerEngine = new DiskGitEngine({ storage: createInMemoryStorage(), deviceIpns: generateLocalDeviceIpns() });
    await attackerEngine.init();
    const attackerAuth = await HybridChainAuth.fromPassword("senha-atacante", "vault-teste");
    attackerEngine.getIpldBridge().setAuth(attackerAuth);
    await attackerEngine.commitFile("Maliciosa.md", "hacked", "init: Maliciosa.md\n\nnote_created");
    networkEngines.push(attackerEngine);
    const fakeCid = await attackerEngine.getRootCidString();

    const attackerSync = await managerB.syncFromRemoteCid(fakeCid, { senderIpns: "k51attacker0000000000", deviceName: "Fake" });
    assert.equal(attackerSync, null);
    assert.equal(rejectionsB.length, 1);
    assert.equal((await engineB.collectActiveVaultFiles(ipnsB)).length, 0);

    // PC cria nota legítima e publica via GossipSub -> Celular valida, baixa delta e mescla
    const prevAppliedCount = syncAppliedB.length;
    await engineA.commitFile("NotaSync.md", "ola celular!", "init: NotaSync.md\n\nnote_created");
    await managerA.syncNow();
    for (let i = 0; i < 50 && syncAppliedB.length === prevAppliedCount; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }

    assert.equal(syncAppliedB.length > prevAppliedCount, true);
    const filesOnB = await engineB.collectActiveVaultFiles(ipnsB);
    assert.equal(filesOnB.length, 1);
    assert.equal(filesOnB[0].vaultPath, "NotaSync.md");
    assert.equal(filesOnB[0].content, "ola celular!");
    assert.equal(managerB.getPeers().some((p) => p.deviceName === "PC"), true);

    // Convite minimalista carrega extramobs-sync://<sha256-hex> (+ @<canal> quando != obsidian-vault)
    const inviteCode = await managerA.getInviteCode();
    assert.equal(inviteCode.startsWith("extramobs-sync://"), true);
    assert.equal(inviteCode.includes("@vault-teste"), true);
    const parsedInvite = SyncChainManager.parseInviteCode(inviteCode);
    assert.equal(parsedInvite.version, 2);
    assert.equal(parsedInvite.topic, "vault-teste");
    assert.match(parsedInvite.chainFingerprint, /^[0-9a-f]{64}$/);
    const defaultTopicInvite = SyncChainManager.parseInviteCode(
      `extramobs-sync://${parsedInvite.chainFingerprint}`
    );
    assert.equal(defaultTopicInvite.topic, "obsidian-vault");

    // Senha errada é rejeitada imediatamente pelo fingerprint antes de conectar
    await assert.rejects(
      () =>
        managerB.connect(
          { topic: parsedInvite.topic, deviceIpns: ipnsB, deviceName: "Celular" },
          { password: "senha-errada", expectedChainFingerprint: parsedInvite.chainFingerprint }
        ),
      /Senha incorreta/
    );

    // Defesa em profundidade: mesmo sem expectedChainFingerprint, desbloquear cadeia já assinada
    // com senha errada deve falhar e preservar o ROOT_CID local intacto
    const rootBeforeWrongUnlock = await engineB.getRootCidString();
    await managerB.disconnect();
    await assert.rejects(
      () =>
        managerB.connect(
          { topic: parsedInvite.topic, deviceIpns: ipnsB, deviceName: "Celular" },
          { password: "outra-senha-errada" }
        ),
      /Senha incorreta/
    );
    assert.equal(await engineB.getRootCidString(), rootBeforeWrongUnlock);
    await managerB.connect(
      { topic: parsedInvite.topic, deviceIpns: ipnsB, deviceName: "Celular" },
      { password: "pw" }
    );

    // SYNC_REQUEST assinado faz PC publicar o último CID para o novo dispositivo
    await engineA.commitFile("NotaSyncRequest.md", "via sync_request", "init: NotaSyncRequest.md\n\nnote_created");
    await managerB.requestRootSync();
    for (let i = 0; i < 50; i++) {
      const files = await engineB.collectActiveVaultFiles(ipnsB);
      if (files.some((f) => f.vaultPath === "NotaSyncRequest.md")) break;
      await new Promise((r) => setTimeout(r, 15));
    }
    let filesAfterReq = await engineB.collectActiveVaultFiles(ipnsB);
    assert.equal(filesAfterReq.some((f) => f.vaultPath === "NotaSyncRequest.md"), true);

    // Envelope PubSub com fingerprint/assinatura adulterados é rejeitado
    const prevRejectionsA = rejectionsA.length;
    for (const cb of envelopeListeners) {
      cb({
        v: 1,
        chainFingerprint: "fingerprint_adulterado_0000000000000000000000",
        timestamp: Date.now(),
        nonce: "deadbeef",
        ivB64: "AAAAAAAAAAAAAAAA",
        ciphertextB64: "AAAA",
        signature: {
          alg: "ed25519+ml-dsa-65",
          ed25519PubKeyB64: "",
          mlDsaPubKeyB64: "",
          ed25519SigB64: "",
          mlDsaSigB64: "",
        },
      });
    }
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(rejectionsA.length > prevRejectionsA, true);

    // Re-anúncio automático quando um novo peer assina o canal GossipSub
    await engineA.commitFile("NotaAutoReannounce.md", "auto reannounce", "init: NotaAutoReannounce.md\n\nnote_created");
    for (const subCb of peerSubListeners) {
      subCb("12D3KooWPeerB");
    }
    for (let i = 0; i < 50; i++) {
      const files = await engineB.collectActiveVaultFiles(ipnsB);
      if (files.some((f) => f.vaultPath === "NotaAutoReannounce.md")) break;
      await new Promise((r) => setTimeout(r, 15));
    }
    const filesAfterSub = await engineB.collectActiveVaultFiles(ipnsB);
    assert.equal(filesAfterSub.some((f) => f.vaultPath === "NotaAutoReannounce.md"), true);

    // Convergência bidirecional: Celular cria nota offline -> PC publica -> Celular mescla e re-publica -> PC recebe nota e lista Celular
    await engineB.commitFile("NotaDoCelular.md", "criada no celular", "init: NotaDoCelular.md\n\nnote_created");
    await engineA.commitFile("NotaTriggerPC.md", "gatilho pc", "init: NotaTriggerPC.md\n\nnote_created");
    await managerA.syncNow();
    for (let i = 0; i < 60; i++) {
      const filesA = await engineA.collectActiveVaultFiles(ipnsA);
      if (filesA.some((f) => f.vaultPath === "NotaDoCelular.md") && managerA.getPeers().some((p) => p.deviceName === "Celular")) {
        break;
      }
      await new Promise((r) => setTimeout(r, 15));
    }
    const filesOnA = await engineA.collectActiveVaultFiles(ipnsA);
    assert.equal(filesOnA.some((f) => f.vaultPath === "NotaDoCelular.md" && f.content === "criada no celular"), true);
    assert.equal(managerA.getPeers().some((p) => p.deviceName === "Celular"), true);

    // Salt aleatório de 128 bits + convite cifrado v3 (sem expor salt nem sha256 em claro)
    const salt1 = generateChainSaltHex();
    const salt2 = generateChainSaltHex();
    assert.notEqual(salt1, salt2);
    const saltedAuth1 = await HybridChainAuth.fromPassword("mesma-senha", "obsidian-vault", salt1);
    const saltedAuth2 = await HybridChainAuth.fromPassword("mesma-senha", "obsidian-vault", salt2);
    const fpSalted1 = await saltedAuth1.getPublicKeyFingerprint();
    const fpSalted2 = await saltedAuth2.getPublicKeyFingerprint();
    assert.notEqual(fpSalted1, fpSalted2);

    const encEngine = new DiskGitEngine({ storage: createInMemoryStorage(), deviceIpns: generateLocalDeviceIpns() });
    await encEngine.init();
    const encManager = createGitSyncChainManager(encEngine, createMockTransport(encEngine, "12D3KooWEnc"));
    await encManager.connect(
      { topic: "obsidian-vault", deviceIpns: encEngine.getDeviceIpns(), deviceName: "EncPC", chainSaltHex: salt1 },
      { password: "mesma-senha" }
    );
    const v3InviteStr = await encManager.getInviteCode();
    assert.equal(v3InviteStr.includes(salt1), false);
    assert.equal(v3InviteStr.includes(fpSalted1), false);
    const v3Parsed = SyncChainManager.parseInviteCode(v3InviteStr);
    assert.equal(v3Parsed.version, 3);
    await assert.rejects(
      () => SyncChainManager.decryptInvite(v3Parsed, "senha-errada"),
      /Senha incorreta/
    );
    const decryptedV3 = await SyncChainManager.decryptInvite(v3Parsed, "mesma-senha");
    assert.equal(decryptedV3.chainSaltHex, salt1);
    assert.equal(decryptedV3.chainFingerprint, fpSalted1);
    await encManager.disconnect();
    await encEngine.dispose();

    await managerA.disconnect();
    await managerB.disconnect();
    await engineA.dispose();
    await engineB.dispose();
    await attackerEngine.dispose();
  });

  it("detects hostname on Desktop and device model on Mobile as default deviceName", async () => {
    const desktopName = await detectDefaultDeviceName({
      requireFn: () => ({ hostname: () => "DESKTOP-GABRIEL" }),
      navigatorObj: {},
    });
    assert.equal(desktopName, "DESKTOP-GABRIEL");

    const androidUaHints = await detectDefaultDeviceName({
      requireFn: () => {
        throw new Error("no node os");
      },
      navigatorObj: {
        userAgentData: {
          getHighEntropyValues: async () => ({ model: "SM-S928B" }),
        },
        userAgent: "Mozilla/5.0 (Linux; Android 14; K) AppleWebKit/537.36",
      },
    });
    assert.equal(androidUaHints, "SM-S928B");

    const androidUaFallback = await detectDefaultDeviceName({
      requireFn: () => {
        throw new Error("no node os");
      },
      navigatorObj: {
        userAgent: "Mozilla/5.0 (Linux; Android 13; Pixel 8 Pro Build/TP1A) AppleWebKit/537.36",
      },
    });
    assert.equal(androidUaFallback, "Pixel 8 Pro");

    const iphoneName = await detectDefaultDeviceName({
      requireFn: () => {
        throw new Error("no node os");
      },
      navigatorObj: {
        userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)",
      },
    });
    assert.equal(iphoneName, "iPhone");

    const fallback = await detectDefaultDeviceName({
      requireFn: () => {
        throw new Error("no node os");
      },
      navigatorObj: { userAgent: "" },
    });
    assert.equal(fallback, "Obsidian");
  });

  it("preserves untracked pre-existing local notes on merge by committing local content as conflict", async () => {
    const ipnsLocal = generateLocalDeviceIpns();
    const ipnsRemote = generateLocalDeviceIpns();

    const engineRemote = new DiskGitEngine({
      storage: createInMemoryStorage(),
      deviceIpns: ipnsRemote,
    });
    await engineRemote.init();
    await engineRemote.commitFile("Bem-vindo.md", "versão remota", "init: Bem-vindo.md\n\nnote_created");
    await engineRemote.commitFile("NovaRemota.md", "só no remoto", "init: NovaRemota.md\n\nnote_created");
    const remoteCar = await engineRemote.exportCar();

    const engineLocal = new DiskGitEngine({
      storage: createInMemoryStorage(),
      deviceIpns: ipnsLocal,
    });
    await engineLocal.init();
    await engineLocal.importCar(remoteCar);

    // Simula vault local que já tinha Bem-vindo.md antes de entrar na cadeia
    const vaultFiles = new Map([["Bem-vindo.md", "local pré-existente"]]);
    const mockApp = {
      vault: {
        adapter: {
          exists: async (p) => vaultFiles.has(p),
        },
        getAbstractFileByPath: (p) => (vaultFiles.has(p) ? new MockTFile(p) : null),
        read: async (file) => vaultFiles.get(file.path),
        modify: async (file, content) => {
          vaultFiles.set(file.path, content);
        },
        create: async (p, content) => {
          vaultFiles.set(p, content);
          return new MockTFile(p);
        },
        createFolder: async () => {},
      },
    };

    const controller = new AuditController(engineLocal, { cursors: {} }, async () => {}, 0);
    const materializer = new VaultNoteMaterializer(mockApp, engineLocal, controller);
    const res = await materializer.materializeActiveFiles(ipnsLocal);

    assert.equal(vaultFiles.get("NovaRemota.md"), "só no remoto");
    assert.equal(vaultFiles.get("Bem-vindo.md"), "local pré-existente");
    assert.deepEqual(res.conflicts, ["Bem-vindo.md"]);
    assert.equal(res.createdCount, 1);
    assert.equal(res.updatedCount, 0);

    const branches = await engineLocal.listBranches("Bem-vindo.md");
    assert.equal(branches.length, 2);
    assert.equal(branches[0].deviceIpns, ipnsLocal);
    assert.equal(branches[1].deviceIpns, ipnsRemote);
    assert.equal(await engineLocal.readFileAtCommit("Bem-vindo.md", branches[0].tipSha), "local pré-existente");
    assert.equal(await engineLocal.readFileAtCommit("Bem-vindo.md", branches[1].tipSha), "versão remota");

    await engineRemote.dispose();
    await engineLocal.dispose();
  });

  it("starts and stops HeliaP2pTransport cleanly and publishes gossipsub announcements without Not started", async () => {
    const engine = new DiskGitEngine({
      storage: createInMemoryStorage(),
      deviceIpns: generateLocalDeviceIpns(),
    });
    await engine.init();
    const transport = new HeliaP2pTransport(engine.getIpldBridge().getBlockstore());

    try {
      const nodeKey = await generateNodePrivateKeyBase64();
      const wireCipher = (await HybridChainAuth.fromPassword("start-pwd", "obsidian-vault", generateChainSaltHex())).createWireCipher();
      await assert.rejects(
        transport.start({ topic: "obsidian-vault", nodePrivateKeyBase64: nodeKey, disableDiscovery: true }),
        /wireCipher/
      );
      await transport.start({
        topic: "obsidian-vault",
        nodePrivateKeyBase64: nodeKey,
        disableDiscovery: true,
        wireCipher,
      });
      assert.equal(transport.getStatus(), "connected");
      const firstPeerId = transport.getPeerId();
      assert.ok(firstPeerId);

      await transport.stop();
      await transport.start({
        topic: "obsidian-vault",
        nodePrivateKeyBase64: nodeKey,
        disableDiscovery: true,
        wireCipher,
      });
      assert.equal(transport.getPeerId(), firstPeerId);

      await transport.publishEnvelope({
        v: 1,
        chainFingerprint: "0".repeat(64),
        timestamp: Date.now(),
        nonce: "test-nonce",
        ivB64: "AAAAAAAAAAAAAAAA",
        ciphertextB64: "AAAA",
        signature: {
          alg: "ed25519+ml-dsa-65",
          ed25519PubKeyB64: "",
          mlDsaPubKeyB64: "",
          ed25519SigB64: "",
          mlDsaSigB64: "",
        },
      });
    } finally {
      await transport.stop();
      assert.equal(transport.getStatus(), "disconnected");
      await engine.dispose();
    }
  });
});
