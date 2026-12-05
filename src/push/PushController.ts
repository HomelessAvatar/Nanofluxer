// SPDX-License-Identifier: AGPL-3.0-or-later

import type { Context, Hono } from 'hono';
import { z } from 'zod';
import { type AppEnv, requireAuth } from '../auth/AuthMiddleware';
import { APIErrorCodes } from '../core/Constants';
import { BadRequestError, ValidationError } from '../core/Errors';
import type { PushDispatcher } from './PushDispatcher';

const PlatformSchema = z.enum(['web', 'unifiedpush', 'fcm', 'apns']);

const PushKeysSchema = z.object({
  p256dh: z.string().min(1).optional(),
  auth: z.string().min(1).optional(),
});

const SubscribeBodySchema = z.object({
  platform: PlatformSchema.default('web'),
  endpoint: z.string().url().optional(),
  keys: PushKeysSchema.optional(),
  p256dh: z.string().min(1).optional(),
  auth: z.string().min(1).optional(),
  device_token: z.string().min(1).optional(),
  user_agent: z.string().max(512).optional(),
});

const RotateBodySchema = z.object({
  subscription_id: z.string().min(1).optional(),
  old_endpoint: z.string().url().optional(),
  platform: PlatformSchema.optional(),
  endpoint: z.string().url().optional(),
  keys: PushKeysSchema.optional(),
  p256dh: z.string().min(1).optional(),
  auth: z.string().min(1).optional(),
  device_token: z.string().min(1).optional(),
  user_agent: z.string().max(512).optional(),
});

export interface PushControllerDeps {
  pushDispatcher: PushDispatcher;
}

async function parseJsonBody<T extends z.ZodTypeAny>(
  ctx: Context<AppEnv>,
  schema: T,
): Promise<z.infer<T>> {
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

/** Registers `/users/@me/push/*` routes for Web Push, UnifiedPush/ntfy, and mobile push subscriptions. */
export function PushController(app: Hono<AppEnv>, deps: PushControllerDeps): void {
  const { pushDispatcher } = deps;

  app.post('/users/@me/push/subscribe', requireAuth, async (ctx) => {
    const user = ctx.get('user')!;
    const body = await parseJsonBody(ctx, SubscribeBodySchema);
    const subscription = pushDispatcher.subscribe(user.id, {
      ...body,
      user_agent: body.user_agent ?? ctx.req.header('User-Agent'),
    });
    return ctx.json(subscription, 201);
  });

  app.post('/users/@me/push/rotate', requireAuth, async (ctx) => {
    const user = ctx.get('user')!;
    const body = await parseJsonBody(ctx, RotateBodySchema);
    const subscription = pushDispatcher.rotate(user.id, {
      ...body,
      user_agent: body.user_agent ?? ctx.req.header('User-Agent'),
    });
    return ctx.json(subscription, 200);
  });

  app.get('/users/@me/push/subscriptions', requireAuth, (ctx) => {
    const user = ctx.get('user')!;
    return ctx.json(pushDispatcher.listSubscriptions(user.id));
  });

  app.delete('/users/@me/push/subscriptions/:subscription_id', requireAuth, (ctx) => {
    const user = ctx.get('user')!;
    const subscriptionId = ctx.req.param('subscription_id');
    pushDispatcher.deleteSubscription(user.id, subscriptionId);
    return ctx.body(null, 204);
  });
}
