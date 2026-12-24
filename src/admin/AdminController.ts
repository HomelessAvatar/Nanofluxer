// SPDX-License-Identifier: AGPL-3.0-or-later

import { createHash, randomBytes } from 'node:crypto';
import { readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AssetService } from '../media/AssetService';
import type { Context, Hono } from 'hono';
import { z } from 'zod';
import { type AppEnv, requireInstanceAdmin } from '../auth/AuthMiddleware';
import type { OidcService } from '../auth/OidcService';
import type { AppConfig } from '../config/Config';
import { getInstanceSettings, updateInstanceSettings } from '../instance/InstanceController';
import { APIErrorCodes, ChannelTypes, HttpStatus, InviteTypes } from '../core/Constants';
import {
  ApiError,
  BadRequestError,
  ConflictError,
  NotFoundError,
  ValidationError,
} from '../core/Errors';
import { SnowflakeGenerator } from '../core/Snowflake';
import type { AppDatabase } from '../db/Database';
import { createEmailDriver } from '../email/EmailDriver';
import type { GuildService } from '../guild/GuildService';
import type { AttachmentService } from '../media/AttachmentService';
import type { EphemeralStore } from '../runtime/EphemeralStore';
import type { EventBus } from '../runtime/EventBus';
import type { LiveKitService } from '../voice/LiveKitService';
import { registerAdminModerationRoutes } from './AdminModerationRoutes';
// @ts-expect-error Bun embeds .ts as text via import attribute for runtime browser transpilation
import adminTs from './web/admin.ts' with { type: 'text' };
import adminHtml from './web/index.html' with { type: 'text' };

export interface AdminControllerDeps {
  config: AppConfig;
  db: AppDatabase;
  bus?: EventBus;
  guildService?: GuildService;
  oidcService?: OidcService;
  store?: EphemeralStore;
  snowflakes?: SnowflakeGenerator;
  liveKitService?: LiveKitService;
  attachmentService?: AttachmentService;
  assetService?: AssetService;
}

const INVITE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';

const EmailTestSchema = z.object({
  to: z.string().trim().email(),
});

const CreateUserSchema = z.object({
  username: z.string().trim().min(2).max(32),
  email: z.string().trim().email(),
  password: z.string().min(8).max(128),
  is_instance_admin: z.boolean().optional().default(false),
  email_verified: z.boolean().optional().default(true),
});

const UserPatchSchema = z
  .object({
    is_instance_admin: z.boolean().optional(),
    disabled: z.boolean().optional(),
    email_verified: z.boolean().optional(),
    password: z.string().min(8).max(128).optional(),
  })
  .refine(
    (data) =>
      data.is_instance_admin !== undefined ||
      data.disabled !== undefined ||
      data.email_verified !== undefined ||
      data.password !== undefined,
    { message: 'At least one field must be provided' },
  );

const AuditLogQuerySchema = z.object({
  guild_id: z.string().regex(/^\d+$/).optional(),
  action_type: z.coerce.number().int().min(0).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
});

const SearchListQuerySchema = z.object({
  q: z.string().optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
  offset: z.coerce.number().int().min(0).default(0),
});

const InviteListQuerySchema = z.object({
  guild_id: z.string().regex(/^\d+$/).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
  offset: z.coerce.number().int().min(0).default(0),
});

const CreateInviteSchema = z.object({
  guild_id: z.string().regex(/^\d+$/),
  channel_id: z.string().regex(/^\d+$/).optional(),
  max_uses: z.coerce.number().int().min(0).max(10000).default(0),
  max_age_seconds: z.coerce.number().int().min(0).max(604800).default(86400),
});

let cachedAdminJs: string | null = null;
function getCompiledAdminJs(): string {
  if (cachedAdminJs === null) {
    const transpiler = new Bun.Transpiler({ loader: 'ts', target: 'browser' });
    cachedAdminJs = transpiler.transformSync(adminTs);
  }
  return cachedAdminJs;
}

function queryCount(db: AppDatabase, sql: string): number {
  const row = db.sqlite.query(sql).get() as { count: number } | null;
  return row?.count ?? 0;
}

function safeQueryCount(db: AppDatabase, sql: string): number {
  try {
    return queryCount(db, sql);
  } catch {
    return 0;
  }
}

function parseJsonStringArray(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === 'string') : [];
  } catch {
    return [];
  }
}

function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, '\\$&');
}

function generateInviteCode(length = 8): string {
  const bytes = randomBytes(length);
  let out = '';
  for (let i = 0; i < length; i++) {
    out += INVITE_ALPHABET[bytes[i]! % INVITE_ALPHABET.length];
  }
  return out;
}

export async function parseJsonBody<T extends z.ZodTypeAny>(ctx: Context, schema: T): Promise<z.infer<T>> {
  let raw: unknown;
  try {
    raw = await ctx.req.json();
  } catch {
    throw new BadRequestError({
      code: APIErrorCodes.INVALID_FORM_BODY,
      message: 'Invalid JSON request body',
    });
  }
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    throw ValidationError.fromZodError(parsed.error);
  }
  return parsed.data;
}

function mapUserRow(row: {
  id: string;
  username: string;
  discriminator: string;
  global_name: string | null;
  email: string | null;
  email_verified: number;
  is_instance_admin: number;
  is_bot: number;
  disabled: number;
  created_at: string;
}) {
  return {
    id: row.id,
    username: row.username,
    discriminator: row.discriminator,
    global_name: row.global_name,
    email: row.email,
    email_verified: Boolean(row.email_verified),
    is_instance_admin: Boolean(row.is_instance_admin),
    is_bot: Boolean(row.is_bot),
    disabled: Boolean(row.disabled),
    created_at: row.created_at,
  };
}

