// SPDX-License-Identifier: AGPL-3.0-or-later

import type { AppConfig } from '../config/Config';
import { APIErrorCodes, THREAD_CHANNEL_TYPES } from '../core/Constants';
import { BadRequestError, NotFoundError } from '../core/Errors';
import { canViewChannel } from '../message/MessageService';
import type { SnowflakeGenerator } from '../core/Snowflake';
import type { AppDatabase } from '../db/Database';
import type { PushDiscoveryConfig } from '../instance/InstanceController';
import type { EphemeralStore } from '../runtime/EphemeralStore';
import type { DomainEventMap, EventBus } from '../runtime/EventBus';
import {
  encryptAes128Gcm,
  generateVapidKeyPair,
  signPkcs8Jwt,
  signVapidJwt,
  type VapidKeyPair,
} from './WebPushCrypto';

export const MAX_PUSH_PAYLOAD_BYTES = 2713;
const DEFAULT_PUSH_TTL_SECONDS = 86_400;
const VAPID_PUBLIC_CONFIG_KEY = 'push.vapid_public_key';
const VAPID_PRIVATE_CONFIG_KEY = 'push.vapid_private_key';

export type PushPlatform = 'web' | 'unifiedpush' | 'fcm' | 'apns';

export interface PushSubscriptionRow {
  id: string;
  user_id: string;
  platform: PushPlatform;
  endpoint: string | null;
  p256dh: string | null;
  auth: string | null;
  device_token: string | null;
  user_agent: string | null;
  created_at: string;
  updated_at: string;
}

export interface SubscribeInput {
  platform: PushPlatform;
  endpoint?: string;
  keys?: {
    p256dh?: string;
    auth?: string;
  };
  p256dh?: string;
  auth?: string;
  device_token?: string;
  user_agent?: string;
}

export interface RotateInput {
  subscription_id?: string;
  old_endpoint?: string;
  platform?: PushPlatform;
  endpoint?: string;
  keys?: {
    p256dh?: string;
    auth?: string;
  };
  p256dh?: string;
  auth?: string;
  device_token?: string;
  user_agent?: string;
}

export interface PushNotificationPayload {
  type: 'MESSAGE_CREATE' | 'CALL_RING';
  title: string;
  body: string;
  channel_id: string;
  guild_id?: string | null;
  message_id?: string;
  author_id?: string;
  icon?: string;
  media?: string;
  [key: string]: unknown;
}

export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export interface PushDispatcherDeps {
  db: AppDatabase;
  config: AppConfig;
  bus?: EventBus;
  store: EphemeralStore;
  snowflakes?: SnowflakeGenerator;
  fetchFn?: FetchLike;
}

interface FcmServiceAccount {
  client_email: string;
  private_key: string;
}

const textEncoder = new TextEncoder();

function utf8ByteLength(value: string): number {
  return textEncoder.encode(value).byteLength;
}

function truncateUtf8ToBytes(value: string, maxBytes: number): string {
  if (maxBytes <= 0) return '';
  if (utf8ByteLength(value) <= maxBytes) return value;

  let usedBytes = 0;
  let result = '';
  for (const ch of value) {
    const chBytes = textEncoder.encode(ch).byteLength;
    if (usedBytes + chBytes > maxBytes) {
      break;
    }
    result += ch;
    usedBytes += chBytes;
  }
  return result;
}

/**
 * Enforces the 2713-byte UTF-8 push payload limit:
 * strips optional `icon`/`media` fields first, then truncates `body` safely at UTF-8 code-point boundaries.
 */
