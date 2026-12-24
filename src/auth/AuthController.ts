// SPDX-License-Identifier: AGPL-3.0-or-later

import type { Context, Hono } from 'hono';
import { z } from 'zod';
import type { AppConfig } from '../config/Config';
import { APIErrorCodes } from '../core/Constants';
import { BadRequestError, ValidationError } from '../core/Errors';
import { type AppEnv, requireAuth } from './AuthMiddleware';
import type { AuthService, SessionOrigin } from './AuthService';
import { DesktopHandoffService } from './DesktopHandoffService';
import { enforceSudo, SudoProofSchema } from './MfaController';
import type { AssetService } from '../media/AssetService';
import type { MfaService } from './MfaService';
import type { OidcService } from './OidcService';

const USERNAME_REGEX = /^[a-zA-Z0-9_]+$/;

const RegisterBodySchema = z.object({
  email: z.string().trim().email().max(254).optional(),
  username: z
    .string()
    .trim()
    .min(1)
    .max(32)
    .regex(USERNAME_REGEX, 'Username may only contain letters, numbers, and underscores')
    .refine((v) => {
      const lower = v.toLowerCase();
      return lower !== 'everyone' && lower !== 'here' && !lower.includes('fluxer') && !lower.includes('system message');
    }, 'Username is reserved')
    .optional(),
  global_name: z.string().trim().min(1).max(32).optional(),
  password: z.string().min(8).max(256).optional(),
  date_of_birth: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, 'Invalid date format')
    .optional(),
  consent: z.boolean().optional(),
  invite_code: z.string().max(256).nullish(),
  registration_url_code: z.string().max(128).nullish(),
});

const LoginBodySchema = z
  .object({
    email: z.string().trim().min(1).max(320).optional(),
    login: z.string().trim().min(1).max(320).optional(),
    password: z.string().min(1).max(256),
  })
  .refine((v) => Boolean(v.email || v.login), {
    message: 'Email or login is required',
    path: ['email'],
  });

const VerifyEmailBodySchema = z.object({
  token: z.string().trim().min(1).max(256),
});

const ForgotPasswordBodySchema = z.object({
  email: z.string().trim().email().max(254),
});

const ResetPasswordBodySchema = z.object({
  token: z.string().trim().min(1).max(256),
  password: z.string().min(8).max(256),
});

const SsoStartBodySchema = z.object({
  redirect_to: z.string().max(2048).nullish(),
  redirect_uri: z.string().max(2048).nullish(),
});

const SsoCompleteBodySchema = z.object({
  code: z.string().min(1).max(4096),
  state: z.string().min(1).max(4096),
  client_binding: z.string().min(1).max(128).nullish(),
});

const DESKTOP_HANDOFF_RETURN_URI_PATTERN = /^fluxer(?:-canary|-development)?:\/\/handoff$/u;

const HandoffInitiateBodySchema = z
  .object({
    return_uri: z
      .string()
      .min(1)
      .max(64)
      .regex(DESKTOP_HANDOFF_RETURN_URI_PATTERN, 'Invalid handoff return_uri')
      .optional(),
  })
  .nullish();

const HandoffCompleteBodySchema = z.object({
  code: z.string().min(1).max(64),
  token: z.string().min(1).max(4096).nullish(),
  user_id: z.string().min(1).max(64).nullish(),
  return_method: z.enum(['deep_link', 'code']).optional(),
});

const HandoffStatusBodySchema = z.object({
  poll_secret: z.string().min(1).max(256),
  grant: z.string().min(1).max(256).optional(),
});

const HandoffCancelBodySchema = z.object({
  poll_secret: z.string().min(1).max(256),
});

const REGIONAL_FORMAT_REGEX = /^(?:system|[a-z]{2,3}-(?:[A-Z]{2}|\d{3}))$/;

