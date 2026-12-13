# PONTUSCA na Vercel

O PONTUSCA nasceu pra rodar num servidor só (Nest + SQLite + WebSocket). Na Vercel não existe servidor ligado o tempo todo: cada pedido cai numa **função**, que pode ser um processo diferente do pedido anterior, e não há WebSocket nem disco. Este documento explica o que muda nesse modo e por quê.

O modo de servidor comum (`npm run dev`, Docker, Fly) **continua igual**. Quem decide é o ambiente:

| Sinal | Significa | O que liga |
|---|---|---|
| `DATABASE_URL` começa com `postgres` | vários processos no mesmo banco | cache conferido por versão, fila por jogo no banco, avisos pela tabela `LiveTick` |
| variável `VERCEL` presente | função, sem relógio de fundo | robô do sandbox "de carona", sem log em arquivo |
| front buildado com `VITE_LIVE=poll` | sem WebSocket | tempo real por consulta a `/api/live` |

As duas primeiras checagens estão em `api/src/common/env.ts` (`multi()` e `serverless()`).

## Publicar

A cada push na `main` a Vercel roda `npm run build:vercel` (definido no `vercel.json`). O script `scripts/build-vercel.mjs`:

1. gera a versão Postgres do `schema.prisma` (só troca o provider; o arquivo do repo segue sendo o de SQLite) e o cliente do Prisma;
2. em produção, aplica o schema (`prisma db push`) e roda o seed;
3. builda o front com `VITE_LIVE=poll`;
4. compila a API (`nest build`) e junta tudo num arquivo com o esbuild;
5. monta `.vercel/output`: front estático + uma função (`/api/*`).

Pela sua máquina (sem esperar o push): `npm run build:vercel` e depois `npx vercel deploy --prebuilt --prod`. Com `DATABASE_URL` de Postgres no ambiente o script também atualiza o banco; sem ela, só empacota.

### Variáveis (na Vercel, nunca no repositório)

| Variável | Pra quê |
|---|---|
| `DATABASE_URL` | Postgres com pooler (o Neon cria) |
| `DATABASE_URL_UNPOOLED` | conexão direta, usada só pelo `db push` no build |
| `JWT_SECRET` | assinatura do login |
| `ADMIN_EMAIL`, `ADMIN_PASSWORD` | primeiro admin, criado pelo seed se não houver nenhum |
| `SANDBOX_AUTOSTART` | `1` = o sandbox se gera e joga sozinho quando alguém abre `/?sandbox=1` |
| `FUNCTION_REGION` | região da função, a mesma do banco (sem ela: `gru1`, São Paulo) |

## O que muda por dentro

### Tempo real por consulta

O navegador pergunta `GET /api/live?since=<cursor>&rooms=feed,match:<id>` a cada ~2 s (torcida) ou ~1,2 s (mesa e painel) e recebe os **mesmos eventos** que viriam pelo socket (`tick`, `summary`, `feed:changed`...). Sem novidade há um tempo, pergunta menos; com a aba escondida, para. No front isso é um detalhe de `web/src/lib/socket.ts`: os componentes usam `useRooms`/`useSocketEvent` sem saber qual é o transporte.

No servidor, tudo que o `LiveBus` publica vai pra uma fila numerada (`api/src/live/outbox.ts`): em memória com um processo, na tabela `LiveTick` com vários. Uma trava do Postgres põe as gravações em fila pra numeração nunca ter um aviso "aparecendo no meio". A mesma pergunta (mesmo cursor, mesmas salas) fica 1 s no cache da borda, então muita gente sincronizada vira pouca chamada à função.

Os pedidos públicos levam `?v=<cursor>`: o servidor nunca responde feed, jogo ou classificação mais velhos do que o último aviso que aquele aparelho já recebeu.

### Um jogo, vários processos

- **Cache**: o estado de cada jogo em memória só vale se `Match.rev` não mudou (uma consulta leve por jogo por pedido).
- **Fila por jogo**: dois lances do mesmo jogo nunca rodam juntos, mesmo em processos diferentes (`pg_advisory_xact_lock`). O lance e o resumo do jogo são gravados na mesma transação.
- **Feed e classificação**: montados a partir da coluna `Match.summary` e guardados por 1–2 s.
- **Audiência**: sem socket pra contar, o navegador avisa o que está na tela (`POST /api/public/watch`) e isso vira uma linha na tabela `Presence`, que vence sozinha.

### Robô do sandbox

Sem relógio de fundo, o estado do robô (ligado, velocidade) fica na tabela `Setting` e ele anda **de carona**: cada consulta ao vivo de uma sala de sandbox mantém um laço curto rodando depois da resposta, e uma marca no banco garante que só um processo dá cada passo. Ninguém olhando = robô parado, sem custo. O "quanto dura cada período" sai do id do jogo, não de um sorteio em memória, pra qualquer processo continuar de onde o outro parou.

## Limites deste modo

- O atraso típico de um lance até a torcida é de 1–3 s (no socket é instantâneo).
- Cada aba aberta faz uma chamada a cada poucos segundos. Pra um torneio grande de verdade, o servidor comum com WebSocket (Fly) é mais barato e mais rápido; a Vercel serve bem pra demonstração e eventos pequenos.
- Postgres com vários servidores comuns (sem ser a Vercel) funciona pra jogos e avisos, mas o robô do sandbox usaria um relógio por processo: não é um arranjo previsto.
