// SPDX-License-Identifier: AGPL-3.0-or-later

import { randomBytes } from 'node:crypto';
import * as zlib from 'node:zlib';
import { listEmojiRows, listStickerRows, serializeEmoji, serializeSticker } from '../guild/Expressions';
import type { Server, ServerWebSocket, WebSocketHandler } from 'bun';
import { hashSessionId, type AuthService, type SessionRecord, type UserPartialResponse, type UserRecord } from '../auth/AuthService';
import {
  ChannelTypes,
  ForumLayoutTypes,
  GatewayCloseCodes,
  GatewayErrorCodes,
  GatewayOpcodes,
  PermissionBits,
  ReadStateFlags,
  THREAD_CHANNEL_TYPES,
  THREAD_ONLY_CHANNEL_TYPES,
  THREAD_PARENT_CHANNEL_TYPES,
} from '../core/Constants';
import { ApiError } from '../core/Errors';
import type { AppDatabase } from '../db/Database';
import {
  computeBasePermissions,
  computeChannelPermissions,
  hasPermission,
} from '../permissions/Permissions';
import type { EphemeralStore, PresenceStatus, VoiceStateEntry } from '../runtime/EphemeralStore';
import type { DomainEvent, DomainEventMap, EventBus } from '../runtime/EventBus';
import type { LiveKitService } from '../voice/LiveKitService';

export interface GatewaySocketData {
  connectionId: string;
  authenticated: boolean;
  sessionId: string | null;
  userId: string | null;
  token: string | null;
  intents: number;
  isBot: boolean;
  seq: number;
  lastAckSeq: number;
  lastHeartbeatAt: number;
  heartbeatTimer: ReturnType<typeof setInterval> | null;
  identifyTimer: ReturnType<typeof setTimeout> | null;
  subscriptions: Map<string, Record<string, unknown>>;
  guildIds: Set<string>;
  apiVersion: number;
  zstdCodec: ZstdStreamCodec | null;
}

class ZstdStreamCodec {
  private readonly compressor = zlib.createZstdCompress();
  private readonly decompressor = zlib.createZstdDecompress();
  private readonly compChunks: Buffer[] = [];
  private readonly decompChunks: Buffer[] = [];
  private sendQueue: Promise<void> = Promise.resolve();
  private recvQueue: Promise<void> = Promise.resolve();
  private destroyed = false;

  constructor() {
    this.compressor.on('data', (chunk: Buffer) => this.compChunks.push(chunk));
    this.decompressor.on('data', (chunk: Buffer) => this.decompChunks.push(chunk));
  }

  enqueueCompress(payload: string, onCompressed: (frame: Buffer) => void): void {
    this.sendQueue = this.sendQueue.then(
      () =>
        new Promise<void>((resolve) => {
          if (this.destroyed) {
            resolve();
            return;
          }
          this.compChunks.length = 0;
          this.compressor.write(payload);
          this.compressor.flush(() => {
            if (!this.destroyed && this.compChunks.length > 0) {
              onCompressed(Buffer.concat(this.compChunks));
            }
            this.compChunks.length = 0;
            resolve();
          });
        }),
    );
  }

  enqueueDecompress(data: Buffer, onText: (text: string) => void, onError: () => void): void {
    this.recvQueue = this.recvQueue.then(
      () =>
        new Promise<void>((resolve) => {
          if (this.destroyed) {
            resolve();
            return;
          }
          this.decompChunks.length = 0;
          const handleErr = () => {
            this.decompChunks.length = 0;
            this.decompressor.off('error', handleErr);
            onError();
            resolve();
          };
          this.decompressor.once('error', handleErr);
          this.decompressor.write(data);
          this.decompressor.flush(() => {
            this.decompressor.off('error', handleErr);
            if (!this.destroyed) {
              const out = Buffer.concat(this.decompChunks).toString('utf8');
              this.decompChunks.length = 0;
              onText(out);
            }
            resolve();
          });
        }),
    );
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.compressor.destroy();
    this.decompressor.destroy();
  }
}

export interface GatewayVoiceStateUpdateContext {
  userId: string;
  sessionId: string;
  guildId: string | null;
  channelId: string | null;
  data: Record<string, unknown>;
  ws: ServerWebSocket<GatewaySocketData>;
}

export interface GatewayVoiceSignalContext {
  userId: string;
  sessionId: string;
  data: Record<string, unknown>;
  ws: ServerWebSocket<GatewaySocketData>;
}

export interface GatewayDisconnectContext {
  userId: string | null;
  sessionId: string | null;
  authenticated: boolean;
  code: number;
  reason: string;
}

export interface GatewayServerDeps {
  db: AppDatabase;
  authService: AuthService;
  store: EphemeralStore;
  bus: EventBus;
  liveKitService?: LiveKitService;
  heartbeatIntervalMs?: number;
  identifyTimeoutMs?: number;
  resumeTtlMs?: number;
  replayBufferLimit?: number;
  onVoiceStateUpdate?: (ctx: GatewayVoiceStateUpdateContext) => void | Promise<void>;
  onVoiceSignal?: (ctx: GatewayVoiceSignalContext) => void | Promise<void>;
  onDisconnect?: (ctx: GatewayDisconnectContext) => void | Promise<void>;
}

interface ReplayEntry {
  s: number;
  t: string;
  d: unknown;
}

interface SessionPresenceSnapshot {
  status: PresenceStatus;
  customStatusText: string | null;
  customStatus: unknown;
  activities: unknown[];
  afk: boolean;
  mobile: boolean;
}

interface StoredGatewaySession {
  sessionId: string;
  userId: string;
  token: string;
  intents: number;
  isBot: boolean;
  seq: number;
  lastAckSeq: number;
  replayFloor: number;
  replayBuffer: ReplayEntry[];
  presence: SessionPresenceSnapshot;
  guildIds: Set<string>;
  subscriptions: Map<string, Record<string, unknown>>;
  ignoredEvents: Set<string>;
  activeSocket: ServerWebSocket<GatewaySocketData> | null;
  disconnectedAt: number | null;
  expiryTimer: ReturnType<typeof setTimeout> | null;
}

interface PresenceMetadata {
  afk: boolean;
  mobile: boolean;
  customStatus: unknown;
}

interface GuildRow {
  id: string;
  name: string;
  icon_hash: string | null;
  banner_hash: string | null;
  splash_hash: string | null;
  embed_splash_hash: string | null;
  owner_id: string;
  description: string | null;
  vanity_url_code: string | null;
  system_channel_id: string | null;
  system_channel_flags: number;
  rules_channel_id: string | null;
  afk_channel_id: string | null;
  afk_timeout: number;
  default_message_notifications: number;
  verification_level: number;
  explicit_content_filter: number;
  features_json: string;
  joined_at?: string;
}

interface ChannelRow {
  id: string;
  type: number;
  guild_id: string | null;
  parent_id: string | null;
  owner_id: string | null;
  webhook_owner_id: string | null;
  name: string | null;
  topic: string | null;
  position: number;
  nsfw: number;
  rate_limit_per_user: number;
  bitrate: number | null;
  user_limit: number | null;
  rtc_region: string | null;
  flags: number;
  last_message_id: string | null;
  last_pin_timestamp: string | null;
  icon_hash: string | null;
  default_auto_archive_duration: number | null;
  default_thread_rate_limit_per_user: number | null;
  default_forum_layout: number | null;
  default_sort_order: number | null;
  default_reaction_emoji_json: string | null;
  thread_metadata_json: string | null;
  available_tags_json: string | null;
  applied_tags_json: string | null;
  message_count: number;
  member_count: number;
  created_at: string;
}

interface RoleRow {
  id: string;
  name: string;
  color: number;
  permissions: string;
  position: number;
  hoist: number;
  mentionable: number;
  hoist_position: number | null;
  icon_hash: string | null;
  unicode_emoji: string | null;
}

interface MemberWithUserRow {
  user_id: string;
  nick: string | null;
  avatar_hash: string | null;
  banner_hash: string | null;
  joined_at: string;
  communication_disabled_until: string | null;
  deaf: number;
  mute: number;
  username: string;
  discriminator: string;
  global_name: string | null;
  user_avatar_hash: string | null;
  user_flags: number;
  is_bot: number;
}

interface UserRow {
  id: string;
  username: string;
  discriminator: string;
  global_name: string | null;
  avatar_hash: string | null;
  flags: number;
  is_bot: number;
}

const DEFAULT_HEARTBEAT_INTERVAL_MS = 45_000;
const DEFAULT_RESUME_TTL_MS = 180_000;
const DEFAULT_REPLAY_BUFFER_LIMIT = 1024;
const MAX_IGNORED_EVENTS = 256;
const MEMBERS_PER_CHUNK = 1000;
const MAX_REQUESTED_MEMBERS = 100_000;
const THREAD_MEMBER_COUNT_CAP = 50;
const DEFAULT_THREAD_AUTO_ARCHIVE_DURATION = 4320;
const VALID_PRESENCE_STATUSES = new Set<PresenceStatus>(['online', 'idle', 'dnd', 'invisible', 'offline']);
const GATEWAY_PATHS = new Set(['/gateway', '/gateway/', '/v1/gateway', '/v1/gateway/']);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function safeJsonParse<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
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

function extractToken(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith('Bearer ')) return trimmed.slice(7).trim();
  if (trimmed.startsWith('Bot ')) return trimmed.slice(4).trim();
  return trimmed;
}

/** Real-time WebSocket Gateway for Bun.serve handling session lifecycle, heartbeats, resume, and EventBus fan-out. */
export class GatewayServer {
  private readonly db: AppDatabase;
  private readonly authService: AuthService;
  private readonly store: EphemeralStore;
  private readonly heartbeatIntervalMs: number;
  private readonly identifyTimeoutMs: number;
  private readonly resumeTtlMs: number;
  private readonly replayBufferLimit: number;

  private onVoiceStateUpdateHook?: (ctx: GatewayVoiceStateUpdateContext) => void | Promise<void>;
  private onVoiceSignalHook?: (ctx: GatewayVoiceSignalContext) => void | Promise<void>;
  private onDisconnectHook?: (ctx: GatewayDisconnectContext) => void | Promise<void>;

  private readonly connections = new Set<ServerWebSocket<GatewaySocketData>>();
  private readonly socketsByUser = new Map<string, Set<ServerWebSocket<GatewaySocketData>>>();
  private readonly sessionsById = new Map<string, StoredGatewaySession>();
  private readonly sessionsByUser = new Map<string, Set<StoredGatewaySession>>();
  private readonly presenceMeta = new Map<string, PresenceMetadata>();
  /** Channels each connected user was told about, by user and guild. */
  private readonly visibleChannels = new Map<string, Map<string, Set<string>>>();
  /** Last voice channel by guild, user and session, so that people who saw someone join also see them leave. */
  private readonly lastVoiceChannels = new Map<string, string>();
  /** Public profile that other people last received for a connected user. */
  private readonly sentProfiles = new Map<string, string>();
  private readonly unsubscribeBus: () => void;
  private disposing = false;

  readonly websocket: WebSocketHandler<GatewaySocketData>;

  constructor(deps: GatewayServerDeps) {
    this.db = deps.db;
    this.authService = deps.authService;
    this.store = deps.store;
    this.heartbeatIntervalMs = Math.max(50, deps.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS);
    this.identifyTimeoutMs = Math.max(50, deps.identifyTimeoutMs ?? this.heartbeatIntervalMs);
    this.resumeTtlMs = Math.max(100, deps.resumeTtlMs ?? DEFAULT_RESUME_TTL_MS);
    this.replayBufferLimit = Math.max(1, deps.replayBufferLimit ?? DEFAULT_REPLAY_BUFFER_LIMIT);
    this.onVoiceStateUpdateHook =
      deps.onVoiceStateUpdate ??
      (deps.liveKitService ? (ctx) => deps.liveKitService!.handleGatewayVoiceStateUpdate(ctx) : undefined);
    this.onVoiceSignalHook = deps.onVoiceSignal;
    this.onDisconnectHook =
      deps.onDisconnect ??
      (deps.liveKitService ? (ctx) => deps.liveKitService!.handleGatewayDisconnect(ctx) : undefined);

    this.unsubscribeBus = deps.bus.subscribe((event) => {
      this.handleDomainEvent(event);
    });

    this.websocket = {
      open: (ws) => this.handleOpen(ws),
      message: (ws, message) => this.handleMessage(ws, message),
      close: (ws, code, reason) => this.handleClose(ws, code, reason),
    };
  }

