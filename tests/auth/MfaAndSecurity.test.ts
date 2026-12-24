// SPDX-License-Identifier: AGPL-3.0-or-later

import { afterEach, describe, expect, test } from 'bun:test';
import { createHttpApp } from '../../src/app';
import { computeTotpCode, verifyTotpCode } from '../../src/auth/MfaService';
import { loadConfig, type ConfigOverrides } from '../../src/config/Config';
import { SnowflakeGenerator } from '../../src/core/Snowflake';
import { FakeAuthenticator, registerPasskey } from '../helpers/webauthn';
import { openDatabase, type AppDatabase } from '../../src/db/Database';
import type { EmailDriver, EmailMessage } from '../../src/email/EmailDriver';
import { EphemeralStore } from '../../src/runtime/EphemeralStore';

class MemoryEmailDriver implements EmailDriver {
  readonly kind = 'resend' as const;
  readonly sent: EmailMessage[] = [];

  async send(msg: EmailMessage): Promise<void> {
    this.sent.push(msg);
  }
}

interface TestHarness {
  db: AppDatabase;
  store: EphemeralStore;
  email: MemoryEmailDriver;
  app: ReturnType<typeof createHttpApp>;
}

const harnesses: TestHarness[] = [];

function createHarness(overrides: ConfigOverrides = {}): TestHarness {
  const config = loadConfig({
    server: { publicUrl: 'https://chat.example.com', trustProxy: true },
    email: { driver: 'resend', from: 'noreply@example.com', resendApiKey: 'test-key' },
    ...overrides,
  });
  const db = openDatabase(':memory:');
  const snowflakes = new SnowflakeGenerator({ workerId: 1 });
  const store = new EphemeralStore({ cleanupIntervalMs: 0 });
  const email = new MemoryEmailDriver();
  const app = createHttpApp({
    config,
    db,
    snowflakes,
    store,
    emailDriver: email,
  });
  const harness = { db, store, email, app };
  harnesses.push(harness);
  return harness;
}

async function registerAndGetToken(
  app: ReturnType<typeof createHttpApp>,
  username = 'alice',
  email = 'alice@example.com',
  ip = '203.0.113.10',
): Promise<{ token: string; userId: string }> {
  const res = await app.request('/v1/auth/register', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Forwarded-For': ip,
    },
    body: JSON.stringify({
      username,
      email,
      password: 'Password123!',
    }),
  });
  expect(res.status).toBe(200);
  const body = (await res.json()) as { token: string; user_id: string };
  return { token: body.token, userId: body.user_id };
}

afterEach(() => {
  while (harnesses.length > 0) {
    const h = harnesses.pop()!;
    h.store.dispose();
    h.db.close();
  }
});

describe('RFC 6238 TOTP', () => {
  test('matches RFC 6238 SHA-1 test vector and enforces +/- 1 step window', () => {
    // ASCII "12345678901234567890" in Base32
    const secret = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
    // At t = 59s, RFC 6238 SHA1 8-digit is 94287082 -> 6-digit is 287082
    expect(computeTotpCode(secret, 59_000)).toBe('287082');

    // Within +/- 1 step (30s): at t = 89s (step 2), code from step 1 (t = 59s) is still valid
    expect(verifyTotpCode(secret, '287082', { timestampMs: 89_000 })).toBe(true);
    // At t = 120s (step 4), step 1 is outside +/- 1 step window
    expect(verifyTotpCode(secret, '287082', { timestampMs: 120_000 })).toBe(false);
  });
});

