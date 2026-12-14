import { ed25519 } from "@noble/curves/ed25519.js";
import { ml_dsa65 } from "@noble/post-quantum/ml-dsa.js";

export const HYBRID_SIG_ALG = "ed25519+ml-dsa-65" as const;

export interface RepoRootHybridSignature {
  alg: typeof HYBRID_SIG_ALG;
  ed25519PubKey: Uint8Array;
  mlDsaPubKey: Uint8Array;
  ed25519Sig: Uint8Array;
  mlDsaSig: Uint8Array;
}

export interface IRootSigner {
  signPayload(payload: Uint8Array): Promise<RepoRootHybridSignature> | RepoRootHybridSignature;
}

export interface IRootVerifier {
  verifyPayload(
    payload: Uint8Array,
    signature: RepoRootHybridSignature
  ): Promise<boolean> | boolean;
}

export interface SerializedChainCredentials {
  ed25519SeedHex: string;
  mlDsaSeedHex: string;
  chainSaltHex?: string;
  inviteWrapKeyHex?: string;
}

const UTF8_ENCODER = new TextEncoder();
const PBKDF2_ITERATIONS_LEGACY = 210_000;
const PBKDF2_ITERATIONS_STRONG = 600_000;

export function generateChainSaltHex(): string {
  const bytes = new Uint8Array(16);
  globalThis.crypto.getRandomValues(bytes);
  return bytesToHex(bytes);
}

function concatBytes(...parts: Uint8Array[]): Uint8Array {
  let total = 0;
  for (const p of parts) total += p.byteLength;
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.byteLength;
  }
  return out;
}

async function sha256Bytes(data: Uint8Array): Promise<Uint8Array> {
  const digest = await globalThis.crypto.subtle.digest(
    "SHA-256",
    data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) as ArrayBuffer
  );
  return new Uint8Array(digest);
}

async function deriveMasterKey(password: string, topic: string): Promise<Uint8Array> {
  const normalizedTopic = topic.trim();
  if (!password) {
    throw new Error("A senha da Sync Chain não pode ser vazia.");
  }
  if (!normalizedTopic) {
    throw new Error("O tópico da Sync Chain não pode ser vazio.");
  }

  const keyMaterial = await globalThis.crypto.subtle.importKey(
    "raw",
    UTF8_ENCODER.encode(password),
    "PBKDF2",
    false,
    ["deriveBits"]
  );
  const salt = UTF8_ENCODER.encode(`extramobs-master:${normalizedTopic}`);
  const bits = await globalThis.crypto.subtle.deriveBits(
    {
      name: "PBKDF2",
      salt,
      iterations: PBKDF2_ITERATIONS_STRONG,
      hash: "SHA-256",
    },
    keyMaterial,
    256
  );
  return new Uint8Array(bits);
}

function bytesToHex(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i].toString(16).padStart(2, "0");
  }
  return out;
}

function hexToBytes(hex: string): Uint8Array {
  const clean = hex.trim().toLowerCase();
  if (clean.length % 2 !== 0 || !/^[0-9a-f]+$/.test(clean)) {
    throw new Error("Seed hexadecimal inválida.");
  }
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = Number.parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function constantTimeBytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  let diff = 0;
  for (let i = 0; i < a.byteLength; i++) {
    diff |= a[i] ^ b[i];
  }
  return diff === 0;
}

/**
 * Deriva deterministicamente os seeds de 32 bytes para Ed25519 e ML-DSA-65
 * a partir da senha da cadeia e do tópico usando Web Crypto `PBKDF2-SHA256`.
 */
export async function deriveHybridChainSeeds(
  password: string,
  topic: string
): Promise<{ ed25519Seed: Uint8Array; mlDsaSeed: Uint8Array }> {
  const normalizedTopic = topic.trim();
  if (!password) {
    throw new Error("A senha da Sync Chain não pode ser vazia.");
  }
  if (!normalizedTopic) {
    throw new Error("O tópico da Sync Chain não pode ser vazio.");
  }

  const keyMaterial = await globalThis.crypto.subtle.importKey(
    "raw",
    UTF8_ENCODER.encode(password),
    "PBKDF2",
    false,
    ["deriveBits"]
  );

  const salt = UTF8_ENCODER.encode(`extramobs-chain:${normalizedTopic}`);
  const bits = await globalThis.crypto.subtle.deriveBits(
    {
      name: "PBKDF2",
      salt,
      iterations: PBKDF2_ITERATIONS_LEGACY,
      hash: "SHA-256",
    },
    keyMaterial,
    512
  );

  const raw = new Uint8Array(bits);
  return {
    ed25519Seed: raw.slice(0, 32),
    mlDsaSeed: raw.slice(32, 64),
  };
}

