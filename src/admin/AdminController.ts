// SPDX-License-Identifier: AGPL-3.0-or-later

import type { Hono } from 'hono';
import { z } from 'zod';
import { type AppEnv, requireInstanceAdmin } from '../auth/AuthMiddleware';
import type { AppConfig } from '../config/Config';
import { APIErrorCodes, HttpStatus } from '../core/Constants';
import { BadRequestError, NotFoundError, ValidationError } from '../core/Errors';
import type { AppDatabase } from '../db/Database';
import type { GuildService } from '../guild/GuildService';
import type { EventBus } from '../runtime/EventBus';
// @ts-expect-error Bun embeds .ts as text via import attribute for runtime browser transpilation
import adminTs from './web/admin.ts' with { type: 'text' };
import adminHtml from './web/index.html' with { type: 'text' };

export interface AdminControllerDeps {
  config: AppConfig;
  db: AppDatabase;
  bus?: EventBus;
  guildService?: GuildService;
}

const UserPatchSchema = z
  .object({
    is_instance_admin: z.boolean().optional(),
    disabled: z.boolean().optional(),
  })
  .refine((data) => data.is_instance_admin !== undefined || data.disabled !== undefined, {
    message: 'At least one of is_instance_admin or disabled must be provided',
  });

const AuditLogQuerySchema = z.object({
  guild_id: z.string().regex(/^\d+$/).optional(),
  action_type: z.coerce.number().int().min(0).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
});

const ListQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(50),
  offset: z.coerce.number().int().min(0).default(0),
});

let cachedAdminJs: string | null = null;
function getCompiledAdminJs(): string {
  if (cachedAdminJs === null) {
    const transpiler = new Bun.Transpiler({ loader: 'ts', target: 'browser' });
    cachedAdminJs = transpiler.transformSync(adminTs);
  }
  return cachedAdminJs;
}

function queryCount(db: AppDatabase, table: string): number {
  const row = db.sqlite.query(`SELECT COUNT(*) AS count FROM ${table}`).get() as { count: number } | null;
  return row?.count ?? 0;
}

/** Registers optional `/admin` SPA and `/admin/api/*` endpoints (mounted only when `admin.webEnabled === true`). */
export function AdminController(app: Hono<AppEnv>, deps: AdminControllerDeps): void {
  const { config, db } = deps;

  app.get('/admin', (ctx) => {
    return ctx.html(adminHtml as unknown as string);
  });

  app.get('/admin/', (ctx) => {
    return ctx.html(adminHtml as unknown as string);
  });

  app.get('/admin/admin.js', (ctx) => {
    return ctx.body(getCompiledAdminJs(), 200, {
      'Content-Type': 'application/javascript; charset=utf-8',
      'Cache-Control': 'no-store',
    });
  });

  app.use('/admin/api/*', requireInstanceAdmin);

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
      counts: {
        users: queryCount(db, 'users'),
        guilds: queryCount(db, 'guilds'),
        channels: queryCount(db, 'channels'),
        messages: queryCount(db, 'messages'),
      },
    });
  });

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

  app.get('/admin/api/users', (ctx) => {
    const parsed = ListQuerySchema.safeParse(ctx.req.query());
    if (!parsed.success) {
      throw ValidationError.fromZodError(parsed.error);
    }

    const rows = db.sqlite
      .query(
        `SELECT id, username, discriminator, global_name, email, email_verified, is_instance_admin, is_bot, disabled, created_at
         FROM users
         ORDER BY created_at DESC
         LIMIT ? OFFSET ?`,
      )
      .all(parsed.data.limit, parsed.data.offset) as Array<{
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

    return ctx.json({
      users: rows.map((row) => ({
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
      })),
    });
  });

  app.patch('/admin/api/users/:id', async (ctx) => {
    const targetId = ctx.req.param('id');
    const actor = ctx.get('user')!;

    let raw: unknown;
    try {
      raw = await ctx.req.json();
    } catch {
      throw new BadRequestError({
        code: APIErrorCodes.INVALID_FORM_BODY,
        message: 'Invalid JSON request body',
      });
    }

    const parsed = UserPatchSchema.safeParse(raw);
    if (!parsed.success) {
      throw ValidationError.fromZodError(parsed.error);
    }

    if (targetId === actor.id && parsed.data.disabled === true) {
      throw new BadRequestError({
        code: APIErrorCodes.BAD_REQUEST,
        message: 'Cannot disable your own administrator account',
      });
    }

    const existing = db.sqlite
      .query('SELECT id, is_instance_admin, disabled FROM users WHERE id = ?')
      .get(targetId) as { id: string; is_instance_admin: number; disabled: number } | null;

    if (!existing) {
      throw new NotFoundError({ code: APIErrorCodes.NOT_FOUND, message: 'User not found' });
    }

    const nextAdmin =
      parsed.data.is_instance_admin !== undefined
        ? parsed.data.is_instance_admin
          ? 1
          : 0
        : existing.is_instance_admin;
    const nextDisabled =
      parsed.data.disabled !== undefined ? (parsed.data.disabled ? 1 : 0) : existing.disabled;

    db.writeTransaction(() => {
      db.sqlite
        .query("UPDATE users SET is_instance_admin = ?, disabled = ?, updated_at = datetime('now') WHERE id = ?")
        .run(nextAdmin, nextDisabled, targetId);
      if (nextDisabled === 1) {
        db.sqlite
          .query("UPDATE sessions SET revoked_at = datetime('now') WHERE user_id = ? AND revoked_at IS NULL")
          .run(targetId);
      }
    });

    if (nextDisabled === 1) {
      deps.bus?.emit('USER_DISABLED', { id: targetId });
    }

    return ctx.json({
      id: targetId,
      is_instance_admin: Boolean(nextAdmin),
      disabled: Boolean(nextDisabled),
    });
  });

  app.get('/admin/api/guilds', (ctx) => {
    const parsed = ListQuerySchema.safeParse(ctx.req.query());
    if (!parsed.success) {
      throw ValidationError.fromZodError(parsed.error);
    }

    const rows = db.sqlite
      .query(
        `SELECT g.id, g.name, g.owner_id, g.created_at, COUNT(gm.user_id) AS member_count
         FROM guilds g
         LEFT JOIN guild_members gm ON gm.guild_id = g.id
         GROUP BY g.id
         ORDER BY g.created_at DESC
         LIMIT ? OFFSET ?`,
      )
      .all(parsed.data.limit, parsed.data.offset) as Array<{
      id: string;
      name: string;
      owner_id: string;
      created_at: string;
      member_count: number;
    }>;

    return ctx.json({ guilds: rows });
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
}
