import {
  concatBytes,
  fromBase64,
  toArrayBuffer,
  toBase64,
  UTF8_DECODER,
  UTF8_ENCODER,
} from "../core/encoding";

/**
 * Interface extensível de transformação de blocos IPLD (`encode` ao gravar, `decode` ao ler).
 */
export interface IBlockTransform {
  readonly id: string;
  encode(plain: Uint8Array): Promise<Uint8Array>;
  decode(stored: Uint8Array): Promise<Uint8Array>;
}

/**
 * Contrato de cifragem autenticada para tráfego P2P (RPC direto e registros IPNS).
 */
export interface IWireCipher {
  readonly id: string;
  encrypt(plain: Uint8Array, aad?: string): Promise<Uint8Array>;
  decrypt(payload: Uint8Array, aad?: string): Promise<Uint8Array>;
  encryptString(plain: string, aad?: string): Promise<string>;
  decryptString(encoded: string, aad?: string): Promise<string>;
}

/** Bloco cifrado pela cadeia lido sem a chave: a cadeia ainda não foi desbloqueada neste dispositivo. */
export class EncryptedBlockError extends Error {
  constructor() {
    super("Bloco cifrado pela cadeia: desbloqueie a cadeia para lê-lo.");
    this.name = "EncryptedBlockError";
  }
}

/**
 * Transformação neutra (identidade), usada quando não há chave de cadeia ativa.
 */
export class NoopBlockTransform implements IBlockTransform {
  readonly id = "noop";

  async encode(plain: Uint8Array): Promise<Uint8Array> {
    return plain;
  }

  async decode(stored: Uint8Array): Promise<Uint8Array> {
    if (hasMagicPrefix(stored)) throw new EncryptedBlockError();
    return stored;
  }
}

const MAGIC = new Uint8Array([0x45, 0x4d, 0x45, 0x4e, 0x43, 0x31]); // "EMENC1"
const IV_BYTES = 12;
const TAG_BYTES = 16;
const MIN_CIPHERTEXT_BYTES = MAGIC.byteLength + IV_BYTES + TAG_BYTES;
const STRING_PREFIX = "enc1:";

function hasMagicPrefix(bytes: Uint8Array): boolean {
  if (bytes.byteLength < MAGIC.byteLength) return false;
  for (let i = 0; i < MAGIC.byteLength; i++) {
    if (bytes[i] !== MAGIC[i]) return false;
  }
  return true;
}

/**
 * Cifra autenticada `AES-256-GCM` com cabeçalho `EMENC1` (6B) + IV aleatório (12B) + ciphertext+tag.
 * Implementa tanto `IBlockTransform` (armazenamento em disco) quanto `IWireCipher` (rede/IPNS).
 */
export class AesGcmBlockTransform implements IBlockTransform, IWireCipher {
  readonly id = "aes-256-gcm-v1";
  private readonly allowLegacyPlaintext: boolean;
  private readonly defaultAad?: string;
  private cryptoKeyPromise: Promise<CryptoKey> | null = null;
  private readonly keyLoader: () => Promise<Uint8Array>;

  constructor(
    keyBytes: Uint8Array | (() => Promise<Uint8Array>),
    options?: { allowLegacyPlaintext?: boolean; defaultAad?: string }
  ) {
    if (typeof keyBytes === "function") {
      this.keyLoader = keyBytes;
    } else {
      if (keyBytes.byteLength !== 32) {
        throw new Error("AesGcmBlockTransform requer chave simétrica de 32 bytes (256 bits).");
      }
      const copy = new Uint8Array(keyBytes);
      this.keyLoader = async () => copy;
    }
    this.allowLegacyPlaintext = options?.allowLegacyPlaintext ?? false;
    this.defaultAad = options?.defaultAad;
  }

  static fromSecretBytes(
    secretBytes: Uint8Array,
    domainLabel: string,
    options?: { allowLegacyPlaintext?: boolean; defaultAad?: string }
  ): AesGcmBlockTransform {
    const input = concatBytes(UTF8_ENCODER.encode(domainLabel), secretBytes);
    return new AesGcmBlockTransform(async () => {
      const digest = await globalThis.crypto.subtle.digest("SHA-256", toArrayBuffer(input));
      return new Uint8Array(digest);
    }, options);
  }

