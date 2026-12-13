import { BadRequestException, ForbiddenException, Injectable, Logger, NotFoundException, OnApplicationBootstrap } from '@nestjs/common';
import { randomBytes } from 'crypto';
import { EventEmitter } from 'events';
import type { Athlete, Match, MatchEvent, MatchParticipant, MatchPlayer, Prisma, Sport } from '@prisma/client';
import { multi, serverless } from '../common/env';
import { log, reqStore } from '../common/log';
import { PrismaService } from '../prisma/prisma.service';
import { Payload } from '../common/payload';
import { json } from '../common/util';
import type { AuthUser } from '../auth/auth';
import { buildEvent, EngineError, EngineInput, EngineOutput, ManualResult, runEngine } from '../shared/engine';
import type { EngineEvent, Gender, Highlight, MatchCommand, MatchDetail, MatchSummary, PlayerView, Side, SportConfig } from '../shared/types';

/** Barramento interno: LiveService publica, gateway/feed/standings escutam. */
@Injectable()
export class LiveBus extends EventEmitter {
  constructor() {
    super();
    this.setMaxListeners(50);
  }
}

type MatchRow = Match & {
  sport: Sport;
  players: (MatchPlayer & { athlete: Athlete })[];
  participants: MatchParticipant[];
};

interface Entry {
  match: MatchRow;
  config: SportConfig;
  events: EngineEvent[];
  byClientId: Map<string, string>;
  names: Record<string, string>;
  out: EngineOutput;
  summary: MatchSummary;
  detail?: Payload;
  /** resumo como está no banco (sem updatedAt): não regrava o que não mudou */
  savedKey?: string;
}

const summaryKey = (s: MatchSummary) => JSON.stringify({ ...s, updatedAt: 0 });

/** Linha de lance pronta pra gravar: id e hora nascem aqui, então o placar é calculado ANTES de ir ao banco. */
type EventRow = Pick<MatchEvent, 'id' | 'matchId' | 'seq' | 'clientId' | 'type' | 'side' | 'athleteId' | 'athlete2Id' | 'payload' | 'period' | 'clockMs' | 'createdById' | 'createdAt'>;
const newId = () => `c${randomBytes(12).toString('hex')}`;

/** O que o gerador do sandbox enxerga de um jogo enquanto joga vários lances de uma vez. */
export interface BatchApi {
  summary(): MatchSummary;
  detail(): MatchDetail;
  events(): EngineEvent[];
  /** Aplica um lance em memória (grava tudo junto no fim). Lança se o motor recusar. */
  apply(cmd: MatchCommand): void;
}

// guardado por requisição: cada jogo é conferido no banco uma vez só por pedido
const reqMemo = () => {
  const ctx = reqStore.getStore();
  return ctx ? (ctx.memo ??= new Map<string, unknown>()) : undefined;
};

// cada trecho travado segura uma conexão do banco só pra trava: limita quantos
// rodam juntos neste processo pra sobrar conexão pro trabalho em si
const MAX_LOCKED = 4;

const toEngineEvent = (e: Pick<MatchEvent, 'id' | 'seq' | 'type' | 'side' | 'athleteId' | 'athlete2Id' | 'payload' | 'period' | 'clockMs' | 'createdAt'>): EngineEvent => ({
  id: e.id,
  seq: e.seq,
  type: e.type as EngineEvent['type'],
  side: (e.side as Side) ?? null,
  athleteId: e.athleteId,
  athlete2Id: e.athlete2Id,
  payload: json(e.payload, {}),
  period: e.period,
  clockMs: e.clockMs,
  at: e.createdAt.getTime(),
});

export const athleteLabel = (a: Pick<Athlete, 'name' | 'nickname'>) => a.nickname?.trim() || a.name;

