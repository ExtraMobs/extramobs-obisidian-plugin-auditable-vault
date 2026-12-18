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

### Uso com outros sincronizadores (iCloud, Syncthing, Obsidian Sync…)

> ⚠️ **Recomendado: use apenas uma forma de sincronização.** Combinar a sincronização em cadeia com outro serviço pode gerar conflitos (cópias de conflito do próprio serviço, edições simultâneas em aparelhos diferentes).

O plugin não desativa nem altera nenhum outro sincronizador. Se o vault já é sincronizado por outro serviço (detectado automaticamente ou marcado em *Configurações → Sincronização → Outro sincronizador de notas*):

- a sincronização em cadeia leva **só o histórico**; as notas continuam com o outro serviço;
- uma nota que muda por fora do editor e cujo conteúdo o histórico ainda não conhece é registrada como **chegada externa** (sem atribuir a autoria ao aparelho que a recebeu) e repassada aos dispositivos que só usam a cadeia — um aparelho com os dois serviços funciona como ponte;
- quando o histórico do autor original chega, a chegada externa é absorvida: a linha do tempo mostra uma única edição, com o autor verdadeiro.

Limitações conhecidas: exclusões e renomeações feitas pelo outro serviço são registradas como ações do aparelho que as recebeu; com outro serviço ativo, alterações em disco feitas por outros plugins (ex.: atualização de propriedades) e notas criadas já com conteúdo também aparecem como chegada externa.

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

### Using it with other sync services (iCloud, Syncthing, Obsidian Sync…)

> ⚠️ **Recommended: use only one way of syncing.** Combining chain sync with another service can cause conflicts (the service's own conflict copies, simultaneous edits on different devices).

The plugin never disables or changes any other sync service. If the vault is already synced by another service (detected automatically or set in *Settings → Sync → Other note sync service*):

- chain sync carries **history only**; notes stay with the other service;
- a note that changes outside the editor with content the history does not know yet is recorded as an **external arrival** (without attributing authorship to the device that received it) and relayed to chain-only devices — a device running both acts as a bridge;
- when the original author's history arrives, the external arrival is absorbed: the timeline shows a single edit by the real author.

Known limitations: deletes and renames made by the other service are recorded as actions of the receiving device; while another service is active, on-disk changes by other plugins (e.g. property updates) and notes created with content also show up as external arrivals.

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
