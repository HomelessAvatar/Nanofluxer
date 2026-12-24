// SPDX-License-Identifier: AGPL-3.0-or-later

import { randomBytes } from 'node:crypto';
import type { Hono } from 'hono';
import { z } from 'zod';
import { type AppEnv, requireAuth } from '../auth/AuthMiddleware';
import { APIErrorCodes } from '../core/Constants';
import { BadRequestError, NotFoundError, ValidationError } from '../core/Errors';
import type { SnowflakeGenerator } from '../core/Snowflake';
import type { AppDatabase } from '../db/Database';
import type { AttachmentService } from '../media/AttachmentService';
import { canReadChannelHistory } from '../message/MessageService';
import type { StorageDriver } from '../storage/StorageDriver';

export interface FavoritesControllerDeps {
  db: AppDatabase;
  snowflakes: SnowflakeGenerator;
  storageDriver: StorageDriver;
  attachmentService: AttachmentService;
  publicUrl: string;
}

interface FavoriteRow {
  id: string;
  user_id: string;
  kind: string;
  name: string | null;
  alt_text: string | null;
  tags_json: string;
  url: string | null;
  proxy_url: string | null;
  content_type: string | null;
  content_hash: string | null;
  size: number;
  width: number | null;
  height: number | null;
  duration: number | null;
  nsfw: number;
  is_gifv: number;
  send_as: string;
  status: string;
  stored: number;
  source_json: string;
  message_json: string | null;
  origin_json: string | null;
  storage_key: string | null;
  favorited_at: string;
  last_used_at: string | null;
}

interface NormalizedSource {
  type: 'attachment' | 'embed' | 'provider' | 'url' | 'upload';
  channel_id: string | null;
  message_id: string | null;
  attachment_id: string | null;
  embed_index: number | null;
  embed_media: 'image' | 'video' | 'thumbnail' | null;
  provider: string | null;
  slug: string | null;
  url: string | null;
}

const VALID_FAVORITE_KINDS = new Set(['image', 'video', 'gif', 'audio', 'sticker', 'link']);

function normalizeKind(rawKind?: string | null, contentType?: string | null, sourceType?: string | null): string {
  if (rawKind && VALID_FAVORITE_KINDS.has(rawKind)) return rawKind;
  if (rawKind === 'media' || rawKind === 'file') {
    if (contentType?.startsWith('video/')) return 'video';
    if (contentType?.startsWith('audio/')) return 'audio';
    if (contentType === 'image/gif') return 'gif';
    return 'image';
  }
  if (sourceType === 'provider') return 'gif';
  if (sourceType === 'message') return 'link';
  if (contentType?.startsWith('video/')) return 'video';
  if (contentType?.startsWith('audio/')) return 'audio';
  if (contentType === 'image/gif') return 'gif';
  return 'image';
}

function serializeFavoriteRow(row: FavoriteRow) {
  let tags: string[] = [];
  try {
    tags = JSON.parse(row.tags_json || '[]') as string[];
  } catch {
    tags = [];
  }

  let rawSource: Partial<NormalizedSource> = {};
  try {
    rawSource = JSON.parse(row.source_json || '{}') as Partial<NormalizedSource>;
  } catch {
    rawSource = {};
  }

  const source: NormalizedSource = {
    type:
      rawSource.type === 'attachment' ||
      rawSource.type === 'embed' ||
      rawSource.type === 'provider' ||
      rawSource.type === 'upload'
        ? rawSource.type
        : 'url',
    channel_id: rawSource.channel_id ?? null,
    message_id: rawSource.message_id ?? null,
    attachment_id: rawSource.attachment_id ?? null,
    embed_index: typeof rawSource.embed_index === 'number' ? rawSource.embed_index : null,
    embed_media: rawSource.embed_media ?? null,
    provider: rawSource.provider ?? null,
    slug: rawSource.slug ?? null,
    url: rawSource.url ?? row.url ?? null,
  };

  let media: unknown = null;
  if (row.origin_json) {
    try {
      media = JSON.parse(row.origin_json);
    } catch {
      media = null;
    }
  }

  return {
    id: row.id,
    kind: normalizeKind(row.kind, row.content_type, source.type),
    name: row.name ?? 'Favorite',
    alt_text: row.alt_text,
    tags,
    url: row.url ?? '',
    proxy_url: row.proxy_url,
    width: row.width,
    height: row.height,
    duration: row.duration,
    content_type: row.content_type,
    content_hash: row.content_hash,
    placeholder: null,
    nsfw: Boolean(row.nsfw),
    is_gifv: Boolean(row.is_gifv),
    media,
    source,
    send_as: row.send_as === 'link' ? 'link' : 'attachment',
    status: row.status === 'resolving' || row.status === 'unavailable' ? row.status : 'ready',
    stored: Boolean(row.stored),
    size: row.size ?? 0,
    favorited_at: row.favorited_at,
    last_used_at: row.last_used_at,
  };
}

