// SPDX-License-Identifier: AGPL-3.0-or-later

import { afterEach, describe, expect, test } from 'bun:test';
import { AuthService } from '../../src/auth/AuthService';
import { createHttpApp } from '../../src/app';
import { loadConfig } from '../../src/config/Config';
import { SnowflakeGenerator } from '../../src/core/Snowflake';
import { openDatabase, type AppDatabase } from '../../src/db/Database';
import { createEmailDriver } from '../../src/email/EmailDriver';
import { GuildService } from '../../src/guild/GuildService';
import { MessageService } from '../../src/message/MessageService';
import { PushDispatcher, type FetchLike } from '../../src/push/PushDispatcher';
import {
  encryptAes128Gcm,
  generateVapidKeyPair,
  signVapidJwt,
} from '../../src/push/WebPushCrypto';
import { EphemeralStore } from '../../src/runtime/EphemeralStore';
import { EventBus } from '../../src/runtime/EventBus';

function toBase64Url(bytes: Uint8Array): string {
  return Buffer.from(bytes)
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '');
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

function fromBase64Url(value: string): Uint8Array {
  const padded = value.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (value.length % 4)) % 4);
  return new Uint8Array(Buffer.from(padded, 'base64'));
}

async function generateUaPushKeys(): Promise<{
  p256dh: string;
  auth: string;
  privateKey: CryptoKey;
  publicKeyRaw: Uint8Array;
  authBytes: Uint8Array;
}> {
  const keyPair = await crypto.subtle.generateKey(
    { name: 'ECDH', namedCurve: 'P-256' },
    true,
    ['deriveBits'],
  );
  const publicKeyRaw = new Uint8Array(await crypto.subtle.exportKey('raw', keyPair.publicKey));
  const authBytes = crypto.getRandomValues(new Uint8Array(16));
  return {
    p256dh: toBase64Url(publicKeyRaw),
    auth: toBase64Url(authBytes),
    privateKey: keyPair.privateKey,
    publicKeyRaw,
    authBytes,
  };
}

/** Decrypts an RFC 8291 (`aes128gcm`) Web Push payload using pure `crypto.subtle`. */
async function decryptRfc8291Aes128Gcm(
  encrypted: Uint8Array,
  uaPrivateKey: CryptoKey,
  uaPublicKeyRaw: Uint8Array,
  authSecret: Uint8Array,
): Promise<Uint8Array> {
  const salt = encrypted.slice(0, 16);
  const idlen = encrypted[20]!;
  const asPublicRaw = encrypted.slice(21, 21 + idlen);
  const ciphertext = encrypted.slice(21 + idlen);

  const asPublicKey = await crypto.subtle.importKey(
    'raw',
    toArrayBuffer(asPublicRaw),
    { name: 'ECDH', namedCurve: 'P-256' },
    false,
    [],
  );
  const ecdhSecret = new Uint8Array(
    await crypto.subtle.deriveBits({ name: 'ECDH', public: asPublicKey }, uaPrivateKey, 256),
  );

  const enc = new TextEncoder();
  const keyInfoPrefix = enc.encode('WebPush: info\0');
  const keyInfo = new Uint8Array(keyInfoPrefix.length + uaPublicKeyRaw.length + asPublicRaw.length);
  keyInfo.set(keyInfoPrefix, 0);
  keyInfo.set(uaPublicKeyRaw, keyInfoPrefix.length);
  keyInfo.set(asPublicRaw, keyInfoPrefix.length + uaPublicKeyRaw.length);

  const ecdhHkdfKey = await crypto.subtle.importKey('raw', toArrayBuffer(ecdhSecret), 'HKDF', false, ['deriveBits']);
  const ikm = new Uint8Array(
    await crypto.subtle.deriveBits(
      { name: 'HKDF', hash: 'SHA-256', salt: toArrayBuffer(authSecret), info: toArrayBuffer(keyInfo) },
      ecdhHkdfKey,
      256,
    ),
  );

  const prkKey = await crypto.subtle.importKey('raw', toArrayBuffer(ikm), 'HKDF', false, ['deriveBits']);
  const cekBits = new Uint8Array(
    await crypto.subtle.deriveBits(
      { name: 'HKDF', hash: 'SHA-256', salt: toArrayBuffer(salt), info: toArrayBuffer(enc.encode('Content-Encoding: aes128gcm\0')) },
      prkKey,
      128,
    ),
  );
  const nonceBits = new Uint8Array(
    await crypto.subtle.deriveBits(
      { name: 'HKDF', hash: 'SHA-256', salt: toArrayBuffer(salt), info: toArrayBuffer(enc.encode('Content-Encoding: nonce\0')) },
      prkKey,
      96,
    ),
  );

  const aesKey = await crypto.subtle.importKey('raw', toArrayBuffer(cekBits), { name: 'AES-GCM' }, false, ['decrypt']);
  const padded = new Uint8Array(
    await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: toArrayBuffer(nonceBits), tagLength: 128 },
      aesKey,
      toArrayBuffer(ciphertext),
    ),
  );

  // Strip trailing 0x00 padding and the 0x02 final-record delimiter
  let end = padded.length - 1;
  while (end >= 0 && padded[end] === 0) {
    end--;
  }
  expect(padded[end]).toBe(0x02);
  return padded.slice(0, end);
}

