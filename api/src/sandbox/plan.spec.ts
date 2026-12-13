// O robô do sandbox pode dar cada passo num processo diferente (Vercel): o
// "quanto dura o período" não pode depender de sorteio guardado em memória.
import type { EngineEvent, SportConfig } from '../shared/types';
import { actionsInPeriod, periodLimit } from './sandbox.service';

const light = { actions: [{ key: 'goal', kind: 'score', value: 1 }] } as unknown as SportConfig;
const heavy = { actions: [{ key: 'p2', kind: 'score', value: 2 }] } as unknown as SportConfig;
const ev = (seq: number, type: string): EngineEvent => ({ id: `e${seq}`, seq, type, payload: {}, at: seq }) as EngineEvent;

describe('plano do período no simulador', () => {
  it('é o mesmo em qualquer processo (sai do id do jogo + período)', () => {
    for (const id of ['cmxmchiqx00ewfe0s3g122z72', 'cmxmc14mu00bqfea003cvkz7a']) {
      for (let p = 1; p <= 6; p++) expect(periodLimit(id, p, light, false)).toBe(periodLimit(id, p, light, false));
    }
  });

  it('fica na faixa de cada tipo de esporte e encurta na prorrogação', () => {
    const ids = Array.from({ length: 40 }, (_, i) => `cjogo${i.toString(36).padStart(20, '0')}`);
    for (const id of ids) {
      const l = periodLimit(id, 1, light, false);
      const h = periodLimit(id, 1, heavy, false);
      expect(l).toBeGreaterThanOrEqual(9);
      expect(l).toBeLessThan(17);
      expect(h).toBeGreaterThanOrEqual(22);
      expect(h).toBeLessThan(36);
      expect(periodLimit(id, 1, light, true)).toBe(Math.ceil(l / 2));
    }
    // jogos diferentes não duram todos o mesmo tanto
    expect(new Set(ids.map((id) => periodLimit(id, 1, light, false))).size).toBeGreaterThan(3);
  });

  it('conta só as ações do período em andamento', () => {
    const events = [ev(1, 'MATCH_START'), ev(2, 'ACTION'), ev(3, 'ACTION'), ev(4, 'PERIOD_END'), ev(5, 'PERIOD_START'), ev(6, 'ACTION'), ev(7, 'CLOCK_STOP')];
    expect(actionsInPeriod(events)).toBe(1);
    expect(actionsInPeriod(events.slice(0, 3))).toBe(2);
    expect(actionsInPeriod([])).toBe(0);
  });
});
