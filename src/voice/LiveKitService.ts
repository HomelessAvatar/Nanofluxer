// SPDX-License-Identifier: AGPL-3.0-or-later

import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { jwtVerify, SignJWT } from 'jose';
import { isBlockedBetween } from '../social/DirectMessagePolicy';
import type { UserPartialResponse } from '../auth/AuthService';
import type { AppConfig } from '../config/Config';
import {
  APIErrorCodes,
  ChannelTypes,
  GatewayErrorCodes,
  MessageTypes,
  PermissionBits,
} from '../core/Constants';
import {
  ApiError,
  BadRequestError,
  MissingAccessError,
  MissingPermissionsError,
  NotFoundError,
  UnauthorizedError,
} from '../core/Errors';
import { SnowflakeGenerator } from '../core/Snowflake';
import type { AppDatabase } from '../db/Database';
import type {
  GatewayDisconnectContext,
  GatewayVoiceStateUpdateContext,
} from '../gateway/GatewayServer';
import {
  computeChannelPermissions,
  hasPermission,
  isMemberTimedOut,
  outranksMember,
} from '../permissions/Permissions';
import type { EphemeralStore, VoiceStateEntry } from '../runtime/EphemeralStore';
import type { EventBus } from '../runtime/EventBus';

export interface GuildVoiceStateChange {
  channel_id?: string | null;
  mute?: boolean;
  deaf?: boolean;
  suppress?: boolean;
}

export const LIVEKIT_TRACK_SOURCES = {
  MICROPHONE: 'microphone',
  CAMERA: 'camera',
  SCREEN_SHARE: 'screen_share',
  SCREEN_SHARE_AUDIO: 'screen_share_audio',
} as const;

export type LiveKitTrackSource = (typeof LIVEKIT_TRACK_SOURCES)[keyof typeof LIVEKIT_TRACK_SOURCES];

export interface LiveKitServiceDeps {
  db: AppDatabase;
  config: AppConfig;
  store: EphemeralStore;
  bus?: EventBus;
  snowflakes?: SnowflakeGenerator;
  now?: () => number;
}

export interface MintParticipantTokenParams {
  userId: string;
  channelId: string;
  guildId?: string | null;
  connectionId?: string;
  canSpeak?: boolean;
  canStream?: boolean;
  canVideo?: boolean;
  mute?: boolean;
  deaf?: boolean;
  ttlSeconds?: number;
  name?: string;
}

export interface MintedVoiceToken {
  token: string;
  endpoint: string;
  room: string;
  identity: string;
  connectionId: string;
}

export interface ActiveDmCall {
  channelId: string;
  messageId: string;
  region: string;
  ringing: Set<string>;
  createdAt: number;
}

export interface CallEligibilityResult {
  ringable: boolean;
  silent: boolean;
}

export interface RtcRegionInfo {
  id: string;
  name: string;
  emoji: string;
}

export interface LiveKitWebhookResult {
  handled: boolean;
  event: string;
}

interface ChannelRow {
  id: string;
  type: number;
  guild_id: string | null;
  user_limit: number | null;
  rtc_region: string | null;
}

interface GuildMemberRow {
  user_id: string;
  nick: string | null;
  avatar_hash: string | null;
  banner_hash: string | null;
  joined_at: string;
  deaf: number;
  mute: number;
  username: string;
  discriminator: string;
  global_name: string | null;
  user_avatar_hash: string | null;
  user_flags: number;
  is_bot: number;
}

interface UserCallerRow {
  id: string;
  username: string;
  global_name: string | null;
  avatar_hash: string | null;
}

const DEFAULT_LIVEKIT_URL = 'ws://127.0.0.1:17880';
const DEFAULT_TOKEN_TTL_SECONDS = 600;
const WEBHOOK_CLOCK_TOLERANCE_SECONDS = 60;
const ROOM_SERVICE_TIMEOUT_MS = 1000;
/** How long a client that left by itself, or lost its Gateway socket, may stay in the media room. */
const VOLUNTARY_LEAVE_GRACE_MS = 30_000;
const MOVE_GRACE_MS = 5_000;
const DEFAULT_RTC_REGIONS: ReadonlyArray<RtcRegionInfo> = [
  { id: 'default', name: 'Default', emoji: '🌐' },
];

function toWebSocketBase(url: string): string {
  return url.replace(/\/+$/, '').replace(/^http:/i, 'ws:').replace(/^https:/i, 'wss:');
}

function parsePortFromUrl(rawUrl: string, fallback: number): number {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.port) {
      const n = Number(parsed.port);
      if (Number.isInteger(n) && n >= 1 && n <= 65535) return n;
    }
  } catch {
    // Fall back to default port.
  }
  return fallback;
}

function yamlScalar(value: string): string {
  return JSON.stringify(value);
}

function normalizeWebhookHost(host: string): string {
  const trimmed = host.trim();
  if (!trimmed || trimmed === '0.0.0.0') {
    return '127.0.0.1';
  }
  if (trimmed === '::' || trimmed === '[::]') {
    return '[::1]';
  }
  if (trimmed.includes(':') && !trimmed.startsWith('[')) {
    return `[${trimmed}]`;
  }
  return trimmed;
}

/** Resolves the client-facing LiveKit WebSocket endpoint URL (`wss://<host>/livekit` or configured URL). */
export function resolveLiveKitEndpoint(cfg: AppConfig): string {
  const configured = cfg.voice.livekitUrl.trim().replace(/\/+$/, '');
  if (configured.length > 0 && configured !== DEFAULT_LIVEKIT_URL) {
    return configured;
  }
  const publicUrl = cfg.server.publicUrl.trim().replace(/\/+$/, '');
  if (publicUrl.startsWith('https://')) {
    return `${toWebSocketBase(publicUrl)}/livekit`;
  }
  return configured || DEFAULT_LIVEKIT_URL;
}

/** Computes allowed LiveKit track publish sources from voice permissions. */
export function computeLiveKitPublishSources(permissions: {
  canSpeak: boolean;
  canStream: boolean;
  canVideo: boolean;
}): LiveKitTrackSource[] {
  const sources: LiveKitTrackSource[] = [];
  if (permissions.canSpeak) {
    sources.push(LIVEKIT_TRACK_SOURCES.MICROPHONE);
  }
  if (permissions.canVideo) {
    sources.push(LIVEKIT_TRACK_SOURCES.CAMERA);
  }
  if (permissions.canStream) {
    sources.push(LIVEKIT_TRACK_SOURCES.SCREEN_SHARE);
    sources.push(LIVEKIT_TRACK_SOURCES.SCREEN_SHARE_AUDIO);
  }
  return sources;
}

/** Resolves or persists the effective LiveKit API key and secret. */
export function resolveLiveKitCredentials(
  cfg: AppConfig,
  db?: AppDatabase,
): { apiKey: string; apiSecret: string } {
  const apiKey = cfg.voice.livekitApiKey.trim() || 'nanofluxer';
  const configuredSecret = cfg.voice.livekitApiSecret.trim();
  if (configuredSecret.length > 0) {
    return { apiKey, apiSecret: configuredSecret };
  }

  if (db) {
    const existing = db.sqlite
      .query('SELECT value FROM instance_config WHERE key = ?')
      .get('voice.livekit_api_secret') as { value: string } | null;
    if (existing && existing.value.trim().length > 0) {
      return { apiKey, apiSecret: existing.value.trim() };
    }

    const generated = randomBytes(32).toString('hex');
    db.sqlite
      .query('INSERT OR IGNORE INTO instance_config (key, value) VALUES (?, ?)')
      .run('voice.livekit_api_secret', generated);
    const stored = db.sqlite
      .query('SELECT value FROM instance_config WHERE key = ?')
      .get('voice.livekit_api_secret') as { value: string } | null;
    return { apiKey, apiSecret: stored?.value.trim() || generated };
  }

  throw new Error(
    'LiveKit API secret must be configured in voice.livekitApiSecret or resolved via LiveKitService.generateConfigYaml()',
  );
}