const CreateFavoriteSchema = z.object({
  source: z
    .object({
      type: z.enum(['attachment', 'embed', 'provider', 'url', 'message']),
      channel_id: z.string().optional(),
      message_id: z.string().optional(),
      attachment_id: z.string().optional(),
      embed_index: z.number().int().min(0).max(100).optional(),
      media: z.enum(['image', 'video', 'thumbnail']).nullish(),
      provider: z.string().max(64).optional(),
      slug: z.string().max(256).optional(),
      url: z.string().max(2048).nullish(),
    })
    .optional(),
  kind: z.string().max(32).nullish(),
  name: z.string().max(200).nullish(),
  alt_text: z.string().max(1000).nullish(),
  tags: z.array(z.string().max(64)).max(1000).nullish(),
  url: z.string().max(2048).nullish(),
  proxy_url: z.string().max(2048).nullish(),
  content_type: z.string().max(128).nullish(),
  width: z.number().int().nonnegative().nullish(),
  height: z.number().int().nonnegative().nullish(),
  duration: z.number().nonnegative().nullish(),
  nsfw: z.boolean().optional(),
  is_gifv: z.boolean().optional(),
  send_as: z.enum(['attachment', 'link']).optional(),
  preview: z
    .object({
      width: z.number().int().nullish(),
      height: z.number().int().nullish(),
      content_type: z.string().nullish(),
      proxy_url: z.string().nullish(),
      media: z.unknown().nullish(),
    })
    .nullish(),
  message: z.unknown().nullish(),
  origin: z.unknown().nullish(),
  favorited_at: z.string().nullish(),
});

const PatchFavoriteSchema = z.object({
  name: z.string().max(200).nullish(),
  alt_text: z.string().max(1000).nullish(),
  tags: z.array(z.string().max(64)).max(1000).optional(),
});

