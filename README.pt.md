# ✨ Enhance Prompt + Task Plan — Plugin para DeepSeek Harness

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
[![Version](https://img.shields.io/badge/version-1.6.4-blue.svg)](CHANGELOG.md)
[![npm](https://img.shields.io/npm/v/@diegosouzacdv/dsh-enhance-prompt)](https://www.npmjs.com/package/@diegosouzacdv/dsh-enhance-prompt)
[![DSH](https://img.shields.io/badge/DeepSeek%20Harness-%3E%3D0.2.0-green.svg)](https://github.com/deepseek-ai/deepseek-harness)

[🇺🇸 English](README.md) | **🇧🇷 Português**

Aprimoramento de prompts com IA para o [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) — mais um **Task Plan ao vivo** que vai muito além da todo list do Roo/Zoo Code.

- **Enhance Prompt**: transforma seu prompt breve em um prompt detalhado, tecnicamente preciso e **ancorado no contexto real** da sessão, usando o mesmo LLM já configurado no composer.
- **Task Plan**: todo prompt vira uma lista de tarefas estruturada, ponderada e com dependências, que atualiza **em tempo real** conforme o modelo trabalha — e **sobrevive a reinícios do app**.

---

## Recursos em resumo

### Aprimoramento de Prompt
- **✨ Aprimoramento com um clique** — botão em card temático na barra do composer (ao lado do Enviar)
- **Dois modos** com toggle visual:
  - **Deep (D)** — ancoragem completa de contexto: caminho do workspace, histórico da conversa, referências reais de arquivos, saída estruturada, critérios de aceite
  - **Quick (Q)** — expansão rápida sem injeção de contexto
- **Ciente de contexto** — gera aprimoramentos **específicos do projeto** (caminhos, módulos e código reais), não conselhos genéricos
- **Preservação de erros** — mensagens de erro, warnings e stack traces no seu input são preservados **verbatim** em um bloco marcado
- **Comando de barra** — `/enhance <texto>` direto no composer
- **Usa o modelo da sessão** — sem API key separada; herda provider/modelo do seletor do composer
- **Desfazer** — Ctrl+Z (⌘Z no macOS) restaura o prompt original após um aprimoramento (one-shot; um novo ✨ substitui o snapshot; funciona quando o composer expõe o hook `useInput` — no modo fallback por DOM não há desfazer; outros campos de texto focados mantêm o próprio Ctrl+Z)
- **Troca de sessão durante o enhance** — se você trocar de sessão enquanto ✨ roda, o pedido continua e o prompt aprimorado chega na sessão onde você clicou (nunca naquela para a qual você trocou). Voltar com ele ainda em andamento reexibe o spinner e o Cancelar; um rascunho editado nesse meio tempo ainda pede confirmação antes de ser substituído

### Task Plan (a parte que o Roo/Zoo Code não tem)
- **📋 Rastreamento ao vivo** — o painel marca tarefas `pendente → em progresso → concluída` em tempo real, fazendo fold das chamadas `todo_write` do modelo e dos eventos `todo/write` autoritativos da sessão
- **⚠️ Aviso de plano possivelmente desatualizado** — quando um turno termina como concluído com tarefas ainda pendentes/em progresso, o painel mostra "lista pode estar desatualizada" até o próximo `todo_write`; o modelo recebe um lembrete por estado stale (também via `agent.inject` em persona `complete`). Nenhum status é concluído automaticamente
- **⚖️ Barra de progresso ponderada** — cada tarefa tem um peso de esforço (1–5) estimado pelo LLM; a barra avança por **complexidade**, não por contagem
- **⏱️ Estimativas de tempo** — `~Xm` por tarefa e `~Ym` total no header
- **🔗 Chips de dependência** — `⇠ T1,T2` com indentação; tarefas bloqueadas ficam esmaecidas até as dependências concluírem
- **🤖 Auto-correção / ramificação dinâmica** — quando uma tool falha (`tool/result` com `isError`) ou o agente erra **e o modelo já está rastreando uma lista ao vivo**, uma task `Debug: ...` é injetada automaticamente (laranja, chip `auto`, máx. 3 por plano, deduplicadas). Cancelamentos e negações de política são ignorados
- **🚀 Auto-plano inteligente** — com o toggle ligado (**padrão: ligado**) e `autoPlan: smart` (padrão), um prompt direto substancial (40+ caracteres, que não seja confirmação nem comando, sem plano já em andamento) recebe uma pequena chamada **só de plano** em background (sem reescrever o prompt, contexto Quick, menor esforço de raciocínio, teto de saída). `autoPlan: always` planeja todo prompt direto; `off` desliga. Uma geração que **não traz tasks** é descartada e **grátis**: não registra usage no contador `⚡` e não consome o cooldown de 5 s nem o teto por hora. O prompt enviado **não** é modificado: as instruções chegam ao modelo como contexto dinâmico durável (`ctx.systemPrompt.context`) até ele começar a rastrear com `todo_write`. Contexto injetado, lembretes e mensagens entre agentes nunca disparam um plano
- **🌎 Funciona em qualquer preset** — um preset que não monta a tool de todos do DSH (ex.: `minimal`) recebe uma `todo_write` fornecida pelo plugin, com o mesmo nome, schema e evento `todo/write` do `@deepseek-ai/dsh-tool-todo`, visível só para sessões cujo preset próprio não a traz (a tool do próprio preset sempre ganha). E quando a persona está marcada como **completa** (`source.complete`, o prompt inteiro substituído — todo contexto dinâmico descartado), o plano vai **direto para a inbox do agente** como mensagem injetada, uma vez por revisão do plano. Sessões padrão continuam iguais; sem o peer opcional `@deepseek-ai/dsh-tools` o plugin volta ao rastreio commitado puro
- **🗂️ Collapse inteligente** — no layout inferior, planos Quick começam recolhidos (só a barra de progresso) e planos Deep começam expandidos; clique no header para alternar
- **🌳 Hierarquia de subagentes** — as tasks de um subagente aparecem como **sub-tasks da task ativa do pai**, recursivamente (subagente de subagente aninha mais um nível), com chip do agente e indentação. Funciona até 10.000 níveis / linhas
- **♾️ Até 10.000 tasks** por plano, por lista ao vivo e por árvore composta (o painel renderiza uma janela de 400 linhas em torno da task ativa e a exportação leva tudo)
- **🔗 Ligação plano↔task persistente** — cada todo é ligado uma vez à task planejada (exato, depois fuzzy, um-para-um) e o vínculo é mantido, então o modelo pode reescrever ou reordenar sem perder peso e dependências
- **📖 Apoiado no log** — na primeira consulta do painel de uma sessão, a lista ao vivo é reconciliada com o último `todo/write` do log da sessão
- **➕ Merge, nunca substituição** — aprimorar de novo **soma** as tasks novas ao plano existente (dedup por conteúdo); só o `todo_write` do modelo ou o botão **Limpar** removem tasks. A única exceção: um ✨ repetido **antes de enviar** (clique duplo, segunda tentativa) refaz as tasks do aprimoramento anterior em vez de empilhar um segundo plano
- **🔒 Isolamento por sessão** — cada sessão vê apenas o próprio plano (`sessionId` exato via hook `inject` do slot)
- **💾 Persistência durável** — planos, status ao vivo e preferências são salvos em `<profile>/enhance-prompt-state.json` (escrita atômica, retenção de 7 dias) e **sobrevivem a reinícios**
- **🎨 Segue o tema** — todas as cores usam tokens de tema do DSH (`--dsw-alias-*`); o plugin acompanha o tema claro/escuro aplicado, com zero cores hardcoded
- **📐 5 posições de painel, redimensionável** — horizontal abaixo do input de prompt (90% da largura, medida ao vivo; a largura total do dock quando não há card mensurável) ou flutuante vertical: esquerda/direita × cima/baixo (cartão de 310px cujo header quebra linha, para nenhum controle ficar fora de alcance; a linha quebrada fica centralizada). **Arraste o canto ou as bordas livres** de um painel flutuante para redimensioná-lo — o tamanho é limitado ao viewport, salvo no `localStorage`, compartilhado pelas quatro posições flutuantes, e um duplo clique numa alça restaura o padrão
- **📤 Exportação** — baixe o log de tarefas em **Markdown** ou **JSON** (status, pesos, estimativas, dependências, timestamps)
- **🗑️ Limpeza segura** — o botão ⌫ pede confirmação antes de apagar o plano e parar o agente

---

## O Task Plan em detalhe

### Como um plano é criado

1. Você digita um prompt e clica em **✨** (ou apenas envia, com o toggle ligado).
2. O Host pede ao LLM o prompt aprimorado **mais** um bloco estruturado:
   ```
   <task_list>
   {"tasks":[{"id":"T1","content":"...","weight":3,"estimate":20,"dependsOn":["T1"]}]}
   </task_list>
   ```
3. O bloco é parseado e removido; o prompt aprimorado ganha uma seção `## Task Management` instruindo o modelo executor a manter essa lista exata com a tool `todo_write` nativa do DSH (substituição da lista inteira, no máximo uma `in_progress`).
4. O painel aparece e passa a consultar o Host a cada 1,5 s.

### Como o rastreamento ao vivo funciona

```
modelo chama todo_write ──> evento tool/call (espelho instantâneo)
                          └> evento todo/write (snapshot commitado, autoritativo)
                                     │
               Listener no Host faz fold dos status no estado por sessão
                                     │
               GET /plugin/enhance-prompt?session=<id>  (poll de 1,5 s)
                                     │
               Painel: ○ pendente → ● em progresso → ✓ concluída
```

- **Duas fontes de eventos**: `tool/call` (dispara na chamada — UI ágil) e `todo/write` (o snapshot commitado autoritativo do `@deepseek-ai/dsh-tool-todo`).
- **Qualquer preset, qualquer persona**: as instruções do plano normalmente viajam como contexto dinâmico durável. Onde isso não chega ao modelo — um preset que não monta a tool de todos, ou uma persona `complete: true` que descarta todos os contextos — o plugin fornece a própria tool `todo_write` e/ou entrega a seção `## Task Management` na inbox do agente como mensagem de usuário (uma vez por revisão do plano, até o `todo_write` do modelo confirmar). A mensagem injetada nunca dispara um plano novo.
- **Auto-correção**: eventos `tool/call` com falha (`isError`, `status:'error'`, `result.error`) e eventos `agent/error` injetam tasks `Debug: ...` pendentes, para o plano ramificar em volta das falhas automaticamente.
- **Fallback gracioso**: se o LLM não produzir um `<task_list>` válido (pergunta trivial, JSON malformado), você recebe o comportamento clássico de só-aprimorar — a UI nunca quebra.

### Semântica de merge

| Ação | Efeito |
|---|---|
| Aprimorar / enviar prompt com plano existente | Tasks novas são **anexadas** (dedup por conteúdo); as existentes mantêm o status |
| ✨ de novo antes de enviar o prompt aprimorado (clique duplo, segunda tentativa) | **Substitui** as tasks que o ✨ anterior adicionou — aquele prompt nunca foi enviado, então o plano nunca entrou em jogo (mesmo plano, refeito; os todos do modelo e os planos anteriores ficam). Log de sessão ilegível → merge normal |
| Modelo atualiza via `todo_write` | A lista do modelo é autoritativa; ele pode concluir, reordenar ou podar tasks |
| Erro durante a execução | Task `Debug: ...` auto-injetada (máx. 3, deduplicadas; só quando existe lista ao vivo). O próximo `todo_write` do modelo substitui a lista e pode removê-la |
| Auto-plano (qualquer mensagem direta, toggle ligado) | Mesmo merge do aprimoramento manual, em background; cooldown de 5 s por sessão. Geração sem tasks é grátis: não registra usage nem consome cooldown/teto |
| Modelo limpa a lista (`todo_write` com `[]`) | O painel se esconde e as tasks planejadas são descartadas |
| Subagente inicia | A lista dele é ligada sob a task ativa do pai (mantida ao retomar) |
| ⌫ Limpar (com confirmação) | Apaga o plano da sessão **e** tenta parar o agente (best-effort); a limpeza é durável — um restart mantém o plano apagado até o modelo escrever uma lista nova |

### Persistência

O estado é gravado em `<DSH_PROFILE_DIR>/enhance-prompt-state.json`:

- Escrita **atômica** (arquivo tmp por processo + rename); o `todo/write` do modelo e todo plano armazenado são gravados **na hora**, então um kill forçado nunca os perde. As demais mudanças (contadores de uso, preferências do toggle) usam debounce de 500 ms e são gravadas no unload do plugin
- O diretório do profile é criado se não existir; várias instâncias (até em processos separados) no mesmo profile **mesclam** ao salvar sob um arquivo de trava (`enhance-prompt-state.json.lock`; trava abandonada é assumida após 5 s): vence a entrada mais nova e ids apagados de propósito não voltam. Cada `GET` do painel também relê o arquivo: o que outra instância gravou (lista, Clear, vínculos, uso) aparece no próximo poll (≤1,5 s) sem restart — não há push entre processos
- Schema versionado (`version: 1`); arquivo ilegível/corrompido começa limpo em vez de quebrar
- **Clear durável** (`clearedLogs`): o DELETE grava um watermark por sessão = tamanho do log da sessão no momento da limpeza, mais um digest SHA-256 do prefixo coberto. Depois de um restart, o primeiro GET ignora entradas `todo/write` abaixo desse watermark; uma escrita mais nova (ou qualquer `todo/write` ao vivo) o consome. Um log reescrito por fora invalida o digest (fail-closed); a compactação nativa do DSH só anexa eventos e não reescreve o prefixo. Se o log não pôde ser lido na limpeza, o watermark falha fechado
- Retenção de 7 dias (aplicada ao carregar o arquivo), limitado às 200 sessões-raiz mais recentes (sessões de subagentes saem junto com a raiz)
- Guarda planos, status ao vivo, watermarks de Clear e a preferência do toggle por sessão; o cooldown do auto-plano fica só em memória
- Feche o app, reabra — suas tasks voltam exatamente de onde pararam

---

## Guia da UI

### Card do composer

```
┌─────────────────────┐
│ [D]  ✨  [✓tasks]   │   ← card com cor do tema (glow brand-primary)
└─────────────────────┘
```

| Controle | Ação |
|---|---|
| **D / Q** | Alterna modo Deep ↔ Quick (não persistido: sempre começa em Deep) |
| **✨** | Aprimora o rascunho atual (spinner enquanto trabalha; clique de novo para cancelar) |
| **✓ (checklist)** | Task Plan ligado (verde) / desligado (cinza) — persistido no `localStorage`, padrão ligado. Desligado esconde o painel e volta ao comportamento clássico só-aprimorar. Ligado, o cartão de checklist nativo do `todo_write` do DSH some da conversa (o painel já mostra essa lista); desligado, o cartão volta na hora — opção `hideNativeTodoCard` |

### Painel Task Plan

```
✦ Task Plan ●LIVE ▾ [████████████░░] 5/9+1 · 62% · ~95m  [▁][⌫][MD][{}][×]
  ✓ T1 Estruturar o projeto                       ~5m  ●●
  ● T2 Implementar rotas CRUD              ⇠T1   ~30m ●●●●
  ○ T3 Adicionar validação                 ⇠T2   ~20m ●●●
  ○ T4 Debug: corrigir edit falhando [auto]            ●
```

| Elemento | Significado |
|---|---|
| `●LIVE` / `INATIVA` / `PLAN` | `●LIVE` (pulso verde) = sessão em execução e status vêm do `todo_write` real do modelo; `INATIVA` = mesma lista vinda do modelo, mas a sessão não está rodando (selo estático); `PLAN` = plano gerado, ainda não executado |
| `▾ / ▸` | Expandir/recolher (sozinho à esquerda) |
| Barra de progresso | **Ponderada** pela complexidade; verde em 100% |
| `5/9+1` | concluídas/total (+em progresso) |
| `~95m` | Soma das estimativas de tempo |
| `▁ ◢ ◥  ◣` | Cicla a posição: abaixo / direita-baixo / direita-cima / esquerda-cima / esquerda-baixo (persistido) |
| `⌫` | Limpar todas as tasks — **pede confirmação** e cancela o agente e seus subagentes (`agent.cancel`). O painel só some depois que o host confirma o DELETE; em falha o plano é mantido e o erro aparece |
| `↳` + chip | Sub-task de um subagente (chip = nome do agente; indentação = profundidade) |
| `MD` / `{}` | Exporta o log em Markdown / JSON |
| `×` | Dispensa o painel até o próximo aprimoramento manual (não persistido; recarregar a página o mostra de novo) |
| `⇠T1` | Chip de dependência (bloqueada até T1 concluir) |
| `[auto]` | Task auto-injetada pela detecção de erros |
| `●●●` | Peso de esforço (1–5) |
| Tooltips ao hover | Todo botão de ação (`▾/▸`, layout, `⌫`, `MD`, `{}`, `×`), os handles de resize, o header, o selo LIVE/PLAN, a barra de progresso e o label numérico (`5/9+1 · 62% · ~95m`) mostram uma legenda localizada via `title`; os ids de `aria-label` ficam estáveis |

---

## Instalação

Requer DeepSeek Harness `>=0.3.0-rc.3` e Node.js `>=20.3` (declarado em `engines`).

### Opção 1: Plugin Market (aba Discover)

1. DeepSeek Harness → **Configurações** → **Plugins** → adicione esta URL de índice:
   ```
   https://raw.githubusercontent.com/diegosouzacdv/dsh-enhance-prompt/master/market-index.json
   ```
2. Abra a aba **Discover** → **Enhance Prompt + Task Plan** → **Instalar**

### Opção 2: Do GitHub (diretório local)

```bash
git clone https://github.com/diegosouzacdv/dsh-enhance-prompt.git
```
Depois **Configurações** → **Plugins** → **Adicionar plugin** → selecione o diretório clonado. Atualize a página (Ctrl+R) se o botão não aparecer.

### Opção 3: Do npm

```bash
dsh plugin install @diegosouzacdv/dsh-enhance-prompt
```

### Rastreio do Task Plan em presets sem tools (opcional, ex.: `minimal`)

O botão ✨, o painel e o `/enhance` se instalam sozinhos. O que é **opcional** é o `todo_write` para o modelo em presets que não montam a tool de todo do DSH: o serviço de tools só existe dentro do escopo de um preset, então o plugin também precisa de uma linha **dentro desse preset**. No patch do seu perfil (`~/.dsh/profiles/<perfil>/cordis.patch.yml`), sobrescreva o preset e acrescente o plugin com `shimOnly: true`. A linha do preset substitui a lista de plugins inteira, então copie a lista atual do seu override existente (ou dos padrões do app) e adicione a última linha:

```yaml
- id: preset-minimal
  name: '@deepseek-ai/dsh-agent-preset'
  config:
    id: minimal
    plugins:
      # ...as linhas próprias do preset, sem mudanças...
      - id: enhance-prompt-shim
        name: '@diegosouzacdv/dsh-enhance-prompt'
        config:
          shimOnly: true
```

**Por que esta linha é um passo manual no _seu_ perfil e não algo que o bundle traz:** um bundle não consegue anexar uma linha a um preset que já vem no app. Uma entrada de patch com `id` e sem `insert` substitui o `config` inteiro daquela linha — o próprio guia de upgrade do DSH manda "copiar o `config` completo da declaração no `presets/<name>.patch.yml` do bundle `@deepseek-ai/dsh-web-app` instalado" — então a única forma de acrescentar um plugin ao `minimal` é redeclarar a lista de plugins completa. Se o bundle fizesse isso, o `minimal` de todo usuário ficaria congelado na lista que copiamos: um upgrade posterior do DSH que renomeasse ou adicionasse um pacote do preset seria silenciosamente desfeito, e o seu próprio `cordis.patch.yml` (aplicado depois de todas as camadas de bundle) o sobrescreveria de qualquer jeito. Uma linha no seu perfil mantém o preset sob o seu controle.

Reinicie o app. Se o rastreio não começar, leia os snapshots de diagnóstico na pasta do perfil — `enhance-prompt-shim-diag-preset.json` (instância do preset) e `enhance-prompt-shim-diag.json` (instância raiz). `peer: true` + `registered: true` é o estado saudável; `peerSource` mostra como o pacote de tools do DSH resolveu (`bundle` pela instalação do app, `bare` pelo peer, `none` = rastreio desligado).

---

## Uso

1. Digite seu prompt no composer (ex.: "corrigir o bug do login")
2. Clique em **✨** — ou apenas envie com o toggle do Task Plan ligado
3. Revise o prompt aprimorado — edite se precisar — e envie
4. Acompanhe o painel **Task Plan** marcando o progresso do modelo ao vivo
5. Exporte com **MD** / **{}** ao terminar; **⌫** para cancelar tudo

### Toggle de modo

| Modo | Comportamento | Ideal para |
|------|----------|----------|
| **Deep (D)** | Injeta contexto de workspace + conversa; 5–8 tasks granulares com dependências | Tarefas complexas, debugging, investigações |
| **Quick (Q)** | Expansão rápida, sem contexto; 3–5 macro-tasks | Esclarecimentos simples, reescritas rápidas |

O botão D/Q do composer sempre envia o próprio modo a cada pedido do ✨. O `detailLevel` do config só define o padrão do comando `/enhance` e dos auto-planos.

Contexto Deep = diretório de trabalho + workspace da sessão + as últimas `maxContextMessages` mensagens de usuário/assistente (usuário e último assistente truncados em 600 caracteres, assistentes anteriores em 300).

### Comando `/enhance`

`/enhance <texto>` roda o mesmo aprimoramento e devolve o resultado como uma linha no chat. Ele **não** cria nem atualiza o painel do Task Plan, embora o texto retornado ainda traga a seção `## Task Management`.

---

## API HTTP (rota web do Host)

Todas as rotas ficam em `/plugin/enhance-prompt`:

| Método | Finalidade | Body / Query | Resposta |
|---|---|---|---|
| `POST` | Aprimora o prompt (+ gera/merge o Task Plan) | `{ text, sessionId, detailLevel?, taskPlan? }` | `{ enhanced, tasks[], mode, taskPlan, rev, context, usage, usageTotals }` (`rev` é `null` quando nenhum plano foi gravado; `context` = `{ workspace, messages }` realmente usados; `usage` = tokens reportados pelo provedor nesta chamada) |
| `GET` | Estado do Task Plan (**estrito por sessão**) | `?session=<sessionId>&since=<stamp>` | `{ planId, rev, mode, tasks[], todos[], source, updatedAt, stamp, rows[], usage, panel }` (`rows` = lista composta com sub-tasks de subagentes e `depth`), `{ unchanged: true }` quando `since` confere, ou `{ planId: null, tasks: [], todos: null, rows: [] }` quando não há plano |
| `PATCH` | Reporta a preferência do toggle | `{ sessionId, taskPlan }` | `{ ok: true }` |
| `DELETE` | Limpa o plano da sessão + para o agente (best-effort) | `?session=<sessionId>` | `{ cleared, descendants }` (também limpa e cancela subagentes) |
| `OPTIONS` | Preflight (mesma origem, sem headers CORS) | — | `204` |

Erros no `POST`: `415` content-type errado, `413` body acima de 100 KB, `400` JSON inválido/texto vazio ou `sessionId` ausente/inválido, `404` `sessionId` desconhecido enquanto há outras sessões vivas, `409` se não existe nenhuma sessão viva, `500` qualquer falha do aprimoramento (inclui rate limit e timeout do LLM, informados em `error`). O `PATCH` retorna `400` em JSON inválido. Outros métodos recebem `405`.

Segurança e limites: body de até 100 KB, **um aprimoramento manual a cada 3 s (global, não por sessão)**, timeout de 120 s no LLM (também no `/enhance`), input de até 10.000 caracteres, **somente owner** (`403` para qualquer outro principal), `auth: 'required'` explícito na admissão de rota do host, sem headers CORS (rota de mesma origem). Cancelar no client aborta a chamada ao LLM, e uma sessão roda um aprimoramento manual por vez. O `POST` exige um `sessionId` vivo e explícito; nunca usa a sessão de outro agente (nem o mais recente).

---

## Configuração

Edite o `config` do plugin no `cordis.patch.yml` do seu profile:

```yaml
- insert:
    - id: enhance-prompt
      name: '@diegosouzacdv/dsh-enhance-prompt'
      config:
        detailLevel: deep        # 'quick' | 'deep' (padrão: deep)
        provider: ''             # override de provider LLM (vazio = padrão da sessão)
        model: ''                # override de modelo LLM (vazio = padrão da sessão)
        includeContext: true     # contexto de conversa+workspace (só modo deep)
        maxContextMessages: 10   # máx. de mensagens recentes como contexto
        systemPrompt: ''         # override do system prompt (vazio = built-in)
        # --- controles de custo ---
        autoPlan: smart          # 'smart' | 'always' | 'off'
        autoPlanDetailLevel: quick # 'quick' | 'deep'
        autoPlanMinChars: 40     # smart: tamanho mínimo do prompt
        autoPlanMaxPerHour: 30   # por sessão (0 = sem limite)
        autoPlanProvider: ''     # provider/modelo mais barato para auto-planos (vazio = modelo da sessão)
        autoPlanModel: ''
        reasoningEffort: lowest  # 'lowest' | 'default' | id de esforço do modelo
        maxOutputTokens: 4096    # teto de saída do aprimoramento
        autoPlanMaxOutputTokens: 1536
        maxContextChars: 4000    # orçamento do contexto de conversa no Deep (0 = sem limite)
        temperature: null        # opcional
        panel: on                # 'on' | 'off' (esconde este painel)
```

| Chave | Tipo | Padrão | Descrição |
|-----|------|---------|-------------|
| `detailLevel` | `string` | `"deep"` | `"deep"` = ancoragem completa de contexto; `"quick"` = expansão rápida. Padrão do `/enhance` e dos auto-planos (o botão D/Q do composer sobrescreve por pedido) |
| `provider` | `string` | `""` | Override de provider LLM (vazio = provider atual da sessão) |
| `model` | `string` | `""` | Override de modelo LLM (vazio = modelo atual da sessão) |
| `includeContext` | `boolean` | `true` | Incluir contexto de conversa + workspace (só modo deep) |
| `maxContextMessages` | `number` | `10` | Máximo de mensagens recentes como contexto |
| `systemPrompt` | `string` | `""` | System prompt customizado para os dois modos (vazio = prompts Deep/Quick built-in). As instruções do `<task_list>` continuam sendo anexadas |
| `autoPlan` | `string` | `"smart"` | `smart` = só prompts que podem usar um plano (piso de tamanho: `autoPlanMinChars`); `always` = todo prompt direto, sem piso de tamanho; `off` = nunca |
| `autoPlanDetailLevel` | `string` | `"quick"` | Contexto dos auto-planos (`quick` = nenhum) |
| `autoPlanMinChars` | `number` | `40` | `smart`: prompts menores são ignorados |
| `autoPlanMaxPerHour` | `number` | `30` | Auto-planos por sessão por hora; `0` = sem limite |
| `autoPlanProvider` / `autoPlanModel` | `string` | `""` | Rota usada nos auto-planos (vazio = modelo da sessão) |
| `reasoningEffort` | `string` | `"lowest"` | Esforço de raciocínio das chamadas do plugin: o menor que o modelo oferece, `default` (padrão do modelo) ou um id de esforço |
| `maxOutputTokens` / `autoPlanMaxOutputTokens` | `number` | `4096` / `1536` | Tetos de saída (nunca acima do teto padrão do próprio modelo) |
| `maxContextChars` | `number` | `4000` | Orçamento de caracteres do contexto de conversa no Deep; as mensagens mais antigas saem primeiro |
| `temperature` | `number` | não definido | Temperatura opcional |
| `panel` | `string` | `"on"` | `off` esconde o painel Task Plan (o cartão nativo do `todo_write` do DSH continua visível) |
| `hideNativeTodoCard` | `boolean` | `true` | Com o painel Task Plan ligado, esconde da conversa o cartão de checklist nativo do `todo_write` do DSH — o painel já mostra essa lista, com progresso, sub-tasks e uso. `false` mantém o cartão. Desligar o Task Plan traz o cartão de volta na hora |

O `cordis.patch.yml` que acompanha o plugin registra-o com `config: {}` vazio, então valem todos os padrões até você editá-lo.

Preferências do client ficam no `localStorage` do navegador: `dsh-enhance-prompt-taskplan` (toggle), `dsh-enhance-prompt-task-layout` (posição do painel) e `dsh-enhance-prompt-task-size` (`{"width","height"}` dos painéis flutuantes, gravado ao redimensionar; ausente = padrão). O toggle também é reportado ao Host por sessão e persistido em `enhance-prompt-state.json`.

**Cartão nativo do `todo_write`:** cada chamada `todo_write` faz o DSH desenhar um cartão de checklist na conversa. Com o Task Plan ligado, esse cartão é uma segunda cópia do que o painel mostra, então o plugin o esconde (uma visão keyed no slot `tool.call.toolview` registrada abaixo da nativa do DSH, descartada no instante em que o Task Plan é desligado — sem recarregar a página). Ele só é escondido enquanto o painel pode substituí-lo: `hideNativeTodoCard: false` ou `panel: off` mantém o cartão, e o ✓ desligado o mostra de novo.

---

## Consumo de tokens (leia antes de deixar o auto-plano ligado)

O plugin gasta tokens do **modelo da sua sessão** nas próprias chamadas. Estimativas (≈3,6 caracteres/token; medidas montando os prompts reais, sem chamar um provedor):

| Ação | Entrada | Saída | Observações |
|---|---|---|---|
| ✨ Aprimorar, Deep | ~1,3–2,3k | ~0,5–1,5k | medido ≈2,2k com histórico longo; contexto da conversa limitado por `maxContextChars` (padrão 4.000) |
| ✨ Aprimorar, Quick | ~0,46k | ~0,5–1,5k | sem contexto |
| Auto-plano (padrão `smart`, Quick, só plano) | ~0,35k | ~0,15–0,3k | só prompts substanciais, nunca confirmações, nunca com plano em andamento |
| `## Task Management` no seu prompt | +~250 | n/a | fica no histórico até a compactação |
| `todo_write` pelo modelo | n/a | ~25 por task por chamada | a tool substitui a lista inteira; o plugin pede atualizações em lote |

Controles embutidos (todos no `cordis.patch.yml`): o **menor esforço de raciocínio** que o modelo oferece, **teto de saída** (`maxOutputTokens` 4096, `autoPlanMaxOutputTokens` 1536), chamadas de auto-plano só de plano (sem reescrever o prompt), uma chamada por vez por sessão, limite de 30/hora e cancelamento que realmente para a chamada ao LLM. Chamadas do auto-plano que **não produzem tasks** são descartadas e grátis: não entram no contador `⚡` nem consomem o cooldown de 5 s ou o limite de 30/hora. O header do painel mostra `⚡` com os tokens dessas chamadas (reportados pelo provedor). **Essas chamadas não entram no medidor de tokens da sessão do DSH**, que só lê o uso de `assistant/message`; use o contador `⚡`. Com `autoPlan: off` os planos em background ficam desligados.

## Comparação: vs Zoo Code / Roo Code

| Aspecto | Zoo/Roo Code | Este Plugin |
|--------|--------------|-------------|
| Gatilho da lista | IA decide / pedido manual | **Todo prompt** (toggle ligado) ou clique no ✨ |
| Rastreamento de status | Gerenciado pela IA, diálogos de aprovação | **Tempo real** via fold de `todo_write` + eventos `todo/write` |
| Formato da task | Plano `{content, status}` | **Ponderada** (1–5) + **estimativa de tempo** + **dependências** |
| Progresso | Contagem de tasks | **Ponderado por complexidade** |
| Dependências | Nenhuma | Grafo `dependsOn` com esmaecimento de tasks bloqueadas |
| Tratamento de erros | Nenhum | **Tasks de Debug auto-injetadas** em falhas de tool/agente |
| Re-planejamento | IA substitui a lista | **Merge** — tasks novas acumulam; só o modelo ou o Limpar explícito removem |
| Escopo | Chat único | **Isolamento estrito por sessão** |
| Persistência | Só na sessão | **JSON durável** — sobrevive a reinícios (retenção de 7 dias) |
| Exportação | Nenhuma | Logs de auditoria em **Markdown + JSON** |
| Posição da UI | Embutida no chat | 5 posições, segue o tema, recolhível |
| Aprimoramento de prompt | Expansão genérica | **Ancorado em contexto**, system prompt de 15 regras, preservação de erros |
| LLM | Config de provider separada | **Modelo atual da sessão** |

---

## Arquitetura

```
enhance-prompt/
├── index.js              # Host: comando + rotas web + streaming LLM + listeners de eventos + auto-plano + persistência
├── client.js             # Client: card do composer + painel Task Plan (React, tokens de tema)
├── package.json          # Manifesto do bundle (dsh.bundle + dsh.client)
├── cordis.patch.yml      # Registro do plugin
├── market-index.json     # Índice do Plugin Market (formato 1)
├── README.md             # Docs em inglês
├── README.pt.md          # Docs em português (este arquivo)
├── CHANGELOG.md          # Histórico de versões
├── PUBLISHING.md         # Guia de publicação npm + market
├── LICENSE               # MIT
├── icon.svg              # Ícone do plugin
├── test/
│   └── host.test.mjs     # Testes do Host contra um contexto Cordis simulado (node --test)
├── locale/
│   ├── en.json           # Metadados em inglês + strings ui.* servidas
│   └── pt.json           # Metadados em português + strings ui.* servidas
└── docs/
    ├── DETAIL.md         # Página de detalhe no Plugin Manager
    └── TECHNICAL.md      # Mergulho técnico (PT) — arquitetura, fluxos, docs do DSH usadas
```

### Host (`index.js`)

- Comando de barra `/enhance` (`ctx.commands`)
- Rotas web: `POST`/`GET`/`PATCH`/`DELETE /plugin/enhance-prompt` (`ctx.webServer`)
- `enhanceText()` — sanitização, rate limiting, resolução de modelo, construção de contexto, chamada LLM em stream, parse de `<task_list>` com fallback gracioso
- Listeners de eventos (`ctx.on`):
  - `session/event` → `tool/call` (espelho de todo_write + detecção de falhas), `todo/write` (snapshot autoritativo), `user/message` (auto-plano)
  - `agent/error` → injeção automática de task de Debug
- Estado durável: Maps `todoState` + `taskPlanPrefs`, persistência JSON atômica no diretório do profile (gravação imediata para todo/write e planos, debounce para o resto, merge ao salvar entre instâncias)

### Client (`client.js`)

- Slot `conversation.input.right` — o card do composer (D/Q, ✨, toggle do Task Plan)
- Slot `conversation.composer.dock` — o painel Task Plan (row full-width abaixo das infos do composer, largura medida ao vivo do card de input via ResizeObserver; layouts laterais usam portal para `document.body`)
- Identidade de sessão via hook `inject: sessionId => props` do slot
- Strings de UI dinâmicas: um `GET ?ui=1` por mount lê as chaves `ui.*` servidas nas respostas da rota (pt para idiomas `pt*` do navigator, en nos demais); falhas mantêm as strings embutidas
- Todo o estilo via tokens de tema do DSH (`--dsw-alias-*`) + `color-mix()`

---

## Solução de problemas

| Problema | Solução |
|---------|----------|
| Botão não aparece | Atualize a página (Ctrl+R); confira se o plugin está habilitado em Configurações → Plugins |
| "No LLM provider/model configured" | Selecione um modelo no seletor do composer |
| "No active session found" | Abra um workspace/sessão antes |
| "Rate limited" | Aguarde 3 s após o último aprimoramento manual *bem-sucedido* (limite global; auto-planos não sofrem rate limit). Aparece como mensagem de erro, HTTP 500 |
| "An enhancement is already running for this session" | Um aprimoramento manual por sessão por vez; cancele o atual (✨ de novo) ou aguarde |
| "Resposta cortada pelo limite de saída" (aviso vermelho após o ✨) | A resposta atingiu `maxOutputTokens`; aumente (o `<task_list>` pendurado já é removido do seu prompt). O aviso **persiste até a próxima chamada do ✨** — é um warning, não a bolha de erro de 5 s |
| Auto-planos gastam muitos tokens | Use `autoPlan: off`, ou `autoPlanModel` com um modelo mais barato; confira o contador `⚡` no header do painel |
| ✨ pede confirmação sobre referências | Os chips `@` do editor viram texto simples quando o prompt aprimorado substitui o rascunho |
| Painel fica em `PLAN` após um auto-plano | Esperado até o modelo chamar `todo_write` pela primeira vez: ele recebe as instruções como contexto dinâmico, mas pode escolher não rastrear um pedido trivial |
| Modo Deep ignora a conversa | Veja no log do host `deriveMessages()/snapshotEvents() unavailable`; a resposta do enhance informa `context.messages` |
| "LLM request timed out" | O modelo levou >2 min — tente o modo Quick ou um modelo mais rápido |
| Painel mostra plano de outra sessão | Não deveria acontecer (isolamento estrito) — atualize a página |
| Painel congelado num progresso antigo (ex.: `PLAN 0/6` com tarefas já concluídas) | O painel não conseguiu falar com o Host. Abra o console do navegador (F12): o plugin registra `[enhance-prompt] Task Plan poll failed: HTTP <status> <corpo>` / a rejeição / `malformed body` a cada poll que falha e mantém o último estado até o Host recuperar; o log do host traz o `[enhance-prompt] Task Plan GET failed …` correspondente, com stack |
| Botões do header cortados no painel lateral (versões antigas) | Corrigido: o header quebra linha nos layouts laterais. Numa build antiga, resete a posição pelo console: `localStorage.removeItem('dsh-enhance-prompt-task-layout')` e aperte F5 |
| Painel flutuante com tamanho errado / quero o padrão de volta | Duplo clique em qualquer alça de redimensionamento (canto ou borda), ou rode `localStorage.removeItem('dsh-enhance-prompt-task-size')` e aperte F5. O tamanho é sempre limitado ao viewport, então o painel nunca sai da tela |
| Tasks perdidas após reinício | Confira se `<profile>/enhance-prompt-state.json` existe e é gravável |
| Mudanças no Host não aplicam | Módulos do Host ficam em cache — reinicie o app (mudanças no client só precisam de F5) |
| "cannot get required service" | Reinstale o plugin (Remover → Adicionar plugin) |

## Desenvolvimento

```bash
git clone https://github.com/diegosouzacdv/dsh-enhance-prompt.git
# DSH → Configurações → Plugins → Adicionar plugin → selecione o diretório

# Após editar index.js (Host): reinicie o app (cache ESM)
# Após editar client.js (Client): F5

# Suíte completa: unitários de host/client + todas as suítes de sistema (sem DSH)
npm test
# As duas grandes suítes geradas isoladas (enhance + taskplan)
npm run test:system
# Cobertura das suítes unit/persistence/http (index.js e client.js em 100%); as duas grandes suítes geradas rodam no npm test, não aqui
npm run coverage
```

O CI (`.github/workflows/ci.yml`) roda `npm test` e `npm run coverage` em Node 24 para pushes, pull requests e execução manual.

## Publicação

Veja [PUBLISHING.md](PUBLISHING.md). Faça o bump com `npm version` (que commita e cria a tag), adicione a seção `## [x.y.z]` no CHANGELOG e rode `npm run release`. O `prepublishOnly` roda `npm run coverage` e `scripts/release-guard.cjs`, que recusa branch protegida, working tree suja ou versão sem heading no CHANGELOG; o release faz `git push --follow-tags`.

## Licença

[MIT](LICENSE) © 2026 Diego Souza
