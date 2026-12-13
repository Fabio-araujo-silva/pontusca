/// <reference types="vite/client" />
interface ImportMetaEnv {
  readonly VITE_ADMIN_PATH?: string;
  /** 'poll' = tempo real por consulta a /api/live (Vercel); sem valor = socket.io */
  readonly VITE_LIVE?: string;
}
