// Entrada da função da Vercel: o mesmo app Nest, sem abrir porta. A Vercel
// entrega cada pedido HTTP de /api/* aqui; o app é montado uma vez por processo
// e reaproveitado enquanto a função estiver quente. O front é servido como
// arquivo estático pela própria Vercel (ver scripts/build-vercel.mjs).
//
// Sem WebSocket e sem relógio de fundo: quem acompanha consulta /api/live e o
// simulador do sandbox anda de carona nessas consultas (ver docs/vercel.md).
import type { IncomingMessage, ServerResponse } from 'http';
import { createApp } from './app.setup';
import { log } from './common/log';

process.on('unhandledRejection', (err) => log.error('process.unhandled_rejection', { err }));

type Handler = (req: IncomingMessage, res: ServerResponse) => void;
let ready: Promise<Handler> | null = null;

async function boot(): Promise<Handler> {
  const t0 = Date.now();
  const app = await createApp();
  await app.init();
  log.info('boot', { ms: Date.now() - t0, node: process.version, env: 'vercel', region: process.env.VERCEL_REGION });
  return app.getHttpAdapter().getInstance();
}

async function handler(req: IncomingMessage, res: ServerResponse) {
  let h: Handler;
  try {
    h = await (ready ??= boot());
  } catch (err) {
    ready = null; // tenta subir de novo no próximo pedido
    log.fatal('boot.failed', { err });
    res.statusCode = 500;
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.end(JSON.stringify({ statusCode: 500, message: 'Servidor indisponível no momento. Tente de novo em instantes.' }));
    return;
  }
  h(req, res);
}

export = handler;
