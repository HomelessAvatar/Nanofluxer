// SPDX-License-Identifier: AGPL-3.0-or-later

import { createHash } from 'node:crypto';
import { afterEach, describe, expect, test } from 'bun:test';
import { createHttpApp } from '../../src/app';
import { computeTotpCode } from '../../src/auth/MfaService';
import { loadConfig, type ConfigOverrides } from '../../src/config/Config';
import { SnowflakeGenerator } from '../../src/core/Snowflake';
import { openDatabase, type AppDatabase } from '../../src/db/Database';
import type { EmailDriver, EmailMessage } from '../../src/email/EmailDriver';
import { EphemeralStore } from '../../src/runtime/EphemeralStore';
import { FakeAuthenticator, registerPasskey } from '../helpers/webauthn';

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

async function registerUser(
  app: TestHarness['app'],
  email: string,
  username: string,
  password = 'StrongPassword123!',
): Promise<{ token: string; user_id: string }> {
  const res = await app.request('/v1/auth/register', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      email,
      username,
      password,
      date_of_birth: '1999-01-01',
      consent: true,
    }),
  });
  expect(res.status).toBe(200);
  return (await res.json()) as { token: string; user_id: string };
}

afterEach(() => {
  while (harnesses.length > 0) {
    const h = harnesses.pop()!;
    h.store.dispose();
    h.db.close();
  }
});

