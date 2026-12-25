// SPDX-License-Identifier: AGPL-3.0-or-later

import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { z } from 'zod';
import { AdminController } from './admin/AdminController';
import { AuthController } from './auth/AuthController';
import { type AppEnv, createAuthMiddleware, requireAuth } from './auth/AuthMiddleware';
import { AuthService } from './auth/AuthService';
import { MfaController, SUDO_MODE_HEADER } from './auth/MfaController';
import { MfaService } from './auth/MfaService';
import { OidcService } from './auth/OidcService';
import { PasskeyBridgeController } from './auth/PasskeyBridgeController';
import type { AppConfig } from './config/Config';
import { APIErrorCodes } from './core/Constants';
import {
  BadRequestError,
  ConflictError,
  errorHandler,
  notFoundHandler,
  NotFoundError,
  ValidationError,
} from './core/Errors';
import type { SnowflakeGenerator } from './core/Snowflake';
import type { AppDatabase } from './db/Database';
import { createEmailDriver, type EmailDriver } from './email/EmailDriver';
import { GuildController } from './guild/GuildController';
import { GuildExtensionsController } from './guild/GuildExtensionsController';
import { GuildService } from './guild/GuildService';
import { BotService } from './ecosystem/BotService';
import { EcosystemController } from './ecosystem/EcosystemController';
import { FavoritesController } from './ecosystem/FavoritesController';
import { OAuth2Controller } from './ecosystem/OAuth2Controller';
import { SocialController } from './social/SocialController';
import { SocialService } from './social/SocialService';
import { GatewayController } from './gateway/GatewayController';
import {
  InstanceController,
  type PushConfigProviderHook,
  type SsoProviderHook,
} from './instance/InstanceController';
import { OpenApiController } from './instance/OpenApiController';
import { ExpressionController } from './guild/ExpressionController';
import { AssetController } from './media/AssetController';
import { AssetService } from './media/AssetService';
import { ExternalMediaController } from './media/ExternalMediaController';
import { createOutboundServices, type OutboundServices } from './media/Outbound';
import { GifController } from './ecosystem/GifController';
import { AttachmentController } from './media/AttachmentController';
import { AttachmentService } from './media/AttachmentService';
import { MessageController } from './message/MessageController';
import { AnnouncementService } from './message/AnnouncementService';
import { MessageService } from './message/MessageService';
import { AuditLogService } from './moderation/AuditLogService';
import { ModerationController } from './moderation/ModerationController';
import { ModerationService } from './moderation/ModerationService';
import { ReportFlowsController } from './moderation/ReportFlowsController';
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
  /** DNS TXT lookup for domain connections, replaceable in tests. */
  resolveTxt?: (hostname: string) => Promise<string[][]>;
  messageService?: MessageService;
  /** Without this, sending messages never contacts other sites. */
  outbound?: OutboundServices;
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
  const assetService = new AssetService(deps.db, storageDriver);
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
      assetService,
      store: deps.store,
    });
  const outbound = deps.outbound ?? createOutboundServices(deps.config, deps.db);
  const messageService =
    deps.messageService ??
    new MessageService({
      db: deps.db,
      linkPreviews: deps.outbound?.linkPreviews,
      snowflakes: deps.snowflakes,
      store: deps.store,
      bus: deps.bus,
      attachmentService,
      auditLogService,
    });
  const announcementService = new AnnouncementService({
    db: deps.db,
    snowflakes: deps.snowflakes,
    store: deps.store,
    bus: deps.bus,
    messageService,
    attachmentService,
    assetService,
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
        allowHeaders: [
          'Content-Type',
          'Authorization',
          'X-Audit-Log-Reason',
          'X-Requested-With',
          SUDO_MODE_HEADER,
        ],
        exposeHeaders: [SUDO_MODE_HEADER, 'Retry-After'],
        allowMethods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
      }),
    );
  }

  routes.use('*', createAuthMiddleware(authService));

  InstanceController(routes, {
    config: deps.config,
    db: deps.db,
    ssoProvider: deps.ssoProvider ?? (() => oidcService.getPublicStatus()),
    pushConfigProvider: deps.pushConfigProvider ?? (() => pushDispatcher.getPushDiscoveryConfig()),
  });
  OpenApiController(routes, { config: deps.config });
  const mfaService = new MfaService({
    db: deps.db,
    snowflakes: deps.snowflakes,
    store: deps.store,
    config: deps.config,
    email: emailDriver,
  });
  AuthController(routes, { authService, oidcService, mfaService, assetService, config: deps.config });
  MfaController(routes, { mfaService, authService });
  PasskeyBridgeController(routes, {
    store: deps.store,
    mfaService,
    authService,
    config: deps.config,
  });
  FavoritesController(routes, {
    db: deps.db,
    snowflakes: deps.snowflakes,
    storageDriver,
    attachmentService,
    publicUrl: deps.config.server.publicUrl,
  });
  const socialService = new SocialService({
    db: deps.db,
    config: deps.config,
    authService,
    snowflakes: deps.snowflakes,
    bus: deps.bus,
    messageService,
  });
  SocialController(routes, { socialService, authService, mfaService, assetService, config: deps.config });
  GatewayController(routes, { config: deps.config });
  GuildController(routes, { guildService, mfaService, assetService, attachmentService });
  ExpressionController(routes, {
    db: deps.db,
    snowflakes: deps.snowflakes,
    bus: deps.bus,
    guildService,
    assetService,
    auditLogService,
  });
  GuildExtensionsController(routes, {
    db: deps.db,
    snowflakes: deps.snowflakes,
    bus: deps.bus,
    guildService,
    messageService,
    announcementService,
    mfaService,
    assetService,
    attachmentService,
    externalMedia: deps.outbound?.linkPreviews && deps.outbound.externalMedia,
  });
  const botService = new BotService({
    db: deps.db,
    snowflakes: deps.snowflakes,
    bus: deps.bus,
    authService,
    guildService,
    assetService,
    auditLogService,
  });
  OAuth2Controller(routes, {
    botService,
    publicUrl: deps.config.server.publicUrl,
    db: deps.db,
    snowflakes: deps.snowflakes,
    store: deps.store,
    authService,
  });
  EcosystemController(routes, {
    db: deps.db,
    snowflakes: deps.snowflakes,
    bus: deps.bus,
    store: deps.store,
    guildService,
    attachmentService,
    resolveTxt: deps.resolveTxt,
    authService,
    botService,
    mfaService,
  });
  ModerationController(routes, { moderationService, auditLogService, assetService, liveKitService });
  ReportFlowsController(routes, { db: deps.db, snowflakes: deps.snowflakes });
  AssetController(routes, { assetService });
  ExternalMediaController(routes, { externalMedia: outbound.externalMedia });
  GifController(routes, { ...outbound, store: deps.store });
  AttachmentController(routes, { attachmentService, config: deps.config });
  MessageController(routes, { messageService, announcementService, attachmentService });
  SearchController(routes, { searchService });
  VoiceController(routes, { liveKitService });
  PushController(routes, { pushDispatcher });
  if (deps.config.admin.webEnabled) {
    AdminController(routes, {
      config: deps.config,
      db: deps.db,
      bus: deps.bus,
      guildService,
      oidcService,
      store: deps.store,
      snowflakes: deps.snowflakes,
      liveKitService,
      attachmentService,
      assetService,
    });
  }

  const CreateReportSchema = z.object({
    target_type: z.enum(['user', 'guild', 'message']),
    target_id: z.string().min(1),
    guild_id: z.string().min(1).optional(),
    channel_id: z.string().min(1).optional(),
    reason: z.string().trim().min(1).max(1000),
  });

  const TARGET_TABLE_BY_TYPE: Record<'user' | 'guild' | 'message', string> = {
    user: 'users',
    guild: 'guilds',
    message: 'messages',
  };

  routes.post('/reports', requireAuth, async (ctx) => {
    const user = ctx.get('user')!;
    let raw: unknown;
    try {
      raw = await ctx.req.json();
    } catch {
      throw new BadRequestError({
        code: APIErrorCodes.INVALID_FORM_BODY,
        message: 'Invalid JSON request body',
      });
    }
    const parsed = CreateReportSchema.safeParse(raw);
    if (!parsed.success) {
      throw ValidationError.fromZodError(parsed.error);
    }

    const { target_type, target_id, guild_id, channel_id, reason } = parsed.data;
    const targetTable = TARGET_TABLE_BY_TYPE[target_type];
    const targetRow = deps.db.sqlite
      .query(`SELECT id FROM ${targetTable} WHERE id = ?`)
      .get(target_id) as { id: string } | null;
    if (!targetRow) {
      throw new NotFoundError({ message: `Target ${target_type} not found` });
    }

    const report = deps.db.writeTransaction(() => {
      if (guild_id !== undefined) {
        const guildRow = deps.db.sqlite
          .query('SELECT id FROM guilds WHERE id = ?')
          .get(guild_id) as { id: string } | null;
        if (!guildRow) {
          throw new NotFoundError({ message: 'Guild not found' });
        }
      }

      if (channel_id !== undefined) {
        const channelRow = deps.db.sqlite
          .query('SELECT id FROM channels WHERE id = ?')
          .get(channel_id) as { id: string } | null;
        if (!channelRow) {
          throw new NotFoundError({ message: 'Channel not found' });
        }
      }

      const existingOpen = deps.db.sqlite
        .query(
          "SELECT id FROM reports WHERE reporter_id = ? AND target_type = ? AND target_id = ? AND status = 'open'",
        )
        .get(user.id, target_type, target_id) as { id: string } | null;
      if (existingOpen) {
        throw new ConflictError({
          code: 'REPORT_ALREADY_OPEN',
          message: 'An open report for this target already exists',
        });
      }

      const id = deps.snowflakes.generateString();
      deps.db.sqlite
        .query(
          `INSERT INTO reports (id, reporter_id, target_type, target_id, guild_id, channel_id, reason)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(id, user.id, target_type, target_id, guild_id ?? null, channel_id ?? null, reason);

      return deps.db.sqlite.query('SELECT * FROM reports WHERE id = ?').get(id);
    });

    return ctx.json(report, 201);
  });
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
  // Desktop clients append /v{api_code_version} to endpoints.api (which ends with /v1), producing /v1/v1/*
  app.route('/v1/v1', routes);
  app.route('/v1', routes);
  app.route('/', routes);

  return app;
}
