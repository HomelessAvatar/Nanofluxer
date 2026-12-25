// SPDX-License-Identifier: AGPL-3.0-or-later

import type { Context, Hono } from 'hono';
import { z } from 'zod';
import { type AppEnv, requireAuth } from '../auth/AuthMiddleware';
import type { AppConfig } from '../config/Config';
import { APIErrorCodes, HttpStatus } from '../core/Constants';
import { BadRequestError, ForbiddenError, NotFoundError, ValidationError } from '../core/Errors';
import type { AttachmentService } from './AttachmentService';

const SnowflakeSchema = z.string().regex(/^\d+$/, 'Invalid snowflake ID');

const PresignUploadRequestSchema = z.object({
  attachments: z
    .array(
      z.object({
        id: z.union([z.coerce.number().int(), z.string().min(1)]),
        filename: z.string().min(1).max(1024),
        file_size: z.coerce.number().int().nonnegative(),
        content_type: z.string().min(1).max(255).optional(),
      }),
    )
    .min(1)
    .max(10),
});

const CompleteUploadsRequestSchema = z.object({
  uploads: z
    .array(
      z.object({
        upload_filename: z.string().min(1).max(1024),
        upload_id: z.string().min(1).max(1024).optional(),
      }),
    )
    .min(1)
    .max(10),
});

const RefreshUrlsRequestSchema = z.object({
  attachment_urls: z.array(z.string().min(1).max(2048)).min(1).max(50),
});

const AttachmentTokenRequestSchema = z.object({ url: z.string().min(1).max(2048) });

const IMAGE_FORMATS = new Set(['webp', 'png', 'jpeg', 'jpg', 'avif', 'gif']);

async function parseJson<T extends z.ZodTypeAny>(ctx: Context<AppEnv>, schema: T): Promise<z.infer<T>> {
  let raw: unknown;
  try {
    raw = await ctx.req.json();
  } catch {
    throw new BadRequestError({
      code: APIErrorCodes.INVALID_FORM_BODY,
      message: 'Invalid JSON request body',
    });
  }
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    throw ValidationError.fromZodError(parsed.error);
  }
  return parsed.data;
}

function requireSnowflakeParam(value: string, field: string): string {
  const parsed = SnowflakeSchema.safeParse(value);
  if (!parsed.success) {
    throw ValidationError.fromPath(field, 'invalid_snowflake', `Invalid ${field}`);
  }
  return parsed.data;
}

function parseByteRange(header: string, totalSize: number): { start: number; end: number } | 'unsatisfiable' {
  const trimmed = header.trim();
  const match = /^bytes=(\d*)-(\d*)$/i.exec(trimmed);
  if (!match || totalSize <= 0) {
    return 'unsatisfiable';
  }
  const startRaw = match[1]!;
  const endRaw = match[2]!;
  if (startRaw === '' && endRaw === '') {
    return 'unsatisfiable';
  }

  if (startRaw === '') {
    const suffixLength = Number(endRaw);
    if (!Number.isInteger(suffixLength) || suffixLength <= 0) {
      return 'unsatisfiable';
    }
    const start = Math.max(0, totalSize - suffixLength);
    return { start, end: totalSize - 1 };
  }

  const start = Number(startRaw);
  if (!Number.isInteger(start) || start < 0 || start >= totalSize) {
    return 'unsatisfiable';
  }

  if (endRaw === '') {
    return { start, end: totalSize - 1 };
  }

  const end = Number(endRaw);
  if (!Number.isInteger(end) || end < start) {
    return 'unsatisfiable';
  }

  return { start, end: Math.min(end, totalSize - 1) };
}

function etagMatches(ifNoneMatchHeader: string | undefined, etag: string): boolean {
  if (!ifNoneMatchHeader) return false;
  const candidates = ifNoneMatchHeader.split(',').map((part) => part.trim());
  for (const candidate of candidates) {
    if (candidate === '*') return true;
    const normalized = candidate.startsWith('W/') ? candidate.slice(2).trim() : candidate;
    if (normalized === etag) return true;
  }
  return false;
}

export interface AttachmentControllerDeps {
  attachmentService: AttachmentService;
  config: AppConfig;
}

