# Arquitetura (v0.1)

```
navegador ──HTTP/SSE──▶ src/server.js ──▶ src/runner.js ──spawn──▶ claude -p (stream-json)
                              ▲                                     │
                              │  POST /api/internal/permission      │ stdio MCP
                              └────────── bin/permission-mcp.js ◀───┘
```

| Arquivo | Papel |
| --- | --- |
| `bin/ccw.js` | ponto de entrada (`npm start`): porta, abertura do navegador, encerramento |
| `src/server.js` | HTTP em `node:http`: segurança (Host/Origin/token/CSP), API REST, SSE e estáticos |
| `src/runner.js` | uma execução por tarefa: spawn, parse NDJSON, `session_id`, Parar, permissões |
| `src/store.js` | JSON em `~/.claude-code-wrap/` (`state.json` + `tasks/<id>.json`), escrita atômica |
| `src/claude-args.js` | montagem dos argumentos por modo de permissão |
| `src/which.js` | busca do binário no PATH/PATHEXT, sem shell |
| `src/proc.js` | spawn (.cmd com `shell: true` e argumentos citados) e kill da árvore de processos |
| `src/ndjson.js` | parser de linhas tolerante |
| `bin/permission-mcp.js` | servidor MCP JSON-RPC escrito à mão, com a ferramenta `approve` |
| `public/` | frontend sem build (`app.js`, `render.js`, `diff.js`, `styles.css`) e libs em `vendor/` |

## Eventos no SSE `/api/tasks/:id/stream`

- `snapshot`: histórico completo, se a tarefa está rodando e o texto parcial atual.
  É enviado a cada conexão, inclusive em reconexões.
- Entradas persistidas: `user`, `run_start`, `event` (evento do Claude Code), `permission`,
  `notice`, `error`, `run_end`.
- Transitórios: `partial` (delta de texto), `partial_reset`, `permission_update`, `status`, `deleted`.

## Long-poll das permissões

O MCP envia `{ runId, requestId, tool_name, input, tool_use_id }` com o cabeçalho
`x-ccw-run-token`. O servidor segura a requisição por até 25 s e responde `{ decision }` ou
`{ status: "pending" }`. No segundo caso, o MCP repete o pedido com o mesmo `requestId`.
