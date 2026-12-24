// SPDX-License-Identifier: AGPL-3.0-or-later

import type { Context, Hono } from 'hono';
import { z } from 'zod';
import { type AppEnv, requireAuth } from '../auth/AuthMiddleware';
import { APIErrorCodes } from '../core/Constants';
import { BadRequestError, ValidationError } from '../core/Errors';
import type { LiveKitService } from './LiveKitService';

const SnowflakeSchema = z.string().regex(/^\d+$/, 'Invalid snowflake ID');

const ChannelIdParamSchema = z.object({
  channel_id: SnowflakeSchema,
});

const CallUpdateBodySchema = z.object({
  region: z.string().trim().min(1).max(64).nullish(),
  latitude: z.string().min(1).max(32).optional(),
  longitude: z.string().min(1).max(32).optional(),
});

const CallRingBodySchema = z.object({
  recipients: z.array(SnowflakeSchema).max(1000).optional(),
  latitude: z.string().min(1).max(32).optional(),
  longitude: z.string().min(1).max(32).optional(),
});

const StreamPreviewUploadUrlBodySchema = z.object({
  channel_id: z.string().min(1),
  content_type: z.string().min(1).max(64).optional(),
});

const StreamPreviewUploadBodySchema = z.object({
  channel_id: z.string().min(1),
  thumbnail: z.string().min(1).max(2_000_000),
  content_type: z.string().min(1).max(64).optional(),
});

const GuildVoiceStateParamsSchema = z.object({
  guild_id: SnowflakeSchema,
  user_id: z.union([z.literal('@me'), SnowflakeSchema]),
});

const GuildVoiceStatePatchSchema = z.object({
  channel_id: SnowflakeSchema.nullish(),
  mute: z.boolean().optional(),
  deaf: z.boolean().optional(),
  suppress: z.boolean().optional(),
  request_to_speak_timestamp: z.string().nullable().optional(),
});

const StageInstanceCreateSchema = z.object({
  channel_id: SnowflakeSchema,
  topic: z.string().trim().min(1).max(120),
  privacy_level: z.number().int().min(1).max(2).optional(),
  send_start_notification: z.boolean().optional(),
  guild_scheduled_event_id: SnowflakeSchema.nullish(),
});

const StageInstancePatchSchema = z.object({
  topic: z.string().trim().min(1).max(120).optional(),
  privacy_level: z.number().int().min(1).max(2).optional(),
});

const StreamPatchSchema = z.object({
  region: z.string().trim().min(1).max(64).optional(),
});

const STREAM_PREVIEW_MAX_BYTES = 512 * 1024;
const STREAM_PREVIEW_MAX_ENTRIES = 200;
const STREAM_PREVIEW_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp']);

export interface VoiceControllerDeps {
  liveKitService: LiveKitService;
}

function parseChannelIdParam(ctx: Context<AppEnv>): string {
  const parsed = ChannelIdParamSchema.safeParse({ channel_id: ctx.req.param('channel_id') });
  if (!parsed.success) {
    throw ValidationError.fromZodError(parsed.error);
  }
  return parsed.data.channel_id;
}

async function parseOptionalJsonBody<T extends z.ZodTypeAny>(
  ctx: Context<AppEnv>,
  schema: T,
): Promise<z.infer<T>> {
  const raw = await ctx.req.text();
  let json: unknown = {};
  if (raw.trim().length > 0) {
    try {
      json = JSON.parse(raw);
    } catch {
      throw new BadRequestError({
        code: APIErrorCodes.INVALID_FORM_BODY,
        message: 'Invalid JSON request body',
      });
    }
  }
  const parsed = schema.safeParse(json);
  if (!parsed.success) {
    throw ValidationError.fromZodError(parsed.error);
  }
  return parsed.data;
}

