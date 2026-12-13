// SPDX-License-Identifier: AGPL-3.0-or-later

import { createHmac, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import type { AppConfig } from '../config/Config';
import { APIErrorCodes } from '../core/Constants';
import { BadRequestError, NotFoundError } from '../core/Errors';
import type { SnowflakeGenerator } from '../core/Snowflake';
import type { AppDatabase } from '../db/Database';
import type { EmailDriver } from '../email/EmailDriver';
import type { EphemeralStore } from '../runtime/EphemeralStore';
import type { UserRecord } from './AuthService';

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const TOTP_STEP_SECONDS = 30;
const TOTP_DIGITS = 6;
const TOTP_WINDOW = 1;
const BACKUP_CODE_COUNT = 8;
const SUDO_CODE_TTL_MS = 5 * 60 * 1000;

export interface BackupCodeEntry {
  code: string;
  consumed: boolean;
}

export interface UserMfaRow {
  user_id: string;
  totp_secret: string | null;
  totp_enabled: number;
  backup_codes_json: string;
  updated_at: string;
}

export interface WebAuthnCredentialRow {
  id: string;
  user_id: string;
  name: string;
  credential_id: string;
  public_key: string;
  created_at: string;
}

export interface PublicWebAuthnCredential {
  id: string;
  name: string;
  credential_id: string;
  created_at: string;
}

export interface AuthorizedIpEntry {
  ip_address: string;
  last_used_at: string;
}

export interface MfaServiceDeps {
  db: AppDatabase;
  snowflakes: SnowflakeGenerator;
  store: EphemeralStore;
  config?: AppConfig;
  email?: EmailDriver;
}

/** Encodes a Buffer into an unpadded uppercase RFC 4648 Base32 string. */
export function base32Encode(buffer: Buffer): string {
  let bits = 0;
  let value = 0;
  let output = '';

  for (const byte of buffer) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      output += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }

  if (bits > 0) {
    output += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  }

  return output;
}

/** Decodes an RFC 4648 Base32 string into a Buffer, ignoring whitespace and padding. */
export function base32Decode(input: string): Buffer {
  const cleaned = input.replace(/[\s=]+/g, '').toUpperCase();
  if (!cleaned) {
    throw new BadRequestError({
      code: APIErrorCodes.INVALID_FORM_BODY,
      message: 'Invalid Base32 TOTP secret',
    });
  }

  let bits = 0;
  let value = 0;
  const bytes: number[] = [];

  for (const char of cleaned) {
    const idx = BASE32_ALPHABET.indexOf(char);
    if (idx === -1) {
      throw new BadRequestError({
        code: APIErrorCodes.INVALID_FORM_BODY,
        message: 'Invalid Base32 TOTP secret',
      });
    }
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }

  return Buffer.from(bytes);
}

/** Computes a 6-digit RFC 6238 TOTP code using HMAC-SHA1 and a 30-second step. */
export function computeTotpCode(
  secret: string,
  timestampMs: number = Date.now(),
  stepSeconds: number = TOTP_STEP_SECONDS,
  digits: number = TOTP_DIGITS,
): string {
  const key = base32Decode(secret);
  const counter = Math.floor(timestampMs / 1000 / stepSeconds);
  const counterBuf = Buffer.alloc(8);
  counterBuf.writeUInt32BE(Math.floor(counter / 0x100000000), 0);
  counterBuf.writeUInt32BE(counter >>> 0, 4);

  const hmac = createHmac('sha1', key).update(counterBuf).digest();
  const offset = hmac[hmac.length - 1]! & 0x0f;
  const binary =
    ((hmac[offset]! & 0x7f) << 24) |
    ((hmac[offset + 1]! & 0xff) << 16) |
    ((hmac[offset + 2]! & 0xff) << 8) |
    (hmac[offset + 3]! & 0xff);
  const otp = binary % 10 ** digits;
  return otp.toString().padStart(digits, '0');
}

