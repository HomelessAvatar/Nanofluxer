// SPDX-License-Identifier: AGPL-3.0-or-later

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { BotService } from './BotService';
import type { Context, Hono } from 'hono';
import { z } from 'zod';
import { type AppEnv, requireAuth } from '../auth/AuthMiddleware';
import type { AuthService } from '../auth/AuthService';
import { APIErrorCodes } from '../core/Constants';
import { BadRequestError, NotFoundError, UnauthorizedError, ValidationError } from '../core/Errors';
import type { SnowflakeGenerator } from '../core/Snowflake';
import type { AppDatabase } from '../db/Database';
import type { EphemeralStore } from '../runtime/EphemeralStore';

export interface OAuth2ControllerDeps {
  db: AppDatabase;
  snowflakes: SnowflakeGenerator;
  store: EphemeralStore;
  authService: AuthService;
  botService: BotService;
  publicUrl: string;
}

interface BotAppRow {
  id: string;
  owner_id: string;
  bot_user_id: string | null;
  name: string;
  description: string | null;
  icon_hash: string | null;
  public_key: string;
  flags: number;
  intents: number;
  client_secret_hash?: string | null;
  redirect_uris_json?: string | null;
  bot_token_hash: string | null;
  bot_public: number;
  bot_require_code_grant: number;
}

interface StoredOAuth2Code {
  code: string;
  clientId: string;
  userId: string;
  redirectUri: string;
  redirectUriRequested: boolean;
  scopes: string[];
  codeChallenge: string | null;
}

export function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

/** Reads the registered redirect URIs of an application row. */
export function parseRedirectUris(json: string | null | undefined): string[] {
  try {
    const parsed = JSON.parse(json || '[]') as unknown;
    return Array.isArray(parsed) ? parsed.filter((uri): uri is string => typeof uri === 'string') : [];
  } catch {
    return [];
  }
}

/** Accepts absolute http(s) redirect targets without a fragment or embedded credentials. */
export function isValidRedirectUri(value: string): boolean {
  try {
    const url = new URL(value);
    return (
      (url.protocol === 'https:' || url.protocol === 'http:') && !value.includes('#') && !url.username && !url.password
    );
  } catch {
    return false;
  }
}

function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

function isClientSecretValid(app: BotAppRow, secret: string | undefined): boolean {
  return Boolean(app.client_secret_hash && secret && safeEqual(sha256Hex(secret), app.client_secret_hash));
}

/** Returns client credentials from the form body or the HTTP Basic header. */
function readClientCredentials(ctx: Context<AppEnv>, params: Record<string, string>) {
  let clientId: string | undefined = params.client_id;
  let clientSecret: string | undefined = params.client_secret;
  const authHeader = ctx.req.header('authorization');
  if (authHeader?.startsWith('Basic ')) {
    const decoded = Buffer.from(authHeader.slice(6), 'base64').toString('utf8');
    const idx = decoded.indexOf(':');
    if (idx >= 0) {
      clientId = clientId || decoded.slice(0, idx);
      clientSecret = clientSecret || decoded.slice(idx + 1);
    }
  }
  return { clientId, clientSecret };
}

/** Picks the redirect target, which must match a registered URI exactly. */
function resolveRedirectUri(app: BotAppRow, requested: string | undefined): string {
  const registered = parseRedirectUris(app.redirect_uris_json);
  if (requested !== undefined) {
    if (registered.includes(requested)) return requested;
  } else if (registered.length === 1) {
    return registered[0]!;
  }
  throw new BadRequestError({
    code: APIErrorCodes.INVALID_FORM_BODY,
    message: 'redirect_uri is not registered for this application',
  });
}

function parseScopes(raw?: string): string[] {
  if (!raw) return ['identify'];
  const items = raw
    .split(/[\s,]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  return items.length > 0 ? items : ['identify'];
}

async function parseFormOrJson(ctx: Context<AppEnv>): Promise<Record<string, string>> {
  const ct = ctx.req.header('content-type') ?? '';
  const text = await ctx.req.text();
  if (!text.trim()) return {};
  if (ct.includes('application/x-www-form-urlencoded')) {
    const params = new URLSearchParams(text);
    const out: Record<string, string> = {};
    for (const [k, v] of params.entries()) out[k] = v;
    return out;
  }
  try {
    const raw = JSON.parse(text) as Record<string, unknown>;
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(raw)) {
      if (v !== undefined && v !== null) out[k] = String(v);
    }
    return out;
  } catch {
    throw new BadRequestError({
      code: APIErrorCodes.INVALID_FORM_BODY,
      message: 'Invalid request body',
    });
  }
}

