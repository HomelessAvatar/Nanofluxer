// SPDX-License-Identifier: AGPL-3.0-or-later

import { afterEach, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { jwtVerify, SignJWT } from 'jose';
import { AuthService } from '../../src/auth/AuthService';
import { createHttpApp } from '../../src/app';
import { loadConfig } from '../../src/config/Config';
import {
  APIErrorCodes,
  ChannelOverwriteTypes,
  ChannelTypes,
  GatewayErrorCodes,
  GatewayOpcodes,
  PermissionBits,
} from '../../src/core/Constants';
import { SnowflakeGenerator } from '../../src/core/Snowflake';
import { openDatabase, type AppDatabase } from '../../src/db/Database';
import { createEmailDriver } from '../../src/email/EmailDriver';
import { GatewayServer, type GatewaySocketData } from '../../src/gateway/GatewayServer';
import { GuildService } from '../../src/guild/GuildService';
import { MessageService } from '../../src/message/MessageService';
import { EphemeralStore } from '../../src/runtime/EphemeralStore';
import { EventBus, type DomainEvent } from '../../src/runtime/EventBus';
import { SearchService } from '../../src/search/SearchService';
import { generateLiveKitConfigYaml, LiveKitService } from '../../src/voice/LiveKitService';

interface GatewayFrame {
  op: number;
  d?: any;
  s?: number;
  t?: string;
}

class TestWsClient {
  readonly ws: WebSocket;
  readonly frames: GatewayFrame[] = [];
  private waiters: Array<{
    predicate: (frame: GatewayFrame) => boolean;
    resolve: (frame: GatewayFrame) => void;
    reject: (err: Error) => void;
    timer: ReturnType<typeof setTimeout>;
  }> = [];
  private closePromise: Promise<{ code: number; reason: string }>;
  closed = false;

  constructor(url: string) {
    this.ws = new WebSocket(url);
    this.closePromise = new Promise((resolve) => {
      this.ws.addEventListener('close', (ev) => {
        this.closed = true;
        for (const w of this.waiters) {
          clearTimeout(w.timer);
          w.reject(new Error(`WebSocket closed (${ev.code}: ${ev.reason}) while waiting for frame`));
        }
        this.waiters = [];
        resolve({ code: ev.code, reason: ev.reason });
      });
    });

    this.ws.addEventListener('message', (ev) => {
      const text = typeof ev.data === 'string' ? ev.data : new TextDecoder().decode(ev.data as ArrayBuffer);
      const frame = JSON.parse(text) as GatewayFrame;
      this.frames.push(frame);
      for (let i = 0; i < this.waiters.length; i++) {
        const w = this.waiters[i]!;
        if (w.predicate(frame)) {
          this.waiters.splice(i, 1);
          clearTimeout(w.timer);
          w.resolve(frame);
          break;
        }
      }
    });
  }

  waitFor(predicate: (frame: GatewayFrame) => boolean, timeoutMs = 2000): Promise<GatewayFrame> {
    const existingIdx = this.frames.findIndex(predicate);
    if (existingIdx !== -1) {
      const [found] = this.frames.splice(existingIdx, 1);
      return Promise.resolve(found!);
    }
    if (this.closed) {
      return Promise.reject(new Error('WebSocket already closed'));
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = this.waiters.findIndex((w) => w.resolve === resolve);
        if (idx !== -1) this.waiters.splice(idx, 1);
        reject(new Error(`Timed out waiting for gateway frame after ${timeoutMs}ms`));
      }, timeoutMs);
      this.waiters.push({ predicate, resolve, reject, timer });
    });
  }

  send(payload: GatewayFrame): void {
    this.ws.send(JSON.stringify(payload));
  }

  waitForClose(timeoutMs = 2000): Promise<{ code: number; reason: string }> {
    return Promise.race([
      this.closePromise,
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error(`Timed out waiting for WebSocket close after ${timeoutMs}ms`)), timeoutMs),
      ),
    ]);
  }

  close(): void {
    if (!this.closed) {
      this.ws.close(1000, 'client close');
    }
  }
}

const LIVEKIT_API_KEY = 'lk_test_key';
const LIVEKIT_API_SECRET = 'lk_test_secret_super_long_hmac_key_32bytes';

interface VoiceHarness {
  config: ReturnType<typeof loadConfig>;
  db: AppDatabase;
  store: EphemeralStore;
  bus: EventBus;
  events: DomainEvent[];
  liveKitService: LiveKitService;
  gateway: GatewayServer;
  app: ReturnType<typeof createHttpApp>;
  server: ReturnType<typeof Bun.serve<GatewaySocketData>>;
  baseUrl: string;
  wsUrl: string;
  clients: TestWsClient[];
}

const harnesses: VoiceHarness[] = [];

function createVoiceHarness(): VoiceHarness {
  const config = loadConfig({
    server: { publicUrl: 'https://chat.example.com' },
    email: { driver: 'none' },
    voice: {
      enabled: true,
      livekitApiKey: LIVEKIT_API_KEY,
      livekitApiSecret: LIVEKIT_API_SECRET,
      tcpPort: 7881,
      udpPort: 7882,
    },
  });
  const db = openDatabase(':memory:');
  const snowflakes = new SnowflakeGenerator({ workerId: 1 });
  const store = new EphemeralStore({ cleanupIntervalMs: 0 });
  const bus = new EventBus();
  const events: DomainEvent[] = [];
  bus.subscribe((ev) => {
    events.push(ev);
  });
  const guildService = new GuildService({ db, snowflakes, bus });
  const messageService = new MessageService({ db, snowflakes, store, bus });
  const searchService = new SearchService({ db });
  const liveKitService = new LiveKitService({ db, config, store, bus, snowflakes });

  const gatewayRef: { current?: GatewayServer } = {};
  const app = createHttpApp({
    config,
    db,
    snowflakes,
    store,
    bus,
    guildService,
    messageService,
    searchService,
    liveKitService,
  });

  const server = Bun.serve<GatewaySocketData>({
    port: 0,
    hostname: '127.0.0.1',
    fetch(req, srv) {
      if (gatewayRef.current?.handleUpgrade(req, srv)) {
        return undefined;
      }
      return app.fetch(req);
    },
    websocket: {
      open(ws) {
        gatewayRef.current?.websocket.open?.(ws);
      },
      message(ws, msg) {
        gatewayRef.current?.websocket.message?.(ws, msg);
      },
      close(ws, code, reason) {
        gatewayRef.current?.websocket.close?.(ws, code, reason);
      },
    },
  });

  const baseUrl = `http://127.0.0.1:${server.port}`;
  const wsUrl = `ws://127.0.0.1:${server.port}/gateway?v=1&encoding=json`;

  const authService = new AuthService({
    db,
    config,
    snowflakes,
    store,
    email: createEmailDriver(config),
  });

  const gateway = new GatewayServer({
    db,
    authService,
    store,
    bus,
    liveKitService,
  });
  gatewayRef.current = gateway;

  const harness: VoiceHarness = {
    config,
    db,
    store,
    bus,
    events,
    liveKitService,
    gateway,
    app,
    server,
    baseUrl,
    wsUrl,
    clients: [],
  };
  harnesses.push(harness);
  return harness;
}

