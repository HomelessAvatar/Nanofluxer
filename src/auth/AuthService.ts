// SPDX-License-Identifier: AGPL-3.0-or-later

import { createHash, randomBytes, randomInt } from 'node:crypto';
import type { AppConfig } from '../config/Config';
import { APIErrorCodes, InviteTypes } from '../core/Constants';
import {
  BadRequestError,
  ForbiddenError,
  NotFoundError,
  RateLimitError,
  ValidationError,
} from '../core/Errors';
import type { SnowflakeGenerator } from '../core/Snowflake';
import type { AppDatabase } from '../db/Database';
import type { EmailDriver } from '../email/EmailDriver';
import { getInstanceSettings } from '../instance/InstanceController';
import type { EphemeralStore } from '../runtime/EphemeralStore';
import type { EventBus } from '../runtime/EventBus';

export interface UserRecord {
  id: string;
  username: string;
  discriminator: string;
  global_name: string | null;
  email: string | null;
  email_verified: number;
  password_hash: string | null;
  avatar_hash: string | null;
  banner_hash: string | null;
  bio: string | null;
  pronouns: string | null;
  accent_color: number | null;
  flags: number;
  is_bot: number;
  is_instance_admin: number;
  disabled: number;
  /** Set when the owner disabled the account; the next successful sign-in lifts it. */
  self_disabled: number;
  date_of_birth: string | null;
  created_at: string;
  updated_at: string;
}

export interface SessionRecord {
  id: string;
  user_id: string;
  token_hash: string;
  user_agent: string | null;
  ip_address: string | null;
  intents: number;
  expires_at: string | null;
  revoked_at: string | null;
  created_at: string;
  last_used_at: string | null;
}

export interface UserPartialResponse {
  id: string;
  username: string;
  discriminator: string;
  global_name: string | null;
  avatar: string | null;
  avatar_color: number | null;
  bot?: boolean;
  system?: boolean;
  flags: number;
}

export interface UserPrivateResponse extends UserPartialResponse {
  is_staff: boolean;
  acls: string[];
  traits: string[];
  email: string | null;
  email_bounced: boolean;
  has_verified_phone: boolean;
  bio: string | null;
  pronouns: string | null;
  accent_color: number | null;
  banner: string | null;
  banner_color: number | null;
  mfa_enabled: boolean;
  authenticator_types: number[];
  verified: boolean;
  premium_type: number;
  premium_since: string | null;
  premium_until: string | null;
  premium_will_cancel: boolean;
  premium_billing_cycle: string | null;
  premium_lifetime_sequence: number | null;
  premium_grace_ends_at: string | null;
  premium_discriminator: boolean;
  hidden_profile_badges: string[];
  premium_badge_hidden: boolean;
  premium_badge_masked: boolean;
  premium_badge_timestamp_hidden: boolean;
  premium_badge_sequence_hidden: boolean;
  premium_purchase_disabled: boolean;
  premium_enabled_override: boolean;
  premium_perks_disabled: boolean;
  password_last_changed_at: string | null;
  last_voice_activity_sharing_change_at: string | null;
  required_actions: string[];
  nsfw_allowed: boolean;
  has_dismissed_premium_onboarding: boolean;
  has_ever_purchased: boolean;
  has_unread_gift_inventory: boolean;
  unread_gift_inventory_count: number;
  pending_bulk_message_deletion: null;
  terms_agreed_at: string | null;
  privacy_agreed_at: string | null;
  claimed: boolean;
  has_password: boolean;
  date_of_birth_required: boolean;
  is_instance_admin: boolean;
}

export interface UserSettingsResponse {
  status: string;
  status_resets_at: string | null;
  status_resets_to: string | null;
  theme: string;
  locale: string;
  regional_format: string | null;
  restricted_guilds: string[];
  bot_restricted_guilds: string[];
  default_guilds_restricted: boolean;
  bot_default_guilds_restricted: boolean;
  inline_attachment_media: boolean;
  inline_embed_media: boolean;
  gif_auto_play: boolean;
  render_embeds: boolean;
  render_reactions: boolean;
  animate_emoji: boolean;
  animate_stickers: number;
  render_spoilers: number;
  message_display_compact: boolean;
  friend_source_flags: number;
  incoming_call_flags: number;
  group_dm_add_permission_flags: number;
  guild_folders: unknown[];
  custom_status: unknown | null;
  afk_timeout: number;
  time_format: number;
  timestamp_format: number;
  developer_mode: boolean;
  trusted_domains: string[];
  default_hide_muted_channels: boolean;
  sensitive_content_friend_dm_filter: number;
  sensitive_content_non_friend_dm_filter: number;
  sensitive_content_guild_filter: number;
  allow_mature_content_on_ios: boolean;
  suppress_unprivileged_self_mentions: boolean;
  suppress_unprivileged_self_mentions_bypass_user_ids: string[];
  staff_dm_access_user_ids: string[];
  synced_preferences: string;
  profile_privacy: number;
  default_share_voice_activity: boolean;
  privacy_setup_version: number;
  privacy_setup_completed_at: string | null;
  [key: string]: unknown;
}

export interface UserGuildSettingsResponse {
  guild_id: string | null;
  message_notifications: number;
  muted: boolean;
  mute_config: { end_time: string | null; selected_time_window: number } | null;
  mobile_push: boolean;
  suppress_everyone: boolean;
  suppress_roles: boolean;
  hide_muted_channels: boolean;
  channel_overrides: Record<string, unknown> | null;
  unread_badges: number | null;
  version: number;
  [key: string]: unknown;
}

export interface UserProfileWireResponse {
  user: UserPartialResponse;
  user_profile: {
    bio: string | null;
    pronouns: string | null;
    banner: string | null;
    banner_color: number | null;
    accent_color: number | null;
  };
  guild_member_profile: null;
  timezone_offset: number | null;
  guild_member?: {
    user: UserPartialResponse;
    nick: string | null;
    avatar: string | null;
    banner: string | null;
    roles: string[];
    joined_at: string;
    mute: boolean;
    deaf: boolean;
  };
  profile_badges: unknown[];
  hidden_profile_badge_count: number;
  mutual_friends: UserPartialResponse[];
  mutual_guilds: Array<{ id: string; nick: string | null }>;
  connected_accounts: unknown[];
}

export interface SessionClientInfo {
  platform: string | null;
  os: string | null;
  browser: string | null;
  device: 'mobile' | 'desktop';
  location: {
    city?: string | null;
    region?: string | null;
    country?: string | null;
  } | null;
}

export function parseSessionClientInfo(userAgent: string | null | undefined): SessionClientInfo | null {
  const ua = (userAgent ?? '').trim();
  if (!ua) return null;

  const isMobile = /android|iphone|ipad|ipod|mobile|flutter/i.test(ua);
  const os = /android/i.test(ua)
    ? 'Android'
    : /iphone|ipad|ipod|ios/i.test(ua)
      ? 'iOS'
      : /windows/i.test(ua)
        ? 'Windows'
        : /mac os|macos/i.test(ua)
          ? 'macOS'
          : /linux/i.test(ua)
            ? 'Linux'
            : null;
  const isNativeFluxer = /^Fluxer (Android|iOS|Linux|Desktop|Client)(?=[/ ]|$)/i.test(ua);
  const browser = isNativeFluxer
    ? null
    : /edg\//i.test(ua)
      ? 'Edge'
      : /firefox\//i.test(ua)
        ? 'Firefox'
        : /chrome\//i.test(ua)
          ? 'Chrome'
          : /safari\//i.test(ua)
            ? 'Safari'
            : ua.slice(0, 32);
  const platform = isNativeFluxer
    ? os
      ? `Nanofluxer ${os}`
      : /^Fluxer Desktop(?=[/ ]|$)/i.test(ua)
        ? 'Nanofluxer Desktop'
        : 'Nanofluxer'
    : browser ?? os;

  return {
    platform,
    os,
    browser,
    device: isMobile ? 'mobile' : 'desktop',
    location: null,
  };
}

export interface AuthSessionSummary {
  id_hash: string;
  client_info: SessionClientInfo | null;
  masked_ip: string | null;
  approx_last_used_at: string | null;
  current: boolean;
}

export interface UpdateCurrentUserInput {
  username?: string;
  discriminator?: string;
  global_name?: string | null;
  bio?: string | null;
  pronouns?: string | null;
  accent_color?: number | null;
  avatar?: string | null;
  banner?: string | null;
  password?: string;
  new_password?: string;
}

export interface AuthTokenResult {
  token: string;
  user_id: string;
  user: UserPartialResponse;
}

export interface MfaLoginTicketResult {
  mfa: true;
  ticket: string;
  allowed_methods: string[];
  totp: boolean;
  webauthn: boolean;
  backup_codes: boolean;
}

export type LoginResult = AuthTokenResult | MfaLoginTicketResult;

