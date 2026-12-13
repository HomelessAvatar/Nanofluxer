// SPDX-License-Identifier: AGPL-3.0-or-later

import type { Hono } from 'hono';
import type { AppEnv } from '../auth/AuthMiddleware';
import type { AppConfig } from '../config/Config';

export interface OpenApiControllerDeps {
  config: AppConfig;
}

/** Exposes a lightweight OpenAPI 3.1.0 specification document at GET /openapi.json. */
export function OpenApiController(app: Hono<AppEnv>, deps: OpenApiControllerDeps): void {
  const { config } = deps;

  app.get('/openapi.json', (ctx) => {
    const publicBase = `${config.server.publicUrl.replace(/\/+$/, '')}/v1`;
    return ctx.json({
      openapi: '3.1.0',
      info: {
        title: 'Nanofluxer API',
        version: config.version,
        description: 'Ultra-lightweight single-binary Fluxer-compatible backend',
      },
      servers: [{ url: publicBase }],
      paths: {
        '/gateway': { get: { summary: 'Get WebSocket gateway connection info' } },
        '/users/@me': { get: { summary: 'Get current user' } },
        '/users/@me/favorites': { get: { summary: 'List unified favorites' } },
        '/channels/{channel_id}/messages': { get: { summary: 'List channel messages' } },
        '/channels/{channel_id}/polls/{message_id}/answers/@me': { put: { summary: 'Vote on a poll' } },
        '/oauth2/token': { post: { summary: 'Exchange OAuth2 token' } },
        '/reports/flows/{target_type}': { get: { summary: 'Fetch moderation report flow' } },
        '/stage-instances': { post: { summary: 'Create a stage instance' } },
        '/ip': { get: { summary: 'Get client geolocation metadata' } },
      },
    });
  });
}
