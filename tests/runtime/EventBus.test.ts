// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, expect, test } from 'bun:test';
import { EphemeralStore } from '../../src/runtime/EphemeralStore';
import { EventBus } from '../../src/runtime/EventBus';

describe('EventBus', () => {
  test('delivers typed domain events to subscribers and supports unsubscribe', () => {
    const bus = new EventBus();
    const received: string[] = [];
    const off = bus.subscribe((evt) => {
      received.push(evt.type);
    });
    bus.emit('MESSAGE_CREATE', { id: '1', channel_id: '2', guild_id: null, content: 'hi' });
    off();
    bus.emit('MESSAGE_DELETE', { id: '1', channel_id: '2' });
    expect(received).toEqual(['MESSAGE_CREATE']);
  });

  test('supports per-event listeners and isolates subscriber errors', () => {
    const bus = new EventBus();
    const seen: string[] = [];

    const offSpecific = bus.on('THREAD_CREATE', (payload) => {
      seen.push(`thread:${payload.id}`);
    });
    bus.subscribe(() => {
      throw new Error('boom');
    });
    bus.subscribe((evt) => {
      seen.push(`all:${evt.type}`);
    });

    bus.emit('THREAD_CREATE', { id: 't1', guild_id: 'g1', parent_id: 'c1', type: 11 });
    offSpecific();
    bus.emit('THREAD_CREATE', { id: 't2', guild_id: 'g1', parent_id: 'c1', type: 11 });

    expect(seen).toEqual(['thread:t1', 'all:THREAD_CREATE', 'all:THREAD_CREATE']);
  });
});

describe('EphemeralStore', () => {
  test('tracks presence, typing TTL, voice states, rate limits, and single-use OIDC state', () => {
    let now = 1_000_000;
    const store = new EphemeralStore({ now: () => now, cleanupIntervalMs: 0 });

    // Presence
    store.setPresence('u1', { status: 'online', customStatus: 'building' });
    expect(store.getPresence('u1')?.status).toBe('online');
    expect(store.getPresence('u1')?.customStatus).toBe('building');

    // Typing with TTL
    store.setTyping('c1', 'u1', 5000);
    expect(store.getTypingUsers('c1').map((t) => t.userId)).toEqual(['u1']);
    now += 6000;
    expect(store.getTypingUsers('c1')).toEqual([]);

    // Voice states
    store.setVoiceState({
      userId: 'u1',
      guildId: 'g1',
      channelId: 'vc1',
      sessionId: 's1',
      deaf: false,
      mute: false,
      selfDeaf: false,
      selfMute: false,
      selfStream: true,
      selfVideo: false,
      suppress: false,
    });
    expect(store.getChannelVoiceStates('vc1')).toHaveLength(1);
    store.setVoiceState({
      userId: 'u1',
      guildId: 'g1',
      channelId: null,
      sessionId: 's1',
      deaf: false,
      mute: false,
      selfDeaf: false,
      selfMute: false,
      selfStream: false,
      selfVideo: false,
      suppress: false,
    });
    expect(store.getChannelVoiceStates('vc1')).toEqual([]);

    // Rate limit
    const rl1 = store.consumeRateLimit('msg:u1:c1', 2, 10_000);
    const rl2 = store.consumeRateLimit('msg:u1:c1', 2, 10_000);
    const rl3 = store.consumeRateLimit('msg:u1:c1', 2, 10_000);
    expect(rl1.allowed).toBe(true);
    expect(rl2.allowed).toBe(true);
    expect(rl3.allowed).toBe(false);
    expect(rl3.retryAfterSeconds).toBeGreaterThan(0);

    now += 10_000;
    const rl4 = store.consumeRateLimit('msg:u1:c1', 2, 10_000);
    expect(rl4.allowed).toBe(true);

    // OIDC state (single-use + TTL)
    store.putOidcState('state-1', { codeVerifier: 'verifier-1', redirectTo: '/' }, 5000);
    expect(store.takeOidcState('state-1')?.codeVerifier).toBe('verifier-1');
    expect(store.takeOidcState('state-1')).toBeUndefined();

    store.putOidcState('state-expired', { codeVerifier: 'verifier-2' }, 1000);
    now += 2000;
    expect(store.takeOidcState('state-expired')).toBeUndefined();

    store.dispose();
  });
});