function extractBearerToken(authHeader?: string | null): string | null {
  if (!authHeader || !authHeader.startsWith('Bearer ')) return null;
  const tok = authHeader.slice('Bearer '.length).trim();
  return tok || null;
}

function serializeAppSummary(row: BotAppRow, authService: AuthService) {
  const redirectUris = parseRedirectUris(row.redirect_uris_json);
  const ownerRow = authService.getUserById(row.owner_id);
  const botRow = row.bot_user_id ? authService.getUserById(row.bot_user_id) : null;
  return {
    id: row.id,
    name: row.name,
    icon: row.icon_hash,
    description: row.description ?? '',
    bot_public: Boolean(row.bot_public),
    bot_require_code_grant: Boolean(row.bot_require_code_grant),
    verify_key: row.public_key,
    owner: ownerRow ? authService.toPartialUser(ownerRow) : null,
    bot: botRow ? authService.toPartialUser(botRow) : null,
    redirect_uris: redirectUris,
  };
}

const ConsentBodySchema = z.object({
  response_type: z.string().optional(),
  client_id: z.string().min(1),
  redirect_uri: z.string().url().optional(),
  scope: z.string().optional(),
  state: z.string().optional(),
  guild_id: z.string().optional(),
  channel_id: z.string().optional(),
  permissions: z.union([z.string(), z.number()]).optional(),
  code_challenge: z.string().min(43).max(128).optional(),
  code_challenge_method: z.literal('S256').optional(),
});

