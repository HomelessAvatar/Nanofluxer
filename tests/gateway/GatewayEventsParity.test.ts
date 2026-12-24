// SPDX-License-Identifier: AGPL-3.0-or-later

import { PNG_IMAGE } from '../helpers/images';
import { afterEach, describe, expect, test } from 'bun:test';
import { createHttpApp } from '../../src/app';
import { AuthService } from '../../src/auth/AuthService';
import { loadConfig } from '../../src/config/Config';
import { ChannelTypes, GatewayOpcodes } from '../../src/core/Constants';
import { SnowflakeGenerator } from '../../src/core/Snowflake';
import { openDatabase, type AppDatabase } from '../../src/db/Database';
import { createEmailDriver } from '../../src/email/EmailDriver';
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
  closed = false;

  constructor(url: string) {
    this.ws = new WebSocket(url);
    this.ws.addEventListener('close', () => {
      this.closed = true;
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

  waitFor(predicate: (frame: GatewayFrame) => boolean, label = 'gateway frame', timeoutMs = 2500): Promise<GatewayFrame> {
    const existingIdx = this.frames.findIndex(predicate);
    if (existingIdx !== -1) {
      const [found] = this.frames.splice(existingIdx, 1);
      return Promise.resolve(found!);
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = this.waiters.findIndex((w) => w.resolve === resolve);
        if (idx !== -1) this.waiters.splice(idx, 1);
        reject(new Error(`Timed out waiting for ${label} after ${timeoutMs}ms (buffered: ${this.frames.map((f) => f.t ?? f.op).join(', ')})`));
      }, timeoutMs);
      this.waiters.push({ predicate, resolve, reject, timer });
    });
  }

  send(payload: GatewayFrame): void {
    this.ws.send(JSON.stringify(payload));
  }

  close(): void {
    if (!this.closed) this.ws.close(1000, 'done');
  }
}

interface ParityHarness {
  db: AppDatabase;
  store: EphemeralStore;
  bus: EventBus;
  gateway: GatewayServer;
  app: ReturnType<typeof createHttpApp>;
  server: ReturnType<typeof Bun.serve<GatewaySocketData>>;
  wsUrl: string;
  clients: TestWsClient[];
}

const harnesses: ParityHarness[] = [];

function createHarness(): ParityHarness {
  const db = openDatabase(':memory:');
  const snowflakes = new SnowflakeGenerator({ workerId: 1 });
  const store = new EphemeralStore({ cleanupIntervalMs: 0 });
  const bus = new EventBus();
  const guildService = new GuildService({ db, snowflakes, bus });
  const messageService = new MessageService({ db, snowflakes, store, bus });
  const searchService = new SearchService({ db });

  const gatewayRef: { current?: GatewayServer } = {};
  const server = Bun.serve<GatewaySocketData>({
    port: 0,
    hostname: '127.0.0.1',
    fetch(req, srv) {
      if (gatewayRef.current?.handleUpgrade(req, srv)) return undefined;
      return new Response('ok');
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

  const config = loadConfig({ server: { publicUrl: `http://127.0.0.1:${server.port}` }, email: { driver: 'none' } });
  const authService = new AuthService({ db, config, snowflakes, store, email: createEmailDriver(config), bus });
  const app = createHttpApp({ config, db, snowflakes, store, bus, authService, guildService, messageService, searchService });
  const gateway = new GatewayServer({ db, authService, store, bus, heartbeatIntervalMs: 30_000, identifyTimeoutMs: 30_000 });
  gatewayRef.current = gateway;

  server.reload({
    fetch(req, srv) {
      if (gateway.handleUpgrade(req, srv)) return undefined;
      return app.fetch(req);
    },
    websocket: gateway.websocket,
  });

  const h: ParityHarness = {
    db,
    store,
    bus,
    gateway,
    app,
    server,
    wsUrl: `ws://127.0.0.1:${server.port}/gateway`,
    clients: [],
  };
  harnesses.push(h);
  return h;
}

async function connectIdentified(h: ParityHarness, token: string): Promise<TestWsClient> {
  const client = new TestWsClient(h.wsUrl);
  h.clients.push(client);
  await client.waitFor((f) => f.op === GatewayOpcodes.HELLO);
  client.send({ op: GatewayOpcodes.IDENTIFY, d: { token, capabilities: 0, properties: { os: 'Linux' } } });
  await client.waitFor((f) => f.op === GatewayOpcodes.DISPATCH && f.t === 'READY');
  return client;
}

async function registerUser(app: ReturnType<typeof createHttpApp>, email: string, username: string) {
  const res = await app.request('/v1/auth/register', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, username, password: 'Password123!', date_of_birth: '1999-01-01', consent: true }),
  });
  return (await res.json()) as { token: string; user_id: string };
}