describe('MFA Login, Sudo Methods, Backup Challenges, Notes & Passkey Bridge', () => {
  test('enables TOTP, returns MFA ticket on login, completes via TOTP/backup code, and executes backup-code challenges', async () => {
    const { app } = createHarness();
    const reg = await registerUser(app, 'mfa@example.com', 'mfauser');

    // Setup and enable TOTP
    const setupRes = await app.request('/v1/users/@me/mfa/totp/enable', {
      method: 'POST',
      headers: { Authorization: reg.token, 'Content-Type': 'application/json' },
      body: '{}',
    });
    expect(setupRes.status).toBe(200);
    const setupJson = (await setupRes.json()) as { secret: string };

    const code = computeTotpCode(setupJson.secret);
    const confirmRes = await app.request('/v1/users/@me/mfa/totp/enable', {
      method: 'POST',
      headers: { Authorization: reg.token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ code, password: 'StrongPassword123!' }),
    });
    expect(confirmRes.status).toBe(200);
    const enabledJson = (await confirmRes.json()) as { backup_codes: Array<{ code: string; consumed: boolean }> };
    expect(enabledJson.backup_codes.length).toBeGreaterThan(0);

    // Login returns MFA ticket instead of immediate token
    const loginRes = await app.request('/v1/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'mfa@example.com', password: 'StrongPassword123!' }),
    });
    expect(loginRes.status).toBe(200);
    const mfaChallenge = (await loginRes.json()) as { mfa: boolean; ticket: string; totp: boolean };
    expect(mfaChallenge.mfa).toBe(true);
    expect(mfaChallenge.totp).toBe(true);
    expect(typeof mfaChallenge.ticket).toBe('string');

    // Complete MFA login with TOTP code
    const completeRes = await app.request('/v1/auth/login/mfa/totp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        ticket: mfaChallenge.ticket,
        code: computeTotpCode(setupJson.secret),
      }),
    });
    expect(completeRes.status).toBe(200);
    const loggedIn = (await completeRes.json()) as { token: string; user_id: string };
    expect(loggedIn.user_id).toBe(reg.user_id);
    expect(loggedIn.token.startsWith('flx_')).toBe(true);

    // POST /users/@me/mfa/backup-codes & challenge flow
    const backupPost = await app.request('/v1/users/@me/mfa/backup-codes', {
      method: 'POST',
      headers: { Authorization: reg.token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ regenerate: false }),
    });
    expect(backupPost.status).toBe(200);

    const chStart = await app.request('/v1/users/@me/mfa/backup-codes/challenge', {
      method: 'POST',
      headers: { Authorization: reg.token },
    });
    expect(chStart.status).toBe(200);
    const chStartJson = (await chStart.json()) as { backup_codes: Array<{ code: string; consumed: boolean }> };
    expect(chStartJson.backup_codes.length).toBeGreaterThan(0);

    const ticket = 'bk-challenge-ticket-1';
    const chResend = await app.request('/v1/users/@me/mfa/backup-codes/challenge/resend', {
      method: 'POST',
      headers: { Authorization: reg.token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ ticket }),
    });
    expect(chResend.status).toBe(204);

    const chVerify = await app.request('/v1/users/@me/mfa/backup-codes/challenge/verify', {
      method: 'POST',
      headers: { Authorization: reg.token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ ticket, code: enabledJson.backup_codes[0]!.code }),
    });
    expect(chVerify.status).toBe(200);
    const { verification_proof } = (await chVerify.json()) as { verification_proof: string };

    const chRegen = await app.request('/v1/users/@me/mfa/backup-codes/challenge/regenerate', {
      method: 'POST',
      headers: { Authorization: reg.token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ ticket, verification_proof }),
    });
    expect(chRegen.status).toBe(200);
    const regenJson = (await chRegen.json()) as { backup_codes: Array<{ code: string }> };
    expect(regenJson.backup_codes.length).toBeGreaterThan(0);

    // Sudo MFA methods
    const sudoMethodsRes = await app.request('/v1/users/@me/sudo/mfa-methods', {
      headers: { Authorization: reg.token },
    });
    expect(sudoMethodsRes.status).toBe(200);
    const sudoMethods = (await sudoMethodsRes.json()) as { totp: boolean; webauthn: boolean; sms: boolean };
    expect(sudoMethods.totp).toBe(true);
  });

  test('supports WebAuthn passwordless login, MFA WebAuthn login, and sudo authentication options', async () => {
    const { app } = createHarness();
    const reg = await registerUser(app, 'passkey@example.com', 'passkeyuser');

    // Register WebAuthn credential
    const passkey = new FakeAuthenticator();
    const credId = passkey.credentialId;
    expect((await registerPasskey(app, reg.token, passkey, 'Security Key', 'StrongPassword123!')).status).toBe(204);

    // Passwordless authentication options + authenticate
    const optRes = await app.request('/v1/auth/webauthn/authentication-options', { method: 'POST' });
    expect(optRes.status).toBe(200);
    const optJson = (await optRes.json()) as { challenge: string };

    const authRes = await app.request('/v1/auth/webauthn/authenticate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        challenge: optJson.challenge,
        response: passkey.assert(optJson.challenge),
      }),
    });
    expect(authRes.status).toBe(200);
    const authJson = (await authRes.json()) as { token: string; user_id: string };
    expect(authJson.user_id).toBe(reg.user_id);

    // Enable TOTP so login creates an MFA ticket
    const totpInit = await app.request('/v1/users/@me/mfa/totp/enable', {
      method: 'POST',
      headers: { Authorization: reg.token, 'Content-Type': 'application/json' },
      body: '{}',
    });
    const { secret } = (await totpInit.json()) as { secret: string };
    await app.request('/v1/users/@me/mfa/totp/enable', {
      method: 'POST',
      headers: { Authorization: reg.token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: computeTotpCode(secret), password: 'StrongPassword123!' }),
    });

    const loginRes = await app.request('/v1/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'passkey@example.com', password: 'StrongPassword123!' }),
    });
    const { ticket } = (await loginRes.json()) as { ticket: string };

    const mfaOptRes = await app.request('/v1/auth/login/mfa/webauthn/authentication-options', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ticket }),
    });
    expect(mfaOptRes.status).toBe(200);
    const mfaOpt = (await mfaOptRes.json()) as { challenge: string; allowCredentials: Array<{ id: string }> };
    expect(mfaOpt.allowCredentials.some((c) => c.id === credId)).toBe(true);

    const mfaAuthRes = await app.request('/v1/auth/login/mfa/webauthn', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        ticket,
        challenge: mfaOpt.challenge,
        response: passkey.assert(mfaOpt.challenge),
      }),
    });
    expect(mfaAuthRes.status).toBe(200);
    expect(((await mfaAuthRes.json()) as { user_id: string }).user_id).toBe(reg.user_id);

    // Sudo webauthn options
    const sudoOptRes = await app.request('/v1/users/@me/sudo/webauthn/authentication-options', {
      method: 'POST',
      headers: { Authorization: reg.token },
    });
    expect(sudoOptRes.status).toBe(200);
    const sudoOpt = (await sudoOptRes.json()) as { challenge: string; allowCredentials: Array<{ id: string }> };
    expect(sudoOpt.allowCredentials.some((c) => c.id === credId)).toBe(true);
  });

  test('rejects passkey logins without a valid signature for this site', async () => {
    const { app } = createHarness();
    const reg = await registerUser(app, 'forge@example.com', 'forgeuser');
    const passkey = new FakeAuthenticator();
    expect((await registerPasskey(app, reg.token, passkey, 'Key', 'StrongPassword123!')).status).toBe(204);

    const attempt = async (build: (challenge: string) => Record<string, unknown>) => {
      const options = await app.request('/v1/auth/webauthn/authentication-options', { method: 'POST' });
      const { challenge } = (await options.json()) as { challenge: string };
      const res = await app.request('/v1/auth/webauthn/authenticate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ challenge, response: build(challenge) }),
      });
      return res.status;
    };
    const id = passkey.credentialId;

    expect(await attempt(() => ({ id, rawId: id, type: 'public-key' }))).toBeGreaterThanOrEqual(400);
    // Signed by someone else's key but claiming this credential.
    expect(await attempt((c) => ({ ...new FakeAuthenticator().assert(c), id, rawId: id }))).toBeGreaterThanOrEqual(400);
    // Genuine signature over a challenge the server did not issue for this attempt.
    expect(await attempt(() => passkey.assert('b3RoZXItY2hhbGxlbmdl'))).toBeGreaterThanOrEqual(400);
    // Genuine key used on a different site.
    Object.assign(passkey, { origin: 'https://evil.example.net' });
    expect(await attempt((c) => passkey.assert(c))).toBeGreaterThanOrEqual(400);
    Object.assign(passkey, { origin: 'https://chat.example.com' });
    expect(await attempt((c) => ({ ...passkey.assert(c) }))).toBe(200);
  });

  test('limits guesses at an MFA code and keeps MFA after a password reset', async () => {
    const { app, email } = createHarness();
    const reg = await registerUser(app, 'limit@example.com', 'limituser');
    const post = (path: string, body: unknown, token?: string) =>
      app.request(`/v1${path}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: token } : {}) },
        body: JSON.stringify(body),
      });
    const { secret } = (await (await post('/users/@me/mfa/totp/enable', {}, reg.token)).json()) as { secret: string };
    const enabled = await post(
      '/users/@me/mfa/totp/enable',
      { code: computeTotpCode(secret), password: 'StrongPassword123!' },
      reg.token,
    );
    expect(enabled.status).toBe(200);

    await post('/auth/forgot', { email: 'limit@example.com' });
    const resetToken = /reset-password\?token=(\w+)/.exec(JSON.stringify(email.sent))?.[1];
    expect(resetToken).toBeDefined();
    const reset = await post('/auth/reset', { token: resetToken, password: 'AnotherPassword123!' });
    const { mfa, ticket, token } = (await reset.json()) as { mfa: boolean; ticket: string; token?: string };
    expect(mfa).toBe(true);
    expect(token).toBeUndefined();

    let last = 0;
    for (let i = 0; i < 12 && last !== 429; i++) {
      last = (await post('/auth/login/mfa/totp', { ticket, code: 'abcdef' })).status;
      expect(last).toBeGreaterThanOrEqual(400);
    }
    expect((await post('/auth/login/mfa/totp', { ticket, code: computeTotpCode(secret) })).status).toBeGreaterThanOrEqual(400);
  });

  test('executes full Passkey Bridge ceremonies for login, sudo, and cancellation with SHA-256 nonce_hash', async () => {
    const { app } = createHarness();
    const reg = await registerUser(app, 'bridge@example.com', 'bridgeuser');

    const passkey = new FakeAuthenticator('EdDSA');
    expect((await registerPasskey(app, reg.token, passkey, 'Security Key', 'StrongPassword123!')).status).toBe(204);

    // 1. Login ceremony
    const loginNonce = 'secret-login-nonce-123';
    const loginNonceHash = createHash('sha256').update(loginNonce).digest('hex');

    const startRes = await app.request('/v1/auth/passkey-bridge', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ purpose: 'login', runner: 'native', nonce_hash: loginNonceHash }),
    });
    expect(startRes.status).toBe(200);
    const { ceremony_id, bridge_url } = (await startRes.json()) as { ceremony_id: string; bridge_url: string };
    expect(bridge_url).toContain(ceremony_id);

    const optRes = await app.request(`/v1/auth/passkey-bridge/${ceremony_id}/options`, { method: 'POST' });
    expect(optRes.status).toBe(200);
    const { options } = (await optRes.json()) as { options: { challenge: string } };
    expect(typeof options.challenge).toBe('string');

    const completeRes = await app.request(`/v1/auth/passkey-bridge/${ceremony_id}/complete`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ response: passkey.assert(options.challenge) }),
    });
    expect(completeRes.status).toBe(200);
    const { completion_code } = (await completeRes.json()) as { completion_code: string };
    expect(completion_code).toMatch(/^[A-Za-z0-9_-]{43}$/);

    // Wrong nonce fails
    const badRedeem = await app.request(`/v1/auth/passkey-bridge/${ceremony_id}/redeem`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ nonce: 'wrong-nonce', completion_code }),
    });
    expect(badRedeem.status).toBe(400);

    // Correct nonce succeeds
    const redeemRes = await app.request(`/v1/auth/passkey-bridge/${ceremony_id}/redeem`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ nonce: loginNonce, completion_code }),
    });
    expect(redeemRes.status).toBe(200);
    const redeemed = (await redeemRes.json()) as { status: string; token: string; user_id: string };
    expect(redeemed.status).toBe('completed');
    expect(redeemed.user_id).toBe(reg.user_id);
    expect(redeemed.token.startsWith('flx_')).toBe(true);

    // 2. Sudo ceremony with base64url nonce_hash
    const sudoNonce = 'sudo-nonce-456';
    const sudoNonceHash = createHash('sha256').update(sudoNonce).digest('base64url');

    const sudoStart = await app.request('/v1/users/@me/passkey-bridge', {
      method: 'POST',
      headers: { Authorization: reg.token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ runner: 'page', nonce_hash: sudoNonceHash }),
    });
    expect(sudoStart.status).toBe(200);
    const { ceremony_id: sudoCeremonyId } = (await sudoStart.json()) as { ceremony_id: string };

    // Completing without issued options is rejected
    const tooEarly = await app.request(`/v1/auth/passkey-bridge/${sudoCeremonyId}/complete`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ response: passkey.assert('unissued-challenge') }),
    });
    expect(tooEarly.status).toBe(400);

    const sudoOptRes = await app.request(`/v1/auth/passkey-bridge/${sudoCeremonyId}/options`, { method: 'POST' });
    const { options: sudoOptions } = (await sudoOptRes.json()) as { options: { challenge: string } };
    const sudoComplete = await app.request(`/v1/auth/passkey-bridge/${sudoCeremonyId}/complete`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ response: passkey.assert(sudoOptions.challenge) }),
    });
    expect(sudoComplete.status).toBe(200);
    const { completion_code: sudoCompletionCode } = (await sudoComplete.json()) as { completion_code: string };

    const sudoRedeem = await app.request(`/v1/users/@me/passkey-bridge/${sudoCeremonyId}/redeem`, {
      method: 'POST',
      headers: { Authorization: reg.token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ nonce: sudoNonce, completion_code: sudoCompletionCode }),
    });
    expect(sudoRedeem.status).toBe(200);
    const sudoRedeemed = (await sudoRedeem.json()) as { status: string; sudo_token: string };
    expect(sudoRedeemed.status).toBe('completed');
    expect(typeof sudoRedeemed.sudo_token).toBe('string');

    // 3. Cancellation flow
    const cancelStart = await app.request('/v1/auth/passkey-bridge', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ purpose: 'login', nonce_hash: loginNonceHash }),
    });
    const { ceremony_id: cancelId } = (await cancelStart.json()) as { ceremony_id: string };

    const cancelRes = await app.request(`/v1/auth/passkey-bridge/${cancelId}/cancel`, { method: 'POST' });
    expect(cancelRes.status).toBe(200);
    expect(await cancelRes.json()).toEqual({ return_url: null, completion_code: null });

    const cancelRedeem = await app.request(`/v1/auth/passkey-bridge/${cancelId}/redeem`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ nonce: loginNonce, completion_code: 'ignored' }),
    });
    expect(cancelRedeem.status).toBe(200);
    expect(await cancelRedeem.json()).toEqual({ status: 'cancelled' });
  });

  test('supports GET /users/@me/notes, GET /users/@me/notes/:target_id, and POST /users/@me/email-change/apply', async () => {
    const { app, email } = createHarness();
    const u1 = await registerUser(app, 'notes1@example.com', 'notesone');
    const u2 = await registerUser(app, 'notes2@example.com', 'notestwo');

    const putNote = await app.request(`/v1/users/@me/notes/${u2.user_id}`, {
      method: 'PUT',
      headers: { Authorization: u1.token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ note: 'Trusted friend' }),
    });
    expect(putNote.status).toBe(204);

    const listNotes = await app.request('/v1/users/@me/notes', {
      headers: { Authorization: u1.token },
    });
    expect(listNotes.status).toBe(200);
    expect(await listNotes.json()).toEqual({ [u2.user_id]: 'Trusted friend' });

    const getNote = await app.request(`/v1/users/@me/notes/${u2.user_id}`, {
      headers: { Authorization: u1.token },
    });
    expect(getNote.status).toBe(200);
    expect(await getNote.json()).toEqual({
      note: 'Trusted friend',
    });

    // Step-by-step email change -> apply
    const startEmail = await app.request('/v1/users/@me/email-change/start', {
      method: 'POST',
      headers: { Authorization: u1.token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: 'StrongPassword123!' }),
    });
    expect(startEmail.status).toBe(200);
    const { ticket } = (await startEmail.json()) as { ticket: string };

    const origEmailText = email.sent[email.sent.length - 1]!.text;
    const origCode = origEmailText.match(/\b(\d{6})\b/)![1]!;

    const verifyOrig = await app.request('/v1/users/@me/email-change/verify-original', {
      method: 'POST',
      headers: { Authorization: u1.token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ ticket, code: origCode }),
    });
    expect(verifyOrig.status).toBe(200);

    const reqNew = await app.request('/v1/users/@me/email-change/request-new', {
      method: 'POST',
      headers: { Authorization: u1.token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ ticket, email: 'updated_notes1@example.com' }),
    });
    expect(reqNew.status).toBe(200);

    const apply = (emailToken: string) =>
      app.request('/v1/users/@me/email-change/apply', {
        method: 'POST',
        headers: { Authorization: u1.token, 'Content-Type': 'application/json' },
        body: JSON.stringify({ email_token: emailToken, password: 'StrongPassword123!' }),
      });
    // The new address stays unclaimed until its own code is confirmed
    expect((await apply(ticket)).status).toBe(400);

    const newCode = email.sent[email.sent.length - 1]!.text.match(/\b(\d{6})\b/)![1]!;
    const verifyNew = await app.request('/v1/users/@me/email-change/verify-new', {
      method: 'POST',
      headers: { Authorization: u1.token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ ticket, code: newCode }),
    });
    expect(verifyNew.status).toBe(200);
    const { email_token } = (await verifyNew.json()) as { email_token: string };

    const applyRes = await apply(email_token);
    expect(applyRes.status).toBe(200);
    const updatedUser = (await applyRes.json()) as { email: string };
    expect(updatedUser.email).toBe('updated_notes1@example.com');
  });
});