  /** Registers or updates Task 9 voice / disconnect callbacks after construction. */
  setHooks(hooks: {
    onVoiceStateUpdate?: (ctx: GatewayVoiceStateUpdateContext) => void | Promise<void>;
    onVoiceSignal?: (ctx: GatewayVoiceSignalContext) => void | Promise<void>;
    onDisconnect?: (ctx: GatewayDisconnectContext) => void | Promise<void>;
  }): void {
    if (hooks.onVoiceStateUpdate !== undefined) this.onVoiceStateUpdateHook = hooks.onVoiceStateUpdate;
    if (hooks.onVoiceSignal !== undefined) this.onVoiceSignalHook = hooks.onVoiceSignal;
    if (hooks.onDisconnect !== undefined) this.onDisconnectHook = hooks.onDisconnect;
  }

  /** Forcefully disconnects all active Gateway WebSockets and expires sessions for a user (e.g. on account disable). */
  disconnectUser(userId: string): void {
    const sockets = [...(this.socketsByUser.get(userId) ?? [])];
    for (const ws of sockets) {
      this.closeSocket(ws, GatewayCloseCodes.AUTHENTICATION_FAILED, 'Account disabled');
    }
    const sessions = [...(this.sessionsByUser.get(userId) ?? [])];
    for (const session of sessions) {
      this.expireSession(session.sessionId);
    }
  }

  /** Returns the count of currently open WebSocket connections. */
  getActiveConnectionCount(): number {
    return this.connections.size;
  }

  /** Attempts to upgrade an incoming `/gateway` HTTP request to a Bun WebSocket connection. */
  handleUpgrade(req: Request, server: Server<GatewaySocketData>): boolean {
    const url = new URL(req.url);
    if (!GATEWAY_PATHS.has(url.pathname)) {
      return false;
    }

    const versionParam = url.searchParams.get('v');
    const apiVersion = versionParam === null ? 1 : Number(versionParam);
    const encodingParam = url.searchParams.get('encoding') ?? 'json';
    const compressParam = url.searchParams.get('compress') ?? 'none';

    if (encodingParam !== 'json') {
      return false;
    }
    if (compressParam !== 'none' && compressParam !== 'zstd-stream') {
      return false;
    }

    const zstdCodec = compressParam === 'zstd-stream' ? new ZstdStreamCodec() : null;

    const upgraded = server.upgrade(req, {
      data: {
        connectionId: randomBytes(8).toString('hex'),
        authenticated: false,
        sessionId: null,
        userId: null,
        token: null,
        intents: 0,
        isBot: false,
        seq: 0,
        lastAckSeq: 0,
        lastHeartbeatAt: Date.now(),
        heartbeatTimer: null,
        identifyTimer: null,
        subscriptions: new Map(),
        guildIds: new Set(),
        apiVersion: Number.isInteger(apiVersion) ? apiVersion : 0,
        zstdCodec,
      },
    });

    if (!upgraded && zstdCodec) {
      zstdCodec.destroy();
    }
    return upgraded;
  }

  /** Sends a gateway dispatch event to all active/resumable sessions belonging to `userId`. */
  sendToUser(userId: string, eventType: string, data: unknown): number {
    const sessions = this.sessionsByUser.get(userId);
    if (!sessions || sessions.size === 0) return 0;

    let delivered = 0;
    for (const session of sessions) {
      if (this.dispatchToSession(session, eventType, data)) {
        delivered += 1;
      }
    }
    return delivered;
  }

  /** Broadcasts a gateway dispatch event to all connected/resumable members of `guildId`. */
  broadcastToGuild(
    guildId: string,
    eventType: string,
    data: unknown,
    filter?: (userId: string) => boolean,
  ): number {
    const memberIds = this.getGuildMemberUserIds(guildId);
    let delivered = 0;
    for (const userId of memberIds) {
      if (!this.sessionsByUser.has(userId)) continue;
      if (filter && !filter(userId)) continue;
      delivered += this.sendToUser(userId, eventType, data);
    }
    return delivered;
  }

  /** Stops all timers, unsubscribes from EventBus, and closes active WebSockets. */
  dispose(): void {
    this.disposing = true;
    this.unsubscribeBus();

    for (const session of this.sessionsById.values()) {
      if (session.expiryTimer) {
        clearTimeout(session.expiryTimer);
        session.expiryTimer = null;
      }
    }
    this.sessionsById.clear();
    this.sessionsByUser.clear();

    for (const ws of Array.from(this.connections)) {
      this.clearSocketTimers(ws);
      try {
        ws.close(1001, 'Server shutting down');
      } catch {
        // Ignore already-closed sockets during shutdown.
      }
    }
    this.connections.clear();
    this.socketsByUser.clear();
    this.presenceMeta.clear();
  }

  // ==================== WebSocket Lifecycle ====================

  private handleOpen(ws: ServerWebSocket<GatewaySocketData>): void {
    this.connections.add(ws);

    if (ws.data.apiVersion !== 1) {
      this.closeSocket(ws, GatewayCloseCodes.INVALID_API_VERSION, 'Invalid API version');
      return;
    }

    this.sendRawFrame(ws, {
      op: GatewayOpcodes.HELLO,
      d: { heartbeat_interval: this.heartbeatIntervalMs },
    });

    this.armIdentifyTimer(ws);

    const checkInterval = Math.max(25, Math.floor(this.heartbeatIntervalMs / 3));
    const timeoutMs = Math.ceil(this.heartbeatIntervalMs * 1.5);
    ws.data.heartbeatTimer = setInterval(() => {
      if (Date.now() - ws.data.lastHeartbeatAt > timeoutMs) {
        this.closeSocket(ws, GatewayCloseCodes.SESSION_TIMEOUT, 'Heartbeat timeout');
      }
    }, checkInterval);
    ws.data.heartbeatTimer.unref?.();
  }

  private handleMessage(ws: ServerWebSocket<GatewaySocketData>, rawMessage: string | Buffer): void {
    if (typeof rawMessage !== 'string' && ws.data.zstdCodec) {
      const buf = Buffer.from(rawMessage);
      ws.data.zstdCodec.enqueueDecompress(
        buf,
        (text) => this.processDecodedMessage(ws, text),
        () => this.closeSocket(ws, GatewayCloseCodes.DECODE_ERROR, 'Invalid zstd-stream payload'),
      );
      return;
    }
    const text = typeof rawMessage === 'string' ? rawMessage : Buffer.from(rawMessage).toString('utf8');
    this.processDecodedMessage(ws, text);
  }

  private processDecodedMessage(ws: ServerWebSocket<GatewaySocketData>, text: string): void {

    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      this.closeSocket(ws, GatewayCloseCodes.DECODE_ERROR, 'Invalid JSON payload');
      return;
    }

    if (!isPlainRecord(parsed) || typeof parsed.op !== 'number' || !Number.isInteger(parsed.op)) {
      this.closeSocket(ws, GatewayCloseCodes.DECODE_ERROR, 'Missing or invalid opcode');
      return;
    }

    const op = parsed.op;
    const data = parsed.d;

    switch (op) {
      case GatewayOpcodes.HEARTBEAT:
        this.handleHeartbeat(ws, data);
        return;
      case GatewayOpcodes.IDENTIFY:
        this.handleIdentify(ws, data);
        return;
      case GatewayOpcodes.RESUME:
        this.handleResume(ws, data);
        return;
      default:
        break;
    }

    if (!ws.data.authenticated || !ws.data.userId || !ws.data.sessionId) {
      this.closeSocket(ws, GatewayCloseCodes.NOT_AUTHENTICATED, 'Not authenticated');
      return;
    }

