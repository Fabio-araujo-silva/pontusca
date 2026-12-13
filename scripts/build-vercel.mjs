// Monta .vercel/output (Build Output API v3) pra rodar o PONTUSCA na Vercel:
// o front como arquivo estático + a API inteira (Nest) numa função Node só.
//
// Na Vercel o banco é Postgres (Neon). O schema.prisma do repo continua sendo o
// de SQLite (dev local e Docker); daqui sai a versão Postgres dele, gerada na
// hora — a única diferença é o provider. Explicação completa: docs/vercel.md.
//
// Uso local:  npm run build:vercel  →  npx vercel deploy --prebuilt --prod
// Na Vercel:  é o buildCommand do vercel.json (roda sozinho a cada push).
import { execSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const out = join(root, '.vercel', 'output');
const func = join(out, 'functions', 'api.func');
const pgSchema = join(root, 'api', 'prisma', 'postgres', 'schema.prisma');
const onVercel = !!process.env.VERCEL;
const dbUrl = process.env.DATABASE_URL ?? '';
const hasDb = /^postgres(ql)?:/i.test(dbUrl);
// sem a URL direta (sem pooler), usa a mesma: db push precisa de uma das duas
const dbEnv = { DATABASE_URL: dbUrl || 'postgresql://build:build@localhost:5432/build', DATABASE_URL_UNPOOLED: process.env.DATABASE_URL_UNPOOLED || dbUrl || 'postgresql://build:build@localhost:5432/build' };

const run = (cmd, env = {}) => {
  console.log(`\n$ ${cmd}`);
  execSync(cmd, { cwd: root, stdio: 'inherit', env: { ...process.env, ...env } });
};
const swap = (text, from, to) => {
  if (!text.includes(from)) throw new Error(`schema.prisma mudou: não achei "${from}"`);
  return text.replace(from, to);
};

rmSync(out, { recursive: true, force: true });
mkdirSync(func, { recursive: true });

// 1. schema Postgres + cliente do Prisma (com o motor do Linux da Vercel)
let schema = readFileSync(join(root, 'api', 'prisma', 'schema.prisma'), 'utf8').replace(/\r\n/g, '\n');
schema = swap(schema, 'provider = "prisma-client-js"', 'provider      = "prisma-client-js"\n  binaryTargets = ["native", "rhel-openssl-3.0.x"]');
schema = swap(schema, 'provider = "sqlite"', 'provider  = "postgresql"');
schema = swap(schema, 'url      = env("DATABASE_URL")', 'url       = env("DATABASE_URL")\n  directUrl = env("DATABASE_URL_UNPOOLED")');
mkdirSync(dirname(pgSchema), { recursive: true });
writeFileSync(pgSchema, `// GERADO por scripts/build-vercel.mjs a partir de ../schema.prisma. Não edite.\n${schema}`);
run(`npx prisma generate --schema "${pgSchema}"`, dbEnv);

try {
  // 2. tabelas em dia (só em produção: prévia de branch não mexe no banco)
  const touchDb = hasDb && (!onVercel || process.env.VERCEL_ENV === 'production');
  if (touchDb) run(`npx prisma db push --skip-generate --schema "${pgSchema}"`, dbEnv);
  else console.log('\n(sem DATABASE_URL de Postgres ou fora de produção: banco não foi tocado)');

  // 3. front, com tempo real por consulta (na Vercel não existe WebSocket)
  run('npm run build -w web', { VITE_LIVE: 'poll' });
  cpSync(join(root, 'web', 'dist'), join(out, 'static'), { recursive: true, filter: (src) => !src.endsWith('.map') });

  // 4. API: o Nest compila com tsc (os decorators precisam dele) e o esbuild junta tudo num arquivo
  run('npm run build -w api');
  if (touchDb) run('node api/dist/seed/seed.js', { ...dbEnv, NODE_ENV: 'production' });
  await build({
    entryPoints: [join(root, 'api', 'dist', 'vercel.js')],
    outfile: join(func, 'index.js'),
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node22',
    keepNames: true,
    // o cliente do Prisma vai copiado ao lado (tem binário); o resto são opcionais que o Nest e o ws só tentam carregar
    external: ['@prisma/client', '.prisma/client', '@nestjs/microservices', '@nestjs/microservices/*', '@nestjs/platform-fastify', '@fastify/static', 'fastify', 'class-validator', 'class-transformer', 'class-transformer/*', 'bufferutil', 'utf-8-validate'],
    logLevel: 'info',
  });

  // 5. cliente do Prisma dentro da função: só o que roda no Linux da Vercel
  // (o pacote traz runtimes pra outros bancos e pro navegador: ~25 MB que a função não usa)
  const skip = /(\.d\.ts|\.map|\.wasm|\.md|\.mjs)$|query_engine-windows|libquery_engine-(?!rhel-openssl-3\.0\.x)|query_compiler_bg|[\\/](generator-build|scripts)([\\/]|$)|[\\/]runtime[\\/](binary|client)\.js$|(^|[\\/])(edge|wasm|react-native|index-browser|query_engine_bg|wasm-[a-z-]+loader)[^\\/]*$/;
  const copy = (from, to) => cpSync(from, to, { recursive: true, filter: (src) => !skip.test(src) });
  copy(join(root, 'node_modules', '.prisma', 'client'), join(func, 'node_modules', '.prisma', 'client'));
  copy(join(root, 'node_modules', '@prisma', 'client'), join(func, 'node_modules', '@prisma', 'client'));
  const engine = join(func, 'node_modules', '.prisma', 'client', 'libquery_engine-rhel-openssl-3.0.x.so.node');
  if (!existsSync(engine)) throw new Error(`faltou o motor do Prisma pro Linux da Vercel (${basename(engine)})`);

  writeFileSync(
    join(func, '.vc-config.json'),
    JSON.stringify(
      {
        runtime: 'nodejs22.x',
        handler: 'index.js',
        launcherType: 'Nodejs',
        shouldAddHelpers: false,
        supportsResponseStreaming: true,
        // o robô do sandbox anda em laços de até ~50 s depois da resposta
        maxDuration: 90,
        // perto do banco (cada lance são algumas idas e voltas até ele)
        ...(process.env.FUNCTION_REGION && { regions: [process.env.FUNCTION_REGION] }),
      },
      null,
      2,
    ),
  );

  // 6. rotas: /api/* vai pra função; o resto é o app (SPA)
  writeFileSync(
    join(out, 'config.json'),
    JSON.stringify(
      {
        version: 3,
        routes: [
          { src: '^/assets/(.*)$', headers: { 'cache-control': 'public, max-age=31536000, immutable' }, continue: true },
          { src: '^/api(/.*)?$', dest: '/api' },
          { handle: 'filesystem' },
          { src: '^/(.*)$', dest: '/index.html' },
        ],
      },
      null,
      2,
    ),
  );
  console.log('\npronto:', out);
} finally {
  // na sua máquina, devolve o cliente do Prisma pro SQLite (senão o `npm run dev` para de funcionar)
  if (!onVercel && !process.env.KEEP_PG_CLIENT) run('npx prisma generate --schema api/prisma/schema.prisma');
}
