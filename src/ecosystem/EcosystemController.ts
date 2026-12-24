// SPDX-License-Identifier: AGPL-3.0-or-later

import { randomBytes } from 'node:crypto';
import { resolveTxt } from 'node:dns/promises';
import type { Context, Hono } from 'hono';
import { z } from 'zod';
import { type AppEnv, requireAuth } from '../auth/AuthMiddleware';
import { enforceSudo, SudoProofSchema } from '../auth/MfaController';
import type { MfaService } from '../auth/MfaService';
import { APIErrorCodes, PermissionBits } from '../core/Constants';
import { BadRequestError, ForbiddenError, NotFoundError, ValidationError } from '../core/Errors';
import type { SnowflakeGenerator } from '../core/Snowflake';
import type { AppDatabase } from '../db/Database';
import type { GuildRow, GuildService } from '../guild/GuildService';
import type { AttachmentService } from '../media/AttachmentService';
import { resolveChannelAccess } from '../message/MessageService';
import { hasPermission } from '../permissions/Permissions';
import type { EphemeralStore } from '../runtime/EphemeralStore';
import type { EventBus } from '../runtime/EventBus';
import { isValidRedirectUri, parseRedirectUris, sha256Hex } from './OAuth2Controller';

export interface EcosystemControllerDeps {
  db: AppDatabase;
  snowflakes: SnowflakeGenerator;
  bus?: EventBus;
  store?: EphemeralStore;
  guildService: GuildService;
  attachmentService: AttachmentService;
  mfaService: MfaService;
  /** DNS TXT lookup, replaceable in tests. */
  resolveTxt?: (hostname: string) => Promise<string[][]>;
}

