// SPDX-License-Identifier: AGPL-3.0-or-later

import type { Context, Hono } from 'hono';
import { z } from 'zod';
import { type AppEnv, requireAuth } from '../auth/AuthMiddleware';
import { APIErrorCodes } from '../core/Constants';
import { BadRequestError, ValidationError } from '../core/Errors';
import type { LiveKitService } from '../voice/LiveKitService';
import type { AssetService } from '../media/AssetService';
import { type AuditLogService, parseAuditLogReasonHeader } from './AuditLogService';
import type { ModerationService } from './ModerationService';

const SnowflakeSchema = z.string().regex(/^\d+$/, 'Invalid snowflake ID');

const AuditLogsQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).optional(),
  before: SnowflakeSchema.optional(),
  after: SnowflakeSchema.optional(),
  user_id: SnowflakeSchema.optional(),
  action_type: z.coerce.number().int().min(0).optional(),
});

const BanCreateSchema = z.object({
  delete_message_days: z.number().int().min(0).max(7).optional(),
  delete_message_seconds: z.number().int().min(0).max(604800).optional(),
  reason: z.string().max(512).nullish(),
});

const MemberUpdateSchema = z.object({
  nick: z.string().max(32).nullish(),
  roles: z.array(SnowflakeSchema).max(250).optional(),
  mute: z.boolean().optional(),
  deaf: z.boolean().optional(),
  channel_id: SnowflakeSchema.nullish(),
  connection_id: z.string().max(128).nullish(),
  communication_disabled_until: z.string().nullish(),
  timeout_reason: z.string().max(512).nullish(),
});

const MyMemberUpdateSchema = MemberUpdateSchema.pick({ nick: true }).extend({
  avatar: z.string().min(1).nullish(),
  banner: z.string().min(1).nullish(),
});

async function parseJson<T extends z.ZodTypeAny>(
  ctx: Context<AppEnv>,
  schema: T,
  options: { allowEmpty?: boolean } = {},
): Promise<z.infer<T>> {
  let raw: unknown;
  if (options.allowEmpty) {
    const text = await ctx.req.text();
    if (!text.trim()) {
      raw = {};
    } else {
      try {
        raw = JSON.parse(text);
      } catch {
        throw new BadRequestError({
          code: APIErrorCodes.INVALID_FORM_BODY,
          message: 'Invalid JSON request body',
        });
      }
    }
  } else {
    try {
      raw = await ctx.req.json();
    } catch {
      throw new BadRequestError({
        code: APIErrorCodes.INVALID_FORM_BODY,
        message: 'Invalid JSON request body',
      });
    }
  }
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    throw ValidationError.fromZodError(parsed.error);
  }
  return parsed.data;
}

function parseQuery<T extends z.ZodTypeAny>(ctx: Context<AppEnv>, schema: T): z.infer<T> {
  const parsed = schema.safeParse(ctx.req.query());
  if (!parsed.success) {
    throw ValidationError.fromZodError(parsed.error);
  }
  return parsed.data;
}

function requireSnowflakeParam(value: string, field: string): string {
  const parsed = SnowflakeSchema.safeParse(value);
  if (!parsed.success) {
    throw ValidationError.fromPath(field, 'invalid_snowflake', `Invalid ${field}`);
  }
  return parsed.data;
}

export interface ModerationControllerDeps {
  moderationService: ModerationService;
  auditLogService: AuditLogService;
  assetService: AssetService;
  liveKitService: LiveKitService;
}

