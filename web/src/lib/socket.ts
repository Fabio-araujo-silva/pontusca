// Tempo real. Um jeito só de usar (useRooms, useSocketEvent, useConnected...)
// e dois transportes por baixo, escolhidos no build:
//
//  - socket (padrão): socket.io no namespace /live. Servidor comum (npm run dev,
//    Docker/Fly), onde o Nest mantém a conexão aberta.
//  - consulta (VITE_LIVE=poll): pergunta a /api/live "o que saiu depois do nº X?"
//    a cada poucos segundos. É o modo da Vercel, onde não existe WebSocket. Os
//    eventos chegam com os mesmos nomes e formatos do socket.
import { useEffect, useRef, useState } from 'react';
import { report } from './log';

const POLL = import.meta.env.VITE_LIVE === 'poll';

type Fn = (p: any) => void;
export interface WatchBody {
  off?: boolean;
  sandbox?: boolean;
  open?: string | null;
  watching?: string[];
}

interface Transport {
  join(rooms: string[]): void;
  leave(rooms: string[]): void;
  watch(body: WatchBody): void;
}

const handlers = new Map<string, Set<Fn>>();
const rooms = new Map<string, number>(); // sala -> nº de componentes interessados
const reconnectSubs = new Set<() => void>();
const connectSubs = new Set<() => void>();
const statusSubs = new Set<() => void>();
let connected = false;
let offset = 0; // relógio do servidor - relógio local
let synced = false;
let version = ''; // consulta: último aviso recebido (vai nos pedidos públicos como ?v=)
let transport: Transport | null = null;

function dispatch(event: string, payload: unknown) {
  handlers.get(event)?.forEach((fn) => fn(payload));
}

function setConnected(v: boolean) {
  if (v === connected) return;
  connected = v;
  statusSubs.forEach((fn) => fn());
  if (v) connectSubs.forEach((fn) => fn());
}

/** Quem ficou de fora pode ter perdido lances: avisa pra buscar tudo de novo. */
const resync = () => reconnectSubs.forEach((fn) => fn());

/** O relógio já foi acertado com o servidor? (sem isso, a hora do aparelho pode estar errada) */
export const clockSynced = () => synced;

/** Agora, no relógio do servidor (o cronômetro do jogo depende disso). */
export const serverNow = () => Date.now() + offset;

/**
 * No modo consulta, os pedidos públicos (feed, jogo, classificação) levam o nº do
 * último aviso recebido: o servidor nunca responde com algo mais velho do que o
 * que este aparelho já viu, mesmo passando por cache.
 */
export const withVersion = (path: string) => (POLL && version ? `${path}${path.includes('?') ? '&' : '?'}v=${version}` : path);

// ---------------------------------------------------------------- transporte: socket

function socketTransport(): Transport {
  let socket: import('socket.io-client').Socket | null = null;
  void import('socket.io-client').then(({ io }) => {
    const s = (socket = io('/live', { transports: ['websocket', 'polling'], reconnectionDelay: 800, reconnectionDelayMax: 6000 }));
    const syncTime = () => {
      const t0 = Date.now();
      s.timeout(5000).emit('time', (err: unknown, r: { serverTime: number }) => {
        if (err || !r) return;
        offset = r.serverTime - (t0 + Date.now()) / 2;
        synced = true;
      });
    };
    s.on('hello', (p: { serverTime: number }) => {
      offset = p.serverTime - Date.now();
      syncTime();
    });
    // quedas e voltas da conexão em tempo real (ajuda a explicar "o placar não atualizou")
    let downAt = 0;
    s.on('disconnect', (reason) => {
      downAt = Date.now();
      setConnected(false);
      if (reason !== 'io client disconnect') report('info', 'socket.disconnect', { msg: reason, data: { online: navigator.onLine } });
    });
    s.on('connect_error', (e) => report('warn', 'socket.connect_error', { msg: e.message }));
    s.on('connect', () => {
      const list = [...rooms.keys()];
      if (list.length) s.emit('join', list);
      const was = downAt;
      downAt = 0;
      setConnected(true);
      if (was) {
        report('info', 'socket.reconnect', { data: { downMs: Date.now() - was } });
        resync();
      }
    });
    s.onAny((event: string, payload: unknown) => dispatch(event, payload));
  });
  return {
    join: (list) => void (socket?.connected && socket.emit('join', list)),
    leave: (list) => void (socket?.connected && socket.emit('leave', list)),
    watch: (body) => void socket?.emit('watch', body),
  };
}