/** Registers DM call signaling, RTC region discovery, and LiveKit webhook routes. */
export function VoiceController(app: Hono<AppEnv>, deps: VoiceControllerDeps): void {
  const { liveKitService } = deps;
  const streamPreviews = new Map<string, { data: Uint8Array; contentType: string; updatedAt: number }>();

  const storePreview = (streamKey: string, data: Uint8Array, rawContentType: string) => {
    const contentType = rawContentType.split(';')[0]!.trim().toLowerCase();
    if (!STREAM_PREVIEW_TYPES.has(contentType)) {
      throw new BadRequestError({
        code: APIErrorCodes.INVALID_FORM_BODY,
        message: 'Stream preview must be a JPEG, PNG or WebP image',
      });
    }
    if (data.byteLength > STREAM_PREVIEW_MAX_BYTES) {
      throw new BadRequestError({
        code: APIErrorCodes.INVALID_FORM_BODY,
        message: 'Stream preview exceeds 512 KiB limit',
      });
    }
    if (!streamPreviews.has(streamKey) && streamPreviews.size >= STREAM_PREVIEW_MAX_ENTRIES) {
      const oldestKey = streamPreviews.keys().next().value;
      if (oldestKey) streamPreviews.delete(oldestKey);
    }
    streamPreviews.set(streamKey, { data, contentType, updatedAt: Date.now() });
  };

  app.get('/channels/:channel_id/call', requireAuth, (ctx) => {
    const user = ctx.get('user')!;
    const channelId = parseChannelIdParam(ctx);
    return ctx.json(liveKitService.checkCallEligibility(user.id, channelId));
  });

  app.patch('/channels/:channel_id/call', requireAuth, async (ctx) => {
    const user = ctx.get('user')!;
    const channelId = parseChannelIdParam(ctx);
    const body = await parseOptionalJsonBody(ctx, CallUpdateBodySchema);
    liveKitService.updateCallRegion(user.id, channelId, body.region);
    return ctx.body(null, 204);
  });

  app.post('/channels/:channel_id/call/ring', requireAuth, async (ctx) => {
    const user = ctx.get('user')!;
    const channelId = parseChannelIdParam(ctx);
    const body = await parseOptionalJsonBody(ctx, CallRingBodySchema);
    liveKitService.ringCallRecipients(user.id, channelId, body.recipients);
    return ctx.body(null, 204);
  });

  app.post('/channels/:channel_id/call/stop-ringing', requireAuth, async (ctx) => {
    const user = ctx.get('user')!;
    const channelId = parseChannelIdParam(ctx);
    const body = await parseOptionalJsonBody(ctx, CallRingBodySchema);
    liveKitService.stopRingingCallRecipients(user.id, channelId, body.recipients);
    return ctx.body(null, 204);
  });

  app.post('/channels/:channel_id/call/end', requireAuth, (ctx) => {
    const user = ctx.get('user')!;
    const channelId = parseChannelIdParam(ctx);
    liveKitService.endCall(user.id, channelId);
    return ctx.body(null, 204);
  });

  app.get('/channels/:channel_id/rtc-regions', requireAuth, (ctx) => {
    const user = ctx.get('user')!;
    const channelId = parseChannelIdParam(ctx);
    return ctx.json(liveKitService.listRtcRegions(user.id, channelId));
  });

  app.post('/internal/livekit/webhook', async (ctx) => {
    const rawBody = await ctx.req.text();
    const authHeader = ctx.req.header('Authorization');
    const result = await liveKitService.handleWebhook(rawBody, authHeader);
    return ctx.json(result, 200);
  });

  app.get('/streams/:stream_key/preview', requireAuth, (ctx) => {
    const streamKey = ctx.req.param('stream_key');
    liveKitService.assertStreamAccess(ctx.get('user')!.id, streamKey, 'read');
    const entry = streamPreviews.get(streamKey);
    if (!entry) {
      return ctx.body(null, 404);
    }
    return new Response(entry.data.slice().buffer, {
      status: 200,
      headers: {
        'Content-Type': entry.contentType,
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'no-store, private',
        Pragma: 'no-cache',
      },
    });
  });

  app.post('/streams/:stream_key/preview/upload-url', requireAuth, async (ctx) => {
    const streamKey = ctx.req.param('stream_key');
    const body = await parseOptionalJsonBody(ctx, StreamPreviewUploadUrlBodySchema);
    liveKitService.assertStreamAccess(ctx.get('user')!.id, streamKey, 'write', body.channel_id);
    const contentType = body.content_type ?? 'image/jpeg';
    const proto = ctx.req.header('x-forwarded-proto')?.split(',')[0]?.trim() || new URL(ctx.req.url).protocol.replace(':', '');
    const host = ctx.req.header('x-forwarded-host')?.split(',')[0]?.trim() || ctx.req.header('host') || new URL(ctx.req.url).host;
    const origin = `${proto}://${host}`;
    const expiresIn = 300;
    const expiresAt = new Date(Date.now() + expiresIn * 1000).toISOString();
    return ctx.json({
      upload_url: `${origin}/v1/streams/${encodeURIComponent(streamKey)}/preview/upload`,
      method: 'PUT' as const,
      content_type: contentType,
      expires_at: expiresAt,
      expires_in: expiresIn,
      max_bytes: STREAM_PREVIEW_MAX_BYTES,
    });
  });

  app.put('/streams/:stream_key/preview/upload', requireAuth, async (ctx) => {
    const streamKey = ctx.req.param('stream_key');
    liveKitService.assertStreamAccess(ctx.get('user')!.id, streamKey, 'write');
    const contentType = ctx.req.header('content-type') || 'image/jpeg';
    const buf = new Uint8Array(await ctx.req.arrayBuffer());
    storePreview(streamKey, buf, contentType);
    return ctx.body(null, 204);
  });

  app.post('/streams/:stream_key/preview', requireAuth, async (ctx) => {
    const streamKey = ctx.req.param('stream_key');
    const body = await parseOptionalJsonBody(ctx, StreamPreviewUploadBodySchema);
    liveKitService.assertStreamAccess(ctx.get('user')!.id, streamKey, 'write', body.channel_id);
    const rawBase64 = body.thumbnail.replace(/^data:[^;]+;base64,/, '');
    const buf = new Uint8Array(Buffer.from(rawBase64, 'base64'));
    storePreview(streamKey, buf, body.content_type ?? 'image/jpeg');
    return ctx.body(null, 204);
  });

  app.delete('/streams/:stream_key/preview', requireAuth, (ctx) => {
    const streamKey = ctx.req.param('stream_key');
    liveKitService.assertStreamAccess(ctx.get('user')!.id, streamKey, 'write');
    streamPreviews.delete(streamKey);
    return ctx.body(null, 204);
  });

  app.patch('/streams/:stream_key/stream', requireAuth, async (ctx) => {
    liveKitService.assertStreamAccess(ctx.get('user')!.id, ctx.req.param('stream_key'), 'write');
    await parseOptionalJsonBody(ctx, StreamPatchSchema);
    return ctx.body(null, 204);
  });

  // Stage instances
  app.post('/stage-instances', requireAuth, async (ctx) => {
    const user = ctx.get('user')!;
    const body = await parseOptionalJsonBody(ctx, StageInstanceCreateSchema);
    return ctx.json(liveKitService.createStageInstance(user.id, body));
  });

  app.get('/stage-instances/:channel_id', requireAuth, (ctx) => {
    const user = ctx.get('user')!;
    const channelId = parseChannelIdParam(ctx);
    return ctx.json(liveKitService.getStageInstance(user.id, channelId));
  });

  app.patch('/stage-instances/:channel_id', requireAuth, async (ctx) => {
    const user = ctx.get('user')!;
    const channelId = parseChannelIdParam(ctx);
    const body = await parseOptionalJsonBody(ctx, StageInstancePatchSchema);
    return ctx.json(liveKitService.updateStageInstance(user.id, channelId, body));
  });

  app.delete('/stage-instances/:channel_id', requireAuth, (ctx) => {
    const user = ctx.get('user')!;
    const channelId = parseChannelIdParam(ctx);
    const disconnectAll = ctx.req.query('disconnect_all') === 'true';
    liveKitService.deleteStageInstance(user.id, channelId, disconnectAll);
    return ctx.body(null, 204);
  });

  // Register @me static voice-state routes before /:user_id
  app.get('/guilds/:guild_id/voice-states/@me', requireAuth, (ctx) => {
    const user = ctx.get('user')!;
    const guildId = ctx.req.param('guild_id');
    return ctx.json(liveKitService.getGuildVoiceState(user.id, guildId, '@me'));
  });

  app.patch('/guilds/:guild_id/voice-states/@me', requireAuth, async (ctx) => {
    const user = ctx.get('user')!;
    const guildId = ctx.req.param('guild_id');
    const body = await parseOptionalJsonBody(ctx, GuildVoiceStatePatchSchema);
    await liveKitService.updateGuildVoiceState(user.id, guildId, '@me', body);
    return ctx.body(null, 204);
  });

  app.get('/guilds/:guild_id/voice-states/:user_id', requireAuth, (ctx) => {
    const user = ctx.get('user')!;
    const paramsParsed = GuildVoiceStateParamsSchema.safeParse({
      guild_id: ctx.req.param('guild_id'),
      user_id: ctx.req.param('user_id'),
    });
    if (!paramsParsed.success) {
      throw ValidationError.fromZodError(paramsParsed.error);
    }
    return ctx.json(
      liveKitService.getGuildVoiceState(user.id, paramsParsed.data.guild_id, paramsParsed.data.user_id),
    );
  });

  app.patch('/guilds/:guild_id/voice-states/:user_id', requireAuth, async (ctx) => {
    const user = ctx.get('user')!;
    const paramsParsed = GuildVoiceStateParamsSchema.safeParse({
      guild_id: ctx.req.param('guild_id'),
      user_id: ctx.req.param('user_id'),
    });
    if (!paramsParsed.success) {
      throw ValidationError.fromZodError(paramsParsed.error);
    }
    const body = await parseOptionalJsonBody(ctx, GuildVoiceStatePatchSchema);
    await liveKitService.updateGuildVoiceState(user.id, paramsParsed.data.guild_id, paramsParsed.data.user_id, body);
    return ctx.body(null, 204);
  });
}
