// SPDX-License-Identifier: AGPL-3.0-or-later

import { randomBytes } from 'node:crypto';
import type { Hono } from 'hono';
import { z } from 'zod';
import { type AppEnv, requireAuth } from '../auth/AuthMiddleware';
import { enforceSudo, SudoProofSchema } from '../auth/MfaController';
import type { MfaService } from '../auth/MfaService';
import { APIErrorCodes, PermissionBits } from '../core/Constants';
import { BadRequestError, ForbiddenError, NotFoundError, ValidationError } from '../core/Errors';
import type { SnowflakeGenerator } from '../core/Snowflake';
import type { AppDatabase } from '../db/Database';
import type { AssetService } from '../media/AssetService';
import type { AnnouncementService } from '../message/AnnouncementService';
import {
  keepRichEmbeds,
  type MessageService,
  resolveChannelAccess,
  serializeWebhookAuthor,
  toRichEmbeds,
} from '../message/MessageService';
import { hasPermission } from '../permissions/Permissions';
import type { EventBus } from '../runtime/EventBus';
import type { GuildService } from './GuildService';

export interface GuildExtensionsControllerDeps {
  db: AppDatabase;
  snowflakes: SnowflakeGenerator;
  bus?: EventBus;
  guildService: GuildService;
  messageService: MessageService;
  announcementService: AnnouncementService;
  mfaService: MfaService;
  assetService: AssetService;
}

const CreateWebhookSchema = z.object({
  name: z.string().trim().min(1).max(80),
  avatar: z.string().nullable().optional(),
});

const PatchWebhookSchema = z.object({
  name: z.string().trim().min(1).max(80).optional(),
  avatar: z.string().nullable().optional(),
  channel_id: z.string().min(1).optional(),
});

const ExecuteWebhookSchema = z.object({
  content: z.string().max(4000).optional(),
  username: z.string().max(80).optional(),
  avatar_url: z.string().max(2048).optional(),
  embeds: z.array(z.unknown()).max(10).optional(),
});

async function parseBody<T extends z.ZodTypeAny>(
  textPromise: Promise<string>,
  schema: T,
  allowEmpty = false,
): Promise<z.infer<T>> {
  const text = await textPromise;
  let raw: unknown;
  if (!text.trim()) {
    if (!allowEmpty) {
      throw new BadRequestError({
        code: APIErrorCodes.INVALID_FORM_BODY,
        message: 'Request body is required',
      });
    }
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
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    throw ValidationError.fromZodError(parsed.error);
  }
  return parsed.data;
}

function assertGuildMember(db: AppDatabase, guildId: string, userId: string): { owner_id: string } {
  const guild = db.sqlite
    .query('SELECT id, owner_id FROM guilds WHERE id = ?')
    .get(guildId) as { id: string; owner_id: string } | null;
  if (!guild) {
    throw new NotFoundError({ message: 'Guild not found' });
  }
  const member = db.sqlite
    .query('SELECT user_id FROM guild_members WHERE guild_id = ? AND user_id = ?')
    .get(guildId, userId) as { user_id: string } | null;
  if (!member) {
    throw new ForbiddenError({ message: 'You are not a member of this guild' });
  }
  return guild;
}

function assertGuildManager(db: AppDatabase, guildId: string, userId: string, permBit: bigint): void {
  const guild = assertGuildMember(db, guildId, userId);
  if (guild.owner_id === userId) return;

  const roles = db.sqlite
    .query(
      `SELECT r.permissions
       FROM roles r
       LEFT JOIN member_roles mr ON mr.role_id = r.id AND mr.guild_id = r.guild_id AND mr.user_id = ?
       WHERE r.guild_id = ? AND (r.id = ? OR mr.user_id IS NOT NULL)`,
    )
    .all(userId, guildId, guildId) as Array<{ permissions: string }>;

  let combined = 0n;
  for (const r of roles) {
    combined |= BigInt(r.permissions || '0');
  }
  if ((combined & PermissionBits.ADMINISTRATOR) !== 0n || (combined & permBit) !== 0n) {
    return;
  }
  throw new ForbiddenError({ message: 'Missing permissions' });
}