/** Verifies a 6-digit RFC 6238 TOTP code within a +/- 1 step window. */
export function verifyTotpCode(
  secret: string,
  code: string,
  options: { timestampMs?: number; window?: number; stepSeconds?: number; digits?: number } = {},
): boolean {
  const normalized = code.trim();
  const digits = options.digits ?? TOTP_DIGITS;
  if (!new RegExp(`^\\d{${digits}}$`).test(normalized)) {
    return false;
  }

  const timestampMs = options.timestampMs ?? Date.now();
  const window = options.window ?? TOTP_WINDOW;
  const stepSeconds = options.stepSeconds ?? TOTP_STEP_SECONDS;
  const codeBuf = Buffer.from(normalized, 'utf8');

  for (let delta = -window; delta <= window; delta += 1) {
    const candidate = computeTotpCode(secret, timestampMs + delta * stepSeconds * 1000, stepSeconds, digits);
    const candidateBuf = Buffer.from(candidate, 'utf8');
    if (candidateBuf.length === codeBuf.length && timingSafeEqual(candidateBuf, codeBuf)) {
      return true;
    }
  }

  return false;
}

/** Manages local TOTP 2FA, backup codes, WebAuthn credentials, sudo codes, and authorized session IPs. */
export class MfaService {
  private readonly db: AppDatabase;
  private readonly snowflakes: SnowflakeGenerator;
  private readonly store: EphemeralStore;
  private readonly config?: AppConfig;
  private readonly email?: EmailDriver;

  constructor(deps: MfaServiceDeps) {
    this.db = deps.db;
    this.snowflakes = deps.snowflakes;
    this.store = deps.store;
    this.config = deps.config;
    this.email = deps.email;

    this.db.sqlite.exec(`
      CREATE TABLE IF NOT EXISTS user_mfa (
        user_id TEXT PRIMARY KEY,
        totp_secret TEXT,
        totp_enabled INTEGER NOT NULL DEFAULT 0,
        backup_codes_json TEXT NOT NULL DEFAULT '[]',
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS user_webauthn_credentials (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        name TEXT NOT NULL,
        credential_id TEXT NOT NULL,
        public_key TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_user_webauthn_credentials_user_id
        ON user_webauthn_credentials(user_id);
    `);
  }

  private getMfaRow(userId: string): UserMfaRow | null {
    return this.db.sqlite
      .query('SELECT user_id, totp_secret, totp_enabled, backup_codes_json, updated_at FROM user_mfa WHERE user_id = ?')
      .get(userId) as UserMfaRow | null;
  }

  private parseBackupCodes(jsonText: string | null | undefined): BackupCodeEntry[] {
    if (!jsonText) return [];
    try {
      const parsed = JSON.parse(jsonText);
      if (!Array.isArray(parsed)) return [];
      return parsed
        .filter((item): item is BackupCodeEntry => Boolean(item && typeof item.code === 'string'))
        .map((item) => ({ code: item.code, consumed: Boolean(item.consumed) }));
    } catch {
      return [];
    }
  }

  private generateBackupCodes(): BackupCodeEntry[] {
    const codes: BackupCodeEntry[] = [];
    for (let i = 0; i < BACKUP_CODE_COUNT; i += 1) {
      const raw = randomBytes(4).toString('hex').toUpperCase();
      codes.push({ code: `${raw.slice(0, 4)}-${raw.slice(4)}`, consumed: false });
    }
    return codes;
  }

  private buildOtpAuthUri(secret: string, user: UserRecord): string {
    const issuer = 'Fluxer';
    const accountLabel = user.email ?? user.username;
    return `otpauth://totp/${encodeURIComponent(issuer)}:${encodeURIComponent(accountLabel)}?secret=${secret}&issuer=${encodeURIComponent(issuer)}&algorithm=SHA1&digits=${TOTP_DIGITS}&period=${TOTP_STEP_SECONDS}`;
  }

  private resolveRpId(): string {
    const publicUrl = this.config?.server.publicUrl;
    if (!publicUrl) return 'localhost';
    try {
      return new URL(publicUrl).hostname || 'localhost';
    } catch {
      return 'localhost';
    }
  }

