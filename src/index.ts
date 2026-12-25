// SPDX-License-Identifier: AGPL-3.0-or-later

import { runCli } from './admin/CliCommands';
import { createHttpApp } from './app';
import { AuthService } from './auth/AuthService';
import { OidcService } from './auth/OidcService';
import type { AppConfig } from './config/Config';
import { SnowflakeGenerator } from './core/Snowflake';
import { openDatabase } from './db/Database';
import { createEmailDriver } from './email/EmailDriver';
import { GatewayServer } from './gateway/GatewayServer';
import { GuildService } from './guild/GuildService';
import { AssetService } from './media/AssetService';
import { createOutboundServices } from './media/Outbound';
import { AttachmentService } from './media/AttachmentService';
import { MessageService } from './message/MessageService';
import { AuditLogService } from './moderation/AuditLogService';
import { ModerationService } from './moderation/ModerationService';
import { PushDispatcher } from './push/PushDispatcher';
import { EphemeralStore } from './runtime/EphemeralStore';
import { EventBus } from './runtime/EventBus';
import { SearchService } from './search/SearchService';
import { LocalStorageDriver } from './storage/LocalStorageDriver';
import { Supervisor } from './supervisor/Supervisor';
import { LiveKitService } from './voice/LiveKitService';

export interface RunningServer {
  stop: () => Promise<void>;
  port: number;
  host: string;
}

/** Boots the Nanofluxer HTTP + WebSocket Gateway server and all background services. */
export function startNanofluxerServer(config: AppConfig): RunningServer & { livekitSecret: string } {
  const db = openDatabase(config.db.path, {
    busyTimeoutMs: config.db.busyTimeoutMs,
    appVersion: config.version,
  });
  const snowflakes = new SnowflakeGenerator({ workerId: 1 });
  const store = new EphemeralStore();
  const bus = new EventBus();
  const emailDriver = createEmailDriver(config);
  const storageDriver = new LocalStorageDriver(config.media.dataDir);

  const authService = new AuthService({ db, config, snowflakes, store, email: emailDriver, bus });
  const oidcService = new OidcService({ db, config, snowflakes, store, authService });
  const attachmentService = new AttachmentService({ db, config, snowflakes, storage: storageDriver });
  const auditLogService = new AuditLogService({ db, snowflakes, bus });
  const moderationService = new ModerationService({
    db,
    snowflakes,
    bus,
    auditLogService,
    attachmentService,
    store,
  });
  const assetService = new AssetService(db, storageDriver);
  const guildService = new GuildService({
    db,
    snowflakes,
    bus,
    auditLogService,
    attachmentService,
    assetService,
    store,
  });
  const outbound = createOutboundServices(config, db);
  const messageService = new MessageService({
    db,
    linkPreviews: outbound.linkPreviews,
    snowflakes,
    store,
    bus,
    attachmentService,
    auditLogService,
  });
  const searchService = new SearchService({ db, attachmentService });
  const liveKitService = new LiveKitService({ db, config, store, bus, snowflakes });
  const pushDispatcher = new PushDispatcher({ db, config, bus, store, snowflakes });
  pushDispatcher.start();
  assetService.importInlineImages().catch((error: unknown) => {
    console.error('Could not convert pictures from an older version:', error);
  });
  attachmentService.measureOlderFiles().catch((error: unknown) => {
    console.error('Could not measure files from an older version:', error);
  });

  const gateway = new GatewayServer({
    db,
    authService,
    store,
    bus,
    liveKitService,
  });

  const app = createHttpApp({
    config,
    db,
    snowflakes,
    store,
    bus,
    emailDriver,
    storageDriver,
    authService,
    oidcService,
    guildService,
    attachmentService,
    messageService,
    outbound,
    searchService,
    liveKitService,
    auditLogService,
    moderationService,
    pushDispatcher,
  });

  const server = Bun.serve({
    hostname: config.server.host,
    port: config.server.port,
    fetch(req, srv) {
      if (gateway.handleUpgrade(req, srv)) {
        return undefined;
      }
      return app.fetch(req);
    },
    websocket: gateway.websocket,
  });

  return {
    host: config.server.host,
    port: server.port ?? config.server.port,
    livekitSecret: liveKitService.getApiSecret(),
    stop: async () => {
      server.stop(true);
      gateway.dispose();
      pushDispatcher.stop();
      store.dispose();
      db.close();
    },
  };
}

async function waitForShutdown(onShutdown: () => Promise<void>): Promise<void> {
  await new Promise<void>((resolve) => {
    let shuttingDown = false;
    const trigger = () => {
      if (shuttingDown) return;
      shuttingDown = true;
      void onShutdown().finally(() => resolve());
    };
    process.on('SIGINT', trigger);
    process.on('SIGTERM', trigger);
  });
}

if (import.meta.main) {
  const result = await runCli(process.argv.slice(2), {
    startServer: async (config) => {
      const running = startNanofluxerServer(config);
      console.log(`Nanofluxer v${config.version} listening on http://${running.host}:${running.port}`);
      await waitForShutdown(running.stop);
    },
    startSupervisor: async (config, options) => {
      const running = startNanofluxerServer(config);
      const supervisor = new Supervisor({
        config,
        runtimeDir: options.runtimeDir,
        livekitSecret: running.livekitSecret,
        enableLivekit: options.enableLivekit,
        enableCaddy: options.enableCaddy,
      });
      const files = supervisor.start();
      console.log(
        `Nanofluxer supervisor v${config.version} listening on http://${running.host}:${running.port} (configs: ${files.runtimeDir})`,
      );
      await waitForShutdown(async () => {
        await supervisor.stop();
        await running.stop();
      });
    },
  });

  if (result.stdout) process.stdout.write(result.stdout);
  if (result.stderr) process.stderr.write(result.stderr);
  process.exit(result.exitCode);
}
