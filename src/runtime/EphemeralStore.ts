// SPDX-License-Identifier: AGPL-3.0-or-later

export type PresenceStatus = 'online' | 'idle' | 'dnd' | 'invisible' | 'offline';

export interface PresenceInput {
  status: PresenceStatus;
  customStatus?: string | null;
  activities?: unknown[];
  ttlMs?: number;
}

export interface PresenceEntry {
  userId: string;
  status: PresenceStatus;
  customStatus: string | null;
  activities: unknown[];
  updatedAt: number;
  expiresAt?: number;
}

export interface TypingEntry {
  channelId: string;
  userId: string;
  startedAt: number;
  expiresAt: number;
}

export interface VoiceStateInput {
  userId: string;
  guildId: string | null;
  channelId: string | null;
  sessionId: string;
  deaf: boolean;
  mute: boolean;
  selfDeaf: boolean;
  selfMute: boolean;
  selfStream: boolean;
  selfVideo: boolean;
  suppress: boolean;
}

export interface VoiceStateEntry {
  userId: string;
  guildId: string | null;
  channelId: string;
  sessionId: string;
  deaf: boolean;
  mute: boolean;
  selfDeaf: boolean;
  selfMute: boolean;
  selfStream: boolean;
  selfVideo: boolean;
  suppress: boolean;
  updatedAt: number;
}

export interface RateLimitResult {
  allowed: boolean;
  remaining: number;
  limit: number;
  resetAt: number;
  retryAfterSeconds: number;
}

interface RateLimitBucket {
  tokens: number;
  lastRefillAt: number;
  expiresAt: number;
}

export interface OidcStateInput {
  codeVerifier: string;
  redirectTo?: string;
  userId?: string;
  nonce?: string;
  clientBindingHash?: string;
  redirectUri?: string;
}

export interface OidcStateEntry extends OidcStateInput {
  state: string;
  createdAt: number;
  expiresAt: number;
}

export interface SudoCodeEntry {
  userId: string;
  code: string;
  createdAt: number;
  expiresAt: number;
}

export interface EphemeralStoreOptions {
  now?: () => number;
  cleanupIntervalMs?: number;
}

const DEFAULT_TYPING_TTL_MS = 10_000;
const DEFAULT_OIDC_STATE_TTL_MS = 10 * 60 * 1000;
const DEFAULT_SUDO_CODE_TTL_MS = 5 * 60 * 1000;
const DEFAULT_CLEANUP_INTERVAL_MS = 30_000;

/** In-memory ephemeral runtime store replacing Redis/Valkey for presence, typing, voice, rate limits, and OIDC state. */
export class EphemeralStore {
  private readonly now: () => number;
  private readonly presences = new Map<string, PresenceEntry>();
  private readonly typingByChannel = new Map<string, Map<string, TypingEntry>>();
  private readonly voiceStatesByUser = new Map<string, VoiceStateEntry>();
  private readonly rateLimits = new Map<string, RateLimitBucket>();
  private readonly oidcStates = new Map<string, OidcStateEntry>();
  private readonly sudoCodes = new Map<string, SudoCodeEntry>();
  private readonly flowStates = new Map<string, { value: unknown; expiresAt: number }>();
  private cleanupTimer: ReturnType<typeof setInterval> | null = null;

  constructor(options: EphemeralStoreOptions = {}) {
    this.now = options.now ?? (() => Date.now());
    const intervalMs = options.cleanupIntervalMs ?? DEFAULT_CLEANUP_INTERVAL_MS;
    if (intervalMs > 0) {
      this.cleanupTimer = setInterval(() => {
        this.pruneExpired();
      }, intervalMs);
      this.cleanupTimer.unref?.();
    }
  }

  setPresence(userId: string, input: PresenceInput): PresenceEntry {
    const timestamp = this.now();
    const entry: PresenceEntry = {
      userId,
      status: input.status,
      customStatus: input.customStatus ?? null,
      activities: input.activities ?? [],
      updatedAt: timestamp,
      expiresAt: input.ttlMs !== undefined ? timestamp + input.ttlMs : undefined,
    };
    this.presences.set(userId, entry);
    return entry;
  }

  getPresence(userId: string): PresenceEntry | undefined {
    const entry = this.presences.get(userId);
    if (!entry) return undefined;
    if (entry.expiresAt !== undefined && this.now() >= entry.expiresAt) {
      this.presences.delete(userId);
      return undefined;
    }
    return entry;
  }

  deletePresence(userId: string): void {
    this.presences.delete(userId);
  }

