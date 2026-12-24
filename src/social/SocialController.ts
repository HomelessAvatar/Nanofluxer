// SPDX-License-Identifier: AGPL-3.0-or-later

import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { AssetService } from '../media/AssetService';
import type { Hono } from 'hono';
import { z } from 'zod';
import { type AppEnv, requireAuth } from '../auth/AuthMiddleware';
import type { AuthService } from '../auth/AuthService';
import { enforceSudo, SudoProofSchema } from '../auth/MfaController';
import type { MfaService } from '../auth/MfaService';
import type { AppConfig } from '../config/Config';
import { APIErrorCodes } from '../core/Constants';
import { BadRequestError, NotFoundError, UnauthorizedError, ValidationError } from '../core/Errors';
import type { SocialService } from './SocialService';
import { RelationshipTypes } from './SocialService';

const SendFriendRequestSchema = z.object({
  username: z.string().trim().min(1).max(32).optional(),
  discriminator: z.string().trim().max(4).optional(),
  target_user_id: z.string().min(1).optional(),
});

const PutRelationshipSchema = z.object({
  type: z.number().int().min(1).max(4).optional(),
});

const PatchRelationshipSchema = z.object({
  nickname: z.string().max(64).nullable().optional(),
});

const SaveMessageSchema = z.object({
  channel_id: z.string().min(1),
  message_id: z.string().min(1),
});

const SetPasswordSchema = z.object({
  password: z.string().min(1).max(256).optional(),
  new_password: z.string().min(8).max(256),
});

const DateOfBirthSchema = z.object({
  date_of_birth: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Invalid date format'),
});

const VoiceActivitySharingSchema = z.object({
  share_voice_activity: z.boolean().optional(),
  default_share_voice_activity: z.boolean().optional(),
});

async function parseJson<T extends z.ZodTypeAny>(
  rawTextPromise: Promise<string>,
  schema: T,
  allowEmpty = false,
): Promise<z.infer<T>> {
  const text = await rawTextPromise;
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

const PageQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).optional(),
  before: z.string().regex(/^\d+$/, 'Invalid snowflake ID').optional(),
});

function parsePageQuery(query: Record<string, string>): z.infer<typeof PageQuerySchema> {
  const parsed = PageQuerySchema.safeParse(query);
  if (!parsed.success) throw ValidationError.fromZodError(parsed.error);
  return parsed.data;
}

export interface SocialControllerDeps {
  socialService: SocialService;
  authService: AuthService;
  mfaService: MfaService;
  assetService: AssetService;
  config: AppConfig;
}

