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
import { type MessageService, resolveChannelAccess, serializeWebhookAuthor } from '../message/MessageService';
import { hasPermission } from '../permissions/Permissions';
import type { EventBus } from '../runtime/EventBus';
import type { GuildService } from './GuildService';

export interface GuildExtensionsControllerDeps {
  db: AppDatabase;
  snowflakes: SnowflakeGenerator;
  bus?: EventBus;
  guildService: GuildService;
  messageService: MessageService;
  mfaService: MfaService;
}

const CreateEmojiSchema = z.object({
  name: z.string().trim().min(2).max(32),
  image: z.string().optional(),
  animated: z.boolean().optional(),
});

const PatchEmojiSchema = z.object({
  name: z.string().trim().min(2).max(32).optional(),
});

const CreateStickerSchema = z.object({
  name: z.string().trim().min(2).max(32),
  description: z.string().max(120).optional(),
  tags: z.string().max(200).optional(),
  format_type: z.number().int().min(1).max(4).optional(),
});

const PatchStickerSchema = z.object({
  name: z.string().trim().min(2).max(32).optional(),
  description: z.string().max(120).optional(),
  tags: z.string().max(200).optional(),
});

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

/** Registers emojis, stickers, webhooks, and extended guild/channel endpoints. */
export function GuildExtensionsController(app: Hono<AppEnv>, deps: GuildExtensionsControllerDeps): void {
  const { db, snowflakes, bus, guildService, messageService, mfaService } = deps;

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

  const listGuildEmojisSerialized = (guildId: string) => {
    const rows = db.sqlite
      .query('SELECT id, name, animated, available FROM guild_emojis WHERE guild_id = ? ORDER BY created_at ASC')
      .all(guildId) as Array<{
      id: string;
      name: string;
      animated: number;
      available: number;
    }>;
    return rows.map((r) => ({
      id: r.id,
      name: r.name,
      animated: Boolean(r.animated),
      available: Boolean(r.available),
      roles: [],
    }));
  };

  const emitGuildEmojisUpdate = (guildId: string) => {
    bus?.emit('GUILD_EMOJIS_UPDATE', {
      guild_id: guildId,
      emojis: listGuildEmojisSerialized(guildId),
    });
  };

  const listGuildStickersSerialized = (guildId: string) => {
    const rows = db.sqlite
      .query('SELECT id, guild_id, name, description, tags, format_type, available FROM guild_stickers WHERE guild_id = ? ORDER BY created_at ASC')
      .all(guildId) as Array<{
      id: string;
      guild_id: string;
      name: string;
      description: string;
      tags: string;
      format_type: number;
      available: number;
    }>;
    return rows.map((r) => ({ ...r, available: Boolean(r.available) }));
  };

  const emitGuildStickersUpdate = (guildId: string) => {
    bus?.emit('GUILD_STICKERS_UPDATE', {
      guild_id: guildId,
      stickers: listGuildStickersSerialized(guildId),
    });
  };

  const requireWebhookByToken = (webhookId: string, token: string) => {
    const wh = db.sqlite
      .query('SELECT id, guild_id, channel_id, name, avatar_hash, token, type FROM webhooks WHERE id = ? AND token = ?')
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
    const embeds = opts.embeds ?? [];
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

  // --- Guild Emojis ---
  app.get('/guilds/:guild_id/emojis', requireAuth, (ctx) => {
    const user = ctx.get('user')!;
    const guildId = ctx.req.param('guild_id');
    assertGuildMember(db, guildId, user.id);
    return ctx.json(listGuildEmojisSerialized(guildId));
  });

  app.post('/guilds/:guild_id/emojis', requireAuth, async (ctx) => {
    const user = ctx.get('user')!;
    const guildId = ctx.req.param('guild_id');
    assertGuildManager(db, guildId, user.id, PermissionBits.MANAGE_EXPRESSIONS);
    const body = await parseBody(ctx.req.text(), CreateEmojiSchema);
    const id = snowflakes.generateString();
    const animated = body.animated ? 1 : 0;
    db.sqlite
      .query('INSERT INTO guild_emojis (id, guild_id, name, creator_id, animated) VALUES (?, ?, ?, ?, ?)')
      .run(id, guildId, body.name, user.id, animated);
    emitGuildEmojisUpdate(guildId);
    return ctx.json({ id, name: body.name, animated: Boolean(animated), available: true, roles: [] }, 201);
  });

  app.post('/guilds/:guild_id/emojis/bulk', requireAuth, async (ctx) => {
    const user = ctx.get('user')!;
    const guildId = ctx.req.param('guild_id');
    assertGuildManager(db, guildId, user.id, PermissionBits.MANAGE_EXPRESSIONS);
    const body = await parseBody(
      ctx.req.text(),
      z.object({ emojis: z.array(z.record(z.unknown())).max(100) }),
    );
    const success: Array<{ id: string; name: string; animated: boolean; available: boolean; roles: string[] }> = [];
    const failed: Array<{ name?: string; error: string }> = [];
    for (const rawItem of body.emojis) {
      const parsedItem = CreateEmojiSchema.safeParse(rawItem);
      if (!parsedItem.success) {
        failed.push({
          name: typeof rawItem.name === 'string' ? rawItem.name : undefined,
          error: parsedItem.error.issues[0]?.message ?? 'Invalid emoji payload',
        });
        continue;
      }
      const id = snowflakes.generateString();
      const animated = parsedItem.data.animated ? 1 : 0;
      db.sqlite
        .query('INSERT INTO guild_emojis (id, guild_id, name, creator_id, animated) VALUES (?, ?, ?, ?, ?)')
        .run(id, guildId, parsedItem.data.name, user.id, animated);
      success.push({ id, name: parsedItem.data.name, animated: Boolean(animated), available: true, roles: [] });
    }
    if (success.length > 0) emitGuildEmojisUpdate(guildId);
    return ctx.json({ success, failed });
  });

  app.patch('/guilds/:guild_id/emojis/:emoji_id', requireAuth, async (ctx) => {
    const user = ctx.get('user')!;
    const guildId = ctx.req.param('guild_id');
    const emojiId = ctx.req.param('emoji_id');
    assertGuildManager(db, guildId, user.id, PermissionBits.MANAGE_EXPRESSIONS);
    const body = await parseBody(ctx.req.text(), PatchEmojiSchema, true);
    const row = db.sqlite
      .query('SELECT id, name, animated, available FROM guild_emojis WHERE id = ? AND guild_id = ?')
      .get(emojiId, guildId) as { id: string; name: string; animated: number; available: number } | null;
    if (!row) throw new NotFoundError({ message: 'Emoji not found' });
    const nextName = body.name ?? row.name;
    db.sqlite.query('UPDATE guild_emojis SET name = ? WHERE id = ?').run(nextName, emojiId);
    emitGuildEmojisUpdate(guildId);
    return ctx.json({ id: row.id, name: nextName, animated: Boolean(row.animated), available: Boolean(row.available), roles: [] });
  });

  app.delete('/guilds/:guild_id/emojis/:emoji_id', requireAuth, (ctx) => {
    const user = ctx.get('user')!;
    const guildId = ctx.req.param('guild_id');
    const emojiId = ctx.req.param('emoji_id');
    assertGuildManager(db, guildId, user.id, PermissionBits.MANAGE_EXPRESSIONS);
    const res = db.sqlite.query('DELETE FROM guild_emojis WHERE id = ? AND guild_id = ?').run(emojiId, guildId);
    if (res.changes === 0) throw new NotFoundError({ message: 'Emoji not found' });
    emitGuildEmojisUpdate(guildId);
    return ctx.body(null, 204);
  });

  app.post('/guilds/:guild_id/emojis/clone', requireAuth, async (ctx) => {
    const user = ctx.get('user')!;
    const guildId = ctx.req.param('guild_id');
    assertGuildManager(db, guildId, user.id, PermissionBits.MANAGE_EXPRESSIONS);
    const body = await parseBody(ctx.req.text(), z.object({ emoji_id: z.string().min(1), name: z.string().min(2).max(32).optional() }));
    const src = db.sqlite.query('SELECT name, animated FROM guild_emojis WHERE id = ?').get(body.emoji_id) as { name: string; animated: number } | null;
    if (!src) throw new NotFoundError({ message: 'Source emoji not found' });
    const id = snowflakes.generateString();
    const nextName = body.name ?? src.name;
    db.sqlite.query('INSERT INTO guild_emojis (id, guild_id, name, creator_id, animated) VALUES (?, ?, ?, ?, ?)').run(id, guildId, nextName, user.id, src.animated);
    emitGuildEmojisUpdate(guildId);
    return ctx.json({ id, name: nextName, animated: Boolean(src.animated), available: true, roles: [] }, 201);
  });

  app.get('/emojis/:emoji_id/metadata', requireAuth, (ctx) => {
    const row = db.sqlite
      .query('SELECT id, guild_id, name, animated FROM guild_emojis WHERE id = ?')
      .get(ctx.req.param('emoji_id')) as { id: string; guild_id: string; name: string; animated: number } | null;
    if (!row) throw new NotFoundError({ message: 'Emoji not found' });
    return ctx.json({ id: row.id, guild_id: row.guild_id, name: row.name, animated: Boolean(row.animated) });
  });

  // --- Guild Stickers ---
  app.get('/guilds/:guild_id/stickers', requireAuth, (ctx) => {
    const user = ctx.get('user')!;
    const guildId = ctx.req.param('guild_id');
    assertGuildMember(db, guildId, user.id);
    return ctx.json(listGuildStickersSerialized(guildId));
  });

  app.post('/guilds/:guild_id/stickers', requireAuth, async (ctx) => {
    const user = ctx.get('user')!;
    const guildId = ctx.req.param('guild_id');
    assertGuildManager(db, guildId, user.id, PermissionBits.MANAGE_EXPRESSIONS);
    const body = await parseBody(ctx.req.text(), CreateStickerSchema);
    const id = snowflakes.generateString();
    const formatType = body.format_type ?? 1;
    db.sqlite
      .query('INSERT INTO guild_stickers (id, guild_id, name, description, tags, format_type, creator_id) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(id, guildId, body.name, body.description ?? '', body.tags ?? '', formatType, user.id);
    emitGuildStickersUpdate(guildId);
    return ctx.json(
      {
        id,
        guild_id: guildId,
        name: body.name,
        description: body.description ?? '',
        tags: body.tags ?? '',
        format_type: formatType,
        available: true,
      },
      201,
    );
  });

  app.post('/guilds/:guild_id/stickers/bulk', requireAuth, async (ctx) => {
    const user = ctx.get('user')!;
    const guildId = ctx.req.param('guild_id');
    assertGuildManager(db, guildId, user.id, PermissionBits.MANAGE_EXPRESSIONS);
    const body = await parseBody(
      ctx.req.text(),
      z.object({ stickers: z.array(z.record(z.unknown())).max(100) }),
    );
    const success: Array<{
      id: string;
      guild_id: string;
      name: string;
      description: string;
      tags: string;
      format_type: number;
      available: boolean;
    }> = [];
    const failed: Array<{ name?: string; error: string }> = [];
    for (const rawItem of body.stickers) {
      const parsedItem = CreateStickerSchema.safeParse(rawItem);
      if (!parsedItem.success) {
        failed.push({
          name: typeof rawItem.name === 'string' ? rawItem.name : undefined,
          error: parsedItem.error.issues[0]?.message ?? 'Invalid sticker payload',
        });
        continue;
      }
      const id = snowflakes.generateString();
      const formatType = parsedItem.data.format_type ?? 1;
      const description = parsedItem.data.description ?? '';
      const tags = parsedItem.data.tags ?? '';
      db.sqlite
        .query('INSERT INTO guild_stickers (id, guild_id, name, description, tags, format_type, creator_id) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(id, guildId, parsedItem.data.name, description, tags, formatType, user.id);
      success.push({
        id,
        guild_id: guildId,
        name: parsedItem.data.name,
        description,
        tags,
        format_type: formatType,
        available: true,
      });
    }
    if (success.length > 0) emitGuildStickersUpdate(guildId);
    return ctx.json({ success, failed });
  });

  app.patch('/guilds/:guild_id/stickers/:sticker_id', requireAuth, async (ctx) => {
    const user = ctx.get('user')!;
    const guildId = ctx.req.param('guild_id');
    const stickerId = ctx.req.param('sticker_id');
    assertGuildManager(db, guildId, user.id, PermissionBits.MANAGE_EXPRESSIONS);
    const body = await parseBody(ctx.req.text(), PatchStickerSchema, true);
    const row = db.sqlite
      .query('SELECT id, guild_id, name, description, tags, format_type, available FROM guild_stickers WHERE id = ? AND guild_id = ?')
      .get(stickerId, guildId) as {
      id: string;
      guild_id: string;
      name: string;
      description: string;
      tags: string;
      format_type: number;
      available: number;
    } | null;
    if (!row) throw new NotFoundError({ message: 'Sticker not found' });
    const nextName = body.name ?? row.name;
    const nextDesc = body.description ?? row.description;
    const nextTags = body.tags ?? row.tags;
    db.sqlite
      .query('UPDATE guild_stickers SET name = ?, description = ?, tags = ? WHERE id = ?')
      .run(nextName, nextDesc, nextTags, stickerId);
    emitGuildStickersUpdate(guildId);
    return ctx.json({ ...row, name: nextName, description: nextDesc, tags: nextTags, available: Boolean(row.available) });
  });

  app.delete('/guilds/:guild_id/stickers/:sticker_id', requireAuth, (ctx) => {
    const user = ctx.get('user')!;
    const guildId = ctx.req.param('guild_id');
    const stickerId = ctx.req.param('sticker_id');
    assertGuildManager(db, guildId, user.id, PermissionBits.MANAGE_EXPRESSIONS);
    const res = db.sqlite.query('DELETE FROM guild_stickers WHERE id = ? AND guild_id = ?').run(stickerId, guildId);
    if (res.changes === 0) throw new NotFoundError({ message: 'Sticker not found' });
    emitGuildStickersUpdate(guildId);
    return ctx.body(null, 204);
  });

  app.post('/guilds/:guild_id/stickers/clone', requireAuth, async (ctx) => {
    const user = ctx.get('user')!;
    const guildId = ctx.req.param('guild_id');
    assertGuildManager(db, guildId, user.id, PermissionBits.MANAGE_EXPRESSIONS);
    const body = await parseBody(ctx.req.text(), z.object({ sticker_id: z.string().min(1), name: z.string().min(2).max(32).optional() }));
    const src = db.sqlite.query('SELECT name, description, tags, format_type FROM guild_stickers WHERE id = ?').get(body.sticker_id) as {
      name: string;
      description: string;
      tags: string;
      format_type: number;
    } | null;
    if (!src) throw new NotFoundError({ message: 'Source sticker not found' });
    const id = snowflakes.generateString();
    const nextName = body.name ?? src.name;
    db.sqlite
      .query('INSERT INTO guild_stickers (id, guild_id, name, description, tags, format_type, creator_id) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(id, guildId, nextName, src.description, src.tags, src.format_type, user.id);
    emitGuildStickersUpdate(guildId);
    return ctx.json({ id, guild_id: guildId, name: nextName, description: src.description, tags: src.tags, format_type: src.format_type, available: true }, 201);
  });

  app.get('/stickers/:sticker_id/metadata', requireAuth, (ctx) => {
    const row = db.sqlite
      .query('SELECT id, guild_id, name, description, tags, format_type FROM guild_stickers WHERE id = ?')
      .get(ctx.req.param('sticker_id')) as {
      id: string;
      guild_id: string;
      name: string;
      description: string;
      tags: string;
      format_type: number;
    } | null;
    if (!row) throw new NotFoundError({ message: 'Sticker not found' });
    return ctx.json(row);
  });

  // --- Webhooks ---
  app.get('/channels/:channel_id/webhooks', requireAuth, (ctx) => {
    const user = ctx.get('user')!;
    const channelId = ctx.req.param('channel_id');
    requireWebhookChannel(channelId, user.id);
    return ctx.json(
      db.sqlite
        .query('SELECT id, guild_id, channel_id, name, avatar_hash AS avatar, token, type, created_at FROM webhooks WHERE channel_id = ?')
        .all(channelId),
    );
  });

  app.post('/channels/:channel_id/webhooks', requireAuth, async (ctx) => {
    const user = ctx.get('user')!;
    const channelId = ctx.req.param('channel_id');
    const ch = requireWebhookChannel(channelId, user.id);
    const body = await parseBody(ctx.req.text(), CreateWebhookSchema);
    const id = snowflakes.generateString();
    const token = randomBytes(32).toString('hex');
    db.sqlite
      .query('INSERT INTO webhooks (id, guild_id, channel_id, creator_id, name, avatar_hash, token, type) VALUES (?, ?, ?, ?, ?, ?, ?, 1)')
      .run(id, ch.guild_id, channelId, user.id, body.name, body.avatar ?? null, token);
    bus?.emit('WEBHOOKS_UPDATE', { guild_id: ch.guild_id, channel_id: channelId });
    return ctx.json(
      { id, guild_id: ch.guild_id, channel_id: channelId, name: body.name, avatar: body.avatar ?? null, token, type: 1 },
      201,
    );
  });

  app.get('/guilds/:guild_id/webhooks', requireAuth, (ctx) => {
    const user = ctx.get('user')!;
    const guildId = ctx.req.param('guild_id');
    assertGuildManager(db, guildId, user.id, PermissionBits.MANAGE_WEBHOOKS);
    return ctx.json(
      db.sqlite
        .query('SELECT id, guild_id, channel_id, name, avatar_hash AS avatar, token, type, created_at FROM webhooks WHERE guild_id = ?')
        .all(guildId),
    );
  });

  app.get('/webhooks/:webhook_id', requireAuth, (ctx) => {
    const user = ctx.get('user')!;
    const row = db.sqlite
      .query('SELECT id, guild_id, channel_id, name, avatar_hash AS avatar, token, type FROM webhooks WHERE id = ?')
      .get(ctx.req.param('webhook_id')) as { id: string; guild_id: string | null } | null;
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
    const nextAvatar = body.avatar !== undefined ? body.avatar : row.avatar_hash;
    db.sqlite
      .query('UPDATE webhooks SET name = ?, channel_id = ?, avatar_hash = ? WHERE id = ?')
      .run(nextName, nextChannel, nextAvatar, webhookId);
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
      token: row.token,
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
    const nextAvatar = body.avatar !== undefined ? body.avatar : wh.avatar_hash;
    db.sqlite
      .query('UPDATE webhooks SET name = ?, avatar_hash = ? WHERE id = ?')
      .run(nextName, nextAvatar, wh.id);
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
    const nextEmbeds = body.embeds !== undefined ? body.embeds : (JSON.parse(msg.embeds_json || '[]') as unknown[]);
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

  app.post('/channels/:channel_id/followers', requireAuth, () => {
    throw new BadRequestError({
      code: APIErrorCodes.NOT_IMPLEMENTED,
      message: 'Following announcement channels is not supported on this server',
    });
  });

  app.get('/channels/:channel_id/follower-stats', requireAuth, (ctx) => {
    return ctx.json({ channels_following: 0, followers: 0 });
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