@Injectable()
export class LiveService implements OnApplicationBootstrap {
  private log = new Logger('Live');
  private cache = new Map<string, Entry>();
  private locks = new Map<string, Promise<unknown>>();
  // carga em andamento por jogo (pedidos simultâneos esperam a mesma) e versão:
  // uma carga lenta que começou antes de um refresh não sobrescreve a mais nova
  private loading = new Map<string, Promise<Entry>>();
  private gen = new Map<string, number>();
  private lockedNow = 0;
  private lockWaiters: (() => void)[] = [];

  constructor(
    private prisma: PrismaService,
    private bus: LiveBus,
  ) {}

  /**
   * No boot recalcula só o que importa agora (ao vivo + perto de hoje): o resto
   * carrega sob demanda. Subir rápido = menos tempo fora do ar num restart no meio do jogo.
   */
  async onApplicationBootstrap() {
    // função da Vercel: sobe a cada pedido frio, então nada de aquecer o cache (carrega sob demanda)
    if (serverless()) return;
    const t0 = Date.now();
    const ids = await this.prisma.match.findMany({
      where: { OR: [{ status: 'LIVE' }, { scheduledAt: { gte: new Date(t0 - 36 * 3600_000), lte: new Date(t0 + 36 * 3600_000) } }] },
      select: { id: true },
    });
    for (let i = 0; i < ids.length; i += 8) {
      await Promise.all(ids.slice(i, i + 8).map(async ({ id }) => this.persist(await this.entry(id))));
    }
    this.log.log(`${ids.length} jogos carregados no cache ao vivo (${Date.now() - t0} ms)`);
  }

  // ------------------------------------------------------------------ leitura

  async summary(id: string) {
    return (await this.entry(id)).summary;
  }

  /** Lance a lance pronto pra servir (texto + gzip), refeito só quando o jogo muda. */
  async detailPayload(id: string) {
    const e = await this.entry(id);
    return (e.detail ??= new Payload(JSON.stringify(this.detail(e))));
  }

  async detailObj(id: string) {
    return this.detail(await this.entry(id));
  }

  /** Dados que o console do mesário precisa pra rodar o motor localmente. */
  async engineState(id: string) {
    const e = await this.entry(id);
    return {
      events: e.events,
      names: e.names,
      participants: e.match.participants.map((p) => ({ id: p.id, institutionId: p.institutionId, athleteName: p.athleteName, lane: p.lane })),
      manual: json<ManualResult | null>(e.match.manualResult, null),
      config: e.config,
    };
  }

  async raw(id: string) {
    return (await this.entry(id)).match;
  }

  /** Tudo que o simulador precisa de um jogo, conferindo o banco uma vez só. */
  async view(id: string) {
    const e = await this.entry(id);
    return { summary: e.summary, detail: this.detail(e), events: e.events, sport: e.match.sport, config: e.config };
  }

  /**
   * Resumos de vários jogos de uma vez (feed, listas do painel), por ordem de horário.
   * Com vários processos saem direto da coluna gravada no banco: uma consulta só,
   * em vez de conferir jogo por jogo.
   */
  async summaries(where: Prisma.MatchWhereInput): Promise<MatchSummary[]> {
    if (!multi()) {
      const rows = await this.prisma.match.findMany({ where, select: { id: true }, orderBy: { scheduledAt: 'asc' } });
      return (await Promise.all(rows.map((r) => this.summary(r.id).catch(() => null)))).filter((x): x is MatchSummary => !!x);
    }
    const rows = await this.prisma.match.findMany({ where, select: { id: true, summary: true }, orderBy: { scheduledAt: 'asc' } });
    const list = await Promise.all(
      rows.map(async (r) => {
        const s = json<MatchSummary | null>(r.summary, null);
        // resumo nunca gravado (jogo criado por fora): calcula e grava agora
        return s && s.id === r.id ? s : this.refresh(r.id).catch(() => null);
      }),
    );
    return list.filter((x): x is MatchSummary => !!x);
  }