afterEach(() => {
  while (harnesses.length > 0) {
    const h = harnesses.pop()!;
    for (const c of h.clients) c.close();
    h.gateway.dispose();
    h.server.stop(true);
    h.store.dispose();
    h.db.close();
  }
});

describe('Gateway Dispatch Events Parity', () => {
  test('dispatches new guild, channel, poll, stage, webhook, session, and pin-ack Gateway events', async () => {
    const h = createHarness();
    const owner = await registerUser(h.app, 'gw@example.com', 'gwowner');
    const u2 = await registerUser(h.app, 'gw2@example.com', 'gwother');
    const u3 = await registerUser(h.app, 'gw3@example.com', 'gwthird');

    const gRes = await h.app.request('/v1/guilds', {
      method: 'POST',
      headers: { Authorization: owner.token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Gateway Parity Guild' }),
    });
    const guild = (await gRes.json()) as { id: string; channels: Array<{ id: string; type: number }>; roles: Array<{ id: string; position: number }> };
    const textCh = guild.channels.find((c) => c.type === ChannelTypes.GUILD_TEXT)!;

    const ws = await connectIdentified(h, owner.token);

    // GUILD_EMOJIS_UPDATE
    await h.app.request(`/v1/guilds/${guild.id}/emojis`, {
      method: 'POST',
      headers: { Authorization: owner.token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'gw_emoji', image: PNG_IMAGE }),
    });
    expect((await ws.waitFor((f) => f.t === 'GUILD_EMOJIS_UPDATE', 'GUILD_EMOJIS_UPDATE')).d.guild_id).toBe(guild.id);

    // GUILD_STICKERS_UPDATE
    await h.app.request(`/v1/guilds/${guild.id}/stickers`, {
      method: 'POST',
      headers: { Authorization: owner.token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'gw_sticker', image: PNG_IMAGE }),
    });
    expect((await ws.waitFor((f) => f.t === 'GUILD_STICKERS_UPDATE', 'GUILD_STICKERS_UPDATE')).d.guild_id).toBe(guild.id);

    // GUILD_ROLE_UPDATE_BULK
    const rRes = await h.app.request(`/v1/guilds/${guild.id}/roles`, {
      method: 'POST',
      headers: { Authorization: owner.token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Mod' }),
    });
    const rCreated = (await rRes.json()) as { id: string };
    await h.app.request(`/v1/guilds/${guild.id}/roles`, {
      method: 'PATCH',
      headers: { Authorization: owner.token, 'Content-Type': 'application/json' },
      body: JSON.stringify([{ id: rCreated.id, position: 5 }]),
    });
    expect((await ws.waitFor((f) => f.t === 'GUILD_ROLE_UPDATE_BULK', 'GUILD_ROLE_UPDATE_BULK')).d.guild_id).toBe(guild.id);

    // CHANNEL_UPDATE_BULK
    await h.app.request(`/v1/guilds/${guild.id}/channels`, {
      method: 'PATCH',
      headers: { Authorization: owner.token, 'Content-Type': 'application/json' },
      body: JSON.stringify([{ id: textCh.id, position: 5 }]),
    });
    expect((await ws.waitFor((f) => f.t === 'CHANNEL_UPDATE_BULK', 'CHANNEL_UPDATE_BULK')).d.guild_id).toBe(guild.id);

    // INVITE_CREATE & INVITE_DELETE
    const inv = (await (
      await h.app.request(`/v1/channels/${textCh.id}/invites`, {
        method: 'POST',
        headers: { Authorization: owner.token, 'Content-Type': 'application/json' },
        body: '{}',
      })
    ).json()) as { code: string };
    expect((await ws.waitFor((f) => f.t === 'INVITE_CREATE', 'INVITE_CREATE')).d.code).toBe(inv.code);
    await h.app.request(`/v1/invites/${inv.code}`, { method: 'DELETE', headers: { Authorization: owner.token } });
    expect((await ws.waitFor((f) => f.t === 'INVITE_DELETE', 'INVITE_DELETE')).d.code).toBe(inv.code);

    // WEBHOOKS_UPDATE
    await h.app.request(`/v1/channels/${textCh.id}/webhooks`, {
      method: 'POST',
      headers: { Authorization: owner.token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'GW Hook' }),
    });
    expect((await ws.waitFor((f) => f.t === 'WEBHOOKS_UPDATE', 'WEBHOOKS_UPDATE')).d.channel_id).toBe(textCh.id);

    // MESSAGE_POLL_VOTE_ADD & REMOVE
    const pollMsg = (await (
      await h.app.request(`/v1/channels/${textCh.id}/messages`, {
        method: 'POST',
        headers: { Authorization: owner.token, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          poll: { question: { text: 'Ping?' }, answers: [{ poll_media: { text: 'Pong' } }, { poll_media: { text: 'Skip' } }] },
        }),
      })
    ).json()) as { id: string };
    await h.app.request(`/v1/channels/${textCh.id}/polls/${pollMsg.id}/answers/@me`, {
      method: 'PUT',
      headers: { Authorization: owner.token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ answer_ids: [1] }),
    });
    expect((await ws.waitFor((f) => f.t === 'MESSAGE_POLL_VOTE_ADD', 'MESSAGE_POLL_VOTE_ADD')).d.answer_id).toBe(1);
    await h.app.request(`/v1/channels/${textCh.id}/polls/${pollMsg.id}/answers/@me`, {
      method: 'PUT',
      headers: { Authorization: owner.token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ answer_ids: [] }),
    });
    expect((await ws.waitFor((f) => f.t === 'MESSAGE_POLL_VOTE_REMOVE', 'MESSAGE_POLL_VOTE_REMOVE')).d.answer_id).toBe(1);

    // STAGE_INSTANCE_CREATE / UPDATE / DELETE
    const stageCh = (await (
      await h.app.request(`/v1/guilds/${guild.id}/channels`, {
        method: 'POST',
        headers: { Authorization: owner.token, 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'stage', type: ChannelTypes.GUILD_VOICE }),
      })
    ).json()) as { id: string };
    await h.app.request('/v1/stage-instances', {
      method: 'POST',
      headers: { Authorization: owner.token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ channel_id: stageCh.id, topic: 'Opening' }),
    });
    expect((await ws.waitFor((f) => f.t === 'STAGE_INSTANCE_CREATE', 'STAGE_INSTANCE_CREATE')).d.topic).toBe('Opening');
    await h.app.request(`/v1/stage-instances/${stageCh.id}`, {
      method: 'PATCH',
      headers: { Authorization: owner.token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ topic: 'Closing' }),
    });
    expect((await ws.waitFor((f) => f.t === 'STAGE_INSTANCE_UPDATE', 'STAGE_INSTANCE_UPDATE')).d.topic).toBe('Closing');
    await h.app.request(`/v1/stage-instances/${stageCh.id}`, {
      method: 'DELETE',
      headers: { Authorization: owner.token },
    });
    expect((await ws.waitFor((f) => f.t === 'STAGE_INSTANCE_DELETE', 'STAGE_INSTANCE_DELETE')).d.channel_id).toBe(stageCh.id);

    // ENTRANCE_SOUND_PLAY & CHANNEL_PINS_ACK
    await h.app.request('/v1/users/@me/entrance-sounds', {
      method: 'POST',
      headers: { Authorization: owner.token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'chime', url: 'https://example.com/chime.mp3' }),
    });
    h.store.setVoiceState({ userId: owner.user_id, guildId: guild.id, channelId: textCh.id, sessionId: 'voice-1',
      deaf: false, mute: false, selfDeaf: false, selfMute: false, selfStream: false, selfVideo: false, suppress: false });
    await h.app.request(`/v1/voice/channels/${textCh.id}/entrance-sound`, {
      method: 'POST',
      headers: { Authorization: owner.token },
    });
    expect((await ws.waitFor((f) => f.t === 'ENTRANCE_SOUND_PLAY', 'ENTRANCE_SOUND_PLAY')).d.channel_id).toBe(textCh.id);

    await h.app.request(`/v1/channels/${textCh.id}/pins/ack`, {
      method: 'POST',
      headers: { Authorization: owner.token },
    });
    expect((await ws.waitFor((f) => f.t === 'CHANNEL_PINS_ACK', 'CHANNEL_PINS_ACK')).d.channel_id).toBe(textCh.id);

    // USER_PINNED_DMS_UPDATE
    const dmRes = await h.app.request('/v1/users/@me/channels', {
      method: 'POST',
      headers: { Authorization: owner.token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ recipient_id: u2.user_id }),
    });
    const dm = (await dmRes.json()) as { id: string };
    await h.app.request(`/v1/users/@me/channels/${dm.id}/pin`, {
      method: 'PUT',
      headers: { Authorization: owner.token },
    });
    expect((await ws.waitFor((f) => f.t === 'USER_PINNED_DMS_UPDATE', 'USER_PINNED_DMS_UPDATE')).d.pinned_dm_channel_ids).toContain(dm.id);

    // Trigger audit log action and verify GUILD_AUDIT_LOG_ENTRY_CREATE wire dispatch name
    await h.app.request(`/v1/guilds/${guild.id}`, {
      method: 'PATCH',
      headers: { Authorization: owner.token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Gateway Parity Guild Updated' }),
    });
    expect((await ws.waitFor((f) => f.t === 'GUILD_AUDIT_LOG_ENTRY_CREATE', 'GUILD_AUDIT_LOG_ENTRY_CREATE')).t).toBe('GUILD_AUDIT_LOG_ENTRY_CREATE');

    // CHANNEL_RECIPIENT_ADD & CHANNEL_RECIPIENT_REMOVE via Group DM
    const gdmRes = await h.app.request('/v1/users/@me/channels', {
      method: 'POST',
      headers: { Authorization: owner.token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ recipients: [u2.user_id] }),
    });
    const gdm = (await gdmRes.json()) as { id: string };
    await h.app.request(`/v1/channels/${gdm.id}/recipients/${u3.user_id}`, {
      method: 'PUT',
      headers: { Authorization: owner.token },
    });
    expect((await ws.waitFor((f) => f.t === 'CHANNEL_RECIPIENT_ADD', 'CHANNEL_RECIPIENT_ADD')).d.channel_id).toBe(gdm.id);
    await h.app.request(`/v1/channels/${gdm.id}/recipients/${u3.user_id}`, {
      method: 'DELETE',
      headers: { Authorization: owner.token },
    });
    expect((await ws.waitFor((f) => f.t === 'CHANNEL_RECIPIENT_REMOVE', 'CHANNEL_RECIPIENT_REMOVE')).d.channel_id).toBe(gdm.id);

    // AUTH_SESSION_CHANGE & SESSIONS_REPLACE via session revocation
    h.bus.emit('AUTH_SESSION_CHANGE', { user_id: owner.user_id, auth_session_id_hash: 'hash-1' });
    expect((await ws.waitFor((f) => f.t === 'AUTH_SESSION_CHANGE', 'AUTH_SESSION_CHANGE')).t).toBe('AUTH_SESSION_CHANGE');

    const secondLogin = await h.app.request('/v1/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'gw@example.com', password: 'Password123!' }),
    });
    const secondAuth = (await secondLogin.json()) as { token: string };
    const sessList = (await (
      await h.app.request('/v1/auth/sessions', { headers: { Authorization: owner.token } })
    ).json()) as Array<{ id_hash: string; current?: boolean }>;
    const otherSession = sessList.find((s) => !s.current) ?? sessList[0]!;
    await h.app.request('/v1/auth/sessions/logout', {
      method: 'POST',
      headers: { Authorization: secondAuth.token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ session_id_hashes: [otherSession.id_hash] }),
    });
    expect((await ws.waitFor((f) => f.t === 'SESSIONS_REPLACE', 'SESSIONS_REPLACE')).t).toBe('SESSIONS_REPLACE');
  });
});
