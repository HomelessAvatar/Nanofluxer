// SPDX-License-Identifier: AGPL-3.0-or-later

import type { Hono } from 'hono';
import { type AppEnv, parseAuthHeader } from '../auth/AuthMiddleware';
import type { AppConfig } from '../config/Config';
import { APIErrorCodes } from '../core/Constants';
import { UnauthorizedError } from '../core/Errors';

export interface GatewayBotResponse {
  url: string;
  shards: number;
  session_start_limit: {
    total: number;
    remaining: number;
    reset_after: number;
    max_concurrency: number;
  };
}

export interface GatewayControllerDeps {
  config: AppConfig;
}

function toWebSocketBase(publicUrl: string): string {
  return publicUrl.replace(/\/+$/, '').replace(/^http:/i, 'ws:').replace(/^https:/i, 'wss:');
}

/** Registers Gateway discovery endpoints (`/gateway/bot`). */
export function GatewayController(app: Hono<AppEnv>, deps: GatewayControllerDeps): void {
  const gatewayUrl = `${toWebSocketBase(deps.config.server.publicUrl)}/gateway`;

  app.get('/gateway/bot', (ctx) => {
    const user = ctx.get('user');
    if (!user) {
      const parsed = parseAuthHeader(ctx.req.header('Authorization'));
      if (!parsed) {
        throw new UnauthorizedError({
          code: APIErrorCodes.MISSING_AUTHORIZATION,
          message: 'Missing gateway authorization',
        });
      }
      throw new UnauthorizedError({
        code: APIErrorCodes.INVALID_AUTH_TOKEN,
        message: 'Invalid gateway authorization token',
      });
    }

    const response: GatewayBotResponse = {
      url: gatewayUrl,
      // One process serves every community, so the gateway accepts only a single shard.
      shards: 1,
      session_start_limit: {
        total: 1000,
        remaining: 999,
        reset_after: 14_400_000,
        max_concurrency: 1,
      },
    };

    return ctx.json(response);
  });
}