export interface RegisterInput {
  email?: string;
  username?: string;
  global_name?: string;
  password?: string;
  date_of_birth?: string;
  consent?: boolean;
  invite_code?: string | null;
  registration_url_code?: string | null;
}

export interface LoginInput {
  email?: string;
  login?: string;
  password: string;
}

export interface SessionOrigin {
  ipAddress?: string | null;
  userAgent?: string | null;
}

/** Authenticator type IDs used by Fluxer clients. */
const AUTHENTICATOR_TYPE_TOTP = 0;
const AUTHENTICATOR_TYPE_WEBAUTHN = 2;

const FLOW_CODE_ATTEMPT_LIMIT = 10;
const FLOW_CODE_ATTEMPT_WINDOW_MS = 10 * 60 * 1000;
const FLOW_TTL_MS = 15 * 60 * 1000;
const FLOW_RESEND_DELAY_MS = 30 * 1000;

interface EmailChangeFlow {
  userId: string;
  bounced: boolean;
  passwordVerified: boolean;
  originalProof: string | null;
  originalCodeHash: string | null;
  newEmail: string | null;
  newCodeHash: string | null;
}

interface EmailChangeToken {
  userId: string;
  newEmail: string;
  emailVerified: boolean;
  passwordVerified: boolean;
}

interface PasswordChangeFlow {
  userId: string;
  passwordVerified: boolean;
  proof: string | null;
  codeHash: string | null;
}

export interface AuthServiceDeps {
  db: AppDatabase;
  config: AppConfig;
  snowflakes: SnowflakeGenerator;
  store: EphemeralStore;
  email: EmailDriver;
  bus?: EventBus;
  loginFailureLimit?: number;
  loginFailureWindowMs?: number;
}

const BASE62_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
const EMAIL_VERIFY_TTL_MS = 24 * 60 * 60 * 1000;
const PASSWORD_RESET_TTL_MS = 60 * 60 * 1000;
const LOGIN_FAILURE_LIMIT = 30;
const LOGIN_FAILURE_WINDOW_MS = 15 * 60 * 1000;

function createDefaultUserSettings(): UserSettingsResponse {
  return {
    status: 'online',
    status_resets_at: null,
    status_resets_to: null,
    theme: 'dark',
    locale: 'en-US',
    regional_format: null,
    restricted_guilds: [],
    bot_restricted_guilds: [],
    default_guilds_restricted: false,
    bot_default_guilds_restricted: false,
    inline_attachment_media: true,
    inline_embed_media: true,
    gif_auto_play: true,
    render_embeds: true,
    render_reactions: true,
    animate_emoji: true,
    animate_stickers: 0,
    render_spoilers: 0,
    message_display_compact: false,
    friend_source_flags: 14,
    incoming_call_flags: 0,
    group_dm_add_permission_flags: 0,
    guild_folders: [],
    custom_status: null,
    afk_timeout: 300,
    time_format: 0,
    timestamp_format: 0,
    developer_mode: false,
    trusted_domains: [],
    default_hide_muted_channels: false,
    sensitive_content_friend_dm_filter: 1,
    sensitive_content_non_friend_dm_filter: 1,
    sensitive_content_guild_filter: 1,
    allow_mature_content_on_ios: false,
    suppress_unprivileged_self_mentions: false,
    suppress_unprivileged_self_mentions_bypass_user_ids: [],
    staff_dm_access_user_ids: [],
    synced_preferences: '',
    profile_privacy: 0,
    default_share_voice_activity: false,
    privacy_setup_version: 0,
    privacy_setup_completed_at: null,
  };
}

function createDefaultUserGuildSettings(guildId: string | null): UserGuildSettingsResponse {
  return {
    guild_id: guildId,
    // 3 inherits the guild default.
    message_notifications: 3,
    muted: false,
    mute_config: null,
    mobile_push: true,
    suppress_everyone: false,
    suppress_roles: false,
    hide_muted_channels: false,
    channel_overrides: {},
    unread_badges: null,
    version: 0,
  };
}

export function hashSessionId(sessionId: string): string {
  return createHash('sha256').update(sessionId, 'utf8').digest('base64url');
}

function maskIpAddress(ip: string | null): string | null {
  if (!ip) return null;
  if (ip.includes('.')) {
    const parts = ip.split('.');
    if (parts.length === 4) {
      return `${parts[0]}.${parts[1]}.*.*`;
    }
  }
  if (ip.includes(':')) {
    const parts = ip.split(':');
    return `${parts.slice(0, 2).join(':')}:*`;
  }
  return '***';
}

export function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function generateSessionToken(): string {
  const bytes = randomBytes(36);
  let out = 'flx_';
  for (let i = 0; i < 36; i++) {
    out += BASE62_ALPHABET[bytes[i]! % BASE62_ALPHABET.length];
  }
  return out;
}

function generateEmailToken(): string {
  return randomBytes(32).toString('hex');
}

function isExpired(expiresAt: string | null): boolean {
  if (!expiresAt) return false;
  const parsed = Date.parse(expiresAt);
  return Number.isNaN(parsed) || parsed <= Date.now();
}

function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

export function sanitizeUsernameSeed(raw: string): string {
  const cleaned = raw
    .trim()
    .replace(/[^a-zA-Z0-9_]/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 24);
  if (!cleaned || cleaned.toLowerCase() === 'everyone' || cleaned.toLowerCase() === 'here') {
    return 'user';
  }
  return cleaned;
}

function calculateAgeYears(dateOfBirth: string): number | null {
  const match = dateOfBirth.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const now = new Date();
  let age = now.getUTCFullYear() - year;
  const currentMonth = now.getUTCMonth() + 1;
  const currentDay = now.getUTCDate();
  if (currentMonth < month || (currentMonth === month && currentDay < day)) {
    age -= 1;
  }
  return age;
}

/** Whether an administrator blocked the account, as opposed to its owner pausing it. */
export function isLockedOut(user: Pick<UserRecord, 'disabled' | 'self_disabled'>): boolean {
  return Boolean(user.disabled) && !user.self_disabled;
}

/** Handles local argon2id authentication, sessions, registration modes, and verification/reset email tokens. */
export class AuthService {
  private readonly db: AppDatabase;
  private readonly config: AppConfig;
  private readonly snowflakes: SnowflakeGenerator;
  private readonly store: EphemeralStore;
  private readonly email: EmailDriver;
  private readonly bus?: EventBus;
  private readonly loginFailureLimit: number;
  private readonly loginFailureWindowMs: number;
  private dummyHashPromise: Promise<string> | null = null;

  constructor(deps: AuthServiceDeps) {
    this.db = deps.db;
    this.config = deps.config;
    this.snowflakes = deps.snowflakes;
    this.store = deps.store;
    this.email = deps.email;
    this.bus = deps.bus;
    this.loginFailureLimit = deps.loginFailureLimit ?? LOGIN_FAILURE_LIMIT;
    this.loginFailureWindowMs = deps.loginFailureWindowMs ?? LOGIN_FAILURE_WINDOW_MS;
  }

  private getDummyHash(): Promise<string> {
    this.dummyHashPromise ??= Bun.password.hash('nanofluxer-dummy-password', { algorithm: 'argon2id' });
    return this.dummyHashPromise;
  }

  toPartialUser(user: UserRecord): UserPartialResponse {
    return {
      id: user.id,
      username: user.username,
      discriminator: user.discriminator,
      global_name: user.global_name,
      avatar: user.avatar_hash,
      avatar_color: null,
      ...(user.is_bot ? { bot: true } : {}),
      flags: user.flags,
    };
  }

  toPrivateUser(user: UserRecord): UserPrivateResponse {
    const traits: string[] = [];
    if (this.db.sqlite.query('SELECT 1 FROM user_oidc_links WHERE user_id = ? LIMIT 1').get(user.id)) {
      traits.push('sso', 'sso_identity:oidc');
    }
    if (this.db.sqlite.query('SELECT 1 FROM user_webauthn_credentials WHERE user_id = ? LIMIT 1').get(user.id)) {
      traits.push('passkey');
    }
    const authenticatorTypes = this.getSecondFactors(user.id).types;

    return {
      ...this.toPartialUser(user),
      is_staff: Boolean(user.is_instance_admin),
      acls: user.is_instance_admin ? ['*'] : [],
      traits,
      email: user.email,
      email_bounced: false,
      has_verified_phone: false,
      bio: user.bio,
      pronouns: user.pronouns,
      accent_color: user.accent_color,
      banner: user.banner_hash,
      banner_color: null,
      mfa_enabled: authenticatorTypes.length > 0,
      authenticator_types: authenticatorTypes,
      verified: Boolean(user.email_verified),
      premium_type: 0,
      premium_since: null,
      premium_until: null,
      premium_will_cancel: false,
      premium_billing_cycle: null,
      premium_lifetime_sequence: null,
      premium_grace_ends_at: null,
      premium_discriminator: false,
      hidden_profile_badges: [],
      premium_badge_hidden: false,
      premium_badge_masked: false,
      premium_badge_timestamp_hidden: false,
      premium_badge_sequence_hidden: false,
      premium_purchase_disabled: false,
      premium_enabled_override: false,
      premium_perks_disabled: false,
      password_last_changed_at: null,
      last_voice_activity_sharing_change_at: null,
      required_actions: [],
      nsfw_allowed: true,
      has_dismissed_premium_onboarding: false,
      has_ever_purchased: false,
      has_unread_gift_inventory: false,
      unread_gift_inventory_count: 0,
      pending_bulk_message_deletion: null,
      terms_agreed_at: user.created_at,
      privacy_agreed_at: user.created_at,
      claimed: Boolean(user.email || user.password_hash),
      has_password: Boolean(user.password_hash),
      date_of_birth_required: false,
      is_instance_admin: Boolean(user.is_instance_admin),
    };
  }