/**
 * Gera um identificador IPNS curto, único e seguro para uso como prefixo de branch Git (`k51...`).
 */
export function generateLocalDeviceIpns(): string {
  const randomSeed = new Uint8Array(32);
  globalThis.crypto.getRandomValues(randomSeed);
  const { publicKey } = ed25519.keygen(randomSeed);
  return `k51${bytesToHex(publicKey).slice(0, 36)}`;
}

/**
 * Autenticador híbrido pós-quântico (`Ed25519 + ML-DSA-65`) da Sync Chain.
 * Protege anúncios no GossipSub assinando e verificando todo o `RepoRoot` (`dag-cbor`).
 */
export class HybridChainAuth implements IRootSigner, IRootVerifier {
  private readonly ed25519Seed: Uint8Array;
  private readonly mlDsaSeed: Uint8Array;
  private readonly chainSaltHex: string | null;
  private readonly inviteWrapKey: Uint8Array | null;
  private readonly ed25519SecretKey: Uint8Array;
  private readonly ed25519PublicKey: Uint8Array;
  private readonly mlDsaSecretKey: Uint8Array;
  private readonly mlDsaPublicKey: Uint8Array;

  private constructor(
    ed25519Seed: Uint8Array,
    mlDsaSeed: Uint8Array,
    chainSaltHex?: string | null,
    inviteWrapKey?: Uint8Array | null
  ) {
    this.ed25519Seed = new Uint8Array(ed25519Seed);
    this.mlDsaSeed = new Uint8Array(mlDsaSeed);
    this.chainSaltHex = chainSaltHex ? chainSaltHex.trim().toLowerCase() : null;
    this.inviteWrapKey = inviteWrapKey ? new Uint8Array(inviteWrapKey) : null;

    const edKeys = ed25519.keygen(this.ed25519Seed);
    this.ed25519SecretKey = edKeys.secretKey;
    this.ed25519PublicKey = edKeys.publicKey;

    const pqKeys = ml_dsa65.keygen(this.mlDsaSeed);
    this.mlDsaSecretKey = pqKeys.secretKey;
    this.mlDsaPublicKey = pqKeys.publicKey;
  }

  static async fromPassword(
    password: string,
    topic: string,
    chainSaltHex?: string
  ): Promise<HybridChainAuth> {
    const cleanSalt = chainSaltHex?.trim().toLowerCase();
    if (cleanSalt) {
      if (!/^[0-9a-f]{32}$/.test(cleanSalt)) {
        throw new Error("Salt da cadeia inválido.");
      }
      const saltBytes = hexToBytes(cleanSalt);
      const masterKey = await deriveMasterKey(password, topic);
      const inviteWrapKey = await sha256Bytes(
        concatBytes(UTF8_ENCODER.encode("extramobs-invite-wrap:"), masterKey)
      );
      const ed25519Seed = await sha256Bytes(
        concatBytes(UTF8_ENCODER.encode("extramobs-ed25519:"), saltBytes, masterKey)
      );
      const mlDsaSeed = await sha256Bytes(
        concatBytes(UTF8_ENCODER.encode("extramobs-mldsa:"), saltBytes, masterKey)
      );
      return new HybridChainAuth(ed25519Seed, mlDsaSeed, cleanSalt, inviteWrapKey);
    }

    const { ed25519Seed, mlDsaSeed } = await deriveHybridChainSeeds(password, topic);
    return new HybridChainAuth(ed25519Seed, mlDsaSeed, null, null);
  }

