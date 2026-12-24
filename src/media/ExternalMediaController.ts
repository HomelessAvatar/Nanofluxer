// SPDX-License-Identifier: AGPL-3.0-or-later

import type { Hono } from 'hono';
import type { AppEnv } from '../auth/AuthMiddleware';
import { NotFoundError } from '../core/Errors';
import type { SafeResponse } from '../core/SafeFetch';
import { contentTypeOf, type ExternalMediaService, mediaKindOf } from './ExternalMediaService';

const MAX_PROXY_BYTES = 100 * 1024 * 1024;
const IDLE_TIMEOUT_MS = 15_000;
const PASSED_HEADERS = ['content-length', 'content-range', 'accept-ranges', 'etag', 'last-modified'] as const;

function streamBody(response: SafeResponse): ReadableStream<Uint8Array> {
  const source = response.body;
  const iterator = source[Symbol.asyncIterator]();
  let sent = 0;
  return new ReadableStream({
    async pull(controller) {
      const timer = setTimeout(() => source.destroy(new Error('Response timed out')), IDLE_TIMEOUT_MS);
      try {
        const { done, value } = await iterator.next();
        if (done) return controller.close();
        sent += (value as Buffer).length;
        if (sent > MAX_PROXY_BYTES) throw new Error('Media is too large');
        controller.enqueue(new Uint8Array(value as Buffer));
      } catch (error) {
        source.destroy();
        controller.error(error);
      } finally {
        clearTimeout(timer);
      }
    },
    cancel() {
      source.destroy();
    },
  });
}

/** Serves media of link previews and GIFs. Only addresses signed by this server are fetched. */
export function ExternalMediaController(app: Hono<AppEnv>, deps: { externalMedia: ExternalMediaService }): void {
  const { externalMedia } = deps;

  app.on(['GET', 'HEAD'], '/media/external/:signature/:encoded', async (ctx) => {
    const url = externalMedia.verify(ctx.req.param('signature'), ctx.req.param('encoded'));
    if (!url) throw new NotFoundError({ message: 'Media not found' });

    const range = ctx.req.header('range');
    const response = await externalMedia.fetch(url, { headers: range ? { Range: range } : {} }).catch(() => null);
    const contentType = response ? contentTypeOf(response) : '';
    const tooLarge = Number(response?.headers['content-length'] ?? 0) > MAX_PROXY_BYTES;
    if (!response || ![200, 206].includes(response.status) || !mediaKindOf(contentType) || tooLarge) {
      response?.body.destroy();
      throw new NotFoundError({ message: 'Media not found' });
    }

    const headers = new Headers({
      'Content-Type': contentType,
      'Cache-Control': 'public, max-age=86400',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'; sandbox",
      'Cross-Origin-Resource-Policy': 'cross-origin',
      'Access-Control-Allow-Origin': '*',
    });
    for (const name of PASSED_HEADERS) {
      const value = response.headers[name];
      if (typeof value === 'string') headers.set(name, value);
    }
    const encoding = response.headers['content-encoding'];
    if (encoding) headers.set('Content-Encoding', encoding);
    if (ctx.req.method === 'HEAD') {
      response.body.destroy();
      return new Response(null, { status: response.status, headers });
    }
    return new Response(streamBody(response), { status: response.status, headers });
  });
}