describe('MFA & Security Endpoints', () => {
  test('requires authentication on all MFA endpoints', async () => {
    const { app } = createHarness();
    const res = await app.request('/v1/users/@me/mfa/backup-codes');
    expect(res.status).toBe(401);
  });

  test('TOTP setup, enable with RFC 6238 code, and disable with TOTP or backup code', async () => {
    const { app, db } = createHarness();
    const { token, userId } = await registerAndGetToken(app);

    // 1. Initiate TOTP setup (no code -> generates secret & otpauth_uri)
    const initRes = await app.request('/v1/users/@me/mfa/totp/enable', {
      method: 'POST',
      headers: {
        Authorization: token,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({}),
    });
    expect(initRes.status).toBe(200);
    const initBody = (await initRes.json()) as { secret: string; otpauth_uri: string };
    expect(initBody.secret).toMatch(/^[A-Z2-7]{32}$/);
    expect(initBody.otpauth_uri).toContain(`secret=${initBody.secret}`);
    expect(initBody.otpauth_uri).toContain('otpauth://totp/');

    // 2. Reject invalid code
    const badRes = await app.request('/v1/users/@me/mfa/totp/enable', {
      method: 'POST',
      headers: {
        Authorization: token,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ secret: initBody.secret, code: '000000', password: 'Password123!' }),
    });
    expect(badRes.status).toBe(400);

    // 3. Verify valid code -> enables totp_enabled = 1 and returns 8 backup codes
    const validCode = computeTotpCode(initBody.secret);
    const enableRes = await app.request('/v1/users/@me/mfa/totp/enable', {
      method: 'POST',
      headers: {
        Authorization: token,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ secret: initBody.secret, code: validCode, password: 'Password123!' }),
    });
    expect(enableRes.status).toBe(200);
    const enableBody = (await enableRes.json()) as { backup_codes: Array<{ code: string; consumed: boolean }> };
    expect(enableBody.backup_codes).toHaveLength(8);
    expect(enableBody.backup_codes.every((c) => !c.consumed)).toBe(true);

    const row = db.sqlite.query('SELECT totp_enabled, totp_secret FROM user_mfa WHERE user_id = ?').get(userId) as {
      totp_enabled: number;
      totp_secret: string | null;
    };
    expect(row.totp_enabled).toBe(1);
    expect(row.totp_secret).toBe(initBody.secret);

    // 4. Disable TOTP with valid code (using root route too)
    const disableRes = await app.request('/users/@me/mfa/totp/disable', {
      method: 'POST',
      headers: {
        Authorization: token,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ code: computeTotpCode(initBody.secret) }),
    });
    expect(disableRes.status).toBe(204);

    const disabledRow = db.sqlite
      .query('SELECT totp_enabled, totp_secret FROM user_mfa WHERE user_id = ?')
      .get(userId) as { totp_enabled: number; totp_secret: string | null };
    expect(disabledRow.totp_enabled).toBe(0);
    expect(disabledRow.totp_secret).toBeNull();
  });

  test('backup codes get, challenge, regenerate, resend, and single-use verify', async () => {
    const { app, email } = createHarness();
    const { token } = await registerAndGetToken(app);

    const regenRes = await app.request('/v1/users/@me/mfa/backup-codes/regenerate', {
      method: 'POST',
      headers: { Authorization: token },
    });
    expect(regenRes.status).toBe(200);
    const regenBody = (await regenRes.json()) as { backup_codes: Array<{ code: string; consumed: boolean }> };
    expect(regenBody.backup_codes).toHaveLength(8);

    const getRes = await app.request('/v1/users/@me/mfa/backup-codes', {
      headers: { Authorization: token },
    });
    expect(getRes.status).toBe(200);
    const getBody = (await getRes.json()) as { backup_codes: Array<{ code: string; consumed: boolean }> };
    expect(getBody.backup_codes).toEqual(regenBody.backup_codes);

    const challengeRes = await app.request('/v1/users/@me/mfa/backup-codes/challenge', {
      method: 'POST',
      headers: { Authorization: token },
    });
    expect(challengeRes.status).toBe(200);

    const resendRes = await app.request('/v1/users/@me/mfa/backup-codes/resend', {
      method: 'POST',
      headers: { Authorization: token },
    });
    expect(resendRes.status).toBe(200);
    expect(email.sent.some((m) => m.subject.includes('backup codes'))).toBe(true);

    const targetCode = regenBody.backup_codes[0]!.code;
    const verifyRes = await app.request('/v1/users/@me/mfa/backup-codes/verify', {
      method: 'POST',
      headers: {
        Authorization: token,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ code: targetCode }),
    });
    expect(verifyRes.status).toBe(200);
    expect(await verifyRes.json()).toEqual({ verified: true });

    // Reusing consumed backup code fails
    const reuseRes = await app.request('/v1/users/@me/mfa/backup-codes/verify', {
      method: 'POST',
      headers: {
        Authorization: token,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ code: targetCode }),
    });
    expect(reuseRes.status).toBe(400);
  });

  test('WebAuthn registration options, credential CRUD, and two-factor toggle', async () => {
    const { app } = createHarness();
    const { token } = await registerAndGetToken(app);

    const optsRes = await app.request('/v1/users/@me/mfa/webauthn/credentials/registration-options', {
      method: 'POST',
      headers: { Authorization: token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: 'Password123!' }),
    });
    expect(optsRes.status).toBe(200);
    const opts = (await optsRes.json()) as {
      challenge: string;
      rp: { id: string; name: string };
      excludeCredentials: unknown[];
    };
    expect(opts.challenge.length).toBeGreaterThan(10);
    expect(opts.rp.id).toBe('chat.example.com');
    expect(opts.excludeCredentials).toEqual([]);

    const passkey = new FakeAuthenticator();
    expect((await registerPasskey(app, token, passkey, 'YubiKey 5')).status).toBe(204);

    const listRes = await app.request('/v1/users/@me/mfa/webauthn/credentials', {
      headers: { Authorization: token },
    });
    expect(listRes.status).toBe(200);
    const list = (await listRes.json()) as Array<Record<string, unknown>>;
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({
      name: 'YubiKey 5',
      credential_id: passkey.credentialId,
      last_used_at: null,
      rp_id: 'chat.example.com',
    });
    const created = list[0] as { id: string };

    const headers = { Authorization: token, 'Content-Type': 'application/json' };
    const setTwoFactor = (body: Record<string, unknown>) =>
      app.request('/v1/users/@me/mfa/webauthn/two-factor', {
        method: 'PUT',
        headers,
        body: JSON.stringify(body),
      });

    // Turning it on needs a signed passkey check
    const unconfirmed = await setTwoFactor({ enabled: true });
    expect(unconfirmed.status).toBe(400);
    expect(((await unconfirmed.json()) as { code: string }).code).toBe('PASSKEY_CONFIRMATION_REQUIRED');

    const sudoOptions = async () =>
      (await (
        await app.request('/v1/users/@me/sudo/webauthn/authentication-options', { method: 'POST', headers })
      ).json()) as { challenge: string };
    const { challenge } = await sudoOptions();
    const enabled = await setTwoFactor({
      enabled: true,
      mfa_method: 'webauthn',
      webauthn_challenge: challenge,
      webauthn_response: passkey.assert(challenge),
    });
    expect(enabled.status).toBe(200);
    const enabledBody = (await enabled.json()) as {
      user: { mfa_enabled: boolean; authenticator_types: number[] };
      backup_codes: unknown[];
    };
    expect(enabledBody.user).toMatchObject({ mfa_enabled: true, authenticator_types: [2] });
    expect(enabledBody.backup_codes.length).toBeGreaterThan(0);

    // Turning it off needs sudo mode
    const noProof = await setTwoFactor({ enabled: false });
    expect(noProof.status).toBe(403);
    expect(await noProof.json()).toMatchObject({ code: 'SUDO_MODE_REQUIRED', has_mfa: true });

    const patchRes = await app.request(`/v1/users/@me/mfa/webauthn/credentials/${created.id}`, {
      method: 'PATCH',
      headers,
      body: JSON.stringify({ name: 'Primary YubiKey' }),
    });
    expect(patchRes.status).toBe(204);

    const delRes = await app.request(`/v1/users/@me/mfa/webauthn/credentials/${created.id}`, {
      method: 'DELETE',
      headers: { Authorization: token },
    });
    expect(delRes.status).toBe(204);

    const me = (await (await app.request('/v1/users/@me', { headers })).json()) as { mfa_enabled: boolean };
    expect(me.mfa_enabled).toBe(false);

    const afterDelList = (await (
      await app.request('/v1/users/@me/mfa/webauthn/credentials', {
        headers: { Authorization: token },
      })
    ).json()) as unknown[];
    expect(afterDelList).toHaveLength(0);
  });

  test('sudo email-code issues and verifies a short-lived code via EphemeralStore', async () => {
    const { app, email } = createHarness();
    const { token } = await registerAndGetToken(app);

    const issueRes = await app.request('/v1/users/@me/sudo/email-code', {
      method: 'POST',
      headers: { Authorization: token },
    });
    expect(issueRes.status).toBe(200);
    expect(await issueRes.json()).toMatchObject({ sent: true, expires_in: 300 });

    const sudoEmail = email.sent.find((m) => m.subject.includes('verification code'));
    expect(sudoEmail).toBeDefined();
    const match = sudoEmail!.text.match(/\b(\d{6})\b/);
    expect(match).not.toBeNull();
    const code = match![1]!;

    const badVerify = await app.request('/v1/users/@me/sudo/email-code', {
      method: 'POST',
      headers: {
        Authorization: token,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ code: '000000' }),
    });
    expect(badVerify.status).toBe(400);

    const goodVerify = await app.request('/v1/users/@me/sudo/email-code', {
      method: 'POST',
      headers: {
        Authorization: token,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ code }),
    });
    expect(goodVerify.status).toBe(200);
    expect(await goodVerify.json()).toEqual({ verified: true });

    // Single-use: second verify fails
    const replayVerify = await app.request('/v1/users/@me/sudo/email-code', {
      method: 'POST',
      headers: {
        Authorization: token,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ code }),
    });
    expect(replayVerify.status).toBe(400);
  });

  test('authorized-ips lists distinct session IPs and revokes other sessions on DELETE', async () => {
    const { app } = createHarness();
    const { token: session1Token } = await registerAndGetToken(app, 'bob', 'bob@example.com', '198.51.100.1');

    // Log in from a second IP
    const login2Res = await app.request('/v1/auth/login', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Forwarded-For': '198.51.100.2',
      },
      body: JSON.stringify({ email: 'bob@example.com', password: 'Password123!' }),
    });
    expect(login2Res.status).toBe(200);
    const { token: session2Token } = (await login2Res.json()) as { token: string };

    const listRes = await app.request('/v1/users/@me/authorized-ips', {
      headers: { Authorization: session1Token },
    });
    expect(listRes.status).toBe(200);
    const listBody = (await listRes.json()) as { authorized_ips: Array<{ ip_address: string; last_used_at: string }> };
    const ips = listBody.authorized_ips.map((entry) => entry.ip_address);
    expect(ips).toContain('198.51.100.1');
    expect(ips).toContain('198.51.100.2');

    // Clear other sessions from session1
    const delRes = await app.request('/v1/users/@me/authorized-ips', {
      method: 'DELETE',
      headers: { Authorization: session1Token },
    });
    expect(delRes.status).toBe(204);

    // session1 still works, session2 is revoked
    const me1 = await app.request('/v1/users/@me', { headers: { Authorization: session1Token } });
    expect(me1.status).toBe(200);
    const me2 = await app.request('/v1/users/@me', { headers: { Authorization: session2Token } });
    expect(me2.status).toBe(401);
  });
});