const DOMAIN_RE = /^(?=.{4,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i;

const DISCOVERY_CATEGORIES = [
  { id: 1, name: 'Gaming', is_primary: true },
  { id: 2, name: 'Music', is_primary: true },
  { id: 3, name: 'Education', is_primary: true },
  { id: 4, name: 'Science & Tech', is_primary: true },
  { id: 5, name: 'Entertainment', is_primary: true },
  { id: 6, name: 'Community', is_primary: true },
];

async function parseJson<T extends z.ZodTypeAny>(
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

/** Registers instance badges, guild discovery, GIFs, unfurl, OAuth2 apps, memes, connections, and entrance sounds. */
export function EcosystemController(app: Hono<AppEnv>, deps: EcosystemControllerDeps): void {
  const { db, snowflakes, bus, store, guildService, attachmentService, mfaService } = deps;
  const lookupTxt = deps.resolveTxt ?? resolveTxt;
  const pendingConnections = new Map<
    string,
    {
      id: string;
      userId: string;
      type: string;
      name: string;
      providerId: string;
      url: string | null;
      visibilityFlags: number;
      token: string;
      expiresAt: number;
    }
  >();

  // --- Instance & Discovery ---
  app.get('/instance/badges', (ctx) => ctx.json([]));

  app.get('/discovery/categories', (ctx) => ctx.json(DISCOVERY_CATEGORIES));

  app.get('/discovery/guilds', (ctx) => {
    const q = `%${(ctx.req.query('query') ?? '').trim()}%`;
    const rows = db.sqlite
      .query(
        `SELECT g.id, g.name, g.icon_hash AS icon, g.banner_hash AS banner,
                COALESCE(gd.description, g.description) AS description,
                gd.category_id, gd.keywords_json,
                (SELECT COUNT(*) FROM guild_members gm WHERE gm.guild_id = g.id) AS approximate_member_count
         FROM guild_discovery gd
         JOIN guilds g ON g.id = gd.guild_id
         WHERE gd.listed = 1 AND (g.name LIKE ? OR COALESCE(gd.description, '') LIKE ?)
         ORDER BY approximate_member_count DESC
         LIMIT 50`,
      )
      .all(q, q) as Array<{
      id: string;
      name: string;
      icon: string | null;
      banner: string | null;
      description: string | null;
      category_id: number;
      keywords_json: string;
      approximate_member_count: number;
    }>;

    return ctx.json({
      guilds: rows.map((r) => {
        const keywords = JSON.parse(r.keywords_json || '[]') as string[];
        return {
          ...r,
          keywords,
          category_type: r.category_id,
          custom_tags: keywords,
          member_count: r.approximate_member_count,
          online_count: r.approximate_member_count,
          features: [],
          badge_ids: [],
          verification_level: 0,
        };
      }),
      total: rows.length,
      category_counts: [],
    });
  });

  app.post('/discovery/guilds/:guild_id/join', requireAuth, (ctx) => {
    const user = ctx.get('user')!;
    const guildId = ctx.req.param('guild_id');
    guildService.joinDiscoverableGuild(user.id, guildId);
    return ctx.body(null, 204);
  });

  app.post('/discovery/guilds/:guild_id/visit', requireAuth, (ctx) => {
    const user = ctx.get('user')!;
    const guildId = ctx.req.param('guild_id');
    const guild = db.sqlite
      .query('SELECT 1 FROM guild_discovery WHERE guild_id = ? AND listed = 1')
      .get(guildId);
    if (!guild) throw new NotFoundError({ message: 'Discoverable guild not found' });
    return ctx.json(guildService.startGuildVisit(user.id, guildId, 'discovery'));
  });

  app.get('/users/@me/guild-visits', requireAuth, (ctx) => {
    const user = ctx.get('user')!;
    const rows = db.sqlite
      .query(
        `SELECT v.guild_id, v.started_at, v.opened_at, g.*
         FROM user_guild_visits v
         JOIN guilds g ON g.id = v.guild_id
         WHERE v.user_id = ?
         ORDER BY v.opened_at DESC`,
      )
      .all(user.id) as Array<GuildRow & { guild_id: string; started_at: string; opened_at: string }>;
    return ctx.json(
      rows.map((row) => ({
        guild_id: row.guild_id,
        started_at: row.started_at,
        opened_at: row.opened_at,
        guild: guildService.serializeGuild(row, user.id, { includeDetails: false }),
      })),
    );
  });

  app.delete('/users/@me/guild-visits/:guild_id', requireAuth, (ctx) => {
    const user = ctx.get('user')!;
    const guildId = ctx.req.param('guild_id');
    db.sqlite.query('DELETE FROM user_guild_visits WHERE user_id = ? AND guild_id = ?').run(user.id, guildId);
    return ctx.body(null, 204);
  });

  app.post('/users/@me/guild-visits/:guild_id/join', requireAuth, (ctx) => {
    const user = ctx.get('user')!;
    const guildId = ctx.req.param('guild_id');
    guildService.joinDiscoverableGuild(user.id, guildId);
    const guild = db.sqlite.query('SELECT * FROM guilds WHERE id = ?').get(guildId) as GuildRow;
    return ctx.json({ ...guildService.serializeGuild(guild, user.id, { includeDetails: true }), visiting: false });
  });

  app.get('/discovery/guilds/:guild_id/channels/:channel_id', (ctx) => {
    const guildId = ctx.req.param('guild_id');
    const channelId = ctx.req.param('channel_id');
    const row = db.sqlite
      .query(
        `SELECT g.id AS guild_id, g.name AS guild_name, g.icon_hash AS guild_icon,
                c.id AS channel_id, c.name AS channel_name, c.type AS channel_type
         FROM guild_discovery gd
         JOIN guilds g ON g.id = gd.guild_id
         JOIN channels c ON c.guild_id = g.id AND c.id = ?
         WHERE gd.guild_id = ? AND gd.listed = 1`,
      )
      .get(channelId, guildId) as {
      guild_id: string;
      guild_name: string;
      guild_icon: string | null;
      channel_id: string;
      channel_name: string;
      channel_type: number;
    } | null;
    if (!row) throw new NotFoundError({ message: 'Discoverable guild channel not found' });
    return ctx.json({
      guild: { id: row.guild_id, name: row.guild_name, icon: row.guild_icon },
      channel: { id: row.channel_id, name: row.channel_name, type: row.channel_type },
    });
  });

  app.get('/emojis/:emoji_id/source', requireAuth, (ctx) => {
    const row = db.sqlite
      .query(
        `SELECT g.id, g.name, g.icon_hash AS icon
         FROM guild_emojis e
         JOIN guilds g ON g.id = e.guild_id
         WHERE e.id = ?`,
      )
      .get(ctx.req.param('emoji_id')) as { id: string; name: string; icon: string | null } | null;
    if (!row) throw new NotFoundError({ message: 'Emoji not found' });
    return ctx.json({ guild: row });
  });

  app.get('/stickers/:sticker_id/source', requireAuth, (ctx) => {
    const row = db.sqlite
      .query(
        `SELECT g.id, g.name, g.icon_hash AS icon
         FROM guild_stickers s
         JOIN guilds g ON g.id = s.guild_id
         WHERE s.id = ?`,
      )
      .get(ctx.req.param('sticker_id')) as { id: string; name: string; icon: string | null } | null;
    if (!row) throw new NotFoundError({ message: 'Sticker not found' });
    return ctx.json({ guild: row });
  });

  app.get('/guilds/:guild_id/discovery', requireAuth, (ctx) => {
    const guildId = ctx.req.param('guild_id');
    const row = db.sqlite
      .query(
        'SELECT guild_id, listed, category_id, description, keywords_json, updated_at FROM guild_discovery WHERE guild_id = ?',
      )
      .get(guildId) as {
      guild_id: string;
      listed: number;
      category_id: number;
      description: string | null;
      keywords_json: string;
      updated_at: string;
    } | null;
    if (!row) {
      return ctx.json({
        guild_id: guildId,
        listed: false,
        category_id: 0,
        description: null,
        keywords: [],
        eligible: true,
        min_member_count: 1,
        application: null,
      });
    }
    const keywords = JSON.parse(row.keywords_json || '[]') as string[];
    const hasApplication = Boolean(row.listed) || (row.description !== null && row.description.length > 0);
    return ctx.json({
      guild_id: row.guild_id,
      listed: Boolean(row.listed),
      category_id: row.category_id,
      description: row.description,
      keywords,
      eligible: true,
      min_member_count: 1,
      application: hasApplication
        ? {
            guild_id: row.guild_id,
            status: row.listed ? 'approved' : 'pending',
            description: row.description ?? '',
            category_type: row.category_id,
            primary_language: 'en',
            custom_tags: keywords,
            applied_at: row.updated_at,
          }
        : null,
    });
  });

  app.post('/guilds/:guild_id/discovery', requireAuth, async (ctx) => {
    const user = ctx.get('user')!;
    const guildId = ctx.req.param('guild_id');
    const guild = db.sqlite.query('SELECT owner_id FROM guilds WHERE id = ?').get(guildId) as { owner_id: string } | null;
    if (!guild) throw new NotFoundError({ message: 'Guild not found' });
    if (guild.owner_id !== user.id) {
      throw new ForbiddenError({ message: 'Only the guild owner can submit discovery application' });
    }
    const body = await parseJson(
      ctx.req.text(),
      z.object({
        description: z.string().min(1).max(500),
        category_type: z.number().int().min(0).optional(),
        category_id: z.number().int().min(0).optional(),
        primary_language: z.string().max(16).optional(),
        custom_tags: z.array(z.string().max(32)).max(10).optional(),
        keywords: z.array(z.string().max(32)).max(10).optional(),
      }),
      true,
    );
    const categoryId = body.category_type ?? body.category_id ?? 0;
    const tags = body.custom_tags ?? body.keywords ?? [];
    const nowIso = new Date().toISOString();
    db.sqlite
      .query(
        `INSERT INTO guild_discovery (guild_id, listed, category_id, description, keywords_json, updated_at)
         VALUES (?, 1, ?, ?, ?, ?)
         ON CONFLICT(guild_id) DO UPDATE SET
           listed = 1,
           category_id = excluded.category_id,
           description = excluded.description,
           keywords_json = excluded.keywords_json,
           updated_at = excluded.updated_at`,
      )
      .run(guildId, categoryId, body.description, JSON.stringify(tags), nowIso);

    return ctx.json({
      guild_id: guildId,
      status: 'approved',
      description: body.description,
      category_type: categoryId,
      primary_language: body.primary_language ?? 'en',
      custom_tags: tags,
      applied_at: nowIso,
      reviewed_at: nowIso,
    });
  });

  app.delete('/guilds/:guild_id/discovery', requireAuth, (ctx) => {
    const user = ctx.get('user')!;
    const guildId = ctx.req.param('guild_id');
    const guild = db.sqlite.query('SELECT owner_id FROM guilds WHERE id = ?').get(guildId) as { owner_id: string } | null;
    if (!guild) throw new NotFoundError({ message: 'Guild not found' });
    if (guild.owner_id !== user.id) {
      throw new ForbiddenError({ message: 'Only the guild owner can withdraw discovery application' });
    }
    db.sqlite.query('DELETE FROM guild_discovery WHERE guild_id = ?').run(guildId);
    return ctx.body(null, 204);
  });

  app.patch('/guilds/:guild_id/discovery', requireAuth, async (ctx) => {
    const user = ctx.get('user')!;
    const guildId = ctx.req.param('guild_id');
    const guild = db.sqlite.query('SELECT owner_id FROM guilds WHERE id = ?').get(guildId) as { owner_id: string } | null;
    if (!guild) throw new NotFoundError({ message: 'Guild not found' });
    if (guild.owner_id !== user.id) throw new ForbiddenError({ message: 'Only the guild owner can update discovery settings' });
    const body = await parseJson(
      ctx.req.text(),
      z.object({
        listed: z.boolean().optional(),
        category_id: z.number().int().min(0).optional(),
        category_type: z.number().int().min(0).optional(),
        description: z.string().max(500).nullable().optional(),
        keywords: z.array(z.string().max(32)).max(10).optional(),
        custom_tags: z.array(z.string().max(32)).max(10).optional(),
        primary_language: z.string().max(16).optional(),
      }),
      true,
    );
    const existing = db.sqlite
      .query('SELECT listed, category_id, description, keywords_json FROM guild_discovery WHERE guild_id = ?')
      .get(guildId) as {
      listed: number;
      category_id: number;
      description: string | null;
      keywords_json: string;
    } | null;

    const listed = body.listed !== undefined ? (body.listed ? 1 : 0) : (existing?.listed ?? 0);
    const categoryId = body.category_type ?? body.category_id ?? existing?.category_id ?? 0;
    const description = body.description !== undefined ? body.description : (existing?.description ?? null);
    const keywords = body.custom_tags ?? body.keywords ?? JSON.parse(existing?.keywords_json || '[]');

    db.sqlite
      .query(
        `INSERT INTO guild_discovery (guild_id, listed, category_id, description, keywords_json, updated_at)
         VALUES (?, ?, ?, ?, ?, datetime('now'))
         ON CONFLICT(guild_id) DO UPDATE SET
           listed = excluded.listed,
           category_id = excluded.category_id,
           description = excluded.description,
           keywords_json = excluded.keywords_json,
           updated_at = excluded.updated_at`,
      )
      .run(guildId, listed, categoryId, description, JSON.stringify(keywords));

    return ctx.json({
      guild_id: guildId,
      listed: Boolean(listed),
      category_id: categoryId,
      description,
      keywords,
    });
  });

  // --- GIFs, Geolocation & Unfurl ---
  app.get('/gifs/featured', (ctx) => ctx.json({ categories: [], gifs: [] }));
  app.get('/gifs/trending', (ctx) => ctx.json({ gifs: [] }));
  app.get('/gifs/search', (ctx) => ctx.json({ gifs: [] }));
  app.get('/gifs/suggest', (ctx) => ctx.json({ suggestions: [] }));
  app.post('/gifs/register-share', requireAuth, (ctx) => ctx.body(null, 204));

  app.get('/klipy/featured', (ctx) => ctx.json({ categories: [], gifs: [] }));
  app.get('/klipy/trending-gifs', (ctx) => ctx.json([]));
  app.get('/klipy/search', (ctx) => ctx.json([]));
  app.get('/klipy/suggest', (ctx) => ctx.json([]));
  app.post('/klipy/register-share', requireAuth, (ctx) => ctx.body(null, 204));

  app.get('/tenor/featured', (ctx) => ctx.json({ categories: [], gifs: [] }));
  app.get('/tenor/trending-gifs', (ctx) => ctx.json([]));
  app.get('/tenor/search', (ctx) => ctx.json([]));
  app.get('/tenor/suggest', (ctx) => ctx.json([]));
  app.post('/tenor/register-share', requireAuth, (ctx) => ctx.body(null, 204));

  app.get('/ip', (ctx) => {
    return ctx.json({
      countryCode: null,
      regionCode: null,
      latitude: null,
      longitude: null,
      ageRestrictedGeos: [],
      ageBlockedGeos: [],
      ageBlurGeos: [],
    });
  });

  app.get('/unfurl', requireAuth, (ctx) => {
    const url = ctx.req.query('url') ?? '';
    return ctx.json({ url, embeds: [] });
  });
  app.post('/unfurl', requireAuth, async (ctx) => {
    const body = await parseJson(ctx.req.text(), z.object({ urls: z.array(z.string()).max(10).optional(), url: z.string().optional() }), true);
    const urls = body.urls ?? (body.url ? [body.url] : []);
    return ctx.json(urls.map((url) => ({ url, embeds: [] })));
  });

  // --- OAuth2 Applications & Authorizations ---
  const APPLICATION_COLUMNS =
    'id, owner_id, bot_user_id, name, description, icon_hash AS icon, public_key, flags, intents, created_at, redirect_uris_json';
  const serializeApplication = (row: Record<string, unknown>) => {
    const { redirect_uris_json: redirectUris, ...rest } = row;
    return {
      ...rest,
      redirect_uris: parseRedirectUris(redirectUris as string | null),
      bot_public: true,
      bot_require_code_grant: false,
    };
  };
  const getOwnedApplication = (appId: string, userId: string) => {
    const row = db.sqlite
      .query(`SELECT ${APPLICATION_COLUMNS} FROM bot_applications WHERE id = ? AND owner_id = ?`)
      .get(appId, userId) as Record<string, unknown> | null;
    if (!row) throw new NotFoundError({ message: 'Application not found' });
    return row;
  };
  const generateClientSecret = () => `sec_${randomBytes(32).toString('hex')}`;
  const redirectUrisSchema = z
    .array(z.string().max(2048).refine(isValidRedirectUri, 'Redirect URIs must be absolute http(s) URLs without a fragment'))
    .max(10)
    .nullable()
    .optional();
  const listMyApplications = (userId: string) =>
    (
      db.sqlite
        .query(`SELECT ${APPLICATION_COLUMNS} FROM bot_applications WHERE owner_id = ?`)
        .all(userId) as Array<Record<string, unknown>>
    ).map(serializeApplication);

  app.get('/oauth2/applications', requireAuth, (ctx) => {
    const user = ctx.get('user')!;
    return ctx.json(listMyApplications(user.id));
  });

  app.get('/oauth2/applications/@me', requireAuth, (ctx) => {
    const user = ctx.get('user')!;
    return ctx.json(listMyApplications(user.id));
  });

  app.get('/users/@me/applications', requireAuth, (ctx) => {
    const user = ctx.get('user')!;
    return ctx.json(listMyApplications(user.id));
  });

  // --- Mobile Devices ---
  app.get('/users/@me/mobile-devices', requireAuth, (ctx) => {
    const user = ctx.get('user')!;
    const devices = db.sqlite
      .query(
        `SELECT id AS device_id, platform, token, user_agent, app_id, provider_environment, created_at
         FROM user_mobile_devices
         WHERE user_id = ?
         ORDER BY created_at DESC`,
      )
      .all(user.id);
    return ctx.json({ devices });
  });

  app.post('/users/@me/mobile-devices', requireAuth, async (ctx) => {
    const user = ctx.get('user')!;
    const body = await parseJson(
      ctx.req.text(),
      z.object({
        platform: z.string().trim().min(1).max(32).optional(),
        token: z.string().trim().min(1).max(2048).optional(),
        device_id: z.string().trim().min(1).max(128).optional(),
        user_agent: z.string().max(512).nullable().optional(),
        app_id: z.string().max(128).nullable().optional(),
        provider_environment: z.string().max(32).optional(),
        encryption_key: z.string().max(512).nullable().optional(),
        auth_secret: z.string().max(512).nullable().optional(),
      }),
      true,
    );
    const platform = body.platform ?? 'unknown';
    const token = body.token ?? body.device_id ?? snowflakes.generateString();
    const id = body.device_id ?? snowflakes.generateString();

    db.sqlite
      .query(
        `INSERT INTO user_mobile_devices (
           id, user_id, platform, token, user_agent, app_id, provider_environment, encryption_key, auth_secret
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(user_id, platform, token) DO UPDATE SET
           user_agent = excluded.user_agent,
           app_id = excluded.app_id,
           provider_environment = excluded.provider_environment,
           encryption_key = excluded.encryption_key,
           auth_secret = excluded.auth_secret`,
      )
      .run(
        id,
        user.id,
        platform,
        token,
        body.user_agent ?? null,
        body.app_id ?? null,
        body.provider_environment ?? 'production',
        body.encryption_key ?? null,
        body.auth_secret ?? null,
      );

    const saved = db.sqlite
      .query('SELECT id FROM user_mobile_devices WHERE user_id = ? AND platform = ? AND token = ?')
      .get(user.id, platform, token) as { id: string } | null;

    return ctx.json({ device_id: saved?.id ?? id });
  });

  app.post('/users/@me/mobile-devices/unregister', requireAuth, async (ctx) => {
    const user = ctx.get('user')!;
    const body = await parseJson(
      ctx.req.text(),
      z.object({
        platform: z.string().max(32).optional(),
        token: z.string().max(2048).optional(),
        device_id: z.string().max(128).optional(),
        app_id: z.string().max(128).optional(),
        provider_environment: z.string().max(32).optional(),
      }),
      true,
    );
    if (body.device_id) {
      db.sqlite.query('DELETE FROM user_mobile_devices WHERE id = ? AND user_id = ?').run(body.device_id, user.id);
    } else if (body.token && body.platform) {
      db.sqlite
        .query('DELETE FROM user_mobile_devices WHERE user_id = ? AND platform = ? AND token = ?')
        .run(user.id, body.platform, body.token);
    } else if (body.token) {
      db.sqlite.query('DELETE FROM user_mobile_devices WHERE user_id = ? AND token = ?').run(user.id, body.token);
    }
    return ctx.json({ success: true });
  });

  app.delete('/users/@me/mobile-devices/:device_id', requireAuth, (ctx) => {
    const user = ctx.get('user')!;
    db.sqlite.query('DELETE FROM user_mobile_devices WHERE id = ? AND user_id = ?').run(ctx.req.param('device_id'), user.id);
    return ctx.json({ success: true });
  });

  app.get('/experiments', (ctx) => {
    return ctx.json({ assignments: [], guild_experiments: [] });
  });

  app.get('/premium/state', requireAuth, (ctx) => {
    return ctx.json({ active: false, plan: null });
  });

  app.post('/users/@me/profile-badges/preview', requireAuth, (ctx) => {
    return ctx.json({ badges: [] });
  });

  app.post('/oauth2/applications', requireAuth, async (ctx) => {
    const user = ctx.get('user')!;
    const body = await parseBodySchema(
      ctx.req.text(),
      z.object({
        name: z.string().trim().min(1).max(80),
        description: z.string().max(400).nullable().optional(),
        redirect_uris: redirectUrisSchema,
      }),
    );
    const id = snowflakes.generateString();
    const clientSecret = generateClientSecret();
    db.sqlite
      .query(
        `INSERT INTO bot_applications (id, owner_id, name, description, public_key, client_secret_hash, redirect_uris_json)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        user.id,
        body.name,
        body.description ?? null,
        randomBytes(32).toString('hex'),
        sha256Hex(clientSecret),
        JSON.stringify(body.redirect_uris ?? []),
      );
    return ctx.json({ ...serializeApplication(getOwnedApplication(id, user.id)), client_secret: clientSecret }, 201);
  });

  app.get('/oauth2/applications/:application_id', requireAuth, (ctx) => {
    const user = ctx.get('user')!;
    return ctx.json(serializeApplication(getOwnedApplication(ctx.req.param('application_id'), user.id)));
  });

  app.patch('/oauth2/applications/:application_id', requireAuth, async (ctx) => {
    const user = ctx.get('user')!;
    const appId = ctx.req.param('application_id');
    const row = getOwnedApplication(appId, user.id);
    const body = await parseBodySchema(
      ctx.req.text(),
      z.object({
        name: z.string().trim().min(1).max(80).optional(),
        description: z.string().max(400).nullable().optional(),
        redirect_uris: redirectUrisSchema,
      }),
      true,
    );
    db.sqlite
      .query('UPDATE bot_applications SET name = ?, description = ?, redirect_uris_json = ? WHERE id = ?')
      .run(
        body.name ?? (row.name as string),
        body.description !== undefined ? body.description : (row.description as string | null),
        body.redirect_uris !== undefined ? JSON.stringify(body.redirect_uris ?? []) : (row.redirect_uris_json as string),
        appId,
      );
    return ctx.json(serializeApplication(getOwnedApplication(appId, user.id)));
  });

  app.delete('/oauth2/applications/:application_id', requireAuth, async (ctx) => {
    const user = ctx.get('user')!;
    const appId = ctx.req.param('application_id');
    getOwnedApplication(appId, user.id);
    await enforceSudo(ctx, mfaService, await parseJson(ctx.req.text(), SudoProofSchema, true));
    db.writeTransaction(() => {
      db.sqlite.query('DELETE FROM oauth2_tokens WHERE application_id = ?').run(appId);
      db.sqlite.query('DELETE FROM oauth2_authorizations WHERE application_id = ?').run(appId);
      db.sqlite.query('DELETE FROM bot_applications WHERE id = ?').run(appId);
    });
    return ctx.body(null, 204);
  });

  const botAccountsUnsupported = (ctx: Context<AppEnv>): never => {
    getOwnedApplication(ctx.req.param('application_id')!, ctx.get('user')!.id);
    throw new BadRequestError({
      code: APIErrorCodes.NOT_IMPLEMENTED,
      message: 'Bot accounts are not supported on this server',
    });
  };
  app.post('/oauth2/applications/:application_id/bot/reset-token', requireAuth, botAccountsUnsupported);
  app.patch('/oauth2/applications/:application_id/bot', requireAuth, botAccountsUnsupported);

  app.post('/oauth2/applications/:application_id/client-secret/reset', requireAuth, async (ctx) => {
    const user = ctx.get('user')!;
    const appId = ctx.req.param('application_id');
    const row = getOwnedApplication(appId, user.id);
    await enforceSudo(ctx, mfaService, await parseJson(ctx.req.text(), SudoProofSchema, true));
    const clientSecret = generateClientSecret();
    db.sqlite
      .query('UPDATE bot_applications SET client_secret_hash = ? WHERE id = ?')
      .run(sha256Hex(clientSecret), appId);
    return ctx.json({ ...serializeApplication(row), client_secret: clientSecret });
  });

  app.get('/oauth2/applications/:application_id/public', (ctx) => {
    const row = db.sqlite
      .query('SELECT id, name, description, icon_hash AS icon, flags FROM bot_applications WHERE id = ?')
      .get(ctx.req.param('application_id'));
    if (!row) throw new NotFoundError({ message: 'Application not found' });
    return ctx.json(row);
  });

  app.get('/oauth2/@me/authorizations', requireAuth, (ctx) => {
    const user = ctx.get('user')!;
    const rows = db.sqlite
      .query(
        `SELECT a.scopes_json, a.created_at, b.id, b.name, b.icon_hash AS icon, b.description
         FROM oauth2_authorizations a
         JOIN bot_applications b ON b.id = a.application_id
         WHERE a.user_id = ?
         ORDER BY a.created_at DESC`,
      )
      .all(user.id) as Array<{
      scopes_json: string;
      created_at: string;
      id: string;
      name: string;
      icon: string | null;
      description: string | null;
    }>;
    return ctx.json(
      rows.map(({ scopes_json: scopes, created_at: createdAt, ...application }) => ({
        application: { ...application, bot_public: true },
        scopes: JSON.parse(scopes || '[]'),
        authorized_at: new Date(`${createdAt.replace(' ', 'T').replace(/Z$/, '')}Z`).toISOString(),
      })),
    );
  });

  app.post('/oauth2/@me/authorizations/revoke', requireAuth, async (ctx) => {
    const user = ctx.get('user')!;
    const body = await parseBodySchema(
      ctx.req.text(),
      z.object({ application_ids: z.array(z.coerce.string().min(1)).min(1).max(100) }),
    );
    db.writeTransaction(() => {
      for (const appId of body.application_ids) {
        db.sqlite
          .query('DELETE FROM oauth2_authorizations WHERE application_id = ? AND user_id = ?')
          .run(appId, user.id);
        db.sqlite
          .query(
            "UPDATE oauth2_tokens SET revoked_at = datetime('now') WHERE application_id = ? AND user_id = ? AND revoked_at IS NULL",
          )
          .run(appId, user.id);
      }
    });
    return ctx.body(null, 204);
  });

  // --- Favorite Memes ---
  const resolveMemeUserId = (paramUserId: string, authUserId: string): string => {
    if (paramUserId !== '@me' && paramUserId !== authUserId) {
      throw new ForbiddenError({ message: "Cannot access another user's memes" });
    }
    return authUserId;
  };

  const saveMessageMemeSchema = z.object({
    name: z.string().trim().min(1).max(64).optional(),
    url: z.string().url().max(2048).optional(),
    width: z.number().int().positive().optional(),
    height: z.number().int().positive().optional(),
  });

  const saveMessageAsMeme = async (
    userId: string,
    channelId: string,
    messageId: string,
    bodyText: Promise<string>,
  ) => {
    const msg = db.sqlite
      .query('SELECT id, channel_id, guild_id, content, embeds_json FROM messages WHERE id = ? AND channel_id = ?')
      .get(messageId, channelId) as {
      id: string;
      channel_id: string;
      guild_id: string | null;
      content: string;
      embeds_json: string;
    } | null;
    if (!msg) throw new NotFoundError({ message: 'Message not found' });

    const access = resolveChannelAccess(db, channelId, userId);
    if (access.isGuild && !access.isOwner && !hasPermission(access.permissions, PermissionBits.READ_MESSAGE_HISTORY)) {
      throw new ForbiddenError({ message: 'Missing access to channel' });
    }

    const body = await parseBodySchema(bodyText, saveMessageMemeSchema, true);
    const attachment = db.sqlite
      .query('SELECT id, filename FROM attachments WHERE message_id = ? ORDER BY id ASC LIMIT 1')
      .get(messageId) as { id: string; filename: string } | null;

    let resolvedUrl = body.url;
    if (!resolvedUrl && attachment) {
      resolvedUrl = attachmentService.formatAttachmentUrl({ ...attachment, channel_id: channelId }).url;
    }
    if (!resolvedUrl) {
      try {
        const embeds = JSON.parse(msg.embeds_json || '[]') as Array<{
          url?: string;
          image?: { url?: string };
          thumbnail?: { url?: string };
        }>;
        const firstEmbed = embeds[0];
        resolvedUrl = firstEmbed?.image?.url ?? firstEmbed?.thumbnail?.url ?? firstEmbed?.url;
      } catch {
        // Ignore malformed embeds JSON.
      }
    }
    if (!resolvedUrl) {
      const urlMatch = msg.content.match(/https?:\/\/\S+/);
      if (urlMatch) resolvedUrl = urlMatch[0];
    }
    if (!resolvedUrl) {
      throw new BadRequestError({
        code: APIErrorCodes.INVALID_FORM_BODY,
        message: 'Message does not contain a meme URL or attachment',
      });
    }

    const name = body.name ?? attachment?.filename ?? 'meme';
    const id = snowflakes.generateString();
    db.sqlite
      .query('INSERT INTO user_favorite_memes (id, user_id, name, url, width, height) VALUES (?, ?, ?, ?, ?, ?)')
      .run(id, userId, name, resolvedUrl, body.width ?? null, body.height ?? null);
    return { id, name, url: resolvedUrl, width: body.width ?? null, height: body.height ?? null };
  };

  app.put('/channels/:channel_id/messages/:message_id/memes', requireAuth, async (ctx) => {
    const user = ctx.get('user')!;
    const saved = await saveMessageAsMeme(
      user.id,
      ctx.req.param('channel_id'),
      ctx.req.param('message_id'),
      ctx.req.text(),
    );
    return ctx.json(saved, 201);
  });

  app.post('/channels/:channel_id/messages/:message_id/memes', requireAuth, async (ctx) => {
    const user = ctx.get('user')!;
    const saved = await saveMessageAsMeme(
      user.id,
      ctx.req.param('channel_id'),
      ctx.req.param('message_id'),
      ctx.req.text(),
    );
    return ctx.json(saved, 201);
  });

  const handleListMemes = (userId: string) =>
    db.sqlite
      .query('SELECT id, name, url, width, height, created_at FROM user_favorite_memes WHERE user_id = ? ORDER BY created_at DESC')
      .all(userId);

  const handleCreateMeme = async (targetUserId: string, bodyText: Promise<string>) => {
    const body = await parseBodySchema(
      bodyText,
      z.object({
        name: z.string().trim().min(1).max(64),
        url: z.string().url().max(2048),
        width: z.number().int().positive().optional(),
        height: z.number().int().positive().optional(),
      }),
    );
    const id = snowflakes.generateString();
    db.sqlite
      .query('INSERT INTO user_favorite_memes (id, user_id, name, url, width, height) VALUES (?, ?, ?, ?, ?, ?)')
      .run(id, targetUserId, body.name, body.url, body.width ?? null, body.height ?? null);
    return { id, name: body.name, url: body.url, width: body.width ?? null, height: body.height ?? null };
  };

  const handleGetMeme = (targetUserId: string, memeId: string) => {
    const row = db.sqlite
      .query('SELECT id, name, url, width, height, created_at FROM user_favorite_memes WHERE id = ? AND user_id = ?')
      .get(memeId, targetUserId) as {
      id: string;
      name: string;
      url: string;
      width: number | null;
      height: number | null;
      created_at: string;
    } | null;
    if (!row) throw new NotFoundError({ message: 'Meme not found' });
    return row;
  };

  const handlePatchMeme = async (targetUserId: string, memeId: string, bodyText: Promise<string>) => {
    const row = db.sqlite
      .query('SELECT id, name, url, width, height FROM user_favorite_memes WHERE id = ? AND user_id = ?')
      .get(memeId, targetUserId) as { id: string; name: string; url: string; width: number | null; height: number | null } | null;
    if (!row) throw new NotFoundError({ message: 'Meme not found' });
    const body = await parseBodySchema(bodyText, z.object({ name: z.string().trim().min(1).max(64).optional() }), true);
    const nextName = body.name ?? row.name;
    db.sqlite.query('UPDATE user_favorite_memes SET name = ? WHERE id = ?').run(nextName, memeId);
    return { ...row, name: nextName };
  };

  const handleResolveFavoriteGifs = async (bodyText: Promise<string>) => {
    const body = await parseBodySchema(bodyText, z.object({ urls: z.array(z.string()).max(50).optional() }), true);
    const entries = (body.urls ?? []).map((url) => ({ url, resolved: url }));
    return { entries, gifs: entries };
  };

  // Literal @me routes registered before parameterized :user_id routes
  app.get('/users/@me/memes', requireAuth, (ctx) => {
    const user = ctx.get('user')!;
    return ctx.json(handleListMemes(user.id));
  });
  app.post('/users/@me/memes', requireAuth, async (ctx) => {
    const user = ctx.get('user')!;
    return ctx.json(await handleCreateMeme(user.id, ctx.req.text()), 201);
  });
  app.get('/users/@me/memes/:meme_id', requireAuth, (ctx) => {
    const user = ctx.get('user')!;
    return ctx.json(handleGetMeme(user.id, ctx.req.param('meme_id')));
  });
  app.patch('/users/@me/memes/:meme_id', requireAuth, async (ctx) => {
    const user = ctx.get('user')!;
    return ctx.json(await handlePatchMeme(user.id, ctx.req.param('meme_id'), ctx.req.text()));
  });
  app.delete('/users/@me/memes/:meme_id', requireAuth, (ctx) => {
    const user = ctx.get('user')!;
    db.sqlite.query('DELETE FROM user_favorite_memes WHERE id = ? AND user_id = ?').run(ctx.req.param('meme_id'), user.id);
    return ctx.body(null, 204);
  });
  app.post('/users/@me/favorite-gifs/resolve', requireAuth, async (ctx) => {
    return ctx.json(await handleResolveFavoriteGifs(ctx.req.text()));
  });

  app.get('/users/:user_id/memes', requireAuth, (ctx) => {
    const user = ctx.get('user')!;
    const targetUserId = resolveMemeUserId(ctx.req.param('user_id'), user.id);
    return ctx.json(handleListMemes(targetUserId));
  });

  app.post('/users/:user_id/memes', requireAuth, async (ctx) => {
    const user = ctx.get('user')!;
    const targetUserId = resolveMemeUserId(ctx.req.param('user_id'), user.id);
    return ctx.json(await handleCreateMeme(targetUserId, ctx.req.text()), 201);
  });

  app.get('/users/:user_id/memes/:meme_id', requireAuth, (ctx) => {
    const user = ctx.get('user')!;
    const targetUserId = resolveMemeUserId(ctx.req.param('user_id'), user.id);
    return ctx.json(handleGetMeme(targetUserId, ctx.req.param('meme_id')));
  });

  app.patch('/users/:user_id/memes/:meme_id', requireAuth, async (ctx) => {
    const user = ctx.get('user')!;
    const targetUserId = resolveMemeUserId(ctx.req.param('user_id'), user.id);
    return ctx.json(await handlePatchMeme(targetUserId, ctx.req.param('meme_id'), ctx.req.text()));
  });

  app.delete('/users/:user_id/memes/:meme_id', requireAuth, (ctx) => {
    const user = ctx.get('user')!;
    const targetUserId = resolveMemeUserId(ctx.req.param('user_id'), user.id);
    db.sqlite.query('DELETE FROM user_favorite_memes WHERE id = ? AND user_id = ?').run(ctx.req.param('meme_id'), targetUserId);
    return ctx.body(null, 204);
  });

  app.post('/users/:user_id/favorite-gifs/resolve', requireAuth, async (ctx) => {
    const user = ctx.get('user')!;
    resolveMemeUserId(ctx.req.param('user_id'), user.id);
    const { gifs } = await handleResolveFavoriteGifs(ctx.req.text());
    return ctx.json({ gifs });
  });

  // --- Connections ---
  app.get('/users/@me/connections', requireAuth, (ctx) => {
    const user = ctx.get('user')!;
    const rows = db.sqlite
      .query(
        'SELECT id, type, name, verified, visibility, sort_order, provider_id, url FROM user_connections WHERE user_id = ? ORDER BY sort_order ASC, created_at ASC',
      )
      .all(user.id) as Array<{
      id: string;
      type: string;
      name: string;
      verified: number;
      visibility: number;
      sort_order: number;
      provider_id: string | null;
      url: string | null;
    }>;
    return ctx.json(
      rows.map((r) => ({
        ...r,
        verified: Boolean(r.verified),
        visibility_flags: r.visibility,
      })),
    );
  });

  app.post('/users/@me/connections', requireAuth, async (ctx) => {
    const user = ctx.get('user')!;
    const body = await parseBodySchema(
      ctx.req.text(),
      z.object({
        type: z.string().trim().min(1).max(32),
        identifier: z.string().trim().min(1).max(253).optional(),
        name: z.string().trim().min(1).max(128).optional(),
        visibility_flags: z.number().int().min(0).optional(),
      }),
    );
    const now = Date.now();
    for (const [key, entry] of pendingConnections) {
      if (entry.expiresAt <= now) pendingConnections.delete(key);
    }
    if ([...pendingConnections.values()].filter((entry) => entry.userId === user.id).length >= 10) {
      throw new BadRequestError({ code: APIErrorCodes.BAD_REQUEST, message: 'Too many pending connections' });
    }
    if (body.type === 'domain' && !DOMAIN_RE.test(body.identifier ?? body.name ?? '')) {
      throw ValidationError.fromPath('identifier', 'invalid_domain', 'Enter a valid domain name');
    }
    const id = snowflakes.generateString();
    const token = `nf_verify_${randomBytes(8).toString('hex')}`;
    const initiationToken = randomBytes(24).toString('hex');
    const name = body.identifier ?? body.name ?? body.type;
    const providerId = body.identifier ?? id;

    pendingConnections.set(initiationToken, {
      id,
      userId: user.id,
      type: body.type,
      name,
      providerId,
      url: null,
      visibilityFlags: body.visibility_flags ?? 1,
      token,
      expiresAt: Date.now() + 15 * 60_000,
    });

    return ctx.json(
      {
        token,
        type: body.type,
        id,
        instructions:
          body.type === 'domain'
            ? `Add a DNS TXT record at _fluxer.${name} with the value fluxer-verification=${token}`
            : 'This server cannot verify this connection type. It will be shown as unverified.',
        initiation_token: initiationToken,
      },
      201,
    );
  });

  app.post('/users/@me/connections/verify', requireAuth, async (ctx) => {
    const user = ctx.get('user')!;
    const body = await parseBodySchema(
      ctx.req.text(),
      z.object({
        initiation_token: z.string().min(1),
        visibility_flags: z.number().int().min(0).optional(),
      }),
    );
    const pending = pendingConnections.get(body.initiation_token);
    if (!pending || pending.userId !== user.id || pending.expiresAt <= Date.now()) {
      pendingConnections.delete(body.initiation_token);
      throw new BadRequestError({
        code: APIErrorCodes.INVALID_FORM_BODY,
        message: 'Invalid or expired connection initiation token',
      });
    }
    let verified = false;
    if (pending.type === 'domain') {
      const records = await lookupTxt(`_fluxer.${pending.name}`).catch(() => [] as string[][]);
      verified = records.some((chunks) => chunks.join('').trim() === `fluxer-verification=${pending.token}`);
      if (!verified) {
        throw new BadRequestError({
          code: APIErrorCodes.BAD_REQUEST,
          message: 'The verification DNS record was not found yet',
        });
      }
    }
    // The lookup is asynchronous, so a parallel request may already have used this token.
    if (!pendingConnections.delete(body.initiation_token)) {
      throw new BadRequestError({ code: APIErrorCodes.BAD_REQUEST, message: 'Connection was already verified' });
    }

    const visibilityFlags = body.visibility_flags ?? pending.visibilityFlags;
    const maxSort = db.sqlite
      .query('SELECT COALESCE(MAX(sort_order), -1) AS max_sort FROM user_connections WHERE user_id = ?')
      .get(user.id) as { max_sort: number };
    const sortOrder = (maxSort?.max_sort ?? -1) + 1;

    db.sqlite
      .query(
        `INSERT INTO user_connections (id, user_id, type, name, verified, visibility, sort_order, provider_id, url)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(pending.id, user.id, pending.type, pending.name, verified ? 1 : 0, visibilityFlags, sortOrder, pending.providerId, pending.url);

    return ctx.json(
      {
        id: pending.id,
        type: pending.type,
        name: pending.name,
        verified,
        visibility_flags: visibilityFlags,
        sort_order: sortOrder,
        provider_id: pending.providerId,
        url: pending.url,
      },
      201,
    );
  });

  const handleReorderConnections = async (userId: string, bodyText: Promise<string>) => {
    const body = await parseBodySchema(bodyText, z.object({ connection_ids: z.array(z.string()) }), true);
    db.writeTransaction(() => {
      (body.connection_ids ?? []).forEach((id, idx) => {
        db.sqlite.query('UPDATE user_connections SET sort_order = ? WHERE id = ? AND user_id = ?').run(idx, id, userId);
      });
    });
  };

  app.post('/users/@me/connections/reorder', requireAuth, async (ctx) => {
    const user = ctx.get('user')!;
    await handleReorderConnections(user.id, ctx.req.text());
    return ctx.body(null, 204);
  });

  app.patch('/users/@me/connections/reorder', requireAuth, async (ctx) => {
    const user = ctx.get('user')!;
    await handleReorderConnections(user.id, ctx.req.text());
    return ctx.body(null, 204);
  });

  app.patch('/users/@me/connections/:type/:connection_id', requireAuth, async (ctx) => {
    const user = ctx.get('user')!;
    const type = ctx.req.param('type');
    const connectionId = ctx.req.param('connection_id');
    const existing = db.sqlite
      .query('SELECT id, visibility, name, verified FROM user_connections WHERE id = ? AND type = ? AND user_id = ?')
      .get(connectionId, type, user.id) as { id: string; visibility: number; name: string; verified: number } | null;
    if (!existing) throw new NotFoundError({ message: 'Connection not found' });

    const body = await parseBodySchema(
      ctx.req.text(),
      z.object({
        visibility_flags: z.number().int().min(0).optional(),
        visibility: z.number().int().min(0).optional(),
        name: z.string().trim().min(1).max(128).optional(),
      }),
      true,
    );
    const nextVis = body.visibility_flags ?? body.visibility ?? existing.visibility;
    // A verified name was proven by the owner, so it cannot be changed afterwards.
    const nextName = existing.verified ? existing.name : (body.name ?? existing.name);
    db.sqlite
      .query('UPDATE user_connections SET visibility = ?, name = ? WHERE id = ? AND type = ? AND user_id = ?')
      .run(nextVis, nextName, connectionId, type, user.id);
    return ctx.body(null, 204);
  });

  app.delete('/users/@me/connections/:type/:connection_id', requireAuth, (ctx) => {
    const user = ctx.get('user')!;
    db.sqlite
      .query('DELETE FROM user_connections WHERE id = ? AND type = ? AND user_id = ?')
      .run(ctx.req.param('connection_id'), ctx.req.param('type'), user.id);
    return ctx.body(null, 204);
  });

  // --- Entrance Sounds & Voice P2P ---
  app.get('/users/@me/entrance-sounds', requireAuth, (ctx) => {
    const user = ctx.get('user')!;
    return ctx.json(
      db.sqlite
        .query('SELECT id, name, emoji_name, emoji_id, volume, url FROM user_entrance_sounds WHERE user_id = ? ORDER BY created_at DESC')
        .all(user.id),
    );
  });

  app.post('/users/@me/entrance-sounds', requireAuth, async (ctx) => {
    const user = ctx.get('user')!;
    const body = await parseBodySchema(
      ctx.req.text(),
      z.object({
        name: z.string().trim().min(1).max(64),
        url: z.string().max(2048),
        volume: z.number().min(0).max(1).optional(),
        emoji_name: z.string().nullable().optional(),
        emoji_id: z.string().nullable().optional(),
      }),
    );
    const id = snowflakes.generateString();
    const volume = body.volume ?? 1.0;
    db.sqlite
      .query('INSERT INTO user_entrance_sounds (id, user_id, name, emoji_name, emoji_id, volume, url) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(id, user.id, body.name, body.emoji_name ?? null, body.emoji_id ?? null, volume, body.url);
    return ctx.json({ id, name: body.name, emoji_name: body.emoji_name ?? null, emoji_id: body.emoji_id ?? null, volume, url: body.url }, 201);
  });

  app.patch('/users/@me/entrance-sounds/:sound_id', requireAuth, async (ctx) => {
    const user = ctx.get('user')!;
    const soundId = ctx.req.param('sound_id');
    const existing = db.sqlite
      .query('SELECT * FROM user_entrance_sounds WHERE id = ? AND user_id = ?')
      .get(soundId, user.id) as Record<string, unknown> | null;
    if (!existing) {
      throw new NotFoundError({ message: 'Entrance sound not found' });
    }
    const body = await parseBodySchema(
      ctx.req.text(),
      z.object({
        name: z.string().trim().min(1).max(64).optional(),
        volume: z.number().min(0).max(1).optional(),
        emoji_name: z.string().nullable().optional(),
        emoji_id: z.string().nullable().optional(),
      }),
    );
    const nextName = body.name ?? String(existing.name);
    const nextVolume = body.volume ?? Number(existing.volume ?? 1.0);
    const nextEmojiName = body.emoji_name !== undefined ? body.emoji_name : (existing.emoji_name as string | null);
    const nextEmojiId = body.emoji_id !== undefined ? body.emoji_id : (existing.emoji_id as string | null);
    db.sqlite
      .query('UPDATE user_entrance_sounds SET name = ?, volume = ?, emoji_name = ?, emoji_id = ? WHERE id = ? AND user_id = ?')
      .run(nextName, nextVolume, nextEmojiName, nextEmojiId, soundId, user.id);
    const updated = db.sqlite.query('SELECT * FROM user_entrance_sounds WHERE id = ?').get(soundId);
    return ctx.json(updated);
  });

  app.delete('/users/@me/entrance-sounds/:sound_id', requireAuth, (ctx) => {
    const user = ctx.get('user')!;
    db.sqlite
      .query('DELETE FROM user_entrance_sounds WHERE id = ? AND user_id = ?')
      .run(ctx.req.param('sound_id'), user.id);
    return ctx.body(null, 204);
  });

  app.put('/users/@me/entrance-sound-selections', requireAuth, (ctx) => ctx.json({ ok: true }));
  app.put('/voice/channels/:channel_id/entrance-sound', requireAuth, (ctx) => ctx.json({ ok: true }));
  app.post('/voice/channels/:channel_id/entrance-sound', requireAuth, async (ctx) => {
    const user = ctx.get('user')!;
    const channelId = ctx.req.param('channel_id');
    const body = await parseBodySchema(ctx.req.text(), z.object({ sound_id: z.coerce.string().optional() }), true);
    const { channel } = resolveChannelAccess(db, channelId, user.id);
    const inChannel = store?.getUserVoiceState(user.id)?.channelId === channelId;
    if (channel.guild_id && inChannel) {
      const sound = db.sqlite
        .query(
          `SELECT id, name, emoji_name, emoji_id, volume, url FROM user_entrance_sounds
           WHERE user_id = ? AND id = COALESCE(?, id) ORDER BY created_at DESC LIMIT 1`,
        )
        .get(user.id, body.sound_id ?? null) as Record<string, unknown> | null;
      if (sound) {
        bus?.emit('ENTRANCE_SOUND_PLAY', {
          channel_id: channelId,
          user_id: user.id,
          guild_id: channel.guild_id,
          sound,
        });
      }
    }
    return ctx.body(null, 204);
  });
  app.post('/voice/p2p/connection-reports', requireAuth, (ctx) => ctx.body(null, 204));
}

const parseBodySchema = parseJson;
