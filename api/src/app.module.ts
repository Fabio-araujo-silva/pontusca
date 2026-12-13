import { Module } from '@nestjs/common';
import { ServeStaticModule } from '@nestjs/serve-static';
import { existsSync } from 'fs';
import { join } from 'path';
import { AthletesController, InstitutionsController, SportsController, TournamentsController, UsersController } from './admin/catalog.controller';
import { DashboardController, MatchesController } from './admin/matches.controller';
import { ScoringController } from './admin/scoring.controller';
import { AuthModule } from './auth/auth';
import { ClientLogController } from './common/http-log';
import { LiveGateway } from './live/live.gateway';
import { LiveBus, LiveService } from './live/live.service';
import { MesaController } from './live/mesa.controller';
import { LivePollController, Outbox, SandboxPump } from './live/outbox';
import { PresenceService, WatchController } from './live/presence';
import { PrismaModule } from './prisma/prisma.service';
import { FeedService, HealthController, PublicController } from './public/public.controller';
import { SandboxController } from './sandbox/sandbox.controller';
import { SandboxService } from './sandbox/sandbox.service';
import { StandingsService } from './standings/standings.service';

// Em produção o próprio Nest serve o front buildado (web/dist) com fallback de SPA.
const WEB_DIST = [join(__dirname, '..', '..', 'web', 'dist'), join(__dirname, '..', 'public')].find((p) => existsSync(p));

@Module({
  imports: [
    PrismaModule,
    AuthModule,
    ...(WEB_DIST
      ? [
          ServeStaticModule.forRoot({
            rootPath: WEB_DIST,
            exclude: ['/api/(.*)', '/socket.io/(.*)'],
            serveStaticOptions: {
              index: false,
              // assets com hash no nome: cache eterno; index.html: sempre revalida (deploy novo chega na hora)
              setHeaders: (res, path) => res.setHeader('Cache-Control', /[\\/]assets[\\/]/.test(path) ? 'public, max-age=31536000, immutable' : 'no-cache'),
            },
          }),
        ]
      : []),
  ],
  controllers: [
    HealthController,
    PublicController,
    MesaController,
    InstitutionsController,
    SportsController,
    TournamentsController,
    AthletesController,
    UsersController,
    MatchesController,
    DashboardController,
    ScoringController,
    SandboxController,
    ClientLogController,
    LivePollController,
    WatchController,
  ],
  providers: [LiveBus, LiveService, LiveGateway, Outbox, SandboxPump, PresenceService, FeedService, StandingsService, SandboxService],
})
export class AppModule {}
