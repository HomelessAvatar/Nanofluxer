// SPDX-License-Identifier: AGPL-3.0-or-later

export interface DomainEventMap {
  MESSAGE_CREATE: {
    id: string;
    channel_id: string;
    guild_id: string | null;
    content: string;
    [key: string]: unknown;
  };
  MESSAGE_UPDATE: {
    id: string;
    channel_id: string;
    guild_id?: string | null;
    [key: string]: unknown;
  };
  MESSAGE_DELETE: {
    id: string;
    channel_id: string;
    guild_id?: string | null;
    [key: string]: unknown;
  };
  MESSAGE_DELETE_BULK: {
    ids: string[];
    channel_id: string;
    guild_id?: string | null;
    [key: string]: unknown;
  };
  MESSAGE_REACTION_ADD: {
    user_id: string;
    channel_id: string;
    message_id: string;
    guild_id?: string | null;
    emoji: { id: string | null; name: string | null; animated?: boolean };
    [key: string]: unknown;
  };
  MESSAGE_REACTION_REMOVE: {
    user_id: string;
    channel_id: string;
    message_id: string;
    guild_id?: string | null;
    emoji: { id: string | null; name: string | null; animated?: boolean };
    [key: string]: unknown;
  };
  MESSAGE_REACTION_REMOVE_ALL: {
    channel_id: string;
    message_id: string;
    guild_id?: string | null;
    [key: string]: unknown;
  };
  MESSAGE_REACTION_REMOVE_EMOJI: {
    channel_id: string;
    message_id: string;
    guild_id?: string | null;
    emoji: { id: string | null; name: string | null; animated?: boolean };
    [key: string]: unknown;
  };
  CHANNEL_CREATE: {
    id: string;
    type: number;
    guild_id?: string | null;
    [key: string]: unknown;
  };
  CHANNEL_UPDATE: {
    id: string;
    type: number;
    guild_id?: string | null;
    [key: string]: unknown;
  };
  CHANNEL_DELETE: {
    id: string;
    type: number;
    guild_id?: string | null;
    [key: string]: unknown;
  };
  CHANNEL_PINS_UPDATE: {
    channel_id: string;
    guild_id?: string | null;
    last_pin_timestamp?: string | null;
    [key: string]: unknown;
  };
  THREAD_CREATE: {
    id: string;
    type: number;
    guild_id: string;
    parent_id: string | null;
    [key: string]: unknown;
  };
  THREAD_UPDATE: {
    id: string;
    type: number;
    guild_id: string;
    parent_id: string | null;
    [key: string]: unknown;
  };
  THREAD_DELETE: {
    id: string;
    type: number;
    guild_id: string;
    parent_id: string | null;
    [key: string]: unknown;
  };
  THREAD_LIST_SYNC: {
    guild_id: string;
    threads: unknown[];
    [key: string]: unknown;
  };
  THREAD_MEMBER_UPDATE: {
    id: string;
    user_id: string;
    flags: number;
    [key: string]: unknown;
  };
  THREAD_MEMBERS_UPDATE: {
    id: string;
    guild_id: string;
    member_count: number;
    added_members?: unknown[];
    removed_member_ids?: string[];
    [key: string]: unknown;
  };
  GUILD_CREATE: {
    id: string;
    [key: string]: unknown;
  };
  GUILD_UPDATE: {
    id: string;
    [key: string]: unknown;
  };
  GUILD_DELETE: {
    id: string;
    unavailable?: boolean;
    [key: string]: unknown;
  };
  GUILD_ROLE_CREATE: {
    guild_id: string;
    role: Record<string, unknown>;
    [key: string]: unknown;
  };
  GUILD_ROLE_UPDATE: {
    guild_id: string;
    role: Record<string, unknown>;
    [key: string]: unknown;
  };
  GUILD_ROLE_DELETE: {
    guild_id: string;
    role_id: string;
    [key: string]: unknown;
  };
  GUILD_MEMBER_ADD: {
    guild_id: string;
    user: Record<string, unknown>;
    [key: string]: unknown;
  };
  GUILD_MEMBER_UPDATE: {
    guild_id: string;
    user: Record<string, unknown>;
    [key: string]: unknown;
  };
  GUILD_MEMBER_REMOVE: {
    guild_id: string;
    user: Record<string, unknown>;
    [key: string]: unknown;
  };
  GUILD_BAN_ADD: {
    guild_id: string;
    user: Record<string, unknown>;
    [key: string]: unknown;
  };
  GUILD_BAN_REMOVE: {
    guild_id: string;
    user: Record<string, unknown>;
    [key: string]: unknown;
  };
  PRESENCE_UPDATE: {
    user: { id: string; [key: string]: unknown };
    status: string;
    [key: string]: unknown;
  };
  TYPING_START: {
    channel_id: string;
    guild_id?: string | null;
    user_id: string;
    timestamp: number;
    [key: string]: unknown;
  };
  VOICE_STATE_UPDATE: {
    user_id: string;
    guild_id: string | null;
    channel_id: string | null;
    session_id: string;
    connection_id?: string | null;
    deaf?: boolean;
    mute?: boolean;
    self_deaf?: boolean;
    self_mute?: boolean;
    self_stream?: boolean;
    self_video?: boolean;
    suppress?: boolean;
    member?: Record<string, unknown>;
    [key: string]: unknown;
  };
  VOICE_SERVER_UPDATE: {
    token: string;
    guild_id: string | null;
    channel_id?: string | null;
    connection_id?: string | null;
    endpoint: string | null;
    user_id?: string;
    [key: string]: unknown;
  };
  CALL_CREATE: {
    channel_id: string;
    message_id?: string;
    region?: string | null;
    ringing?: string[];
    voice_states?: unknown[];
    [key: string]: unknown;
  };
  CALL_UPDATE: {
    channel_id: string;
    message_id?: string;
    region?: string | null;
    ringing?: string[];
    voice_states?: unknown[];
    [key: string]: unknown;
  };
  CALL_DELETE: {
    channel_id: string;
    [key: string]: unknown;
  };
  CALL_RING: {
    channel_id: string;
    caller_id: string;
    caller_name: string;
    caller_avatar: string | null;
    recipients: string[];
    ttl: 0;
    [key: string]: unknown;
  };
  AUDIT_LOG_ENTRY_CREATE: {
    id: string;
    guild_id: string;
    action_type: number;
    [key: string]: unknown;
  };
  USER_UPDATE: {
    id: string;
    [key: string]: unknown;
  };
  USER_SETTINGS_UPDATE: {
    user_id: string;
    settings: Record<string, unknown>;
    [key: string]: unknown;
  };
  USER_GUILD_SETTINGS_UPDATE: {
    user_id: string;
    settings: Record<string, unknown>;
    [key: string]: unknown;
  };
  USER_NOTE_UPDATE: {
    user_id: string;
    id: string;
    note: string | null;
    [key: string]: unknown;
  };
  RELATIONSHIP_ADD: {
    user_id: string;
    relationship: Record<string, unknown>;
    [key: string]: unknown;
  };
  RELATIONSHIP_UPDATE: {
    user_id: string;
    relationship: Record<string, unknown>;
    [key: string]: unknown;
  };
  RELATIONSHIP_REMOVE: {
    user_id: string;
    id: string;
    type: number;
    [key: string]: unknown;
  };
  SAVED_MESSAGE_CREATE: {
    user_id: string;
    channel_id: string;
    message_id: string;
    saved_at: string;
    [key: string]: unknown;
  };
  RECENT_MENTION_DELETE: {
    user_id: string;
    message_id: string;
    [key: string]: unknown;
  };
  SAVED_MESSAGE_DELETE: {
    user_id: string;
    message_id: string;
    [key: string]: unknown;
  };
  USER_DISABLED: {
    id: string;
    [key: string]: unknown;
  };
  READ_STATE_UPDATE: {
    user_id: string;
    channel_id: string;
    last_message_id: string | null;
    [key: string]: unknown;
  };
  GUILD_EMOJIS_UPDATE: {
    guild_id: string;
    emojis: unknown[];
    [key: string]: unknown;
  };
  GUILD_STICKERS_UPDATE: {
    guild_id: string;
    stickers: unknown[];
    [key: string]: unknown;
  };
  GUILD_ROLE_UPDATE_BULK: {
    guild_id: string;
    roles: unknown[];
    [key: string]: unknown;
  };
  CHANNEL_UPDATE_BULK: {
    guild_id: string;
    channels: unknown[];
    [key: string]: unknown;
  };
  CHANNEL_RECIPIENT_ADD: {
    channel_id: string;
    user: Record<string, unknown>;
    [key: string]: unknown;
  };
  CHANNEL_RECIPIENT_REMOVE: {
    channel_id: string;
    user: Record<string, unknown>;
    [key: string]: unknown;
  };
  INVITE_CREATE: {
    guild_id: string | null;
    channel_id: string;
    code: string;
    [key: string]: unknown;
  };
  INVITE_DELETE: {
    guild_id: string | null;
    channel_id: string;
    code: string;
    [key: string]: unknown;
  };
  USER_PINNED_DMS_UPDATE: {
    user_id: string;
    pinned_dm_channel_ids: string[];
    [key: string]: unknown;
  };
  SESSIONS_REPLACE: {
    user_id: string;
    sessions: unknown[];
    [key: string]: unknown;
  };
  AUTH_SESSION_CHANGE: {
    user_id: string;
    auth_session_id_hash: string;
    [key: string]: unknown;
  };
  ENTRANCE_SOUND_PLAY: {
    guild_id: string;
    channel_id: string;
    user_id: string;
    sound: Record<string, unknown>;
    [key: string]: unknown;
  };
  CHANNEL_PINS_ACK: {
    user_id: string;
    channel_id: string;
    timestamp: string;
    [key: string]: unknown;
  };
  WEBHOOKS_UPDATE: {
    guild_id: string;
    channel_id: string;
    [key: string]: unknown;
  };
  MESSAGE_POLL_VOTE_ADD: {
    user_id: string;
    channel_id: string;
    message_id: string;
    guild_id?: string | null;
    answer_id: number;
    [key: string]: unknown;
  };
  MESSAGE_POLL_VOTE_REMOVE: {
    user_id: string;
    channel_id: string;
    message_id: string;
    guild_id?: string | null;
    answer_id: number;
    [key: string]: unknown;
  };
  STAGE_INSTANCE_CREATE: {
    id: string;
    guild_id: string;
    channel_id: string;
    topic: string;
    privacy_level: number;
    [key: string]: unknown;
  };
  STAGE_INSTANCE_UPDATE: {
    id: string;
    guild_id: string;
    channel_id: string;
    topic: string;
    privacy_level: number;
    [key: string]: unknown;
  };
  STAGE_INSTANCE_DELETE: {
    id: string;
    guild_id: string;
    channel_id: string;
    [key: string]: unknown;
  };
}

