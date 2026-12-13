// Quem acompanha por consulta (Vercel) tem que receber o mesmo que receberia
// pelo socket: estas são as regras de "quem recebe o quê".
import type { MatchSummary } from '../shared/types';
import { eventsFor, Msg } from './outbox';

const summary = {
  id: 'cmatch00000000000000000001',
  tournamentId: 'ctourn0000000000000000001',
  seq: 7,
  status: 'LIVE',
  score: { home: 2, away: 1 },
  live: { phase: 'PERIOD', period: 1, nextActions: ['ACTION'], suggestEnd: false },
  winner: null,
  wo: false,
  manual: false,
  lastEvent: null,
  updatedAt: '2026-01-01T00:00:00.000Z',
  isSandbox: false,
  venue: 'Ginásio',
  scheduledAt: '2026-01-01T00:00:00.000Z',
} as unknown as MatchSummary;

const msg = (over: Partial<Msg>): Msg => ({ id: 1, kind: 'summary', env: 'real', matchId: summary.id, data: { summary, highlight: null }, at: 0, ...over });
const names = (m: Msg, ...rooms: string[]) => eventsFor(m, new Set(rooms)).map((e) => e.e);

describe('avisos ao vivo por consulta', () => {
  it('a torcida recebe o lance enxuto (tick), sem os campos que o card já tem', () => {
    const [ev] = eventsFor(msg({}), new Set(['feed']));
    expect(ev.e).toBe('tick');
    const t = (ev.p as { t: Record<string, unknown> }).t;
    expect(t.id).toBe(summary.id);
    expect(t.score).toEqual({ home: 2, away: 1 });
    expect(t).not.toHaveProperty('venue');
    expect(t.live).not.toHaveProperty('nextActions');
  });

  it('quem está com o jogo aberto (mesa) e o painel recebem o resumo completo', () => {
    expect(names(msg({}), `match:${summary.id}`)).toEqual(['summary']);
    expect(names(msg({}), 'ops')).toEqual(['summary']);
    expect(names(msg({}), 'match:coutrojogo0000000000000001')).toEqual([]);
  });

  it('sandbox e torneio real não se misturam', () => {
    expect(names(msg({ env: 'sandbox' }), 'feed')).toEqual([]);
    expect(names(msg({ env: 'sandbox' }), 'feed:sandbox')).toEqual(['tick']);
    expect(names(msg({}), 'feed:sandbox', 'ops:sandbox')).toEqual([]);
  });

  it('mudanças de lista, classificação, cadastro e escala chegam em quem precisa', () => {
    expect(names(msg({ kind: 'feed', data: { tournamentId: 't' } }), 'feed')).toEqual(['feed:changed']);
    expect(names(msg({ kind: 'feed', data: { tournamentId: 't' } }), 'mesa')).toEqual([]);
    expect(names(msg({ kind: 'standings', data: { tournamentId: 't' } }), 'feed:sandbox')).toEqual(['standings:changed']);
    expect(names(msg({ kind: 'catalog', env: 'all', matchId: null, data: {} }), 'mesa')).toEqual(['catalog:changed']);
    expect(names(msg({ kind: 'staff', data: { matchId: summary.id } }), 'feed')).toEqual([]);
    expect(names(msg({ kind: 'staff', data: { matchId: summary.id } }), 'mesa')).toEqual(['staff:changed']);
  });
});
