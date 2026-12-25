// SPDX-License-Identifier: AGPL-3.0-or-later

import { createHttpApp } from '../../src/app';
import { AuthService } from '../../src/auth/AuthService';
import { loadConfig } from '../../src/config/Config';
import { ChannelTypes, GatewayOpcodes } from '../../src/core/Constants';
import { SnowflakeGenerator } from '../../src/core/Snowflake';
import { openDatabase } from '../../src/db/Database';
import { createEmailDriver } from '../../src/email/EmailDriver';
import { GatewayServer, type GatewaySocketData } from '../../src/gateway/GatewayServer';
import { AttachmentService } from '../../src/media/AttachmentService';
import { createOutboundServices } from '../../src/media/Outbound';
import type { SafeFetch } from '../../src/core/SafeFetch';
import { EphemeralStore } from '../../src/runtime/EphemeralStore';
import { EventBus } from '../../src/runtime/EventBus';
import { LocalStorageDriver } from '../../src/storage/LocalStorageDriver';

export const PASSWORD = 'Password123!';

/** HTTP app and gateway on one in-memory database. Other sites are only contacted when `fetch` is given. */
export function createLiveApp(options: { fetch?: SafeFetch } = {}) {
  const db = openDatabase(':memory:');
  const snowflakes = new SnowflakeGenerator({ workerId: 1 });
  const store = new EphemeralStore({ cleanupIntervalMs: 0 });
  const bus = new EventBus();
  const config = loadConfig({ push: { enabled: false }, email: { driver: 'none' }, admin: { webEnabled: true } });
  const authService = new AuthService({ db, config, snowflakes, store, email: createEmailDriver(config), bus });
  const attachments = new AttachmentService({
    db,
    config,
    snowflakes,
    storage: new LocalStorageDriver(config.media.dataDir),
  });
  const outbound = options.fetch && createOutboundServices(config, db, { fetch: options.fetch });
  const app = createHttpApp({ config, db, snowflakes, store, bus, authService, attachmentService: attachments, outbound });
  const gateway = new GatewayServer({ db, authService, store, bus, heartbeatIntervalMs: 30_000, identifyTimeoutMs: 30_000 });
  const server = Bun.serve<GatewaySocketData>({
    port: 0,
    hostname: '127.0.0.1',
    fetch: (req, srv) => (gateway.handleUpgrade(req, srv) ? undefined : new Response('ok')),
    websocket: gateway.websocket,
  });
  const sockets: WebSocket[] = [];

  const call = async (token: string, method: string, path: string, body?: unknown) => {
    const response = await app.request(`/v1${path}`, {
      method,
      headers: { ...(token ? { Authorization: token } : {}), 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: response.status, json: (await response.json().catch(() => null)) as any };
  };

  return {
    app,
    attachments,
    config,
    bus,
    db,
    store,
    call,
    register: async (name: string) =>
      (
        await call('', 'POST', '/auth/register', {
          email: `${name}@example.com`,
          username: name,
          password: PASSWORD,
          date_of_birth: '1990-01-01',
          consent: true,
        })
      ).json as { token: string; user_id: string },
    createGuild: async (token: string, name: string) => (await call(token, 'POST', '/guilds', { name })).json,
    join: async (ownerToken: string, channelId: string, token: string) => {
      const { code } = (await call(ownerToken, 'POST', `/channels/${channelId}/invites`, {})).json;
      await call(token, 'POST', `/invites/${code}`, {});
    },
    /** Opens a gateway connection and collects everything it receives. */
    connect: async (token: string, identify: object = {}) => {
      const ws = new WebSocket(`ws://127.0.0.1:${server.port}/gateway`);
      sockets.push(ws);
      const frames: any[] = [];
      let closeCode = 0;
      ws.addEventListener('message', (event) => {
        const frame = JSON.parse(String(event.data));
        frames.push(frame);
        if (frame.op === GatewayOpcodes.HELLO) {
          ws.send(JSON.stringify({ op: GatewayOpcodes.IDENTIFY, d: { token, properties: {}, ...identify } }));
        }
      });
      ws.addEventListener('close', (event) => {
        closeCode = event.code;
      });
      const until = async <T>(what: string, check: () => T | undefined | 0): Promise<T> => {
        for (let i = 0; i < 200; i += 1) {
          const value = check();
          if (value) return value;
          await Bun.sleep(10);
        }
        throw new Error(`Timed out waiting for ${what}, received: ${frames.map((f) => f.t ?? f.op).join(', ')}`);
      };
      const received = (type: string) => frames.filter((f) => f.t === type).map((f) => f.d);
      const send = (op: number, d: unknown) => ws.send(JSON.stringify({ op, d }));
      return {
        send,
        received,
        dispatch: (type: string, match: (data: any) => boolean = () => true): Promise<any> =>
          until(type, () => received(type).find(match)),
        closed: () => until('close', () => closeCode),
        /** Waits for everything sent so far, then forgets it. */
        reset: async () => {
          const acks = frames.filter((f) => f.op === GatewayOpcodes.HEARTBEAT_ACK).length;
          send(GatewayOpcodes.HEARTBEAT, null);
          await until('heartbeat', () => Number(frames.filter((f) => f.op === GatewayOpcodes.HEARTBEAT_ACK).length > acks));
          return frames.splice(0);
        },
      };
    },
    dispose: () => {
      for (const ws of sockets) ws.close();
      gateway.dispose();
      server.stop(true);
      store.dispose();
      db.close();
    },
  };
}

export const textChannelOf = (guild: any) =>
  guild.channels.find((channel: any) => channel.type === ChannelTypes.GUILD_TEXT).id as string;
