// SPDX-License-Identifier: AGPL-3.0-or-later

import { randomBytes } from 'node:crypto';
import type { Hono } from 'hono';
import { z } from 'zod';
import { type AppEnv, requireAuth } from '../auth/AuthMiddleware';
import { APIErrorCodes, PermissionBits } from '../core/Constants';
import { BadRequestError, ForbiddenError, NotFoundError, ValidationError } from '../core/Errors';
import type { SnowflakeGenerator } from '../core/Snowflake';
import type { AppDatabase } from '../db/Database';
import type { EventBus } from '../runtime/EventBus';

export interface GuildExtensionsControllerDeps {
  db: AppDatabase;
  snowflakes: SnowflakeGenerator;
  bus?: EventBus;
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
  const { db, snowflakes, bus } = deps;

  // --- Guild Emojis ---
  app.get('/guilds/:guild_id/emojis', requireAuth, (ctx) => {
    const user = ctx.get('user')!;
    const guildId = ctx.req.param('guild_id');
    assertGuildMember(db, guildId, user.id);
    const rows = db.sqlite
      .query('SELECT id, name, animated, available, creator_id, created_at FROM guild_emojis WHERE guild_id = ? ORDER BY created_at ASC')
      .all(guildId) as Array<{
      id: string;
      name: string;
      animated: number;
      available: number;
      creator_id: string | null;
      created_at: string;
    }>;
    return ctx.json(
      rows.map((r) => ({
        id: r.id,
        name: r.name,
        animated: Boolean(r.animated),
        available: Boolean(r.available),
        roles: [],
      })),
    );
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
    return ctx.json({ id, name: body.name, animated: Boolean(animated), available: true, roles: [] }, 201);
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
    return ctx.json({ id: row.id, name: nextName, animated: Boolean(row.animated), available: Boolean(row.available), roles: [] });
  });

  app.delete('/guilds/:guild_id/emojis/:emoji_id', requireAuth, (ctx) => {
    const user = ctx.get('user')!;
    const guildId = ctx.req.param('guild_id');
    const emojiId = ctx.req.param('emoji_id');
    assertGuildManager(db, guildId, user.id, PermissionBits.MANAGE_EXPRESSIONS);
    const res = db.sqlite.query('DELETE FROM guild_emojis WHERE id = ? AND guild_id = ?').run(emojiId, guildId);
    if (res.changes === 0) throw new NotFoundError({ message: 'Emoji not found' });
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
    return ctx.json(rows.map((r) => ({ ...r, available: Boolean(r.available) })));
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
    return ctx.json({ ...row, name: nextName, description: nextDesc, tags: nextTags, available: Boolean(row.available) });
  });

  app.delete('/guilds/:guild_id/stickers/:sticker_id', requireAuth, (ctx) => {
    const user = ctx.get('user')!;
    const guildId = ctx.req.param('guild_id');
    const stickerId = ctx.req.param('sticker_id');
    assertGuildManager(db, guildId, user.id, PermissionBits.MANAGE_EXPRESSIONS);
    const res = db.sqlite.query('DELETE FROM guild_stickers WHERE id = ? AND guild_id = ?').run(stickerId, guildId);
    if (res.changes === 0) throw new NotFoundError({ message: 'Sticker not found' });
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
    const ch = db.sqlite.query('SELECT guild_id FROM channels WHERE id = ?').get(channelId) as { guild_id: string | null } | null;
    if (!ch || !ch.guild_id) throw new NotFoundError({ message: 'Channel not found' });
    assertGuildManager(db, ch.guild_id, user.id, PermissionBits.MANAGE_WEBHOOKS);
    return ctx.json(
      db.sqlite
        .query('SELECT id, guild_id, channel_id, name, avatar_hash AS avatar, token, type, created_at FROM webhooks WHERE channel_id = ?')
        .all(channelId),
    );
  });