export function enforcePushPayloadLimit(
  payload: PushNotificationPayload,
  maxBytes = MAX_PUSH_PAYLOAD_BYTES,
): Uint8Array {
  const initialJson = JSON.stringify(payload);
  if (utf8ByteLength(initialJson) <= maxBytes) {
    return textEncoder.encode(initialJson);
  }

  const stripped: PushNotificationPayload = { ...payload };
  delete stripped.icon;
  delete stripped.media;
  delete stripped.avatar;
  delete stripped.image;

  const strippedJson = JSON.stringify(stripped);
  if (utf8ByteLength(strippedJson) <= maxBytes) {
    return textEncoder.encode(strippedJson);
  }

  const emptyBodyJson = JSON.stringify({ ...stripped, body: '' });
  const emptyBodyBytes = utf8ByteLength(emptyBodyJson);
  const availableBodyBytes = Math.max(0, maxBytes - emptyBodyBytes);

  let candidateBody = truncateUtf8ToBytes(stripped.body, availableBodyBytes);
  let finalJson = JSON.stringify({ ...stripped, body: candidateBody });

  // Account for JSON string escaping (e.g. quotes or control chars expanding byte length)
  while (utf8ByteLength(finalJson) > maxBytes && candidateBody.length > 0) {
    const chars = Array.from(candidateBody);
    chars.pop();
    candidateBody = chars.join('');
    finalJson = JSON.stringify({ ...stripped, body: candidateBody });
  }

  return textEncoder.encode(finalJson);
}

const NotificationLevels = { ALL: 0, MENTIONS: 1, NONE: 2, INHERIT: 3 } as const;
const PUSH_REQUEST_TIMEOUT_MS = 10_000;
const MAX_SUBSCRIPTIONS_PER_USER = 25;

interface StoredNotificationSettings {
  message_notifications?: number | null;
  muted?: boolean;
  mute_config?: { end_time?: string | null } | null;
  suppress_everyone?: boolean;
  suppress_roles?: boolean;
  channel_overrides?: Record<string, StoredNotificationSettings | undefined> | null;
}

/**
 * Push endpoints are chosen by clients, so they must not point back at this machine or at cloud metadata.
 * Other private networks stay allowed for self-hosted ntfy servers.
 */
function assertPublicPushEndpoint(endpoint: string): void {
  const url = new URL(endpoint);
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  const mapped = /^::ffff:([0-9a-f]{1,4}):[0-9a-f]{1,4}$/.exec(host);
  const mappedHigh = mapped ? Number.parseInt(mapped[1]!, 16) : 0;
  const isLocal =
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host === '::' ||
    host === '::1' ||
    /^(0|127)\./.test(host) ||
    /^169\.254\./.test(host) ||
    /^fe[89ab][0-9a-f]:/.test(host) ||
    (mapped !== null && (mappedHigh >> 8 === 127 || mappedHigh >> 8 === 0 || mappedHigh === 0xa9fe));
  if ((url.protocol !== 'https:' && url.protocol !== 'http:') || isLocal) {
    throw new BadRequestError({
      code: APIErrorCodes.VALIDATION_ERROR,
      message: 'Push endpoint must be a reachable http(s) address outside this server',
    });
  }
}

/** Dispatches Web Push (RFC 8291 + VAPID), UnifiedPush/ntfy, and optional FCM/APNs notifications. */
export class PushDispatcher {
  private readonly db: AppDatabase;
  private readonly config: AppConfig;
  private readonly bus?: EventBus;
  private readonly store: EphemeralStore;
  private readonly snowflakes?: SnowflakeGenerator;
  private readonly fetchFn: FetchLike;
  private cachedVapidKeys: VapidKeyPair | null = null;
  private vapidInitPromise: Promise<VapidKeyPair> | null = null;
  private cachedFcmToken: { token: string; expiresAtMs: number } | null = null;
  private unsubscribers: Array<() => void> = [];

  constructor(deps: PushDispatcherDeps) {
    this.db = deps.db;
    this.config = deps.config;
    this.bus = deps.bus;
    this.store = deps.store;
    this.snowflakes = deps.snowflakes;
    this.fetchFn = deps.fetchFn ?? globalThis.fetch.bind(globalThis);
  }

  /** Subscribes to `EventBus` domain events (`MESSAGE_CREATE`, `CALL_RING`). */
  start(): void {
    if (this.unsubscribers.length > 0 || !this.bus) {
      return;
    }

    this.unsubscribers.push(
      this.bus.on('MESSAGE_CREATE', (payload) => {
        return this.handleMessageCreate(payload);
      }),
      this.bus.on('CALL_RING', (payload) => {
        return this.handleCallRing(payload);
      }),
    );
  }

  /** Unsubscribes from `EventBus` domain events. */
  stop(): void {
    while (this.unsubscribers.length > 0) {
      this.unsubscribers.pop()?.();
    }
  }