  static fromSerializedCredentials(creds: SerializedChainCredentials): HybridChainAuth {
    const edSeed = hexToBytes(creds.ed25519SeedHex);
    const pqSeed = hexToBytes(creds.mlDsaSeedHex);
    if (edSeed.byteLength !== 32 || pqSeed.byteLength !== 32) {
      throw new Error("Credenciais serializadas inválidas.");
    }
    const cleanSalt =
      typeof creds.chainSaltHex === "string" && /^[0-9a-f]{32}$/.test(creds.chainSaltHex.trim().toLowerCase())
        ? creds.chainSaltHex.trim().toLowerCase()
        : null;
    const wrapKey =
      typeof creds.inviteWrapKeyHex === "string" && /^[0-9a-f]{64}$/.test(creds.inviteWrapKeyHex.trim().toLowerCase())
        ? hexToBytes(creds.inviteWrapKeyHex)
        : null;
    return new HybridChainAuth(edSeed, pqSeed, cleanSalt, wrapKey);
  }

  exportCredentials(): SerializedChainCredentials {
    return {
      ed25519SeedHex: bytesToHex(this.ed25519Seed),
      mlDsaSeedHex: bytesToHex(this.mlDsaSeed),
      ...(this.chainSaltHex ? { chainSaltHex: this.chainSaltHex } : {}),
      ...(this.inviteWrapKey ? { inviteWrapKeyHex: bytesToHex(this.inviteWrapKey) } : {}),
    };
  }

  getChainSaltHex(): string | null {
    return this.chainSaltHex;
  }

  async encryptInvitePayload(chainFingerprintHex: string): Promise<string> {
    if (!this.chainSaltHex || !this.inviteWrapKey) {
      throw new Error("Esta cadeia não possui salt/chave de convite cifrada.");
    }
    const saltBytes = hexToBytes(this.chainSaltHex);
    const fpBytes = hexToBytes(chainFingerprintHex);
    if (saltBytes.byteLength !== 16 || fpBytes.byteLength !== 32) {
      throw new Error("Dados inválidos para cifrar convite.");
    }
    const plain = concatBytes(saltBytes, fpBytes);
    const iv = new Uint8Array(12);
    globalThis.crypto.getRandomValues(iv);
    const aesKey = await globalThis.crypto.subtle.importKey(
      "raw",
      this.inviteWrapKey.buffer.slice(
        this.inviteWrapKey.byteOffset,
        this.inviteWrapKey.byteOffset + this.inviteWrapKey.byteLength
      ) as ArrayBuffer,
      { name: "AES-GCM" },
      false,
      ["encrypt"]
    );
    const encrypted = new Uint8Array(
      await globalThis.crypto.subtle.encrypt({ name: "AES-GCM", iv }, aesKey, plain as BufferSource)
    );
    return bytesToHex(concatBytes(iv, encrypted));
  }

  static async decryptInvitePayload(
    encryptedHex: string,
    password: string,
    topic: string
  ): Promise<{ chainSaltHex: string; chainFingerprint: string }> {
    const clean = encryptedHex.trim().toLowerCase();
    if (!/^[0-9a-f]{152}$/.test(clean)) {
      throw new Error("Payload cifrado do convite inválido.");
    }
    const raw = hexToBytes(clean);
    const iv = raw.slice(0, 12);
    const ciphertext = raw.slice(12);
    const masterKey = await deriveMasterKey(password, topic);
    const inviteWrapKey = await sha256Bytes(
      concatBytes(UTF8_ENCODER.encode("extramobs-invite-wrap:"), masterKey)
    );
    const aesKey = await globalThis.crypto.subtle.importKey(
      "raw",
      inviteWrapKey.buffer.slice(
        inviteWrapKey.byteOffset,
        inviteWrapKey.byteOffset + inviteWrapKey.byteLength
      ) as ArrayBuffer,
      { name: "AES-GCM" },
      false,
      ["decrypt"]
    );
    let plain: Uint8Array;
    try {
      plain = new Uint8Array(
        await globalThis.crypto.subtle.decrypt({ name: "AES-GCM", iv }, aesKey, ciphertext)
      );
    } catch {
      throw new Error("Senha incorreta para este convite.");
    }
    if (plain.byteLength !== 48) {
      throw new Error("Convite corrompido.");
    }
    return {
      chainSaltHex: bytesToHex(plain.slice(0, 16)),
      chainFingerprint: bytesToHex(plain.slice(16, 48)),
    };
  }

  getPublicKeys(): { ed25519PubKey: Uint8Array; mlDsaPubKey: Uint8Array } {
    return {
      ed25519PubKey: new Uint8Array(this.ed25519PublicKey),
      mlDsaPubKey: new Uint8Array(this.mlDsaPublicKey),
    };
  }