  app.post('/channels/:channel_id/webhooks', requireAuth, async (ctx) => {
    const user = ctx.get('user')!;
    const channelId = ctx.req.param('channel_id');
    const ch = db.sqlite.query('SELECT guild_id FROM channels WHERE id = ?').get(channelId) as { guild_id: string | null } | null;
    if (!ch || !ch.guild_id) throw new NotFoundError({ message: 'Channel not found' });
    assertGuildManager(db, ch.guild_id, user.id, PermissionBits.MANAGE_WEBHOOKS);
    const body = await parseBody(ctx.req.text(), CreateWebhookSchema);
    const id = snowflakes.generateString();
    const token = randomBytes(32).toString('hex');
    db.sqlite
      .query('INSERT INTO webhooks (id, guild_id, channel_id, creator_id, name, avatar_hash, token, type) VALUES (?, ?, ?, ?, ?, ?, ?, 1)')
      .run(id, ch.guild_id, channelId, user.id, body.name, body.avatar ?? null, token);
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
    const nextAvatar = body.avatar !== undefined ? body.avatar : row.avatar_hash;
    db.sqlite
      .query('UPDATE webhooks SET name = ?, channel_id = ?, avatar_hash = ? WHERE id = ?')
      .run(nextName, nextChannel, nextAvatar, webhookId);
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
    const row = db.sqlite.query('SELECT guild_id FROM webhooks WHERE id = ?').get(webhookId) as { guild_id: string | null } | null;
    if (!row || !row.guild_id) throw new NotFoundError({ message: 'Webhook not found' });
    assertGuildManager(db, row.guild_id, user.id, PermissionBits.MANAGE_WEBHOOKS);
    db.sqlite.query('DELETE FROM webhooks WHERE id = ?').run(webhookId);
    return ctx.body(null, 204);
  });

  app.post('/webhooks/:webhook_id/:token', async (ctx) => {
    const webhookId = ctx.req.param('webhook_id');
    const token = ctx.req.param('token');
    const wh = db.sqlite
      .query('SELECT id, guild_id, channel_id, name, avatar_hash, token FROM webhooks WHERE id = ? AND token = ?')
      .get(webhookId, token) as {
      id: string;
      guild_id: string | null;
      channel_id: string;
      name: string;
      avatar_hash: string | null;
      token: string;
    } | null;
    if (!wh) throw new NotFoundError({ message: 'Webhook not found' });
    const body = await parseBody(ctx.req.text(), ExecuteWebhookSchema);
    const msgId = snowflakes.generateString();
    const nowIso = new Date().toISOString();
    const content = body.content ?? '';
    db.sqlite
      .query(
        `INSERT INTO messages (id, channel_id, guild_id, author_id, webhook_id, content, embeds_json, created_at)
         VALUES (?, ?, ?, NULL, ?, ?, ?, ?)`,
      )
      .run(msgId, wh.channel_id, wh.guild_id, wh.id, content, JSON.stringify(body.embeds ?? []), nowIso);

    const payload = {
      id: msgId,
      channel_id: wh.channel_id,
      guild_id: wh.guild_id,
      webhook_id: wh.id,
      content,
      embeds: body.embeds ?? [],
      timestamp: nowIso,
      author: {
        id: wh.id,
        username: body.username ?? wh.name,
        discriminator: '0000',
        global_name: body.username ?? wh.name,
        avatar: wh.avatar_hash,
        avatar_color: null,
        bot: true,
        flags: 0,
      },
    };
    bus?.emit('MESSAGE_CREATE', payload);
    return ctx.json(payload);
  });