const UserSettingsPatchSchema = z
  .object({
    flags: z.number().int().optional(),
    status: z.enum(['online', 'idle', 'dnd', 'invisible', 'offline']).optional(),
    status_resets_at: z.string().nullable().optional(),
    status_resets_to: z.enum(['online', 'idle', 'dnd', 'invisible', 'offline']).nullable().optional(),
    theme: z.string().min(1).max(32).optional(),
    guild_positions: z.array(z.string()).max(500).optional(),
    locale: z.string().min(2).max(16).optional(),
    regional_format: z.string().regex(REGIONAL_FORMAT_REGEX, 'Invalid regional format').nullable().optional(),
    restricted_guilds: z.array(z.string()).max(500).optional(),
    bot_restricted_guilds: z.array(z.string()).max(500).optional(),
    default_guilds_restricted: z.boolean().optional(),
    bot_default_guilds_restricted: z.boolean().optional(),
    inline_attachment_media: z.boolean().optional(),
    inline_embed_media: z.boolean().optional(),
    gif_auto_play: z.boolean().optional(),
    render_embeds: z.boolean().optional(),
    render_reactions: z.boolean().optional(),
    animate_emoji: z.boolean().optional(),
    animate_stickers: z.number().int().min(0).max(2).optional(),
    render_spoilers: z.number().int().min(0).max(2).optional(),
    message_display_compact: z.boolean().optional(),
    friend_source_flags: z.number().int().optional(),
    incoming_call_flags: z.number().int().optional(),
    group_dm_add_permission_flags: z.number().int().optional(),
    guild_folders: z.array(z.unknown()).max(100).optional(),
    custom_status: z.unknown().nullable().optional(),
    afk_timeout: z.number().int().min(60).max(600).optional(),
    time_format: z.number().int().min(0).max(2).optional(),
    timestamp_format: z.number().int().min(0).max(3).optional(),
    developer_mode: z.boolean().optional(),
    trusted_domains: z.array(z.string().min(1).max(253)).max(1000).optional(),
    default_hide_muted_channels: z.boolean().optional(),
    sensitive_content_friend_dm_filter: z.number().int().min(0).max(2).optional(),
    sensitive_content_non_friend_dm_filter: z.number().int().min(0).max(2).optional(),
    sensitive_content_guild_filter: z.number().int().min(0).max(1).optional(),
    allow_mature_content_on_ios: z.boolean().optional(),
    suppress_unprivileged_self_mentions: z.boolean().optional(),
    suppress_unprivileged_self_mentions_bypass_user_ids: z.array(z.string()).max(1000).nullable().optional(),
    staff_dm_access_user_ids: z.array(z.string()).max(1000).optional(),
    synced_preferences: z.string().max(65536).optional(),
    profile_privacy: z.number().int().min(0).max(2).optional(),
    privacy_setup_version: z.number().int().min(0).optional(),
    privacy_setup_completed_at: z.string().nullable().optional(),
  })
  .passthrough();

const UpdateCurrentUserBodySchema = z.object({
  username: z
    .string()
    .trim()
    .min(1)
    .max(32)
    .regex(USERNAME_REGEX, 'Username may only contain letters, numbers, and underscores')
    .refine((v) => {
      const lower = v.toLowerCase();
      return lower !== 'everyone' && lower !== 'here' && !lower.includes('fluxer') && !lower.includes('system message');
    }, 'Username is reserved')
    .optional(),
  discriminator: z.string().regex(/^\d{4}$/, 'Discriminator must be 4 digits').optional(),
  global_name: z.string().trim().min(1).max(32).nullable().optional(),
  bio: z.string().max(320).nullable().optional(),
  pronouns: z.string().max(40).nullable().optional(),
  accent_color: z.number().int().min(0).max(0xffffff).nullable().optional(),
  avatar: z.string().min(1).nullable().optional(),
  banner: z.string().min(1).nullable().optional(),
  password: z.string().min(1).max(256).optional(),
  new_password: z.string().min(8).max(256).optional(),
});

