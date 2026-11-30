// SPDX-License-Identifier: AGPL-3.0-or-later

import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { AuthController } from './auth/AuthController';
import { type AppEnv, createAuthMiddleware } from './auth/AuthMiddleware';
import { AuthService } from './auth/AuthService';
import { OidcService } from './auth/OidcService';
import type { AppConfig } from './config/Config';
import { errorHandler, notFoundHandler } from './core/Errors';
import type { SnowflakeGenerator } from './core/Snowflake';
import type { AppDatabase } from './db/Database';
import { createEmailDriver, type EmailDriver } from './email/EmailDriver';
import { GuildController } from './guild/GuildController';
import { GuildService } from './guild/GuildService';
import {
  InstanceController,
  type PushConfigProviderHook,
  type SsoProviderHook,
} from './instance/InstanceController';
import type { EphemeralStore } from './runtime/EphemeralStore';
import type { EventBus } from './runtime/EventBus';

export interface HttpAppDeps {
  config: AppConfig;
  db: AppDatabase;
  snowflakes: SnowflakeGenerator;
  store: EphemeralStore;
  bus?: EventBus;
  emailDriver?: EmailDriver;
  authService?: AuthService;
  oidcService?: OidcService;
  guildService?: GuildService;
  ssoProvider?: SsoProviderHook;
  pushConfigProvider?: PushConfigProviderHook;
  registerRoutes?: (
    routes: Hono<AppEnv>,
    context: { authService: AuthService; emailDriver: EmailDriver; guildService: GuildService },
  ) => void;
}

/** Builds the Hono HTTP application and mounts all API routes at both `/v1` and `/`. */
export function createHttpApp(deps: HttpAppDeps): Hono<AppEnv> {
  const emailDriver = deps.emailDriver ?? createEmailDriver(deps.config);
  const authService =
    deps.authService ??
    new AuthService({
      db: deps.db,
      config: deps.config,
      snowflakes: deps.snowflakes,
      store: deps.store,
      email: emailDriver,
    });
  const oidcService =
    deps.oidcService ??
    new OidcService({
      db: deps.db,
      config: deps.config,
      snowflakes: deps.snowflakes,
      store: deps.store,
      authService,
    });

  const guildService =
    deps.guildService ??
    new GuildService({
      db: deps.db,
      snowflakes: deps.snowflakes,
      bus: deps.bus,
    });

  const routes = new Hono<AppEnv>({ strict: true });
  routes.onError(errorHandler);
  routes.notFound(notFoundHandler);

  routes.use(
    '/.well-known/fluxer',
    cors({
      origin: '*',
      allowMethods: ['GET', 'HEAD', 'OPTIONS'],
      allowHeaders: ['Accept', 'Content-Type', 'If-Modified-Since', 'If-None-Match'],
      exposeHeaders: ['ETag', 'Last-Modified'],
    }),
  );

  if (deps.config.server.corsOrigins.length > 0) {
    routes.use(
      '*',
      cors({
        origin: deps.config.server.corsOrigins,
        allowHeaders: ['Content-Type', 'Authorization', 'X-Audit-Log-Reason', 'X-Requested-With'],
        allowMethods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
      }),
    );
  }

  routes.use('*', createAuthMiddleware(authService));

  InstanceController(routes, {
    config: deps.config,
    ssoProvider: deps.ssoProvider ?? (() => oidcService.getPublicStatus()),
    pushConfigProvider: deps.pushConfigProvider,
  });
  AuthController(routes, { authService, oidcService, config: deps.config });
  GuildController(routes, { guildService });
  deps.registerRoutes?.(routes, { authService, emailDriver, guildService });

  const app = new Hono<AppEnv>({ strict: true });
  app.onError(errorHandler);
  app.notFound(notFoundHandler);
  app.route('/v1', routes);
  app.route('/', routes);

  return app;
}