interface CapturedFetchCall {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: Uint8Array;
}

describe('Push Notifications (Web Push, UnifiedPush/ntfy, Optional FCM/APNs)', () => {
  const cleanups: Array<() => void> = [];

  afterEach(() => {
    while (cleanups.length > 0) {
      cleanups.pop()?.();
    }
  });

  function setupTestEnv(fetchImpl?: FetchLike) {
    const db: AppDatabase = openDatabase(':memory:');
    cleanups.push(() => db.close());

    const store = new EphemeralStore({ cleanupIntervalMs: 0 });
    cleanups.push(() => store.dispose());

    const bus = new EventBus();
    const snowflakes = new SnowflakeGenerator(1);
    const config = loadConfig({
      db: { path: ':memory:' },
      email: { driver: 'none' },
      push: {
        enabled: true,
        vapidSubject: 'mailto:push@nanofluxer.local',
      },
    });
    const emailDriver = createEmailDriver(config);
    const authService = new AuthService({ db, config, snowflakes, store, email: emailDriver });
    const guildService = new GuildService({ db, snowflakes, bus, store });
    const messageService = new MessageService({ db, snowflakes, store, bus });
    const pushDispatcher = new PushDispatcher({
      db,
      config,
      bus,
      store,
      snowflakes,
      fetchFn: fetchImpl,
    });
    pushDispatcher.start();
    cleanups.push(() => pushDispatcher.stop());

    const app = createHttpApp({
      config,
      db,
      snowflakes,
      store,
      bus,
      emailDriver,
      authService,
      guildService,
      messageService,
      pushDispatcher,
    });

    return { db, store, bus, snowflakes, config, authService, guildService, messageService, pushDispatcher, app };
  }

  test('WebPushCrypto generates VAPID keys, signs verifiable ES256 JWT, and encrypts RFC 8291 aes128gcm', async () => {
    const vapid = await generateVapidKeyPair();
    const pubBytes = fromBase64Url(vapid.publicKey);
    expect(pubBytes.length).toBe(65);
    expect(pubBytes[0]).toBe(0x04);
    expect(fromBase64Url(vapid.privateKey).length).toBe(32);

    const jwt = await signVapidJwt('https://push.example.com', 'mailto:admin@example.com', vapid);
    const parts = jwt.split('.');
    expect(parts.length).toBe(3);

    const header = JSON.parse(new TextDecoder().decode(fromBase64Url(parts[0]!)));
    const payload = JSON.parse(new TextDecoder().decode(fromBase64Url(parts[1]!)));
    expect(header).toEqual({ typ: 'JWT', alg: 'ES256' });
    expect(payload.aud).toBe('https://push.example.com');
    expect(payload.sub).toBe('mailto:admin@example.com');
    expect(typeof payload.exp).toBe('number');

    const verifyKey = await crypto.subtle.importKey(
      'raw',
      toArrayBuffer(pubBytes),
      { name: 'ECDSA', namedCurve: 'P-256' },
      false,
      ['verify'],
    );
    const verified = await crypto.subtle.verify(
      { name: 'ECDSA', hash: 'SHA-256' },
      verifyKey,
      toArrayBuffer(fromBase64Url(parts[2]!)),
      toArrayBuffer(new TextEncoder().encode(`${parts[0]}.${parts[1]}`)),
    );
    expect(verified).toBe(true);

    const ua = await generateUaPushKeys();
    const plaintext = JSON.stringify({ title: 'Hello', body: 'World' });
    const encrypted = await encryptAes128Gcm(plaintext, ua.p256dh, ua.auth);
    const decrypted = await decryptRfc8291Aes128Gcm(encrypted, ua.privateKey, ua.publicKeyRaw, ua.authBytes);
    expect(new TextDecoder().decode(decrypted)).toBe(plaintext);
  });

  test('Subscribe, list, rotate, unsubscribe round-trip and /.well-known/fluxer exposes VAPID public key', async () => {
    const { app, authService, db } = setupTestEnv();
    const reg = await authService.register({
      email: 'alice@example.com',
      username: 'alice',
      password: 'Password123!',
    });

    // Discovery exposes generated VAPID public key
    const wkRes = await app.request('http://localhost/.well-known/fluxer');
    expect(wkRes.status).toBe(200);
    const wkBody = (await wkRes.json()) as { push: { public_vapid_key: string | null } };
    expect(typeof wkBody.push.public_vapid_key).toBe('string');
    expect(fromBase64Url(wkBody.push.public_vapid_key ?? '').length).toBe(65);

    // Persisted in instance_config
    const storedKey = db.sqlite
      .query("SELECT value FROM instance_config WHERE key = 'push.vapid_public_key'")
      .get() as { value: string } | null;
    expect(storedKey?.value).toBe(wkBody.push.public_vapid_key ?? '');

    const ua1 = await generateUaPushKeys();
    const subRes = await app.request('http://localhost/v1/users/@me/push/subscribe', {
      method: 'POST',
      headers: {
        Authorization: reg.token,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        platform: 'web',
        endpoint: 'https://push.example.com/sub/1',
        keys: { p256dh: ua1.p256dh, auth: ua1.auth },
        user_agent: 'TestBrowser/1.0',
      }),
    });
    expect(subRes.status).toBe(201);
    const created = (await subRes.json()) as { id: string; platform: string; endpoint: string };
    expect(created.platform).toBe('web');
    expect(created.endpoint).toBe('https://push.example.com/sub/1');

    // List
    const listRes = await app.request('http://localhost/users/@me/push/subscriptions', {
      headers: { Authorization: reg.token },
    });
    expect(listRes.status).toBe(200);
    const listBody = (await listRes.json()) as Array<{ id: string; endpoint: string }>;
    expect(listBody.length).toBe(1);
    expect(listBody[0]!.id).toBe(created.id);

    // Rotate
    const ua2 = await generateUaPushKeys();
    const rotateRes = await app.request('http://localhost/v1/users/@me/push/rotate', {
      method: 'POST',
      headers: {
        Authorization: reg.token,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        subscription_id: created.id,
        endpoint: 'https://push.example.com/sub/2',
        keys: { p256dh: ua2.p256dh, auth: ua2.auth },
      }),
    });
    expect(rotateRes.status).toBe(200);
    const rotated = (await rotateRes.json()) as { id: string; endpoint: string; p256dh: string };
    expect(rotated.id).toBe(created.id);
    expect(rotated.endpoint).toBe('https://push.example.com/sub/2');
    expect(rotated.p256dh).toBe(ua2.p256dh);

    // Unsubscribe
    const delRes = await app.request(`http://localhost/v1/users/@me/push/subscriptions/${created.id}`, {
      method: 'DELETE',
      headers: { Authorization: reg.token },
    });
    expect(delRes.status).toBe(204);

    const listAfter = await app.request('http://localhost/v1/users/@me/push/subscriptions', {
      headers: { Authorization: reg.token },
    });
    expect(await listAfter.json()).toEqual([]);
  });

  test('Review Focus #5: >2713 byte message strips icon/media and truncates body to <=2713 UTF-8 bytes before encryption; 410 deletes subscription; CALL_RING sends TTL: 0', async () => {
    const captured: CapturedFetchCall[] = [];
    let nextStatus = 201;

    const mockFetch: FetchLike = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const headers: Record<string, string> = {};
      if (init?.headers) {
        const h = new Headers(init.headers);
        h.forEach((v, k) => {
          headers[k.toLowerCase()] = v;
        });
      }
      let body: Uint8Array = new Uint8Array(0);
      if (init?.body instanceof Uint8Array) {
        body = init.body;
      } else if (typeof init?.body === 'string') {
        body = new TextEncoder().encode(init.body);
      } else if (init?.body instanceof ArrayBuffer) {
        body = new Uint8Array(init.body);
      }
      captured.push({ url, method: init?.method ?? 'GET', headers, body });
      return new Response(null, { status: nextStatus });
    };

    const { authService, guildService, bus, pushDispatcher, db } = setupTestEnv(mockFetch);
    const alice = await authService.register({
      email: 'alice2@example.com',
      username: 'alice2',
      password: 'Password123!',
    });
    const bob = await authService.register({
      email: 'bob2@example.com',
      username: 'bob2',
      password: 'Password123!',
    });

    const ua = await generateUaPushKeys();
    const bobWebSub = pushDispatcher.subscribe(bob.user.id, {
      platform: 'web',
      endpoint: 'https://push.example.com/bob-web',
      keys: { p256dh: ua.p256dh, auth: ua.auth },
    });
    const bobNtfySub = pushDispatcher.subscribe(bob.user.id, {
      platform: 'unifiedpush',
      endpoint: 'https://ntfy.example.com/bob-topic',
    });

    const dmChannel = guildService.createPrivateChannel(alice.user.id, {
      recipient_id: bob.user.id,
    }) as { id: string };

    // 1. Long message > 2713 bytes with icon/media
    const longContent = '🚀'.repeat(900) + 'A'.repeat(1000);
    bus.emit('MESSAGE_CREATE', {
      id: '1000001',
      channel_id: dmChannel.id,
      guild_id: null,
      content: longContent,
      author: {
        id: alice.user.id,
        username: 'alice2',
        avatar: 'avatar_hash_123',
      },
      attachments: [{ url: 'https://cdn.example.com/large-image.png' }],
    });

    await new Promise((r) => setTimeout(r, 30));

    const webCall = captured.find((c) => c.url === 'https://push.example.com/bob-web');
    const ntfyCall = captured.find((c) => c.url === 'https://ntfy.example.com/bob-topic');
    expect(webCall).toBeDefined();
    expect(ntfyCall).toBeDefined();

    // Verify Web Push headers & decrypted payload <= 2713 bytes with icon/media stripped
    expect(webCall!.headers['content-encoding']).toBe('aes128gcm');
    expect(webCall!.headers['authorization']).toStartWith('vapid t=');
    const decryptedBytes = await decryptRfc8291Aes128Gcm(
      webCall!.body,
      ua.privateKey,
      ua.publicKeyRaw,
      ua.authBytes,
    );
    expect(decryptedBytes.byteLength).toBeLessThanOrEqual(2713);
    const decryptedJson = JSON.parse(new TextDecoder().decode(decryptedBytes)) as Record<string, unknown>;
    expect(decryptedJson.icon).toBeUndefined();
    expect(decryptedJson.media).toBeUndefined();
    expect(typeof decryptedJson.body).toBe('string');
    expect((decryptedJson.body as string).length).toBeGreaterThan(0);

    // UnifiedPush JSON payload also <= 2713 bytes
    expect(ntfyCall!.headers['content-type']).toBe('application/json');
    expect(ntfyCall!.body.byteLength).toBeLessThanOrEqual(2713);

    // 2. DM CALL_RING sends TTL: 0
    captured.length = 0;
    bus.emit('CALL_RING', {
      channel_id: dmChannel.id,
      caller_id: alice.user.id,
      caller_name: 'alice2',
      caller_avatar: null,
      recipients: [bob.user.id],
      ttl: 0,
    });

    await new Promise((r) => setTimeout(r, 30));

    const ringWebCall = captured.find((c) => c.url === 'https://push.example.com/bob-web');
    const ringNtfyCall = captured.find((c) => c.url === 'https://ntfy.example.com/bob-topic');
    expect(ringWebCall?.headers['ttl']).toBe('0');
    expect(ringWebCall?.headers['urgency']).toBe('high');
    expect(ringNtfyCall?.headers['ttl']).toBe('0');

    // 3. Mocked endpoint returning 410 deletes subscription from SQLite
    nextStatus = 410;
    captured.length = 0;
    bus.emit('CALL_RING', {
      channel_id: dmChannel.id,
      caller_id: alice.user.id,
      caller_name: 'alice2',
      caller_avatar: null,
      recipients: [bob.user.id],
      ttl: 0,
    });

    await new Promise((r) => setTimeout(r, 30));

    const remaining = db.sqlite
      .query('SELECT id FROM push_subscriptions WHERE user_id = ?')
      .all(bob.user.id) as Array<{ id: string }>;
    expect(remaining).toEqual([]);
    expect(pushDispatcher.listSubscriptions(bob.user.id)).toEqual([]);
    expect(bobWebSub.id).not.toBe(bobNtfySub.id);
  });

  test('only notifies members who can read the channel and want the notification', async () => {
    const hits: string[] = [];
    const { app, authService, guildService, pushDispatcher, bus, db } = setupTestEnv(async (input) => {
      hits.push(String(input).split('/').pop()!);
      return new Response(null, { status: 201 });
    });
    const register = (name: string) =>
      authService.register({ email: `${name}@example.com`, username: name, password: 'Password123!' });
    const owner = await register('push_owner');
    const member = await register('push_member');
    const guild = guildService.createGuild(owner.user.id, { name: 'Push Guild' }) as { id: string };
    db.sqlite.query('INSERT INTO guild_members (guild_id, user_id) VALUES (?, ?)').run(guild.id, member.user.id);
    pushDispatcher.subscribe(member.user.id, { platform: 'unifiedpush', endpoint: 'https://ntfy.example.com/member' });

    const createChannel = async (name: string, hidden: boolean) => {
      const res = await app.request(`/v1/guilds/${guild.id}/channels`, {
        method: 'POST',
        headers: { Authorization: owner.token, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name,
          type: 0,
          permission_overwrites: hidden ? [{ id: guild.id, type: 0, allow: '0', deny: '1024' }] : [],
        }),
      });
      return ((await res.json()) as { id: string }).id;
    };
    const open = await createChannel('open', false);
    const hidden = await createChannel('hidden', true);
    let nextId = 5000;
    const notified = async (channelId: string, extra: Record<string, unknown> = {}) => {
      hits.length = 0;
      bus.emit('MESSAGE_CREATE', {
        id: String(nextId++),
        channel_id: channelId,
        guild_id: guild.id,
        content: 'secret',
        author: { id: owner.user.id, username: 'push_owner' },
        ...extra,
      });
      await new Promise((r) => setTimeout(r, 20));
      return hits.includes('member');
    };
    const settings = (value: Record<string, unknown>) =>
      db.sqlite
        .query(
          `INSERT INTO user_guild_settings (user_id, guild_id, settings_json) VALUES (?, ?, ?)
           ON CONFLICT DO UPDATE SET settings_json = excluded.settings_json`,
        )
        .run(member.user.id, guild.id, JSON.stringify(value));
    const mention = { mentions: [{ id: member.user.id }] };

    expect(await notified(open)).toBe(true);
    expect(await notified(hidden)).toBe(false);
    expect(await notified(hidden, mention)).toBe(false);

    settings({ message_notifications: 1 });
    expect(await notified(open)).toBe(false);
    expect(await notified(open, mention)).toBe(true);
    expect(await notified(open, { mention_everyone: true })).toBe(true);
    settings({ message_notifications: 1, suppress_everyone: true });
    expect(await notified(open, { mention_everyone: true })).toBe(false);
    settings({ message_notifications: 1, channel_overrides: { [open]: { message_notifications: 0 } } });
    expect(await notified(open)).toBe(true);
    settings({ muted: true });
    expect(await notified(open)).toBe(false);
    settings({ muted: true, mute_config: { end_time: '2020-01-01T00:00:00.000Z' } });
    expect(await notified(open)).toBe(true);
    settings({ message_notifications: 2 });
    expect(await notified(open, mention)).toBe(false);

    settings({});
    db.sqlite.query('UPDATE users SET disabled = 1 WHERE id = ?').run(member.user.id);
    expect(await notified(open)).toBe(false);
  });

  test('rejects endpoints on this machine and moves a device to the account that signed in last', async () => {
    const { authService, pushDispatcher } = setupTestEnv();
    const a = await authService.register({ email: 'a@example.com', username: 'push_a', password: 'Password123!' });
    const b = await authService.register({ email: 'b@example.com', username: 'push_b', password: 'Password123!' });
    for (const endpoint of [
      'http://localhost:7880/x',
      'http://127.0.0.1/x',
      'http://2130706433/x',
      'http://169.254.169.254/latest',
      'http://[::1]/x',
      'http://[::ffff:127.0.0.1]/x',
      'http://[::ffff:169.254.169.254]/x',
      'file:///etc/passwd',
    ]) {
      expect(() => pushDispatcher.subscribe(a.user.id, { platform: 'unifiedpush', endpoint })).toThrow();
    }
    const shared = { platform: 'unifiedpush' as const, endpoint: 'https://ntfy.example.com/shared' };
    pushDispatcher.subscribe(a.user.id, shared);
    pushDispatcher.subscribe(b.user.id, shared);
    expect(pushDispatcher.listSubscriptions(a.user.id)).toEqual([]);
    expect(pushDispatcher.listSubscriptions(b.user.id).length).toBe(1);
  });
});
