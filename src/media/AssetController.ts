// SPDX-License-Identifier: AGPL-3.0-or-later

import type { Context, Hono } from 'hono';
import type { AppEnv } from '../auth/AuthMiddleware';
import { NotFoundError } from '../core/Errors';
import type { AssetService } from './AssetService';

const FILE_PATTERN = /^(a_)?([0-9a-z]+)\.(webp|png|jpe?g|gif)$/;

/** Serves public images at the paths official clients build from the media endpoint. */
export function AssetController(app: Hono<AppEnv>, deps: { assetService: AssetService }): void {
  const serve = async (ctx: Context<AppEnv>, folder: string) => {
    const file = FILE_PATTERN.exec(ctx.req.param('file') ?? '');
    const asset = file
      ? await deps.assetService.read(`${folder}/${file[2]}`, {
          animated: ctx.req.query('animated') === 'true' || Boolean(file[1]) || file[3] === 'gif',
          png: file[3] === 'png',
        })
      : null;
    if (!asset) throw new NotFoundError({ message: 'Image not found' });
    return new Response(ctx.req.method === 'HEAD' ? null : new Uint8Array(asset.bytes), {
      headers: {
        'Content-Type': asset.contentType,
        'Content-Length': String(asset.bytes.byteLength),
        'Cache-Control': 'public, max-age=31536000, immutable',
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': "default-src 'none'; sandbox",
        'Cross-Origin-Resource-Policy': 'cross-origin',
        'Access-Control-Allow-Origin': '*',
      },
    });
  };

  app.on(['GET', 'HEAD'], '/media/guilds/:guild_id{[0-9]+}/users/:user_id{[0-9]+}/:kind{avatars|banners}/:file', (ctx) =>
    serve(ctx, `guilds/${ctx.req.param('guild_id')}/users/${ctx.req.param('user_id')}/${ctx.req.param('kind')}`),
  );
  app.on(
    ['GET', 'HEAD'],
    '/media/:kind{avatars|banners|icons|splashes|embed-splashes|role-icons}/:id{[0-9]+}/:file',
    (ctx) => serve(ctx, `${ctx.req.param('kind')}/${ctx.req.param('id')}`),
  );
  app.on(['GET', 'HEAD'], '/media/:kind{emojis|stickers}/:file', (ctx) => serve(ctx, ctx.req.param('kind') ?? ''));
}