async function parseJson<T extends z.ZodTypeAny>(textPromise: Promise<string>, schema: T, allowEmpty = false): Promise<z.infer<T>> {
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

const MAX_FAVORITE_FILE_BYTES = 25 * 1024 * 1024;

/** Registers unified favorites CRUD, search, state, and binary file upload/restore routes. */
export function FavoritesController(app: Hono<AppEnv>, deps: FavoritesControllerDeps): void {
  const { db, snowflakes, storageDriver, attachmentService } = deps;
  const mediaBase = `${deps.publicUrl.replace(/\/+$/, '')}/media/favorites`;

  const listPaginated = (userId: string, opts: { cursor?: string; limit: number; kind?: string }) => {
    const conditions = ['user_id = ?'];
    const params: Array<string | number> = [userId];
    if (opts.kind && VALID_FAVORITE_KINDS.has(opts.kind)) {
      conditions.push('kind = ?');
      params.push(opts.kind);
    }
    if (opts.cursor) {
      conditions.push('(favorited_at < ? OR (favorited_at = ? AND id < ?))');
      const [cursorTime, cursorId = ''] = opts.cursor.split('|');
      params.push(cursorTime ?? opts.cursor, cursorTime ?? opts.cursor, cursorId);
    }
    params.push(opts.limit + 1);
    const rows = db.sqlite
      .query(
        `SELECT * FROM user_favorites
         WHERE ${conditions.join(' AND ')}
         ORDER BY favorited_at DESC, id DESC
         LIMIT ?`,
      )
      .all(...params) as FavoriteRow[];

    const hasMore = rows.length > opts.limit;
    const sliced = hasMore ? rows.slice(0, opts.limit) : rows;
    const last = sliced[sliced.length - 1];
    return {
      items: sliced.map(serializeFavoriteRow),
      next_cursor: hasMore && last ? `${last.favorited_at}|${last.id}` : null,
    };
  };

  app.get('/media/favorites/:item_id/:key', async (ctx) => {
    const row = db.sqlite
      .query('SELECT url, content_type, storage_key FROM user_favorites WHERE id = ? AND stored = 1')
      .get(ctx.req.param('item_id')) as Pick<FavoriteRow, 'url' | 'content_type' | 'storage_key'> | null;
    const suffix = `/media/favorites/${ctx.req.param('item_id')}/${ctx.req.param('key')}`;
    if (!row?.storage_key || !row.url?.endsWith(suffix)) {
      throw new NotFoundError({ message: 'Favorite file not found' });
    }
    const file = await storageDriver.openReadStream(row.storage_key);
    const mime = (row.content_type ?? '').split(';')[0]!.trim().toLowerCase();
    const inline = /^(image|video|audio)\/[a-z0-9.+-]+$/.test(mime) && !mime.includes('svg');
    return new Response(file.stream, {
      headers: {
        'Content-Type': inline ? mime : 'application/octet-stream',
        'Content-Length': String(file.size),
        'Content-Disposition': inline ? 'inline' : 'attachment',
        'Cache-Control': 'private, max-age=86400',
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': "default-src 'none'; sandbox",
      },
    });
  });

  app.get('/users/@me/favorites', requireAuth, (ctx) => {
    const user = ctx.get('user')!;
    const rawLimit = Number(ctx.req.query('limit') ?? 50);
    const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(200, Math.trunc(rawLimit))) : 50;
    return ctx.json(
      listPaginated(user.id, {
        cursor: ctx.req.query('cursor'),
        limit,
        kind: ctx.req.query('kind'),
      }),
    );
  });

  app.get('/users/@me/favorites/boot', requireAuth, (ctx) => {
    const user = ctx.get('user')!;
    return ctx.json(
      listPaginated(user.id, {
        cursor: ctx.req.query('cursor'),
        limit: 200,
      }),
    );
  });

  app.get('/users/@me/favorites/search', requireAuth, (ctx) => {
    const user = ctx.get('user')!;
    const q = (ctx.req.query('q') ?? '').trim().toLowerCase();
    const kind = ctx.req.query('kind');
    const rawLimit = Number(ctx.req.query('limit') ?? 50);
    const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(200, Math.trunc(rawLimit))) : 50;
    const cursor = ctx.req.query('cursor');

    const allRows = db.sqlite
      .query('SELECT * FROM user_favorites WHERE user_id = ? ORDER BY favorited_at DESC, id DESC')
      .all(user.id) as FavoriteRow[];

    const matched = allRows.filter((row) => {
      if (kind && VALID_FAVORITE_KINDS.has(kind) && row.kind !== kind) return false;
      if (cursor) {
        const [cTime, cId = ''] = cursor.split('|');
        if (row.favorited_at > (cTime ?? cursor)) return false;
        if (row.favorited_at === (cTime ?? cursor) && row.id >= cId) return false;
      }
      if (!q) return true;
      const haystack = `${row.name ?? ''} ${row.alt_text ?? ''} ${row.tags_json ?? ''}`.toLowerCase();
      return haystack.includes(q);
    });

    const sliced = matched.slice(0, limit);
    const hasMore = matched.length > limit;
    const last = sliced[sliced.length - 1];
    return ctx.json({
      items: sliced.map(serializeFavoriteRow),
      next_cursor: hasMore && last ? `${last.favorited_at}|${last.id}` : null,
      partial: false,
      scanned: allRows.length,
    });
  });

  app.get('/users/@me/favorites/state', requireAuth, (ctx) => {
    const user = ctx.get('user')!;
    const countRow = db.sqlite
      .query('SELECT COUNT(*) AS count FROM user_favorites WHERE user_id = ?')
      .get(user.id) as { count: number };
    return ctx.json({
      version: '1',
      mode: 'server',
      total: countRow.count,
      ram_limit: 500,
      ready: true,
    });
  });

  app.post('/users/@me/favorites/bulk-delete', requireAuth, async (ctx) => {
    const user = ctx.get('user')!;
    const body = await parseJson(
      ctx.req.text(),
      z.object({ item_ids: z.array(z.string().min(1)).min(1).max(200) }),
    );
    const placeholders = body.item_ids.map(() => '?').join(', ');
    const rows = db.sqlite
      .query(`SELECT id, storage_key FROM user_favorites WHERE user_id = ? AND id IN (${placeholders})`)
      .all(user.id, ...body.item_ids) as Array<{ id: string; storage_key: string | null }>;

    db.sqlite
      .query(`DELETE FROM user_favorites WHERE user_id = ? AND id IN (${placeholders})`)
      .run(user.id, ...body.item_ids);

    for (const row of rows) {
      if (row.storage_key) {
        await storageDriver.deleteObject(row.storage_key).catch(() => {});
      }
    }
    return ctx.body(null, 204);
  });

  app.post('/users/@me/favorites/upload', requireAuth, async (ctx) => {
    const user = ctx.get('user')!;
    const id = snowflakes.generateString();
    const nowIso = new Date().toISOString();
    const contentTypeHeader = ctx.req.header('content-type') ?? '';

    let name = 'Favorite';
    let altText: string | null = null;
    let tags: string[] = [];
    let rawKind: string | null = null;
    let nsfw = 0;
    let fileContentType: string | null = null;
    let fileSize = 0;
    let contentHash: string | null = null;
    let storageKey: string | null = null;
    let stored = 0;
    // The random part makes the link unguessable, since images load without an Authorization header.
    let url = `${mediaBase}/${id}/${randomBytes(24).toString('hex')}`;

    if (contentTypeHeader.includes('multipart/form-data')) {
      const formData = await ctx.req.formData();
      const fileEntry = formData.get('file');
      if (typeof formData.get('name') === 'string') name = String(formData.get('name'));
      if (typeof formData.get('alt_text') === 'string') altText = String(formData.get('alt_text'));
      if (typeof formData.get('kind') === 'string') rawKind = String(formData.get('kind'));
      if (typeof formData.get('nsfw') === 'string') nsfw = formData.get('nsfw') === 'true' ? 1 : 0;
      const tagsField = formData.get('tags');
      if (typeof tagsField === 'string' && tagsField.trim()) {
        try {
          tags = JSON.parse(tagsField) as string[];
        } catch {
          tags = tagsField.split(',').map((t) => t.trim()).filter(Boolean);
        }
      }
      if (fileEntry && typeof fileEntry === 'object' && 'stream' in fileEntry) {
        const blob = fileEntry as File;
        if (!name || name === 'Favorite') name = blob.name || 'Favorite';
        fileContentType = blob.type || 'application/octet-stream';
        storageKey = `favorites/${user.id}/${id}`;
        const written = await storageDriver.writeStream(storageKey, blob.stream(), { maxBytes: MAX_FAVORITE_FILE_BYTES });
        fileSize = written.size;
        contentHash = written.sha256;
        stored = 1;
      }
    } else if (contentTypeHeader.includes('application/json')) {
      const body = await parseJson(
        ctx.req.text(),
        z.object({
          name: z.string().max(200).optional(),
          alt_text: z.string().max(1000).nullable().optional(),
          tags: z.array(z.string()).max(1000).optional(),
          kind: z.string().max(32).optional(),
          content_type: z.string().max(128).optional(),
          url: z.string().max(2048).optional(),
          nsfw: z.boolean().optional(),
        }),
        true,
      );
      if (body.name) name = body.name;
      if (body.alt_text !== undefined) altText = body.alt_text;
      if (body.tags) tags = body.tags;
      if (body.kind) rawKind = body.kind;
      if (body.content_type) fileContentType = body.content_type;
      if (body.url) url = body.url;
      nsfw = body.nsfw ? 1 : 0;
    } else if (ctx.req.raw.body) {
      storageKey = `favorites/${user.id}/${id}`;
      fileContentType = contentTypeHeader || 'application/octet-stream';
      const written = await storageDriver.writeStream(storageKey, ctx.req.raw.body, { maxBytes: MAX_FAVORITE_FILE_BYTES });
      fileSize = written.size;
      contentHash = written.sha256;
      stored = 1;
    }

    const kind = normalizeKind(rawKind, fileContentType, 'upload');
    const source: NormalizedSource = {
      type: 'upload',
      channel_id: null,
      message_id: null,
      attachment_id: null,
      embed_index: null,
      embed_media: null,
      provider: null,
      slug: null,
      url,
    };

    db.sqlite
      .query(
        `INSERT INTO user_favorites (
           id, user_id, kind, name, alt_text, tags_json, url, content_type, content_hash,
           size, nsfw, send_as, status, stored, source_json, storage_key, favorited_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'attachment', 'ready', ?, ?, ?, ?)`,
      )
      .run(
        id,
        user.id,
        kind,
        name,
        altText,
        JSON.stringify(tags),
        url,
        fileContentType,
        contentHash,
        fileSize,
        nsfw,
        stored,
        JSON.stringify(source),
        storageKey,
        nowIso,
      );

    const row = db.sqlite.query('SELECT * FROM user_favorites WHERE id = ?').get(id) as FavoriteRow;
    return ctx.json(serializeFavoriteRow(row), 201);
  });

  app.post('/users/@me/favorites', requireAuth, async (ctx) => {
    const user = ctx.get('user')!;
    const body = await parseJson(ctx.req.text(), CreateFavoriteSchema, true);
    const id = snowflakes.generateString();
    const nowIso = body.favorited_at ?? new Date().toISOString();

    let url = body.source?.url ?? body.url ?? null;
    let contentType = body.content_type ?? body.preview?.content_type ?? null;
    let width = body.width ?? body.preview?.width ?? null;
    let height = body.height ?? body.preview?.height ?? null;
    let size = 0;
    let contentHash: string | null = null;
    let name = body.name ?? null;

    if (body.source?.type === 'attachment' && body.source.attachment_id) {
      const att = db.sqlite
        .query(
          "SELECT id, channel_id, filename, content_type, sha256, size, width, height FROM attachments WHERE id = ? AND status = 'attached'",
        )
        .get(body.source.attachment_id) as {
        id: string;
        channel_id: string;
        filename: string;
        content_type: string | null;
        sha256: string | null;
        size: number;
        width: number | null;
        height: number | null;
      } | null;
      if (!att || !canReadChannelHistory(db, att.channel_id, user.id)) {
        throw new NotFoundError({ message: 'Attachment not found' });
      } else {
        name = name ?? att.filename;
        contentType = contentType ?? att.content_type;
        contentHash = att.sha256;
        size = att.size;
        width = width ?? att.width;
        height = height ?? att.height;
        url = attachmentService.formatAttachmentUrl(att).url;
      }
    }

    const rawSourceType = body.source?.type === 'message' ? 'url' : (body.source?.type ?? 'url');
    const normalizedSource: NormalizedSource = {
      type: rawSourceType,
      channel_id: body.source?.channel_id ?? null,
      message_id: body.source?.message_id ?? null,
      attachment_id: body.source?.attachment_id ?? null,
      embed_index: body.source?.embed_index ?? null,
      embed_media: body.source?.media ?? null,
      provider: body.source?.provider ?? null,
      slug: body.source?.slug ?? null,
      url: url ?? null,
    };

    const kind = normalizeKind(body.kind, contentType, body.source?.type ?? null);
    const finalName = name ?? (kind === 'gif' ? body.source?.slug ?? 'GIF' : 'Favorite');
    const sendAs = body.send_as ?? (kind === 'link' ? 'link' : 'attachment');

    db.sqlite
      .query(
        `INSERT INTO user_favorites (
           id, user_id, kind, name, alt_text, tags_json, url, proxy_url, content_type, content_hash,
           size, width, height, duration, nsfw, is_gifv, send_as, status, stored, source_json,
           message_json, origin_json, favorited_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'ready', 0, ?, ?, ?, ?)`,
      )
      .run(
        id,
        user.id,
        kind,
        finalName,
        body.alt_text ?? null,
        JSON.stringify(body.tags ?? []),
        url ?? '',
        body.proxy_url ?? body.preview?.proxy_url ?? url ?? null,
        contentType,
        contentHash,
        size,
        width,
        height,
        body.duration ?? null,
        body.nsfw ? 1 : 0,
        body.is_gifv ? 1 : 0,
        sendAs,
        JSON.stringify(normalizedSource),
        body.message ? JSON.stringify(body.message) : null,
        body.preview?.media ? JSON.stringify(body.preview.media) : body.origin ? JSON.stringify(body.origin) : null,
        nowIso,
      );

    const row = db.sqlite.query('SELECT * FROM user_favorites WHERE id = ?').get(id) as FavoriteRow;
    return ctx.json(serializeFavoriteRow(row), 201);
  });

  app.get('/users/@me/favorites/:item_id', requireAuth, (ctx) => {
    const user = ctx.get('user')!;
    const row = db.sqlite
      .query('SELECT * FROM user_favorites WHERE id = ? AND user_id = ?')
      .get(ctx.req.param('item_id'), user.id) as FavoriteRow | null;
    if (!row) throw new NotFoundError({ message: 'Favorite item not found' });
    return ctx.json(serializeFavoriteRow(row));
  });

  app.patch('/users/@me/favorites/:item_id', requireAuth, async (ctx) => {
    const user = ctx.get('user')!;
    const itemId = ctx.req.param('item_id');
    const row = db.sqlite
      .query('SELECT * FROM user_favorites WHERE id = ? AND user_id = ?')
      .get(itemId, user.id) as FavoriteRow | null;
    if (!row) throw new NotFoundError({ message: 'Favorite item not found' });

    const body = await parseJson(ctx.req.text(), PatchFavoriteSchema, true);
    const nextName = body.name !== undefined ? (body.name ?? row.name) : row.name;
    const nextAlt = body.alt_text !== undefined ? body.alt_text : row.alt_text;
    const nextTags = body.tags !== undefined ? JSON.stringify(body.tags) : row.tags_json;

    db.sqlite
      .query('UPDATE user_favorites SET name = ?, alt_text = ?, tags_json = ? WHERE id = ? AND user_id = ?')
      .run(nextName, nextAlt, nextTags, itemId, user.id);

    const updated = db.sqlite.query('SELECT * FROM user_favorites WHERE id = ?').get(itemId) as FavoriteRow;
    return ctx.json(serializeFavoriteRow(updated));
  });

  app.delete('/users/@me/favorites/:item_id', requireAuth, async (ctx) => {
    const user = ctx.get('user')!;
    const itemId = ctx.req.param('item_id');
    const row = db.sqlite
      .query('SELECT id, storage_key FROM user_favorites WHERE id = ? AND user_id = ?')
      .get(itemId, user.id) as { id: string; storage_key: string | null } | null;
    if (!row) throw new NotFoundError({ message: 'Favorite item not found' });

    db.sqlite.query('DELETE FROM user_favorites WHERE id = ? AND user_id = ?').run(itemId, user.id);
    if (row.storage_key) {
      await storageDriver.deleteObject(row.storage_key).catch(() => {});
    }
    return ctx.body(null, 204);
  });

  app.put('/users/@me/favorites/:item_id/file', requireAuth, async (ctx) => {
    const user = ctx.get('user')!;
    const itemId = ctx.req.param('item_id');
    const row = db.sqlite
      .query('SELECT * FROM user_favorites WHERE id = ? AND user_id = ?')
      .get(itemId, user.id) as FavoriteRow | null;
    if (!row) throw new NotFoundError({ message: 'Favorite item not found' });

    const contentTypeHeader = ctx.req.header('content-type') ?? '';
    let stream: ReadableStream<Uint8Array> | null = null;
    let nextContentType = row.content_type ?? 'application/octet-stream';

    if (contentTypeHeader.includes('multipart/form-data')) {
      const formData = await ctx.req.formData();
      const fileEntry = formData.get('file');
      if (fileEntry && typeof fileEntry === 'object' && 'stream' in fileEntry) {
        const file = fileEntry as File;
        stream = file.stream();
        nextContentType = file.type || nextContentType;
      }
    } else if (ctx.req.raw.body) {
      stream = ctx.req.raw.body;
      if (contentTypeHeader) nextContentType = contentTypeHeader;
    }

    if (!stream) {
      throw new BadRequestError({
        code: APIErrorCodes.INVALID_FORM_BODY,
        message: 'File body is required',
      });
    }

    const storageKey = row.storage_key ?? `favorites/${user.id}/${itemId}`;
    const written = await storageDriver.writeStream(storageKey, stream, { maxBytes: MAX_FAVORITE_FILE_BYTES });

    db.sqlite
      .query(
        `UPDATE user_favorites
         SET storage_key = ?, size = ?, content_type = ?, content_hash = ?, stored = 1, status = 'ready'
         WHERE id = ? AND user_id = ?`,
      )
      .run(storageKey, written.size, nextContentType, written.sha256, itemId, user.id);

    const updated = db.sqlite.query('SELECT * FROM user_favorites WHERE id = ?').get(itemId) as FavoriteRow;
    return ctx.json(serializeFavoriteRow(updated));
  });
}