export type DomainEventType = keyof DomainEventMap;
export type EventPayload<K extends DomainEventType> = DomainEventMap[K];

export type DomainEvent<K extends DomainEventType = DomainEventType> = {
  [P in K]: {
    type: P;
    payload: DomainEventMap[P];
    emittedAt: number;
  };
}[K];

export type EventSubscriber = (event: DomainEvent) => void | Promise<void>;

export interface EventBusOptions {
  onError?: (error: unknown, event: DomainEvent) => void;
}

/** Typed in-process pub/sub emitter decoupling HTTP handlers from Gateway, Push, and future Bot/Webhook dispatchers. */
export class EventBus {
  private readonly subscribers = new Set<EventSubscriber>();
  private readonly onError?: (error: unknown, event: DomainEvent) => void;

  constructor(options: EventBusOptions = {}) {
    this.onError = options.onError;
  }

  subscribe(subscriber: EventSubscriber): () => void {
    this.subscribers.add(subscriber);
    return () => {
      this.subscribers.delete(subscriber);
    };
  }

  on<K extends DomainEventType>(
    type: K,
    listener: (payload: EventPayload<K>, event: DomainEvent<K>) => void | Promise<void>,
  ): () => void {
    const wrapper: EventSubscriber = (event) => {
      if (event.type === type) {
        return listener(event.payload as EventPayload<K>, event as DomainEvent<K>);
      }
      return undefined;
    };
    return this.subscribe(wrapper);
  }

  emit<K extends DomainEventType>(type: K, payload: EventPayload<K>): void {
    const event = {
      type,
      payload,
      emittedAt: Date.now(),
    } as DomainEvent;

    const snapshot = Array.from(this.subscribers);
    for (const subscriber of snapshot) {
      if (!this.subscribers.has(subscriber)) {
        continue;
      }
      try {
        const result = subscriber(event);
        if (result && typeof (result as Promise<void>).then === 'function') {
          void (result as Promise<void>).catch((err) => {
            this.onError?.(err, event);
          });
        }
      } catch (err) {
        this.onError?.(err, event);
      }
    }
  }

  subscriberCount(): number {
    return this.subscribers.size;
  }

  clear(): void {
    this.subscribers.clear();
  }
}
