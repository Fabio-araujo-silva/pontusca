// Avisos ao vivo pra quem acompanha por CONSULTA periódica (sem WebSocket).
//
// Tudo que o LiveBus publica (placar novo, feed mudou, classificação, catálogo,
// escala) entra numa fila numerada. O navegador pergunta "o que saiu depois do
// nº X?" (GET /api/live?since=X&rooms=...) e recebe os mesmos eventos que
// receberia pelo socket (`tick`, `summary`, `feed:changed`...).
//
// - Um processo só (SQLite): a fila mora em memória.
// - Vários processos (Postgres/Vercel): a fila é a tabela LiveTick. Cada processo
//   mantém uma cópia recente em memória, atualizada no máximo a cada SYNC_MS,
//   então mil torcedores perguntando = poucas consultas ao banco.
import { Controller, Get, Injectable, OnModuleInit, Query, Res } from '@nestjs/common';
import type { Response } from 'express';
import { multi, serverless, waitUntil } from '../common/env';
import { log, reqStore } from '../common/log';
import { json } from '../common/util';
import { PrismaService } from '../prisma/prisma.service';
import type { Highlight, MatchSummary } from '../shared/types';
import { LiveBus } from './live.service';

type Kind = 'summary' | 'feed' | 'standings' | 'catalog' | 'staff';
type Env = 'real' | 'sandbox' | 'all';

export interface Msg {
  id: number;
  kind: Kind;
  env: Env;
  matchId: string | null;
  data: any;
  at: number;
}

export interface LiveEvent {
  e: string; // nome do evento, igual ao do socket
  p: unknown;
}

export const ROOM = /^(feed|feed:sandbox|ops|ops:sandbox|mesa|match:[a-z0-9]{10,40})$/;

const SYNC_MS = 250; // intervalo mínimo entre leituras do banco por processo
const KEEP_MS = 120_000; // quanto tempo um aviso fica disponível
const KEEP_MAX = 4000;
const PRUNE_MS = 30_000;
const ORDER_LOCK = 7_262_001; // trava do Postgres que põe as gravações em fila (ver publish)

/** Só os campos que mudam num lance (~metade do resumo): o resto o card já tem do feed. */
export function leanTick(summary: MatchSummary, highlight: Highlight | null) {
  const { nextActions: _n, suggestEnd: _s, ...live } = summary.live;
  const { id, tournamentId, seq, status, score, winner, wo, manual, lastEvent, updatedAt, isSandbox } = summary;
  return { t: { id, tournamentId, seq, status, score, live, winner, wo, manual, lastEvent, updatedAt, isSandbox }, h: highlight };
}

/** O que cada sala recebe de um aviso (mesmas regras do gateway do socket). */
export function eventsFor(m: Msg, rooms: Set<string>): LiveEvent[] {
  const sb = m.env === 'sandbox';
  const feed = rooms.has(sb ? 'feed:sandbox' : 'feed');
  const ops = rooms.has(sb ? 'ops:sandbox' : 'ops');
  const anyFeed = rooms.has('feed') || rooms.has('feed:sandbox') || rooms.has('ops') || rooms.has('ops:sandbox');
  const out: LiveEvent[] = [];
  switch (m.kind) {
    case 'summary':
      if (ops || rooms.has(`match:${m.matchId}`)) out.push({ e: 'summary', p: { summary: m.data.summary, highlight: m.data.highlight ?? null } });
      if (feed) out.push({ e: 'tick', p: leanTick(m.data.summary, m.data.highlight ?? null) });
      break;
    case 'feed':
      if (feed || ops) out.push({ e: 'feed:changed', p: m.data });
      break;
    case 'standings':
      if (anyFeed) out.push({ e: 'standings:changed', p: m.data });
      break;
    case 'catalog':
      if (anyFeed || rooms.has('mesa')) out.push({ e: 'catalog:changed', p: {} });
      break;
    case 'staff':
      if (rooms.has('mesa') || rooms.has(`match:${m.matchId}`)) out.push({ e: 'staff:changed', p: m.data });
      break;
  }
  return out;
}

