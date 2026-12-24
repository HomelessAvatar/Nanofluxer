// SPDX-License-Identifier: AGPL-3.0-or-later

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { Hono } from 'hono';
import { z } from 'zod';
import { type AppEnv, requireAuth } from './AuthMiddleware';
import type { AuthService } from './AuthService';
import { getSignInUser, WebAuthnAssertionResponseSchema } from './MfaController';
import type { MfaService } from './MfaService';
import type { AppConfig } from '../config/Config';
import { APIErrorCodes } from '../core/Constants';
import { BadRequestError, ForbiddenError, NotFoundError, ValidationError } from '../core/Errors';
import type { EphemeralStore } from '../runtime/EphemeralStore';

export interface PasskeyBridgeControllerDeps {
  store: EphemeralStore;
  mfaService: MfaService;
  authService: AuthService;
  config: AppConfig;
}

interface PasskeyBridgeState {
  ceremonyId: string;
  mode: 'login' | 'sudo';
  purpose: string;
  runner: 'page' | 'native';
  ticket: string | null;
  userId: string | null;
  resolvedUserId: string | null;
  nonceHash: string;
  challenge: string | null;
  status: 'pending' | 'completed' | 'cancelled';
  completionCode: string | null;
}

const StartLoginBridgeSchema = z.object({
  purpose: z.string().min(1).max(64),
  runner: z.enum(['page', 'native']).optional(),
  ticket: z.string().min(1).max(256).optional(),
  nonce_hash: z.string().min(8).max(256),
});

const StartSudoBridgeSchema = z.object({
  runner: z.enum(['page', 'native']).optional(),
  nonce_hash: z.string().min(8).max(256),
});

const CompleteBridgeSchema = z.object({
  response: WebAuthnAssertionResponseSchema,
});

const RedeemBridgeSchema = z.object({
  nonce: z.string().min(1).max(512),
  completion_code: z.string().min(1).max(256),
});