async function registerUser(
  baseUrl: string,
  username: string,
): Promise<{ token: string; userId: string }> {
  const res = await fetch(`${baseUrl}/v1/auth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      email: `${username}@example.com`,
      username,
      password: 'Password123!',
      consent: true,
    }),
  });
  expect(res.status).toBe(200);
  const body = (await res.json()) as { token: string; user_id: string };
  return { token: body.token, userId: body.user_id };
}

async function connectAndIdentify(
  harness: VoiceHarness,
  token: string,
): Promise<{ client: TestWsClient; sessionId: string }> {
  const client = new TestWsClient(harness.wsUrl);
  harness.clients.push(client);
  await client.waitFor((f) => f.op === GatewayOpcodes.HELLO);
  client.send({
    op: GatewayOpcodes.IDENTIFY,
    d: { token, properties: { os: 'windows', browser: 'test', device: 'test' } },
  });
  const ready = await client.waitFor((f) => f.op === GatewayOpcodes.DISPATCH && f.t === 'READY');
  return { client, sessionId: ready.d.session_id as string };
}

async function setupGuildWithVoice(
  baseUrl: string,
  ownerToken: string,
  memberToken: string,
): Promise<{ guildId: string; textChannelId: string; voiceChannelId: string }> {
  const guildRes = await fetch(`${baseUrl}/v1/guilds`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: ownerToken },
    body: JSON.stringify({ name: 'Voice Guild' }),
  });
  expect(guildRes.status).toBe(200);
  const guild = (await guildRes.json()) as { id: string; channels: Array<{ id: string; type: number }> };
  const textChannelId = guild.channels.find((c) => c.type === ChannelTypes.GUILD_TEXT)!.id;

  const voiceRes = await fetch(`${baseUrl}/v1/guilds/${guild.id}/channels`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: ownerToken },
    body: JSON.stringify({ name: 'Lounge', type: ChannelTypes.GUILD_VOICE }),
  });
  expect(voiceRes.status).toBe(200);
  const voiceChannel = (await voiceRes.json()) as { id: string };

  const invRes = await fetch(`${baseUrl}/v1/channels/${textChannelId}/invites`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: ownerToken },
    body: JSON.stringify({}),
  });
  const inv = (await invRes.json()) as { code: string };

  const acceptRes = await fetch(`${baseUrl}/v1/invites/${inv.code}`, {
    method: 'POST',
    headers: { Authorization: memberToken },
  });
  expect(acceptRes.status).toBe(200);

  return { guildId: guild.id, textChannelId, voiceChannelId: voiceChannel.id };
}

afterEach(() => {
  while (harnesses.length > 0) {
    const h = harnesses.pop()!;
    for (const c of h.clients) {
      c.close();
    }
    h.gateway.dispose();
    h.server.stop(true);
    h.store.dispose();
    h.db.close();
  }
});

describe('Voice, DM Calls & LiveKit Integration', () => {
  test('guild voice join & DM call join emit VOICE_STATE_UPDATE + VOICE_SERVER_UPDATE with valid HS256 LiveKit JWT and wss://<host>/livekit', async () => {
    const harness = createVoiceHarness();
    const alice = await registerUser(harness.baseUrl, 'alice');
    const bob = await registerUser(harness.baseUrl, 'bob');
    const carol = await registerUser(harness.baseUrl, 'carol');

    const { guildId, voiceChannelId } = await setupGuildWithVoice(harness.baseUrl, alice.token, bob.token);
    const aliceConn = await connectAndIdentify(harness, alice.token);
    const bobConn = await connectAndIdentify(harness, bob.token);
    const carolConn = await connectAndIdentify(harness, carol.token);

    // 1. Alice joins guild voice channel via Gateway op 4
    aliceConn.client.send({
      op: GatewayOpcodes.VOICE_STATE_UPDATE,
      d: {
        guild_id: guildId,
        channel_id: voiceChannelId,
        self_mute: false,
        self_deaf: false,
        self_video: true,
        self_stream: true,
      },
    });

    const aliceVoiceState = await aliceConn.client.waitFor(
      (f) => f.t === 'VOICE_STATE_UPDATE' && f.d?.user_id === alice.userId && f.d?.channel_id === voiceChannelId,
    );
    expect(aliceVoiceState.d.guild_id).toBe(guildId);
    expect(aliceVoiceState.d.self_video).toBe(true);
    expect(aliceVoiceState.d.self_stream).toBe(true);

    const bobSeesAliceState = await bobConn.client.waitFor(
      (f) => f.t === 'VOICE_STATE_UPDATE' && f.d?.user_id === alice.userId && f.d?.channel_id === voiceChannelId,
    );
    expect(bobSeesAliceState.d.channel_id).toBe(voiceChannelId);

    const aliceVoiceServer = await aliceConn.client.waitFor((f) => f.t === 'VOICE_SERVER_UPDATE');
    expect(aliceVoiceServer.d.guild_id).toBe(guildId);
    expect(aliceVoiceServer.d.channel_id).toBe(voiceChannelId);
    expect(aliceVoiceServer.d.endpoint).toBe('wss://chat.example.com/livekit');
    expect(typeof aliceVoiceServer.d.token).toBe('string');

    // Verify HS256 JWT claims
    const verifiedGuild = await jwtVerify(
      aliceVoiceServer.d.token,
      new TextEncoder().encode(LIVEKIT_API_SECRET),
      { algorithms: ['HS256'], issuer: LIVEKIT_API_KEY },
    );
    const videoClaim = verifiedGuild.payload.video as Record<string, unknown>;
    expect(videoClaim.roomJoin).toBe(true);
    expect(videoClaim.room).toBe(`guild_${guildId}_channel_${voiceChannelId}`);
    expect(videoClaim.canPublish).toBe(true);
    expect(videoClaim.canSubscribe).toBe(true);
    expect(videoClaim.canPublishData).toBe(true);
    expect(videoClaim.canPublishSources).toEqual([
      'microphone',
      'camera',
      'screen_share',
      'screen_share_audio',
    ]);

    // Bob should NOT receive Alice's private VOICE_SERVER_UPDATE token
    await new Promise((r) => setTimeout(r, 30));
    expect(bobConn.client.frames.some((f) => f.t === 'VOICE_SERVER_UPDATE')).toBe(false);

    // Carol (not a guild member) attempting to join receives GATEWAY_ERROR
    carolConn.client.send({
      op: GatewayOpcodes.VOICE_STATE_UPDATE,
      d: { guild_id: guildId, channel_id: voiceChannelId },
    });
    const carolErr = await carolConn.client.waitFor((f) => f.op === GatewayOpcodes.GATEWAY_ERROR);
    expect(carolErr.d.code).toBe(GatewayErrorCodes.VOICE_MEMBER_NOT_FOUND);

    // Permission check: deny STREAM for Bob on voice channel -> Bob gets microphone only
    const denyStreamRes = await fetch(
      `${harness.baseUrl}/v1/channels/${voiceChannelId}/permissions/${bob.userId}`,
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Authorization: alice.token },
        body: JSON.stringify({
          type: ChannelOverwriteTypes.MEMBER,
          allow: '0',
          deny: PermissionBits.STREAM.toString(),
        }),
      },
    );
    expect(denyStreamRes.status).toBe(204);

    bobConn.client.send({
      op: GatewayOpcodes.VOICE_STATE_UPDATE,
      d: { guild_id: guildId, channel_id: voiceChannelId, self_mute: false, self_deaf: false },
    });
    const bobServer = await bobConn.client.waitFor((f) => f.t === 'VOICE_SERVER_UPDATE');
    const verifiedBob = await jwtVerify(
      bobServer.d.token,
      new TextEncoder().encode(LIVEKIT_API_SECRET),
      { algorithms: ['HS256'], issuer: LIVEKIT_API_KEY },
    );
    expect((verifiedBob.payload.video as Record<string, unknown>).canPublishSources).toEqual(['microphone']);

    // 2. DM Call join via Gateway VOICE_STATE_UPDATE
    const dmRes = await fetch(`${harness.baseUrl}/v1/users/@me/channels`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: alice.token },
      body: JSON.stringify({ recipient_id: bob.userId }),
    });
    expect(dmRes.status).toBe(200);
    const dm = (await dmRes.json()) as { id: string };

    aliceConn.client.send({
      op: GatewayOpcodes.VOICE_STATE_UPDATE,
      d: { guild_id: null, channel_id: dm.id, self_mute: false, self_deaf: false },
    });

    const dmVoiceState = await bobConn.client.waitFor(
      (f) => f.t === 'VOICE_STATE_UPDATE' && f.d?.user_id === alice.userId && f.d?.channel_id === dm.id,
    );
    expect(dmVoiceState.d.guild_id).toBeNull();

    const dmServer = await aliceConn.client.waitFor(
      (f) => f.t === 'VOICE_SERVER_UPDATE' && f.d?.channel_id === dm.id,
    );
    expect(dmServer.d.guild_id).toBeNull();
    expect(dmServer.d.endpoint).toBe('wss://chat.example.com/livekit');
    const verifiedDm = await jwtVerify(
      dmServer.d.token,
      new TextEncoder().encode(LIVEKIT_API_SECRET),
      { algorithms: ['HS256'], issuer: LIVEKIT_API_KEY },
    );
    expect((verifiedDm.payload.video as Record<string, unknown>).room).toBe(`dm_channel_${dm.id}`);
    expect((verifiedDm.payload.video as Record<string, unknown>).roomJoin).toBe(true);
  });

  test('DM call routes enforce recipient membership, emit CALL_UPDATE + CALL_RING (ttl: 0), and support PATCH/stop-ringing', async () => {
    const harness = createVoiceHarness();
    const alice = await registerUser(harness.baseUrl, 'alice');
    const bob = await registerUser(harness.baseUrl, 'bob');
    const eve = await registerUser(harness.baseUrl, 'eve');

    const aliceConn = await connectAndIdentify(harness, alice.token);
    const bobConn = await connectAndIdentify(harness, bob.token);

    const dmRes = await fetch(`${harness.baseUrl}/v1/users/@me/channels`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: alice.token },
      body: JSON.stringify({ recipient_id: bob.userId }),
    });
    expect(dmRes.status).toBe(200);
    const dm = (await dmRes.json()) as { id: string };

    // Eve (non-recipient) is rejected with 403
    const eveGet = await fetch(`${harness.baseUrl}/v1/channels/${dm.id}/call`, {
      headers: { Authorization: eve.token },
    });
    expect(eveGet.status).toBe(403);

    const eveRing = await fetch(`${harness.baseUrl}/v1/channels/${dm.id}/call/ring`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: eve.token },
      body: JSON.stringify({}),
    });
    expect(eveRing.status).toBe(403);

    // Alice checks call eligibility
    const aliceGet = await fetch(`${harness.baseUrl}/v1/channels/${dm.id}/call`, {
      headers: { Authorization: alice.token },
    });
    expect(aliceGet.status).toBe(200);
    expect(await aliceGet.json()).toEqual({ ringable: true, silent: false });

    // Alice cannot ring Eve (not in DM)
    const badRecipientRing = await fetch(`${harness.baseUrl}/v1/channels/${dm.id}/call/ring`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: alice.token },
      body: JSON.stringify({ recipients: [eve.userId] }),
    });
    expect(badRecipientRing.status).toBe(400);

    // Alice rings Bob
    const ringRes = await fetch(`${harness.baseUrl}/v1/channels/${dm.id}/call/ring`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: alice.token },
      body: JSON.stringify({ recipients: [bob.userId] }),
    });
    expect(ringRes.status).toBe(204);

    // Bob receives CALL_CREATE with ringing: [bob.userId]
    const bobCallUpdate = await bobConn.client.waitFor(
      (f) => f.t === 'CALL_CREATE' && f.d?.channel_id === dm.id,
    );
    expect(bobCallUpdate.d.ringing).toEqual([bob.userId]);

    // EventBus emitted CALL_RING with ttl: 0
    const ringEvent = harness.events.find((e) => e.type === 'CALL_RING');
    expect(ringEvent).toBeDefined();
    expect(ringEvent!.payload.channel_id).toBe(dm.id);
    expect(ringEvent!.payload.caller_id).toBe(alice.userId);
    expect(ringEvent!.payload.recipients).toEqual([bob.userId]);
    expect(ringEvent!.payload.ttl).toBe(0);

    // PATCH /channels/:id/call updates region and emits CALL_UPDATE
    const patchRes = await fetch(`${harness.baseUrl}/v1/channels/${dm.id}/call`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: alice.token },
      body: JSON.stringify({ region: 'eu-central' }),
    });
    expect(patchRes.status).toBe(204);
    const regionUpdate = await aliceConn.client.waitFor(
      (f) => f.t === 'CALL_UPDATE' && f.d?.channel_id === dm.id && f.d?.region === 'eu-central',
    );
    expect(regionUpdate.d.region).toBe('eu-central');

    // Stop ringing Bob
    const stopRes = await fetch(`${harness.baseUrl}/v1/channels/${dm.id}/call/stop-ringing`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: alice.token },
      body: JSON.stringify({ recipients: [bob.userId] }),
    });
    expect(stopRes.status).toBe(204);

    // Guild channel is invalid for /call
    const guildRes = await fetch(`${harness.baseUrl}/v1/guilds`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: alice.token },
      body: JSON.stringify({ name: 'NonCall Guild' }),
    });
    const guild = (await guildRes.json()) as { channels: Array<{ id: string }> };
    const guildCallRes = await fetch(`${harness.baseUrl}/v1/channels/${guild.channels[0]!.id}/call`, {
      headers: { Authorization: alice.token },
    });
    expect(guildCallRes.status).toBe(400);
    expect(((await guildCallRes.json()) as { code: string }).code).toBe(APIErrorCodes.INVALID_CHANNEL_TYPE_FOR_CALL);
  });

  test('Review Focus #4: closing user Gateway WS mid-call immediately clears EphemeralStore voice state and broadcasts VOICE_STATE_UPDATE with channel_id: null', async () => {
    const harness = createVoiceHarness();
    const alice = await registerUser(harness.baseUrl, 'alice');
    const bob = await registerUser(harness.baseUrl, 'bob');
    const { guildId, voiceChannelId } = await setupGuildWithVoice(harness.baseUrl, alice.token, bob.token);

    const alicePrimary = await connectAndIdentify(harness, alice.token);
    const aliceSecondary = await connectAndIdentify(harness, alice.token);
    const bobConn = await connectAndIdentify(harness, bob.token);

    // Alice joins voice on her primary WS session
    alicePrimary.client.send({
      op: GatewayOpcodes.VOICE_STATE_UPDATE,
      d: { guild_id: guildId, channel_id: voiceChannelId, self_mute: false, self_deaf: false },
    });

    await bobConn.client.waitFor(
      (f) => f.t === 'VOICE_STATE_UPDATE' && f.d?.user_id === alice.userId && f.d?.channel_id === voiceChannelId,
    );
    expect(harness.store.getUserVoiceState(alice.userId)?.channelId).toBe(voiceChannelId);
    expect(harness.store.getUserVoiceState(alice.userId)?.sessionId).toBe(alicePrimary.sessionId);

    // Closing Alice's secondary (non-voice) session MUST NOT clear Alice's voice state
    aliceSecondary.client.close();
    await aliceSecondary.client.waitForClose();
    await new Promise((r) => setTimeout(r, 30));
    expect(harness.store.getUserVoiceState(alice.userId)?.channelId).toBe(voiceChannelId);

    // Abruptly closing Alice's primary WS mid-call MUST clear EphemeralStore and broadcast channel_id: null
    alicePrimary.client.close();
    await alicePrimary.client.waitForClose();

    const bobLeaveEvt = await bobConn.client.waitFor(
      (f) => f.t === 'VOICE_STATE_UPDATE' && f.d?.user_id === alice.userId && f.d?.channel_id === null,
    );
    expect(bobLeaveEvt.d.guild_id).toBe(guildId);
    expect(bobLeaveEvt.d.channel_id).toBeNull();
    expect(harness.store.getUserVoiceState(alice.userId)).toBeUndefined();
    expect(harness.store.getChannelVoiceStates(voiceChannelId)).toEqual([]);
  });

  test('generates livekit.yaml with 7881/tcp, 7882/udp and verifies LiveKit webhook JWT + sha256', async () => {
    const harness = createVoiceHarness();
    const yaml = generateLiveKitConfigYaml(harness.config);
    // LiveKit refuses to start on unknown keys, and dynacast is a client option.
    expect(yaml).not.toContain('dynacast');
    expect(yaml).toContain('tcp_port: 7881');
    expect(yaml).toContain('udp_port: 7882');
    expect(yaml).toContain(LIVEKIT_API_KEY);

    const alice = await registerUser(harness.baseUrl, 'alice');
    const bob = await registerUser(harness.baseUrl, 'bob');
    const { guildId, voiceChannelId } = await setupGuildWithVoice(harness.baseUrl, alice.token, bob.token);
    const aliceConn = await connectAndIdentify(harness, alice.token);
    const bobConn = await connectAndIdentify(harness, bob.token);

    aliceConn.client.send({
      op: GatewayOpcodes.VOICE_STATE_UPDATE,
      d: { guild_id: guildId, channel_id: voiceChannelId },
    });
    const aliceServer = await aliceConn.client.waitFor((f) => f.t === 'VOICE_SERVER_UPDATE');
    expect(harness.store.getUserVoiceState(alice.userId)?.channelId).toBe(voiceChannelId);

    const webhookBody = JSON.stringify({
      event: 'participant_left',
      room: { name: `guild_${guildId}_channel_${voiceChannelId}` },
      participant: {
        identity: `user_${alice.userId}_${aliceServer.d.connection_id}`,
        metadata: JSON.stringify({
          user_id: alice.userId,
          guild_id: guildId,
          channel_id: voiceChannelId,
          connection_id: aliceServer.d.connection_id,
        }),
      },
    });

    // Reject unsigned / invalid webhook
    const badWebhook = await fetch(`${harness.baseUrl}/internal/livekit/webhook`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/webhook+json', Authorization: 'Bearer invalid.jwt.token' },
      body: webhookBody,
    });
    expect(badWebhook.status).toBe(401);

    // Sign valid LiveKit webhook JWT with sha256 claim
    const sha256 = createHash('sha256').update(webhookBody, 'utf8').digest('base64');
    const webhookJwt = await new SignJWT({ sha256 })
      .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
      .setIssuer(LIVEKIT_API_KEY)
      .setIssuedAt()
      .setExpirationTime('2m')
      .sign(new TextEncoder().encode(LIVEKIT_API_SECRET));

    // Tampered webhook body with valid JWT for original body MUST fail sha256 check
    const tamperedWebhook = await fetch(`${harness.baseUrl}/internal/livekit/webhook`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/webhook+json',
        Authorization: `Bearer ${webhookJwt}`,
      },
      body: webhookBody.replace('participant_left', 'room_finished'),
    });
    expect(tamperedWebhook.status).toBe(401);

    const okWebhook = await fetch(`${harness.baseUrl}/internal/livekit/webhook`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/webhook+json',
        Authorization: `Bearer ${webhookJwt}`,
      },
      body: webhookBody,
    });
    expect(okWebhook.status).toBe(200);

    const bobLeave = await bobConn.client.waitFor(
      (f) => f.t === 'VOICE_STATE_UPDATE' && f.d?.user_id === alice.userId && f.d?.channel_id === null,
    );
    expect(bobLeave.d.channel_id).toBeNull();
    expect(harness.store.getUserVoiceState(alice.userId)).toBeUndefined();
  });

  test('enforces listen-only permissions, user_limit, RTC regions, and abrupt DM call disconnect cleanup', async () => {
    const harness = createVoiceHarness();
    const alice = await registerUser(harness.baseUrl, 'alice');
    const bob = await registerUser(harness.baseUrl, 'bob');
    const carol = await registerUser(harness.baseUrl, 'carol');

    const { guildId, textChannelId, voiceChannelId } = await setupGuildWithVoice(
      harness.baseUrl,
      alice.token,
      bob.token,
    );
    // Invite carol too
    const invRes = await fetch(`${harness.baseUrl}/v1/channels/${textChannelId}/invites`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: alice.token },
      body: JSON.stringify({}),
    });
    const inv = (await invRes.json()) as { code: string };
    await fetch(`${harness.baseUrl}/v1/invites/${inv.code}`, {
      method: 'POST',
      headers: { Authorization: carol.token },
    });

    // Set user_limit = 1 and deny SPEAK + STREAM for Bob
    await fetch(`${harness.baseUrl}/v1/channels/${voiceChannelId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: alice.token },
      body: JSON.stringify({ user_limit: 1 }),
    });
    await fetch(`${harness.baseUrl}/v1/channels/${voiceChannelId}/permissions/${bob.userId}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Authorization: alice.token },
      body: JSON.stringify({
        type: ChannelOverwriteTypes.MEMBER,
        allow: '0',
        deny: (PermissionBits.SPEAK | PermissionBits.STREAM).toString(),
      }),
    });

    const aliceConn = await connectAndIdentify(harness, alice.token);
    const bobConn = await connectAndIdentify(harness, bob.token);
    const carolConn = await connectAndIdentify(harness, carol.token);

    // Bob joins listen-only -> canPublish: false, canSubscribe: true
    bobConn.client.send({
      op: GatewayOpcodes.VOICE_STATE_UPDATE,
      d: { guild_id: guildId, channel_id: voiceChannelId },
    });
    const bobServer = await bobConn.client.waitFor((f) => f.t === 'VOICE_SERVER_UPDATE');
    const verifiedBob = await jwtVerify(
      bobServer.d.token,
      new TextEncoder().encode(LIVEKIT_API_SECRET),
      { algorithms: ['HS256'], issuer: LIVEKIT_API_KEY },
    );
    const bobVideo = verifiedBob.payload.video as Record<string, unknown>;
    expect(bobVideo.canPublish).toBe(false);
    expect(bobVideo.canSubscribe).toBe(true);
    expect(bobVideo.canPublishSources).toEqual([]);

    // Carol blocked by user_limit = 1
    carolConn.client.send({
      op: GatewayOpcodes.VOICE_STATE_UPDATE,
      d: { guild_id: guildId, channel_id: voiceChannelId },
    });
    const fullErr = await carolConn.client.waitFor((f) => f.op === GatewayOpcodes.GATEWAY_ERROR);
    expect(fullErr.d.code).toBe(GatewayErrorCodes.VOICE_CHANNEL_FULL);

    // Explicit WS leave (channel_id: null) clears Bob
    bobConn.client.send({
      op: GatewayOpcodes.VOICE_STATE_UPDATE,
      d: { guild_id: guildId, channel_id: null },
    });
    await aliceConn.client.waitFor(
      (f) => f.t === 'VOICE_STATE_UPDATE' && f.d?.user_id === bob.userId && f.d?.channel_id === null,
    );
    expect(harness.store.getUserVoiceState(bob.userId)).toBeUndefined();

    // RTC regions route
    const rtcRes = await fetch(`${harness.baseUrl}/v1/channels/${voiceChannelId}/rtc-regions`, {
      headers: { Authorization: alice.token },
    });
    expect(rtcRes.status).toBe(200);
    expect(await rtcRes.json()).toEqual([{ id: 'default', name: 'Default', emoji: '🌐' }]);

    // DM abrupt disconnect clears voice state, notifies Bob with channel_id: null, and emits CALL_DELETE
    const dmRes = await fetch(`${harness.baseUrl}/v1/users/@me/channels`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: alice.token },
      body: JSON.stringify({ recipient_id: bob.userId }),
    });
    const dm = (await dmRes.json()) as { id: string };

    aliceConn.client.send({
      op: GatewayOpcodes.VOICE_STATE_UPDATE,
      d: { guild_id: null, channel_id: dm.id },
    });
    await bobConn.client.waitFor(
      (f) => f.t === 'VOICE_STATE_UPDATE' && f.d?.user_id === alice.userId && f.d?.channel_id === dm.id,
    );

    aliceConn.client.close();
    await aliceConn.client.waitForClose();

    const dmLeave = await bobConn.client.waitFor(
      (f) => f.t === 'VOICE_STATE_UPDATE' && f.d?.user_id === alice.userId && f.d?.channel_id === null,
    );
    expect(dmLeave.d.guild_id).toBeNull();
    const callDelete = await bobConn.client.waitFor(
      (f) => f.t === 'CALL_DELETE' && f.d?.channel_id === dm.id,
    );
    expect(callDelete.d.channel_id).toBe(dm.id);
    expect(harness.store.getUserVoiceState(alice.userId)).toBeUndefined();
  });

  test('Round 1 fix: LiveKitService persists default secret in instance_config matching generateConfigYaml() and validates minted tokens', async () => {
    const db = openDatabase(':memory:');
    const store = new EphemeralStore({ cleanupIntervalMs: 0 });
    try {
      const cfg = loadConfig({
        server: { publicUrl: 'https://voice.example.com' },
        voice: { livekitApiKey: '', livekitApiSecret: '' },
      });

      expect(() => generateLiveKitConfigYaml(cfg)).toThrow();

      const svc1 = new LiveKitService({ db, config: cfg, store });
      const svc2 = new LiveKitService({ db, config: cfg, store });

      expect(svc1.getApiSecret().length).toBeGreaterThanOrEqual(32);
      expect(svc2.getApiSecret()).toBe(svc1.getApiSecret());

      const yaml = svc1.generateConfigYaml();
      // LiveKit refuses to start on unknown keys, and dynacast is a client option.
    expect(yaml).not.toContain('dynacast');
      expect(yaml).toContain('tcp_port: 7881');
      expect(yaml).toContain('udp_port: 7882');

      const keyMatch = yaml.match(/keys:\n\s+"([^"]+)":\s+"([^"]+)"/);
      expect(keyMatch).not.toBeNull();
      const yamlApiKey = keyMatch![1]!;
      const yamlApiSecret = keyMatch![2]!;
      expect(yamlApiKey).toBe(svc1.getApiKey());
      expect(yamlApiSecret).toBe(svc1.getApiSecret());

      const minted = await svc1.mintParticipantToken({
        userId: '100',
        channelId: '200',
        guildId: '300',
      });
      const verified = await jwtVerify(
        minted.token,
        new TextEncoder().encode(yamlApiSecret),
        { algorithms: ['HS256'], issuer: yamlApiKey },
      );
      expect((verified.payload.video as Record<string, unknown>).room).toBe('guild_300_channel_200');
    } finally {
      store.dispose();
      db.close();
    }
  });

  test('Round 1 fix: re-joining same voice channel from second Gateway session issues fresh VOICE_SERVER_UPDATE while same-session mute/deaf does not', async () => {
    const harness = createVoiceHarness();
    const alice = await registerUser(harness.baseUrl, 'alice');
    const bob = await registerUser(harness.baseUrl, 'bob');
    const { guildId, voiceChannelId } = await setupGuildWithVoice(harness.baseUrl, alice.token, bob.token);

    const sessionA = await connectAndIdentify(harness, alice.token);
    const sessionB = await connectAndIdentify(harness, alice.token);

    // Join voice on sessionA
    sessionA.client.send({
      op: GatewayOpcodes.VOICE_STATE_UPDATE,
      d: { guild_id: guildId, channel_id: voiceChannelId, self_mute: false, self_deaf: false },
    });
    const serverA = await sessionA.client.waitFor((f) => f.t === 'VOICE_SERVER_UPDATE');
    expect(harness.store.getUserVoiceState(alice.userId)?.sessionId).toBe(sessionA.sessionId);

    // Drain any mirrored VOICE_SERVER_UPDATE on sessionB from initial join
    await new Promise((r) => setTimeout(r, 30));
    sessionB.client.frames.length = 0;

    // Re-join the SAME voice channel from sessionB -> MUST emit a fresh VOICE_SERVER_UPDATE
    sessionB.client.send({
      op: GatewayOpcodes.VOICE_STATE_UPDATE,
      d: { guild_id: guildId, channel_id: voiceChannelId, self_mute: false, self_deaf: false },
    });
    const serverB = await sessionB.client.waitFor((f) => f.t === 'VOICE_SERVER_UPDATE');
    expect(typeof serverB.d.token).toBe('string');
    expect(serverB.d.token).not.toBe(serverA.d.token);
    expect(harness.store.getUserVoiceState(alice.userId)?.sessionId).toBe(sessionB.sessionId);

    // Mute/deaf toggle on sessionB MUST emit VOICE_STATE_UPDATE without re-emitting VOICE_SERVER_UPDATE
    sessionB.client.frames.length = 0;
    sessionB.client.send({
      op: GatewayOpcodes.VOICE_STATE_UPDATE,
      d: { guild_id: guildId, channel_id: voiceChannelId, self_mute: true, self_deaf: true },
    });
    const muteState = await sessionB.client.waitFor(
      (f) => f.t === 'VOICE_STATE_UPDATE' && f.d?.self_mute === true && f.d?.self_deaf === true,
    );
    expect(muteState.d.session_id).toBe(sessionB.sessionId);
    await new Promise((r) => setTimeout(r, 40));
    expect(sessionB.client.frames.some((f) => f.t === 'VOICE_SERVER_UPDATE')).toBe(false);

    // Closing old sessionA MUST NOT tear down sessionB's voice state
    sessionA.client.close();
    await sessionA.client.waitForClose();
    await new Promise((r) => setTimeout(r, 30));
    expect(harness.store.getUserVoiceState(alice.userId)?.sessionId).toBe(sessionB.sessionId);
  });

  test('generateLiveKitConfigYaml normalizes wildcard/IPv6 hosts and LiveKitService evicts voice states on CHANNEL_DELETE & GUILD_MEMBER_REMOVE', async () => {
    const cfg0 = loadConfig({
      server: { host: '0.0.0.0', port: 18080 },
      voice: { enabled: true, livekitApiKey: 'k', livekitApiSecret: 'secret-12345678901234567890123456' },
    });
    expect(generateLiveKitConfigYaml(cfg0)).toContain('http://127.0.0.1:18080/internal/livekit/webhook');

    const cfgV6Any = loadConfig({
      server: { host: '::', port: 18080 },
      voice: { enabled: true, livekitApiKey: 'k', livekitApiSecret: 'secret-12345678901234567890123456' },
    });
    expect(generateLiveKitConfigYaml(cfgV6Any)).toContain('http://[::1]:18080/internal/livekit/webhook');

    const cfgV6Raw = loadConfig({
      server: { host: 'fe80::1', port: 18080 },
      voice: { enabled: true, livekitApiKey: 'k', livekitApiSecret: 'secret-12345678901234567890123456' },
    });
    expect(generateLiveKitConfigYaml(cfgV6Raw)).toContain('http://[fe80::1]:18080/internal/livekit/webhook');

    const harness = createVoiceHarness();
    const alice = await registerUser(harness.baseUrl, 'alice_ev');
    const bob = await registerUser(harness.baseUrl, 'bob_ev');
    const aliceConn = await connectAndIdentify(harness, alice.token);
    const bobConn = await connectAndIdentify(harness, bob.token);
    const { guildId, voiceChannelId } = await setupGuildWithVoice(harness.baseUrl, alice.token, bob.token);

    // Bob joins voice
    bobConn.client.send({
      op: GatewayOpcodes.VOICE_STATE_UPDATE,
      d: { guild_id: guildId, channel_id: voiceChannelId, self_mute: false, self_deaf: false },
    });
    await bobConn.client.waitFor((f) => f.t === 'VOICE_SERVER_UPDATE');
    expect(harness.store.getUserVoiceState(bob.userId)?.channelId).toBe(voiceChannelId);

    // GUILD_MEMBER_REMOVE evicts Bob's voice state
    harness.bus.emit('GUILD_MEMBER_REMOVE', { guild_id: guildId, user: { id: bob.userId } });
    expect(harness.store.getUserVoiceState(bob.userId)).toBeUndefined();

    // Alice joins voice, then CHANNEL_DELETE evicts Alice's voice state
    aliceConn.client.send({
      op: GatewayOpcodes.VOICE_STATE_UPDATE,
      d: { guild_id: guildId, channel_id: voiceChannelId, self_mute: false, self_deaf: false },
    });
    await aliceConn.client.waitFor((f) => f.t === 'VOICE_SERVER_UPDATE');
    expect(harness.store.getUserVoiceState(alice.userId)?.channelId).toBe(voiceChannelId);

    harness.bus.emit('CHANNEL_DELETE', { id: voiceChannelId, type: ChannelTypes.GUILD_VOICE, guild_id: guildId });
    expect(harness.store.getUserVoiceState(alice.userId)).toBeUndefined();

    // DM call ring emits MESSAGE_CREATE (type CALL) and CALL_CREATE without redundant CALL_UPDATE
    const dmRes = await fetch(`${harness.baseUrl}/v1/users/@me/channels`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: alice.token },
      body: JSON.stringify({ recipient_id: bob.userId }),
    });
    const dm = (await dmRes.json()) as { id: string };

    const emitted: Array<{ type: string; payload: unknown }> = [];
    const unsub = harness.bus.subscribe((ev) => {
      emitted.push({ type: ev.type, payload: ev.payload });
    });
    const ringRes = await fetch(`${harness.baseUrl}/v1/channels/${dm.id}/call/ring`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: alice.token },
      body: JSON.stringify({ recipients: [bob.userId] }),
    });
    expect(ringRes.status).toBe(204);
    unsub();

    expect(emitted.some((e) => e.type === 'MESSAGE_CREATE' && (e.payload as { type: number }).type === 3)).toBe(true);
    expect(emitted.filter((e) => e.type === 'CALL_CREATE').length).toBe(1);
    expect(emitted.filter((e) => e.type === 'CALL_UPDATE').length).toBe(0);
  });

  test('supports 4K 120fps discovery limits, screen share + camera JWT grants, and stream preview upload/get/delete', async () => {
    const harness = createVoiceHarness();
    const alice = await registerUser(harness.baseUrl, 'stream_alice');

    const wk = (await (await fetch(`${harness.baseUrl}/.well-known/fluxer`)).json()) as {
      limits: { rules: Array<{ filters?: unknown; overrides: Record<string, number> }> };
    };
    expect(wk.limits.rules[0]?.filters).toBeUndefined();
    expect(wk.limits.rules[0]?.overrides.max_screen_share_resolution).toBe(2160);
    expect(wk.limits.rules[0]?.overrides.max_screen_share_frame_rate).toBe(120);
    expect(wk.limits.rules[0]?.overrides.max_screen_share_bitrate).toBe(50_000_000);
    expect(wk.limits.rules[0]?.overrides.max_camera_resolution).toBe(1080);

    const tokenRes = await harness.liveKitService.mintParticipantToken({
      channelId: 'guild-room-4k',
      guildId: 'guild-4k',
      userId: alice.userId,
      connectionId: 'conn_4k',
      canSpeak: true,
      canStream: true,
      canVideo: true,
      name: 'Alice',
    });
    const verified4k = await jwtVerify(
      tokenRes.token,
      new TextEncoder().encode(LIVEKIT_API_SECRET),
      { algorithms: ['HS256'], issuer: LIVEKIT_API_KEY },
    );
    const videoClaim = verified4k.payload.video as Record<string, unknown>;
    expect(videoClaim.canPublish).toBe(true);
    expect(videoClaim.canPublishSources).toEqual([
      'microphone',
      'camera',
      'screen_share',
      'screen_share_audio',
    ]);

    const bob = await registerUser(harness.baseUrl, 'stream_viewer');
    const { guildId, voiceChannelId } = await setupGuildWithVoice(harness.baseUrl, alice.token, bob.token);
    const aliceConn = await connectAndIdentify(harness, alice.token);
    aliceConn.client.send({
      op: GatewayOpcodes.VOICE_STATE_UPDATE,
      d: { guild_id: guildId, channel_id: voiceChannelId },
    });
    const server = await aliceConn.client.waitFor((f) => f.t === 'VOICE_SERVER_UPDATE');
    const streamKey = `${guildId}:${voiceChannelId}:${server.d.connection_id}`;
    const urlRes = await fetch(`${harness.baseUrl}/v1/streams/${encodeURIComponent(streamKey)}/preview/upload-url`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: alice.token },
      body: JSON.stringify({ channel_id: voiceChannelId, content_type: 'image/jpeg' }),
    });
    expect(urlRes.status).toBe(200);
    const urlBody = (await urlRes.json()) as { upload_url: string; method: string };
    expect(urlBody.method).toBe('PUT');

    const jpegBytes = new Uint8Array([0xff, 0xd8, 0xff, 0xd9]);
    const putRes = await fetch(urlBody.upload_url, {
      method: 'PUT',
      headers: { 'Content-Type': 'image/jpeg', Authorization: alice.token },
      body: jpegBytes,
    });
    expect(putRes.status).toBe(204);

    // Viewers of the channel may watch, but only the streamer may replace the preview, and outsiders see nothing.
    const outsider = await registerUser(harness.baseUrl, 'stream_outsider');
    const previewUrl = `${harness.baseUrl}/v1/streams/${encodeURIComponent(streamKey)}/preview`;
    expect((await fetch(previewUrl, { headers: { Authorization: bob.token } })).status).toBe(200);
    expect((await fetch(previewUrl, { method: 'DELETE', headers: { Authorization: bob.token } })).status).toBe(403);
    expect((await fetch(previewUrl, { headers: { Authorization: outsider.token } })).status).toBe(403);
    expect((await fetch(`${harness.baseUrl}/v1/streams/bogus/preview`, { headers: { Authorization: bob.token } })).status).toBe(400);

    const getPreview = await fetch(`${harness.baseUrl}/v1/streams/${encodeURIComponent(streamKey)}/preview`, {
      headers: { Authorization: alice.token },
    });
    expect(getPreview.status).toBe(200);
    expect(new Uint8Array(await getPreview.arrayBuffer())).toEqual(jpegBytes);

    const delPreview = await fetch(`${harness.baseUrl}/v1/streams/${encodeURIComponent(streamKey)}/preview`, {
      method: 'DELETE',
      headers: { Authorization: alice.token },
    });
    expect(delPreview.status).toBe(204);

    const afterDel = await fetch(`${harness.baseUrl}/v1/streams/${encodeURIComponent(streamKey)}/preview`, {
      headers: { Authorization: alice.token },
    });
    expect(afterDel.status).toBe(404);
  });

  test('Phase 1: PATCH /guilds/:guild_id/voice-states/:user_id supports server mute/deaf/move and @me suppress', async () => {
    const harness = createVoiceHarness();
    const alice = await registerUser(harness.baseUrl, 'mod_alice');
    const bob = await registerUser(harness.baseUrl, 'mod_bob');
    const carol = await registerUser(harness.baseUrl, 'mod_carol');

    const { guildId, voiceChannelId } = await setupGuildWithVoice(harness.baseUrl, alice.token, bob.token);
    const voice2Res = await fetch(`${harness.baseUrl}/v1/guilds/${guildId}/channels`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: alice.token },
      body: JSON.stringify({ name: 'Voice 2', type: ChannelTypes.GUILD_VOICE }),
    });
    const voice2 = (await voice2Res.json()) as { id: string };

    const aliceConn = await connectAndIdentify(harness, alice.token);
    const bobConn = await connectAndIdentify(harness, bob.token);

    // Carol is not in voice -> 404
    const notInVoiceRes = await fetch(`${harness.baseUrl}/v1/guilds/${guildId}/voice-states/${carol.userId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: alice.token },
      body: JSON.stringify({ mute: true }),
    });
    expect(notInVoiceRes.status).toBe(404);

    // Bob and Alice join voiceChannelId
    bobConn.client.send({
      op: GatewayOpcodes.VOICE_STATE_UPDATE,
      d: { guild_id: guildId, channel_id: voiceChannelId },
    });
    await bobConn.client.waitFor((f) => f.t === 'VOICE_SERVER_UPDATE');

    aliceConn.client.send({
      op: GatewayOpcodes.VOICE_STATE_UPDATE,
      d: { guild_id: guildId, channel_id: voiceChannelId },
    });
    await aliceConn.client.waitFor((f) => f.t === 'VOICE_SERVER_UPDATE');

    // Bob lacks MUTE_MEMBERS -> 403
    const unauthMute = await fetch(`${harness.baseUrl}/v1/guilds/${guildId}/voice-states/${alice.userId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: bob.token },
      body: JSON.stringify({ mute: true }),
    });
    expect(unauthMute.status).toBe(403);

    // Alice server-mutes and server-deafens Bob -> 204 + VOICE_STATE_UPDATE
    bobConn.client.frames.length = 0;
    const modMute = await fetch(`${harness.baseUrl}/v1/guilds/${guildId}/voice-states/${bob.userId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: alice.token },
      body: JSON.stringify({ mute: true, deaf: true }),
    });
    expect(modMute.status).toBe(204);
    const muteEvent = await bobConn.client.waitFor(
      (f) => f.t === 'VOICE_STATE_UPDATE' && f.d?.user_id === bob.userId && f.d?.mute === true,
    );
    expect(muteEvent.d.deaf).toBe(true);
    expect(harness.store.getUserVoiceState(bob.userId)?.mute).toBe(true);
    expect(harness.store.getUserVoiceState(bob.userId)?.deaf).toBe(true);

    // Alice moves Bob to voice2 -> 204 + VOICE_STATE_UPDATE
    const modMove = await fetch(`${harness.baseUrl}/v1/guilds/${guildId}/voice-states/${bob.userId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: alice.token },
      body: JSON.stringify({ channel_id: voice2.id }),
    });
    expect(modMove.status).toBe(204);
    const moveEvent = await bobConn.client.waitFor(
      (f) => f.t === 'VOICE_STATE_UPDATE' && f.d?.user_id === bob.userId && f.d?.channel_id === voice2.id,
    );
    expect(moveEvent.d.channel_id).toBe(voice2.id);
    // The old token is bound to the old room, so a move must hand out a new one.
    const moveServer = await bobConn.client.waitFor((f) => f.t === 'VOICE_SERVER_UPDATE');
    expect(moveServer.d.channel_id).toBe(voice2.id);
    const moveClaims = await jwtVerify(moveServer.d.token, new TextEncoder().encode(LIVEKIT_API_SECRET));
    expect((moveClaims.payload.video as { room: string }).room).toBe(`guild_${guildId}_channel_${voice2.id}`);
    expect(harness.store.getUserVoiceState(bob.userId)?.channelId).toBe(voice2.id);

    // Bob can update @me suppress without mod perms -> 204 + VOICE_STATE_UPDATE
    const selfSuppress = await fetch(`${harness.baseUrl}/v1/guilds/${guildId}/voice-states/@me`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: bob.token },
      body: JSON.stringify({ suppress: true }),
    });
    expect(selfSuppress.status).toBe(204);
    const suppressEvent = await bobConn.client.waitFor(
      (f) => f.t === 'VOICE_STATE_UPDATE' && f.d?.user_id === bob.userId && f.d?.suppress === true,
    );
    expect(suppressEvent.d.suppress).toBe(true);
    expect(harness.store.getUserVoiceState(bob.userId)?.suppress).toBe(true);
  });

  test('kicking, muting and stale rejoins reach the LiveKit room, not only the voice state', async () => {
    const harness = createVoiceHarness();
    const alice = await registerUser(harness.baseUrl, 'lk_alice');
    const bob = await registerUser(harness.baseUrl, 'lk_bob');
    const { guildId, voiceChannelId } = await setupGuildWithVoice(harness.baseUrl, alice.token, bob.token);
    const bobConn = await connectAndIdentify(harness, bob.token);
    bobConn.client.send({
      op: GatewayOpcodes.VOICE_STATE_UPDATE,
      d: { guild_id: guildId, channel_id: voiceChannelId },
    });
    const server = await bobConn.client.waitFor((f) => f.t === 'VOICE_SERVER_UPDATE');
    const identity = `user_${bob.userId}_${server.d.connection_id}`;
    const room = `guild_${guildId}_channel_${voiceChannelId}`;

    const calls: Array<{ method: string; body: Record<string, any> }> = [];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      const marker = '/twirp/livekit.RoomService/';
      if (!url.includes(marker)) return originalFetch(input, init);
      calls.push({ method: url.split(marker)[1]!, body: JSON.parse(String(init?.body)) });
      return new Response('{}');
    }) as typeof fetch;
    try {
      const mute = await fetch(`${harness.baseUrl}/v1/guilds/${guildId}/voice-states/${bob.userId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Authorization: alice.token },
        body: JSON.stringify({ mute: true }),
      });
      expect(mute.status).toBe(204);
      await harness.liveKitService.settleRoomOperations();
      expect(calls).toHaveLength(1);
      expect(calls[0]?.method).toBe('UpdateParticipant');
      expect(calls[0]?.body).toMatchObject({ room, identity });
      expect(calls[0]?.body.permission.can_publish_sources).not.toContain('MICROPHONE');

      const kick = await fetch(`${harness.baseUrl}/v1/guilds/${guildId}/members/${bob.userId}`, {
        method: 'DELETE',
        headers: { Authorization: alice.token },
      });
      expect(kick.status).toBe(204);
      await harness.liveKitService.settleRoomOperations();
      expect(calls.slice(1)).toEqual([{ method: 'RemoveParticipant', body: { room, identity } }]);

      // The kicked user still holds a valid token and comes back.
      const body = JSON.stringify({
        event: 'participant_joined',
        room: { name: room },
        participant: {
          identity,
          metadata: JSON.stringify({
            user_id: bob.userId,
            channel_id: voiceChannelId,
            guild_id: guildId,
            connection_id: server.d.connection_id,
          }),
        },
      });
      const webhookToken = await new SignJWT({ sha256: createHash('sha256').update(body).digest('base64') })
        .setProtectedHeader({ alg: 'HS256' })
        .setIssuer(LIVEKIT_API_KEY)
        .setExpirationTime('1m')
        .sign(new TextEncoder().encode(LIVEKIT_API_SECRET));
      const webhook = await fetch(`${harness.baseUrl}/internal/livekit/webhook`, {
        method: 'POST',
        headers: { Authorization: webhookToken },
        body,
      });
      expect(webhook.status).toBe(200);
      await harness.liveKitService.settleRoomOperations();
      expect(calls).toHaveLength(3);
      expect(calls[2]?.body).toEqual({ room, identity });
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test('losing permissions ends or restricts a running voice session', async () => {
    const harness = createVoiceHarness();
    const alice = await registerUser(harness.baseUrl, 'vp_alice');
    const bob = await registerUser(harness.baseUrl, 'vp_bob');
    const { guildId, voiceChannelId } = await setupGuildWithVoice(harness.baseUrl, alice.token, bob.token);
    const request = async (method: string, path: string, body?: unknown) => {
      const res = await fetch(`${harness.baseUrl}/v1${path}`, {
        method,
        headers: { 'Content-Type': 'application/json', Authorization: alice.token },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      expect(res.status).toBeLessThan(300);
      return res.status === 204 ? null : ((await res.json()) as any);
    };
    const { client } = await connectAndIdentify(harness, bob.token);
    const join = async () => {
      client.frames.length = 0;
      client.send({
        op: GatewayOpcodes.VOICE_STATE_UPDATE,
        d: { guild_id: guildId, channel_id: voiceChannelId, self_stream: true },
      });
      await client.waitFor((f) => f.t === 'VOICE_SERVER_UPDATE');
      client.frames.length = 0;
    };
    const state = () => harness.store.getUserVoiceState(bob.userId);
    const left = () => client.waitFor((f) => f.t === 'VOICE_STATE_UPDATE' && f.d.channel_id === null);
    const setEveryone = (permissions: bigint) =>
      request('PATCH', `/guilds/${guildId}/roles/${guildId}`, { permissions: permissions.toString() });
    const view = PermissionBits.VIEW_CHANNEL;
    const all = view | PermissionBits.CONNECT | PermissionBits.SPEAK | PermissionBits.STREAM;
    await setEveryone(all);

    // Only the right to stream is lost: the session goes on without the stream.
    await join();
    expect(state()?.selfStream).toBe(true);
    await setEveryone(all & ~PermissionBits.STREAM);
    await client.waitFor((f) => f.t === 'VOICE_STATE_UPDATE' && f.d.self_stream === false);
    expect(state()).toMatchObject({ channelId: voiceChannelId, selfStream: false });

    // The right to speak comes and goes without rejoining.
    const suppressed = (value: boolean) =>
      client.waitFor((f) => f.t === 'VOICE_STATE_UPDATE' && f.d.user_id === bob.userId && f.d.suppress === value);
    client.frames.length = 0;
    await setEveryone(all & ~PermissionBits.SPEAK);
    await suppressed(true);
    await setEveryone(all);
    await suppressed(false);
    expect(state()).toMatchObject({ channelId: voiceChannelId, suppress: false });

    // A suppression set on purpose outlives permission changes and client updates.
    await request('PATCH', `/guilds/${guildId}/voice-states/${bob.userId}`, { suppress: true });
    await setEveryone(all & ~PermissionBits.SPEAK);
    await setEveryone(all);
    client.frames.length = 0;
    client.send({ op: GatewayOpcodes.VOICE_STATE_UPDATE, d: { guild_id: guildId, channel_id: voiceChannelId, self_mute: true } });
    await client.waitFor((f) => f.t === 'VOICE_STATE_UPDATE' && f.d.self_mute === true);
    expect(state()?.suppress).toBe(true);
    await request('PATCH', `/guilds/${guildId}/voice-states/${bob.userId}`, { suppress: false });
    expect(state()?.suppress).toBe(false);

    // Server-wide role change.
    await setEveryone(view);
    await left();
    expect(state()).toBeUndefined();

    // Overwrite on the channel.
    await setEveryone(all);
    await join();
    const overwrite = `/channels/${voiceChannelId}/permissions/${bob.userId}`;
    await request('PUT', overwrite, { type: 1, allow: '0', deny: PermissionBits.CONNECT.toString() });
    await left();
    expect(state()).toBeUndefined();
    await request('DELETE', overwrite);

    // Role taken away from the member.
    await setEveryone(view);
    const role = await request('POST', `/guilds/${guildId}/roles`, { name: 'Voice', permissions: all.toString() });
    await request('PUT', `/guilds/${guildId}/members/${bob.userId}/roles/${role.id}`);
    await join();
    await request('PATCH', `/guilds/${guildId}/members/${bob.userId}`, { nick: 'Bob' });
    expect(state()?.channelId).toBe(voiceChannelId);
    await request('DELETE', `/guilds/${guildId}/members/${bob.userId}/roles/${role.id}`);
    await left();
    expect(state()).toBeUndefined();
  });

  test('PATCH /guilds/:guild_id/members/:user_id mutes, moves and disconnects the live voice session', async () => {
    const harness = createVoiceHarness();
    const alice = await registerUser(harness.baseUrl, 'mm_alice');
    const bob = await registerUser(harness.baseUrl, 'mm_bob');
    const { guildId, voiceChannelId } = await setupGuildWithVoice(harness.baseUrl, alice.token, bob.token);
    const request = (token: string, method: string, path: string, body?: unknown) =>
      fetch(`${harness.baseUrl}/v1${path}`, {
        method,
        headers: { 'Content-Type': 'application/json', Authorization: token },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    const patchMember = (token: string, userId: string, body: unknown) =>
      request(token, 'PATCH', `/guilds/${guildId}/members/${userId}`, body);
    const state = (userId: string) => harness.store.getUserVoiceState(userId);

    const created = await request(alice.token, 'POST', `/guilds/${guildId}/channels`, {
      name: 'Voice 2',
      type: ChannelTypes.GUILD_VOICE,
    });
    const voice2 = (await created.json()) as { id: string };

    // Not in voice: refused, and nothing is stored.
    const early = await patchMember(alice.token, bob.userId, { mute: true, nick: 'Quiet' });
    expect(early.status).toBe(400);
    expect(((await early.json()) as { code: string }).code).toBe('USER_NOT_IN_VOICE');
    const untouched = await request(alice.token, 'GET', `/guilds/${guildId}/members/${bob.userId}`);
    expect(await untouched.json()).toMatchObject({ mute: false, nick: null });

    const bobConn = await connectAndIdentify(harness, bob.token);
    const aliceConn = await connectAndIdentify(harness, alice.token);
    for (const conn of [bobConn, aliceConn]) {
      conn.client.send({
        op: GatewayOpcodes.VOICE_STATE_UPDATE,
        d: { guild_id: guildId, channel_id: voiceChannelId },
      });
      await conn.client.waitFor((f) => f.t === 'VOICE_SERVER_UPDATE');
    }

    const muted = await patchMember(alice.token, bob.userId, { mute: true });
    expect(muted.status).toBe(200);
    expect(((await muted.json()) as { mute: boolean }).mute).toBe(true);
    expect(state(bob.userId)).toMatchObject({ mute: true, deaf: false, channelId: voiceChannelId });

    // Even with every voice permission, a member cannot act on the owner, on either route.
    const everyone = (PermissionBits.VIEW_CHANNEL | PermissionBits.CONNECT | PermissionBits.SPEAK |
      PermissionBits.MUTE_MEMBERS | PermissionBits.MOVE_MEMBERS).toString();
    const granted = await request(alice.token, 'PATCH', `/guilds/${guildId}/roles/${guildId}`, { permissions: everyone });
    expect(granted.status).toBe(200);
    for (const path of ['members', 'voice-states']) {
      const res = await request(bob.token, 'PATCH', `/guilds/${guildId}/${path}/${alice.userId}`, { mute: true });
      expect(res.status).toBe(403);
    }
    expect(state(alice.userId)?.mute).toBe(false);

    // A member is not dragged into a channel they may not join.
    const overwrite = `/channels/${voice2.id}/permissions/${bob.userId}`;
    const denied = await request(alice.token, 'PUT', overwrite, {
      type: 1,
      allow: '0',
      deny: PermissionBits.CONNECT.toString(),
    });
    expect(denied.status).toBeLessThan(300);
    expect((await patchMember(alice.token, bob.userId, { channel_id: voice2.id })).status).toBe(403);
    expect((await request(alice.token, 'DELETE', overwrite)).status).toBeLessThan(300);

    bobConn.client.frames.length = 0;
    expect((await patchMember(alice.token, bob.userId, { channel_id: voice2.id })).status).toBe(200);
    const moved = await bobConn.client.waitFor((f) => f.t === 'VOICE_SERVER_UPDATE');
    expect(moved.d.channel_id).toBe(voice2.id);
    expect(state(bob.userId)).toMatchObject({ channelId: voice2.id, mute: true });

    const wrongConnection = await patchMember(alice.token, bob.userId, { channel_id: null, connection_id: 'other' });
    expect(wrongConnection.status).toBe(400);
    expect((await patchMember(alice.token, bob.userId, { channel_id: null })).status).toBe(200);
    expect(state(bob.userId)).toBeUndefined();

    const logs = await request(alice.token, 'GET', `/guilds/${guildId}/audit-logs`);
    const actions = ((await logs.json()) as { audit_log_entries: Array<{ action_type: number }> }).audit_log_entries.map(
      (entry) => entry.action_type,
    );
    expect(actions.filter((type) => type === 26 || type === 27)).toEqual([27, 26]);
  });
});
