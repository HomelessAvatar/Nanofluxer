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
      body: JSON.stringify({ code }),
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
    const credId = 'cred-abc-123';
    const createCred = await app.request('/v1/users/@me/mfa/webauthn/credentials', {
      method: 'POST',
      headers: { Authorization: reg.token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Security Key', credential_id: credId, public_key: 'pk-data' }),
    });
    expect(createCred.status).toBe(201);

    // Passwordless authentication options + authenticate
    const optRes = await app.request('/v1/auth/webauthn/authentication-options', { method: 'POST' });
    expect(optRes.status).toBe(200);
    const optJson = (await optRes.json()) as { challenge: string };

    const authRes = await app.request('/v1/auth/webauthn/authenticate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        challenge: optJson.challenge,
        response: { id: credId },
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
      body: JSON.stringify({ code: computeTotpCode(secret) }),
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
        response: { id: credId },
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

  test('executes full Passkey Bridge ceremonies for login, sudo, and cancellation with SHA-256 nonce_hash', async () => {
    const { app } = createHarness();
    const reg = await registerUser(app, 'bridge@example.com', 'bridgeuser');

    const credId = 'bridge-cred-1';
    await app.request('/v1/users/@me/mfa/webauthn/credentials', {
      method: 'POST',
      headers: { Authorization: reg.token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Desktop Passkey', credential_id: credId, public_key: 'pk' }),
    });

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
      body: JSON.stringify({ response: { id: credId } }),
    });
    expect(completeRes.status).toBe(200);
    const { completion_code } = (await completeRes.json()) as { completion_code: string };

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

    const sudoComplete = await app.request(`/v1/auth/passkey-bridge/${sudoCeremonyId}/complete`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ response: { id: credId } }),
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
    expect(cancelRes.status).toBe(204);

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

    const applyRes = await app.request('/v1/users/@me/email-change/apply', {
      method: 'POST',
      headers: { Authorization: u1.token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ email_token: ticket, password: 'StrongPassword123!' }),
    });
    expect(applyRes.status).toBe(200);
    const updatedUser = (await applyRes.json()) as { email: string };
    expect(updatedUser.email).toBe('updated_notes1@example.com');
  });
});