/** Registers optional `/admin` SPA and `/admin/api/*` endpoints (mounted only when `admin.webEnabled === true`). */
export function AdminController(app: Hono<AppEnv>, deps: AdminControllerDeps): void {
  const { config, db } = deps;
  const snowflakes = deps.snowflakes ?? new SnowflakeGenerator({ workerId: 1 });

  app.get('/admin', (ctx) => ctx.html(adminHtml as unknown as string));
  app.get('/admin/', (ctx) => ctx.html(adminHtml as unknown as string));
  app.get('/admin/admin.js', (ctx) => {
    return ctx.body(getCompiledAdminJs(), 200, {
      'Content-Type': 'application/javascript; charset=utf-8',
      'Cache-Control': 'no-store',
    });
  });

  app.use('/admin/api/*', requireInstanceAdmin);

  // ======================== SYSTEM & DIAGNOSTICS ========================

  app.get('/admin/api/status', (ctx) => {
    return ctx.json({
      version: config.version,
      uptime_seconds: Math.floor(process.uptime()),
      server: {
        host: config.server.host,
        port: config.server.port,
        publicUrl: config.server.publicUrl,
        webEnabled: config.admin.webEnabled,
      },
      registration: {
        mode: config.registration.mode,
        requireEmailVerification: config.registration.requireEmailVerification,
      },
      email: {
        driver: config.email.driver,
        from: config.email.from,
      },
      oidc: {
        enabled: config.oidc.enabled,
        providerName: config.oidc.providerName,
        issuerUrl: config.oidc.issuerUrl,
      },
      voice: {
        enabled: config.voice.enabled,
        livekitUrl: config.voice.livekitUrl,
        tcpPort: config.voice.tcpPort,
        udpPort: config.voice.udpPort,
      },
      media: {
        dataDir: config.media.dataDir,
        maxFileSizeBytes: config.media.maxFileSizeBytes,
        signedReadUrls: config.media.signedReadUrls,
        readUrlTtlSeconds: config.media.readUrlTtlSeconds,
        uploadUrlTtlSeconds: config.media.uploadUrlTtlSeconds,
        publicCaddyServe: config.media.publicCaddyServe,
      },
      push: {
        enabled: config.push.enabled,
      },
      counts: {
        users: queryCount(db, 'SELECT COUNT(*) AS count FROM users'),
        guilds: queryCount(db, 'SELECT COUNT(*) AS count FROM guilds'),
        channels: queryCount(db, 'SELECT COUNT(*) AS count FROM channels'),
        messages: queryCount(db, 'SELECT COUNT(*) AS count FROM messages'),
        active_sessions: (
          db.sqlite
            .query(
              'SELECT COUNT(*) AS count FROM sessions WHERE revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?)',
            )
            .get(new Date().toISOString()) as { count: number } | null
        )?.count ?? 0,
        open_reports: queryCount(db, "SELECT COUNT(*) AS count FROM reports WHERE status = 'open'"),
        active_voice_users: deps.store ? deps.store.getAllVoiceStates().length : 0,
        applications: safeQueryCount(db, 'SELECT COUNT(*) AS count FROM bot_applications'),
        active_stages: safeQueryCount(db, 'SELECT COUNT(*) AS count FROM stage_instances'),
        webhooks: safeQueryCount(db, 'SELECT COUNT(*) AS count FROM webhooks'),
      },
    });
  });

  app.post('/admin/api/setup-token', (ctx) => {
    const token = `nf_setup_${randomBytes(24).toString('hex')}`;
    const tokenHash = createHash('sha256').update(token).digest('hex');
    const createdAt = new Date().toISOString();
    db.writeTransaction(() => {
      db.sqlite
        .query(
          `INSERT INTO instance_config (key, value, updated_at) VALUES (?, ?, datetime('now'))
           ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')`,
        )
        .run('admin.setup_token_hash', tokenHash);
    });
    return ctx.json({ token, created_at: createdAt });
  });

  const UpdateInstanceSettingsSchema = z.object({
    product_name: z.string().trim().min(1).max(64).optional(),
    discovery_enabled: z.boolean().optional(),
    registration_mode: z.enum(['open', 'invite_only', 'sso_only']).optional(),
    require_email_verification: z.boolean().optional(),
    direct_messages_disabled: z.boolean().optional(),
    friends_disabled: z.boolean().optional(),
    guild_create_access: z.boolean().optional(),
    max_screen_share_resolution: z.number().int().min(480).max(2160).optional(),
    max_screen_share_frame_rate: z.number().int().min(15).max(120).optional(),
    max_screen_share_bitrate: z.number().int().min(1_000_000).max(50_000_000).optional(),
    max_camera_resolution: z.number().int().min(480).max(1080).optional(),
    max_attachment_size_mb: z.number().int().min(1).max(500).optional(),
    icon_url: z.string().url().max(2048).nullable().optional(),
    logo_url: z.string().url().max(2048).nullable().optional(),
    favicon_url: z.string().url().max(2048).nullable().optional(),
    theme_color: z.string().regex(/^#[0-9a-fA-F]{6}$/).nullable().optional(),
  });

  app.get('/admin/api/settings', (_ctx) => {
    return _ctx.json(getInstanceSettings(db, config));
  });

  app.patch('/admin/api/settings', async (ctx) => {
    const body = await parseJsonBody(ctx, UpdateInstanceSettingsSchema);
    const updated = updateInstanceSettings(db, body, config);
    return ctx.json(updated);
  });

  app.post('/admin/api/oidc/test', async (ctx) => {
    if (!config.oidc.enabled) {
      throw new BadRequestError({
        code: APIErrorCodes.BAD_REQUEST,
        message: 'OIDC is not enabled in configuration',
      });
    }
    if (!deps.oidcService) {
      throw new BadRequestError({
        code: APIErrorCodes.BAD_REQUEST,
        message: 'OIDC service is unavailable',
      });
    }
    try {
      const metadata = await deps.oidcService.discover(config.oidc.issuerUrl);
      return ctx.json({
        ok: true,
        issuer: metadata.issuer,
        authorization_endpoint: metadata.authorization_endpoint,
        jwks_uri: metadata.jwks_uri ?? null,
      });
    } catch (error) {
      throw new ApiError({
        status: HttpStatus.BAD_GATEWAY,
        code: APIErrorCodes.BAD_GATEWAY,
        message: error instanceof Error ? error.message : 'OIDC discovery failed',
      });
    }
  });

  app.post('/admin/api/email/test', async (ctx) => {
    const body = await parseJsonBody(ctx, EmailTestSchema);
    if (config.email.driver === 'none') {
      throw new BadRequestError({
        code: APIErrorCodes.BAD_REQUEST,
        message: 'Email driver is set to none',
      });
    }
    const driver = createEmailDriver(config);
    await driver.send({
      to: body.to,
      subject: 'Nanofluxer Test Email',
      text: 'This is a test email from the Nanofluxer Admin Panel.',
    });
    return ctx.json({ ok: true, driver: config.email.driver });
  });

  app.get('/admin/api/backup', () => {
    const ts = new Date().toISOString().replace(/[:.]/g, '-');
    const tmpPath = join(tmpdir(), `nanofluxer-backup-${Date.now()}-${randomBytes(4).toString('hex')}.db`);
    let bytes: Uint8Array;
    try {
      db.sqlite.query('VACUUM INTO ?').run(tmpPath);
      bytes = readFileSync(tmpPath);
    } finally {
      rmSync(tmpPath, { force: true });
    }
    return new Response(new Uint8Array(bytes), {
      status: HttpStatus.OK,
      headers: {
        'Content-Type': 'application/octet-stream',
        'Content-Disposition': `attachment; filename="nanofluxer-backup-${ts}.db"`,
        'Cache-Control': 'no-store',
      },
    });
  });

  // ======================== AUDIT LOGS ========================

  app.get('/admin/api/audit-logs', (ctx) => {
    const parsed = AuditLogQuerySchema.safeParse(ctx.req.query());
    if (!parsed.success) {
      throw ValidationError.fromZodError(parsed.error);
    }

    const conditions: string[] = [];
    const params: Array<string | number> = [];

    if (parsed.data.guild_id) {
      conditions.push('guild_id = ?');
      params.push(parsed.data.guild_id);
    }
    if (parsed.data.action_type !== undefined) {
      conditions.push('action_type = ?');
      params.push(parsed.data.action_type);
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    params.push(parsed.data.limit);

    const rows = db.sqlite
      .query(
        `SELECT id, guild_id, actor_id, actor_type, action_type, target_id, target_type, changes_json, options_json, reason, created_at
         FROM audit_logs
         ${whereClause}
         ORDER BY id DESC
         LIMIT ?`,
      )
      .all(...params) as Array<{
      id: string;
      guild_id: string;
      actor_id: string | null;
      actor_type: string;
      action_type: number;
      target_id: string | null;
      target_type: string | null;
      changes_json: string | null;
      options_json: string | null;
      reason: string | null;
      created_at: string;
    }>;

    const entries = rows.map((row) => ({
      id: row.id,
      guild_id: row.guild_id,
      action_type: row.action_type,
      user_id: row.actor_id,
      actor_type: row.actor_type,
      target_id: row.target_id,
      target_type: row.target_type,
      reason: row.reason ?? undefined,
      changes: row.changes_json ? (JSON.parse(row.changes_json) as unknown[]) : undefined,
      options: row.options_json ? (JSON.parse(row.options_json) as Record<string, unknown>) : undefined,
      created_at: row.created_at,
    }));

    return ctx.json({ audit_log_entries: entries });
  });

  // ======================== USERS ========================

  app.get('/admin/api/users', (ctx) => {
    const parsed = SearchListQuerySchema.safeParse(ctx.req.query());
    if (!parsed.success) {
      throw ValidationError.fromZodError(parsed.error);
    }

    const q = parsed.data.q?.trim();
    const params: Array<string | number> = [];
    let whereClause = '';
    if (q) {
      const pattern = `%${escapeLike(q.toLowerCase())}%`;
      whereClause =
        "WHERE LOWER(id) LIKE ? ESCAPE '\\' OR LOWER(username) LIKE ? ESCAPE '\\' OR LOWER(COALESCE(email, '')) LIKE ? ESCAPE '\\'";
      params.push(pattern, pattern, pattern);
    }
    params.push(parsed.data.limit, parsed.data.offset);

    const rows = db.sqlite
      .query(
        `SELECT id, username, discriminator, global_name, email, email_verified, is_instance_admin, is_bot, disabled, created_at
         FROM users
         ${whereClause}
         ORDER BY created_at DESC
         LIMIT ? OFFSET ?`,
      )
      .all(...params) as Array<{
      id: string;
      username: string;
      discriminator: string;
      global_name: string | null;
      email: string | null;
      email_verified: number;
      is_instance_admin: number;
      is_bot: number;
      disabled: number;
      created_at: string;
    }>;

    return ctx.json({ users: rows.map(mapUserRow) });
  });

  app.post('/admin/api/users', async (ctx) => {
    const body = await parseJsonBody(ctx, CreateUserSchema);
    const email = body.email.toLowerCase();
    const passwordHash = await Bun.password.hash(body.password, { algorithm: 'argon2id' });
    const userId = snowflakes.generateString();
    const nowIso = new Date().toISOString();

    db.writeTransaction(() => {
      const existingEmail = db.sqlite.query('SELECT id FROM users WHERE LOWER(email) = ?').get(email);
      if (existingEmail) {
        throw new ConflictError({ code: APIErrorCodes.CONFLICT, message: 'Email is already in use' });
      }
      const existingUsername = db.sqlite
        .query("SELECT id FROM users WHERE LOWER(username) = ? AND discriminator = '0000'")
        .get(body.username.toLowerCase());
      if (existingUsername) {
        throw new ConflictError({ code: APIErrorCodes.CONFLICT, message: 'Username is already taken' });
      }
      db.sqlite
        .query(
          `INSERT INTO users (
            id, username, discriminator, email, email_verified, password_hash,
            is_instance_admin, created_at, updated_at
          ) VALUES (?, ?, '0000', ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          userId,
          body.username,
          email,
          body.email_verified ? 1 : 0,
          passwordHash,
          body.is_instance_admin ? 1 : 0,
          nowIso,
          nowIso,
        );
    });

    const row = db.sqlite
      .query(
        `SELECT id, username, discriminator, global_name, email, email_verified, is_instance_admin, is_bot, disabled, created_at
         FROM users WHERE id = ?`,
      )
      .get(userId) as Parameters<typeof mapUserRow>[0];

    return ctx.json(mapUserRow(row), HttpStatus.CREATED);
  });

  app.get('/admin/api/users/:id', (ctx) => {
    const userId = ctx.req.param('id');
    const row = db.sqlite
      .query(
        `SELECT id, username, discriminator, global_name, email, email_verified, is_instance_admin, is_bot, disabled, created_at
         FROM users WHERE id = ?`,
      )
      .get(userId) as Parameters<typeof mapUserRow>[0] | null;

    if (!row) {
      throw new NotFoundError({ code: APIErrorCodes.NOT_FOUND, message: 'User not found' });
    }

    const oidcLinks = db.sqlite
      .query('SELECT id, issuer, subject, email, created_at FROM user_oidc_links WHERE user_id = ?')
      .all(userId);
    const sessions = db.sqlite
      .query(
        `SELECT id, user_agent, ip_address, expires_at, created_at, last_used_at
         FROM sessions
         WHERE user_id = ? AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?)
         ORDER BY created_at DESC`,
      )
      .all(userId, new Date().toISOString());
    const guilds = db.sqlite
      .query(
        `SELECT g.id, g.name, g.owner_id, gm.nick, gm.joined_at
         FROM guild_members gm
         JOIN guilds g ON g.id = gm.guild_id
         WHERE gm.user_id = ?
         ORDER BY gm.joined_at DESC`,
      )
      .all(userId);

    let mfaTotpEnabled = false;
    let mfaWebauthnCount = 0;
    try {
      const mfaRow = db.sqlite
        .query('SELECT totp_enabled FROM user_mfa WHERE user_id = ?')
        .get(userId) as { totp_enabled: number } | null;
      mfaTotpEnabled = Boolean(mfaRow?.totp_enabled);
      const passkeyRow = db.sqlite
        .query('SELECT COUNT(*) AS count FROM user_webauthn_credentials WHERE user_id = ?')
        .get(userId) as { count: number } | null;
      mfaWebauthnCount = passkeyRow?.count ?? 0;
    } catch {
      // MFA tables may not be initialized in standalone harnesses.
    }

    let mobileDevices: Array<{
      id: string;
      platform: string;
      app_id: string | null;
      provider_environment: string;
      user_agent: string | null;
      created_at: string;
    }> = [];
    try {
      mobileDevices = db.sqlite
        .query(
          `SELECT id, platform, app_id, provider_environment, user_agent, created_at
           FROM user_mobile_devices
           WHERE user_id = ?
           ORDER BY created_at DESC`,
        )
        .all(userId) as typeof mobileDevices;
    } catch {
      // Mobile devices table may not be initialized in standalone harnesses.
    }

    let favoritesSummary = { count: 0, stored_count: 0, total_bytes: 0 };
    try {
      const favRow = db.sqlite
        .query(
          `SELECT COUNT(*) AS count,
                  COALESCE(SUM(CASE WHEN stored = 1 THEN 1 ELSE 0 END), 0) AS stored_count,
                  COALESCE(SUM(size), 0) AS total_bytes
           FROM user_favorites
           WHERE user_id = ?`,
        )
        .get(userId) as { count: number; stored_count: number; total_bytes: number } | null;
      if (favRow) {
        favoritesSummary = {
          count: Number(favRow.count ?? 0),
          stored_count: Number(favRow.stored_count ?? 0),
          total_bytes: Number(favRow.total_bytes ?? 0),
        };
      }
    } catch {
      // User favorites table may not be initialized in standalone harnesses.
    }

    return ctx.json({
      user: mapUserRow(row),
      mfa: {
        totp_enabled: mfaTotpEnabled,
        webauthn_count: mfaWebauthnCount,
      },
      oidc_links: oidcLinks,
      sessions,
      guilds,
      mobile_devices: mobileDevices,
      favorites_summary: favoritesSummary,
    });
  });

  app.post('/admin/api/users/:id/mfa/reset', (ctx) => {
    const userId = ctx.req.param('id');
    const existing = db.sqlite.query('SELECT id FROM users WHERE id = ?').get(userId);
    if (!existing) {
      throw new NotFoundError({ code: APIErrorCodes.NOT_FOUND, message: 'User not found' });
    }
    try {
      db.writeTransaction(() => {
        db.sqlite
          .query(
            `UPDATE user_mfa
             SET totp_enabled = 0, webauthn_enabled = 0, totp_secret = NULL, backup_codes_json = '[]', updated_at = ?
             WHERE user_id = ?`,
          )
          .run(new Date().toISOString(), userId);
        db.sqlite.query('DELETE FROM user_webauthn_credentials WHERE user_id = ?').run(userId);
      });
    } catch {
      // Ignore if MFA tables have not been created yet.
    }
    return ctx.json({ reset: true });
  });

  app.delete('/admin/api/users/:id/oidc/:link_id', (ctx) => {
    const userId = ctx.req.param('id');
    const linkId = ctx.req.param('link_id');
    const result = db.sqlite
      .query('DELETE FROM user_oidc_links WHERE id = ? AND user_id = ?')
      .run(linkId, userId);
    if (result.changes === 0) {
      throw new NotFoundError({ code: APIErrorCodes.NOT_FOUND, message: 'OIDC link not found' });
    }
    return ctx.body(null, HttpStatus.NO_CONTENT);
  });

  app.delete('/admin/api/users/:id/mobile-devices/:device_id', (ctx) => {
    const userId = ctx.req.param('id');
    const deviceId = ctx.req.param('device_id');
    let changes = 0;
    try {
      const result = db.sqlite
        .query('DELETE FROM user_mobile_devices WHERE id = ? AND user_id = ?')
        .run(deviceId, userId);
      changes = result.changes;
    } catch {
      throw new NotFoundError({ code: APIErrorCodes.NOT_FOUND, message: 'Mobile device not found' });
    }
    if (changes === 0) {
      throw new NotFoundError({ code: APIErrorCodes.NOT_FOUND, message: 'Mobile device not found' });
    }
    return ctx.body(null, HttpStatus.NO_CONTENT);
  });

  app.patch('/admin/api/users/:id', async (ctx) => {
    const targetId = ctx.req.param('id');
    const actor = ctx.get('user')!;
    const body = await parseJsonBody(ctx, UserPatchSchema);

    if (targetId === actor.id && body.disabled === true) {
      throw new BadRequestError({
        code: APIErrorCodes.BAD_REQUEST,
        message: 'Cannot disable your own administrator account',
      });
    }
    if (targetId === actor.id && body.is_instance_admin === false) {
      throw new BadRequestError({
        code: APIErrorCodes.BAD_REQUEST,
        message: 'Cannot demote your own administrator account',
      });
    }

    const existing = db.sqlite
      .query('SELECT id, is_instance_admin, disabled, email_verified FROM users WHERE id = ?')
      .get(targetId) as {
      id: string;
      is_instance_admin: number;
      disabled: number;
      email_verified: number;
    } | null;

    if (!existing) {
      throw new NotFoundError({ code: APIErrorCodes.NOT_FOUND, message: 'User not found' });
    }

    const nextAdmin =
      body.is_instance_admin !== undefined ? (body.is_instance_admin ? 1 : 0) : existing.is_instance_admin;
    const nextDisabled = body.disabled !== undefined ? (body.disabled ? 1 : 0) : existing.disabled;
    const nextEmailVerified =
      body.email_verified !== undefined ? (body.email_verified ? 1 : 0) : existing.email_verified;
    const newPasswordHash =
      body.password !== undefined ? await Bun.password.hash(body.password, { algorithm: 'argon2id' }) : null;

    db.writeTransaction(() => {
      if (body.disabled !== undefined) {
        db.sqlite.query('UPDATE users SET self_disabled = 0 WHERE id = ?').run(targetId);
      }
      if (newPasswordHash !== null) {
        db.sqlite
          .query(
            `UPDATE users
             SET is_instance_admin = ?, disabled = ?, email_verified = ?, password_hash = ?, updated_at = datetime('now')
             WHERE id = ?`,
          )
          .run(nextAdmin, nextDisabled, nextEmailVerified, newPasswordHash, targetId);
      } else {
        db.sqlite
          .query(
            `UPDATE users
             SET is_instance_admin = ?, disabled = ?, email_verified = ?, updated_at = datetime('now')
             WHERE id = ?`,
          )
          .run(nextAdmin, nextDisabled, nextEmailVerified, targetId);
      }

      if (nextDisabled === 1 || newPasswordHash !== null) {
        db.sqlite
          .query(
            "UPDATE sessions SET revoked_at = datetime('now') WHERE user_id = ? AND revoked_at IS NULL AND id IS NOT ?",
          )
          .run(targetId, targetId === actor.id ? (ctx.get('authSession')?.id ?? null) : null);
      }
    });

    if (nextDisabled === 1) {
      deps.bus?.emit('USER_DISABLED', { id: targetId });
    }

    return ctx.json({
      id: targetId,
      is_instance_admin: Boolean(nextAdmin),
      disabled: Boolean(nextDisabled),
      email_verified: Boolean(nextEmailVerified),
    });
  });

  app.post('/admin/api/sessions/revoke-others', (ctx) => {
    const currentSessionId = ctx.get('authSession')?.id ?? null;
    const nowIso = new Date().toISOString();
    const result = currentSessionId
      ? db.sqlite
          .query('UPDATE sessions SET revoked_at = ? WHERE revoked_at IS NULL AND id != ?')
          .run(nowIso, currentSessionId)
      : db.sqlite.query('UPDATE sessions SET revoked_at = ? WHERE revoked_at IS NULL').run(nowIso);
    return ctx.json({ revoked: result.changes });
  });

  app.post('/admin/api/users/:id/sessions/revoke-others', (ctx) => {
    const userId = ctx.req.param('id');
    const actor = ctx.get('user')!;
    const currentSessionId = ctx.get('authSession')?.id ?? null;
    const nowIso = new Date().toISOString();
    const result =
      userId === actor.id && currentSessionId
        ? db.sqlite
            .query('UPDATE sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL AND id != ?')
            .run(nowIso, userId, currentSessionId)
        : db.sqlite
            .query('UPDATE sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL')
            .run(nowIso, userId);
    return ctx.json({ revoked: result.changes });
  });

  app.delete('/admin/api/users/:id/sessions/:session_id', (ctx) => {
    const userId = ctx.req.param('id');
    const sessionId = ctx.req.param('session_id');
    const result = db.sqlite
      .query("UPDATE sessions SET revoked_at = datetime('now') WHERE id = ? AND user_id = ?")
      .run(sessionId, userId);
    if (result.changes === 0) {
      throw new NotFoundError({ code: APIErrorCodes.NOT_FOUND, message: 'Session not found' });
    }
    return ctx.body(null, HttpStatus.NO_CONTENT);
  });

  app.delete('/admin/api/users/:id', async (ctx) => {
    const targetId = ctx.req.param('id');
    const actor = ctx.get('user')!;
    if (targetId === actor.id) {
      throw new BadRequestError({
        code: APIErrorCodes.BAD_REQUEST,
        message: 'Cannot delete your own administrator account',
      });
    }

    const existing = db.sqlite.query('SELECT id FROM users WHERE id = ?').get(targetId) as { id: string } | null;
    if (!existing) {
      throw new NotFoundError({ code: APIErrorCodes.NOT_FOUND, message: 'User not found' });
    }

    const ownedGuild = db.sqlite
      .query('SELECT id FROM guilds WHERE owner_id = ? LIMIT 1')
      .get(targetId) as { id: string } | null;
    if (ownedGuild) {
      throw new ConflictError({
        code: APIErrorCodes.USER_OWNS_GUILDS,
        message: 'User owns one or more guilds; delete or transfer those guilds first',
      });
    }

    const pictures = deps.assetService?.currentHashes('users', targetId);
    db.writeTransaction(() => {
      db.sqlite
        .query("UPDATE sessions SET revoked_at = datetime('now') WHERE user_id = ? AND revoked_at IS NULL")
        .run(targetId);
      db.sqlite.query('DELETE FROM users WHERE id = ?').run(targetId);
    });
    await deps.assetService?.removeOwned(`avatars/${targetId}`, pictures?.avatar_hash ?? null);
    await deps.assetService?.removeOwned(`banners/${targetId}`, pictures?.banner_hash ?? null);

    deps.bus?.emit('USER_DISABLED', { id: targetId });
    return ctx.body(null, HttpStatus.NO_CONTENT);
  });

  // ======================== GUILDS ========================

  app.get('/admin/api/guilds', (ctx) => {
    const parsed = SearchListQuerySchema.safeParse(ctx.req.query());
    if (!parsed.success) {
      throw ValidationError.fromZodError(parsed.error);
    }

    const q = parsed.data.q?.trim();
    const params: Array<string | number> = [];
    let whereClause = '';
    if (q) {
      const pattern = `%${escapeLike(q.toLowerCase())}%`;
      whereClause = "WHERE LOWER(g.id) LIKE ? ESCAPE '\\' OR LOWER(g.name) LIKE ? ESCAPE '\\'";
      params.push(pattern, pattern);
    }
    params.push(parsed.data.limit, parsed.data.offset);

    const rows = db.sqlite
      .query(
        `SELECT g.id, g.name, g.owner_id, g.created_at,
                (SELECT COUNT(*) FROM guild_members gm WHERE gm.guild_id = g.id) AS member_count,
                (SELECT COUNT(*) FROM channels c WHERE c.guild_id = g.id) AS channel_count
         FROM guilds g
         ${whereClause}
         ORDER BY g.created_at DESC
         LIMIT ? OFFSET ?`,
      )
      .all(...params) as Array<{
      id: string;
      name: string;
      owner_id: string;
      created_at: string;
      member_count: number;
      channel_count: number;
    }>;

    return ctx.json({ guilds: rows });
  });

  app.get('/admin/api/guilds/:id', (ctx) => {
    const guildId = ctx.req.param('id');
    const guild = db.sqlite.query('SELECT * FROM guilds WHERE id = ?').get(guildId) as Record<string, unknown> | null;
    if (!guild) {
      throw new NotFoundError({ code: APIErrorCodes.NOT_FOUND, message: 'Guild not found' });
    }

    const channels = db.sqlite
      .query(
        'SELECT id, type, name, parent_id, position, nsfw, created_at FROM channels WHERE guild_id = ? ORDER BY position ASC, id ASC',
      )
      .all(guildId);
    const roles = db.sqlite
      .query(
        'SELECT id, name, color, permissions, position, hoist, mentionable FROM roles WHERE guild_id = ? ORDER BY position ASC, id ASC',
      )
      .all(guildId);
    const members = db.sqlite
      .query(
        `SELECT gm.user_id, u.username, u.discriminator, u.global_name, gm.nick, gm.joined_at
         FROM guild_members gm
         JOIN users u ON u.id = gm.user_id
         WHERE gm.guild_id = ?
         ORDER BY gm.joined_at ASC
         LIMIT 50`,
      )
      .all(guildId);
    const invites = db.sqlite
      .query(
        'SELECT code, channel_id, inviter_id, max_uses, uses, max_age, expires_at, created_at FROM invites WHERE guild_id = ? ORDER BY created_at DESC',
      )
      .all(guildId);
    const bans = db.sqlite
      .query(
        `SELECT gb.user_id, u.username, gb.reason, gb.banned_by, gb.created_at
         FROM guild_bans gb
         JOIN users u ON u.id = gb.user_id
         WHERE gb.guild_id = ?
         ORDER BY gb.created_at DESC`,
      )
      .all(guildId);
    const messageCountRow = db.sqlite
      .query('SELECT COUNT(*) AS count FROM messages WHERE guild_id = ?')
      .get(guildId) as { count: number } | null;
    const discoveryRow = db.sqlite
      .query('SELECT listed FROM guild_discovery WHERE guild_id = ?')
      .get(guildId) as { listed: number } | null;
    let vanityCode: string | null = null;
    try {
      const vanityRow = db.sqlite
        .query('SELECT code FROM guild_vanity_urls WHERE guild_id = ?')
        .get(guildId) as { code: string } | null;
      vanityCode = vanityRow?.code ?? null;
    } catch {
      // Vanity table may not be initialized in standalone harnesses.
    }

    let webhooks: Array<{
      id: string;
      channel_id: string;
      channel_name: string | null;
      creator_id: string | null;
      creator_username: string | null;
      name: string;
      type: number;
      created_at: string;
    }> = [];
    try {
      webhooks = db.sqlite
        .query(
          `SELECT w.id, w.channel_id, c.name AS channel_name, w.creator_id,
                  u.username AS creator_username, w.name, w.type, w.created_at
           FROM webhooks w
           LEFT JOIN channels c ON c.id = w.channel_id
           LEFT JOIN users u ON u.id = w.creator_id
           WHERE w.guild_id = ?
           ORDER BY w.created_at DESC`,
        )
        .all(guildId) as typeof webhooks;
    } catch {
      // Webhooks table may not be initialized in standalone harnesses.
    }

    return ctx.json({
      guild,
      channels,
      roles,
      members,
      invites,
      bans,
      webhooks,
      message_count: messageCountRow?.count ?? 0,
      discovery_listed: Boolean(discoveryRow?.listed),
      vanity_code: vanityCode,
    });
  });

  app.delete('/admin/api/guilds/:id/webhooks/:webhook_id', (ctx) => {
    const guildId = ctx.req.param('id');
    const webhookId = ctx.req.param('webhook_id');
    const existing = db.sqlite
      .query('SELECT id, channel_id FROM webhooks WHERE id = ? AND guild_id = ?')
      .get(webhookId, guildId) as { id: string; channel_id: string } | null;
    if (!existing) {
      throw new NotFoundError({ code: APIErrorCodes.NOT_FOUND, message: 'Webhook not found' });
    }
    db.sqlite.query('DELETE FROM webhooks WHERE id = ? AND guild_id = ?').run(webhookId, guildId);
    deps.bus?.emit('WEBHOOKS_UPDATE', {
      guild_id: guildId,
      channel_id: existing.channel_id,
    });
    return ctx.body(null, HttpStatus.NO_CONTENT);
  });

  app.patch('/admin/api/guilds/:id/vanity-url', async (ctx) => {
    const guildId = ctx.req.param('id');
    const guild = db.sqlite.query('SELECT id FROM guilds WHERE id = ?').get(guildId);
    if (!guild) {
      throw new NotFoundError({ code: APIErrorCodes.NOT_FOUND, message: 'Guild not found' });
    }
    const body = await parseJsonBody(
      ctx,
      z.object({
        code: z
          .string()
          .trim()
          .regex(/^[a-zA-Z0-9_-]{2,32}$/, 'Vanity code must be 2-32 alphanumeric, _ or - characters')
          .nullable(),
      }),
    );
    db.sqlite.exec(
      `CREATE TABLE IF NOT EXISTS guild_vanity_urls (
         guild_id TEXT PRIMARY KEY,
         code TEXT NOT NULL UNIQUE,
         updated_at TEXT NOT NULL
       )`,
    );
    if (body.code === null) {
      db.sqlite.query('DELETE FROM guild_vanity_urls WHERE guild_id = ?').run(guildId);
      return ctx.json({ guild_id: guildId, code: null });
    }
    const conflict = db.sqlite
      .query('SELECT guild_id FROM guild_vanity_urls WHERE lower(code) = lower(?) AND guild_id != ?')
      .get(body.code, guildId) as { guild_id: string } | null;
    if (conflict) {
      throw new BadRequestError({ code: APIErrorCodes.BAD_REQUEST, message: 'Vanity code is already in use' });
    }
    db.sqlite
      .query(
        `INSERT INTO guild_vanity_urls (guild_id, code, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(guild_id) DO UPDATE SET code = excluded.code, updated_at = excluded.updated_at`,
      )
      .run(guildId, body.code, new Date().toISOString());
    return ctx.json({ guild_id: guildId, code: body.code });
  });

  app.delete('/admin/api/guilds/:id/vanity-url', (ctx) => {
    const guildId = ctx.req.param('id');
    const guild = db.sqlite.query('SELECT id FROM guilds WHERE id = ?').get(guildId);
    if (!guild) {
      throw new NotFoundError({ code: APIErrorCodes.NOT_FOUND, message: 'Guild not found' });
    }
    try {
      db.sqlite.query('DELETE FROM guild_vanity_urls WHERE guild_id = ?').run(guildId);
    } catch {
      // Ignore if table not created yet.
    }
    return ctx.body(null, HttpStatus.NO_CONTENT);
  });

  app.patch('/admin/api/guilds/:id/discovery', async (ctx) => {
    const guildId = ctx.req.param('id');
    const guild = db.sqlite.query('SELECT id FROM guilds WHERE id = ?').get(guildId);
    if (!guild) {
      throw new NotFoundError({ code: APIErrorCodes.NOT_FOUND, message: 'Guild not found' });
    }
    const body = await parseJsonBody(ctx, z.object({ listed: z.boolean() }));
    db.sqlite
      .query(
        `INSERT INTO guild_discovery (guild_id, listed, updated_at)
         VALUES (?, ?, datetime('now'))
         ON CONFLICT(guild_id) DO UPDATE SET
           listed = excluded.listed,
           updated_at = excluded.updated_at`,
      )
      .run(guildId, body.listed ? 1 : 0);
    return ctx.json({ guild_id: guildId, listed: body.listed });
  });

  app.post('/admin/api/guilds/:id/transfer-ownership', async (ctx) => {
    const guildId = ctx.req.param('id');
    const guild = db.sqlite.query('SELECT id FROM guilds WHERE id = ?').get(guildId);
    if (!guild) {
      throw new NotFoundError({ code: APIErrorCodes.NOT_FOUND, message: 'Guild not found' });
    }
    const body = await parseJsonBody(ctx, z.object({ owner_id: z.string().min(1) }));
    const targetUser = db.sqlite.query('SELECT id FROM users WHERE id = ?').get(body.owner_id);
    if (!targetUser) {
      throw new NotFoundError({ code: APIErrorCodes.NOT_FOUND, message: 'Target user not found' });
    }
    db.writeTransaction(() => {
      db.sqlite
        .query(
          `INSERT INTO guild_members (guild_id, user_id)
           VALUES (?, ?)
           ON CONFLICT(guild_id, user_id) DO NOTHING`,
        )
        .run(guildId, body.owner_id);
      db.sqlite
        .query('UPDATE guilds SET owner_id = ? WHERE id = ?')
        .run(body.owner_id, guildId);
    });
    const updated = db.sqlite.query('SELECT * FROM guilds WHERE id = ?').get(guildId) as Record<string, unknown>;
    // Clients must get the public shape, not the raw database row.
    if (deps.guildService) deps.guildService.emitGuildUpdate(guildId, body.owner_id);
    return ctx.json(updated);
  });

  app.delete('/admin/api/guilds/:id', async (ctx) => {
    const guildId = ctx.req.param('id');
    if (deps.guildService) {
      const deleted = await deps.guildService.deleteGuildAsAdmin(guildId);
      if (!deleted) {
        throw new NotFoundError({ code: APIErrorCodes.NOT_FOUND, message: 'Guild not found' });
      }
      return ctx.body(null, HttpStatus.NO_CONTENT);
    }
    const result = db.sqlite.query('DELETE FROM guilds WHERE id = ?').run(guildId);
    if (result.changes === 0) {
      throw new NotFoundError({ code: APIErrorCodes.NOT_FOUND, message: 'Guild not found' });
    }
    deps.bus?.emit('GUILD_DELETE', { id: guildId });
    return ctx.body(null, HttpStatus.NO_CONTENT);
  });

  // ======================== INVITES ========================

  app.get('/admin/api/invites', (ctx) => {
    const parsed = InviteListQuerySchema.safeParse(ctx.req.query());
    if (!parsed.success) {
      throw ValidationError.fromZodError(parsed.error);
    }

    const params: Array<string | number> = [];
    let whereClause = '';
    if (parsed.data.guild_id) {
      whereClause = 'WHERE i.guild_id = ?';
      params.push(parsed.data.guild_id);
    }
    params.push(parsed.data.limit, parsed.data.offset);

    const rows = db.sqlite
      .query(
        `SELECT i.code, i.type, i.guild_id, g.name AS guild_name, i.channel_id,
                i.inviter_id, u.username AS inviter_username, i.max_uses, i.uses,
                i.max_age, i.temporary, i.expires_at, i.created_at
         FROM invites i
         LEFT JOIN guilds g ON g.id = i.guild_id
         LEFT JOIN users u ON u.id = i.inviter_id
         ${whereClause}
         ORDER BY i.created_at DESC
         LIMIT ? OFFSET ?`,
      )
      .all(...params);

    return ctx.json({ invites: rows });
  });

  app.post('/admin/api/invites', async (ctx) => {
    const actor = ctx.get('user')!;
    const body = await parseJsonBody(ctx, CreateInviteSchema);

    const guild = db.sqlite.query('SELECT id FROM guilds WHERE id = ?').get(body.guild_id) as { id: string } | null;
    if (!guild) {
      throw new NotFoundError({ code: APIErrorCodes.NOT_FOUND, message: 'Guild not found' });
    }

    let channelId = body.channel_id;
    if (channelId) {
      const ch = db.sqlite
        .query('SELECT id, type FROM channels WHERE id = ? AND guild_id = ?')
        .get(channelId, body.guild_id) as { id: string; type: number } | null;
      if (!ch) {
        throw new NotFoundError({ code: APIErrorCodes.NOT_FOUND, message: 'Channel not found in guild' });
      }
      if (ch.type === ChannelTypes.GUILD_CATEGORY) {
        throw new BadRequestError({
          code: APIErrorCodes.INVALID_CHANNEL_TYPE,
          message: 'Cannot create invite for a category channel',
        });
      }
    } else {
      const ch = db.sqlite
        .query(
          'SELECT id FROM channels WHERE guild_id = ? AND type != ? ORDER BY position ASC, id ASC LIMIT 1',
        )
        .get(body.guild_id, ChannelTypes.GUILD_CATEGORY) as { id: string } | null;
      if (!ch) {
        throw new BadRequestError({
          code: APIErrorCodes.BAD_REQUEST,
          message: 'Guild has no eligible channel for an invite',
        });
      }
      channelId = ch.id;
    }

    const code = generateInviteCode();
    const now = Date.now();
    const createdAt = new Date(now).toISOString();
    const expiresAt = body.max_age_seconds > 0 ? new Date(now + body.max_age_seconds * 1000).toISOString() : null;

    db.sqlite
      .query(
        `INSERT INTO invites (code, type, guild_id, channel_id, inviter_id, max_uses, uses, max_age, temporary, expires_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, 0, ?, 0, ?, ?)`,
      )
      .run(
        code,
        InviteTypes.GUILD,
        body.guild_id,
        channelId,
        actor.id,
        body.max_uses,
        body.max_age_seconds,
        expiresAt,
        createdAt,
      );

    const row = db.sqlite.query('SELECT * FROM invites WHERE code = ?').get(code) as Record<string, unknown>;
    return ctx.json(row, HttpStatus.CREATED);
  });

  app.delete('/admin/api/invites/:code', (ctx) => {
    const code = ctx.req.param('code');
    const result = db.sqlite.query('DELETE FROM invites WHERE code = ?').run(code);
    if (result.changes === 0) {
      throw new NotFoundError({ code: APIErrorCodes.NOT_FOUND, message: 'Invite not found' });
    }
    return ctx.body(null, HttpStatus.NO_CONTENT);
  });

  // ======================== OAUTH2 APPLICATIONS ========================

  app.get('/admin/api/applications', (ctx) => {
    const parsed = SearchListQuerySchema.safeParse(ctx.req.query());
    if (!parsed.success) {
      throw ValidationError.fromZodError(parsed.error);
    }

    const q = parsed.data.q?.trim();
    const nowIso = new Date().toISOString();
    const params: Array<string | number> = [nowIso];
    let whereClause = '';
    if (q) {
      const pattern = `%${escapeLike(q.toLowerCase())}%`;
      whereClause =
        "WHERE a.id = ? OR LOWER(a.name) LIKE ? ESCAPE '\\' OR LOWER(COALESCE(u.username, '')) LIKE ? ESCAPE '\\'";
      params.push(q, pattern, pattern);
    }
    params.push(parsed.data.limit, parsed.data.offset);

    let applications: Array<{
      id: string;
      name: string;
      description: string | null;
      owner_id: string;
      owner_username: string | null;
      bot_user_id: string | null;
      bot_username: string | null;
      flags: number;
      intents: number;
      has_client_secret: boolean;
      redirect_uris: string[];
      active_token_count: number;
      authorization_count: number;
      created_at: string;
    }> = [];

    try {
      const rows = db.sqlite
        .query(
          `SELECT a.id, a.name, a.description, a.owner_id, u.username AS owner_username,
                  a.bot_user_id, bu.username AS bot_username, a.flags, a.intents,
                  a.client_secret_hash, a.redirect_uris_json, a.created_at,
                  (SELECT COUNT(*) FROM oauth2_tokens t
                   WHERE t.application_id = a.id AND t.revoked_at IS NULL AND t.expires_at > ?) AS active_token_count,
                  (SELECT COUNT(*) FROM oauth2_authorizations oa
                   WHERE oa.application_id = a.id) AS authorization_count
           FROM bot_applications a
           LEFT JOIN users u ON u.id = a.owner_id
           LEFT JOIN users bu ON bu.id = a.bot_user_id
           ${whereClause}
           ORDER BY a.created_at DESC
           LIMIT ? OFFSET ?`,
        )
        .all(...params) as Array<{
        id: string;
        name: string;
        description: string | null;
        owner_id: string;
        owner_username: string | null;
        bot_user_id: string | null;
        bot_username: string | null;
        flags: number;
        intents: number;
        client_secret_hash: string | null;
        redirect_uris_json: string | null;
        created_at: string;
        active_token_count: number;
        authorization_count: number;
      }>;

      applications = rows.map((row) => ({
        id: row.id,
        name: row.name,
        description: row.description,
        owner_id: row.owner_id,
        owner_username: row.owner_username,
        bot_user_id: row.bot_user_id,
        bot_username: row.bot_username,
        flags: row.flags,
        intents: row.intents,
        has_client_secret: Boolean(row.client_secret_hash),
        redirect_uris: parseJsonStringArray(row.redirect_uris_json),
        active_token_count: Number(row.active_token_count ?? 0),
        authorization_count: Number(row.authorization_count ?? 0),
        created_at: row.created_at,
      }));
    } catch {
      // Fall back cleanly if OAuth2 extension columns are unavailable.
    }

    return ctx.json({ applications });
  });

  app.post('/admin/api/applications/:id/revoke-tokens', (ctx) => {
    const appId = ctx.req.param('id');
    const existing = db.sqlite.query('SELECT id FROM bot_applications WHERE id = ?').get(appId);
    if (!existing) {
      throw new NotFoundError({ code: APIErrorCodes.NOT_FOUND, message: 'Application not found' });
    }
    let revoked = 0;
    try {
      const result = db.sqlite
        .query('UPDATE oauth2_tokens SET revoked_at = ? WHERE application_id = ? AND revoked_at IS NULL')
        .run(new Date().toISOString(), appId);
      revoked = result.changes;
    } catch {
      revoked = 0;
    }
    return ctx.json({ application_id: appId, revoked });
  });

  app.delete('/admin/api/applications/:id', (ctx) => {
    const appId = ctx.req.param('id');
    const existing = db.sqlite.query('SELECT id FROM bot_applications WHERE id = ?').get(appId);
    if (!existing) {
      throw new NotFoundError({ code: APIErrorCodes.NOT_FOUND, message: 'Application not found' });
    }
    db.writeTransaction(() => {
      try {
        db.sqlite.query('DELETE FROM oauth2_tokens WHERE application_id = ?').run(appId);
      } catch {
        // Ignore if oauth2_tokens does not exist in standalone harnesses.
      }
      try {
        db.sqlite.query('DELETE FROM oauth2_authorizations WHERE application_id = ?').run(appId);
      } catch {
        // Ignore if oauth2_authorizations does not exist in standalone harnesses.
      }
      db.sqlite.query('DELETE FROM bot_applications WHERE id = ?').run(appId);
    });
    return ctx.body(null, HttpStatus.NO_CONTENT);
  });

  registerAdminModerationRoutes(app, deps, snowflakes);
}
