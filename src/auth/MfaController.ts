// SPDX-License-Identifier: AGPL-3.0-or-later

import type { Context, Hono } from 'hono';
import { z } from 'zod';
import { APIErrorCodes } from '../core/Constants';
import { BadRequestError, ForbiddenError, ValidationError } from '../core/Errors';
import { type AppEnv, requireAuth } from './AuthMiddleware';
import { isLockedOut, type AuthService, type UserRecord } from './AuthService';
import type { MfaService, SudoProof } from './MfaService';

const MfaTotpLoginBodySchema = z.object({
  code: z.string().trim().min(1).max(32),
  ticket: z.string().trim().min(1).max(256),
});

const Base64UrlSchema = z.string().trim().min(1).max(16_384);

export const WebAuthnAssertionResponseSchema = z.object({
  id: z.string().trim().min(1).max(2048),
  response: z.object({
    clientDataJSON: Base64UrlSchema,
    authenticatorData: Base64UrlSchema,
    signature: Base64UrlSchema,
  }),
});

const WebAuthnAttestationResponseSchema = z.object({
  id: z.string().trim().min(1).max(2048),
  response: z.object({
    clientDataJSON: Base64UrlSchema,
    attestationObject: z.string().trim().min(1).max(65_536),
  }),
});

/** Optional identity proof fields shared by every sudo-protected endpoint. */
export const SudoProofSchema = z.object({
  password: z.string().min(1).max(256).optional(),
  mfa_method: z.enum(['totp', 'webauthn', 'email_code']).optional(),
  mfa_code: z.string().trim().min(1).max(32).optional(),
  email_code: z.string().trim().min(1).max(32).optional(),
  webauthn_response: WebAuthnAssertionResponseSchema.optional(),
  webauthn_challenge: z.string().trim().min(1).max(1024).optional(),
});

export const SUDO_MODE_HEADER = 'X-Fluxer-Sudo-Mode-JWT';

/** Runs the sudo check for the current user and hands a reusable token back in the response header. */
export async function enforceSudo(ctx: Context<AppEnv>, mfaService: MfaService, proof: SudoProof): Promise<void> {
  const token = await mfaService.requireSudo(ctx.get('user')!, proof, ctx.req.header(SUDO_MODE_HEADER));
  if (token) ctx.header(SUDO_MODE_HEADER, token);
}

const WebAuthnAuthenticateBodySchema = z.object({
  response: WebAuthnAssertionResponseSchema,
  challenge: z.string().trim().min(1).max(256),
});

const WebAuthnMfaOptionsBodySchema = z.object({
  ticket: z.string().trim().min(1).max(256),
});

const WebAuthnMfaLoginBodySchema = z.object({
  response: WebAuthnAssertionResponseSchema,
  challenge: z.string().trim().min(1).max(256),
  ticket: z.string().trim().min(1).max(256),
});

const BackupCodesPostBodySchema = z.object({
  regenerate: z.boolean().optional(),
});

const BackupCodesTicketSchema = z.object({
  ticket: z.string().trim().min(1).max(256),
});

const BackupCodesChallengeVerifySchema = z.object({
  ticket: z.string().trim().min(1).max(256),
  code: z.string().trim().min(1).max(32),
});

const BackupCodesChallengeRegenSchema = z.object({
  ticket: z.string().trim().min(1).max(256),
  verification_proof: z.string().trim().min(1).max(256),
});

const TotpEnableBodySchema = SudoProofSchema.extend({
  secret: z.string().trim().min(1).max(256).optional(),
  code: z.string().trim().min(1).max(32).optional(),
});

const TotpDisableBodySchema = z
  .object({
    code: z.string().trim().min(1).max(32).optional(),
    backup_code: z.string().trim().min(1).max(32).optional(),
  })
  .refine((v) => Boolean(v.code || v.backup_code), {
    message: 'TOTP or backup code is required',
    path: ['code'],
  });

const BackupCodeVerifyBodySchema = z.object({
  code: z.string().trim().min(1).max(32),
});

const WebAuthnCreateBodySchema = z.object({
  name: z.string().trim().min(1).max(100),
  challenge: z.string().trim().min(1).max(1024),
  response: WebAuthnAttestationResponseSchema,
});

