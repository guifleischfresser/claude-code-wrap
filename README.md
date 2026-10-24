# claude-code-wrap

Interface web **local** de chat para o [Claude Code CLI](https://docs.anthropic.com/claude-code),
organizada por pasta. Cada projeto é uma pasta do disco, e dentro dela ficam as tarefas
(conversas). As respostas aparecem em tempo real, com markdown, código colorido, diffs das
edições e saída dos comandos. Pedidos de permissão e perguntas do Claude viram botões no chat.

![Chat com edição e diff](docs/screenshots/11-edit-diff-code.png)

Mais capturas (feitas com o Claude Code real) em [`docs/screenshots/`](docs/screenshots/): pedido de permissão, pergunta do Claude, configurações da pasta, tema claro.

## Requisitos

- **Node.js 20 ou mais novo**
- **Claude Code CLI** instalado e logado (`claude` no terminal precisa funcionar)

## Instalar

```bash
git clone https://github.com/guifleischfresser/claude-code-wrap.git
cd claude-code-wrap
npm install
```

Não há dependências nativas nem etapa de build.

## Rodar

```bash
npm start
```

O servidor sobe em `http://127.0.0.1:3789` e o navegador abre sozinho. Se a porta estiver
ocupada, ele tenta a próxima.

| Opção | Efeito |
| --- | --- |
| `--no-open` ou `NO_OPEN=1` | não abre o navegador |
| `--port 4000` ou `CCW_PORT=4000` | muda a porta |
| `CCW_DATA_DIR=/caminho` | muda onde o histórico é salvo (padrão `~/.claude-code-wrap/`) |
| `CLAUDE_BIN=/caminho/claude` | usa outro binário do Claude Code (também dá para configurar no ⚙ da barra lateral) |

## Uso

1. **+ pasta**: cole o caminho absoluto do projeto (ex.: `C:\projetos\app` ou `/home/voce/app`).
2. **+ tarefa**: cria uma conversa nessa pasta.
3. Escreva e tecle **Enter** (Shift+Enter quebra linha). **■ Parar** interrompe a execução.

Cada tarefa guarda o `session_id` do Claude Code, então as próximas mensagens continuam a
mesma conversa (`--resume`). Para renomear uma tarefa, clique no título. Recarregar a página
mantém o histórico e reconecta a execuções em andamento.
Remover uma pasta da lista **não apaga nenhum arquivo** do projeto.

## Modos de permissão

Cada pasta tem sua configuração (⚙ ao lado do nome):

| Modo | Comportamento |
| --- | --- |
| **auto** (padrão) | o Claude Code aprova sozinho o que é seguro e pergunta o resto |
| **acceptEdits** | aceita edições de arquivos e pergunta antes de comandos |
| **manual** | pergunta antes de cada ferramenta |
| **plan** | só planeja e não altera nada |

### ⚠️ Bypass total

A opção **“Bypass total (--dangerously-skip-permissions)”** vem **desligada**. Ligada, o Claude
pode executar qualquer comando e alterar ou apagar qualquer arquivo **sem perguntar**. Use só
em pastas isoladas e descartáveis (um container ou uma cópia do projeto, por exemplo).
Quando ela está ativa, a pasta mostra um selo vermelho `BYPASS`.

## Como funcionam as permissões e perguntas no chat

O app nunca deixa o Claude esperando num terminal invisível:

1. Cada mensagem roda `claude -p --output-format stream-json …`, com o prompt enviado pelo
   stdin, e acrescenta `--permission-prompt-tool mcp__ccw__approve` e um `--mcp-config` temporário.
2. Esse config registra um pequeno servidor MCP do próprio app (`bin/permission-mcp.js`).
   Quando o Claude Code precisa de autorização, ou quer fazer uma pergunta com
   `AskUserQuestion`, ele chama essa ferramenta.
3. O servidor MCP repassa o pedido ao app local, autenticado por um token aleatório criado
   para cada execução, e espera.
4. No chat aparece um cartão com **Sim / Não** e um campo de texto livre. Para perguntas,
   aparecem as opções e um campo “Outra resposta”.
5. A resposta volta ao Claude Code. Se você clicar em **Parar**, os pedidos pendentes são negados.

Os seus servidores MCP continuam funcionando: o app só adiciona o dele.

## Privacidade

- Nada sai da sua máquina além do que o próprio Claude Code já envia.
- Sem telemetria e sem CDN. `marked`, `highlight.js`, `DOMPurify` e as fontes estão em
  `public/vendor/`.
- O servidor escuta só em `127.0.0.1`, confere o cabeçalho `Host` (proteção contra DNS
  rebinding) e a `Origin`, e exige um token aleatório gerado a cada execução.
- A página usa CSP restrita (`default-src 'self'`), e todo markdown vindo do Claude é sanitizado.
- O histórico fica em JSON local (`~/.claude-code-wrap/`), gravado de forma atômica.

## Windows

- Funciona no **PowerShell 5.1** e no `cmd`. O app acha `claude.cmd` ou `claude.exe` pelo `PATH`.
- Se o PowerShell bloquear `npm` com erro de *execution policy*, rode uma vez:
  ```powershell
  Set-ExecutionPolicy -Scope CurrentUser RemoteSigned
  ```
  Outra saída é usar `npm.cmd start`.
- Caminhos com espaço funcionam. Ao colar o caminho, as aspas em volta são removidas.

## Desenvolvimento

```bash
npm run lint   # ESLint 9 (flat config)
npm test       # node --test, usa um Claude falso (test/fixtures/fake-claude.js)
```

O CI (GitHub Actions) roda lint e testes em Ubuntu, macOS e Windows.

## Limitações conhecidas (v0.1)

- Uma execução por tarefa de cada vez. Várias tarefas podem rodar em paralelo.
- Ainda não há envio de imagens nem anexos.
- Resultados de ferramentas muito longos são truncados no histórico (30 mil caracteres).
- O texto mostrado durante o streaming vem dos deltas parciais. A versão final substitui
  esse texto quando a mensagem completa chega.
- No Windows, se o `claude.cmd` estiver num caminho com `%`, a execução pode falhar
  (limitação do `cmd.exe`).
- Não há autenticação além do token local. Não exponha a porta em rede.
