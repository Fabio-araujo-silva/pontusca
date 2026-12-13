// Sandbox: gera um torneio de mentira (isolado do público) e põe um "robô
// mesário" pra jogar partidas ao vivo. O robô usa exatamente o mesmo
// LiveService.command que os mesários de verdade -> testa a cadeia inteira
// (motor, banco, cache, avisos ao vivo, animações do front).
//
// Num servidor comum o robô anda com um relógio de fundo (setInterval). Na
// Vercel não existe processo de fundo: o estado (ligado, velocidade) fica no
// banco e o robô anda "de carona" enquanto alguém acompanha o sandbox — cada
// consulta ao vivo de uma sala de sandbox mantém um laço curto rodando, e uma
// marca no banco garante que só um processo dá cada passo.
import { HttpException, Injectable, Logger, OnApplicationBootstrap, OnModuleDestroy } from '@nestjs/common';
import type { Sport } from '@prisma/client';
import { serverless, sleep, waitUntil } from '../common/env';
import { log, reqStore } from '../common/log';
import { json } from '../common/util';
import { BatchApi, LiveBus, LiveService } from '../live/live.service';
import { Outbox, SandboxPump } from '../live/outbox';
import { PrismaService } from '../prisma/prisma.service';
import type { EngineEvent, MatchCommand, MatchDetail, MatchSummary, Side, SportConfig } from '../shared/types';

const FIRST = ['Ana', 'Bruno', 'Carla', 'Diego', 'Eduarda', 'Felipe', 'Gabriela', 'Henrique', 'Isabela', 'João', 'Larissa', 'Lucas', 'Mariana', 'Matheus', 'Natália', 'Otávio', 'Paula', 'Rafael', 'Sofia', 'Thiago', 'Vitória', 'Yuri', 'Beatriz', 'Caio', 'Júlia', 'Pedro', 'Letícia', 'Gustavo', 'Camila', 'Leonardo'];
const LAST = ['Silva', 'Souza', 'Oliveira', 'Santos', 'Pereira', 'Lima', 'Carvalho', 'Ferreira', 'Rodrigues', 'Almeida', 'Costa', 'Gomes', 'Martins', 'Araújo', 'Barbosa', 'Ribeiro', 'Rocha', 'Dias', 'Teixeira', 'Moura'];
const NICKS = ['Tanque', 'Foguete', 'Mágico', 'Paredão', 'Formiga', 'Gringo', 'Baixinho', 'Xerife', 'Pantera', 'Tsunami'];
const VENUES = ['Ginásio Poliesportivo', 'Campo Principal', 'Quadra 2', 'Piscina Olímpica', 'Pista de Atletismo', 'Arena Coberta', 'Campo Society', 'Ginásio Auxiliar'];
const PHASES = ['Fase de grupos', 'Fase de grupos', 'Fase de grupos', 'Quartas de final', 'Semifinal', 'Final'];
const SANDBOX_TEAMS = [
  { name: 'Lobos', fullName: 'Atlética Lobos (sandbox)', primaryColor: '#1d4ed8', secondaryColor: '#facc15', flagPattern: 'diagonal' },
  { name: 'Falcões', fullName: 'Atlética Falcões (sandbox)', primaryColor: '#b91c1c', secondaryColor: '#ffffff', flagPattern: 'stripes' },
  { name: 'Tubarões', fullName: 'Atlética Tubarões (sandbox)', primaryColor: '#0f766e', secondaryColor: '#e2e8f0', flagPattern: 'chevron' },
  { name: 'Panteras', fullName: 'Atlética Panteras (sandbox)', primaryColor: '#111827', secondaryColor: '#f472b6', flagPattern: 'split' },
  { name: 'Corujas', fullName: 'Atlética Corujas (sandbox)', primaryColor: '#7c3aed', secondaryColor: '#fde68a', flagPattern: 'cross' },
  { name: 'Touros', fullName: 'Atlética Touros (sandbox)', primaryColor: '#ea580c', secondaryColor: '#1f2937', flagPattern: 'stripes' },
];
const RACE_TITLES: Record<string, string[]> = {
  natacao: ['50m livre', '100m costas', '50m borboleta', '4x50m medley'],
  'atletismo-pista': ['100m rasos', '400m rasos', '1500m', 'Revezamento 4x100m'],
  'atletismo-campo': ['Salto em distância', 'Arremesso de peso', 'Lançamento de dardo'],
  'corrida-rua': ['5 km', '10 km'],
  cheerleading: ['Final'],
  ginastica: ['Solo', 'Trave'],
  'tiro-com-arco': ['Recurvo 30m'],
};