const UserGuildSettingsPatchSchema = z
  .object({
    message_notifications: z.number().int().min(0).max(3).optional(),
    muted: z.boolean().optional(),
    mute_config: z
      .object({
        end_time: z.string().nullable().optional(),
        selected_time_window: z.number().int().optional(),
      })
      .nullable()
      .optional(),
    mobile_push: z.boolean().optional(),
    suppress_everyone: z.boolean().optional(),
    suppress_roles: z.boolean().optional(),
    hide_muted_channels: z.boolean().optional(),
    channel_overrides: z.record(z.string(), z.unknown()).nullable().optional(),
    unread_badges: z.number().int().min(0).max(3).nullable().optional(),
  })
  .passthrough();

const UserNoteBodySchema = z.object({
  note: z.string().max(256).nullable().optional(),
});

const SessionsLogoutBodySchema = z.object({
  session_id_hashes: z.array(z.string().min(1)).max(200),
});

const FlowStartBodySchema = z.object({
  password: z.string().min(1).max(256).optional(),
});

const FlowVerifyCodeBodySchema = z.object({
  ticket: z.string().trim().min(1).max(256),
  code: z.string().trim().min(1).max(32),
  original_proof: z.string().trim().min(1).max(256).optional(),
});

const FlowTicketBodySchema = z.object({
  ticket: z.string().trim().min(1).max(256),
});

const NewEmailSchema = z.string().trim().email().max(254);

const EmailChangeRequestNewBodySchema = z
  .object({
    ticket: z.string().trim().min(1).max(256),
    new_email: NewEmailSchema.optional(),
    email: NewEmailSchema.optional(),
    original_proof: z.string().trim().min(1).max(256).optional(),
  })
  .refine((v) => Boolean(v.new_email ?? v.email), { message: 'New email is required', path: ['new_email'] });

const EmailChangeBouncedRequestNewBodySchema = z
  .object({
    new_email: NewEmailSchema.optional(),
    email: NewEmailSchema.optional(),
    password: z.string().min(1).max(256).optional(),
  })
  .refine((v) => Boolean(v.new_email ?? v.email), { message: 'New email is required', path: ['new_email'] });

const EmailChangeApplyBodySchema = SudoProofSchema.extend({
  email_token: z.string().trim().min(1).max(256),
});

const PasswordChangeCompleteBodySchema = SudoProofSchema.extend({
  ticket: z.string().trim().min(1).max(256),
  verification_proof: z.string().trim().min(1).max(256).optional(),
  new_password: z.string().min(8).max(256),
});

