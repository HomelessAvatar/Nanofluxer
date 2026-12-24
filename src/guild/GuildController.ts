// SPDX-License-Identifier: AGPL-3.0-or-later

import type { Context, Hono } from 'hono';
import { z } from 'zod';
import { type AppEnv, requireAuth } from '../auth/AuthMiddleware';
import { enforceSudo, SudoProofSchema } from '../auth/MfaController';
import type { MfaService } from '../auth/MfaService';
import { APIErrorCodes } from '../core/Constants';
import { BadRequestError, ValidationError } from '../core/Errors';
import { parseAuditLogReasonHeader } from '../moderation/AuditLogService';
import type { GuildService } from './GuildService';

const SnowflakeSchema = z.string().regex(/^\d+$/, 'Invalid snowflake ID');
const PermissionMaskSchema = z.union([
  z.string().regex(/^\d+$/, 'Invalid permission mask'),
  z.number().int().min(0),
]);

const GuildCreateSchema = z.object({
  name: z.string().trim().min(1).max(100),
  description: z.string().max(1000).nullish(),
});

const GuildUpdateSchema = z.object({
  name: z.string().trim().min(1).max(100).optional(),
  description: z.string().max(1000).nullish(),
  system_channel_id: SnowflakeSchema.nullish(),
  system_channel_flags: z.number().int().min(0).optional(),
  rules_channel_id: SnowflakeSchema.nullish(),
  afk_channel_id: SnowflakeSchema.nullish(),
  afk_timeout: z.number().int().min(60).max(3600).optional(),
  verification_level: z.number().int().min(0).max(4).optional(),
  explicit_content_filter: z.number().int().min(0).max(2).optional(),
  default_message_notifications: z.number().int().min(0).max(1).optional(),
});

const VanityUrlUpdateSchema = z.object({
  code: z.string().regex(/^[a-zA-Z0-9_-]{2,32}$/).nullable(),
});

const RoleCreateSchema = z.object({
  name: z.string().trim().min(1).max(100).optional(),
  permissions: PermissionMaskSchema.optional(),
  color: z.number().int().min(0).max(0xffffff).optional(),
  hoist: z.boolean().optional(),
  mentionable: z.boolean().optional(),
});

const RoleUpdateSchema = RoleCreateSchema.extend({
  position: z.number().int().min(0).optional(),
});

const OverwriteSchema = z.object({
  id: SnowflakeSchema,
  type: z.number().int().min(0).max(1),
  allow: PermissionMaskSchema.optional(),
  deny: PermissionMaskSchema.optional(),
});

const OverwritePutSchema = z.object({
  type: z.number().int().min(0).max(1),
  allow: PermissionMaskSchema.optional(),
  deny: PermissionMaskSchema.optional(),
});

const EmojiRefSchema = z.object({
  emoji_id: SnowflakeSchema.nullish(),
  emoji_name: z.string().min(1).max(64).nullish(),
});

const ForumTagSchema = z.object({
  name: z.string().trim().min(1).max(50),
  moderated: z.boolean().optional(),
  emoji_id: SnowflakeSchema.nullish(),
  emoji_name: z.string().min(1).max(64).nullish(),
});

const ChannelCreateSchema = z.object({
  name: z.string().trim().min(1).max(100),
  type: z.number().int().optional(),
  topic: z.string().max(4096).nullish(),
  parent_id: SnowflakeSchema.nullish(),
  position: z.number().int().min(0).optional(),
  nsfw: z.boolean().optional(),
  rate_limit_per_user: z.number().int().min(0).max(21600).optional(),
  bitrate: z.number().int().min(8000).max(384000).nullish(),
  user_limit: z.number().int().min(0).max(99).nullish(),
  rtc_region: z.string().max(64).nullish(),
  flags: z.number().int().min(0).optional(),
  default_auto_archive_duration: z.number().int().nullish(),
  default_thread_rate_limit_per_user: z.number().int().min(0).max(21600).optional(),
  default_forum_layout: z.number().int().min(0).max(2).optional(),
  default_sort_order: z.number().int().min(0).max(1).nullish(),
  default_reaction_emoji: EmojiRefSchema.nullish(),
  available_tags: z.array(ForumTagSchema).max(20).optional(),
  permission_overwrites: z.array(OverwriteSchema).optional(),
});

