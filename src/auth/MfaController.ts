// SPDX-License-Identifier: AGPL-3.0-or-later

import type { Context, Hono } from 'hono';
import { z } from 'zod';
import { APIErrorCodes } from '../core/Constants';
import { BadRequestError, ValidationError } from '../core/Errors';
import { type AppEnv, requireAuth } from './AuthMiddleware';
import type { AuthService } from './AuthService';
import type { MfaService } from './MfaService';

const MfaTotpLoginBodySchema = z.object({
  code: z.string().trim().min(1).max(32),
  ticket: z.string().trim().min(1).max(256),
});

const WebAuthnAssertionResponseSchema = z.object({
  id: z.string().trim().min(1).max(512).optional(),
  rawId: z.string().trim().min(1).max(512).optional(),
});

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

const TotpEnableBodySchema = z.object({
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

const WebAuthnCreateBodySchema = z
  .object({
    name: z.string().trim().min(1).max(64),
    credential_id: z.string().trim().min(1).max(512).optional(),
    public_key: z.string().max(4096).optional(),
    credential: z
      .object({
        id: z.string().trim().min(1).max(512).optional(),
        rawId: z.string().trim().min(1).max(512).optional(),
        response: z
          .object({
            publicKey: z.string().max(4096).optional(),
            attestationObject: z.string().max(4096).optional(),
          })
          .optional(),
      })
      .optional(),
  })
  .refine((v) => Boolean(v.credential_id || v.credential?.id || v.credential?.rawId), {
    message: 'credential_id is required',
    path: ['credential_id'],
  });

const WebAuthnPatchBodySchema = z.object({
  name: z.string().trim().min(1).max(64),
});

const WebAuthnTwoFactorBodySchema = z.object({
  credential_id: z.string().trim().min(1).max(512).optional(),
  id: z.string().trim().min(1).max(512).optional(),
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

/** Registers local MFA (TOTP, backup codes, WebAuthn), MFA login, sudo methods, and authorized IP endpoints. */
export function MfaController(app: Hono<AppEnv>, deps: MfaControllerDeps): void {
  const { mfaService, authService } = deps;

  // MFA & Passkey Login completion endpoints
  app.post('/auth/login/mfa/totp', async (ctx) => {
    const body = await parseJsonBody(ctx, MfaTotpLoginBodySchema);
    const { userId, origin } = mfaService.peekMfaTicket(body.ticket);
    mfaService.verifyTotpOrBackupForUser(userId, body.code);
    mfaService.consumeMfaTicket(body.ticket);
    const user = authService.getUserById(userId);
    if (!user) {
      throw new BadRequestError({ code: APIErrorCodes.BAD_REQUEST, message: 'User not found' });
    }
    return ctx.json(authService.createSessionForUser(user, origin));
  });

  app.post('/auth/webauthn/authentication-options', (ctx) => {
    const rpId = ctx.req.query('rp_id') || undefined;
    return ctx.json(mfaService.getWebAuthnAuthenticationOptions({ rpId }));
  });

  app.post('/auth/webauthn/authenticate', async (ctx) => {
    const body = await parseJsonBody(ctx, WebAuthnAuthenticateBodySchema);
    const credentialId = body.response.id ?? body.response.rawId;
    if (!credentialId) {
      throw ValidationError.fromPath('response', APIErrorCodes.INVALID_FORM_BODY, 'Credential ID is required');
    }
    const { userId } = mfaService.verifyWebAuthnAuthentication({
      challenge: body.challenge,
      credentialId,
    });
    const user = authService.getUserById(userId);
    if (!user) {
      throw new BadRequestError({ code: APIErrorCodes.BAD_REQUEST, message: 'User not found' });
    }
    return ctx.json(
      authService.createSessionForUser(user, {
        userAgent: ctx.req.header('user-agent')?.trim() || null,
      }),
    );
  });

  app.post('/auth/login/mfa/webauthn/authentication-options', async (ctx) => {
    const body = await parseJsonBody(ctx, WebAuthnMfaOptionsBodySchema);
    const rpId = ctx.req.query('rp_id') || undefined;
    const { userId } = mfaService.peekMfaTicket(body.ticket);
    return ctx.json(mfaService.getWebAuthnAuthenticationOptions({ userId, rpId, ticket: body.ticket }));
  });

  app.post('/auth/login/mfa/webauthn', async (ctx) => {
    const body = await parseJsonBody(ctx, WebAuthnMfaLoginBodySchema);
    const credentialId = body.response.id ?? body.response.rawId;
    if (!credentialId) {
      throw ValidationError.fromPath('response', APIErrorCodes.INVALID_FORM_BODY, 'Credential ID is required');
    }
    const { userId, origin } = mfaService.peekMfaTicket(body.ticket);
    mfaService.verifyWebAuthnAuthentication({
      challenge: body.challenge,
      credentialId,
      expectedUserId: userId,
      expectedTicket: body.ticket,
    });
    mfaService.consumeMfaTicket(body.ticket);
    const user = authService.getUserById(userId);
    if (!user) {
      throw new BadRequestError({ code: APIErrorCodes.BAD_REQUEST, message: 'User not found' });
    }
    return ctx.json(authService.createSessionForUser(user, origin));
  });

  app.post('/users/@me/mfa/totp/enable', requireAuth, async (ctx) => {
    const user = ctx.get('user')!;
    const body = await parseJsonBody(ctx, TotpEnableBodySchema, { allowEmpty: true });
    return ctx.json(mfaService.enableTotp(user, body));
  });

  app.post('/users/@me/mfa/totp/disable', requireAuth, async (ctx) => {
    const user = ctx.get('user')!;
    const body = await parseJsonBody(ctx, TotpDisableBodySchema);
    mfaService.disableTotp(user.id, (body.code ?? body.backup_code)!);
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

  app.post('/users/@me/mfa/webauthn/credentials/registration-options', requireAuth, (ctx) => {
    const user = ctx.get('user')!;
    return ctx.json(mfaService.getWebAuthnRegistrationOptions(user));
  });

  app.post('/users/@me/mfa/webauthn/credentials', requireAuth, async (ctx) => {
    const user = ctx.get('user')!;
    const body = await parseJsonBody(ctx, WebAuthnCreateBodySchema);
    const credentialId = (body.credential_id ?? body.credential?.id ?? body.credential?.rawId)!;
    const publicKey =
      body.public_key ?? body.credential?.response?.publicKey ?? body.credential?.response?.attestationObject ?? '';
    const created = mfaService.createWebAuthnCredential(user.id, {
      name: body.name,
      credential_id: credentialId,
      public_key: publicKey,
    });
    return ctx.json(created, 201);
  });

  app.patch('/users/@me/mfa/webauthn/credentials/:id', requireAuth, async (ctx) => {
    const user = ctx.get('user')!;
    const id = ctx.req.param('id');
    const body = await parseJsonBody(ctx, WebAuthnPatchBodySchema);
    return ctx.json(mfaService.updateWebAuthnCredential(user.id, id, body.name));
  });

  app.delete('/users/@me/mfa/webauthn/credentials/:id', requireAuth, (ctx) => {
    const user = ctx.get('user')!;
    const id = ctx.req.param('id');
    mfaService.deleteWebAuthnCredential(user.id, id);
    return ctx.body(null, 204);
  });

  app.post('/users/@me/mfa/webauthn/two-factor', requireAuth, async (ctx) => {
    const user = ctx.get('user')!;
    const body = await parseJsonBody(ctx, WebAuthnTwoFactorBodySchema, { allowEmpty: true });
    return ctx.json(mfaService.handleWebAuthnTwoFactor(user.id, body));
  });

  app.put('/users/@me/mfa/webauthn/two-factor', requireAuth, async (ctx) => {
    const user = ctx.get('user')!;
    const body = await parseJsonBody(ctx, WebAuthnTwoFactorBodySchema, { allowEmpty: true });
    return ctx.json(mfaService.handleWebAuthnTwoFactor(user.id, body));
  });

  app.get('/users/@me/sudo/mfa-methods', requireAuth, (ctx) => {
    const user = ctx.get('user')!;
    return ctx.json(mfaService.getSudoMfaMethods(user));
  });

  app.post('/users/@me/sudo/webauthn/authentication-options', requireAuth, (ctx) => {
    const user = ctx.get('user')!;
    const rpId = ctx.req.query('rp_id') || undefined;
    return ctx.json(mfaService.getWebAuthnAuthenticationOptions({ userId: user.id, rpId }));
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
