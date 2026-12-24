// SPDX-License-Identifier: AGPL-3.0-or-later

import type { Context, Hono } from 'hono';
import { z } from 'zod';
import { type AppEnv, requireAuth } from '../auth/AuthMiddleware';
import { APIErrorCodes, AuditLogActionType, PermissionBits } from '../core/Constants';
import { ApiError, BadRequestError, MissingAccessError, MissingPermissionsError, NotFoundError, ValidationError } from '../core/Errors';
import type { SnowflakeGenerator } from '../core/Snowflake';
import type { AppDatabase } from '../db/Database';
import type { AssetService } from '../media/AssetService';
import { loadPartialUsersMap } from '../message/MessageService';
import { type AuditLogService, computeAuditLogChanges, parseAuditLogReasonHeader } from '../moderation/AuditLogService';
import { computeBasePermissions, hasPermission } from '../permissions/Permissions';
import type { EventBus } from '../runtime/EventBus';
import {
  type EmojiRow,
  getEmojiRow,
  getStickerRow,
  listEmojiRows,
  listStickerRows,
  serializeEmoji,
  serializeSticker,
  type StickerRow,
} from './Expressions';
import type { GuildService } from './GuildService';

const MAX_EXPRESSIONS_PER_GUILD = 500;

export interface ExpressionControllerDeps {
  db: AppDatabase;
  snowflakes: SnowflakeGenerator;
  bus?: EventBus;
  guildService: GuildService;
  assetService: AssetService;
  auditLogService: AuditLogService;
}

const EmojiNameSchema = z.string().trim().regex(/^\w{2,32}$/, 'Use 2 to 32 letters, digits or underscores');
const EmojiCreateSchema = z.object({ name: EmojiNameSchema, image: z.string().min(1) });
const StickerDetailsSchema = z.object({
  name: z.string().trim().min(2).max(30),
  description: z.string().trim().max(500).nullish(),
  tags: z.array(z.string().trim().min(1).max(30)).max(10).optional(),
});
const StickerCreateSchema = StickerDetailsSchema.extend({ image: z.string().min(1) });

type Expression = 'emoji' | 'sticker';

/** Both tables share their life cycle; only these details differ. */
const KINDS = {
  emoji: {
    table: 'guild_emojis',
    folder: 'emojis',
    unknown: 'Emoji not found',
    actions: [AuditLogActionType.EMOJI_CREATE, AuditLogActionType.EMOJI_UPDATE, AuditLogActionType.EMOJI_DELETE],
  },
  sticker: {
    table: 'guild_stickers',
    folder: 'stickers',
    unknown: 'Sticker not found',
    actions: [AuditLogActionType.STICKER_CREATE, AuditLogActionType.STICKER_UPDATE, AuditLogActionType.STICKER_DELETE],
  },
} as const;