// ---------------------------------------------------------------- transporte: consulta

const FAST = 1200; // console do mesário e painel
const SLOW = 2000; // torcida
const WATCH_EVERY = 45_000; // renovação da audiência
const WATCH_GAP = 5000;

function pollTransport(): Transport {
  let cursor = '';
  let timer: ReturnType<typeof setTimeout> | undefined;
  let busy = false;
  let fails = 0;
  let downAt = 0;
  let lastEventAt = Date.now();

  // sem novidade há um tempo = pergunta menos (nada ao vivo agora); qualquer aviso volta ao ritmo
  const pace = () => {
    let fast = false;
    for (const r of rooms.keys()) if (r !== 'feed' && r !== 'feed:sandbox') fast = true;
    const quiet = Date.now() - lastEventAt;
    return (fast ? FAST : SLOW) * (quiet > 180_000 ? 4 : quiet > 45_000 ? 2 : 1) * (0.9 + Math.random() * 0.2);
  };
  const schedule = (ms: number) => {
    clearTimeout(timer);
    timer = setTimeout(() => void tick(), ms);
  };

  async function tick() {
    if (busy) return;
    // aba em segundo plano ou ninguém ouvindo: para de perguntar (volta ao ficar visível / entrar numa sala)
    if (!rooms.size || document.visibilityState === 'hidden') return;
    busy = true;
    try {
      const list = [...rooms.keys()].sort().join(',');
      const t0 = Date.now();
      const res = await fetch(`/api/live?rooms=${encodeURIComponent(list)}${cursor ? `&since=${cursor}` : ''}`, { headers: { accept: 'application/json' } });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const r = (await res.json()) as { cursor: string; events: { e: string; p: unknown }[]; reset?: boolean; serverTime: number };
      const first = !cursor;
      fails = 0;
      cursor = version = r.cursor;
      if (first || r.reset) {
        // resposta que nunca vem de cache: boa pra acertar o relógio
        offset = r.serverTime - (t0 + Date.now()) / 2;
        synced = true;
      }
      if (downAt) {
        report('info', 'socket.reconnect', { data: { downMs: Date.now() - downAt, mode: 'poll' } });
        downAt = 0;
      }
      setConnected(true);
      // primeiro contato: o que foi buscado antes de ter cursor pode estar um instante
      // atrás; `reset`: ficou tempo demais fora. Nos dois casos, busca tudo de novo.
      if (first || r.reset) resync();
      if (r.events.length) {
        lastEventAt = Date.now();
        for (const ev of r.events) dispatch(ev.e, ev.p);
      }
    } catch (e) {
      fails++;
      if (fails >= 2) {
        if (!downAt) {
          downAt = Date.now();
          report('info', 'socket.disconnect', { msg: (e as Error)?.message, data: { online: navigator.onLine, mode: 'poll' } });
        }
        setConnected(false);
      }
    } finally {
      busy = false;
    }
    schedule(fails ? Math.min(8000, 800 * 2 ** fails) : pace());
  }

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') schedule(0);
  });
  window.addEventListener('online', () => schedule(0));

  // ---- audiência por HTTP: uma linha por aba, renovada de tempos em tempos
  const sid = crypto.randomUUID ? crypto.randomUUID().replace(/-/g, '').slice(0, 24) : `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 12)}`;
  let want: WatchBody | null = null;
  let sentAt = 0;
  let sentKey = '';
  let wTimer: ReturnType<typeof setTimeout> | undefined;
  const post = (body: string) => void fetch('/api/public/watch', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body, keepalive: true }).catch(() => undefined);
  const flushWatch = () => {
    clearTimeout(wTimer);
    if (!want) return;
    if (want.off) {
      // saiu do site público: tira a linha (se chegou a existir)
      if (sentKey) post(JSON.stringify({ sid, off: true }));
      sentKey = '';
      want = null;
      return;
    }
    const hidden = document.visibilityState === 'hidden';
    const key = JSON.stringify({ sid, ...want });
    const since = Date.now() - sentAt;
    if (key !== sentKey) {
      // mudou o que está na tela: manda, com um respiro entre envios (rolagem)
      if (since < WATCH_GAP) return void (wTimer = setTimeout(flushWatch, WATCH_GAP - since));
      post(key);
      sentKey = key;
      sentAt = Date.now();
    } else if (since >= WATCH_EVERY && !hidden) {
      post(key);
      sentAt = Date.now();
    }
    // aba escondida não renova: a linha vence sozinha no servidor
    if (!hidden) wTimer = setTimeout(flushWatch, Math.max(1000, WATCH_EVERY - (Date.now() - sentAt)));
  };
  document.addEventListener('visibilitychange', () => document.visibilityState === 'visible' && flushWatch());

  return {
    join: () => schedule(cursor ? 60 : 0),
    leave: () => undefined,
    watch: (body) => {
      want = body;
      flushWatch();
    },
  };
}

