import { Global, Injectable, Module, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import { multi } from '../common/env';

/**
 * Postgres: cada processo (função) tem o próprio conjunto de conexões. O limite
 * fica explícito porque cada jogo travado segura uma conexão só pra trava
 * (LiveService.dbLock) e precisa sobrar pro trabalho em si.
 */
function pgUrl(raw: string) {
  try {
    const u = new URL(raw);
    if (!u.searchParams.has('connection_limit')) u.searchParams.set('connection_limit', '10');
    if (!u.searchParams.has('pool_timeout')) u.searchParams.set('pool_timeout', '20');
    return u.toString();
  } catch {
    return raw;
  }
}

@Injectable()
export class PrismaService extends PrismaClient implements OnModuleInit, OnModuleDestroy {
  constructor() {
    super(multi() ? { datasources: { db: { url: pgUrl(process.env.DATABASE_URL!) } } } : {});
  }

  async onModuleInit() {
    // Postgres: conecta na primeira consulta (função fria sobe mais rápido) e não tem PRAGMA
    if (multi()) return;
    await this.$connect();
    // WAL: leituras do feed não bloqueiam as escritas dos mesários
    await this.$queryRawUnsafe('PRAGMA journal_mode = WAL;');
    await this.$queryRawUnsafe('PRAGMA synchronous = NORMAL;');
    await this.$queryRawUnsafe('PRAGMA busy_timeout = 5000;');
  }
  async onModuleDestroy() {
    await this.$disconnect();
  }
}

@Global()
@Module({ providers: [PrismaService], exports: [PrismaService] })
export class PrismaModule {}