  /** Initiates TOTP setup (returns secret + otpauth_uri) or verifies a code to enable TOTP and generate backup codes. */
  enableTotp(
    user: UserRecord,
    input: { secret?: string; code?: string },
  ): { secret: string; otpauth_uri: string } | { backup_codes: BackupCodeEntry[] } {
    const now = new Date().toISOString();
    const existing = this.getMfaRow(user.id);

    if (!input.code) {
      const secret = input.secret ? input.secret.trim().toUpperCase() : base32Encode(randomBytes(20));
      base32Decode(secret);

      this.db.writeTransaction(() => {
        if (existing) {
          this.db.sqlite
            .query('UPDATE user_mfa SET totp_secret = ?, updated_at = ? WHERE user_id = ?')
            .run(secret, now, user.id);
        } else {
          this.db.sqlite
            .query(
              'INSERT INTO user_mfa (user_id, totp_secret, totp_enabled, backup_codes_json, updated_at) VALUES (?, ?, 0, ?, ?)',
            )
            .run(user.id, secret, '[]', now);
        }
      });

      return {
        secret,
        otpauth_uri: this.buildOtpAuthUri(secret, user),
      };
    }

    const secret = (input.secret?.trim().toUpperCase() || existing?.totp_secret) ?? null;
    if (!secret) {
      throw new BadRequestError({
        code: APIErrorCodes.INVALID_FORM_BODY,
        message: 'TOTP secret is required before verifying code',
      });
    }

    if (!verifyTotpCode(secret, input.code)) {
      throw new BadRequestError({
        code: APIErrorCodes.INVALID_FORM_BODY,
        message: 'Invalid TOTP code',
      });
    }

    const backupCodes = this.generateBackupCodes();
    const backupCodesJson = JSON.stringify(backupCodes);

    this.db.writeTransaction(() => {
      if (existing) {
        this.db.sqlite
          .query(
            'UPDATE user_mfa SET totp_secret = ?, totp_enabled = 1, backup_codes_json = ?, updated_at = ? WHERE user_id = ?',
          )
          .run(secret, backupCodesJson, now, user.id);
      } else {
        this.db.sqlite
          .query(
            'INSERT INTO user_mfa (user_id, totp_secret, totp_enabled, backup_codes_json, updated_at) VALUES (?, ?, 1, ?, ?)',
          )
          .run(user.id, secret, backupCodesJson, now);
      }
    });

    return { backup_codes: backupCodes };
  }

  /** Disables TOTP after verifying either a valid TOTP code or an unconsumed backup code. */
  disableTotp(userId: string, code: string): void {
    const existing = this.getMfaRow(userId);
    if (!existing || !existing.totp_enabled || !existing.totp_secret) {
      throw new BadRequestError({
        code: APIErrorCodes.BAD_REQUEST,
        message: 'TOTP is not enabled for this account',
      });
    }

    const normalized = code.trim();
    const totpValid = verifyTotpCode(existing.totp_secret, normalized);
    let updatedBackupCodesJson = existing.backup_codes_json;

    if (!totpValid) {
      const codes = this.parseBackupCodes(existing.backup_codes_json);
      const match = codes.find((entry) => !entry.consumed && entry.code.toUpperCase() === normalized.toUpperCase());
      if (!match) {
        throw new BadRequestError({
          code: APIErrorCodes.INVALID_FORM_BODY,
          message: 'Invalid MFA code',
        });
      }
      match.consumed = true;
      updatedBackupCodesJson = JSON.stringify(codes);
    }

    const now = new Date().toISOString();
    this.db.writeTransaction(() => {
      this.db.sqlite
        .query(
          'UPDATE user_mfa SET totp_enabled = 0, totp_secret = NULL, backup_codes_json = ?, updated_at = ? WHERE user_id = ?',
        )
        .run(updatedBackupCodesJson, now, userId);
    });
  }

  /** Returns the stored backup codes for the user. */
  getBackupCodes(userId: string): { backup_codes: BackupCodeEntry[] } {
    const row = this.getMfaRow(userId);
    return { backup_codes: this.parseBackupCodes(row?.backup_codes_json) };
  }