/** Registers OAuth2 provider consent, token exchange, introspection, userinfo, and authorization revocation endpoints. */
export function OAuth2Controller(app: Hono<AppEnv>, deps: OAuth2ControllerDeps): void {
  const { db, snowflakes, store, authService, botService } = deps;

  app.get('/applications/@me', requireAuth, (ctx) => {
    const user = ctx.get('user')!;
    const row = db.sqlite
      .query('SELECT * FROM bot_applications WHERE bot_user_id = ? OR owner_id = ? ORDER BY created_at DESC LIMIT 1')
      .get(user.id, user.id) as BotAppRow | null;
    if (!row) throw new NotFoundError({ message: 'Application not found' });
    return ctx.json(serializeAppSummary(row, authService));
  });

  app.get('/oauth2/authorize', requireAuth, (ctx) => {
    const clientId = ctx.req.query('client_id') ?? '';
    const appRow = db.sqlite.query('SELECT * FROM bot_applications WHERE id = ?').get(clientId) as BotAppRow | null;
    if (!appRow) throw new NotFoundError({ message: 'OAuth2 application not found' });
    const requestedRedirect = ctx.req.query('redirect_uri');
    if (requestedRedirect !== undefined) resolveRedirectUri(appRow, requestedRedirect);
    return ctx.json({
      application: serializeAppSummary(appRow, authService),
      scopes: parseScopes(ctx.req.query('scope')),
      redirect_uri: requestedRedirect ?? null,
    });
  });

  app.post('/oauth2/authorize/consent', requireAuth, async (ctx) => {
    const user = ctx.get('user')!;
    let raw: unknown;
    try {
      raw = await ctx.req.json();
    } catch {
      throw new BadRequestError({ code: APIErrorCodes.INVALID_FORM_BODY, message: 'Invalid JSON request body' });
    }
    const parsed = ConsentBodySchema.safeParse(raw);
    if (!parsed.success) throw ValidationError.fromZodError(parsed.error);
    const body = parsed.data;

    const appRow = db.sqlite.query('SELECT * FROM bot_applications WHERE id = ?').get(body.client_id) as BotAppRow | null;
    if (!appRow) throw new NotFoundError({ message: 'OAuth2 application not found' });

    const scopes = parseScopes(body.scope);
    const isBotOnly = scopes.length === 1 && scopes[0] === 'bot';
    // Adding a bot needs no redirect; the official client then shows its own success screen.
    const redirectUri =
      isBotOnly && body.redirect_uri === undefined
        ? `${deps.publicUrl.replace(/\/+$/, '')}/oauth2/authorized`
        : resolveRedirectUri(appRow, body.redirect_uri);
    if (scopes.includes('bot')) {
      if (body.channel_id) {
        throw new BadRequestError({ code: APIErrorCodes.INVALID_FORM_BODY, message: 'Bots can only be added to communities' });
      }
      const permissions = String(body.permissions ?? '0');
      if (!/^\d{1,20}$/.test(permissions)) {
        throw new BadRequestError({ code: APIErrorCodes.INVALID_FORM_BODY, message: 'Invalid permissions' });
      }
      if (isBotOnly && !body.guild_id) {
        throw new BadRequestError({ code: APIErrorCodes.INVALID_FORM_BODY, message: 'Choose a community to add the bot to' });
      }
      if (body.guild_id) botService.addToGuild(user.id, appRow, body.guild_id, BigInt(permissions));
    }
    if (isBotOnly) {
      const target = new URL(redirectUri);
      if (body.state) target.searchParams.set('state', body.state);
      return ctx.json({ redirect_to: target.toString() });
    }
    const existingAuth = db.sqlite
      .query('SELECT id FROM oauth2_authorizations WHERE user_id = ? AND application_id = ?')
      .get(user.id, body.client_id) as { id: string } | null;

    if (existingAuth) {
      db.sqlite
        .query('UPDATE oauth2_authorizations SET scopes_json = ? WHERE id = ?')
        .run(JSON.stringify(scopes), existingAuth.id);
    } else {
      db.sqlite
        .query('INSERT INTO oauth2_authorizations (id, user_id, application_id, scopes_json) VALUES (?, ?, ?, ?)')
        .run(snowflakes.generateString(), user.id, body.client_id, JSON.stringify(scopes));
    }

    const code = `nf_oauth_code_${randomBytes(24).toString('hex')}`;
    const storedCode: StoredOAuth2Code = {
      code,
      clientId: body.client_id,
      userId: user.id,
      redirectUri,
      redirectUriRequested: body.redirect_uri !== undefined,
      scopes,
      codeChallenge: body.code_challenge ?? null,
    };
    store.putFlowState(`oauth2_code:${code}`, storedCode, 5 * 60_000);

    const target = new URL(redirectUri);
    target.searchParams.set('code', code);
    if (body.state) target.searchParams.set('state', body.state);

    return ctx.json({ redirect_to: target.toString() });
  });

  app.post('/oauth2/token', async (ctx) => {
    const params = await parseFormOrJson(ctx);
    const grantType = params.grant_type;
    const { clientId, clientSecret } = readClientCredentials(ctx, params);
    const invalidClient = () =>
      new UnauthorizedError({ code: APIErrorCodes.UNAUTHORIZED, message: 'Invalid client credentials' });
    const loadApp = (id: string) =>
      db.sqlite.query('SELECT * FROM bot_applications WHERE id = ?').get(id) as BotAppRow | null;

    const issueTokens = (appId: string, userId: string | null, scopes: string[]) => {
      const accessToken = `nf_oat_${randomBytes(24).toString('hex')}`;
      const refreshToken = `nf_ort_${randomBytes(24).toString('hex')}`;
      const accessExpires = new Date(Date.now() + 3600 * 1000).toISOString();
      const refreshExpires = new Date(Date.now() + 30 * 24 * 3600 * 1000).toISOString();
      const scopesJson = JSON.stringify(scopes);

      db.writeTransaction(() => {
        db.sqlite
          .query(
            `INSERT INTO oauth2_tokens (token_hash, token_type, application_id, user_id, scopes_json, expires_at)
             VALUES (?, 'access', ?, ?, ?, ?)`,
          )
          .run(sha256Hex(accessToken), appId, userId, scopesJson, accessExpires);
        db.sqlite
          .query(
            `INSERT INTO oauth2_tokens (token_hash, token_type, application_id, user_id, scopes_json, expires_at)
             VALUES (?, 'refresh', ?, ?, ?, ?)`,
          )
          .run(sha256Hex(refreshToken), appId, userId, scopesJson, refreshExpires);
      });

      return {
        access_token: accessToken,
        token_type: 'Bearer',
        expires_in: 3600,
        refresh_token: refreshToken,
        scope: scopes.join(' '),
      };
    };

    if (grantType === 'authorization_code') {
      const code = params.code;
      if (!code) {
        throw new BadRequestError({ code: APIErrorCodes.INVALID_FORM_BODY, message: 'Authorization code required' });
      }
      const stored = store.getFlowState<StoredOAuth2Code>(`oauth2_code:${code}`);
      if (!stored) {
        throw new BadRequestError({ code: APIErrorCodes.INVALID_TOKEN, message: 'Invalid or expired authorization code' });
      }
      store.deleteFlowState(`oauth2_code:${code}`);

      if (clientId && clientId !== stored.clientId) {
        throw new BadRequestError({ code: APIErrorCodes.INVALID_FORM_BODY, message: 'Client ID mismatch' });
      }
      if (
        (stored.redirectUriRequested || params.redirect_uri !== undefined) &&
        params.redirect_uri !== stored.redirectUri
      ) {
        throw new BadRequestError({ code: APIErrorCodes.INVALID_FORM_BODY, message: 'Redirect URI mismatch' });
      }
      const appRow = loadApp(stored.clientId);
      if (!appRow) throw invalidClient();
      // A public client may omit the secret, but only when PKCE binds the code to it.
      if (clientSecret ? !isClientSecretValid(appRow, clientSecret) : !stored.codeChallenge) {
        throw invalidClient();
      }
      if (stored.codeChallenge) {
        const verifier = params.code_verifier;
        if (!verifier) {
          throw new BadRequestError({ code: APIErrorCodes.INVALID_FORM_BODY, message: 'PKCE code_verifier required' });
        }
        const expected = createHash('sha256').update(verifier).digest('base64url');
        if (!safeEqual(expected, stored.codeChallenge)) {
          throw new BadRequestError({ code: APIErrorCodes.INVALID_FORM_BODY, message: 'Invalid PKCE code_verifier' });
        }
      }

      return ctx.json(issueTokens(stored.clientId, stored.userId, stored.scopes));
    }

    if (grantType === 'refresh_token') {
      const refreshToken = params.refresh_token;
      if (!refreshToken) {
        throw new BadRequestError({ code: APIErrorCodes.INVALID_FORM_BODY, message: 'Refresh token required' });
      }
      const hash = sha256Hex(refreshToken);
      const row = db.sqlite
        .query(
          `SELECT application_id, user_id, scopes_json, expires_at, revoked_at
           FROM oauth2_tokens
           WHERE token_hash = ? AND token_type = 'refresh'`,
        )
        .get(hash) as {
        application_id: string;
        user_id: string | null;
        scopes_json: string;
        expires_at: string;
        revoked_at: string | null;
      } | null;

      if (!row || row.revoked_at !== null || Date.parse(row.expires_at) <= Date.now()) {
        throw new BadRequestError({ code: APIErrorCodes.INVALID_TOKEN, message: 'Invalid or expired refresh token' });
      }
      const appRow = loadApp(row.application_id);
      if (
        !appRow ||
        clientId !== row.application_id ||
        (clientSecret !== undefined && !isClientSecretValid(appRow, clientSecret))
      ) {
        throw invalidClient();
      }
      db.sqlite.query("UPDATE oauth2_tokens SET revoked_at = datetime('now') WHERE token_hash = ?").run(hash);
      const scopes = JSON.parse(row.scopes_json || '["identify"]') as string[];
      return ctx.json(issueTokens(row.application_id, row.user_id, scopes));
    }

    if (grantType === 'client_credentials') {
      if (!clientId) {
        throw new BadRequestError({ code: APIErrorCodes.INVALID_FORM_BODY, message: 'client_id is required' });
      }
      const appRow = loadApp(clientId);
      if (!appRow || !isClientSecretValid(appRow, clientSecret)) throw invalidClient();
      return ctx.json(issueTokens(appRow.id, appRow.bot_user_id ?? appRow.owner_id, parseScopes(params.scope)));
    }

    throw new BadRequestError({
      code: APIErrorCodes.INVALID_FORM_BODY,
      message: 'Unsupported OAuth2 grant_type',
    });
  });

  /** Credentials are optional here, but wrong ones are rejected and valid ones limit the call to that application. */
  const verifyOptionalClient = (ctx: Context<AppEnv>, params: Record<string, string>): string | null => {
    const { clientId, clientSecret } = readClientCredentials(ctx, params);
    if (!clientId) return null;
    const appRow = db.sqlite.query('SELECT * FROM bot_applications WHERE id = ?').get(clientId) as BotAppRow | null;
    if (!appRow || (clientSecret !== undefined && !isClientSecretValid(appRow, clientSecret))) {
      throw new UnauthorizedError({ code: APIErrorCodes.UNAUTHORIZED, message: 'Invalid client credentials' });
    }
    return appRow.id;
  };

  app.post('/oauth2/token/revoke', async (ctx) => {
    const params = await parseFormOrJson(ctx);
    if (!params.token) {
      throw new BadRequestError({ code: APIErrorCodes.INVALID_FORM_BODY, message: 'Token is required' });
    }
    const allowedAppId = verifyOptionalClient(ctx, params);
    db.sqlite
      .query(
        "UPDATE oauth2_tokens SET revoked_at = datetime('now') WHERE token_hash = ? AND application_id = COALESCE(?, application_id)",
      )
      .run(sha256Hex(params.token), allowedAppId);
    return ctx.json({ revoked: true });
  });

  app.post('/oauth2/introspect', async (ctx) => {
    const params = await parseFormOrJson(ctx);
    if (!params.token) {
      return ctx.json({ active: false });
    }
    const row = db.sqlite
      .query(
        'SELECT application_id, user_id, scopes_json, expires_at, revoked_at, created_at FROM oauth2_tokens WHERE token_hash = ?',
      )
      .get(sha256Hex(params.token)) as {
      application_id: string;
      user_id: string | null;
      scopes_json: string;
      expires_at: string;
      revoked_at: string | null;
      created_at: string;
    } | null;

    const allowedAppId = verifyOptionalClient(ctx, params);
    if (
      !row ||
      row.revoked_at !== null ||
      Date.parse(row.expires_at) <= Date.now() ||
      (allowedAppId !== null && allowedAppId !== row.application_id)
    ) {
      return ctx.json({ active: false });
    }
    const scopes = JSON.parse(row.scopes_json || '[]') as string[];
    return ctx.json({
      active: true,
      scope: scopes.join(' '),
      client_id: row.application_id,
      token_type: 'Bearer',
      exp: Math.floor(Date.parse(row.expires_at) / 1000),
      iat: Math.floor(Date.parse(row.created_at) / 1000) || Math.floor(Date.now() / 1000),
      sub: row.user_id,
    });
  });

  const resolveOAuthContext = (ctx: Context<AppEnv>) => {
    const bearer = extractBearerToken(ctx.req.header('authorization'));
    if (bearer) {
      const row = db.sqlite
        .query(
          "SELECT application_id, user_id, scopes_json, expires_at, revoked_at FROM oauth2_tokens WHERE token_hash = ? AND token_type = 'access'",
        )
        .get(sha256Hex(bearer)) as {
        application_id: string;
        user_id: string | null;
        scopes_json: string;
        expires_at: string;
        revoked_at: string | null;
      } | null;
      if (row && row.revoked_at === null && Date.parse(row.expires_at) > Date.now()) {
        const appRow = db.sqlite
          .query('SELECT id, name, description, icon_hash AS icon, public_key AS verify_key, flags FROM bot_applications WHERE id = ?')
          .get(row.application_id);
        const userRecord = row.user_id ? authService.getUserById(row.user_id) : null;
        return {
          application: appRow,
          scopes: JSON.parse(row.scopes_json || '[]') as string[],
          expires: row.expires_at,
          userRecord,
        };
      }
    }

    const sessionUser = ctx.get('user');
    if (sessionUser) {
      return {
        application: null,
        scopes: ['identify'],
        expires: new Date(Date.now() + 3600 * 1000).toISOString(),
        userRecord: sessionUser,
      };
    }

    throw new UnauthorizedError({ code: APIErrorCodes.UNAUTHORIZED });
  };

  app.get('/oauth2/@me', (ctx) => {
    const resolved = resolveOAuthContext(ctx);
    return ctx.json({
      application: resolved.application,
      scopes: resolved.scopes,
      expires: resolved.expires,
      user: resolved.userRecord ? authService.toPartialUser(resolved.userRecord) : null,
    });
  });

  app.get('/oauth2/userinfo', (ctx) => {
    const resolved = resolveOAuthContext(ctx);
    const u = resolved.userRecord;
    if (!u) {
      throw new UnauthorizedError({ code: APIErrorCodes.UNAUTHORIZED });
    }
    const includeEmail = resolved.scopes.includes('email');
    return ctx.json({
      sub: u.id,
      id: u.id,
      username: u.username,
      discriminator: u.discriminator,
      global_name: u.global_name,
      avatar: u.avatar_hash,
      avatar_color: null,
      bot: Boolean(u.is_bot),
      system: false,
      email: includeEmail ? u.email : null,
      verified: Boolean(u.email_verified),
      flags: u.flags,
    });
  });

  app.delete('/oauth2/@me/authorizations/:application_id', requireAuth, (ctx) => {
    const user = ctx.get('user')!;
    const appId = ctx.req.param('application_id');
    db.writeTransaction(() => {
      db.sqlite
        .query('DELETE FROM oauth2_authorizations WHERE user_id = ? AND application_id = ?')
        .run(user.id, appId);
      db.sqlite
        .query("UPDATE oauth2_tokens SET revoked_at = datetime('now') WHERE user_id = ? AND application_id = ? AND revoked_at IS NULL")
        .run(user.id, appId);
    });
    return ctx.body(null, 204);
  });
}