  async summaryMap(ids: string[]): Promise<Map<string, MatchSummary>> {
    if (!ids.length) return new Map();
    return new Map((await this.summaries({ id: { in: ids } })).map((s) => [s.id, s]));
  }

  // ------------------------------------------------------------------ escrita

  async command(user: AuthUser | null, id: string, cmd: MatchCommand) {
    return this.lock(id, async () => {
      const e = await this.entry(id, true);
      this.assertCanOperate(user, e.match);
      if (cmd.clientId && e.byClientId.has(cmd.clientId)) {
        // retry de um comando que já chegou (rede caiu na resposta): não duplica
        const evId = e.byClientId.get(cmd.clientId)!;
        log.info('live.command_duplicate', { match: id, clientId: cmd.clientId, eventId: evId });
        return { summary: e.summary, event: e.events.find((x) => x.id === evId) ?? null, duplicate: true };
      }
      const d = this.draft(e, cmd, user?.id ?? null);
      const ev = this.apply(e, d.row);
      // lance + resumo novo gravados juntos; só depois os torcedores são avisados
      await this.commit(e, [this.prisma.matchEvent.create({ data: d.row })]);
      this.publish(e, e.out.highlight);
      log.info('live.command', {
        match: id,
        seq: d.row.seq,
        type: d.row.type,
        side: d.row.side,
        action: (cmd as { payload?: { action?: string } }).payload?.action,
        athleteId: d.row.athleteId,
        clientId: cmd.clientId,
        score: `${e.summary.score.home}x${e.summary.score.away}`,
        phase: e.summary.live.phase,
        ...(d.lateMs > 1500 && { lateMs: d.lateMs }),
      });
      return { summary: e.summary, event: ev, duplicate: false };
    });
  }

  /**
   * Vários lances de uma vez no mesmo jogo (gerador do sandbox avançando jogos
   * "nos bastidores"): calcula tudo em memória, grava num lote só e publica uma vez.
   */
  async batch<T>(id: string, fn: (api: BatchApi) => T | Promise<T>): Promise<T> {
    return this.lock(
      id,
      async () => {
        const e = await this.entry(id, true);
        this.assertCanOperate(null, e.match);
        const rows: EventRow[] = [];
        let out: T;
        try {
          out = await fn({
            summary: () => e.summary,
            detail: () => this.detail(e),
            events: () => e.events,
            apply: (cmd) => {
              const d = this.draft(e, cmd, null);
              this.apply(e, d.row);
              rows.push(d.row);
            },
          });
        } catch (err) {
          this.invalidate(id); // a memória ficou na frente do banco
          throw err;
        }
        await this.commit(e, rows.length ? [this.prisma.matchEvent.createMany({ data: rows })] : [], true);
        this.publish(e, null);
        return out;
      },
      120_000,
    );
  }

  /** Desfaz (anula) um evento. O placar é recalculado do zero sem ele. */
  async voidEvent(user: AuthUser | null, id: string, eventId: string) {
    return this.lock(id, async () => {
      const e = await this.entry(id, true);
      this.assertCanOperate(user, e.match);
      const row = await this.prisma.matchEvent.findFirst({ where: { id: eventId, matchId: id } });
      if (!row) throw new NotFoundException('Lance não encontrado.');
      if (!row.voided) {
        e.events = e.events.filter((x) => x.id !== eventId);
        this.compute(e);
        await this.commit(e, [this.prisma.matchEvent.update({ where: { id: eventId }, data: { voided: true, voidedAt: new Date(), voidedById: user?.id ?? null } })], true);
        this.publish(e, null);
        log.info('live.void', { match: id, eventId, type: row.type, seq: row.seq, score: `${e.summary.score.home}x${e.summary.score.away}` });
      }
      return { summary: e.summary };
    });
  }