const ChannelUpdateSchema = z.object({
  name: z.string().trim().min(1).max(100).optional(),
  topic: z.string().max(4096).nullish(),
  parent_id: SnowflakeSchema.nullish(),
  position: z.number().int().min(0).optional(),
  nsfw: z.boolean().optional(),
  rate_limit_per_user: z.number().int().min(0).max(21600).nullish(),
  bitrate: z.number().int().min(8000).max(384000).nullish(),
  user_limit: z.number().int().min(0).max(99).nullish(),
  flags: z.number().int().min(0).optional(),
  archived: z.boolean().optional(),
  locked: z.boolean().optional(),
  invitable: z.boolean().optional(),
  auto_archive_duration: z.number().int().optional(),
  applied_tags: z.array(SnowflakeSchema).max(5).optional(),
});

const InviteCreateSchema = z.object({
  max_uses: z.number().int().min(0).max(1000).nullish(),
  max_age: z.number().int().min(0).max(604800).nullish(),
  temporary: z.boolean().nullish(),
  unique: z.boolean().nullish(),
});

const StartThreadFromMessageSchema = z.object({
  name: z.string().trim().min(1).max(100),
  auto_archive_duration: z.number().int().optional(),
  rate_limit_per_user: z.number().int().min(0).max(21600).optional(),
});

const StartThreadSchema = z.object({
  name: z.string().trim().min(1).max(100),
  type: z.number().int().optional(),
  auto_archive_duration: z.number().int().optional(),
  rate_limit_per_user: z.number().int().min(0).max(21600).optional(),
  invitable: z.boolean().optional(),
  applied_tags: z.array(SnowflakeSchema).max(5).optional(),
  message: z
    .object({
      content: z.string().max(4000).optional(),
      embeds: z.array(z.unknown()).max(10).optional(),
    })
    .optional(),
});

const CreatePrivateChannelSchema = z
  .object({
    recipient_id: SnowflakeSchema.optional(),
    recipients: z.array(SnowflakeSchema).max(9).optional(),
  })
  .refine(
    (data) =>
      (data.recipient_id != null && data.recipients == null) ||
      (data.recipient_id == null && data.recipients != null),
    { message: 'Either recipient_id or recipients must be provided, but not both' },
  );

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

export interface GuildControllerDeps {
  guildService: GuildService;
  mfaService: MfaService;
}