/** Generates a `livekit.yaml` configuration file from `AppConfig` (and optional resolved secret). */
export function generateLiveKitConfigYaml(cfg: AppConfig, secretOverride?: string): string {
  const port = parsePortFromUrl(cfg.voice.livekitInternalUrl, 17880);
  const apiKey = cfg.voice.livekitApiKey.trim() || 'nanofluxer';
  const apiSecret = (secretOverride ?? cfg.voice.livekitApiSecret).trim();
  if (!apiSecret) {
    throw new Error(
      'LiveKit API secret must be configured in voice.livekitApiSecret or passed via LiveKitService.generateConfigYaml()',
    );
  }
  const webhookHost = normalizeWebhookHost(cfg.server.host);
  const webhookUrl = `http://${webhookHost}:${cfg.server.port}/internal/livekit/webhook`;

  return [
    `port: ${port}`,
    'rtc:',
    `  tcp_port: ${cfg.voice.tcpPort}`,
    `  udp_port: ${cfg.voice.udpPort}`,
    '  use_external_ip: true',
    'keys:',
    `  ${yamlScalar(apiKey)}: ${yamlScalar(apiSecret)}`,
    'webhook:',
    `  api_key: ${yamlScalar(apiKey)}`,
    '  urls:',
    `    - ${yamlScalar(webhookUrl)}`,
    '',
  ].join('\n');
}

function toIsoTimestamp(value: string | null | undefined): string {
  if (!value) return new Date().toISOString();
  if (value.includes('T') && (value.endsWith('Z') || /[+-]\d{2}:\d{2}$/.test(value))) {
    return value;
  }
  const normalized = value.includes('T') ? value : `${value.replace(' ', 'T')}Z`;
  const parsed = Date.parse(normalized);
  return Number.isNaN(parsed) ? new Date().toISOString() : new Date(parsed).toISOString();
}

function serializeVoiceState(
  entry: VoiceStateEntry,
  connectionId?: string,
  member?: Record<string, unknown>,
): Record<string, unknown> {
  return {
    user_id: entry.userId,
    guild_id: entry.guildId,
    channel_id: entry.channelId,
    session_id: entry.sessionId,
    ...(connectionId ? { connection_id: connectionId } : {}),
    deaf: entry.deaf,
    mute: entry.mute,
    self_deaf: entry.selfDeaf,
    self_mute: entry.selfMute,
    self_stream: entry.selfStream,
    self_video: entry.selfVideo,
    suppress: entry.suppress,
    ...(member ? { member } : {}),
  };
}

/** Manages LiveKit HS256 JWT minting, Gateway voice state transitions, DM calls, and webhook verification. */
export class LiveKitService {
  private readonly db: AppDatabase;
  private readonly config: AppConfig;
  private readonly store: EphemeralStore;
  private readonly bus?: EventBus;
  private readonly snowflakes: SnowflakeGenerator;
  private readonly now: () => number;
  private readonly apiKey: string;
  private readonly apiSecret: string;
  private readonly secretKeyBytes: Uint8Array;
  private readonly connectionIdsByUser = new Map<string, string>();
  private readonly roomsByUser = new Map<string, string>();
  private readonly suppressedOnPurpose = new Set<string>();
  private readonly pendingRoomOperations = new Set<Promise<void>>();
  private readonly activeCalls = new Map<string, ActiveDmCall>();

  constructor(deps: LiveKitServiceDeps) {
    this.db = deps.db;
    this.config = deps.config;
    this.store = deps.store;
    this.bus = deps.bus;
    this.snowflakes = deps.snowflakes ?? new SnowflakeGenerator({ workerId: 1 });
    this.now = deps.now ?? (() => Date.now());
    const creds = resolveLiveKitCredentials(deps.config, deps.db);
    this.apiKey = creds.apiKey;
    this.apiSecret = creds.apiSecret;
    this.secretKeyBytes = new TextEncoder().encode(this.apiSecret);

    if (this.bus) {
      this.bus.on('CHANNEL_DELETE', (payload) => {
        for (const state of this.store.getChannelVoiceStates(payload.id)) {
          this.disconnectUser(state.userId);
        }
      });
      this.bus.on('GUILD_MEMBER_REMOVE', (payload) => {
        const removedUserId = typeof payload.user?.id === 'string' ? payload.user.id : null;
        if (!removedUserId) return;
        const state = this.store.getUserVoiceState(removedUserId);
        if (state && state.guildId === payload.guild_id) {
          this.disconnectUser(removedUserId);
        }
      });
      this.bus.on('GUILD_UPDATE', ({ id }) => this.enforceGuildPermissions(id));
      this.bus.on('GUILD_ROLE_UPDATE', ({ guild_id }) => this.enforceGuildPermissions(guild_id));
      this.bus.on('GUILD_ROLE_UPDATE_BULK', ({ guild_id }) => this.enforceGuildPermissions(guild_id));
      this.bus.on('GUILD_ROLE_DELETE', ({ guild_id }) => this.enforceGuildPermissions(guild_id));
      this.bus.on('CHANNEL_UPDATE_BULK', ({ guild_id }) => this.enforceGuildPermissions(guild_id));
      this.bus.on('CHANNEL_UPDATE', ({ id }) => this.enforcePermissions(this.store.getChannelVoiceStates(id)));
      this.bus.on('GUILD_MEMBER_UPDATE', ({ guild_id, user }) => {
        const state = typeof user?.id === 'string' ? this.store.getUserVoiceState(user.id) : undefined;
        if (state?.guildId === guild_id) this.enforcePermissions([state]);
      });
      // Other services, such as moderation, clear the voice state themselves and only announce it here.
      this.bus.on('VOICE_STATE_UPDATE', (payload) => {
        if (payload.channel_id === null) this.releaseParticipant(payload.user_id, 0);
      });
      this.bus.on('GUILD_DELETE', (payload) => {
        for (const state of this.store.getGuildVoiceStates(payload.id)) {
          this.disconnectUser(state.userId);
        }
      });
    }
  }

  /** Returns the resolved LiveKit API key. */
  getApiKey(): string {
    return this.apiKey;
  }

  /** Returns the resolved LiveKit API secret. */
  getApiSecret(): string {
    return this.apiSecret;
  }

  /** Generates `livekit.yaml` using the exact same resolved LiveKit credentials as this service. */
  generateConfigYaml(): string {
    return generateLiveKitConfigYaml(this.config, this.apiSecret);
  }

  /** Returns Gateway hooks suitable for `GatewayServer.setHooks(...)`. */
  createGatewayHooks(): {
    onVoiceStateUpdate: (ctx: GatewayVoiceStateUpdateContext) => Promise<void>;
    onDisconnect: (ctx: GatewayDisconnectContext) => void;
  } {
    return {
      onVoiceStateUpdate: (ctx) => this.handleGatewayVoiceStateUpdate(ctx),
      onDisconnect: (ctx) => this.handleGatewayDisconnect(ctx),
    };
  }

  /** Computes the LiveKit room name for a guild voice channel or DM/Group DM channel. */
  getRoomName(guildId: string | null | undefined, channelId: string): string {
    return guildId ? `guild_${guildId}_channel_${channelId}` : `dm_channel_${channelId}`;
  }

  /** Returns the current LiveKit participant identity (`user_<id>_<connectionId>`) if tracked, or `null`. */
  getParticipantIdentity(userId: string): string | null {
    const connectionId = this.connectionIdsByUser.get(userId);
    return connectionId ? `user_${userId}_${connectionId}` : null;
  }

  /** Returns the client-facing LiveKit WebSocket endpoint URL. */
  getEndpoint(): string {
    return resolveLiveKitEndpoint(this.config);
  }

  /** Mints a signed HS256 LiveKit participant access token using `jose`. */
  async mintParticipantToken(params: MintParticipantTokenParams): Promise<MintedVoiceToken> {
    const connectionId = params.connectionId ?? randomUUID();
    const room = this.getRoomName(params.guildId, params.channelId);
    const identity = `user_${params.userId}_${connectionId}`;
    const mute = Boolean(params.mute);
    const deaf = Boolean(params.deaf);
    const canSpeak = (params.canSpeak ?? true) && !mute;
    const canStream = params.canStream ?? true;
    const canVideo = params.canVideo ?? true;

    const canPublishSources = computeLiveKitPublishSources({
      canSpeak,
      canStream,
      canVideo,
    });
    const canSubscribe = !deaf;
    const canPublish = !deaf && canPublishSources.length > 0;
    const canPublishData = !deaf;

    const metadata = JSON.stringify({
      user_id: params.userId,
      channel_id: params.channelId,
      connection_id: connectionId,
      ...(params.guildId ? { guild_id: params.guildId } : { dm_call: 'true' }),
    });

    const nowSec = Math.floor(this.now() / 1000);
    const ttl = params.ttlSeconds ?? DEFAULT_TOKEN_TTL_SECONDS;

    const token = await new SignJWT({
      jti: identity,
      metadata,
      ...(params.name ? { name: params.name } : {}),
      ...(mute ? { attributes: { server_mute: 'true' } } : {}),
      video: {
        roomJoin: true,
        room,
        canPublish,
        canSubscribe,
        canPublishData,
        canPublishSources,
      },
    })
      .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
      .setIssuer(this.apiKey)
      .setSubject(identity)
      .setIssuedAt(nowSec)
      .setNotBefore(nowSec)
      .setExpirationTime(nowSec + ttl)
      .sign(this.secretKeyBytes);

    return {
      token,
      endpoint: this.getEndpoint(),
      room,
      identity,
      connectionId,
    };
  }

