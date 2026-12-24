// SPDX-License-Identifier: AGPL-3.0-or-later

import { createMiddleware } from 'hono/factory';
import { APIErrorCodes } from '../core/Constants';
import { ForbiddenError, UnauthorizedError } from '../core/Errors';
import { isBotRequestAllowed } from './BotAccess';
import type { AuthService, SessionRecord, UserRecord } from './AuthService';

export type AuthTokenType = 'session' | 'bearer' | 'bot';

export interface AppEnv {
  Variables: {
    user?: UserRecord;
    authSession?: SessionRecord;
    authToken?: string;
    authTokenType?: AuthTokenType;
  };
}

interface ParsedAuthHeader {
  token: string;
  type: AuthTokenType;
}

const SESSION_TOKEN_PATTERN = /^flx_[A-Za-z0-9]{36}$/;

/** Parses Authorization headers matching Fluxer client formats (`flx_...`, `Bearer ...`, `Bot ...`). */
export function parseAuthHeader(authHeader?: string | null): ParsedAuthHeader | null {
  if (!authHeader || authHeader !== authHeader.trim()) {
    return null;
  }

  if (authHeader.startsWith('Bearer ')) {
    const token = authHeader.slice('Bearer '.length);
    if (!token || token !== token.trim() || token.includes(' ')) return null;
    return {
      token,
      type: SESSION_TOKEN_PATTERN.test(token) ? 'session' : 'bearer',
    };
  }

  if (authHeader.startsWith('Bot ')) {
    const token = authHeader.slice('Bot '.length);
    if (!token || token !== token.trim() || token.includes(' ')) return null;
    return { token, type: 'bot' };
  }

  if (authHeader.includes(' ')) {
    return null;
  }

  return { token: authHeader, type: 'session' };
}

/** Populates `user`, `authSession`, `authToken`, and `authTokenType` on Hono context when a valid session token is present. */
export function createAuthMiddleware(authService: AuthService) {
  return createMiddleware<AppEnv>(async (ctx, next) => {
    const parsed = parseAuthHeader(ctx.req.header('Authorization'));
    if (parsed && parsed.type === 'session') {
      const resolved = authService.resolveSession(parsed.token);
      if (resolved) {
        ctx.set('user', resolved.user);
        ctx.set('authSession', resolved.session);
        ctx.set('authToken', parsed.token);
        ctx.set('authTokenType', 'session');
      }
    }
    const bot = parsed?.type === 'bot' ? authService.resolveBotToken(parsed.token) : null;
    if (bot) {
      ctx.set('user', bot);
      ctx.set('authToken', parsed!.token);
      ctx.set('authTokenType', 'bot');
    }
    await next();
  });
}

/** Rejects unauthenticated requests with 401 UNAUTHORIZED. */
export const requireAuth = createMiddleware<AppEnv>(async (ctx, next) => {
  if (!ctx.get('user')) {
    throw new UnauthorizedError({ code: APIErrorCodes.UNAUTHORIZED });
  }
  if (ctx.get('authTokenType') === 'bot' && !isBotRequestAllowed(ctx.req.method, ctx.req.path)) {
    throw new ForbiddenError({ message: 'Bots cannot use this endpoint' });
  }
  await next();
});

/** Rejects requests from non-instance-admin users with 403 MISSING_PERMISSIONS. */
export const requireInstanceAdmin = createMiddleware<AppEnv>(async (ctx, next) => {
  const user = ctx.get('user');
  if (!user) {
    throw new UnauthorizedError({ code: APIErrorCodes.UNAUTHORIZED });
  }
  if (!user.is_instance_admin) {
    throw new ForbiddenError({
      code: APIErrorCodes.MISSING_PERMISSIONS,
      message: 'Instance administrator access required',
    });
  }
  await next();
});