  // --- Guild & Channel Misc Extensions ---
  app.post('/guilds/:guild_id/transfer-ownership', requireAuth, async (ctx) => {
    const user = ctx.get('user')!;
    const guildId = ctx.req.param('guild_id');
    const guild = assertGuildMember(db, guildId, user.id);
    if (guild.owner_id !== user.id) {
      throw new ForbiddenError({ message: 'Only the guild owner can transfer ownership' });
    }
    const body = await parseBody(ctx.req.text(), z.object({ owner_id: z.string().min(1) }));
    assertGuildMember(db, guildId, body.owner_id);
    db.sqlite.query('UPDATE guilds SET owner_id = ? WHERE id = ?').run(body.owner_id, guildId);
    const updated = db.sqlite.query('SELECT * FROM guilds WHERE id = ?').get(guildId) as Record<string, unknown>;
    bus?.emit('GUILD_UPDATE', { id: guildId, ...updated });
    return ctx.json(updated);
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

  app.post('/invites/:code/visit', (ctx) => {
    return ctx.json({ code: ctx.req.param('code'), visited: true });
  });

  app.post('/channels/:channel_id/pins/ack', requireAuth, (ctx) => ctx.body(null, 204));

  app.post('/channels/:channel_id/messages/purge', requireAuth, async (ctx) => {
    const user = ctx.get('user')!;
    const channelId = ctx.req.param('channel_id');
    const ch = db.sqlite.query('SELECT guild_id FROM channels WHERE id = ?').get(channelId) as { guild_id: string | null } | null;
    if (!ch || !ch.guild_id) throw new NotFoundError({ message: 'Channel not found' });
    assertGuildManager(db, ch.guild_id, user.id, PermissionBits.MANAGE_MESSAGES);
    const body = await parseBody(ctx.req.text(), z.object({ limit: z.number().int().min(1).max(100).optional() }), true);
    const limit = body.limit ?? 50;
    const rows = db.sqlite
      .query('SELECT id FROM messages WHERE channel_id = ? ORDER BY id DESC LIMIT ?')
      .all(channelId, limit) as Array<{ id: string }>;
    const ids = rows.map((r) => r.id);
    if (ids.length > 0) {
      const placeholders = ids.map(() => '?').join(',');
      db.sqlite.query(`DELETE FROM messages WHERE id IN (${placeholders})`).run(...ids);
      bus?.emit('MESSAGE_DELETE_BULK', { ids, channel_id: channelId, guild_id: ch.guild_id });
    }
    return ctx.json({ deleted_count: ids.length });
  });

  app.post('/channels/:channel_id/followers', requireAuth, async (ctx) => {
    const body = await parseBody(ctx.req.text(), z.object({ webhook_channel_id: z.string().min(1) }));
    return ctx.json({ channel_id: ctx.req.param('channel_id'), webhook_id: snowflakes.generateString(), webhook_channel_id: body.webhook_channel_id });
  });

  app.get('/channels/:channel_id/follower-stats', requireAuth, (ctx) => {
    return ctx.json({ channels_following: 0, followers: 0 });
  });

  app.get('/channels/:channel_id/slowmode', requireAuth, (ctx) => {
    const channelId = ctx.req.param('channel_id');
    const ch = db.sqlite
      .query('SELECT rate_limit_per_user FROM channels WHERE id = ?')
      .get(channelId) as { rate_limit_per_user: number | null } | null;
    if (!ch) throw new NotFoundError({ message: 'Channel not found' });
    return ctx.json({
      rate_limit_per_user: ch.rate_limit_per_user ?? 0,
      cooldown_expires_at: null,
    });
  });

  app.patch('/channels/:channel_id/slowmode', requireAuth, async (ctx) => {
    const user = ctx.get('user')!;
    const channelId = ctx.req.param('channel_id');
    const ch = db.sqlite.query('SELECT guild_id FROM channels WHERE id = ?').get(channelId) as { guild_id: string | null } | null;
    if (!ch || !ch.guild_id) throw new NotFoundError({ message: 'Channel not found' });
    assertGuildManager(db, ch.guild_id, user.id, PermissionBits.MANAGE_CHANNELS);
    const body = await parseBody(ctx.req.text(), z.object({ rate_limit_per_user: z.number().int().min(0).max(21600) }));
    db.sqlite.query('UPDATE channels SET rate_limit_per_user = ? WHERE id = ?').run(body.rate_limit_per_user, channelId);
    const updated = db.sqlite.query('SELECT * FROM channels WHERE id = ?').get(channelId) as Record<string, unknown>;
    bus?.emit('CHANNEL_UPDATE', { id: channelId, type: Number(updated.type ?? 0), guild_id: ch.guild_id, ...updated });
    return ctx.json(updated);
  });

  app.patch('/channels/:channel_id/thread-members/@me/settings', requireAuth, (ctx) => {
    return ctx.json({ flags: 0, muted: false });
  });

  app.get('/channels/:channel_id/threads/search', requireAuth, (ctx) => {
    const channelId = ctx.req.param('channel_id');
    const q = `%${(ctx.req.query('query') ?? '').trim()}%`;
    const threads = db.sqlite
      .query('SELECT * FROM channels WHERE parent_id = ? AND name LIKE ? ORDER BY id DESC LIMIT 25')
      .all(channelId, q);
    return ctx.json({ threads, has_more: false });
  });
}