const rnd = (n: number) => Math.floor(Math.random() * n);
const pick = <T>(a: T[]) => a[rnd(a.length)];
const chance = (p: number) => Math.random() < p;
const shuffle = <T>(a: T[]) => a.map((v) => [Math.random(), v] as const).sort((x, y) => x[0] - y[0]).map((x) => x[1]);
/** "força" estável do mandante em cada jogo, pros placares não serem sempre 50/50 */
const bias = (id: string) => 0.42 + ((id.charCodeAt(id.length - 1) + id.charCodeAt(id.length - 2)) % 17) / 100;

/**
 * Quantas ações o período dura. Sai do id do jogo + número do período (e não de
 * um sorteio guardado em memória): qualquer processo chega no mesmo número.
 */
export function periodLimit(id: string, period: number, cfg: SportConfig, overtime: boolean) {
  const heavy = cfg.actions.some((a) => a.kind === 'score' && (a.value ?? 1) >= 2);
  let h = (period + 7) * 2654435761;
  for (let i = 0; i < id.length; i++) h = (Math.imul(h, 33) + id.charCodeAt(i)) >>> 0;
  const limit = (heavy ? 22 : 9) + (h % (heavy ? 14 : 8));
  return overtime ? Math.ceil(limit / 2) : limit;
}

/** Ações já registradas no período em andamento. */
export function actionsInPeriod(events: EngineEvent[]) {
  let n = 0;
  for (let i = events.length - 1; i >= 0; i--) {
    const t = events[i].type;
    if (t === 'PERIOD_START' || t === 'MATCH_START') break;
    if (t === 'ACTION') n++;
  }
  return n;
}

interface SimState {
  running: boolean;
  speed: number;
  startedAt: number;
}
interface SimStats {
  commands: number;
  errors: number;
  lastError: string;
}
const K_STATE = 'sandbox';
const K_TICK = 'sandbox.tick';
const K_AUTO = 'sandbox.auto';
const K_STATS = 'sandbox.stats';

@Injectable()
export class SandboxService implements OnApplicationBootstrap, OnModuleDestroy {
  private log = new Logger('Sandbox');
  private timer: NodeJS.Timeout | null = null;
  private speed = 1;
  private busy = false;
  private counters = { commands: 0, errors: 0, startedAt: 0, lastError: '' };
  // Vercel: laço de carona (ver o topo do arquivo)
  private pumpUntil = 0;
  private pumping: Promise<void> | null = null;
  private stateCache: { st: SimState; at: number } | null = null;
  private delta = { commands: 0, errors: 0, lastError: '' };
  private autoAt = 0;

  constructor(
    private prisma: PrismaService,
    private live: LiveService,
    private bus: LiveBus,
    private outbox: Outbox,
    pumpHook: SandboxPump,
  ) {
    pumpHook.set(() => this.pump());
  }

  async onApplicationBootstrap() {
    if (process.env.SANDBOX_AUTOSTART !== '1' || serverless()) return;
    const has = await this.prisma.tournament.count({ where: { isSandbox: true } });
    if (!has) await this.generate({});
    this.start(2);
    this.log.warn('SANDBOX_AUTOSTART=1 -> simulador ligado');
  }

  onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  async status() {
    const [tournaments, byStatus] = await Promise.all([
      this.prisma.tournament.findMany({ where: { isSandbox: true }, include: { _count: { select: { matches: true } } }, orderBy: { createdAt: 'desc' } }),
      this.prisma.match.groupBy({ by: ['status'], where: { isSandbox: true }, _count: true }),
    ]);
    let sim = { running: !!this.timer, speed: this.speed, ...this.counters };
    if (serverless()) {
      const [st, stats] = await Promise.all([this.state(true), this.setting<SimStats>(K_STATS, { commands: 0, errors: 0, lastError: '' })]);
      sim = { ...st, ...stats };
      if (st.running) this.pump(); // o painel aberto também mantém o robô andando
    }
    return {
      ...sim,
      tournaments: tournaments.map((t) => ({ id: t.id, name: t.name, matches: t._count.matches })),
      byStatus: Object.fromEntries(byStatus.map((b) => [b.status, b._count])),
    };
  }

  async start(speed = 1) {
    this.speed = Math.max(0.25, Math.min(10, speed));
    if (serverless()) {
      await this.saveSetting(K_STATE, { running: true, speed: this.speed, startedAt: Date.now() } satisfies SimState);
      this.stateCache = null;
      this.pump();
      return { running: true, speed: this.speed };
    }
    if (this.timer) clearInterval(this.timer);
    this.counters.startedAt = Date.now();
    this.timer = setInterval(() => void this.tick(), Math.max(200, Math.round(2500 / this.speed)));
    return { running: true, speed: this.speed };
  }