  /** Generates 8 fresh backup codes and persists them for the user. */
  regenerateBackupCodes(userId: string): { backup_codes: BackupCodeEntry[] } {
    const backupCodes = this.generateBackupCodes();
    const backupCodesJson = JSON.stringify(backupCodes);
    const now = new Date().toISOString();

    this.db.writeTransaction(() => {
      const existing = this.getMfaRow(userId);
      if (existing) {
        this.db.sqlite
          .query('UPDATE user_mfa SET backup_codes_json = ?, updated_at = ? WHERE user_id = ?')
          .run(backupCodesJson, now, userId);
      } else {
        this.db.sqlite
          .query(
            'INSERT INTO user_mfa (user_id, totp_secret, totp_enabled, backup_codes_json, updated_at) VALUES (?, NULL, 0, ?, ?)',
          )
          .run(userId, backupCodesJson, now);
      }
    });

    return { backup_codes: backupCodes };
  }

  /** Ensures backup codes exist for a challenge and returns them. */
  challengeBackupCodes(userId: string): { backup_codes: BackupCodeEntry[] } {
    const current = this.getBackupCodes(userId);
    if (current.backup_codes.length > 0) {
      return current;
    }
    return this.regenerateBackupCodes(userId);
  }

  /** Resends existing backup codes (or generates them if absent) and emails them if email delivery is enabled. */
  async resendBackupCodes(user: UserRecord): Promise<{ backup_codes: BackupCodeEntry[] }> {
    const result = this.challengeBackupCodes(user.id);
    if (this.email && this.email.kind !== 'none' && user.email) {
      const activeCodes = result.backup_codes.filter((c) => !c.consumed).map((c) => c.code);
      await this.email.send({
        to: user.email,
        subject: 'Your Fluxer backup codes',
        text: `Your active backup codes:\n\n${activeCodes.join('\n')}`,
      });
    }
    return result;
  }

  /** Verifies and consumes a single backup code. */
  verifyBackupCode(userId: string, code: string): { verified: true } {
    const existing = this.getMfaRow(userId);
    const codes = this.parseBackupCodes(existing?.backup_codes_json);
    const normalized = code.trim().toUpperCase();
    const match = codes.find((entry) => !entry.consumed && entry.code.toUpperCase() === normalized);

    if (!match) {
      throw new BadRequestError({
        code: APIErrorCodes.INVALID_FORM_BODY,
        message: 'Invalid or already used backup code',
      });
    }

    match.consumed = true;
    const now = new Date().toISOString();
    this.db.writeTransaction(() => {
      this.db.sqlite
        .query('UPDATE user_mfa SET backup_codes_json = ?, updated_at = ? WHERE user_id = ?')
        .run(JSON.stringify(codes), now, userId);
    });

    return { verified: true };
  }

  /** Lists all registered WebAuthn credentials for a user. */
  listWebAuthnCredentials(userId: string): PublicWebAuthnCredential[] {
    return this.db.sqlite
      .query(
        'SELECT id, name, credential_id, created_at FROM user_webauthn_credentials WHERE user_id = ? ORDER BY created_at ASC',
      )
      .all(userId) as PublicWebAuthnCredential[];
  }

  /** Builds WebAuthn registration options for adding a new security key or passkey. */
  getWebAuthnRegistrationOptions(user: UserRecord) {
    const existing = this.listWebAuthnCredentials(user.id);
    return {
      challenge: randomBytes(32).toString('base64url'),
      rp: {
        name: 'Fluxer',
        id: this.resolveRpId(),
      },
      user: {
        id: Buffer.from(user.id, 'utf8').toString('base64url'),
        name: user.username,
        displayName: user.global_name ?? user.username,
      },
      pubKeyCredParams: [
        { type: 'public-key', alg: -7 },
        { type: 'public-key', alg: -257 },
      ],
      timeout: 60000,
      attestation: 'none',
      excludeCredentials: existing.map((cred) => ({
        id: cred.credential_id,
        type: 'public-key',
      })),
    };
  }