  /**
   * Retorna o fingerprint SHA-256 hexadecimal (64 chars) da chave pública híbrida (Ed25519 + ML-DSA-65).
   * Identifica a cadeia de forma única e compacta no convite e no protocolo SYNC_REQUEST.
   */
  async getPublicKeyFingerprint(): Promise<string> {
    const combined = new Uint8Array(
      this.ed25519PublicKey.byteLength + this.mlDsaPublicKey.byteLength
    );
    combined.set(this.ed25519PublicKey, 0);
    combined.set(this.mlDsaPublicKey, this.ed25519PublicKey.byteLength);
    const digest = await globalThis.crypto.subtle.digest("SHA-256", combined);
    return bytesToHex(new Uint8Array(digest));
  }

  /**
   * Retorna cópia da seed Ed25519 (32 bytes) derivada da cadeia para roteamento IPNS determinístico.
   */
  getEd25519Seed(): Uint8Array {
    return new Uint8Array(this.ed25519Seed);
  }

  private async getPubSubEncryptionKey(usage: KeyUsage): Promise<CryptoKey> {
    const keyBytes = await sha256Bytes(
      concatBytes(
        UTF8_ENCODER.encode("extramobs-pubsub-enc:"),
        this.ed25519Seed,
        this.mlDsaSeed
      )
    );
    return globalThis.crypto.subtle.importKey(
      "raw",
      keyBytes.buffer.slice(
        keyBytes.byteOffset,
        keyBytes.byteOffset + keyBytes.byteLength
      ) as ArrayBuffer,
      { name: "AES-GCM" },
      false,
      [usage]
    );
  }

  async encryptEnvelopePayload(
    plaintext: Uint8Array
  ): Promise<{ iv: Uint8Array; ciphertext: Uint8Array }> {
    const iv = new Uint8Array(12);
    globalThis.crypto.getRandomValues(iv);
    const key = await this.getPubSubEncryptionKey("encrypt");
    const encrypted = await globalThis.crypto.subtle.encrypt(
      { name: "AES-GCM", iv },
      key,
      plaintext.buffer.slice(
        plaintext.byteOffset,
        plaintext.byteOffset + plaintext.byteLength
      ) as ArrayBuffer
    );
    return {
      iv,
      ciphertext: new Uint8Array(encrypted),
    };
  }

  async decryptEnvelopePayload(iv: Uint8Array, ciphertext: Uint8Array): Promise<Uint8Array> {
    const key = await this.getPubSubEncryptionKey("decrypt");
    const decrypted = await globalThis.crypto.subtle.decrypt(
      {
        name: "AES-GCM",
        iv: iv.buffer.slice(iv.byteOffset, iv.byteOffset + iv.byteLength) as ArrayBuffer,
      },
      key,
      ciphertext.buffer.slice(
        ciphertext.byteOffset,
        ciphertext.byteOffset + ciphertext.byteLength
      ) as ArrayBuffer
    );
    return new Uint8Array(decrypted);
  }

  signPayload(payload: Uint8Array): RepoRootHybridSignature {
    return {
      alg: HYBRID_SIG_ALG,
      ed25519PubKey: new Uint8Array(this.ed25519PublicKey),
      mlDsaPubKey: new Uint8Array(this.mlDsaPublicKey),
      ed25519Sig: ed25519.sign(payload, this.ed25519SecretKey),
      mlDsaSig: ml_dsa65.sign(payload, this.mlDsaSecretKey),
    };
  }

  verifyPayload(payload: Uint8Array, signature: RepoRootHybridSignature): boolean {
    if (!signature || signature.alg !== HYBRID_SIG_ALG) {
      return false;
    }
    if (
      !constantTimeBytesEqual(signature.ed25519PubKey, this.ed25519PublicKey) ||
      !constantTimeBytesEqual(signature.mlDsaPubKey, this.mlDsaPublicKey)
    ) {
      return false;
    }

    try {
      const edOk = ed25519.verify(signature.ed25519Sig, payload, this.ed25519PublicKey);
      if (!edOk) return false;
      return ml_dsa65.verify(signature.mlDsaSig, payload, this.mlDsaPublicKey);
    } catch {
      return false;
    }
  }
}
