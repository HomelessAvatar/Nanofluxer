// SPDX-License-Identifier: AGPL-3.0-or-later

import type { Context, Hono } from 'hono';
import { z } from 'zod';
import { type AppEnv, requireAuth } from '../auth/AuthMiddleware';
import { APIErrorCodes } from '../core/Constants';
import { BadRequestError, ForbiddenError, RateLimitError } from '../core/Errors';
import type { ExternalMediaService } from '../media/ExternalMediaService';
import type { LinkPreviewService } from '../media/LinkPreviewService';
import type { EphemeralStore } from '../runtime/EphemeralStore';
import type { GifService } from './GifService';

const RATE_WINDOW_MS = 60_000;

/** GIF search, favourite GIF lookup and the link preview debug endpoint. */
export function GifController(
  app: Hono<AppEnv>,
  deps: { gifService: GifService; externalMedia: ExternalMediaService; linkPreviews?: LinkPreviewService; store: EphemeralStore },
): void {
  const { gifService, externalMedia, linkPreviews, store } = deps;

  const limit = (ctx: Context<AppEnv>, name: string, max: number) => {
    const result = store.consumeRateLimit(`${name}:${ctx.get('user')!.id}`, max, RATE_WINDOW_MS);
    if (!result.allowed) throw new RateLimitError({ retryAfterSeconds: result.retryAfterSeconds });
  };
  const parse = async <T extends z.ZodTypeAny>(ctx: Context<AppEnv>, schema: T): Promise<z.output<T>> => {
    const parsed = schema.safeParse(await ctx.req.json().catch(() => null));
    if (!parsed.success) throw new BadRequestError({ code: APIErrorCodes.INVALID_FORM_BODY, message: 'Invalid form body' });
    return parsed.data;
  };
  /** Provider trouble shows up as "no results" instead of an error dialog. */
  const orElse = async <T>(work: Promise<T>, fallback: T): Promise<T> =>
    work.catch((error: unknown) => {
      console.warn(error instanceof Error ? error.message : 'GIF provider request failed');
      return fallback;
    });

  for (const prefix of ['gifs', 'klipy', 'tenor']) {
    app.use(`/${prefix}/*`, requireAuth, async (ctx, next) => {
      limit(ctx, 'gifs', 120);
      await next();
      if (!gifService.enabled) return;
      ctx.header('X-Fluxer-GIF-Provider', 'klipy');
      ctx.header('X-Fluxer-GIF-Provider-Display-Name', 'Klipy');
      ctx.header('X-Fluxer-GIF-Provider-Attribution-Required', 'false');
    });
    const query = (ctx: Context<AppEnv>) => (ctx.req.query('q') ?? '').trim().slice(0, 256);

    app.get(`/${prefix}/featured`, async (ctx) =>
      ctx.json(await orElse(gifService.featured(ctx.req.query('locale')), { gifs: [], categories: [] })),
    );
    app.get(`/${prefix}/${prefix === 'gifs' ? 'trending' : 'trending-gifs'}`, async (ctx) =>
      ctx.json(await orElse(gifService.trending(ctx.req.query('locale')), [])),
    );
    app.get(`/${prefix}/search`, async (ctx) =>
      ctx.json(query(ctx) ? await orElse(gifService.search(query(ctx), ctx.req.query('locale')), []) : []),
    );
    app.get(`/${prefix}/suggest`, async (ctx) =>
      ctx.json(query(ctx) ? await orElse(gifService.suggest(query(ctx), ctx.req.query('locale')), []) : []),
    );
    app.post(`/${prefix}/register-share`, async (ctx) => {
      const schema = z.object({ id: z.string().min(1).max(256), q: z.string().max(256).nullish(), locale: z.string().nullish() });
      const body = await parse(ctx, schema);
      await orElse(gifService.registerShare(body.id, body.q ?? '', body.locale ?? undefined), undefined);
      return ctx.body(null, 204);
    });
  }

  app.post('/unfurl', requireAuth, async (ctx) => {
    limit(ctx, 'unfurl', 30);
    const { url } = await parse(ctx, z.object({ url: z.string().url().max(2048) }));
    return ctx.json((await linkPreviews?.preview(url)) ?? []);
  });

  const resolveFavorite = async (url: string) => {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      return null;
    }
    const gif = await orElse(gifService.resolveShareUrl(parsed), null);
    if (gif) {
      const type = gif.src === gif.media.webm?.src ? 'video/webm' : gif.src === gif.media.mp4?.src ? 'video/mp4' : '';
      return { url, proxy_url: gif.proxy_src, width: gif.width, height: gif.height, media: gif.media, content_type: type };
    }
    const media = await externalMedia.probe(url);
    if (!media) return null;
    const { proxy_url, width = 0, height = 0, content_type = '' } = media;
    return { url, proxy_url, width, height, media: {}, content_type };
  };
  const resolveFavorites = async (ctx: Context<AppEnv>) => {
    limit(ctx, 'favorite-gifs', 30);
    const { urls } = await parse(ctx, z.object({ urls: z.array(z.string().max(2048)).max(50) }));
    const entries: unknown[] = [];
    for (let i = 0; i < urls.length; i += 5) {
      entries.push(...(await Promise.all(urls.slice(i, i + 5).map(resolveFavorite))).filter(Boolean));
    }
    return ctx.json({ entries });
  };
  app.post('/users/@me/favorite-gifs/resolve', requireAuth, resolveFavorites);
  app.post('/users/:user_id/favorite-gifs/resolve', requireAuth, async (ctx) => {
    if (ctx.req.param('user_id') !== ctx.get('user')!.id) throw new ForbiddenError();
    return resolveFavorites(ctx);
  });
}