function constantTimeEquals(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

function matchesNonceHash(nonce: string, expectedHash: string): boolean {
  const digest = createHash('sha256').update(nonce).digest();
  const hexLower = digest.toString('hex');
  const b64 = digest.toString('base64');
  const b64Url = digest.toString('base64url');
  return (
    constantTimeEquals(hexLower, expectedHash.toLowerCase()) ||
    constantTimeEquals(b64, expectedHash) ||
    constantTimeEquals(b64Url, expectedHash)
  );
}

async function parseJson<T extends z.ZodTypeAny>(textPromise: Promise<string>, schema: T): Promise<z.infer<T>> {
  const text = await textPromise;
  let raw: unknown;
  try {
    raw = text.trim() ? JSON.parse(text) : {};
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

const BRIDGE_TTL_MS = 5 * 60 * 1000;

/** Registers passkey-bridge cross-device/desktop WebAuthn ceremony endpoints. */
export function PasskeyBridgeController(app: Hono<AppEnv>, deps: PasskeyBridgeControllerDeps): void {
  const { store, mfaService, authService, config } = deps;
  const publicBase = config.server.publicUrl.replace(/\/+$/, '');

  app.post('/auth/passkey-bridge', async (ctx) => {
    authService.assertLocalSignInAllowed();
    const body = await parseJson(ctx.req.text(), StartLoginBridgeSchema);
    let ticketUserId: string | null = null;
    if (body.ticket) {
      const info = mfaService.peekMfaTicket(body.ticket);
      ticketUserId = info.userId;
    }

    const ceremonyId = randomBytes(16).toString('hex');
    const state: PasskeyBridgeState = {
      ceremonyId,
      mode: 'login',
      purpose: body.purpose,
      runner: body.runner ?? 'page',
      ticket: body.ticket ?? null,
      userId: ticketUserId,
      resolvedUserId: null,
      nonceHash: body.nonce_hash,
      challenge: null,
      status: 'pending',
      completionCode: null,
    };
    store.putFlowState(`passkey_bridge:${ceremonyId}`, state, BRIDGE_TTL_MS);

    return ctx.json({
      ceremony_id: ceremonyId,
      bridge_url: `${publicBase}/passkey-bridge/${ceremonyId}`,
    });
  });

  app.post('/users/@me/passkey-bridge', requireAuth, async (ctx) => {
    const user = ctx.get('user')!;
    const body = await parseJson(ctx.req.text(), StartSudoBridgeSchema);
    const ceremonyId = randomBytes(16).toString('hex');
    const state: PasskeyBridgeState = {
      ceremonyId,
      mode: 'sudo',
      purpose: 'sudo',
      runner: body.runner ?? 'page',
      ticket: null,
      userId: user.id,
      resolvedUserId: null,
      nonceHash: body.nonce_hash,
      challenge: null,
      status: 'pending',
      completionCode: null,
    };
    store.putFlowState(`passkey_bridge:${ceremonyId}`, state, BRIDGE_TTL_MS);

    return ctx.json({
      ceremony_id: ceremonyId,
      bridge_url: `${publicBase}/passkey-bridge/${ceremonyId}`,
    });
  });

  app.post('/auth/passkey-bridge/:ceremony_id/options', (ctx) => {
    const ceremonyId = ctx.req.param('ceremony_id');
    const state = store.getFlowState<PasskeyBridgeState>(`passkey_bridge:${ceremonyId}`);
    if (!state || state.status !== 'pending') {
      throw new NotFoundError({ message: 'Passkey bridge ceremony not found' });
    }
    const options = mfaService.getWebAuthnAuthenticationOptions({
      userId: state.userId ?? undefined,
      ticket: state.ticket ?? undefined,
    });
    store.putFlowState(
      `passkey_bridge:${ceremonyId}`,
      {
        ...state,
        challenge: options.challenge,
      },
      BRIDGE_TTL_MS,
    );
    return ctx.json({ options });
  });

  app.post('/auth/passkey-bridge/:ceremony_id/complete', async (ctx) => {
    const ceremonyId = ctx.req.param('ceremony_id');
    const state = store.getFlowState<PasskeyBridgeState>(`passkey_bridge:${ceremonyId}`);
    if (!state) {
      throw new NotFoundError({ message: 'Passkey bridge ceremony not found' });
    }
    if (state.status !== 'pending') {
      throw new BadRequestError({
        code: APIErrorCodes.INVALID_REQUEST,
        message: 'Passkey bridge ceremony is not active',
      });
    }

    const body = await parseJson(ctx.req.text(), CompleteBridgeSchema);
    if (!state.challenge) {
      throw new BadRequestError({
        code: APIErrorCodes.INVALID_REQUEST,
        message: 'Request authentication options before completing the ceremony',
      });
    }
    const { userId: resolvedUserId } = mfaService.verifyWebAuthnAuthentication({
      challenge: state.challenge,
      response: body.response,
      expectedUserId: state.userId ?? undefined,
      expectedTicket: state.ticket ?? undefined,
    });

    const completionCode = randomBytes(32).toString('base64url');
    store.putFlowState(
      `passkey_bridge:${ceremonyId}`,
      {
        ...state,
        status: 'completed',
        resolvedUserId,
        completionCode,
      },
      BRIDGE_TTL_MS,
    );

    return ctx.json({
      return_url: `${publicBase}/passkey-bridge/complete?ceremony_id=${encodeURIComponent(ceremonyId)}`,
      completion_code: completionCode,
    });
  });

  app.post('/auth/passkey-bridge/:ceremony_id/cancel', (ctx) => {
    const ceremonyId = ctx.req.param('ceremony_id');
    const state = store.getFlowState<PasskeyBridgeState>(`passkey_bridge:${ceremonyId}`);
    if (!state) {
      throw new NotFoundError({ message: 'Passkey bridge ceremony not found' });
    }
    store.putFlowState(
      `passkey_bridge:${ceremonyId}`,
      { ...state, status: 'cancelled' },
      BRIDGE_TTL_MS,
    );
    return ctx.json({ return_url: null, completion_code: null });
  });

  app.post('/auth/passkey-bridge/:ceremony_id/redeem', async (ctx) => {
    const ceremonyId = ctx.req.param('ceremony_id');
    const state = store.getFlowState<PasskeyBridgeState>(`passkey_bridge:${ceremonyId}`);
    if (!state || state.mode !== 'login') {
      throw new NotFoundError({ message: 'Passkey bridge ceremony not found' });
    }
    if (state.status === 'cancelled') {
      store.deleteFlowState(`passkey_bridge:${ceremonyId}`);
      return ctx.json({ status: 'cancelled' });
    }

    const body = await parseJson(ctx.req.text(), RedeemBridgeSchema);
    if (
      state.status !== 'completed' ||
      !state.completionCode ||
      !state.resolvedUserId ||
      !constantTimeEquals(state.completionCode, body.completion_code) ||
      !matchesNonceHash(body.nonce, state.nonceHash)
    ) {
      throw new BadRequestError({
        code: APIErrorCodes.INVALID_TOKEN,
        message: 'Invalid passkey bridge redeem credentials',
      });
    }

    store.deleteFlowState(`passkey_bridge:${ceremonyId}`);
    if (state.ticket) {
      try {
        mfaService.consumeMfaTicket(state.ticket);
      } catch {
        // Ticket may already be consumed or expired.
      }
    }

    const user = getSignInUser(authService, state.resolvedUserId);
    const sessionRes = authService.createSessionForUser(user, {
      userAgent: ctx.req.header('user-agent')?.trim() || null,
    });
    return ctx.json({
      status: 'completed',
      token: sessionRes.token,
      user_id: user.id,
      user: sessionRes.user,
    });
  });

  app.post('/users/@me/passkey-bridge/:ceremony_id/redeem', requireAuth, async (ctx) => {
    const user = ctx.get('user')!;
    const ceremonyId = ctx.req.param('ceremony_id');
    const state = store.getFlowState<PasskeyBridgeState>(`passkey_bridge:${ceremonyId}`);
    if (!state || state.mode !== 'sudo') {
      throw new NotFoundError({ message: 'Passkey bridge ceremony not found' });
    }
    if (state.userId !== user.id) {
      throw new ForbiddenError({
        code: APIErrorCodes.ACCESS_DENIED,
        message: 'Ceremony belongs to another user',
      });
    }
    if (state.status === 'cancelled') {
      store.deleteFlowState(`passkey_bridge:${ceremonyId}`);
      return ctx.json({ status: 'cancelled' });
    }

    const body = await parseJson(ctx.req.text(), RedeemBridgeSchema);
    if (
      state.status !== 'completed' ||
      !state.completionCode ||
      !constantTimeEquals(state.completionCode, body.completion_code) ||
      !matchesNonceHash(body.nonce, state.nonceHash)
    ) {
      throw new BadRequestError({
        code: APIErrorCodes.INVALID_TOKEN,
        message: 'Invalid passkey bridge redeem credentials',
      });
    }

    store.deleteFlowState(`passkey_bridge:${ceremonyId}`);
    return ctx.json({
      status: 'completed',
      sudo_token: mfaService.issueSudoToken(user.id),
    });
  });
}