const WebAuthnPatchBodySchema = z.object({
  name: z.string().trim().min(1).max(100),
});

const WebAuthnTwoFactorBodySchema = SudoProofSchema.extend({
  enabled: z.boolean(),
});

const SudoEmailCodeBodySchema = z.object({
  code: z.string().trim().min(1).max(32).optional(),
});

const DeleteAuthorizedIpsBodySchema = z.object({
  ip_address: z.string().trim().min(1).max(128).optional(),
});

async function parseJsonBody<T extends z.ZodTypeAny>(
  ctx: Context<AppEnv>,
  schema: T,
  options: { allowEmpty?: boolean } = {},
): Promise<z.infer<T>> {
  let raw: unknown;
  if (options.allowEmpty) {
    const text = await ctx.req.text();
    if (!text.trim()) {
      raw = {};
    } else {
      try {
        raw = JSON.parse(text);
      } catch {
        throw new BadRequestError({
          code: APIErrorCodes.INVALID_FORM_BODY,
          message: 'Invalid JSON request body',
        });
      }
    }
  } else {
    try {
      raw = await ctx.req.json();
    } catch {
      throw new BadRequestError({
        code: APIErrorCodes.INVALID_FORM_BODY,
        message: 'Invalid JSON request body',
      });
    }
  }

  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    throw ValidationError.fromZodError(parsed.error);
  }
  return parsed.data;
}

export interface MfaControllerDeps {
  mfaService: MfaService;
  authService: AuthService;
}

/** Loads the account behind a completed MFA or passkey ceremony, rejecting accounts that may not sign in. */
export function getSignInUser(authService: AuthService, userId: string): UserRecord {
  const user = authService.getUserById(userId);
  if (!user) {
    throw new BadRequestError({ code: APIErrorCodes.BAD_REQUEST, message: 'User not found' });
  }
  if (isLockedOut(user)) {
    throw new ForbiddenError({ code: APIErrorCodes.ACCESS_DENIED, message: 'Account is disabled' });
  }
  return user;
}