  /** Resolves or generates and persists the instance VAPID key pair in `instance_config`. */
  async ensureVapidKeys(): Promise<VapidKeyPair> {
    if (this.cachedVapidKeys) {
      return this.cachedVapidKeys;
    }
    if (this.vapidInitPromise) {
      return this.vapidInitPromise;
    }

    this.vapidInitPromise = this.resolveOrGenerateVapidKeys();
    try {
      this.cachedVapidKeys = await this.vapidInitPromise;
      return this.cachedVapidKeys;
    } finally {
      this.vapidInitPromise = null;
    }
  }

  private async resolveOrGenerateVapidKeys(): Promise<VapidKeyPair> {
    const cfgPub = this.config.push.vapidPublicKey?.trim();
    const cfgPriv = this.config.push.vapidPrivateKey?.trim();
    if (cfgPub && cfgPriv) {
      return { publicKey: cfgPub, privateKey: cfgPriv };
    }

    const existingPub = this.db.sqlite
      .query('SELECT value FROM instance_config WHERE key = ?')
      .get(VAPID_PUBLIC_CONFIG_KEY) as { value: string } | null;
    const existingPriv = this.db.sqlite
      .query('SELECT value FROM instance_config WHERE key = ?')
      .get(VAPID_PRIVATE_CONFIG_KEY) as { value: string } | null;

    if (existingPub?.value && existingPriv?.value) {
      return { publicKey: existingPub.value, privateKey: existingPriv.value };
    }

    const generated = await generateVapidKeyPair();
    return this.db.writeTransaction(() => {
      const pubNow = this.db.sqlite
        .query('SELECT value FROM instance_config WHERE key = ?')
        .get(VAPID_PUBLIC_CONFIG_KEY) as { value: string } | null;
      const privNow = this.db.sqlite
        .query('SELECT value FROM instance_config WHERE key = ?')
        .get(VAPID_PRIVATE_CONFIG_KEY) as { value: string } | null;
      if (pubNow?.value && privNow?.value) {
        return { publicKey: pubNow.value, privateKey: privNow.value };
      }

      const upsert = this.db.sqlite.query(
        `INSERT INTO instance_config (key, value, updated_at)
         VALUES (?, ?, datetime('now'))
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')`,
      );
      upsert.run(VAPID_PUBLIC_CONFIG_KEY, generated.publicKey);
      upsert.run(VAPID_PRIVATE_CONFIG_KEY, generated.privateKey);
      return generated;
    });
  }

  /** Returns the discovery configuration for `/.well-known/fluxer`. */
  async getPushDiscoveryConfig(): Promise<PushDiscoveryConfig> {
    if (!this.config.push.enabled) {
      return { public_vapid_key: null };
    }
    const keys = await this.ensureVapidKeys();
    return {
      public_vapid_key: keys.publicKey,
      delivery_mode: 'direct',
    };
  }

  private nextId(): string {
    return this.snowflakes ? this.snowflakes.generateString() : crypto.randomUUID();
  }