  /** Handles Gateway `op: 4` (`VOICE_STATE_UPDATE`) for guild voice channels and DM/Group DM calls. */
  async handleGatewayVoiceStateUpdate(ctx: GatewayVoiceStateUpdateContext): Promise<void> {
    if (!this.config.voice.enabled) {
      throw new ApiError({
        code: GatewayErrorCodes.UNKNOWN_ERROR,
        status: 503,
        message: 'Voice is disabled on this instance',
      });
    }

    if (ctx.channelId === null) {
      this.cleanupUserVoiceState(ctx.userId);
      return;
    }

    const channel = this.db.sqlite
      .query('SELECT id, type, guild_id, user_limit, rtc_region FROM channels WHERE id = ?')
      .get(ctx.channelId) as ChannelRow | null;

    if (!channel) {
      throw new ApiError({
        code: GatewayErrorCodes.VOICE_CHANNEL_NOT_FOUND,
        status: 404,
        message: 'Voice channel not found',
      });
    }

    const prevState = this.store.getUserVoiceState(ctx.userId);
    const isJoiningChannel =
      !prevState || prevState.channelId !== channel.id || prevState.sessionId !== ctx.sessionId;

    if (channel.guild_id !== null) {
      await this.joinOrUpdateGuildVoice(ctx, channel, prevState, isJoiningChannel);
    } else {
      await this.joinOrUpdateDmVoice(ctx, channel, prevState, isJoiningChannel);
    }
  }

  /** Handles abrupt Gateway WebSocket disconnect (Review Focus #4). */
  handleGatewayDisconnect(ctx: GatewayDisconnectContext): void {
    if (!ctx.authenticated || !ctx.userId || !ctx.sessionId) {
      return;
    }
    this.cleanupUserVoiceState(ctx.userId, ctx.sessionId);
  }

