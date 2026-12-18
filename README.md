# ExtraMobs - Auditable Vault

## Sumário / Table of Contents

- [Português (pt-BR)](#português-pt-br)
- [English (en-US)](#english-en-us)

---

## Português (pt-BR)

### Visão geral

Um plugin para o editor de notas Obsidian que permite a auditoria da sua escrita, respeitando o escopo de desfazer do editor.

### Recursos

- [x] Auditoria histórica de cada trecho escrito dos seus arquivos.
- [x] Sincronização P2P entre seus dispositivos (opcional, beta).
- [x] Suporte a Mobile (Android e iOS).

### Rede e privacidade

O plugin **não usa a rede** enquanto a sincronização estiver desligada (padrão). Ao ativá-la, ele se conecta a:

- **Rede pública do IPFS/libp2p** (nós de bootstrap e relays *Circuit Relay v2*) para achar seus outros dispositivos e atravessar NAT;
- **`https://delegated-ipfs.dev`** (roteador HTTP público do IPFS) para publicar e ler registros IPNS de presença e do último estado da cadeia.

Todo conteúdo trafega cifrado (`AES-256-GCM`, com chaves derivadas da senha da cadeia) e assinado (`Ed25519 + ML-DSA-65`): esses serviços só veem dados cifrados e endereços de rede. A senha nunca sai do aparelho. Não há telemetria, anúncios nem servidor próprio.

### Como usar

### Instalação

> **Nota:** compatível com **Obsidian Desktop** (Windows, macOS e Linux) e **Obsidian Mobile** (Android e iOS). Não é necessário ter o Git instalado no sistema.

#### Via BRAT (recomendado para beta)

1. Instale e ative o plugin comunitário **BRAT** no Obsidian.
2. Abra as configurações do BRAT e clique em **Add Beta plugin**.
3. Cole a URL do repositório: `https://github.com/ExtraMobs/extramobs-obisidian-plugin-auditable-vault`.
4. Ative **ExtraMobs - Auditable Vault** em *Configurações → Plugins da comunidade*.

#### Instalação manual

1. Baixe `main.js`, `manifest.json` e `styles.css` na aba **Releases** deste repositório.
2. Crie a pasta `<seu-vault>/.obsidian/plugins/extramobs-auditable-vault/` e copie os 3 arquivos para dentro dela.
3. Recarregue o Obsidian e ative **ExtraMobs - Auditable Vault** em *Configurações → Plugins da comunidade*.

#### Pelos plugins da comunidade

Planejado.

---

## English (en-US)

### Overview

A plugin for the Obsidian note editor that enables auditing of your writing while respecting the editor's undo scope.

### Features

- [x] Historical auditing of every written passage in your files.
- [x] P2P sync across your devices (optional, beta).
- [x] Mobile support (Android and iOS).

### Network and privacy

The plugin makes **no network requests** while sync is off (the default). When you turn it on, it connects to:

- **The public IPFS/libp2p network** (bootstrap nodes and *Circuit Relay v2* relays) to find your other devices and traverse NAT;
- **`https://delegated-ipfs.dev`** (public IPFS HTTP router) to publish and read IPNS records for presence and the latest chain state.

All content travels encrypted (`AES-256-GCM`, keys derived from the chain password) and signed (`Ed25519 + ML-DSA-65`): these services only see ciphertext and network addresses. The password never leaves the device. No telemetry, no ads, no server of our own.

### How to use

### Installation

> **Note:** compatible with **Obsidian Desktop** (Windows, macOS, and Linux) and **Obsidian Mobile** (Android and iOS). No system Git installation is required.

#### Via BRAT (recommended for beta)

1. Install and enable the **BRAT** community plugin in Obsidian.
2. Open the BRAT settings and click **Add Beta plugin**.
3. Paste the repository URL: `https://github.com/ExtraMobs/extramobs-obisidian-plugin-auditable-vault`.
4. Enable **ExtraMobs - Auditable Vault** in *Settings → Community plugins*.

#### Manual installation

1. Download `main.js`, `manifest.json`, and `styles.css` from the **Releases** tab of this repository.
2. Create the folder `<your-vault>/.obsidian/plugins/extramobs-auditable-vault/` and copy the 3 files into it.
3. Reload Obsidian and enable **ExtraMobs - Auditable Vault** in *Settings → Community plugins*.

#### Via Community Plugins

Planned.