  setTyping(channelId: string, userId: string, ttlMs: number = DEFAULT_TYPING_TTL_MS): TypingEntry {
    const timestamp = this.now();
    const entry: TypingEntry = {
      channelId,
      userId,
      startedAt: timestamp,
      expiresAt: timestamp + Math.max(1, ttlMs),
    };
    let channelMap = this.typingByChannel.get(channelId);
    if (!channelMap) {
      channelMap = new Map();
      this.typingByChannel.set(channelId, channelMap);
    }
    channelMap.set(userId, entry);
    return entry;
  }

  clearTyping(channelId: string, userId: string): void {
    const channelMap = this.typingByChannel.get(channelId);
    if (!channelMap) return;
    channelMap.delete(userId);
    if (channelMap.size === 0) {
      this.typingByChannel.delete(channelId);
    }
  }

  getTypingUsers(channelId: string): TypingEntry[] {
    const channelMap = this.typingByChannel.get(channelId);
    if (!channelMap) return [];
    const timestamp = this.now();
    const active: TypingEntry[] = [];
    for (const [userId, entry] of channelMap.entries()) {
      if (timestamp >= entry.expiresAt) {
        channelMap.delete(userId);
      } else {
        active.push(entry);
      }
    }
    if (channelMap.size === 0) {
      this.typingByChannel.delete(channelId);
    }
    return active;
  }

  setVoiceState(input: VoiceStateInput): VoiceStateEntry | null {
    if (input.channelId === null) {
      this.voiceStatesByUser.delete(input.userId);
      return null;
    }

    const entry: VoiceStateEntry = {
      userId: input.userId,
      guildId: input.guildId,
      channelId: input.channelId,
      sessionId: input.sessionId,
      deaf: input.deaf,
      mute: input.mute,
      selfDeaf: input.selfDeaf,
      selfMute: input.selfMute,
      selfStream: input.selfStream,
      selfVideo: input.selfVideo,
      suppress: input.suppress,
      updatedAt: this.now(),
    };
    this.voiceStatesByUser.set(input.userId, entry);
    return entry;
  }

  getUserVoiceState(userId: string): VoiceStateEntry | undefined {
    return this.voiceStatesByUser.get(userId);
  }

  clearUserVoiceState(userId: string): VoiceStateEntry | null {
    const existing = this.voiceStatesByUser.get(userId) ?? null;
    this.voiceStatesByUser.delete(userId);
    return existing;
  }

  getChannelVoiceStates(channelId: string): VoiceStateEntry[] {
    const result: VoiceStateEntry[] = [];
    for (const entry of this.voiceStatesByUser.values()) {
      if (entry.channelId === channelId) {
        result.push(entry);
      }
    }
    return result;
  }

  getGuildVoiceStates(guildId: string): VoiceStateEntry[] {
    const result: VoiceStateEntry[] = [];
    for (const entry of this.voiceStatesByUser.values()) {
      if (entry.guildId === guildId) {
        result.push(entry);
      }
    }
    return result;
  }

  getAllVoiceStates(): VoiceStateEntry[] {
    return Array.from(this.voiceStatesByUser.values());
  }

  peekRateLimit(key: string, limit: number, windowMs: number, cost = 1): RateLimitResult {
    return this.evaluateRateLimit(key, limit, windowMs, cost, false);
  }

  consumeRateLimit(key: string, limit: number, windowMs: number, cost = 1): RateLimitResult {
    return this.evaluateRateLimit(key, limit, windowMs, cost, true);
  }

  private evaluateRateLimit(
    key: string,
    limit: number,
    windowMs: number,
    cost: number,
    commit: boolean,
  ): RateLimitResult {
    const timestamp = this.now();
    if (limit <= 0 || windowMs <= 0) {
      const waitMs = Math.max(1000, windowMs);
      return {
        allowed: false,
        remaining: 0,
        limit: Math.max(0, limit),
        resetAt: timestamp + waitMs,
        retryAfterSeconds: waitMs / 1000,
      };
    }

    const existing = this.rateLimits.get(key);
    let tokens = limit;
    if (existing) {
      const elapsed = Math.max(0, timestamp - existing.lastRefillAt);
      const refilled = (elapsed / windowMs) * limit;
      tokens = Math.min(limit, existing.tokens + refilled);
    }

    if (tokens >= cost) {
      const nextTokens = tokens - cost;
      const refillTimeMs = Math.ceil(((limit - nextTokens) / limit) * windowMs);
      if (commit) {
        this.rateLimits.set(key, {
          tokens: nextTokens,
          lastRefillAt: timestamp,
          expiresAt: timestamp + windowMs,
        });
      }
      return {
        allowed: true,
        remaining: Math.floor(nextTokens),
        limit,
        resetAt: timestamp + refillTimeMs,
        retryAfterSeconds: 0,
      };
    }

    const deficit = cost - tokens;
    const waitMs = Math.max(1, Math.ceil((deficit / limit) * windowMs));
    if (commit) {
      this.rateLimits.set(key, {
        tokens,
        lastRefillAt: timestamp,
        expiresAt: timestamp + windowMs,
      });
    }
    return {
      allowed: false,
      remaining: 0,
      limit,
      resetAt: timestamp + waitMs,
      retryAfterSeconds: waitMs / 1000,
    };
  }