  /**
   * Diz quem fez um lance já registrado (fluxo "marca primeiro, autor depois").
   * undefined = não mexe; null = limpa.
   */
  async assignAthlete(user: AuthUser | null, id: string, eventId: string, who: { athleteId?: string | null; athlete2Id?: string | null }) {
    return this.lock(id, async () => {
      const e = await this.entry(id, true);
      this.assertCanOperate(user, e.match);
      const ev = e.events.find((x) => x.id === eventId);
      if (!ev) throw new NotFoundException('Lance não encontrado (ou foi desfeito).');
      for (const a of [who.athleteId, who.athlete2Id]) if (a && !e.names[a]) throw new BadRequestException('Atleta fora da escalação deste jogo.');
      const data: { athleteId?: string | null; athlete2Id?: string | null } = {};
      if (who.athleteId !== undefined) data.athleteId = who.athleteId;
      if (who.athlete2Id !== undefined) data.athlete2Id = who.athlete2Id;
      Object.assign(ev, data);
      this.compute(e);
      await this.commit(e, [this.prisma.matchEvent.update({ where: { id: eventId }, data })], true);
      this.publish(e, null);
      log.info('live.assign_athlete', { match: id, eventId, ...data });
      return { summary: e.summary, event: ev };
    });
  }

  /** Recarrega do banco depois de edição do admin (times, horário, escalação...). */
  async refresh(id: string, structural = false) {
    return this.lock(id, async () => {
      this.invalidate(id);
      const exists = await this.prisma.match.findUnique({ where: { id }, select: { id: true, tournamentId: true, isSandbox: true } });
      if (!exists) return null;
      const e = await this.entry(id, true);
      // com vários processos, grava sempre: o rev novo avisa os outros que o jogo mudou
      await this.commit(e, [], multi());
      this.publish(e, null);
      if (structural) this.bus.emit('feed', { tournamentId: e.match.tournamentId, isSandbox: e.match.isSandbox });
      return e.summary;
    });
  }

  /**
   * Edição do admin que mexe nos lances/estado do jogo (zerar, resultado manual,
   * apagar): roda na MESMA fila dos lances do mesário, então não cruza com um
   * lance chegando no meio. Depois recarrega e publica.
   */
  async mutate<T>(id: string, fn: () => Promise<T>, structural = false) {
    const out = await this.lock(id, async () => {
      const r = await fn();
      this.invalidate(id);
      return r;
    });
    await this.refresh(id, structural);
    return out;
  }

  private invalidate(id: string) {
    this.cache.delete(id);
    this.loading.delete(id);
    this.gen.set(id, (this.gen.get(id) ?? 0) + 1);
    reqStore.getStore()?.memo?.delete(`entry:${id}`);
  }

  forget(id: string, tournamentId: string, isSandbox: boolean) {
    this.invalidate(id);
    this.bus.emit('feed', { tournamentId, isSandbox });
    this.bus.emit('standings', tournamentId);
  }

  forgetMany(ids: string[]) {
    for (const id of ids) this.invalidate(id);
  }

  canOperate(user: AuthUser | null, m: Pick<Match, 'mesarioId' | 'backupMesarioId' | 'backupEnabled' | 'isSandbox'>) {
    if (!user) return m.isSandbox; // simulador do sandbox
    if (user.role === 'ADMIN') return true;
    if (m.mesarioId === user.id) return true;
    return m.backupMesarioId === user.id && m.backupEnabled;
  }

  // ------------------------------------------------------------------ internos

  private assertCanOperate(user: AuthUser | null, m: Match) {
    if (this.canOperate(user, m)) return;
    if (user && m.backupMesarioId === user.id) throw new ForbiddenException('Você é o reserva: aguarde o admin liberar o registro.');
    throw new ForbiddenException('Você não é o mesário deste jogo.');
  }

