/**
 * Interface extensível de transformação de blocos IPLD (`encode` ao gravar, `decode` ao ler).
 * Ponto de encaixe preparado para criptografia simétrica (`X25519MLKEM768` + `AES-256-GCM`)
 * ou compressão customizada sem acoplar o motor Git, o blockstore ou o transporte P2P.
 */
export interface IBlockTransform {
  readonly id: string;
  encode(plain: Uint8Array): Promise<Uint8Array>;
  decode(stored: Uint8Array): Promise<Uint8Array>;
}

/**
 * Transformação neutra (identidade), usada quando os blocos são armazenados em claro.
 */
export class NoopBlockTransform implements IBlockTransform {
  readonly id = "noop";

  async encode(plain: Uint8Array): Promise<Uint8Array> {
    return plain;
  }

  async decode(stored: Uint8Array): Promise<Uint8Array> {
    return stored;
  }
}
