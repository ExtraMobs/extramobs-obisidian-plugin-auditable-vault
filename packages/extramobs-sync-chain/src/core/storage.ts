export interface StorageListResult {
  files: string[];
  folders: string[];
}

/**
 * Abstração multiplataforma de armazenamento binário (Desktop, Mobile, Node ou in-memory).
 */
export interface IBinaryStorageAdapter {
  exists(relPath: string): Promise<boolean>;
  mkdir(relPath: string): Promise<void>;
  readBinary(relPath: string): Promise<Uint8Array>;
  writeBinary(relPath: string, data: Uint8Array): Promise<void>;
  remove(relPath: string): Promise<void>;
  list(relDir: string): Promise<StorageListResult>;
}