/** Registers attachment presigning, streaming PUT upload, completion, URL refresh, and media serving routes. */
export function AttachmentController(app: Hono<AppEnv>, deps: AttachmentControllerDeps): void {
  const { attachmentService, config } = deps;

  app.post('/channels/:channel_id/attachments', requireAuth, async (ctx) => {
    const user = ctx.get('user')!;
    const channelId = requireSnowflakeParam(ctx.req.param('channel_id'), 'channel_id');
    const body = await parseJson(ctx, PresignUploadRequestSchema);
    const attachments = await attachmentService.requestUploadTargets(user.id, channelId, body.attachments);
    return ctx.json({ attachments });
  });

  app.post('/channels/:channel_id/attachments/complete', requireAuth, async (ctx) => {
    const user = ctx.get('user')!;
    const channelId = requireSnowflakeParam(ctx.req.param('channel_id'), 'channel_id');
    const body = await parseJson(ctx, CompleteUploadsRequestSchema);
    const uploads = await attachmentService.completeUploads(user.id, channelId, body.uploads);
    return ctx.json({ uploads });
  });

  app.post('/channels/:channel_id/attachments/abort', requireAuth, (ctx) => {
    requireSnowflakeParam(ctx.req.param('channel_id'), 'channel_id');
    return ctx.body(null, 204);
  });

  app.post('/attachments/refresh-urls', requireAuth, async (ctx) => {
    const user = ctx.get('user')!;
    const body = await parseJson(ctx, RefreshUrlsRequestSchema);
    return ctx.json({
      refreshed_urls: attachmentService.refreshUrls(user.id, body.attachment_urls),
    });
  });

  app.post('/users/@me/attachment-token', requireAuth, async (ctx) => {
    const session = ctx.get('authSession');
    if (!session) throw new ForbiddenError({ message: 'Bots cannot use this endpoint' });
    const { url } = await parseJson(ctx, AttachmentTokenRequestSchema);
    return ctx.json(attachmentService.createFileToken(session.user_id, session.id, url));
  });

  app.put('/media/upload/:id', async (ctx) => {
    const attachmentId = requireSnowflakeParam(ctx.req.param('id'), 'id');
    const token = ctx.req.query('token');
    const authUser = ctx.get('user');
    const result = await attachmentService.handleStreamingUpload({
      attachmentId,
      token,
      contentLengthHeader: ctx.req.header('content-length'),
      bodyStream: ctx.req.raw.body,
      authenticatedUserId: authUser?.id,
    });
    ctx.header('ETag', result.etag);
    return ctx.json(result);
  });

  const handleReadAttachment = async (ctx: Context<AppEnv>) => {
    const channelId = requireSnowflakeParam(ctx.req.param('channel_id') ?? '', 'channel_id');
    const attachmentId = requireSnowflakeParam(ctx.req.param('attachment_id') ?? '', 'attachment_id');
    const filename = ctx.req.param('filename') ?? '';
    const fileToken = ctx.req.query('mt');
    const userId = ctx.get('user')?.id ?? (fileToken && attachmentService.resolveFileToken(attachmentId, fileToken));

    const media = await attachmentService.resolveReadableAttachment({
      userId: userId || undefined,
      channelId,
      attachmentId,
      filename,
      ex: ctx.req.query('ex'),
      hm: ctx.req.query('hm'),
      download: ['1', 'true'].includes(ctx.req.query('download') ?? ''),
    });
    // Clients ask for a still image of a video this way.
    if (media.contentType.startsWith('video/') && IMAGE_FORMATS.has(ctx.req.query('format') ?? '')) {
      const still = await attachmentService.openVideoStill(media.row, media.contentType);
      if (!still) throw new NotFoundError({ message: 'No preview image available' });
      if (ctx.req.method === 'HEAD') await still.stream.cancel();
      return new Response(ctx.req.method === 'HEAD' ? null : still.stream, {
        headers: {
          'Content-Type': 'image/webp',
          'Content-Length': String(still.size),
          'Cache-Control': fileToken ? 'private, no-store' : media.cacheControl,
          'X-Content-Type-Options': 'nosniff',
          'Cross-Origin-Resource-Policy': 'cross-origin',
          ...(config.media.publicCaddyServe ? {} : { Vary: 'Authorization' }),
        },
      });
    }

    const baseHeaders = new Headers({
      'Content-Type': media.contentType,
      'Accept-Ranges': 'bytes',
      'Cache-Control': fileToken ? 'private, no-store' : media.cacheControl,
      ETag: media.etag,
      'Content-Disposition': media.disposition,
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'; sandbox",
      'Cross-Origin-Resource-Policy': 'cross-origin',
    });
    if (!config.media.publicCaddyServe) {
      baseHeaders.set('Vary', 'Authorization');
    }

    if (etagMatches(ctx.req.header('if-none-match'), media.etag)) {
      return new Response(null, { status: HttpStatus.NOT_MODIFIED, headers: baseHeaders });
    }

    const rangeHeader = ctx.req.header('range');
    if (rangeHeader !== undefined) {
      const parsedRange = parseByteRange(rangeHeader, media.size);
      if (parsedRange === 'unsatisfiable') {
        baseHeaders.set('Content-Range', `bytes */${media.size}`);
        return new Response(null, { status: 416, headers: baseHeaders });
      }

      const partLength = parsedRange.end - parsedRange.start + 1;
      baseHeaders.set('Content-Range', `bytes ${parsedRange.start}-${parsedRange.end}/${media.size}`);
      baseHeaders.set('Content-Length', String(partLength));

      if (ctx.req.method === 'HEAD') {
        return new Response(null, { status: 206, headers: baseHeaders });
      }

      const { stream } = await media.openStream(parsedRange);
      return new Response(stream, { status: 206, headers: baseHeaders });
    }

    baseHeaders.set('Content-Length', String(media.size));
    if (ctx.req.method === 'HEAD') {
      return new Response(null, { status: HttpStatus.OK, headers: baseHeaders });
    }

    const { stream } = await media.openStream();
    return new Response(stream, { status: HttpStatus.OK, headers: baseHeaders });
  };

  app.on(['GET', 'HEAD'], '/media/files/:channel_id/:attachment_id/:filename{.+}', handleReadAttachment);
  app.on(['GET', 'HEAD'], '/channels/:channel_id/attachments/:attachment_id/:filename{.+}', handleReadAttachment);
}