  /** Registers or updates a push subscription for the authenticated user. */
  subscribe(userId: string, input: SubscribeInput): PushSubscriptionRow {
    const p256dh = input.keys?.p256dh ?? input.p256dh ?? null;
    const auth = input.keys?.auth ?? input.auth ?? null;
    const endpoint = input.endpoint?.trim() || null;
    const deviceToken = input.device_token?.trim() || null;
    const userAgent = input.user_agent?.trim() || null;
    if (endpoint) assertPublicPushEndpoint(endpoint);

    if (input.platform === 'web') {
      if (!endpoint || !p256dh || !auth) {
        throw new BadRequestError({
          code: APIErrorCodes.VALIDATION_ERROR,
          message: 'Web Push subscriptions require endpoint, keys.p256dh, and keys.auth',
        });
      }
    } else if (input.platform === 'unifiedpush') {
      if (!endpoint) {
        throw new BadRequestError({
          code: APIErrorCodes.VALIDATION_ERROR,
          message: 'UnifiedPush subscriptions require an endpoint URL',
        });
      }
    } else if (input.platform === 'fcm' || input.platform === 'apns') {
      if (!deviceToken) {
        throw new BadRequestError({
          code: APIErrorCodes.VALIDATION_ERROR,
          message: `${input.platform.toUpperCase()} subscriptions require a device_token`,
        });
      }
    }

    return this.db.writeTransaction(() => {
      // A device belongs to whoever signed in last; the previous account must not keep notifying it.
      this.db.sqlite
        .query('DELETE FROM push_subscriptions WHERE user_id != ? AND platform = ? AND (endpoint = ? OR device_token = ?)')
        .run(userId, input.platform, endpoint, deviceToken);
      const existing = endpoint
        ? (this.db.sqlite
            .query('SELECT * FROM push_subscriptions WHERE user_id = ? AND platform = ? AND endpoint = ?')
            .get(userId, input.platform, endpoint) as PushSubscriptionRow | null)
        : (this.db.sqlite
            .query('SELECT * FROM push_subscriptions WHERE user_id = ? AND platform = ? AND device_token = ?')
            .get(userId, input.platform, deviceToken) as PushSubscriptionRow | null);

      if (existing) {
        this.db.sqlite
          .query(
            `UPDATE push_subscriptions
             SET endpoint = ?, p256dh = ?, auth = ?, device_token = ?, user_agent = ?, updated_at = datetime('now')
             WHERE id = ?`,
          )
          .run(endpoint, p256dh, auth, deviceToken, userAgent ?? existing.user_agent, existing.id);

        return this.db.sqlite
          .query('SELECT * FROM push_subscriptions WHERE id = ?')
          .get(existing.id) as PushSubscriptionRow;
      }

      this.db.sqlite
        .query(
          `DELETE FROM push_subscriptions WHERE id IN (
             SELECT id FROM push_subscriptions WHERE user_id = ? ORDER BY updated_at DESC, id DESC LIMIT -1 OFFSET ?
           )`,
        )
        .run(userId, MAX_SUBSCRIPTIONS_PER_USER - 1);
      const id = this.nextId();
      this.db.sqlite
        .query(
          `INSERT INTO push_subscriptions (id, user_id, platform, endpoint, p256dh, auth, device_token, user_agent)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(id, userId, input.platform, endpoint, p256dh, auth, deviceToken, userAgent);

      return this.db.sqlite
        .query('SELECT * FROM push_subscriptions WHERE id = ?')
        .get(id) as PushSubscriptionRow;
    });
  }

  /** Rotates endpoint/keys/token for an existing push subscription. */
  rotate(userId: string, input: RotateInput): PushSubscriptionRow {
    const nextP256dh = input.keys?.p256dh ?? input.p256dh;
    const nextAuth = input.keys?.auth ?? input.auth;
    const nextEndpoint = input.endpoint?.trim();
    const nextDeviceToken = input.device_token?.trim();
    const nextUserAgent = input.user_agent?.trim();
    if (nextEndpoint) assertPublicPushEndpoint(nextEndpoint);

    let target: PushSubscriptionRow | null = null;
    if (input.subscription_id) {
      target = this.db.sqlite
        .query('SELECT * FROM push_subscriptions WHERE id = ? AND user_id = ?')
        .get(input.subscription_id, userId) as PushSubscriptionRow | null;
      if (!target) {
        throw new NotFoundError({
          code: APIErrorCodes.NOT_FOUND,
          message: 'Push subscription not found',
        });
      }
    } else if (input.old_endpoint) {
      target = this.db.sqlite
        .query('SELECT * FROM push_subscriptions WHERE user_id = ? AND endpoint = ?')
        .get(userId, input.old_endpoint) as PushSubscriptionRow | null;
      if (!target) {
        throw new NotFoundError({
          code: APIErrorCodes.NOT_FOUND,
          message: 'Push subscription not found',
        });
      }
    } else if (input.platform && nextEndpoint) {
      return this.subscribe(userId, {
        platform: input.platform,
        endpoint: nextEndpoint,
        p256dh: nextP256dh,
        auth: nextAuth,
        device_token: nextDeviceToken,
        user_agent: nextUserAgent,
      });
    } else {
      throw new BadRequestError({
        code: APIErrorCodes.VALIDATION_ERROR,
        message: 'Provide subscription_id, old_endpoint, or platform + endpoint to rotate',
      });
    }

    this.db.sqlite
      .query(
        `UPDATE push_subscriptions
         SET endpoint = ?, p256dh = ?, auth = ?, device_token = ?, user_agent = ?, updated_at = datetime('now')
         WHERE id = ? AND user_id = ?`,
      )
      .run(
        nextEndpoint ?? target.endpoint,
        nextP256dh ?? target.p256dh,
        nextAuth ?? target.auth,
        nextDeviceToken ?? target.device_token,
        nextUserAgent ?? target.user_agent,
        target.id,
        userId,
      );

    return this.db.sqlite
      .query('SELECT * FROM push_subscriptions WHERE id = ?')
      .get(target.id) as PushSubscriptionRow;
  }

  /** Lists all push subscriptions registered for a user. */
  listSubscriptions(userId: string): PushSubscriptionRow[] {
    return this.db.sqlite
      .query('SELECT * FROM push_subscriptions WHERE user_id = ? ORDER BY created_at ASC')
      .all(userId) as PushSubscriptionRow[];
  }

  /** Deletes a push subscription owned by the user. */
  deleteSubscription(userId: string, subscriptionId: string): void {
    const result = this.db.sqlite
      .query('DELETE FROM push_subscriptions WHERE id = ? AND user_id = ?')
      .run(subscriptionId, userId);

    if (result.changes === 0) {
      throw new NotFoundError({
        code: APIErrorCodes.NOT_FOUND,
        message: 'Push subscription not found',
      });
    }
  }

  private deleteSubscriptionById(subscriptionId: string): void {
    this.db.sqlite.query('DELETE FROM push_subscriptions WHERE id = ?').run(subscriptionId);
  }

  private async handleMessageCreate(payload: DomainEventMap['MESSAGE_CREATE']): Promise<void> {
    if (!this.config.push.enabled) return;

    const authorObj = payload.author as { id?: string; username?: string; avatar?: string | null } | undefined;
    const authorId = typeof authorObj?.id === 'string' ? authorObj.id : undefined;
    const authorName = typeof authorObj?.username === 'string' ? authorObj.username : 'New message';

    const recipients = this.resolveMessageRecipients(payload, authorId);
    if (recipients.length === 0) return;

    const attachments = Array.isArray(payload.attachments)
      ? (payload.attachments as Array<{ url?: string }>)
      : [];
    const firstAttachmentUrl = attachments.find((a) => typeof a?.url === 'string')?.url;

    const notification: PushNotificationPayload = {
      type: 'MESSAGE_CREATE',
      title: authorName,
      body: typeof payload.content === 'string' ? payload.content : '',
      channel_id: payload.channel_id,
      guild_id: payload.guild_id ?? null,
      message_id: payload.id,
      ...(authorId ? { author_id: authorId } : {}),
      ...(typeof authorObj?.avatar === 'string' ? { icon: authorObj.avatar } : {}),
      ...(firstAttachmentUrl ? { media: firstAttachmentUrl } : {}),
    };

    await this.dispatchToUsers(recipients, notification, DEFAULT_PUSH_TTL_SECONDS);
  }

  private async handleCallRing(payload: DomainEventMap['CALL_RING']): Promise<void> {
    if (!this.config.push.enabled) return;

    const recipients = payload.recipients.filter((id) => id !== payload.caller_id);
    if (recipients.length === 0) return;

    const notification: PushNotificationPayload = {
      type: 'CALL_RING',
      title: payload.caller_name,
      body: 'Incoming call',
      channel_id: payload.channel_id,
      guild_id: null,
      author_id: payload.caller_id,
      ...(payload.caller_avatar ? { icon: payload.caller_avatar } : {}),
    };

    await this.dispatchToUsers(recipients, notification, payload.ttl ?? 0);
  }

  /** Selects subscribed users who may see the message and whose own settings ask for a notification. */
  private resolveMessageRecipients(payload: DomainEventMap['MESSAGE_CREATE'], authorId?: string): string[] {
    const channel = this.db.sqlite.query('SELECT type FROM channels WHERE id = ?').get(payload.channel_id) as {
      type: number;
    } | null;
    if (!channel) return [];
    const isThread = THREAD_CHANNEL_TYPES.has(channel.type);
    const candidates = (
      payload.guild_id
        ? this.db.sqlite
            .query(
              `SELECT DISTINCT gm.user_id FROM guild_members gm
               JOIN push_subscriptions ps ON ps.user_id = gm.user_id
               WHERE gm.guild_id = ?`,
            )
            .all(payload.guild_id)
        : this.db.sqlite
            .query(
              `SELECT DISTINCT dr.user_id FROM dm_recipients dr
               JOIN push_subscriptions ps ON ps.user_id = dr.user_id
               WHERE dr.channel_id = ?`,
            )
            .all(payload.channel_id)
    ) as Array<{ user_id: string }>;
    if (candidates.length === 0) return [];

    const guildDefault = payload.guild_id
      ? ((
          this.db.sqlite
            .query('SELECT default_message_notifications AS level FROM guilds WHERE id = ?')
            .get(payload.guild_id) as { level: number } | null
        )?.level ?? NotificationLevels.ALL)
      : NotificationLevels.ALL;
    const mentions = new Set(
      (Array.isArray(payload.mentions) ? (payload.mentions as Array<{ id?: string } | string>) : []).map((m) =>
        typeof m === 'string' ? m : m?.id,
      ),
    );
    const mentionRoles = Array.isArray(payload.mention_roles) ? (payload.mention_roles as string[]) : [];

    return candidates
      .map((row) => row.user_id)
      .filter((userId) => {
        if (userId === authorId || this.store.getPresence(userId)?.status === 'online') return false;
        if (authorId && this.hasBlocked(userId, authorId)) return false;
        const settings = this.loadNotificationSettings(userId, payload.guild_id ?? null, payload.channel_id, guildDefault);
        const isMentioned =
          mentions.has(userId) ||
          (payload.mention_everyone === true && !settings.suppressEveryone) ||
          (!settings.suppressRoles && mentionRoles.length > 0 && this.hasAnyRole(userId, payload.guild_id, mentionRoles));
        if (settings.level === NotificationLevels.NONE) return false;
        if (!isMentioned) {
          if (settings.muted || settings.level === NotificationLevels.MENTIONS) return false;
          if (isThread && !this.isThreadMember(payload.channel_id, userId)) return false;
        }
        // Checked last because it is the most expensive test; it keeps private channels private.
        return canViewChannel(this.db, payload.channel_id, userId);
      });
  }

  private hasBlocked(userId: string, targetId: string): boolean {
    return (
      this.db.sqlite
        .query('SELECT 1 FROM relationships WHERE user_id = ? AND target_user_id = ? AND type = 2')
        .get(userId, targetId) !== null
    );
  }

  private hasAnyRole(userId: string, guildId: string | null | undefined, roleIds: string[]): boolean {
    if (!guildId) return false;
    return (
      this.db.sqlite
        .query(
          'SELECT 1 FROM member_roles WHERE guild_id = ? AND user_id = ? AND role_id IN (SELECT value FROM json_each(?)) LIMIT 1',
        )
        .get(guildId, userId, JSON.stringify(roleIds)) !== null
    );
  }

  private isThreadMember(threadId: string, userId: string): boolean {
    return (
      this.db.sqlite.query('SELECT 1 FROM thread_members WHERE thread_id = ? AND user_id = ?').get(threadId, userId) !==
      null
    );
  }

  private loadNotificationSettings(
    userId: string,
    guildId: string | null,
    channelId: string,
    guildDefault: number,
  ): { level: number; muted: boolean; suppressEveryone: boolean; suppressRoles: boolean } {
    const row = this.db.sqlite
      .query('SELECT settings_json FROM user_guild_settings WHERE user_id = ? AND guild_id = ?')
      .get(userId, guildId ?? '@me') as { settings_json: string } | null;
    let guild: StoredNotificationSettings = {};
    try {
      guild = row ? ((JSON.parse(row.settings_json) as StoredNotificationSettings | null) ?? {}) : {};
    } catch {
      // Broken settings fall back to the defaults.
    }
    const channel = guild.channel_overrides?.[channelId] ?? {};
    const isMuted = (settings: StoredNotificationSettings) => {
      const end = settings.mute_config?.end_time;
      return settings.muted === true && !(end && Date.parse(end) <= Date.now());
    };
    const pick = (level: number | null | undefined, parent: number) =>
      level == null || level === NotificationLevels.INHERIT ? parent : level;
    return {
      level: pick(channel.message_notifications, pick(guild.message_notifications, guildDefault)),
      muted: isMuted(guild) || isMuted(channel),
      suppressEveryone: guild.suppress_everyone === true,
      suppressRoles: guild.suppress_roles === true,
    };
  }

  /** Dispatches a push notification to all registered subscriptions for the given user IDs. */
  async dispatchToUsers(
    userIds: string[],
    notification: PushNotificationPayload,
    ttlSeconds = DEFAULT_PUSH_TTL_SECONDS,
  ): Promise<void> {
    if (userIds.length === 0) return;

    const placeholders = userIds.map(() => '?').join(', ');
    const subscriptions = this.db.sqlite
      .query(
        `SELECT ps.* FROM push_subscriptions ps JOIN users u ON u.id = ps.user_id
         WHERE u.disabled = 0 AND ps.user_id IN (${placeholders})`,
      )
      .all(...userIds) as PushSubscriptionRow[];

    if (subscriptions.length === 0) return;

    const payloadBytes = enforcePushPayloadLimit(notification, MAX_PUSH_PAYLOAD_BYTES);

    await Promise.all(
      subscriptions.map((sub) => this.sendToSubscription(sub, payloadBytes, notification, ttlSeconds)),
    );
  }

  private async sendToSubscription(
    sub: PushSubscriptionRow,
    payloadBytes: Uint8Array,
    notification: PushNotificationPayload,
    ttlSeconds: number,
  ): Promise<void> {
    try {
      switch (sub.platform) {
        case 'web':
          await this.sendWebPush(sub, payloadBytes, ttlSeconds);
          return;
        case 'unifiedpush':
          await this.sendUnifiedPush(sub, payloadBytes, ttlSeconds);
          return;
        case 'fcm':
          await this.sendFcm(sub, notification, payloadBytes, ttlSeconds);
          return;
        case 'apns':
          await this.sendApns(sub, notification, payloadBytes, ttlSeconds);
          return;
      }
    } catch {
      // Push delivery failures are non-fatal to domain operations
    }
  }

  private async sendWebPush(
    sub: PushSubscriptionRow,
    payloadBytes: Uint8Array,
    ttlSeconds: number,
  ): Promise<void> {
    if (!sub.endpoint || !sub.p256dh || !sub.auth) return;

    const vapidKeys = await this.ensureVapidKeys();
    const audience = new URL(sub.endpoint).origin;
    const jwt = await signVapidJwt(audience, this.config.push.vapidSubject, vapidKeys);
    const encrypted = await encryptAes128Gcm(payloadBytes, sub.p256dh, sub.auth);

    const response = await this.fetchFn(sub.endpoint, {
      method: 'POST',
      redirect: 'manual',
      signal: AbortSignal.timeout(PUSH_REQUEST_TIMEOUT_MS),
      headers: {
        Authorization: `vapid t=${jwt}, k=${vapidKeys.publicKey}`,
        'Content-Encoding': 'aes128gcm',
        'Content-Type': 'application/octet-stream',
        TTL: String(ttlSeconds),
        Urgency: ttlSeconds === 0 ? 'high' : 'normal',
      },
      body: encrypted as unknown as RequestInit['body'],
    });

    if (response.status === 410 || response.status === 404) {
      this.deleteSubscriptionById(sub.id);
    }
  }

  private async sendUnifiedPush(
    sub: PushSubscriptionRow,
    payloadBytes: Uint8Array,
    ttlSeconds: number,
  ): Promise<void> {
    if (!sub.endpoint) return;

    let body: Uint8Array = payloadBytes;
    const headers: Record<string, string> = {
      TTL: String(ttlSeconds),
    };

    if (sub.p256dh && sub.auth) {
      body = await encryptAes128Gcm(payloadBytes, sub.p256dh, sub.auth);
      headers['Content-Encoding'] = 'aes128gcm';
      headers['Content-Type'] = 'application/octet-stream';
    } else {
      headers['Content-Type'] = 'application/json';
      if (ttlSeconds === 0) {
        headers['Priority'] = 'urgent';
      }
    }

    const response = await this.fetchFn(sub.endpoint, {
      method: 'POST',
      redirect: 'manual',
      signal: AbortSignal.timeout(PUSH_REQUEST_TIMEOUT_MS),
      headers,
      body: body as unknown as RequestInit['body'],
    });

    if (response.status === 410 || response.status === 404) {
      this.deleteSubscriptionById(sub.id);
    }
  }

  private async getFcmAccessToken(serviceAccount: FcmServiceAccount): Promise<string | null> {
    if (this.cachedFcmToken && this.cachedFcmToken.expiresAtMs > Date.now() + 60_000) {
      return this.cachedFcmToken.token;
    }

    const now = Math.floor(Date.now() / 1000);
    const assertion = await signPkcs8Jwt(
      'RS256',
      { typ: 'JWT' },
      {
        iss: serviceAccount.client_email,
        scope: 'https://www.googleapis.com/auth/firebase.messaging',
        aud: 'https://oauth2.googleapis.com/token',
        iat: now,
        exp: now + 3600,
      },
      serviceAccount.private_key,
    );

    const tokenRes = await this.fetchFn('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
        assertion,
      }).toString(),
    });
    if (!tokenRes.ok) return null;

    const json = (await tokenRes.json()) as { access_token?: string; expires_in?: number };
    if (!json.access_token) return null;

    this.cachedFcmToken = {
      token: json.access_token,
      expiresAtMs: Date.now() + (json.expires_in ?? 3600) * 1000,
    };
    return json.access_token;
  }

  private async sendFcm(
    sub: PushSubscriptionRow,
    _notification: PushNotificationPayload,
    payloadBytes: Uint8Array,
    ttlSeconds: number,
  ): Promise<void> {
    const projectId = this.config.push.fcmProjectId?.trim();
    const saRaw = this.config.push.fcmServiceAccountJson?.trim();
    if (!projectId || !saRaw || !sub.device_token) return;

    const serviceAccount = JSON.parse(saRaw) as FcmServiceAccount;
    const accessToken = await this.getFcmAccessToken(serviceAccount);
    if (!accessToken) return;

    const parsed = JSON.parse(new TextDecoder().decode(payloadBytes)) as PushNotificationPayload;
    const response = await this.fetchFn(
      `https://fcm.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/messages:send`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          message: {
            token: sub.device_token,
            notification: {
              title: parsed.title,
              body: parsed.body,
            },
            data: {
              type: parsed.type,
              channel_id: parsed.channel_id,
              ...(parsed.guild_id ? { guild_id: parsed.guild_id } : {}),
              ...(parsed.message_id ? { message_id: parsed.message_id } : {}),
            },
            android: {
              ttl: `${ttlSeconds}s`,
              priority: ttlSeconds === 0 ? 'HIGH' : 'NORMAL',
            },
          },
        }),
      },
    );

    if (response.status === 404 || response.status === 410) {
      this.deleteSubscriptionById(sub.id);
    }
  }

  private async sendApns(
    sub: PushSubscriptionRow,
    _notification: PushNotificationPayload,
    payloadBytes: Uint8Array,
    ttlSeconds: number,
  ): Promise<void> {
    const keyId = this.config.push.apnsKeyId?.trim();
    const teamId = this.config.push.apnsTeamId?.trim();
    const bundleId = this.config.push.apnsBundleId?.trim();
    const privateKey = this.config.push.apnsPrivateKey?.trim();
    if (!keyId || !teamId || !bundleId || !privateKey || !sub.device_token) return;

    const jwt = await signPkcs8Jwt(
      'ES256',
      { kid: keyId },
      { iss: teamId, iat: Math.floor(Date.now() / 1000) },
      privateKey,
    );

    const parsed = JSON.parse(new TextDecoder().decode(payloadBytes)) as PushNotificationPayload;
    const expiration = ttlSeconds === 0 ? '0' : String(Math.floor(Date.now() / 1000) + ttlSeconds);

    const response = await this.fetchFn(
      `https://api.push.apple.com/3/device/${encodeURIComponent(sub.device_token)}`,
      {
        method: 'POST',
        headers: {
          Authorization: `bearer ${jwt}`,
          'apns-topic': bundleId,
          'apns-expiration': expiration,
          'apns-priority': ttlSeconds === 0 ? '10' : '5',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          aps: {
            alert: {
              title: parsed.title,
              body: parsed.body,
            },
            sound: 'default',
          },
          type: parsed.type,
          channel_id: parsed.channel_id,
          ...(parsed.message_id ? { message_id: parsed.message_id } : {}),
        }),
      },
    );

    if (response.status === 410 || response.status === 404) {
      this.deleteSubscriptionById(sub.id);
    }
  }
}