  async stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    if (serverless()) {
      const st = await this.state(true);
      if (st.running) await this.saveSetting(K_STATE, { ...st, running: false } satisfies SimState);
      this.stateCache = null;
      this.pumpUntil = 0;
    }
    return { running: false };
  }

  // ---------------------------------------------------------------- estado no banco (Vercel)

  private async setting<T>(key: string, fallback: T): Promise<T> {
    return json<T>((await this.prisma.setting.findUnique({ where: { key } }))?.value, fallback);
  }

  private async saveSetting(key: string, value: unknown) {
    const v = JSON.stringify(value);
    await this.prisma.setting.upsert({ where: { key }, create: { key, value: v }, update: { value: v } });
  }

  private async state(fresh = false): Promise<SimState> {
    if (!fresh && this.stateCache && Date.now() - this.stateCache.at < 2000) return this.stateCache.st;
    const st = await this.setting<SimState>(K_STATE, { running: false, speed: 1, startedAt: 0 });
    this.stateCache = { st, at: Date.now() };
    return st;
  }

  /** Chamado a cada consulta ao vivo do sandbox: mantém o laço andando por mais alguns segundos. */
  pump() {
    if (!serverless()) return;
    this.pumpUntil = Date.now() + 15_000;
    if (this.pumping) return;
    // fora do contexto da requisição que acordou o robô: o laço dura bem mais que
    // ela, e o "já conferi este jogo" de uma requisição não pode valer por 50 s
    const p = reqStore
      .exit(() => this.loop())
      .catch((err) => log.error('sandbox.pump', { err }))
      .finally(() => {
        if (this.pumping === p) this.pumping = null;
      });
    this.pumping = p;
    waitUntil(p);
  }

  private async loop() {
    const t0 = Date.now();
    // a função tem tempo máximo: o laço dura até ~50 s e a próxima consulta abre outro
    while (Date.now() < this.pumpUntil && Date.now() - t0 < 50_000) {
      let st = await this.state();
      if (!st.running) {
        if (!(await this.autoplay())) break;
        st = await this.state(true);
        if (!st.running) break;
      }
      const every = Math.max(200, Math.round(2500 / st.speed));
      if (await this.claim(K_TICK, every)) {
        await this.tick();
        await this.outbox.idle();
      } else await sleep(Math.min(every, 500));
      if (this.delta.commands + this.delta.errors >= 40) await this.flushStats();
    }
    await this.flushStats();
  }

  /**
   * SANDBOX_AUTOSTART=1 na Vercel: como não há "subir o servidor", o robô liga
   * quando alguém abre o sandbox. Se o dia de jogos acabou (ou é de ontem), gera
   * um novo antes — a demonstração nunca fica parada nem velha.
   */
  private async autoplay() {
    if (process.env.SANDBOX_AUTOSTART !== '1') return false;
    if (Date.now() - this.autoAt < 10_000) return false;
    this.autoAt = Date.now();
    // gerar leva alguns segundos: um processo só por minuto tenta
    if (!(await this.claim(K_AUTO, 60_000))) return false;
    const [pending, newest] = await Promise.all([
      this.prisma.match.count({ where: { isSandbox: true, status: { in: ['LIVE', 'SCHEDULED'] } } }),
      this.prisma.tournament.findFirst({ where: { isSandbox: true }, orderBy: { createdAt: 'desc' }, select: { createdAt: true } }),
    ]);
    if (!pending || !newest || Date.now() - newest.createdAt.getTime() > 12 * 3600_000) {
      await this.clear();
      await this.generate({});
    }
    await this.start(2);
    this.log.warn('SANDBOX_AUTOSTART=1 -> simulador ligado');
    return true;
  }

  /** Marca no banco "esta vez é minha": só um processo dá cada passo do robô. */
  private async claim(key: string, every: number) {
    const now = Date.now();
    const row = await this.prisma.setting.findUnique({ where: { key } });
    if (!row) {
      return this.prisma.setting.create({ data: { key, value: String(now) } }).then(
        () => true,
        () => false,
      );
    }
    if (now - Number(row.value) < every) return false;
    const r = await this.prisma.setting.updateMany({ where: { key, value: row.value }, data: { value: String(now) } });
    return r.count === 1;
  }

  private async flushStats() {
    const d = this.delta;
    if (!d.commands && !d.errors) return;
    this.delta = { commands: 0, errors: 0, lastError: '' };
    try {
      const cur = await this.setting<SimStats>(K_STATS, { commands: 0, errors: 0, lastError: '' });
      await this.saveSetting(K_STATS, { commands: cur.commands + d.commands, errors: cur.errors + d.errors, lastError: d.lastError || cur.lastError } satisfies SimStats);
    } catch (err) {
      // contador é só informativo: não derruba o robô
      log.warn('sandbox.stats', { err });
    }
  }

  private count(ok: boolean, err?: unknown) {
    if (ok) {
      this.counters.commands++;
      this.delta.commands++;
      return;
    }
    const msg = ((err as { message?: string })?.message ?? String(err)).slice(0, 300);
    // erro de regra (ex.: "jogo já encerrado") é esperado de vez em quando; o resto precisa aparecer no registro
    if (!(err instanceof HttpException)) log.warn('sandbox.error', { err });
    this.counters.errors++;
    this.counters.lastError = msg;
    this.delta.errors++;
    this.delta.lastError = msg;
  }

  // ---------------------------------------------------------------- geração

  /**
   * fullDay: "dia cheio" — encerrados espalhados das 8h às 23h de um dia, os
   * ao vivo começando agora e a agenda no dia seguinte; no fim distribui
   * classificação final (medalhas) e uns ajustes de pontos.
   * allTeams: usa as atléticas reais E as de teste juntas.
   */
  async generate(opts: { matches?: number; live?: number; finished?: number; sportIds?: string[]; fullDay?: boolean; allTeams?: boolean }) {
    const total = Math.max(1, Math.min(120, opts.matches ?? 18));
    const liveN = Math.min(total, opts.live ?? 5);
    const finishedN = Math.min(total - liveN, opts.finished ?? 5);
    const now = Date.now();

    const t = await this.prisma.tournament.create({
      data: {
        name: `Sandbox ${new Date(now).toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })}`,
        slug: `sandbox-${now.toString(36)}`,
        edition: 'teste',
        isSandbox: true,
        isCurrent: true,
        startsAt: new Date(now - 86400_000),
        endsAt: new Date(now + 3 * 86400_000),
        color: '#f59e0b',
      },
    });
    await this.prisma.tournament.updateMany({ where: { isSandbox: true, NOT: { id: t.id } }, data: { isCurrent: false } });
    await this.prisma.scoringRule.create({ data: { tournamentId: t.id, placementPoints: '[13,10,8,6,4,2,1]', racePoints: '[9,7,6,5,4,3,2,1]' } });

    let insts = await this.prisma.institution.findMany({ where: { isSandbox: false } });
    if (insts.length < 4 || opts.allTeams) {
      const existing = await this.prisma.institution.findMany({ where: { isSandbox: true } });
      for (const s of SANDBOX_TEAMS) {
        if (existing.some((e) => e.name === s.name)) continue;
        await this.prisma.institution.create({ data: { ...s, slug: `sb-${s.name.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '')}`, university: 'Universidade Sandbox', isSandbox: true } });
      }
      insts = [...insts.filter((i) => !i.isSandbox), ...(await this.prisma.institution.findMany({ where: { isSandbox: true } }))];
    }

    let sports = await this.prisma.sport.findMany({ where: { active: true, ...(opts.sportIds?.length && { id: { in: opts.sportIds } }) } });
    if (!sports.length) throw new Error('Nenhuma modalidade ativa.');
    // garante variedade: um de cada motor primeiro
    const engines = [...new Set(sports.map((s) => s.engine))];
    const firsts = engines.map((e) => pick(sports.filter((s) => s.engine === e)));
    const order = [...shuffle(firsts), ...Array.from({ length: total }, () => pick(sports))].slice(0, total);
    sports = order;

    // mesário de teste: os jogos sandbox aparecem em /mesa pra quem quiser testar o console
    // (só quem está habilitado na modalidade do jogo, senão editar o jogo depois falha)
    const mesarios = await this.prisma.user.findMany({ where: { role: 'MESARIO', active: true }, include: { sports: true }, orderBy: { createdAt: 'asc' } });
    const mesarioFor = (sportId: string) => mesarios.find((u) => u.sports.some((s) => s.sportId === sportId))?.id ?? null;

    const ids: string[] = [];
    for (let i = 0; i < total; i++) {
      const sport = sports[i];
      const cfg = json<SportConfig>(sport.config, { engine: 'SCORE', allowDraw: true, actions: [] });
      const gender = pick(sport.genders.split(','));
      const bucket = i < finishedN ? 'finished' : i < finishedN + liveN ? 'live' : 'future';
      const scheduledAt = opts.fullDay
        ? fullDaySlot(bucket, i, finishedN, total - finishedN - liveN, now)
        : bucket === 'finished'
          ? new Date(now - (i + 1) * 75 * 60_000)
          : bucket === 'live'
            ? new Date(now - rnd(30) * 60_000)
            : new Date(roundHour(now + (1 + rnd(70)) * 3600_000));
      const phase = pick(PHASES);
      const base = {
        tournamentId: t.id,
        sportId: sport.id,
        gender,
        phase,
        group: phase === 'Fase de grupos' ? pick(['A', 'B']) : null,
        venue: pick(VENUES),
        scheduledAt,
        isSandbox: true,
        mesarioId: mesarioFor(sport.id),
      };
      let id: string;
      if (cfg.engine === 'RANKING') {
        const m = await this.prisma.match.create({ data: { ...base, title: pick(RACE_TITLES[sport.slug] ?? ['Final']), phase: 'Final', group: null } });
        id = m.id;
        const n = Math.min(insts.length, 4 + rnd(5));
        const chosen = shuffle(insts).slice(0, n);
        await this.prisma.matchParticipant.createMany({ data: chosen.map((inst, lane) => ({ matchId: id, institutionId: inst.id, athleteName: personName(), lane: lane + 1 })) });
      } else {
        const [home, away] = shuffle(insts).slice(0, 2);
        const m = await this.prisma.match.create({ data: { ...base, homeId: home.id, awayId: away.id } });
        id = m.id;
        const size = Math.max(2, Math.min(16, (cfg.lineup?.starters ?? 5) + (cfg.lineup?.starters && cfg.lineup.starters > 2 ? 4 : 0)));
        for (const [side, inst] of [['home', home], ['away', away]] as const) {
          const positions = cfg.lineup?.positions ?? [];
          // em lote (antes: 2 inserts por atleta, ~1.800 em série no "dia cheio")
          const created = await this.prisma.athlete.createManyAndReturn({
            data: Array.from({ length: size }, () => ({ institutionId: inst.id, name: personName(), nickname: chance(0.15) ? pick(NICKS) : null, isSandbox: true })),
            select: { id: true },
          });
          await this.prisma.matchPlayer.createMany({
            data: created.map((a, k) => ({
              matchId: id,
              athleteId: a.id,
              side,
              number: k + 1 + (k > 9 ? rnd(80) : 0),
              starter: k < (cfg.lineup?.starters ?? size),
              captain: k === 0,
              position: positions.length ? positions[Math.min(k, positions.length - 1)] : null,
            })),
          });
        }
      }
      ids.push(id);
      await this.live.refresh(id);
    }

    for (let i = 0; i < ids.length; i++) {
      if (i < finishedN) await this.fastForward(ids[i], Infinity);
      else if (i < finishedN + liveN) await this.fastForward(ids[i], 4 + rnd(25));
    }
    if (opts.fullDay) await this.medals(t.id, insts.map((i) => i.id));
    this.bus.emit('feed', { tournamentId: t.id, isSandbox: true });
    this.bus.emit('standings', t.id);
    this.bus.emit('catalog');
    return { tournamentId: t.id, created: ids.length };
  }

  /** Classificação final das modalidades com jogos encerrados + ajustes de pontos. */
  private async medals(tournamentId: string, instIds: string[]) {
    const done = await this.prisma.match.findMany({ where: { tournamentId, status: 'FINISHED' }, select: { sportId: true, gender: true, homeId: true, awayId: true, summary: true } });
    const groups = new Map<string, { sportId: string; gender: string; score: Map<string, number> }>();
    for (const m of done) {
      const s = json<MatchSummary | null>(m.summary, null);
      const k = `${m.sportId}|${m.gender}`;
      const g = groups.get(k) ?? groups.set(k, { sportId: m.sportId, gender: m.gender, score: new Map() }).get(k)!;
      const add = (id: string | null | undefined, v: number) => id && g.score.set(id, (g.score.get(id) ?? 0) + v);
      if (s?.score.ranking) for (const r of s.score.ranking) add(r.institutionId, r.position ? 10 - r.position : 0);
      else if (s) {
        add(m.homeId, s.winner === 'home' ? 3 : s.winner === 'draw' ? 1 : 0);
        add(m.awayId, s.winner === 'away' ? 3 : s.winner === 'draw' ? 1 : 0);
      }
    }
    for (const g of groups.values()) {
      // completa com outras atléticas pra dar pódio de 4 mesmo com poucos jogos
      for (const id of shuffle(instIds)) if (g.score.size < 4 && !g.score.has(id)) g.score.set(id, -1 - Math.random());
      const order = [...g.score.entries()].sort((a, b) => b[1] - a[1] + (Math.random() - 0.5) * 0.01).slice(0, 4);
      await this.prisma.placement.createMany({ data: order.map(([institutionId], i) => ({ tournamentId, sportId: g.sportId, gender: g.gender, institutionId, position: i + 1 })) });
    }
    const [a, b, c] = shuffle(instIds);
    await this.prisma.pointAdjustment.createMany({
      data: [
        { tournamentId, institutionId: a, points: 5, reason: 'Bônus de torcida (sandbox)' },
        { tournamentId, institutionId: b, points: -3, reason: 'W.O. administrativo (sandbox)' },
        { tournamentId, institutionId: c, points: 2, reason: 'Fair play (sandbox)' },
      ],
    });
  }

  async clear() {
    await this.stop();
    const ts = await this.prisma.tournament.findMany({ where: { isSandbox: true }, select: { id: true } });
    const ms = await this.prisma.match.findMany({ where: { isSandbox: true }, select: { id: true } });
    this.live.forgetMany(ms.map((m) => m.id));
    await this.prisma.match.deleteMany({ where: { isSandbox: true } });
    await this.prisma.tournament.deleteMany({ where: { isSandbox: true } });
    await this.prisma.athlete.deleteMany({ where: { isSandbox: true } });
    await this.prisma.institution.deleteMany({ where: { isSandbox: true } });
    this.counters = { commands: 0, errors: 0, startedAt: 0, lastError: '' };
    this.delta = { commands: 0, errors: 0, lastError: '' };
    if (serverless()) await this.saveSetting(K_STATS, { commands: 0, errors: 0, lastError: '' } satisfies SimStats);
    for (const t of ts) this.bus.emit('feed', { tournamentId: t.id, isSandbox: true });
    this.bus.emit('catalog');
    return { tournaments: ts.length, matches: ms.length };
  }

  // ---------------------------------------------------------------- simulação

  private async tick() {
    if (this.busy) return;
    this.busy = true;
    try {
      // notes NULL precisa entrar explícito: no SQL, NOT (NULL LIKE ...) é NULL e excluía todo jogo sem observação
      const rows = await this.prisma.match.findMany({ where: { isSandbox: true, status: { in: ['LIVE', 'SCHEDULED'] }, OR: [{ notes: null }, { NOT: { notes: { contains: '#manual' } } }] }, select: { id: true, status: true, scheduledAt: true }, orderBy: { scheduledAt: 'asc' } });
      if (!rows.length && serverless()) {
        // acabou tudo: desliga sozinho (senão o laço ficaria girando à toa a cada visita)
        await this.stop();
        return;
      }
      const now = Date.now();
      const liveRows = rows.filter((r) => r.status === 'LIVE');
      // jogos diferentes não se cruzam: andam em paralelo (cada um na fila do próprio jogo)
      await Promise.all(liveRows.filter(() => chance(0.7)).map((r) => this.step(r.id)));
      await Promise.all(rows.filter((r) => r.status === 'SCHEDULED' && r.scheduledAt.getTime() <= now).map((r) => this.step(r.id)));
      // mantém o sandbox animado: se quase nada ao vivo, puxa o próximo agendado
      if (liveRows.length < 2 && chance(0.08)) {
        const nxt = rows.find((r) => r.status === 'SCHEDULED');
        if (nxt) {
          // antecipa o jogo pra agora (senão aparece "ao vivo" num dia futuro)
          await this.prisma.match.update({ where: { id: nxt.id }, data: { scheduledAt: new Date() } });
          await this.live.refresh(nxt.id, true);
          await this.step(nxt.id);
        }
      }
    } catch (e: any) {
      this.count(false, e);
    } finally {
      this.busy = false;
    }
  }

  /** Um passo do robô num jogo ao vivo (cada lance publicado na hora). */
  private async step(id: string) {
    try {
      const v = await this.live.view(id);
      const s = v.summary;
      if (s.status === 'FINISHED' || s.status === 'CANCELED' || s.status === 'POSTPONED') return;
      for (const c of this.next(s, v.config, v.detail, v.sport, false, v.events)) {
        await this.live.command(null, id, { clientId: simId(), ...c } as MatchCommand);
        this.count(true);
      }
    } catch (e) {
      this.count(false, e);
    }
  }

  /** Avança o jogo "nos bastidores": tudo em memória, um lote só no banco e um aviso no fim. */
  private async fastForward(id: string, steps: number) {
    const { sport, config } = await this.live.view(id);
    await this.live.batch(id, (api: BatchApi) => {
      let failed = 0;
      for (let i = 0; i < Math.min(steps, 3000) && failed < 25; i++) {
        const s = api.summary();
        if (s.status === 'FINISHED' || s.status === 'CANCELED' || s.status === 'POSTPONED') break;
        for (const c of this.next(s, config, api.detail(), sport, true, api.events())) {
          try {
            api.apply({ clientId: simId(), ...c } as MatchCommand);
            this.count(true);
          } catch (e) {
            this.count(false, e);
            failed++;
            break;
          }
        }
      }
    });
  }

  private next(s: MatchSummary, cfg: SportConfig, d: MatchDetail, sport: Sport, offline: boolean, events: EngineEvent[]): Partial<MatchCommand>[] {
    const L = s.live;
    if (L.phase === 'PRE') return [{ type: 'START_MATCH', payload: cfg.engine === 'TENNIS' ? { server: chance(0.5) ? 'home' : 'away' } : {} }];
    if (L.suggestEnd && L.nextActions.includes('END_MATCH')) return [{ type: 'END_MATCH' }];
    const sideBias = bias(s.id);
    const side = (): Side => (Math.random() < sideBias ? 'home' : 'away');
    const player = (sd: Side, starter = true) => {
      const list = d.lineups[sd].filter((p) => p.starter === starter);
      const pool = list.length ? list : d.lineups[sd];
      return pool.length ? pick(pool).athleteId : null;
    };

    switch (cfg.engine) {
      case 'SETS': {
        if (L.phase === 'BREAK') return L.nextActions.includes('START_PERIOD') ? [{ type: 'START_PERIOD' }] : [{ type: 'END_MATCH' }];
        if (cfg.sets?.target == null) return chance(offline ? 1 : 0.15) ? [{ type: 'SET_WIN', side: side() }] : [];
        if (chance(0.01) && cfg.actions.some((a) => a.kind === 'timeout')) return [{ type: 'ACTION', side: side(), payload: { action: 'timeout' } }];
        return [{ type: 'POINT', side: side() }];
      }
      case 'TENNIS': {
        const server = s.score.tennis?.server ?? 'home';
        const p = server === 'home' ? 0.62 : 0.38;
        return [{ type: 'POINT', side: Math.random() < (p + sideBias - 0.5) ? 'home' : 'away' }];
      }
      case 'BASEBALL': {
        const r = Math.random();
        if (r < 0.3) return [{ type: 'PITCH', payload: { result: 'BALL' } }];
        if (r < 0.57) return [{ type: 'PITCH', payload: { result: 'STRIKE' } }];
        if (r < 0.66) return [{ type: 'PITCH', payload: { result: 'FOUL' } }];
        if (r < 0.82) return [{ type: 'OUT' }];
        if (r < 0.92) return [{ type: 'HIT', payload: { kind: '1B' } }];
        if (r < 0.955) return [{ type: 'HIT', payload: { kind: '2B' } }];
        if (r < 0.962) return [{ type: 'HIT', payload: { kind: '3B' } }];
        if (r < 0.978) return [{ type: 'HIT', payload: { kind: 'HR' } }];
        if (r < 0.99) return [{ type: 'ERROR' }];
        return [{ type: 'RUN' }];
      }
      case 'RANKING': {
        const rows = s.score.ranking ?? [];
        const pending = rows.filter((r) => !r.status);
        if (!pending.length) return [{ type: 'END_MATCH' }];
        if (!offline && !chance(0.5)) return [];
        const p = pick(pending);
        if (chance(0.04)) return [{ type: 'RESULT', payload: { participantId: p.participantId, status: pick(['DNF', 'DQ']) } }];
        return [{ type: 'RESULT', payload: { participantId: p.participantId, value: raceMark(sport.slug, cfg, s.title ?? '') } }];
      }
      default:
        return this.nextScore(s, cfg, events, side, player);
    }
  }

  private nextScore(s: MatchSummary, cfg: SportConfig, events: EngineEvent[], side: () => Side, player: (sd: Side, starter?: boolean) => string | null): Partial<MatchCommand>[] {
    const L = s.live;
    const tie = s.score.home === s.score.away;
    if (L.phase === 'BREAK') {
      if (L.nextActions.includes('START_PERIOD')) return [{ type: 'START_PERIOD' }];
      if (tie && L.nextActions.includes('START_OVERTIME') && chance(0.6)) return [{ type: 'START_OVERTIME' }];
      if (tie && L.nextActions.includes('START_SHOOTOUT')) return [{ type: 'START_SHOOTOUT' }];
      return [{ type: 'END_MATCH' }];
    }
    if (L.phase === 'SHOOTOUT') {
      const kicks = s.score.shootout?.kicks ?? [];
      if (kicks.length > 30) return [{ type: 'END_MATCH' }];
      const sd: Side = kicks.length % 2 === 0 ? 'home' : 'away';
      return [{ type: 'SHOOTOUT_KICK', side: sd, athleteId: player(sd), payload: { scored: chance(0.74) } }];
    }
    // período em andamento
    const plan = { n: actionsInPeriod(events) + 1, limit: periodLimit(s.id, L.period, cfg, L.isOvertime) };
    const out: Partial<MatchCommand>[] = [];
    const clock = L.clock;
    if (clock?.durationMs) out.push({ type: 'CLOCK_SET', payload: { ms: Math.min(clock.durationMs + 120_000, Math.round((plan.n / plan.limit) * clock.durationMs)) } });
    if (plan.n >= plan.limit) {
      if (L.nextActions.includes('END_PERIOD') && (!L.nextActions.includes('END_MATCH') || (tie && chance(0.7)))) out.push({ type: 'END_PERIOD' });
      else if (L.nextActions.includes('END_MATCH')) out.push({ type: 'END_MATCH' });
      else if (L.nextActions.includes('END_PERIOD')) out.push({ type: 'END_PERIOD' });
      return out;
    }
    const weighted = cfg.actions.flatMap((a) => {
      const w =
        a.kind === 'score'
          ? a.decisive
            ? 0.12
            : (a.value ?? 1) >= 2
              ? 3.5
              : a.against
                ? 0.15
                : 2.4
          : a.kind === 'card'
            ? a.color === 'red'
              ? 0.12
              : 0.6
            : a.kind === 'foul'
              ? 1.2
              : a.kind === 'sub'
                ? plan.n > plan.limit / 2
                  ? 0.9
                  : 0.1
                : a.kind === 'timeout'
                  ? 0.2
                  : 1;
      return [[a, w] as const];
    });
    const sum = weighted.reduce((acc, [, w]) => acc + w, 0);
    let r = Math.random() * sum;
    const a = weighted.find(([, w]) => (r -= w) <= 0)?.[0];
    if (!a) return out;
    const sd = side();
    out.push({
      type: 'ACTION',
      side: sd, // em gol contra o lado é de quem fez; o motor credita o rival
      athleteId: a.athlete === 'none' ? null : player(sd),
      athlete2Id: a.kind === 'sub' ? player(sd, false) : null,
      payload: { action: a.key },
    });
    return out;
  }
}