    switch (op) {
      case GatewayOpcodes.PRESENCE_UPDATE:
        this.handlePresenceUpdate(ws, data);
        return;
      case GatewayOpcodes.VOICE_STATE_UPDATE:
        this.handleVoiceStateUpdateOp(ws, data);
        return;
      case GatewayOpcodes.VOICE_SIGNAL:
        this.handleVoiceSignalOp(ws, data);
        return;
      case GatewayOpcodes.LAZY_REQUEST:
        this.handleLazyRequest(ws, data);
        return;
      case GatewayOpcodes.REQUEST_GUILD_MEMBERS:
        this.handleRequestGuildMembers(ws, data);
        return;
      case GatewayOpcodes.REQUEST_GUILD_COUNTS:
        this.handleRequestGuildCounts(ws, data);
        return;
      case GatewayOpcodes.REQUEST_CHANNEL_MEMBER_COUNTS:
        this.handleRequestChannelMemberCounts(ws, data);
        return;
      case GatewayOpcodes.REQUEST_FORUM_UNREADS:
        // Accepted no-op / stub for client compatibility
        return;
      default:
        this.closeSocket(ws, GatewayCloseCodes.UNKNOWN_OPCODE, 'Unknown opcode');
    }
  }

  private handleClose(ws: ServerWebSocket<GatewaySocketData>, code: number, reason: string): void {
    this.connections.delete(ws);
    this.clearSocketTimers(ws);
    ws.data.zstdCodec?.destroy();
    ws.data.zstdCodec = null;

    const { authenticated, userId, sessionId } = ws.data;

    if (authenticated && userId) {
      const userSockets = this.socketsByUser.get(userId);
      if (userSockets) {
        userSockets.delete(ws);
        if (userSockets.size === 0) {
          this.socketsByUser.delete(userId);
        }
      }

      if (sessionId) {
        const session = this.sessionsById.get(sessionId);
        if (session && session.activeSocket === ws) {
          session.activeSocket = null;
          session.disconnectedAt = Date.now();
          if (!this.disposing) {
            session.expiryTimer = setTimeout(() => {
              this.expireSession(sessionId);
            }, this.resumeTtlMs);
            session.expiryTimer.unref?.();
          }
        }
      }

      if (!this.disposing && (!this.socketsByUser.has(userId) || this.socketsByUser.get(userId)!.size === 0)) {
        const current = this.store.getPresence(userId);
        if (current && current.status !== 'offline') {
          const prevStatus = current.status;
          this.store.setPresence(userId, {
            status: 'offline',
            customStatus: current.customStatus,
            activities: current.activities,
          });
          if (prevStatus !== 'invisible') {
            this.broadcastPresence(userId, 'offline');
          }
        }
      }
    }

    if (!this.disposing && this.onDisconnectHook) {
      try {
        const result = this.onDisconnectHook({
          userId,
          sessionId,
          authenticated,
          code,
          reason,
        });
        if (result && typeof (result as Promise<void>).catch === 'function') {
          void (result as Promise<void>).catch(() => undefined);
        }
      } catch {
        // Isolate disconnect hook errors.
      }
    } else if (!this.disposing && authenticated && userId && sessionId) {
      const voiceState = this.store.getUserVoiceState(userId);
      if (voiceState && voiceState.sessionId === sessionId) {
        this.store.clearUserVoiceState(userId);
        const leavePayload = {
          user_id: userId,
          guild_id: voiceState.guildId,
          channel_id: null,
          session_id: voiceState.sessionId,
          deaf: voiceState.deaf,
          mute: voiceState.mute,
          self_deaf: false,
          self_mute: false,
          self_stream: false,
          self_video: false,
          suppress: false,
        };
        if (voiceState.guildId) {
          this.fanOutGuildVoiceState(voiceState.guildId, leavePayload);
        } else {
          this.fanOutToDmRecipients(voiceState.channelId, 'VOICE_STATE_UPDATE', leavePayload);
        }
      }
    }
  }

  // ==================== Opcode Handlers ====================

  private handleHeartbeat(ws: ServerWebSocket<GatewaySocketData>, seq: unknown): void {
    if (seq !== null && seq !== undefined) {
      if (typeof seq !== 'number' || !Number.isInteger(seq) || seq < 0) {
        this.closeSocket(ws, GatewayCloseCodes.INVALID_SEQ, 'Invalid sequence');
        return;
      }
      ws.data.lastAckSeq = Math.min(seq, ws.data.seq);
      if (ws.data.sessionId) {
        const session = this.sessionsById.get(ws.data.sessionId);
        if (session) {
          session.lastAckSeq = Math.min(seq, session.seq);
          session.replayBuffer = session.replayBuffer.filter((entry) => entry.s > session.lastAckSeq);
          session.replayFloor = Math.max(session.replayFloor, session.lastAckSeq);
        }
      }
    }

    // Logging out or changing the password elsewhere must also end sockets that are already open.
    if (ws.data.authenticated && ws.data.token && !this.authService.isSessionActive(ws.data.token)) {
      this.closeSocket(ws, GatewayCloseCodes.AUTHENTICATION_FAILED, 'Session is no longer valid');
      return;
    }

    ws.data.lastHeartbeatAt = Date.now();
    this.sendRawFrame(ws, { op: GatewayOpcodes.HEARTBEAT_ACK });
  }

  private resolveToken(token: string): { user: UserRecord; session: SessionRecord | null } | null {
    const bot = this.authService.resolveBotToken(token);
    return bot ? { user: bot, session: null } : this.authService.resolveSession(token);
  }

  private handleIdentify(ws: ServerWebSocket<GatewaySocketData>, data: unknown): void {
    if (ws.data.authenticated) {
      this.closeSocket(ws, GatewayCloseCodes.ALREADY_AUTHENTICATED, 'Already authenticated');
      return;
    }

    this.clearIdentifyTimer(ws);

    if (!isPlainRecord(data) || typeof data.token !== 'string' || data.token.trim().length === 0) {
      this.closeSocket(ws, GatewayCloseCodes.AUTHENTICATION_FAILED, 'Invalid token');
      return;
    }

    if (data.properties !== undefined && !isPlainRecord(data.properties)) {
      this.closeSocket(ws, GatewayCloseCodes.DECODE_ERROR, 'Invalid identify payload');
      return;
    }

    let intents = 0;
    if (data.intents !== undefined) {
      if (typeof data.intents !== 'number' || !Number.isInteger(data.intents) || data.intents < 0) {
        this.closeSocket(ws, GatewayCloseCodes.DECODE_ERROR, 'Invalid intents');
        return;
      }
      intents = data.intents;
    }

    const token = extractToken(data.token);
    const resolved = this.resolveToken(token);
    if (!resolved) {
      this.closeSocket(ws, GatewayCloseCodes.AUTHENTICATION_FAILED, 'Authentication failed');
      return;
    }

    const user = resolved.user;
    const isBot = Boolean(user.is_bot);
    if (data.shard !== undefined && JSON.stringify(data.shard) !== '[0,1]') {
      this.closeSocket(ws, GatewayCloseCodes.INVALID_SHARD, 'Invalid shard');
      return;
    }
    const ignoredEvents = data.ignored_events ?? [];
    if (
      !Array.isArray(ignoredEvents) ||
      ignoredEvents.length > MAX_IGNORED_EVENTS ||
      ignoredEvents.some((name) => typeof name !== 'string')
    ) {
      this.closeSocket(ws, GatewayCloseCodes.DECODE_ERROR, 'Invalid ignored_events');
      return;
    }
    const effectiveIntents = isBot ? intents : 0;
    const sessionId = randomBytes(16).toString('hex');
    const guildIds = this.getUserGuildIds(user.id);

    const initialPresence = this.applyInitialPresence(user.id, data.presence);
    const session: StoredGatewaySession = {
      sessionId,
      userId: user.id,
      token,
      intents: effectiveIntents,
      isBot,
      seq: 0,
      lastAckSeq: 0,
      replayFloor: 0,
      replayBuffer: [],
      presence: initialPresence,
      guildIds,
      subscriptions: new Map(),
      ignoredEvents: new Set(ignoredEvents as string[]),
      activeSocket: ws,
      disconnectedAt: null,
      expiryTimer: null,
    };

    this.attachSocketToSession(ws, session);
    this.sentProfiles.set(user.id, JSON.stringify(this.getPartialUser(user.id)));

    const authSessionIdHash = resolved.session?.id ? hashSessionId(resolved.session.id) : null;
    const readyPayload = this.buildReadyPayload(user, sessionId, authSessionIdHash);
    if (isBot) {
      // Bots first learn which guilds exist, then receive each one as its own event.
      const guilds = readyPayload.guilds as Array<Record<string, unknown>>;
      const stubs = guilds.map((guild) => ({ id: guild.id, unavailable: true }));
      this.dispatchToSession(session, 'READY', { ...readyPayload, guilds: stubs, shard: [0, 1] });
      for (const guild of guilds) this.dispatchToSession(session, 'GUILD_CREATE', guild);
    } else {
      this.dispatchToSession(session, 'READY', readyPayload);
    }

    if (initialPresence.status !== 'invisible' && initialPresence.status !== 'offline') {
      this.broadcastPresence(user.id, initialPresence.status, { skipSelf: true });
    }
  }

  private handleResume(ws: ServerWebSocket<GatewaySocketData>, data: unknown): void {
    if (ws.data.authenticated) {
      this.closeSocket(ws, GatewayCloseCodes.ALREADY_AUTHENTICATED, 'Already authenticated');
      return;
    }

    this.clearIdentifyTimer(ws);

    if (
      !isPlainRecord(data) ||
      typeof data.token !== 'string' ||
      typeof data.session_id !== 'string' ||
      typeof data.seq !== 'number' ||
      !Number.isInteger(data.seq) ||
      data.seq < 0
    ) {
      this.closeSocket(ws, GatewayCloseCodes.DECODE_ERROR, 'Invalid resume payload');
      return;
    }

    const token = extractToken(data.token);
    const resolved = this.resolveToken(token);
    if (!resolved) {
      this.closeSocket(ws, GatewayCloseCodes.AUTHENTICATION_FAILED, 'Authentication failed');
      return;
    }

    const session = this.sessionsById.get(data.session_id);
    if (
      !session ||
      session.userId !== resolved.user.id ||
      session.token !== token ||
      (session.disconnectedAt !== null && Date.now() - session.disconnectedAt > this.resumeTtlMs)
    ) {
      this.sendRawFrame(ws, { op: GatewayOpcodes.INVALID_SESSION, d: false });
      this.armIdentifyTimer(ws);
      return;
    }

    if (data.seq > session.seq || data.seq < session.replayFloor) {
      this.sendRawFrame(ws, { op: GatewayOpcodes.INVALID_SESSION, d: false });
      this.armIdentifyTimer(ws);
      return;
    }

    if (session.expiryTimer) {
      clearTimeout(session.expiryTimer);
      session.expiryTimer = null;
    }

    if (session.activeSocket && session.activeSocket !== ws) {
      const prev = session.activeSocket;
      session.activeSocket = null;
      this.closeSocket(prev, GatewayCloseCodes.UNKNOWN_ERROR, 'Session resumed elsewhere');
    }

    session.activeSocket = ws;
    session.disconnectedAt = null;
    session.lastAckSeq = Math.max(session.lastAckSeq, data.seq);

    this.attachSocketToSession(ws, session);

    for (const entry of session.replayBuffer) {
      if (entry.s > data.seq) {
        this.sendRawFrame(ws, {
          op: GatewayOpcodes.DISPATCH,
          t: entry.t,
          s: entry.s,
          d: entry.d,
        });
      }
    }

    const restored = session.presence;
    this.store.setPresence(session.userId, {
      status: restored.status,
      customStatus: restored.customStatusText,
      activities: restored.activities,
    });
    this.presenceMeta.set(session.userId, {
      afk: restored.afk,
      mobile: restored.mobile,
      customStatus: restored.customStatus,
    });

    this.dispatchToSession(session, 'RESUMED', { _trace: ['nanofluxer'] });

    if (restored.status !== 'invisible' && restored.status !== 'offline') {
      this.broadcastPresence(session.userId, restored.status, { skipSelf: true });
    }
  }

  private handlePresenceUpdate(ws: ServerWebSocket<GatewaySocketData>, data: unknown): void {
    if (!isPlainRecord(data)) {
      this.closeSocket(ws, GatewayCloseCodes.DECODE_ERROR, 'Invalid presence payload');
      return;
    }

    const userId = ws.data.userId!;
    const rawStatus = typeof data.status === 'string' && data.status.length > 0 ? data.status : 'online';
    const status: PresenceStatus = VALID_PRESENCE_STATUSES.has(rawStatus as PresenceStatus)
      ? (rawStatus as PresenceStatus)
      : 'online';

    const customStatus = data.custom_status !== undefined ? data.custom_status : null;
    const customStatusText =
      isPlainRecord(customStatus) && typeof customStatus.text === 'string'
        ? customStatus.text
        : typeof customStatus === 'string'
          ? customStatus
          : null;

    const activities = Array.isArray(data.activities) ? data.activities : [];
    const afk = Boolean(data.afk);
    const mobile = Boolean(data.mobile);

    this.store.setPresence(userId, {
      status,
      customStatus: customStatusText,
      activities,
    });
    this.presenceMeta.set(userId, {
      afk,
      mobile,
      customStatus,
    });

    if (ws.data.sessionId) {
      const session = this.sessionsById.get(ws.data.sessionId);
      if (session) {
        session.presence = {
          status,
          customStatusText,
          customStatus,
          activities,
          afk,
          mobile,
        };
      }
    }

    this.broadcastPresence(userId, status);
  }

  private handleVoiceStateUpdateOp(ws: ServerWebSocket<GatewaySocketData>, data: unknown): void {
    if (!isPlainRecord(data)) {
      this.closeSocket(ws, GatewayCloseCodes.DECODE_ERROR, 'Invalid voice payload');
      return;
    }
    if (!this.onVoiceStateUpdateHook) return;

    const guildId = typeof data.guild_id === 'string' ? data.guild_id : null;
    const channelId = typeof data.channel_id === 'string' ? data.channel_id : null;

    this.invokeAsyncHook(ws, () =>
      this.onVoiceStateUpdateHook!({
        userId: ws.data.userId!,
        sessionId: ws.data.sessionId!,
        guildId,
        channelId,
        data,
        ws,
      }),
    );
  }

  private handleVoiceSignalOp(ws: ServerWebSocket<GatewaySocketData>, data: unknown): void {
    if (!isPlainRecord(data) || !this.onVoiceSignalHook) return;

    this.invokeAsyncHook(ws, () =>
      this.onVoiceSignalHook!({
        userId: ws.data.userId!,
        sessionId: ws.data.sessionId!,
        data,
        ws,
      }),
    );
  }

  private handleLazyRequest(ws: ServerWebSocket<GatewaySocketData>, data: unknown): void {
    if (!isPlainRecord(data)) return;
    const userId = ws.data.userId!;
    const session = ws.data.sessionId ? this.sessionsById.get(ws.data.sessionId) : undefined;

    if (typeof data.guild_id === 'string' && this.isGuildMember(data.guild_id, userId)) {
      const existing = ws.data.subscriptions.get(data.guild_id) ?? {};
      const next = { ...existing, ...data };
      ws.data.subscriptions.set(data.guild_id, next);
      session?.subscriptions.set(data.guild_id, next);
      if (session) {
        this.dispatchGuildSync(session, userId, data.guild_id, existing, data);
        this.dispatchLazyMemberLists(session, userId, data.guild_id, data);
      }
    }

    if (isPlainRecord(data.subscriptions)) {
      for (const [guildId, sub] of Object.entries(data.subscriptions)) {
        if (!isPlainRecord(sub) || !this.isGuildMember(guildId, userId)) continue;
        const existing = ws.data.subscriptions.get(guildId) ?? {};
        const next = { ...existing, ...sub };
        ws.data.subscriptions.set(guildId, next);
        session?.subscriptions.set(guildId, next);
        if (session) {
          this.dispatchGuildSync(session, userId, guildId, existing, sub);
          this.dispatchLazyMemberLists(session, userId, guildId, sub);
        }
      }
    }
  }

  /** Clients ask for the full state of a guild when they open it, and ask again until it arrives. */
  private dispatchGuildSync(
    session: StoredGatewaySession,
    userId: string,
    guildId: string,
    previous: Record<string, unknown>,
    request: Record<string, unknown>,
  ): void {
    const switched = typeof previous.active === 'boolean' && typeof request.active === 'boolean' && previous.active !== request.active;
    if (request.sync !== true && !switched) return;
    const guild = this.buildGuildReadyData(guildId, userId);
    if (guild) this.dispatchToSession(session, 'GUILD_SYNC', guild);
  }

  private handleRequestGuildCounts(ws: ServerWebSocket<GatewaySocketData>, data: unknown): void {
    if (!isPlainRecord(data) || !Array.isArray(data.guild_ids)) return;
    const userId = ws.data.userId!;
    const session = ws.data.sessionId ? this.sessionsById.get(ws.data.sessionId) : undefined;
    if (!session) return;

    const counts: Array<{ guild_id: string; member_count: number; online_count: number }> = [];
    for (const rawId of data.guild_ids) {
      if (typeof rawId !== 'string' || !this.isGuildMember(rawId, userId)) continue;
      const summary = this.computeGuildPresenceSummary(rawId, userId);
      counts.push({
        guild_id: rawId,
        member_count: summary.memberCount,
        online_count: summary.onlineMembers.length,
      });
    }

    if (counts.length > 0) {
      this.dispatchToSession(session, 'GUILD_COUNTS_UPDATE', { counts });
    }
  }

  private handleRequestChannelMemberCounts(ws: ServerWebSocket<GatewaySocketData>, data: unknown): void {
    if (!isPlainRecord(data) || typeof data.guild_id !== 'string' || !Array.isArray(data.channel_ids)) return;
    const userId = ws.data.userId!;
    const guildId = data.guild_id;
    if (!this.isGuildMember(guildId, userId)) return;
    const session = ws.data.sessionId ? this.sessionsById.get(ws.data.sessionId) : undefined;
    if (!session) return;

    const summary = this.computeGuildPresenceSummary(guildId, userId);
    const counts = data.channel_ids
      .filter((cid): cid is string => typeof cid === 'string' && cid.length > 0)
      .map((channelId) => ({
        guild_id: guildId,
        channel_id: channelId,
        member_count: summary.memberCount,
        online_count: summary.onlineMembers.length,
      }));

    if (counts.length > 0) {
      this.dispatchToSession(session, 'CHANNEL_MEMBER_COUNTS_UPDATE', { counts });
    }
  }

  private computeGuildPresenceSummary(
    guildId: string,
    viewerUserId: string,
  ): {
    memberCount: number;
    onlineMembers: Array<{ member: Record<string, unknown>; status: PresenceStatus }>;
    offlineMembers: Array<Record<string, unknown>>;
  } {
    const members = this.serializeGuildMembers(guildId);
    const onlineMembers: Array<{ member: Record<string, unknown>; status: PresenceStatus }> = [];
    const offlineMembers: Array<Record<string, unknown>> = [];

    for (const member of members) {
      const partialUser = member.user as UserPartialResponse;
      const presence = this.store.getPresence(partialUser.id);
      const effectiveStatus: PresenceStatus =
        presence && presence.status !== 'offline' && !(presence.status === 'invisible' && partialUser.id !== viewerUserId)
          ? presence.status
          : 'offline';
      if (effectiveStatus !== 'offline') {
        onlineMembers.push({ member, status: effectiveStatus });
      } else {
        offlineMembers.push(member);
      }
    }

    return { memberCount: members.length, onlineMembers, offlineMembers };
  }

  private dispatchLazyMemberLists(
    session: StoredGatewaySession,
    viewerUserId: string,
    guildId: string,
    sub: Record<string, unknown>,
  ): void {
    const channelRangesMap = isPlainRecord(sub.member_list_channels)
      ? sub.member_list_channels
      : isPlainRecord(sub.channels)
        ? sub.channels
        : null;
    if (!channelRangesMap) return;

    const summary = this.computeGuildPresenceSummary(guildId, viewerUserId);
    const groups: Array<{ id: string; count: number }> = [];
    const items: Array<Record<string, unknown>> = [];

    if (summary.onlineMembers.length > 0) {
      groups.push({ id: 'online', count: summary.onlineMembers.length });
      items.push({ group: { id: 'online', count: summary.onlineMembers.length } });
      for (const entry of summary.onlineMembers) {
        const partialUser = entry.member.user as UserPartialResponse;
        items.push({
          member: {
            ...entry.member,
            presence: this.buildPresenceRecord(partialUser, entry.status),
          },
        });
      }
    }

    if (summary.offlineMembers.length > 0) {
      groups.push({ id: 'offline', count: summary.offlineMembers.length });
      items.push({ group: { id: 'offline', count: summary.offlineMembers.length } });
      for (const member of summary.offlineMembers) {
        const partialUser = member.user as UserPartialResponse;
        items.push({
          member: {
            ...member,
            presence: this.buildPresenceRecord(partialUser, 'offline'),
          },
        });
      }
    }

    for (const [channelId, rawRanges] of Object.entries(channelRangesMap)) {
      if (!channelId || !Array.isArray(rawRanges)) continue;
      const ops: Array<{ op: 'SYNC'; range: [number, number]; items: Array<Record<string, unknown>> }> = [];
      for (const r of rawRanges) {
        if (!Array.isArray(r) || r.length !== 2) continue;
        const start = typeof r[0] === 'number' && Number.isInteger(r[0]) && r[0] >= 0 ? r[0] : 0;
        const rawEnd = typeof r[1] === 'number' && Number.isInteger(r[1]) && r[1] >= start ? r[1] : start + 99;
        const end = Math.min(rawEnd, start + 99);
        const slice = items.slice(start, end + 1);
        if (slice.length > 0) {
          ops.push({ op: 'SYNC', range: [start, start + slice.length - 1], items: slice });
        } else if (items.length === 0 && start === 0) {
          ops.push({ op: 'SYNC', range: [0, 0], items: [] });
        }
      }

      if (ops.length > 0) {
        this.dispatchToSession(session, 'GUILD_MEMBER_LIST_UPDATE', {
          guild_id: guildId,
          id: channelId,
          channel_id: channelId,
          member_count: summary.memberCount,
          online_count: summary.onlineMembers.length,
          groups,
          ops,
        });
      }
    }
  }

  private handleRequestGuildMembers(ws: ServerWebSocket<GatewaySocketData>, data: unknown): void {
    if (!isPlainRecord(data)) return;
    const session = ws.data.sessionId ? this.sessionsById.get(ws.data.sessionId) : undefined;
    if (!session) return;
    const requested = Array.isArray(data.guild_ids) && data.guild_ids.length > 0 ? data.guild_ids : [data.guild_id];
    const guildIds = requested.filter(
      (id): id is string => typeof id === 'string' && this.isGuildMember(id, session.userId),
    );
    const nonce = requested.length === 1 && typeof data.nonce === 'string' ? { nonce: data.nonce } : {};
    for (const guildId of new Set(guildIds)) this.sendGuildMembers(session, guildId, data, nonce);
  }

  private sendGuildMembers(
    session: StoredGatewaySession,
    guildId: string,
    data: Record<string, unknown>,
    nonce: { nonce?: string },
  ): void {
    const query = typeof data.query === 'string' ? data.query.toLowerCase() : '';
    const userIds = Array.isArray(data.user_ids)
      ? data.user_ids.filter((id): id is string => typeof id === 'string')
      : [];
    const requestedLimit = typeof data.limit === 'number' && data.limit > 0 ? Math.min(100, Math.trunc(data.limit)) : 0;
    let limit = requestedLimit || 100;

    let members = this.serializeGuildMembers(guildId);
    if (userIds.length > 0) {
      const targetSet = new Set(userIds);
      members = members.filter((m) => targetSet.has((m.user as { id: string }).id));
      limit = 100;
    } else if (query.length > 0) {
      members = members.filter((m) => {
        const u = m.user as { username: string; global_name: string | null };
        const nick = typeof m.nick === 'string' ? m.nick : '';
        return (
          u.username.toLowerCase().includes(query) ||
          (u.global_name?.toLowerCase().includes(query) ?? false) ||
          nick.toLowerCase().includes(query)
        );
      });
    } else if (requestedLimit === 0 && this.mayListAllMembers(session, guildId)) {
      limit = MAX_REQUESTED_MEMBERS;
    }

    const selected = members.slice(0, limit);
    const chunkCount = Math.max(1, Math.ceil(selected.length / MEMBERS_PER_CHUNK));
    for (let index = 0; index < chunkCount; index += 1) {
      const chunk = selected.slice(index * MEMBERS_PER_CHUNK, (index + 1) * MEMBERS_PER_CHUNK);
      const presences = chunk.flatMap((member) => {
        const user = member.user as UserPartialResponse;
        const status = this.store.getPresence(user.id)?.status ?? 'offline';
        return status === 'offline' || status === 'invisible' ? [] : [this.buildPresenceRecord(user, status)];
      });
      this.dispatchToSession(session, 'GUILD_MEMBERS_CHUNK', {
        guild_id: guildId,
        members: chunk,
        chunk_index: index,
        chunk_count: chunkCount,
        ...(data.presences === true ? { presences } : {}),
        ...nonce,
      });
    }
  }

  /** Bots may read the full list; people need the permissions to manage members. */
  private mayListAllMembers(session: StoredGatewaySession, guildId: string): boolean {
    const needed = PermissionBits.MANAGE_ROLES | PermissionBits.KICK_MEMBERS | PermissionBits.BAN_MEMBERS;
    return session.isBot || hasPermission(computeBasePermissions(this.db, guildId, session.userId), needed);
  }

  // ==================== Session & Socket Helpers ====================

  private attachSocketToSession(ws: ServerWebSocket<GatewaySocketData>, session: StoredGatewaySession): void {
    ws.data.authenticated = true;
    ws.data.sessionId = session.sessionId;
    ws.data.userId = session.userId;
    ws.data.token = session.token;
    ws.data.intents = session.intents;
    ws.data.isBot = session.isBot;
    ws.data.seq = session.seq;
    ws.data.lastAckSeq = session.lastAckSeq;
    ws.data.guildIds = session.guildIds;
    ws.data.subscriptions = session.subscriptions;

    this.sessionsById.set(session.sessionId, session);
    let userSessions = this.sessionsByUser.get(session.userId);
    if (!userSessions) {
      userSessions = new Set();
      this.sessionsByUser.set(session.userId, userSessions);
    }
    userSessions.add(session);

    let userSockets = this.socketsByUser.get(session.userId);
    if (!userSockets) {
      userSockets = new Set();
      this.socketsByUser.set(session.userId, userSockets);
    }
    userSockets.add(ws);
  }

  private expireSession(sessionId: string): void {
    const session = this.sessionsById.get(sessionId);
    if (!session || session.activeSocket !== null) return;
    this.sessionsById.delete(sessionId);
    const userSessions = this.sessionsByUser.get(session.userId);
    if (userSessions) {
      userSessions.delete(session);
      if (userSessions.size === 0) {
        this.sessionsByUser.delete(session.userId);
        this.visibleChannels.delete(session.userId);
        this.sentProfiles.delete(session.userId);
      }
    }
  }

  /** Messages that mention the user arrive even when the session ignores new messages. */
  private isIgnored(session: StoredGatewaySession, eventType: string, data: unknown): boolean {
    if (!session.ignoredEvents.has(eventType) || eventType === 'READY' || eventType === 'RESUMED') return false;
    if (eventType !== 'MESSAGE_CREATE' || !isPlainRecord(data)) return true;
    const mentions = Array.isArray(data.mentions) ? (data.mentions as Array<{ id?: string }>) : [];
    return !data.mention_everyone && !mentions.some((user) => user.id === session.userId);
  }

  private dispatchToSession(session: StoredGatewaySession, eventType: string, data: unknown): boolean {
    if (this.isIgnored(session, eventType, data)) return false;
    const seq = ++session.seq;
    session.replayBuffer.push({ s: seq, t: eventType, d: data });
    if (session.replayBuffer.length > this.replayBufferLimit) {
      const removed = session.replayBuffer.shift();
      if (removed) {
        session.replayFloor = Math.max(session.replayFloor, removed.s);
      }
    }

    const ws = session.activeSocket;
    if (!ws) {
      return false;
    }

    ws.data.seq = seq;
    return this.sendRawFrame(ws, {
      op: GatewayOpcodes.DISPATCH,
      t: eventType,
      s: seq,
      d: data,
    });
  }

  private sendRawFrame(ws: ServerWebSocket<GatewaySocketData>, frame: Record<string, unknown>): boolean {
    try {
      const json = JSON.stringify(frame);
      if (ws.data.zstdCodec) {
        ws.data.zstdCodec.enqueueCompress(json, (compressed) => {
          try {
            ws.send(compressed);
          } catch {
            // Ignore closed socket errors.
          }
        });
        return true;
      }
      ws.send(json);
      return true;
    } catch {
      return false;
    }
  }

  private closeSocket(ws: ServerWebSocket<GatewaySocketData>, code: number, reason: string): void {
    this.clearSocketTimers(ws);
    try {
      ws.close(code, reason);
    } catch {
      // Ignore already-closed socket errors.
    }
  }

  private armIdentifyTimer(ws: ServerWebSocket<GatewaySocketData>): void {
    this.clearIdentifyTimer(ws);
    ws.data.identifyTimer = setTimeout(() => {
      if (!ws.data.authenticated) {
        this.closeSocket(ws, GatewayCloseCodes.SESSION_TIMEOUT, 'Identify timeout');
      }
    }, this.identifyTimeoutMs);
    ws.data.identifyTimer.unref?.();
  }

  private clearIdentifyTimer(ws: ServerWebSocket<GatewaySocketData>): void {
    if (ws.data.identifyTimer) {
      clearTimeout(ws.data.identifyTimer);
      ws.data.identifyTimer = null;
    }
  }

  private clearSocketTimers(ws: ServerWebSocket<GatewaySocketData>): void {
    this.clearIdentifyTimer(ws);
    if (ws.data.heartbeatTimer) {
      clearInterval(ws.data.heartbeatTimer);
      ws.data.heartbeatTimer = null;
    }
  }

  private invokeAsyncHook(ws: ServerWebSocket<GatewaySocketData>, fn: () => void | Promise<void>): void {
    try {
      const res = fn();
      if (res && typeof (res as Promise<void>).catch === 'function') {
        void (res as Promise<void>).catch((err) => this.sendGatewayError(ws, err));
      }
    } catch (err) {
      this.sendGatewayError(ws, err);
    }
  }

  private sendGatewayError(ws: ServerWebSocket<GatewaySocketData>, err: unknown): void {
    const code = err instanceof ApiError ? err.code : GatewayErrorCodes.UNKNOWN_ERROR;
    const message = err instanceof Error ? err.message : 'Unknown gateway error';
    this.sendRawFrame(ws, {
      op: GatewayOpcodes.GATEWAY_ERROR,
      d: { code, message },
    });
  }

  // ==================== Presence Helpers ====================

  private applyInitialPresence(userId: string, rawPresence: unknown): SessionPresenceSnapshot {
    let status: PresenceStatus = 'online';
    let afk = false;
    let mobile = false;
    let customStatus: unknown = null;
    let customStatusText: string | null = null;
    let activities: unknown[] = [];

    if (isPlainRecord(rawPresence)) {
      if (typeof rawPresence.status === 'string' && VALID_PRESENCE_STATUSES.has(rawPresence.status as PresenceStatus)) {
        status = rawPresence.status as PresenceStatus;
      }
      afk = Boolean(rawPresence.afk);
      mobile = Boolean(rawPresence.mobile);
      if (rawPresence.custom_status !== undefined) {
        customStatus = rawPresence.custom_status;
        if (isPlainRecord(customStatus) && typeof customStatus.text === 'string') {
          customStatusText = customStatus.text;
        } else if (typeof customStatus === 'string') {
          customStatusText = customStatus;
        }
      }
      if (Array.isArray(rawPresence.activities)) {
        activities = rawPresence.activities;
      }
    }

    this.store.setPresence(userId, {
      status,
      customStatus: customStatusText,
      activities,
    });
    this.presenceMeta.set(userId, { afk, mobile, customStatus });
    return { status, customStatusText, customStatus, activities, afk, mobile };
  }

  private buildPresenceRecord(user: UserPartialResponse, status: PresenceStatus): Record<string, unknown> {
    const meta = this.presenceMeta.get(user.id);
    return {
      user,
      status,
      afk: meta?.afk ?? false,
      mobile: meta?.mobile ?? false,
      custom_status: status === 'offline' ? null : (meta?.customStatus ?? null),
    };
  }

  private broadcastPresence(
    userId: string,
    status: PresenceStatus,
    options: { skipSelf?: boolean } = {},
  ): void {
    const partialUser = this.getPartialUser(userId);
    if (!partialUser) return;

    const visibleStatus: PresenceStatus = status === 'invisible' ? 'offline' : status;
    const selfRecord = this.buildPresenceRecord(partialUser, status);
    const peerRecord = this.buildPresenceRecord(partialUser, visibleStatus);

    if (!options.skipSelf) {
      this.sendToUser(userId, 'PRESENCE_UPDATE', selfRecord);
    }

    const peerIds = new Set<string>();
    for (const guildId of this.getUserGuildIds(userId)) {
      for (const memberId of this.getGuildMemberUserIds(guildId)) {
        if (memberId !== userId && this.sessionsByUser.has(memberId)) {
          peerIds.add(memberId);
        }
      }
    }

    for (const contactId of this.getContactIds(userId)) {
      if (this.sessionsByUser.has(contactId)) peerIds.add(contactId);
    }

    for (const peerId of peerIds) {
      this.sendToUser(peerId, 'PRESENCE_UPDATE', peerRecord);
    }

    for (const guildId of this.getUserGuildIds(userId)) {
      this.refreshGuildMemberListsAndCounts(guildId);
    }
  }

  /** Friends and members of shared group direct messages, who see each other's status without a shared guild. */
  private getContactIds(userId: string): string[] {
    const rows = this.db.sqlite
      .query(
        `SELECT target_user_id AS id FROM relationships WHERE user_id = ?1 AND type = 1
         UNION
         SELECT other.user_id FROM dm_recipients own
         JOIN channels c ON c.id = own.channel_id AND c.type = ?2
         JOIN dm_recipients other ON other.channel_id = own.channel_id AND other.user_id <> ?1
         WHERE own.user_id = ?1`,
      )
      .all(userId, ChannelTypes.GROUP_DM) as Array<{ id: string }>;
    return rows.map((row) => row.id);
  }

  private refreshGuildMemberListsAndCounts(guildId: string): void {
    for (const memberId of this.getGuildMemberUserIds(guildId)) {
      const sessions = this.sessionsByUser.get(memberId);
      if (!sessions || sessions.size === 0) continue;
      const summary = this.computeGuildPresenceSummary(guildId, memberId);
      for (const session of sessions) {
        this.dispatchToSession(session, 'GUILD_COUNTS_UPDATE', {
          counts: [
            {
              guild_id: guildId,
              member_count: summary.memberCount,
              online_count: summary.onlineMembers.length,
            },
          ],
        });
        const sub = session.subscriptions.get(guildId);
        if (sub) {
          this.dispatchLazyMemberLists(session, memberId, guildId, sub);
        }
      }
    }
  }

  // ==================== EventBus Fan-Out ====================

  private handleDomainEvent(event: DomainEvent): void {
    switch (event.type) {
      case 'MESSAGE_CREATE':
      case 'MESSAGE_UPDATE':
      case 'MESSAGE_DELETE':
      case 'MESSAGE_DELETE_BULK':
      case 'MESSAGE_REACTION_ADD':
      case 'MESSAGE_REACTION_REMOVE':
      case 'MESSAGE_REACTION_REMOVE_ALL':
      case 'MESSAGE_REACTION_REMOVE_EMOJI':
      case 'CHANNEL_PINS_UPDATE':
      case 'TYPING_START':
        this.fanOutChannelScopedEvent(event.type, event.payload);
        return;

      case 'CHANNEL_CREATE':
      case 'CHANNEL_UPDATE':
        this.fanOutChannelLifecycleEvent(event.type, event.payload);
        return;

      case 'CHANNEL_DELETE':
        this.fanOutChannelDelete(event.payload);
        return;

      case 'THREAD_CREATE':
      case 'THREAD_UPDATE':
        this.fanOutThreadLifecycleEvent(event.type, event.payload);
        return;

      case 'THREAD_DELETE':
        this.fanOutThreadDelete(event.payload);
        return;

      case 'THREAD_LIST_SYNC':
        this.broadcastToGuild(event.payload.guild_id, 'THREAD_LIST_SYNC', event.payload);
        return;

      case 'THREAD_MEMBER_UPDATE':
        this.sendToUser(event.payload.user_id, 'THREAD_MEMBER_UPDATE', event.payload);
        return;

      case 'THREAD_MEMBERS_UPDATE':
        this.broadcastToGuild(event.payload.guild_id, 'THREAD_MEMBERS_UPDATE', event.payload, (userId) =>
          this.canViewGuildChannel(event.payload.guild_id, event.payload.id, userId),
        );
        return;

      case 'GUILD_CREATE':
        this.fanOutGuildCreate(event.payload);
        return;

      case 'GUILD_UPDATE':
        this.fanOutGuildUpdate(event.payload);
        this.syncVisibleChannels(event.payload.id);
        return;

      case 'GUILD_DELETE':
        this.fanOutGuildDelete(event.payload);
        return;

      case 'GUILD_ROLE_CREATE':
      case 'GUILD_ROLE_UPDATE':
      case 'GUILD_ROLE_DELETE':
        this.broadcastToGuild(event.payload.guild_id, event.type, event.payload);
        if (event.type !== 'GUILD_ROLE_CREATE') this.syncVisibleChannels(event.payload.guild_id);
        return;

      case 'GUILD_MEMBER_ADD':
        this.fanOutGuildMemberAdd(event.payload);
        this.refreshGuildMemberListsAndCounts(event.payload.guild_id);
        return;

      case 'GUILD_MEMBER_UPDATE':
        this.broadcastToGuild(event.payload.guild_id, 'GUILD_MEMBER_UPDATE', event.payload);
        if (typeof event.payload.user?.id === 'string') {
          this.syncVisibleChannels(event.payload.guild_id, event.payload.user.id);
        }
        return;

      case 'GUILD_MEMBER_REMOVE':
        this.fanOutGuildMemberRemove(event.payload);
        this.refreshGuildMemberListsAndCounts(event.payload.guild_id);
        return;

      case 'GUILD_BAN_ADD':
      case 'GUILD_BAN_REMOVE':
        this.broadcastToGuild(event.payload.guild_id, event.type, event.payload);
        return;

      case 'AUDIT_LOG_ENTRY_CREATE':
        this.broadcastToGuild(event.payload.guild_id, 'GUILD_AUDIT_LOG_ENTRY_CREATE', event.payload, (userId) => {
          const perms = computeBasePermissions(this.db, event.payload.guild_id, userId);
          return hasPermission(perms, PermissionBits.VIEW_AUDIT_LOG);
        });
        return;

      case 'PRESENCE_UPDATE':
        this.sendToUser(event.payload.user.id, 'PRESENCE_UPDATE', event.payload);
        return;

      case 'USER_UPDATE':
        this.sendToUser(event.payload.id, 'USER_UPDATE', event.payload);
        this.fanOutProfile(event.payload.id);
        return;

      case 'USER_SETTINGS_UPDATE':
        this.sendToUser(event.payload.user_id, 'USER_SETTINGS_UPDATE', event.payload.settings);
        return;

      case 'USER_GUILD_SETTINGS_UPDATE':
        this.sendToUser(event.payload.user_id, 'USER_GUILD_SETTINGS_UPDATE', event.payload.settings);
        return;

      case 'USER_NOTE_UPDATE':
        this.sendToUser(event.payload.user_id, 'USER_NOTE_UPDATE', {
          id: event.payload.id,
          note: event.payload.note,
        });
        return;

      case 'RELATIONSHIP_ADD':
        this.sendToUser(event.payload.user_id, 'RELATIONSHIP_ADD', event.payload.relationship);
        return;

      case 'RELATIONSHIP_UPDATE':
        this.sendToUser(event.payload.user_id, 'RELATIONSHIP_UPDATE', event.payload.relationship);
        return;

      case 'RELATIONSHIP_REMOVE':
        this.sendToUser(event.payload.user_id, 'RELATIONSHIP_REMOVE', {
          id: event.payload.id,
          type: event.payload.type,
        });
        return;

      case 'SAVED_MESSAGE_CREATE':
        this.sendToUser(event.payload.user_id, 'SAVED_MESSAGE_CREATE', {
          channel_id: event.payload.channel_id,
          message_id: event.payload.message_id,
          saved_at: event.payload.saved_at,
        });
        return;

      case 'RECENT_MENTION_DELETE':
      case 'SAVED_MESSAGE_DELETE':
        this.sendToUser(event.payload.user_id, event.type, {
          message_id: event.payload.message_id,
        });
        return;

      case 'USER_DISABLED':
        this.disconnectUser(event.payload.id);
        return;

      case 'READ_STATE_UPDATE':
        if (event.payload.last_message_id) {
          this.sendToUser(event.payload.user_id, 'MESSAGE_ACK', {
            channel_id: event.payload.channel_id,
            message_id: event.payload.last_message_id,
            mention_count: typeof event.payload.mention_count === 'number' ? event.payload.mention_count : 0,
          });
        }
        return;

      case 'VOICE_STATE_UPDATE': {
        const { _dmChannelId, ...wirePayload } = event.payload as DomainEventMap['VOICE_STATE_UPDATE'] & {
          _dmChannelId?: string;
        };
        if (wirePayload.guild_id) {
          this.fanOutGuildVoiceState(wirePayload.guild_id, wirePayload);
        } else if (wirePayload.channel_id) {
          this.fanOutToDmRecipients(wirePayload.channel_id, 'VOICE_STATE_UPDATE', wirePayload);
        } else if (typeof _dmChannelId === 'string') {
          this.fanOutToDmRecipients(_dmChannelId, 'VOICE_STATE_UPDATE', wirePayload);
        } else {
          this.sendToUser(wirePayload.user_id, 'VOICE_STATE_UPDATE', wirePayload);
        }
        return;
      }

      case 'VOICE_SERVER_UPDATE':
        if (typeof event.payload.user_id === 'string') {
          this.sendToUser(event.payload.user_id, 'VOICE_SERVER_UPDATE', event.payload);
        } else if (event.payload.guild_id) {
          this.broadcastToGuild(event.payload.guild_id, 'VOICE_SERVER_UPDATE', event.payload);
        }
        return;

      case 'CALL_CREATE':
      case 'CALL_UPDATE':
      case 'CALL_DELETE':
        this.fanOutToDmRecipients(event.payload.channel_id, event.type, event.payload);
        return;

      case 'CALL_RING':
        return;

      case 'GUILD_EMOJIS_UPDATE':
      case 'GUILD_STICKERS_UPDATE':
      case 'GUILD_ROLE_UPDATE_BULK':
        this.broadcastToGuild(event.payload.guild_id, event.type, event.payload);
        return;

      case 'CHANNEL_UPDATE_BULK':
        this.fanOutChannelBulkUpdate(event.payload);
        return;

      case 'WEBHOOKS_UPDATE':
      case 'STAGE_INSTANCE_CREATE':
      case 'STAGE_INSTANCE_UPDATE':
      case 'STAGE_INSTANCE_DELETE':
      case 'ENTRANCE_SOUND_PLAY': {
        const { guild_id: guildId, channel_id: channelId } = event.payload;
        this.broadcastToGuild(guildId, event.type, event.payload, (userId) =>
          this.canViewGuildChannel(guildId, channelId, userId),
        );
        return;
      }

      case 'INVITE_CREATE':
      case 'INVITE_DELETE':
        this.fanOutInvite(event.type, event.payload);
        return;

      case 'CHANNEL_RECIPIENT_ADD':
      case 'CHANNEL_RECIPIENT_REMOVE': {
        this.fanOutToDmRecipients(event.payload.channel_id, event.type, event.payload);
        const targetUserId = typeof event.payload.user?.id === 'string' ? event.payload.user.id : null;
        if (targetUserId) {
          this.sendToUser(targetUserId, event.type, event.payload);
        }
        return;
      }

      case 'USER_PINNED_DMS_UPDATE':
        this.sendToUser(event.payload.user_id, 'USER_PINNED_DMS_UPDATE', {
          pinned_dm_channel_ids: event.payload.pinned_dm_channel_ids,
        });
        return;

      case 'SESSIONS_REPLACE':
        this.sendToUser(event.payload.user_id, 'SESSIONS_REPLACE', event.payload.sessions);
        return;

      case 'AUTH_SESSION_CHANGE':
        this.sendToUser(event.payload.user_id, 'AUTH_SESSION_CHANGE', {
          auth_session_id_hash: event.payload.auth_session_id_hash,
        });
        return;

      case 'CHANNEL_PINS_ACK':
        this.sendToUser(event.payload.user_id, 'CHANNEL_PINS_ACK', {
          channel_id: event.payload.channel_id,
          timestamp: event.payload.timestamp,
        });
        return;

      case 'MESSAGE_POLL_VOTE_ADD':
      case 'MESSAGE_POLL_VOTE_REMOVE':
        this.fanOutChannelScopedEvent(event.type, event.payload);
        return;
    }
  }

  private fanOutChannelScopedEvent(
    eventType: string,
    payload: { channel_id: string; guild_id?: string | null; [key: string]: unknown },
  ): void {
    const channel = this.db.sqlite
      .query('SELECT id, type, guild_id, parent_id FROM channels WHERE id = ?')
      .get(payload.channel_id) as { id: string; type: number; guild_id: string | null; parent_id: string | null } | null;

    if (!channel) {
      if (payload.guild_id) {
        this.broadcastToGuild(payload.guild_id, eventType, payload);
      }
      return;
    }

    if (channel.guild_id === null) {
      this.fanOutToDmRecipients(channel.id, eventType, payload);
      return;
    }

    const guildId = channel.guild_id;
    this.broadcastToGuild(guildId, eventType, payload, (userId) =>
      this.canViewGuildChannel(guildId, channel.id, userId),
    );
  }

  private fanOutChannelLifecycleEvent(
    eventType: 'CHANNEL_CREATE' | 'CHANNEL_UPDATE',
    payload: DomainEventMap['CHANNEL_CREATE'],
  ): void {
    if (!payload.guild_id) {
      const channelRow = this.db.sqlite.query('SELECT * FROM channels WHERE id = ?').get(payload.id) as ChannelRow | null;
      const recipientIds = this.getDmRecipientUserIds(payload.id);
      for (const userId of recipientIds) {
        if (!this.sessionsByUser.has(userId)) continue;
        const personalized = channelRow ? this.serializeChannel(channelRow, userId) : payload;
        this.sendToUser(userId, eventType, personalized);
      }
      return;
    }

    const guildId = payload.guild_id;
    if (eventType === 'CHANNEL_CREATE') {
      // Everyone who can see the new channel gets it below, so the sync only has to add what it reveals.
      for (const userId of this.getGuildMemberUserIds(guildId)) {
        if (this.canViewGuildChannel(guildId, payload.id, userId)) this.knownChannels(guildId, userId)?.add(payload.id);
      }
    }
    this.syncVisibleChannels(guildId);
    this.broadcastToGuild(guildId, eventType, payload, (userId) =>
      Boolean(this.knownChannels(guildId, userId)?.has(payload.id)),
    );
  }

  private fanOutChannelBulkUpdate(payload: DomainEventMap['CHANNEL_UPDATE_BULK']): void {
    this.syncVisibleChannels(payload.guild_id);
    for (const userId of this.getGuildMemberUserIds(payload.guild_id)) {
      const known = this.knownChannels(payload.guild_id, userId);
      const channels = (payload.channels as Array<{ id: string }>).filter((channel) => known?.has(channel.id));
      if (channels.length > 0) this.sendToUser(userId, 'CHANNEL_UPDATE_BULK', { ...payload, channels });
    }
  }

  /** Invite codes let people in, so only those who manage the channel receive them. */
  private fanOutInvite(
    eventType: 'INVITE_CREATE' | 'INVITE_DELETE',
    payload: DomainEventMap['INVITE_CREATE'] | DomainEventMap['INVITE_DELETE'],
  ): void {
    const { guild_id: guildId, channel_id: channelId } = payload;
    if (!guildId) {
      this.fanOutToDmRecipients(channelId, eventType, payload);
      return;
    }
    const channelExists = this.channelExists(channelId);
    this.broadcastToGuild(guildId, eventType, payload, (userId) =>
      hasPermission(
        channelExists
          ? computeChannelPermissions(this.db, guildId, channelId, userId)
          : computeBasePermissions(this.db, guildId, userId),
        PermissionBits.MANAGE_CHANNELS,
      ),
    );
  }

  /** Sends a voice state to the member and to people who can see the channel they are in or just left. */
  private fanOutGuildVoiceState(
    guildId: string,
    payload: { user_id: string; session_id?: unknown; channel_id: string | null; [key: string]: unknown },
  ): void {
    const key = `${guildId}:${payload.user_id}:${String(payload.session_id ?? '')}`;
    const channels = [payload.channel_id, this.lastVoiceChannels.get(key)].filter((id): id is string => Boolean(id));
    if (payload.channel_id) this.lastVoiceChannels.set(key, payload.channel_id);
    else this.lastVoiceChannels.delete(key);
    const isPublic = channels.length === 0 || channels.some((id) => !this.channelExists(id));
    this.broadcastToGuild(
      guildId,
      'VOICE_STATE_UPDATE',
      payload,
      (userId) =>
        isPublic || userId === payload.user_id || channels.some((id) => this.canSeeVoiceChannel(guildId, id, userId)),
    );
  }

  /** People keep seeing the voice channel they are in, even one they were moved into. */
  private canSeeVoiceChannel(guildId: string, channelId: string, userId: string): boolean {
    return (
      this.canViewGuildChannel(guildId, channelId, userId) ||
      this.store.getGuildVoiceStates(guildId).some((state) => state.userId === userId && state.channelId === channelId)
    );
  }

  /** Shows a changed name or avatar to everyone who shares a guild, friendship or group with the user. */
  private fanOutProfile(userId: string): void {
    const user = this.getPartialUser(userId);
    const profile = JSON.stringify(user);
    if (!user || this.sentProfiles.get(userId) === profile) return;
    if (this.sessionsByUser.has(userId)) this.sentProfiles.set(userId, profile);
    for (const guildId of this.getUserGuildIds(userId)) {
      const [member] = this.serializeGuildMembers(guildId, userId);
      if (member) this.broadcastToGuild(guildId, 'GUILD_MEMBER_UPDATE', { guild_id: guildId, ...member });
    }
    this.broadcastPresence(userId, this.store.getPresence(userId)?.status ?? 'offline', { skipSelf: true });
  }

  private channelExists(channelId: string): boolean {
    return Boolean(this.db.sqlite.query('SELECT 1 FROM channels WHERE id = ?').get(channelId));
  }

  private knownChannels(guildId: string, userId: string): Set<string> | undefined {
    return this.visibleChannels.get(userId)?.get(guildId);
  }

  private rememberChannels(guildId: string, userId: string, channelIds: Set<string>): void {
    let guilds = this.visibleChannels.get(userId);
    if (!guilds) this.visibleChannels.set(userId, (guilds = new Map()));
    guilds.set(guildId, channelIds);
  }

  /** Tells connected members about channels that a role, overwrite or ownership change revealed or hid. */
  private syncVisibleChannels(guildId: string, onlyUserId?: string): void {
    for (const userId of onlyUserId ? [onlyUserId] : this.getGuildMemberUserIds(guildId)) {
      const known = this.knownChannels(guildId, userId);
      if (!known || !this.sessionsByUser.has(userId)) continue;
      const { channels, threads } = this.listVisibleChannelRows(guildId, userId);
      const visible = new Set(channels.map((channel) => channel.id));
      const lost: ChannelRow[] = [];
      for (const id of known) {
        if (visible.has(id)) continue;
        const row = this.db.sqlite.query('SELECT * FROM channels WHERE id = ?').get(id) as ChannelRow | null;
        if (row) lost.push(row);
        else visible.add(id); // Deleted: its own event follows and needs to know who saw the channel.
      }
      this.rememberChannels(guildId, userId, visible);

      const gained = channels.filter((channel) => !known.has(channel.id));
      gained.sort((a, b) => Number(b.type === ChannelTypes.GUILD_CATEGORY) - Number(a.type === ChannelTypes.GUILD_CATEGORY));
      for (const row of gained) this.sendToUser(userId, 'CHANNEL_CREATE', this.serializeChannel(row, userId));
      for (const row of lost) this.sendToUser(userId, 'CHANNEL_DELETE', this.serializeChannel(row, userId));
      if (gained.length > 0) this.sendChannelContents(guildId, userId, new Set(gained.map((row) => row.id)), threads);
    }
  }

  /** Active threads and people in voice of channels that just became visible to a user. */
  private sendChannelContents(guildId: string, userId: string, channelIds: Set<string>, threads: ChannelRow[]): void {
    const revealed = threads.filter((thread) => thread.parent_id && channelIds.has(thread.parent_id));
    if (revealed.length > 0) {
      const memberships = this.db.sqlite
        .query('SELECT thread_id, user_id, join_timestamp, flags FROM thread_members WHERE user_id = ? AND thread_id IN (SELECT value FROM json_each(?))')
        .all(userId, JSON.stringify(revealed.map((thread) => thread.id))) as Array<{
        thread_id: string;
        user_id: string;
        join_timestamp: string;
        flags: number;
      }>;
      this.sendToUser(userId, 'THREAD_LIST_SYNC', {
        guild_id: guildId,
        channel_ids: [...new Set(revealed.map((thread) => thread.parent_id))],
        threads: revealed.map((thread) => this.serializeChannel(thread, userId)),
        members: memberships.map((row) => ({
          id: row.thread_id,
          user_id: row.user_id,
          join_timestamp: toIsoTimestamp(row.join_timestamp),
          flags: row.flags,
        })),
      });
    }
    for (const state of this.store.getGuildVoiceStates(guildId)) {
      if (channelIds.has(state.channelId)) this.sendToUser(userId, 'VOICE_STATE_UPDATE', this.serializeVoiceState(state));
    }
  }

  private fanOutChannelDelete(payload: DomainEventMap['CHANNEL_DELETE']): void {
    const guildId = payload.guild_id;
    if (guildId) {
      this.broadcastToGuild(guildId, 'CHANNEL_DELETE', payload, (userId) =>
        Boolean(this.knownChannels(guildId, userId)?.delete(payload.id)),
      );
      this.syncVisibleChannels(guildId);
      return;
    }
    this.fanOutToDmRecipients(payload.id, 'CHANNEL_DELETE', payload);
  }

  private fanOutThreadLifecycleEvent(
    eventType: 'THREAD_CREATE' | 'THREAD_UPDATE',
    payload: DomainEventMap['THREAD_CREATE'],
  ): void {
    this.broadcastToGuild(payload.guild_id, eventType, payload, (userId) =>
      this.canViewGuildChannel(payload.guild_id, payload.id, userId),
    );
  }

  private fanOutThreadDelete(payload: DomainEventMap['THREAD_DELETE']): void {
    if (payload.parent_id) {
      const parentExists = this.db.sqlite.query('SELECT 1 FROM channels WHERE id = ?').get(payload.parent_id);
      if (parentExists) {
        this.broadcastToGuild(payload.guild_id, 'THREAD_DELETE', payload, (userId) =>
          this.canViewGuildChannel(payload.guild_id, payload.parent_id!, userId),
        );
        return;
      }
    }
    this.broadcastToGuild(payload.guild_id, 'THREAD_DELETE', payload);
  }

  private fanOutGuildCreate(payload: DomainEventMap['GUILD_CREATE']): void {
    for (const userId of this.getGuildMemberUserIds(payload.id)) {
      const sessions = this.sessionsByUser.get(userId);
      if (!sessions || sessions.size === 0) continue;
      for (const session of sessions) {
        session.guildIds.add(payload.id);
        const readyGuild = this.buildGuildReadyData(payload.id, userId) ?? payload;
        this.dispatchToSession(session, 'GUILD_CREATE', readyGuild);
      }
    }
  }

  /** The event describes the guild as the editor sees it, so their channels and permissions are left out. */
  private fanOutGuildUpdate(payload: DomainEventMap['GUILD_UPDATE']): void {
    const { channels: _channels, permissions: _permissions, ...shared } = payload;
    for (const userId of this.getGuildMemberUserIds(payload.id)) {
      if (!this.sessionsByUser.has(userId)) continue;
      const permissions = computeBasePermissions(this.db, payload.id, userId).toString();
      this.sendToUser(userId, 'GUILD_UPDATE', { ...shared, guild_id: payload.id, permissions });
    }
  }

  private fanOutGuildDelete(payload: DomainEventMap['GUILD_DELETE']): void {
    for (const session of this.sessionsById.values()) {
      if (session.guildIds.has(payload.id)) {
        if (!payload.unavailable) {
          session.guildIds.delete(payload.id);
          this.visibleChannels.get(session.userId)?.delete(payload.id);
        }
        this.dispatchToSession(session, 'GUILD_DELETE', payload);
      }
    }
  }

  private fanOutGuildMemberAdd(payload: DomainEventMap['GUILD_MEMBER_ADD']): void {
    const joinedUserId = typeof payload.user?.id === 'string' ? payload.user.id : null;
    if (joinedUserId) {
      const joinedSessions = this.sessionsByUser.get(joinedUserId);
      if (joinedSessions) {
        const readyGuild = this.buildGuildReadyData(payload.guild_id, joinedUserId);
        for (const session of joinedSessions) {
          session.guildIds.add(payload.guild_id);
          if (readyGuild) {
            this.dispatchToSession(session, 'GUILD_CREATE', readyGuild);
          }
        }
      }
    }

    this.broadcastToGuild(
      payload.guild_id,
      'GUILD_MEMBER_ADD',
      payload,
      (userId) => userId !== joinedUserId,
    );
  }

  private fanOutGuildMemberRemove(payload: DomainEventMap['GUILD_MEMBER_REMOVE']): void {
    const removedUserId = typeof payload.user?.id === 'string' ? payload.user.id : null;
    this.broadcastToGuild(payload.guild_id, 'GUILD_MEMBER_REMOVE', payload);

    if (removedUserId) {
      this.visibleChannels.get(removedUserId)?.delete(payload.guild_id);
      const removedSessions = this.sessionsByUser.get(removedUserId);
      if (removedSessions) {
        for (const session of removedSessions) {
          session.guildIds.delete(payload.guild_id);
          this.dispatchToSession(session, 'GUILD_DELETE', { id: payload.guild_id });
        }
      }
    }
  }

  private fanOutToDmRecipients(channelId: string, eventType: string, payload: unknown): void {
    for (const recipientId of this.getDmRecipientUserIds(channelId)) {
      this.sendToUser(recipientId, eventType, payload);
    }
  }

  // ==================== DB & Serialization Helpers ====================

  private isGuildMember(guildId: string, userId: string): boolean {
    return Boolean(
      this.db.sqlite.query('SELECT 1 FROM guild_members WHERE guild_id = ? AND user_id = ?').get(guildId, userId),
    );
  }

  private canViewGuildChannel(guildId: string, channelId: string, userId: string): boolean {
    const perms = computeChannelPermissions(this.db, guildId, channelId, userId);
    return hasPermission(perms, PermissionBits.VIEW_CHANNEL);
  }

  private getUserGuildIds(userId: string): Set<string> {
    const rows = this.db.sqlite
      .query('SELECT guild_id FROM guild_members WHERE user_id = ?')
      .all(userId) as Array<{ guild_id: string }>;
    return new Set(rows.map((r) => r.guild_id));
  }

  private getGuildMemberUserIds(guildId: string): string[] {
    const rows = this.db.sqlite
      .query('SELECT user_id FROM guild_members WHERE guild_id = ?')
      .all(guildId) as Array<{ user_id: string }>;
    return rows.map((r) => r.user_id);
  }

  private getDmRecipientUserIds(channelId: string): string[] {
    const rows = this.db.sqlite
      .query('SELECT user_id FROM dm_recipients WHERE channel_id = ?')
      .all(channelId) as Array<{ user_id: string }>;
    return rows.map((r) => r.user_id);
  }

  private getPartialUser(userId: string): UserPartialResponse | null {
    const row = this.db.sqlite
      .query('SELECT id, username, discriminator, global_name, avatar_hash, flags, is_bot FROM users WHERE id = ?')
      .get(userId) as UserRow | null;
    if (!row) return null;
    return this.toPartialUser(row);
  }

  private toPartialUser(row: UserRow): UserPartialResponse {
    return {
      id: row.id,
      username: row.username,
      discriminator: row.discriminator,
      global_name: row.global_name,
      avatar: row.avatar_hash,
      avatar_color: null,
      ...(row.is_bot ? { bot: true } : {}),
      flags: row.flags,
    };
  }

  private getPartialUsersMap(userIds: string[]): Map<string, UserPartialResponse> {
    const map = new Map<string, UserPartialResponse>();
    const unique = [...new Set(userIds)];
    if (unique.length === 0) return map;
    const placeholders = unique.map(() => '?').join(', ');
    const rows = this.db.sqlite
      .query(`SELECT id, username, discriminator, global_name, avatar_hash, flags, is_bot FROM users WHERE id IN (${placeholders})`)
      .all(...unique) as UserRow[];
    for (const row of rows) {
      map.set(row.id, this.toPartialUser(row));
    }
    return map;
  }

  private buildReadyPayload(
    user: UserRecord,
    sessionId: string,
    authSessionIdHash: string | null = null,
  ): Record<string, unknown> {
    const guildRows = this.db.sqlite
      .query(
        `SELECT g.*, gm.joined_at
         FROM guilds g
         JOIN guild_members gm ON gm.guild_id = g.id
         WHERE gm.user_id = ?
         ORDER BY g.id ASC`,
      )
      .all(user.id) as GuildRow[];

    const guilds: Array<Record<string, unknown>> = [];
    const userCache = new Map<string, UserPartialResponse>();
    const presenceMap = new Map<string, Record<string, unknown>>();

    for (const guildRow of guildRows) {
      const guildReady = this.buildGuildReadyDataFromRow(guildRow, user.id, userCache, presenceMap);
      guilds.push(guildReady);
    }

    for (const contactId of this.getContactIds(user.id)) {
      const status = this.store.getPresence(contactId)?.status ?? 'offline';
      if (presenceMap.has(contactId) || status === 'offline' || status === 'invisible') continue;
      const contact = this.getPartialUser(contactId);
      if (contact) presenceMap.set(contactId, this.buildPresenceRecord(contact, status));
    }

    const privateChannels = this.listPrivateChannels(user.id, userCache);
    const readStates = this.listReadStates(user.id);

    return {
      v: 1,
      version: 1,
      session_id: sessionId,
      auth_session_id_hash: authSessionIdHash,
      user: this.authService.toPrivateUser(user),
      user_settings: this.authService.getUserSettings(user.id),
      user_guild_settings: this.authService.listUserGuildSettings(user.id),
      guilds,
      private_channels: privateChannels,
      read_states: readStates,
      users: Array.from(userCache.values()),
      presences: Array.from(presenceMap.values()),
      relationships: this.listReadyRelationships(user.id),
      sessions: [],
      notes: this.authService.getUserNotes(user.id),
      pinned_dms: this.listReadyPinnedDms(user.id),
    };
  }

  private listReadyRelationships(userId: string): Array<Record<string, unknown>> {
    const rows = this.db.sqlite
      .query(
        `SELECT r.target_user_id, r.type, r.nickname, r.share_voice_activity, r.since,
                u.username, u.discriminator, u.global_name, u.avatar_hash, u.flags, u.is_bot,
                COALESCE(rev.share_voice_activity, 0) AS friend_shares_voice
         FROM relationships r
         JOIN users u ON u.id = r.target_user_id
         LEFT JOIN relationships rev
           ON rev.user_id = r.target_user_id AND rev.target_user_id = r.user_id
         WHERE r.user_id = ? AND u.disabled = 0
         ORDER BY r.since DESC`,
      )
      .all(userId) as Array<{
      target_user_id: string;
      type: number;
      nickname: string | null;
      share_voice_activity: number;
      since: string;
      username: string;
      discriminator: string;
      global_name: string | null;
      avatar_hash: string | null;
      flags: number;
      is_bot: number;
      friend_shares_voice: number;
    }>;

    return rows.map((row) => ({
      id: row.target_user_id,
      type: row.type,
      user: {
        id: row.target_user_id,
        username: row.username,
        discriminator: row.discriminator,
        global_name: row.global_name,
        avatar: row.avatar_hash,
        avatar_color: null,
        ...(row.is_bot ? { bot: true } : {}),
        flags: row.flags,
      },
      since: row.since,
      nickname: row.nickname,
      share_voice_activity: Boolean(row.share_voice_activity),
      friend_shares_voice_activity: row.type === 1 ? Boolean(row.friend_shares_voice) : true,
    }));
  }

  private listReadyPinnedDms(userId: string): string[] {
    const rows = this.db.sqlite
      .query('SELECT channel_id FROM pinned_dms WHERE user_id = ? ORDER BY pinned_at DESC')
      .all(userId) as Array<{ channel_id: string }>;
    return rows.map((r) => r.channel_id);
  }

  private buildGuildReadyData(guildId: string, userId: string): Record<string, unknown> | null {
    const row = this.db.sqlite
      .query(
        `SELECT g.*, gm.joined_at
         FROM guilds g
         JOIN guild_members gm ON gm.guild_id = g.id
         WHERE g.id = ? AND gm.user_id = ?`,
      )
      .get(guildId, userId) as GuildRow | null;
    if (!row) return null;
    return this.buildGuildReadyDataFromRow(row, userId);
  }

  private buildGuildReadyDataFromRow(
    guild: GuildRow,
    userId: string,
    userCache?: Map<string, UserPartialResponse>,
    presenceMap?: Map<string, Record<string, unknown>>,
  ): Record<string, unknown> {
    const roleRows = this.db.sqlite
      .query('SELECT id, name, color, permissions, position, hoist, mentionable, hoist_position, icon_hash, unicode_emoji FROM roles WHERE guild_id = ? ORDER BY position ASC, id ASC')
      .all(guild.id) as RoleRow[];
    const roles = roleRows.map((r) => ({
      id: r.id,
      name: r.name,
      color: r.color,
      position: r.position,
      hoist_position: r.hoist_position,
      permissions: r.permissions,
      hoist: Boolean(r.hoist),
      mentionable: Boolean(r.mentionable),
      icon: r.icon_hash,
      unicode_emoji: r.unicode_emoji,
    }));

    const members = this.serializeGuildMembers(guild.id);
    const guildPresences: Array<Record<string, unknown>> = [];

    for (const member of members) {
      const partialUser = member.user as UserPartialResponse;
      userCache?.set(partialUser.id, partialUser);

      const presence = this.store.getPresence(partialUser.id);
      if (presence && presence.status !== 'offline') {
        const effectiveStatus: PresenceStatus =
          presence.status === 'invisible' && partialUser.id !== userId ? 'offline' : presence.status;
        if (effectiveStatus !== 'offline') {
          const record = this.buildPresenceRecord(partialUser, effectiveStatus);
          guildPresences.push(record);
          presenceMap?.set(partialUser.id, record);
        }
      }
    }

    const visible = this.listVisibleChannelRows(guild.id, userId);
    const channels = visible.channels.map((row) => this.serializeChannel(row, userId));
    const threads = visible.threads.map((row) => this.serializeChannel(row, userId));
    this.rememberChannels(guild.id, userId, new Set(visible.channels.map((row) => row.id)));
    const voiceStates = this.store
      .getGuildVoiceStates(guild.id)
      .filter((vs) => vs.userId === userId || this.canSeeVoiceChannel(guild.id, vs.channelId, userId))
      .map((vs) => this.serializeVoiceState(vs));
    const permissions = computeBasePermissions(this.db, guild.id, userId).toString();

    return {
      id: guild.id,
      properties: {
        id: guild.id,
        name: guild.name,
        icon: guild.icon_hash,
        banner: guild.banner_hash,
        splash: guild.splash_hash,
        embed_splash: guild.embed_splash_hash,
        owner_id: guild.owner_id,
        description: guild.description,
        vanity_url_code: guild.vanity_url_code,
        system_channel_id: guild.system_channel_id,
        system_channel_flags: guild.system_channel_flags,
        rules_channel_id: guild.rules_channel_id,
        afk_channel_id: guild.afk_channel_id,
        afk_timeout: guild.afk_timeout,
        default_message_notifications: guild.default_message_notifications,
        verification_level: guild.verification_level,
        explicit_content_filter: guild.explicit_content_filter,
        mfa_level: 0,
        nsfw: false,
        nsfw_level: 0,
        features: safeJsonParse<string[]>(guild.features_json, []),
        permissions,
        member_count: members.length,
        online_count: guildPresences.length,
      },
      roles,
      channels,
      threads,
      emojis: listEmojiRows(this.db, guild.id).map(serializeEmoji),
      stickers: listStickerRows(this.db, guild.id).map(serializeSticker),
      members,
      member_count: members.length,
      online_count: guildPresences.length,
      presences: guildPresences,
      voice_states: voiceStates,
      joined_at: guild.joined_at ? toIsoTimestamp(guild.joined_at) : null,
    };
  }

  private serializeGuildMembers(guildId: string, onlyUserId: string | null = null): Array<Record<string, unknown>> {
    const memberRows = this.db.sqlite
      .query(
        `SELECT gm.user_id, gm.nick, gm.avatar_hash, gm.banner_hash, gm.joined_at,
                gm.communication_disabled_until, gm.deaf, gm.mute,
                u.username, u.discriminator, u.global_name, u.avatar_hash AS user_avatar_hash,
                u.flags AS user_flags, u.is_bot
         FROM guild_members gm
         JOIN users u ON u.id = gm.user_id
         WHERE gm.guild_id = ?1 AND (?2 IS NULL OR gm.user_id = ?2)
         ORDER BY gm.user_id ASC`,
      )
      .all(guildId, onlyUserId) as MemberWithUserRow[];

    const roleMappings = this.db.sqlite
      .query('SELECT user_id, role_id FROM member_roles WHERE guild_id = ?')
      .all(guildId) as Array<{ user_id: string; role_id: string }>;
    const rolesByUser = new Map<string, string[]>();
    for (const mapping of roleMappings) {
      let arr = rolesByUser.get(mapping.user_id);
      if (!arr) {
        arr = [];
        rolesByUser.set(mapping.user_id, arr);
      }
      arr.push(mapping.role_id);
    }

    return memberRows.map((row) => ({
      user: this.toPartialUser({
        id: row.user_id,
        username: row.username,
        discriminator: row.discriminator,
        global_name: row.global_name,
        avatar_hash: row.user_avatar_hash,
        flags: row.user_flags,
        is_bot: row.is_bot,
      }),
      nick: row.nick,
      avatar: row.avatar_hash,
      banner: row.banner_hash,
      accent_color: null,
      roles: rolesByUser.get(row.user_id) ?? [],
      joined_at: toIsoTimestamp(row.joined_at),
      mute: Boolean(row.mute),
      deaf: Boolean(row.deaf),
      communication_disabled_until: row.communication_disabled_until
        ? toIsoTimestamp(row.communication_disabled_until)
        : null,
    }));
  }

  private listVisibleChannelRows(guildId: string, userId: string): { channels: ChannelRow[]; threads: ChannelRow[] } {
    const rows = this.db.sqlite
      .query('SELECT * FROM channels WHERE guild_id = ? ORDER BY position ASC, id ASC')
      .all(guildId) as ChannelRow[];

    const nonThreads = rows.filter((c) => !THREAD_CHANNEL_TYPES.has(c.type));
    const threadRows = rows.filter((c) => THREAD_CHANNEL_TYPES.has(c.type));

    const visibleNonCategory = new Set<string>();
    const visibleParentIds = new Set<string>();
    for (const ch of nonThreads) {
      if (ch.type === ChannelTypes.GUILD_CATEGORY) continue;
      if (this.canViewGuildChannel(guildId, ch.id, userId)) {
        visibleNonCategory.add(ch.id);
        if (ch.parent_id) visibleParentIds.add(ch.parent_id);
      }
    }

    const channels = nonThreads.filter((ch) =>
      ch.type === ChannelTypes.GUILD_CATEGORY
        ? visibleParentIds.has(ch.id) || this.canViewGuildChannel(guildId, ch.id, userId)
        : visibleNonCategory.has(ch.id),
    );

    const threads: ChannelRow[] = [];
    for (const th of threadRows) {
      const meta = safeJsonParse<{ archived?: boolean }>(th.thread_metadata_json, {});
      if (meta.archived) continue;
      if (!this.canViewGuildChannel(guildId, th.id, userId)) continue;
      threads.push(th);
    }

    return { channels, threads };
  }

  private listPrivateChannels(
    userId: string,
    userCache?: Map<string, UserPartialResponse>,
  ): Array<Record<string, unknown>> {
    const rows = this.db.sqlite
      .query(
        `SELECT c.*
         FROM channels c
         JOIN dm_recipients dr ON dr.channel_id = c.id
         WHERE dr.user_id = ? AND dr.closed = 0 AND c.type IN (?, ?)
         ORDER BY COALESCE(c.last_message_id, c.id) DESC`,
      )
      .all(userId, ChannelTypes.DM, ChannelTypes.GROUP_DM) as ChannelRow[];

    return rows.map((row) => this.serializeChannel(row, userId, userCache));
  }

  private serializeChannel(
    row: ChannelRow,
    currentUserId?: string,
    userCache?: Map<string, UserPartialResponse>,
  ): Record<string, unknown> {
    if (THREAD_CHANNEL_TYPES.has(row.type)) {
      const meta = safeJsonParse<Record<string, unknown>>(row.thread_metadata_json, {});
      const createdIso = toIsoTimestamp((meta.create_timestamp as string | undefined) ?? row.created_at);
      return {
        id: row.id,
        type: row.type,
        guild_id: row.guild_id,
        parent_id: row.parent_id,
        owner_id: row.owner_id ?? row.webhook_owner_id,
        name: row.name,
        last_message_id: row.last_message_id,
        last_pin_timestamp: row.last_pin_timestamp ? toIsoTimestamp(row.last_pin_timestamp) : null,
        rate_limit_per_user: row.rate_limit_per_user,
        flags: row.flags,
        thread_metadata: {
          archived: Boolean(meta.archived),
          auto_archive_duration:
            typeof meta.auto_archive_duration === 'number'
              ? meta.auto_archive_duration
              : DEFAULT_THREAD_AUTO_ARCHIVE_DURATION,
          archive_timestamp: toIsoTimestamp((meta.archive_timestamp as string | undefined) ?? createdIso),
          locked: Boolean(meta.locked),
          create_timestamp: createdIso,
          ...(row.type === ChannelTypes.PRIVATE_THREAD ? { invitable: meta.invitable ?? true } : {}),
        },
        message_count: row.message_count,
        total_message_sent: row.message_count,
        member_count: Math.min(row.member_count, THREAD_MEMBER_COUNT_CAP),
      };
    }

    if (row.type === ChannelTypes.DM || row.type === ChannelTypes.GROUP_DM) {
      const recipientIds = this.getDmRecipientUserIds(row.id);
      const otherIds = currentUserId ? recipientIds.filter((id) => id !== currentUserId) : recipientIds;
      const userMap = this.getPartialUsersMap(otherIds);
      const recipients = otherIds
        .map((id) => {
          const u = userMap.get(id);
          if (u) userCache?.set(u.id, u);
          return u;
        })
        .filter(Boolean);

      return {
        id: row.id,
        type: row.type,
        last_message_id: row.last_message_id,
        last_pin_timestamp: row.last_pin_timestamp ? toIsoTimestamp(row.last_pin_timestamp) : null,
        recipients,
        ...(row.type === ChannelTypes.GROUP_DM
          ? {
              name: row.name,
              icon: row.icon_hash,
              owner_id: row.owner_id,
            }
          : {}),
      };
    }

    const overwrites = this.db.sqlite
      .query('SELECT target_id, type, allow, deny FROM channel_overwrites WHERE channel_id = ?')
      .all(row.id) as Array<{ target_id: string; type: number; allow: string; deny: string }>;

    const base: Record<string, unknown> = {
      id: row.id,
      type: row.type,
      guild_id: row.guild_id,
      parent_id: row.parent_id,
      name: row.name,
      topic: row.topic,
      position: row.position,
      nsfw: Boolean(row.nsfw),
      rate_limit_per_user: row.rate_limit_per_user,
      flags: row.flags,
      last_message_id: row.last_message_id,
      last_pin_timestamp: row.last_pin_timestamp ? toIsoTimestamp(row.last_pin_timestamp) : null,
      permission_overwrites: overwrites.map((ow) => ({
        id: ow.target_id,
        type: ow.type,
        allow: ow.allow,
        deny: ow.deny,
      })),
    };

    if (row.type === ChannelTypes.GUILD_VOICE) {
      base.bitrate = row.bitrate ?? 64000;
      base.user_limit = row.user_limit ?? 0;
      base.rtc_region = row.rtc_region;
    }

    if (THREAD_PARENT_CHANNEL_TYPES.has(row.type)) {
      base.default_auto_archive_duration = row.default_auto_archive_duration;
      base.default_thread_rate_limit_per_user = row.default_thread_rate_limit_per_user ?? 0;
    }

    if (THREAD_ONLY_CHANNEL_TYPES.has(row.type)) {
      base.available_tags = safeJsonParse<unknown[]>(row.available_tags_json, []);
      base.default_reaction_emoji = safeJsonParse<unknown>(row.default_reaction_emoji_json, null);
      base.default_sort_order = row.default_sort_order;
      base.default_forum_layout = row.default_forum_layout ?? ForumLayoutTypes.DEFAULT;
    }

    return base;
  }

  private listReadStates(userId: string): Array<Record<string, unknown>> {
    const rows = this.db.sqlite
      .query(
        `SELECT rs.channel_id, rs.last_message_id, rs.mention_count, rs.flags, c.last_pin_timestamp
         FROM read_states rs
         JOIN channels c ON c.id = rs.channel_id
         WHERE rs.user_id = ?`,
      )
      .all(userId) as Array<{
      channel_id: string;
      last_message_id: string | null;
      mention_count: number;
      flags: number;
      last_pin_timestamp: string | null;
    }>;

    return rows.map((row) => ({
      id: row.channel_id,
      last_message_id: row.last_message_id,
      mention_count: row.mention_count,
      flags: row.flags ?? ReadStateFlags.IS_GUILD_CHANNEL,
      last_pin_timestamp: row.last_pin_timestamp ? toIsoTimestamp(row.last_pin_timestamp) : null,
    }));
  }

  private serializeVoiceState(vs: VoiceStateEntry): Record<string, unknown> {
    return {
      user_id: vs.userId,
      guild_id: vs.guildId,
      channel_id: vs.channelId,
      session_id: vs.sessionId,
      deaf: vs.deaf,
      mute: vs.mute,
      self_deaf: vs.selfDeaf,
      self_mute: vs.selfMute,
      self_stream: vs.selfStream,
      self_video: vs.selfVideo,
      suppress: vs.suppress,
    };
  }
}
