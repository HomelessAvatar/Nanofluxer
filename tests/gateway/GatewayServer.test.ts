// SPDX-License-Identifier: AGPL-3.0-or-later

import { afterEach, describe, expect, test } from 'bun:test';
import * as zlib from 'node:zlib';
import { createHttpApp } from '../../src/app';
import { loadConfig } from '../../src/config/Config';
import {
  ChannelOverwriteTypes,
  ChannelTypes,
  GatewayCloseCodes,
  GatewayOpcodes,
  PermissionBits,
} from '../../src/core/Constants';
import { SnowflakeGenerator } from '../../src/core/Snowflake';
import { openDatabase, type AppDatabase } from '../../src/db/Database';
import { GatewayServer, type GatewaySocketData } from '../../src/gateway/GatewayServer';
import { GuildService } from '../../src/guild/GuildService';
import { MessageService } from '../../src/message/MessageService';
import { EphemeralStore } from '../../src/runtime/EphemeralStore';
import { EventBus } from '../../src/runtime/EventBus';
import { SearchService } from '../../src/search/SearchService';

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

interface GatewayHarness {
  db: AppDatabase;
  store: EphemeralStore;
  bus: EventBus;
  gateway: GatewayServer;
  app: ReturnType<typeof createHttpApp>;
  server: ReturnType<typeof Bun.serve<GatewaySocketData>>;
  baseUrl: string;
  wsUrl: string;
  clients: TestWsClient[];
  voiceUpdates: Array<{ userId: string; sessionId: string; guildId: string | null; channelId: string | null; data: Record<string, unknown> }>;
  disconnects: Array<{ userId: string | null; sessionId: string | null; authenticated: boolean; code: number; reason: string }>;
}

const harnesses: GatewayHarness[] = [];

