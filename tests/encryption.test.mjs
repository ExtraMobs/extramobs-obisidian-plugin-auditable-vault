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
  branchNaming,
  DiskGitEngine,
  HybridChainAuth,
  AesGcmBlockTransform,
  HybridEnvelopeCodec,
  generateChainSaltHex,
  generateLocalDeviceIpns,
  GitSyncStateAdapter,
  HeliaP2pTransport,
  generateNodePrivateKeyBase64,
} from "./helpers/harness.mjs";

describe("v0.0.4 End-to-End Encryption & Audit Fixes", () => {
  it("encrypts and decrypts blocks/strings with AesGcmBlockTransform, enforces AAD and rejects wrong key or plaintext", async () => {
    const authA = await HybridChainAuth.fromPassword("senha-v4", "canal-v4", generateChainSaltHex());
    const authB = await HybridChainAuth.fromPassword("outra-senha", "canal-v4", generateChainSaltHex());

    const blockA = authA.createBlockTransform({ allowLegacyPlaintext: false });
    const blockB = authB.createBlockTransform({ allowLegacyPlaintext: false });
    const wireA = authA.createWireCipher();

    const plain = new TextEncoder().encode("segredo-ipld-v4");
    const cipher = await blockA.encode(plain);
    assert.equal(new TextDecoder().decode(cipher.slice(0, 6)), "EMENC1");
    assert.notDeepEqual(cipher, plain);
    assert.deepEqual(await blockA.decode(cipher), plain);

    // Chave errada e payload adulterado falham
    await assert.rejects(() => blockB.decode(cipher));
    const tampered = new Uint8Array(cipher);
    tampered[tampered.length - 1] ^= 0xff;
    await assert.rejects(() => blockA.decode(tampered));

    // Texto claro rejeitado quando allowLegacyPlaintext=false, aceito quando true
    await assert.rejects(() => blockA.decode(plain), /não cifrado/i);
    const compat = authA.createBlockTransform({ allowLegacyPlaintext: true });
    assert.deepEqual(await compat.decode(plain), plain);

    // IWireCipher com string e AAD
    const encStr = await wireA.encryptString("/ipfs/bafytest", "fp1|ipns-root");
    assert.ok(encStr.startsWith("enc1:"));
    assert.equal(await wireA.decryptString(encStr, "fp1|ipns-root"), "/ipfs/bafytest");
    await assert.rejects(() => wireA.decryptString(encStr, "fp2|ipns-root"));
    await assert.rejects(() => wireA.decryptString("/ipfs/em-claro", "fp1|ipns-root"));
  });

  it("persists dag-cbor RepoRoot blocks encrypted (EMENC1) on disk when GitSyncStateAdapter activates auth", async () => {
    const storage = createInMemoryStorage();
    const ipns = generateLocalDeviceIpns();
    const engine = new DiskGitEngine({ storage, deviceIpns: ipns });
    await engine.init();

    const auth = await HybridChainAuth.fromPassword("disk-enc-pwd", "disk-enc", generateChainSaltHex());
    const adapter = new GitSyncStateAdapter(engine);
    adapter.setAuth(auth);

    await engine.commitFile("Segredo.md", "conteudo ultra secreto", "init\n\nnote_created\nSegredo.md");
    const rootCidStr = await adapter.syncRoot();
    assert.ok(rootCidStr);

    const listed = await storage.list(".git/ipld/blocks");
    assert.ok(listed.files.length >= 1);
    const rawStored = await storage.readBinary(listed.files[0]);
    assert.equal(new TextDecoder().decode(rawStored.slice(0, 6)), "EMENC1");

    // Limpa cache em RAM e confirma leitura decifrada do disco
    engine.getIpldBridge().getBlockstore().clearRecentCborCache();
    const check = await adapter.verifyCurrentSignedRoot(auth);
    assert.equal(check.hasSignedRoot, true);
    assert.equal(check.valid, true);

    // Com chave errada, leitura/verificação do bloco cifrado falha
    const wrongAuth = await HybridChainAuth.fromPassword("errada", "disk-enc", generateChainSaltHex());
    adapter.setAuth(wrongAuth);
    engine.getIpldBridge().getBlockstore().clearRecentCborCache();
    const wrongCheck = await adapter.verifyCurrentSignedRoot(wrongAuth);
    assert.equal(wrongCheck.valid, false);

    adapter.setAuth(auth);
    await engine.dispose();
  });

  it("reopens with an encrypted root before the chain is unlocked, keeping peers and reset for after unlock", async () => {
    const storage = createInMemoryStorage();
    const ipns = generateLocalDeviceIpns();
    const auth = await HybridChainAuth.fromPassword("reopen-pwd", "reopen", generateChainSaltHex());

    const first = new DiskGitEngine({ storage, deviceIpns: ipns });
    await first.init();
    const firstAdapter = new GitSyncStateAdapter(first);
    firstAdapter.setAuth(auth);
    firstAdapter.registerPeer({ ipnsKey: "peer-remoto", deviceName: "Celular", addedAt: 1 });
    await first.commitFile("A.md", "a", "init\n\nnote_created\nA.md");
    const lockedRootCid = await firstAdapter.syncRoot();
    await first.dispose();

    // App reaberto: o motor inicia sem a chave da cadeia (como no onload)
    const reopened = new DiskGitEngine({ storage, deviceIpns: ipns });
    await reopened.init();
    await reopened.commitFile("B.md", "b", "init\n\nnote_created\nB.md");
    assert.equal(await reopened.getRootCidString(), lockedRootCid, "raiz cifrada não é sobrescrita antes do desbloqueio");

    const adapter = new GitSyncStateAdapter(reopened);
    adapter.setAuth(auth);
    await adapter.syncRoot();
    assert.ok(adapter.getPeers().some((p) => p.ipnsKey === "peer-remoto"), "pares da raiz cifrada voltam após o desbloqueio");
    assert.ok((await reopened.listBranches("B.md")).length > 0);
    await reopened.dispose();
  });

  it("isolates public Bitswap blockstore when HeliaP2pTransport starts with wireCipher", async () => {
    const engine = new DiskGitEngine({ storage: createInMemoryStorage(), deviceIpns: generateLocalDeviceIpns() });
    await engine.init();
    const c1 = await engine.commitFile("Privada.md", "privado", "init\n\nnote_created\nPrivada.md");
    const blockCid = engine.getIpldBridge().getCommitCid(c1.commitSha);

    const auth = await HybridChainAuth.fromPassword("bitswap-pwd", "bitswap-chan", generateChainSaltHex());
    const wireCipher = auth.createWireCipher();
    const transport = new HeliaP2pTransport(engine.getIpldBridge().getBlockstore());

    try {
      await transport.start({
        topic: "bitswap-chan",
        chainFingerprint: await auth.getPublicKeyFingerprint(),
        chainEd25519Seed: auth.getEd25519Seed(),
        nodePrivateKeyBase64: await generateNodePrivateKeyBase64(),
        disableDiscovery: true,
        wireCipher,
      });
      assert.equal(transport.getStatus(), "connected");

      // Blockstore interno do Helia (exposto no Bitswap) deve permanecer fechado/vazio
      assert.equal(await transport.helia.blockstore.has(blockCid), false);
      await assert.rejects(
        () => transport.fetchBlock(blockCid),
        /bloco cifrado/i
      );
    } finally {
      await transport.stop();
      await engine.dispose();
    }
  });

  it("sanitizes '..' and '@{' in ref names so git fsck --full --strict passes cleanly", async () => {
    const repoDir = mkdtempSync(join(tmpdir(), "obsidian-audit-dots-"));
    try {
      const storage = createNodeFsStorage(repoDir);
      const engine = new DiskGitEngine({ storage, deviceIpns: generateLocalDeviceIpns() });
      await engine.init();

      await engine.commitFile("Nota de teste..md", "conteudo 1", "init\n\nnote_created\nNota de teste..md");
      await engine.commitFile("Pasta/foo@{bar}.md", "conteudo 2", "init\n\nnote_created\nPasta/foo@{bar}.md");

      const san1 = branchNaming.sanitizePathForRef("Nota de teste..md");
      const san2 = branchNaming.sanitizePathForRef("Pasta/foo@{bar}.md");
      assert.equal(san1.includes(".."), false);
      assert.equal(san2.includes("@{"), false);

      const fsckOut = execFileSync("git", ["fsck", "--full", "--strict"], {
        cwd: repoDir,
        encoding: "utf8",
      });
      assert.equal(fsckOut.trim(), "");

      await engine.dispose();
    } finally {
      rmSync(repoDir, { recursive: true, force: true });
    }
  });

  it("bounds HybridEnvelopeCodec seenNonces cache and still rejects active replays", async () => {
    const auth = await HybridChainAuth.fromPassword("nonce-pwd", "nonce-chan", generateChainSaltHex());
    const fp = await auth.getPublicKeyFingerprint();
    const codec = new HybridEnvelopeCodec(auth, fp);

    const env = await codec.seal({
      type: "root_request",
      requestId: "req-1",
      senderIpns: "k51test",
      deviceName: "PC",
      knownRootCid: null,
    });
    const first = await codec.open(env);
    assert.equal(first.ok, true);

    const replay = await codec.open(env);
    assert.equal(replay.ok, false);
    assert.match(replay.reason, /replay/i);
  });
});