/** Registers guild moderation (kick, ban/unban, timeout/member update) and audit log query HTTP routes. */
export function ModerationController(app: Hono<AppEnv>, deps: ModerationControllerDeps): void {
  const { moderationService, auditLogService, liveKitService } = deps;

  app.get('/guilds/:guild_id/audit-logs', requireAuth, (ctx) => {
    const user = ctx.get('user')!;
    const guildId = requireSnowflakeParam(ctx.req.param('guild_id'), 'guild_id');
    const query = parseQuery(ctx, AuditLogsQuerySchema);
    return ctx.json(auditLogService.listGuildAuditLogs(user.id, guildId, query));
  });

  app.patch('/guilds/:guild_id/members/@me', requireAuth, async (ctx) => {
    const user = ctx.get('user')!;
    const guildId = requireSnowflakeParam(ctx.req.param('guild_id'), 'guild_id');
    const reason = parseAuditLogReasonHeader(ctx.req.header('X-Audit-Log-Reason'));
    const body = await parseJson(ctx, MyMemberUpdateSchema);
    const folder = `guilds/${guildId}/users/${user.id}`;
    const current = moderationService.getMemberImages(guildId, user.id);
    return ctx.json(
      await deps.assetService.apply(
        [
          {
            kind: 'avatar',
            owner: `${folder}/avatars`,
            field: 'avatar',
            input: body.avatar,
            previousHash: current.avatar_hash,
          },
          {
            kind: 'banner',
            owner: `${folder}/banners`,
            field: 'banner',
            input: body.banner,
            previousHash: current.banner_hash,
          },
        ],
        ([avatarHash, bannerHash]) =>
          moderationService.updateMember(
            user.id,
            guildId,
            user.id,
            { nick: body.nick, avatar_hash: avatarHash, banner_hash: bannerHash },
            { reason },
          ),
      ),
    );
  });

  app.patch('/guilds/:guild_id/members/:user_id', requireAuth, async (ctx) => {
    const user = ctx.get('user')!;
    const guildId = requireSnowflakeParam(ctx.req.param('guild_id'), 'guild_id');
    const targetId = requireSnowflakeParam(ctx.req.param('user_id'), 'user_id');
    const reason = parseAuditLogReasonHeader(ctx.req.header('X-Audit-Log-Reason'));
    const body = await parseJson(ctx, MemberUpdateSchema);
    const { connection_id: connectionId, ...input } = body;
    const voice = { mute: input.mute, deaf: input.deaf, channel_id: input.channel_id };
    const touchesVoice = Object.values(voice).some((value) => value !== undefined);
    const member = moderationService.updateMember(user.id, guildId, targetId, input, {
      reason,
      beforeCommit: () => {
        if (!touchesVoice) return;
        liveKitService.assertInGuildVoice(guildId, targetId, connectionId);
        liveKitService.assertCanUpdateGuildVoiceState(user.id, guildId, targetId, voice);
      },
    });
    if (touchesVoice) await liveKitService.applyGuildVoiceState(guildId, targetId, voice);
    return ctx.json(member);
  });

  app.delete('/guilds/:guild_id/members/:user_id', requireAuth, (ctx) => {
    const user = ctx.get('user')!;
    const guildId = requireSnowflakeParam(ctx.req.param('guild_id'), 'guild_id');
    const targetId = requireSnowflakeParam(ctx.req.param('user_id'), 'user_id');
    const reason = parseAuditLogReasonHeader(ctx.req.header('X-Audit-Log-Reason'));
    moderationService.kickMember(user.id, guildId, targetId, { reason });
    return ctx.body(null, 204);
  });

  app.get('/guilds/:guild_id/bans', requireAuth, (ctx) => {
    const user = ctx.get('user')!;
    const guildId = requireSnowflakeParam(ctx.req.param('guild_id'), 'guild_id');
    return ctx.json(moderationService.listBans(user.id, guildId));
  });

  app.get('/guilds/:guild_id/bans/:user_id', requireAuth, (ctx) => {
    const user = ctx.get('user')!;
    const guildId = requireSnowflakeParam(ctx.req.param('guild_id'), 'guild_id');
    const targetId = requireSnowflakeParam(ctx.req.param('user_id'), 'user_id');
    return ctx.json(moderationService.getBan(user.id, guildId, targetId));
  });

  app.put('/guilds/:guild_id/bans/:user_id', requireAuth, async (ctx) => {
    const user = ctx.get('user')!;
    const guildId = requireSnowflakeParam(ctx.req.param('guild_id'), 'guild_id');
    const targetId = requireSnowflakeParam(ctx.req.param('user_id'), 'user_id');
    const reason = parseAuditLogReasonHeader(ctx.req.header('X-Audit-Log-Reason'));
    const body = await parseJson(ctx, BanCreateSchema, { allowEmpty: true });
    await moderationService.banMember(user.id, guildId, targetId, {
      delete_message_days: body.delete_message_days,
      delete_message_seconds: body.delete_message_seconds,
      reason: body.reason,
      audit_log_reason: reason,
    });
    return ctx.body(null, 204);
  });

  app.delete('/guilds/:guild_id/bans/:user_id', requireAuth, (ctx) => {
    const user = ctx.get('user')!;
    const guildId = requireSnowflakeParam(ctx.req.param('guild_id'), 'guild_id');
    const targetId = requireSnowflakeParam(ctx.req.param('user_id'), 'user_id');
    const reason = parseAuditLogReasonHeader(ctx.req.header('X-Audit-Log-Reason'));
    moderationService.unbanMember(user.id, guildId, targetId, { reason });
    return ctx.body(null, 204);
  });
}
