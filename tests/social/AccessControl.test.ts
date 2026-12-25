// SPDX-License-Identifier: AGPL-3.0-or-later

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'bun:test';
import { createHttpApp } from '../../src/app';
import { loadConfig } from '../../src/config/Config';
import { ChannelTypes, PermissionBits } from '../../src/core/Constants';
import { SnowflakeGenerator } from '../../src/core/Snowflake';
import { openDatabase, type AppDatabase } from '../../src/db/Database';
import { EphemeralStore } from '../../src/runtime/EphemeralStore';
import { EventBus } from '../../src/runtime/EventBus';

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!();
});

interface Account {
  token: string;
  user_id: string;
}

/** One guild with an owner, a regular member, a stranger, a public and a hidden channel. */
async function createScenario() {
  const mediaDir = mkdtempSync(join(tmpdir(), 'nf-access-test-'));
  const config = loadConfig({
    server: { publicUrl: 'https://chat.example.com' },
    email: { driver: 'none' },
    media: { dataDir: mediaDir },
  });
  const db: AppDatabase = openDatabase(':memory:');
  const store = new EphemeralStore({ cleanupIntervalMs: 0 });
  const bus = new EventBus();
  const app = createHttpApp({ config, db, snowflakes: new SnowflakeGenerator({ workerId: 1 }), store, bus });
  cleanups.push(() => {
    store.dispose();
    db.close();
    rmSync(mediaDir, { recursive: true, force: true });
  });

  const call = async (account: Account | null, method: string, path: string, body?: unknown) => {
    const res = await app.request(path.startsWith('/media') ? path : `/v1${path}`, {
      method,
      headers: {
        ...(account ? { Authorization: account.token } : {}),
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    let json: any = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      // Not JSON.
    }
    return { status: res.status, json, text, headers: res.headers };
  };
  const register = async (name: string): Promise<Account> =>
    (
      await call(null, 'POST', '/auth/register', {
        email: `${name}@example.com`,
        username: name,
        password: 'Password123!',
        consent: true,
      })
    ).json as Account;

  const owner = await register('acl_owner');
  const member = await register('acl_member');
  const stranger = await register('acl_stranger');
  const guildId = (await call(owner, 'POST', '/guilds', { name: 'ACL Guild' })).json.id as string;
  db.sqlite.query('INSERT INTO guild_members (guild_id, user_id) VALUES (?, ?)').run(guildId, member.user_id);
  const createChannel = async (name: string, hidden: boolean) =>
    (
      await call(owner, 'POST', `/guilds/${guildId}/channels`, {
        name,
        type: ChannelTypes.GUILD_TEXT,
        ...(hidden
          ? { permission_overwrites: [{ id: guildId, type: 0, allow: '0', deny: PermissionBits.VIEW_CHANNEL.toString() }] }
          : {}),
      })
    ).json.id as string;
  const open = await createChannel('open', false);
  const hidden = await createChannel('hidden', true);
  const send = async (account: Account, channelId: string, content: string) =>
    (await call(account, 'POST', `/channels/${channelId}/messages`, { content })).json.id as string;
  return { app, db, bus, store, call, register, owner, member, stranger, guildId, open, hidden, createChannel, send };
}

describe('Channel access on secondary message routes', () => {
  test('saved messages, mentions and memes never reveal channels the user cannot read', async () => {
    const s = await createScenario();
    const secret = await s.send(s.owner, s.hidden, `secret https://example.com/a.png <@${s.member.user_id}>`);
    const visible = await s.send(s.owner, s.open, `hello <@${s.member.user_id}>`);

    const save = (id: string, channelId: string) =>
      s.call(s.member, 'POST', '/users/@me/saved-messages', { channel_id: channelId, message_id: id });
    expect((await save(secret, s.hidden)).status).toBe(404);
    expect((await save(visible, s.open)).status).toBe(204);
    expect((await s.call(s.member, 'PUT', `/channels/${s.hidden}/messages/${secret}/memes`, {})).status).toBe(403);
    expect((await s.call(s.member, 'PUT', `/users/@me/channels/${s.hidden}/pin`)).status).toBeGreaterThanOrEqual(400);

    const mentions = await s.call(s.member, 'GET', '/users/@me/mentions');
    expect(mentions.json.map((m: { id: string }) => m.id)).toEqual([visible]);

    // Removing one mention and reading the others takes them off the list, for this user only.
    const second = await s.send(s.owner, s.open, `again <@${s.member.user_id}> <@${s.owner.user_id}>`);
    const third = await s.send(s.owner, s.open, `more <@${s.member.user_id}>`);
    const listed = async () => (await s.call(s.member, 'GET', '/users/@me/mentions')).json.map((m: { id: string }) => m.id);
    expect((await s.call(s.member, 'DELETE', `/users/@me/mentions/${third}`)).status).toBe(204);
    expect((await s.call(s.member, 'DELETE', '/users/@me/mentions/1')).status).toBe(204);
    expect(await listed()).toEqual([second, visible]);
    expect((await s.call(s.member, 'POST', '/users/@me/mentions/read', { message_ids: [second] })).status).toBe(204);
    expect(await listed()).toEqual([visible]);
    expect(s.db.sqlite.query('SELECT COUNT(*) AS n FROM hidden_mentions').get()).toEqual({ n: 2 });

    // Losing access afterwards hides the content of an existing bookmark.
    const saved = async () => (await s.call(s.member, 'GET', '/users/@me/saved-messages')).json;
    expect((await saved())[0]).toMatchObject({ id: visible, status: 'available', message: { id: visible } });
    s.db.sqlite.query('DELETE FROM guild_members WHERE user_id = ?').run(s.member.user_id);
    expect((await saved())[0]).toMatchObject({ id: visible, status: 'missing_permissions', message: null });
    expect((await s.call(s.member, 'GET', '/users/@me/mentions')).json).toEqual([]);
  });

  test('slowmode, purge and thread search check the channel', async () => {
    const s = await createScenario();
    expect((await s.call(s.member, 'GET', `/channels/${s.hidden}/slowmode`)).status).toBe(403);
    expect((await s.call(s.member, 'GET', `/channels/${s.hidden}/threads/search?name=a`)).status).toBe(403);

    expect((await s.call(s.owner, 'PATCH', `/channels/${s.open}/slowmode`, { rate_limit_per_user: 30 })).status).toBe(200);
    await s.send(s.member, s.open, 'first');
    const slowmode = (await s.call(s.member, 'GET', `/channels/${s.open}/slowmode`)).json;
    expect(slowmode).toMatchObject({ rate_limit_per_user: 30, can_bypass: false });
    expect(slowmode.retry_after_ms).toBeGreaterThan(0);

    const thread = await s.call(s.owner, 'POST', `/channels/${s.open}/threads`, { name: 'Release Notes', type: 11 });
    const found = (await s.call(s.member, 'GET', `/channels/${s.open}/threads/search?name=release`)).json;
    expect(found.threads.map((t: { id: string }) => t.id)).toEqual([thread.json.id]);
    expect(found).toMatchObject({ has_more: false, total_results: 1 });

    expect((await s.call(s.member, 'POST', `/channels/${s.open}/messages/purge`, {})).status).toBe(403);
    const purge = await s.call(s.owner, 'POST', `/channels/${s.open}/messages/purge`, {});
    expect(purge.json.deleted_count).toBeGreaterThan(0);
    expect(s.db.sqlite.query('SELECT last_message_id FROM channels WHERE id = ?').get(s.open)).toEqual({
      last_message_id: null,
    });
  });

  test('deleting all own messages notifies channels and asks for the password again', async () => {
    const s = await createScenario();
    const id = await s.send(s.member, s.open, 'bye');
    const deleted: string[] = [];
    s.bus.on('MESSAGE_DELETE_BULK', (event) => void deleted.push(...event.ids));
    expect((await s.call(s.member, 'POST', '/users/@me/messages/bulk-delete-mine', {})).status).toBe(403);
    const res = await s.call(s.member, 'POST', '/users/@me/messages/bulk-delete-mine', { password: 'Password123!' });
    expect(res.json).toEqual({ deleted_count: 1 });
    expect(deleted).toEqual([id]);
  });

  test('favorite files are served by an unguessable link and attachments need channel access', async () => {
    const s = await createScenario();
    s.db.sqlite
      .query(
        `INSERT INTO attachments (id, channel_id, filename, size, content_type, storage_key, status)
         VALUES ('900', ?, 'secret.png', 1, 'image/png', 'k', 'attached')`,
      )
      .run(s.hidden);
    const steal = await s.call(s.member, 'POST', '/users/@me/favorites', {
      source: { type: 'attachment', attachment_id: '900' },
    });
    expect(steal.status).toBe(404);

    const upload = async (body: string, type: string) => {
      const res = await s.app.request('/v1/users/@me/favorites/upload', {
        method: 'POST',
        headers: { Authorization: s.member.token, 'Content-Type': type },
        body,
      });
      return ((await res.json()) as { url: string }).url;
    };
    const imagePath = new URL(await upload('GIF89a', 'image/gif')).pathname;
    const image = await s.call(null, 'GET', imagePath);
    expect(image.status).toBe(200);
    expect(image.text).toBe('GIF89a');
    expect((await s.call(null, 'GET', `${imagePath.slice(0, -4)}0000`)).status).toBe(404);
    const html = await s.call(null, 'GET', new URL(await upload('<script>1</script>', 'text/html')).pathname);
    expect(html.headers.get('content-disposition')).toBe('attachment');
    expect(html.headers.get('content-type')).toBe('application/octet-stream');
  });
});

describe('Webhooks', () => {
  test('stay inside their guild and keep their author in the history', async () => {
    const s = await createScenario();
    const hook = (await s.call(s.owner, 'POST', `/channels/${s.open}/webhooks`, { name: 'CI' })).json;
    const otherGuild = (await s.call(s.stranger, 'POST', '/guilds', { name: 'Other' })).json.id as string;
    const foreign = s.db.sqlite
      .query('SELECT id FROM channels WHERE guild_id = ? AND type = 0 LIMIT 1')
      .get(otherGuild) as { id: string };
    expect((await s.call(s.owner, 'PATCH', `/webhooks/${hook.id}`, { channel_id: foreign.id })).status).toBe(403);
    expect((await s.call(s.member, 'POST', `/channels/${s.open}/webhooks`, { name: 'x' })).status).toBe(403);

    const execute = (body: unknown) => s.call(null, 'POST', `/webhooks/${hook.id}/${hook.token}`, body);
    expect((await execute({ content: '  ' })).status).toBe(400);
    const sent = (await execute({ content: 'built', username: 'Build 42' })).json;
    const history = (await s.call(s.member, 'GET', `/channels/${s.open}/messages`)).json;
    expect(history[0]).toMatchObject({ id: sent.id, webhook_id: hook.id, author: { id: hook.id, username: 'Build 42' } });
    expect(s.db.sqlite.query('SELECT last_message_id FROM channels WHERE id = ?').get(s.open)).toEqual({
      last_message_id: sent.id,
    });
  });
});

describe('Ownership and account state', () => {
  test('guild transfer needs the password and a member as the new owner', async () => {
    const s = await createScenario();
    const transfer = (account: Account, body: unknown) =>
      s.call(account, 'POST', `/guilds/${s.guildId}/transfer-ownership`, body);
    const password = 'Password123!';
    expect((await transfer(s.owner, { new_owner_id: s.member.user_id })).json.code).toBe('SUDO_MODE_REQUIRED');
    expect((await transfer(s.member, { new_owner_id: s.member.user_id, password })).status).toBe(403);
    expect((await transfer(s.owner, { new_owner_id: s.stranger.user_id, password })).status).toBe(404);
    const done = await transfer(s.owner, { new_owner_id: s.member.user_id, password });
    expect(done.status).toBe(200);
    expect(done.json.owner_id).toBe(s.member.user_id);
    expect(done.json.icon_hash).toBeUndefined();
  });

  test('self-disabled accounts return at the next sign-in, admin-disabled ones do not', async () => {
    const s = await createScenario();
    const login = () =>
      s.call(null, 'POST', '/auth/login', { email: 'acl_member@example.com', password: 'Password123!' });
    expect((await s.call(s.member, 'POST', '/users/@me/disable', {})).status).toBe(403);
    expect((await s.call(s.member, 'POST', '/users/@me/disable', { password: 'Password123!' })).status).toBe(204);
    expect((await s.call(s.member, 'GET', '/users/@me')).status).toBe(401);
    const back = await login();
    expect(back.status).toBe(200);
    expect((await s.call(back.json, 'GET', '/users/@me')).status).toBe(200);

    s.db.sqlite.query('UPDATE users SET disabled = 1 WHERE id = ?').run(s.member.user_id);
    expect((await login()).status).toBe(403);
  });

  test('date of birth is stored', async () => {
    const s = await createScenario();
    const res = await s.call(s.member, 'PUT', '/users/@me/date-of-birth', { date_of_birth: '1990-02-03' });
    expect(res.json.user.id).toBe(s.member.user_id);
    expect(s.db.sqlite.query('SELECT date_of_birth FROM users WHERE id = ?').get(s.member.user_id)).toEqual({
      date_of_birth: '1990-02-03',
    });
  });
});

describe('Roles', () => {
  test('member counts are for members and self-assignable roles cannot raise privileges', async () => {
    const s = await createScenario();
    const path = `/guilds/${s.guildId}`;
    const createRole = async (name: string, permissions: bigint) =>
      (await s.call(s.owner, 'POST', `${path}/roles`, { name, permissions: permissions.toString() })).json.id as string;
    const manager = await createRole('manager', PermissionBits.MANAGE_ROLES);
    const admin = await createRole('admin', PermissionBits.ADMINISTRATOR);
    const setPosition = s.db.sqlite.query('UPDATE roles SET position = ? WHERE id = ?');
    setPosition.run(5, manager);
    setPosition.run(9, admin);
    s.db.sqlite
      .query('INSERT INTO member_roles (guild_id, user_id, role_id) VALUES (?, ?, ?)')
      .run(s.guildId, s.member.user_id, manager);

    const counts = await s.call(s.owner, 'GET', `${path}/roles/member-counts`);
    expect(counts.status).toBe(200);
    expect(counts.json[manager]).toBe(1);
    expect((await s.call(s.stranger, 'GET', `${path}/roles/member-counts`)).status).toBeGreaterThanOrEqual(400);

    const offer = { sections: [{ content: 'Pick', roles: [{ role_id: admin }] }] };
    expect((await s.call(s.member, 'PUT', `${path}/self-assignable-roles`, offer)).status).toBe(403);
    expect((await s.call(s.member, 'PUT', `${path}/members/@me/roles/${admin}`)).status).toBe(403);
  });
});

describe('Reports', () => {
  test('only accept targets that exist and messages the reporter can read', async () => {
    const s = await createScenario();
    const flow = (await s.call(s.member, 'GET', '/reports/flows/message')).json;
    expect(flow).toBeTruthy();
    const messageId = await s.send(s.owner, s.hidden, 'private');
    const body = { revision_hash: 'nanofluxer-flow-v1', steps: [{ screen_id: 'category', option_id: 'spam' }] };
    expect(
      (await s.call(s.member, 'POST', '/reports/flows/message/submissions', { ...body, channel_id: s.hidden, message_id: messageId })).status,
    ).toBe(404);
    expect((await s.call(s.member, 'POST', '/reports/flows/user/submissions', { ...body, user_id: '1' })).status).toBe(404);
  });
});
