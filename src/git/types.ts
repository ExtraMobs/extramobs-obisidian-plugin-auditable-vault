export interface AuditCommit {
  sha: string;
  parentSha: string | null;
  message: string;
  timestamp: string;
  author: string;
}

export interface AuditBranch {
  name: string;
  pathKey: string;
  sequence: number;
  tipSha: string;
}

export interface FileAuditState {
  vaultPath: string;
  activeBranch: string | null;
  activeCommitSha: string | null;
  branches: AuditBranch[];
}

export interface IGitAuditEngine {
  init(): Promise<void>;
  dispose(): Promise<void>;

  /** Registra um novo snapshot do arquivo na branch ativa ou cria uma nova bifurcação se estiver em um commit histórico. */
  commitFile(vaultPath: string, content: string, message: string, fromCommitSha?: string | null): Promise<{
    branchName: string;
    commitSha: string;
    bifurcated: boolean;
  }>;

  /** Atualiza (amend) o commit mais recente da branch ativa enquanto o grupo de edição estiver aberto. */
  amendFile(vaultPath: string, branchName: string, content: string, message: string): Promise<{
    branchName: string;
    commitSha: string;
  }>;

  /** Registra continuidade de auditoria ao renomear/mover um arquivo, congelando as branches antigas. */
  renameFile(oldVaultPath: string, newVaultPath: string, content: string): Promise<{
    branchName: string;
    commitSha: string;
  }>;

  /** Registra um commit final removendo o arquivo e congela a branch. */
  deleteFile(vaultPath: string): Promise<{
    branchName: string;
    commitSha: string;
  } | null>;

  /** Lista todas as branches associadas a um caminho do vault. */
  listBranches(vaultPath: string): Promise<AuditBranch[]>;

  /** Lista o histórico de commits de uma branch (do mais recente ao mais antigo). */
  getLog(branchName: string, limit?: number): Promise<AuditCommit[]>;

  /** Retorna o conteúdo do arquivo em um commit específico. */
  readFileAtCommit(vaultPath: string, commitSha: string): Promise<string | null>;

  /** Retorna o SHA do commit pai (ou null se for o commit raiz). */
  getParentCommit(commitSha: string): Promise<string | null>;

  /** Retorna o SHA do commit filho na branch especificada (para Ctrl+Y / Redo). */
  getChildCommit(branchName: string, commitSha: string): Promise<string | null>;

  /** Atualiza a branch de ponteiro de edição `edit_<branchName>` para o commit ativo. */
  setEditPointer(vaultPath: string, branchName: string, commitSha: string): Promise<void>;

  /** Recupera o ponteiro de edição ativo a partir da branch `edit_<branchName>` no Git. */
  getEditPointer(vaultPath: string): Promise<{ activeBranch: string; activeCommitSha: string } | null>;

  /** Remove a branch de ponteiro de edição associada ao caminho. */
  clearEditPointer(vaultPath: string): Promise<void>;
}
