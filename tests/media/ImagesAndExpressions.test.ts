// SPDX-License-Identifier: AGPL-3.0-or-later

import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'bun:test';
import { createHttpApp } from '../../src/app';
import { loadConfig } from '../../src/config/Config';
import { PermissionBits } from '../../src/core/Constants';
import { SnowflakeGenerator } from '../../src/core/Snowflake';
import { openDatabase } from '../../src/db/Database';
import { AssetService } from '../../src/media/AssetService';
import { EphemeralStore } from '../../src/runtime/EphemeralStore';
import { EventBus } from '../../src/runtime/EventBus';
import { LocalStorageDriver } from '../../src/storage/LocalStorageDriver';
import { ANIMATED_GIF, animatedWebp, PNG_IMAGE } from '../helpers/images';

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!();
});

interface Account {
  token: string;
  user_id: string;
}

async function createScenario() {
  const dataDir = mkdtempSync(join(tmpdir(), 'nf-images-test-'));
  const config = loadConfig({
    server: { publicUrl: 'https://chat.example.com' },
    email: { driver: 'none' },
    media: { dataDir },
  });
  const db = openDatabase(':memory:');
  const store = new EphemeralStore({ cleanupIntervalMs: 0 });
  const bus = new EventBus();
  const app = createHttpApp({ config, db, snowflakes: new SnowflakeGenerator({ workerId: 1 }), store, bus });
  cleanups.push(() => {
    store.dispose();
    db.close();
    rmSync(dataDir, { recursive: true, force: true });
  });
  const call = async (account: Account | null, method: string, path: string, body?: unknown) => {
    const res = await app.request(`/v1${path}`, {
      method,
      headers: { ...(account ? { Authorization: account.token } : {}), 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    // biome-ignore lint/suspicious/noExplicitAny: responses are only read by the tests below.
    return { status: res.status, json: (text ? JSON.parse(text) : null) as any };
  };
  const image = async (path: string) => {
    const res = await app.request(`/media/${path}`);
    return { status: res.status, type: res.headers.get('content-type'), bytes: Buffer.from(await res.arrayBuffer()) };
  };
  const register = async (name: string) =>
    (
      await call(null, 'POST', '/auth/register', {
        email: `${name}@example.com`,
        username: name,
        password: 'Password123!',
        consent: true,
      })
    ).json as Account;
  const owner = await register('img_owner');
  const member = await register('img_member');
  const createGuild = async (name: string) => {
    const guild = (await call(owner, 'POST', '/guilds', { name })).json as { id: string; system_channel_id: string };
    db.sqlite.query('INSERT INTO guild_members (guild_id, user_id) VALUES (?, ?)').run(guild.id, member.user_id);
    return { id: guild.id, channel: guild.system_channel_id };
  };
  const guild = await createGuild('Images');
  return { app, bus, db, dataDir, call, image, owner, member, guild, createGuild, register };
}

describe('Uploaded images', () => {
  test('avatars become files, replace each other and can be removed', async () => {
    const s = await createScenario();
    const first = (await s.call(s.owner, 'PATCH', '/users/@me', { avatar: PNG_IMAGE })).json.avatar as string;
    expect(first).toMatch(/^[0-9a-f]{16}$/);
    const served = await s.image(`avatars/${s.owner.user_id}/${first}.webp?size=128`);
    expect([served.status, served.type]).toEqual([200, 'image/webp']);
    expect((await s.image(`avatars/${s.owner.user_id}/${first}.png`)).type).toBe('image/png');

    const second = (await s.call(s.owner, 'PATCH', '/users/@me', { avatar: ANIMATED_GIF })).json.avatar as string;
    expect(second).toStartWith('a_');
    expect((await s.image(`avatars/${s.owner.user_id}/${first}.webp`)).status).toBe(404);
    expect((await s.image(`avatars/${s.owner.user_id}/${second.slice(2)}.webp`)).type).toBe('image/webp');
    const animated = await s.image(`avatars/${s.owner.user_id}/${second}.webp?animated=true`);
    expect(animated.type).toBe('image/gif');
    expect(animated.bytes.toString('base64')).toBe(ANIMATED_GIF.split(',')[1]!);

    expect((await s.call(s.owner, 'PATCH', '/users/@me', { bio: 'hi' })).json.avatar).toBe(second);
    expect((await s.call(s.owner, 'PATCH', '/users/@me', { avatar: null })).json.avatar).toBeNull();
    expect(readdirSync(join(s.dataDir, 'assets', 'avatars', s.owner.user_id))).toEqual([]);
  });

  test('animated WebP keeps a still first frame', async () => {
    const s = await createScenario();
    const hash = (await s.call(s.owner, 'PATCH', '/users/@me', { avatar: await animatedWebp() })).json.avatar as string;
    expect(hash).toStartWith('a_');
    const still = await s.image(`avatars/${s.owner.user_id}/${hash.slice(2)}.webp`);
    expect(await new Bun.Image(still.bytes).metadata()).toMatchObject({ width: 8, height: 8 });
  });

  test('rejects files that are not pictures and animated pictures where they are not allowed', async () => {
    const s = await createScenario();
    const svg = `data:image/svg+xml;base64,${Buffer.from('<svg onload="alert(1)"/>').toString('base64')}`;
    expect((await s.call(s.owner, 'PATCH', '/users/@me', { avatar: svg })).status).toBe(400);
    expect((await s.call(s.owner, 'PATCH', '/users/@me', { avatar: '../../etc/passwd' })).status).toBe(400);
    expect((await s.call(s.owner, 'PATCH', `/guilds/${s.guild.id}`, { splash: ANIMATED_GIF })).status).toBe(400);
    const large = `data:image/png;base64,${'A'.repeat(800_000)}`;
    expect((await s.call(s.owner, 'POST', `/guilds/${s.guild.id}/emojis`, { name: 'big', image: large })).status).toBe(400);
  });

  test('community, role, member, webhook and group pictures are stored for their owner only', async () => {
    const s = await createScenario();
    const guild = `/guilds/${s.guild.id}`;
    const denied = await s.call(s.member, 'PATCH', guild, { icon: PNG_IMAGE });
    expect(denied.status).toBe(403);
    expect(existsSync(join(s.dataDir, 'assets', 'icons', s.guild.id)) ? readdirSync(join(s.dataDir, 'assets', 'icons', s.guild.id)) : []).toEqual([]);

    const updated = (await s.call(s.owner, 'PATCH', guild, { icon: PNG_IMAGE, banner: PNG_IMAGE })).json;
    expect((await s.image(`icons/${s.guild.id}/${updated.icon}.webp`)).status).toBe(200);
    expect((await s.image(`banners/${s.guild.id}/${updated.banner}.webp`)).status).toBe(200);
    // A refused upload of the same picture must not remove the one in use.
    await s.call(s.member, 'PATCH', guild, { icon: PNG_IMAGE });
    expect((await s.image(`icons/${s.guild.id}/${updated.icon}.webp`)).status).toBe(200);

    const role = (await s.call(s.owner, 'POST', `${guild}/roles`, { name: 'r' })).json;
    const roleIcon = (await s.call(s.owner, 'PATCH', `${guild}/roles/${role.id}`, { icon: PNG_IMAGE })).json.icon;
    expect((await s.image(`role-icons/${role.id}/${roleIcon}.webp`)).status).toBe(200);

    const memberAvatar = (await s.call(s.member, 'PATCH', `${guild}/members/@me`, { avatar: PNG_IMAGE })).json.avatar;
    expect((await s.image(`guilds/${s.guild.id}/users/${s.member.user_id}/avatars/${memberAvatar}.webp`)).status).toBe(200);

    const webhook = (await s.call(s.owner, 'POST', `/channels/${s.guild.channel}/webhooks`, { name: 'w', avatar: PNG_IMAGE })).json;
    expect((await s.image(`avatars/${webhook.id}/${webhook.avatar}.webp`)).status).toBe(200);

    const created = (await s.call(s.owner, 'POST', '/guilds', { name: 'With icon', icon: PNG_IMAGE })).json;
    expect((await s.image(`icons/${created.id}/${created.icon}.webp`)).status).toBe(200);
  });

  test('pictures saved as text by older versions are converted', async () => {
    const s = await createScenario();
    const assets = new AssetService(s.db, new LocalStorageDriver(s.dataDir));
    const set = s.db.sqlite.query('UPDATE users SET avatar_hash = ? WHERE id = ?');
    set.run(PNG_IMAGE, s.owner.user_id);
    set.run(`data:image/png;base64,${'x'.repeat(100)}`, s.member.user_id);
    expect(await assets.importInlineImages()).toBe(1);
    const hash = (await s.call(s.owner, 'GET', '/users/@me')).json.avatar as string;
    expect((await s.image(`avatars/${s.owner.user_id}/${hash}.webp`)).status).toBe(200);
    expect((await s.call(s.member, 'GET', '/users/@me')).json.avatar).toBeNull();
  });
});

describe('Custom emojis and stickers', () => {
  test('emojis are served, usable in reactions and messages, and respect external permissions', async () => {
    const s = await createScenario();
    const other = await s.createGuild('Other');
    const emoji = (await s.call(s.owner, 'POST', `/guilds/${s.guild.id}/emojis`, { name: 'party', image: ANIMATED_GIF })).json;
    expect(emoji).toMatchObject({ name: 'party', animated: true });
    expect((await s.image(`emojis/${emoji.id}.webp?size=128`)).type).toBe('image/webp');
    expect((await s.image(`emojis/${emoji.id}.webp?animated=true`)).type).toBe('image/gif');

    const send = (account: Account, channel: string, body: unknown) =>
      s.call(account, 'POST', `/channels/${channel}/messages`, body);
    const react = (account: Account, channel: string, message: string, key: string, method = 'PUT') =>
      s.call(account, method, `/channels/${channel}/messages/${message}/reactions/${encodeURIComponent(key)}/@me`);
    const token = `<a:party:${emoji.id}>`;
    const key = `party:${emoji.id}`;

    const local = (await send(s.owner, s.guild.channel, { content: token })).json;
    expect(local.content).toBe(token);
    expect((await react(s.member, s.guild.channel, local.id, key)).status).toBe(204);
    expect((await react(s.owner, s.guild.channel, local.id, 'gone:123')).status).toBe(400);
    const reactions = async () =>
      (await s.call(s.member, 'GET', `/channels/${s.guild.channel}/messages/${local.id}`)).json.reactions;
    expect(await reactions()).toEqual([{ emoji: { id: emoji.id, name: 'party', animated: true }, count: 1, me: true }]);

    s.db.sqlite
      .query('UPDATE roles SET permissions = ? WHERE id = ?')
      .run(
        (PermissionBits.VIEW_CHANNEL | PermissionBits.SEND_MESSAGES | PermissionBits.READ_MESSAGE_HISTORY | PermissionBits.ADD_REACTIONS).toString(),
        other.id,
      );
    const external = (await send(s.member, other.channel, { content: `${token} \`${token}\`` })).json;
    expect(external.content).toBe(`:party: \`${token}\``);
    expect((await react(s.member, other.channel, external.id, key)).status).toBe(403);
    expect((await react(s.owner, other.channel, external.id, key)).status).toBe(204);

    // Existing reactions survive the emoji and can still be taken back.
    expect((await s.call(s.owner, 'DELETE', `/guilds/${s.guild.id}/emojis/${emoji.id}`)).status).toBe(204);
    expect((await reactions())[0].emoji.name).toBe('party');
    expect((await react(s.member, s.guild.channel, local.id, key, 'DELETE')).status).toBe(204);
    expect(await reactions()).toEqual([]);
  });

  test('stickers are sent with messages and cloned with their picture', async () => {
    const s = await createScenario();
    const other = await s.createGuild('Other');
    const sticker = (
      await s.call(s.owner, 'POST', `/guilds/${s.guild.id}/stickers`, { name: 'wave', tags: ['hello'], image: PNG_IMAGE })
    ).json;
    expect(sticker).toMatchObject({ name: 'wave', tags: ['hello'], animated: false });
    const message = (await s.call(s.member, 'POST', `/channels/${s.guild.channel}/messages`, { sticker_ids: [sticker.id] })).json;
    expect(message.stickers).toEqual([{ id: sticker.id, name: 'wave', animated: false }]);
    expect((await s.call(s.member, 'POST', `/channels/${s.guild.channel}/messages`, { sticker_ids: ['1'] })).status).toBe(400);

    const clone = await s.call(s.owner, 'POST', `/guilds/${other.id}/stickers/clone`, { source_sticker_id: sticker.id });
    expect(clone.json).toMatchObject({ name: 'wave', tags: ['hello'] });
    expect((await s.image(`stickers/${clone.json.id}.webp`)).status).toBe(200);
  });

  test('deleting a guild deletes its pictures except expressions still shown elsewhere', async () => {
    const s = await createScenario();
    const other = await s.createGuild('Other');
    const guild = `/guilds/${s.guild.id}`;
    const { icon, banner } = (await s.call(s.owner, 'PATCH', guild, { icon: ANIMATED_GIF, banner: PNG_IMAGE })).json;
    const role = (await s.call(s.owner, 'POST', `${guild}/roles`, { name: 'r' })).json;
    const roleIcon = (await s.call(s.owner, 'PATCH', `${guild}/roles/${role.id}`, { icon: PNG_IMAGE })).json.icon;
    const nickAvatar = (await s.call(s.member, 'PATCH', `${guild}/members/@me`, { avatar: PNG_IMAGE })).json.avatar;
    const webhook = (await s.call(s.owner, 'POST', `/channels/${s.guild.channel}/webhooks`, { name: 'w', avatar: PNG_IMAGE })).json;
    const create = async (kind: string, name: string) =>
      (await s.call(s.owner, 'POST', `${guild}/${kind}`, { name, tags: ['x'], image: PNG_IMAGE })).json.id as string;
    const [usedEmoji, reactedEmoji, unusedEmoji] = [await create('emojis', 'used'), await create('emojis', 'reacted'), await create('emojis', 'unused')];
    const [usedSticker, unusedSticker] = [await create('stickers', 'used'), await create('stickers', 'unused')];
    const messages = `/channels/${other.channel}/messages`;
    const sent = await s.call(s.owner, 'POST', messages, { content: `<:used:${usedEmoji}>`, sticker_ids: [usedSticker] });
    expect(sent.json.stickers).toHaveLength(1);
    const reaction = encodeURIComponent(`reacted:${reactedEmoji}`);
    expect((await s.call(s.owner, 'PUT', `${messages}/${sent.json.id}/reactions/${reaction}/@me`)).status).toBe(204);
    // Only used in the guild that goes away.
    await s.call(s.owner, 'POST', `/channels/${s.guild.channel}/messages`, { content: `<:unused:${unusedEmoji}>`, sticker_ids: [unusedSticker] });

    const gone = [
      `icons/${s.guild.id}/${icon}`,
      `banners/${s.guild.id}/${banner}`,
      `role-icons/${role.id}/${roleIcon}`,
      `guilds/${s.guild.id}/users/${s.member.user_id}/avatars/${nickAvatar}`,
      `avatars/${webhook.id}/${webhook.avatar}`,
      `emojis/${unusedEmoji}`,
      `stickers/${unusedSticker}`,
    ];
    const kept = [`emojis/${usedEmoji}`, `emojis/${reactedEmoji}`, `stickers/${usedSticker}`];
    const statuses = (paths: string[]) => Promise.all(paths.map(async (path) => (await s.image(`${path}.webp`)).status));
    expect(await statuses([...gone, ...kept])).toEqual([...gone, ...kept].map(() => 200));
    expect((await s.call(s.owner, 'POST', `${guild}/delete`, { password: 'Password123!' })).status).toBe(204);
    expect(await statuses(gone)).toEqual(gone.map(() => 404));
    expect(await statuses(kept)).toEqual(kept.map(() => 200));
  });

  test('members need a permission and strangers cannot look up the community of an expression', async () => {
    const s = await createScenario();
    const stranger = await s.register('img_stranger');
    const path = `/guilds/${s.guild.id}/emojis`;
    s.db.sqlite.query('UPDATE roles SET permissions = ? WHERE id = ?').run(PermissionBits.VIEW_CHANNEL.toString(), s.guild.id);
    expect((await s.call(s.member, 'POST', path, { name: 'nope', image: PNG_IMAGE })).status).toBe(403);
    const emoji = (await s.call(s.owner, 'POST', path, { name: 'mine', image: PNG_IMAGE })).json;
    s.db.sqlite.query('UPDATE roles SET permissions = ? WHERE id = ?').run(PermissionBits.CREATE_EXPRESSIONS.toString(), s.guild.id);
    const own = (await s.call(s.member, 'POST', path, { name: 'theirs', image: PNG_IMAGE })).json;
    expect((await s.call(s.member, 'PATCH', `${path}/${own.id}`, { name: 'renamed' })).json.name).toBe('renamed');
    expect((await s.call(s.member, 'DELETE', `${path}/${emoji.id}`)).status).toBe(403);
    expect((await s.call(stranger, 'GET', `/emojis/${emoji.id}/source`)).status).toBe(404);
    expect((await s.call(stranger, 'GET', path)).status).toBeGreaterThanOrEqual(400);
    expect((await s.call(s.member, 'GET', `/emojis/${emoji.id}/source`)).json.name).toBe('Images');
  });
});

describe('Direct message policy', () => {
  test('blocked people cannot open, write to or ring each other', async () => {
    const s = await createScenario();
    const other = await s.register('img_other');
    const dm = (await s.call(s.owner, 'POST', '/users/@me/channels', { recipient_id: s.member.user_id })).json;
    const write = (account: Account) => s.call(account, 'POST', `/channels/${dm.id}/messages`, { content: 'hi' });
    expect((await write(s.owner)).status).toBe(200);
    const block = s.db.sqlite.query('INSERT INTO relationships (user_id, target_user_id, type) VALUES (?, ?, 2)');
    block.run(s.member.user_id, s.owner.user_id);
    block.run(other.user_id, s.owner.user_id);

    expect(await write(s.owner)).toMatchObject({ status: 403, json: { code: 'CANNOT_SEND_MESSAGES_TO_USER' } });
    expect((await write(s.member)).status).toBe(403);
    expect((await s.call(s.owner, 'POST', '/users/@me/channels', { recipient_id: other.user_id })).status).toBe(403);
    expect((await s.call(s.owner, 'POST', '/users/@me/channels', { recipients: [other.user_id] })).status).toBe(403);
    const rung: string[] = [];
    s.bus.on('CALL_RING', (payload) => {
      rung.push(...payload.recipients);
    });
    await s.call(s.owner, 'POST', `/channels/${dm.id}/call/ring`, {});
    expect(rung).toEqual([]);
  });

  test('restricting a shared community closes direct messages from its members except friends', async () => {
    const s = await createScenario();
    const open = () => s.call(s.owner, 'POST', '/users/@me/channels', { recipient_id: s.member.user_id });
    s.db.sqlite
      .query('INSERT INTO user_settings (user_id, settings_json) VALUES (?, ?) ON CONFLICT DO UPDATE SET settings_json = excluded.settings_json')
      .run(s.member.user_id, JSON.stringify({ restricted_guilds: [s.guild.id] }));
    expect((await open()).status).toBe(403);
    s.db.sqlite.query('INSERT INTO relationships (user_id, target_user_id, type) VALUES (?, ?, 1)').run(s.owner.user_id, s.member.user_id);
    expect((await open()).status).toBe(200);
  });
});