  emitUserUpdate(userId: string): void {
    const user = this.getUserById(userId);
    if (!user) return;
    this.bus?.emit('USER_UPDATE', { ...this.toPrivateUser(user) });
  }

  getUserById(userId: string): UserRecord | null {
    return (
      (this.db.sqlite.query('SELECT * FROM users WHERE id = ?').get(userId) as UserRecord | null) ?? null
    );
  }

  getUserByEmail(email: string): UserRecord | null {
    return (
      (this.db.sqlite
        .query('SELECT * FROM users WHERE LOWER(email) = ?')
        .get(normalizeEmail(email)) as UserRecord | null) ?? null
    );
  }

  private resolveAvailableUsername(requested: string | undefined, globalName: string | undefined, email: string): string {
    if (requested !== undefined) {
      const existing = this.db.sqlite
        .query("SELECT id FROM users WHERE LOWER(username) = LOWER(?) AND discriminator = '0000'")
        .get(requested);
      if (existing) {
        throw ValidationError.fromPath('username', APIErrorCodes.USERNAME_NOT_AVAILABLE, 'Username is not available');
      }
      return requested;
    }

    const base = sanitizeUsernameSeed(globalName ?? email.split('@')[0] ?? 'user');
    let candidate = base;
    for (let attempt = 0; attempt < 20; attempt++) {
      const existing = this.db.sqlite
        .query("SELECT id FROM users WHERE LOWER(username) = LOWER(?) AND discriminator = '0000'")
        .get(candidate);
      if (!existing) {
        return candidate;
      }
      const suffix = randomBytes(2).readUInt16BE(0) % 10000;
      candidate = `${base.slice(0, 26)}_${suffix}`;
    }
    throw ValidationError.fromPath('username', APIErrorCodes.USERNAME_NOT_AVAILABLE, 'Username is not available');
  }

