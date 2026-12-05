// SPDX-License-Identifier: AGPL-3.0-or-later

import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { AdminController } from './admin/AdminController';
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
import { GatewayController } from './gateway/GatewayController';
import {
  InstanceController,
  type PushConfigProviderHook,
  type SsoProviderHook,
} from './instance/InstanceController';
import { AttachmentController } from './media/AttachmentController';
import { AttachmentService } from './media/AttachmentService';
import { MessageController } from './message/MessageController';
import { MessageService } from './message/MessageService';
import { AuditLogService } from './moderation/AuditLogService';
import { ModerationController } from './moderation/ModerationController';
import { ModerationService } from './moderation/ModerationService';
import { PushController } from './push/PushController';
import { PushDispatcher } from './push/PushDispatcher';
import type { EphemeralStore } from './runtime/EphemeralStore';
import type { EventBus } from './runtime/EventBus';
import { SearchController } from './search/SearchController';
import { SearchService } from './search/SearchService';
import { LocalStorageDriver } from './storage/LocalStorageDriver';
import type { StorageDriver } from './storage/StorageDriver';
import { LiveKitService } from './voice/LiveKitService';
import { VoiceController } from './voice/VoiceController';

export interface HttpAppDeps {
  config: AppConfig;
  db: AppDatabase;
  snowflakes: SnowflakeGenerator;
  store: EphemeralStore;
  bus?: EventBus;
  emailDriver?: EmailDriver;
  storageDriver?: StorageDriver;
  authService?: AuthService;
  oidcService?: OidcService;
  guildService?: GuildService;
  attachmentService?: AttachmentService;
  messageService?: MessageService;
  searchService?: SearchService;
  liveKitService?: LiveKitService;
  auditLogService?: AuditLogService;
  moderationService?: ModerationService;
  pushDispatcher?: PushDispatcher;
  ssoProvider?: SsoProviderHook;
  pushConfigProvider?: PushConfigProviderHook;
  registerRoutes?: (
    routes: Hono<AppEnv>,
    context: {
      authService: AuthService;
      emailDriver: EmailDriver;
      guildService: GuildService;
      attachmentService: AttachmentService;
      messageService: MessageService;
      searchService: SearchService;
      liveKitService: LiveKitService;
      auditLogService: AuditLogService;
      moderationService: ModerationService;
      pushDispatcher: PushDispatcher;
    },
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
      bus: deps.bus,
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

  const storageDriver = deps.storageDriver ?? new LocalStorageDriver(deps.config.media.dataDir);
  const attachmentService =
    deps.attachmentService ??
    new AttachmentService({
      db: deps.db,
      config: deps.config,
      snowflakes: deps.snowflakes,
      storage: storageDriver,
    });
  const auditLogService =
    deps.auditLogService ??
    new AuditLogService({
      db: deps.db,
      snowflakes: deps.snowflakes,
      bus: deps.bus,
    });
  const moderationService =
    deps.moderationService ??
    new ModerationService({
      db: deps.db,
      snowflakes: deps.snowflakes,
      bus: deps.bus,
      auditLogService,
      attachmentService,
      store: deps.store,
    });
  const guildService =
    deps.guildService ??
    new GuildService({
      db: deps.db,
      snowflakes: deps.snowflakes,
      bus: deps.bus,
      auditLogService,
      attachmentService,
      store: deps.store,
    });
  const messageService =
    deps.messageService ??
    new MessageService({
      db: deps.db,
      snowflakes: deps.snowflakes,
      store: deps.store,
      bus: deps.bus,
      attachmentService,
      auditLogService,
    });
  const searchService =
    deps.searchService ??
    new SearchService({
      db: deps.db,
      attachmentService,
    });
  const liveKitService =
    deps.liveKitService ??
    new LiveKitService({
      db: deps.db,
      config: deps.config,
      store: deps.store,
      bus: deps.bus,
      snowflakes: deps.snowflakes,
    });
  const pushDispatcher =
    deps.pushDispatcher ??
    new PushDispatcher({
      db: deps.db,
      config: deps.config,
      bus: deps.bus,
      store: deps.store,
      snowflakes: deps.snowflakes,
    });
  if (!deps.pushDispatcher && deps.bus) {
    pushDispatcher.start();
  }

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
    pushConfigProvider: deps.pushConfigProvider ?? (() => pushDispatcher.getPushDiscoveryConfig()),
  });
  AuthController(routes, { authService, oidcService, config: deps.config });
  GatewayController(routes, { config: deps.config, db: deps.db });
  GuildController(routes, { guildService });
  ModerationController(routes, { moderationService, auditLogService });
  AttachmentController(routes, { attachmentService, config: deps.config });
  MessageController(routes, { messageService });
  SearchController(routes, { searchService });
  VoiceController(routes, { liveKitService });
  PushController(routes, { pushDispatcher });
  if (deps.config.admin.webEnabled) {
    AdminController(routes, {
      config: deps.config,
      db: deps.db,
      bus: deps.bus,
      guildService,
    });
  }
  deps.registerRoutes?.(routes, {
    authService,
    emailDriver,
    guildService,
    attachmentService,
    messageService,
    searchService,
    liveKitService,
    auditLogService,
    moderationService,
    pushDispatcher,
  });

  const app = new Hono<AppEnv>({ strict: true });
  app.onError(errorHandler);
  app.notFound(notFoundHandler);
  app.route('/v1', routes);
  app.route('/', routes);

  return app;
}
