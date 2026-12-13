// SPDX-License-Identifier: AGPL-3.0-or-later

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { Hono } from 'hono';
import { z } from 'zod';
import { type AppEnv, requireAuth } from './AuthMiddleware';
import type { AuthService } from './AuthService';
import type { MfaService } from './MfaService';
import type { AppConfig } from '../config/Config';
import { APIErrorCodes } from '../core/Constants';
import { BadRequestError, ForbiddenError, NotFoundError, ValidationError } from '../core/Errors';
import type { AppDatabase } from '../db/Database';
import type { EphemeralStore } from '../runtime/EphemeralStore';

export interface PasskeyBridgeControllerDeps {
  db: AppDatabase;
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
  challenge: string;
  optionsIssued: boolean;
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
  response: z.record(z.unknown()),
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
  const { db, store, mfaService, authService, config } = deps;
  const publicBase = config.server.publicUrl.replace(/\/+$/, '');

  app.post('/auth/passkey-bridge', async (ctx) => {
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
      challenge: randomBytes(32).toString('base64url'),
      optionsIssued: false,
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
      challenge: randomBytes(32).toString('base64url'),
      optionsIssued: false,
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
    if (!state || state.status === 'cancelled') {
      throw new NotFoundError({ message: 'Passkey bridge ceremony not found' });
    }
    const rpId = ctx.req.query('rp_id') || undefined;
    const options = mfaService.getWebAuthnAuthenticationOptions({
      userId: state.userId ?? undefined,
      rpId,
      ticket: state.ticket ?? undefined,
    });
    store.putFlowState(
      `passkey_bridge:${ceremonyId}`,
      {
        ...state,
        challenge: options.challenge,
        optionsIssued: true,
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
    const credentialId =
      typeof body.response.id === 'string'
        ? body.response.id
        : typeof body.response.rawId === 'string'
          ? body.response.rawId
          : '';
    if (!credentialId) {
      throw ValidationError.fromPath('response', APIErrorCodes.INVALID_FORM_BODY, 'WebAuthn credential ID is required');
    }

    let resolvedUserId: string;
    if (state.optionsIssued) {
      const verified = mfaService.verifyWebAuthnAuthentication({
        challenge: state.challenge,
        credentialId,
        expectedUserId: state.userId ?? undefined,
        expectedTicket: state.ticket ?? undefined,
      });
      resolvedUserId = verified.userId;
    } else {
      const row = db.sqlite
        .query('SELECT user_id FROM user_webauthn_credentials WHERE credential_id = ? OR id = ? LIMIT 1')
        .get(credentialId, credentialId) as { user_id: string } | null;
      if (!row) {
        throw new BadRequestError({
          code: APIErrorCodes.INVALID_FORM_BODY,
          message: 'Unknown WebAuthn credential',
        });
      }
      if (state.userId && row.user_id !== state.userId) {
        throw new BadRequestError({
          code: APIErrorCodes.INVALID_FORM_BODY,
          message: 'Credential does not belong to this account',
        });
      }
      resolvedUserId = row.user_id;
    }

    const completionCode = randomBytes(24).toString('hex');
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
    return ctx.body(null, 204);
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

    const user = authService.getUserById(state.resolvedUserId);
    if (!user) {
      throw new NotFoundError({ message: 'User not found' });
    }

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
    const sudoToken = `nfsudo_${randomBytes(24).toString('hex')}`;
    store.putFlowState(`sudo_token:${sudoToken}`, { userId: user.id }, BRIDGE_TTL_MS);
    return ctx.json({
      status: 'completed',
      sudo_token: sudoToken,
    });
  });
}