/** Horários do "dia cheio" (fuso de São Paulo). */
function fullDaySlot(bucket: string, i: number, finishedN: number, futureN: number, now: number) {
  const sp = (ms: number) => new Date(new Date(ms).toLocaleString('en-US', { timeZone: 'America/Sao_Paulo' }));
  const nowSp = sp(now);
  const offset = now - nowSp.getTime(); // ms entre SP e o relógio local do servidor
  const base = new Date(nowSp);
  if (nowSp.getHours() < 10) base.setDate(base.getDate() - 1); // madrugada: o dia cheio é ontem
  const at = (d: Date, h: number, min: number) => {
    const x = new Date(d);
    x.setHours(h, min, 0, 0);
    return new Date(x.getTime() + offset);
  };
  if (bucket === 'live') return new Date(now - (5 + rnd(40)) * 60_000);
  if (bucket === 'finished') {
    const span = 15 * 60; // 8h -> 23h em minutos
    const m = Math.floor((i / Math.max(1, finishedN)) * span);
    const t = at(base, 8 + Math.floor(m / 60), Math.floor((m % 60) / 15) * 15);
    return t.getTime() < now - 90 * 60_000 ? t : new Date(now - (100 + rnd(200)) * 60_000);
  }
  // agenda: o dia seguinte ao "dia cheio", das 8h às 22h
  const next = new Date(base);
  next.setDate(next.getDate() + 1);
  const k = i % Math.max(1, futureN);
  const m = Math.floor((k / Math.max(1, futureN)) * 14 * 60);
  return at(next, 8 + Math.floor(m / 60), Math.floor((m % 60) / 15) * 15);
}

const simId = () => `sim-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;

function personName() {
  return `${pick(FIRST)} ${pick(LAST)}`;
}

function roundHour(ms: number) {
  const d = new Date(ms);
  d.setMinutes(rnd(4) * 15, 0, 0);
  return d.getTime();
}

function raceMark(slug: string, cfg: SportConfig, title: string) {
  const f = cfg.ranking?.format;
  if (f === 'decimal' && cfg.ranking?.unit === 'm') return +(title.includes('peso') ? 8 + Math.random() * 6 : title.includes('dardo') ? 30 + Math.random() * 25 : 4.5 + Math.random() * 2.8).toFixed(2);
  if (f === 'decimal') return +(60 + Math.random() * 35).toFixed(2);
  if (f === 'integer') return 220 + rnd(90);
  const t = title.toLowerCase();
  const base = t.includes('1500') ? 260 : t.includes('400') ? 52 : t.includes('100m') && slug.startsWith('atletismo') ? 10.8 : t.includes('4x100') ? 44 : t.includes('10 km') ? 2400 : t.includes('5 km') ? 1150 : t.includes('100m') ? 62 : t.includes('4x50') ? 115 : 26;
  return +(base * (1 + Math.random() * 0.22)).toFixed(2);
}