async function parseJsonBody<T extends z.ZodTypeAny>(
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

function resolveOrigin(ctx: Context<AppEnv>, trustProxy: boolean): SessionOrigin {
  const ipAddress = trustProxy
    ? ctx.req.header('x-forwarded-for')?.split(',')[0]?.trim() || ctx.req.header('x-real-ip')?.trim() || null
    : null;
  const userAgent = ctx.req.header('user-agent')?.trim() || null;
  return { ipAddress, userAgent };
}

export interface AuthControllerDeps {
  authService: AuthService;
  oidcService?: OidcService;
  mfaService: MfaService;
  assetService: AssetService;
  config: AppConfig;
}

/** Registers local authentication, OIDC/SSO, and current-user (`/users/@me`) endpoints on the Hono router. */
export function AuthController(app: Hono<AppEnv>, deps: AuthControllerDeps): void {
  const { authService, oidcService, mfaService, assetService, config } = deps;
  const trustProxy = config.server.trustProxy;
  const handoffService = new DesktopHandoffService(authService);

  if (oidcService) {
    app.get('/auth/sso/status', (ctx) => {
      return ctx.json(oidcService.getPublicStatus());
    });

    app.post('/auth/sso/start', async (ctx) => {
      const body = await parseJsonBody(ctx, SsoStartBodySchema, { allowEmpty: true });
      const result = await oidcService.startLogin(body.redirect_to ?? undefined, {
        redirectUri: body.redirect_uri ?? undefined,
      });
      return ctx.json(result);
    });

    app.post('/auth/sso/complete', async (ctx) => {
      const body = await parseJsonBody(ctx, SsoCompleteBodySchema);
      const result = await oidcService.completeLogin(body.code, body.state, {
        clientBinding: body.client_binding ?? undefined,
        origin: resolveOrigin(ctx, trustProxy),
      });
      return ctx.json(result);
    });

    app.get('/auth/callback', async (ctx) => {
      const error = ctx.req.query('error');
      const errorDescription = ctx.req.query('error_description');
      if (error) {
        throw new BadRequestError({
          code: APIErrorCodes.BAD_REQUEST,
          message: errorDescription || error,
        });
      }
      const code = ctx.req.query('code');
      const state = ctx.req.query('state');
      const clientBinding = ctx.req.query('client_binding');
      if (!code || !state) {
        throw ValidationError.fromPath(!code ? 'code' : 'state', APIErrorCodes.INVALID_FORM_BODY, 'Missing OAuth callback parameters');
      }
      const result = await oidcService.completeLogin(code, state, {
        clientBinding: clientBinding || undefined,
        origin: resolveOrigin(ctx, trustProxy),
      });
      return ctx.json(result);
    });

    app.get('/users/@me/sso', requireAuth, (ctx) => {
      const user = ctx.get('user')!;
      return ctx.json(oidcService.getUserSsoStatus(user.id));
    });

    app.delete('/users/@me/sso', requireAuth, (ctx) => {
      const user = ctx.get('user')!;
      oidcService.unlinkUserSso(user.id);
      return ctx.body(null, 204);
    });

    app.post('/users/@me/sso/link/start', requireAuth, async (ctx) => {
      const user = ctx.get('user')!;
      const body = await parseJsonBody(ctx, SsoStartBodySchema, { allowEmpty: true });
      const result = await oidcService.startLogin(body.redirect_to ?? undefined, {
        redirectUri: body.redirect_uri ?? undefined,
        userId: user.id,
      });
      return ctx.json(result);
    });
  }

  app.post('/auth/register', async (ctx) => {
    const body = await parseJsonBody(ctx, RegisterBodySchema);
    const result = await authService.register(body, resolveOrigin(ctx, trustProxy));
    return ctx.json(result);
  });

  app.post('/auth/login', async (ctx) => {
    const body = await parseJsonBody(ctx, LoginBodySchema);
    const result = await authService.login(body, resolveOrigin(ctx, trustProxy));
    return ctx.json(result);
  });

  app.post('/auth/logout', requireAuth, (ctx) => {
    const token = ctx.get('authToken');
    if (token) {
      authService.logout(token);
    }
    return ctx.body(null, 204);
  });

  // Desktop browser-login handoff routes (static paths before :code parameterized routes)
  app.post('/auth/handoff/initiate', async (ctx) => {
    const body = await parseJsonBody(ctx, HandoffInitiateBodySchema, { allowEmpty: true });
    const result = handoffService.initiateHandoff({
      origin: resolveOrigin(ctx, trustProxy),
      returnUri: body?.return_uri ?? null,
    });
    return ctx.json(result);
  });

  app.post('/auth/handoff/complete', async (ctx) => {
    const body = await parseJsonBody(ctx, HandoffCompleteBodySchema);
    const result = handoffService.completeHandoff({
      code: body.code,
      sessionToken: body.token ?? ctx.get('authToken'),
      expectedUserId: body.user_id,
      returnMethod: body.return_method,
    });
    return result ? ctx.json(result) : ctx.body(null, 204);
  });

  app.get('/auth/handoff/:code/info', (ctx) => {
    const result = handoffService.getHandoffInfo(ctx.req.param('code'));
    return ctx.json(result);
  });

  app.post('/auth/handoff/:code/deny', (ctx) => {
    handoffService.denyHandoff(ctx.req.param('code'));
    return ctx.body(null, 204);
  });

  app.get('/auth/handoff/:code/status', (ctx) => {
    const result = handoffService.getHandoffStatus(ctx.req.param('code'));
    return ctx.json(result);
  });

  app.post('/auth/handoff/:code/status', async (ctx) => {
    const body = await parseJsonBody(ctx, HandoffStatusBodySchema);
    const result = handoffService.getHandoffStatus(ctx.req.param('code'), body.poll_secret, body.grant);
    return ctx.json(result);
  });

  app.delete('/auth/handoff/:code', async (ctx) => {
    const body = await parseJsonBody(ctx, HandoffCancelBodySchema);
    handoffService.cancelHandoff(ctx.req.param('code'), body.poll_secret);
    return ctx.body(null, 204);
  });

  app.post('/auth/verify', async (ctx) => {
    const body = await parseJsonBody(ctx, VerifyEmailBodySchema);
    await authService.verifyEmail(body.token);
    return ctx.body(null, 204);
  });

  app.post('/auth/verify/resend', requireAuth, async (ctx) => {
    const user = ctx.get('user')!;
    await authService.resendVerificationEmail(user.id);
    return ctx.body(null, 204);
  });

  app.post('/auth/forgot', async (ctx) => {
    const body = await parseJsonBody(ctx, ForgotPasswordBodySchema);
    await authService.forgotPassword(body.email);
    return ctx.body(null, 204);
  });

  app.get('/auth/reset/:token', (ctx) => {
    const token = ctx.req.param('token');
    return ctx.json(authService.validateResetPasswordToken(token));
  });

  app.post('/auth/reset', async (ctx) => {
    const body = await parseJsonBody(ctx, ResetPasswordBodySchema);
    const result = await authService.resetPassword(body.token, body.password, resolveOrigin(ctx, trustProxy));
    return ctx.json(result);
  });

  app.get('/users/@me', requireAuth, (ctx) => {
    const user = ctx.get('user')!;
    return ctx.json(authService.toPrivateUser(user));
  });

  app.get('/users/@me/settings', requireAuth, (ctx) => {
    const user = ctx.get('user')!;
    return ctx.json(authService.getUserSettings(user.id));
  });

  app.patch('/users/@me/settings', requireAuth, async (ctx) => {
    const user = ctx.get('user')!;
    const body = await parseJsonBody(ctx, UserSettingsPatchSchema, { allowEmpty: true });
    return ctx.json(authService.updateUserSettings(user.id, body));
  });

  app.patch('/users/@me', requireAuth, async (ctx) => {
    const user = ctx.get('user')!;
    const body = await parseJsonBody(ctx, UpdateCurrentUserBodySchema);
    const current = assetService.currentHashes('users', user.id);
    const updated = await assetService.apply(
      [
        {
          kind: 'avatar',
          owner: `avatars/${user.id}`,
          field: 'avatar',
          input: body.avatar,
          previousHash: current.avatar_hash ?? null,
        },
        {
          kind: 'banner',
          owner: `banners/${user.id}`,
          field: 'banner',
          input: body.banner,
          previousHash: current.banner_hash ?? null,
        },
      ],
      ([avatar, banner]) =>
        authService.updateCurrentUser(user.id, { ...body, avatar, banner }, ctx.get('authSession')?.id),
    );
    return ctx.json(updated);
  });

  app.get('/users/:user_id/profile', requireAuth, (ctx) => {
    const viewer = ctx.get('user')!;
    const targetUserId = ctx.req.param('user_id');
    const guildId = ctx.req.query('guild_id') || undefined;
    return ctx.json(authService.getUserProfile(viewer.id, targetUserId, { guildId }));
  });

  app.get('/users/@me/guilds/:guild_id/settings', requireAuth, (ctx) => {
    const user = ctx.get('user')!;
    const guildId = ctx.req.param('guild_id');
    return ctx.json(authService.getUserGuildSettings(user.id, guildId));
  });

  app.put('/users/@me/guilds/:guild_id/settings', requireAuth, async (ctx) => {
    const user = ctx.get('user')!;
    const guildId = ctx.req.param('guild_id');
    const body = await parseJsonBody(ctx, UserGuildSettingsPatchSchema, { allowEmpty: true });
    return ctx.json(authService.updateUserGuildSettings(user.id, guildId, body));
  });

  app.patch('/users/@me/guilds/:guild_id/settings', requireAuth, async (ctx) => {
    const user = ctx.get('user')!;
    const guildId = ctx.req.param('guild_id');
    const body = await parseJsonBody(ctx, UserGuildSettingsPatchSchema, { allowEmpty: true });
    return ctx.json(authService.updateUserGuildSettings(user.id, guildId, body));
  });

  app.get('/users/@me/notes', requireAuth, (ctx) => {
    const user = ctx.get('user')!;
    return ctx.json(authService.getUserNotes(user.id));
  });

  app.get('/users/@me/notes/:target_id', requireAuth, (ctx) => {
    const user = ctx.get('user')!;
    return ctx.json(authService.getUserNote(user.id, ctx.req.param('target_id')));
  });

  app.put('/users/@me/notes/:user_id', requireAuth, async (ctx) => {
    const user = ctx.get('user')!;
    const targetUserId = ctx.req.param('user_id');
    const body = await parseJsonBody(ctx, UserNoteBodySchema, { allowEmpty: true });
    authService.setUserNote(user.id, targetUserId, body.note);
    return ctx.body(null, 204);
  });

  app.get('/auth/sessions', requireAuth, (ctx) => {
    const user = ctx.get('user')!;
    const currentSession = ctx.get('authSession');
    return ctx.json(authService.listAuthSessions(user.id, currentSession?.id));
  });

  app.get('/users/@me/sessions', requireAuth, (ctx) => {
    const user = ctx.get('user')!;
    const currentSession = ctx.get('authSession');
    return ctx.json(authService.listAuthSessions(user.id, currentSession?.id));
  });

  app.post('/auth/sessions/logout', requireAuth, async (ctx) => {
    const user = ctx.get('user')!;
    const body = await parseJsonBody(ctx, SessionsLogoutBodySchema);
    authService.logoutSessions(user.id, body.session_id_hashes);
    authService.emitSessionsReplace(user.id);
    return ctx.body(null, 204);
  });

  app.post('/users/@me/sessions/logout', requireAuth, async (ctx) => {
    const user = ctx.get('user')!;
    const body = await parseJsonBody(ctx, SessionsLogoutBodySchema);
    authService.logoutSessions(user.id, body.session_id_hashes);
    authService.emitSessionsReplace(user.id);
    return ctx.body(null, 204);
  });

  app.post('/users/@me/email-change/start', requireAuth, async (ctx) => {
    const user = ctx.get('user')!;
    const body = await parseJsonBody(ctx, FlowStartBodySchema, { allowEmpty: true });
    return ctx.json(await authService.startEmailChange(user.id, body.password));
  });

  app.post('/users/@me/email-change/verify-original', requireAuth, async (ctx) => {
    const user = ctx.get('user')!;
    const body = await parseJsonBody(ctx, FlowVerifyCodeBodySchema);
    return ctx.json(authService.verifyOriginalEmailChange(user.id, body.ticket, body.code));
  });

  app.post('/users/@me/email-change/resend-original', requireAuth, async (ctx) => {
    const user = ctx.get('user')!;
    const body = await parseJsonBody(ctx, FlowTicketBodySchema);
    await authService.resendOriginalEmailChange(user.id, body.ticket);
    return ctx.body(null, 204);
  });

  app.post('/users/@me/email-change/request-new', requireAuth, async (ctx) => {
    const user = ctx.get('user')!;
    const body = await parseJsonBody(ctx, EmailChangeRequestNewBodySchema);
    return ctx.json(await authService.requestNewEmailChange(user.id, body.ticket, (body.new_email ?? body.email)!, body.original_proof));
  });

  app.post('/users/@me/email-change/resend-new', requireAuth, async (ctx) => {
    const user = ctx.get('user')!;
    const body = await parseJsonBody(ctx, FlowTicketBodySchema);
    await authService.resendNewEmailChange(user.id, body.ticket);
    return ctx.body(null, 204);
  });

  app.post('/users/@me/email-change/verify-new', requireAuth, async (ctx) => {
    const user = ctx.get('user')!;
    const body = await parseJsonBody(ctx, FlowVerifyCodeBodySchema);
    return ctx.json(authService.verifyNewEmailChange(user.id, body.ticket, body.code, body.original_proof));
  });

  app.post('/users/@me/email-change/bounced/request-new', requireAuth, async (ctx) => {
    const user = ctx.get('user')!;
    const body = await parseJsonBody(ctx, EmailChangeBouncedRequestNewBodySchema);
    return ctx.json(await authService.requestBouncedNewEmailChange(user.id, { email: (body.new_email ?? body.email)!, password: body.password }));
  });

  app.post('/users/@me/email-change/bounced/resend-new', requireAuth, async (ctx) => {
    const user = ctx.get('user')!;
    const body = await parseJsonBody(ctx, FlowTicketBodySchema);
    await authService.resendNewEmailChange(user.id, body.ticket);
    return ctx.body(null, 204);
  });

  app.post('/users/@me/email-change/bounced/verify-new', requireAuth, async (ctx) => {
    const user = ctx.get('user')!;
    const body = await parseJsonBody(ctx, FlowVerifyCodeBodySchema);
    return ctx.json(authService.verifyBouncedNewEmailChange(user.id, body.ticket, body.code));
  });

  app.post('/users/@me/email-change/apply', requireAuth, async (ctx) => {
    const user = ctx.get('user')!;
    const body = await parseJsonBody(ctx, EmailChangeApplyBodySchema);
    if (!authService.isFlowPasswordVerified(user.id, 'email_change_token', body.email_token)) {
      await enforceSudo(ctx, mfaService, body);
    }
    return ctx.json(authService.applyEmailChange(user.id, body.email_token));
  });

  app.post('/users/@me/password-change/start', requireAuth, async (ctx) => {
    const user = ctx.get('user')!;
    const body = await parseJsonBody(ctx, FlowStartBodySchema, { allowEmpty: true });
    return ctx.json(await authService.startPasswordChange(user.id, body.password));
  });

  app.post('/users/@me/password-change/verify', requireAuth, async (ctx) => {
    const user = ctx.get('user')!;
    const body = await parseJsonBody(ctx, FlowVerifyCodeBodySchema);
    return ctx.json(authService.verifyPasswordChange(user.id, body.ticket, body.code));
  });

  app.post('/users/@me/password-change/resend', requireAuth, async (ctx) => {
    const user = ctx.get('user')!;
    const body = await parseJsonBody(ctx, FlowTicketBodySchema);
    await authService.resendPasswordChange(user.id, body.ticket);
    return ctx.body(null, 204);
  });

  app.post('/users/@me/password-change/complete', requireAuth, async (ctx) => {
    const user = ctx.get('user')!;
    const body = await parseJsonBody(ctx, PasswordChangeCompleteBodySchema);
    if (!authService.isFlowPasswordVerified(user.id, 'password_change', body.ticket)) {
      await enforceSudo(ctx, mfaService, body);
    }
    const session = ctx.get('authSession')!;
    await authService.completePasswordChange(user.id, {
      ticket: body.ticket,
      newPassword: body.new_password,
      verificationProof: body.verification_proof,
      currentSessionId: session.id,
    });
    return ctx.json({
      token: ctx.get('authToken')!,
      auth_session_id_hash: authService.getSessionIdHash(session.id),
    });
  });
}