  /**
   * Estado do jogo. Num processo só, o cache em memória é a verdade. Com vários
   * processos no mesmo banco, o cache só vale se o `rev` do jogo não mudou (uma
   * consulta leve, uma vez por requisição; `fresh` confere de novo, já com o jogo travado).
   */
  private entry(id: string, fresh = false): Promise<Entry> {
    if (!multi()) return this.local(id);
    const memo = reqMemo();
    const key = `entry:${id}`;
    if (!fresh) {
      const m = memo?.get(key) as Promise<Entry> | undefined;
      if (m) return m;
    }
    const p = this.checked(id);
    if (memo) {
      memo.set(key, p);
      p.catch(() => memo.get(key) === p && memo.delete(key));
    }
    return p;
  }

  private async checked(id: string): Promise<Entry> {
    const hit = this.cache.get(id);
    if (hit) {
      const row = await this.prisma.match.findUnique({ where: { id }, select: { rev: true } });
      if (row && row.rev === hit.match.rev && this.cache.get(id) === hit) return hit;
      this.invalidate(id);
      if (!row) throw new NotFoundException('Jogo não encontrado.');
    }
    return this.local(id);
  }

  private local(id: string): Promise<Entry> {
    const hit = this.cache.get(id);
    if (hit) return Promise.resolve(hit);
    let p = this.loading.get(id);
    if (!p) {
      const gen = this.gen.get(id) ?? 0;
      p = this.load(id).then((e) => {
        // só vira o cache se ninguém invalidou o jogo enquanto carregava
        if ((this.gen.get(id) ?? 0) === gen) this.cache.set(id, e);
        return e;
      });
      const q = p.finally(() => {
        if (this.loading.get(id) === q) this.loading.delete(id);
      });
      this.loading.set(id, q);
      p = q;
    }
    return p;
  }

  private async load(id: string): Promise<Entry> {
    const m = await this.prisma.match.findUnique({
      where: { id },
      include: {
        sport: true,
        players: { include: { athlete: true } },
        participants: { orderBy: [{ lane: 'asc' }, { id: 'asc' }] },
        events: { orderBy: { seq: 'asc' } },
      },
    });
    if (!m) throw new NotFoundException('Jogo não encontrado.');
    const { events: rows, ...match } = m;
    // seq do jogo nunca atrás do último lance gravado (ex.: lances "silenciosos" do sandbox)
    if (rows.length) match.seq = Math.max(match.seq, rows[rows.length - 1].seq);
    const names: Record<string, string> = {};
    for (const p of match.players) names[p.athleteId] = athleteLabel(p.athlete);
    // atletas que saíram da escalação mas têm lance registrado
    const missing = [...new Set(rows.flatMap((r) => [r.athleteId, r.athlete2Id]).filter((x): x is string => !!x && !names[x]))];
    if (missing.length) {
      const extra = await this.prisma.athlete.findMany({ where: { id: { in: missing } } });
      for (const a of extra) names[a.id] = athleteLabel(a);
    }
    const byClientId = new Map<string, string>();
    for (const r of rows) if (r.clientId) byClientId.set(r.clientId, r.id);
    const e = {
      match,
      config: json<SportConfig>(match.sport.config, { engine: 'SCORE', allowDraw: true, actions: [] }),
      events: rows.filter((r) => !r.voided).map(toEngineEvent),
      byClientId,
      names,
    } as Entry;
    this.compute(e);
    if (match.summary) {
      try {
        e.savedKey = summaryKey(JSON.parse(match.summary));
      } catch {
        /* resumo antigo inválido: regrava */
      }
    }
    return e;
  }

  private input(e: Entry): EngineInput {
    return {
      config: e.config,
      events: e.events,
      names: e.names,
      participants: e.match.participants.map((p) => ({ id: p.id, institutionId: p.institutionId, athleteName: p.athleteName, lane: p.lane })),
      manual: json<ManualResult | null>(e.match.manualResult, null),
    };
  }