@Injectable()
export class Outbox implements OnModuleInit {
  // um processo só: a numeração recomeça a cada subida, então o cursor leva a "época"
  private epoch = multi() ? 'pg' : Date.now().toString(36);
  private ring: Msg[] = [];
  private last = 0; // maior id conhecido
  private floor = 0; // ids <= floor já saíram do anel: quem está mais atrás recomeça
  private started = false;
  private syncing: Promise<void> | null = null;
  private syncedAt = 0;
  private prunedAt = 0;
  private inflight = new Set<Promise<unknown>>();

  constructor(
    private prisma: PrismaService,
    private bus: LiveBus,
  ) {}

  onModuleInit() {
    this.bus.on('summary', (summary: MatchSummary, highlight: Highlight | null) => this.publish('summary', summary.isSandbox ? 'sandbox' : 'real', summary.id, { summary, highlight }));
    this.bus.on('feed', (p: { tournamentId: string; isSandbox: boolean }) => this.publish('feed', p.isSandbox ? 'sandbox' : 'real', null, p));
    this.bus.on('standings', (tournamentId: string) => this.publish('standings', 'all', null, { tournamentId }));
    this.bus.on('catalog', () => this.publish('catalog', 'all', null, {}));
    this.bus.on('staff', (matchId: string) => this.publish('staff', 'all', matchId, { matchId }));
  }

  private publish(kind: Kind, env: Env, matchId: string | null, data: unknown) {
    if (!multi()) {
      this.push({ id: ++this.last, kind, env, matchId, data, at: Date.now() });
      return;
    }
    // A trava põe as gravações em fila: a numeração sai na ordem em que cada uma
    // fica visível. Sem ela, quem lê poderia pular um aviso gravado "por baixo".
    const p = this.prisma
      .$transaction([this.prisma.$executeRaw`SELECT pg_advisory_xact_lock(${ORDER_LOCK})`, this.prisma.liveTick.create({ data: { kind, env, matchId, payload: JSON.stringify(data) }, select: { id: true } })])
      .catch((err) => log.error('live.outbox_write', { kind, matchId, err }));
    this.inflight.add(p);
    void p.finally(() => this.inflight.delete(p));
    // a resposta só sai depois de o aviso estar gravado (na Vercel a função congela ao responder)
    const ctx = reqStore.getStore();
    if (ctx) (ctx.pending ??= []).push(p);
    waitUntil(p);
  }

  /** Espera os avisos em gravação (quem publica fora de uma requisição: simulador). */
  async idle() {
    while (this.inflight.size) await Promise.all([...this.inflight]);
  }

  private push(m: Msg) {
    this.ring.push(m);
    const limit = Date.now() - KEEP_MS;
    let drop = Math.max(0, this.ring.length - KEEP_MAX);
    while (drop < this.ring.length - 1 && this.ring[drop].at < limit) drop++;
    if (drop) {
      this.floor = this.ring[drop - 1].id;
      this.ring.splice(0, drop);
    }
  }

  /** Traz do banco o que os outros processos publicaram. `force` ignora o intervalo mínimo. */
  private sync(force = false): Promise<void> {
    if (!multi()) return Promise.resolve();
    if (this.syncing) return this.syncing;
    if (!force && Date.now() - this.syncedAt < SYNC_MS) return Promise.resolve();
    this.syncing = this.pull().finally(() => {
      this.syncedAt = Date.now();
      this.syncing = null;
    });
    return this.syncing;
  }

  private async pull() {
    const add = (rows: { id: number; kind: string; env: string; matchId: string | null; payload: string; createdAt: Date }[]) => {
      for (const r of rows) {
        this.push({ id: r.id, kind: r.kind as Kind, env: r.env as Env, matchId: r.matchId, data: json(r.payload, {}), at: r.createdAt.getTime() });
        this.last = r.id;
      }
    };
    if (!this.started) {
      // processo novo: carrega os avisos do último meio minuto, pra quem já vinha
      // acompanhando por outro processo continuar de onde parou (sem recomeçar)
      const recent = (await this.prisma.liveTick.findMany({ where: { createdAt: { gt: new Date(Date.now() - 30_000) } }, orderBy: { id: 'desc' }, take: 1500 })).reverse();
      if (recent.length) {
        this.last = this.floor = recent[0].id - 1;
        add(recent);
      } else {
        const top = await this.prisma.liveTick.aggregate({ _max: { id: true } });
        this.last = this.floor = top._max.id ?? 0;
      }
      this.started = true;
    } else {
      add(await this.prisma.liveTick.findMany({ where: { id: { gt: this.last } }, orderBy: { id: 'asc' }, take: 1000 }));
    }
    if (Date.now() - this.prunedAt > PRUNE_MS) {
      this.prunedAt = Date.now();
      const p = this.prisma.liveTick.deleteMany({ where: { createdAt: { lt: new Date(Date.now() - KEEP_MS - 60_000) } } }).catch(() => undefined);
      waitUntil(p);
    }
  }

