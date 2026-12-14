# extramobs-sync-chain

Pacote local isolado do protocolo de sincronização em cadeia P2P com criptografia pós-quântica híbrida (`Ed25519 + ML-DSA-65`), envelopes `AES-256-GCM`, transporte Helia/libp2p (GossipSub + Bitswap + RPC direto + descoberta via `delegated-ipfs.dev`/DHT) e logs locais paginados.

## Interfaces de fronteira

- `IDagBlockstore`: abstração de armazenamento e travessia de DAG IPLD (sem acoplamento a Git).
- `ISyncStateAdapter<TApplyResult>`: adaptador de estado do projeto hospedeiro (ex.: Git, SQLite, CRDT, filesystem).
- `ISyncTransport`: contrato de transporte P2P (implementado por `HeliaP2pTransport` ou mocks em testes).
- `SyncChainManager`: orquestrador agnóstico de sincronização, convites, remoção de peers e convergência sem loop.
- `SyncLogStore`: armazenamento local paginado em chunks JSONL (`YYYY-MM-DD-0001.jsonl`) com retenção configurável.