  putOidcState(state: string, input: OidcStateInput, ttlMs: number = DEFAULT_OIDC_STATE_TTL_MS): void {
    const timestamp = this.now();
    this.oidcStates.set(state, {
      ...input,
      state,
      createdAt: timestamp,
      expiresAt: timestamp + Math.max(1, ttlMs),
    });
  }

  takeOidcState(state: string): OidcStateEntry | undefined {
    const entry = this.oidcStates.get(state);
    this.oidcStates.delete(state);
    if (!entry) return undefined;
    if (this.now() >= entry.expiresAt) {
      return undefined;
    }
    return entry;
  }

  putSudoCode(userId: string, code: string, ttlMs: number = DEFAULT_SUDO_CODE_TTL_MS): SudoCodeEntry {
    const timestamp = this.now();
    const entry: SudoCodeEntry = {
      userId,
      code,
      createdAt: timestamp,
      expiresAt: timestamp + Math.max(1, ttlMs),
    };
    this.sudoCodes.set(userId, entry);
    return entry;
  }

  verifySudoCode(userId: string, code: string): boolean {
    const entry = this.sudoCodes.get(userId);
    if (!entry) return false;
    if (this.now() >= entry.expiresAt) {
      this.sudoCodes.delete(userId);
      return false;
    }
    if (entry.code !== code) {
      return false;
    }
    this.sudoCodes.delete(userId);
    return true;
  }

  putFlowState<T>(key: string, value: T, ttlMs: number = 15 * 60 * 1000): void {
    this.flowStates.set(key, {
      value,
      expiresAt: this.now() + Math.max(1, ttlMs),
    });
  }

  getFlowState<T>(key: string): T | undefined {
    const entry = this.flowStates.get(key);
    if (!entry) return undefined;
    if (this.now() >= entry.expiresAt) {
      this.flowStates.delete(key);
      return undefined;
    }
    return entry.value as T;
  }

  deleteFlowState(key: string): void {
    this.flowStates.delete(key);
  }

  pruneExpired(): number {
    const timestamp = this.now();
    let removed = 0;

    for (const [userId, entry] of this.presences.entries()) {
      if (entry.expiresAt !== undefined && timestamp >= entry.expiresAt) {
        this.presences.delete(userId);
        removed += 1;
      }
    }

    for (const [channelId, channelMap] of this.typingByChannel.entries()) {
      for (const [userId, entry] of channelMap.entries()) {
        if (timestamp >= entry.expiresAt) {
          channelMap.delete(userId);
          removed += 1;
        }
      }
      if (channelMap.size === 0) {
        this.typingByChannel.delete(channelId);
      }
    }

    for (const [key, bucket] of this.rateLimits.entries()) {
      if (timestamp >= bucket.expiresAt) {
        this.rateLimits.delete(key);
        removed += 1;
      }
    }

    for (const [state, entry] of this.oidcStates.entries()) {
      if (timestamp >= entry.expiresAt) {
        this.oidcStates.delete(state);
        removed += 1;
      }
    }

    for (const [userId, entry] of this.sudoCodes.entries()) {
      if (timestamp >= entry.expiresAt) {
        this.sudoCodes.delete(userId);
        removed += 1;
      }
    }

    for (const [key, entry] of this.flowStates.entries()) {
      if (timestamp >= entry.expiresAt) {
        this.flowStates.delete(key);
        removed += 1;
      }
    }

    return removed;
  }

  dispose(): void {
    if (this.cleanupTimer) {
      clearInterval(this.cleanupTimer);
      this.cleanupTimer = null;
    }
    this.presences.clear();
    this.typingByChannel.clear();
    this.voiceStatesByUser.clear();
    this.rateLimits.clear();
    this.oidcStates.clear();
    this.sudoCodes.clear();
    this.flowStates.clear();
  }
}