function createGatewayHarness(options: { heartbeatIntervalMs?: number; identifyTimeoutMs?: number } = {}): GatewayHarness {
  const db = openDatabase(':memory:');
  const snowflakes = new SnowflakeGenerator({ workerId: 1 });
  const store = new EphemeralStore({ cleanupIntervalMs: 0 });
  const bus = new EventBus();
  const guildService = new GuildService({ db, snowflakes, bus });
  const messageService = new MessageService({ db, snowflakes, store, bus });
  const searchService = new SearchService({ db });

  const voiceUpdates: GatewayHarness['voiceUpdates'] = [];
  const disconnects: GatewayHarness['disconnects'] = [];

  const gatewayRef: { current?: GatewayServer } = {};
  const placeholderConfig = loadConfig({
    server: { publicUrl: 'http://127.0.0.1:0' },
    email: { driver: 'none' },
  });
  const placeholderApp = createHttpApp({
    config: placeholderConfig,
    db,
    snowflakes,
    store,
    bus,
    guildService,
    messageService,
    searchService,
  });

  const server = Bun.serve<GatewaySocketData>({
    port: 0,
    hostname: '127.0.0.1',
    fetch(req, srv) {
      if (gatewayRef.current?.handleUpgrade(req, srv)) {
        return undefined;
      }
      return placeholderApp.fetch(req);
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
      drain(ws) {
        gatewayRef.current?.websocket.drain?.(ws);
      },
    },
  });

  const baseUrl = `http://127.0.0.1:${server.port}`;
  const wsUrl = `ws://127.0.0.1:${server.port}/gateway`;
  const config = loadConfig({
    server: { publicUrl: baseUrl },
    email: { driver: 'none' },
  });

  const { AuthService } = require('../../src/auth/AuthService') as typeof import('../../src/auth/AuthService');
  const { createEmailDriver } = require('../../src/email/EmailDriver') as typeof import('../../src/email/EmailDriver');
  const authService = new AuthService({
    db,
    config,
    snowflakes,
    store,
    email: createEmailDriver(config),
    bus,
  });
  const wiredApp = createHttpApp({
    config,
    db,
    snowflakes,
    store,
    bus,
    authService,
    guildService,
    messageService,
    searchService,
  });

  const gateway = new GatewayServer({
    db,
    authService,
    store,
    bus,
    heartbeatIntervalMs: options.heartbeatIntervalMs ?? 30_000,
    identifyTimeoutMs: options.identifyTimeoutMs ?? 30_000,
    onVoiceStateUpdate(ctx) {
      voiceUpdates.push({
        userId: ctx.userId,
        sessionId: ctx.sessionId,
        guildId: ctx.guildId,
        channelId: ctx.channelId,
        data: ctx.data,
      });
    },
    onDisconnect(ctx) {
      disconnects.push(ctx);
    },
  });
  gatewayRef.current = gateway;

  server.reload({
    fetch(req, srv) {
      if (gateway.handleUpgrade(req, srv)) {
        return undefined;
      }
      return wiredApp.fetch(req);
    },
    websocket: gateway.websocket,
  });

  const harness: GatewayHarness = {
    db,
    store,
    bus,
    gateway,
    app: wiredApp,
    server,
    baseUrl,
    wsUrl,
    clients: [],
    voiceUpdates,
    disconnects,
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
  harness: GatewayHarness,
  token: string,
  options: { intents?: number } = {},
): Promise<{ client: TestWsClient; ready: GatewayFrame }> {
  const client = new TestWsClient(harness.wsUrl);
  harness.clients.push(client);
  const hello = await client.waitFor((f) => f.op === GatewayOpcodes.HELLO);
  expect(hello.d.heartbeat_interval).toBeGreaterThan(0);

  client.send({
    op: GatewayOpcodes.IDENTIFY,
    d: {
      token,
      ...(options.intents !== undefined ? { intents: options.intents } : {}),
      properties: { os: 'Windows', browser: 'BunTest', device: 'Test' },
    },
  });
  const ready = await client.waitFor((f) => f.op === GatewayOpcodes.DISPATCH && f.t === 'READY');
  return { client, ready };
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

describe('Real-Time WebSocket Gateway (Bun.serve)', () => {
  test('Step 1.1: connects to /gateway, receives HELLO, exchanges HEARTBEAT/HEARTBEAT_ACK, and receives READY with user, guilds, and DM channels', async () => {
    const harness = createGatewayHarness();
    const alice = await registerUser(harness.baseUrl, 'alice');
    const bob = await registerUser(harness.baseUrl, 'bob');

    // Create a guild and a DM channel before connecting so READY hydrates both
    const guildRes = await fetch(`${harness.baseUrl}/v1/guilds`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: alice.token },
      body: JSON.stringify({ name: 'Gateway Guild' }),
    });
    expect(guildRes.status).toBe(200);
    const guild = (await guildRes.json()) as { id: string };

    const dmRes = await fetch(`${harness.baseUrl}/v1/users/@me/channels`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: alice.token },
      body: JSON.stringify({ recipient_id: bob.userId }),
    });
    expect(dmRes.status).toBe(200);
    const dm = (await dmRes.json()) as { id: string };

    // Verify /v1/gateway/bot endpoint
    const unauthBotRes = await fetch(`${harness.baseUrl}/v1/gateway/bot`);
    expect(unauthBotRes.status).toBe(401);

    const botRes = await fetch(`${harness.baseUrl}/v1/gateway/bot`, {
      headers: { Authorization: alice.token },
    });
    expect(botRes.status).toBe(200);
    const botInfo = (await botRes.json()) as {
      url: string;
      shards: number;
      session_start_limit: { total: number; remaining: number; reset_after: number; max_concurrency: number };
    };
    expect(botInfo.url).toBe(`ws://127.0.0.1:${harness.server.port}/gateway`);
    expect(botInfo.shards).toBe(1);
    expect(botInfo.session_start_limit.total).toBeGreaterThan(0);

    // Connect WebSocket client
    const client = new TestWsClient(harness.wsUrl);
    harness.clients.push(client);

    const hello = await client.waitFor((f) => f.op === GatewayOpcodes.HELLO);
    expect(hello.op).toBe(GatewayOpcodes.HELLO);
    expect(hello.d).toEqual({ heartbeat_interval: 30_000 });
    expect(harness.gateway.getActiveConnectionCount()).toBe(1);

    // Heartbeat -> Heartbeat ACK
    client.send({ op: GatewayOpcodes.HEARTBEAT, d: null });
    const ack = await client.waitFor((f) => f.op === GatewayOpcodes.HEARTBEAT_ACK);
    expect(ack.op).toBe(GatewayOpcodes.HEARTBEAT_ACK);

    // Identify -> READY
    client.send({
      op: GatewayOpcodes.IDENTIFY,
      d: {
        token: alice.token,
        intents: 513,
      },
    });
    const ready = await client.waitFor((f) => f.op === GatewayOpcodes.DISPATCH && f.t === 'READY');
    expect(ready.op).toBe(GatewayOpcodes.DISPATCH);
    expect(ready.s).toBe(1);
    expect(ready.t).toBe('READY');
    expect(ready.d.session_id).toBeTypeOf('string');
    expect(ready.d.auth_session_id_hash).toBeTypeOf('string');
    const authSessionsRes = await harness.app.request('/v1/auth/sessions', {
      headers: { Authorization: alice.token },
    });
    expect(authSessionsRes.status).toBe(200);
    const authSessions = (await authSessionsRes.json()) as Array<{ id_hash: string; current: boolean }>;
    expect(authSessions.some((s) => s.id_hash === ready.d.auth_session_id_hash && s.current)).toBe(true);
    expect(ready.d.user.id).toBe(alice.userId);
    expect(ready.d.user.username).toBe('alice');
    expect(Array.isArray(ready.d.guilds)).toBe(true);
    expect(ready.d.guilds.some((g: any) => g.id === guild.id && g.properties.name === 'Gateway Guild')).toBe(true);
    expect(Array.isArray(ready.d.private_channels)).toBe(true);
    expect(ready.d.private_channels.some((c: any) => c.id === dm.id && c.type === ChannelTypes.DM)).toBe(true);
  });

  test('Step 1.2: closes with 4004 AUTHENTICATION_FAILED on invalid token', async () => {
    const harness = createGatewayHarness();
    const client = new TestWsClient(harness.wsUrl);
    harness.clients.push(client);

    await client.waitFor((f) => f.op === GatewayOpcodes.HELLO);
    client.send({
      op: GatewayOpcodes.IDENTIFY,
      d: { token: 'flx_invalid_token_12345' },
    });

    const closed = await client.waitForClose();
    expect(closed.code).toBe(GatewayCloseCodes.AUTHENTICATION_FAILED);
  });

  test('Step 1.3: HTTP POST /channels/:id/messages dispatches MESSAGE_CREATE ONLY to authorized channel members and DM recipients', async () => {
    const harness = createGatewayHarness();
    const alice = await registerUser(harness.baseUrl, 'alice');
    const bob = await registerUser(harness.baseUrl, 'bob');
    const charlie = await registerUser(harness.baseUrl, 'charlie');
    const outsider = await registerUser(harness.baseUrl, 'outsider');

    // Alice creates guild; Bob and Charlie join
    const guildRes = await fetch(`${harness.baseUrl}/v1/guilds`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: alice.token },
      body: JSON.stringify({ name: 'Scoped Dispatch Guild' }),
    });
    const guild = (await guildRes.json()) as { id: string; channels: Array<{ id: string; type: number }> };
    const generalId = guild.channels.find((c) => c.type === ChannelTypes.GUILD_TEXT)!.id;

    const invRes = await fetch(`${harness.baseUrl}/v1/channels/${generalId}/invites`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: alice.token },
      body: JSON.stringify({}),
    });
    const inv = (await invRes.json()) as { code: string };
    await fetch(`${harness.baseUrl}/v1/invites/${inv.code}`, {
      method: 'POST',
      headers: { Authorization: bob.token },
    });
    await fetch(`${harness.baseUrl}/v1/invites/${inv.code}`, {
      method: 'POST',
      headers: { Authorization: charlie.token },
    });

    // Secret channel: @everyone denied VIEW_CHANNEL, Bob explicitly allowed VIEW_CHANNEL
    const secretRes = await fetch(`${harness.baseUrl}/v1/guilds/${guild.id}/channels`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: alice.token },
      body: JSON.stringify({
        name: 'secret-room',
        type: ChannelTypes.GUILD_TEXT,
        permission_overwrites: [
          {
            id: guild.id,
            type: ChannelOverwriteTypes.ROLE,
            allow: '0',
            deny: PermissionBits.VIEW_CHANNEL.toString(),
          },
          {
            id: bob.userId,
            type: ChannelOverwriteTypes.MEMBER,
            allow: PermissionBits.VIEW_CHANNEL.toString(),
            deny: '0',
          },
        ],
      }),
    });
    expect(secretRes.status).toBe(200);
    const secretChannel = (await secretRes.json()) as { id: string };

    // DM between Alice and Bob
    const dmRes = await fetch(`${harness.baseUrl}/v1/users/@me/channels`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: alice.token },
      body: JSON.stringify({ recipient_id: bob.userId }),
    });
    const dm = (await dmRes.json()) as { id: string };

    // Connect all 4 users
    const aliceConn = await connectAndIdentify(harness, alice.token);
    const bobConn = await connectAndIdentify(harness, bob.token);
    const charlieConn = await connectAndIdentify(harness, charlie.token);
    const outsiderConn = await connectAndIdentify(harness, outsider.token);

    // 1. Alice sends a message in secretChannel (only Alice + Bob can view; Charlie + Outsider must NOT get it)
    const secretMsgRes = await fetch(`${harness.baseUrl}/v1/channels/${secretChannel.id}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: alice.token },
      body: JSON.stringify({ content: 'Secret payload' }),
    });
    expect(secretMsgRes.status).toBe(200);
    const secretMsg = (await secretMsgRes.json()) as { id: string };

    const aliceSecretEvt = await aliceConn.client.waitFor(
      (f) => f.t === 'MESSAGE_CREATE' && f.d?.id === secretMsg.id,
    );
    const bobSecretEvt = await bobConn.client.waitFor(
      (f) => f.t === 'MESSAGE_CREATE' && f.d?.id === secretMsg.id,
    );
    expect(aliceSecretEvt.d.content).toBe('Secret payload');
    expect(bobSecretEvt.d.content).toBe('Secret payload');

    // 2. Alice sends a message in DM to Bob (only Alice + Bob receive; Charlie + Outsider must NOT)
    const dmMsgRes = await fetch(`${harness.baseUrl}/v1/channels/${dm.id}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: alice.token },
      body: JSON.stringify({ content: 'Private DM message' }),
    });
    expect(dmMsgRes.status).toBe(200);
    const dmMsg = (await dmMsgRes.json()) as { id: string };

    const aliceDmEvt = await aliceConn.client.waitFor((f) => f.t === 'MESSAGE_CREATE' && f.d?.id === dmMsg.id);
    const bobDmEvt = await bobConn.client.waitFor((f) => f.t === 'MESSAGE_CREATE' && f.d?.id === dmMsg.id);
    expect(aliceDmEvt.d.content).toBe('Private DM message');
    expect(bobDmEvt.d.content).toBe('Private DM message');

    // 3. Alice sends a message in generalId (Alice, Bob, Charlie receive; Outsider must NOT)
    const pubMsgRes = await fetch(`${harness.baseUrl}/v1/channels/${generalId}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: alice.token },
      body: JSON.stringify({ content: 'Public guild message' }),
    });
    expect(pubMsgRes.status).toBe(200);
    const pubMsg = (await pubMsgRes.json()) as { id: string };

    const charliePubEvt = await charlieConn.client.waitFor(
      (f) => f.t === 'MESSAGE_CREATE' && f.d?.id === pubMsg.id,
    );
    expect(charliePubEvt.d.content).toBe('Public guild message');

    // Verify Charlie never received secretMsg or dmMsg, and Outsider never received any MESSAGE_CREATE
    await new Promise((r) => setTimeout(r, 40));
    expect(charlieConn.client.frames.some((f) => f.t === 'MESSAGE_CREATE' && f.d?.id === secretMsg.id)).toBe(false);
    expect(charlieConn.client.frames.some((f) => f.t === 'MESSAGE_CREATE' && f.d?.id === dmMsg.id)).toBe(false);
    expect(outsiderConn.client.frames.some((f) => f.t === 'MESSAGE_CREATE')).toBe(false);
  });

  test('supports RESUME replay, PRESENCE_UPDATE, LAZY_REQUEST, Voice/Disconnect hooks, and close codes', async () => {
    const harness = createGatewayHarness();
    const alice = await registerUser(harness.baseUrl, 'alice');
    const bob = await registerUser(harness.baseUrl, 'bob');

    const guildRes = await fetch(`${harness.baseUrl}/v1/guilds`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: alice.token },
      body: JSON.stringify({ name: 'Resume Guild' }),
    });
    const guild = (await guildRes.json()) as { id: string; channels: Array<{ id: string; type: number }> };
    const generalId = guild.channels.find((c) => c.type === ChannelTypes.GUILD_TEXT)!.id;

    const invRes = await fetch(`${harness.baseUrl}/v1/channels/${generalId}/invites`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: alice.token },
      body: JSON.stringify({}),
    });
    const inv = (await invRes.json()) as { code: string };
    await fetch(`${harness.baseUrl}/v1/invites/${inv.code}`, {
      method: 'POST',
      headers: { Authorization: bob.token },
    });

    const aliceConn = await connectAndIdentify(harness, alice.token, { intents: 1024 });
    const bobConn = await connectAndIdentify(harness, bob.token);
    const sessionId = aliceConn.ready.d.session_id as string;
    const readySeq = aliceConn.ready.s as number;

    // PRESENCE_UPDATE
    aliceConn.client.send({
      op: GatewayOpcodes.PRESENCE_UPDATE,
      d: { status: 'dnd', afk: false, custom_status: { text: 'Deep work' } },
    });
    const bobPresence = await bobConn.client.waitFor(
      (f) => f.t === 'PRESENCE_UPDATE' && f.d?.user?.id === alice.userId && f.d?.status === 'dnd',
    );
    expect(bobPresence.d.custom_status).toEqual({ text: 'Deep work' });
    expect(harness.store.getPresence(alice.userId)?.status).toBe('dnd');

    // LAZY_REQUEST with member_list_channels -> GUILD_MEMBER_LIST_UPDATE
    aliceConn.client.send({
      op: GatewayOpcodes.LAZY_REQUEST,
      d: {
        guild_id: guild.id,
        subscriptions: {
          [guild.id]: {
            typing: true,
            threads: true,
            activities: true,
            member_list_channels: {
              [generalId]: [[0, 99]],
            },
          },
        },
      },
    });
    const memberListUpdate = await aliceConn.client.waitFor(
      (f) => f.t === 'GUILD_MEMBER_LIST_UPDATE' && f.d?.guild_id === guild.id,
    );
    expect(memberListUpdate.d.channel_id).toBe(generalId);
    expect(memberListUpdate.d.member_count).toBe(2);
    expect(memberListUpdate.d.online_count).toBe(2);
    expect(memberListUpdate.d.ops?.[0]?.op).toBe('SYNC');
    expect(memberListUpdate.d.ops?.[0]?.items?.length).toBeGreaterThanOrEqual(3);

    // REQUEST_GUILD_COUNTS -> GUILD_COUNTS_UPDATE
    aliceConn.client.send({
      op: GatewayOpcodes.REQUEST_GUILD_COUNTS,
      d: { guild_ids: [guild.id] },
    });
    const guildCounts = await aliceConn.client.waitFor(
      (f) => f.t === 'GUILD_COUNTS_UPDATE' && f.d?.counts?.[0]?.online_count === 2,
    );
    expect(guildCounts.d.counts).toEqual([{ guild_id: guild.id, member_count: 2, online_count: 2 }]);

    // REQUEST_CHANNEL_MEMBER_COUNTS -> CHANNEL_MEMBER_COUNTS_UPDATE
    aliceConn.client.send({
      op: GatewayOpcodes.REQUEST_CHANNEL_MEMBER_COUNTS,
      d: { guild_id: guild.id, channel_ids: [generalId] },
    });
    const chCounts = await aliceConn.client.waitFor((f) => f.t === 'CHANNEL_MEMBER_COUNTS_UPDATE');
    expect(chCounts.d.counts).toEqual([
      { guild_id: guild.id, channel_id: generalId, member_count: 2, online_count: 2 },
    ]);

    // VOICE_STATE_UPDATE hook (Task 9 preflight)
    aliceConn.client.send({
      op: GatewayOpcodes.VOICE_STATE_UPDATE,
      d: {
        guild_id: guild.id,
        channel_id: null,
        self_mute: true,
        self_deaf: false,
      },
    });
    await new Promise((r) => setTimeout(r, 30));
    expect(harness.voiceUpdates.length).toBe(1);
    expect(harness.voiceUpdates[0]?.userId).toBe(alice.userId);
    expect(harness.voiceUpdates[0]?.sessionId).toBe(sessionId);

    // Disconnect Alice, send a message while Alice is offline, then RESUME
    aliceConn.client.close();
    await aliceConn.client.waitForClose();
    expect(harness.disconnects.some((d) => d.userId === alice.userId && d.sessionId === sessionId)).toBe(true);
    expect(harness.store.getPresence(alice.userId)?.status).toBe('offline');

    const missedRes = await fetch(`${harness.baseUrl}/v1/channels/${generalId}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: bob.token },
      body: JSON.stringify({ content: 'Missed while offline' }),
    });
    expect(missedRes.status).toBe(200);
    const missedMsg = (await missedRes.json()) as { id: string };

    const resumedClient = new TestWsClient(harness.wsUrl);
    harness.clients.push(resumedClient);
    await resumedClient.waitFor((f) => f.op === GatewayOpcodes.HELLO);
    resumedClient.send({
      op: GatewayOpcodes.RESUME,
      d: {
        token: alice.token,
        session_id: sessionId,
        seq: readySeq,
      },
    });

    const replayedMsg = await resumedClient.waitFor(
      (f) => f.t === 'MESSAGE_CREATE' && f.d?.id === missedMsg.id,
    );
    expect(replayedMsg.d.content).toBe('Missed while offline');
    const resumedFrame = await resumedClient.waitFor((f) => f.t === 'RESUMED');
    expect(resumedFrame.op).toBe(GatewayOpcodes.DISPATCH);

    // Round 1 fix #1: RESUME restores pre-disconnect presence in EphemeralStore & broadcasts to guild peers
    expect(harness.store.getPresence(alice.userId)?.status).toBe('dnd');
    expect(harness.store.getPresence(alice.userId)?.customStatus).toBe('Deep work');
    const bobRestoredPresence = await bobConn.client.waitFor(
      (f) => f.t === 'PRESENCE_UPDATE' && f.d?.user?.id === alice.userId && f.d?.status === 'dnd',
    );
    expect(bobRestoredPresence.d.status).toBe('dnd');

    // Round 1 fix #2: HEARTBEAT acking seq = N advances replayFloor so RESUME with seq < N returns INVALID_SESSION
    const ackSeq = resumedFrame.s!;
    resumedClient.send({ op: GatewayOpcodes.HEARTBEAT, d: ackSeq });
    await resumedClient.waitFor((f) => f.op === GatewayOpcodes.HEARTBEAT_ACK);

    resumedClient.close();
    await resumedClient.waitForClose();

    const staleSeqResumeClient = new TestWsClient(harness.wsUrl);
    harness.clients.push(staleSeqResumeClient);
    await staleSeqResumeClient.waitFor((f) => f.op === GatewayOpcodes.HELLO);
    staleSeqResumeClient.send({
      op: GatewayOpcodes.RESUME,
      d: {
        token: alice.token,
        session_id: sessionId,
        seq: ackSeq - 1,
      },
    });
    const staleInvalidSession = await staleSeqResumeClient.waitFor(
      (f) => f.op === GatewayOpcodes.INVALID_SESSION,
    );
    expect(staleInvalidSession.d).toBe(false);

    // Invalid session resume returns INVALID_SESSION (op: 9, d: false)
    const badResumeClient = new TestWsClient(harness.wsUrl);
    harness.clients.push(badResumeClient);
    await badResumeClient.waitFor((f) => f.op === GatewayOpcodes.HELLO);
    badResumeClient.send({
      op: GatewayOpcodes.RESUME,
      d: {
        token: alice.token,
        session_id: 'nonexistent-session',
        seq: 0,
      },
    });
    const invalidSession = await badResumeClient.waitFor((f) => f.op === GatewayOpcodes.INVALID_SESSION);
    expect(invalidSession.d).toBe(false);

    // Helper methods for Task 9 (sendToUser / broadcastToGuild)
    const delivered = harness.gateway.sendToUser(bob.userId, 'VOICE_SERVER_UPDATE', {
      token: 'vk_test',
      guild_id: guild.id,
      endpoint: 'ws://127.0.0.1:17880',
    });
    expect(delivered).toBeGreaterThanOrEqual(1);
    const voiceServerEvt = await bobConn.client.waitFor((f) => f.t === 'VOICE_SERVER_UPDATE');
    expect(voiceServerEvt.d.token).toBe('vk_test');

    // Unauthenticated op 3 closes with NOT_AUTHENTICATED (4003)
    const unauthOpClient = new TestWsClient(harness.wsUrl);
    harness.clients.push(unauthOpClient);
    await unauthOpClient.waitFor((f) => f.op === GatewayOpcodes.HELLO);
    unauthOpClient.send({ op: GatewayOpcodes.PRESENCE_UPDATE, d: { status: 'online' } });
    const unauthClosed = await unauthOpClient.waitForClose();
    expect(unauthClosed.code).toBe(GatewayCloseCodes.NOT_AUTHENTICATED);
  });

  test('filters private thread messages, fans out GUILD_DELETE/CHANNEL_CREATE/TYPING_START/MESSAGE_ACK, and enforces heartbeat/identify timeouts & error codes', async () => {
    const harness = createGatewayHarness();
    const alice = await registerUser(harness.baseUrl, 'alice');
    const bob = await registerUser(harness.baseUrl, 'bob');

    const guildRes = await fetch(`${harness.baseUrl}/v1/guilds`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: alice.token },
      body: JSON.stringify({ name: 'Thread & Lifecycle Guild' }),
    });
    const guild = (await guildRes.json()) as { id: string; channels: Array<{ id: string; type: number }> };
    const generalId = guild.channels.find((c) => c.type === ChannelTypes.GUILD_TEXT)!.id;

    const invRes = await fetch(`${harness.baseUrl}/v1/channels/${generalId}/invites`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: alice.token },
      body: JSON.stringify({}),
    });
    const inv = (await invRes.json()) as { code: string };
    await fetch(`${harness.baseUrl}/v1/invites/${inv.code}`, {
      method: 'POST',
      headers: { Authorization: bob.token },
    });

    const aliceConn = await connectAndIdentify(harness, alice.token);
    const bobConn = await connectAndIdentify(harness, bob.token);

    // Private thread created by Alice (Bob is NOT a member)
    const privThreadRes = await fetch(`${harness.baseUrl}/v1/channels/${generalId}/threads`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: alice.token },
      body: JSON.stringify({ name: 'secret-thread', type: ChannelTypes.PRIVATE_THREAD }),
    });
    expect(privThreadRes.status).toBe(201);
    const privThread = (await privThreadRes.json()) as { id: string };

    const threadMsgRes = await fetch(`${harness.baseUrl}/v1/channels/${privThread.id}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: alice.token },
      body: JSON.stringify({ content: 'Only Alice sees this' }),
    });
    expect(threadMsgRes.status).toBe(200);
    const threadMsg = (await threadMsgRes.json()) as { id: string };

    const aliceThreadEvt = await aliceConn.client.waitFor(
      (f) => f.t === 'MESSAGE_CREATE' && f.d?.id === threadMsg.id,
    );
    expect(aliceThreadEvt.d.content).toBe('Only Alice sees this');

    // Bob does NOT receive private thread MESSAGE_CREATE
    await new Promise((r) => setTimeout(r, 30));
    expect(bobConn.client.frames.some((f) => f.t === 'MESSAGE_CREATE' && f.d?.id === threadMsg.id)).toBe(false);

    // Typing & Read state ACK fan-out
    const typingRes = await fetch(`${harness.baseUrl}/v1/channels/${generalId}/typing`, {
      method: 'POST',
      headers: { Authorization: alice.token },
    });
    expect(typingRes.status).toBe(204);
    const bobTyping = await bobConn.client.waitFor(
      (f) => f.t === 'TYPING_START' && f.d?.user_id === alice.userId,
    );
    expect(bobTyping.d.channel_id).toBe(generalId);

    const ackRes = await fetch(`${harness.baseUrl}/v1/channels/${generalId}/messages/${threadMsg.id}/ack`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: alice.token },
      body: JSON.stringify({ mention_count: 0 }),
    });
    expect(ackRes.status).toBe(204);
    const aliceAckEvt = await aliceConn.client.waitFor((f) => f.t === 'MESSAGE_ACK');
    expect(aliceAckEvt.d.channel_id).toBe(generalId);
    expect(aliceAckEvt.d.message_id).toBe(threadMsg.id);

    // Invisible presence looks offline to peers
    aliceConn.client.send({
      op: GatewayOpcodes.PRESENCE_UPDATE,
      d: { status: 'invisible' },
    });
    const bobSeesOffline = await bobConn.client.waitFor(
      (f) => f.t === 'PRESENCE_UPDATE' && f.d?.user?.id === alice.userId && f.d?.status === 'offline',
    );
    expect(bobSeesOffline.d.status).toBe('offline');

    // Guild deletion cascades in DB before EventBus emits GUILD_DELETE; verify tracked guildIds delivers GUILD_DELETE!
    const delGuildRes = await fetch(`${harness.baseUrl}/v1/guilds/${guild.id}`, {
      method: 'DELETE',
      headers: { Authorization: alice.token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: 'Password123!' }),
    });
    expect(delGuildRes.status).toBe(204);
    const bobGuildDel = await bobConn.client.waitFor(
      (f) => f.t === 'GUILD_DELETE' && f.d?.id === guild.id,
    );
    expect(bobGuildDel.d.id).toBe(guild.id);

    // Unknown opcode (4001) & Double IDENTIFY (4005)
    const badOpConn = await connectAndIdentify(harness, alice.token);
    badOpConn.client.send({ op: 999, d: {} });
    const unknownOpClose = await badOpConn.client.waitForClose();
    expect(unknownOpClose.code).toBe(GatewayCloseCodes.UNKNOWN_OPCODE);

    const doubleIdConn = await connectAndIdentify(harness, alice.token);
    doubleIdConn.client.send({ op: GatewayOpcodes.IDENTIFY, d: { token: alice.token } });
    const alreadyAuthClose = await doubleIdConn.client.waitForClose();
    expect(alreadyAuthClose.code).toBe(GatewayCloseCodes.ALREADY_AUTHENTICATED);

    // Identify timeout (4009) & Heartbeat timeout (4009)
    const timeoutHarness = createGatewayHarness({ heartbeatIntervalMs: 80, identifyTimeoutMs: 80 });
    const timeoutUser = await registerUser(timeoutHarness.baseUrl, 'timer_user');

    const timeoutClient = new TestWsClient(timeoutHarness.wsUrl);
    timeoutHarness.clients.push(timeoutClient);
    await timeoutClient.waitFor((f) => f.op === GatewayOpcodes.HELLO);
    const timeoutClose = await timeoutClient.waitForClose();
    expect(timeoutClose.code).toBe(GatewayCloseCodes.SESSION_TIMEOUT);

    const hbTimeoutConn = await connectAndIdentify(timeoutHarness, timeoutUser.token);
    const hbClose = await hbTimeoutConn.client.waitForClose();
    expect(hbClose.code).toBe(GatewayCloseCodes.SESSION_TIMEOUT);

    // Failed RESUME re-arms identifyTimer so socket closes with SESSION_TIMEOUT if client does not re-IDENTIFY
    const failedResumeClient = new TestWsClient(timeoutHarness.wsUrl);
    timeoutHarness.clients.push(failedResumeClient);
    await failedResumeClient.waitFor((f) => f.op === GatewayOpcodes.HELLO);
    failedResumeClient.send({
      op: GatewayOpcodes.RESUME,
      d: { token: timeoutUser.token, session_id: 'nonexistent-session', seq: 0 },
    });
    const invalidSession = await failedResumeClient.waitFor((f) => f.op === GatewayOpcodes.INVALID_SESSION);
    expect(invalidSession.d).toBe(false);
    const resumeTimeoutClose = await failedResumeClient.waitForClose();
    expect(resumeTimeoutClose.code).toBe(GatewayCloseCodes.SESSION_TIMEOUT);

    // USER_DISABLED event disconnects active Gateway WebSockets for that user
    const activeConn = await connectAndIdentify(harness, alice.token);
    harness.bus.emit('USER_DISABLED', { id: alice.userId });
    const disabledClose = await activeConn.client.waitForClose();
    expect(disabledClose.code).toBe(GatewayCloseCodes.AUTHENTICATION_FAILED);
  });

  test('supports compress=zstd-stream bidirectional streaming compression', async () => {
    const harness = createGatewayHarness({ heartbeatIntervalMs: 5000 });
    const alice = await registerUser(harness.baseUrl, 'zstd_alice');

    const comp = zlib.createZstdCompress();
    const decomp = zlib.createZstdDecompress();
    const compChunks: Buffer[] = [];
    const decompChunks: Buffer[] = [];
    comp.on('data', (c: Buffer) => compChunks.push(c));
    decomp.on('data', (c: Buffer) => decompChunks.push(c));

    const ws = new WebSocket(`${harness.wsUrl}?v=1&encoding=json&compress=zstd-stream`);
    ws.binaryType = 'arraybuffer';

    const frames: Array<Record<string, unknown>> = [];
    let recvQueue: Promise<void> = Promise.resolve();

    const waitForFrame = (pred: (f: Record<string, unknown>) => boolean, timeoutMs = 4000): Promise<Record<string, unknown>> => {
      const existing = frames.find(pred);
      if (existing) return Promise.resolve(existing);
      return new Promise((resolve, reject) => {
        const start = Date.now();
        const iv = setInterval(() => {
          const match = frames.find(pred);
          if (match) {
            clearInterval(iv);
            resolve(match);
          } else if (Date.now() - start > timeoutMs) {
            clearInterval(iv);
            reject(new Error('Timed out waiting for zstd-stream gateway frame'));
          }
        }, 10);
      });
    };

    const sendCompressed = (payload: Record<string, unknown>): Promise<void> =>
      new Promise((resolve) => {
        compChunks.length = 0;
        comp.write(JSON.stringify(payload));
        comp.flush(() => {
          ws.send(Buffer.concat(compChunks));
          compChunks.length = 0;
          resolve();
        });
      });

    ws.onmessage = (ev) => {
      const buf = Buffer.from(ev.data as ArrayBuffer);
      recvQueue = recvQueue.then(
        () =>
          new Promise<void>((resolve) => {
            decompChunks.length = 0;
            decomp.write(buf);
            decomp.flush(() => {
              const text = Buffer.concat(decompChunks).toString('utf8');
              decompChunks.length = 0;
              frames.push(JSON.parse(text) as Record<string, unknown>);
              resolve();
            });
          }),
      );
    };

    try {
      const hello = await waitForFrame((f) => f.op === GatewayOpcodes.HELLO);
      expect((hello.d as { heartbeat_interval: number }).heartbeat_interval).toBe(5000);

      await sendCompressed({
        op: GatewayOpcodes.IDENTIFY,
        d: {
          token: alice.token,
          properties: { os: 'Linux', browser: 'Chrome', device: '' },
        },
      });

      const ready = await waitForFrame((f) => f.op === GatewayOpcodes.DISPATCH && f.t === 'READY');
      expect((ready.d as { user: { username: string } }).user.username).toBe('zstd_alice');

      await sendCompressed({ op: GatewayOpcodes.HEARTBEAT, d: 1 });
      const ack = await waitForFrame((f) => f.op === GatewayOpcodes.HEARTBEAT_ACK);
      expect(ack.op).toBe(GatewayOpcodes.HEARTBEAT_ACK);
    } finally {
      ws.close();
      comp.destroy();
      decomp.destroy();
    }
  });

  test('READY includes user_settings and PATCH /users/@me/settings dispatches USER_SETTINGS_UPDATE', async () => {
    const h = createGatewayHarness();

    const alice = await registerUser(h.baseUrl, 'gw_settings_alice');
    await h.app.request('/v1/users/@me/settings', {
      method: 'PATCH',
      headers: {
        Authorization: alice.token,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ regional_format: 'tr-TR', time_format: 2 }),
    });

    const ws = new WebSocket(`${h.wsUrl}?v=1&encoding=json`);
    const frames: Array<Record<string, unknown>> = [];
    ws.onmessage = (evt) => {
      frames.push(JSON.parse(String(evt.data)) as Record<string, unknown>);
    };

    const waitForFrame = (pred: (f: Record<string, unknown>) => boolean, timeoutMs = 4000): Promise<Record<string, unknown>> => {
      const existing = frames.find(pred);
      if (existing) return Promise.resolve(existing);
      return new Promise((resolve, reject) => {
        const start = Date.now();
        const iv = setInterval(() => {
          const match = frames.find(pred);
          if (match) {
            clearInterval(iv);
            resolve(match);
          } else if (Date.now() - start > timeoutMs) {
            clearInterval(iv);
            reject(new Error('Timed out waiting for gateway frame'));
          }
        }, 10);
      });
    };

    try {
      await waitForFrame((f) => f.op === GatewayOpcodes.HELLO);
      ws.send(
        JSON.stringify({
          op: GatewayOpcodes.IDENTIFY,
          d: {
            token: alice.token,
            properties: { os: 'Linux', browser: 'Chrome', device: '' },
          },
        }),
      );

      const ready = await waitForFrame((f) => f.op === GatewayOpcodes.DISPATCH && f.t === 'READY');
      const readySettings = (ready.d as { user_settings: Record<string, unknown> }).user_settings;
      expect(readySettings).toBeDefined();
      expect(readySettings.regional_format).toBe('tr-TR');
      expect(readySettings.time_format).toBe(2);

      const patchRes = await h.app.request('/v1/users/@me/settings', {
        method: 'PATCH',
        headers: {
          Authorization: alice.token,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ timestamp_format: 1 }),
      });
      expect(patchRes.status).toBe(200);

      const updateEvent = await waitForFrame(
        (f) => f.op === GatewayOpcodes.DISPATCH && f.t === 'USER_SETTINGS_UPDATE',
      );
      const updated = updateEvent.d as Record<string, unknown>;
      expect(updated.regional_format).toBe('tr-TR');
      expect(updated.time_format).toBe(2);
      expect(updated.timestamp_format).toBe(1);

      // Also verify USER_GUILD_SETTINGS_UPDATE & USER_NOTE_UPDATE dispatch and READY hydration
      const bob = await registerUser(h.baseUrl, 'gw_note_bob');
      const gsRes = await h.app.request('/v1/users/@me/guilds/@me/settings', {
        method: 'PATCH',
        headers: {
          Authorization: alice.token,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ muted: true }),
      });
      expect(gsRes.status).toBe(200);
      const gsEvent = await waitForFrame(
        (f) => f.op === GatewayOpcodes.DISPATCH && f.t === 'USER_GUILD_SETTINGS_UPDATE',
      );
      expect((gsEvent.d as { muted: boolean }).muted).toBe(true);

      const noteRes = await h.app.request(`/v1/users/@me/notes/${bob.userId}`, {
        method: 'PUT',
        headers: {
          Authorization: alice.token,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ note: 'Gateway note' }),
      });
      expect(noteRes.status).toBe(204);
      const noteEvent = await waitForFrame(
        (f) => f.op === GatewayOpcodes.DISPATCH && f.t === 'USER_NOTE_UPDATE',
      );
      expect((noteEvent.d as { id: string; note: string }).note).toBe('Gateway note');
    } finally {
      ws.close();
    }
  });

  test('closes an open socket at the next heartbeat after its session was signed out', async () => {
    const harness = createGatewayHarness();
    const alice = await registerUser(harness.baseUrl, 'hb_revoked');
    const { client } = await connectAndIdentify(harness, alice.token);
    client.send({ op: GatewayOpcodes.HEARTBEAT, d: null });
    await client.waitFor((f) => f.op === GatewayOpcodes.HEARTBEAT_ACK);

    harness.db.sqlite.query("UPDATE sessions SET revoked_at = datetime('now') WHERE user_id = ?").run(alice.userId);
    client.send({ op: GatewayOpcodes.HEARTBEAT, d: null });
    expect((await client.waitForClose()).code).toBe(GatewayCloseCodes.AUTHENTICATION_FAILED);
  });
});