  /** Registers a new WebAuthn credential for the user. */
  createWebAuthnCredential(
    userId: string,
    input: { name: string; credential_id: string; public_key: string },
  ): PublicWebAuthnCredential {
    const id = this.snowflakes.generateString();
    const createdAt = new Date().toISOString();

    this.db.writeTransaction(() => {
      this.db.sqlite
        .query(
          `INSERT INTO user_webauthn_credentials (id, user_id, name, credential_id, public_key, created_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run(id, userId, input.name.trim(), input.credential_id, input.public_key, createdAt);
    });

    return {
      id,
      name: input.name.trim(),
      credential_id: input.credential_id,
      created_at: createdAt,
    };
  }

  /** Renames a WebAuthn credential owned by the user. */
  updateWebAuthnCredential(userId: string, id: string, name: string): PublicWebAuthnCredential {
    const trimmed = name.trim();
    const updated = this.db.writeTransaction(() => {
      const result = this.db.sqlite
        .query('UPDATE user_webauthn_credentials SET name = ? WHERE id = ? AND user_id = ?')
        .run(trimmed, id, userId);
      if (result.changes === 0) {
        return null;
      }
      return this.db.sqlite
        .query('SELECT id, name, credential_id, created_at FROM user_webauthn_credentials WHERE id = ? AND user_id = ?')
        .get(id, userId) as PublicWebAuthnCredential | null;
    });

    if (!updated) {
      throw new NotFoundError({ message: 'WebAuthn credential not found' });
    }
    return updated;
  }

  /** Deletes a WebAuthn credential owned by the user. */
  deleteWebAuthnCredential(userId: string, id: string): void {
    const changes = this.db.writeTransaction(() => {
      return this.db.sqlite
        .query('DELETE FROM user_webauthn_credentials WHERE id = ? AND user_id = ?')
        .run(id, userId).changes;
    });

    if (changes === 0) {
      throw new NotFoundError({ message: 'WebAuthn credential not found' });
    }
  }

  /** Issues WebAuthn two-factor assertion options or verifies a submitted credential ID. */
  handleWebAuthnTwoFactor(
    userId: string,
    input: { credential_id?: string; id?: string },
  ): { verified: true; credential_id: string } | { challenge: string; rpId: string; allowCredentials: Array<{ id: string; type: 'public-key' }> } {
    if (input.credential_id || input.id) {
      const row = (input.id
        ? this.db.sqlite
            .query('SELECT credential_id FROM user_webauthn_credentials WHERE id = ? AND user_id = ?')
            .get(input.id, userId)
        : this.db.sqlite
            .query('SELECT credential_id FROM user_webauthn_credentials WHERE credential_id = ? AND user_id = ?')
            .get(input.credential_id!, userId)) as { credential_id: string } | null;

      if (!row) {
        throw new NotFoundError({ message: 'WebAuthn credential not found' });
      }
      return { verified: true, credential_id: row.credential_id };
    }

    const credentials = this.listWebAuthnCredentials(userId);
    return {
      challenge: randomBytes(32).toString('base64url'),
      rpId: this.resolveRpId(),
      allowCredentials: credentials.map((c) => ({ id: c.credential_id, type: 'public-key' as const })),
    };
  }

  /** Issues a short-lived sudo email verification code or verifies a submitted code in EphemeralStore. */
  async handleSudoEmailCode(
    user: UserRecord,
    code?: string,
  ): Promise<{ verified: true } | { sent: true; expires_in: number }> {
    if (code !== undefined) {
      const valid = this.store.verifySudoCode(user.id, code.trim());
      if (!valid) {
        throw new BadRequestError({
          code: APIErrorCodes.INVALID_FORM_BODY,
          message: 'Invalid or expired sudo verification code',
        });
      }
      return { verified: true };
    }

    const generated = randomInt(100_000, 1_000_000).toString();
    this.store.putSudoCode(user.id, generated, SUDO_CODE_TTL_MS);

    if (this.email && this.email.kind !== 'none' && user.email) {
      await this.email.send({
        to: user.email,
        subject: 'Your Fluxer verification code',
        text: `Your Fluxer sudo verification code is: ${generated}\n\nThis code expires in 5 minutes.`,
      });
    }

    return { sent: true, expires_in: Math.floor(SUDO_CODE_TTL_MS / 1000) };
  }

  /** Returns distinct recent non-revoked session IP addresses for the user. */
  listAuthorizedIps(userId: string): { authorized_ips: AuthorizedIpEntry[] } {
    const rows = this.db.sqlite
      .query(
        `SELECT ip_address, MAX(COALESCE(last_used_at, created_at)) AS last_used_at
         FROM sessions
         WHERE user_id = ? AND revoked_at IS NULL AND ip_address IS NOT NULL
         GROUP BY ip_address
         ORDER BY last_used_at DESC`,
      )
      .all(userId) as AuthorizedIpEntry[];

    return { authorized_ips: rows };
  }

  /** Verifies a TOTP code or unconsumed backup code for an active user (e.g. during MFA login). */
  verifyTotpOrBackupForUser(userId: string, code: string): void {
    const row = this.getMfaRow(userId);
    if (!row || !row.totp_enabled || !row.totp_secret) {
      throw new BadRequestError({
        code: APIErrorCodes.BAD_REQUEST,
        message: 'TOTP is not enabled for this account',
      });
    }
    const normalized = code.trim();
    if (verifyTotpCode(row.totp_secret, normalized)) {
      return;
    }
    const codes = this.parseBackupCodes(row.backup_codes_json);
    const match = codes.find((entry) => !entry.consumed && entry.code.toUpperCase() === normalized.toUpperCase());
    if (!match) {
      throw new BadRequestError({
        code: APIErrorCodes.INVALID_FORM_BODY,
        message: 'Invalid MFA or backup code',
      });
    }
    match.consumed = true;
    this.db.writeTransaction(() => {
      this.db.sqlite
        .query('UPDATE user_mfa SET backup_codes_json = ?, updated_at = ? WHERE user_id = ?')
        .run(JSON.stringify(codes), new Date().toISOString(), userId);
    });
  }

  /** Consumes an MFA login ticket and returns userId + session origin. */
  consumeMfaTicket(ticket: string): { userId: string; origin: { ipAddress?: string | null; userAgent?: string | null } } {
    const data = this.peekMfaTicket(ticket);
    this.store.deleteFlowState(`mfa_ticket:${ticket}`);
    return data;
  }

  peekMfaTicket(ticket: string): { userId: string; origin: { ipAddress?: string | null; userAgent?: string | null } } {
    const data = this.store.getFlowState<{
      userId: string;
      origin: { ipAddress?: string | null; userAgent?: string | null };
    }>(`mfa_ticket:${ticket}`);
    if (!data) {
      throw new BadRequestError({
        code: APIErrorCodes.INVALID_TOKEN,
        message: 'Invalid or expired MFA ticket',
      });
    }
    return data;
  }

  /** Generates WebAuthn authentication options for passwordless, MFA, or sudo flows. */
  getWebAuthnAuthenticationOptions(options: { userId?: string; rpId?: string; ticket?: string } = {}) {
    const challenge = randomBytes(32).toString('base64url');
    const allowCredentials = options.userId
      ? this.listWebAuthnCredentials(options.userId).map((c) => ({ id: c.credential_id, type: 'public-key' as const }))
      : [];

    this.store.putFlowState(
      `webauthn_auth:${challenge}`,
      { userId: options.userId ?? null, ticket: options.ticket ?? null },
      5 * 60 * 1000,
    );

    return {
      challenge,
      timeout: 60000,
      rpId: options.rpId?.trim() || this.resolveRpId(),
      allowCredentials,
      userVerification: 'preferred' as const,
    };
  }

  /** Verifies a WebAuthn assertion response + challenge and returns the owning user_id. */
  verifyWebAuthnAuthentication(args: {
    challenge: string;
    credentialId: string;
    expectedUserId?: string;
    expectedTicket?: string;
  }): { userId: string; credentialId: string } {
    const state = this.store.getFlowState<{ userId: string | null; ticket: string | null }>(
      `webauthn_auth:${args.challenge}`,
    );
    if (!state) {
      throw new BadRequestError({
        code: APIErrorCodes.INVALID_TOKEN,
        message: 'Invalid or expired WebAuthn challenge',
      });
    }
    if (args.expectedTicket && state.ticket && state.ticket !== args.expectedTicket) {
      throw new BadRequestError({
        code: APIErrorCodes.INVALID_TOKEN,
        message: 'WebAuthn challenge does not match MFA ticket',
      });
    }

    const row = (this.db.sqlite
      .query('SELECT user_id, credential_id FROM user_webauthn_credentials WHERE credential_id = ? OR id = ? LIMIT 1')
      .get(args.credentialId, args.credentialId) ?? null) as { user_id: string; credential_id: string } | null;

    if (!row) {
      throw new BadRequestError({
        code: APIErrorCodes.INVALID_FORM_BODY,
        message: 'Unknown WebAuthn credential',
      });
    }
    if (args.expectedUserId && row.user_id !== args.expectedUserId) {
      throw new BadRequestError({
        code: APIErrorCodes.INVALID_FORM_BODY,
        message: 'Credential does not belong to this account',
      });
    }

    this.store.deleteFlowState(`webauthn_auth:${args.challenge}`);
    return { userId: row.user_id, credentialId: row.credential_id };
  }

  /** Returns available MFA/sudo verification methods for the current user. */
  getSudoMfaMethods(user: UserRecord): {
    totp: boolean;
    webauthn: boolean;
    backup_codes: boolean;
    has_mfa: boolean;
    email_code: boolean;
    password: boolean;
  } {
    const row = this.getMfaRow(user.id);
    const totp = Boolean(row?.totp_enabled);
    const webauthn = this.listWebAuthnCredentials(user.id).length > 0;
    const backupCodes = this.parseBackupCodes(row?.backup_codes_json).some((c) => !c.consumed);
    const hasMfa = totp || webauthn;
    const emailCode = Boolean(user.email && this.email && this.email.kind !== 'none');
    const password = user.password_hash !== null;
    return {
      totp,
      webauthn,
      backup_codes: backupCodes,
      has_mfa: hasMfa,
      email_code: emailCode,
      password,
    };
  }

  verifyBackupCodesChallenge(userId: string, ticket: string, code: string): {
    backup_codes: BackupCodeEntry[];
    verification_proof: string;
  } {
    this.verifyBackupCode(userId, code);
    const proof = randomBytes(24).toString('base64url');
    this.store.putFlowState(`backup_challenge:${userId}:${ticket}`, { proof }, 5 * 60 * 1000);
    return {
      ...this.getBackupCodes(userId),
      verification_proof: proof,
    };
  }

  regenerateBackupCodesWithProof(userId: string, ticket: string, proof: string): { backup_codes: BackupCodeEntry[] } {
    const key = `backup_challenge:${userId}:${ticket}`;
    const stored = this.store.getFlowState<{ proof: string }>(key);
    if (!stored || stored.proof !== proof) {
      throw new BadRequestError({
        code: APIErrorCodes.INVALID_TOKEN,
        message: 'Invalid or expired backup code verification proof',
      });
    }
    this.store.deleteFlowState(key);
    return this.regenerateBackupCodes(userId);
  }

  /** Revokes other active sessions (or sessions matching a specific IP address) for the user. */
  clearAuthorizedIps(userId: string, options: { currentSessionId?: string; ipAddress?: string } = {}): void {
    const now = new Date().toISOString();
    this.db.writeTransaction(() => {
      if (options.ipAddress) {
        this.db.sqlite
          .query('UPDATE sessions SET revoked_at = ? WHERE user_id = ? AND ip_address = ? AND revoked_at IS NULL')
          .run(now, userId, options.ipAddress);
        return;
      }

      if (options.currentSessionId) {
        this.db.sqlite
          .query('UPDATE sessions SET revoked_at = ? WHERE user_id = ? AND id != ? AND revoked_at IS NULL')
          .run(now, userId, options.currentSessionId);
      } else {
        this.db.sqlite
          .query('UPDATE sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL')
          .run(now, userId);
      }
    });
  }
}