/** Registers local MFA (TOTP, backup codes, WebAuthn), MFA login, sudo methods, and authorized IP endpoints. */
export function MfaController(app: Hono<AppEnv>, deps: MfaControllerDeps): void {
  const { mfaService, authService } = deps;

  // MFA & Passkey Login completion endpoints
  app.post('/auth/login/mfa/totp', async (ctx) => {
    const body = await parseJsonBody(ctx, MfaTotpLoginBodySchema);
    const { userId, origin } = mfaService.peekMfaTicket(body.ticket);
    mfaService.verifyTotpOrBackupForUser(userId, body.code);
    mfaService.consumeMfaTicket(body.ticket);
    const user = getSignInUser(authService, userId);
    return ctx.json(authService.createSessionForUser(user, origin));
  });

  app.post('/auth/webauthn/authentication-options', (ctx) => {
    return ctx.json(mfaService.getWebAuthnAuthenticationOptions());
  });

  app.post('/auth/webauthn/authenticate', async (ctx) => {
    authService.assertLocalSignInAllowed();
    const body = await parseJsonBody(ctx, WebAuthnAuthenticateBodySchema);
    const { userId } = mfaService.verifyWebAuthnAuthentication({
      challenge: body.challenge,
      response: body.response,
    });
    const user = getSignInUser(authService, userId);
    return ctx.json(
      authService.createSessionForUser(user, {
        userAgent: ctx.req.header('user-agent')?.trim() || null,
      }),
    );
  });

  app.post('/auth/login/mfa/webauthn/authentication-options', async (ctx) => {
    const body = await parseJsonBody(ctx, WebAuthnMfaOptionsBodySchema);
    const { userId } = mfaService.peekMfaTicket(body.ticket);
    return ctx.json(mfaService.getWebAuthnAuthenticationOptions({ userId, ticket: body.ticket }));
  });

  app.post('/auth/login/mfa/webauthn', async (ctx) => {
    const body = await parseJsonBody(ctx, WebAuthnMfaLoginBodySchema);
    const { userId, origin } = mfaService.peekMfaTicket(body.ticket);
    mfaService.verifyWebAuthnAuthentication({
      challenge: body.challenge,
      response: body.response,
      expectedUserId: userId,
      expectedTicket: body.ticket,
    });
    mfaService.consumeMfaTicket(body.ticket);
    const user = getSignInUser(authService, userId);
    return ctx.json(authService.createSessionForUser(user, origin));
  });

  app.post('/users/@me/mfa/totp/enable', requireAuth, async (ctx) => {
    const user = ctx.get('user')!;
    const body = await parseJsonBody(ctx, TotpEnableBodySchema, { allowEmpty: true });
    // The first call only prepares a secret; the one carrying a code changes the account.
    if (body.code) await enforceSudo(ctx, mfaService, body);
    const result = mfaService.enableTotp(user, body);
    if ('backup_codes' in result) authService.emitUserUpdate(user.id);
    return ctx.json(result);
  });

  app.post('/users/@me/mfa/totp/disable', requireAuth, async (ctx) => {
    const user = ctx.get('user')!;
    const body = await parseJsonBody(ctx, TotpDisableBodySchema);
    mfaService.disableTotp(user.id, (body.code ?? body.backup_code)!);
    authService.emitUserUpdate(user.id);
    return ctx.body(null, 204);
  });

  app.get('/users/@me/mfa/backup-codes', requireAuth, (ctx) => {
    const user = ctx.get('user')!;
    return ctx.json(mfaService.getBackupCodes(user.id));
  });

  app.post('/users/@me/mfa/backup-codes', requireAuth, async (ctx) => {
    const user = ctx.get('user')!;
    const body = await parseJsonBody(ctx, BackupCodesPostBodySchema, { allowEmpty: true });
    return ctx.json(body.regenerate ? mfaService.regenerateBackupCodes(user.id) : mfaService.getBackupCodes(user.id));
  });

  app.post('/users/@me/mfa/backup-codes/challenge/resend', requireAuth, async (ctx) => {
    const user = ctx.get('user')!;
    await parseJsonBody(ctx, BackupCodesTicketSchema);
    await mfaService.resendBackupCodes(user);
    return ctx.body(null, 204);
  });

  app.post('/users/@me/mfa/backup-codes/challenge/verify', requireAuth, async (ctx) => {
    const user = ctx.get('user')!;
    const body = await parseJsonBody(ctx, BackupCodesChallengeVerifySchema);
    return ctx.json(mfaService.verifyBackupCodesChallenge(user.id, body.ticket, body.code));
  });

  app.post('/users/@me/mfa/backup-codes/challenge/regenerate', requireAuth, async (ctx) => {
    const user = ctx.get('user')!;
    const body = await parseJsonBody(ctx, BackupCodesChallengeRegenSchema);
    return ctx.json(mfaService.regenerateBackupCodesWithProof(user.id, body.ticket, body.verification_proof));
  });

  app.post('/users/@me/mfa/backup-codes/challenge', requireAuth, (ctx) => {
    const user = ctx.get('user')!;
    return ctx.json(mfaService.challengeBackupCodes(user.id));
  });

  app.post('/users/@me/mfa/backup-codes/regenerate', requireAuth, (ctx) => {
    const user = ctx.get('user')!;
    return ctx.json(mfaService.regenerateBackupCodes(user.id));
  });

  app.post('/users/@me/mfa/backup-codes/resend', requireAuth, async (ctx) => {
    const user = ctx.get('user')!;
    return ctx.json(await mfaService.resendBackupCodes(user));
  });

  app.post('/users/@me/mfa/backup-codes/verify', requireAuth, async (ctx) => {
    const user = ctx.get('user')!;
    const body = await parseJsonBody(ctx, BackupCodeVerifyBodySchema);
    return ctx.json(mfaService.verifyBackupCode(user.id, body.code));
  });

  app.get('/users/@me/mfa/webauthn/credentials', requireAuth, (ctx) => {
    const user = ctx.get('user')!;
    return ctx.json(mfaService.listWebAuthnCredentials(user.id));
  });

  app.post('/users/@me/mfa/webauthn/credentials/registration-options', requireAuth, async (ctx) => {
    const user = ctx.get('user')!;
    await enforceSudo(ctx, mfaService, await parseJsonBody(ctx, SudoProofSchema, { allowEmpty: true }));
    return ctx.json(mfaService.getWebAuthnRegistrationOptions(user));
  });

  app.post('/users/@me/mfa/webauthn/credentials', requireAuth, async (ctx) => {
    const user = ctx.get('user')!;
    const body = await parseJsonBody(ctx, WebAuthnCreateBodySchema);
    mfaService.createWebAuthnCredential(user.id, body);
    authService.emitUserUpdate(user.id);
    return ctx.body(null, 204);
  });

  app.patch('/users/@me/mfa/webauthn/credentials/:id', requireAuth, async (ctx) => {
    const user = ctx.get('user')!;
    const id = ctx.req.param('id');
    const body = await parseJsonBody(ctx, WebAuthnPatchBodySchema);
    mfaService.updateWebAuthnCredential(user.id, id, body.name);
    return ctx.body(null, 204);
  });

  app.delete('/users/@me/mfa/webauthn/credentials/:id', requireAuth, (ctx) => {
    const user = ctx.get('user')!;
    const id = ctx.req.param('id');
    mfaService.deleteWebAuthnCredential(user.id, id);
    authService.emitUserUpdate(user.id);
    return ctx.body(null, 204);
  });

  app.put('/users/@me/mfa/webauthn/two-factor', requireAuth, async (ctx) => {
    const user = ctx.get('user')!;
    const body = await parseJsonBody(ctx, WebAuthnTwoFactorBodySchema);
    if (body.enabled) {
      // Turning it on must prove the passkey works, otherwise a broken one would lock the account out.
      if (mfaService.listWebAuthnCredentials(user.id).length === 0) {
        throw new BadRequestError({ code: 'NO_PASSKEYS_REGISTERED', message: 'No passkeys are registered' });
      }
      if (!body.webauthn_response || !body.webauthn_challenge) {
        throw new BadRequestError({
          code: 'PASSKEY_CONFIRMATION_REQUIRED',
          message: 'Confirm with a passkey to enable it as a second factor',
        });
      }
      mfaService.verifyWebAuthnAuthentication({
        challenge: body.webauthn_challenge,
        response: body.webauthn_response,
        expectedUserId: user.id,
      });
    } else {
      await enforceSudo(ctx, mfaService, body);
    }
    const backupCodes = mfaService.setWebAuthnTwoFactor(user.id, body.enabled);
    authService.emitUserUpdate(user.id);
    return ctx.json({ user: authService.toPrivateUser(user), backup_codes: backupCodes });
  });

  app.get('/users/@me/sudo/mfa-methods', requireAuth, (ctx) => {
    const user = ctx.get('user')!;
    return ctx.json(mfaService.getSudoMfaMethods(user));
  });

  app.post('/users/@me/sudo/webauthn/authentication-options', requireAuth, (ctx) => {
    const user = ctx.get('user')!;
    return ctx.json(mfaService.getWebAuthnAuthenticationOptions({ userId: user.id }));
  });

  app.post('/users/@me/sudo/email-code', requireAuth, async (ctx) => {
    const user = ctx.get('user')!;
    const body = await parseJsonBody(ctx, SudoEmailCodeBodySchema, { allowEmpty: true });
    return ctx.json(await mfaService.handleSudoEmailCode(user, body.code));
  });

  app.get('/users/@me/authorized-ips', requireAuth, (ctx) => {
    const user = ctx.get('user')!;
    return ctx.json(mfaService.listAuthorizedIps(user.id));
  });

  app.delete('/users/@me/authorized-ips', requireAuth, async (ctx) => {
    const user = ctx.get('user')!;
    const currentSession = ctx.get('authSession');
    const body = await parseJsonBody(ctx, DeleteAuthorizedIpsBodySchema, { allowEmpty: true });
    const ipAddress = body.ip_address ?? ctx.req.query('ip_address') ?? undefined;
    mfaService.clearAuthorizedIps(user.id, {
      currentSessionId: currentSession?.id,
      ipAddress,
    });
    return ctx.body(null, 204);
  });
}
