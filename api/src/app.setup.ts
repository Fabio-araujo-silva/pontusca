// Monta o app Nest do mesmo jeito nos dois modos: servidor comum (main.ts, com
// porta e WebSocket) e função da Vercel (vercel.ts, um pedido HTTP por vez).
import { CallHandler, ExecutionContext, Injectable, NestInterceptor } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import compression from 'compression';
import helmet from 'helmet';
import { mergeMap } from 'rxjs';
import { AppModule } from './app.module';
import { AllExceptionsFilter, requestLog } from './common/http-log';
import { FileLogger, reqStore } from './common/log';

/**
 * Segura a resposta até os avisos ao vivo desta requisição estarem gravados no
 * banco (com vários processos eles vão pra tabela LiveTick). Na Vercel a função
 * congela assim que responde: sem isso o aviso podia ficar pela metade.
 */
@Injectable()
export class PendingInterceptor implements NestInterceptor {
  intercept(_ctx: ExecutionContext, next: CallHandler) {
    return next.handle().pipe(
      mergeMap(async (value) => {
        const pending = reqStore.getStore()?.pending;
        if (pending?.length) await Promise.all(pending);
        return value;
      }),
    );
  }
}

export async function createApp() {
  const logger = new FileLogger();
  logger.setLogLevels(['log', 'warn', 'error']);
  const app = await NestFactory.create<NestExpressApplication>(AppModule, { logger });
  app.use(requestLog);
  app.useGlobalFilters(new AllExceptionsFilter());
  app.useGlobalInterceptors(new PendingInterceptor());
  app.set('trust proxy', 1);
  app.use(helmet({ contentSecurityPolicy: false, crossOriginEmbedderPolicy: false }));
  app.use(compression());
  app.useBodyParser('json', { limit: '1mb' });
  app.enableCors({ origin: (process.env.WEB_ORIGIN ?? 'http://localhost:5173').split(','), credentials: true, exposedHeaders: ['x-request-id'] });
  return app;
}
