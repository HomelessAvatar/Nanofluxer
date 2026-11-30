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
}