  async register(input: RegisterInput, origin: SessionOrigin = {}): Promise<AuthTokenResult> {
    const regMode = getInstanceSettings(this.db, this.config).registration_mode;
    if (regMode === 'sso_only') {
      throw new ForbiddenError({
        code: APIErrorCodes.SSO_REQUIRED,
        message: 'Local registration is disabled; please sign in with SSO',
      });
    }

    if (regMode === 'invite_only' && !input.invite_code?.trim()) {
      throw new ForbiddenError({
        code: APIErrorCodes.REGISTRATION_CLOSED,
        message: 'Registration requires an invite code',
      });
    }

    if (!input.email) {
      throw ValidationError.fromPath('email', 'EMAIL_IS_REQUIRED', 'Email is required');
    }
    if (!input.password) {
      throw ValidationError.fromPath('password', APIErrorCodes.REGISTRATION_CREDENTIAL_REQUIRED, 'Password is required');
    }

    if (input.date_of_birth !== undefined) {
      const age = calculateAgeYears(input.date_of_birth);
      if (age === null) {
        throw ValidationError.fromPath('date_of_birth', 'INVALID_FORMAT', 'Invalid date of birth');
      }
      if (age < this.config.registration.minAge) {
        throw new ForbiddenError({
          code: APIErrorCodes.ACCOUNT_BELOW_MINIMUM_AGE,
          message: 'Account does not meet minimum age requirement',
        });
      }
    }

    const email = normalizeEmail(input.email);
    const passwordHash = await Bun.password.hash(input.password, { algorithm: 'argon2id' });
    const emailDeliveryEnabled = this.config.email.driver !== 'none';
    const userId = this.snowflakes.generateString();
    const nowIso = new Date().toISOString();

    let verificationToken: string | null = null;
    let joinedGuildId: string | null = null;

    const user = this.db.writeTransaction(() => {
      const existingEmail = this.db.sqlite
        .query('SELECT id FROM users WHERE LOWER(email) = ?')
        .get(email);
      if (existingEmail) {
        throw ValidationError.fromPath('email', 'EMAIL_ALREADY_IN_USE', 'Email is already in use');
      }

      let inviteGuildId: string | null = null;
      const inviteCode = input.invite_code?.trim();
      if (regMode === 'invite_only' || inviteCode) {
        const invite = this.db.sqlite
          .query('SELECT code, type, guild_id, channel_id, max_uses, uses, expires_at FROM invites WHERE code = ?')
          .get(inviteCode ?? '') as {
          code: string;
          type: number;
          guild_id: string | null;
          channel_id: string | null;
          max_uses: number;
          uses: number;
          expires_at: string | null;
        } | null;

        if (
          !invite ||
          invite.type !== InviteTypes.GUILD ||
          isExpired(invite.expires_at) ||
          (invite.max_uses > 0 && invite.uses >= invite.max_uses)
        ) {
          throw new BadRequestError({
            code: APIErrorCodes.UNKNOWN_INVITE,
            message: 'Invalid or expired invite code',
          });
        }
        this.db.sqlite.query('UPDATE invites SET uses = uses + 1 WHERE code = ?').run(invite.code);
        inviteGuildId = invite.guild_id;
      }

      const username = this.resolveAvailableUsername(input.username?.trim(), input.global_name, email);

      this.db.sqlite
        .query(
          `INSERT INTO users (
            id, username, discriminator, global_name, email, email_verified,
            password_hash, date_of_birth, created_at, updated_at
          ) VALUES (?, ?, '0000', ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          userId,
          username,
          input.global_name ?? null,
          email,
          emailDeliveryEnabled ? 0 : 1,
          passwordHash,
          input.date_of_birth ?? null,
          nowIso,
          nowIso,
        );

      if (inviteGuildId) {
        this.db.sqlite
          .query('INSERT OR IGNORE INTO guild_members (guild_id, user_id, joined_at) VALUES (?, ?, ?)')
          .run(inviteGuildId, userId, nowIso);
        joinedGuildId = inviteGuildId;
      }

      if (emailDeliveryEnabled) {
        verificationToken = generateEmailToken();
        const expiresAt = new Date(Date.now() + EMAIL_VERIFY_TTL_MS).toISOString();
        this.db.sqlite
          .query(
            `INSERT INTO email_tokens (id, user_id, token_hash, type, expires_at, created_at)
             VALUES (?, ?, ?, 'verify_email', ?, ?)`,
          )
          .run(this.snowflakes.generateString(), userId, sha256Hex(verificationToken), expiresAt, nowIso);
      }

      return this.getUserById(userId)!;
    });

    if (joinedGuildId) {
      this.bus?.emit('GUILD_MEMBER_ADD', {
        guild_id: joinedGuildId,
        user: this.toPartialUser(user) as unknown as Record<string, unknown>,
        roles: [],
        joined_at: nowIso,
        deaf: false,
        mute: false,
      });
    }

    if (verificationToken) {
      await this.sendVerificationMessage(email, verificationToken);
    }

    return this.createSessionForUser(user, origin);
  }

  async login(input: LoginInput, origin: SessionOrigin = {}): Promise<LoginResult> {
    this.assertLocalSignInAllowed();

    const rawIdentifier = (input.email ?? input.login ?? '').trim();
    const normalized = rawIdentifier.toLowerCase();
    const field: 'email' | 'login' = input.email !== undefined ? 'email' : 'login';
    const ipKey = `login:ip:${origin.ipAddress ?? 'unknown'}`;

    const ipBucket = this.store.peekRateLimit(ipKey, this.loginFailureLimit, this.loginFailureWindowMs, 1);
    if (!ipBucket.allowed) {
      throw new RateLimitError({
        retryAfterSeconds: ipBucket.retryAfterSeconds,
        message: 'Too many failed login attempts',
      });
    }

    const user = normalized.includes('@')
      ? this.getUserByEmail(normalized)
      : ((this.db.sqlite
          .query('SELECT * FROM users WHERE LOWER(username) = ? AND is_bot = 0 ORDER BY discriminator ASC, id ASC LIMIT 1')
          .get(normalized) as UserRecord | null) ?? null);

    if (!user || !user.password_hash) {
      await Bun.password.verify(input.password, await this.getDummyHash());
      this.store.consumeRateLimit(ipKey, this.loginFailureLimit, this.loginFailureWindowMs, 1);
      throw this.invalidCredentialsError(field);
    }

    if (isLockedOut(user)) {
      throw new ForbiddenError({
        code: APIErrorCodes.ACCESS_DENIED,
        message: 'Account is disabled',
      });
    }

    if (user.is_bot) {
      throw new ForbiddenError({
        code: APIErrorCodes.ACCESS_DENIED,
        message: 'Bot accounts cannot sign in with passwords',
      });
    }

    const passwordMatches = await Bun.password.verify(input.password, user.password_hash);
    if (!passwordMatches) {
      this.store.consumeRateLimit(ipKey, this.loginFailureLimit, this.loginFailureWindowMs, 1);
      throw this.invalidCredentialsError(field);
    }

    if (
      getInstanceSettings(this.db, this.config).require_email_verification &&
      this.config.email.driver !== 'none' &&
      !user.email_verified
    ) {
      throw new ForbiddenError({
        code: APIErrorCodes.EMAIL_VERIFICATION_REQUIRED,
        message: 'Email verification required before signing in',
      });
    }

    return this.createMfaChallenge(user, origin) ?? this.createSessionForUser(user, origin);
  }

  /** Rejects password and passkey sign-in while the instance only accepts SSO. */
  assertLocalSignInAllowed(): void {
    if (getInstanceSettings(this.db, this.config).registration_mode === 'sso_only') {
      throw new ForbiddenError({
        code: APIErrorCodes.SSO_REQUIRED,
        message: 'Local sign-in is disabled; please sign in with SSO',
      });
    }
  }

  private getSecondFactors(userId: string): { types: number[]; hasBackupCodes: boolean } {
    const row = this.db.sqlite
      .query('SELECT totp_enabled, webauthn_enabled, backup_codes_json FROM user_mfa WHERE user_id = ?')
      .get(userId) as { totp_enabled: number; webauthn_enabled: number; backup_codes_json: string } | null;
    if (!row) return { types: [], hasBackupCodes: false };
    const types: number[] = [];
    if (row.totp_enabled) types.push(AUTHENTICATOR_TYPE_TOTP);
    if (row.webauthn_enabled) types.push(AUTHENTICATOR_TYPE_WEBAUTHN);
    let hasBackupCodes = false;
    try {
      const parsed = JSON.parse(row.backup_codes_json || '[]') as Array<{ consumed?: boolean }>;
      hasBackupCodes = Array.isArray(parsed) && parsed.some((c) => !c.consumed);
    } catch {
      hasBackupCodes = false;
    }
    return { types, hasBackupCodes };
  }

  /** Issues an MFA ticket when the account has a second factor turned on, otherwise returns null. */
  private createMfaChallenge(user: UserRecord, origin: SessionOrigin): MfaLoginTicketResult | null {
    const { types, hasBackupCodes } = this.getSecondFactors(user.id);
    if (types.length === 0) return null;
    const totp = types.includes(AUTHENTICATOR_TYPE_TOTP);
    const webauthn = Boolean(
      this.db.sqlite.query('SELECT 1 FROM user_webauthn_credentials WHERE user_id = ? LIMIT 1').get(user.id),
    );
    const ticket = randomBytes(24).toString('base64url');
    this.store.putFlowState(`mfa_ticket:${ticket}`, { userId: user.id, origin }, 5 * 60 * 1000);
    return {
      mfa: true,
      ticket,
      allowed_methods: [
        ...(totp ? ['totp'] : []),
        ...(webauthn ? ['webauthn'] : []),
        ...(hasBackupCodes ? ['backup_codes'] : []),
      ],
      totp,
      webauthn,
      backup_codes: hasBackupCodes,
    };
  }

  private invalidCredentialsError(field: 'email' | 'login'): ValidationError {
    return new ValidationError({
      errors: [
        { path: field, code: 'INVALID_LOGIN_OR_PASSWORD', message: 'Invalid login or password' },
        { path: 'password', code: 'INVALID_LOGIN_OR_PASSWORD', message: 'Invalid login or password' },
      ],
    });
  }

  createSessionForUser(user: UserRecord, origin: SessionOrigin = {}): AuthTokenResult {
    const token = generateSessionToken();
    const sessionId = this.snowflakes.generateString();
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const expiresAtIso = new Date(nowMs + 30 * 24 * 60 * 60 * 1000).toISOString();

    this.db.writeTransaction(() => {
      this.db.sqlite
        .query('UPDATE users SET disabled = 0, self_disabled = 0 WHERE id = ? AND self_disabled = 1')
        .run(user.id);
      this.db.sqlite
        .query(
          `INSERT INTO sessions (id, user_id, token_hash, user_agent, ip_address, intents, created_at, last_used_at, expires_at)
           VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?)`,
        )
        .run(
          sessionId,
          user.id,
          sha256Hex(token),
          origin.userAgent ?? null,
          origin.ipAddress ?? null,
          nowIso,
          nowIso,
          expiresAtIso,
        );
    });

    return {
      token,
      user_id: user.id,
      user: this.toPartialUser(user),
    };
  }

  resolveSession(token: string): { session: SessionRecord; user: UserRecord } | null {
    if (!token) return null;
    const tokenHash = sha256Hex(token);
    const session = this.db.sqlite
      .query('SELECT * FROM sessions WHERE token_hash = ? AND revoked_at IS NULL')
      .get(tokenHash) as SessionRecord | null;
    if (!session || isExpired(session.expires_at)) {
      return null;
    }

    const user = this.getUserById(session.user_id);
    if (!user || user.disabled) {
      return null;
    }

    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const nextExpiresAt = new Date(nowMs + 30 * 24 * 60 * 60 * 1000).toISOString();
    this.db.sqlite
      .query('UPDATE sessions SET last_used_at = ?, expires_at = ? WHERE id = ?')
      .run(nowIso, nextExpiresAt, session.id);

    return { session: { ...session, last_used_at: nowIso, expires_at: nextExpiresAt }, user };
  }

  /** Returns the bot user of an `<application id>.<secret>` token while both bot and owner are enabled. */
  resolveBotToken(token: string): UserRecord | null {
    if (!/^\d+\.[\w-]+$/.test(token)) return null;
    const row = this.db.sqlite
      .query(
        `SELECT bot.id FROM bot_applications a
         JOIN users bot ON bot.id = a.bot_user_id AND bot.is_bot = 1 AND bot.disabled = 0
         JOIN users owner ON owner.id = a.owner_id AND owner.disabled = 0
         WHERE a.bot_token_hash = ?`,
      )
      .get(sha256Hex(token)) as { id: string } | null;
    return row && this.getUserById(row.id);
  }

  /** Read-only check that a token still maps to a live session or bot of an enabled account. */
  isSessionActive(token: string): boolean {
    if (token.includes('.')) return this.resolveBotToken(token) !== null;
    const row = this.db.sqlite
      .query(
        `SELECT s.expires_at FROM sessions s
         JOIN users u ON u.id = s.user_id
         WHERE s.token_hash = ? AND s.revoked_at IS NULL AND u.disabled = 0`,
      )
      .get(sha256Hex(token)) as { expires_at: string } | null;
    return row !== null && !isExpired(row.expires_at);
  }

  getEphemeralStore(): EphemeralStore {
    return this.store;
  }

  logout(token: string): void {
    if (!token) return;
    const tokenHash = sha256Hex(token);
    this.db.writeTransaction(() => {
      this.db.sqlite
        .query('UPDATE sessions SET revoked_at = ? WHERE token_hash = ? AND revoked_at IS NULL')
        .run(new Date().toISOString(), tokenHash);
    });
  }

  async verifyEmail(token: string): Promise<void> {
    this.assertEmailDriverEnabled();
    const tokenHash = sha256Hex(token);
    const nowIso = new Date().toISOString();

    this.db.writeTransaction(() => {
      const row = this.db.sqlite
        .query(
          `SELECT id, user_id, expires_at, used_at FROM email_tokens
           WHERE token_hash = ? AND type = 'verify_email'`,
        )
        .get(tokenHash) as {
        id: string;
        user_id: string;
        expires_at: string;
        used_at: string | null;
      } | null;

      if (!row || row.used_at !== null || isExpired(row.expires_at)) {
        throw ValidationError.fromPath('token', APIErrorCodes.INVALID_TOKEN, 'Invalid or expired verification token');
      }

      this.db.sqlite.query('UPDATE email_tokens SET used_at = ? WHERE id = ?').run(nowIso, row.id);
      this.db.sqlite
        .query('UPDATE users SET email_verified = 1, updated_at = ? WHERE id = ?')
        .run(nowIso, row.user_id);
    });
  }

  async resendVerificationEmail(userId: string): Promise<void> {
    this.assertEmailDriverEnabled();
    const user = this.getUserById(userId);
    if (!user || !user.email || user.email_verified) {
      return;
    }

    const token = generateEmailToken();
    const nowIso = new Date().toISOString();
    const expiresAt = new Date(Date.now() + EMAIL_VERIFY_TTL_MS).toISOString();

    this.db.writeTransaction(() => {
      this.db.sqlite
        .query(
          `UPDATE email_tokens SET used_at = ?
           WHERE user_id = ? AND type = 'verify_email' AND used_at IS NULL`,
        )
        .run(nowIso, user.id);

      this.db.sqlite
        .query(
          `INSERT INTO email_tokens (id, user_id, token_hash, type, expires_at, created_at)
           VALUES (?, ?, ?, 'verify_email', ?, ?)`,
        )
        .run(this.snowflakes.generateString(), user.id, sha256Hex(token), expiresAt, nowIso);
    });

    await this.sendVerificationMessage(user.email, token);
  }

  async forgotPassword(rawEmail: string): Promise<void> {
    this.assertEmailDriverEnabled();
    const user = this.getUserByEmail(rawEmail);
    if (!user || !user.email || isLockedOut(user) || user.is_bot) {
      return;
    }

    const token = generateEmailToken();
    const nowIso = new Date().toISOString();
    const expiresAt = new Date(Date.now() + PASSWORD_RESET_TTL_MS).toISOString();

    this.db.writeTransaction(() => {
      this.db.sqlite
        .query(
          `INSERT INTO email_tokens (id, user_id, token_hash, type, expires_at, created_at)
           VALUES (?, ?, ?, 'password_reset', ?, ?)`,
        )
        .run(this.snowflakes.generateString(), user.id, sha256Hex(token), expiresAt, nowIso);
    });

    const baseUrl = this.config.server.publicUrl.replace(/\/+$/, '');
    await this.email.send({
      to: user.email,
      subject: 'Reset your Nanofluxer password',
      text: `Use this token to reset your password: ${token}\n\nReset link: ${baseUrl}/reset-password?token=${token}`,
    });
  }

  validateResetPasswordToken(token: string): { valid: boolean } {
    if (!token) return { valid: false };
    const row = this.db.sqlite
      .query(
        `SELECT expires_at, used_at FROM email_tokens
         WHERE token_hash = ? AND type = 'password_reset'`,
      )
      .get(sha256Hex(token)) as { expires_at: string; used_at: string | null } | null;

    if (!row || row.used_at !== null || isExpired(row.expires_at)) {
      return { valid: false };
    }
    return { valid: true };
  }

  async resetPassword(token: string, newPassword: string, origin: SessionOrigin = {}): Promise<LoginResult> {
    this.assertEmailDriverEnabled();
    this.assertLocalSignInAllowed();
    const tokenHash = sha256Hex(token);
    const passwordHash = await Bun.password.hash(newPassword, { algorithm: 'argon2id' });
    const nowIso = new Date().toISOString();

    const user = this.db.writeTransaction(() => {
      const row = this.db.sqlite
        .query(
          `SELECT id, user_id, expires_at, used_at FROM email_tokens
           WHERE token_hash = ? AND type = 'password_reset'`,
        )
        .get(tokenHash) as {
        id: string;
        user_id: string;
        expires_at: string;
        used_at: string | null;
      } | null;

      if (!row || row.used_at !== null || isExpired(row.expires_at)) {
        throw ValidationError.fromPath('token', APIErrorCodes.INVALID_TOKEN, 'Invalid or expired reset token');
      }

      const targetUser = this.getUserById(row.user_id);
      if (!targetUser || isLockedOut(targetUser) || targetUser.is_bot) {
        throw ValidationError.fromPath('token', APIErrorCodes.INVALID_TOKEN, 'Invalid or expired reset token');
      }

      this.db.sqlite
        .query(
          `UPDATE email_tokens SET used_at = ?
           WHERE user_id = ? AND type = 'password_reset' AND used_at IS NULL`,
        )
        .run(nowIso, row.user_id);

      this.db.sqlite
        .query('UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ?')
        .run(passwordHash, nowIso, row.user_id);

      this.db.sqlite
        .query('UPDATE sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL')
        .run(nowIso, row.user_id);

      return this.getUserById(row.user_id)!;
    });

    return this.createMfaChallenge(user, origin) ?? this.createSessionForUser(user, origin);
  }

  getUserSettings(userId: string): UserSettingsResponse {
    const defaults = createDefaultUserSettings();
    const row = this.db.sqlite
      .query('SELECT settings_json FROM user_settings WHERE user_id = ?')
      .get(userId) as { settings_json: string } | null;

    if (!row) {
      return defaults;
    }

    try {
      const parsed = JSON.parse(row.settings_json) as Record<string, unknown>;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return { ...defaults, ...parsed };
      }
    } catch {
      // Fall back to defaults if stored JSON is corrupted
    }
    return defaults;
  }

  updateUserSettings(userId: string, patch: Record<string, unknown>): UserSettingsResponse {
    const nowIso = new Date().toISOString();
    const updated = this.db.writeTransaction(() => {
      const current = this.getUserSettings(userId);
      const next: UserSettingsResponse = { ...current };

      for (const [key, value] of Object.entries(patch)) {
        if (
          value === undefined ||
          key === '__proto__' ||
          key === 'constructor' ||
          key === 'prototype'
        ) {
          continue;
        }
        next[key] = value;
      }

      this.db.sqlite
        .query(
          `INSERT INTO user_settings (user_id, settings_json, updated_at)
           VALUES (?, ?, ?)
           ON CONFLICT(user_id) DO UPDATE SET
             settings_json = excluded.settings_json,
             updated_at = excluded.updated_at`,
        )
        .run(userId, JSON.stringify(next), nowIso);

      return next;
    });

    this.bus?.emit('USER_SETTINGS_UPDATE', {
      user_id: userId,
      settings: updated,
    });

    return updated;
  }

  setDateOfBirth(userId: string, dateOfBirth: string): UserPrivateResponse {
    this.db.sqlite
      .query('UPDATE users SET date_of_birth = ?, updated_at = ? WHERE id = ?')
      .run(dateOfBirth, new Date().toISOString(), userId);
    const privateUser = this.toPrivateUser(this.getUserById(userId)!);
    this.bus?.emit('USER_UPDATE', { ...privateUser });
    return privateUser;
  }

  async updateCurrentUser(
    userId: string,
    input: UpdateCurrentUserInput,
    currentSessionId?: string,
  ): Promise<UserPrivateResponse> {
    const existing = this.getUserById(userId);
    if (!existing) {
      throw new NotFoundError({ message: 'User not found' });
    }
    if (input.new_password !== undefined && existing.password_hash) {
      this.consumeFlowAttempt(userId);
    }

    let nextPasswordHash = existing.password_hash;
    if (input.new_password !== undefined) {
      if (existing.password_hash) {
        if (!input.password || !(await Bun.password.verify(input.password, existing.password_hash))) {
          throw ValidationError.fromPath('password', APIErrorCodes.INVALID_FORM_BODY, 'Current password is incorrect');
        }
      }
      nextPasswordHash = await Bun.password.hash(input.new_password, { algorithm: 'argon2id' });
    }

    const nextUsername = input.username !== undefined ? input.username.trim() : existing.username;
    const nextDiscriminator = input.discriminator !== undefined ? input.discriminator.trim() : existing.discriminator;
    const nextGlobalName = input.global_name !== undefined ? input.global_name : existing.global_name;
    const nextBio = input.bio !== undefined ? input.bio : existing.bio;
    const nextPronouns = input.pronouns !== undefined ? input.pronouns : existing.pronouns;
    const nextAccentColor = input.accent_color !== undefined ? input.accent_color : existing.accent_color;
    const nextAvatar = input.avatar !== undefined ? input.avatar : existing.avatar_hash;
    const nextBanner = input.banner !== undefined ? input.banner : existing.banner_hash;
    const nowIso = new Date().toISOString();

    const updatedUser = this.db.writeTransaction(() => {
      if (
        nextUsername.toLowerCase() !== existing.username.toLowerCase() ||
        nextDiscriminator !== existing.discriminator
      ) {
        const taken = this.db.sqlite
          .query('SELECT id FROM users WHERE LOWER(username) = LOWER(?) AND discriminator = ? AND id != ?')
          .get(nextUsername, nextDiscriminator, userId) as { id: string } | null;
        if (taken) {
          throw ValidationError.fromPath(
            'username',
            APIErrorCodes.USERNAME_NOT_AVAILABLE,
            'Username and discriminator combination is already taken',
          );
        }
      }

      this.db.sqlite
        .query(
          `UPDATE users
           SET username = ?,
               discriminator = ?,
               global_name = ?,
               bio = ?,
               pronouns = ?,
               accent_color = ?,
               avatar_hash = ?,
               banner_hash = ?,
               password_hash = ?,
               updated_at = ?
           WHERE id = ?`,
        )
        .run(
          nextUsername,
          nextDiscriminator,
          nextGlobalName,
          nextBio,
          nextPronouns,
          nextAccentColor,
          nextAvatar,
          nextBanner,
          nextPasswordHash,
          nowIso,
          userId,
        );
      if (input.new_password !== undefined) {
        this.revokeOtherSessions(userId, currentSessionId);
      }

      return this.getUserById(userId)!;
    });

    const privateUser = this.toPrivateUser(updatedUser);
    this.bus?.emit('USER_UPDATE', { ...privateUser });
    return privateUser;
  }

  getUserProfile(
    viewerId: string,
    targetUserId: string,
    options: { guildId?: string } = {},
  ): UserProfileWireResponse {
    const resolvedId = targetUserId === '@me' ? viewerId : targetUserId;
    const target = this.getUserById(resolvedId);
    if (!target || target.disabled) {
      throw new NotFoundError({ message: 'User not found' });
    }

    const mutualGuilds = this.db.sqlite
      .query(
        `SELECT gm_target.guild_id AS id, gm_target.nick
         FROM guild_members gm_target
         JOIN guild_members gm_viewer ON gm_viewer.guild_id = gm_target.guild_id
         WHERE gm_target.user_id = ? AND gm_viewer.user_id = ?`,
      )
      .all(resolvedId, viewerId) as Array<{ id: string; nick: string | null }>;

    const profile: UserProfileWireResponse = {
      user: this.toPartialUser(target),
      user_profile: {
        bio: target.bio,
        pronouns: target.pronouns,
        banner: target.banner_hash,
        banner_color: null,
        accent_color: target.accent_color,
      },
      guild_member_profile: null,
      timezone_offset: null,
      profile_badges: [],
      hidden_profile_badge_count: 0,
      mutual_friends: [],
      mutual_guilds: mutualGuilds,
      connected_accounts: [],
    };

    if (options.guildId) {
      const member = this.db.sqlite
        .query('SELECT nick, avatar_hash, banner_hash, joined_at, mute, deaf FROM guild_members WHERE guild_id = ? AND user_id = ?')
        .get(options.guildId, resolvedId) as {
        nick: string | null;
        avatar_hash: string | null;
        banner_hash: string | null;
        joined_at: string;
        mute: number;
        deaf: number;
      } | null;

      if (member) {
        const roles = (
          this.db.sqlite
            .query('SELECT role_id FROM member_roles WHERE guild_id = ? AND user_id = ?')
            .all(options.guildId, resolvedId) as Array<{ role_id: string }>
        ).map((r) => r.role_id);

        profile.guild_member = {
          user: this.toPartialUser(target),
          nick: member.nick,
          avatar: member.avatar_hash,
          banner: member.banner_hash,
          roles,
          joined_at: member.joined_at,
          mute: Boolean(member.mute),
          deaf: Boolean(member.deaf),
        };
      }
    }

    return profile;
  }

  getUserGuildSettings(userId: string, rawGuildId: string): UserGuildSettingsResponse {
    const storageGuildId = rawGuildId === '@me' ? '@me' : rawGuildId;
    const responseGuildId = storageGuildId === '@me' ? null : storageGuildId;
    const defaults = createDefaultUserGuildSettings(responseGuildId);
    const row = this.db.sqlite
      .query('SELECT settings_json, version FROM user_guild_settings WHERE user_id = ? AND guild_id = ?')
      .get(userId, storageGuildId) as { settings_json: string; version: number } | null;

    if (!row) {
      return defaults;
    }

    try {
      const parsed = JSON.parse(row.settings_json) as Record<string, unknown>;
      return { ...defaults, ...parsed, guild_id: responseGuildId, version: row.version };
    } catch {
      return { ...defaults, version: row.version };
    }
  }

  listUserGuildSettings(userId: string): UserGuildSettingsResponse[] {
    const rows = this.db.sqlite
      .query('SELECT guild_id, settings_json, version FROM user_guild_settings WHERE user_id = ?')
      .all(userId) as Array<{ guild_id: string; settings_json: string; version: number }>;

    return rows.map((row) => {
      const normalizedGuildId = row.guild_id === '@me' ? null : row.guild_id;
      const defaults = createDefaultUserGuildSettings(normalizedGuildId);
      try {
        const parsed = JSON.parse(row.settings_json) as Record<string, unknown>;
        return { ...defaults, ...parsed, guild_id: normalizedGuildId, version: row.version };
      } catch {
        return { ...defaults, version: row.version };
      }
    });
  }

  updateUserGuildSettings(
    userId: string,
    rawGuildId: string,
    patch: Record<string, unknown>,
  ): UserGuildSettingsResponse {
    const storageGuildId = rawGuildId === '@me' ? '@me' : rawGuildId;
    const responseGuildId = storageGuildId === '@me' ? null : storageGuildId;
    const nowIso = new Date().toISOString();

    const updated = this.db.writeTransaction(() => {
      const row = this.db.sqlite
        .query('SELECT settings_json, version FROM user_guild_settings WHERE user_id = ? AND guild_id = ?')
        .get(userId, storageGuildId) as { settings_json: string; version: number } | null;

      const base = createDefaultUserGuildSettings(responseGuildId);
      let current: UserGuildSettingsResponse = base;
      let nextVersion = 1;

      if (row) {
        nextVersion = row.version + 1;
        try {
          const parsed = JSON.parse(row.settings_json) as Record<string, unknown>;
          current = { ...base, ...parsed, guild_id: responseGuildId };
        } catch {
          current = base;
        }
      }

      const next: UserGuildSettingsResponse = {
        ...current,
        guild_id: responseGuildId,
        version: nextVersion,
      };

      for (const [key, value] of Object.entries(patch)) {
        if (
          value === undefined ||
          key === 'guild_id' ||
          key === 'version' ||
          key === '__proto__' ||
          key === 'constructor' ||
          key === 'prototype'
        ) {
          continue;
        }
        if (
          key === 'channel_overrides' &&
          value &&
          typeof value === 'object' &&
          !Array.isArray(value)
        ) {
          next.channel_overrides = {
            ...(current.channel_overrides ?? {}),
            ...(value as Record<string, unknown>),
          };
        } else {
          (next as Record<string, unknown>)[key] = value;
        }
      }

      this.db.sqlite
        .query(
          `INSERT INTO user_guild_settings (user_id, guild_id, settings_json, version, updated_at)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(user_id, guild_id) DO UPDATE SET
             settings_json = excluded.settings_json,
             version = excluded.version,
             updated_at = excluded.updated_at`,
        )
        .run(userId, storageGuildId, JSON.stringify(next), nextVersion, nowIso);

      return next;
    });

    this.bus?.emit('USER_GUILD_SETTINGS_UPDATE', {
      user_id: userId,
      settings: updated as unknown as Record<string, unknown>,
    });

    return updated;
  }

  getUserNotes(userId: string): Record<string, string> {
    const rows = this.db.sqlite
      .query('SELECT target_user_id, note FROM user_notes WHERE user_id = ?')
      .all(userId) as Array<{ target_user_id: string; note: string }>;
    const notes: Record<string, string> = {};
    for (const row of rows) {
      notes[row.target_user_id] = row.note;
    }
    return notes;
  }

  getUserNote(userId: string, targetUserId: string): { note: string } {
    const target = this.getUserById(targetUserId);
    if (!target) {
      throw new NotFoundError({ message: 'User not found' });
    }
    const row = this.db.sqlite
      .query('SELECT note FROM user_notes WHERE user_id = ? AND target_user_id = ?')
      .get(userId, targetUserId) as { note: string } | null;
    return { note: row?.note ?? '' };
  }

  setUserNote(userId: string, targetUserId: string, note: string | null | undefined): { id: string; note: string | null } {
    const target = this.getUserById(targetUserId);
    if (!target) {
      throw new NotFoundError({ message: 'User not found' });
    }

    const normalized = note?.trim() ? note.trim() : null;
    const nowIso = new Date().toISOString();

    this.db.writeTransaction(() => {
      if (normalized === null) {
        this.db.sqlite
          .query('DELETE FROM user_notes WHERE user_id = ? AND target_user_id = ?')
          .run(userId, targetUserId);
      } else {
        this.db.sqlite
          .query(
            `INSERT INTO user_notes (user_id, target_user_id, note, updated_at)
             VALUES (?, ?, ?, ?)
             ON CONFLICT(user_id, target_user_id) DO UPDATE SET
               note = excluded.note,
               updated_at = excluded.updated_at`,
          )
          .run(userId, targetUserId, normalized, nowIso);
      }
    });

    this.bus?.emit('USER_NOTE_UPDATE', {
      user_id: userId,
      id: targetUserId,
      note: normalized,
    });

    return { id: targetUserId, note: normalized };
  }

  listAuthSessions(userId: string, currentSessionId?: string | null): AuthSessionSummary[] {
    const rows = this.db.sqlite
      .query(
        `SELECT id, user_agent, ip_address, created_at, last_used_at
         FROM sessions
         WHERE user_id = ? AND revoked_at IS NULL
         ORDER BY COALESCE(last_used_at, created_at) DESC`,
      )
      .all(userId) as Array<{
      id: string;
      user_agent: string | null;
      ip_address: string | null;
      created_at: string;
      last_used_at: string | null;
    }>;

    return rows.map((row) => {
      const rawDate = row.last_used_at ?? row.created_at;
      const isoDate = rawDate.includes('T') ? rawDate : `${rawDate.replace(' ', 'T')}Z`;
      return {
        id_hash: hashSessionId(row.id),
        client_info: parseSessionClientInfo(row.user_agent),
        masked_ip: maskIpAddress(row.ip_address),
        approx_last_used_at: isoDate,
        current: Boolean(currentSessionId && row.id === currentSessionId),
      };
    });
  }

  logoutSessions(userId: string, sessionIdHashes: string[]): number {
    if (sessionIdHashes.length === 0) return 0;
    const targetHashes = new Set(sessionIdHashes);
    const nowIso = new Date().toISOString();

    return this.db.writeTransaction(() => {
      const rows = this.db.sqlite
        .query('SELECT id FROM sessions WHERE user_id = ? AND revoked_at IS NULL')
        .all(userId) as Array<{ id: string }>;

      let revoked = 0;
      for (const row of rows) {
        if (targetHashes.has(hashSessionId(row.id))) {
          this.db.sqlite
            .query('UPDATE sessions SET revoked_at = ? WHERE id = ?')
            .run(nowIso, row.id);
          revoked += 1;
        }
      }
      return revoked;
    });
  }

  emitSessionsReplace(userId: string): void {
    this.bus?.emit('SESSIONS_REPLACE', {
      user_id: userId,
      sessions: this.listAuthSessions(userId),
    });
  }

  private assertEmailDriverEnabled(): void {
    if (this.config.email.driver === 'none') {
      throw new BadRequestError({
        code: APIErrorCodes.EMAIL_DELIVERY_OFF,
        message: 'Email delivery is disabled on this instance',
      });
    }
  }

  private async sendVerificationMessage(to: string, token: string): Promise<void> {
    const baseUrl = this.config.server.publicUrl.replace(/\/+$/, '');
    await this.email.send({
      to,
      subject: 'Verify your Nanofluxer email address',
      text: `Verify your email address with token: ${token}\n\nVerification link: ${baseUrl}/verify?token=${token}`,
    });
  }

  private generateVerificationCode(): string {
    return String(randomInt(100000, 1000000));
  }

  private async verifyPasswordIfSet(user: UserRecord, password?: string): Promise<void> {
    if (user.password_hash !== null) {
      if (!password || !(await Bun.password.verify(password, user.password_hash))) {
        throw ValidationError.fromPath('password', APIErrorCodes.INVALID_FORM_BODY, 'Current password is incorrect');
      }
    }
  }

  private async sendFlowCode(to: string, subject: string, code: string): Promise<void> {
    if (this.config.email.driver !== 'none') {
      await this.email.send({
        to,
        subject,
        text: `Your verification code is: ${code}`,
      });
    }
  }

  private revokeOtherSessions(userId: string, keepSessionId?: string): void {
    this.db.sqlite
      .query('UPDATE sessions SET revoked_at = ? WHERE user_id = ? AND id != ? AND revoked_at IS NULL')
      .run(new Date().toISOString(), userId, keepSessionId ?? '');
  }

  /** Counts a guess at an emailed code or current password; throws once the per-account budget is spent. */
  private consumeFlowAttempt(userId: string): void {
    const bucket = this.store.consumeRateLimit(
      `flow_attempt:${userId}`,
      FLOW_CODE_ATTEMPT_LIMIT,
      FLOW_CODE_ATTEMPT_WINDOW_MS,
    );
    if (!bucket.allowed) {
      throw new RateLimitError({
        retryAfterSeconds: bucket.retryAfterSeconds,
        message: 'Too many verification attempts',
      });
    }
  }

  private assertFlowCode(userId: string, code: string, expectedHash: string | null): void {
    this.consumeFlowAttempt(userId);
    if (!expectedHash || sha256Hex(code.trim()) !== expectedHash) {
      throw ValidationError.fromPath('code', APIErrorCodes.INVALID_TOKEN, 'Invalid verification code');
    }
  }

  /** Verifies a password supplied up front; returns false when none was given so the final step must ask for proof. */
  private async checkOptionalPassword(user: UserRecord, password?: string): Promise<boolean> {
    if (user.password_hash === null || password === undefined) return false;
    this.consumeFlowAttempt(user.id);
    await this.verifyPasswordIfSet(user, password);
    return true;
  }

  private canDeliverEmail(): boolean {
    return this.config.email.driver !== 'none';
  }

  private flowCodeTimes(): { expiresAt: string; resendAt: string } {
    const now = Date.now();
    return {
      expiresAt: new Date(now + FLOW_TTL_MS).toISOString(),
      resendAt: new Date(now + FLOW_RESEND_DELAY_MS).toISOString(),
    };
  }

  private getEmailChangeFlow(userId: string, ticket: string): EmailChangeFlow {
    const flow = this.store.getFlowState<EmailChangeFlow>(`email_change:${ticket}`);
    if (!flow || flow.userId !== userId) {
      throw ValidationError.fromPath('ticket', APIErrorCodes.INVALID_TOKEN, 'Invalid or expired email change ticket');
    }
    return flow;
  }

  private putEmailChangeFlow(ticket: string, flow: EmailChangeFlow): void {
    this.store.putFlowState(`email_change:${ticket}`, flow, FLOW_TTL_MS);
  }

  private assertEmailAvailable(email: string, userId: string): void {
    const taken = this.db.sqlite
      .query('SELECT id FROM users WHERE LOWER(email) = LOWER(?) AND id != ?')
      .get(email, userId) as { id: string } | null;
    if (taken) {
      throw ValidationError.fromPath('email', 'EMAIL_ALREADY_IN_USE', 'Email is already in use');
    }
  }

  async startEmailChange(userId: string, password?: string): Promise<Record<string, unknown>> {
    const user = this.getUserById(userId);
    if (!user) {
      throw new NotFoundError({ message: 'User not found' });
    }
    const passwordVerified = await this.checkOptionalPassword(user, password);

    const ticket = randomBytes(24).toString('base64url');
    // Without a mail driver no code can ever arrive, so the current address cannot be challenged.
    const requiresOriginal = Boolean(user.email) && this.canDeliverEmail();
    let originalCodeHash: string | null = null;

    if (user.email && requiresOriginal) {
      const code = this.generateVerificationCode();
      originalCodeHash = sha256Hex(code);
      await this.sendFlowCode(user.email, 'Verify your current email address', code);
    }

    const originalProof = requiresOriginal ? null : randomBytes(24).toString('base64url');
    this.putEmailChangeFlow(ticket, {
      userId: user.id,
      bounced: false,
      passwordVerified,
      originalProof,
      originalCodeHash,
      newEmail: null,
      newCodeHash: null,
    });

    const times = this.flowCodeTimes();
    return {
      ticket,
      require_original: requiresOriginal,
      original_email: user.email,
      original_proof: originalProof,
      original_code_expires_at: requiresOriginal ? times.expiresAt : null,
      resend_available_at: requiresOriginal ? times.resendAt : null,
    };
  }

  verifyOriginalEmailChange(userId: string, ticket: string, code: string): { original_proof: string } {
    const flow = this.getEmailChangeFlow(userId, ticket);
    this.assertFlowCode(userId, code, flow.originalCodeHash);
    const originalProof = randomBytes(24).toString('base64url');
    this.putEmailChangeFlow(ticket, { ...flow, originalProof, originalCodeHash: null });
    return { original_proof: originalProof };
  }

  async resendOriginalEmailChange(userId: string, ticket: string): Promise<void> {
    const user = this.getUserById(userId);
    const flow = this.getEmailChangeFlow(userId, ticket);
    if (!user?.email || flow.originalProof) {
      throw ValidationError.fromPath('ticket', APIErrorCodes.INVALID_TOKEN, 'Invalid or expired email change ticket');
    }
    const code = this.generateVerificationCode();
    this.putEmailChangeFlow(ticket, { ...flow, originalCodeHash: sha256Hex(code) });
    await this.sendFlowCode(user.email, 'Verify your current email address', code);
  }

  private assertOriginalProof(flow: EmailChangeFlow, proof?: string): void {
    if (!flow.originalProof || (proof !== undefined && proof !== flow.originalProof)) {
      throw new BadRequestError({
        code: APIErrorCodes.BAD_REQUEST,
        message: 'Original email must be verified first',
      });
    }
  }

  async requestNewEmailChange(
    userId: string,
    ticket: string,
    rawEmail: string,
    originalProof?: string,
  ): Promise<Record<string, unknown>> {
    const flow = this.getEmailChangeFlow(userId, ticket);
    this.assertOriginalProof(flow, originalProof);
    const newEmail = rawEmail.trim().toLowerCase();
    this.assertEmailAvailable(newEmail, userId);
    return this.issueNewEmailCode(ticket, { ...flow, newEmail });
  }

  private async issueNewEmailCode(
    ticket: string,
    flow: EmailChangeFlow & { newEmail: string },
  ): Promise<Record<string, unknown>> {
    const code = this.generateVerificationCode();
    this.putEmailChangeFlow(ticket, { ...flow, newCodeHash: sha256Hex(code) });
    await this.sendFlowCode(flow.newEmail, 'Verify your new email address', code);
    const times = this.flowCodeTimes();
    return {
      ticket,
      new_email: flow.newEmail,
      new_code_expires_at: times.expiresAt,
      resend_available_at: times.resendAt,
    };
  }

  async requestBouncedNewEmailChange(
    userId: string,
    input: { email: string; password?: string },
  ): Promise<Record<string, unknown>> {
    const user = this.getUserById(userId);
    if (!user) {
      throw new NotFoundError({ message: 'User not found' });
    }
    // Skips the check on the current address, so an up-front password is mandatory here.
    this.consumeFlowAttempt(userId);
    await this.verifyPasswordIfSet(user, input.password);

    const newEmail = input.email.trim().toLowerCase();
    this.assertEmailAvailable(newEmail, userId);
    return this.issueNewEmailCode(randomBytes(24).toString('base64url'), {
      userId: user.id,
      bounced: true,
      passwordVerified: true,
      originalProof: randomBytes(24).toString('base64url'),
      originalCodeHash: null,
      newEmail,
      newCodeHash: null,
    });
  }

  async resendNewEmailChange(userId: string, ticket: string): Promise<void> {
    const flow = this.getEmailChangeFlow(userId, ticket);
    if (!flow.newEmail) {
      throw ValidationError.fromPath('ticket', APIErrorCodes.INVALID_TOKEN, 'Invalid or expired email change ticket');
    }
    await this.issueNewEmailCode(ticket, { ...flow, newEmail: flow.newEmail });
  }

  /** Confirms the code sent to the new address and returns the token that `applyEmailChange` consumes. */
  verifyNewEmailChange(userId: string, ticket: string, code: string, originalProof?: string): { email_token: string } {
    const flow = this.getEmailChangeFlow(userId, ticket);
    this.assertOriginalProof(flow, originalProof);
    if (!flow.newEmail || !flow.newCodeHash) {
      throw ValidationError.fromPath('ticket', APIErrorCodes.INVALID_TOKEN, 'Invalid or expired email change ticket');
    }
    const emailVerified = this.canDeliverEmail();
    if (emailVerified) {
      this.assertFlowCode(userId, code, flow.newCodeHash);
    }

    this.store.deleteFlowState(`email_change:${ticket}`);
    const emailToken = randomBytes(24).toString('base64url');
    this.store.putFlowState<EmailChangeToken>(
      `email_change_token:${emailToken}`,
      { userId, newEmail: flow.newEmail, emailVerified, passwordVerified: flow.passwordVerified },
      FLOW_TTL_MS,
    );
    return { email_token: emailToken };
  }

  verifyBouncedNewEmailChange(userId: string, ticket: string, code: string): UserPrivateResponse {
    if (!this.getEmailChangeFlow(userId, ticket).bounced) {
      throw ValidationError.fromPath('ticket', APIErrorCodes.INVALID_TOKEN, 'Invalid or expired email change ticket');
    }
    return this.applyEmailChange(userId, this.verifyNewEmailChange(userId, ticket, code).email_token);
  }

  /** True when the account password was already confirmed while starting this flow. */
  isFlowPasswordVerified(userId: string, kind: 'email_change_token' | 'password_change', id: string): boolean {
    const flow = this.store.getFlowState<{ userId: string; passwordVerified: boolean }>(`${kind}:${id}`);
    return flow !== undefined && flow.userId === userId && flow.passwordVerified;
  }

  applyEmailChange(userId: string, emailToken: string): UserPrivateResponse {
    const key = `email_change_token:${emailToken}`;
    const change = this.store.getFlowState<EmailChangeToken>(key);
    if (!change || change.userId !== userId) {
      throw ValidationError.fromPath('email_token', APIErrorCodes.INVALID_TOKEN, 'Invalid or expired email change token');
    }

    const updatedUser = this.db.writeTransaction(() => {
      this.assertEmailAvailable(change.newEmail, userId);
      this.db.sqlite
        .query('UPDATE users SET email = ?, email_verified = ?, updated_at = ? WHERE id = ?')
        .run(change.newEmail, change.emailVerified ? 1 : 0, new Date().toISOString(), userId);
      return this.getUserById(userId)!;
    });

    this.store.deleteFlowState(key);
    const privateUser = this.toPrivateUser(updatedUser);
    this.bus?.emit('USER_UPDATE', { ...privateUser });
    return privateUser;
  }

  private getPasswordChangeFlow(userId: string, ticket: string): PasswordChangeFlow {
    const flow = this.store.getFlowState<PasswordChangeFlow>(`password_change:${ticket}`);
    if (!flow || flow.userId !== userId) {
      throw ValidationError.fromPath('ticket', APIErrorCodes.INVALID_TOKEN, 'Invalid or expired password change ticket');
    }
    return flow;
  }

  private putPasswordChangeFlow(ticket: string, flow: PasswordChangeFlow): void {
    this.store.putFlowState(`password_change:${ticket}`, flow, FLOW_TTL_MS);
  }

  async startPasswordChange(userId: string, password?: string): Promise<Record<string, unknown>> {
    const user = this.getUserById(userId);
    if (!user) {
      throw new NotFoundError({ message: 'User not found' });
    }
    const passwordVerified = await this.checkOptionalPassword(user, password);

    const ticket = randomBytes(24).toString('base64url');
    const requiresVerification = Boolean(user.email) && this.canDeliverEmail();
    let codeHash: string | null = null;

    if (user.email && requiresVerification) {
      const code = this.generateVerificationCode();
      codeHash = sha256Hex(code);
      await this.sendFlowCode(user.email, 'Verify your password change request', code);
    }
    this.putPasswordChangeFlow(ticket, {
      userId: user.id,
      passwordVerified,
      proof: requiresVerification ? null : randomBytes(24).toString('base64url'),
      codeHash,
    });

    const times = this.flowCodeTimes();
    return {
      ticket,
      code_expires_at: times.expiresAt,
      resend_available_at: requiresVerification ? times.resendAt : null,
      requires_verification: requiresVerification,
    };
  }

  verifyPasswordChange(userId: string, ticket: string, code: string): { verification_proof: string } {
    const flow = this.getPasswordChangeFlow(userId, ticket);
    if (flow.proof) {
      return { verification_proof: flow.proof };
    }
    this.assertFlowCode(userId, code, flow.codeHash);
    const proof = randomBytes(24).toString('base64url');
    this.putPasswordChangeFlow(ticket, { ...flow, proof, codeHash: null });
    return { verification_proof: proof };
  }

  async resendPasswordChange(userId: string, ticket: string): Promise<void> {
    const user = this.getUserById(userId);
    const flow = this.getPasswordChangeFlow(userId, ticket);
    if (!user?.email || flow.proof) {
      throw ValidationError.fromPath('ticket', APIErrorCodes.INVALID_TOKEN, 'Invalid or expired password change ticket');
    }
    const code = this.generateVerificationCode();
    this.putPasswordChangeFlow(ticket, { ...flow, codeHash: sha256Hex(code) });
    await this.sendFlowCode(user.email, 'Verify your password change request', code);
  }

  /** Stores the new password and signs out every session except the one that made the change. */
  async completePasswordChange(
    userId: string,
    input: { ticket: string; newPassword: string; verificationProof?: string; currentSessionId?: string },
  ): Promise<void> {
    const flow = this.getPasswordChangeFlow(userId, input.ticket);
    if (!flow.proof || (input.verificationProof !== undefined && input.verificationProof !== flow.proof)) {
      throw new BadRequestError({
        code: APIErrorCodes.BAD_REQUEST,
        message: 'Verification code must be verified first',
      });
    }

    const passwordHash = await Bun.password.hash(input.newPassword, { algorithm: 'argon2id' });
    this.db.writeTransaction(() => {
      this.db.sqlite
        .query('UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ?')
        .run(passwordHash, new Date().toISOString(), userId);
      this.revokeOtherSessions(userId, input.currentSessionId);
    });
    this.store.deleteFlowState(`password_change:${input.ticket}`);
    this.emitSessionsReplace(userId);
  }

  getSessionIdHash(sessionId: string): string {
    return hashSessionId(sessionId);
  }
}
