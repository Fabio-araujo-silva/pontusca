// Audiência ("quantos estão vendo"): soma quem está no socket (salas do gateway)
// com quem acompanha por consulta. Estes mandam um aviso de tempos em tempos
// (POST /api/public/watch) que vira uma linha na tabela Presence; linha sem
// renovação há mais de TTL_MS deixa de contar. Nada pessoal: só ids de jogo.
import { Body, Controller, HttpCode, Injectable, Ip, Post } from '@nestjs/common';
import { z } from 'zod';
import { waitUntil } from '../common/env';
import { json, parse } from '../common/util';
import { PrismaService } from '../prisma/prisma.service';
import { LiveGateway, Presence } from './live.gateway';

const TTL_MS = 100_000; // o navegador renova a cada ~45 s
const MATCH_ID = /^[a-z0-9]{10,40}$/;

const WatchBody = z.object({
  sid: z.string().regex(/^[a-z0-9-]{8,40}$/),
  sandbox: z.boolean().optional(),
  open: z.string().regex(MATCH_ID).nullish(),
  watching: z.array(z.string().regex(MATCH_ID)).max(30).optional(),
  off: z.boolean().optional(),
});

@Injectable()
export class PresenceService {
  private cache = new Map<string, { at: number; value: Presence }>();
  private prunedAt = 0;

  constructor(
    private prisma: PrismaService,
    private gateway: LiveGateway,
  ) {}

  async watch(b: z.infer<typeof WatchBody>) {
    if (b.off) {
      await this.prisma.presence.deleteMany({ where: { sid: b.sid } });
      return;
    }
    const data = { env: b.sandbox ? 'sandbox' : 'real', open: b.open ?? null, watching: JSON.stringify(b.watching ?? []), seenAt: new Date() };
    await this.prisma.presence.upsert({ where: { sid: b.sid }, create: { sid: b.sid, ...data }, update: data });
    if (Date.now() - this.prunedAt > 300_000) {
      this.prunedAt = Date.now();
      waitUntil(this.prisma.presence.deleteMany({ where: { seenAt: { lt: new Date(Date.now() - 600_000) } } }));
    }
  }

  async presence(sandbox: boolean): Promise<Presence> {
    const env = sandbox ? 'sandbox' : 'real';
    const out = this.gateway.presence(sandbox);
    const hit = this.cache.get(env);
    let polled = hit && Date.now() - hit.at < 4000 ? hit.value : null;
    if (!polled) {
      const rows = await this.prisma.presence.findMany({ where: { env, seenAt: { gt: new Date(Date.now() - TTL_MS) } }, select: { open: true, watching: true }, take: 20_000 });
      polled = { online: rows.length, matches: {} };
      const slot = (id: string) => (polled!.matches[id] ??= { watching: 0, open: 0 });
      for (const r of rows) {
        const ids = new Set(json<string[]>(r.watching, []));
        if (r.open) {
          ids.add(r.open);
          slot(r.open).open++;
        }
        for (const id of ids) slot(id).watching++;
      }
      this.cache.set(env, { at: Date.now(), value: polled });
    }
    out.online += polled.online;
    for (const [id, m] of Object.entries(polled.matches)) {
      const s = (out.matches[id] ??= { watching: 0, open: 0 });
      s.watching += m.watching;
      s.open += m.open;
    }
    return out;
  }
}

/** Limite simples por IP (cada aba manda ~1 aviso a cada 45 s + mudanças de tela). */
const bucket = new Map<string, { n: number; reset: number }>();
function allow(ip: string) {
  const now = Date.now();
  const b = bucket.get(ip);
  if (!b || b.reset < now) {
    if (bucket.size > 5000) bucket.clear();
    bucket.set(ip, { n: 1, reset: now + 60_000 });
    return true;
  }
  return ++b.n <= 120;
}

@Controller('api/public/watch')
export class WatchController {
  constructor(private presence: PresenceService) {}

  @Post()
  @HttpCode(204)
  async watch(@Body() body: unknown, @Ip() ip: string) {
    const b = parse(WatchBody, body);
    if (!allow(ip)) return;
    await this.presence.watch(b);
  }
}