/** Registers custom emoji and sticker management. */
export function ExpressionController(app: Hono<AppEnv>, deps: ExpressionControllerDeps): void {
  const { db, snowflakes, bus, guildService, assetService, auditLogService } = deps;

  const parse = async <T extends z.ZodTypeAny>(ctx: Context<AppEnv>, schema: T): Promise<z.output<T>> => {
    const raw = await ctx.req.json().catch(() => {
      throw new BadRequestError({ code: APIErrorCodes.INVALID_FORM_BODY, message: 'Invalid JSON request body' });
    });
    const parsed = schema.safeParse(raw);
    if (!parsed.success) throw ValidationError.fromZodError(parsed.error);
    return parsed.data;
  };
  const isMember = (guildId: string, userId: string) =>
    db.sqlite.query('SELECT 1 FROM guild_members WHERE guild_id = ? AND user_id = ?').get(guildId, userId) !== null;

  /** Members with CREATE_EXPRESSIONS add expressions and manage their own; MANAGE_EXPRESSIONS covers all. */
  const requirePermission = (guildId: string, userId: string, creatorId: string | null = userId) => {
    guildService.getGuild(userId, guildId);
    const permissions = computeBasePermissions(db, guildId, userId);
    if (hasPermission(permissions, PermissionBits.MANAGE_EXPRESSIONS)) return;
    if (creatorId === userId && hasPermission(permissions, PermissionBits.CREATE_EXPRESSIONS)) return;
    throw new MissingPermissionsError();
  };
  const requireRow = <K extends Expression>(kind: K, id: string, guildId?: string) => {
    const row = (kind === 'emoji' ? getEmojiRow(db, id) : getStickerRow(db, id)) as
      | (K extends 'emoji' ? EmojiRow : StickerRow)
      | null;
    if (!row || (guildId !== undefined && row.guild_id !== guildId)) {
      throw new NotFoundError({ message: KINDS[kind].unknown });
    }
    return row;
  };
  const serialize = (kind: Expression, id: string) =>
    kind === 'emoji' ? serializeEmoji(requireRow('emoji', id)) : serializeSticker(requireRow('sticker', id));
  const countSlots = (kind: Expression, guildId: string) =>
    MAX_EXPRESSIONS_PER_GUILD -
    (db.sqlite.query(`SELECT COUNT(*) AS n FROM ${KINDS[kind].table} WHERE guild_id = ?`).get(guildId) as { n: number }).n;
  const requireSlot = (kind: Expression, guildId: string) => {
    if (countSlots(kind, guildId) > 0) return;
    throw new BadRequestError({
      code: APIErrorCodes.BAD_REQUEST,
      message: `This community already has ${MAX_EXPRESSIONS_PER_GUILD} ${KINDS[kind].folder}`,
    });
  };
  const publish = (kind: Expression, guildId: string) => {
    if (kind === 'emoji') {
      bus?.emit('GUILD_EMOJIS_UPDATE', { guild_id: guildId, emojis: listEmojiRows(db, guildId).map(serializeEmoji) });
    } else {
      bus?.emit('GUILD_STICKERS_UPDATE', {
        guild_id: guildId,
        stickers: listStickerRows(db, guildId).map(serializeSticker),
      });
    }
  };
  const audit = (
    ctx: Context<AppEnv>,
    kind: Expression,
    action: 0 | 1 | 2,
    row: { id: string; guild_id: string },
    before: Record<string, unknown> | null,
    after: Record<string, unknown> | null,
  ) =>
    auditLogService.record({
      guild_id: row.guild_id,
      actor_id: ctx.get('user')!.id,
      action_type: KINDS[kind].actions[action],
      target_id: row.id,
      target_type: kind,
      changes: computeAuditLogChanges(before, after),
      reason: parseAuditLogReasonHeader(ctx.req.header('X-Audit-Log-Reason')) ?? null,
    });
  const insert = (
    kind: Expression,
    guildId: string,
    creatorId: string,
    id: string,
    data: { name: string; animated: boolean; description?: string; tags?: string },
  ) => {
    if (kind === 'emoji') {
      db.sqlite
        .query('INSERT INTO guild_emojis (id, guild_id, name, creator_id, animated) VALUES (?, ?, ?, ?, ?)')
        .run(id, guildId, data.name, creatorId, data.animated ? 1 : 0);
    } else {
      db.sqlite
        .query(
          `INSERT INTO guild_stickers (id, guild_id, name, description, tags, creator_id, animated)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(id, guildId, data.name, data.description ?? '', data.tags ?? '[]', creatorId, data.animated ? 1 : 0);
    }
  };
  const create = async (
    ctx: Context<AppEnv>,
    kind: Expression,
    guildId: string,
    body: { name: string; image: string; description?: string | null; tags?: string[] },
  ) => {
    const image = await assetService.process(kind, body.image, 'image');
    const id = snowflakes.generateString();
    await assetService.save(`${KINDS[kind].folder}/${id}`, image);
    insert(kind, guildId, ctx.get('user')!.id, id, {
      name: body.name,
      animated: image.animated,
      description: body.description ?? '',
      tags: JSON.stringify(body.tags ?? []),
    });
    const created = serialize(kind, id);
    audit(ctx, kind, 0, { id, guild_id: guildId }, null, created);
    return created;
  };

  for (const kind of ['emoji', 'sticker'] as const) {
    const { folder, table } = KINDS[kind];
    const createSchema = kind === 'emoji' ? EmojiCreateSchema : StickerCreateSchema;

    app.on('GET', `/guilds/:guild_id/${folder}`, requireAuth, (ctx) => {
      const guildId = ctx.req.param('guild_id')!;
      guildService.getGuild(ctx.get('user')!.id, guildId);
      const rows = kind === 'emoji' ? listEmojiRows(db, guildId) : listStickerRows(db, guildId);
      const creators = loadPartialUsersMap(db, rows.flatMap((row) => row.creator_id ?? []));
      return ctx.json(
        rows.map((row) => ({
          ...(kind === 'emoji' ? serializeEmoji(row) : serializeSticker(row as StickerRow)),
          ...(row.creator_id && creators.has(row.creator_id) ? { user: creators.get(row.creator_id) } : {}),
        })),
      );
    });

    app.on('POST', `/guilds/:guild_id/${folder}`, requireAuth, async (ctx) => {
      const guildId = ctx.req.param('guild_id')!;
      requirePermission(guildId, ctx.get('user')!.id);
      const body = await parse(ctx, createSchema);
      requireSlot(kind, guildId);
      const created = await create(ctx, kind, guildId, body);
      publish(kind, guildId);
      return ctx.json(created);
    });

    app.on('POST', `/guilds/:guild_id/${folder}/bulk`, requireAuth, async (ctx) => {
      const guildId = ctx.req.param('guild_id')!;
      requirePermission(guildId, ctx.get('user')!.id);
      const items = z.array(z.record(z.unknown())).min(1).max(100);
      const body = (await parse(ctx, z.object({ [folder]: items }))) as Record<string, Array<Record<string, unknown>>>;
      const success: Array<Record<string, unknown>> = [];
      const failed: Array<{ name: string; error: string }> = [];
      for (const item of body[folder]!) {
        try {
          const parsed = createSchema.safeParse(item);
          if (!parsed.success) throw ValidationError.fromZodError(parsed.error);
          requireSlot(kind, guildId);
          success.push(await create(ctx, kind, guildId, parsed.data));
        } catch (error) {
          if (!(error instanceof ApiError)) throw error;
          failed.push({
            name: typeof item.name === 'string' ? item.name : '',
            error: error instanceof ValidationError ? (error.errors[0]?.message ?? error.message) : error.message,
          });
        }
      }
      if (success.length > 0) publish(kind, guildId);
      return ctx.json({ success, failed });
    });

    app.on('POST', `/guilds/:guild_id/${folder}/clone`, requireAuth, async (ctx) => {
      const user = ctx.get('user')!;
      const guildId = ctx.req.param('guild_id')!;
      requirePermission(guildId, user.id);
      const field = `source_${kind}_id`;
      const body = (await parse(ctx, z.object({ [field]: z.coerce.string().regex(/^\d+$/) }))) as Record<string, string>;
      const source = requireRow(kind, body[field]!);
      if (!isMember(source.guild_id, user.id)) throw new MissingAccessError();
      requireSlot(kind, guildId);
      const id = snowflakes.generateString();
      await assetService.copy(`${folder}/${source.id}`, `${folder}/${id}`);
      insert(kind, guildId, user.id, id, { ...(source as StickerRow), animated: Boolean(source.animated) });
      const created = serialize(kind, id);
      audit(ctx, kind, 0, { id, guild_id: guildId }, null, created);
      publish(kind, guildId);
      return ctx.json(created);
    });

    app.on('PATCH', `/guilds/:guild_id/${folder}/:id`, requireAuth, async (ctx) => {
      const user = ctx.get('user')!;
      const guildId = ctx.req.param('guild_id')!;
      requirePermission(guildId, user.id);
      const row = requireRow(kind, ctx.req.param('id')!, guildId);
      requirePermission(guildId, user.id, row.creator_id);
      const before = serialize(kind, row.id);
      if (kind === 'emoji') {
        const body = await parse(ctx, z.object({ name: EmojiNameSchema }));
        db.sqlite.query('UPDATE guild_emojis SET name = ? WHERE id = ?').run(body.name, row.id);
      } else {
        const body = await parse(ctx, StickerDetailsSchema.partial());
        const sticker = row as StickerRow;
        db.sqlite
          .query('UPDATE guild_stickers SET name = ?, description = ?, tags = ? WHERE id = ?')
          .run(
            body.name ?? sticker.name,
            body.description === undefined ? sticker.description : (body.description ?? ''),
            body.tags ? JSON.stringify(body.tags) : sticker.tags,
            row.id,
          );
      }
      const after = serialize(kind, row.id);
      audit(ctx, kind, 1, row, before, after);
      publish(kind, guildId);
      return ctx.json(after);
    });

    app.on('DELETE', `/guilds/:guild_id/${folder}/:id`, requireAuth, async (ctx) => {
      const user = ctx.get('user')!;
      const guildId = ctx.req.param('guild_id')!;
      requirePermission(guildId, user.id);
      const row = requireRow(kind, ctx.req.param('id')!, guildId);
      requirePermission(guildId, user.id, row.creator_id);
      const before = serialize(kind, row.id);
      db.sqlite.query(`DELETE FROM ${table} WHERE id = ?`).run(row.id);
      // The image stays so that older messages keep rendering, unless a purge is requested.
      if (ctx.req.query('purge') === 'true') await assetService.remove(`${folder}/${row.id}`);
      audit(ctx, kind, 2, row, before, null);
      publish(kind, guildId);
      return ctx.body(null, 204);
    });

    app.on('GET', `/${folder}/:id/metadata`, requireAuth, (ctx) => {
      const row = requireRow(kind, ctx.req.param('id')!);
      return ctx.json({
        id: row.id,
        guild_id: row.guild_id,
        name: row.name,
        animated: Boolean(row.animated),
        allow_cloning: isMember(row.guild_id, ctx.get('user')!.id),
      });
    });

    // The community behind an expression is only shown to its members or when it is publicly listed.
    app.on('GET', `/${folder}/:id/source`, requireAuth, (ctx) => {
      const row = requireRow(kind, ctx.req.param('id')!);
      const listed =
        db.sqlite.query('SELECT 1 FROM guild_discovery WHERE guild_id = ? AND listed = 1').get(row.guild_id) !== null;
      if (!listed && !isMember(row.guild_id, ctx.get('user')!.id)) {
        throw new NotFoundError({ message: KINDS[kind].unknown });
      }
      const guild = db.sqlite.query('SELECT id, name, icon_hash AS icon FROM guilds WHERE id = ?').get(row.guild_id) as {
        id: string;
        name: string;
        icon: string | null;
      };
      return ctx.json({ ...guild, features: listed ? ['DISCOVERABLE'] : [] });
    });
  }
}