/** Registers guild, role, member, invite, channel, thread, forum, and DM/Group DM HTTP endpoints. */
export function GuildController(app: Hono<AppEnv>, deps: GuildControllerDeps): void {
  const { guildService, mfaService } = deps;

  // ---- Guilds ----
  app.post('/guilds', requireAuth, async (ctx) => {
    const user = ctx.get('user')!;
    const body = await parseJson(ctx, GuildCreateSchema);
    return ctx.json(guildService.createGuild(user.id, body));
  });

  app.get('/users/@me/guilds', requireAuth, (ctx) => {
    const user = ctx.get('user')!;
    return ctx.json(guildService.listUserGuilds(user.id));
  });

  app.delete('/users/@me/guilds/:guild_id', requireAuth, (ctx) => {
    const user = ctx.get('user')!;
    guildService.leaveGuild(user.id, ctx.req.param('guild_id'));
    return ctx.body(null, 204);
  });

  app.get('/guilds/:guild_id', requireAuth, (ctx) => {
    const user = ctx.get('user')!;
    return ctx.json(guildService.getGuild(user.id, ctx.req.param('guild_id')));
  });

  app.patch('/guilds/:guild_id', requireAuth, async (ctx) => {
    const user = ctx.get('user')!;
    const reason = parseAuditLogReasonHeader(ctx.req.header('X-Audit-Log-Reason'));
    const body = await parseJson(ctx, GuildUpdateSchema);
    return ctx.json(guildService.updateGuild(user.id, ctx.req.param('guild_id'), body, reason));
  });

  app.post('/guilds/:guild_id/delete', requireAuth, async (ctx) => {
    const user = ctx.get('user')!;
    await enforceSudo(ctx, mfaService, await parseJson(ctx, SudoProofSchema, { allowEmpty: true }));
    await guildService.deleteGuild(user.id, ctx.req.param('guild_id'));
    return ctx.body(null, 204);
  });

  app.delete('/guilds/:guild_id', requireAuth, async (ctx) => {
    const user = ctx.get('user')!;
    await enforceSudo(ctx, mfaService, await parseJson(ctx, SudoProofSchema, { allowEmpty: true }));
    await guildService.deleteGuild(user.id, ctx.req.param('guild_id'));
    return ctx.body(null, 204);
  });

  app.get('/guilds/:guild_id/vanity-url', requireAuth, (ctx) => {
    const user = ctx.get('user')!;
    return ctx.json(guildService.getGuildVanityUrl(user.id, ctx.req.param('guild_id')));
  });

  app.patch('/guilds/:guild_id/vanity-url', requireAuth, async (ctx) => {
    const user = ctx.get('user')!;
    const body = await parseJson(ctx, VanityUrlUpdateSchema);
    return ctx.json(guildService.updateGuildVanityUrl(user.id, ctx.req.param('guild_id'), body.code));
  });

  app.delete('/guilds/:guild_id/vanity-url', requireAuth, (ctx) => {
    const user = ctx.get('user')!;
    guildService.deleteGuildVanityUrl(user.id, ctx.req.param('guild_id'));
    return ctx.body(null, 204);
  });

  // ---- Roles ----
  app.get('/guilds/:guild_id/roles', requireAuth, (ctx) => {
    const user = ctx.get('user')!;
    return ctx.json(guildService.listRoles(user.id, ctx.req.param('guild_id')));
  });

  app.post('/guilds/:guild_id/roles', requireAuth, async (ctx) => {
    const user = ctx.get('user')!;
    const reason = parseAuditLogReasonHeader(ctx.req.header('X-Audit-Log-Reason'));
    const body = await parseJson(ctx, RoleCreateSchema, { allowEmpty: true });
    return ctx.json(guildService.createRole(user.id, ctx.req.param('guild_id'), body, reason));
  });

  app.patch('/guilds/:guild_id/roles', requireAuth, async (ctx) => {
    const user = ctx.get('user')!;
    const reason = parseAuditLogReasonHeader(ctx.req.header('X-Audit-Log-Reason'));
    const body = await parseJson(
      ctx,
      z.array(z.object({ id: z.string().min(1), position: z.number().int().optional() })),
    );
    return ctx.json(guildService.modifyGuildRolePositions(user.id, ctx.req.param('guild_id'), body, reason));
  });

  app.get('/guilds/:guild_id/roles/member-counts', requireAuth, (ctx) => {
    const user = ctx.get('user')!;
    return ctx.json(guildService.getRoleMemberCounts(user.id, ctx.req.param('guild_id')));
  });

  app.patch('/guilds/:guild_id/roles/hoist-positions', requireAuth, async (ctx) => {
    const user = ctx.get('user')!;
    const body = await parseJson(
      ctx,
      z.array(z.object({ id: SnowflakeSchema, hoist_position: z.number().int().min(-2147483648).max(2147483647) })),
    );
    guildService.updateRoleHoistPositions(user.id, ctx.req.param('guild_id'), body);
    return ctx.body(null, 204);
  });

  app.delete('/guilds/:guild_id/roles/hoist-positions', requireAuth, (ctx) => {
    const user = ctx.get('user')!;
    guildService.resetRoleHoistPositions(user.id, ctx.req.param('guild_id'));
    return ctx.body(null, 204);
  });

  app.patch('/guilds/:guild_id/roles/:role_id', requireAuth, async (ctx) => {
    const user = ctx.get('user')!;
    const reason = parseAuditLogReasonHeader(ctx.req.header('X-Audit-Log-Reason'));
    const body = await parseJson(ctx, RoleUpdateSchema);
    return ctx.json(
      guildService.updateRole(user.id, ctx.req.param('guild_id'), ctx.req.param('role_id'), body, reason),
    );
  });

  app.delete('/guilds/:guild_id/roles/:role_id', requireAuth, (ctx) => {
    const user = ctx.get('user')!;
    const reason = parseAuditLogReasonHeader(ctx.req.header('X-Audit-Log-Reason'));
    guildService.deleteRole(user.id, ctx.req.param('guild_id'), ctx.req.param('role_id'), reason);
    return ctx.body(null, 204);
  });

  // ---- Members & Bans ----
  app.get('/guilds/:guild_id/members', requireAuth, (ctx) => {
    const user = ctx.get('user')!;
    const limitParam = ctx.req.query('limit');
    const limit = limitParam ? Number(limitParam) : 100;
    return ctx.json(
      guildService.listMembers(
        user.id,
        ctx.req.param('guild_id'),
        Number.isFinite(limit) ? limit : 100,
      ),
    );
  });

  app.get('/guilds/:guild_id/members/@me', requireAuth, (ctx) => {
    const user = ctx.get('user')!;
    return ctx.json(guildService.getMember(user.id, ctx.req.param('guild_id'), user.id));
  });

  app.put('/guilds/:guild_id/self-assignable-roles', requireAuth, async (ctx) => {
    const user = ctx.get('user')!;
    const body = await parseJson(
      ctx,
      z.object({
        sections: z.array(
          z.object({
            id: z.string().optional(),
            content: z.string().optional(),
            name: z.string().optional(),
            roles: z.array(z.object({ role_id: z.string().min(1) }).passthrough()),
            max_roles: z.number().int().nonnegative().nullable().optional(),
            required_role_ids: z.array(z.string()).optional(),
          }),
        ),
      }),
    );
    const normalizedInput = body.sections.map((s) => ({
      ...s,
      content: s.content ?? s.name ?? '',
    }));
    return ctx.json(guildService.updateSelfAssignableRoles(user.id, ctx.req.param('guild_id'), normalizedInput));
  });

  app.get('/guilds/:guild_id/members/:user_id', requireAuth, (ctx) => {
    const user = ctx.get('user')!;
    return ctx.json(
      guildService.getMember(user.id, ctx.req.param('guild_id'), ctx.req.param('user_id')),
    );
  });

  // Static @me role routes must precede /:user_id/roles/:role_id
  app.put('/guilds/:guild_id/members/@me/roles/:role_id', requireAuth, (ctx) => {
    const user = ctx.get('user')!;
    guildService.toggleSelfAssignableRole(user.id, ctx.req.param('guild_id'), ctx.req.param('role_id'), true);
    return ctx.body(null, 204);
  });

  app.delete('/guilds/:guild_id/members/@me/roles/:role_id', requireAuth, (ctx) => {
    const user = ctx.get('user')!;
    guildService.toggleSelfAssignableRole(user.id, ctx.req.param('guild_id'), ctx.req.param('role_id'), false);
    return ctx.body(null, 204);
  });

  app.put('/guilds/:guild_id/members/:user_id/roles/:role_id', requireAuth, (ctx) => {
    const user = ctx.get('user')!;
    const reason = parseAuditLogReasonHeader(ctx.req.header('X-Audit-Log-Reason'));
    guildService.addMemberRole(
      user.id,
      ctx.req.param('guild_id'),
      ctx.req.param('user_id'),
      ctx.req.param('role_id'),
      reason,
    );
    return ctx.body(null, 204);
  });

  app.delete('/guilds/:guild_id/members/:user_id/roles/:role_id', requireAuth, (ctx) => {
    const user = ctx.get('user')!;
    const reason = parseAuditLogReasonHeader(ctx.req.header('X-Audit-Log-Reason'));
    guildService.removeMemberRole(
      user.id,
      ctx.req.param('guild_id'),
      ctx.req.param('user_id'),
      ctx.req.param('role_id'),
      reason,
    );
    return ctx.body(null, 204);
  });

  // ---- Guild Channels & Overwrites ----
  app.get('/guilds/:guild_id/channels', requireAuth, (ctx) => {
    const user = ctx.get('user')!;
    return ctx.json(guildService.listGuildChannels(user.id, ctx.req.param('guild_id')));
  });

  app.post('/guilds/:guild_id/channels', requireAuth, async (ctx) => {
    const user = ctx.get('user')!;
    const reason = parseAuditLogReasonHeader(ctx.req.header('X-Audit-Log-Reason'));
    const body = await parseJson(ctx, ChannelCreateSchema);
    return ctx.json(guildService.createChannel(user.id, ctx.req.param('guild_id'), body, reason));
  });

  app.patch('/guilds/:guild_id/channels', requireAuth, async (ctx) => {
    const user = ctx.get('user')!;
    const reason = parseAuditLogReasonHeader(ctx.req.header('X-Audit-Log-Reason'));
    const body = await parseJson(
      ctx,
      z.array(
        z.object({
          id: z.string().min(1),
          position: z.number().int().nullable().optional(),
          parent_id: z.string().nullable().optional(),
          lock_permissions: z.boolean().nullable().optional(),
          preceding_sibling_id: z.string().nullable().optional(),
        }),
      ),
    );
    guildService.modifyGuildChannelPositions(user.id, ctx.req.param('guild_id'), body, reason);
    return ctx.body(null, 204);
  });

  app.get('/channels/:channel_id', requireAuth, (ctx) => {
    const user = ctx.get('user')!;
    return ctx.json(guildService.getChannel(user.id, ctx.req.param('channel_id')));
  });

  app.get('/channels/:channel_id/post-data', requireAuth, (ctx) => {
    const user = ctx.get('user')!;
    return ctx.json(guildService.getChannelPostData(user.id, ctx.req.param('channel_id')));
  });

  app.post('/channels/:channel_id/post-data', requireAuth, async (ctx) => {
    const user = ctx.get('user')!;
    return ctx.json(guildService.getChannelPostData(user.id, ctx.req.param('channel_id')));
  });

  app.patch('/channels/:channel_id', requireAuth, async (ctx) => {
    const user = ctx.get('user')!;
    const reason = parseAuditLogReasonHeader(ctx.req.header('X-Audit-Log-Reason'));
    const body = await parseJson(ctx, ChannelUpdateSchema);
    return ctx.json(guildService.updateChannel(user.id, ctx.req.param('channel_id'), body, reason));
  });

  app.delete('/channels/:channel_id', requireAuth, async (ctx) => {
    const user = ctx.get('user')!;
    const reason = parseAuditLogReasonHeader(ctx.req.header('X-Audit-Log-Reason'));
    await guildService.deleteChannel(user.id, ctx.req.param('channel_id'), reason);
    return ctx.body(null, 204);
  });

  app.put('/channels/:channel_id/permissions/:overwrite_id', requireAuth, async (ctx) => {
    const user = ctx.get('user')!;
    const reason = parseAuditLogReasonHeader(ctx.req.header('X-Audit-Log-Reason'));
    const body = await parseJson(ctx, OverwritePutSchema);
    guildService.setChannelPermissionOverwrite(
      user.id,
      ctx.req.param('channel_id'),
      ctx.req.param('overwrite_id'),
      body,
      reason,
    );
    return ctx.body(null, 204);
  });

  app.delete('/channels/:channel_id/permissions/:overwrite_id', requireAuth, (ctx) => {
    const user = ctx.get('user')!;
    const reason = parseAuditLogReasonHeader(ctx.req.header('X-Audit-Log-Reason'));
    guildService.deleteChannelPermissionOverwrite(
      user.id,
      ctx.req.param('channel_id'),
      ctx.req.param('overwrite_id'),
      reason,
    );
    return ctx.body(null, 204);
  });

  // ---- Invites ----
  app.post('/channels/:channel_id/invites', requireAuth, async (ctx) => {
    const user = ctx.get('user')!;
    const reason = parseAuditLogReasonHeader(ctx.req.header('X-Audit-Log-Reason'));
    const body = await parseJson(ctx, InviteCreateSchema, { allowEmpty: true });
    return ctx.json(guildService.createChannelInvite(user.id, ctx.req.param('channel_id'), body, reason));
  });

  app.get('/channels/:channel_id/invites', requireAuth, (ctx) => {
    const user = ctx.get('user')!;
    return ctx.json(guildService.listChannelInvites(user.id, ctx.req.param('channel_id')));
  });

  app.get('/guilds/:guild_id/invites', requireAuth, (ctx) => {
    const user = ctx.get('user')!;
    return ctx.json(guildService.listGuildInvites(user.id, ctx.req.param('guild_id')));
  });

  app.get('/invites/:invite_code', (ctx) => {
    return ctx.json(guildService.getInvite(ctx.req.param('invite_code')));
  });

  app.post('/invites/:invite_code', requireAuth, (ctx) => {
    const user = ctx.get('user')!;
    return ctx.json(guildService.acceptInvite(user.id, ctx.req.param('invite_code')));
  });

  app.delete('/invites/:invite_code', requireAuth, (ctx) => {
    const user = ctx.get('user')!;
    const reason = parseAuditLogReasonHeader(ctx.req.header('X-Audit-Log-Reason'));
    guildService.deleteInvite(user.id, ctx.req.param('invite_code'), reason);
    return ctx.body(null, 204);
  });

  // ---- Forum Tags ----
  app.post('/channels/:channel_id/tags', requireAuth, async (ctx) => {
    const user = ctx.get('user')!;
    const body = await parseJson(ctx, ForumTagSchema);
    return ctx.json(guildService.createForumTag(user.id, ctx.req.param('channel_id'), body));
  });

  app.put('/channels/:channel_id/tags/:tag_id', requireAuth, async (ctx) => {
    const user = ctx.get('user')!;
    const body = await parseJson(ctx, ForumTagSchema);
    return ctx.json(
      guildService.updateForumTag(user.id, ctx.req.param('channel_id'), ctx.req.param('tag_id'), body),
    );
  });

  app.delete('/channels/:channel_id/tags/:tag_id', requireAuth, (ctx) => {
    const user = ctx.get('user')!;
    return ctx.json(
      guildService.deleteForumTag(user.id, ctx.req.param('channel_id'), ctx.req.param('tag_id')),
    );
  });

  // ---- Threads ----
  app.post('/channels/:channel_id/messages/:message_id/threads', requireAuth, async (ctx) => {
    const user = ctx.get('user')!;
    const reason = parseAuditLogReasonHeader(ctx.req.header('X-Audit-Log-Reason'));
    const body = await parseJson(ctx, StartThreadFromMessageSchema);
    return ctx.json(
      guildService.startThreadFromMessage(
        user.id,
        ctx.req.param('channel_id'),
        ctx.req.param('message_id'),
        body,
        reason,
      ),
      201,
    );
  });

  app.post('/channels/:channel_id/threads', requireAuth, async (ctx) => {
    const user = ctx.get('user')!;
    const reason = parseAuditLogReasonHeader(ctx.req.header('X-Audit-Log-Reason'));
    const body = await parseJson(ctx, StartThreadSchema);
    return ctx.json(guildService.startThread(user.id, ctx.req.param('channel_id'), body, reason), 201);
  });

  app.get('/guilds/:guild_id/threads/active', requireAuth, (ctx) => {
    const user = ctx.get('user')!;
    return ctx.json(guildService.listGuildActiveThreads(user.id, ctx.req.param('guild_id')));
  });

  app.get('/channels/:channel_id/threads/archived/public', requireAuth, (ctx) => {
    const user = ctx.get('user')!;
    const limitParam = ctx.req.query('limit');
    const limit = limitParam ? Number(limitParam) : undefined;
    return ctx.json(
      guildService.listArchivedThreads(user.id, ctx.req.param('channel_id'), {
        privateThreads: false,
        limit: limit && Number.isFinite(limit) ? limit : undefined,
      }),
    );
  });

  app.get('/channels/:channel_id/threads/archived/private', requireAuth, (ctx) => {
    const user = ctx.get('user')!;
    const limitParam = ctx.req.query('limit');
    const limit = limitParam ? Number(limitParam) : undefined;
    return ctx.json(
      guildService.listArchivedThreads(user.id, ctx.req.param('channel_id'), {
        privateThreads: true,
        limit: limit && Number.isFinite(limit) ? limit : undefined,
      }),
    );
  });

  app.get('/channels/:channel_id/users/@me/threads/archived/private', requireAuth, (ctx) => {
    const user = ctx.get('user')!;
    const limitParam = ctx.req.query('limit');
    const limit = limitParam ? Number(limitParam) : undefined;
    return ctx.json(
      guildService.listArchivedThreads(user.id, ctx.req.param('channel_id'), {
        privateThreads: true,
        joinedOnly: true,
        limit: limit && Number.isFinite(limit) ? limit : undefined,
      }),
    );
  });

  app.get('/channels/:channel_id/thread-members', requireAuth, (ctx) => {
    const user = ctx.get('user')!;
    return ctx.json(guildService.listThreadMembers(user.id, ctx.req.param('channel_id')));
  });

  app.put('/channels/:channel_id/thread-members/@me', requireAuth, (ctx) => {
    const user = ctx.get('user')!;
    guildService.joinThread(user.id, ctx.req.param('channel_id'));
    return ctx.body(null, 204);
  });

  app.delete('/channels/:channel_id/thread-members/@me', requireAuth, (ctx) => {
    const user = ctx.get('user')!;
    guildService.leaveThread(user.id, ctx.req.param('channel_id'));
    return ctx.body(null, 204);
  });

  app.get('/channels/:channel_id/thread-members/:user_id', requireAuth, (ctx) => {
    const user = ctx.get('user')!;
    const withMember = ctx.req.query('with_member') === 'true';
    return ctx.json(
      guildService.getThreadMember(user.id, ctx.req.param('channel_id'), ctx.req.param('user_id'), {
        withMember,
      }),
    );
  });

  app.put('/channels/:channel_id/thread-members/:user_id', requireAuth, (ctx) => {
    const user = ctx.get('user')!;
    guildService.addThreadMember(user.id, ctx.req.param('channel_id'), ctx.req.param('user_id'));
    return ctx.body(null, 204);
  });

  app.delete('/channels/:channel_id/thread-members/:user_id', requireAuth, (ctx) => {
    const user = ctx.get('user')!;
    guildService.removeThreadMember(
      user.id,
      ctx.req.param('channel_id'),
      ctx.req.param('user_id'),
    );
    return ctx.body(null, 204);
  });

  // ---- DMs & Group DMs ----
  app.get('/users/@me/channels', requireAuth, (ctx) => {
    const user = ctx.get('user')!;
    return ctx.json(guildService.listPrivateChannels(user.id));
  });

  app.post('/users/@me/channels', requireAuth, async (ctx) => {
    const user = ctx.get('user')!;
    const body = await parseJson(ctx, CreatePrivateChannelSchema);
    return ctx.json(guildService.createPrivateChannel(user.id, body));
  });

  app.put('/channels/:channel_id/recipients/:user_id', requireAuth, (ctx) => {
    const user = ctx.get('user')!;
    guildService.addGroupDmRecipient(
      user.id,
      ctx.req.param('channel_id'),
      ctx.req.param('user_id'),
    );
    return ctx.body(null, 204);
  });

  app.delete('/channels/:channel_id/recipients/:user_id', requireAuth, (ctx) => {
    const user = ctx.get('user')!;
    guildService.removeGroupDmRecipient(
      user.id,
      ctx.req.param('channel_id'),
      ctx.req.param('user_id'),
    );
    return ctx.body(null, 204);
  });
}