/** Registers webhooks and extended guild/channel endpoints. */
export function GuildExtensionsController(app: Hono<AppEnv>, deps: GuildExtensionsControllerDeps): void {
  const { db, snowflakes, bus, announcementService, guildService, messageService, mfaService, assetService } = deps;

  /** Lists webhooks for managers. Followed channels show their origin instead of a token. */
  const listWebhooks = (column: 'id' | 'channel_id' | 'guild_id', value: string) => {
    const rows = db.sqlite
      .query(
        `SELECT w.id, w.guild_id, w.channel_id, w.name, w.avatar_hash, w.token, w.type, w.created_at, w.creator_id,
                c.id AS source_id, c.name AS source_name, g.id AS source_guild_id, g.name AS source_guild_name, g.icon_hash AS source_icon
         FROM webhooks w
         LEFT JOIN channels c ON c.id = w.source_channel_id
         LEFT JOIN guilds g ON g.id = c.guild_id
         WHERE w.${column} = ? ORDER BY w.created_at`,
      )
      .all(value) as Array<Record<string, any>>;
    return rows.map((row) => ({
      id: row.id as string,
      guild_id: row.guild_id as string | null,
      channel_id: row.channel_id as string,
      name: row.name as string,
      avatar: row.avatar_hash as string | null,
      type: row.type as number,
      created_at: row.created_at as string,
      ...(row.source_id
        ? {
            source_guild: { id: row.source_guild_id, name: row.source_guild_name, icon: row.source_icon },
            source_channel: { id: row.source_id, name: row.source_name },
          }
        : { token: row.token as string }),
    }));
  };

  /** Checks a permission on one channel, including its overwrites, and returns the channel. */
  const requireWebhookChannel = (channelId: string, userId: string) => {
    const access = resolveChannelAccess(db, channelId, userId, { requireTextCapable: true });
    if (!access.isGuild || !access.channel.guild_id || access.isThread) {
      throw new NotFoundError({ message: 'Channel not found' });
    }
    if (!access.isOwner && !hasPermission(access.permissions, PermissionBits.MANAGE_WEBHOOKS)) {
      throw new ForbiddenError({ message: 'Missing permissions' });
    }
    return { id: access.channel.id, guild_id: access.channel.guild_id };
  };

  /** Stores a new webhook picture around `save` and returns the resulting avatar hash. */
  const withWebhookAvatar = (
    webhook: { id: string; avatar_hash: string | null },
    input: string | null | undefined,
    save: (hash: string | null) => void,
  ): Promise<string | null> =>
    assetService.apply(
      [{ kind: 'avatar', owner: `avatars/${webhook.id}`, field: 'avatar', input, previousHash: webhook.avatar_hash }],
      ([uploaded]) => {
        const hash = uploaded === undefined ? webhook.avatar_hash : uploaded;
        save(hash);
        return hash;
      },
    );

  const requireWebhookByToken = (webhookId: string, token: string) => {
    const wh = db.sqlite
      .query('SELECT id, guild_id, channel_id, name, avatar_hash, token, type FROM webhooks WHERE id = ? AND token = ? AND type = 1')
      .get(webhookId, token) as {
      id: string;
      guild_id: string | null;
      channel_id: string;
      name: string;
      avatar_hash: string | null;
      token: string;
      type: number;
    } | null;
    if (!wh) throw new NotFoundError({ message: 'Webhook not found' });
    return wh;
  };

  const resolveWebhookTargetChannel = (baseChannelId: string, threadId?: string): string => {
    if (!threadId) return baseChannelId;
    const thread = db.sqlite
      .query('SELECT id, parent_id FROM channels WHERE id = ?')
      .get(threadId) as { id: string; parent_id: string | null } | null;
    if (!thread) throw new NotFoundError({ message: 'Thread not found' });
    if (thread.parent_id !== baseChannelId) {
      throw new BadRequestError({
        code: APIErrorCodes.INVALID_FORM_BODY,
        message: 'Thread does not belong to webhook channel',
      });
    }
    return thread.id;
  };

  const executeWebhookMessage = (
    wh: { id: string; guild_id: string | null; channel_id: string; name: string; avatar_hash: string | null },
    targetChannelId: string,
    opts: { content?: string; embeds?: unknown[]; username?: string },
  ) => {
    const msgId = snowflakes.generateString();
    const nowIso = new Date().toISOString();
    const content = opts.content ?? '';
    const embeds = toRichEmbeds(opts.embeds ?? []);
    if (!content.trim() && embeds.length === 0) {
      throw new BadRequestError({ code: APIErrorCodes.INVALID_FORM_BODY, message: 'Message cannot be empty' });
    }
    const username = opts.username?.trim() || wh.name;
    db.writeTransaction(() => {
      db.sqlite
        .query(
          `INSERT INTO messages (id, channel_id, guild_id, author_id, webhook_id, webhook_username, content, embeds_json, created_at)
           VALUES (?, ?, ?, NULL, ?, ?, ?, ?, ?)`,
        )
        .run(msgId, targetChannelId, wh.guild_id, wh.id, username, content, JSON.stringify(embeds), nowIso);
      db.sqlite
        .query('UPDATE channels SET last_message_id = ?, message_count = message_count + 1 WHERE id = ?')
        .run(msgId, targetChannelId);
    });

    const payload = {
      id: msgId,
      channel_id: targetChannelId,
      guild_id: wh.guild_id,
      webhook_id: wh.id,
      type: 0,
      flags: 0,
      tts: false,
      pinned: false,
      mention_everyone: false,
      mentions: [],
      mention_roles: [],
      attachments: [],
      reactions: [],
      content,
      embeds,
      timestamp: nowIso,
      edited_timestamp: null,
      author: serializeWebhookAuthor(wh, username),
    };
    bus?.emit('MESSAGE_CREATE', payload);
    return payload;
  };

  // --- Webhooks ---
  app.get('/channels/:channel_id/webhooks', requireAuth, (ctx) => {
    const user = ctx.get('user')!;
    const channelId = ctx.req.param('channel_id');
    requireWebhookChannel(channelId, user.id);
    return ctx.json(
      listWebhooks('channel_id', channelId),
    );
  });

  app.post('/channels/:channel_id/webhooks', requireAuth, async (ctx) => {
    const user = ctx.get('user')!;
    const channelId = ctx.req.param('channel_id');
    const ch = requireWebhookChannel(channelId, user.id);
    const body = await parseBody(ctx.req.text(), CreateWebhookSchema);
    const id = snowflakes.generateString();
    const token = randomBytes(32).toString('hex');
    const avatar = await withWebhookAvatar({ id, avatar_hash: null }, body.avatar, (hash) => {
      db.sqlite
        .query('INSERT INTO webhooks (id, guild_id, channel_id, creator_id, name, avatar_hash, token, type) VALUES (?, ?, ?, ?, ?, ?, ?, 1)')
        .run(id, ch.guild_id, channelId, user.id, body.name, hash, token);
    });
    bus?.emit('WEBHOOKS_UPDATE', { guild_id: ch.guild_id, channel_id: channelId });
    return ctx.json(
      { id, guild_id: ch.guild_id, channel_id: channelId, name: body.name, avatar, token, type: 1 },
      201,
    );
  });

  app.get('/guilds/:guild_id/webhooks', requireAuth, (ctx) => {
    const user = ctx.get('user')!;
    const guildId = ctx.req.param('guild_id');
    assertGuildManager(db, guildId, user.id, PermissionBits.MANAGE_WEBHOOKS);
    return ctx.json(
      listWebhooks('guild_id', guildId),
    );
  });

  app.get('/webhooks/:webhook_id', requireAuth, (ctx) => {
    const user = ctx.get('user')!;
    const [row] = listWebhooks('id', ctx.req.param('webhook_id'));
    if (!row || !row.guild_id) throw new NotFoundError({ message: 'Webhook not found' });
    assertGuildManager(db, row.guild_id, user.id, PermissionBits.MANAGE_WEBHOOKS);
    return ctx.json(row);
  });

  app.patch('/webhooks/:webhook_id', requireAuth, async (ctx) => {
    const user = ctx.get('user')!;
    const webhookId = ctx.req.param('webhook_id');
    const row = db.sqlite
      .query('SELECT id, guild_id, channel_id, name, avatar_hash, token, type FROM webhooks WHERE id = ?')
      .get(webhookId) as {
      id: string;
      guild_id: string | null;
      channel_id: string;
      name: string;
      avatar_hash: string | null;
      token: string;
      type: number;
    } | null;
    if (!row || !row.guild_id) throw new NotFoundError({ message: 'Webhook not found' });
    assertGuildManager(db, row.guild_id, user.id, PermissionBits.MANAGE_WEBHOOKS);
    const body = await parseBody(ctx.req.text(), PatchWebhookSchema, true);
    const nextName = body.name ?? row.name;
    const nextChannel = body.channel_id ?? row.channel_id;
    if (nextChannel !== row.channel_id && requireWebhookChannel(nextChannel, user.id).guild_id !== row.guild_id) {
      throw new BadRequestError({
        code: APIErrorCodes.INVALID_FORM_BODY,
        message: 'Webhooks can only move to a channel of the same guild',
      });
    }
    const nextAvatar = await withWebhookAvatar(row, body.avatar, (hash) => {
      db.sqlite
        .query('UPDATE webhooks SET name = ?, channel_id = ?, avatar_hash = ? WHERE id = ?')
        .run(nextName, nextChannel, hash, webhookId);
    });
    bus?.emit('WEBHOOKS_UPDATE', { guild_id: row.guild_id, channel_id: nextChannel });
    if (nextChannel !== row.channel_id) {
      bus?.emit('WEBHOOKS_UPDATE', { guild_id: row.guild_id, channel_id: row.channel_id });
    }
    return ctx.json({
      id: row.id,
      guild_id: row.guild_id,
      channel_id: nextChannel,
      name: nextName,
      avatar: nextAvatar,
      ...(row.type === 1 ? { token: row.token } : {}),
      type: row.type,
    });
  });

  app.delete('/webhooks/:webhook_id', requireAuth, (ctx) => {
    const user = ctx.get('user')!;
    const webhookId = ctx.req.param('webhook_id');
    const row = db.sqlite
      .query('SELECT guild_id, channel_id FROM webhooks WHERE id = ?')
      .get(webhookId) as { guild_id: string | null; channel_id: string } | null;
    if (!row || !row.guild_id) throw new NotFoundError({ message: 'Webhook not found' });
    assertGuildManager(db, row.guild_id, user.id, PermissionBits.MANAGE_WEBHOOKS);
    db.sqlite.query('DELETE FROM webhooks WHERE id = ?').run(webhookId);
    bus?.emit('WEBHOOKS_UPDATE', { guild_id: row.guild_id, channel_id: row.channel_id });
    return ctx.body(null, 204);
  });

  app.get('/webhooks/:webhook_id/:token', (ctx) => {
    const wh = requireWebhookByToken(ctx.req.param('webhook_id'), ctx.req.param('token'));
    return ctx.json({
      id: wh.id,
      guild_id: wh.guild_id,
      channel_id: wh.channel_id,
      name: wh.name,
      avatar: wh.avatar_hash,
      token: wh.token,
      type: wh.type,
    });
  });

  app.patch('/webhooks/:webhook_id/:token', async (ctx) => {
    const wh = requireWebhookByToken(ctx.req.param('webhook_id'), ctx.req.param('token'));
    const body = await parseBody(
      ctx.req.text(),
      z.object({
        name: z.string().trim().min(1).max(80).optional(),
        avatar: z.string().nullable().optional(),
      }),
      true,
    );
    const nextName = body.name ?? wh.name;
    const nextAvatar = await withWebhookAvatar(wh, body.avatar, (hash) => {
      db.sqlite.query('UPDATE webhooks SET name = ?, avatar_hash = ? WHERE id = ?').run(nextName, hash, wh.id);
    });
    if (wh.guild_id) {
      bus?.emit('WEBHOOKS_UPDATE', { guild_id: wh.guild_id, channel_id: wh.channel_id });
    }
    return ctx.json({
      id: wh.id,
      guild_id: wh.guild_id,
      channel_id: wh.channel_id,
      name: nextName,
      avatar: nextAvatar,
      token: wh.token,
      type: wh.type,
    });
  });

  app.delete('/webhooks/:webhook_id/:token', (ctx) => {
    const wh = requireWebhookByToken(ctx.req.param('webhook_id'), ctx.req.param('token'));
    db.sqlite.query('DELETE FROM webhooks WHERE id = ?').run(wh.id);
    if (wh.guild_id) {
      bus?.emit('WEBHOOKS_UPDATE', { guild_id: wh.guild_id, channel_id: wh.channel_id });
    }
    return ctx.body(null, 204);
  });

  app.post('/webhooks/:webhook_id/:token', async (ctx) => {
    const wh = requireWebhookByToken(ctx.req.param('webhook_id'), ctx.req.param('token'));
    const targetChannelId = resolveWebhookTargetChannel(wh.channel_id, ctx.req.query('thread_id'));
    const body = await parseBody(ctx.req.text(), ExecuteWebhookSchema);
    const payload = executeWebhookMessage(wh, targetChannelId, body);
    return ctx.json(payload);
  });

  app.get('/webhooks/:webhook_id/:token/messages/:message_id', (ctx) => {
    const wh = requireWebhookByToken(ctx.req.param('webhook_id'), ctx.req.param('token'));
    const targetChannelId = resolveWebhookTargetChannel(wh.channel_id, ctx.req.query('thread_id'));
    const msgId = ctx.req.param('message_id');
    const msg = db.sqlite
      .query(
        `SELECT id, channel_id, guild_id, webhook_id, type, content, flags, tts, pinned,
                mention_everyone, embeds_json, webhook_username, created_at, edited_timestamp
         FROM messages
         WHERE id = ? AND channel_id = ? AND webhook_id = ?`,
      )
      .get(msgId, targetChannelId, wh.id) as {
      id: string;
      channel_id: string;
      guild_id: string | null;
      webhook_id: string;
      type: number;
      content: string;
      flags: number;
      tts: number;
      pinned: number;
      mention_everyone: number;
      embeds_json: string;
      webhook_username: string | null;
      created_at: string;
      edited_timestamp: string | null;
    } | null;
    if (!msg) throw new NotFoundError({ message: 'Webhook message not found' });
    return ctx.json({
      id: msg.id,
      channel_id: msg.channel_id,
      guild_id: msg.guild_id,
      webhook_id: msg.webhook_id,
      type: msg.type,
      flags: msg.flags,
      tts: Boolean(msg.tts),
      pinned: Boolean(msg.pinned),
      mention_everyone: Boolean(msg.mention_everyone),
      mentions: [],
      mention_roles: [],
      attachments: [],
      reactions: [],
      content: msg.content,
      embeds: JSON.parse(msg.embeds_json || '[]'),
      timestamp: msg.created_at,
      edited_timestamp: msg.edited_timestamp,
      author: serializeWebhookAuthor(wh, msg.webhook_username),
    });
  });

  app.patch('/webhooks/:webhook_id/:token/messages/:message_id', async (ctx) => {
    const wh = requireWebhookByToken(ctx.req.param('webhook_id'), ctx.req.param('token'));
    const targetChannelId = resolveWebhookTargetChannel(wh.channel_id, ctx.req.query('thread_id'));
    const msgId = ctx.req.param('message_id');
    const msg = db.sqlite
      .query(
        'SELECT id, channel_id, guild_id, webhook_id, type, content, flags, tts, pinned, mention_everyone, embeds_json, webhook_username, created_at FROM messages WHERE id = ? AND channel_id = ? AND webhook_id = ?',
      )
      .get(msgId, targetChannelId, wh.id) as {
      id: string;
      channel_id: string;
      guild_id: string | null;
      webhook_id: string;
      type: number;
      content: string;
      flags: number;
      tts: number;
      pinned: number;
      mention_everyone: number;
      embeds_json: string;
      webhook_username: string | null;
      created_at: string;
    } | null;
    if (!msg) throw new NotFoundError({ message: 'Webhook message not found' });

    const body = await parseBody(
      ctx.req.text(),
      z.object({
        content: z.string().max(4000).nullable().optional(),
        embeds: z.array(z.unknown()).max(10).optional(),
      }),
      true,
    );
    const nextContent = body.content !== undefined ? (body.content ?? '') : msg.content;
    const nextEmbeds =
      body.embeds !== undefined
        ? toRichEmbeds(body.embeds)
        : body.content !== undefined
          ? keepRichEmbeds(msg.embeds_json)
          : (JSON.parse(msg.embeds_json || '[]') as unknown[]);
    const nowIso = new Date().toISOString();
    db.sqlite
      .query('UPDATE messages SET content = ?, embeds_json = ?, edited_timestamp = ? WHERE id = ?')
      .run(nextContent, JSON.stringify(nextEmbeds), nowIso, msgId);

    const payload = {
      id: msg.id,
      channel_id: msg.channel_id,
      guild_id: msg.guild_id,
      webhook_id: msg.webhook_id,
      type: msg.type,
      flags: msg.flags,
      tts: Boolean(msg.tts),
      pinned: Boolean(msg.pinned),
      mention_everyone: Boolean(msg.mention_everyone),
      mentions: [],
      mention_roles: [],
      attachments: [],
      reactions: [],
      content: nextContent,
      embeds: nextEmbeds,
      timestamp: msg.created_at,
      edited_timestamp: nowIso,
      author: serializeWebhookAuthor(wh, msg.webhook_username),
    };
    bus?.emit('MESSAGE_UPDATE', payload);
    messageService.updatePreviews(msg.channel_id, msg.id);
    return ctx.json(payload);
  });

  app.delete('/webhooks/:webhook_id/:token/messages/:message_id', (ctx) => {
    const wh = requireWebhookByToken(ctx.req.param('webhook_id'), ctx.req.param('token'));
    const targetChannelId = resolveWebhookTargetChannel(wh.channel_id, ctx.req.query('thread_id'));
    const msgId = ctx.req.param('message_id');
    const deleted = db.writeTransaction(() => {
      const res = db.sqlite
        .query('DELETE FROM messages WHERE id = ? AND channel_id = ? AND webhook_id = ?')
        .run(msgId, targetChannelId, wh.id);
      if (res.changes === 0) return false;
      db.sqlite
        .query(
          `UPDATE channels
           SET last_message_id = (SELECT id FROM messages WHERE channel_id = channels.id ORDER BY LENGTH(id) DESC, id DESC LIMIT 1),
               message_count = MAX(0, message_count - 1)
           WHERE id = ?`,
        )
        .run(targetChannelId);
      return true;
    });
    if (!deleted) throw new NotFoundError({ message: 'Webhook message not found' });
    bus?.emit('MESSAGE_DELETE', { id: msgId, channel_id: targetChannelId, guild_id: wh.guild_id });
    return ctx.body(null, 204);
  });

  app.post('/webhooks/:webhook_id/:token/github', async (ctx) => {
    const wh = requireWebhookByToken(ctx.req.param('webhook_id'), ctx.req.param('token'));
    const targetChannelId = resolveWebhookTargetChannel(wh.channel_id, ctx.req.query('thread_id'));
    const body = await parseBody(ctx.req.text(), z.record(z.unknown()), true);
    const eventName = ctx.req.header('x-github-event') ?? 'event';
    const repoName =
      typeof body.repository === 'object' && body.repository !== null && typeof (body.repository as Record<string, unknown>).full_name === 'string'
        ? ((body.repository as Record<string, unknown>).full_name as string)
        : undefined;
    const action = typeof body.action === 'string' ? body.action : undefined;
    const title = `GitHub${repoName ? ` (${repoName})` : ''}: ${eventName}${action ? ` [${action}]` : ''}`;
    executeWebhookMessage(wh, targetChannelId, {
      content: '',
      embeds: [{ title, description: `Received GitHub ${eventName} event.` }],
    });
    return ctx.body(null, 204);
  });

  app.post('/webhooks/:webhook_id/:token/slack', async (ctx) => {
    const wh = requireWebhookByToken(ctx.req.param('webhook_id'), ctx.req.param('token'));
    const targetChannelId = resolveWebhookTargetChannel(wh.channel_id, ctx.req.query('thread_id'));
    const body = await parseBody(
      ctx.req.text(),
      z.object({
        text: z.string().max(4000).optional(),
        username: z.string().max(80).optional(),
        icon_url: z.string().max(2048).optional(),
        attachments: z.array(z.record(z.unknown())).max(10).optional(),
      }),
      true,
    );
    const embeds = (body.attachments ?? []).map((att) => ({
      title: typeof att.title === 'string' ? att.title : undefined,
      description: typeof att.text === 'string' ? att.text : typeof att.fallback === 'string' ? att.fallback : undefined,
      url: typeof att.title_link === 'string' ? att.title_link : undefined,
    }));
    executeWebhookMessage(wh, targetChannelId, {
      content: body.text ?? '',
      username: body.username,
      embeds,
    });
    return ctx.text('ok', 200);
  });

  app.post('/webhooks/:webhook_id/:token/instatus', async (ctx) => {
    const wh = requireWebhookByToken(ctx.req.param('webhook_id'), ctx.req.param('token'));
    const targetChannelId = resolveWebhookTargetChannel(wh.channel_id, ctx.req.query('thread_id'));
    const body = await parseBody(ctx.req.text(), z.record(z.unknown()), true);
    const incident = typeof body.incident === 'object' && body.incident !== null ? (body.incident as Record<string, unknown>) : undefined;
    const maintenance =
      typeof body.maintenance === 'object' && body.maintenance !== null ? (body.maintenance as Record<string, unknown>) : undefined;
    const title =
      (typeof incident?.name === 'string' ? incident.name : undefined) ??
      (typeof maintenance?.name === 'string' ? maintenance.name : undefined) ??
      'Instatus update';
    const description =
      (typeof incident?.status === 'string' ? `Status: ${incident.status}` : undefined) ??
      (typeof maintenance?.status === 'string' ? `Status: ${maintenance.status}` : undefined) ??
      'Status page update received.';
    executeWebhookMessage(wh, targetChannelId, {
      content: '',
      embeds: [{ title, description }],
    });
    return ctx.body(null, 204);
  });

  app.post('/webhooks/:webhook_id/:token/libredesk', async (ctx) => {
    const wh = requireWebhookByToken(ctx.req.param('webhook_id'), ctx.req.param('token'));
    const targetChannelId = resolveWebhookTargetChannel(wh.channel_id, ctx.req.query('thread_id'));
    const body = await parseBody(ctx.req.text(), z.record(z.unknown()), true);
    const eventName = typeof body.event === 'string' ? body.event : 'event';
    const title = `LibreDesk: ${eventName}`;
    executeWebhookMessage(wh, targetChannelId, {
      content: '',
      embeds: [{ title, description: `LibreDesk webhook ${eventName}` }],
    });
    return ctx.body(null, 204);
  });

  // --- Guild & Channel Misc Extensions ---
  app.post('/guilds/:guild_id/transfer-ownership', requireAuth, async (ctx) => {
    const user = ctx.get('user')!;
    const guildId = ctx.req.param('guild_id');
    const body = await parseBody(
      ctx.req.text(),
      SudoProofSchema.extend({ new_owner_id: z.string().min(1).optional(), owner_id: z.string().min(1).optional() }),
    );
    const newOwnerId = body.new_owner_id ?? body.owner_id;
    if (!newOwnerId) throw ValidationError.fromPath('new_owner_id', 'required', 'new_owner_id is required');
    await enforceSudo(ctx, mfaService, body);
    return ctx.json(guildService.transferOwnership(user.id, guildId, newOwnerId));
  });

  app.post('/guilds/:guild_id/members-search', requireAuth, async (ctx) => {
    const user = ctx.get('user')!;
    const guildId = ctx.req.param('guild_id');
    assertGuildMember(db, guildId, user.id);
    const body = await parseBody(
      ctx.req.text(),
      z.object({
        query: z.string().optional(),
        limit: z.number().int().min(1).max(1000).optional(),
        offset: z.number().int().min(0).optional(),
        sort_by: z.string().optional(),
        sort_order: z.enum(['asc', 'desc']).optional(),
        role_ids: z.array(z.string()).optional(),
      }),
      true,
    );
    const qRaw = (body.query ?? '').trim();
    const q = `%${qRaw}%`;
    const limit = body.limit ?? 25;
    const offset = body.offset ?? 0;
    const orderDir = body.sort_order === 'asc' ? 'ASC' : 'DESC';

    const allRows = db.sqlite
      .query(
        `SELECT gm.user_id, gm.nick, gm.joined_at, u.username, u.discriminator, u.global_name, u.avatar_hash, u.flags, u.is_bot
         FROM guild_members gm
         JOIN users u ON u.id = gm.user_id
         WHERE gm.guild_id = ?
           AND (gm.user_id = ? OR u.username LIKE ? OR COALESCE(u.global_name, '') LIKE ? OR COALESCE(gm.nick, '') LIKE ?)
         ORDER BY gm.joined_at ${orderDir}`,
      )
      .all(guildId, qRaw, q, q, q) as Array<{
      user_id: string;
      nick: string | null;
      joined_at: string;
      username: string;
      discriminator: string;
      global_name: string | null;
      avatar_hash: string | null;
      flags: number;
      is_bot: number;
    }>;

    const roleRows = db.sqlite
      .query('SELECT user_id, role_id FROM member_roles WHERE guild_id = ?')
      .all(guildId) as Array<{ user_id: string; role_id: string }>;
    const rolesByUser = new Map<string, string[]>();
    for (const rr of roleRows) {
      const list = rolesByUser.get(rr.user_id) ?? [];
      list.push(rr.role_id);
      rolesByUser.set(rr.user_id, list);
    }

    const filtered =
      body.role_ids && body.role_ids.length > 0
        ? allRows.filter((r) => {
            const userRoles = rolesByUser.get(r.user_id) ?? [];
            return body.role_ids!.some((rid) => userRoles.includes(rid));
          })
        : allRows;

    const pageRows = filtered.slice(offset, offset + limit);
    return ctx.json({
      members: pageRows.map((r) => {
        const parsedMs = Date.parse(r.joined_at);
        const joinedAtSec = Number.isFinite(parsedMs) ? Math.floor(parsedMs / 1000) : Math.floor(Date.now() / 1000);
        return {
          user_id: r.user_id,
          username: r.username,
          discriminator: r.discriminator,
          global_name: r.global_name,
          nickname: r.nick,
          avatar: r.avatar_hash,
          role_ids: rolesByUser.get(r.user_id) ?? [],
          joined_at: joinedAtSec,
          is_bot: Boolean(r.is_bot),
          flags: r.flags,
          supplemental: {
            join_source_type: 5,
            source_invite_code: null,
            inviter_id: null,
          },
        };
      }),
      total_result_count: filtered.length,
      page_result_count: pageRows.length,
      indexing: false,
    });
  });

  app.post('/invites/:code/visit', requireAuth, (ctx) => {
    return ctx.json(guildService.visitInvite(ctx.get('user')!.id, ctx.req.param('code')));
  });

  app.post('/channels/:channel_id/pins/ack', requireAuth, (ctx) => {
    const user = ctx.get('user')!;
    const channelId = ctx.req.param('channel_id');
    resolveChannelAccess(db, channelId, user.id);
    bus?.emit('CHANNEL_PINS_ACK', {
      user_id: user.id,
      channel_id: channelId,
      timestamp: new Date().toISOString(),
    });
    return ctx.body(null, 204);
  });

  app.post('/channels/:channel_id/messages/purge', requireAuth, async (ctx) => {
    const user = ctx.get('user')!;
    const channelId = ctx.req.param('channel_id');
    const body = await parseBody(ctx.req.text(), z.object({ limit: z.number().int().min(1).max(100).optional() }), true);
    return ctx.json({ deleted_count: await messageService.purgeMessages(user.id, channelId, body.limit ?? 50) });
  });

  app.post('/channels/:channel_id/followers', requireAuth, async (ctx) => {
    const body = await parseBody(
      ctx.req.text(),
      z.object({ webhook_channel_id: z.union([z.string(), z.number()]).transform(String) }),
    );
    const reason = ctx.req.header('x-audit-log-reason') ?? null;
    return ctx.json(
      await announcementService.follow(ctx.get('user')!.id, ctx.req.param('channel_id'), body.webhook_channel_id, reason),
    );
  });

  app.get('/channels/:channel_id/follower-stats', requireAuth, (ctx) => {
    return ctx.json(announcementService.followerStats(ctx.get('user')!.id, ctx.req.param('channel_id')));
  });

  app.get('/channels/:channel_id/slowmode', requireAuth, (ctx) => {
    return ctx.json(messageService.getSlowmodeState(ctx.get('user')!.id, ctx.req.param('channel_id')));
  });

  app.patch('/channels/:channel_id/slowmode', requireAuth, async (ctx) => {
    const user = ctx.get('user')!;
    const body = await parseBody(ctx.req.text(), z.object({ rate_limit_per_user: z.number().int().min(0).max(21600) }));
    return ctx.json(guildService.updateChannel(user.id, ctx.req.param('channel_id'), body));
  });

  app.patch('/channels/:channel_id/thread-members/@me/settings', requireAuth, (ctx) => {
    return ctx.json({ flags: 0, muted: false });
  });

  app.get('/channels/:channel_id/threads/search', requireAuth, (ctx) => {
    const query = z
      .object({
        name: z.string().max(100).optional(),
        query: z.string().max(100).optional(),
        archived: z.enum(['true', 'false']).optional(),
        sort_order: z.enum(['asc', 'desc']).optional(),
        limit: z.coerce.number().int().min(1).max(100).default(25),
        offset: z.coerce.number().int().min(0).max(9975).default(0),
      })
      .safeParse(ctx.req.query());
    if (!query.success) throw ValidationError.fromZodError(query.error);
    const { name, query: legacyName, archived, sort_order: sortOrder, limit, offset } = query.data;
    return ctx.json(
      guildService.searchThreads(ctx.get('user')!.id, ctx.req.param('channel_id'), {
        name: name ?? legacyName,
        archived: archived === undefined ? undefined : archived === 'true',
        ascending: sortOrder === 'asc',
        limit,
        offset,
      }),
    );
  });
}
