// Onde o servidor está rodando. São funções (e não constantes) porque o .env
// local só é carregado depois dos imports.

/**
 * Postgres = pode haver VÁRIOS processos no mesmo banco (funções da Vercel).
 * Aí o cache ao vivo de cada processo só vale se o jogo não mudou (Match.rev),
 * a fila por jogo vira trava no banco e os avisos passam pela tabela LiveTick.
 * SQLite = um processo só, tudo em memória como sempre.
 */
export const multi = () => /^postgres(ql)?:/i.test(process.env.DATABASE_URL ?? '');

/**
 * Busca por texto sem diferenciar maiúsculas. No SQLite o `contains` já é assim;
 * no Postgres precisa pedir. Uso: `{ contains: q, ...anyCase() }`.
 */
export const anyCase = (): object => (multi() ? { mode: 'insensitive' } : {});

/** Função da Vercel: sem relógio de fundo, sem WebSocket e sem disco pra gravar. */
export const serverless = () => !!process.env.VERCEL;

/**
 * Segura a função viva até a promessa terminar (trabalho que continua depois da
 * resposta). Fora da Vercel o processo não dorme: só evita rejeição solta.
 */
export function waitUntil(p: Promise<unknown>) {
  const ctx = (globalThis as Record<symbol, any>)[Symbol.for('@vercel/request-context')]?.get?.();
  const safe = p.catch(() => undefined);
  if (typeof ctx?.waitUntil === 'function') ctx.waitUntil(safe);
}

export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