  cursor() {
    return `${this.epoch}-${this.last}`;
  }

  /**
   * O navegador manda, ao pedir feed/jogo/classificação, o último aviso que recebeu
   * (`v`): quem responde nunca pode estar "atrás" do que o torcedor já sabe.
   * Devolve `need` (o nº pedido; 0 = tanto faz) e `mark` (até onde este processo
   * já viu, depois de se atualizar se precisou). Resposta guardada com marca >= need serve.
   */
  async seen(v?: string): Promise<{ need: number; mark: number }> {
    if (!multi()) return { need: 0, mark: this.last };
    const n = this.parse(v);
    if (!this.started || (n != null && n > this.last)) await this.sync(true);
    return { need: n != null && n <= this.last ? n : 0, mark: this.last };
  }

  private parse(cursor?: string): number | null {
    if (!cursor) return null;
    const i = cursor.lastIndexOf('-');
    if (i < 1 || cursor.slice(0, i) !== this.epoch) return null;
    const n = Number(cursor.slice(i + 1));
    return Number.isSafeInteger(n) && n >= 0 ? n : null;
  }

  /** Eventos depois de `since` pras salas pedidas. `reset` = ficou pra trás: recarregue tudo. */
  async read(since: string | undefined, rooms: Set<string>): Promise<{ cursor: string; events: LiveEvent[]; reset?: boolean }> {
    await this.sync(!this.started);
    if (!since) return { cursor: this.cursor(), events: [] };
    let n = this.parse(since);
    // cursor na frente do que este processo viu: o banco tem novidade que ainda não lemos
    if (n != null && n > this.last) {
      await this.sync(true);
      n = this.parse(since);
    }
    if (n == null || n > this.last || n < this.floor) return { cursor: this.cursor(), events: [], reset: true };
    const events: LiveEvent[] = [];
    for (const m of this.ring) if (m.id > n) events.push(...eventsFor(m, rooms));
    return { cursor: this.cursor(), events };
  }
}

/** Chamado quando alguém consulta uma sala do sandbox (o simulador anda "de carona" na Vercel). */
@Injectable()
export class SandboxPump {
  private fn: (() => void) | null = null;
  set(fn: () => void) {
    this.fn = fn;
  }
  kick() {
    this.fn?.();
  }
}

@Controller('api/live')
export class LivePollController {
  constructor(
    private outbox: Outbox,
    private pump: SandboxPump,
  ) {}

  @Get()
  async poll(@Query('since') since: string | undefined, @Query('rooms') roomsRaw: string | undefined, @Res() res: Response) {
    const rooms = new Set(
      String(roomsRaw ?? '')
        .split(',')
        .filter((r) => ROOM.test(r))
        .slice(0, 20),
    );
    if (serverless() && (rooms.has('feed:sandbox') || rooms.has('ops:sandbox'))) this.pump.kick();
    const out = await this.outbox.read(typeof since === 'string' && since.length <= 40 ? since : undefined, rooms);
    // a mesma pergunta (mesmo cursor, mesmas salas) é respondida pela borda da Vercel
    // por 1 s: milhares de torcedores sincronizados = ~1 chamada por segundo à função.
    // O primeiro pedido (sem cursor) e o "recomece" nunca ficam em cache.
    res.setHeader('Cache-Control', since && !out.reset ? 'public, max-age=0, s-maxage=1' : 'no-store');
    res.json({ ...out, serverTime: Date.now() });
  }
}