  /** Calls the LiveKit RoomService. Failures are ignored because the SFU may be offline or the user already gone. */
  private callRoomService(method: string, room: string, body: Record<string, unknown>): void {
    const internalUrl = this.config.voice.livekitInternalUrl.trim().replace(/\/+$/, '');
    if (!this.config.voice.enabled || !internalUrl) return;
    const run = async () => {
      try {
        const nowSec = Math.floor(Date.now() / 1000);
        const token = await new SignJWT({ video: { roomAdmin: true, room } })
          .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
          .setIssuer(this.apiKey)
          .setIssuedAt(nowSec)
          .setNotBefore(nowSec)
          .setExpirationTime(nowSec + 60)
          .sign(this.secretKeyBytes);
        await fetch(`${internalUrl}/twirp/livekit.RoomService/${method}`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ room, ...body }),
          signal: AbortSignal.timeout(ROOM_SERVICE_TIMEOUT_MS),
        });
      } catch {
        // Best effort.
      }
    };
    const operation = run();
    this.pendingRoomOperations.add(operation);
    void operation.finally(() => this.pendingRoomOperations.delete(operation));
  }

  /** Waits for LiveKit calls that are already in flight. */
  async settleRoomOperations(): Promise<void> {
    await Promise.allSettled([...this.pendingRoomOperations]);
  }

  /** Forgets the tracked media connection of a user and removes it from the LiveKit room after `delayMs`. */
  private releaseParticipant(userId: string, delayMs: number): void {
    const room = this.roomsByUser.get(userId);
    const identity = this.getParticipantIdentity(userId);
    this.roomsByUser.delete(userId);
    this.connectionIdsByUser.delete(userId);
    if (!room || !identity) return;
    const remove = () => {
      const isActiveAgain = this.roomsByUser.get(userId) === room && this.getParticipantIdentity(userId) === identity;
      if (!isActiveAgain) this.callRoomService('RemoveParticipant', room, { identity });
    };
    if (delayMs === 0) {
      remove();
    } else {
      setTimeout(remove, delayMs).unref();
    }
  }

  private trackParticipant(userId: string, guildId: string | null, channelId: string, connectionId: string): void {
    const room = this.getRoomName(guildId, channelId);
    const previousConnection = this.connectionIdsByUser.get(userId);
    if (previousConnection && (previousConnection !== connectionId || this.roomsByUser.get(userId) !== room)) {
      this.releaseParticipant(userId, MOVE_GRACE_MS);
    }
    this.connectionIdsByUser.set(userId, connectionId);
    this.roomsByUser.set(userId, room);
  }

  private enforceGuildPermissions(guildId: string): void {
    this.enforcePermissions(this.store.getGuildVoiceStates(guildId));
  }

  /** Members are suppressed while they may not speak, or until a suppression set on purpose is lifted. */
  private isSuppressed(userId: string, permissions: bigint): boolean {
    return this.suppressedOnPurpose.has(userId) || !hasPermission(permissions, PermissionBits.SPEAK);
  }

  /** Applies changed permissions to running guild sessions: who may no longer connect has to leave. */
  private enforcePermissions(states: VoiceStateEntry[]): void {
    for (const state of states) {
      const { guildId, channelId, userId } = state;
      if (!guildId) continue;
      const perms = computeChannelPermissions(this.db, guildId, channelId, userId);
      if (!hasPermission(perms, PermissionBits.VIEW_CHANNEL) || !hasPermission(perms, PermissionBits.CONNECT)) {
        this.disconnectUser(userId);
        continue;
      }
      const canStream = hasPermission(perms, PermissionBits.STREAM);
      const suppress = this.isSuppressed(userId, perms);
      if (suppress !== state.suppress || (!canStream && (state.selfStream || state.selfVideo))) {
        const entry = this.store.setVoiceState({
          ...state,
          suppress,
          selfStream: canStream && state.selfStream,
          selfVideo: canStream && state.selfVideo,
        })!;
        const member = this.getGuildMember(guildId, userId);
        this.bus?.emit(
          'VOICE_STATE_UPDATE',
          serializeVoiceState(
            entry,
            this.connectionIdsByUser.get(userId),
            member ? this.serializeGuildMember(guildId, member) : undefined,
          ) as { user_id: string; guild_id: string | null; channel_id: string | null; session_id: string },
        );
      }
      this.syncParticipantPermissions(userId);
    }
  }

  /** Applies the current server mute, deafen and speak permission to a connected guild participant. */
  syncParticipantPermissions(userId: string): void {
    const state = this.store.getUserVoiceState(userId);
    const room = this.roomsByUser.get(userId);
    const identity = this.getParticipantIdentity(userId);
    if (!state?.guildId || !room || !identity) return;
    const perms = computeChannelPermissions(this.db, state.guildId, state.channelId, userId);
    const canStream = hasPermission(perms, PermissionBits.STREAM);
    const sources = computeLiveKitPublishSources({
      canSpeak: hasPermission(perms, PermissionBits.SPEAK) && !state.mute && !state.suppress,
      canStream,
      canVideo: canStream,
    });
    this.callRoomService('UpdateParticipant', room, {
      identity,
      permission: {
        can_subscribe: !state.deaf,
        can_publish: !state.deaf && sources.length > 0,
        can_publish_data: !state.deaf,
        can_publish_sources: sources.map((source) => source.toUpperCase()),
      },
      attributes: { server_mute: state.mute ? 'true' : '' },
    });
  }

  /** Ends a user's voice session on behalf of the server and removes them from the media room right away. */
  disconnectUser(userId: string): VoiceStateEntry | null {
    return this.cleanupUserVoiceState(userId, undefined, 0);
  }

  /** Checks access to a `<guild_id|dm>:<channel_id>:<connection_id>` stream; writing requires owning the stream. */
  assertStreamAccess(userId: string, streamKey: string, mode: 'read' | 'write', bodyChannelId?: string): void {
    const match = /^(dm|\d+):(\d+):([^:]+)$/.exec(streamKey);
    if (!match) {
      throw new BadRequestError({ code: APIErrorCodes.INVALID_REQUEST, message: 'Invalid stream key format' });
    }
    const [, scope, channelId, connectionId] = match as unknown as [string, string, string, string];
    if (bodyChannelId !== undefined && bodyChannelId !== channelId) {
      throw new BadRequestError({ code: APIErrorCodes.INVALID_REQUEST, message: 'Stream key does not match channel' });
    }
    const channel = this.db.sqlite.query('SELECT guild_id FROM channels WHERE id = ?').get(channelId) as {
      guild_id: string | null;
    } | null;
    if (!channel || (channel.guild_id ?? 'dm') !== scope) {
      throw new NotFoundError({ code: APIErrorCodes.UNKNOWN_CHANNEL, message: 'Unknown channel' });
    }
    if (channel.guild_id) {
      const perms = computeChannelPermissions(this.db, channel.guild_id, channelId, userId);
      const required = [PermissionBits.VIEW_CHANNEL, PermissionBits.CONNECT];
      if (mode === 'write') required.push(PermissionBits.STREAM);
      if (required.some((bit) => !hasPermission(perms, bit))) throw new MissingPermissionsError();
    } else if (
      !this.db.sqlite.query('SELECT 1 FROM dm_recipients WHERE channel_id = ? AND user_id = ?').get(channelId, userId)
    ) {
      throw new MissingAccessError();
    }
    if (
      mode === 'write' &&
      (this.store.getUserVoiceState(userId)?.channelId !== channelId ||
        this.connectionIdsByUser.get(userId) !== connectionId)
    ) {
      throw new MissingAccessError();
    }
  }

  /** Clears a user's voice state in `EphemeralStore` (optionally scoped to `expectedSessionId`) and broadcasts leave. */
  cleanupUserVoiceState(
    userId: string,
    expectedSessionId?: string,
    removalDelayMs = VOLUNTARY_LEAVE_GRACE_MS,
  ): VoiceStateEntry | null {
    const existing = this.store.getUserVoiceState(userId);
    if (!existing) {
      return null;
    }
    if (expectedSessionId !== undefined && existing.sessionId !== expectedSessionId) {
      return null;
    }

    this.store.clearUserVoiceState(userId);
    this.suppressedOnPurpose.delete(userId);
    this.releaseParticipant(userId, removalDelayMs);

    this.bus?.emit('VOICE_STATE_UPDATE', {
      user_id: userId,
      guild_id: existing.guildId,
      channel_id: null,
      session_id: existing.sessionId,
      deaf: existing.deaf,
      mute: existing.mute,
      self_deaf: false,
      self_mute: false,
      self_stream: false,
      self_video: false,
      suppress: false,
      ...(existing.guildId === null ? { _dmChannelId: existing.channelId } : {}),
    });

    if (existing.guildId === null) {
      this.syncDmCallAfterLeave(existing.channelId);
    }

    return existing;
  }

  /** Returns an active guild voice state for @me or target user. */
  getGuildVoiceState(actorId: string, guildId: string, targetUserIdParam: string): Record<string, unknown> {
    const guild = this.db.sqlite.query('SELECT id FROM guilds WHERE id = ?').get(guildId);
    if (!guild) {
      throw new NotFoundError({ code: APIErrorCodes.UNKNOWN_GUILD, message: 'Unknown guild' });
    }
    if (!this.getGuildMember(guildId, actorId)) {
      throw new MissingAccessError();
    }
    const targetUserId = targetUserIdParam === '@me' ? actorId : targetUserIdParam;
    const state = this.store.getUserVoiceState(targetUserId);
    if (!state || state.guildId !== guildId) {
      throw new NotFoundError({ message: 'Voice state not found' });
    }
    return {
      guild_id: state.guildId,
      channel_id: state.channelId,
      user_id: state.userId,
      session_id: state.sessionId,
      connection_id: this.connectionIdsByUser.get(state.userId) ?? null,
      mute: state.mute,
      deaf: state.deaf,
      self_mute: state.selfMute,
      self_deaf: state.selfDeaf,
      suppress: state.suppress,
      self_video: state.selfVideo,
      self_stream: state.selfStream,
    };
  }

  /** Creates a live stage instance for a guild channel. */
  createStageInstance(
    actorId: string,
    input: {
      channel_id: string;
      topic: string;
      privacy_level?: number;
      guild_scheduled_event_id?: string | null;
    },
  ): Record<string, unknown> {
    const channel = this.db.sqlite
      .query('SELECT id, guild_id FROM channels WHERE id = ?')
      .get(input.channel_id) as { id: string; guild_id: string | null } | null;
    if (!channel || !channel.guild_id) {
      throw new NotFoundError({ code: APIErrorCodes.UNKNOWN_CHANNEL, message: 'Unknown guild channel' });
    }
    const perms = computeChannelPermissions(this.db, channel.guild_id, channel.id, actorId);
    if (
      !hasPermission(perms, PermissionBits.MANAGE_CHANNELS) &&
      !hasPermission(perms, PermissionBits.MUTE_MEMBERS) &&
      !hasPermission(perms, PermissionBits.MOVE_MEMBERS)
    ) {
      throw new MissingPermissionsError();
    }

    const id = this.snowflakes.generateString();
    const privacyLevel = input.privacy_level ?? 2;
    this.db.writeTransaction(() => {
      this.db.sqlite
        .query(
          `INSERT INTO stage_instances (id, guild_id, channel_id, topic, privacy_level, discoverable_disabled, guild_scheduled_event_id)
           VALUES (?, ?, ?, ?, ?, 0, ?)
           ON CONFLICT(channel_id) DO UPDATE SET topic = excluded.topic, privacy_level = excluded.privacy_level`,
        )
        .run(id, channel.guild_id, channel.id, input.topic, privacyLevel, input.guild_scheduled_event_id ?? null);
    });

    const row = this.db.sqlite
      .query('SELECT * FROM stage_instances WHERE channel_id = ?')
      .get(channel.id) as {
      id: string;
      guild_id: string;
      channel_id: string;
      topic: string;
      privacy_level: number;
      discoverable_disabled: number;
      guild_scheduled_event_id: string | null;
    };
    const payload = {
      id: row.id,
      guild_id: row.guild_id,
      channel_id: row.channel_id,
      topic: row.topic,
      privacy_level: row.privacy_level,
      discoverable_disabled: Boolean(row.discoverable_disabled),
      guild_scheduled_event_id: row.guild_scheduled_event_id,
    };
    this.bus?.emit('STAGE_INSTANCE_CREATE', payload);
    return payload;
  }

  getStageInstance(actorId: string, channelId: string): Record<string, unknown> {
    const row = this.db.sqlite
      .query('SELECT * FROM stage_instances WHERE channel_id = ?')
      .get(channelId) as {
      id: string;
      guild_id: string;
      channel_id: string;
      topic: string;
      privacy_level: number;
      discoverable_disabled: number;
      guild_scheduled_event_id: string | null;
    } | null;
    if (!row) {
      throw new NotFoundError({ message: 'Unknown stage instance' });
    }
    const perms = computeChannelPermissions(this.db, row.guild_id, row.channel_id, actorId);
    if (!hasPermission(perms, PermissionBits.VIEW_CHANNEL)) {
      throw new MissingAccessError();
    }
    return {
      id: row.id,
      guild_id: row.guild_id,
      channel_id: row.channel_id,
      topic: row.topic,
      privacy_level: row.privacy_level,
      discoverable_disabled: Boolean(row.discoverable_disabled),
      guild_scheduled_event_id: row.guild_scheduled_event_id,
    };
  }

  updateStageInstance(
    actorId: string,
    channelId: string,
    input: { topic?: string; privacy_level?: number },
  ): Record<string, unknown> {
    const existing = this.getStageInstance(actorId, channelId) as {
      id: string;
      guild_id: string;
      channel_id: string;
      topic: string;
      privacy_level: number;
      discoverable_disabled: boolean;
      guild_scheduled_event_id: string | null;
    };
    const perms = computeChannelPermissions(this.db, existing.guild_id, channelId, actorId);
    if (
      !hasPermission(perms, PermissionBits.MANAGE_CHANNELS) &&
      !hasPermission(perms, PermissionBits.MUTE_MEMBERS)
    ) {
      throw new MissingPermissionsError();
    }
    const nextTopic = input.topic ?? existing.topic;
    const nextPrivacy = input.privacy_level ?? existing.privacy_level;
    this.db.sqlite
      .query('UPDATE stage_instances SET topic = ?, privacy_level = ? WHERE channel_id = ?')
      .run(nextTopic, nextPrivacy, channelId);
    const updated = { ...existing, topic: nextTopic, privacy_level: nextPrivacy };
    this.bus?.emit('STAGE_INSTANCE_UPDATE', updated);
    return updated;
  }

  deleteStageInstance(actorId: string, channelId: string, disconnectAll = false): void {
    const existing = this.getStageInstance(actorId, channelId) as {
      id: string;
      guild_id: string;
      channel_id: string;
    };
    const perms = computeChannelPermissions(this.db, existing.guild_id, channelId, actorId);
    if (
      !hasPermission(perms, PermissionBits.MANAGE_CHANNELS) &&
      !hasPermission(perms, PermissionBits.MUTE_MEMBERS)
    ) {
      throw new MissingPermissionsError();
    }
    this.db.sqlite.query('DELETE FROM stage_instances WHERE channel_id = ?').run(channelId);
    if (disconnectAll) {
      for (const state of this.store.getChannelVoiceStates(channelId)) {
        this.disconnectUser(state.userId);
      }
    }
    this.bus?.emit('STAGE_INSTANCE_DELETE', {
      id: existing.id,
      guild_id: existing.guild_id,
      channel_id: existing.channel_id,
    });
  }

  /** Updates a guild member's voice state (server mute/deaf/move or self-suppress) and broadcasts VOICE_STATE_UPDATE. */
  async updateGuildVoiceState(
    actorId: string,
    guildId: string,
    targetUserIdParam: string,
    input: GuildVoiceStateChange,
  ): Promise<void> {
    const guild = this.db.sqlite.query('SELECT id FROM guilds WHERE id = ?').get(guildId);
    if (!guild) {
      throw new NotFoundError({ code: APIErrorCodes.UNKNOWN_GUILD, message: 'Unknown guild' });
    }
    const actorMember = this.getGuildMember(guildId, actorId);
    if (!actorMember) {
      throw new MissingAccessError();
    }

    const targetUserId = targetUserIdParam === '@me' ? actorId : targetUserIdParam;
    const existing = this.store.getUserVoiceState(targetUserId);
    if (!existing || existing.guildId !== guildId) {
      throw new NotFoundError({ message: 'User is not connected to voice in this guild' });
    }

    this.assertCanUpdateGuildVoiceState(actorId, guildId, targetUserId, input);
    await this.applyGuildVoiceState(guildId, targetUserId, input);
  }

  /** Refuses with `USER_NOT_IN_VOICE` unless the member is in voice in this guild (on that connection, if given). */
  assertInGuildVoice(guildId: string, userId: string, connectionId?: string | null): void {
    const state = this.store.getUserVoiceState(userId);
    const connected = state?.guildId === guildId;
    if (!connected || (connectionId && this.connectionIdsByUser.get(userId) !== connectionId)) {
      throw new BadRequestError({
        code: APIErrorCodes.USER_NOT_IN_VOICE,
        message: 'User is not connected to voice in this guild',
      });
    }
  }

  /** Checks a voice state change of a connected member without applying it. */
  assertCanUpdateGuildVoiceState(
    actorId: string,
    guildId: string,
    targetUserId: string,
    input: GuildVoiceStateChange,
  ): void {
    const existing = this.store.getUserVoiceState(targetUserId);
    if (!existing) return;
    const moderates = input.mute !== undefined || input.deaf !== undefined || input.channel_id !== undefined;
    if (moderates && targetUserId !== actorId && !outranksMember(this.db, guildId, actorId, targetUserId)) {
      throw new MissingPermissionsError();
    }

    const perms = computeChannelPermissions(this.db, guildId, existing.channelId, actorId);
    if (input.mute !== undefined && !hasPermission(perms, PermissionBits.MUTE_MEMBERS)) {
      throw new MissingPermissionsError();
    }
    if (input.deaf !== undefined && !hasPermission(perms, PermissionBits.DEAFEN_MEMBERS)) {
      throw new MissingPermissionsError();
    }
    if (input.channel_id !== undefined) {
      if (!hasPermission(perms, PermissionBits.MOVE_MEMBERS)) {
        throw new MissingPermissionsError();
      }
      if (input.channel_id !== null) {
        const targetChannel = this.db.sqlite
          .query('SELECT id, type, guild_id FROM channels WHERE id = ?')
          .get(input.channel_id) as { id: string; type: number; guild_id: string | null } | null;
        if (!targetChannel || targetChannel.guild_id !== guildId) {
          throw new NotFoundError({ code: APIErrorCodes.UNKNOWN_CHANNEL, message: 'Unknown voice channel' });
        }
        if (targetChannel.type !== ChannelTypes.GUILD_VOICE) {
          throw new BadRequestError({
            code: APIErrorCodes.INVALID_CHANNEL_TYPE,
            message: 'Channel is not a guild voice channel',
          });
        }
        const destinationPerms = computeChannelPermissions(this.db, guildId, targetChannel.id, actorId);
        if (
          !hasPermission(destinationPerms, PermissionBits.VIEW_CHANNEL) ||
          !hasPermission(destinationPerms, PermissionBits.CONNECT)
        ) {
          throw new MissingPermissionsError();
        }
        const memberPerms = computeChannelPermissions(this.db, guildId, targetChannel.id, targetUserId);
        if (
          !hasPermission(memberPerms, PermissionBits.VIEW_CHANNEL) ||
          !hasPermission(memberPerms, PermissionBits.CONNECT)
        ) {
          throw new MissingPermissionsError('The member cannot join that channel');
        }
      }
    }
    // Members may silence themselves, but only someone allowed to speak can lift the suppression.
    if (
      input.suppress === false &&
      targetUserId === actorId &&
      !hasPermission(perms, PermissionBits.SPEAK) &&
      !hasPermission(perms, PermissionBits.MUTE_MEMBERS)
    ) {
      throw new MissingPermissionsError();
    }
    if (input.suppress !== undefined && targetUserId !== actorId && !hasPermission(perms, PermissionBits.MUTE_MEMBERS)) {
      throw new MissingPermissionsError();
    }

  }

  /** Applies an already authorised voice state change to the live session. Does nothing if the member has left. */
  async applyGuildVoiceState(guildId: string, targetUserId: string, input: GuildVoiceStateChange): Promise<void> {
    const existing = this.store.getUserVoiceState(targetUserId);
    if (!existing || existing.guildId !== guildId) return;

    if (input.channel_id === null) {
      this.disconnectUser(targetUserId);
      return;
    }

    const nextChannelId = input.channel_id ?? existing.channelId;
    const nextMute = input.mute ?? existing.mute;
    const nextDeaf = input.deaf ?? existing.deaf;
    if (input.suppress) this.suppressedOnPurpose.add(targetUserId);
    else if (input.suppress === false) this.suppressedOnPurpose.delete(targetUserId);
    const targetPerms = computeChannelPermissions(this.db, guildId, nextChannelId, targetUserId);
    const nextSuppress = this.isSuppressed(targetUserId, targetPerms);

    if (input.mute !== undefined || input.deaf !== undefined) {
      this.db.sqlite
        .query('UPDATE guild_members SET mute = ?, deaf = ? WHERE guild_id = ? AND user_id = ?')
        .run(nextMute ? 1 : 0, nextDeaf ? 1 : 0, guildId, targetUserId);
    }

    const entry = this.store.setVoiceState({
      userId: targetUserId,
      guildId,
      channelId: nextChannelId,
      sessionId: existing.sessionId,
      deaf: nextDeaf,
      mute: nextMute,
      selfDeaf: existing.selfDeaf,
      selfMute: existing.selfMute,
      selfStream: existing.selfStream,
      selfVideo: existing.selfVideo,
      suppress: nextSuppress,
    })!;

    const isMoving = nextChannelId !== existing.channelId;
    // A LiveKit token is bound to one room, so a move needs a new media connection.
    if (isMoving) this.trackParticipant(targetUserId, guildId, nextChannelId, randomUUID());
    const connectionId = this.connectionIdsByUser.get(targetUserId);
    const memberRow = this.getGuildMember(guildId, targetUserId);
    const memberPayload = memberRow ? this.serializeGuildMember(guildId, memberRow) : undefined;
    this.bus?.emit(
      'VOICE_STATE_UPDATE',
      serializeVoiceState(entry, connectionId, memberPayload) as {
        user_id: string;
        guild_id: string | null;
        channel_id: string | null;
        session_id: string;
      },
    );
    if (!isMoving) {
      this.syncParticipantPermissions(targetUserId);
      return;
    }
    if (!memberRow || !connectionId) return;
    await this.sendGuildVoiceServer(memberRow, guildId, nextChannelId, connectionId, {
      canSpeak: !nextSuppress,
      canStream: hasPermission(targetPerms, PermissionBits.STREAM),
      mute: nextMute,
      deaf: nextDeaf,
    });
  }

  /** Mints a room token for a guild member and sends it with `VOICE_SERVER_UPDATE`. */
  private async sendGuildVoiceServer(
    member: GuildMemberRow,
    guildId: string,
    channelId: string,
    connectionId: string,
    grants: { canSpeak: boolean; canStream: boolean; mute: boolean; deaf: boolean },
  ): Promise<void> {
    const minted = await this.mintParticipantToken({
      userId: member.user_id,
      guildId,
      channelId,
      connectionId,
      ...grants,
      canVideo: grants.canStream,
      name: member.nick ?? member.global_name ?? member.username,
    });
    this.bus?.emit('VOICE_SERVER_UPDATE', {
      token: minted.token,
      guild_id: guildId,
      channel_id: channelId,
      connection_id: minted.connectionId,
      endpoint: minted.endpoint,
      user_id: member.user_id,
    });
  }

  /** Checks whether `userId` can initiate/ring a call in DM or Group DM `channelId`. */
  checkCallEligibility(userId: string, channelId: string): CallEligibilityResult {
    this.requireCallChannel(userId, channelId);
    if (!this.config.voice.enabled) {
      return { ringable: false, silent: false };
    }
    const existing = this.store.getUserVoiceState(userId);
    if (existing && existing.channelId === channelId) {
      return { ringable: false, silent: false };
    }
    return { ringable: true, silent: false };
  }

  /** Updates the RTC region of an active DM/Group DM call. */
  updateCallRegion(userId: string, channelId: string, region?: string | null): void {
    this.requireCallChannel(userId, channelId);
    const call = this.activeCalls.get(channelId);
    if (!call) {
      throw new NotFoundError({
        code: APIErrorCodes.NO_ACTIVE_CALL,
        message: 'No active call in this channel',
      });
    }
    if (region !== undefined) {
      call.region = region === null || region.trim() === '' ? 'default' : region.trim();
      this.emitCallEvent('CALL_UPDATE', call);
    }
  }

  /** Rings recipients in a DM/Group DM call, emitting `CALL_UPDATE` and `CALL_RING` (`ttl: 0`). */
  ringCallRecipients(userId: string, channelId: string, explicitRecipients?: string[]): void {
    const { recipientIds } = this.requireCallChannel(userId, channelId);
    const otherRecipients = recipientIds.filter((id) => id !== userId);

    if (explicitRecipients !== undefined) {
      const allowed = new Set(otherRecipients);
      for (const targetId of explicitRecipients) {
        if (!allowed.has(targetId)) {
          throw new BadRequestError({
            code: APIErrorCodes.VALIDATION_ERROR,
            message: 'All ring recipients must belong to this DM channel',
          });
        }
      }
    }

    // Blocked people stay in shared group chats but never make each other's devices ring.
    const recipientsToRing = [...new Set(explicitRecipients ?? otherRecipients)].filter(
      (id) => !isBlockedBetween(this.db, userId, id),
    );

    // Reopen DM channel for participants if closed
    this.db.sqlite
      .query('UPDATE dm_recipients SET closed = 0 WHERE channel_id = ?')
      .run(channelId);

    let call = this.activeCalls.get(channelId);
    if (!call) {
      call = this.createActiveDmCall(channelId, userId, recipientsToRing);
      this.emitCallEvent('CALL_CREATE', call);
    } else {
      for (const recipientId of recipientsToRing) {
        call.ringing.add(recipientId);
      }
      this.emitCallEvent('CALL_UPDATE', call);
    }

    if (recipientsToRing.length > 0) {
      const caller = this.getCallerInfo(userId);
      this.bus?.emit('CALL_RING', {
        channel_id: channelId,
        caller_id: userId,
        caller_name: caller.name,
        caller_avatar: caller.avatar,
        recipients: recipientsToRing,
        ttl: 0,
      });
    }
  }

  /** Stops ringing specified recipients (or caller) in an active DM/Group DM call. */
  stopRingingCallRecipients(userId: string, channelId: string, explicitRecipients?: string[]): void {
    this.requireCallChannel(userId, channelId);
    const call = this.activeCalls.get(channelId);
    if (!call) {
      throw new NotFoundError({
        code: APIErrorCodes.NO_ACTIVE_CALL,
        message: 'No active call in this channel',
      });
    }

    const toStop = explicitRecipients && explicitRecipients.length > 0 ? explicitRecipients : [userId];
    for (const id of toStop) {
      call.ringing.delete(id);
    }

    const remainingVoiceStates = this.store.getChannelVoiceStates(channelId);
    if (remainingVoiceStates.length === 0 && call.ringing.size === 0) {
      this.activeCalls.delete(channelId);
      this.bus?.emit('CALL_DELETE', { channel_id: channelId });
      return;
    }

    this.emitCallEvent('CALL_UPDATE', call);
  }

  /** Ends an active DM/Group DM call, disconnects participants, and emits CALL_DELETE. */
  endCall(userId: string, channelId: string): void {
    this.requireCallChannel(userId, channelId);
    for (const state of this.store.getChannelVoiceStates(channelId)) {
      this.disconnectUser(state.userId);
    }
    if (this.activeCalls.delete(channelId)) {
      this.bus?.emit('CALL_DELETE', { channel_id: channelId });
    }
  }

  /** Lists available RTC regions for a channel after verifying channel access. */
  listRtcRegions(userId: string, channelId: string): RtcRegionInfo[] {
    const channel = this.db.sqlite
      .query('SELECT id, type, guild_id, user_limit, rtc_region FROM channels WHERE id = ?')
      .get(channelId) as ChannelRow | null;
    if (!channel) {
      throw new NotFoundError({ code: APIErrorCodes.UNKNOWN_CHANNEL, message: 'Unknown channel' });
    }
    if (channel.guild_id === null) {
      const isRecipient = Boolean(
        this.db.sqlite
          .query('SELECT 1 FROM dm_recipients WHERE channel_id = ? AND user_id = ?')
          .get(channelId, userId),
      );
      if (!isRecipient) {
        throw new MissingAccessError();
      }
    } else {
      const perms = computeChannelPermissions(this.db, channel.guild_id, channelId, userId);
      if (!hasPermission(perms, PermissionBits.VIEW_CHANNEL)) {
        throw new MissingAccessError();
      }
    }
    return [...DEFAULT_RTC_REGIONS];
  }

  /** Verifies a LiveKit webhook request JWT + SHA-256 body digest and processes leave/room events. */
  async handleWebhook(rawBody: string, authHeader: string | undefined): Promise<LiveKitWebhookResult> {
    const token = extractBearerToken(authHeader);
    if (!token) {
      throw new UnauthorizedError({
        code: APIErrorCodes.MISSING_AUTHORIZATION,
        message: 'Missing LiveKit webhook authorization header',
      });
    }

    let claims: Record<string, unknown>;
    try {
      const verified = await jwtVerify(token, this.secretKeyBytes, {
        algorithms: ['HS256'],
        issuer: this.apiKey,
        clockTolerance: WEBHOOK_CLOCK_TOLERANCE_SECONDS,
      });
      claims = verified.payload as Record<string, unknown>;
    } catch {
      throw new UnauthorizedError({
        code: APIErrorCodes.INVALID_TOKEN,
        message: 'Invalid LiveKit webhook signature',
      });
    }

    const sha256Claim = typeof claims.sha256 === 'string' ? claims.sha256 : null;
    if (!sha256Claim) {
      throw new BadRequestError({
        code: APIErrorCodes.BAD_REQUEST,
        message: 'Missing sha256 claim in LiveKit webhook JWT',
      });
    }

    const actualDigest = createHash('sha256').update(rawBody, 'utf8').digest();
    const claimedDigest = Buffer.from(sha256Claim, 'base64');
    if (actualDigest.length !== claimedDigest.length || !timingSafeEqual(actualDigest, claimedDigest)) {
      throw new UnauthorizedError({
        code: APIErrorCodes.INVALID_TOKEN,
        message: 'LiveKit webhook payload digest mismatch',
      });
    }

    let payload: Record<string, unknown>;
    try {
      payload = JSON.parse(rawBody) as Record<string, unknown>;
    } catch {
      throw new BadRequestError({
        code: APIErrorCodes.BAD_REQUEST,
        message: 'Invalid LiveKit webhook JSON payload',
      });
    }

    const eventName = typeof payload.event === 'string' ? payload.event : 'unknown';

    if (eventName === 'participant_left' || eventName === 'participant_connection_aborted') {
      const participant = payload.participant as { metadata?: string } | undefined;
      if (participant?.metadata) {
        const meta = parseParticipantMetadata(participant.metadata);
        if (meta) {
          const current = this.store.getUserVoiceState(meta.userId);
          const currentConnId = this.connectionIdsByUser.get(meta.userId);
          const sameChannel = current?.channelId === meta.channelId;
          const sameConnection = !meta.connectionId || !currentConnId || currentConnId === meta.connectionId;
          if (sameChannel && sameConnection) {
            this.cleanupUserVoiceState(meta.userId);
          }
        }
      }
      return { handled: true, event: eventName };
    }

    if (eventName === 'participant_joined') {
      // A token stays valid for a few minutes, so someone just disconnected could otherwise come back with it.
      const participant = payload.participant as { identity?: string; metadata?: string } | undefined;
      const roomName = (payload.room as { name?: string } | undefined)?.name;
      const meta = participant?.metadata ? parseParticipantMetadata(participant.metadata) : null;
      if (meta && participant?.identity && roomName) {
        const isExpected =
          this.roomsByUser.get(meta.userId) === roomName &&
          this.getParticipantIdentity(meta.userId) === participant.identity;
        if (!isExpected) this.callRoomService('RemoveParticipant', roomName, { identity: participant.identity });
      }
      return { handled: true, event: eventName };
    }

    if (eventName === 'room_finished') {
      const room = payload.room as { name?: string } | undefined;
      if (room?.name && room.name.startsWith('dm_channel_')) {
        const channelId = room.name.slice('dm_channel_'.length);
        if (this.activeCalls.has(channelId)) {
          this.activeCalls.delete(channelId);
          this.bus?.emit('CALL_DELETE', { channel_id: channelId });
        }
      }
      return { handled: true, event: eventName };
    }

    return { handled: false, event: eventName };
  }

  private async joinOrUpdateGuildVoice(
    ctx: GatewayVoiceStateUpdateContext,
    channel: ChannelRow,
    prevState: VoiceStateEntry | undefined,
    isJoiningChannel: boolean,
  ): Promise<void> {
    if (channel.type !== ChannelTypes.GUILD_VOICE) {
      throw new ApiError({
        code: GatewayErrorCodes.VOICE_INVALID_CHANNEL_TYPE,
        status: 400,
        message: 'Channel is not a guild voice channel',
      });
    }
    const guildId = channel.guild_id!;
    if (ctx.guildId !== null && ctx.guildId !== guildId) {
      throw new ApiError({
        code: GatewayErrorCodes.VOICE_INVALID_GUILD_ID,
        status: 400,
        message: 'Guild ID does not match channel guild',
      });
    }

    const memberRow = this.getGuildMember(guildId, ctx.userId);
    if (!memberRow) {
      throw new ApiError({
        code: GatewayErrorCodes.VOICE_MEMBER_NOT_FOUND,
        status: 403,
        message: 'User is not a member of this guild',
      });
    }

    const perms = computeChannelPermissions(this.db, guildId, channel.id, ctx.userId);
    const isAdmin = hasPermission(perms, PermissionBits.ADMINISTRATOR);
    if (!isAdmin && isMemberTimedOut(this.db, guildId, ctx.userId)) {
      throw new ApiError({
        code: GatewayErrorCodes.VOICE_MEMBER_TIMED_OUT,
        status: 403,
        message: 'User is timed out in this guild',
      });
    }

    if (!hasPermission(perms, PermissionBits.VIEW_CHANNEL) || !hasPermission(perms, PermissionBits.CONNECT)) {
      throw new ApiError({
        code: GatewayErrorCodes.VOICE_PERMISSION_DENIED,
        status: 403,
        message: 'Missing CONNECT permission for voice channel',
      });
    }

    if (isJoiningChannel && channel.user_limit && channel.user_limit > 0) {
      const currentUsers = this.store.getChannelVoiceStates(channel.id).filter((s) => s.userId !== ctx.userId);
      if (currentUsers.length >= channel.user_limit && !hasPermission(perms, PermissionBits.MOVE_MEMBERS)) {
        throw new ApiError({
          code: GatewayErrorCodes.VOICE_CHANNEL_FULL,
          status: 403,
          message: 'Voice channel is full',
        });
      }
    }

    if (isJoiningChannel && prevState && prevState.channelId !== channel.id) {
      this.cleanupUserVoiceState(ctx.userId);
    }

    const canStream = hasPermission(perms, PermissionBits.STREAM);
    const canVideo = hasPermission(perms, PermissionBits.STREAM);
    const mute = Boolean(memberRow.mute);
    const deaf = Boolean(memberRow.deaf);
    const suppress = this.isSuppressed(ctx.userId, perms);

    const connectionId = isJoiningChannel
      ? (typeof ctx.data.connection_id === 'string' && ctx.data.connection_id ? ctx.data.connection_id : randomUUID())
      : (this.connectionIdsByUser.get(ctx.userId) ?? randomUUID());
    this.trackParticipant(ctx.userId, guildId, channel.id, connectionId);

    const entry = this.store.setVoiceState({
      userId: ctx.userId,
      guildId,
      channelId: channel.id,
      sessionId: ctx.sessionId,
      deaf,
      mute,
      selfDeaf: Boolean(ctx.data.self_deaf),
      selfMute: Boolean(ctx.data.self_mute),
      selfStream: canStream && Boolean(ctx.data.self_stream),
      selfVideo: canVideo && Boolean(ctx.data.self_video),
      suppress,
    })!;

    const memberPayload = this.serializeGuildMember(guildId, memberRow);
    this.bus?.emit('VOICE_STATE_UPDATE', serializeVoiceState(entry, connectionId, memberPayload) as {
      user_id: string;
      guild_id: string | null;
      channel_id: string | null;
      session_id: string;
    });

    if (isJoiningChannel) {
      await this.sendGuildVoiceServer(memberRow, guildId, channel.id, connectionId, {
        canSpeak: !suppress,
        canStream,
        mute,
        deaf,
      });
    }
  }

  private async joinOrUpdateDmVoice(
    ctx: GatewayVoiceStateUpdateContext,
    channel: ChannelRow,
    prevState: VoiceStateEntry | undefined,
    isJoiningChannel: boolean,
  ): Promise<void> {
    if (channel.type !== ChannelTypes.DM && channel.type !== ChannelTypes.GROUP_DM) {
      throw new ApiError({
        code: GatewayErrorCodes.VOICE_INVALID_CHANNEL_TYPE,
        status: 400,
        message: 'Channel does not support voice calls',
      });
    }

    const isRecipient = Boolean(
      this.db.sqlite
        .query('SELECT 1 FROM dm_recipients WHERE channel_id = ? AND user_id = ?')
        .get(channel.id, ctx.userId),
    );
    if (!isRecipient) {
      throw new ApiError({
        code: GatewayErrorCodes.DM_NOT_RECIPIENT,
        status: 403,
        message: 'User is not a recipient of this DM channel',
      });
    }

    if (isJoiningChannel && prevState && prevState.channelId !== channel.id) {
      this.cleanupUserVoiceState(ctx.userId);
    }

    const connectionId = isJoiningChannel
      ? (typeof ctx.data.connection_id === 'string' && ctx.data.connection_id ? ctx.data.connection_id : randomUUID())
      : (this.connectionIdsByUser.get(ctx.userId) ?? randomUUID());
    this.trackParticipant(ctx.userId, null, channel.id, connectionId);

    const entry = this.store.setVoiceState({
      userId: ctx.userId,
      guildId: null,
      channelId: channel.id,
      sessionId: ctx.sessionId,
      deaf: false,
      mute: false,
      selfDeaf: Boolean(ctx.data.self_deaf),
      selfMute: Boolean(ctx.data.self_mute),
      selfStream: Boolean(ctx.data.self_stream),
      selfVideo: Boolean(ctx.data.self_video),
      suppress: false,
    })!;

    this.bus?.emit('VOICE_STATE_UPDATE', serializeVoiceState(entry, connectionId) as {
      user_id: string;
      guild_id: string | null;
      channel_id: string | null;
      session_id: string;
    });

    let call = this.activeCalls.get(channel.id);
    if (!call) {
      call = this.createActiveDmCall(channel.id, ctx.userId, []);
      this.emitCallEvent('CALL_CREATE', call);
    } else {
      call.ringing.delete(ctx.userId);
      this.emitCallEvent('CALL_UPDATE', call);
    }

    if (isJoiningChannel) {
      const caller = this.getCallerInfo(ctx.userId);
      const minted = await this.mintParticipantToken({
        userId: ctx.userId,
        guildId: null,
        channelId: channel.id,
        connectionId,
        canSpeak: true,
        canStream: true,
        canVideo: true,
        mute: false,
        deaf: false,
        name: caller.name,
      });

      this.bus?.emit('VOICE_SERVER_UPDATE', {
        token: minted.token,
        guild_id: null,
        channel_id: channel.id,
        connection_id: minted.connectionId,
        endpoint: minted.endpoint,
        user_id: ctx.userId,
      });
    }
  }

  private createActiveDmCall(channelId: string, initiatorId: string, ringing: string[]): ActiveDmCall {
    const messageId = this.snowflakes.generate().toString();
    const createdAt = new Date(this.now()).toISOString();
    this.db.sqlite
      .query(
        `INSERT INTO messages (id, channel_id, guild_id, author_id, type, content, created_at)
         VALUES (?, ?, NULL, ?, ?, '', ?)`,
      )
      .run(messageId, channelId, initiatorId, MessageTypes.CALL, createdAt);
    this.db.sqlite
      .query('UPDATE channels SET last_message_id = ? WHERE id = ?')
      .run(messageId, channelId);

    const authorRow = this.db.sqlite
      .query('SELECT id, username, discriminator, global_name, avatar_hash, flags, is_bot FROM users WHERE id = ?')
      .get(initiatorId) as {
      id: string;
      username: string;
      discriminator: string;
      global_name: string | null;
      avatar_hash: string | null;
      flags: number;
      is_bot: number;
    } | null;

    const call: ActiveDmCall = {
      channelId,
      messageId,
      region: 'default',
      ringing: new Set(ringing),
      createdAt: this.now(),
    };
    this.activeCalls.set(channelId, call);

    if (authorRow) {
      this.bus?.emit('MESSAGE_CREATE', {
        id: messageId,
        channel_id: channelId,
        guild_id: null,
        author: {
          id: authorRow.id,
          username: authorRow.username,
          discriminator: authorRow.discriminator,
          global_name: authorRow.global_name,
          avatar: authorRow.avatar_hash,
          bot: Boolean(authorRow.is_bot),
          flags: authorRow.flags,
        },
        content: '',
        timestamp: createdAt,
        edited_timestamp: null,
        tts: false,
        mention_everyone: false,
        mentions: [],
        mention_roles: [],
        attachments: [],
        embeds: [],
        reactions: [],
        pinned: false,
        type: MessageTypes.CALL,
        flags: 0,
      });
    }

    return call;
  }

  private syncDmCallAfterLeave(channelId: string): void {
    const call = this.activeCalls.get(channelId);
    if (!call) return;
    const remaining = this.store.getChannelVoiceStates(channelId);
    if (remaining.length === 0 && call.ringing.size === 0) {
      this.activeCalls.delete(channelId);
      this.bus?.emit('CALL_DELETE', { channel_id: channelId });
      return;
    }
    this.emitCallEvent('CALL_UPDATE', call);
  }

  private emitCallEvent(type: 'CALL_CREATE' | 'CALL_UPDATE', call: ActiveDmCall): void {
    const voiceStates = this.store
      .getChannelVoiceStates(call.channelId)
      .map((vs) => serializeVoiceState(vs, this.connectionIdsByUser.get(vs.userId)));

    this.bus?.emit(type, {
      channel_id: call.channelId,
      message_id: call.messageId,
      region: call.region,
      ringing: Array.from(call.ringing),
      voice_states: voiceStates,
    });
  }

  private requireCallChannel(userId: string, channelId: string): { channel: ChannelRow; recipientIds: string[] } {
    const channel = this.db.sqlite
      .query('SELECT id, type, guild_id, user_limit, rtc_region FROM channels WHERE id = ?')
      .get(channelId) as ChannelRow | null;
    if (!channel) {
      throw new NotFoundError({
        code: APIErrorCodes.UNKNOWN_CHANNEL,
        message: 'Unknown channel',
      });
    }
    if (channel.type !== ChannelTypes.DM && channel.type !== ChannelTypes.GROUP_DM) {
      throw new BadRequestError({
        code: APIErrorCodes.INVALID_CHANNEL_TYPE_FOR_CALL,
        message: 'Calls are only supported in DM and Group DM channels',
      });
    }

    const recipients = this.db.sqlite
      .query('SELECT user_id FROM dm_recipients WHERE channel_id = ?')
      .all(channelId) as Array<{ user_id: string }>;
    const recipientIds = recipients.map((r) => r.user_id);

    if (!recipientIds.includes(userId)) {
      throw new MissingAccessError();
    }

    return { channel, recipientIds };
  }

  private getCallerInfo(userId: string): { name: string; avatar: string | null } {
    const row = this.db.sqlite
      .query('SELECT id, username, global_name, avatar_hash FROM users WHERE id = ?')
      .get(userId) as UserCallerRow | null;
    if (!row) {
      return { name: 'User', avatar: null };
    }
    return {
      name: row.global_name || row.username,
      avatar: row.avatar_hash,
    };
  }

  private getGuildMember(guildId: string, userId: string): GuildMemberRow | null {
    return this.db.sqlite
      .query(
        `SELECT gm.user_id, gm.nick, gm.avatar_hash, gm.banner_hash, gm.joined_at,
                gm.deaf, gm.mute, u.username, u.discriminator, u.global_name,
                u.avatar_hash AS user_avatar_hash, u.flags AS user_flags, u.is_bot
         FROM guild_members gm
         JOIN users u ON u.id = gm.user_id
         WHERE gm.guild_id = ? AND gm.user_id = ?`,
      )
      .get(guildId, userId) as GuildMemberRow | null;
  }

  private serializeGuildMember(guildId: string, row: GuildMemberRow): Record<string, unknown> {
    const roleRows = this.db.sqlite
      .query('SELECT role_id FROM member_roles WHERE guild_id = ? AND user_id = ?')
      .all(guildId, row.user_id) as Array<{ role_id: string }>;
    const user: UserPartialResponse = {
      id: row.user_id,
      username: row.username,
      discriminator: row.discriminator,
      global_name: row.global_name,
      avatar: row.user_avatar_hash,
      avatar_color: null,
      ...(row.is_bot ? { bot: true } : {}),
      flags: row.user_flags,
    };
    return {
      user,
      nick: row.nick,
      avatar: row.avatar_hash,
      banner: row.banner_hash,
      accent_color: null,
      roles: roleRows.map((r) => r.role_id),
      joined_at: toIsoTimestamp(row.joined_at),
      mute: Boolean(row.mute),
      deaf: Boolean(row.deaf),
    };
  }
}

function extractBearerToken(header: string | undefined): string | null {
  if (!header) return null;
  const trimmed = header.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('Bearer ')) {
    const token = trimmed.slice('Bearer '.length).trim();
    return token.length > 0 ? token : null;
  }
  return trimmed;
}

function parseParticipantMetadata(
  raw: string,
): { userId: string; channelId: string; connectionId?: string } | null {
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (typeof parsed.user_id !== 'string' || typeof parsed.channel_id !== 'string') {
      return null;
    }
    return {
      userId: parsed.user_id,
      channelId: parsed.channel_id,
      connectionId: typeof parsed.connection_id === 'string' ? parsed.connection_id : undefined,
    };
  } catch {
    return null;
  }
}