  /** Valida o comando contra o estado atual e devolve o lance pronto pra gravar (ainda não aplicado). */
  private draft(e: Entry, cmd: MatchCommand, userId: string | null) {
    const id = e.match.id;
    if (e.match.manualResult) throw new BadRequestException('Este jogo tem resultado lançado manualmente pelo admin.');
    if (e.match.status === 'POSTPONED' || e.match.status === 'CANCELED') throw new BadRequestException('Jogo adiado ou cancelado.');
    if (cmd.athleteId && !e.names[cmd.athleteId]) throw new BadRequestException('Atleta fora da escalação deste jogo.');
    if (cmd.athlete2Id && !e.names[cmd.athlete2Id]) throw new BadRequestException('Atleta fora da escalação deste jogo.');

    // hora do toque no aparelho (fila offline): vale se não for do futuro, não for
    // anterior ao último lance e tiver no máximo 30 min. Senão, agora.
    const serverNow = Date.now();
    const lastAt = e.events.length ? e.events[e.events.length - 1].at : 0;
    const now = cmd.at && cmd.at <= serverNow + 2000 && serverNow - cmd.at <= 30 * 60_000 ? Math.min(serverNow, Math.max(cmd.at, lastAt)) : serverNow;
    let draft;
    try {
      draft = buildEvent(this.input(e), e.out, cmd, now);
    } catch (err) {
      if (err instanceof EngineError) {
        log.warn('live.rejected', { match: id, reason: err.message, cmd, status: e.match.status, seq: e.match.seq });
        throw new BadRequestException(err.message);
      }
      log.error('live.engine_crash', { match: id, cmd, err, seq: e.match.seq });
      throw err;
    }
    const row: EventRow = {
      id: newId(),
      matchId: id,
      seq: e.match.seq + 1,
      clientId: cmd.clientId || null,
      type: draft.type,
      side: draft.side ?? null,
      athleteId: draft.athleteId ?? null,
      athlete2Id: draft.athlete2Id ?? null,
      payload: JSON.stringify(draft.payload ?? {}),
      period: draft.period ?? null,
      clockMs: draft.clockMs ?? null,
      createdById: userId,
      createdAt: new Date(now),
    };
    return { row, lateMs: serverNow - now };
  }

  /** Põe o lance no estado em memória e recalcula o placar. */
  private apply(e: Entry, row: EventRow) {
    const ev = toEngineEvent(row);
    e.events.push(ev);
    if (row.clientId) e.byClientId.set(row.clientId, row.id);
    e.match.seq = row.seq;
    this.compute(e);
    return ev;
  }

  private compute(e: Entry) {
    const m = e.match;
    e.out = runEngine(this.input(e));
    e.detail = undefined;
    const last = [...e.out.timeline].reverse().find((t) => !t.minor);
    const frozen = m.status === 'POSTPONED' || m.status === 'CANCELED';
    e.summary = {
      id: m.id,
      tournamentId: m.tournamentId,
      sportId: m.sportId,
      gender: m.gender as Gender,
      phase: m.phase,
      group: m.group,
      venue: m.venue,
      title: m.title,
      scheduledAt: m.scheduledAt.toISOString(),
      status: frozen ? (m.status as MatchSummary['status']) : e.out.status,
      homeId: m.homeId,
      awayId: m.awayId,
      participantIds: m.participants.length ? [...new Set(m.participants.map((p) => p.institutionId))] : undefined,
      score: e.out.score,
      live: e.out.live,
      winner: e.out.winner,
      wo: e.out.wo,
      manual: !!m.manualResult,
      seq: m.seq,
      updatedAt: Date.now(),
      isSandbox: m.isSandbox,
      lastEvent: last ? { id: last.id, type: last.type, side: last.side ?? null, label: last.title, at: last.at } : null,
    };
  }

