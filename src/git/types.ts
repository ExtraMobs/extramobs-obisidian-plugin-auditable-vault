export interface AuditCommit {
  sha: string;
  parentSha: string | null;
  parentShas?: string[];
  message: string;
  /** Horário do commit em ms epoch UTC; formatar só na exibição (`formatLocalDateTime`). */
  timestampMs: number;
  author: string;
  /** Árvore do commit: igual entre commits de mesmo caminho e mesmo conteúdo (base da absorção externa). */
  treeSha?: string;
}

export interface AuditBranch {
  name: string;
  pathKey: string;
  sequence: number;
  tipSha: string;
  deviceIpns?: string | null;
}

export interface FileAuditState {
  vaultPath: string;
  activeBranch: string | null;
  activeCommitSha: string | null;
  branches: AuditBranch[];
}

export interface CommitResult {
  branchName: string;
  commitSha: string;
  bifurcated: boolean;
}

export interface BranchCommitResult {
  branchName: string;
  commitSha: string;
}

export interface EditPointer {
  activeBranch: string;
  activeCommitSha: string;
}

export interface IGitAuditEngine {
  init(): Promise<void>;
  dispose(): Promise<void>;

  /** Registra um novo snapshot do arquivo na branch ativa ou cria uma nova bifurcação se estiver em um commit histórico. */
  commitFile(
    vaultPath: string,
    content: string,
    message: string,
    fromCommitSha?: string | null
  ): Promise<CommitResult>;

  /** Atualiza (amend) o commit mais recente da branch ativa enquanto o grupo de edição estiver aberto. */
  amendFile(
    vaultPath: string,
    branchName: string,
    content: string,
    message: string
  ): Promise<BranchCommitResult>;

  /** Registra continuidade de auditoria ao renomear/mover um arquivo, congelando as branches antigas. */
  renameFile(oldVaultPath: string, newVaultPath: string, content: string): Promise<BranchCommitResult>;

  /** Registra um commit final removendo o arquivo e arquiva as branches sob `deleted-<ts>-<branch>`. */
  deleteFile(vaultPath: string): Promise<BranchCommitResult | null>;

  /** Atualiza o nome e o e-mail do autor usados nos próximos commits. */
  updateAuthor?(authorName: string, authorEmail: string): Promise<void>;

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
  getEditPointer(vaultPath: string): Promise<EditPointer | null>;

  /** Contador que muda sempre que histórico remoto é aplicado (fast-forward/merge das branches locais). */
  getRemoteApplyEpoch?(): number;

  isAncestor?(ancestorSha: string, descendantSha: string): Promise<boolean>;

  /** Commit recente das branches deste dispositivo com exatamente este conteúdo (mesma árvore), se houver. */
  findLocalCommitWithContent?(
    vaultPath: string,
    content: string
  ): Promise<{ branchName: string; commitSha: string } | null>;
}

export type GitHistoryReader = Pick<IGitAuditEngine, "getLog" | "readFileAtCommit">;