/** Registers relationships, pinned DMs, saved messages, mentions, and account-management routes. */
export function SocialController(app: Hono<AppEnv>, deps: SocialControllerDeps): void {
  const { socialService, authService, mfaService, config } = deps;
  // Never fall back to a value readable in the source: anyone could forge download links with it.
  const signingSecret = config.media.signingSecret.trim() || randomBytes(32).toString('hex');

  // Relationships
  app.post('/users/@me/relationships/bulk-ignore', requireAuth, async (ctx) => {
    const user = ctx.get('user')!;
    const body = await parseJson(
      ctx.req.text(),
      z.object({
        filter: z.enum(['all', 'new_accounts']).optional(),
        max_account_age_seconds: z.number().int().nonnegative().optional(),
      }),
      true,
    );
    return ctx.json(
      socialService.bulkIgnoreFriendRequests(user.id, {
        filter: body.filter,
        maxAccountAgeSeconds: body.max_account_age_seconds,
      }),
    );
  });

  app.get('/users/@me/relationships', requireAuth, (ctx) => {
    const user = ctx.get('user')!;
    return ctx.json(socialService.listRelationships(user.id));
  });

  app.post('/users/@me/relationships', requireAuth, async (ctx) => {
    const user = ctx.get('user')!;
    const body = await parseJson(ctx.req.text(), SendFriendRequestSchema);
    if (body.target_user_id) {
      return ctx.json(socialService.upsertRelationship(user.id, body.target_user_id));
    }
    if (!body.username) {
      throw ValidationError.fromPath('username', APIErrorCodes.INVALID_FORM_BODY, 'Username is required');
    }
    return ctx.json(socialService.sendFriendRequestByTag(user.id, body.username, body.discriminator));
  });

  app.post('/users/@me/relationships/:user_id', requireAuth, async (ctx) => {
    const user = ctx.get('user')!;
    const targetUserId = ctx.req.param('user_id');
    const body = await parseJson(ctx.req.text(), PutRelationshipSchema, true);
    return ctx.json(socialService.upsertRelationship(user.id, targetUserId, body.type));
  });

  app.put('/users/@me/relationships/:user_id', requireAuth, async (ctx) => {
    const user = ctx.get('user')!;
    const targetUserId = ctx.req.param('user_id');
    const body = await parseJson(ctx.req.text(), PutRelationshipSchema, true);
    return ctx.json(
      socialService.upsertRelationship(
        user.id,
        targetUserId,
        body.type ?? RelationshipTypes.FRIEND,
      ),
    );
  });

  app.patch('/users/@me/relationships/:user_id', requireAuth, async (ctx) => {
    const user = ctx.get('user')!;
    const targetUserId = ctx.req.param('user_id');
    const body = await parseJson(ctx.req.text(), PatchRelationshipSchema);
    return ctx.json(socialService.updateRelationshipNickname(user.id, targetUserId, body.nickname ?? null));
  });

  app.delete('/users/@me/relationships/:user_id', requireAuth, (ctx) => {
    const user = ctx.get('user')!;
    const targetUserId = ctx.req.param('user_id');
    socialService.removeRelationship(user.id, targetUserId);
    return ctx.body(null, 204);
  });

  // Pinned DMs
  app.put('/users/@me/channels/:channel_id/pin', requireAuth, (ctx) => {
    const user = ctx.get('user')!;
    socialService.pinDmChannel(user.id, ctx.req.param('channel_id'));
    return ctx.body(null, 204);
  });

  app.delete('/users/@me/channels/:channel_id/pin', requireAuth, (ctx) => {
    const user = ctx.get('user')!;
    socialService.unpinDmChannel(user.id, ctx.req.param('channel_id'));
    return ctx.body(null, 204);
  });

  // Saved Messages
  app.get('/users/@me/saved-messages', requireAuth, (ctx) => {
    const user = ctx.get('user')!;
    const { limit, before } = parsePageQuery(ctx.req.query());
    return ctx.json(socialService.listSavedMessages(user.id, { limit, before }));
  });

  app.post('/users/@me/saved-messages', requireAuth, async (ctx) => {
    const user = ctx.get('user')!;
    const body = await parseJson(ctx.req.text(), SaveMessageSchema);
    socialService.saveMessage(user.id, body.channel_id, body.message_id);
    return ctx.body(null, 204);
  });

  app.delete('/users/@me/saved-messages/:message_id', requireAuth, (ctx) => {
    const user = ctx.get('user')!;
    socialService.unsaveMessage(user.id, ctx.req.param('message_id'));
    return ctx.body(null, 204);
  });

  // Mentions & Preload
  app.get('/users/@me/mentions', requireAuth, (ctx) => {
    const user = ctx.get('user')!;
    const { limit, before } = parsePageQuery(ctx.req.query());
    return ctx.json(
      socialService.listMentions(user.id, {
        limit,
        before,
        guildId: ctx.req.query('guild_id'),
        everyone: ctx.req.query('everyone') !== 'false',
        roles: ctx.req.query('roles') !== 'false',
      }),
    );
  });

  app.delete('/users/@me/mentions/:message_id', requireAuth, (_ctx) => {
    return _ctx.body(null, 204);
  });

  app.post('/users/@me/mentions/read', requireAuth, (ctx) => {
    return ctx.body(null, 204);
  });

  app.get('/users/@me/preload-messages', requireAuth, (ctx) => {
    return ctx.json({ messages: {} });
  });

  app.post('/users/@me/preload-messages', requireAuth, (ctx) => {
    return ctx.json({ messages: {} });
  });

  app.post('/users/@me/channels/messages/preload', requireAuth, (ctx) => {
    return ctx.json({});
  });

  // Username & tag checks
  app.get('/auth/username-availability', (ctx) => {
    const username = ctx.req.query('username') ?? '';
    return ctx.json({ available: socialService.checkUsernameAvailability(username) });
  });

  app.post('/auth/username-availability', async (ctx) => {
    const body = await parseJson(ctx.req.text(), z.object({ username: z.string() }), true);
    return ctx.json({ available: socialService.checkUsernameAvailability(body.username ?? '') });
  });

  app.get('/auth/username-suggestions', (ctx) => {
    return ctx.json({ suggestions: socialService.suggestUsernames(ctx.req.query('seed')) });
  });

  app.post('/auth/username-suggestions', async (ctx) => {
    const body = await parseJson(ctx.req.text(), z.object({ global_name: z.string().min(1).max(64) }));
    return ctx.json({ suggestions: socialService.suggestUsernames(body.global_name) });
  });

  app.get('/users/check-tag', requireAuth, (ctx) => {
    const username = ctx.req.query('username') ?? '';
    const discriminator = ctx.req.query('discriminator') ?? '';
    return ctx.json({ taken: socialService.checkTagAvailability(username, discriminator) });
  });

  // Account self-management
  app.post('/users/@me/password', requireAuth, async (ctx) => {
    const user = ctx.get('user')!;
    const body = await parseJson(ctx.req.text(), SetPasswordSchema);
    const updated = await authService.updateCurrentUser(user.id, {
      password: body.password,
      new_password: body.new_password,
    }, ctx.get('authSession')?.id);
    return ctx.json(updated);
  });

  app.post('/users/@me/disable', requireAuth, async (ctx) => {
    const user = ctx.get('user')!;
    await enforceSudo(ctx, mfaService, await parseJson(ctx.req.text(), SudoProofSchema, true));
    socialService.disableOrDeleteAccount(user.id, 'disable');
    return ctx.body(null, 204);
  });

  app.post('/users/@me/delete', requireAuth, async (ctx) => {
    const user = ctx.get('user')!;
    await enforceSudo(ctx, mfaService, await parseJson(ctx.req.text(), SudoProofSchema, true));
    const pictures = deps.assetService.currentHashes('users', user.id);
    socialService.disableOrDeleteAccount(user.id, 'delete');
    await deps.assetService.removeOwned(`avatars/${user.id}`, pictures.avatar_hash ?? null);
    await deps.assetService.removeOwned(`banners/${user.id}`, pictures.banner_hash ?? null);
    return ctx.body(null, 204);
  });

  app.post('/users/@me/terms-acceptance', requireAuth, (ctx) => ctx.body(null, 204));

  app.put('/users/@me/date-of-birth', requireAuth, async (ctx) => {
    const user = ctx.get('user')!;
    const body = await parseJson(ctx.req.text(), DateOfBirthSchema);
    return ctx.json({ user: authService.setDateOfBirth(user.id, body.date_of_birth) });
  });

  app.post('/users/@me/age-range', requireAuth, (ctx) => ctx.json({ ok: true }));
  app.delete('/users/@me/age-range', requireAuth, (ctx) => ctx.body(null, 204));

  app.post('/users/@me/email-verification/send', requireAuth, async (ctx) => {
    const user = ctx.get('user')!;
    await authService.resendVerificationEmail(user.id);
    return ctx.body(null, 204);
  });

  app.post('/users/@me/email-verification/confirm', requireAuth, async (ctx) => {
    const body = await parseJson(ctx.req.text(), z.object({ token: z.string().min(1) }));
    return ctx.json(authService.verifyEmail(body.token));
  });

  const issueAttachmentToken = (userId: string) => {
    const exp = Math.floor(Date.now() / 1000) + 3600;
    const sig = createHmac('sha256', signingSecret)
      .update(`${userId}:${exp}`)
      .digest('hex');
    return { token: `${userId}.${exp}.${sig}`, expires_at: new Date(exp * 1000).toISOString() };
  };

  app.get('/users/@me/attachment-token', requireAuth, (ctx) => {
    const user = ctx.get('user')!;
    return ctx.json(issueAttachmentToken(user.id));
  });

  app.post('/users/@me/attachment-token', requireAuth, async (ctx) => {
    const user = ctx.get('user')!;
    await parseJson(ctx.req.text(), z.object({ url: z.string().optional() }), true);
    return ctx.json(issueAttachmentToken(user.id));
  });

  app.put('/users/@me/settings/voice-activity-sharing', requireAuth, async (ctx) => {
    const user = ctx.get('user')!;
    const body = await parseJson(ctx.req.text(), VoiceActivitySharingSchema, true);
    const enabled = Boolean(body.share_voice_activity ?? body.default_share_voice_activity);
    const updated = authService.updateUserSettings(user.id, {
      default_share_voice_activity: enabled,
    });
    return ctx.json({
      ...updated,
      share_voice_activity: enabled,
    });
  });

  app.get('/users/@me/themes', requireAuth, (ctx) => ctx.json([]));
  app.post('/users/@me/themes', requireAuth, async (ctx) => ctx.json({ ok: true }));

  app.post('/users/@me/messages/delete', requireAuth, async (ctx) => {
    const user = ctx.get('user')!;
    await enforceSudo(ctx, mfaService, await parseJson(ctx.req.text(), SudoProofSchema, true));
    await socialService.bulkDeleteMyMessages(user.id, {});
    return ctx.body(null, 204);
  });

  app.delete('/users/@me/messages/delete', requireAuth, (_ctx) => {
    return _ctx.json({ success: true });
  });

  app.post('/users/@me/messages/bulk-delete-mine', requireAuth, async (ctx) => {
    const user = ctx.get('user')!;
    await enforceSudo(ctx, mfaService, await parseJson(ctx.req.text(), SudoProofSchema, true));
    return ctx.json(await socialService.bulkDeleteMyMessages(user.id, {}));
  });

  app.post('/users/@me/guilds/:guild_id/messages/bulk-delete-mine', requireAuth, async (ctx) => {
    const user = ctx.get('user')!;
    await enforceSudo(ctx, mfaService, await parseJson(ctx.req.text(), SudoProofSchema, true));
    return ctx.json(await socialService.bulkDeleteMyMessages(user.id, { guildId: ctx.req.param('guild_id') }));
  });

  app.post('/channels/:channel_id/messages/bulk-delete-mine', requireAuth, async (ctx) => {
    const user = ctx.get('user')!;
    return ctx.json(await socialService.bulkDeleteMyMessages(user.id, { channelId: ctx.req.param('channel_id') }));
  });

  const signHarvestDownloadToken = (userId: string, harvestId: string, expSeconds: number): string => {
    const sig = createHmac('sha256', signingSecret)
      .update(`${userId}:${harvestId}:${expSeconds}`)
      .digest('hex');
    return `${userId}.${harvestId}.${expSeconds}.${sig}`;
  };

  const verifyHarvestDownloadToken = (token: string): { userId: string; harvestId: string } => {
    const parts = token.split('.');
    if (parts.length !== 4) {
      throw new UnauthorizedError({ message: 'Invalid download token' });
    }
    const [userId, harvestId, expStr, sig] = parts as [string, string, string, string];
    const expSeconds = Number(expStr);
    if (!userId || !harvestId || !Number.isFinite(expSeconds) || expSeconds < Math.floor(Date.now() / 1000)) {
      throw new UnauthorizedError({ message: 'Expired or invalid download token' });
    }
    const expected = createHmac('sha256', signingSecret)
      .update(`${userId}:${harvestId}:${expSeconds}`)
      .digest('hex');
    const sigBuf = Buffer.from(sig);
    const expBuf = Buffer.from(expected);
    if (sigBuf.length !== expBuf.length || !timingSafeEqual(sigBuf, expBuf)) {
      throw new UnauthorizedError({ message: 'Invalid download token signature' });
    }
    return { userId, harvestId };
  };

  app.get('/users/@me/harvest/latest', requireAuth, (ctx) => {
    const user = ctx.get('user')!;
    return ctx.json(socialService.getLatestHarvest(user.id));
  });
  app.get('/users/@me/harvest/:harvest_id', requireAuth, (ctx) => {
    const user = ctx.get('user')!;
    const harvestId = ctx.req.param('harvest_id');
    const status = socialService.getHarvestStatus(user.id, harvestId);
    const expSeconds = Math.floor(Date.now() / 1000) + 7 * 24 * 60 * 60;
    const token = signHarvestDownloadToken(user.id, harvestId, expSeconds);
    const base = `${config.server.publicUrl.replace(/\/+$/, '')}/v1`;
    return ctx.json({
      ...status,
      download_url: `${base}/signed-downloads/harvest-${harvestId}.json?token=${token}`,
    });
  });
  app.post('/users/@me/harvest', requireAuth, (ctx) => {
    const user = ctx.get('user')!;
    return ctx.json(socialService.createHarvest(user.id));
  });
  app.post('/users/@me/harvest/filtered', requireAuth, (ctx) => {
    const user = ctx.get('user')!;
    return ctx.json(socialService.createHarvest(user.id));
  });
  app.get('/users/@me/harvest/:harvest_id/download', requireAuth, (ctx) => {
    const user = ctx.get('user')!;
    const harvestId = ctx.req.param('harvest_id');
    const bundle = socialService.downloadHarvest(user.id, harvestId);
    ctx.header('Content-Type', 'application/json; charset=utf-8');
    ctx.header('Content-Disposition', `attachment; filename="harvest-${harvestId}.json"`);
    return ctx.body(JSON.stringify(bundle), 200);
  });

  app.get('/signed-downloads/:filename', (ctx) => {
    const rawToken = ctx.req.query('token');
    if (!rawToken) {
      throw new UnauthorizedError({ message: 'Download token required' });
    }
    const { userId, harvestId } = verifyHarvestDownloadToken(rawToken);
    const bundle = socialService.downloadHarvest(userId, harvestId);
    const safeName = (ctx.req.param('filename') || `harvest-${harvestId}.json`).replace(/[^a-zA-Z0-9._-]/g, '_');
    ctx.header('Content-Type', 'application/json; charset=utf-8');
    ctx.header('Content-Disposition', `attachment; filename="${safeName}"`);
    return ctx.body(JSON.stringify(bundle), 200);
  });

  // Registered after all static /users/* routes (/users/@me, /users/check-tag) so static routes are never shadowed.
  app.get('/users/:user_id', requireAuth, (ctx) => {
    const target = authService.getUserById(ctx.req.param('user_id'));
    if (!target) {
      throw new NotFoundError({ message: 'User not found' });
    }
    return ctx.json(authService.toPartialUser(target));
  });
}