  private detail(e: Entry): MatchDetail {
    const view = (side: Side): PlayerView[] =>
      e.match.players
        .filter((p) => p.side === side)
        .map((p) => ({
          athleteId: p.athleteId,
          name: p.athlete.name,
          nickname: p.athlete.nickname,
          number: p.number,
          position: p.position,
          starter: p.starter,
          captain: p.captain,
          course: p.athlete.course,
        }))
        .sort((a, b) => Number(b.starter) - Number(a.starter) || (a.number ?? 999) - (b.number ?? 999) || a.name.localeCompare(b.name));
    return {
      ...e.summary,
      timeline: e.out.timeline,
      lineups: { home: view('home'), away: view('away') },
      participants: e.match.participants.map((p) => ({ id: p.id, institutionId: p.institutionId, athleteName: p.athleteName, lane: p.lane })),
      stats: e.out.stats,
      notes: e.match.notes,
    };
  }

  /** Grava o resumo se mudou (boot e leituras: não regrava o que está igual). */
  private persist(e: Entry) {
    return this.save(e);
  }

  /** Grava e, se o banco recusar, joga fora o estado em memória (ele ficou na frente do banco). */
  private async commit(e: Entry, ops: Prisma.PrismaPromise<unknown>[] = [], force = false) {
    try {
      await this.save(e, ops, force);
    } catch (err) {
      this.invalidate(e.match.id);
      throw err;
    }
  }

  /**
   * Grava o estado do jogo (status, seq, resumo) junto com as operações de lance
   * recebidas, numa transação só, e sobe o `rev`. Sem operações nem `force`, só
   * grava se o resumo mudou.
   */
  private async save(e: Entry, ops: Prisma.PrismaPromise<unknown>[] = [], force = false) {
    const m = e.match;
    const status = e.summary.status;
    const now = new Date();
    const startedAt = status === 'SCHEDULED' ? null : (m.startedAt ?? now);
    const finishedAt = status === 'FINISHED' ? (m.finishedAt ?? now) : null;
    // updatedAt muda a cada cálculo: compara sem ele (senão regravava sempre)
    const key = summaryKey(e.summary);
    if (!ops.length && !force && e.savedKey === key && m.status === status) return;
    const data = { status, seq: m.seq, summary: JSON.stringify(e.summary), startedAt, finishedAt, rev: m.rev + 1 };
    const update = this.prisma.match.update({ where: { id: m.id }, data });
    if (ops.length) await this.prisma.$transaction([...ops, update]);
    else await update;
    Object.assign(m, data);
    e.savedKey = key;
  }

  private publish(e: Entry, highlight: Highlight | null) {
    this.bus.emit('summary', e.summary, highlight);
  }

  /**
   * Fila por jogo: um lance (ou edição) de cada vez. Com vários processos no mesmo
   * banco a fila vale entre eles também: uma transação fica aberta só segurando
   * uma trava do Postgres com o id do jogo enquanto o trabalho roda.
   */
  private lock<T>(id: string, fn: () => Promise<T>, ms = 30_000): Promise<T> {
    const guarded = multi() ? () => this.dbLock(id, fn, ms) : fn;
    const prev = this.locks.get(id) ?? Promise.resolve();
    const run = prev.then(guarded, guarded);
    const tail = run.catch(() => undefined);
    this.locks.set(id, tail);
    void tail.then(() => {
      if (this.locks.get(id) === tail) this.locks.delete(id);
    });
    return run;
  }

  private async dbLock<T>(id: string, fn: () => Promise<T>, ms: number): Promise<T> {
    if (this.lockedNow >= MAX_LOCKED) await new Promise<void>((r) => this.lockWaiters.push(r));
    else this.lockedNow++;
    try {
      return await this.prisma.$transaction(
        async (tx) => {
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`match:${id}`}, 0))`;
          return fn();
        },
        { maxWait: 15_000, timeout: ms },
      );
    } finally {
      // passa a vez direto pro próximo da fila (o contador nem desce)
      const next = this.lockWaiters.shift();
      if (next) next();
      else this.lockedNow--;
    }
  }
}