  private getKey(): Promise<CryptoKey> {
    if (!this.cryptoKeyPromise) {
      this.cryptoKeyPromise = this.keyLoader().then((rawKey) => {
        if (rawKey.byteLength !== 32) {
          throw new Error("Chave AES-256 inválida.");
        }
        return globalThis.crypto.subtle.importKey(
          "raw",
          toArrayBuffer(rawKey),
          { name: "AES-GCM" },
          false,
          ["encrypt", "decrypt"]
        );
      });
    }
    return this.cryptoKeyPromise;
  }

  async encode(plain: Uint8Array): Promise<Uint8Array> {
    return this.encrypt(plain);
  }

  async decode(stored: Uint8Array): Promise<Uint8Array> {
    return this.decrypt(stored);
  }

  async encrypt(plain: Uint8Array, aad?: string): Promise<Uint8Array> {
    const key = await this.getKey();
    const iv = new Uint8Array(IV_BYTES);
    globalThis.crypto.getRandomValues(iv);
    const effectiveAad = aad ?? this.defaultAad;
    const params: AesGcmParams = effectiveAad
      ? { name: "AES-GCM", iv, additionalData: toArrayBuffer(UTF8_ENCODER.encode(effectiveAad)) }
      : { name: "AES-GCM", iv };

    const encrypted = await globalThis.crypto.subtle.encrypt(params, key, toArrayBuffer(plain));
    return concatBytes(MAGIC, iv, new Uint8Array(encrypted));
  }

  async decrypt(payload: Uint8Array, aad?: string): Promise<Uint8Array> {
    if (!hasMagicPrefix(payload)) {
      if (this.allowLegacyPlaintext) {
        return payload;
      }
      throw new Error("Bloco ou payload não cifrado rejeitado.");
    }
    if (payload.byteLength < MIN_CIPHERTEXT_BYTES) {
      throw new Error("Payload cifrado truncado ou corrompido.");
    }

    const key = await this.getKey();
    const iv = payload.subarray(MAGIC.byteLength, MAGIC.byteLength + IV_BYTES);
    const ciphertext = payload.subarray(MAGIC.byteLength + IV_BYTES);
    const effectiveAad = aad ?? this.defaultAad;
    const params: AesGcmParams = effectiveAad
      ? {
          name: "AES-GCM",
          iv: toArrayBuffer(iv),
          additionalData: toArrayBuffer(UTF8_ENCODER.encode(effectiveAad)),
        }
      : { name: "AES-GCM", iv: toArrayBuffer(iv) };

    const decrypted = await globalThis.crypto.subtle.decrypt(params, key, toArrayBuffer(ciphertext));
    return new Uint8Array(decrypted);
  }

  async encryptString(plain: string, aad?: string): Promise<string> {
    const encrypted = await this.encrypt(UTF8_ENCODER.encode(plain), aad);
    return `${STRING_PREFIX}${toBase64(encrypted)}`;
  }

  async decryptString(encoded: string, aad?: string): Promise<string> {
    if (!encoded.startsWith(STRING_PREFIX)) {
      throw new Error("String cifrada inválida.");
    }
    const raw = fromBase64(encoded.slice(STRING_PREFIX.length));
    const plain = await this.decrypt(raw, aad);
    return UTF8_DECODER.decode(plain);
  }
}

/**
 * Transformação delegada mutável para alternar dinamicamente entre `NoopBlockTransform`
 * e `AesGcmBlockTransform` ao conectar/desbloquear ou desconectar da cadeia.
 */
export class DynamicBlockTransform implements IBlockTransform {
  private current: IBlockTransform;

  constructor(initial?: IBlockTransform) {
    this.current = initial ?? new NoopBlockTransform();
  }

  get id(): string {
    return this.current.id;
  }

  setTransform(next: IBlockTransform | null): void {
    this.current = next ?? new NoopBlockTransform();
  }

  encode(plain: Uint8Array): Promise<Uint8Array> {
    return this.current.encode(plain);
  }

  decode(stored: Uint8Array): Promise<Uint8Array> {
    return this.current.decode(stored);
  }
}