function live(): Transport {
  return (transport ??= POLL ? pollTransport() : socketTransport());
}

// ---------------------------------------------------------------- hooks

/** Chamado a cada reconexão (não na primeira conexão). */
export function useOnReconnect(fn: () => void) {
  const ref = useRef(fn);
  ref.current = fn;
  useEffect(() => {
    const f = () => ref.current();
    reconnectSubs.add(f);
    return () => void reconnectSubs.delete(f);
  }, []);
}

export function useRooms(list: (string | null | undefined)[]) {
  const key = list.filter(Boolean).join('|');
  useEffect(() => {
    const t = live();
    const names = key ? key.split('|') : [];
    const fresh = names.filter((r) => !rooms.has(r));
    for (const r of names) rooms.set(r, (rooms.get(r) ?? 0) + 1);
    if (fresh.length) t.join(fresh);
    return () => {
      const gone: string[] = [];
      for (const r of names) {
        const n = (rooms.get(r) ?? 1) - 1;
        if (n <= 0) {
          rooms.delete(r);
          gone.push(r);
        } else rooms.set(r, n);
      }
      if (gone.length) t.leave(gone);
    };
  }, [key]);
}

export function useSocketEvent<T = any>(event: string, handler: (payload: T) => void) {
  const ref = useRef(handler);
  ref.current = handler;
  useEffect(() => {
    live();
    const fn: Fn = (p) => ref.current(p);
    let set = handlers.get(event);
    if (!set) handlers.set(event, (set = new Set()));
    set.add(fn);
    return () => void set.delete(fn);
  }, [event]);
}

export function useConnected() {
  const [on, setOn] = useState(() => (live(), connected));
  useEffect(() => {
    const f = () => setOn(connected);
    statusSubs.add(f);
    f();
    return () => void statusSubs.delete(f);
  }, []);
  return on;
}

// ---------------------------------------------------------------- audiência

/** Conta pro servidor o que está na tela (ver lib/audience.ts). */
export const sendWatch = (body: WatchBody) => live().watch(body);

/** Chamado toda vez que a conexão sobe (inclusive a primeira): reenvia o que depende dela. */
export function onConnect(fn: () => void) {
  live();
  connectSubs.add(fn);
  return () => void connectSubs.delete(fn);
}
